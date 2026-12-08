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
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { CogError } from "./errors.ts";
import { signals } from "./proc.ts";
import { writeAll } from "./output.ts";
import type { Manifest } from "./sessions.ts";

// The state of the CLI's archive, in STATE/sessions. The gateway daemon never
// opens it.
export interface FileRecord {
  seen: number;
  uploaded: number;
}

// The recipient that the objects were encrypted to; when the key changes,
// everything is sent again.
export interface InstanceState {
  recipient: string | null;
  files: Record<string, FileRecord>;
  manifest: Manifest | null;
}

export interface VmResult {
  at: string;
  ok: boolean;
  error?: string;
}

export interface Status {
  lastAttempt: string | null;
  lastSuccess: string | null;
  vms: Record<string, VmResult>;
}

export function sessionsDirectory(state: string): string {
  return path.join(state, "sessions");
}

export function ensureDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
}

// Complete or absent, whatever the moment of a crash.
export function writeJson(file: string, value: unknown): void {
  const directory = path.dirname(file);
  const temporary = path.join(
    directory,
    `.${path.basename(file)}.${randomBytes(6).toString("hex")}`,
  );
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    writeAll(descriptor, `${JSON.stringify(value)}\n`);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, file);
    const parent = openSync(directory, "r");
    try {
      fsyncSync(parent);
    } finally {
      closeSync(parent);
    }
  } catch {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // The write failed first.
      }
    }
    rmSync(temporary, { force: true });
    throw new CogError(`cannot write ${file}`);
  }
}

export function readJson(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      return undefined;
    }
    throw new CogError(`cannot read ${file}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new CogError(`${file} is damaged; remove it`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function instanceFile(directory: string, instance: string): string {
  return path.join(directory, `${instance}.json`);
}

export function readInstance(file: string): InstanceState {
  const raw = readJson(file);
  if (raw === undefined) {
    return { recipient: null, files: {}, manifest: null };
  }
  const damaged = new CogError(`${file} is damaged; remove it`);
  if (!isRecord(raw) || !isRecord(raw.files)) {
    throw damaged;
  }
  const { recipient } = raw;
  if (
    recipient !== undefined &&
    recipient !== null &&
    typeof recipient !== "string"
  ) {
    throw damaged;
  }
  const files: Record<string, FileRecord> = {};
  for (const [name, record] of Object.entries(raw.files)) {
    if (!isRecord(record) || !count(record.seen) || !count(record.uploaded)) {
      throw damaged;
    }
    files[name] = { seen: record.seen, uploaded: record.uploaded };
  }
  const { manifest } = raw;
  if (manifest !== null && !isManifest(manifest)) {
    throw damaged;
  }
  return { recipient: recipient ?? null, files, manifest: manifest ?? null };
}

function isManifest(value: unknown): value is Manifest {
  return (
    isRecord(value) &&
    value.version === 1 &&
    value.backend === "lima" &&
    typeof value.vm === "string" &&
    typeof value.instance === "string" &&
    typeof value.updated === "string" &&
    isRecord(value.sessions)
  );
}

export function readStatus(file: string): Status {
  const raw = readJson(file);
  if (raw === undefined) {
    return { lastAttempt: null, lastSuccess: null, vms: {} };
  }
  const damaged = new CogError(`${file} is damaged; remove it`);
  if (!isRecord(raw) || !isRecord(raw.vms)) {
    throw damaged;
  }
  const time = (value: unknown): string | null => {
    if (value === null) {
      return null;
    }
    if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
      throw damaged;
    }
    return value;
  };
  const vms: Record<string, VmResult> = {};
  for (const [name, entry] of Object.entries(raw.vms)) {
    if (
      !isRecord(entry) ||
      typeof entry.at !== "string" ||
      typeof entry.ok !== "boolean" ||
      (entry.error !== undefined && typeof entry.error !== "string")
    ) {
      throw damaged;
    }
    vms[name] = {
      at: entry.at,
      ok: entry.ok,
      ...(entry.error === undefined ? {} : { error: entry.error }),
    };
  }
  return {
    lastAttempt: time(raw.lastAttempt),
    lastSuccess: time(raw.lastSuccess),
    vms,
  };
}

export function statusFile(directory: string): string {
  return path.join(directory, "status.json");
}

const pause = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

// One pull at a time. A run killed with SIGKILL leaves the lock behind, and
// the error names it.
export async function withLock<T>(
  directory: string,
  timeout: number,
  work: () => Promise<T>,
): Promise<T> {
  ensureDirectory(directory);
  const lock = path.join(directory, ".lock");
  const deadline = Date.now() + timeout;
  for (;;) {
    signals.check();
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") {
        throw new CogError(`cannot lock ${lock}`);
      }
      if (Date.now() >= deadline) {
        throw new CogError(
          `another cog sessions command holds the lock; if none is running, remove ${lock}`,
        );
      }
      await pause(100);
    }
  }
  try {
    return await work();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
