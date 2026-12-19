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
  closeSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { accountName } from "./pool.ts";
import { compareCodeUnits } from "./policy.ts";
import { Secret } from "./secret.ts";

export const tokenEndpoint = "https://auth.openai.com/oauth/token";
export const revokeEndpoint = "https://auth.openai.com/oauth/revoke";
export const clientId = "app_EMoamEEZ73f0CkXaXp7hrann";

export type RefreshReason = "proactive_expiry" | "unauthorized_recovery";

export type Unavailable = "no account" | "store unusable" | "account unusable";

export type Lend =
  | {
      kind: "lent";
      account: string;
      accessToken: Secret;
      accountId: string;
    }
  | { kind: "unavailable"; reason: Unavailable };

export interface LendRequest {
  originator?: string | undefined;
  userAgent?: string | undefined;
}

export interface UpstreamResponse extends LendRequest {
  account: string;
  status: number;
  token: Secret;
  // Flat list of name, value, name, value.
  headers: readonly string[];
}

export interface Window {
  usedPercent: number;
  windowMinutes: number | null;
  resetsAt: number | null;
}

export interface Reading {
  limit: string;
  primary: Window | null;
  secondary: Window | null;
  readAt: number;
}

export interface AccountState {
  name: string;
  inUse: boolean;
  unusable: string | null;
  expires: number | null;
  refreshFailure: string | null;
  saveFailure: string | null;
  refusedSince: number | null;
  readings: Reading[];
}

export type CodexState =
  { kind: "none" } | { kind: "usable" } | { kind: "unusable"; reason: string };

export interface CodexSnapshot {
  state: CodexState;
  accounts: AccountState[];
}

export type RemoveResult =
  | { kind: "unknown" }
  | { kind: "removed"; revoke: "revoked" | "failed" | "not attempted" };

export type RenameResult = "renamed" | "unknown" | "exists" | "invalid";

export interface CodexOptions {
  directory: string;
  now?: () => number;
  fetch?: typeof fetch;
  tokenEndpoint?: string;
  revokeEndpoint?: string;
  stderr?: (line: string) => void;
  refreshTimeoutMs?: number;
  revokeTimeoutMs?: number;
}

const proactiveMs = 10 * 60_000;
const unauthorizedIntervalMs = 10 * 60_000;
const backoffMs = 60_000;
const maxReadings = 8;
const eightDays = 8 * 86_400_000;
const recordLimit = 65_536;
const tokenLimit = 16_384;
const groupOrOther = 0o077;
const visibleAscii = /^[!-~]+$/u;
const printableAscii = /^[ -~]{1,256}$/u;
const limitName = /^[a-z0-9_]{1,32}$/u;
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/u;
const integer = /^[0-9]{1,15}$/u;
const temporaryName = /^[a-z0-9][a-z0-9-]{0,31}\.json\.[0-9]+\.[0-9]+\.tmp$/u;

const unusableReasons = {
  refused: "the provider refused the refresh token",
  expired: "the refresh token has expired",
  reused: "the refresh token was already used",
  invalidated: "the refresh token was revoked",
  invalidGrant: "the provider rejected the refresh token (invalid_grant)",
} as const;
const knownReasons: ReadonlySet<string> = new Set(
  Object.values(unusableReasons),
);

const permanentCodes: ReadonlyMap<string, string> = new Map([
  ["refresh_token_expired", unusableReasons.expired],
  ["refresh_token_reused", unusableReasons.reused],
  ["refresh_token_invalidated", unusableReasons.invalidated],
]);

function errorCode(error: unknown): string | null {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Z0-9_]+$/u.test(error.code)
    ? error.code
    : null;
}

function describe(about: string, error: unknown): string {
  const code = errorCode(error);
  return `${about}${code === null ? "" : ` (${code})`}`;
}

// The payload is read without verifying the signature, only to learn when a
// token expires and what plan it names.
export function accessTokenPayload(
  token: Secret,
): Record<string, unknown> | null {
  const parts = token.reveal().split(".");
  if (parts.length !== 3) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(
      Buffer.from(parts[1] ?? "", "base64url").toString("utf8"),
    );
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function accessTokenExpiry(token: Secret): number | null {
  const exp = accessTokenPayload(token)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
}

export function chatgptPlanType(token: Secret): string | null {
  const auth = accessTokenPayload(token)?.["https://api.openai.com/auth"];
  if (typeof auth !== "object" || auth === null) {
    return null;
  }
  const plan = (auth as Record<string, unknown>).chatgpt_plan_type;
  return typeof plan === "string" ? plan : null;
}

// The plan types of the Codex source that belong to one person. Team,
// business, enterprise, education and science plans need the workspace routing
// that the gateway does not send.
export const personalPlans: ReadonlySet<string> = new Set([
  "free",
  "go",
  "plus",
  "pro",
  "prolite",
  "promax",
]);

export function loginProblem(login: {
  accountId: string;
  accessToken: Secret;
  refreshToken: Secret;
}): string | null {
  if (!token(login.accountId) || login.accountId.length > 128) {
    return "the account ID";
  }
  if (!token(login.accessToken.reveal())) {
    return "the access token";
  }
  return token(login.refreshToken.reveal()) ? null : "the refresh token";
}

function headerValue(
  headers: readonly string[],
  name: string,
): string | undefined {
  for (let index = 0; index + 1 < headers.length; index += 2) {
    if (headers[index]?.toLowerCase() === name) {
      return headers[index + 1];
    }
  }
  return undefined;
}

function percent(value: string | undefined): number | null {
  if (value === undefined || !decimal.test(value.trim())) {
    return null;
  }
  const number = Number(value);
  return number >= 0 && number <= 100 ? number : null;
}

function readWindow(
  headers: readonly string[],
  which: "primary" | "secondary",
  now: number,
): Window | null {
  const prefix = `x-codex-${which}-`;
  const used = percent(headerValue(headers, `${prefix}used-percent`));
  if (used === null) {
    return null;
  }
  const minutesText = headerValue(headers, `${prefix}window-minutes`);
  const minutes =
    minutesText !== undefined && integer.test(minutesText)
      ? Number(minutesText)
      : null;
  const resetText = headerValue(headers, `${prefix}reset-at`);
  const reset =
    resetText !== undefined && integer.test(resetText)
      ? Number(resetText) * 1000
      : null;
  if (minutes === 0 && (resetText === undefined || resetText === "")) {
    return null;
  }
  return {
    usedPercent: used,
    windowMinutes: minutes !== null && minutes <= 527_040 ? minutes : null,
    resetsAt:
      reset !== null && reset > 0 && reset - now <= eightDays ? reset : null,
  };
}

interface Account {
  name: string;
  accountId: string;
  accessToken: Secret;
  refreshToken: Secret;
  unusable: string | null;
  dirty: boolean;
  saveFailure: string | null;
  refreshing: Promise<void> | null;
  refreshFailure: string | null;
  retryAfter: number;
  unauthorizedFor: Secret | null;
  unauthorizedAt: number | null;
  refusedSince: number | null;
  readings: Map<string, Reading>;
  dropped: boolean;
}

interface StoredLogin {
  accountId: string;
  accessToken: Secret;
  refreshToken: Secret;
  unusable: string | null;
}

function sameToken(a: Secret, b: Secret | null): boolean {
  return b !== null && a.reveal() === b.reveal();
}

function token(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= tokenLimit &&
    visibleAscii.test(value)
  );
}

// A reason never carries file content.
function readRecord(
  file: string,
  name: string,
): StoredLogin | { reason: string } {
  const about = `Codex account ${name}`;
  let text: string;
  try {
    const status = lstatSync(file);
    if (!status.isFile()) {
      return { reason: `${about} is not a regular file` };
    }
    if ((status.mode & groupOrOther) !== 0) {
      return { reason: `${about} is accessible to group or other` };
    }
    if (status.size > recordLimit) {
      return { reason: `${about} is larger than a record` };
    }
    text = readFileSync(file, "utf8");
  } catch (error) {
    return { reason: describe(`${about} cannot be read`, error) };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { reason: `${about} is not JSON` };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { reason: `${about} is not a JSON object` };
  }
  const fields = value as Record<string, unknown>;
  if (fields.version !== 1) {
    return { reason: `${about} has a version that is not 1` };
  }
  const { account_id, access_token, refresh_token, unusable } = fields;
  if (!token(account_id) || account_id.length > 128) {
    return { reason: `${about} has no usable account_id` };
  }
  if (!token(access_token)) {
    return { reason: `${about} has no usable access_token` };
  }
  if (!token(refresh_token)) {
    return { reason: `${about} has no usable refresh_token` };
  }
  if (
    unusable !== undefined &&
    (typeof unusable !== "string" || !knownReasons.has(unusable))
  ) {
    return { reason: `${about} has an unusable reason that is not known` };
  }
  return {
    accountId: account_id,
    accessToken: new Secret(access_token),
    refreshToken: new Secret(refresh_token),
    unusable: unusable ?? null,
  };
}

type Verdict =
  | { kind: "ok"; accessToken: Secret; refreshToken: Secret | null }
  | { kind: "permanent"; reason: string }
  | { kind: "transient"; reason: string };

function errorCodeOf(body: unknown): string | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }
  const fields = body as Record<string, unknown>;
  const nested = fields.error;
  if (typeof nested === "string") {
    return nested.toLowerCase();
  }
  if (typeof nested === "object" && nested !== null) {
    const code = (nested as Record<string, unknown>).code;
    if (typeof code === "string") {
      return code.toLowerCase();
    }
  }
  return typeof fields.code === "string" ? fields.code.toLowerCase() : null;
}

// Nothing in the answer's text reaches a verdict: the provider's body may echo
// credential material, so only the status and a known code are used.
function judge(status: number, text: string): Verdict {
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Handled below by status.
  }
  if (status === 200) {
    const fields =
      typeof body === "object" && body !== null
        ? (body as Record<string, unknown>)
        : null;
    const access = fields?.access_token;
    const refresh = fields?.refresh_token;
    const kept = refresh === undefined || refresh === null;
    if (!token(access) || (!kept && !token(refresh))) {
      return {
        kind: "transient",
        reason: "the token endpoint's answer was not usable",
      };
    }
    return {
      kind: "ok",
      accessToken: new Secret(access),
      refreshToken: kept ? null : new Secret(refresh),
    };
  }
  const code = errorCodeOf(body);
  const named = code === null ? undefined : permanentCodes.get(code);
  if (named !== undefined) {
    return { kind: "permanent", reason: named };
  }
  if (status === 401) {
    return { kind: "permanent", reason: unusableReasons.refused };
  }
  if (status === 400 && code === "invalid_grant") {
    return { kind: "permanent", reason: unusableReasons.invalidGrant };
  }
  return {
    kind: "transient",
    reason: `the token endpoint answered ${String(status)}`,
  };
}

export class CodexStore {
  private readonly directory: string;
  private readonly clock: () => number;
  private readonly fetcher: typeof fetch;
  private readonly tokenUrl: string;
  private readonly revokeUrl: string;
  private readonly write: (line: string) => void;
  private readonly refreshTimeout: number;
  private readonly revokeTimeout: number;
  private readonly accounts = new Map<string, Account>();
  private state: CodexState = { kind: "none" };
  private queue: Promise<void> = Promise.resolve();
  private current: Account | null = null;
  private readonly lastLine = new Map<string, string>();

  constructor(options: CodexOptions) {
    this.directory = options.directory;
    this.clock = options.now ?? Date.now;
    this.fetcher = options.fetch ?? fetch;
    this.tokenUrl = options.tokenEndpoint ?? tokenEndpoint;
    this.revokeUrl = options.revokeEndpoint ?? revokeEndpoint;
    this.write =
      options.stderr ??
      ((line) => {
        process.stderr.write(line);
      });
    this.refreshTimeout = options.refreshTimeoutMs ?? 45_000;
    this.revokeTimeout = options.revokeTimeoutMs ?? 10_000;
  }

  private note(key: string, message: string | null): void {
    if (message === null) {
      this.lastLine.delete(key);
    } else if (this.lastLine.get(key) !== message) {
      this.lastLine.set(key, message);
      this.write(`cog: ${message}\n`);
    }
  }

  private fail(reason: string): CodexState {
    this.state = { kind: "unusable", reason };
    this.note("load", reason);
    return this.state;
  }

  // An account already in memory keeps its tokens and state: once a record
  // exists the daemon is its only writer, and memory may be ahead of a save
  // that failed. After a failed load the accounts in memory are left as they
  // were and every lend answers unavailable until a load succeeds.
  load(): CodexState {
    let names: string[];
    try {
      const status = lstatSync(this.directory);
      if (!status.isDirectory()) {
        return this.fail("the Codex login location is not a real directory");
      }
      if ((status.mode & groupOrOther) !== 0) {
        return this.fail(
          "the Codex login directory is accessible to group or other",
        );
      }
      names = readdirSync(this.directory);
    } catch (error) {
      return errorCode(error) === "ENOENT"
        ? this.settle(new Map())
        : this.fail(
            describe("the Codex login directory cannot be read", error),
          );
    }
    const found = new Map<string, StoredLogin | null>();
    for (const entry of names.toSorted(compareCodeUnits)) {
      if (entry.startsWith(".") || temporaryName.test(entry)) {
        continue;
      }
      const match = /^(.+)\.json$/u.exec(entry);
      const name = match?.[1];
      if (name === undefined || !accountName.test(name)) {
        return this.fail("a Codex login entry has a name that is not allowed");
      }
      if (this.accounts.has(name)) {
        found.set(name, null);
        continue;
      }
      const record = readRecord(path.join(this.directory, entry), name);
      if ("reason" in record) {
        return this.fail(record.reason);
      }
      found.set(name, record);
    }
    return this.settle(found);
  }

  private settle(found: Map<string, StoredLogin | null>): CodexState {
    for (const [name, account] of this.accounts) {
      if (!found.has(name)) {
        this.drop(account);
      }
    }
    for (const [name, record] of found) {
      if (record !== null) {
        this.accounts.set(name, {
          name,
          accountId: record.accountId,
          accessToken: record.accessToken,
          refreshToken: record.refreshToken,
          unusable: record.unusable,
          dirty: false,
          saveFailure: null,
          refreshing: null,
          refreshFailure: null,
          retryAfter: 0,
          unauthorizedFor: null,
          unauthorizedAt: null,
          refusedSince: null,
          readings: new Map(),
          dropped: false,
        });
      }
    }
    this.note("load", null);
    this.state =
      this.accounts.size === 0 ? { kind: "none" } : { kind: "usable" };
    return this.state;
  }

  private drop(account: Account): void {
    account.dropped = true;
    this.accounts.delete(account.name);
    this.note(`refresh:${account.name}`, null);
    this.note(`save:${account.name}`, null);
    this.note(`refused:${account.name}`, null);
  }

  // Removal can happen at any await.
  private gone(account: Account): boolean {
    return account.dropped;
  }

  // A failed load leaves records on disk that memory never read, so a name that
  // memory lacks is not known to be absent.
  private refuseWhenUnusable(): void {
    if (this.state.kind === "unusable") {
      throw new Error(
        `the Codex accounts are not usable: ${this.state.reason}`,
      );
    }
  }

  // Stays on one account while it is usable: a thread's later requests replay
  // a routing token and encrypted items that the provider issued to the account
  // of its earlier ones.
  private inUse(): Account | null {
    if (
      this.current !== null &&
      !this.current.dropped &&
      this.current.unusable === null
    ) {
      return this.current;
    }
    this.current = null;
    const names = [...this.accounts.keys()].toSorted(compareCodeUnits);
    for (const name of names) {
      const account = this.accounts.get(name);
      if (account?.unusable === null) {
        this.current = account;
        break;
      }
    }
    return this.current;
  }

  private unavailable(): Unavailable | null {
    if (this.state.kind === "unusable") {
      return "store unusable";
    }
    if (this.accounts.size === 0) {
      return "no account";
    }
    return this.inUse() === null ? "account unusable" : null;
  }

  private due(account: Account): boolean {
    const exp = accessTokenExpiry(account.accessToken);
    return (
      exp !== null &&
      exp - this.clock() <= proactiveMs &&
      this.clock() >= account.retryAfter
    );
  }

  async lend(request: LendRequest = {}): Promise<Lend> {
    const bounds = this.accounts.size + 1;
    for (let round = 0; round < bounds; round++) {
      const early = this.unavailable();
      if (early !== null) {
        return { kind: "unavailable", reason: early };
      }
      for (const account of this.accounts.values()) {
        if (account.dirty) {
          this.save(account);
        }
      }
      const account = this.inUse();
      if (account === null) {
        return { kind: "unavailable", reason: "account unusable" };
      }
      if (account.refreshing === null && this.due(account)) {
        this.startRefresh(account, "proactive_expiry", request);
      }
      if (account.refreshing === null) {
        return {
          kind: "lent",
          account: account.name,
          accessToken: account.accessToken,
          accountId: account.accountId,
        };
      }
      await account.refreshing;
    }
    const last = this.inUse();
    const early = this.unavailable();
    if (last === null || early !== null) {
      return { kind: "unavailable", reason: early ?? "account unusable" };
    }
    return {
      kind: "lent",
      account: last.name,
      accessToken: last.accessToken,
      accountId: last.accountId,
    };
  }

  report(response: UpstreamResponse): void {
    const account = this.accounts.get(response.account);
    if (account === undefined) {
      return;
    }
    const now = this.clock();
    // A 401 never marks the account unusable, since a guest that can provoke
    // one could disable the account for every VM.
    if (response.status === 401) {
      if (!sameToken(response.token, account.accessToken)) {
        return;
      }
      if (account.refusedSince === null) {
        account.refusedSince = now;
        this.note(
          `refused:${account.name}`,
          `the provider refused Codex account ${account.name} (401)`,
        );
      }
      if (
        account.unusable === null &&
        account.refreshing === null &&
        !sameToken(response.token, account.unauthorizedFor) &&
        (account.unauthorizedAt === null ||
          now - account.unauthorizedAt >= unauthorizedIntervalMs) &&
        now >= account.retryAfter
      ) {
        account.unauthorizedFor = response.token;
        account.unauthorizedAt = now;
        this.startRefresh(account, "unauthorized_recovery", response);
      }
      return;
    }
    if (
      response.status >= 200 &&
      response.status < 300 &&
      sameToken(response.token, account.accessToken)
    ) {
      account.refusedSince = null;
      this.note(`refused:${account.name}`, null);
    }
    this.read(account, response.headers, now);
  }

  private read(
    account: Account,
    headers: readonly string[],
    now: number,
  ): void {
    const limit = headerValue(headers, "x-codex-active-limit");
    if (limit === undefined || !limitName.test(limit)) {
      return;
    }
    const primary = readWindow(headers, "primary", now);
    const secondary = readWindow(headers, "secondary", now);
    if (primary === null && secondary === null) {
      return;
    }
    account.readings.delete(limit);
    if (account.readings.size >= maxReadings) {
      const oldest = [...account.readings.values()].toSorted(
        (a, b) => a.readAt - b.readAt,
      )[0];
      if (oldest !== undefined) {
        account.readings.delete(oldest.limit);
      }
    }
    account.readings.set(limit, { limit, primary, secondary, readAt: now });
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const before = this.queue;
    const result = (async () => {
      await before;
      return job();
    })();
    this.queue = (async () => {
      try {
        await result;
      } catch {
        // The caller of the job sees its failure.
      }
    })();
    return result;
  }

  private startRefresh(
    account: Account,
    reason: RefreshReason,
    request: LendRequest,
  ): void {
    account.refreshing = (async () => {
      try {
        await this.enqueue(() => this.refresh(account, reason, request));
      } catch {
        // A refresh records its own failures and does not throw.
      } finally {
        account.refreshing = null;
      }
    })();
  }

  private async refresh(
    account: Account,
    reason: RefreshReason,
    request: LendRequest,
  ): Promise<void> {
    if (account.dropped || account.unusable !== null) {
      return;
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (
      request.originator !== undefined &&
      printableAscii.test(request.originator)
    ) {
      headers.originator = request.originator;
    }
    if (
      request.userAgent !== undefined &&
      printableAscii.test(request.userAgent)
    ) {
      headers["User-Agent"] = request.userAgent;
    }
    let verdict: Verdict;
    try {
      const response = await this.fetcher(this.tokenUrl, {
        method: "POST",
        redirect: "manual",
        headers,
        body: JSON.stringify({
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: account.refreshToken.reveal(),
          refresh_reason: reason,
        }),
        signal: AbortSignal.timeout(this.refreshTimeout),
      });
      let text = "";
      try {
        text = await response.text();
      } catch {
        // An unreadable body is judged by the status alone.
      }
      verdict = judge(response.status, text);
    } catch (error) {
      verdict = {
        kind: "transient",
        reason:
          error instanceof Error && error.name === "TimeoutError"
            ? "the token endpoint did not answer in time"
            : "the token endpoint could not be reached",
      };
    }
    if (this.gone(account)) {
      return;
    }
    const key = `refresh:${account.name}`;
    if (verdict.kind === "ok") {
      account.accessToken = verdict.accessToken;
      if (verdict.refreshToken !== null) {
        account.refreshToken = verdict.refreshToken;
      }
      account.refreshFailure = null;
      account.retryAfter = 0;
      account.dirty = true;
      this.note(key, null);
      this.save(account);
    } else if (verdict.kind === "permanent") {
      account.unusable = verdict.reason;
      account.refreshFailure = null;
      account.dirty = true;
      this.write(
        `cog: Codex account ${account.name} is unusable: ${verdict.reason}\n`,
      );
      this.save(account);
    } else {
      account.refreshFailure = verdict.reason;
      account.retryAfter = this.clock() + backoffMs;
      this.note(
        key,
        `the refresh of Codex account ${account.name} failed: ${verdict.reason}`,
      );
    }
  }

  // Synchronous throughout, so that no other change can come between the
  // write and the rename. A failure keeps the tokens in memory and the
  // account dirty.
  private save(account: Account): void {
    const file = path.join(this.directory, `${account.name}.json`);
    const temporary = `${file}.${String(process.pid)}.${String(Date.now())}.tmp`;
    const key = `save:${account.name}`;
    let descriptor: number | undefined;
    try {
      descriptor = openSync(temporary, "wx", 0o600);
      fchmodSync(descriptor, 0o600);
      const bytes = Buffer.from(
        `${JSON.stringify({
          version: 1,
          account_id: account.accountId,
          access_token: account.accessToken.reveal(),
          refresh_token: account.refreshToken.reveal(),
          ...(account.unusable === null ? {} : { unusable: account.unusable }),
        })}\n`,
      );
      let offset = 0;
      while (offset < bytes.length) {
        offset += writeSync(descriptor, bytes, offset);
      }
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      renameSync(temporary, file);
      const directory = openSync(this.directory, "r");
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    } catch (error) {
      if (descriptor !== undefined) {
        try {
          closeSync(descriptor);
        } catch {
          // The failure that matters is the one being handled.
        }
      }
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary may not exist, or may already have been renamed.
      }
      account.dirty = true;
      const message = describe("the record cannot be saved", error);
      account.saveFailure = message;
      this.note(
        key,
        `Codex account ${account.name}: ${message}; trying again at the next request`,
      );
      return;
    }
    account.dirty = false;
    account.saveFailure = null;
    this.note(key, null);
  }

  async settled(): Promise<void> {
    await this.queue;
  }

  snapshot(): CodexSnapshot {
    const current = this.inUse();
    return {
      state: this.state,
      accounts: [...this.accounts.values()]
        .toSorted((a, b) => compareCodeUnits(a.name, b.name))
        .map((account) => ({
          name: account.name,
          inUse: account === current,
          unusable: account.unusable,
          expires: accessTokenExpiry(account.accessToken),
          refreshFailure: account.refreshFailure,
          saveFailure: account.saveFailure,
          refusedSince: account.refusedSince,
          readings: [...account.readings.values()]
            .toSorted((a, b) => compareCodeUnits(a.limit, b.limit))
            .map((reading) => ({ ...reading })),
        })),
    };
  }

  // The record goes even when the revoke fails: a login that its owner asked
  // to remove must not stay on disk.
  remove(name: string): Promise<RemoveResult> {
    return this.enqueue(async () => {
      const account = this.accounts.get(name);
      if (account === undefined) {
        this.refuseWhenUnusable();
        return { kind: "unknown" };
      }
      let revoke: "revoked" | "failed" | "not attempted" = "not attempted";
      if (account.unusable === null) {
        revoke = (await this.revoke(account.refreshToken))
          ? "revoked"
          : "failed";
      }
      try {
        unlinkSync(path.join(this.directory, `${name}.json`));
      } catch (error) {
        if (errorCode(error) !== "ENOENT") {
          throw new Error(
            describe(`cannot remove Codex account ${name}`, error),
            { cause: error },
          );
        }
      }
      this.drop(account);
      if (this.accounts.size === 0 && this.state.kind === "usable") {
        this.state = { kind: "none" };
      }
      return { kind: "removed", revoke };
    });
  }

  private async revoke(refreshToken: Secret): Promise<boolean> {
    try {
      const response = await this.fetcher(this.revokeUrl, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: refreshToken.reveal(),
          token_type_hint: "refresh_token",
          client_id: clientId,
        }),
        signal: AbortSignal.timeout(this.revokeTimeout),
      });
      await response.body?.cancel();
      return response.status >= 200 && response.status < 300;
    } catch {
      return false;
    }
  }

  // The new name is made by a link, which fails rather than replace a file.
  rename(from: string, to: string): Promise<RenameResult> {
    return this.enqueue(() => {
      if (!accountName.test(from) || !accountName.test(to)) {
        return Promise.resolve<RenameResult>("invalid");
      }
      const account = this.accounts.get(from);
      if (account === undefined) {
        this.refuseWhenUnusable();
        return Promise.resolve<RenameResult>("unknown");
      }
      if (this.accounts.has(to)) {
        return Promise.resolve<RenameResult>("exists");
      }
      const oldFile = path.join(this.directory, `${from}.json`);
      const newFile = path.join(this.directory, `${to}.json`);
      if (account.dirty) {
        this.save(account);
      }
      try {
        linkSync(oldFile, newFile);
      } catch (error) {
        if (errorCode(error) === "EEXIST") {
          return Promise.resolve<RenameResult>("exists");
        }
        throw new Error(
          describe(`cannot rename Codex account ${from}`, error),
          {
            cause: error,
          },
        );
      }
      try {
        unlinkSync(oldFile);
      } catch (error) {
        if (errorCode(error) !== "ENOENT") {
          this.undoLink(from, to, newFile, error);
        }
      }
      this.accounts.delete(from);
      account.name = to;
      this.accounts.set(to, account);
      for (const prefix of ["refresh", "save", "refused"]) {
        this.note(`${prefix}:${from}`, null);
      }
      if (account.dirty) {
        this.save(account);
      }
      return Promise.resolve<RenameResult>("renamed");
    });
  }

  private undoLink(
    from: string,
    to: string,
    newFile: string,
    error: unknown,
  ): never {
    try {
      unlinkSync(newFile);
    } catch (undoError) {
      throw new Error(
        `cannot rename Codex account ${from}: both ${from}.json and ${to}.json exist; remove ${from}.json by hand`,
        { cause: undoError },
      );
    }
    throw new Error(describe(`cannot rename Codex account ${from}`, error), {
      cause: error,
    });
  }
}
