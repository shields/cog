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

import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { AppAuth, defaultApiUrl } from "./auth.ts";
import { ensureCertificates, type Certificates } from "./cert.ts";
import type { AccountState, Window } from "./codex.ts";
import { accountName, type AccountSnapshot } from "./pool.ts";
import { proxyPort, type ProxyStatus } from "./proxy.ts";
import {
  compareCodeUnits,
  cogPrefix,
  normalizeRepository,
  parseGrants,
  type Access,
  type Grant,
} from "./policy.ts";
import {
  State,
  type AccessLog,
  type Instance,
  type PolicyEvent,
  type TailscaleNode,
} from "./state.ts";

export type Env = Readonly<Record<string, string | undefined>>;

export interface Locations {
  state: string;
  sockets: string;
  secrets: string;
  admin: string;
  pool: string;
  codexPool: string;
  proxy: string;
  proxyCa: string;
}

// HOME comes from the environment, not from the passwd entry. The sockets are
// on the internal disk, not in the Lima directory, which may be on an external
// volume: macOS asks for consent to access a removable volume for each newly
// built gateway, and the gateway cannot listen until it is answered.
export function locations(env: Env): Locations {
  const root = env.COG_ROOT;
  if (root) {
    return {
      state: path.join(root, "state"),
      sockets: path.join(root, "state", "sock"),
      secrets: path.join(root, "secrets"),
      admin: path.join(root, "state", "admin.sock"),
      pool: path.join(root, "secrets", "claude-pool"),
      codexPool: path.join(root, "secrets", "codex-pool"),
      proxy: path.join(root, "secrets", "proxy-url"),
      proxyCa: path.join(root, "state", "ca.pem"),
    };
  }
  const home = env.HOME;
  if (!home) {
    throw new Error("HOME is not set");
  }
  const state = path.join(home, ".local", "state", "cog");
  const secrets = path.join(home, ".config", "secrets", "cog");
  return {
    state,
    sockets: path.join(state, "sock"),
    secrets,
    admin: path.join(state, "admin.sock"),
    pool: path.join(secrets, "claude-pool"),
    codexPool: path.join(secrets, "codex-pool"),
    proxy: path.join(secrets, "proxy-url"),
    proxyCa: path.join(state, "ca.pem"),
  };
}

export interface ControlOptions {
  clientId?: string | undefined;
  webUrl?: string | undefined;
  apiUrl?: string | undefined;
  baseName?: string | undefined;
  actor?: string | undefined;
  proxyPort?: number | undefined;
}

// The installed daemon's profile lets it listen only on the default port, so
// the variable serves the tests, which must not take that port from a gateway
// that is installed on the same Mac.
function proxyPortFrom(value: string | undefined): number | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }
  const port = /^[0-9]{1,5}$/u.test(value) ? Number(value) : 0;
  if (port < 1 || port > 65_535) {
    throw new Error("COG_PROXY_PORT is not a port number");
  }
  return port;
}

export function controlOptions(env: Env): ControlOptions {
  return {
    clientId: env.COG_GITHUB_CLIENT_ID,
    webUrl: env.COG_GITHUB_WEB_URL,
    apiUrl: env.COG_GITHUB_API_URL,
    baseName: env.COG_BASE === "" ? undefined : env.COG_BASE,
    proxyPort: proxyPortFrom(env.COG_PROXY_PORT),
  };
}

export function required(
  value: string | undefined,
  description: string,
): string {
  if (!value) {
    throw new Error(`missing ${description}`);
  }
  return value;
}

function branchPrefix(instance: Instance): string {
  return cogPrefix(instance.id).replace(/^refs\/heads\//, "");
}

export function policyDocument(state: State, instance: Instance): string {
  return YAML.stringify({
    vm: instance.name,
    id: instance.id,
    revision: instance.revision,
    branchPrefix: branchPrefix(instance),
    repositories: state.grants(instance.id),
  });
}

export function parseEdit(
  content: string,
  instance: Instance,
): { revision: number; repositories: Record<string, Grant> } {
  const document = YAML.parseDocument(content, { uniqueKeys: true });
  if (document.errors.length > 0) {
    throw new Error(
      `invalid policy YAML: ${document.errors[0]?.message ?? "unknown error"}`,
    );
  }
  const raw = document.toJS() as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("policy must be a mapping");
  }
  const data = raw as Record<string, unknown>;
  if (
    Object.keys(data).toSorted(compareCodeUnits).join(",") !==
      "branchPrefix,id,repositories,revision,vm" ||
    data.vm !== instance.name ||
    data.id !== instance.id ||
    data.branchPrefix !== branchPrefix(instance) ||
    !Number.isSafeInteger(data.revision)
  ) {
    throw new Error("policy identity, revision, or repositories are invalid");
  }
  return {
    revision: data.revision as number,
    repositories: parseGrants(data.repositories),
  };
}

const olderGateway =
  "the running gateway is older than this cog; run ./install.sh in the cog checkout";
const poolAnswerLimit = 1_048_576;
const fireworksKeyAnswerLimit = 4096;
const proxyAnswerLimit = 4096;
const acknowledgementLimit = 4096;
const adminTimeout = 10_000;
// A Codex removal or rename is answered after the refreshes that the store
// queued before it (45 seconds each at most), and a removal then revokes (10
// seconds at most), so the answer can come long after adminTimeout.
const queuedAdminTimeout = 180_000;

async function adminRequest(
  socket: string,
  route: string,
  method: string,
  limit: number,
  timeout = adminTimeout,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const request = http.request(
      { socketPath: socket, path: route, method, timeout },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > limit) {
            reject(new Error("gateway administration answer too big"));
            request.destroy();
          } else {
            chunks.push(chunk);
          }
        });
        response.on("end", () => {
          // Only a 200 keeps its body, so a Codex removal or rename that fails
          // still answers 200, with a JSON result.
          if (response.statusCode === 200) {
            resolve(Buffer.concat(chunks).toString("utf8"));
          } else if (response.statusCode === 404) {
            reject(new Error(olderGateway));
          } else {
            reject(new Error("gateway administration failed"));
          }
        });
        // An answer that is cut off ends with "close" and no "end", and the
        // request's timeout stops counting once its socket is gone.
        response.once("close", () => {
          if (!response.complete) {
            reject(new Error("gateway administration answer was cut off"));
          }
        });
      },
    );
    request.once("error", reject);
    request.once("timeout", () => {
      request.destroy(new Error("gateway administration timed out"));
    });
    request.end();
  });
}

async function adminCall(
  socket: string,
  route: string,
  method: string,
): Promise<void> {
  await adminRequest(socket, route, method, acknowledgementLimit);
}

export interface PoolStatus {
  state: "unconfigured" | "unusable" | "usable";
  reason: string | null;
  accounts: AccountSnapshot[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseAccount(value: unknown): AccountSnapshot {
  if (isRecord(value) && !("hold" in value && "holdEstimated" in value)) {
    throw new Error(olderGateway);
  }
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    !accountName.test(value.name) ||
    typeof value.held !== "boolean" ||
    !(value.heldUntil === null || finite(value.heldUntil)) ||
    !(
      value.hold === null ||
      value.hold === "limit" ||
      value.hold === "refused"
    ) ||
    !(
      value.holdEstimated === null || typeof value.holdEstimated === "boolean"
    ) ||
    !Array.isArray(value.buckets) ||
    !(value.held
      ? value.heldUntil !== null &&
        value.hold !== null &&
        value.holdEstimated !== null
      : value.heldUntil === null &&
        value.hold === null &&
        value.holdEstimated === null)
  ) {
    throw new Error("the gateway answered with an invalid pool account");
  }
  const buckets = value.buckets.map((bucket: unknown) => {
    if (
      !isRecord(bucket) ||
      typeof bucket.bucket !== "string" ||
      !finite(bucket.utilization) ||
      !finite(bucket.expires) ||
      typeof bucket.estimated !== "boolean"
    ) {
      throw new Error("the gateway answered with an invalid pool bucket");
    }
    return {
      bucket: bucket.bucket,
      utilization: bucket.utilization,
      expires: bucket.expires,
      estimated: bucket.estimated,
    };
  });
  return {
    name: value.name,
    held: value.held,
    heldUntil: value.heldUntil,
    hold: value.hold,
    holdEstimated: value.holdEstimated,
    buckets,
  };
}

function parsePoolStatus(text: string): PoolStatus {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("the gateway answered with invalid JSON");
  }
  if (
    !isRecord(raw) ||
    (raw.state !== "unconfigured" &&
      raw.state !== "unusable" &&
      raw.state !== "usable") ||
    !Array.isArray(raw.accounts)
  ) {
    throw new Error("the gateway answered with an invalid pool state");
  }
  const { state } = raw;
  const reason: unknown = raw.reason;
  let checked: string | null = null;
  if (state === "unusable") {
    if (typeof reason !== "string" || reason === "") {
      throw new Error("the gateway answered with an invalid pool reason");
    }
    checked = reason;
  } else if (reason !== null) {
    throw new Error("the gateway answered with an invalid pool reason");
  }
  if (state !== "usable" && raw.accounts.length > 0) {
    throw new Error("the gateway listed accounts of a pool it cannot use");
  }
  return {
    state,
    reason: checked,
    accounts: raw.accounts.map((account: unknown) => parseAccount(account)),
  };
}

export interface FireworksKeyStatus {
  state: "missing" | "unusable" | "usable";
  reason: string | null;
}

function parseFireworksKeyStatus(text: string): FireworksKeyStatus {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("the gateway answered with invalid JSON");
  }
  if (
    !isRecord(raw) ||
    (raw.state !== "missing" &&
      raw.state !== "unusable" &&
      raw.state !== "usable")
  ) {
    throw new Error("the gateway answered with an invalid Fireworks key state");
  }
  const { state } = raw;
  const reason: unknown = raw.reason;
  if (state === "unusable") {
    if (typeof reason !== "string" || reason === "") {
      throw new Error(
        "the gateway answered with an invalid Fireworks key reason",
      );
    }
    return { state, reason };
  }
  if (reason !== null) {
    throw new Error(
      "the gateway answered with an invalid Fireworks key reason",
    );
  }
  return { state, reason: null };
}

function parseProxyStatus(text: string): ProxyStatus {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("the gateway answered with invalid JSON");
  }
  if (
    !isRecord(raw) ||
    (raw.state !== "off" &&
      raw.state !== "unusable" &&
      raw.state !== "listening")
  ) {
    throw new Error("the gateway answered with an invalid proxy state");
  }
  const { state } = raw;
  const reason: unknown = raw.reason;
  if (state === "unusable") {
    if (typeof reason !== "string" || reason === "") {
      throw new Error("the gateway answered with an invalid proxy reason");
    }
    return { state, reason };
  }
  if (reason !== null) {
    throw new Error("the gateway answered with an invalid proxy reason");
  }
  return { state, reason: null };
}

export interface CodexStatus {
  state: "none" | "usable" | "unusable";
  reason: string | null;
  accounts: AccountState[];
}

export type CodexRemoval =
  | { result: "unknown" }
  | { result: "removed"; revoke: "revoked" | "failed" | "not attempted" }
  | { result: "failed"; message: string };

export type CodexRename =
  | { result: "renamed" | "unknown" | "exists" | "invalid" }
  | { result: "failed"; message: string };

function nullableNumber(value: unknown): value is number | null {
  return value === null || finite(value);
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function parseWindow(value: unknown): Window | null {
  if (value === null) {
    return null;
  }
  if (
    !isRecord(value) ||
    !finite(value.usedPercent) ||
    !nullableNumber(value.windowMinutes) ||
    !nullableNumber(value.resetsAt)
  ) {
    throw new Error("the gateway answered with an invalid Codex reading");
  }
  return {
    usedPercent: value.usedPercent,
    windowMinutes: value.windowMinutes,
    resetsAt: value.resetsAt,
  };
}

function parseCodexAccount(value: unknown): AccountState {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    !accountName.test(value.name) ||
    typeof value.inUse !== "boolean" ||
    !nullableString(value.unusable) ||
    !nullableNumber(value.expires) ||
    !nullableString(value.refreshFailure) ||
    !nullableString(value.saveFailure) ||
    !nullableNumber(value.refusedSince) ||
    !Array.isArray(value.readings)
  ) {
    throw new Error("the gateway answered with an invalid Codex account");
  }
  return {
    name: value.name,
    inUse: value.inUse,
    unusable: value.unusable,
    expires: value.expires,
    refreshFailure: value.refreshFailure,
    saveFailure: value.saveFailure,
    refusedSince: value.refusedSince,
    readings: value.readings.map((reading: unknown) => {
      if (
        !isRecord(reading) ||
        typeof reading.limit !== "string" ||
        !finite(reading.readAt)
      ) {
        throw new Error("the gateway answered with an invalid Codex reading");
      }
      return {
        limit: reading.limit,
        primary: parseWindow(reading.primary),
        secondary: parseWindow(reading.secondary),
        readAt: reading.readAt,
      };
    }),
  };
}

function parseCodexStatus(text: string): CodexStatus {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("the gateway answered with invalid JSON");
  }
  if (
    !isRecord(raw) ||
    (raw.state !== "none" &&
      raw.state !== "usable" &&
      raw.state !== "unusable") ||
    !Array.isArray(raw.accounts)
  ) {
    throw new Error("the gateway answered with an invalid Codex state");
  }
  const { state } = raw;
  const reason: unknown = raw.reason;
  const accounts = raw.accounts.map((account: unknown) =>
    parseCodexAccount(account),
  );
  if (state === "unusable") {
    if (typeof reason !== "string" || reason === "") {
      throw new Error("the gateway answered with an invalid Codex reason");
    }
    return { state, reason, accounts };
  }
  if (reason !== null) {
    throw new Error("the gateway answered with an invalid Codex reason");
  }
  return { state, reason: null, accounts };
}

function parseCodexResult(
  text: string,
  results: readonly string[],
): { result: string; revoke?: unknown; message?: unknown } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("the gateway answered with invalid JSON");
  }
  if (
    !isRecord(raw) ||
    typeof raw.result !== "string" ||
    !(raw.result === "failed" || results.includes(raw.result))
  ) {
    throw new Error("the gateway answered with an invalid Codex result");
  }
  if (
    raw.result === "failed" &&
    (typeof raw.message !== "string" || raw.message === "")
  ) {
    throw new Error("the gateway answered with an invalid Codex result");
  }
  return raw as { result: string; revoke?: unknown; message?: unknown };
}

export const socketName = /^github-[0-9a-f-]+\.sock$/;

export type LogRow =
  (AccessLog & { kind: "request" }) | (PolicyEvent & { kind: "policy" });

// A registration that fails in the caller's process, before the daemon is
// asked for anything, so the daemon's log holds nothing about it.
export class RegistrationFailedHere extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RegistrationFailedHere";
  }
}

export class Control {
  readonly location: Locations;
  readonly actor: string;
  readonly proxyPort: number;
  readonly #options: ControlOptions;
  #state: State | undefined;
  #auth: AppAuth | undefined;

  constructor(location: Locations, options: ControlOptions = {}) {
    this.location = location;
    this.#options = options;
    this.actor = options.actor ?? os.userInfo().username;
    this.proxyPort = options.proxyPort ?? proxyPort;
  }

  // Opened on first use, so that a command that needs neither creates no
  // directory.
  get state(): State {
    this.#state ??= new State(this.location.state, {
      baseName: this.#options.baseName,
    });
    return this.#state;
  }

  get auth(): AppAuth {
    this.#auth ??= new AppAuth(this.location.secrets, {
      clientId: this.#options.clientId,
      webUrl: this.#options.webUrl,
      apiUrl: this.#options.apiUrl,
    });
    return this.#auth;
  }

  close(): void {
    this.#state?.close();
    this.#state = undefined;
  }

  certificates(): Certificates {
    return ensureCertificates(this.location.secrets);
  }

  async health(): Promise<void> {
    await adminCall(this.location.admin, "/health", "GET");
  }

  // Whether anything accepts a connection on the admin socket, whatever it
  // answers. A missing file or one that nothing listens on (a killed daemon
  // leaves it) is no daemon. macOS refuses a connection to a listener whose
  // queue of waiting connections is full with the same ECONNREFUSED, so such
  // a daemon reads as none. Any other error throws, since reading it as "no
  // daemon" would let a second daemon remove the sockets of the first. Bun
  // reports a connection that the Seatbelt profile denies as ECONNREFUSED, so
  // the profile's rule for this connect is what keeps a denial from reading as
  // "no daemon".
  async daemonListening(): Promise<boolean> {
    const socket = this.location.admin;
    return await new Promise<boolean>((resolve, reject) => {
      const connection = net.connect({ path: socket });
      const finish = (listening: boolean): void => {
        connection.destroy();
        resolve(listening);
      };
      connection.once("connect", () => {
        finish(true);
      });
      connection.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ECONNREFUSED") {
          finish(false);
        } else {
          connection.destroy();
          reject(
            new Error(
              `cannot tell whether a gateway listens on ${socket}: ${error.code ?? "error"}`,
            ),
          );
        }
      });
    });
  }

  async pool(): Promise<PoolStatus> {
    return parsePoolStatus(
      await adminRequest(this.location.admin, "/pool", "GET", poolAnswerLimit),
    );
  }

  async fireworksKey(): Promise<FireworksKeyStatus> {
    return parseFireworksKeyStatus(
      await adminRequest(
        this.location.admin,
        "/fireworks-key",
        "GET",
        fireworksKeyAnswerLimit,
      ),
    );
  }

  async proxy(): Promise<ProxyStatus> {
    return parseProxyStatus(
      await adminRequest(
        this.location.admin,
        "/proxy",
        "GET",
        proxyAnswerLimit,
      ),
    );
  }

  async codex(): Promise<CodexStatus> {
    return parseCodexStatus(
      await adminRequest(this.location.admin, "/codex", "GET", poolAnswerLimit),
    );
  }

  async codexRemove(name: string): Promise<CodexRemoval> {
    const answer = parseCodexResult(
      await adminRequest(
        this.location.admin,
        `/codex/remove/${name}`,
        "POST",
        acknowledgementLimit,
        queuedAdminTimeout,
      ),
      ["unknown", "removed"],
    );
    if (answer.result === "removed") {
      if (
        answer.revoke !== "revoked" &&
        answer.revoke !== "failed" &&
        answer.revoke !== "not attempted"
      ) {
        throw new Error("the gateway answered with an invalid Codex result");
      }
      return { result: "removed", revoke: answer.revoke };
    }
    return answer.result === "failed"
      ? { result: "failed", message: answer.message as string }
      : { result: "unknown" };
  }

  async codexRename(from: string, to: string): Promise<CodexRename> {
    const answer = parseCodexResult(
      await adminRequest(
        this.location.admin,
        `/codex/rename/${from}/${to}`,
        "POST",
        acknowledgementLimit,
        queuedAdminTimeout,
      ),
      ["renamed", "unknown", "exists", "invalid"],
    );
    return answer.result === "failed"
      ? { result: "failed", message: answer.message as string }
      : {
          result: answer.result as "renamed" | "unknown" | "exists" | "invalid",
        };
  }

  async sync(): Promise<void> {
    await adminCall(this.location.admin, "/sync", "POST");
  }

  active(name: string): Instance {
    const instance = this.state.byName(name);
    if (!instance || instance.disabled) {
      throw new Error(`${name} is not a registered VM`);
    }
    return instance;
  }

  ensureSocketDirectory(): void {
    const directory = this.location.sockets;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) {
      throw new Error(`${directory} is not a directory`);
    }
    chmodSync(directory, 0o700);
  }

  // The daemon's profile lets it listen only in the socket directory.
  disableOutsideSocketDirectory(): Instance[] {
    const outside = this.state
      .active()
      .filter(
        (instance) => path.dirname(instance.socket) !== this.location.sockets,
      );
    for (const instance of outside) {
      this.state.disable(instance.name, this.actor);
    }
    return outside;
  }

  // The runtime removes a socket when its listener closes, so only a daemon
  // that was killed leaves one behind.
  removeStaleSockets(): string[] {
    const wanted = new Set(
      this.state
        .active()
        .filter(
          (instance) => path.dirname(instance.socket) === this.location.sockets,
        )
        .map((instance) => path.basename(instance.socket)),
    );
    const removed: string[] = [];
    for (const entry of readdirSync(this.location.sockets)) {
      if (!socketName.test(entry) || wanted.has(entry)) {
        continue;
      }
      const file = path.join(this.location.sockets, entry);
      if (!lstatSync(file).isDirectory()) {
        rmSync(file);
        removed.push(file);
      }
    }
    return removed;
  }

  // The daemon must listen on the VM's socket before the VM starts, so the
  // registration is undone when the daemon cannot be told.
  async register(name: string): Promise<Instance> {
    const socket = path.join(
      this.location.sockets,
      `github-${randomUUID()}.sock`,
    );
    let instance: Instance;
    try {
      if (Buffer.byteLength(socket) > 100) {
        throw new Error("the state directory is too long for a Unix socket");
      }
      ensureCertificates(this.location.secrets);
      this.ensureSocketDirectory();
      instance = this.state.register(name, socket, this.actor);
    } catch (error) {
      throw new RegistrationFailedHere(
        error instanceof Error ? error.message : "unknown error",
        { cause: error },
      );
    }
    try {
      await this.sync();
    } catch (error) {
      this.state.disable(name, this.actor);
      throw error;
    }
    return instance;
  }

  async disable(
    name: string,
    options: { forRemoval?: boolean } = {},
  ): Promise<TailscaleNode | null> {
    const node = this.state.disable(name, this.actor, options);
    await this.sync();
    return node;
  }

  async authorize(repository: string): Promise<void> {
    await this.auth.authorize(repository);
  }

  async prepareRepository(repository: string): Promise<Access> {
    const normalized = normalizeRepository(repository);
    const apiUrl = this.#options.apiUrl ?? defaultApiUrl;
    const response = await fetch(`${apiUrl}/repos/${normalized}`, {
      method: "HEAD",
      headers: { "User-Agent": "cog" },
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 200) return "anonymous";
    if (response.status !== 404) {
      throw new Error(
        `cannot check anonymous access to ${normalized} (HTTP ${String(response.status)})`,
      );
    }
    if (
      !this.auth.has(normalized) ||
      this.auth.load(normalized).refresh_expires_at <=
        Math.floor(Date.now() / 1000)
    ) {
      await this.auth.authorize(normalized);
    }
    await this.auth.token(normalized);
    return "authenticated";
  }

  async grant(
    name: string,
    repositoryNames: string | readonly string[],
    grant: Grant,
    prompt?: (
      userCode: string,
      verificationUri: string,
      repository: string,
    ) => Promise<void>,
  ): Promise<number> {
    const names =
      typeof repositoryNames === "string" ? [repositoryNames] : repositoryNames;
    const repositories = new Set(names.map(normalizeRepository));
    const instance = this.active(name);
    const grants = this.state.grants(instance.id);
    for (const repository of repositories) {
      if (!this.auth.has(repository)) {
        await this.auth.authorize(
          repository,
          prompt &&
            ((userCode, verificationUri) =>
              prompt(userCode, verificationUri, repository)),
        );
      }
      await this.auth.token(repository);
      grants[repository] = grant;
    }
    return this.state.update(name, instance.revision, grants, this.actor);
  }

  revoke(name: string, repositoryName: string): number {
    const repository = normalizeRepository(repositoryName);
    const instance = this.active(name);
    const grants = this.state.grants(instance.id);
    if (!Object.hasOwn(grants, repository)) {
      throw new Error(`${repository} is not granted to ${name}`);
    }
    const remaining = Object.fromEntries(
      Object.entries(grants).filter(([key]) => key !== repository),
    );
    return this.state.update(name, instance.revision, remaining, this.actor);
  }

  show(name: string): string {
    const instance = this.active(name);
    const credentials: Record<string, string> = {};
    for (const repository of Object.keys(this.state.grants(instance.id))) {
      if (!this.auth.has(repository)) {
        credentials[repository] = "missing";
        continue;
      }
      const record = this.auth.load(repository);
      credentials[repository] =
        record.refresh_expires_at <= Math.floor(Date.now() / 1000)
          ? "expired"
          : "available";
    }
    return YAML.stringify({
      ...(YAML.parse(policyDocument(this.state, instance)) as object),
      authorization: credentials,
    });
  }

  // The document for a person to edit, and the VM it describes.
  beginEdit(name: string): { instance: Instance; document: string } {
    const instance = this.active(name);
    return { instance, document: policyDocument(this.state, instance) };
  }

  async commitEdit(
    name: string,
    instance: Instance,
    content: string,
  ): Promise<number> {
    const policy = parseEdit(content, instance);
    const existing = this.state.grants(instance.id);
    for (const repository of Object.keys(policy.repositories)) {
      if (Object.hasOwn(existing, repository)) {
        continue;
      }
      if (!this.auth.has(repository)) {
        await this.auth.authorize(repository);
      }
      await this.auth.token(repository);
    }
    return this.state.update(
      name,
      policy.revision,
      policy.repositories,
      this.actor,
    );
  }

  // The VM by name, or else by ID, which still finds it after it is disabled.
  findInstance(selector: string): Instance {
    const instance = this.state.byName(selector) ?? this.state.byId(selector);
    if (!instance) {
      throw new Error(`${selector} is not a known VM`);
    }
    return instance;
  }

  // The requests and policy changes of a VM, the oldest first.
  logs(
    instance: Instance,
    limit: number,
    also: readonly string[] = [],
  ): LogRow[] {
    const recent = this.state.logs(instance.id, limit);
    const listed = new Set(recent.map((entry) => entry.id));
    const older = this.state.logsById(
      instance.id,
      also.filter((id) => !listed.has(id)),
    );
    return [
      ...[...recent, ...older].map((entry) => ({
        kind: "request" as const,
        ...entry,
      })),
      ...this.state
        .events(instance.id, limit)
        .map((entry) => ({ kind: "policy" as const, ...entry })),
    ].toSorted((left, right) => left.createdAt - right.createdAt);
  }
}
