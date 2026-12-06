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

import assert from "node:assert/strict";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, onTestFinished, test } from "bun:test";
import {
  accessTokenExpiry,
  accessTokenPayload,
  chatgptPlanType,
  clientId,
  CodexStore,
  type CodexOptions,
  type Lend,
  type UpstreamResponse,
} from "./codex.ts";
import { Secret } from "./secret.ts";

const marker = "zq7x-made-up-part";
const second = 1000;
const minute = 60 * second;
const start = 1_800_000_000_000;

function jwt(claims: Record<string, unknown>, tag = marker): string {
  const part = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none" })}.${part(claims)}.${tag}`;
}

function accessFor(
  name: string,
  expires = start + 10 * 24 * 60 * minute,
): string {
  return jwt({ exp: Math.floor(expires / 1000) }, `${marker}-${name}`);
}

interface Call {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

type Answer =
  { status: number; body?: unknown; text?: string } | Error | Promise<unknown>;

interface Fixture {
  directory: string;
  store: CodexStore;
  clock: { now: number };
  calls: Call[];
  answers: Answer[];
  lines: string[];
  file: (name: string) => string;
  record: (name: string, fields?: Record<string, unknown>) => string;
}

function scratch(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-codex-"));
  onTestFinished(() => {
    chmodSync(directory, 0o700);
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

function fixture(options: Partial<CodexOptions> = {}): Fixture {
  const root = scratch();
  const directory = path.join(root, "codex-pool");
  mkdirSync(directory, { mode: 0o700 });
  const clock = { now: start };
  const calls: Call[] = [];
  const answers: Answer[] = [];
  const lines: string[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      init,
      body: JSON.parse(init.body as string) as Record<string, unknown>,
    });
    const answer = answers.shift();
    if (answer === undefined) {
      throw new Error("no answer prepared");
    }
    if (answer instanceof Error) {
      throw answer;
    }
    if (answer instanceof Promise) {
      return (await answer) as Response;
    }
    return new Response(
      answer.text ??
        (answer.body === undefined ? "" : JSON.stringify(answer.body)),
      { status: answer.status },
    );
  }) as unknown as typeof fetch;
  const store = new CodexStore({
    directory,
    now: () => clock.now,
    fetch: fetcher,
    tokenEndpoint: "http://token.test/oauth/token",
    revokeEndpoint: "http://token.test/oauth/revoke",
    stderr: (line) => lines.push(line),
    ...options,
  });
  const file = (name: string): string => path.join(directory, `${name}.json`);
  return {
    directory,
    store,
    clock,
    calls,
    answers,
    lines,
    file,
    record: (name, fields = {}) => {
      writeFileSync(
        file(name),
        JSON.stringify({
          version: 1,
          account_id: `id-${name}-${marker}`,
          access_token: accessFor(name),
          refresh_token: `refresh-${name}-${marker}`,
          ...fields,
        }),
        { mode: 0o600 },
      );
      return file(name);
    },
  };
}

function saved(f: Fixture, name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(f.file(name), "utf8")) as Record<
    string,
    unknown
  >;
}

function lent(result: Lend): Extract<Lend, { kind: "lent" }> {
  assert.equal(result.kind, "lent");
  return result;
}

function nearExpiry(name: string): string {
  return accessFor(name, start + 5 * minute);
}

function response(
  account: string,
  status: number,
  token: string,
  headers: string[] = [],
): UpstreamResponse {
  return { account, status, token: new Secret(token), headers };
}

function refreshed(name: string, refresh = `new-refresh-${name}-${marker}`) {
  return {
    status: 200,
    body: {
      access_token: accessFor(`new-${name}`),
      refresh_token: refresh,
      id_token: `id-token-${marker}`,
      token_type: "Bearer",
      expires_in: 864_000,
    },
  };
}

test("token helpers read the payload without verifying and fail to null", () => {
  const token = jwt({
    exp: 4_102_444_800,
    "https://api.openai.com/auth": { chatgpt_plan_type: "pro" },
  });
  assert.equal(accessTokenExpiry(new Secret(token)), 4_102_444_800_000);
  assert.equal(chatgptPlanType(new Secret(token)), "pro");
  for (const bad of ["", "cog", "a.b", "a.%%%.c", `a.${btoa("[1]")}.c`]) {
    assert.equal(accessTokenPayload(new Secret(bad)), null, bad);
    assert.equal(accessTokenExpiry(new Secret(bad)), null, bad);
    assert.equal(chatgptPlanType(new Secret(bad)), null, bad);
  }
  assert.equal(accessTokenExpiry(new Secret(jwt({ exp: "soon" }))), null);
  assert.equal(
    chatgptPlanType(new Secret(jwt({ "https://api.openai.com/auth": 3 }))),
    null,
  );
  assert.equal(chatgptPlanType(new Secret(jwt({}))), null);
});

test("a missing or empty directory means no account, silently", async () => {
  const f = fixture();
  rmSync(f.directory, { recursive: true });
  assert.deepEqual(f.store.load(), { kind: "none" });
  mkdirSync(f.directory, { mode: 0o700 });
  f.record(".hidden");
  assert.deepEqual(f.store.load(), { kind: "none" });
  assert.deepEqual(f.lines, []);
  assert.deepEqual(await f.store.lend(), {
    kind: "unavailable",
    reason: "no account",
  });
  assert.deepEqual(f.store.snapshot(), {
    state: { kind: "none" },
    accounts: [],
  });
});

test("a good record loads; dot-names and leftover temporaries are skipped", () => {
  const f = fixture();
  f.record("alpha");
  f.record(".beta");
  writeFileSync(`${f.file("alpha")}.123.456.tmp`, "{", { mode: 0o600 });
  assert.deepEqual(f.store.load(), { kind: "usable" });
  const snapshot = f.store.snapshot();
  assert.deepEqual(
    snapshot.accounts.map(({ name, inUse, unusable }) => [
      name,
      inUse,
      unusable,
    ]),
    [["alpha", true, null]],
  );
  assert.equal(snapshot.accounts[0]?.expires, start + 10 * 24 * 60 * minute);
  assert.deepEqual(f.lines, []);
});

const badEntries: [string, (f: Fixture) => void, string][] = [
  [
    "group access",
    (f) => {
      chmodSync(f.record("alpha"), 0o640);
    },
    "Codex account alpha is accessible to group or other",
  ],
  [
    "a link",
    (f) => {
      writeFileSync(path.join(f.directory, "real"), "", { mode: 0o600 });
      symlinkSync(path.join(f.directory, "real"), f.file("alpha"));
    },
    "Codex account alpha is not a regular file",
  ],
  [
    "a directory",
    (f) => {
      mkdirSync(f.file("alpha"));
    },
    "Codex account alpha is not a regular file",
  ],
  [
    "invalid JSON",
    (f) => {
      writeFileSync(f.file("alpha"), `{"access_token": "${marker}`, {
        mode: 0o600,
      });
    },
    "Codex account alpha is not JSON",
  ],
  [
    "an array",
    (f) => {
      writeFileSync(f.file("alpha"), "[]", { mode: 0o600 });
    },
    "Codex account alpha is not a JSON object",
  ],
  [
    "a version other than 1",
    (f) => {
      f.record("alpha", { version: 2 });
    },
    "Codex account alpha has a version that is not 1",
  ],
  [
    "a missing account_id",
    (f) => {
      f.record("alpha", { account_id: undefined });
    },
    "Codex account alpha has no usable account_id",
  ],
  [
    "a missing access_token",
    (f) => {
      f.record("alpha", { access_token: undefined });
    },
    "Codex account alpha has no usable access_token",
  ],
  [
    "a refresh_token with a space",
    (f) => {
      f.record("alpha", { refresh_token: `a b ${marker}` });
    },
    "Codex account alpha has no usable refresh_token",
  ],
  [
    "an unknown unusable reason",
    (f) => {
      f.record("alpha", { unusable: `other ${marker}` });
    },
    "Codex account alpha has an unusable reason that is not known",
  ],
  [
    "a name that is not allowed",
    (f) => {
      f.record("Alpha");
    },
    "a Codex login entry has a name that is not allowed",
  ],
  [
    "a file that is not a record",
    (f) => {
      writeFileSync(path.join(f.directory, "alpha.txt"), "", { mode: 0o600 });
    },
    "a Codex login entry has a name that is not allowed",
  ],
];

for (const [title, arrange, reason] of badEntries) {
  test(`one bad entry makes the store unusable: ${title}`, async () => {
    const f = fixture();
    f.record("beta");
    arrange(f);
    assert.deepEqual(f.store.load(), { kind: "unusable", reason });
    assert.deepEqual(f.lines, [`cog: ${reason}\n`]);
    f.store.load();
    assert.equal(f.lines.length, 1);
    assert.deepEqual(await f.store.lend(), {
      kind: "unavailable",
      reason: "store unusable",
    });
    assert.equal(f.lines.join("").includes(marker), false);
  });
}

test("a directory that group or other can enter, or that is a link, is unusable", () => {
  const f = fixture();
  f.record("alpha");
  chmodSync(f.directory, 0o750);
  assert.deepEqual(f.store.load(), {
    kind: "unusable",
    reason: "the Codex login directory is accessible to group or other",
  });
  chmodSync(f.directory, 0o700);
  const lines: string[] = [];
  const link = `${f.directory}-link`;
  symlinkSync(f.directory, link);
  const other = new CodexStore({
    directory: link,
    stderr: (line) => lines.push(line),
  });
  assert.deepEqual(other.load(), {
    kind: "unusable",
    reason: "the Codex login location is not a real directory",
  });
});

test("a reload keeps accounts in memory, reads new names and drops gone ones", async () => {
  const f = fixture();
  f.record("alpha");
  f.record("beta");
  f.store.load();
  f.answers.push(refreshed("alpha"));
  f.store.report(response("alpha", 401, accessFor("alpha"), []));
  await f.store.settled();
  const memory = lent(await f.store.lend());
  assert.equal(memory.accessToken.reveal(), accessFor("new-alpha"));

  f.record("alpha", { access_token: accessFor("stale") });
  f.record("gamma");
  rmSync(f.file("beta"));
  assert.deepEqual(f.store.load(), { kind: "usable" });
  assert.equal(
    lent(await f.store.lend()).accessToken.reveal(),
    accessFor("new-alpha"),
  );
  assert.deepEqual(
    f.store.snapshot().accounts.map(({ name }) => name),
    ["alpha", "gamma"],
  );
  rmSync(f.file("alpha"));
  rmSync(f.file("gamma"));
  assert.deepEqual(f.store.load(), { kind: "none" });
});

test("a failed reload leaves memory alone and a later good one recovers", async () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  writeFileSync(f.file("beta"), "x", { mode: 0o600 });
  assert.equal(f.store.load().kind, "unusable");
  assert.equal((await f.store.lend()).kind, "unavailable");
  assert.deepEqual(
    f.store.snapshot().accounts.map(({ name }) => name),
    ["alpha"],
  );
  rmSync(f.file("beta"));
  assert.deepEqual(f.store.load(), { kind: "usable" });
  assert.equal(lent(await f.store.lend()).account, "alpha");
  f.record("beta");
  writeFileSync(f.file("beta"), "x", { mode: 0o600 });
  f.store.load();
  rmSync(f.file("beta"));
  f.store.load();
  assert.equal(f.lines.length, 2);
});

test("an account added under an earlier name does not take over from the one in use", async () => {
  const f = fixture();
  f.record("m-middle");
  f.store.load();
  assert.equal(lent(await f.store.lend()).account, "m-middle");
  f.record("a-early");
  f.store.load();
  assert.equal(lent(await f.store.lend()).account, "m-middle");
  assert.deepEqual(
    f.store.snapshot().accounts.map(({ name, inUse }) => [name, inUse]),
    [
      ["a-early", false],
      ["m-middle", true],
    ],
  );
});

test("the account in use stays in use under a new name, and the first by name follows its removal", async () => {
  const f = fixture();
  f.record("m-middle");
  f.store.load();
  assert.equal(lent(await f.store.lend()).account, "m-middle");
  f.record("a-early");
  f.record("b-next");
  f.store.load();
  assert.equal(await f.store.rename("m-middle", "z-last"), "renamed");
  assert.equal(lent(await f.store.lend()).account, "z-last");
  f.answers.push({ status: 200 });
  assert.deepEqual(await f.store.remove("z-last"), {
    kind: "removed",
    revoke: "revoked",
  });
  assert.equal(lent(await f.store.lend()).account, "a-early");
});

test("a refresh answer whose refresh token is null keeps the old one", async () => {
  const f = fixture();
  f.record("alpha", { access_token: nearExpiry("alpha") });
  f.store.load();
  f.answers.push({
    status: 200,
    body: {
      access_token: accessFor("alpha", start + 10 * 86_400 * second),
      refresh_token: null,
    },
  });
  const result = lent(await f.store.lend());
  assert.equal(result.accessToken.reveal(), saved(f, "alpha").access_token);
  assert.equal(saved(f, "alpha").refresh_token, `refresh-alpha-${marker}`);
  assert.equal(f.store.snapshot().accounts[0]?.refreshFailure, null);
});

test("the account in use is the first by name that is not unusable", async () => {
  const f = fixture();
  f.record("b-second");
  f.record("a-first", {
    unusable: "the refresh token has expired",
  });
  f.record("c-third");
  f.store.load();
  const snapshot = f.store.snapshot();
  assert.deepEqual(
    snapshot.accounts.map(({ name, inUse, unusable }) => [
      name,
      inUse,
      unusable,
    ]),
    [
      ["a-first", false, "the refresh token has expired"],
      ["b-second", true, null],
      ["c-third", false, null],
    ],
  );
  assert.equal(lent(await f.store.lend()).account, "b-second");
  const only = fixture();
  only.record("alpha", { unusable: "the refresh token was revoked" });
  only.store.load();
  assert.deepEqual(await only.store.lend(), {
    kind: "unavailable",
    reason: "account unusable",
  });
});

test("a token that is not near expiry is lent with no request", async () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  const result = lent(await f.store.lend());
  assert.deepEqual(
    { ...result, accessToken: result.accessToken.reveal() },
    {
      kind: "lent",
      account: "alpha",
      accessToken: accessFor("alpha"),
      accountId: `id-alpha-${marker}`,
    },
  );
  assert.equal(String(result.accessToken), "[redacted]");
  assert.equal(f.calls.length, 0);
});

test("an unreadable expiry is never refreshed proactively", async () => {
  const f = fixture();
  f.record("alpha", { access_token: "not.a-jwt" });
  f.store.load();
  assert.equal(lent(await f.store.lend()).accessToken.reveal(), "not.a-jwt");
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.snapshot().accounts[0]?.expires, null);
});

test("a token within ten minutes of expiry is refreshed first and saved", async () => {
  const f = fixture();
  f.record("alpha", { access_token: nearExpiry("alpha") });
  f.store.load();
  f.answers.push(refreshed("alpha"));
  const result = lent(
    await f.store.lend({
      originator: "codex_cli_rs",
      userAgent: "codex/1.0 (Mac)",
    }),
  );
  assert.equal(result.accessToken.reveal(), accessFor("new-alpha"));
  assert.equal(f.calls.length, 1);
  const [call] = f.calls;
  assert.equal(call?.url, "http://token.test/oauth/token");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.redirect, "manual");
  assert.ok(call.init.signal instanceof AbortSignal);
  assert.deepEqual(call.init.headers, {
    "Content-Type": "application/json",
    originator: "codex_cli_rs",
    "User-Agent": "codex/1.0 (Mac)",
  });
  assert.deepEqual(call.body, {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: `refresh-alpha-${marker}`,
    refresh_reason: "proactive_expiry",
  });
  assert.deepEqual(saved(f, "alpha"), {
    version: 1,
    account_id: `id-alpha-${marker}`,
    access_token: accessFor("new-alpha"),
    refresh_token: `new-refresh-alpha-${marker}`,
  });
  assert.equal(statSync(f.file("alpha")).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(f.directory), ["alpha.json"]);
  assert.equal(JSON.stringify(saved(f, "alpha")).includes("id-token"), false);
});

test("exactly ten minutes before expiry refreshes and more does not", async () => {
  const f = fixture();
  f.record("alpha", { access_token: accessFor("alpha", start + 10 * minute) });
  f.record("beta", {
    access_token: accessFor("beta", start + 10 * minute + 2 * second),
  });
  f.store.load();
  f.answers.push(refreshed("alpha"));
  await f.store.lend();
  assert.equal(f.calls.length, 1);
  const g = fixture();
  g.record("beta", { access_token: accessFor("beta", start + 11 * minute) });
  g.store.load();
  await g.store.lend();
  assert.equal(g.calls.length, 0);
});

test("originator and User-Agent are sent only when printable ASCII of at most 256", async () => {
  for (const [value, sent] of [
    ["a".repeat(256), true],
    ["a".repeat(257), false],
    ["", false],
    ["tab\there", false],
    ["café", false],
    ["line\nbreak", false],
  ] as const) {
    const f = fixture();
    f.record("alpha", { access_token: nearExpiry("alpha") });
    f.store.load();
    f.answers.push(refreshed("alpha"));
    await f.store.lend({ originator: value, userAgent: value });
    const headers = f.calls[0]?.init.headers as Record<string, string>;
    assert.equal("originator" in headers, sent, JSON.stringify(value));
    assert.equal("User-Agent" in headers, sent, JSON.stringify(value));
  }
  const f = fixture();
  f.record("alpha", { access_token: nearExpiry("alpha") });
  f.store.load();
  f.answers.push(refreshed("alpha"));
  await f.store.lend();
  assert.deepEqual(f.calls[0]?.init.headers, {
    "Content-Type": "application/json",
  });
});

test("a missing refresh_token keeps the old one", async () => {
  const f = fixture();
  f.record("alpha", { access_token: nearExpiry("alpha") });
  f.store.load();
  f.answers.push({
    status: 200,
    body: { access_token: accessFor("new-alpha") },
  });
  await f.store.lend();
  assert.equal(saved(f, "alpha").refresh_token, `refresh-alpha-${marker}`);
  assert.equal(saved(f, "alpha").access_token, accessFor("new-alpha"));
});

test("requests that arrive during a refresh share it and wait for it", async () => {
  const f = fixture();
  f.record("alpha", { access_token: nearExpiry("alpha") });
  f.store.load();
  const gate = Promise.withResolvers<Response>();
  f.answers.push(gate.promise);
  const first = f.store.lend();
  const second = f.store.lend();
  await Promise.resolve();
  let done = false;
  void Promise.all([first, second]).then(() => {
    done = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(done, false);
  assert.equal(f.calls.length, 1);
  gate.resolve(Response.json(refreshed("alpha").body));
  const results = await Promise.all([first, second]);
  for (const result of results) {
    assert.equal(lent(result).accessToken.reveal(), accessFor("new-alpha"));
  }
  assert.equal(f.calls.length, 1);
});

test("a 401 for the current token refreshes once, with the guest's headers", async () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  f.answers.push(refreshed("alpha"));
  const token = accessFor("alpha");
  f.store.report({
    ...response("alpha", 401, token),
    originator: "codex_cli_rs",
    userAgent: "codex/2",
  });
  assert.equal(f.store.snapshot().accounts[0]?.refusedSince, start);
  f.clock.now += 5 * second;
  const next = lent(await f.store.lend());
  assert.equal(next.accessToken.reveal(), accessFor("new-alpha"));
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]?.body.refresh_reason, "unauthorized_recovery");
  assert.deepEqual(f.calls[0].init.headers, {
    "Content-Type": "application/json",
    originator: "codex_cli_rs",
    "User-Agent": "codex/2",
  });
  assert.deepEqual(f.lines, [
    "cog: the provider refused Codex account alpha (401)\n",
  ]);
});

test("a 401 for a token that is no longer current starts nothing", async () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  f.store.report(response("alpha", 401, accessFor("older")));
  f.store.report(response("gone", 401, accessFor("alpha")));
  await f.store.settled();
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.snapshot().accounts[0]?.refusedSince, null);
  assert.deepEqual(f.lines, []);
});

test("a 401 refreshes once per token and at most once in ten minutes", async () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  f.answers.push(refreshed("alpha"));
  const first = accessFor("alpha");
  f.store.report(response("alpha", 401, first));
  await f.store.settled();
  f.store.report(response("alpha", 401, first));
  await f.store.settled();
  assert.equal(f.calls.length, 1);

  const fresh = accessFor("new-alpha");
  f.clock.now += 9 * minute;
  f.store.report(response("alpha", 401, fresh));
  await f.store.settled();
  assert.equal(f.calls.length, 1, "inside ten minutes");

  f.clock.now += 1 * minute;
  f.answers.push(refreshed("again"));
  f.store.report(response("alpha", 401, fresh));
  await f.store.settled();
  assert.equal(f.calls.length, 2, "ten minutes after the first");
  f.store.report(response("alpha", 401, fresh));
  await f.store.settled();
  assert.equal(f.calls.length, 2, "the same token again");
  assert.equal(f.lines.length, 1);
});

test("more 401s are shown as refused since the first until a 2xx clears it", async () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  f.answers.push(refreshed("alpha"));
  f.store.report(response("alpha", 401, accessFor("alpha")));
  await f.store.settled();
  const fresh = accessFor("new-alpha");
  f.clock.now += 1 * minute;
  f.store.report(response("alpha", 401, fresh));
  f.clock.now += 1 * minute;
  f.store.report(response("alpha", 401, fresh));
  const account = f.store.snapshot().accounts[0];
  assert.equal(account?.refusedSince, start);
  assert.equal(account.unusable, null);
  assert.equal(lent(await f.store.lend()).account, "alpha");
  f.store.report(response("alpha", 200, accessFor("alpha")));
  assert.equal(f.store.snapshot().accounts[0]?.refusedSince, start);
  f.store.report(response("alpha", 503, fresh));
  assert.equal(f.store.snapshot().accounts[0]?.refusedSince, start);
  f.store.report(response("alpha", 200, fresh));
  assert.equal(f.store.snapshot().accounts[0]?.refusedSince, null);
  assert.equal(f.lines.length, 1);
});

test("a lend that arrives after a 401 waits for the refresh it started", async () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  const gate = Promise.withResolvers<Response>();
  f.answers.push(gate.promise);
  f.store.report(response("alpha", 401, accessFor("alpha")));
  const waiting = f.store.lend();
  let done = false;
  void waiting.then(() => {
    done = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(done, false);
  gate.resolve(Response.json(refreshed("alpha").body));
  assert.equal(
    lent(await waiting).accessToken.reveal(),
    accessFor("new-alpha"),
  );
  assert.equal(f.calls.length, 1);
});

const verdicts: [
  string,
  { status: number; body?: unknown; text?: string },
  string,
][] = [
  [
    "a 401",
    { status: 401, body: { error: "anything" } },
    "the provider refused the refresh token",
  ],
  [
    "an expired code",
    { status: 400, body: { error: { code: "refresh_token_expired" } } },
    "the refresh token has expired",
  ],
  [
    "a reused code",
    { status: 403, body: { error: { code: "Refresh_Token_Reused" } } },
    "the refresh token was already used",
  ],
  [
    "an invalidated code",
    { status: 400, body: { code: "refresh_token_invalidated" } },
    "the refresh token was revoked",
  ],
  [
    "invalid_grant with 400",
    { status: 400, body: { error: "invalid_grant" } },
    "the provider rejected the refresh token (invalid_grant)",
  ],
];

for (const [title, answer, reason] of verdicts) {
  test(`a refresh answered with ${title} marks the account unusable`, async () => {
    const f = fixture();
    f.record("alpha", { access_token: nearExpiry("alpha") });
    f.record("beta");
    f.store.load();
    f.answers.push({
      ...answer,
      body: { ...(answer.body as object), echo: `${marker}-echo` },
    });
    const result = lent(await f.store.lend());
    assert.equal(result.account, "beta");
    assert.equal(
      f.store.snapshot().accounts.find(({ name }) => name === "alpha")
        ?.unusable,
      reason,
    );
    assert.equal(saved(f, "alpha").unusable, reason);
    assert.equal(saved(f, "alpha").access_token, nearExpiry("alpha"));
    assert.deepEqual(f.lines, [
      `cog: Codex account alpha is unusable: ${reason}\n`,
    ]);

    const again = fixture();
    again.record("alpha", { unusable: reason });
    again.store.load();
    assert.equal(again.store.snapshot().accounts[0]?.unusable, reason);
    f.clock.now += 3600 * second;
    await f.store.lend();
    assert.equal(f.calls.length, 1, "an unusable account is not refreshed");
  });
}

test("a lone account that goes unusable answers unavailable until rm", async () => {
  const f = fixture();
  f.record("alpha", { access_token: nearExpiry("alpha") });
  f.store.load();
  f.answers.push({ status: 401 });
  assert.deepEqual(await f.store.lend(), {
    kind: "unavailable",
    reason: "account unusable",
  });
  f.store.load();
  assert.deepEqual(await f.store.lend(), {
    kind: "unavailable",
    reason: "account unusable",
  });
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.store.remove("alpha"), {
    kind: "removed",
    revoke: "not attempted",
  });
  assert.equal(f.calls.length, 1);
});

const transient: [string, Answer, string][] = [
  [
    "a 500",
    { status: 500, text: `${marker} server detail` },
    "the token endpoint answered 500",
  ],
  [
    "a 400 with another code",
    { status: 400, body: { error: "other" } },
    "the token endpoint answered 400",
  ],
  [
    "a 500 with the code __proto__",
    { status: 500, body: { error: "__proto__" } },
    "the token endpoint answered 500",
  ],
  [
    "a 500 with the code constructor",
    { status: 500, body: { error: { code: "constructor" } } },
    "the token endpoint answered 500",
  ],
  ["a redirect", { status: 302 }, "the token endpoint answered 302"],
  [
    "an answer that is not JSON",
    { status: 200, text: `<html>${marker}` },
    "the token endpoint's answer was not usable",
  ],
  [
    "an answer with no access_token",
    { status: 200, body: { refresh_token: "x" } },
    "the token endpoint's answer was not usable",
  ],
  [
    "an access_token that is not a string",
    { status: 200, body: { access_token: 7 } },
    "the token endpoint's answer was not usable",
  ],
  [
    "a refresh_token that is not usable",
    { status: 200, body: { access_token: "a.b.c", refresh_token: "a b" } },
    "the token endpoint's answer was not usable",
  ],
  [
    "a network error",
    new Error(`connect failed ${marker}`),
    "the token endpoint could not be reached",
  ],
  [
    "a timeout",
    new DOMException("timed out", "TimeoutError"),
    "the token endpoint did not answer in time",
  ],
];

for (const [title, answer, reason] of transient) {
  test(`a refresh that meets ${title} keeps the tokens and waits 60 seconds`, async () => {
    const f = fixture();
    f.record("alpha", { access_token: nearExpiry("alpha") });
    f.store.load();
    f.answers.push(answer);
    const result = lent(await f.store.lend());
    assert.equal(result.accessToken.reveal(), nearExpiry("alpha"));
    const account = f.store.snapshot().accounts[0];
    assert.equal(account?.unusable, null);
    assert.equal(account.inUse, true);
    assert.equal(account.refreshFailure, reason);
    assert.deepEqual(f.lines, [
      `cog: the refresh of Codex account alpha failed: ${reason}\n`,
    ]);
    assert.equal(saved(f, "alpha").access_token, nearExpiry("alpha"));

    f.clock.now += 59 * second;
    await f.store.lend();
    assert.equal(f.calls.length, 1, "inside the back-off");

    f.clock.now += 1 * second;
    f.answers.push(answer);
    await f.store.lend();
    assert.equal(f.calls.length, 2, "after the back-off");
    assert.equal(f.lines.length, 1, "the same message is written once");

    f.clock.now += 60 * second;
    f.answers.push(refreshed("alpha"));
    await f.store.lend();
    const after = f.store.snapshot().accounts[0];
    assert.equal(after?.refreshFailure, null);
    assert.equal(f.lines.join("").includes(marker), false);
  });
}

test("a 401-refresh also waits out the back-off after a failure", async () => {
  const f = fixture();
  f.record("alpha", { access_token: nearExpiry("alpha") });
  f.store.load();
  f.answers.push({ status: 500 });
  await f.store.lend();
  f.clock.now += 10 * second;
  f.store.report(response("alpha", 401, nearExpiry("alpha")));
  await f.store.settled();
  assert.equal(f.calls.length, 1);
});

test("a failed save keeps the tokens in memory, says so once and retries at the next lend", async () => {
  const f = fixture();
  f.record("alpha", { access_token: nearExpiry("alpha") });
  f.store.load();
  chmodSync(f.directory, 0o500);
  f.answers.push(refreshed("alpha"));
  const first = lent(await f.store.lend());
  assert.equal(first.accessToken.reveal(), accessFor("new-alpha"));
  assert.equal(
    f.store.snapshot().accounts[0]?.saveFailure,
    "the record cannot be saved (EACCES)",
  );
  assert.equal(saved(f, "alpha").access_token, nearExpiry("alpha"));
  await f.store.lend();
  await f.store.lend();
  assert.deepEqual(f.lines, [
    "cog: Codex account alpha: the record cannot be saved (EACCES); trying again at the next request\n",
  ]);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(readdirSync(f.directory), ["alpha.json"]);

  chmodSync(f.directory, 0o700);
  const next = lent(await f.store.lend());
  assert.equal(next.accessToken.reveal(), accessFor("new-alpha"));
  assert.equal(saved(f, "alpha").access_token, accessFor("new-alpha"));
  assert.equal(saved(f, "alpha").refresh_token, `new-refresh-alpha-${marker}`);
  assert.equal(f.store.snapshot().accounts[0]?.saveFailure, null);
  assert.deepEqual(readdirSync(f.directory), ["alpha.json"]);
});

test("an unusable mark that cannot be saved is kept and saved later", async () => {
  const f = fixture();
  f.record("alpha", { access_token: nearExpiry("alpha") });
  f.record("beta");
  f.store.load();
  chmodSync(f.directory, 0o500);
  f.answers.push({ status: 401 });
  assert.equal(lent(await f.store.lend()).account, "beta");
  assert.equal(saved(f, "alpha").unusable, undefined);
  chmodSync(f.directory, 0o700);
  await f.store.lend();
  assert.equal(
    saved(f, "alpha").unusable,
    "the provider refused the refresh token",
  );
});

test("remove revokes the refresh token, then deletes the record", async () => {
  const f = fixture();
  f.record("alpha");
  f.record("beta");
  f.store.load();
  f.answers.push({ status: 200, body: {} });
  assert.deepEqual(await f.store.remove("alpha"), {
    kind: "removed",
    revoke: "revoked",
  });
  assert.equal(f.calls[0]?.url, "http://token.test/oauth/revoke");
  assert.equal(f.calls[0].init.method, "POST");
  assert.equal(f.calls[0].init.redirect, "manual");
  assert.deepEqual(f.calls[0].init.headers, {
    "Content-Type": "application/json",
  });
  assert.deepEqual(f.calls[0].body, {
    token: `refresh-alpha-${marker}`,
    token_type_hint: "refresh_token",
    client_id: clientId,
  });
  assert.equal(existsSync(f.file("alpha")), false);
  assert.deepEqual(
    f.store.snapshot().accounts.map(({ name }) => name),
    ["beta"],
  );
  assert.deepEqual(await f.store.remove("alpha"), { kind: "unknown" });
  assert.equal(f.calls.length, 1);
});

for (const [title, answer] of [
  ["a 500", { status: 500, text: marker }],
  ["a network error", new Error(marker)],
] as const) {
  test(`remove still deletes the record when the revoke meets ${title}`, async () => {
    const f = fixture();
    f.record("alpha");
    f.store.load();
    f.answers.push(answer);
    assert.deepEqual(await f.store.remove("alpha"), {
      kind: "removed",
      revoke: "failed",
    });
    assert.equal(existsSync(f.file("alpha")), false);
    assert.deepEqual(f.store.load(), { kind: "none" });
    assert.deepEqual(f.lines, []);
  });
}

test("remove waits for a refresh in flight and revokes the new refresh token", async () => {
  const f = fixture();
  f.record("alpha", { access_token: nearExpiry("alpha") });
  f.store.load();
  f.answers.push(refreshed("alpha"), { status: 200 });
  const lending = f.store.lend();
  const removing = f.store.remove("alpha");
  await lending;
  await removing;
  assert.equal(f.calls[1]?.body.token, `new-refresh-alpha-${marker}`);
});

test("a refresh that finishes after its account was removed saves nothing", async () => {
  const f = fixture();
  f.record("alpha", { access_token: nearExpiry("alpha") });
  f.store.load();
  const gate = Promise.withResolvers<Response>();
  f.answers.push(gate.promise);
  const lending = f.store.lend();
  await new Promise((resolve) => setTimeout(resolve, 5));
  rmSync(f.file("alpha"));
  f.store.load();
  gate.resolve(Response.json(refreshed("alpha").body));
  assert.equal((await lending).kind, "unavailable");
  assert.deepEqual(readdirSync(f.directory), []);
});

// mock.module reaches the named imports of node:fs that gateway/codex.ts
// holds, which spyOn on the default export does not.
function failUnlinks(failing: ReadonlyMap<string, string>): void {
  const real = { ...fs };
  void mock.module("node:fs", () => ({
    ...real,
    default: real,
    unlinkSync: (...args: Parameters<typeof fs.unlinkSync>) => {
      const code =
        typeof args[0] === "string" ? failing.get(args[0]) : undefined;
      if (code !== undefined) {
        throw Object.assign(new Error(`${code}: made up`), { code });
      }
      real.unlinkSync(...args);
    },
  }));
  onTestFinished(() => {
    void mock.module("node:fs", () => ({ ...real, default: real }));
  });
}

test("a rename whose unlink of the old name fails removes the new name and keeps the account", async () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  failUnlinks(new Map([[f.file("alpha"), "EPERM"]]));
  await assert.rejects(
    f.store.rename("alpha", "bravo"),
    /^Error: cannot rename Codex account alpha \(EPERM\)$/u,
  );
  assert.equal(existsSync(f.file("alpha")), true);
  assert.equal(existsSync(f.file("bravo")), false);
  assert.deepEqual(
    f.store.snapshot().accounts.map(({ name }) => name),
    ["alpha"],
  );
});

test("a rename whose old name is gone by the unlink keeps the new name", async () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  failUnlinks(new Map([[f.file("alpha"), "ENOENT"]]));
  assert.equal(await f.store.rename("alpha", "bravo"), "renamed");
  assert.equal(existsSync(f.file("bravo")), true);
  assert.deepEqual(
    f.store.snapshot().accounts.map(({ name }) => name),
    ["bravo"],
  );
});

test("a rename that cannot undo its link says that both names exist and which to remove", async () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  failUnlinks(
    new Map([
      [f.file("alpha"), "EPERM"],
      [f.file("bravo"), "EIO"],
    ]),
  );
  await assert.rejects(
    f.store.rename("alpha", "bravo"),
    /^Error: cannot rename Codex account alpha: both alpha\.json and bravo\.json exist; remove alpha\.json by hand$/u,
  );
  assert.equal(existsSync(f.file("alpha")), true);
  assert.equal(existsSync(f.file("bravo")), true);
  assert.equal(f.lines.join("").includes(marker), false);
});

test("remove and rename of a name that an unusable store never read say that the store is unusable", async () => {
  const f = fixture();
  f.record("alpha");
  writeFileSync(path.join(f.directory, "notes.txt"), "");
  assert.equal(f.store.load().kind, "unusable");
  const refusal =
    /^Error: the Codex accounts are not usable: a Codex login entry has a name that is not allowed$/u;
  await assert.rejects(f.store.remove("alpha"), refusal);
  await assert.rejects(f.store.rename("alpha", "bravo"), refusal);
  assert.equal(await f.store.rename("Bad", "bravo"), "invalid");
  assert.deepEqual(
    new Set(readdirSync(f.directory)),
    new Set(["alpha.json", "notes.txt"]),
  );
  assert.equal(f.calls.length, 0);

  rmSync(path.join(f.directory, "notes.txt"));
  assert.equal(f.store.load().kind, "usable");
  assert.equal(await f.store.rename("nobody", "bravo"), "unknown");
  f.answers.push({ status: 200 });
  assert.deepEqual(await f.store.remove("alpha"), {
    kind: "removed",
    revoke: "revoked",
  });
  assert.deepEqual(await f.store.remove("alpha"), { kind: "unknown" });
});

test("rename moves the file and the account and never replaces", async () => {
  const f = fixture();
  f.record("alpha");
  f.record("beta");
  f.store.load();
  assert.equal(await f.store.rename("alpha", "beta"), "exists");
  assert.equal(await f.store.rename("nobody", "gamma"), "unknown");
  assert.equal(await f.store.rename("alpha", "Bad Name"), "invalid");
  assert.equal(await f.store.rename("Bad", "gamma"), "invalid");
  assert.equal(saved(f, "alpha").account_id, `id-alpha-${marker}`);

  writeFileSync(f.file("gamma"), "occupied", { mode: 0o600 });
  assert.equal(await f.store.rename("alpha", "gamma"), "exists");
  assert.equal(readFileSync(f.file("gamma"), "utf8"), "occupied");
  assert.equal(existsSync(f.file("alpha")), true);
  rmSync(f.file("gamma"));

  assert.equal(await f.store.rename("alpha", "gamma"), "renamed");
  assert.equal(existsSync(f.file("alpha")), false);
  assert.equal(saved(f, "gamma").account_id, `id-alpha-${marker}`);
  assert.equal(statSync(f.file("gamma")).mode & 0o777, 0o600);
  assert.deepEqual(
    f.store.snapshot().accounts.map(({ name }) => name),
    ["beta", "gamma"],
  );
  assert.equal(lent(await f.store.lend()).account, "beta");
  f.store.report(response("alpha", 401, accessFor("alpha")));
  await f.store.settled();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.store.load(), { kind: "usable" });
});

test("a rename carries tokens that were not yet saved to the new name", async () => {
  const f = fixture();
  f.record("alpha", { access_token: nearExpiry("alpha") });
  f.store.load();
  chmodSync(f.directory, 0o500);
  f.answers.push(refreshed("alpha"));
  await f.store.lend();
  chmodSync(f.directory, 0o700);
  assert.equal(await f.store.rename("alpha", "beta"), "renamed");
  assert.equal(saved(f, "beta").access_token, accessFor("new-alpha"));
  assert.deepEqual(readdirSync(f.directory), ["beta.json"]);
});

const full = (extra: Record<string, string> = {}): string[] =>
  Object.entries({
    "x-codex-active-limit": "premium",
    "x-codex-plan-type": "pro",
    "x-codex-primary-used-percent": "12.5",
    "x-codex-primary-window-minutes": "300",
    "x-codex-primary-reset-at": String((start + 2 * 3600 * second) / 1000),
    "x-codex-secondary-used-percent": "40",
    "x-codex-secondary-window-minutes": "10080",
    "x-codex-secondary-reset-at": String((start + 86_400 * second) / 1000),
    ...extra,
  }).flat();

test("readings are kept per limit with validated numbers", () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  const token = accessFor("alpha");
  f.store.report(response("alpha", 200, token, full()));
  const [reading] = f.store.snapshot().accounts[0]?.readings ?? [];
  assert.deepEqual(reading, {
    limit: "premium",
    primary: {
      usedPercent: 12.5,
      windowMinutes: 300,
      resetsAt: start + 2 * 3600 * second,
    },
    secondary: {
      usedPercent: 40,
      windowMinutes: 10_080,
      resetsAt: start + 86_400 * second,
    },
    readAt: start,
  });
  f.clock.now += minute;
  f.store.report(
    response(
      "alpha",
      429,
      token,
      full({ "X-Codex-Primary-Used-Percent": "99" }),
    ),
  );
  assert.equal(
    f.store.snapshot().accounts[0]?.readings[0]?.primary?.usedPercent,
    12.5,
    "a header whose name appears twice reads the first",
  );
});

test("a secondary window of 0 minutes with no reset is none", () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  f.store.report(
    response(
      "alpha",
      200,
      accessFor("alpha"),
      full({
        "x-codex-secondary-used-percent": "0",
        "x-codex-secondary-window-minutes": "0",
        "x-codex-secondary-reset-at": "",
      }),
    ),
  );
  const reading = f.store.snapshot().accounts[0]?.readings[0];
  assert.equal(reading?.secondary, null);
  assert.equal(reading.primary?.usedPercent, 12.5);
});

const badValues: [string, Record<string, string>][] = [
  ["a limit name with capitals", { "x-codex-active-limit": "Premium" }],
  ["a limit name with a dash", { "x-codex-active-limit": "image-gen" }],
  ["a limit name of 33 characters", { "x-codex-active-limit": "a".repeat(33) }],
  ["an empty limit name", { "x-codex-active-limit": "" }],
];

for (const [title, headers] of badValues) {
  test(`no reading is kept for ${title}`, () => {
    const f = fixture();
    f.record("alpha");
    f.store.load();
    f.store.report(response("alpha", 200, accessFor("alpha"), full(headers)));
    assert.deepEqual(f.store.snapshot().accounts[0]?.readings, []);
  });
}

const badFields: [string, Record<string, string>, unknown][] = [
  ["a percent above 100", { "x-codex-primary-used-percent": "101" }, null],
  ["a negative percent", { "x-codex-primary-used-percent": "-1" }, null],
  [
    "a percent that is not a number",
    { "x-codex-primary-used-percent": "NaN" },
    null,
  ],
  [
    "a percent in exponent form",
    { "x-codex-primary-used-percent": "1e1" },
    null,
  ],
  ["an empty percent", { "x-codex-primary-used-percent": "" }, null],
];

for (const [title, headers] of badFields) {
  test(`a window with ${title} is dropped and the other kept`, () => {
    const f = fixture();
    f.record("alpha");
    f.store.load();
    f.store.report(response("alpha", 200, accessFor("alpha"), full(headers)));
    const reading = f.store.snapshot().accounts[0]?.readings[0];
    assert.equal(reading?.primary, null);
    assert.equal(reading.secondary?.usedPercent, 40);
  });
}

test("a window keeps its percent when its minutes or reset are not believable", () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  f.store.report(
    response(
      "alpha",
      200,
      accessFor("alpha"),
      full({
        "x-codex-primary-window-minutes": "9999999",
        "x-codex-primary-reset-at": String(
          (start + 9 * 86_400 * second) / 1000,
        ),
        "x-codex-secondary-window-minutes": "ten",
        "x-codex-secondary-reset-at": "soon",
      }),
    ),
  );
  const reading = f.store.snapshot().accounts[0]?.readings[0];
  assert.deepEqual(reading?.primary, {
    usedPercent: 12.5,
    windowMinutes: null,
    resetsAt: null,
  });
  assert.deepEqual(reading.secondary, {
    usedPercent: 40,
    windowMinutes: null,
    resetsAt: null,
  });
});

test("at most eight limits are kept, the oldest reading going first", () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  const token = accessFor("alpha");
  for (let index = 0; index < 9; index++) {
    f.clock.now += second;
    f.store.report(
      response(
        "alpha",
        200,
        token,
        full({ "x-codex-active-limit": `l${String(index)}` }),
      ),
    );
  }
  const limits = f.store
    .snapshot()
    .accounts[0]?.readings.map(({ limit }) => limit);
  assert.deepEqual(limits, ["l1", "l2", "l3", "l4", "l5", "l6", "l7", "l8"]);
  f.clock.now += second;
  f.store.report(
    response("alpha", 200, token, full({ "x-codex-active-limit": "l1" })),
  );
  assert.equal(f.store.snapshot().accounts[0]?.readings.length, 8);
  f.store.report(response("alpha", 200, token, []));
  assert.equal(f.store.snapshot().accounts[0]?.readings.length, 8);
});

test("readings are in memory only", () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  const before = readFileSync(f.file("alpha"), "utf8");
  f.store.report(response("alpha", 200, accessFor("alpha"), full()));
  assert.equal(readFileSync(f.file("alpha"), "utf8"), before);
  const other = new CodexStore({
    directory: f.directory,
    stderr: (line) => f.lines.push(line),
  });
  other.load();
  assert.deepEqual(other.snapshot().accounts[0]?.readings, []);
});

test("no token, account ID or provider text reaches stderr, an error or the snapshot", async () => {
  const f = fixture();
  f.record("alpha", { access_token: nearExpiry("alpha") });
  f.record("beta", { access_token: nearExpiry("beta") });
  f.store.load();
  f.answers.push(
    { status: 500, text: `${marker} echoed token` },
    {
      status: 401,
      body: { error: { code: "refresh_token_reused", message: marker } },
    },
  );
  await f.store.lend();
  f.clock.now += 2 * minute;
  await f.store.lend();
  f.store.report(response("beta", 401, nearExpiry("beta")));
  chmodSync(f.directory, 0o500);
  f.answers.push(new Error(`${marker} reset`));
  f.clock.now += 2 * minute;
  await f.store.lend();
  chmodSync(f.directory, 0o700);
  const text = JSON.stringify([f.lines, f.store.snapshot()]);
  assert.ok(f.lines.length >= 3);
  assert.equal(text.includes(marker), false, text);
  assert.equal(text.includes("eyJ"), false);

  const bad = fixture();
  bad.record("alpha");
  chmodSync(bad.file("alpha"), 0o644);
  bad.store.load();
  assert.equal(
    JSON.stringify([bad.lines, bad.store.snapshot()]).includes(marker),
    false,
  );
  chmodSync(bad.directory, 0o500);
  let removal: unknown;
  try {
    await bad.store.remove("alpha");
  } catch (error) {
    removal = error;
  }
  chmodSync(bad.directory, 0o700);
  assert.equal(String(removal).includes(marker), false);
});

test("a remove that cannot unlink throws and leaves the account in use", async () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  f.answers.push({ status: 200 });
  chmodSync(f.directory, 0o500);
  await assert.rejects(
    f.store.remove("alpha"),
    /^Error: cannot remove Codex account alpha \(EACCES\)$/u,
  );
  chmodSync(f.directory, 0o700);
  assert.equal(f.store.snapshot().accounts.length, 1);
  assert.equal(existsSync(f.file("alpha")), true);
});

test("a token whose 401-refresh failed is not refreshed for a 401 again", async () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  const token = accessFor("alpha");
  f.answers.push({ status: 500 });
  f.store.report(response("alpha", 401, token));
  await f.store.settled();
  f.clock.now += 11 * minute;
  f.store.report(response("alpha", 401, token));
  await f.store.settled();
  assert.equal(f.calls.length, 1);
});

test("a snapshot serializes with no token in it", async () => {
  const f = fixture();
  f.record("alpha");
  f.store.load();
  lent(await f.store.lend());
  const text = JSON.stringify(f.store.snapshot());
  assert.equal(text.includes(accessFor("alpha")), false);
  assert.equal(text.includes(`refresh-alpha-${marker}`), false);
});
