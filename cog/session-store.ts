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

import {
  cloudFetch,
  connectionFiles,
  readConnection,
  tokenRefused,
} from "./cloud-connection.ts";
import type { Config } from "./config.ts";
import { CogError } from "./errors.ts";

export interface StoredObject {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly uploaded: string;
}

export interface SessionStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  list(prefix?: string): Promise<StoredObject[]>;
}

export const maxObjectBytes = 104_857_600;

const keyPattern =
  /^(?:lima|cloudflare)\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/(.+\.age)$/;
const segmentPattern = /^[A-Za-z0-9._@+=,-]+$/;

export function validObjectKey(key: string): boolean {
  const segments = keyPattern.exec(key)?.[1]?.split("/");
  return (
    key.length <= 1024 &&
    segments?.every(
      (segment) =>
        segment !== "." && segment !== ".." && segmentPattern.test(segment),
    ) === true
  );
}

export function validObjectPrefix(prefix: string): boolean {
  return (
    prefix.length <= 1024 &&
    prefix
      .split("/")
      .every(
        (segment, index, segments) =>
          segment !== "." &&
          segment !== ".." &&
          (segment !== "" || index === segments.length - 1) &&
          /^[A-Za-z0-9._@+=,-]*$/.test(segment),
      )
  );
}

const transferTimeout = 300_000;
const listTimeout = 30_000;

function route(key: string): string {
  return `/sessions/objects/${key.split("/").map(encodeURIComponent).join("/")}`;
}

export function connectStore(config: Config): SessionStore {
  const { urlFile, tokenFile } = connectionFiles(config);
  const connection = readConnection(urlFile, tokenFile);
  const { endpoint, token } = connection;
  const request = async (
    method: string,
    target: string,
    options: { body?: Uint8Array; timeout: number; mayBeMissing?: true },
  ): Promise<Response> => {
    let response: Response;
    try {
      response = await cloudFetch(`${endpoint}${target}`, {
        method,
        headers: {
          authorization: `Bearer ${token.reveal()}`,
          ...(options.body === undefined
            ? {}
            : { "content-type": "application/octet-stream" }),
        },
        ...(options.body === undefined
          ? {}
          : { body: new Blob([Buffer.from(options.body)]) }),
        redirect: "error",
        signal: AbortSignal.timeout(options.timeout),
      });
    } catch {
      throw new CogError("Cloudflare session store request failed");
    }
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // The status below is what failed.
      }
      if (response.status === 401) {
        throw new CogError(tokenRefused(connection));
      }
      if (response.status === 404 && options.mayBeMissing !== true) {
        throw new CogError(
          `the Worker at ${endpoint} has no session store; deploy this version of it with cloudflare/deploy.sh, or save its URL with cog cloud config`,
        );
      }
      throw new CogError(
        `Cloudflare session store request failed with HTTP ${String(response.status)}`,
      );
    }
    return response;
  };
  return {
    put: async (key, bytes) => {
      if (!validObjectKey(key)) {
        throw new CogError("not a valid session object key");
      }
      if (bytes.length === 0 || bytes.length > maxObjectBytes) {
        throw new CogError("a session object is empty or too large");
      }
      await request("PUT", route(key), {
        body: bytes,
        timeout: transferTimeout,
      });
    },
    get: async (key) => {
      if (!validObjectKey(key)) {
        throw new CogError("not a valid session object key");
      }
      const response = await request("GET", route(key), {
        timeout: transferTimeout,
        mayBeMissing: true,
      });
      try {
        return new Uint8Array(await response.arrayBuffer());
      } catch {
        throw new CogError("Cloudflare session store request failed");
      }
    },
    list: async (prefix) => {
      if (prefix !== undefined && !validObjectPrefix(prefix)) {
        throw new CogError("not a valid session object prefix");
      }
      const objects: StoredObject[] = [];
      const cursors = new Set<string>();
      let cursor: string | null = null;
      do {
        const query = new URLSearchParams();
        if (prefix !== undefined && prefix !== "") {
          query.set("prefix", prefix);
        }
        if (cursor !== null) {
          query.set("cursor", cursor);
        }
        const suffix = query.size === 0 ? "" : `?${query.toString()}`;
        const response = await request("GET", `/sessions/objects${suffix}`, {
          timeout: listTimeout,
        });
        let reply: unknown;
        try {
          reply = await response.json();
        } catch {
          throw new CogError("Cloudflare returned invalid JSON");
        }
        const page = parsePage(reply);
        if (JSON.stringify(reply).includes(token.reveal())) {
          throw new CogError("Cloudflare returned the admin token");
        }
        objects.push(...page.objects);
        cursor = page.cursor;
        if (cursor !== null) {
          if (cursors.has(cursor)) {
            throw new CogError("Cloudflare repeated a list cursor");
          }
          cursors.add(cursor);
        }
      } while (cursor !== null);
      return objects;
    },
  };
}

function parsePage(reply: unknown): {
  objects: StoredObject[];
  cursor: string | null;
} {
  const invalid = new CogError("Cloudflare returned an invalid object list");
  if (!reply || typeof reply !== "object") {
    throw invalid;
  }
  const { objects, cursor } = reply as { objects?: unknown; cursor?: unknown };
  if (
    !Array.isArray(objects) ||
    (cursor !== null && typeof cursor !== "string")
  ) {
    throw invalid;
  }
  const parsed = objects.map((entry: unknown): StoredObject => {
    if (!entry || typeof entry !== "object") {
      throw invalid;
    }
    const { key, size, etag, uploaded } = entry as Record<string, unknown>;
    if (
      typeof key !== "string" ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      typeof etag !== "string" ||
      typeof uploaded !== "string"
    ) {
      throw invalid;
    }
    return { key, size, etag, uploaded };
  });
  return { objects: parsed, cursor };
}
