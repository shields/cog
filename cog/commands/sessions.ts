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

import { locations, type Control } from "../../gateway/control.ts";
import type { Secret } from "../../gateway/secret.ts";
import {
  generateIdentity,
  isConfigured,
  parseIdentity,
  readRecipient,
  recipientFile,
  recipientOf,
  writeRecipient,
} from "../age.ts";
import {
  pull,
  saveBeforeRemoval,
  type ArchiveDeps,
  type RegisteredInstance,
} from "../archive.ts";
import { fetchSessions } from "../fetch.ts";
import { CogError } from "../errors.ts";
import {
  keychainAccount,
  keychainService,
  macKeychain,
  type Keychain,
} from "../keychain.ts";
import { note, say } from "../output.ts";
import { signals } from "../proc.ts";
import { promptSecretLine } from "../secrets.ts";
import { readStatus, sessionsDirectory, statusFile } from "../session-state.ts";
import { connectStore, type SessionStore } from "../session-store.ts";
import type { Config, Env } from "../config.ts";
import type { Context } from "./context.ts";
import type { SessionHooks } from "./lifecycle.ts";

const usage = `usage: cog sessions key new|show
       cog sessions key import [--replace]
       cog sessions pull [NAME...] [--if-configured]
       cog sessions fetch DIR
       cog sessions status`;

const notConfigured =
  "sessions are not configured; run cog sessions key new or cog sessions key import";

export interface SessionsOptions {
  readonly keychain?: Keychain;
  readonly store?: (config: Config) => SessionStore;
  readonly now?: () => Date;
  readonly vmBudget?: number;
}

export type SessionsContext = Pick<Context, "config" | "env" | "lima"> & {
  readonly gateway: () => Pick<Control, "state">;
};

export const staleAfter = 45 * 60_000;

// Reads the gateway database directly, since State has no accessor that
// includes disabled rows.
function latest(
  context: SessionsContext,
): (name: string) => RegisteredInstance | null {
  return (name) => {
    const row = context
      .gateway()
      .state.db.prepare(
        "SELECT id, socket FROM instances WHERE name = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(name) as { id: string; socket: string } | undefined;
    return row === undefined ? null : { id: row.id, socket: row.socket };
  };
}

function archiveDeps(
  context: SessionsContext,
  options: SessionsOptions,
): ArchiveDeps {
  return {
    config: context.config,
    state: locations(context.env).state,
    lima: context.lima,
    instance: latest(context),
    store: () => (options.store ?? connectStore)(context.config),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.vmBudget === undefined ? {} : { vmBudget: options.vmBudget }),
  };
}

function statusPathOf(env: Env): string {
  return statusFile(sessionsDirectory(locations(env).state));
}

// The recipients of the key that the archive has now. A recipient file or an
// item that does not parse encrypted nothing, so it is not one.
async function heldRecipients(
  config: Config,
  keychain: Keychain,
): Promise<string[]> {
  const held: string[] = [];
  try {
    const recipient = readRecipient(config);
    if (recipient !== null) {
      held.push(recipient);
    }
  } catch (error) {
    if (!(error instanceof CogError)) {
      throw error;
    }
  }
  const identity = await keychain.load();
  if (identity !== null) {
    try {
      held.push(await recipientOf(await parseIdentity(identity.reveal())));
    } catch (error) {
      if (!(error instanceof CogError)) {
        throw error;
      }
    }
  }
  return held;
}

async function keyCommand(
  args: readonly string[],
  context: SessionsContext & Pick<Context, "config">,
  options: SessionsOptions,
): Promise<void> {
  const { config } = context;
  const keychain = options.keychain ?? macKeychain();
  const [action, ...extra] = args;
  const replace =
    action === "import" && extra.length === 1 && extra[0] === "--replace";
  if (extra.length > 0 && !replace) {
    throw new CogError(usage);
  }
  switch (action) {
    case "new": {
      if (isConfigured(config)) {
        throw new CogError(
          `${recipientFile(config)} exists; the archive already has a key`,
        );
      }
      if ((await keychain.load()) !== null) {
        throw new CogError(
          "the keychain already holds an age identity for the archive; run cog sessions key import to use it",
        );
      }
      const identity = await generateIdentity();
      const recipient = await recipientOf(identity);
      // The identity goes first: a kill between the two steps must not leave
      // an archive that is on with a key that nobody holds.
      await keychain.store(identity);
      writeRecipient(config, recipient);
      say(recipient);
      say(
        `Save the identity in your password manager: run\n  security find-generic-password -s ${keychainService} -a ${keychainAccount} -w | pbcopy\nand paste it there; without it the archive cannot be read.`,
      );
      return;
    }
    case "import": {
      const line = await promptSecretLine(
        config.promptInput,
        "Paste the age identity (no echo), then press Enter: ",
        "age identity",
      );
      const identity = await parseIdentity(line.reveal());
      const recipient = await recipientOf(identity);
      if (
        !replace &&
        (await heldRecipients(config, keychain)).some(
          (held) => held !== recipient,
        )
      ) {
        throw new CogError(
          "the archive has a different key, and only it reads what was saved under it; run cog sessions key import --replace to replace it",
        );
      }
      await keychain.store(identity);
      writeRecipient(config, recipient);
      say(recipient);
      return;
    }
    case "show": {
      const recipient = readRecipient(config);
      if (recipient === null) {
        throw new CogError(notConfigured);
      }
      say(recipient);
      return;
    }
    default:
      throw new CogError(usage);
  }
}

async function pullCommand(
  args: readonly string[],
  context: SessionsContext,
  options: SessionsOptions,
): Promise<number> {
  const names: string[] = [];
  let ifConfigured = false;
  for (const argument of args) {
    if (argument === "--if-configured") {
      ifConfigured = true;
    } else if (argument.startsWith("-")) {
      throw new CogError(usage);
    } else {
      names.push(argument);
    }
  }
  if (!isConfigured(context.config)) {
    if (ifConfigured) {
      return 0;
    }
    throw new CogError(notConfigured);
  }
  signals.install();
  try {
    const { results, uploaded } = await pull(
      archiveDeps(context, options),
      names.length === 0 ? null : names,
    );
    signals.check();
    let failed = false;
    for (const [name, result] of Object.entries(results)) {
      if (result.ok) {
        const count = uploaded[name] ?? 0;
        if (count > 0) {
          say(`cog: saved ${String(count)} transcript(s) of ${name}`);
        }
      } else {
        failed = true;
        note(`cog: sessions of ${name} not saved: ${result.error ?? "failed"}`);
      }
    }
    return failed ? 1 : 0;
  } finally {
    signals.uninstall();
  }
}

async function fetchCommand(
  args: readonly string[],
  context: SessionsContext,
  options: SessionsOptions,
): Promise<void> {
  const [directory, ...extra] = args;
  if (
    directory === undefined ||
    directory === "" ||
    directory.startsWith("-") ||
    extra.length > 0
  ) {
    throw new CogError("usage: cog sessions fetch DIR");
  }
  const held = await (options.keychain ?? macKeychain()).load();
  if (held === null) {
    throw new CogError(
      "the keychain has no age identity; run cog sessions key import",
    );
  }
  let identity: Secret;
  try {
    identity = await parseIdentity(held.reveal());
  } catch (error) {
    if (!(error instanceof CogError)) {
      throw error;
    }
    throw new CogError(
      "the keychain item is not an age identity; run cog sessions key import",
    );
  }
  const store = (options.store ?? connectStore)(context.config);
  signals.install();
  try {
    const { fetched, current } = await fetchSessions(
      store,
      identity,
      directory,
    );
    signals.check();
    say(
      `cog: fetched ${String(fetched)} object(s), ${String(current)} already current`,
    );
  } finally {
    signals.uninstall();
  }
}

function statusCommand(context: SessionsContext): void {
  const { config, env } = context;
  const recipient = isConfigured(config) ? readRecipient(config) : null;
  if (recipient === null) {
    say("configured: no");
    return;
  }
  say("configured: yes");
  say(`recipient: ${recipient}`);
  const status = readStatus(statusPathOf(env));
  say(`last attempt: ${status.lastAttempt ?? "never"}`);
  say(`last success: ${status.lastSuccess ?? "never"}`);
  for (const [name, result] of Object.entries(status.vms)) {
    say(
      result.ok
        ? `${name}: saved at ${result.at}`
        : `${name}: failed at ${result.at}: ${result.error ?? "failed"}`,
    );
  }
}

export async function sessionsCommand(
  args: readonly string[],
  context: SessionsContext,
  options: SessionsOptions = {},
): Promise<number> {
  const [verb, ...rest] = args;
  switch (verb) {
    case "key":
      await keyCommand(rest, context, options);
      return 0;
    case "pull":
      return await pullCommand(rest, context, options);
    case "fetch":
      await fetchCommand(rest, context, options);
      return 0;
    case "status":
      if (rest.length > 0) {
        throw new CogError(usage);
      }
      statusCommand(context);
      return 0;
    default:
      throw new CogError(usage);
  }
}

export function sessionHooks(
  context: SessionsContext,
  options: SessionsOptions = {},
): SessionHooks {
  return {
    configured: () => isConfigured(context.config),
    save: async (name) => {
      signals.install();
      try {
        await saveBeforeRemoval(archiveDeps(context, options), name);
        signals.check();
      } finally {
        signals.uninstall();
      }
    },
    staleNote: () => {
      if (!isConfigured(context.config)) {
        return null;
      }
      const now = (options.now ?? (() => new Date()))().getTime();
      const { lastSuccess } = readStatus(statusPathOf(context.env));
      const saved = lastSuccess === null ? NaN : Date.parse(lastSuccess);
      return !Number.isNaN(saved) && now - saved <= staleAfter
        ? null
        : `cog: sessions were last saved ${lastSuccess ?? "never"}; see cog sessions status`;
    },
  };
}
