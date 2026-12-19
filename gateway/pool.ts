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

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import path from "node:path";
import { compareCodeUnits } from "./policy.ts";
import { Secret } from "./secret.ts";

export interface Account {
  name: string;
  token: Secret;
}

export type PoolLoad =
  { usable: true; accounts: Account[] } | { usable: false; reason: string };

export type HoldCause = "limit" | "refused";

export interface AccountSnapshot {
  name: string;
  held: boolean;
  heldUntil: number | null;
  hold: HoldCause | null;
  holdEstimated: boolean | null;
  buckets: {
    bucket: string;
    utilization: number;
    expires: number;
    estimated: boolean;
  }[];
}

// `buckets` is JSON that only this file writes and reads.
export interface SavedAccount {
  name: string;
  fingerprint: string;
  heldUntil: number;
  holdEstimated: number;
  cause: string;
  buckets: string;
}

export const unconfiguredReason = "the Claude pool is not configured";

export const accountName = /^[a-z0-9][a-z0-9-]{0,31}$/u;
const tokenPrefix = "sk-ant-oat";
const tokenLimit = 4096;
const visibleAscii = /^[!-~]+$/u;
const groupOrOther = 0o077;

function errorCode(error: unknown): string | null {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : null;
}

function failure(about: string, error: unknown): string {
  const code = errorCode(error);
  return `${about} cannot be read${code === null ? "" : ` (${code})`}`;
}

export function checkToken(secret: Secret): string | null {
  const token = secret.reveal();
  if (token.length === 0 || token.length > tokenLimit) {
    return "must hold one token of at most 4096 characters";
  }
  if (!visibleAscii.test(token)) {
    return "must hold one token of visible ASCII characters";
  }
  if (!token.startsWith(tokenPrefix)) {
    return `must hold a token that starts with ${tokenPrefix}`;
  }
  return null;
}

// A reason never carries file content, and names an entry only when its name
// is one that an account may have.
function loadAccount(
  directory: string,
  name: string,
): Account | { reason: string } {
  if (!accountName.test(name)) {
    return { reason: "an entry has a name that is not allowed" };
  }
  const about = `account ${name}`;
  const file = path.join(directory, name);
  let text: string;
  try {
    const status = lstatSync(file);
    if (!status.isFile()) {
      return { reason: `${about} is not a regular file` };
    }
    if ((status.mode & groupOrOther) !== 0) {
      return { reason: `${about} is accessible to group or other` };
    }
    if (status.size > tokenLimit + 1) {
      return { reason: `${about} is larger than a token` };
    }
    text = readFileSync(file, "latin1");
  } catch (error) {
    return { reason: failure(about, error) };
  }
  const token = new Secret(text.endsWith("\n") ? text.slice(0, -1) : text);
  const violation = checkToken(token);
  return violation === null
    ? { name, token }
    : { reason: `${about} ${violation}` };
}

export function directoryProblem(
  status: Pick<Stats, "isDirectory" | "mode">,
): string | null {
  if (!status.isDirectory()) {
    return "the Claude pool location is not a real directory";
  }
  if ((status.mode & groupOrOther) !== 0) {
    return "the Claude pool directory is accessible to group or other";
  }
  return null;
}

export function loadPool(directory: string): PoolLoad {
  const unusable = (reason: string): PoolLoad => ({ usable: false, reason });
  let names: string[];
  try {
    const status = lstatSync(directory);
    const problem = directoryProblem(status);
    if (problem !== null) {
      return unusable(problem);
    }
    names = readdirSync(directory);
  } catch (error) {
    return unusable(
      errorCode(error) === "ENOENT"
        ? unconfiguredReason
        : failure("the Claude pool directory", error),
    );
  }
  const accounts: Account[] = [];
  for (const name of names.toSorted(compareCodeUnits)) {
    if (name.startsWith(".")) {
      continue;
    }
    const loaded = loadAccount(directory, name);
    if ("reason" in loaded) {
      return unusable(loaded.reason);
    }
    accounts.push(loaded);
  }
  return accounts.length === 0
    ? unusable(unconfiguredReason)
    : { usable: true, accounts };
}

// Short of 1 so that a VM moves on before the limit rejects its requests, and
// an account with extra usage does not pay for overage while another has quota
// left.
const spentAt = 0.98;
const hour = 3_600_000;
const week = 7 * 86_400_000;
const eightDays = 8 * 86_400_000;
const weeklyBucket = /^7d(?:_|$)/u;
const unifiedBucket = /^anthropic-ratelimit-unified-([a-z0-9_]+)-utilization$/u;
const bucketName = /^[a-z0-9_]+$/u;
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu;
const epochSeconds = /^[0-9]{1,15}$/u;
const unifiedReset = "anthropic-ratelimit-unified-reset";
const unifiedStatus = "anthropic-ratelimit-unified-status";
// Buckets that count the requests for one model family only, by the model IDs
// they count. Every other bucket counts every request.
const modelBuckets = new Map([["7d_oi", /fable/iu]]);

// A request whose model is unknown may be one that the bucket counts.
function counts(bucket: string, model: string | null): boolean {
  const pattern = modelBuckets.get(bucket);
  return pattern === undefined || model === null || pattern.test(model);
}

interface Bucket {
  utilization: number;
  expires: number;
  estimated: boolean;
  // When the request behind the reading was sent; 0 for a restored one, and
  // for a window that follows an ended one, when that window began.
  sentAt: number;
}

interface Runtime {
  heldAt: number;
  heldUntil: number;
  holdEstimated: boolean;
  cause: HoldCause;
  buckets: Map<string, Bucket>;
  answered: boolean;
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

export function isRejection(
  status: number,
  headers: readonly string[],
): boolean {
  return status === 429 && headerValue(headers, unifiedStatus) === "rejected";
}

function resetInstant(value: string | undefined): number | null {
  return value === undefined || !epochSeconds.test(value)
    ? null
    : Number(value) * 1000;
}

function resetTime(value: string | undefined, now: number): number | null {
  const at = resetInstant(value);
  return at !== null && at > now && at - now <= eightDays ? at : null;
}

function believable(at: number, now: number): boolean {
  return at > now && at - now <= eightDays;
}

// The saved state tells one token of a name from the next without holding
// either. The prefix keeps the digest from matching one that anything else
// makes of the same token.
function fingerprint(token: Secret): string {
  return createHash("sha256")
    .update(`cog pool account\0${token.reveal()}`)
    .digest("hex");
}

// Anthropic's weekly windows run on a fixed cycle, so a weekly window whose
// provider-given reset has passed is followed by another of the same length,
// which no request through the gateway has used yet.
function rollWeekly(buckets: Map<string, Bucket>, now: number): void {
  for (const [bucket, reading] of buckets) {
    if (
      reading.expires <= now &&
      !reading.estimated &&
      weeklyBucket.test(bucket)
    ) {
      const expires =
        reading.expires +
        (Math.floor((now - reading.expires) / week) + 1) * week;
      buckets.set(bucket, {
        utilization: 0,
        expires,
        estimated: false,
        sentAt: expires - week,
      });
    }
  }
}

// A bucket that counts only some models holds no account (`steeredAway`), so
// its readings alone keep the requests that it counts away from the account,
// until the latest of their resets: 0 when none does, and null when a reset is
// a stand-in.
function steeredUntil(
  state: Runtime,
  now: number,
  model: string | null,
): number | null {
  let until = 0;
  for (const [bucket, { utilization, expires, estimated }] of state.buckets) {
    if (
      modelBuckets.has(bucket) &&
      counts(bucket, model) &&
      expires > now &&
      utilization >= spentAt
    ) {
      if (estimated) {
        return null;
      }
      until = Math.max(until, expires);
    }
  }
  return until;
}

function unexpired(state: Runtime, now: number): AccountSnapshot["buckets"] {
  rollWeekly(state.buckets, now);
  return [...state.buckets]
    .filter(([, bucket]) => bucket.expires > now)
    .map(([bucket, { utilization, expires, estimated }]) => ({
      bucket,
      utilization,
      expires,
      estimated,
    }));
}

// A time that the clock of an earlier run put more than eight days ahead is
// dropped, as one from the provider is: saved, it would outlast every restart.
function restore(saved: SavedAccount, now: number): Runtime | null {
  let entries: unknown;
  try {
    entries = JSON.parse(saved.buckets);
  } catch {
    return null;
  }
  if (
    !Array.isArray(entries) ||
    !Number.isSafeInteger(saved.heldUntil) ||
    saved.heldUntil < 0 ||
    (saved.holdEstimated !== 0 && saved.holdEstimated !== 1) ||
    (saved.cause !== "limit" && saved.cause !== "refused")
  ) {
    return null;
  }
  const buckets = new Map<string, Bucket>();
  for (const entry of entries as unknown[]) {
    if (typeof entry !== "object" || entry === null) {
      return null;
    }
    const { bucket, utilization, expires, estimated } = entry as Record<
      string,
      unknown
    >;
    if (
      typeof bucket !== "string" ||
      (estimated !== undefined && typeof estimated !== "boolean") ||
      !bucketName.test(bucket) ||
      typeof utilization !== "number" ||
      !Number.isFinite(utilization) ||
      typeof expires !== "number" ||
      !Number.isSafeInteger(expires)
    ) {
      return null;
    }
    // A reading saved without the flag may have a stand-in expiry.
    const reading = {
      utilization,
      expires,
      estimated: estimated ?? true,
      sentAt: 0,
    };
    if (
      believable(expires, now) ||
      (expires <= now && !reading.estimated && weeklyBucket.test(bucket))
    ) {
      buckets.set(bucket, reading);
    }
  }
  rollWeekly(buckets, now);
  return {
    heldAt: 0,
    heldUntil: believable(saved.heldUntil, now) ? saved.heldUntil : 0,
    answered: false,
    holdEstimated: saved.holdEstimated === 1,
    cause: saved.cause,
    buckets,
  };
}

export class AccountPool {
  private readonly accounts: Account[];
  private readonly runtime = new Map<string, Runtime>();
  private readonly fingerprints = new Map<string, string>();

  constructor(
    accounts: readonly Account[],
    previous: AccountPool | null,
    saved: { accounts: readonly SavedAccount[]; now: number } | null = null,
  ) {
    this.accounts = accounts.map(({ name, token }) => ({ name, token }));
    for (const { name, token } of this.accounts) {
      const mark = fingerprint(token);
      this.fingerprints.set(name, mark);
      const kept = previous?.accounts.some(
        (account) =>
          account.name === name && account.token.reveal() === token.reveal(),
      )
        ? previous.runtime.get(name)
        : undefined;
      this.runtime.set(
        name,
        kept ??
          this.restored(name, mark, saved) ?? {
            heldAt: 0,
            heldUntil: 0,
            answered: false,
            holdEstimated: false,
            cause: "limit",
            buckets: new Map(),
          },
      );
    }
  }

  private restored(
    name: string,
    mark: string,
    saved: { accounts: readonly SavedAccount[]; now: number } | null,
  ): Runtime | null {
    const row = saved?.accounts.find(
      (account) => account.name === name && account.fingerprint === mark,
    );
    if (saved === null || row === undefined) {
      return null;
    }
    const state = restore(row, saved.now);
    if (state === null) {
      process.stderr.write(
        `cog: the saved state of Claude pool account ${name} cannot be read and is ignored\n`,
      );
    }
    return state;
  }

  private state(name: string): Runtime {
    const state = this.runtime.get(name);
    if (state === undefined) {
      throw new Error("unknown account");
    }
    return state;
  }

  private held(name: string, now: number): boolean {
    return this.state(name).heldUntil > now;
  }

  private spent(name: string, now: number, model: string | null): boolean {
    return this.state(name)
      .buckets.entries()
      .some(
        ([bucket, { expires, utilization }]) =>
          expires > now && utilization >= spentAt && counts(bucket, model),
      );
  }

  // The latest reset that the provider gave for a weekly window still open
  // that counts the model, whose capacity is lost if unused by then.
  private resets(
    name: string,
    now: number,
    model: string | null,
  ): number | null {
    let latest: number | null = null;
    const { buckets } = this.state(name);
    rollWeekly(buckets, now);
    for (const [bucket, { estimated, expires }] of buckets) {
      if (
        weeklyBucket.test(bucket) &&
        counts(bucket, model) &&
        !estimated &&
        expires > now
      ) {
        latest = Math.max(latest ?? 0, expires);
      }
    }
    return latest;
  }

  // Each window's clock runs whether or not the account is used, so the
  // account whose weekly capacity expires first goes first. While another's
  // reset is known, one whose reset is unknown goes before them so that a
  // request learns it, but once it has answered without one (a 403, say) it
  // goes after them, or it would take every request.
  choose(
    instanceId: string,
    now: number,
    model: string | null = null,
  ): Account {
    const resets = new Map(
      this.accounts.map(({ name }) => [name, this.resets(name, now, model)]),
    );
    const anyKnown = resets.values().some((reset) => reset !== null);
    const order = this.accounts
      .map((account) => {
        const reset = resets.get(account.name) ?? null;
        return {
          account,
          tier:
            reset === null
              ? anyKnown && this.state(account.name).answered
                ? 2
                : 0
              : 1,
          reset: reset ?? 0,
          rank: createHash("sha256")
            .update(`${instanceId}\0${account.name}`)
            .digest("hex"),
        };
      })
      .toSorted(
        (a, b) =>
          a.tier - b.tier ||
          a.reset - b.reset ||
          compareCodeUnits(a.rank, b.rank),
      )
      .map(({ account }) => account);
    const chosen =
      order.find(
        ({ name }) => !this.held(name, now) && !this.spent(name, now, model),
      ) ??
      order.find(({ name }) => !this.held(name, now)) ??
      order[0];
    if (chosen === undefined) {
      throw new Error("the pool has no account");
    }
    return chosen;
  }

  movesOn(
    instanceId: string,
    name: string,
    now: number,
    model: string | null = null,
  ): boolean {
    const next = this.choose(instanceId, now, model);
    return next.name !== name && !this.held(next.name, now);
  }

  observe(
    name: string,
    status: number,
    headers: readonly string[],
    now: number,
    startedAt = now,
    model: string | null = null,
  ): void {
    const state = this.runtime.get(name);
    if (state === undefined) {
      return;
    }
    state.answered = true;
    if (status === 403) {
      return;
    }
    rollWeekly(state.buckets, now);
    const atLimit: string[] = [];
    for (let index = 0; index + 1 < headers.length; index += 2) {
      const bucket = unifiedBucket.exec(
        headers[index]?.toLowerCase() ?? "",
      )?.[1];
      const value = headers[index + 1] ?? "";
      if (bucket === undefined || !decimal.test(value.trim())) {
        continue;
      }
      const utilization = Number(value);
      if (Number.isFinite(utilization)) {
        if (utilization >= spentAt) {
          atLimit.push(bucket);
        }
        const resetHeader = headerValue(
          headers,
          `anthropic-ratelimit-unified-${bucket}-reset`,
        );
        const reset = resetTime(resetHeader, now);
        const stated = resetInstant(resetHeader);
        // A reading whose reset has passed is of a window that has ended,
        // which `reset` cannot tell from one with no reset.
        if (stated !== null && stated <= now) {
          continue;
        }
        const known = state.buckets.get(bucket);
        const sameWindow =
          known !== undefined &&
          known.expires > now &&
          (reset === null || (!known.estimated && reset === known.expires));
        // Responses arrive out of order, and the provider may compute the
        // header at admission, so within one window a reading of a request
        // sent before the stored reading's is the older one.
        if (sameWindow && startedAt < known.sentAt) {
          continue;
        }
        if (sameWindow && !known.estimated) {
          known.utilization = utilization;
          known.sentAt = startedAt;
        } else {
          state.buckets.set(bucket, {
            utilization,
            expires: reset ?? now + hour,
            estimated: reset === null,
            sentAt: startedAt,
          });
        }
      }
    }
    if (status >= 200 && status < 300) {
      // A request that was sent before the hold began says nothing about it.
      if (startedAt >= state.heldAt) {
        state.heldUntil = 0;
      }
    } else if (
      isRejection(status, headers) &&
      !this.steeredAway(state, atLimit, model, now)
    ) {
      state.heldAt = now;
      // The guest writes the body that names the model, and the provider may
      // read another model from it than the gateway did, so a rejection by
      // buckets that do not count the model the gateway read holds only for
      // the stand-in, or one request could hold the account for days.
      const misread =
        atLimit.length > 0 &&
        atLimit.every(
          (bucket) => modelBuckets.has(bucket) && !counts(bucket, model),
        );
      const reset = misread
        ? null
        : resetTime(headerValue(headers, unifiedReset), now);
      const until = reset ?? Math.max(state.heldUntil, now + 300_000);
      if (until !== state.heldUntil) {
        state.cause = "limit";
        state.heldUntil = until;
        state.holdEstimated = reset === null;
      } else if (reset !== null) {
        state.cause = "limit";
        state.holdEstimated = false;
      }
    } else if (status === 401) {
      // The request's path and headers are the guest's, so a 401 may not cut
      // a longer hold short or write a line for each one of a run.
      if (state.heldUntil <= now) {
        process.stderr.write(
          `cog: the provider refused Claude pool account ${name} (401)\n`,
        );
      }
      state.heldAt = now;
      if (now + 600_000 > state.heldUntil) {
        state.cause = "refused";
        state.heldUntil = now + 600_000;
        state.holdEstimated = true;
      }
    }
  }

  // A rejection by a bucket that counts only some models holds nothing while
  // the readings keep those models' requests away, so the account still takes
  // the others.
  private steeredAway(
    state: Runtime,
    atLimit: readonly string[],
    model: string | null,
    now: number,
  ): boolean {
    return (
      atLimit.length > 0 &&
      atLimit.every((bucket) => {
        const reading = state.buckets.get(bucket);
        return (
          modelBuckets.has(bucket) &&
          counts(bucket, model) &&
          reading !== undefined &&
          reading.expires > now &&
          reading.utilization >= spentAt
        );
      })
    );
  }

  // Claude Code shows the guest the reset time of the response that it got,
  // which is one account's. When every account is out until a known time, the
  // time to show is the earliest of them.
  applyPoolReset(
    headers: string[],
    now: number,
    model: string | null = null,
  ): void {
    const reset = resetTime(headerValue(headers, unifiedReset), now);
    if (reset === null || headerValue(headers, unifiedStatus) !== "rejected") {
      return;
    }
    let earliest = Infinity;
    for (const state of this.runtime.values()) {
      const steered = steeredUntil(state, now, model);
      const held = state.heldUntil > now;
      if (
        steered === null ||
        (held && (state.cause !== "limit" || state.holdEstimated)) ||
        (!held && steered === 0)
      ) {
        return;
      }
      earliest = Math.min(
        earliest,
        Math.max(held ? state.heldUntil : 0, steered),
      );
    }
    if (!Number.isFinite(earliest) || earliest === reset) {
      return;
    }
    for (let index = 0; index + 1 < headers.length; index += 2) {
      const name = headers[index]?.toLowerCase();
      if (name === unifiedReset) {
        headers[index + 1] = String(earliest / 1000);
      } else if (name === "retry-after") {
        headers[index + 1] = String(Math.ceil((earliest - now) / 1000));
      }
    }
  }

  snapshot(now: number): AccountSnapshot[] {
    return this.accounts.map(({ name }) => {
      const state = this.state(name);
      return {
        name,
        held: state.heldUntil > now,
        heldUntil: state.heldUntil > now ? state.heldUntil : null,
        hold: state.heldUntil > now ? state.cause : null,
        holdEstimated: state.heldUntil > now ? state.holdEstimated : null,
        buckets: unexpired(state, now),
      };
    });
  }

  savedAccount(name: string, now: number): SavedAccount | null {
    const state = this.runtime.get(name);
    const mark = this.fingerprints.get(name);
    if (state === undefined || mark === undefined) {
      return null;
    }
    return {
      name,
      fingerprint: mark,
      heldUntil: state.heldUntil > now ? state.heldUntil : 0,
      holdEstimated: state.heldUntil > now && state.holdEstimated ? 1 : 0,
      cause: state.cause,
      buckets: JSON.stringify(unexpired(state, now)),
    };
  }

  saved(now: number): SavedAccount[] {
    return this.accounts.flatMap(
      ({ name }) => this.savedAccount(name, now) ?? [],
    );
  }
}
