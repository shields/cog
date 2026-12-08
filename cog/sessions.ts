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

import { CogError } from "./errors.ts";

export type Agent = "claude" | "codex";

export interface GuestFile {
  readonly path: string;
  readonly size: number;
}

export interface GuestSession {
  readonly agent: Agent;
  readonly id: string;
  readonly cwd: string | null;
  readonly origin: string | null;
}

export interface Repository {
  readonly repository: string | null;
  readonly source: "origin" | "path" | null;
}

export interface ManifestSession {
  readonly agent: Agent;
  readonly cwd: string | null;
  readonly repository: string | null;
  readonly source: "origin" | "path" | null;
}

export interface Manifest {
  readonly version: 1;
  readonly backend: "lima";
  readonly vm: string;
  readonly instance: string;
  readonly updated: string;
  readonly sessions: Readonly<Record<string, ManifestSession>>;
}

const component = /^[A-Za-z0-9._-]+$/;

// A loop, since a pattern that ends in $ takes time that grows with the square
// of a run of slashes inside the guest's text.
function withoutTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.codePointAt(end - 1) === 0x2f) {
    end--;
  }
  return text.slice(0, end);
}

function ownerAndRepository(pathname: string): string | null {
  const parts = withoutTrailingSlashes(pathname.replace(/^\/+/, ""))
    .replace(/\.git$/, "")
    .split("/");
  const [owner, name] = parts;
  return parts.length !== 2 ||
    owner === undefined ||
    name === undefined ||
    !component.test(owner) ||
    !component.test(name) ||
    owner === "." ||
    owner === ".." ||
    name === "." ||
    name === ".."
    ? null
    : `${owner}/${name}`;
}

// host/owner/repo with the host in lower case and no userinfo, which can hold
// a token. Null for anything that does not parse as one of the forms of a git
// remote.
export function repositoryFromOrigin(origin: string): string | null {
  const text = origin.trim();
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text)) {
    const url = URL.parse(text);
    if (url === null || url.hostname === "") {
      return null;
    }
    const name = ownerAndRepository(decodeSafely(url.pathname));
    return name === null ? null : `${url.hostname.toLowerCase()}/${name}`;
  }
  const scp = /^(?:[^@/\s]+@)?([^:/\s@]+):(?!\/\/)(.+)$/.exec(text);
  if (scp?.[1] === undefined || scp[2] === undefined) {
    return null;
  }
  const name = ownerAndRepository(scp[2]);
  return name === null ? null : `${scp[1].toLowerCase()}/${name}`;
}

function decodeSafely(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return "";
  }
}

const pathRule =
  /(?:^|\/)src\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(?:\/|$)/;

export function repositoryOf(
  origin: string | null,
  cwd: string | null,
): Repository {
  if (origin !== null) {
    const repository = repositoryFromOrigin(origin);
    if (repository !== null) {
      return { repository, source: "origin" };
    }
  }
  const match = cwd === null ? null : pathRule.exec(cwd);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const name = ownerAndRepository(`${match[1]}/${match[2]}`);
    if (name !== null) {
      return { repository: `github.com/${name}`, source: "path" };
    }
  }
  return { repository: null, source: null };
}

const newline = 0x0a;

// Up to and including the last newline: what follows is a line that the agent
// has not finished writing.
export function completeLines(bytes: Uint8Array): Uint8Array {
  const last = bytes.lastIndexOf(newline);
  return bytes.subarray(0, last + 1);
}

export function mergeSessions(
  previous: Readonly<Record<string, ManifestSession>>,
  found: Readonly<Record<string, ManifestSession>>,
): Record<string, ManifestSession> {
  const merged: Record<string, ManifestSession> = { ...previous };
  for (const [id, session] of Object.entries(found)) {
    const old = Object.hasOwn(previous, id) ? previous[id] : undefined;
    merged[id] =
      old === undefined
        ? session
        : {
            agent: session.agent,
            cwd: session.cwd ?? old.cwd,
            ...(session.repository === null
              ? { repository: old.repository, source: old.source }
              : { repository: session.repository, source: session.source }),
          };
  }
  return merged;
}

export function sessionEntries(
  sessions: readonly GuestSession[],
): Record<string, ManifestSession> {
  const entries: Record<string, ManifestSession> = {};
  for (const session of sessions) {
    const { repository, source } = repositoryOf(session.origin, session.cwd);
    entries[session.id] = {
      agent: session.agent,
      cwd: session.cwd,
      repository,
      source,
    };
  }
  return entries;
}

const bad = (): CogError =>
  new CogError("the guest listing of transcripts is not valid");

function stringOrNull(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw bad();
  }
  return value;
}

// The guest is not trusted: nothing it prints is used before its shape is
// checked, and no error quotes it.
export function parseListing(text: string): {
  files: GuestFile[];
  sessions: GuestSession[];
} {
  const files: GuestFile[] = [];
  const sessions: GuestSession[] = [];
  for (const line of text.split("\n")) {
    if (line === "") {
      continue;
    }
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      throw bad();
    }
    if (!entry || typeof entry !== "object") {
      throw bad();
    }
    const record = entry as Record<string, unknown>;
    if (record.type === "file") {
      const { path, size } = record;
      if (
        typeof path !== "string" ||
        typeof size !== "number" ||
        !Number.isSafeInteger(size) ||
        size < 0
      ) {
        throw bad();
      }
      files.push({ path, size });
    } else if (record.type === "session") {
      const { agent, id } = record;
      if (
        (agent !== "claude" && agent !== "codex") ||
        typeof id !== "string" ||
        !/^[A-Za-z0-9._-]{1,200}$/.test(id) ||
        id === "__proto__"
      ) {
        throw bad();
      }
      sessions.push({
        agent,
        id,
        cwd: stringOrNull(record.cwd),
        origin: stringOrNull(record.origin),
      });
    } else {
      throw bad();
    }
  }
  return { files, sessions };
}

const transcriptRoots = [".claude/projects/", ".codex/sessions/"];
const segment = /^[A-Za-z0-9._@+=,-]+$/;

// A path that the listing script cannot produce means a tampered listing and
// fails the VM. A name outside the alphabet that the Worker accepts and that
// needs no quoting in a shell is only skipped, since an agent can choose it.
export function transcriptPath(path: string): boolean {
  const segments = path.split("/");
  if (
    transcriptRoots.every((root) => !path.startsWith(root)) ||
    !/\.jsonl(?:\.zst)?$/.test(path) ||
    segments.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new CogError(
      "a transcript path in the guest listing is not archivable",
    );
  }
  return segments.every((part) => segment.test(part));
}

export function objectKey(instance: string, path: string): string {
  return `lima/${instance}/${path}.age`;
}

export function manifestKey(instance: string): string {
  return `lima/${instance}/sessions.json.age`;
}
