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
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { AccountState, Window } from "../../gateway/codex.ts";
import {
  chatgptPlanType,
  loginProblem,
  personalPlans,
} from "../../gateway/codex.ts";
import { compareCodeUnits } from "../../gateway/policy.ts";
import { Secret } from "../../gateway/secret.ts";
import type { Control } from "../../gateway/control.ts";
import { CogError } from "../errors.ts";
import { signals } from "../proc.ts";
import { toBytes } from "../secrets.ts";
import { writeAll } from "../output.ts";
import {
  attempt,
  code,
  createDirectory,
  holdingSignals,
  lstatOrNull,
  removeStrayTemporaries,
} from "./account-files.ts";

export type CodexGateway = Pick<
  Control,
  "location" | "sync" | "codex" | "codexRemove" | "codexRename"
>;

export interface CodexContext {
  readonly config: { readonly home: string };
  readonly gateway: () => CodexGateway;
}

export interface CodexIo {
  readonly say: (text: string) => void;
  readonly link: (existing: string, created: string) => void;
  readonly close: (descriptor: number) => void;
}

const provider = "codex";
const groupOrOther = 0o077;
const authLimit = 1_048_576;
const strayTemporary = /^\.[a-z0-9-]+\.json\.[0-9a-f]{12}$/;
const recordName = /^([a-z0-9][a-z0-9-]{0,31})\.json$/;
const loginDirectory = /^\.codex-login-[0-9a-f]{8}$/;
const staleLoginMs = 60 * 60_000;
const recordTemporary = /^[a-z0-9][a-z0-9-]{0,31}\.json\.[0-9]+\.[0-9]+\.tmp$/;

function directoryProblem(directory: string): void {
  const status = lstatOrNull(directory);
  if (status === null) {
    return;
  }
  if (!status.isDirectory()) {
    throw new CogError(
      "the Codex login location is not a real directory; nothing was changed",
    );
  }
  if ((status.mode & groupOrOther) !== 0) {
    throw new CogError(
      "the Codex login directory is accessible to group or other; nothing was changed",
    );
  }
}

function exists(name: string): CogError {
  return new CogError(
    `account ${name} already exists; run cog account rm ${provider} ${name} first`,
  );
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

// The environment is exactly what the login needs, so that no proxy key and no
// CODEX_* override reaches it.
async function runLogin(
  home: string,
  login: string,
  program: string,
): Promise<void> {
  signals.install();
  try {
    signals.check();
    let child: ReturnType<typeof Bun.spawn>;
    try {
      child = Bun.spawn([program, "login"], {
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
        env: {
          HOME: home,
          PATH: process.env.PATH ?? "",
          TERM: process.env.TERM ?? "dumb",
          CODEX_HOME: login,
        },
      });
    } catch {
      throw new CogError("cannot run codex");
    }
    let status: number;
    try {
      status = await signals.race(child.exited);
    } catch (error) {
      child.kill();
      await child.exited;
      throw error;
    }
    await signals.settle();
    signals.check(
      typeof child.signalCode === "string" ? child.signalCode : null,
    );
    if (status !== 0) {
      throw new CogError(
        `codex login failed with status ${String(status)}; nothing was saved`,
      );
    }
  } finally {
    signals.uninstall();
  }
}

interface Login {
  accountId: string;
  accessToken: Secret;
  refreshToken: Secret;
}

function readLogin(login: string): Login {
  const file = path.join(login, "auth.json");
  let text: string;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const status = fstatSync(descriptor);
    if (!status.isFile() || status.size > authLimit) {
      throw new CogError(
        "codex login left an auth.json that is not a regular file of a usable size; nothing was saved",
      );
    }
    text = readFileSync(descriptor, "utf8");
  } catch (error) {
    if (error instanceof CogError) {
      throw error;
    }
    throw new CogError(
      code(error) === "ENOENT"
        ? "codex login left no auth.json, so no login was saved; check that cli_auth_credentials_store is file"
        : "cannot read the auth.json that codex login left; nothing was saved",
    );
  } finally {
    const opened = descriptor;
    if (opened !== undefined) {
      attempt(() => {
        closeSync(opened);
      });
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CogError("the auth.json that codex login left is not JSON");
  }
  const tokens: unknown =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>).tokens
      : undefined;
  const fields =
    typeof tokens === "object" && tokens !== null
      ? (tokens as Record<string, unknown>)
      : {};
  const { access_token, refresh_token, account_id } = fields;
  if (
    typeof access_token !== "string" ||
    typeof refresh_token !== "string" ||
    typeof account_id !== "string"
  ) {
    throw new CogError(
      "the auth.json that codex login left has no ChatGPT login (access token, refresh token and account ID); sign in with ChatGPT, not an API key",
    );
  }
  const result = {
    accountId: account_id,
    accessToken: new Secret(access_token),
    refreshToken: new Secret(refresh_token),
  };
  const problem = loginProblem(result);
  if (problem !== null) {
    throw new CogError(
      `${problem} in the auth.json that codex login left cannot be used by the gateway; nothing was saved`,
    );
  }
  return result;
}

function checkPlan(accessToken: Secret): string {
  const plan = chatgptPlanType(accessToken);
  if (plan === null) {
    throw new CogError(
      "the login names no ChatGPT plan, so it cannot be told from a workspace login; nothing was saved",
    );
  }
  if (!personalPlans.has(plan)) {
    throw new CogError(
      `the login's plan is ${JSON.stringify(plan.slice(0, 40))}, and only personal plans (${[...personalPlans].join(", ")}) are accepted, since a workspace login needs routing that the gateway does not send; nothing was saved`,
    );
  }
  return plan;
}

function writeRecord(
  io: CodexIo,
  directory: string,
  name: string,
  login: Login,
): void {
  const entry = path.join(directory, `${name}.json`);
  const temporary = path.join(
    directory,
    `.${name}.json.${randomBytes(6).toString("hex")}`,
  );
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    fchmodSync(descriptor, 0o600);
    writeAll(
      descriptor,
      toBytes(
        `${JSON.stringify({
          version: 1,
          account_id: login.accountId,
          access_token: login.accessToken.reveal(),
          refresh_token: login.refreshToken.reveal(),
        })}\n`,
      ),
    );
    fsyncSync(descriptor);
    const written = descriptor;
    descriptor = undefined;
    io.close(written);
    io.link(temporary, entry);
  } catch (error) {
    const unclosed = descriptor;
    if (unclosed !== undefined) {
      attempt(() => {
        io.close(unclosed);
      });
    }
    attempt(() => {
      unlinkSync(temporary);
    });
    if (code(error) === "EEXIST") {
      throw exists(name);
    }
    throw new CogError(`cannot write account ${name} (${code(error)})`);
  }
  try {
    unlinkSync(temporary);
  } catch (error) {
    if (code(error) !== "ENOENT") {
      throw new CogError(
        `the login for ${name} is saved in ${directory}, but its temporary file ${temporary} cannot be removed (${code(error)}); remove it by hand`,
      );
    }
  }
}

// An add that was killed leaves its login directory, with the login in it.
function removeStaleLogins(secrets: string): void {
  let names: string[];
  try {
    names = readdirSync(secrets);
  } catch (error) {
    if (code(error) === "ENOENT") {
      return;
    }
    throw new CogError(`cannot read ${secrets} (${code(error)})`);
  }
  const now = Date.now();
  for (const name of names) {
    if (!loginDirectory.test(name)) {
      continue;
    }
    const entry = path.join(secrets, name);
    const status = lstatOrNull(entry);
    if (
      status === null ||
      !status.isDirectory() ||
      now - status.mtimeMs < staleLoginMs
    ) {
      continue;
    }
    try {
      rmSync(entry, { recursive: true, force: true });
    } catch (error) {
      throw new CogError(
        `cannot remove the stale login directory ${entry} (${code(error)})`,
      );
    }
  }
}

export async function addCodex(
  name: string,
  context: CodexContext,
  io: CodexIo,
): Promise<void> {
  const where = context.gateway().location;
  const directory = where.codexPool;
  directoryProblem(directory);
  removeStrayTemporaries(directory, "", strayTemporary);
  if (lstatOrNull(path.join(directory, `${name}.json`)) !== null) {
    throw exists(name);
  }
  const program = Bun.which(provider, { PATH: process.env.PATH ?? "" });
  if (program === null) {
    throw new CogError(
      "codex is not on PATH; install the Codex CLI to add a Codex account",
    );
  }
  if (lstatOrNull(where.secrets) === null) {
    createDirectory(where.secrets);
  }
  removeStaleLogins(where.secrets);
  const login = path.join(
    where.secrets,
    `.codex-login-${randomBytes(4).toString("hex")}`,
  );
  let result: Login;
  let plan: string;
  try {
    try {
      mkdirSync(login, { mode: 0o700 });
      chmodSync(login, 0o700);
      writeFileSync(
        path.join(login, "config.toml"),
        'cli_auth_credentials_store = "file"\n',
        { mode: 0o600 },
      );
    } catch (error) {
      throw new CogError(
        `cannot prepare the login directory ${login} (${code(error)})`,
      );
    }
    await runLogin(context.config.home, login, program);
    result = readLogin(login);
    plan = checkPlan(result.accessToken);
  } finally {
    rmSync(login, { recursive: true, force: true });
  }
  const missing = lstatOrNull(directory) === null;
  if (missing) {
    createDirectory(directory);
  }
  try {
    await holdingSignals(() => {
      writeRecord(io, directory, name, result);
    });
  } catch (error) {
    if (missing) {
      attempt(() => {
        rmdirSync(directory);
      });
    }
    throw error;
  }
  const saved = `the login for ${name} (plan ${plan}) is saved in ${directory}`;
  const gateway = context.gateway();
  try {
    await gateway.sync();
  } catch (error) {
    throw new CogError(
      `${saved}, but the gateway could not reload it: ${reasonOf(error)}; check it with cog account status`,
    );
  }
  let status;
  try {
    status = await gateway.codex();
  } catch (error) {
    throw new CogError(
      `${saved} and the gateway reloaded it, but the Codex accounts could not be read: ${reasonOf(error)}; check it with cog account status`,
    );
  }
  if (status.state !== "usable") {
    throw new CogError(
      `${saved}, but the Codex accounts are not usable: ${status.reason ?? "there is none"}`,
    );
  }
  io.say(
    `cog: ${saved}; the gateway has ${String(status.accounts.length)} Codex account(s)`,
  );
}

async function ask<T>(what: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new CogError(`cannot ${what}: ${reasonOf(error)}`);
  }
}

export async function removeCodex(
  name: string,
  context: CodexContext,
  io: CodexIo,
): Promise<void> {
  const answer = await ask(
    `ask the gateway to remove Codex account ${name}`,
    () => context.gateway().codexRemove(name),
  );
  if (answer.result === "unknown") {
    throw new CogError(`there is no Codex account ${name}`);
  }
  if (answer.result === "failed") {
    throw new CogError(answer.message);
  }
  if (answer.revoke === "failed") {
    throw new CogError(
      `Codex account ${name} is removed, but the provider did not confirm that its login is revoked; sign out of the session in ChatGPT's settings if it must stop working`,
    );
  }
  io.say(
    answer.revoke === "revoked"
      ? `cog: Codex account ${name} is revoked and removed`
      : `cog: Codex account ${name} is removed; its login was not revoked, since the gateway had marked it unusable`,
  );
}

export async function renameCodex(
  from: string,
  to: string,
  context: CodexContext,
  io: CodexIo,
): Promise<void> {
  const answer = await ask(
    `ask the gateway to rename Codex account ${from}`,
    () => context.gateway().codexRename(from, to),
  );
  switch (answer.result) {
    case "renamed":
      io.say(`cog: Codex account ${from} is renamed to ${to}`);
      return;
    case "unknown":
      throw new CogError(`there is no Codex account ${from}`);
    case "exists":
      throw new CogError(
        `account ${to} already exists; choose another name, or run cog account rm ${provider} ${to} first`,
      );
    case "invalid":
      throw new CogError("the gateway refused the account names");
    case "failed":
      throw new CogError(answer.message);
  }
}

export function codexNames(directory: string): string[] {
  const status = lstatOrNull(directory);
  if (status === null) {
    return [];
  }
  if (!status.isDirectory()) {
    throw new CogError("the Codex login location is not a real directory");
  }
  const names: string[] = [];
  for (const entry of readdirSync(directory).toSorted(compareCodeUnits)) {
    if (entry.startsWith(".") || recordTemporary.test(entry)) {
      continue;
    }
    const match = recordName.exec(entry);
    if (match?.[1] === undefined) {
      throw new CogError(
        `the Codex login directory holds an entry that is not an account: ${JSON.stringify(entry.slice(0, 80))}`,
      );
    }
    names.push(match[1]);
  }
  return names;
}

function utc(milliseconds: number): string {
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime())
    ? "an unknown time"
    : `${date.toISOString().slice(0, 19)}Z`;
}

function describeWindow(label: string, window: Window | null): string[] {
  if (window === null) {
    return [];
  }
  const details = [
    ...(window.windowMinutes === null
      ? []
      : [`over ${String(window.windowMinutes)} min`]),
    ...(window.resetsAt === null ? [] : [`resets ${utc(window.resetsAt)}`]),
  ];
  return [
    `${label} ${String(Math.round(window.usedPercent))}%${details.length === 0 ? "" : ` ${details.join(", ")}`}`,
  ];
}

export function describeCodexAccount(account: AccountState): string {
  const readings =
    account.readings.length === 0
      ? ["no rate-limit reading"]
      : account.readings.map(
          ({ limit, primary, secondary, readAt }) =>
            `${limit} ${[
              ...describeWindow("primary", primary),
              ...describeWindow("secondary", secondary),
            ].join(", ")}, read ${utc(readAt)}`,
        );
  return [
    `${provider} ${account.name}`,
    account.unusable === null
      ? account.inUse
        ? "in use"
        : "not in use"
      : `unusable: ${account.unusable}`,
    account.expires === null
      ? "expiry unknown"
      : `expires ${utc(account.expires)}`,
    ...(account.refreshFailure === null
      ? []
      : [`last refresh failed: ${account.refreshFailure}`]),
    ...(account.saveFailure === null
      ? []
      : [`not saved: ${account.saveFailure}`]),
    ...(account.refusedSince === null
      ? []
      : [`refused since ${utc(account.refusedSince)}`]),
    ...readings,
  ].join("; ");
}

export async function codexStatusLines(
  context: CodexContext,
): Promise<string[]> {
  let answer;
  try {
    answer = await context.gateway().codex();
  } catch (error) {
    throw new CogError(
      `cannot read the Codex state from the gateway: ${reasonOf(error)}`,
    );
  }
  if (answer.state === "unusable") {
    throw new CogError(
      `the Codex accounts are not usable: ${answer.reason ?? "unknown reason"}`,
    );
  }
  return answer.accounts.map((account) => describeCodexAccount(account));
}
