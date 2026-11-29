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
  type BigIntStats,
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  type Stats,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { CogError, Interrupted } from "../errors.ts";

export function code(error: unknown): string {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : "unknown error";
}

export function lstatOrNull(file: string, bigint: true): BigIntStats | null;
export function lstatOrNull(file: string): Stats | null;
export function lstatOrNull(
  file: string,
  bigint = false,
): Stats | BigIntStats | null {
  try {
    return lstatSync(file, { bigint });
  } catch (error) {
    if (code(error) === "ENOENT") {
      return null;
    }
    throw new CogError(`cannot inspect ${file} (${code(error)})`);
  }
}

export function createDirectory(directory: string): void {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
  } catch (error) {
    throw new CogError(
      `cannot create ${directory} (${code(error)}); nothing was changed`,
    );
  }
}

export function attempt(cleanup: () => void): void {
  try {
    cleanup();
  } catch {
    // The write failed first, and its error is the one that is reported.
  }
}

const heldSignals = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

// The work is synchronous, so a signal handler cannot run inside it; the
// handlers keep the default action from killing the process between its first
// and its last step (a temporary's creation and its unlink, or a rename's link
// and its unlink), and the signal takes effect afterwards. A signal that
// arrives during the work is dispatched on a later turn of the event loop, so
// the handlers stay until one has passed.
export async function holdingSignals(work: () => void): Promise<void> {
  const received: { status: number | null } = { status: null };
  const handlers = new Map<string, () => void>();
  for (const [name, status] of Object.entries(heldSignals)) {
    const handler = (): void => {
      received.status ??= status;
    };
    handlers.set(name, handler);
    process.on(name, handler);
  }
  let failure: { error: unknown } | undefined;
  try {
    try {
      work();
    } catch (error) {
      failure = { error };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  } finally {
    for (const [name, handler] of handlers) {
      process.off(name, handler);
    }
  }
  if (received.status !== null) {
    throw new Interrupted(received.status);
  }
  if (failure !== undefined) {
    throw failure.error;
  }
}

const defaultStrayTemporary = /^\.[a-z0-9-]+\.[0-9a-f]{12}$/;
const strayAgeMs = 60_000;

// A SIGKILL or a power loss can leave a temporary that holds a token. One
// younger than a minute may belong to an add in progress. The entry that rm was
// asked for is left to rm, which reports its removal.
export function removeStrayTemporaries(
  directory: string,
  keep = "",
  strayTemporary = defaultStrayTemporary,
): void {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if (code(error) === "ENOENT") {
      return;
    }
    throw new CogError(`cannot read ${directory} (${code(error)})`);
  }
  const now = Date.now();
  for (const name of names) {
    if (name === keep || !strayTemporary.test(name)) {
      continue;
    }
    const file = path.join(directory, name);
    const status = lstatOrNull(file);
    if (
      status === null ||
      !status.isFile() ||
      now - status.mtimeMs < strayAgeMs
    ) {
      continue;
    }
    try {
      unlinkSync(file);
    } catch (error) {
      if (code(error) !== "ENOENT") {
        throw new CogError(
          `cannot remove the stray temporary file ${file} (${code(error)})`,
        );
      }
    }
  }
}
