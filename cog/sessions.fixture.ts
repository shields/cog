// Copyright © 2026 Michael Shields
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished, spyOn } from "bun:test";
import { locations } from "../gateway/control.ts";
import { compareCodeUnits } from "../gateway/policy.ts";
import type { Secret } from "../gateway/secret.ts";
import { State } from "../gateway/state.ts";
import { loadConfig, type Config } from "./config.ts";
import { CogError } from "./errors.ts";
import type { Keychain } from "./keychain.ts";
import type { Lima } from "./lima.ts";
import type { CaptureLimits } from "./proc.ts";

export const adminToken = "ab".repeat(32);

export function fakeKeychain(): Keychain & { item: Secret | null } {
  const keychain = {
    item: null as Secret | null,
    load: () => Promise.resolve(keychain.item),
    store: (identity: Secret) => {
      keychain.item = identity;
      return Promise.resolve();
    },
  };
  return keychain;
}

let certificate: { key: string; cert: string } | undefined;

function tlsFiles(): { key: string; cert: string } {
  if (certificate === undefined) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "cog-sessions-tls-"));
    const key = path.join(directory, "key.pem");
    const cert = path.join(directory, "cert.pem");
    const result = spawnSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { encoding: "utf8" },
    );
    try {
      if (result.status !== 0) {
        throw new Error(result.stderr);
      }
      certificate = {
        key: readFileSync(key, "utf8"),
        cert: readFileSync(cert, "utf8"),
      };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  return certificate;
}

export interface StoredBlob {
  bytes: Uint8Array;
  etag: string;
  uploaded: string;
}

export interface WorkerStub {
  readonly origin: string;
  readonly objects: Map<string, StoredBlob>;
  readonly requests: { method: string; path: string }[];
  readonly failing: Set<string>;
  pageSize: number;
  withoutSessions: boolean;
  readonly gone: Set<string>;
}

export function startWorker(): WorkerStub {
  const { key, cert } = tlsFiles();
  const realFetch = globalThis.fetch;
  const stub: WorkerStub = {
    origin: "",
    objects: new Map(),
    requests: [],
    failing: new Set(),
    pageSize: 1000,
    withoutSessions: false,
    gone: new Set(),
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key, cert },
    fetch: async (request) => {
      const url = new URL(request.url);
      stub.requests.push({ method: request.method, path: url.pathname });
      if (request.headers.get("authorization") !== `Bearer ${adminToken}`) {
        return new Response("no", { status: 401 });
      }
      if (stub.withoutSessions) {
        return new Response(null, { status: 404 });
      }
      const prefix = "/sessions/objects";
      if (url.pathname === prefix && request.method === "GET") {
        const wanted = url.searchParams.get("prefix") ?? "";
        const after = url.searchParams.get("cursor") ?? "";
        const entries = [...stub.objects]
          .filter(([name]) => name.startsWith(wanted) && name > after)
          .toSorted(([a], [b]) => compareCodeUnits(a, b));
        const page = entries.slice(0, stub.pageSize);
        return Response.json({
          objects: page.map(([name, blob]) => ({
            key: name,
            size: blob.bytes.length,
            etag: blob.etag,
            uploaded: blob.uploaded,
          })),
          cursor: entries.length > page.length ? page.at(-1)?.[0] : null,
        });
      }
      if (url.pathname.startsWith(`${prefix}/`)) {
        const name = decodeURIComponent(url.pathname.slice(prefix.length + 1));
        if (request.method === "PUT") {
          if (stub.failing.has(name)) {
            return new Response("no", { status: 500 });
          }
          const bytes = new Uint8Array(await request.arrayBuffer());
          stub.objects.set(name, {
            bytes,
            etag: createHash("md5").update(bytes).digest("hex"),
            uploaded: new Date().toISOString(),
          });
          return new Response(null, { status: 204 });
        }
        if (request.method === "GET") {
          const blob = stub.gone.has(name) ? undefined : stub.objects.get(name);
          return blob === undefined
            ? new Response("no", { status: 404 })
            : new Response(Buffer.from(blob.bytes), {
                headers: { etag: blob.etag },
              });
        }
      }
      return new Response("no", { status: 404 });
    },
  });
  const ca = cert;
  const trust = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      (input: Parameters<typeof fetch>[0], init?: BunFetchRequestInit) =>
        realFetch(input, { ...init, proxy: false, tls: { ...init?.tls, ca } }),
      { preconnect: realFetch.preconnect },
    ),
  );
  onTestFinished(async () => {
    trust.mockRestore();
    await server.stop(true);
  });
  return Object.assign(stub, { origin: server.url.origin });
}

export interface GuestFixture {
  files: Map<string, Uint8Array>;
  // The size that the listing gives for a file, when it is not the length.
  sizes?: Map<string, number>;
  sessions: {
    agent: "claude" | "codex";
    id: string;
    cwd: string | null;
    origin: string | null;
  }[];
  failRead?: string;
  // Listed with this size, and gone when it is read.
  vanished?: Map<string, number>;
  rawListing?: string;
}

export interface LimaFixture {
  lima: Pick<
    Lima,
    "running" | "hasGatewaySocket" | "runScript" | "readHomeFile"
  >;
  guests: Map<string, GuestFixture>;
  up: Set<string>;
  sockets: Map<string, string>;
  reads: string[];
  limits: CaptureLimits[];
}

export function fakeLima(): LimaFixture {
  const guests = new Map<string, GuestFixture>();
  const up = new Set<string>();
  const sockets = new Map<string, string>();
  const reads: string[] = [];
  const limits: CaptureLimits[] = [];
  const guest = (name: string): GuestFixture => {
    const found = guests.get(name);
    if (found === undefined) {
      throw new Error(`no guest ${name}`);
    }
    return found;
  };
  return {
    guests,
    up,
    sockets,
    reads,
    limits,
    lima: {
      running: () => Promise.resolve([...up]),
      hasGatewaySocket: (name, socket) =>
        Promise.resolve(sockets.get(name) === socket),
      runScript: (name, script, limit) => {
        if (!script.includes("list-sessions.sh")) {
          throw new Error("not the listing script");
        }
        limits.push(limit);
        const { files, sizes, sessions, rawListing, vanished } = guest(name);
        const listing =
          rawListing ??
          [
            ...[...files].map(([file, bytes]) =>
              JSON.stringify({
                type: "file",
                path: file,
                size: sizes?.get(file) ?? bytes.length,
              }),
            ),
            ...[...(vanished ?? [])].map(([file, size]) =>
              JSON.stringify({ type: "file", path: file, size }),
            ),
            ...sessions.map((session) =>
              JSON.stringify({ type: "session", ...session }),
            ),
          ].join("\n");
        return limit.maxBytes !== undefined && listing.length > limit.maxBytes
          ? Promise.reject(new CogError("limactl shell printed too much"))
          : Promise.resolve(listing);
      },
      readHomeFile: (name, relative, limit) => {
        reads.push(`${name}:${relative}`);
        limits.push(limit);
        const fixture = guest(name);
        if (fixture.failRead === relative) {
          return Promise.reject(new Error("read failed with secret text"));
        }
        const bytes = fixture.files.get(relative);
        if (bytes === undefined && fixture.vanished?.has(relative) === true) {
          return Promise.resolve(null);
        }
        if (bytes === undefined) {
          return Promise.reject(new Error("no such file"));
        }
        return limit.maxBytes !== undefined && bytes.length > limit.maxBytes
          ? Promise.reject(new CogError("limactl shell printed too much"))
          : Promise.resolve(bytes);
      },
    },
  };
}

export interface Home {
  readonly config: Config;
  readonly env: Record<string, string>;
  readonly state: State;
  readonly stateDirectory: string;
  register(name: string): { id: string; socket: string };
}

export function setupHome(origin: string): Home {
  const home = mkdtempSync(path.join(os.tmpdir(), "cog-sessions-"));
  const root = path.join(home, "root");
  const env = { HOME: home, COG_ROOT: root };
  const config = loadConfig(env);
  mkdirSync(path.join(home, ".config", "cog"), { recursive: true });
  writeFileSync(
    path.join(home, ".config", "cog", "cloudflare-url"),
    `${origin}\n`,
  );
  mkdirSync(path.join(home, ".config", "secrets", "cog"), { recursive: true });
  writeFileSync(
    path.join(home, ".config", "secrets", "cog", "cloudflare-admin-token"),
    `${adminToken}\n`,
  );
  const stateDirectory = locations(env).state;
  const state = new State(stateDirectory);
  onTestFinished(() => {
    state.close();
    rmSync(home, { recursive: true, force: true });
  });
  let registrations = 0;
  return {
    config,
    env,
    state,
    stateDirectory,
    register: (name) => {
      registrations++;
      const socket = path.join(
        stateDirectory,
        "sock",
        `${name}-${String(registrations)}.sock`,
      );
      const instance = state.register(`lima:${name}`, socket, "test");
      return { id: instance.id, socket };
    },
  };
}

export function captureOutput(): { out: string[]; err: string[] } {
  const captured = { out: [] as string[], err: [] as string[] };
  const write = fs.writeSync;
  const spy = spyOn(fs, "writeSync").mockImplementation(((
    descriptor: number,
    data: Uint8Array,
    offset: number | null = 0,
  ) => {
    const start = offset ?? 0;
    if (descriptor !== 1 && descriptor !== 2) {
      return write(descriptor, data, start);
    }
    (descriptor === 1 ? captured.out : captured.err).push(
      Buffer.from(data).subarray(start).toString(),
    );
    return data.length - start;
  }) as typeof fs.writeSync);
  onTestFinished(() => {
    spy.mockRestore();
  });
  return captured;
}
