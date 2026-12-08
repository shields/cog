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

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import type { Secret } from "../gateway/secret.ts";
import { decrypt } from "./age.ts";
import { CogError } from "./errors.ts";
import { writeAll } from "./output.ts";
import { signals } from "./proc.ts";
import { readJson, writeJson } from "./session-state.ts";
import { validObjectKey, type SessionStore } from "./session-store.ts";

const indexName = ".cog-fetch.json";

export interface FetchOutcome {
  readonly fetched: number;
  readonly current: number;
}

function readIndex(file: string): Record<string, string> {
  const raw = readJson(file);
  if (raw === undefined) {
    return {};
  }
  const damaged = new CogError(`${file} is damaged; remove it`);
  if (!raw || typeof raw !== "object" || !("etags" in raw)) {
    throw damaged;
  }
  const { etags } = raw;
  if (!etags || typeof etags !== "object" || Array.isArray(etags)) {
    throw damaged;
  }
  const index: Record<string, string> = {};
  for (const [key, etag] of Object.entries(etags)) {
    if (typeof etag !== "string") {
      throw damaged;
    }
    index[key] = etag;
  }
  return index;
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

// An object whose name is in the way of another's, or too long to write. A
// guest chooses the names, so one that needs a directory where another is a
// file must not keep the rest from being fetched; a full disk or a refused
// write is the Mac's, and stops the fetch.
class Blocked extends CogError {}

const nameErrors = new Set(["ENOTDIR", "EISDIR", "ENAMETOOLONG"]);

function placementError(error: unknown, message: string): CogError {
  const { code } = error as { code?: unknown };
  return typeof code === "string" && nameErrors.has(code)
    ? new Blocked(message)
    : new CogError(message);
}

function prepare(root: string, destination: string): void {
  if (!inside(root, destination)) {
    throw new CogError("an object key leads out of the destination directory");
  }
  let current = root;
  for (const part of path
    .relative(root, path.dirname(destination))
    .split(path.sep)) {
    if (part === "") {
      continue;
    }
    current = path.join(current, part);
    try {
      mkdirSync(current, { mode: 0o700 });
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") {
        throw placementError(error, `cannot make ${current}`);
      }
    }
    if (!lstatSync(current).isDirectory()) {
      throw new Blocked(`${current} is not a directory`);
    }
    chmodSync(current, 0o700);
  }
  if (!inside(realpathSync(root), realpathSync(path.dirname(destination)))) {
    throw new CogError("an object key leads out of the destination directory");
  }
}

function writePrivate(file: string, bytes: Uint8Array): void {
  // A fixed length, so that a file name as long as the filesystem allows still
  // has a temporary beside it.
  const temporary = path.join(
    path.dirname(file),
    `.cog-${randomBytes(6).toString("hex")}`,
  );
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    writeAll(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, file);
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // The write failed first.
      }
    }
    rmSync(temporary, { force: true });
    throw placementError(error, `cannot write ${file}`);
  }
}

export async function fetchSessions(
  store: SessionStore,
  identity: Secret,
  directory: string,
): Promise<FetchOutcome> {
  let existing: Stats | undefined;
  try {
    existing = statSync(directory);
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") {
      throw new CogError(`cannot examine ${directory}`);
    }
  }
  if (existing === undefined) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  } else if (!existing.isDirectory()) {
    throw new CogError(`${directory} is not a directory`);
  } else if ((existing.mode & 0o077) !== 0) {
    throw new CogError(
      `${directory} is open to other users; make it mode 700 or name a new directory`,
    );
  }
  const root = realpathSync(directory);
  const indexFile = path.join(root, indexName);
  const index = readIndex(indexFile);
  const objects = await signals.race(store.list());
  let fetched = 0;
  const blocked: { key: string; reason: string }[] = [];
  const placed = (key: string, place: () => void): boolean => {
    try {
      place();
      return true;
    } catch (error) {
      if (!(error instanceof Blocked)) {
        throw error;
      }
      blocked.push({ key, reason: error.message });
      return false;
    }
  };
  for (const object of objects) {
    if (!validObjectKey(object.key)) {
      throw new CogError("the store listed a key that is not valid");
    }
    if (index[object.key] === object.etag) {
      continue;
    }
    signals.check();
    const destination = path.join(root, object.key.slice(0, -".age".length));
    if (
      !placed(object.key, () => {
        prepare(root, destination);
      })
    ) {
      continue;
    }
    const ciphertext = await signals.race(store.get(object.key));
    let plaintext: Uint8Array;
    try {
      plaintext = await decrypt(ciphertext, identity);
    } catch (error) {
      throw error instanceof CogError
        ? new CogError(`${error.message}: ${object.key}`)
        : error;
    }
    if (
      !placed(object.key, () => {
        writePrivate(destination, plaintext);
      })
    ) {
      continue;
    }
    index[object.key] = object.etag;
    writeJson(indexFile, { etags: index });
    fetched++;
  }
  const [first] = blocked;
  if (first !== undefined) {
    throw new CogError(
      `${String(blocked.length)} object(s) were not fetched; the first is ${first.key}: ${first.reason}`,
    );
  }
  return { fetched, current: objects.length - fetched };
}
