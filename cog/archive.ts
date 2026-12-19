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

import { encrypt, readRecipient } from "./age.ts";
import type { Config } from "./config.ts";
import { CogError, CommandFailed, Interrupted } from "./errors.ts";
import type { Lima } from "./lima.ts";
import { validName } from "./names.ts";
import { signals } from "./proc.ts";
import { listSessions } from "./resources.ts";
import {
  ensureDirectory,
  instanceFile,
  readInstance,
  readStatus,
  sessionsDirectory,
  statusFile,
  withLock,
  writeJson,
  type Status,
  type VmResult,
} from "./session-state.ts";
import {
  maxObjectBytes,
  validObjectKey,
  type SessionStore,
} from "./session-store.ts";
import {
  completeLines,
  manifestKey,
  mergeSessions,
  objectKey,
  parseListing,
  sessionEntries,
  transcriptPath,
  type Manifest,
} from "./sessions.ts";

export interface RegisteredInstance {
  readonly id: string;
  readonly socket: string;
}

export interface ArchiveDeps {
  readonly config: Config;
  readonly state: string;
  readonly lima: Pick<
    Lima,
    "running" | "hasGatewaySocket" | "runScript" | "readHomeFile"
  >;
  readonly instance: (name: string) => RegisteredInstance | null;
  readonly store: () => SessionStore;
  readonly now?: () => Date;
  readonly lockTimeout?: number;
  readonly vmBudget?: number;
}

export interface PullOutcome {
  readonly results: Readonly<Record<string, VmResult>>;
  readonly uploaded: Readonly<Record<string, number>>;
}

const lockTimeout = 120_000;

// A guest that is not trusted must not be able to fill the Mac's memory or hold
// the lock for good. The listing starts several processes for each transcript,
// so a home with thousands of them takes minutes.
const listingLimits = { maxBytes: 67_108_864, timeout: 600_000 };
const readLimits = { maxBytes: maxObjectBytes, timeout: 300_000 };

// No transcript is started for a VM once its reads and uploads in a pull have
// run this many milliseconds, so that a guest that answers slowly, or one
// with a backlog, holds the lock for a bounded time. Each pull saves at least
// one transcript, and the rest waits for the next.
const vmBudget = 600_000;

// An upload overwrites, so progress lost in a crash costs only sending the
// file again.
const saveInterval = 5000;

const stamp = (date: Date): string =>
  date
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replaceAll(/[-:]/g, "");

// The message of an unexpected error may quote the guest, so only its class
// and code are kept.
function describe(error: unknown): string {
  if (error instanceof CogError || error instanceof CommandFailed) {
    return error.message;
  }
  if (!(error instanceof Error)) {
    return "unexpected error";
  }
  const { code } = error as { code?: unknown };
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)
    ? `unexpected error (${error.name} ${code})`
    : `unexpected error (${error.name})`;
}

function excluded(config: Config, name: string): boolean {
  return name === config.base || name === "cog-base";
}

const notRegistered = "the VM is not registered with the gateway";

// Whether the VM is the one that the gateway registered under its name: a VM
// that someone else made under a reused name is not cog's to read.
async function registered(
  deps: ArchiveDeps,
  name: string,
): Promise<RegisteredInstance | null> {
  const instance = deps.instance(`lima:${name}`);
  if (instance === null) {
    return null;
  }
  return (await deps.lima.hasGatewaySocket(name, instance.socket))
    ? instance
    : null;
}

async function candidates(
  deps: ArchiveDeps,
  names: readonly string[] | null,
): Promise<{ name: string; instance: RegisteredInstance | string }[]> {
  const running = await deps.lima.running();
  const chosen: { name: string; instance: RegisteredInstance | string }[] = [];
  if (names !== null) {
    for (const name of names) {
      validName(name);
      if (excluded(deps.config, name)) {
        throw new CogError(`${name} is the base VM; it holds no sessions`);
      }
      if (!running.includes(name)) {
        chosen.push({ name, instance: "the VM is not running" });
        continue;
      }
      const instance = await registered(deps, name);
      chosen.push({
        name,
        instance: instance ?? notRegistered,
      });
    }
    return chosen;
  }
  for (const name of running) {
    if (excluded(deps.config, name)) {
      continue;
    }
    const instance = await registered(deps, name);
    if (instance !== null) {
      chosen.push({ name, instance });
    }
  }
  return chosen;
}

async function pullVm(
  deps: ArchiveDeps,
  recipient: string,
  name: string,
  instance: RegisteredInstance,
  now: () => Date,
): Promise<number> {
  const store = deps.store();
  const directory = sessionsDirectory(deps.state);
  const file = instanceFile(directory, instance.id);
  const state = readInstance(file);
  if (state.recipient !== recipient) {
    state.recipient = recipient;
    state.files = {};
    state.manifest = null;
  }
  const listing = parseListing(
    await deps.lima.runScript(name, listSessions, listingLimits),
  );
  const files = new Map<string, number>();
  let unnamed = 0;
  for (const entry of listing.files) {
    if (
      transcriptPath(entry.path) &&
      validObjectKey(objectKey(instance.id, entry.path))
    ) {
      files.set(entry.path, entry.size);
    } else {
      unnamed++;
    }
  }
  let uploaded = 0;
  let tooLarge = 0;
  let waiting = 0;
  let started = 0;
  let dirty = false;
  const budget = deps.vmBudget ?? vmBudget;
  const begun = performance.now();
  let written = begun;
  const save = (): void => {
    writeJson(file, state);
    dirty = false;
    written = performance.now();
  };
  try {
    for (const [relative, size] of [...files].toSorted(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      signals.check();
      const record = state.files[relative];
      if (record?.seen === size) {
        continue;
      }
      if (size > maxObjectBytes) {
        tooLarge++;
        continue;
      }
      if (started > 0 && performance.now() - begun >= budget) {
        waiting++;
        continue;
      }
      started++;
      const content = await deps.lima.readHomeFile(name, relative, readLimits);
      // The file is gone: an agent deletes sessions and Codex compresses
      // rollouts. Any other failed read throws and ends the VM's pull.
      if (content === null) {
        continue;
      }
      // A compressed rollout is only complete once it is closed, so it goes as
      // it is; a transcript still being written has a last line to leave out.
      const part = relative.endsWith(".zst") ? content : completeLines(content);
      if (part.length === 0 || record?.uploaded === part.length) {
        state.files[relative] = {
          seen: size,
          uploaded: record?.uploaded ?? 0,
          ...(record?.key === undefined ? {} : { key: record.key }),
        };
        dirty = true;
        continue;
      }
      // R2 keeps no versions and the Worker has no delete route, so content
      // that is shorter than what was uploaded goes to a key of its own
      // instead of overwriting the longer object.
      let versioned = record?.key;
      if (record !== undefined && part.length < record.uploaded) {
        versioned = objectKey(
          instance.id,
          `versions/${stamp(now())}/${relative}`,
        );
        if (!validObjectKey(versioned)) {
          unnamed++;
          continue;
        }
      }
      const ciphertext = await encrypt(part, recipient);
      if (ciphertext.length > maxObjectBytes) {
        tooLarge++;
        continue;
      }
      await signals.race(
        store.put(versioned ?? objectKey(instance.id, relative), ciphertext),
      );
      state.files[relative] = {
        seen: size,
        uploaded: part.length,
        ...(versioned === undefined ? {} : { key: versioned }),
      };
      dirty = true;
      uploaded++;
      if (performance.now() - written >= saveInterval) {
        save();
      }
    }
  } catch (error) {
    if (dirty) {
      try {
        save();
      } catch (writeError) {
        throw error instanceof Interrupted ? error : writeError;
      }
    }
    throw error;
  }
  const previous = state.manifest;
  const sessions = mergeSessions(
    previous?.sessions ?? {},
    sessionEntries(listing.sessions),
  );
  if (
    previous === null ||
    JSON.stringify(previous.sessions) !== JSON.stringify(sessions)
  ) {
    const manifest: Manifest = {
      version: 1,
      backend: "lima",
      vm: name,
      instance: instance.id,
      updated: now().toISOString(),
      sessions,
    };
    await signals.race(
      store.put(
        manifestKey(instance.id),
        await encrypt(
          new TextEncoder().encode(JSON.stringify(manifest)),
          recipient,
        ),
      ),
    );
    state.manifest = manifest;
    dirty = true;
  }
  if (dirty) {
    save();
  }
  const skipped = [
    ...(tooLarge > 0
      ? [
          `${String(tooLarge)} transcript(s) are too large to archive; the limit is ${String(maxObjectBytes / 1_048_576)} MiB`,
        ]
      : []),
    ...(unnamed > 0
      ? [`${String(unnamed)} transcript(s) have names that cannot be archived`]
      : []),
    ...(waiting > 0
      ? [`${String(waiting)} transcript(s) are left for the next pull`]
      : []),
  ];
  if (skipped.length > 0) {
    throw new CogError(skipped.join("; "));
  }
  return uploaded;
}

export async function pull(
  deps: ArchiveDeps,
  names: readonly string[] | null,
): Promise<PullOutcome> {
  const recipient = readRecipient(deps.config);
  if (recipient === null) {
    throw new CogError(
      "sessions are not configured; run cog sessions key new or cog sessions key import",
    );
  }
  const store = deps.store();
  const now = deps.now ?? (() => new Date());
  const directory = sessionsDirectory(deps.state);
  return await withLock(
    directory,
    deps.lockTimeout ?? lockTimeout,
    async () => {
      const chosen = await candidates(deps, names);
      const statusPath = statusFile(directory);
      const status: Status = readStatus(statusPath);
      status.lastAttempt = now().toISOString();
      if (names === null) {
        status.vms = {};
      }
      const results: Record<string, VmResult> = {};
      const uploaded: Record<string, number> = {};
      for (const { name, instance: found } of chosen) {
        signals.check();
        let result: VmResult;
        try {
          if (typeof found === "string") {
            throw new CogError(found);
          }
          // The VMs before this one can take minutes, and `cog rm
          // --discard-sessions` and `cog new` take no lock, so the VM under
          // this name may be another one by now.
          const instance = await registered(deps, name);
          if (instance === null) {
            throw new CogError(notRegistered);
          }
          uploaded[name] = await pullVm(
            { ...deps, store: () => store },
            recipient,
            name,
            instance,
            now,
          );
          result = { at: now().toISOString(), ok: true };
        } catch (error) {
          if (error instanceof Interrupted) {
            throw error;
          }
          result = {
            at: now().toISOString(),
            ok: false,
            error: describe(error),
          };
        }
        results[name] = result;
        status.vms[name] = result;
        ensureDirectory(directory);
        writeJson(statusPath, status);
      }
      if (names === null && Object.values(results).every((r) => r.ok)) {
        status.lastSuccess = now().toISOString();
      }
      writeJson(statusPath, status);
      return { results, uploaded };
    },
  );
}

export const stoppedMessage = (name: string): string =>
  `${name} is stopped; start it with limactl start ${name} so cog can save its sessions, or pass --discard-sessions`;

export async function saveBeforeRemoval(
  deps: ArchiveDeps,
  name: string,
): Promise<void> {
  const instance = await registered(deps, name);
  if (instance === null) {
    return;
  }
  if (!(await deps.lima.running()).includes(name)) {
    throw new CogError(stoppedMessage(name));
  }
  const { results } = await pull(deps, [name]);
  const result = results[name];
  if (!result?.ok) {
    throw new CogError(
      `cannot save the sessions of ${name}: ${result?.error ?? "unknown failure"}; --discard-sessions deletes it without saving them`,
    );
  }
}
