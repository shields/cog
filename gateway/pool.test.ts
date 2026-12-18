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
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, onTestFinished, spyOn, test } from "bun:test";
import {
  AccountPool,
  loadPool,
  unconfiguredReason,
  type Account,
  type PoolLoad,
  type SavedAccount,
} from "./pool.ts";
import { Secret } from "./secret.ts";

afterEach(() => {
  process.stderr.write = original;
});

const original = process.stderr.write.bind(process.stderr);

function captureStderr(): string[] {
  const lines: string[] = [];
  spyOn(process.stderr, "write").mockImplementation((chunk: string) => {
    lines.push(chunk);
    return true;
  });
  return lines;
}

const marker = "zq7x-made-up-part";
const goodToken = `sk-ant-oat01-${marker}`;

function scratch(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-pool-"));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

function makePool(
  files: Record<string, string>,
  directoryMode = 0o700,
): string {
  const directory = path.join(scratch(), "claude-pool");
  mkdirSync(directory);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(directory, name);
    writeFileSync(file, content);
    chmodSync(file, 0o600);
  }
  chmodSync(directory, directoryMode);
  return directory;
}

function reason(load: PoolLoad): string {
  if (load.usable) {
    assert.fail("the pool is usable");
  }
  return load.reason;
}

function accountsOf(load: PoolLoad): Account[] {
  if (!load.usable) {
    assert.fail(load.reason);
  }
  return load.accounts;
}

function revealed(load: PoolLoad): { name: string; token: string }[] {
  return accountsOf(load).map((account) => ({
    ...account,
    token: account.token.reveal(),
  }));
}

function names(load: PoolLoad): string[] {
  return accountsOf(load).map(({ name }) => name);
}

test("a pool directory of well-formed account files loads, in name order", () => {
  const directory = makePool({
    zed: `${goodToken}\n`,
    "a-1": goodToken,
    "0": "sk-ant-oat01-other",
  });
  const load = loadPool(directory);
  assert.deepEqual(revealed(load), [
    { name: "0", token: "sk-ant-oat01-other" },
    { name: "a-1", token: goodToken },
    { name: "zed", token: goodToken },
  ]);
});

test("names of one and of thirty-two characters, and tokens of the longest length, are accepted", () => {
  const longest = `sk-ant-oat${"x".repeat(4096 - 10)}`;
  assert.equal(longest.length, 4096);
  const directory = makePool({
    a: "sk-ant-oat",
    ["a" + "-b".repeat(15) + "c"]: longest,
    z0: `${longest}\n`,
  });
  assert.equal(
    accountsOf(loadPool(directory))
      .find(({ name }) => name === "z0")
      ?.token.reveal(),
    longest,
  );
});

test("a token may hold every visible ASCII character after its prefix", () => {
  const visible = Array.from({ length: 0x7e - 0x21 + 1 }, (_, index) =>
    String.fromCodePoint(0x21 + index),
  ).join("");
  const token = `sk-ant-oat${visible}`;
  const directory = makePool({ a: token, b: `${token}\n` });
  assert.deepEqual(revealed(loadPool(directory)), [
    { name: "a", token },
    { name: "b", token },
  ]);
});

test("entries whose names start with a dot are ignored, whatever they are", () => {
  const directory = makePool({
    ok: goodToken,
    ".ok.tmp": "not a token at all\nsecond line",
    ".empty": "",
  });
  mkdirSync(path.join(directory, ".dir"));
  symlinkSync("/nonexistent", path.join(directory, ".link"));
  writeFileSync(path.join(directory, ".open"), goodToken, { mode: 0o666 });
  chmodSync(path.join(directory, ".open"), 0o666);
  assert.deepEqual(names(loadPool(directory)), ["ok"]);
});

test("a missing directory is a pool that is not configured, and a file, a symbolic link and a directory open to group or other are refused", () => {
  const base = scratch();
  assert.equal(
    reason(loadPool(path.join(base, "missing"))),
    unconfiguredReason,
  );
  writeFileSync(path.join(base, "file"), goodToken);
  assert.equal(
    reason(loadPool(path.join(base, "file"))),
    "the Claude pool location is not a real directory",
  );
  const real = makePool({ a: goodToken });
  symlinkSync(real, path.join(base, "link"));
  assert.equal(
    reason(loadPool(path.join(base, "link"))),
    "the Claude pool location is not a real directory",
  );
  assert.equal(loadPool(real).usable, true);
  for (const mode of [0o750, 0o705, 0o770, 0o707, 0o755, 0o777, 0o710, 0o701]) {
    const open = makePool({ a: goodToken }, mode);
    assert.equal(
      reason(loadPool(open)),
      "the Claude pool directory is accessible to group or other",
      mode.toString(8),
    );
  }
});

test("a directory with no account is a pool that is not configured, and so is one that holds only ignored entries", () => {
  assert.equal(reason(loadPool(makePool({}))), unconfiguredReason);
  assert.equal(
    reason(loadPool(makePool({ ".tmp": goodToken }))),
    unconfiguredReason,
  );
});

test("each rule on an account file refuses the whole pool, even beside a good account", () => {
  const cases: [string, () => string, string][] = [
    [
      "a symbolic link",
      () => {
        const directory = makePool({ good: goodToken });
        const target = path.join(scratch(), "target");
        writeFileSync(target, goodToken);
        chmodSync(target, 0o600);
        symlinkSync(target, path.join(directory, "link"));
        return directory;
      },
      "account link is not a regular file",
    ],
    [
      "a directory",
      () => {
        const directory = makePool({ good: goodToken });
        mkdirSync(path.join(directory, "sub"), { mode: 0o700 });
        return directory;
      },
      "account sub is not a regular file",
    ],
    [
      "a file readable by group",
      () => {
        const directory = makePool({ good: goodToken, bad: goodToken });
        chmodSync(path.join(directory, "bad"), 0o640);
        return directory;
      },
      "account bad is accessible to group or other",
    ],
    [
      "a file readable by other",
      () => {
        const directory = makePool({ good: goodToken, bad: goodToken });
        chmodSync(path.join(directory, "bad"), 0o604);
        return directory;
      },
      "account bad is accessible to group or other",
    ],
    [
      "a file writable by group",
      () => {
        const directory = makePool({ good: goodToken, bad: goodToken });
        chmodSync(path.join(directory, "bad"), 0o620);
        return directory;
      },
      "account bad is accessible to group or other",
    ],
    [
      "an upper-case name",
      () => makePool({ good: goodToken, Bad: goodToken }),
      "an entry has a name that is not allowed",
    ],
    [
      "a name with a dot inside",
      () => makePool({ good: goodToken, "a.b": goodToken }),
      "an entry has a name that is not allowed",
    ],
    [
      "a name with an underscore",
      () => makePool({ good: goodToken, a_b: goodToken }),
      "an entry has a name that is not allowed",
    ],
    [
      "a name that starts with a dash",
      () => makePool({ good: goodToken, "-a": goodToken }),
      "an entry has a name that is not allowed",
    ],
    [
      "a name of thirty-three characters",
      () => makePool({ good: goodToken, ["a".repeat(33)]: goodToken }),
      "an entry has a name that is not allowed",
    ],
    [
      "a name with a space",
      () => makePool({ good: goodToken, "a b": goodToken }),
      "an entry has a name that is not allowed",
    ],
    [
      "an empty file",
      () => makePool({ good: goodToken, bad: "" }),
      "account bad must hold one token of at most 4096 characters",
    ],
    [
      "a file of one newline",
      () => makePool({ good: goodToken, bad: "\n" }),
      "account bad must hold one token of at most 4096 characters",
    ],
    [
      "two lines",
      () =>
        makePool({ good: goodToken, bad: `${goodToken}\nsk-ant-oat01-b\n` }),
      "account bad must hold one token of visible ASCII characters",
    ],
    [
      "two trailing newlines",
      () => makePool({ good: goodToken, bad: `${goodToken}\n\n` }),
      "account bad must hold one token of visible ASCII characters",
    ],
    [
      "a leading newline",
      () => makePool({ good: goodToken, bad: `\n${goodToken}` }),
      "account bad must hold one token of visible ASCII characters",
    ],
    [
      "a trailing space",
      () => makePool({ good: goodToken, bad: `${goodToken} ` }),
      "account bad must hold one token of visible ASCII characters",
    ],
    [
      "a trailing space and newline",
      () => makePool({ good: goodToken, bad: `${goodToken} \n` }),
      "account bad must hold one token of visible ASCII characters",
    ],
    [
      "a carriage return",
      () => makePool({ good: goodToken, bad: `${goodToken}\r\n` }),
      "account bad must hold one token of visible ASCII characters",
    ],
    [
      "a space inside",
      () => makePool({ good: goodToken, bad: `sk-ant-oat01-a ${marker}` }),
      "account bad must hold one token of visible ASCII characters",
    ],
    [
      "a byte above ASCII",
      () => makePool({ good: goodToken, bad: `sk-ant-oat01-\u{E9}${marker}` }),
      "account bad must hold one token of visible ASCII characters",
    ],
    [
      "a delete character",
      () => makePool({ good: goodToken, bad: `sk-ant-oat01-\u{7F}${marker}` }),
      "account bad must hold one token of visible ASCII characters",
    ],
    [
      "the wrong prefix",
      () => makePool({ good: goodToken, bad: `sk-ant-api03-${marker}` }),
      "account bad must hold a token that starts with sk-ant-oat",
    ],
    [
      "a prefix that is only almost right",
      () => makePool({ good: goodToken, bad: `sk-ant-oa-${marker}` }),
      "account bad must hold a token that starts with sk-ant-oat",
    ],
    [
      "a token of 4097 characters",
      () =>
        makePool({
          good: goodToken,
          bad: `sk-ant-oat${marker}${"x".repeat(4097 - 10 - marker.length)}`,
        }),
      "account bad must hold one token of at most 4096 characters",
    ],
    [
      "a file far larger than any token",
      () =>
        makePool({
          good: goodToken,
          bad: `sk-ant-oat${marker}${"x".repeat(100_000)}`,
        }),
      "account bad is larger than a token",
    ],
  ];
  for (const [name, build, expected] of cases) {
    const load = loadPool(build());
    assert.equal(reason(load), expected, name);
    assert.ok(!reason(load).includes(marker), name);
  }
});

test("a reason never holds file content, and names an entry only when its name is a valid account name", () => {
  const directory = makePool({
    good: goodToken,
    "Secret-Name": marker,
  });
  assert.ok(!reason(loadPool(directory)).includes("Secret-Name"));
  for (const content of [
    marker,
    `${marker}\n${marker}`,
    `sk-ant-api03-${marker}`,
    `sk-ant-oat01-${marker} `,
    `sk-ant-oat01-${marker}\u{E9}`,
    "x".repeat(5000) + marker,
  ]) {
    const message = reason(loadPool(makePool({ bad: content })));
    assert.ok(message.startsWith("account bad "), message);
    assert.ok(!message.includes(marker), message);
    assert.ok(!message.includes("sk-ant-api03"), message);
  }
});

test("an unreadable account file is refused by its code, not its content", () => {
  const directory = makePool({ bad: goodToken });
  const read = spyOn(fs, "readFileSync").mockImplementation(() => {
    throw Object.assign(new Error(`EIO: i/o error, read ${marker}`), {
      code: "EIO",
    });
  });
  onTestFinished(() => {
    read.mockRestore();
  });
  assert.equal(reason(loadPool(directory)), "account bad cannot be read (EIO)");
});

test("a pool directory that cannot be examined or listed is refused by its code, not read as a pool that is not configured", () => {
  const base = scratch();
  writeFileSync(path.join(base, "file"), goodToken);
  assert.equal(
    reason(loadPool(path.join(base, "file", "claude-pool"))),
    "the Claude pool directory cannot be read (ENOTDIR)",
  );
  const directory = makePool({ a: goodToken });
  const list = spyOn(fs, "readdirSync").mockImplementation(() => {
    throw Object.assign(
      new Error(`EPERM: operation not permitted, scandir ${marker}`),
      { code: "EPERM" },
    );
  });
  onTestFinished(() => {
    list.mockRestore();
  });
  assert.equal(
    reason(loadPool(directory)),
    "the Claude pool directory cannot be read (EPERM)",
  );
});

const start = 1_800_000_000_000;
const second = 1000;
const hour = 3_600_000;
const day = 86_400_000;
const week = 7 * day;

function tokenOf(name: string): string {
  return `sk-ant-oat01-${name}-${marker}`;
}

function makeAccounts(...names: string[]): Account[] {
  return names.map((name) => ({ name, token: new Secret(tokenOf(name)) }));
}

function rank(instanceId: string, name: string): string {
  return createHash("sha256").update(`${instanceId}\0${name}`).digest("hex");
}

function order(instanceId: string, accounts: string[]): string[] {
  return accounts.toSorted((a, b) => {
    const left = rank(instanceId, a);
    const right = rank(instanceId, b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

const trio = ["alpha", "bravo", "charlie"];

function trioPool(): AccountPool {
  return new AccountPool(makeAccounts(...trio), null);
}

function utilization(value: string, reset?: string, bucket = "5h"): string[] {
  return [
    `anthropic-ratelimit-unified-${bucket}-utilization`,
    value,
    ...(reset === undefined
      ? []
      : [`anthropic-ratelimit-unified-${bucket}-reset`, reset]),
  ];
}

function epoch(milliseconds: number): string {
  return String(milliseconds / second);
}

const vms = Array.from({ length: 40 }, (_, index) => `vm-${String(index)}`);

function readAll(
  pool: AccountPool,
  reset: number,
  at: number,
  except?: string,
): void {
  for (const name of trio.filter((name) => name !== except)) {
    pool.observe(name, 200, utilization("0.1", epoch(reset), "7d"), at);
  }
}

test("the order of accounts is the hash order for each VM, stable for one VM and different between VMs", () => {
  const pool = trioPool();
  const chosen = new Set<string>();
  for (const vm of vms) {
    const first = pool.choose(vm, start).name;
    assert.equal(first, order(vm, trio)[0], vm);
    assert.equal(pool.choose(vm, start + day).name, first);
    assert.equal(
      new AccountPool(makeAccounts(...trio.toReversed()), null).choose(
        vm,
        start,
      ).name,
      first,
    );
    chosen.add(first);
  }
  assert.equal(chosen.size, 3);
});

test("choose returns the account with its token, and never reads the clock", () => {
  const clock = spyOn(Date, "now");
  onTestFinished(() => {
    clock.mockRestore();
  });
  const pool = trioPool();
  const account = pool.choose("vm-1", start);
  assert.deepEqual(
    { ...account, token: account.token.reveal() },
    { name: account.name, token: tokenOf(account.name) },
  );
  pool.observe(account.name, 200, utilization("0.1"), start);
  pool.snapshot(start);
  assert.equal(clock.mock.calls.length, 0);
});

test("a loaded account and the one that choose returns refuse to serialize", () => {
  const accounts = accountsOf(loadPool(makePool({ a: goodToken })));
  assert.throws(() => JSON.stringify(accounts), TypeError);
  const chosen = new AccountPool(accounts, null).choose("vm-1", start);
  assert.throws(() => JSON.stringify(chosen), TypeError);
});

test("a VM leaves an account at 1 and returns when the bucket's reset has passed", () => {
  const pool = trioPool();
  const vm = vms[0] ?? "";
  const [first, second_] = order(vm, trio);
  assert.ok(first && second_);
  readAll(pool, start + 6 * hour, start);
  pool.observe(first, 200, utilization("1", epoch(start + 2 * hour)), start);
  assert.equal(pool.choose(vm, start).name, second_);
  assert.equal(pool.choose(vm, start + 2 * hour - 1).name, second_);
  assert.equal(pool.choose(vm, start + 2 * hour).name, first);
  assert.equal(pool.choose(vm, start + 3 * hour).name, first);
});

test("accounts go in the order of their latest known reset, soonest first, whatever each VM's hash order", () => {
  for (const vm of vms) {
    const pool = trioPool();
    pool.observe(
      "alpha",
      200,
      utilization("0.5", epoch(start + 3 * day), "7d"),
      start,
    );
    pool.observe(
      "bravo",
      200,
      utilization("0.9", epoch(start + day), "7d"),
      start,
    );
    pool.observe(
      "charlie",
      200,
      [
        ...utilization("0.1", epoch(start + 2 * day), "7d"),
        ...utilization("0.1", epoch(start + hour), "5h"),
      ],
      start,
    );
    assert.equal(pool.choose(vm, start).name, "bravo", vm);
    pool.observe(
      "bravo",
      200,
      utilization("1", epoch(start + day), "7d"),
      start,
    );
    assert.equal(pool.choose(vm, start).name, "charlie", vm);
    pool.observe(
      "charlie",
      429,
      ["anthropic-ratelimit-unified-status", "rejected"],
      start,
    );
    assert.equal(pool.choose(vm, start).name, "alpha", vm);
  }
});

test("while some weekly reset is known, an account that has not answered goes first and one that answered without a weekly reset goes last", () => {
  const [a, b, c] = order("vm-7", trio);
  assert.ok(a && b && c);
  const pool = trioPool();
  const weekly = (name: string, reset: number | undefined): void => {
    pool.observe(
      name,
      200,
      utilization("0.1", reset === undefined ? undefined : epoch(reset), "7d"),
      start,
    );
  };
  weekly(b, start + day);
  weekly(a, start + hour);
  assert.equal(pool.choose("vm-7", start).name, c);
  weekly(c, undefined);
  assert.equal(pool.choose("vm-7", start).name, a);
  pool.observe(c, 403, [], start);
  assert.equal(pool.choose("vm-7", start).name, a);
  assert.equal(pool.choose("vm-7", start + hour).name, b);
  weekly(c, start + 2 * day);
  assert.equal(pool.choose("vm-7", start + hour).name, b);
  pool.observe(b, 200, utilization("1", epoch(start + day), "7d"), start);
  assert.equal(pool.choose("vm-7", start + hour).name, c);

  const fiveHour = trioPool();
  fiveHour.observe(
    a,
    200,
    utilization("0.1", epoch(start + hour), "5h"),
    start,
  );
  fiveHour.observe(b, 200, utilization("0.1", epoch(start + day), "7d"), start);
  assert.equal(fiveHour.choose("vm-7", start).name, c);
  fiveHour.observe(c, 403, [], start);
  assert.equal(fiveHour.choose("vm-7", start).name, b);

  const none = trioPool();
  for (const name of trio) {
    none.observe(name, 200, utilization("0.1", epoch(start + hour)), start);
  }
  none.observe(c, 403, [], start);
  assert.equal(none.choose("vm-7", start).name, a);
});

test("only the weekly windows' resets order the accounts", () => {
  const pool = trioPool();
  pool.observe(
    "alpha",
    200,
    [
      ...utilization("0.1", epoch(start + day), "7d"),
      ...utilization("0.1", epoch(start + 6 * day), "overage"),
      ...utilization("0.1", epoch(start + 6 * day), "5h"),
    ],
    start,
  );
  pool.observe(
    "bravo",
    200,
    [
      ...utilization("0.1", epoch(start + 3 * day), "7d"),
      ...utilization("0.1", epoch(start + 2 * day), "7d_opus"),
    ],
    start,
  );
  pool.observe(
    "charlie",
    200,
    utilization("0.1", epoch(start + 4 * day), "7d_oi"),
    start,
  );
  for (const vm of vms) {
    assert.equal(pool.choose(vm, start).name, "alpha", vm);
  }
  pool.observe("alpha", 200, utilization("1", epoch(start + day), "7d"), start);
  for (const vm of vms) {
    assert.equal(pool.choose(vm, start).name, "bravo", vm);
  }
  pool.observe(
    "bravo",
    200,
    utilization("0.1", epoch(start + 5 * day), "7d_opus"),
    start + second,
  );
  for (const vm of vms) {
    assert.equal(pool.choose(vm, start + second).name, "charlie", vm);
  }
});

test("accounts whose resets are the same keep each VM's hash order", () => {
  for (const vm of vms) {
    const pool = trioPool();
    readAll(pool, start + day, start);
    assert.equal(pool.choose(vm, start).name, order(vm, trio)[0], vm);
  }
});

test("movesOn says whether the VM's next request would go to another account that is not held", () => {
  const pool = trioPool();
  const [a, b, c] = order("vm-7", trio);
  assert.ok(a && b && c);
  const reject = (name: string): void => {
    pool.observe(
      name,
      429,
      ["anthropic-ratelimit-unified-status", "rejected"],
      start,
    );
  };
  assert.equal(pool.movesOn("vm-7", a, start), false);
  assert.equal(pool.movesOn("vm-7", b, start), true);
  reject(a);
  assert.equal(pool.movesOn("vm-7", a, start), true);
  reject(b);
  assert.equal(pool.movesOn("vm-7", a, start), true);
  reject(c);
  assert.equal(pool.movesOn("vm-7", c, start), false);
  assert.equal(pool.movesOn("vm-7", "gone", start), false);
  assert.equal(pool.movesOn("vm-7", c, start + 5 * 60_000), true);
});

test("the threshold is 0.98 inclusive, on any bucket, and every bucket is tracked", () => {
  for (const [value, leaves] of [
    ["0.9", false],
    ["0.97", false],
    ["0.9799", false],
    ["0.98", true],
    ["0.980", true],
    ["98e-2", true],
    ["1", true],
    ["1.7", true],
    ["0", false],
  ] as const) {
    for (const bucket of ["5h", "7d", "7d_opus", "overage"]) {
      const pool = trioPool();
      const vm = "vm-7";
      const first = order(vm, trio)[0] ?? "";
      pool.observe(first, 200, utilization(value, undefined, bucket), start);
      assert.equal(
        pool.choose(vm, start).name !== first,
        leaves,
        `${value} ${bucket}`,
      );
    }
  }
  const pool = trioPool();
  const first = order("vm-7", trio)[0] ?? "";
  pool.observe(
    first,
    200,
    [...utilization("0.1"), ...utilization("0.98", undefined, "7d")],
    start,
  );
  assert.notEqual(pool.choose("vm-7", start).name, first);
});

function rejected(reset: number): string[] {
  return [
    "anthropic-ratelimit-unified-status",
    "rejected",
    "anthropic-ratelimit-unified-reset",
    epoch(reset),
  ];
}

const fable = "claude-fable-5-2";
const sonnet = "claude-sonnet-5-5";

test("a bucket that counts only Fable passes over an account for Fable requests and for those of an unknown model, and no others", () => {
  const vm = "vm-7";
  const [first] = order(vm, trio);
  assert.ok(first);
  const pool = trioPool();
  readAll(pool, start + day, start);
  pool.observe(
    first,
    200,
    utilization("0.98", epoch(start + day), "7d_oi"),
    start,
  );
  assert.notEqual(pool.choose(vm, start, fable).name, first);
  assert.notEqual(pool.choose(vm, start, "CLAUDE-FABLE-9").name, first);
  assert.notEqual(pool.choose(vm, start, null).name, first);
  assert.notEqual(pool.choose(vm, start).name, first);
  assert.equal(pool.choose(vm, start, sonnet).name, first);
  assert.equal(pool.movesOn(vm, first, start, sonnet), false);
  assert.equal(pool.movesOn(vm, first, start, fable), true);

  const other = trioPool();
  readAll(other, start + day, start);
  other.observe(
    first,
    200,
    utilization("0.98", epoch(start + day), "7d_x"),
    start,
  );
  assert.notEqual(other.choose(vm, start, sonnet).name, first);
});

test("only the weekly windows that count the request's model order the accounts", () => {
  const pool = trioPool();
  pool.observe(
    "alpha",
    200,
    [
      ...utilization("0.1", epoch(start + day), "7d"),
      ...utilization("0.1", epoch(start + 3 * day), "7d_oi"),
    ],
    start,
  );
  pool.observe(
    "bravo",
    200,
    utilization("0.1", epoch(start + 2 * day), "7d"),
    start,
  );
  pool.observe(
    "charlie",
    200,
    utilization("0.1", epoch(start + 4 * day), "7d"),
    start,
  );
  for (const vm of vms) {
    assert.equal(pool.choose(vm, start, sonnet).name, "alpha", vm);
    assert.equal(pool.choose(vm, start, fable).name, "bravo", vm);
    assert.equal(pool.choose(vm, start).name, "bravo", vm);
  }
});

test("a rejection by a bucket that counts only Fable holds nothing while its reading keeps Fable away, and holds a request of another model for five minutes", () => {
  const vm = "vm-7";
  const [first, next] = order(vm, trio);
  assert.ok(first && next);
  const limit = start + 2 * day;
  const rejection = (bucket = "7d_oi", value = "1"): string[] => [
    ...rejected(limit),
    ...utilization(value, epoch(limit), bucket),
    ...utilization("0.5", epoch(start + day), "7d"),
  ];
  const heldAfter = (
    headers: string[],
    model: string | null,
    before?: (pool: AccountPool) => void,
  ): { pool: AccountPool; held: boolean } => {
    const pool = trioPool();
    readAll(pool, start + day, start);
    before?.(pool);
    pool.observe(first, 429, headers, start, start, model);
    return {
      pool,
      held:
        pool.snapshot(start).find(({ name }) => name === first)?.held ?? false,
    };
  };

  for (const model of [fable, null]) {
    const { pool, held } = heldAfter(rejection(), model);
    assert.equal(held, false, String(model));
    assert.equal(pool.choose(vm, start, model).name, next);
    assert.equal(pool.choose(vm, start, sonnet).name, first);
    assert.equal(pool.movesOn(vm, first, start, model), true);
  }

  const misread = heldAfter(rejection(), sonnet).pool;
  const misreadHold = misread
    .snapshot(start)
    .find(({ name }) => name === first);
  assert.equal(misreadHold?.heldUntil, start + 5 * 60_000);
  assert.equal(misreadHold.holdEstimated, true);
  assert.equal(misreadHold.hold, "limit");
  assert.equal(
    heldAfter([...rejection(), ...utilization("0.99")], sonnet)
      .pool.snapshot(start)
      .find(({ name }) => name === first)?.heldUntil,
    limit,
  );
  assert.equal(
    heldAfter([...rejection(), ...utilization("0.99")], fable).held,
    true,
  );
  assert.equal(heldAfter(rejection("7d_x"), fable).held, true);
  assert.equal(heldAfter(rejection("7d_oi", "0.97"), fable).held, true);
  assert.equal(heldAfter(rejected(limit), fable).held, true);
  assert.equal(
    heldAfter(rejection(), fable, (pool) => {
      pool.observe(
        first,
        200,
        utilization("0.5", epoch(limit), "7d_oi"),
        start,
        start + second,
      );
    }).held,
    true,
  );
});

test("a pool reset counts an account that a Fable bucket keeps away as free, for the requests that the bucket counts, at its reset", () => {
  const fableSpent = (
    pool: AccountPool,
    name: string,
    reset: number | null,
  ): void => {
    pool.observe(
      name,
      429,
      [
        ...rejected(start + 2 * day),
        ...utilization("1", reset === null ? undefined : epoch(reset), "7d_oi"),
      ],
      start,
      start,
      fable,
    );
  };
  const relayed = (
    pool: AccountPool,
    model: string | null,
    now = start,
  ): string[] => {
    const headers = rejected(start + 2 * day);
    pool.applyPoolReset(headers, now, model);
    return headers;
  };
  const pool = trioPool();
  fableSpent(pool, "alpha", start + 3 * day);
  fableSpent(pool, "bravo", start + day);
  fableSpent(pool, "charlie", start + 2 * day);
  assert.deepEqual(
    pool.snapshot(start).map(({ held }) => held),
    [false, false, false],
  );
  assert.deepEqual(relayed(pool, fable), rejected(start + day));
  assert.deepEqual(relayed(pool, null), rejected(start + day));
  assert.deepEqual(relayed(pool, sonnet), rejected(start + 2 * day));
  assert.deepEqual(
    relayed(pool, fable, start + day),
    rejected(start + 2 * day),
  );

  pool.observe(
    "bravo",
    429,
    [...rejected(start + hour), ...utilization("1", epoch(start + hour))],
    start,
  );
  assert.equal(pool.snapshot(start)[1]?.heldUntil, start + hour);
  assert.deepEqual(relayed(pool, fable), rejected(start + day));
  assert.deepEqual(relayed(pool, sonnet), rejected(start + 2 * day));

  const estimated = trioPool();
  fableSpent(estimated, "alpha", start + 3 * day);
  fableSpent(estimated, "bravo", start + day);
  fableSpent(estimated, "charlie", null);
  assert.deepEqual(relayed(estimated, fable), rejected(start + 2 * day));
});

test("a later report replaces an earlier one for the same bucket, and an account can come back sooner than it left", () => {
  const pool = trioPool();
  const first = order("vm-7", trio)[0] ?? "";
  readAll(pool, start + hour, start);
  pool.observe(first, 200, utilization("1", epoch(start + hour)), start);
  assert.notEqual(pool.choose("vm-7", start).name, first);
  pool.observe(
    first,
    200,
    utilization("0.2", epoch(start + hour)),
    start + 10 * second,
  );
  assert.equal(pool.choose("vm-7", start + 10 * second).name, first);
});

test("within a window, a reading of a request sent earlier is dropped, whichever arrives first", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const reset = epoch(start + hour);
  for (const [name, earlier, later, kept, expires, estimated] of [
    ["a higher reading", "0.6", "0.95", 0.95, start + hour, false],
    ["a lower reading", "0.95", "0.6", 0.6, start + hour, false],
  ] as const) {
    for (const [order_, late] of [
      ["in order", "earlier"],
      ["out of order", "later"],
    ] as const) {
      for (const [form, withReset] of [
        ["with the reset", true],
        ["without one", false],
      ] as const) {
        const label = `${name}, ${order_}, the late one ${form}`;
        const pool = trioPool();
        const send = (value: string, sentAt: number, at: number): void => {
          pool.observe(
            first,
            200,
            utilization(value, withReset ? reset : undefined),
            at,
            sentAt,
          );
        };
        pool.observe(first, 200, utilization("0.1", reset), start, start);
        const readings = [
          [earlier, start + second],
          [later, start + 2 * second],
        ] as const;
        const arrivals = late === "earlier" ? readings : readings.toReversed();
        for (const [index, [value, sentAt]] of arrivals.entries()) {
          send(value, sentAt, start + (3 + index) * second);
        }
        assert.deepEqual(
          firstBuckets(pool, first, start + 5 * second),
          [{ bucket: "5h", utilization: kept, expires, estimated }],
          label,
        );
      }
    }
  }
});

test("a stand-in keeps the reading of the request sent last", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const pool = trioPool();
  pool.observe(
    first,
    200,
    utilization("0.6"),
    start + 2 * second,
    start + second,
  );
  pool.observe(first, 200, utilization("0.95"), start + 3 * second, start);
  assert.deepEqual(firstBuckets(pool, first, start + 3 * second), [
    {
      bucket: "5h",
      utilization: 0.6,
      expires: start + 2 * second + hour,
      estimated: true,
    },
  ]);
});

test("a reading restored after a restart gives way to any new one", () => {
  const before = new AccountPool(makeAccounts("alpha"), null);
  before.observe("alpha", 200, utilization("0.95", epoch(start + hour)), start);
  const [row] = before.saved(start);
  assert.ok(row);
  const after = restoredFrom(row, start + second);
  after.observe(
    "alpha",
    200,
    utilization("0.6", epoch(start + hour)),
    start + second,
    start - hour,
  );
  assert.deepEqual(after.snapshot(start + second)[0]?.buckets, [
    { bucket: "5h", utilization: 0.6, expires: start + hour, estimated: false },
  ]);
});

test("a reading with another reset still ahead replaces the window, earlier or later", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const pool = trioPool();
  pool.observe(first, 200, utilization("0.3", epoch(start + 2 * hour)), start);
  pool.observe(
    first,
    200,
    utilization("0.95", epoch(start + 2 * hour - second)),
    start + second,
  );
  assert.deepEqual(firstBuckets(pool, first, start + second), [
    {
      bucket: "5h",
      utilization: 0.95,
      expires: start + 2 * hour - second,
      estimated: false,
    },
  ]);
  pool.observe(
    first,
    200,
    utilization("0.1", epoch(start + 7 * hour)),
    start + 2 * second,
  );
  assert.deepEqual(firstBuckets(pool, first, start + 2 * second), [
    {
      bucket: "5h",
      utilization: 0.1,
      expires: start + 7 * hour,
      estimated: false,
    },
  ]);
});

test("a reading after the window has passed starts a new one", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const pool = trioPool();
  pool.observe(first, 200, utilization("0.95", epoch(start + hour)), start);
  pool.observe(first, 200, utilization("0.2"), start + hour);
  assert.deepEqual(firstBuckets(pool, first, start + hour), [
    {
      bucket: "5h",
      utilization: 0.2,
      expires: start + 2 * hour,
      estimated: true,
    },
  ]);
});

const unusableResets: [string, string | undefined][] = [
  ["absent", undefined],
  ["in the past", epoch(start - hour)],
  ["now", epoch(start)],
  ["more than eight days ahead", epoch(start + 8 * day + second)],
  ["absurdly far", "99999999999999"],
  ["not a number", "soon"],
  ["fractional", "1800003600.5"],
  ["exponent", "1.8e9"],
  ["negative", "-1800003600"],
  ["zero", "0"],
  ["empty", ""],
  ["hex", "0x6b49d200"],
  ["with a space", " 1800003600"],
];

const passedResets = new Set(["in the past", "now", "zero"]);

test("a bucket without a usable reset lasts one hour", () => {
  const first = order("vm-7", trio)[0] ?? "";
  for (const [name, reset] of unusableResets.filter(
    ([name]) => !passedResets.has(name),
  )) {
    const pool = trioPool();
    pool.observe(first, 200, utilization("0.95", reset), start);
    const row = pool.snapshot(start).find((entry) => entry.name === first);
    assert.deepEqual(
      row?.buckets,
      [
        {
          bucket: "5h",
          utilization: 0.95,
          expires: start + hour,
          estimated: true,
        },
      ],
      name,
    );
  }
});

function firstBuckets(pool: AccountPool, first: string, at: number) {
  return pool.snapshot(at).find((entry) => entry.name === first)?.buckets;
}

test("a reading without a reset keeps a known reset still ahead", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const pool = trioPool();
  pool.observe(first, 200, utilization("0.5", epoch(start + 2 * hour)), start);
  pool.observe(first, 200, utilization("0.7"), start + second);
  assert.deepEqual(firstBuckets(pool, first, start + second), [
    {
      bucket: "5h",
      utilization: 0.7,
      expires: start + 2 * hour,
      estimated: false,
    },
  ]);
});

test("a reading whose reset is unusable keeps a known reset still ahead", () => {
  const first = order("vm-7", trio)[0] ?? "";
  for (const [name, reset] of unusableResets.filter(
    ([name]) => !passedResets.has(name),
  )) {
    const pool = trioPool();
    pool.observe(
      first,
      200,
      utilization("0.5", epoch(start + 2 * hour)),
      start,
    );
    pool.observe(first, 200, utilization("0.7", reset), start);
    assert.deepEqual(
      firstBuckets(pool, first, start),
      [
        {
          bucket: "5h",
          utilization: 0.7,
          expires: start + 2 * hour,
          estimated: false,
        },
      ],
      name,
    );
  }
});

test("a reading keeps the known reset of one bucket and replaces that of another", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const pool = trioPool();
  pool.observe(
    first,
    200,
    [
      ...utilization("0.5", epoch(start + 2 * hour)),
      ...utilization("0.2", epoch(start + day), "7d"),
    ],
    start,
  );
  pool.observe(
    first,
    200,
    [
      ...utilization("0.6"),
      ...utilization("0.3", epoch(start + 2 * day), "7d"),
    ],
    start + second,
  );
  assert.deepEqual(firstBuckets(pool, first, start + second), [
    {
      bucket: "5h",
      utilization: 0.6,
      expires: start + 2 * hour,
      estimated: false,
    },
    {
      bucket: "7d",
      utilization: 0.3,
      expires: start + 2 * day,
      estimated: false,
    },
  ]);
});

test("a known reset keeps a spent account unchosen until the reset", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const pool = trioPool();
  readAll(pool, start + 6 * hour, start);
  pool.observe(first, 200, utilization("1", epoch(start + 3 * hour)), start);
  pool.observe(first, 200, utilization("1.1"), start + hour);
  assert.notEqual(pool.choose("vm-7", start + 2 * hour + second).name, first);
  assert.equal(pool.choose("vm-7", start + 3 * hour).name, first);
});

test("a known reset restored after a restart is kept by a reading without one", () => {
  const before = new AccountPool(makeAccounts("alpha"), null);
  before.observe(
    "alpha",
    200,
    utilization("0.5", epoch(start + 2 * hour)),
    start,
  );
  const [row] = before.saved(start + second);
  assert.ok(row);
  const after = restoredFrom(row, start + second);
  after.observe("alpha", 200, utilization("0.7"), start + second);
  assert.deepEqual(after.snapshot(start + second)[0]?.buckets, [
    {
      bucket: "5h",
      utilization: 0.7,
      expires: start + 2 * hour,
      estimated: false,
    },
  ]);
});

test("a reading whose reset has passed is of an earlier window and is dropped", () => {
  const first = order("vm-7", trio)[0] ?? "";
  for (const [name, reset] of unusableResets.filter(([name]) =>
    passedResets.has(name),
  )) {
    const empty = trioPool();
    empty.observe(first, 200, utilization("0.97", reset), start);
    assert.deepEqual(firstBuckets(empty, first, start), [], name);
    for (const value of ["0.2", "0.97"]) {
      const pool = trioPool();
      pool.observe(
        first,
        200,
        utilization("0.5", epoch(start + 2 * hour)),
        start,
      );
      pool.observe(first, 200, utilization(value, reset), start + second);
      assert.deepEqual(
        firstBuckets(pool, first, start + second),
        [
          {
            bucket: "5h",
            utilization: 0.5,
            expires: start + 2 * hour,
            estimated: false,
          },
        ],
        `${name} ${value}`,
      );
    }
  }
});

test("a late reading of the window that ended does not fill the next one", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const pool = trioPool();
  readAll(pool, start + 6 * hour, start);
  pool.observe(first, 200, utilization("1", epoch(start + hour)), start);
  pool.observe(
    first,
    200,
    utilization("0.02", epoch(start + 6 * hour)),
    start + hour + second,
  );
  pool.observe(
    first,
    200,
    utilization("1.2", epoch(start + hour)),
    start + hour + 2 * second,
  );
  pool.observe(
    first,
    200,
    utilization("0.03", epoch(start + 6 * hour)),
    start + hour + 3 * second,
  );
  assert.deepEqual(firstBuckets(pool, first, start + hour + 3 * second), [
    {
      bucket: "7d",
      utilization: 0.1,
      expires: start + 6 * hour,
      estimated: false,
    },
    {
      bucket: "5h",
      utilization: 0.03,
      expires: start + 6 * hour,
      estimated: false,
    },
  ]);
  assert.equal(pool.choose("vm-7", start + hour + 3 * second).name, first);
});

test("a reading whose reset has passed starts no stand-in once the window has ended", () => {
  const first = order("vm-7", trio)[0] ?? "";
  for (const [name, reset, at] of [
    ["the window that just ended", start + hour, start + hour + second],
    ["the window at the moment it ends", start + hour, start + hour],
    ["a window before it", start + hour / 2, start + 2 * hour],
    ["a later window that has ended too", start + 6 * hour, start + 6 * hour],
  ] as const) {
    const pool = trioPool();
    pool.observe(first, 200, utilization("1", epoch(start + hour)), start);
    pool.observe(first, 200, utilization("1.2", epoch(reset)), at);
    assert.deepEqual(firstBuckets(pool, first, at), [], name);
    assert.equal(pool.choose("vm-7", at).name, first, name);
    pool.observe(
      first,
      200,
      utilization("0.02", epoch(at + 5 * hour)),
      at + second,
    );
    assert.deepEqual(
      firstBuckets(pool, first, at + second),
      [
        {
          bucket: "5h",
          utilization: 0.02,
          expires: at + 5 * hour,
          estimated: false,
        },
      ],
      name,
    );
  }
});

test("an ended weekly window is followed by the next one in its cycle, unused, and an ended five-hour window or stand-in by none", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const reset = start + hour;
  for (const [name, at, next] of [
    ["at the reset", reset, reset + week],
    ["just after it", reset + second, reset + week],
    ["at the end of the next window", reset + week, reset + 2 * week],
    ["weeks later", reset + 3 * week + second, reset + 4 * week],
  ] as const) {
    const pool = trioPool();
    pool.observe(
      first,
      200,
      [
        ...utilization("1", epoch(reset), "7d"),
        ...utilization("0.4", epoch(reset), "7d_oi"),
        ...utilization("0.5", epoch(reset)),
        ...utilization("0.3", undefined, "7d_x"),
      ],
      start,
    );
    assert.deepEqual(
      firstBuckets(pool, first, at),
      [
        { bucket: "7d", utilization: 0, expires: next, estimated: false },
        { bucket: "7d_oi", utilization: 0, expires: next, estimated: false },
      ],
      name,
    );
  }
});

test("an account whose weekly window ended goes by the next reset in its cycle, not last", () => {
  const [a, b, c] = order("vm-7", trio);
  assert.ok(a && b && c);
  const pool = trioPool();
  pool.observe(a, 200, utilization("1", epoch(start + hour), "7d"), start);
  pool.observe(b, 200, utilization("0.5", epoch(start + day), "7d"), start);
  pool.observe(
    c,
    200,
    utilization("0.5", epoch(start + week + 2 * hour), "7d"),
    start,
  );
  assert.equal(pool.choose("vm-7", start).name, b);
  pool.observe(b, 200, utilization("1", epoch(start + day), "7d"), start);
  assert.equal(pool.choose("vm-7", start).name, c);
  assert.equal(pool.choose("vm-7", start + hour).name, a);
});

test("readings of the window that follows an ended weekly one fill it", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const reset = start + hour;
  const pool = trioPool();
  pool.observe(first, 200, utilization("1", epoch(reset), "7d"), start);
  pool.observe(first, 200, utilization("1.1", epoch(reset), "7d"), reset);
  assert.deepEqual(firstBuckets(pool, first, reset), [
    { bucket: "7d", utilization: 0, expires: reset + week, estimated: false },
  ]);
  pool.observe(first, 200, utilization("0.01", undefined, "7d"), reset);
  assert.deepEqual(firstBuckets(pool, first, reset), [
    {
      bucket: "7d",
      utilization: 0.01,
      expires: reset + week,
      estimated: false,
    },
  ]);
  pool.observe(
    first,
    200,
    utilization("0.02", epoch(reset + week), "7d"),
    reset + second,
  );
  assert.deepEqual(firstBuckets(pool, first, reset + second), [
    {
      bucket: "7d",
      utilization: 0.02,
      expires: reset + week,
      estimated: false,
    },
  ]);
});

test("a reading that follows an ended weekly window with no snapshot between keeps the cycle", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const reset = start + hour;
  const pool = trioPool();
  pool.observe(first, 200, utilization("1", epoch(reset), "7d"), start);
  pool.observe(
    first,
    200,
    utilization("0.01", undefined, "7d"),
    reset + second,
  );
  assert.deepEqual(firstBuckets(pool, first, reset + second), [
    {
      bucket: "7d",
      utilization: 0.01,
      expires: reset + week,
      estimated: false,
    },
  ]);
});

test("a reading of a request sent before an ended weekly window's reset does not fill the window that follows", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const reset = start + hour;
  const pool = trioPool();
  pool.observe(first, 200, utilization("0.5", epoch(reset), "7d"), start);
  pool.observe(
    first,
    200,
    utilization("1", undefined, "7d"),
    reset + second,
    reset - second,
  );
  assert.deepEqual(firstBuckets(pool, first, reset + second), [
    { bucket: "7d", utilization: 0, expires: reset + week, estimated: false },
  ]);
  pool.observe(first, 200, utilization("0.3", undefined, "7d"), reset + second);
  assert.equal(
    firstBuckets(pool, first, reset + second)?.[0]?.utilization,
    0.3,
  );
});

test("a reading with a reset replaces a stand-in, even when the reset is sooner", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const pool = trioPool();
  pool.observe(first, 200, utilization("0.5"), start);
  pool.observe(
    first,
    200,
    utilization("0.6", epoch(start + hour / 2)),
    start + second,
  );
  assert.deepEqual(firstBuckets(pool, first, start + second), [
    {
      bucket: "5h",
      utilization: 0.6,
      expires: start + hour / 2,
      estimated: false,
    },
  ]);
});

test("a reading without a reset renews a stand-in", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const pool = trioPool();
  pool.observe(first, 200, utilization("0.5"), start);
  pool.observe(first, 200, utilization("0.7"), start + second);
  assert.deepEqual(firstBuckets(pool, first, start + second), [
    {
      bucket: "5h",
      utilization: 0.7,
      expires: start + second + hour,
      estimated: true,
    },
  ]);
});

test("a reading without a reset replaces a known reset that has passed", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const pool = trioPool();
  pool.observe(first, 200, utilization("0.5", epoch(start + hour)), start);
  pool.observe(first, 200, utilization("0.7"), start + hour);
  assert.deepEqual(firstBuckets(pool, first, start + hour), [
    {
      bucket: "5h",
      utilization: 0.7,
      expires: start + 2 * hour,
      estimated: true,
    },
  ]);
});

test("a new known reset replaces the old one", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const pool = trioPool();
  pool.observe(first, 200, utilization("0.5", epoch(start + hour)), start);
  pool.observe(
    first,
    200,
    utilization("0.7", epoch(start + 3 * hour)),
    start + second,
  );
  assert.deepEqual(firstBuckets(pool, first, start + second), [
    {
      bucket: "5h",
      utilization: 0.7,
      expires: start + 3 * hour,
      estimated: false,
    },
  ]);
});

test("a reset up to eight days ahead is believed", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const pool = trioPool();
  readAll(pool, start + 8 * day, start);
  pool.observe(first, 200, utilization("1", epoch(start + 8 * day)), start);
  assert.equal(
    pool.snapshot(start).find(({ name }) => name === first)?.buckets[0]
      ?.expires,
    start + 8 * day,
  );
  assert.notEqual(pool.choose("vm-7", start + 8 * day - 1).name, first);
  assert.equal(pool.choose("vm-7", start + 8 * day).name, first);
  const sooner = trioPool();
  sooner.observe(first, 200, utilization("1", epoch(start + second)), start);
  assert.equal(sooner.choose("vm-7", start + second).name, first);
});

test("a utilization that is not a finite number is ignored", () => {
  const first = order("vm-7", trio)[0] ?? "";
  for (const value of [
    "",
    " ",
    "high",
    "NaN",
    "Infinity",
    "-Infinity",
    "1e999",
    "0x1",
    "1,5",
    "0.95x",
    "--1",
  ]) {
    const pool = trioPool();
    pool.observe(first, 200, utilization(value), start);
    assert.deepEqual(
      pool.snapshot(start).find(({ name }) => name === first)?.buckets,
      [],
      JSON.stringify(value),
    );
    assert.equal(pool.choose("vm-7", start).name, first);
  }
});

test("only headers that fit the bucket pattern count, in any case of name, and the first line of a name wins", () => {
  const first = order("vm-7", trio)[0] ?? "";
  const pool = trioPool();
  pool.observe(
    first,
    200,
    [
      "anthropic-ratelimit-unified-status",
      "0.99",
      "anthropic-ratelimit-unified-utilization",
      "0.99",
      "anthropic-ratelimit-unified--utilization",
      "0.99",
      "anthropic-ratelimit-unified-5h.x-utilization",
      "0.99",
      "x-anthropic-ratelimit-unified-5h-utilization",
      "0.99",
      "anthropic-ratelimit-unified-5h-utilization-extra",
      "0.99",
    ],
    start,
  );
  assert.deepEqual(
    pool.snapshot(start).find(({ name }) => name === first)?.buckets,
    [],
  );
  pool.observe(
    first,
    200,
    [
      "Anthropic-RateLimit-Unified-7D-Utilization",
      "0.95",
      "ANTHROPIC-RATELIMIT-UNIFIED-7D-RESET",
      epoch(start + hour),
      "anthropic-ratelimit-unified-7d-reset",
      epoch(start + 2 * hour),
    ],
    start,
  );
  assert.deepEqual(
    pool.snapshot(start).find(({ name }) => name === first)?.buckets,
    [
      {
        bucket: "7d",
        utilization: 0.95,
        expires: start + hour,
        estimated: false,
      },
    ],
  );
});

test("a rejected 429 holds the account until the reset, and the VM returns after it", () => {
  const pool = trioPool();
  const [first, next] = order("vm-7", trio);
  assert.ok(first && next);
  pool.observe(
    first,
    429,
    [
      "anthropic-ratelimit-unified-status",
      "rejected",
      "anthropic-ratelimit-unified-reset",
      epoch(start + 3 * hour),
    ],
    start,
  );
  assert.equal(pool.choose("vm-7", start).name, next);
  assert.equal(pool.choose("vm-7", start + 3 * hour - 1).name, next);
  assert.equal(pool.choose("vm-7", start + 3 * hour).name, first);
  assert.deepEqual(
    pool.snapshot(start).find(({ name }) => name === first)?.held,
    true,
  );
  assert.equal(
    pool.snapshot(start).find(({ name }) => name === first)?.heldUntil,
    start + 3 * hour,
  );
  assert.equal(
    pool.snapshot(start + 3 * hour).find(({ name }) => name === first)?.held,
    false,
  );
});

test("a 2xx for a request that was sent before a hold began does not release it, and one sent after does", () => {
  const rejected = [
    "anthropic-ratelimit-unified-status",
    "rejected",
    "anthropic-ratelimit-unified-reset",
    epoch(start + 3 * hour),
  ];
  captureStderr();
  for (const hold of [
    (pool: AccountPool, name: string) => {
      pool.observe(name, 429, rejected, start + 5 * second);
    },
    (pool: AccountPool, name: string) => {
      pool.observe(name, 401, [], start + 5 * second);
    },
  ]) {
    const pool = trioPool();
    const [first, next] = order("vm-7", trio);
    assert.ok(first && next);
    hold(pool, first);
    pool.observe(first, 200, [], start + 6 * second, start);
    assert.equal(pool.choose("vm-7", start + 6 * second).name, next);
    pool.observe(first, 200, [], start + 7 * second, start + 5 * second);
    assert.equal(pool.choose("vm-7", start + 7 * second).name, first);
  }
});

test("a rejected 429 whose reset is unusable holds for five minutes", () => {
  const first = order("vm-7", trio)[0] ?? "";
  for (const reset of [
    undefined,
    epoch(start - hour),
    epoch(start),
    epoch(start + 8 * day + second),
    "99999999999999",
    "soon",
    "",
    "-5",
    "1.5",
    "0",
  ]) {
    const pool = trioPool();
    pool.observe(
      first,
      429,
      [
        "anthropic-ratelimit-unified-status",
        "rejected",
        ...(reset === undefined
          ? []
          : ["anthropic-ratelimit-unified-reset", reset]),
      ],
      start,
    );
    assert.notEqual(
      pool.choose("vm-7", start + 5 * 60 * second - 1).name,
      first,
      String(reset),
    );
    assert.equal(
      pool.choose("vm-7", start + 5 * 60 * second).name,
      first,
      String(reset),
    );
  }
});

test("a rejected 429 without a usable reset does not shorten a longer hold", () => {
  const pool = trioPool();
  const [first, next] = order("vm-7", trio);
  assert.ok(first && next);
  pool.observe(
    first,
    429,
    [
      "anthropic-ratelimit-unified-status",
      "rejected",
      "anthropic-ratelimit-unified-reset",
      epoch(start + 3 * day),
    ],
    start,
  );
  pool.observe(
    first,
    429,
    ["anthropic-ratelimit-unified-status", "rejected"],
    start + second,
  );
  assert.equal(
    pool.snapshot(start + second).find(({ name }) => name === first)?.heldUntil,
    start + 3 * day,
  );
  assert.equal(pool.choose("vm-7", start + hour).name, next);
});

test("a 429 that is not a rejection holds nothing", () => {
  const first = order("vm-7", trio)[0] ?? "";
  for (const status of [
    [],
    ["anthropic-ratelimit-unified-status", "allowed"],
    ["anthropic-ratelimit-unified-status", "allowed_warning"],
    ["anthropic-ratelimit-unified-status", "Rejected"],
    ["anthropic-ratelimit-unified-status", "rejected "],
  ]) {
    const pool = trioPool();
    pool.observe(
      first,
      429,
      [...status, "anthropic-ratelimit-unified-reset", epoch(start + hour)],
      start,
    );
    assert.equal(pool.choose("vm-7", start).name, first, status.join("="));
  }
  const rejected = trioPool();
  rejected.observe(
    first,
    200,
    ["anthropic-ratelimit-unified-status", "rejected"],
    start,
  );
  rejected.observe(
    first,
    500,
    ["anthropic-ratelimit-unified-status", "rejected"],
    start,
  );
  assert.equal(rejected.choose("vm-7", start).name, first);
});

test("a 401 holds the account for ten minutes and writes one line that names the account and nothing secret", () => {
  const lines = captureStderr();
  const pool = trioPool();
  const first = order("vm-7", trio)[0] ?? "";
  pool.observe(first, 401, ["x-secret", tokenOf(first)], start);
  assert.deepEqual(lines, [
    `cog: the provider refused Claude pool account ${first} (401)\n`,
  ]);
  assert.notEqual(
    pool.choose("vm-7", start + 10 * 60 * second - 1).name,
    first,
  );
  assert.equal(pool.choose("vm-7", start + 10 * 60 * second).name, first);
  pool.observe(first, 200, [], start + 10 * 60 * second);
  assert.equal(lines.length, 1);
  assert.ok(!lines.join("").includes(marker));
});

test("a 401 on a held account does not shorten the hold or write another line", () => {
  const lines = captureStderr();
  const pool = trioPool();
  const first = order("vm-7", trio)[0] ?? "";
  pool.observe(
    first,
    429,
    [
      "anthropic-ratelimit-unified-status",
      "rejected",
      "anthropic-ratelimit-unified-reset",
      epoch(start + 3 * hour),
    ],
    start,
  );
  pool.observe(first, 401, [], start + second);
  assert.deepEqual(lines, []);
  assert.notEqual(pool.choose("vm-7", start + 3 * hour - 1).name, first);
  assert.equal(pool.choose("vm-7", start + 3 * hour).name, first);
  const again = trioPool();
  again.observe(first, 401, [], start);
  again.observe(first, 401, [], start + 9 * 60 * second);
  assert.equal(lines.length, 1);
  assert.notEqual(
    again.choose("vm-7", start + 19 * 60 * second - 1).name,
    first,
  );
  assert.equal(again.choose("vm-7", start + 19 * 60 * second).name, first);
});

test("the cause of a hold is the event that sets its end", () => {
  captureStderr();
  const first = order("vm-7", trio)[0] ?? "";
  const cause = (pool: AccountPool, now: number): unknown =>
    pool.snapshot(now).find(({ name }) => name === first)?.hold;
  const rejected = (reset: number): string[] => [
    "anthropic-ratelimit-unified-status",
    "rejected",
    "anthropic-ratelimit-unified-reset",
    epoch(reset),
  ];
  const pool = trioPool();
  assert.equal(cause(pool, start), null);
  pool.observe(first, 429, rejected(start + 3 * hour), start);
  assert.equal(cause(pool, start), "limit");
  pool.observe(first, 401, [], start + second);
  assert.equal(cause(pool, start + second), "limit");
  assert.equal(cause(pool, start + 3 * hour), null);

  const short = trioPool();
  short.observe(first, 429, rejected(start + 5 * 60 * second), start);
  short.observe(first, 401, [], start + second);
  assert.equal(cause(short, start + second), "refused");
  assert.equal(
    short.snapshot(start + second).find(({ name }) => name === first)
      ?.heldUntil,
    start + second + 10 * 60 * second,
  );
  short.observe(first, 429, rejected(start + hour), start + 2 * second);
  assert.equal(cause(short, start + 2 * second), "limit");
  short.observe(first, 200, [], start + 3 * second);
  assert.equal(cause(short, start + 3 * second), null);

  const noReset = ["anthropic-ratelimit-unified-status", "rejected"];
  const refused = trioPool();
  refused.observe(first, 401, [], start);
  refused.observe(first, 429, noReset, start + second);
  assert.equal(cause(refused, start + second), "refused");
  assert.equal(
    refused.snapshot(start + second).find(({ name }) => name === first)
      ?.heldUntil,
    start + 10 * 60 * second,
  );
  refused.observe(first, 429, noReset, start + 6 * 60 * second);
  assert.equal(cause(refused, start + 6 * 60 * second), "limit");
});

test("a 2xx clears a hold, a 403 changes nothing, and other statuses leave a hold alone", () => {
  captureStderr();
  const first = order("vm-7", trio)[0] ?? "";
  for (const status of [200, 201, 204, 299]) {
    const pool = trioPool();
    pool.observe(first, 401, [], start);
    assert.notEqual(pool.choose("vm-7", start).name, first);
    pool.observe(first, status, [], start + second);
    assert.equal(
      pool.choose("vm-7", start + second).name,
      first,
      String(status),
    );
  }
  for (const status of [300, 400, 404, 500, 529]) {
    const pool = trioPool();
    pool.observe(first, 401, [], start);
    pool.observe(first, status, [], start + second);
    assert.notEqual(
      pool.choose("vm-7", start + second).name,
      first,
      String(status),
    );
  }
  const forbidden = trioPool();
  forbidden.observe(first, 403, [], start);
  forbidden.observe(first, 403, utilization("1"), start);
  forbidden.observe(
    first,
    403,
    ["anthropic-ratelimit-unified-status", "rejected"],
    start,
  );
  assert.equal(forbidden.choose("vm-7", start).name, first);
  assert.deepEqual(
    forbidden.snapshot(start).find(({ name }) => name === first),
    {
      name: first,
      held: false,
      heldUntil: null,
      hold: null,
      holdEstimated: null,
      buckets: [],
    },
  );
  const held = trioPool();
  held.observe(
    first,
    429,
    ["anthropic-ratelimit-unified-status", "rejected"],
    start,
  );
  held.observe(first, 403, [], start + second);
  assert.notEqual(held.choose("vm-7", start + second).name, first);
});

test("when every account is spent the first in the order is not held is chosen, and when every account is held the first in the order", () => {
  const pool = trioPool();
  const ranked = order("vm-7", trio);
  for (const name of trio) {
    pool.observe(name, 200, utilization("1", epoch(start + hour)), start);
  }
  assert.equal(pool.choose("vm-7", start).name, ranked[0]);
  pool.observe(
    ranked[0] ?? "",
    429,
    ["anthropic-ratelimit-unified-status", "rejected"],
    start,
  );
  assert.equal(pool.choose("vm-7", start).name, ranked[1]);
  pool.observe(
    ranked[1] ?? "",
    429,
    ["anthropic-ratelimit-unified-status", "rejected"],
    start,
  );
  assert.equal(pool.choose("vm-7", start).name, ranked[2]);
  pool.observe(
    ranked[2] ?? "",
    429,
    ["anthropic-ratelimit-unified-status", "rejected"],
    start,
  );
  assert.equal(pool.choose("vm-7", start).name, ranked[0]);
  assert.equal(pool.choose("vm-8", start).name, order("vm-8", trio)[0]);
});

test("a held account is passed over for one that is spent, and a spent one for one that is free", () => {
  const pool = trioPool();
  const [a, b, c] = order("vm-7", trio);
  assert.ok(a && b && c);
  pool.observe(
    a,
    429,
    ["anthropic-ratelimit-unified-status", "rejected"],
    start,
  );
  pool.observe(b, 200, utilization("1"), start);
  assert.equal(pool.choose("vm-7", start).name, c);
  pool.observe(c, 200, utilization("1"), start);
  assert.equal(pool.choose("vm-7", start).name, b);
});

test("a pool reset needs a confirmed, unexpired quota hold on every account", () => {
  captureStderr();
  const pool = trioPool();
  const rejected = ["anthropic-ratelimit-unified-status", "rejected"];
  const at = (time: number): string[] => [
    ...rejected,
    "anthropic-ratelimit-unified-reset",
    epoch(time),
  ];
  const early = at(start + hour);
  const late = at(start + day);
  pool.observe("alpha", 429, early, start);
  pool.observe("bravo", 429, late, start);
  const relayed = (now = start): string[] => {
    const headers = [...late];
    pool.applyPoolReset(headers, now);
    return headers;
  };
  assert.deepEqual(relayed(), late);
  pool.observe("charlie", 401, [], start);
  assert.deepEqual(relayed(), late);
  pool.observe("charlie", 200, [], start);
  pool.observe("charlie", 429, rejected, start);
  assert.deepEqual(relayed(), late);
  pool.observe("charlie", 429, late, start);
  assert.deepEqual(relayed(), early);
  assert.deepEqual(relayed(start + hour), late);

  const reloaded = new AccountPool(makeAccounts("bravo", "charlie"), pool);
  const removedAccountReply = [...early];
  reloaded.applyPoolReset(removedAccountReply, start);
  assert.deepEqual(removedAccountReply, late);
});

test("a single-account pool always returns its account, and an empty one has none to return", () => {
  const pool = new AccountPool(makeAccounts("only"), null);
  pool.observe(
    "only",
    429,
    ["anthropic-ratelimit-unified-status", "rejected"],
    start,
  );
  pool.observe("only", 200, utilization("1"), start);
  assert.equal(pool.choose("vm-1", start).name, "only");
  assert.throws(() => new AccountPool([], null).choose("vm-1", start), {
    message: "the pool has no account",
  });
});

test("a reload keeps the state of an account whose name and token are unchanged and forgets the rest", () => {
  captureStderr();
  const before = new AccountPool(
    makeAccounts("alpha", "bravo", "charlie", "delta"),
    null,
  );
  before.observe(
    "alpha",
    429,
    ["anthropic-ratelimit-unified-status", "rejected"],
    start,
  );
  before.observe("bravo", 200, utilization("0.95", epoch(start + hour)), start);
  before.observe("charlie", 401, [], start);
  before.observe("delta", 200, utilization("0.95", epoch(start + hour)), start);
  const after = new AccountPool(
    [
      { name: "alpha", token: new Secret(tokenOf("alpha")) },
      { name: "bravo", token: new Secret("sk-ant-oat01-rotated") },
      { name: "charlie", token: new Secret(tokenOf("charlie")) },
      { name: "echo", token: new Secret(tokenOf("echo")) },
    ],
    before,
  );
  const state = new Map(
    after.snapshot(start).map((row) => [row.name, row] as const),
  );
  assert.equal(state.get("alpha")?.held, true);
  assert.equal(state.get("alpha")?.hold, "limit");
  assert.equal(state.get("bravo")?.held, false);
  assert.deepEqual(state.get("bravo")?.buckets, []);
  assert.equal(state.get("charlie")?.held, true);
  assert.equal(state.get("charlie")?.hold, "refused");
  assert.deepEqual(state.get("echo"), {
    name: "echo",
    held: false,
    heldUntil: null,
    hold: null,
    holdEstimated: null,
    buckets: [],
  });
  assert.equal(state.has("delta"), false);
  const again = new AccountPool(makeAccounts("delta"), after);
  assert.deepEqual(again.snapshot(start)[0]?.buckets, []);
});

test("an observation of a name that is not in the pool is ignored", () => {
  const lines = captureStderr();
  const pool = trioPool();
  const before = JSON.stringify(pool.snapshot(start));
  pool.observe("gone", 401, [], start);
  pool.observe("gone", 200, utilization("0.99"), start);
  pool.observe(
    "toString",
    429,
    ["anthropic-ratelimit-unified-status", "rejected"],
    start,
  );
  pool.observe("__proto__", 401, [], start);
  assert.equal(JSON.stringify(pool.snapshot(start)), before);
  assert.deepEqual(lines, []);
});

test("an observation made after a reload of an account that is gone is ignored", () => {
  const before = trioPool();
  const after = new AccountPool(makeAccounts("alpha"), before);
  after.observe(
    "bravo",
    429,
    ["anthropic-ratelimit-unified-status", "rejected"],
    start,
  );
  assert.deepEqual(
    after.snapshot(start).map(({ name }) => name),
    ["alpha"],
  );
});

test("a snapshot lists each account with its hold and its unexpired buckets, and never a token", () => {
  captureStderr();
  const pool = trioPool();
  pool.observe(
    "alpha",
    429,
    [
      "anthropic-ratelimit-unified-status",
      "rejected",
      "anthropic-ratelimit-unified-reset",
      epoch(start + hour),
    ],
    start,
  );
  pool.observe(
    "bravo",
    200,
    [
      ...utilization("0.5", epoch(start + hour)),
      ...utilization("0.7", epoch(start + 2 * hour), "7d"),
    ],
    start,
  );
  pool.observe("charlie", 401, [], start);
  assert.deepEqual(pool.snapshot(start + second), [
    {
      name: "alpha",
      held: true,
      heldUntil: start + hour,
      hold: "limit",
      holdEstimated: false,
      buckets: [],
    },
    {
      name: "bravo",
      held: false,
      heldUntil: null,
      hold: null,
      holdEstimated: null,
      buckets: [
        {
          bucket: "5h",
          utilization: 0.5,
          expires: start + hour,
          estimated: false,
        },
        {
          bucket: "7d",
          utilization: 0.7,
          expires: start + 2 * hour,
          estimated: false,
        },
      ],
    },
    {
      name: "charlie",
      held: true,
      heldUntil: start + 10 * 60 * second,
      hold: "refused",
      holdEstimated: true,
      buckets: [],
    },
  ]);
  const now = start + hour + second;
  assert.deepEqual(pool.snapshot(now), [
    {
      name: "alpha",
      held: false,
      heldUntil: null,
      hold: null,
      holdEstimated: null,
      buckets: [],
    },
    {
      name: "bravo",
      held: false,
      heldUntil: null,
      hold: null,
      holdEstimated: null,
      buckets: [
        {
          bucket: "7d",
          utilization: 0.7,
          expires: start + 2 * hour,
          estimated: false,
        },
      ],
    },
    {
      name: "charlie",
      held: false,
      heldUntil: null,
      hold: null,
      holdEstimated: null,
      buckets: [],
    },
  ]);
  for (const at of [start, now, start + day]) {
    const text = JSON.stringify(pool.snapshot(at));
    assert.ok(!text.includes(marker));
    assert.ok(!text.includes("sk-ant"));
  }
});

function fingerprintOf(name: string): string {
  return createHash("sha256")
    .update(`cog pool account\0${tokenOf(name)}`)
    .digest("hex");
}

function busyTrio(): AccountPool {
  const pool = trioPool();
  pool.observe(
    "alpha",
    429,
    [
      "anthropic-ratelimit-unified-status",
      "rejected",
      "anthropic-ratelimit-unified-reset",
      epoch(start + 2 * hour),
      ...utilization("1", epoch(start + 2 * hour), "7d"),
    ],
    start,
  );
  pool.observe(
    "bravo",
    200,
    [
      ...utilization("0.5", epoch(start + hour)),
      ...utilization("0.95", epoch(start + 2 * hour), "7d_oi"),
    ],
    start,
  );
  pool.observe("charlie", 401, [], start);
  return pool;
}

test("what is saved of a pool names each account, its token's fingerprint, its hold and its unexpired readings, and never a token", () => {
  captureStderr();
  const pool = busyTrio();
  const saved = pool.saved(start + second);
  assert.deepEqual(saved, [
    {
      name: "alpha",
      fingerprint: fingerprintOf("alpha"),
      heldUntil: start + 2 * hour,
      holdEstimated: 0,
      cause: "limit",
      buckets: JSON.stringify([
        {
          bucket: "7d",
          utilization: 1,
          expires: start + 2 * hour,
          estimated: false,
        },
      ]),
    },
    {
      name: "bravo",
      fingerprint: fingerprintOf("bravo"),
      heldUntil: 0,
      holdEstimated: 0,
      cause: "limit",
      buckets: JSON.stringify([
        {
          bucket: "5h",
          utilization: 0.5,
          expires: start + hour,
          estimated: false,
        },
        {
          bucket: "7d_oi",
          utilization: 0.95,
          expires: start + 2 * hour,
          estimated: false,
        },
      ]),
    },
    {
      name: "charlie",
      fingerprint: fingerprintOf("charlie"),
      heldUntil: start + 10 * 60 * second,
      holdEstimated: 1,
      cause: "refused",
      buckets: "[]",
    },
  ]);
  assert.deepEqual(pool.savedAccount("bravo", start + second), saved[1]);
  assert.equal(pool.savedAccount("gone", start), null);
  assert.equal(pool.savedAccount("toString", start), null);
  const later = pool.saved(start + hour);
  assert.equal(later[1]?.buckets.includes("5h"), false);
  assert.equal(later[2]?.heldUntil, 0);
  assert.equal(later[2].holdEstimated, 0);
  for (const rows of [saved, later, pool.saved(start + day)]) {
    const text = JSON.stringify(rows);
    assert.ok(!text.includes(marker));
    assert.ok(!text.includes("sk-ant"));
    for (const name of trio) {
      assert.ok(
        !text.includes(
          createHash("sha256").update(tokenOf(name)).digest("hex"),
        ),
      );
    }
  }
});

test("a pool made from saved state has the holds, their causes and the readings of the pool that saved it", () => {
  const lines = captureStderr();
  const before = busyTrio();
  lines.length = 0;
  const now = start + second;
  const after = new AccountPool(makeAccounts(...trio), null, {
    accounts: before.saved(now),
    now,
  });
  assert.deepEqual(after.snapshot(now), before.snapshot(now));
  assert.deepEqual(after.saved(now), before.saved(now));
  for (const vm of vms) {
    assert.equal(after.choose(vm, now).name, before.choose(vm, now).name);
  }
  assert.deepEqual(lines, []);
});

test("a restored hold is released by a 2xx, as one made in this run is", () => {
  captureStderr();
  const now = start + second;
  const pool = new AccountPool(makeAccounts(...trio), null, {
    accounts: busyTrio().saved(now),
    now,
  });
  assert.equal(pool.snapshot(now)[0]?.held, true);
  pool.observe("alpha", 200, [], now);
  assert.equal(pool.snapshot(now)[0]?.held, false);
});

test("saved state is for one name and one token, and the state of the pool in memory comes first", () => {
  captureStderr();
  const before = busyTrio();
  const now = start + second;
  const saved = before.saved(now);
  const fresh = (name: string): unknown => ({
    name,
    held: false,
    heldUntil: null,
    hold: null,
    holdEstimated: null,
    buckets: [],
  });
  const rotated = new AccountPool(
    [
      { name: "alpha", token: new Secret("sk-ant-oat01-rotated") },
      { name: "bravo", token: new Secret(tokenOf("bravo")) },
    ],
    null,
    { accounts: saved, now },
  );
  assert.deepEqual(rotated.snapshot(now), [
    fresh("alpha"),
    before.snapshot(now)[1],
  ]);
  const renamed = new AccountPool(
    [{ name: "delta", token: new Secret(tokenOf("alpha")) }],
    null,
    { accounts: saved, now },
  );
  assert.deepEqual(renamed.snapshot(now), [fresh("delta")]);
  const memory = new AccountPool(makeAccounts("alpha"), null);
  memory.observe("alpha", 200, utilization("0.25", epoch(start + hour)), start);
  const reloaded = new AccountPool(makeAccounts(...trio), memory, {
    accounts: saved,
    now,
  });
  assert.deepEqual(reloaded.snapshot(now)[0], memory.snapshot(now)[0]);
  assert.deepEqual(reloaded.snapshot(now)[1], before.snapshot(now)[1]);
  assert.deepEqual(new AccountPool(makeAccounts("alpha"), null).snapshot(now), [
    fresh("alpha"),
  ]);
});

function savedRow(changes: Partial<SavedAccount> = {}): SavedAccount {
  return {
    name: "alpha",
    fingerprint: fingerprintOf("alpha"),
    heldUntil: 0,
    holdEstimated: 0,
    cause: "limit",
    buckets: "[]",
    ...changes,
  };
}

function restoredFrom(row: SavedAccount, now: number): AccountPool {
  return new AccountPool(makeAccounts("alpha"), null, { accounts: [row], now });
}

test("a saved hold or five-hour reading that has passed, or a time that lies more than eight days ahead, is dropped", () => {
  const lines = captureStderr();
  const reading = (expires: number): string =>
    JSON.stringify([
      { bucket: "5h", utilization: 0.5, expires },
      { bucket: "7d", utilization: 0.25, expires: start + hour },
    ]);
  for (const [at, believed] of [
    [start, false],
    [start + 1, true],
    [start + 8 * day, true],
    [start + 8 * day + 1, false],
  ] as const) {
    const held = restoredFrom(savedRow({ heldUntil: at }), start);
    assert.deepEqual(
      held.snapshot(start)[0],
      {
        name: "alpha",
        held: believed,
        heldUntil: believed ? at : null,
        hold: believed ? "limit" : null,
        holdEstimated: believed ? false : null,
        buckets: [],
      },
      String(at - start),
    );
    assert.equal(held.saved(start)[0]?.heldUntil, believed ? at : 0);
    const read = restoredFrom(savedRow({ buckets: reading(at) }), start);
    assert.deepEqual(
      read.snapshot(start)[0]?.buckets.map(({ bucket }) => bucket),
      believed ? ["5h", "7d"] : ["7d"],
      String(at - start),
    );
    // Asked at a time before the saved one, so that only the restoring can
    // have dropped the bucket.
    assert.deepEqual(
      read.snapshot(0)[0]?.buckets.map(({ bucket }) => bucket),
      believed ? ["5h", "7d"] : ["7d"],
      String(at - start),
    );
  }
  assert.deepEqual(lines, []);
});

test("a weekly window that ends is saved as the next one in its cycle, and one that ended while the gateway was down is restored as that", () => {
  const lines = captureStderr();
  const pool = new AccountPool(makeAccounts("alpha"), null);
  pool.observe("alpha", 200, utilization("1", epoch(start), "7d"), start - day);
  assert.deepEqual(JSON.parse(pool.saved(start)[0]?.buckets ?? ""), [
    {
      bucket: "7d",
      utilization: 0,
      expires: start + week,
      estimated: false,
    },
  ]);

  const ended = start - 3 * day;
  const restored = restoredFrom(
    savedRow({
      buckets: JSON.stringify([
        { bucket: "7d", utilization: 1, expires: ended, estimated: false },
        { bucket: "7d_oi", utilization: 0.4, expires: ended, estimated: false },
        { bucket: "7d_x", utilization: 0.4, expires: ended },
        { bucket: "7d_y", utilization: 0.4, expires: ended, estimated: true },
        { bucket: "5h", utilization: 0.5, expires: ended, estimated: false },
      ]),
    }),
    start,
  );
  const next = ended + week;
  assert.deepEqual(restored.snapshot(start)[0]?.buckets, [
    { bucket: "7d", utilization: 0, expires: next, estimated: false },
    { bucket: "7d_oi", utilization: 0, expires: next, estimated: false },
  ]);
  // Asked at a time before the reset, so that only the restoring can have
  // rolled the window.
  assert.deepEqual(
    restored.snapshot(0)[0]?.buckets.map(({ expires }) => expires),
    [next, next],
  );
  assert.deepEqual(lines, []);
});

test("a saved row that the gateway could not have written is ignored whole, with one line that names the account", () => {
  const good = {
    bucket: "5h",
    utilization: 0.5,
    expires: start + hour,
    estimated: false,
  };
  const rows: [string, Partial<SavedAccount>][] = [
    ["not JSON", { buckets: "[" }],
    ["an object", { buckets: "{}" }],
    ["null", { buckets: "null" }],
    ["a number for a bucket", { buckets: "[1]" }],
    ["null for a bucket", { buckets: "[null]" }],
    ["no bucket name", { buckets: JSON.stringify([{ ...good, bucket: 5 }]) }],
    [
      "a name of another alphabet",
      {
        buckets: JSON.stringify([{ ...good, bucket: "5H" }]),
      },
    ],
    [
      "a name that starts with another character",
      {
        buckets: JSON.stringify([{ ...good, bucket: "-5h" }]),
      },
    ],
    ["an empty name", { buckets: JSON.stringify([{ ...good, bucket: "" }]) }],
    [
      "a text utilization",
      {
        buckets: JSON.stringify([{ ...good, utilization: "0.5" }]),
      },
    ],
    [
      "a missing utilization",
      {
        buckets: JSON.stringify([{ ...good, utilization: null }]),
      },
    ],
    [
      "an infinite utilization",
      {
        buckets: `[{"bucket":"5h","utilization":1e999,"expires":${String(start + hour)}}]`,
      },
    ],
    [
      "a text time",
      {
        buckets: JSON.stringify([{ ...good, expires: String(start + hour) }]),
      },
    ],
    [
      "a fractional time",
      {
        buckets: JSON.stringify([{ ...good, expires: start + hour + 0.5 }]),
      },
    ],
    [
      "a bad bucket after a good one",
      {
        buckets: JSON.stringify([
          good,
          { ...good, bucket: "7d", expires: null },
        ]),
      },
    ],
    ["an unknown cause", { cause: "other" }],
    ["an empty cause", { cause: "" }],
    ["a fractional hold", { heldUntil: start + hour + 0.5 }],
    ["a negative hold", { heldUntil: -1 }],
    ["a hold that is not a number", { heldUntil: NaN }],
    ["a hold that no safe integer holds", { heldUntil: 2 ** 62 }],
    ["a hold flag of 2", { holdEstimated: 2 }],
    ["a negative hold flag", { holdEstimated: -1 }],
    ["a fractional hold flag", { holdEstimated: 0.5 }],
    ["a hold flag that is not a number", { holdEstimated: NaN }],
    [
      "a text reading flag",
      { buckets: JSON.stringify([{ ...good, estimated: "false" }]) },
    ],
    [
      "a numeric reading flag",
      { buckets: JSON.stringify([{ ...good, estimated: 0 }]) },
    ],
    [
      "a null reading flag",
      { buckets: JSON.stringify([{ ...good, estimated: null }]) },
    ],
    [
      "a bad reading flag after a good one",
      {
        buckets: JSON.stringify([
          good,
          { ...good, bucket: "7d", estimated: 1 },
        ]),
      },
    ],
  ];
  for (const [what, changes] of rows) {
    const lines = captureStderr();
    const pool = restoredFrom(
      savedRow({
        heldUntil: start + hour,
        buckets: JSON.stringify([good]),
        ...changes,
      }),
      start,
    );
    assert.deepEqual(
      pool.snapshot(start),
      [
        {
          name: "alpha",
          held: false,
          heldUntil: null,
          hold: null,
          holdEstimated: null,
          buckets: [],
        },
      ],
      what,
    );
    assert.deepEqual(
      lines,
      [
        "cog: the saved state of Claude pool account alpha cannot be read and is ignored\n",
      ],
      what,
    );
    process.stderr.write = original;
  }
  const lines = captureStderr();
  const kept = restoredFrom(
    savedRow({ heldUntil: start + hour, buckets: JSON.stringify([good]) }),
    start,
  );
  assert.equal(kept.snapshot(start)[0]?.held, true);
  assert.deepEqual(kept.snapshot(start)[0]?.buckets, [good]);
  assert.deepEqual(lines, []);
});

test("a saved reading without the estimate flag restores as an estimate, and one with it keeps it", () => {
  const lines = captureStderr();
  const entry = { utilization: 0.5, expires: start + hour };
  const restored = restoredFrom(
    savedRow({
      buckets: JSON.stringify([
        { bucket: "5h", ...entry },
        { bucket: "7d", ...entry, estimated: false },
        { bucket: "7d_oi", ...entry, estimated: true },
      ]),
    }),
    start,
  );
  assert.deepEqual(
    restored
      .snapshot(start)[0]
      ?.buckets.map(({ bucket, estimated }) => [bucket, estimated]),
    [
      ["5h", true],
      ["7d", false],
      ["7d_oi", true],
    ],
  );
  assert.deepEqual(lines, []);
});

test("the estimate flags of a hold and of its readings survive a save and a restore", () => {
  captureStderr();
  const now = start + second;
  const stamped = (held: boolean): AccountPool => {
    const pool = new AccountPool(makeAccounts("alpha"), null);
    pool.observe(
      "alpha",
      429,
      [
        "anthropic-ratelimit-unified-status",
        "rejected",
        ...(held
          ? ["anthropic-ratelimit-unified-reset", epoch(start + 2 * hour)]
          : []),
        ...utilization("0.5", epoch(start + hour)),
        ...utilization("0.6", "soon", "7d"),
      ],
      start,
    );
    return pool;
  };
  for (const exact of [true, false]) {
    const before = stamped(exact);
    const [row] = before.saved(now);
    assert.ok(row);
    assert.equal(row.holdEstimated, exact ? 0 : 1);
    const after = restoredFrom(row, now);
    assert.equal(after.snapshot(now)[0]?.holdEstimated, !exact);
    assert.deepEqual(
      after
        .snapshot(now)[0]
        ?.buckets.map(({ bucket, estimated }) => [bucket, estimated]),
      [
        ["5h", false],
        ["7d", true],
      ],
    );
    assert.deepEqual(after.snapshot(now), before.snapshot(now));
    assert.deepEqual(after.saved(now), before.saved(now));
  }
});

test("the estimate flags say which times are the gateway's own stand-ins", () => {
  captureStderr();
  const first = order("vm-7", trio)[0] ?? "";
  const row = (pool: AccountPool, now: number) =>
    pool.snapshot(now).find(({ name }) => name === first);
  const rejected = (reset?: number): string[] => [
    "anthropic-ratelimit-unified-status",
    "rejected",
    ...(reset === undefined
      ? []
      : ["anthropic-ratelimit-unified-reset", epoch(reset)]),
  ];

  const reading = trioPool();
  reading.observe(
    first,
    200,
    [
      ...utilization("0.5", epoch(start + hour)),
      ...utilization("0.6", "soon", "7d"),
    ],
    start,
  );
  assert.deepEqual(
    row(reading, start)?.buckets.map(({ bucket, estimated }) => [
      bucket,
      estimated,
    ]),
    [
      ["5h", false],
      ["7d", true],
    ],
  );

  const believed = trioPool();
  believed.observe(first, 429, rejected(start + hour), start);
  assert.equal(row(believed, start)?.holdEstimated, false);
  assert.equal(row(believed, start + hour)?.holdEstimated, null);

  const standIn = trioPool();
  standIn.observe(first, 429, rejected(), start);
  assert.equal(row(standIn, start)?.holdEstimated, true);

  const kept = trioPool();
  kept.observe(first, 429, rejected(start + hour), start);
  kept.observe(first, 429, rejected(), start + second);
  assert.equal(row(kept, start + second)?.heldUntil, start + hour);
  assert.equal(row(kept, start + second)?.holdEstimated, false);

  const reloaded = new AccountPool(makeAccounts(...trio), standIn);
  assert.equal(row(reloaded, start)?.holdEstimated, true);

  const stoodDuring401 = trioPool();
  stoodDuring401.observe(first, 401, [], start);
  stoodDuring401.observe(first, 429, rejected(), start + second);
  assert.equal(row(stoodDuring401, start + second)?.hold, "refused");
  assert.equal(row(stoodDuring401, start + second)?.holdEstimated, true);

  const stood = trioPool();
  stood.observe(first, 429, rejected(), start);
  stood.observe(first, 429, rejected(), start + second);
  assert.equal(row(stood, start + 2 * second)?.holdEstimated, true);
  stood.observe(first, 429, rejected(start + 2 * hour), start + 3 * second);
  assert.equal(row(stood, start + 3 * second)?.holdEstimated, false);

  const confirmed = trioPool();
  confirmed.observe(first, 429, rejected(), start);
  confirmed.observe(
    first,
    429,
    rejected(start + 5 * 60 * second),
    start + second,
  );
  assert.equal(
    row(confirmed, start + second)?.heldUntil,
    start + 5 * 60 * second,
  );
  assert.equal(row(confirmed, start + second)?.holdEstimated, false);

  const refused = trioPool();
  refused.observe(first, 401, [], start);
  assert.equal(row(refused, start)?.holdEstimated, true);

  const confirmedRefusal = trioPool();
  confirmedRefusal.observe(first, 401, [], start);
  confirmedRefusal.observe(
    first,
    429,
    rejected(start + 10 * 60 * second),
    start + second,
  );
  assert.equal(row(confirmedRefusal, start + second)?.hold, "limit");
  assert.equal(row(confirmedRefusal, start + second)?.holdEstimated, false);

  const duringLimit = trioPool();
  duringLimit.observe(first, 429, rejected(start + 3 * hour), start);
  duringLimit.observe(first, 401, [], start + second);
  assert.equal(row(duringLimit, start + second)?.hold, "limit");
  assert.equal(row(duringLimit, start + second)?.holdEstimated, false);

  const afterShort = trioPool();
  afterShort.observe(first, 429, rejected(start + 5 * 60 * second), start);
  afterShort.observe(first, 401, [], start + second);
  assert.equal(row(afterShort, start + second)?.holdEstimated, true);
});
