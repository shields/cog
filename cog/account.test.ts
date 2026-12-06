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
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished, test } from "bun:test";
import type {
  CodexRemoval,
  CodexRename,
  CodexStatus,
  PoolStatus,
} from "../gateway/control.ts";
import { compareCodeUnits } from "../gateway/policy.ts";
import { loadPool, unconfiguredReason } from "../gateway/pool.ts";
import { Secret } from "../gateway/secret.ts";
import {
  accountCommand,
  type AccountContext,
  type AccountIo,
} from "./commands/account.ts";
import { loadConfig } from "./config.ts";
import { CogError, Interrupted } from "./errors.ts";

const alpha = "sk-ant-oat01-made-up-alpha-part";
const bravo = "sk-ant-oat01-made-up-bravo-part";
const typed = "sk-ant-oat01-zq7x-made-up-typed-part";
const noon = Date.UTC(2026, 10, 24, 12, 0, 0);

function scratch(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "cog-account-"));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

interface Captured extends AccountIo {
  out: string[];
  linked: { names: string[]; usable: boolean }[];
  linkFails: boolean;
  closeFails: boolean;
  onLink?: () => void;
  afterLink?: (temporary: string) => void;
}

function capture(pool = ""): Captured {
  const captured: Captured = {
    out: [],
    linked: [],
    linkFails: false,
    closeFails: false,
    say: (text) => {
      captured.out.push(`${text}\n`);
    },
    link: (existing, created) => {
      captured.onLink?.();
      if (pool !== "" && existsSync(pool)) {
        captured.linked.push({
          names: readdirSync(pool).toSorted(compareCodeUnits),
          usable: loadPool(pool).usable,
        });
      }
      if (captured.linkFails) {
        throw Object.assign(new Error(`disk ${typed}`), { code: "ENOSPC" });
      }
      linkSync(existing, created);
      captured.afterLink?.(existing);
    },
    close: (descriptor) => {
      closeSync(descriptor);
      if (captured.closeFails) {
        throw Object.assign(new Error(`disk ${typed}`), { code: "EIO" });
      }
    },
  };
  return captured;
}

interface Options {
  token?: string;
  syncFails?: boolean;
  statusFails?: boolean;
  status?: PoolStatus;
  codex?: CodexStatus | Error;
  removal?: CodexRemoval | Error;
  renaming?: CodexRename | Error;
}

function fixture(options: Options = {}) {
  const root = scratch();
  const pool = path.join(root, "secrets", "claude-pool");
  const calls: string[] = [];
  let prompts = 0;
  const context: AccountContext & { onPrompt?: () => void } = {
    config: loadConfig({ HOME: root }),
    prompt: () => {
      prompts++;
      context.onPrompt?.();
      return Promise.resolve(new Secret(options.token ?? typed));
    },
    gateway: () => ({
      location: {
        state: path.join(root, "state"),
        sockets: path.join(root, "state", "sock"),
        secrets: path.join(root, "secrets"),
        admin: path.join(root, "state", "admin.sock"),
        pool,
        codexPool: path.join(root, "secrets", "codex-pool"),
        proxy: path.join(root, "secrets", "proxy-url"),
        proxyCa: path.join(root, "state", "ca.pem"),
      },
      sync: () => {
        calls.push("sync");
        return options.syncFails
          ? Promise.reject(new Error("gateway administration failed"))
          : Promise.resolve();
      },
      codex: () => {
        calls.push("codex");
        const answer = options.codex ?? {
          state: "none",
          reason: null,
          accounts: [],
        };
        return answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve<CodexStatus>(answer);
      },
      codexRemove: (name: string) => {
        calls.push(`remove ${name}`);
        const answer = options.removal ?? { result: "unknown" };
        return answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve<CodexRemoval>(answer);
      },
      codexRename: (from: string, to: string) => {
        calls.push(`rename ${from} ${to}`);
        const answer = options.renaming ?? { result: "unknown" };
        return answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve<CodexRename>(answer);
      },
      pool: () => {
        calls.push("pool");
        if (options.statusFails) {
          return Promise.reject(new Error("gateway administration failed"));
        }
        if (options.status) {
          return Promise.resolve(options.status);
        }
        const loaded = loadPool(pool);
        return Promise.resolve<PoolStatus>(
          loaded.usable
            ? {
                state: "usable",
                reason: null,
                accounts: loaded.accounts.map(({ name }) => ({
                  name,
                  held: false,
                  heldUntil: null,
                  hold: null,
                  holdEstimated: null,
                  buckets: [],
                })),
              }
            : loaded.reason === unconfiguredReason
              ? { state: "unconfigured", reason: null, accounts: [] }
              : { state: "unusable", reason: loaded.reason, accounts: [] },
        );
      },
    }),
  };
  return {
    root,
    pool,
    calls,
    context,
    io: capture(pool),
    prompts: () => prompts,
  };
}

function seed(pool: string, accounts: Record<string, string>): void {
  mkdirSync(pool, { recursive: true, mode: 0o700 });
  chmodSync(pool, 0o700);
  for (const [name, token] of Object.entries(accounts)) {
    writeFileSync(path.join(pool, name), `${token}\n`, { mode: 0o600 });
  }
}

async function withUmask(
  mask: number,
  work: () => Promise<void>,
): Promise<void> {
  const previous = process.umask(mask);
  try {
    await work();
  } finally {
    process.umask(previous);
  }
}

async function failure(work: Promise<void>): Promise<string> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof CogError, String(error));
    return error.message;
  }
  throw new Error("the command succeeded");
}

function noToken(...shown: string[]): void {
  const text = shown.join("\n");
  for (const part of [alpha, bravo, typed, "made-up", "sk-ant"]) {
    assert.ok(!text.includes(part), "a token is shown");
  }
}

test.each(
  [0o000, 0o022, 0o077].map(
    (mask) => [mask.toString(8).padStart(3, "0"), mask] as const,
  ),
)(
  "add creates the directory with mode 700 and the file with mode 600 under umask %s, then reloads",
  async (_label, mask) => {
    const { pool, calls, context, io } = fixture();
    const { out } = io;
    await withUmask(mask, () =>
      accountCommand(["add", "claude", "work"], context, io),
    );
    assert.equal(statSync(pool).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(pool, "work")).mode & 0o777, 0o600);
    assert.equal(readFileSync(path.join(pool, "work"), "utf8"), `${typed}\n`);
    assert.deepEqual(readdirSync(pool), ["work"]);
    assert.deepEqual(calls, ["sync", "pool"]);
    assert.equal(out.length, 1);
    assert.match(out[0] ?? "", /work is saved/);
    assert.match(out[0] ?? "", /1 account/);
    noToken(...out);
  },
);

test("add keeps the other accounts and the mode of an acceptable directory", async () => {
  const { pool, context, io } = fixture();
  seed(pool, { alpha });
  await accountCommand(["add", "claude", "bravo"], context, io);
  assert.deepEqual(readdirSync(pool).toSorted(compareCodeUnits), [
    "alpha",
    "bravo",
  ]);
  assert.equal(readFileSync(path.join(pool, "alpha"), "utf8"), `${alpha}\n`);
});

test.each(["", "Work", "-a", ".hidden", "a/b", "a b", "a".repeat(33), "a_b"])(
  "add refuses the name %j before it prompts or creates anything",
  async (name) => {
    const { root, context, prompts, io } = fixture();
    const message = await failure(
      accountCommand(["add", "claude", name], context, io),
    );
    assert.match(message, /account name/);
    assert.equal(prompts(), 0);
    assert.equal(existsSync(path.join(root, "secrets")), false);
  },
);

test.each([
  [
    [],
    /^usage: cog account add claude\|codex NAME \| rm claude\|codex NAME \| rename claude\|codex OLD NEW \| list \| status$/,
  ],
  [["add", "claude"], /^usage: cog account/],
  [["add", "claude", "a", "b"], /^usage: cog account/],
  [["rm", "claude"], /^usage: cog account/],
  [["rm", "claude", "a", "b"], /^usage: cog account/],
  [["add"], /^usage: cog account/],
  [["rm"], /^usage: cog account/],
  [["rename"], /^usage: cog account/],
  [["rename", "claude"], /^usage: cog account/],
  [["rename", "claude", "a"], /^usage: cog account/],
  [["rename", "claude", "a", "b", "c"], /^usage: cog account/],
  [["list", "a"], /^usage: cog account/],
  [["status", "a"], /^usage: cog account/],
  [["other"], /^usage: cog account/],
] as const)("%j is a usage error", async (args, message) => {
  const { context, io } = fixture();
  assert.match(await failure(accountCommand([...args], context, io)), message);
});

test.each([
  ["wrong-prefix-made-up-part", /starts with sk-ant-oat/],
  [`sk-ant-oat01-${"x".repeat(4100)}`, /at most 4096/],
  ["sk-ant-oat01-café-made-up", /visible ASCII/],
])(
  "add refuses a token that the loader would refuse and shows no part of it",
  async (token, rule) => {
    const { pool, context, calls, io } = fixture({ token });
    const message = await failure(
      accountCommand(["add", "claude", "work"], context, io),
    );
    assert.match(message, rule);
    assert.ok(!message.includes(token.slice(5, 20)));
    assert.equal(existsSync(pool), false);
    assert.deepEqual(calls, []);
  },
);

test("add refuses an existing entry of any kind and changes nothing", async () => {
  const { pool, context, prompts, calls, io } = fixture();
  seed(pool, { alpha });
  const elsewhere = path.join(pool, "..", "elsewhere");
  writeFileSync(elsewhere, `${bravo}\n`);
  symlinkSync(elsewhere, path.join(pool, "link"));
  mkdirSync(path.join(pool, "folder"));
  assert.match(
    await failure(accountCommand(["add", "claude", "alpha"], context, io)),
    /run cog account rm claude alpha first/,
  );
  for (const name of ["link", "folder"]) {
    const message = await failure(
      accountCommand(["add", "claude", name], context, io),
    );
    assert.match(message, new RegExp(`account ${name} is not a regular file`));
    assert.ok(message.includes(`remove ${path.join(pool, name)} by hand`));
    assert.ok(!message.includes("cog account rm"));
  }
  assert.equal(prompts(), 0);
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(path.join(pool, "alpha"), "utf8"), `${alpha}\n`);
  assert.equal(readFileSync(elsewhere, "utf8"), `${bravo}\n`);
  assert.equal(lstatSync(path.join(pool, "link")).isSymbolicLink(), true);
  assert.deepEqual(readdirSync(pool).toSorted(compareCodeUnits), [
    "alpha",
    "folder",
    "link",
  ]);
});

test("add refuses an entry that appears while the token is being typed, and overwrites nothing", async () => {
  const { pool, context, calls, io } = fixture();
  seed(pool, { alpha });
  context.onPrompt = () => {
    writeFileSync(path.join(pool, "work"), `${bravo}\n`, { mode: 0o600 });
  };
  const message = await failure(
    accountCommand(["add", "claude", "work"], context, io),
  );
  assert.match(message, /run cog account rm claude work first/);
  assert.equal(readFileSync(path.join(pool, "work"), "utf8"), `${bravo}\n`);
  assert.deepEqual(readdirSync(pool).toSorted(compareCodeUnits), [
    "alpha",
    "work",
  ]);
  assert.deepEqual(calls, []);
});

test.each(
  [0o755, 0o770, 0o707].map((mode) => [mode.toString(8), mode] as const),
)(
  "add refuses a directory of mode %s and changes nothing",
  async (_label, mode) => {
    const { pool, context, prompts, io } = fixture();
    seed(pool, { alpha });
    chmodSync(pool, mode);
    const message = await failure(
      accountCommand(["add", "claude", "work"], context, io),
    );
    assert.match(message, /accessible to group or other/);
    assert.match(message, /nothing was changed/);
    assert.equal(prompts(), 0);
    assert.equal(statSync(pool).mode & 0o777, mode);
    assert.deepEqual(readdirSync(pool), ["alpha"]);
  },
);

test("add refuses a location that is a link or a file and changes nothing", async () => {
  const { root, pool, context, io } = fixture();
  mkdirSync(path.join(root, "secrets"));
  const real = path.join(root, "real");
  mkdirSync(real, { mode: 0o700 });
  symlinkSync(real, pool);
  const linked = await failure(
    accountCommand(["add", "claude", "work"], context, io),
  );
  assert.match(linked, /not a real directory/);
  assert.deepEqual(readdirSync(real), []);
  rmSync(pool);
  writeFileSync(pool, "");
  assert.match(
    await failure(accountCommand(["add", "claude", "work"], context, io)),
    /not a real directory/,
  );
});

test("add names its temporary file so that the loader skips it, and links rather than renames", async () => {
  const { pool, context, io } = fixture();
  seed(pool, { alpha });
  await accountCommand(["add", "claude", "work"], context, io);
  assert.equal(io.linked.length, 1);
  const [first] = io.linked;
  assert.ok(first);
  assert.equal(first.usable, true);
  const staged = first.names.filter((name) => name !== "alpha");
  assert.equal(staged.length, 1);
  assert.match(staged[0] ?? "", /^\.work\.[0-9a-f]{12}$/);
  assert.deepEqual(readdirSync(pool).toSorted(compareCodeUnits), [
    "alpha",
    "work",
  ]);
});

const held = ["SIGHUP", "SIGINT", "SIGTERM"] as const;

function listeners(): number[] {
  return held.map((name) => process.listenerCount(name));
}

async function interrupted(work: Promise<void>): Promise<number> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof Interrupted, String(error));
    return error.status;
  }
  throw new Error("the command succeeded");
}

for (const [signal, status] of [
  ["SIGHUP", 129],
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  test(`add finishes the write when ${signal} arrives in the middle, then ends as interrupted`, async () => {
    const { pool, context, io, calls } = fixture();
    seed(pool, { alpha });
    const before = listeners();
    const index = held.indexOf(signal);
    io.onLink = () => {
      assert.ok(process.listenerCount(signal) > (before[index] ?? 0));
      process.emit(signal, signal);
    };
    assert.equal(
      await interrupted(accountCommand(["add", "claude", "work"], context, io)),
      status,
    );
    assert.deepEqual(readdirSync(pool).toSorted(compareCodeUnits), [
      "alpha",
      "work",
    ]);
    assert.equal(readFileSync(path.join(pool, "work"), "utf8"), `${typed}\n`);
    assert.equal(statSync(path.join(pool, "work")).mode & 0o777, 0o600);
    assert.deepEqual(calls, []);
    assert.deepEqual(listeners(), before);
  });
}

test("add ends as interrupted when a real SIGINT arrives during the write", async () => {
  const { pool, context, io, calls } = fixture();
  seed(pool, { alpha });
  const before = listeners();
  io.onLink = () => {
    process.kill(process.pid, "SIGINT");
    const end = Date.now() + 100;
    while (Date.now() < end) {
      // The signal is delivered while the write holds the event loop.
    }
  };
  assert.equal(
    await interrupted(accountCommand(["add", "claude", "work"], context, io)),
    130,
  );
  assert.equal(readFileSync(path.join(pool, "work"), "utf8"), `${typed}\n`);
  assert.deepEqual(calls, []);
  assert.deepEqual(listeners(), before);
});

test("add removes its signal handlers after a success and after a failure", async () => {
  const before = listeners();
  const ok = fixture();
  seed(ok.pool, { alpha });
  await accountCommand(["add", "claude", "work"], ok.context, ok.io);
  assert.deepEqual(listeners(), before);
  const bad = fixture();
  seed(bad.pool, { alpha });
  bad.io.linkFails = true;
  await failure(accountCommand(["add", "claude", "work"], bad.context, bad.io));
  assert.deepEqual(listeners(), before);
});

test("add that finds its temporary file gone after the link still saves the account and reloads the gateway", async () => {
  const { pool, calls, context, io } = fixture();
  seed(pool, { alpha });
  io.afterLink = (temporary) => {
    unlinkSync(temporary);
  };
  await accountCommand(["add", "claude", "work"], context, io);
  assert.deepEqual(readdirSync(pool).toSorted(compareCodeUnits), [
    "alpha",
    "work",
  ]);
  assert.deepEqual(calls, ["sync", "pool"]);
});

test("add that cannot remove its temporary file after the link says that the token is saved, and names the file", async () => {
  const { pool, calls, context, io } = fixture();
  seed(pool, { alpha });
  io.afterLink = (temporary) => {
    unlinkSync(temporary);
    mkdirSync(temporary);
  };
  const before = listeners();
  const message = await failure(
    accountCommand(["add", "claude", "work"], context, io),
  );
  assert.match(
    message,
    /^the token for work is saved in .+, but its temporary file .+\.work\.[0-9a-f]{12} cannot be removed \((?:EPERM|EISDIR)\); remove it by hand$/,
  );
  noToken(message);
  assert.equal(readFileSync(path.join(pool, "work"), "utf8"), `${typed}\n`);
  assert.equal(statSync(path.join(pool, "work")).mode & 0o777, 0o600);
  assert.deepEqual(calls, []);
  assert.deepEqual(listeners(), before);
});

test("add that fails and is interrupted ends as interrupted and leaves no temporary", async () => {
  const { pool, context, io } = fixture();
  seed(pool, { alpha });
  io.linkFails = true;
  io.onLink = () => {
    process.emit("SIGINT", "SIGINT");
  };
  const before = listeners();
  assert.equal(
    await interrupted(accountCommand(["add", "claude", "work"], context, io)),
    130,
  );
  assert.deepEqual(readdirSync(pool), ["alpha"]);
  assert.deepEqual(listeners(), before);
});

for (const verb of ["add", "rm"] as const) {
  test(`${verb} removes an old stray temporary and leaves younger and unrelated files`, async () => {
    const { pool, context, io } = fixture();
    seed(pool, { alpha });
    const old = ".gone.0123456789ab";
    const young = ".fresh.0123456789ab";
    const dot = ".other";
    const odd = ".gone.0123456789abc";
    const inside = ".x.gone.0123456789ab";
    const folder = ".dir.0123456789ab";
    for (const name of [old, young, dot, odd, inside]) {
      writeFileSync(path.join(pool, name), `${bravo}\n`, { mode: 0o600 });
    }
    mkdirSync(path.join(pool, folder));
    const aged = (Date.now() - 90_000) / 1000;
    for (const name of [old, dot, odd, inside, folder]) {
      utimesSync(path.join(pool, name), aged, aged);
    }
    const recent = (Date.now() - 30_000) / 1000;
    utimesSync(path.join(pool, young), recent, recent);
    await accountCommand(
      verb === "add" ? ["add", "claude", "work"] : ["rm", "claude", "alpha"],
      context,
      io,
    );
    assert.equal(existsSync(path.join(pool, old)), false);
    for (const name of [young, dot, odd, inside, folder]) {
      assert.equal(existsSync(path.join(pool, name)), true, name);
    }
  });
}

for (const [step, errno] of [
  ["link", "ENOSPC"],
  ["close", "EIO"],
] as const) {
  for (const created of [false, true]) {
    test(`add leaves no stray file after the ${step} fails${created ? ", and removes the directory it made" : ""}`, async () => {
      const { root, pool, context, calls, io } = fixture();
      if (!created) {
        seed(pool, { alpha });
      }
      if (step === "link") {
        io.linkFails = true;
      } else {
        io.closeFails = true;
      }
      const message = await failure(
        accountCommand(["add", "claude", "work"], context, io),
      );
      assert.match(
        message,
        new RegExp(String.raw`cannot write account work \(${errno}\)`),
      );
      noToken(message);
      assert.deepEqual(calls, []);
      assert.equal(io.linked.length, step === "link" ? 1 : 0);
      if (created) {
        assert.equal(existsSync(pool), false);
        assert.deepEqual(readdirSync(path.join(root, "secrets")), []);
      } else {
        assert.deepEqual(readdirSync(pool), ["alpha"]);
      }
    });
  }
}

for (const [step, errno] of [
  ["link", "ENOSPC"],
  ["close", "EIO"],
] as const) {
  test(`add leaves an existing empty pool directory in place after the ${step} fails`, async () => {
    const { pool, context, io } = fixture();
    mkdirSync(pool, { recursive: true, mode: 0o700 });
    chmodSync(pool, 0o700);
    if (step === "link") {
      io.linkFails = true;
    } else {
      io.closeFails = true;
    }
    const message = await failure(
      accountCommand(["add", "claude", "work"], context, io),
    );
    assert.match(
      message,
      new RegExp(String.raw`cannot write account work \(${errno}\)`),
    );
    assert.equal(statSync(pool).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(pool), []);
  });
}

test("add says that the token is saved when the gateway cannot be told, and exits with an error", async () => {
  const { pool, context, io } = fixture({ syncFails: true });
  const message = await failure(
    accountCommand(["add", "claude", "work"], context, io),
  );
  assert.match(message, /^the token for work is saved in /);
  assert.match(message, /could not reload it: gateway administration failed/);
  assert.equal(readFileSync(path.join(pool, "work"), "utf8"), `${typed}\n`);
  noToken(message);
});

test("add says that the token is saved when the pool state cannot be read", async () => {
  const { pool, context, calls, io } = fixture({ statusFails: true });
  const message = await failure(
    accountCommand(["add", "claude", "work"], context, io),
  );
  assert.match(
    message,
    /is saved in .* and the gateway reloaded it, but the pool could not be read: gateway administration failed; check it with cog account status$/,
  );
  assert.doesNotMatch(message, /could not reload it/);
  assert.deepEqual(calls, ["sync", "pool"]);
  assert.equal(existsSync(path.join(pool, "work")), true);
});

test("add fails when the pool is not usable afterwards and gives the reason", async () => {
  const { pool, context, io } = fixture();
  seed(pool, { alpha });
  writeFileSync(path.join(pool, "loose"), `${bravo}\n`, { mode: 0o644 });
  chmodSync(path.join(pool, "loose"), 0o644);
  const message = await failure(
    accountCommand(["add", "claude", "work"], context, io),
  );
  assert.match(message, /^the token for work is saved in /);
  assert.match(message, /not usable: account loose is accessible to group/);
  noToken(message);
});

test("add fails when the gateway reports an unconfigured pool afterwards", async () => {
  const { context, io } = fixture({
    status: { state: "unconfigured", reason: null, accounts: [] },
  });
  const message = await failure(
    accountCommand(["add", "claude", "work"], context, io),
  );
  assert.match(message, /not usable: the Claude pool is not configured/);
});

test("rm removes a regular file and reloads", async () => {
  const { pool, context, calls, io } = fixture();
  seed(pool, { alpha, bravo });
  const { out } = io;
  await accountCommand(["rm", "claude", "alpha"], context, io);
  assert.deepEqual(readdirSync(pool), ["bravo"]);
  assert.deepEqual(calls, ["sync", "pool"]);
  assert.match(out[0] ?? "", /account alpha is removed/);
  assert.match(out[0] ?? "", /1 account/);
});

test("rm of the last account succeeds when the gateway then has no account", async () => {
  const { pool, context, io } = fixture();
  seed(pool, { alpha });
  await accountCommand(["rm", "claude", "alpha"], context, io);
  assert.deepEqual(readdirSync(pool), []);
});

test("rm fails when the pool is unusable for another reason, after the removal", async () => {
  const { pool, context, io } = fixture();
  seed(pool, { alpha });
  writeFileSync(path.join(pool, "loose"), `${bravo}\n`, { mode: 0o644 });
  chmodSync(path.join(pool, "loose"), 0o644);
  const message = await failure(
    accountCommand(["rm", "claude", "alpha"], context, io),
  );
  assert.match(message, /^account alpha is removed from /);
  assert.match(message, /not usable: account loose is accessible/);
  assert.equal(existsSync(path.join(pool, "alpha")), false);
});

test("rm says what happened when the gateway cannot be told", async () => {
  const { pool, context, io } = fixture({ syncFails: true });
  seed(pool, { alpha, bravo });
  const message = await failure(
    accountCommand(["rm", "claude", "alpha"], context, io),
  );
  assert.match(message, /account alpha is removed from .*could not reload it/);
  assert.equal(existsSync(path.join(pool, "alpha")), false);
});

test("rm says that the gateway reloaded but the pool could not be read", async () => {
  const { pool, context, calls, io } = fixture({ statusFails: true });
  seed(pool, { alpha, bravo });
  const message = await failure(
    accountCommand(["rm", "claude", "alpha"], context, io),
  );
  assert.match(
    message,
    /^account alpha is removed from .* and the gateway reloaded it, but the pool could not be read: gateway administration failed/,
  );
  assert.deepEqual(calls, ["sync", "pool"]);
});

test("rm refuses a missing entry, a bad name, and an entry that is not a regular file", async () => {
  const { pool, context, calls, io } = fixture();
  seed(pool, { alpha });
  assert.match(
    await failure(accountCommand(["rm", "claude", "missing"], context, io)),
    /there is no account missing/,
  );
  assert.match(
    await failure(accountCommand(["rm", "claude", "../alpha"], context, io)),
    /account name/,
  );
  const target = path.join(pool, "..", "target");
  writeFileSync(target, `${bravo}\n`);
  symlinkSync(target, path.join(pool, "link"));
  mkdirSync(path.join(pool, "folder"));
  for (const name of ["link", "folder"]) {
    assert.match(
      await failure(accountCommand(["rm", "claude", name], context, io)),
      /is not a regular file/,
    );
  }
  assert.equal(readFileSync(target, "utf8"), `${bravo}\n`);
  assert.deepEqual(readdirSync(pool).toSorted(compareCodeUnits), [
    "alpha",
    "folder",
    "link",
  ]);
  assert.deepEqual(calls, []);
});

test("rm removes a stray entry that the loader refuses, by its file name", async () => {
  const { pool, calls, context, io } = fixture();
  seed(pool, { alpha });
  writeFileSync(path.join(pool, "notes.txt"), `${bravo}\n`, { mode: 0o600 });
  writeFileSync(path.join(pool, ".work.0123456789ab"), `${bravo}\n`, {
    mode: 0o600,
  });
  assert.equal(loadPool(pool).usable, false);
  await accountCommand(["rm", "claude", "notes.txt"], context, io);
  assert.equal(loadPool(pool).usable, true);
  await accountCommand(["rm", "claude", ".work.0123456789ab"], context, io);
  assert.deepEqual(readdirSync(pool), ["alpha"]);
  assert.deepEqual(calls, ["sync", "pool", "sync", "pool"]);
  noToken(...io.out);
});

test("rm removes an old stray temporary that it is asked for by name, as an account", async () => {
  const { pool, calls, context, io } = fixture();
  seed(pool, { alpha });
  const stray = path.join(pool, ".gone.0123456789ab");
  writeFileSync(stray, `${bravo}\n`, { mode: 0o600 });
  const aged = (Date.now() - 120_000) / 1000;
  utimesSync(stray, aged, aged);
  await accountCommand(["rm", "claude", ".gone.0123456789ab"], context, io);
  assert.deepEqual(readdirSync(pool), ["alpha"]);
  assert.deepEqual(calls, ["sync", "pool"]);
  noToken(...io.out);
});

test("rm refuses a location that is a link and touches nothing in its target", async () => {
  const { root, pool, calls, context, io } = fixture();
  mkdirSync(path.join(root, "secrets"));
  const real = path.join(root, "real");
  seed(real, { work: alpha });
  const stray = path.join(real, ".work.0123456789ab");
  writeFileSync(stray, `${bravo}\n`, { mode: 0o600 });
  const aged = (Date.now() - 120_000) / 1000;
  utimesSync(stray, aged, aged);
  symlinkSync(real, pool);
  const message = await failure(
    accountCommand(["rm", "claude", "work"], context, io),
  );
  assert.match(message, /not a real directory/);
  assert.match(message, /nothing was changed/);
  assert.deepEqual(readdirSync(real).toSorted(compareCodeUnits), [
    ".work.0123456789ab",
    "work",
  ]);
  assert.deepEqual(calls, []);
});

test.each(["", ".", "..", "a/b", "../alpha", "/alpha"])(
  "rm refuses the name %j without touching the pool directory",
  async (name) => {
    const { pool, calls, context, io } = fixture();
    seed(pool, { alpha });
    assert.match(
      await failure(accountCommand(["rm", "claude", name], context, io)),
      /account name/,
    );
    assert.deepEqual(readdirSync(pool), ["alpha"]);
    assert.deepEqual(calls, []);
  },
);

test("rm with no pool directory says there is no account", async () => {
  const { context, io } = fixture();
  assert.match(
    await failure(accountCommand(["rm", "claude", "alpha"], context, io)),
    /there is no account alpha/,
  );
});

test("list prints the names in the loader's order without the gateway", async () => {
  const { pool, context, calls, io } = fixture();
  seed(pool, { b: alpha, "a-1": bravo, a: alpha, "0": bravo });
  writeFileSync(path.join(pool, ".hidden"), "ignored");
  const { out } = io;
  await accountCommand(["list"], context, io);
  assert.deepEqual(out, [
    "claude 0\n",
    "claude a\n",
    "claude a-1\n",
    "claude b\n",
  ]);
  assert.deepEqual(calls, []);
});

test("list prints nothing for a missing or empty directory", async () => {
  const { pool, context, io } = fixture();
  const { out } = io;
  await accountCommand(["list"], context, io);
  mkdirSync(pool, { recursive: true, mode: 0o700 });
  await accountCommand(["list"], context, io);
  assert.deepEqual(out, []);
  assert.deepEqual(loadPool(pool), {
    usable: false,
    reason: unconfiguredReason,
  });
});

test("list fails with the loader's reason, and never shows a token", async () => {
  const { pool, context, io } = fixture();
  seed(pool, { alpha });
  writeFileSync(path.join(pool, "bad"), "not-a-token-at-all\n", {
    mode: 0o600,
  });
  const { out } = io;
  const bad = await failure(accountCommand(["list"], context, io));
  assert.equal(
    bad,
    "account bad must hold a token that starts with sk-ant-oat",
  );
  chmodSync(pool, 0o755);
  assert.equal(
    await failure(accountCommand(["list"], context, io)),
    "the Claude pool directory is accessible to group or other",
  );
  assert.deepEqual(out, []);
});

test("status prints one line for each account with times in UTC, marking the gateway's estimates with ~", async () => {
  const { context, io } = fixture({
    status: {
      state: "usable",
      reason: null,
      accounts: [
        {
          name: "alpha",
          held: true,
          heldUntil: noon,
          hold: "limit",
          holdEstimated: false,
          buckets: [
            {
              bucket: "5h",
              utilization: 0.424,
              expires: noon + 3_600_000,
              estimated: false,
            },
            {
              bucket: "7d",
              utilization: 1,
              expires: noon + 86_400_000,
              estimated: true,
            },
          ],
        },
        {
          name: "bravo",
          held: false,
          heldUntil: null,
          hold: null,
          holdEstimated: null,
          buckets: [],
        },
        {
          name: "charlie",
          held: true,
          heldUntil: noon,
          hold: "refused",
          holdEstimated: true,
          buckets: [],
        },
      ],
    },
  });
  const { out } = io;
  await accountCommand(["status"], context, io);
  assert.deepEqual(out, [
    "claude alpha; limit reached, held until 2026-11-24T12:00:00Z; 5h 42% until 2026-11-24T13:00:00Z; 7d 100% until ~2026-11-25T12:00:00Z\n",
    "claude bravo; not held; no rate-limit reading\n",
    "claude charlie; token refused (401), held until ~2026-11-24T12:00:00Z; no rate-limit reading\n",
  ]);
});

test("status of a pool that is not configured says how to add an account and succeeds", async () => {
  const { context, calls, io } = fixture();
  const { out } = io;
  await accountCommand(["status"], context, io);
  assert.deepEqual(out, [
    "the Claude pool is not configured; add an account with: cog account add claude NAME\n",
  ]);
  assert.deepEqual(calls, ["pool", "codex"]);
});

test("status of a pool that is unusable fails with the reason", async () => {
  const { context, io } = fixture({
    status: {
      state: "unusable",
      reason: "account bad is accessible to group or other",
      accounts: [],
    },
  });
  const { out } = io;
  assert.equal(
    await failure(accountCommand(["status"], context, io)),
    "the Claude pool is not usable: account bad is accessible to group or other",
  );
  assert.deepEqual(out, []);
});

test("status fails when the gateway cannot be asked", async () => {
  const { context, io } = fixture({ statusFails: true });
  assert.match(
    await failure(accountCommand(["status"], context, io)),
    /cannot read the pool state from the gateway: gateway administration failed/,
  );
});

test.each([
  [
    ["add", "work"],
    'unknown provider "work"; claude and codex are the providers',
  ],
  [
    ["rm", "alpha"],
    'unknown provider "alpha"; claude and codex are the providers',
  ],
  [
    ["rename", "alpha", "work"],
    'unknown provider "alpha"; claude and codex are the providers',
  ],
  [
    ["add", "openai", "work"],
    'unknown provider "openai"; claude and codex are the providers',
  ],
  [
    ["rm", "Claude", "alpha"],
    "unknown provider; claude and codex are the providers",
  ],
  [
    ["rename", "openai", "alpha", "work"],
    'unknown provider "openai"; claude and codex are the providers',
  ],
  [
    ["add", typed, "work"],
    "unknown provider; claude and codex are the providers",
  ],
  [
    ["rename", typed, "alpha", "work"],
    "unknown provider; claude and codex are the providers",
  ],
] as const)("%j names a provider that is not claude", async (args, message) => {
  const { pool, context, io, calls, prompts } = fixture();
  seed(pool, { alpha });
  const shown = await failure(accountCommand([...args], context, io));
  assert.equal(shown, message);
  noToken(shown);
  assert.deepEqual(readdirSync(pool), ["alpha"]);
  assert.deepEqual(calls, []);
  assert.equal(prompts(), 0);
});

test("rename moves the token file to the new name with its bytes, mode and inode, and reloads", async () => {
  const { pool, context, io, calls } = fixture();
  seed(pool, { alpha, bravo });
  const before = statSync(path.join(pool, "alpha"));
  const { out } = io;
  await accountCommand(["rename", "claude", "alpha", "work"], context, io);
  assert.deepEqual(readdirSync(pool).toSorted(compareCodeUnits), [
    "bravo",
    "work",
  ]);
  const after = statSync(path.join(pool, "work"));
  assert.equal(after.ino, before.ino);
  assert.equal(after.dev, before.dev);
  assert.equal(after.mode, before.mode);
  assert.equal(after.mode & 0o777, 0o600);
  assert.equal(after.nlink, 1);
  assert.equal(readFileSync(path.join(pool, "work"), "utf8"), `${alpha}\n`);
  assert.deepEqual(calls, ["sync", "pool"]);
  assert.deepEqual(out, [
    `cog: account alpha is renamed to work in ${pool}; the pool has 2 account(s)\n`,
  ]);
  noToken(...out);
});

test("rename never opens the token file", async () => {
  const { pool, context, io } = fixture({
    status: {
      state: "usable",
      reason: null,
      accounts: [
        {
          name: "work",
          held: false,
          heldUntil: null,
          hold: null,
          holdEstimated: null,
          buckets: [],
        },
      ],
    },
  });
  seed(pool, { alpha });
  chmodSync(path.join(pool, "alpha"), 0o000);
  await accountCommand(["rename", "claude", "alpha", "work"], context, io);
  assert.deepEqual(readdirSync(pool), ["work"]);
  assert.equal(statSync(path.join(pool, "work")).mode & 0o777, 0o000);
});

test("rename links before it unlinks, and the loader accepts the two names in between", async () => {
  const { pool, context, io } = fixture();
  seed(pool, { alpha });
  let seen: { names: string[]; usable: boolean } | undefined;
  io.afterLink = () => {
    const loaded = loadPool(pool);
    seen = {
      names: readdirSync(pool).toSorted(compareCodeUnits),
      usable: loaded.usable && loaded.accounts.length === 2,
    };
  };
  await accountCommand(["rename", "claude", "alpha", "work"], context, io);
  assert.deepEqual(seen, { names: ["alpha", "work"], usable: true });
  assert.deepEqual(readdirSync(pool), ["work"]);
});

test("rename refuses a new name that exists and changes nothing", async () => {
  const { pool, context, io, calls } = fixture();
  seed(pool, { alpha, bravo });
  const before = statSync(path.join(pool, "bravo"));
  assert.equal(
    await failure(
      accountCommand(["rename", "claude", "alpha", "bravo"], context, io),
    ),
    "account bravo already exists; choose another name, or run cog account rm claude bravo first",
  );
  assert.deepEqual(readdirSync(pool).toSorted(compareCodeUnits), [
    "alpha",
    "bravo",
  ]);
  assert.equal(readFileSync(path.join(pool, "bravo"), "utf8"), `${bravo}\n`);
  assert.equal(statSync(path.join(pool, "bravo")).ino, before.ino);
  assert.deepEqual(calls, []);
});

test("rename does not replace a new name that appears between the check and the link", async () => {
  const { pool, context, io, calls } = fixture();
  seed(pool, { alpha });
  let created = false;
  io.onLink = () => {
    if (created) {
      return;
    }
    created = true;
    writeFileSync(path.join(pool, "work"), `${bravo}\n`, { mode: 0o600 });
  };
  assert.equal(
    await failure(
      accountCommand(["rename", "claude", "alpha", "work"], context, io),
    ),
    "account work already exists; choose another name, or run cog account rm claude work first",
  );
  assert.equal(readFileSync(path.join(pool, "work"), "utf8"), `${bravo}\n`);
  assert.equal(readFileSync(path.join(pool, "alpha"), "utf8"), `${alpha}\n`);
  assert.deepEqual(calls, []);
});

test("rename that finds both names on one file says how to finish", async () => {
  const { pool, context, io, calls } = fixture();
  seed(pool, { alpha });
  linkSync(path.join(pool, "alpha"), path.join(pool, "work"));
  assert.equal(
    await failure(
      accountCommand(["rename", "claude", "alpha", "work"], context, io),
    ),
    "accounts alpha and work are one file, left by a rename that did not finish; run cog account rm claude alpha to finish it",
  );
  assert.deepEqual(calls, []);
});

test("rename whose unlink fails says that both names exist and does not undo", async () => {
  const { pool, context, io, calls } = fixture();
  seed(pool, { alpha });
  io.afterLink = (existing) => {
    unlinkSync(existing);
    mkdirSync(existing);
  };
  const message = await failure(
    accountCommand(["rename", "claude", "alpha", "work"], context, io),
  );
  assert.match(
    message,
    /^account alpha is also named work now, since alpha cannot be removed \((?:EPERM|EISDIR)\); both names hold the token, so run cog account rm claude alpha when it can be removed$/,
  );
  assert.equal(readFileSync(path.join(pool, "work"), "utf8"), `${alpha}\n`);
  assert.deepEqual(readdirSync(pool).toSorted(compareCodeUnits), [
    "alpha",
    "work",
  ]);
  assert.deepEqual(calls, []);
});

test("rename that finds its old name gone after the link says that another command took it", async () => {
  const { pool, context, io, calls } = fixture();
  seed(pool, { alpha });
  io.afterLink = (existing) => {
    unlinkSync(existing);
  };
  assert.equal(
    await failure(
      accountCommand(["rename", "claude", "alpha", "work"], context, io),
    ),
    "account alpha was removed by another command while it was renamed to work; work holds its token, so check cog account list",
  );
  assert.deepEqual(readdirSync(pool), ["work"]);
  assert.equal(readFileSync(path.join(pool, "work"), "utf8"), `${alpha}\n`);
  assert.deepEqual(calls, []);
});

test("rename whose link fails for another reason changes nothing", async () => {
  const { pool, context, io, calls } = fixture();
  seed(pool, { alpha });
  io.linkFails = true;
  const message = await failure(
    accountCommand(["rename", "claude", "alpha", "work"], context, io),
  );
  assert.equal(
    message,
    "cannot rename account alpha (ENOSPC); nothing was changed",
  );
  noToken(message);
  assert.deepEqual(readdirSync(pool), ["alpha"]);
  assert.deepEqual(calls, []);
});

test("rename of an account removed after the check says there is none", async () => {
  const { pool, context, io, calls } = fixture();
  seed(pool, { alpha });
  io.onLink = () => {
    unlinkSync(path.join(pool, "alpha"));
  };
  const message = await failure(
    accountCommand(["rename", "claude", "alpha", "work"], context, io),
  );
  assert.equal(message, "there is no account alpha");
  assert.deepEqual(readdirSync(pool), []);
  assert.deepEqual(calls, []);
});

test("rename of an account that is not there says so when the pool directory is missing, empty or holds other accounts", async () => {
  const { pool, context, io, calls } = fixture();
  const renamed = (): Promise<string> =>
    failure(accountCommand(["rename", "claude", "alpha", "work"], context, io));
  assert.equal(await renamed(), "there is no account alpha");
  assert.equal(existsSync(pool), false);
  seed(pool, {});
  assert.equal(await renamed(), "there is no account alpha");
  assert.deepEqual(readdirSync(pool), []);
  seed(pool, { bravo });
  assert.equal(await renamed(), "there is no account alpha");
  assert.deepEqual(readdirSync(pool), ["bravo"]);
  assert.deepEqual(calls, []);
});

test("rename refuses an old name that is a link", async () => {
  const { pool, context, io, calls } = fixture();
  seed(pool, { bravo });
  symlinkSync("bravo", path.join(pool, "alpha"));
  const message = await failure(
    accountCommand(["rename", "claude", "alpha", "work"], context, io),
  );
  assert.equal(
    message,
    `account alpha is not a regular file; remove ${path.join(pool, "alpha")} by hand`,
  );
  assert.deepEqual(readdirSync(pool).toSorted(compareCodeUnits), [
    "alpha",
    "bravo",
  ]);
  assert.deepEqual(calls, []);
});

test("rename refuses an old name that is a directory and a new name that is not a file", async () => {
  const { pool, context, io, calls } = fixture();
  seed(pool, { bravo });
  mkdirSync(path.join(pool, "alpha"));
  assert.match(
    await failure(
      accountCommand(["rename", "claude", "alpha", "work"], context, io),
    ),
    /^account alpha is not a regular file/,
  );
  symlinkSync("bravo", path.join(pool, "link"));
  assert.match(
    await failure(
      accountCommand(["rename", "claude", "bravo", "link"], context, io),
    ),
    /^account link is not a regular file/,
  );
  assert.deepEqual(readdirSync(pool).toSorted(compareCodeUnits), [
    "alpha",
    "bravo",
    "link",
  ]);
  assert.deepEqual(calls, []);
});

test.each([
  [["Alpha", "work"], /^the account name must be 1 to 32/],
  [["alpha", "../work"], /^the account name must be 1 to 32/],
  [["alpha", "Work"], /^the account name must be 1 to 32/],
  [["alpha", ".work"], /^the account name must be 1 to 32/],
  [["alpha", ""], /^the account name must be 1 to 32/],
  [["alpha", "a".repeat(33)], /^the account name must be 1 to 32/],
  [["alpha", "alpha"], /^the old and the new name are the same$/],
] as const)("rename %j is refused", async (names, message) => {
  const { pool, context, io, calls } = fixture();
  seed(pool, { alpha });
  assert.match(
    await failure(accountCommand(["rename", "claude", ...names], context, io)),
    message,
  );
  assert.deepEqual(readdirSync(pool), ["alpha"]);
  assert.deepEqual(calls, []);
});

test("rename refuses a badly named stray entry", async () => {
  const { pool, context, io } = fixture();
  seed(pool, { alpha });
  writeFileSync(path.join(pool, "Notes"), "x", { mode: 0o600 });
  assert.match(
    await failure(
      accountCommand(["rename", "claude", "Notes", "work"], context, io),
    ),
    /^the account name must be 1 to 32/,
  );
  assert.deepEqual(readdirSync(pool).toSorted(compareCodeUnits), [
    "Notes",
    "alpha",
  ]);
});

test("rename refuses a pool location that is a link and touches nothing in its target", async () => {
  const { root, pool, context, io, calls } = fixture();
  const real = path.join(root, "real");
  seed(real, { alpha });
  const stray = path.join(real, ".alpha.0123456789ab");
  writeFileSync(stray, `${bravo}\n`, { mode: 0o600 });
  const aged = (Date.now() - 120_000) / 1000;
  utimesSync(stray, aged, aged);
  mkdirSync(path.dirname(pool), { recursive: true });
  symlinkSync(real, pool);
  assert.match(
    await failure(
      accountCommand(["rename", "claude", "alpha", "work"], context, io),
    ),
    /not a real directory; nothing was changed$/,
  );
  assert.deepEqual(readdirSync(real).toSorted(compareCodeUnits), [
    ".alpha.0123456789ab",
    "alpha",
  ]);
  assert.deepEqual(calls, []);
});

test("rename removes an old stray temporary", async () => {
  const { pool, context, io } = fixture();
  seed(pool, { alpha });
  const old = ".gone.0123456789ab";
  writeFileSync(path.join(pool, old), "x", { mode: 0o600 });
  const aged = (Date.now() - 90_000) / 1000;
  utimesSync(path.join(pool, old), aged, aged);
  await accountCommand(["rename", "claude", "alpha", "work"], context, io);
  assert.deepEqual(readdirSync(pool), ["work"]);
});

test("rename saves the new name when the gateway cannot reload", async () => {
  const sync = fixture({ syncFails: true });
  seed(sync.pool, { alpha });
  const message = await failure(
    accountCommand(
      ["rename", "claude", "alpha", "work"],
      sync.context,
      sync.io,
    ),
  );
  assert.equal(
    message,
    `account alpha is renamed to work in ${sync.pool}, but the gateway could not reload it: gateway administration failed; check it with cog account status`,
  );
  assert.deepEqual(readdirSync(sync.pool), ["work"]);
  const status = fixture({ statusFails: true });
  seed(status.pool, { alpha });
  assert.match(
    await failure(
      accountCommand(
        ["rename", "claude", "alpha", "work"],
        status.context,
        status.io,
      ),
    ),
    /^account alpha is renamed to work in .* and the gateway reloaded it, but the pool could not be read: gateway administration failed; check it with cog account status$/,
  );
});

test("rename reports a pool that is not usable after the reload", async () => {
  const { pool, context, io } = fixture({
    status: {
      state: "unusable",
      reason: "account bad is accessible to group or other",
      accounts: [],
    },
  });
  seed(pool, { alpha });
  assert.equal(
    await failure(
      accountCommand(["rename", "claude", "alpha", "work"], context, io),
    ),
    `account alpha is renamed to work in ${pool}, but the Claude pool is not usable: account bad is accessible to group or other`,
  );
  assert.deepEqual(readdirSync(pool), ["work"]);
});

test("rename reports a pool that the gateway sees as empty", async () => {
  const { pool, context, io } = fixture({
    status: { state: "unconfigured", reason: null, accounts: [] },
  });
  seed(pool, { alpha });
  assert.equal(
    await failure(
      accountCommand(["rename", "claude", "alpha", "work"], context, io),
    ),
    `account alpha is renamed to work in ${pool}, but the Claude pool is not usable: ${unconfiguredReason}`,
  );
});

for (const [signal, status] of [
  ["SIGHUP", 129],
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  test(`rename finishes when ${signal} arrives in the middle, then ends as interrupted without a reload`, async () => {
    const { pool, context, io, calls } = fixture();
    seed(pool, { alpha });
    const before = listeners();
    const index = held.indexOf(signal);
    io.onLink = () => {
      assert.ok(process.listenerCount(signal) > (before[index] ?? 0));
      process.emit(signal, signal);
    };
    assert.equal(
      await interrupted(
        accountCommand(["rename", "claude", "alpha", "work"], context, io),
      ),
      status,
    );
    assert.deepEqual(readdirSync(pool), ["work"]);
    assert.equal(readFileSync(path.join(pool, "work"), "utf8"), `${alpha}\n`);
    assert.deepEqual(calls, []);
    assert.deepEqual(listeners(), before);
  });
}

test("rename ends as interrupted over a failure and removes its handlers", async () => {
  const { pool, context, io, calls } = fixture();
  seed(pool, { alpha });
  io.linkFails = true;
  io.onLink = () => {
    process.emit("SIGINT", "SIGINT");
  };
  const before = listeners();
  assert.equal(
    await interrupted(
      accountCommand(["rename", "claude", "alpha", "work"], context, io),
    ),
    130,
  );
  assert.deepEqual(readdirSync(pool), ["alpha"]);
  assert.deepEqual(calls, []);
  assert.deepEqual(listeners(), before);
});

const codexAccessId = "codex-made-up-account-id";
const codexRefresh = "codex-made-up-refresh-part";

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none" })}.${part(claims)}.codex-made-up-signature`;
}

function accessFor(plan: string | null, exp = 4_102_444_800): string {
  return jwt({
    exp,
    ...(plan === null
      ? {}
      : { "https://api.openai.com/auth": { chatgpt_plan_type: plan } }),
  });
}

interface StubOptions {
  tokens?: Record<string, unknown>;
  auth?: string;
  exit?: number;
  link?: boolean;
  wait?: boolean;
  skip?: boolean;
  shell?: string;
}

function stubCodex(root: string, options: StubOptions = {}) {
  const bin = path.join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const seen = path.join(root, "seen.json");
  const ready = path.join(root, "ready");
  const tokens = options.tokens ?? {
    id_token: "codex-made-up-id-part",
    access_token: accessFor("plus"),
    refresh_token: codexRefresh,
    account_id: codexAccessId,
  };
  const auth = options.auth ?? JSON.stringify({ tokens });
  writeFileSync(
    path.join(bin, "codex"),
    options.shell === undefined
      ? `#!${process.execPath}
import { appendFileSync, lstatSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
const home = process.env.CODEX_HOME;
writeFileSync(${JSON.stringify(seen)}, JSON.stringify({
  argv: process.argv.slice(2),
  env: Object.keys(process.env).sort(),
  values: { HOME: process.env.HOME, TERM: process.env.TERM },
  home,
  homeMode: lstatSync(home).mode & 0o777,
  config: readFileSync(home + "/config.toml", "utf8"),
}));
if (${String(options.skip === true)}) process.exit(${String(options.exit ?? 0)});
if (${String(options.link === true)}) {
  writeFileSync(${JSON.stringify(path.join(root, "elsewhere"))}, ${JSON.stringify(auth)});
  symlinkSync(${JSON.stringify(path.join(root, "elsewhere"))}, home + "/auth.json");
} else {
  writeFileSync(home + "/auth.json", ${JSON.stringify(auth)});
}
if (${String(options.wait === true)}) {
  writeFileSync(${JSON.stringify(ready)}, "");
  await new Promise((resolve) => setTimeout(resolve, 20000));
}
process.exit(${String(options.exit ?? 0)});
`
      : `#!/bin/sh
${options.shell}
`,
    { mode: 0o700 },
  );
  const previous = process.env.PATH;
  const term = process.env.TERM;
  onTestFinished(() => {
    process.env.PATH = previous;
    if (term === undefined) {
      delete process.env.TERM;
    } else {
      process.env.TERM = term;
    }
  });
  process.env.PATH = `${bin}:${previous ?? ""}`;
  process.env.TERM = "xterm-made-up";
  return {
    seen: (): {
      argv: string[];
      env: string[];
      values: Record<string, string>;
      home: string;
      homeMode: number;
      config: string;
    } =>
      JSON.parse(readFileSync(seen, "utf8")) as ReturnType<
        ReturnType<typeof stubCodex>["seen"]
      >,
    ran: () => existsSync(seen),
    ready,
  };
}

function noCodexSecrets(...shown: string[]): void {
  const text = shown.join("\n");
  for (const part of [codexAccessId, codexRefresh, "made-up", "eyJ"]) {
    assert.ok(!text.includes(part), "a login is shown");
  }
}

function usableCodex(count: number): CodexStatus {
  return {
    state: "usable",
    reason: null,
    accounts: Array.from({ length: count }, (_, index) => ({
      name: `n${String(index)}`,
      inUse: index === 0,
      unusable: null,
      expires: null,
      refreshFailure: null,
      saveFailure: null,
      refusedSince: null,
      readings: [],
    })),
  };
}

function loginDirectories(root: string): string[] {
  const secrets = path.join(root, "secrets");
  return existsSync(secrets)
    ? readdirSync(secrets).filter((name) => name.startsWith(".codex-login-"))
    : [];
}

test.each(
  [0o000, 0o022, 0o077].map(
    (mask) => [mask.toString(8).padStart(3, "0"), mask] as const,
  ),
)(
  "add codex runs codex login in a private directory with exactly four variables and saves a mode 600 record under umask %s",
  async (_label, mask) => {
    const { root, context, io, calls } = fixture({ codex: usableCodex(1) });
    const stub = stubCodex(root);
    await withUmask(mask, () =>
      accountCommand(["add", "codex", "work"], context, io),
    );
    const seen = stub.seen();
    assert.deepEqual(seen.argv, ["login"]);
    assert.deepEqual(seen.env, ["CODEX_HOME", "HOME", "PATH", "TERM"]);
    assert.equal(seen.values.HOME, root);
    assert.equal(seen.values.TERM, "xterm-made-up");
    assert.equal(seen.homeMode, 0o700);
    assert.equal(path.dirname(seen.home), path.join(root, "secrets"));
    assert.match(path.basename(seen.home), /^\.codex-login-[0-9a-f]{8}$/);
    assert.equal(seen.config, 'cli_auth_credentials_store = "file"\n');
    assert.deepEqual(loginDirectories(root), []);
    const directory = path.join(root, "secrets", "codex-pool");
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(directory), ["work.json"]);
    const file = path.join(directory, "work.json");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const record = JSON.parse(readFileSync(file, "utf8")) as unknown;
    assert.deepEqual(record, {
      version: 1,
      account_id: codexAccessId,
      access_token: accessFor("plus"),
      refresh_token: codexRefresh,
    });
    assert.deepEqual(calls, ["sync", "codex"]);
    assert.equal(io.out.length, 1);
    assert.match(io.out[0] ?? "", /login for work \(plan plus\) is saved/);
    assert.match(io.out[0] ?? "", /1 Codex account/);
    noCodexSecrets(...io.out);
  },
);

test("add codex gives the login no extra environment variable of cog's own", async () => {
  const { root, context, io } = fixture({ codex: usableCodex(1) });
  const stub = stubCodex(root);
  const previous = ["CODEX_API_KEY", "HTTPS_PROXY", "CODEX_SQLITE_HOME"].map(
    (name) => [name, process.env[name]] as const,
  );
  for (const [name] of previous) {
    process.env[name] = "made-up";
  }
  onTestFinished(() => {
    for (const [name, value] of previous) {
      if (value === undefined) {
        Reflect.deleteProperty(process.env, name);
      } else {
        process.env[name] = value;
      }
    }
  });
  await accountCommand(["add", "codex", "work"], context, io);
  assert.deepEqual(stub.seen().env, ["CODEX_HOME", "HOME", "PATH", "TERM"]);
});

test("add codex keeps the other records and the mode of an acceptable directory", async () => {
  const { root, context, io } = fixture({ codex: usableCodex(2) });
  const directory = path.join(root, "secrets", "codex-pool");
  seed(directory, {});
  writeFileSync(path.join(directory, "alpha.json"), "{}\n", { mode: 0o600 });
  stubCodex(root);
  await accountCommand(["add", "codex", "bravo"], context, io);
  assert.deepEqual(readdirSync(directory).toSorted(compareCodeUnits), [
    "alpha.json",
    "bravo.json",
  ]);
  assert.equal(
    readFileSync(path.join(directory, "alpha.json"), "utf8"),
    "{}\n",
  );
});

test.each(["", "Work", "-a", ".hidden", "a/b", "a_b", "a".repeat(33)])(
  "add codex refuses the name %j before it runs anything",
  async (name) => {
    const { root, context, io } = fixture();
    const stub = stubCodex(root);
    assert.match(
      await failure(accountCommand(["add", "codex", name], context, io)),
      /account name/,
    );
    assert.equal(stub.ran(), false);
    assert.equal(existsSync(path.join(root, "secrets")), false);
  },
);

test("add codex refuses extra words before it runs anything", async () => {
  const { root, context, io } = fixture();
  const stub = stubCodex(root);
  assert.match(
    await failure(accountCommand(["add", "codex", "a", "b"], context, io)),
    /^usage: cog account/,
  );
  assert.equal(stub.ran(), false);
});

test("add codex refuses an existing name before it starts a login", async () => {
  const { root, context, io, calls } = fixture();
  const directory = path.join(root, "secrets", "codex-pool");
  seed(directory, {});
  writeFileSync(path.join(directory, "work.json"), "old\n", { mode: 0o600 });
  const stub = stubCodex(root);
  assert.equal(
    await failure(accountCommand(["add", "codex", "work"], context, io)),
    "account work already exists; run cog account rm codex work first",
  );
  assert.equal(stub.ran(), false);
  assert.equal(
    readFileSync(path.join(directory, "work.json"), "utf8"),
    "old\n",
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(loginDirectories(root), []);
});

test("add codex does not replace a record that appears during the login", async () => {
  const { root, context, io, calls } = fixture();
  const directory = path.join(root, "secrets", "codex-pool");
  stubCodex(root);
  io.onLink = () => {
    writeFileSync(path.join(directory, "work.json"), "new\n", { mode: 0o600 });
  };
  assert.equal(
    await failure(accountCommand(["add", "codex", "work"], context, io)),
    "account work already exists; run cog account rm codex work first",
  );
  assert.equal(
    readFileSync(path.join(directory, "work.json"), "utf8"),
    "new\n",
  );
  assert.deepEqual(readdirSync(directory), ["work.json"]);
  assert.deepEqual(calls, []);
});

test.each([
  ["a directory that is a link", "link"],
  ["a directory open to group", "open"],
])("add codex refuses %s and runs nothing", async (_label, kind) => {
  const { root, context, io } = fixture();
  const directory = path.join(root, "secrets", "codex-pool");
  mkdirSync(path.join(root, "secrets"), { recursive: true });
  if (kind === "link") {
    mkdirSync(path.join(root, "elsewhere"));
    symlinkSync(path.join(root, "elsewhere"), directory);
  } else {
    mkdirSync(directory, { mode: 0o755 });
    chmodSync(directory, 0o755);
  }
  const stub = stubCodex(root);
  assert.match(
    await failure(accountCommand(["add", "codex", "work"], context, io)),
    /Codex login (location|directory)/,
  );
  assert.equal(stub.ran(), false);
});

test("add codex says that codex is missing from PATH and creates nothing", async () => {
  const { root, context, io } = fixture();
  const previous = process.env.PATH;
  onTestFinished(() => {
    process.env.PATH = previous;
  });
  mkdirSync(path.join(root, "empty"));
  process.env.PATH = path.join(root, "empty");
  assert.equal(
    await failure(accountCommand(["add", "codex", "work"], context, io)),
    "codex is not on PATH; install the Codex CLI to add a Codex account",
  );
  assert.equal(existsSync(path.join(root, "secrets")), false);
});

test("add codex reports a failed login with a fixed message, removes the login directory and saves nothing", async () => {
  const { root, context, io, calls } = fixture();
  stubCodex(root, { exit: 3 });
  const message = await failure(
    accountCommand(["add", "codex", "work"], context, io),
  );
  assert.equal(message, "codex login failed with status 3; nothing was saved");
  assert.deepEqual(loginDirectories(root), []);
  assert.equal(existsSync(path.join(root, "secrets", "codex-pool")), false);
  assert.deepEqual(calls, []);
  noCodexSecrets(message);
});

test("add codex reports a codex that a signal killed with 128 plus the signal as its status", async () => {
  const { root, context, io, calls } = fixture();
  stubCodex(root, { shell: "kill -KILL $$" });
  const message = await failure(
    accountCommand(["add", "codex", "work"], context, io),
  );
  assert.equal(
    message,
    "codex login failed with status 137; nothing was saved",
  );
  assert.deepEqual(loginDirectories(root), []);
  assert.equal(existsSync(path.join(root, "secrets", "codex-pool")), false);
  assert.deepEqual(calls, []);
});

test("add codex reports a login that leaves no auth.json", async () => {
  const { root, context, io } = fixture();
  stubCodex(root, { skip: true });
  assert.match(
    await failure(accountCommand(["add", "codex", "work"], context, io)),
    /left no auth\.json/,
  );
  assert.deepEqual(loginDirectories(root), []);
  assert.equal(existsSync(path.join(root, "secrets", "codex-pool")), false);
});

test("add codex never follows a link at auth.json", async () => {
  const { root, context, io } = fixture();
  stubCodex(root, { link: true });
  const message = await failure(
    accountCommand(["add", "codex", "work"], context, io),
  );
  assert.match(message, /cannot read the auth\.json/);
  assert.deepEqual(loginDirectories(root), []);
  assert.equal(existsSync(path.join(root, "secrets", "codex-pool")), false);
  noCodexSecrets(message);
});

test.each([
  ["not JSON", { auth: "not json made-up" }, /not JSON/],
  [
    "no tokens",
    { auth: JSON.stringify({ OPENAI_API_KEY: "sk-made-up" }) },
    /no ChatGPT login/,
  ],
  [
    "no account ID",
    {
      tokens: { access_token: accessFor("plus"), refresh_token: codexRefresh },
    },
    /no ChatGPT login/,
  ],
  [
    "a refresh token that is not a string",
    {
      tokens: {
        access_token: accessFor("plus"),
        refresh_token: 1,
        account_id: "a",
      },
    },
    /no ChatGPT login/,
  ],
  [
    "an account ID that is not visible ASCII",
    {
      tokens: {
        access_token: accessFor("plus"),
        refresh_token: codexRefresh,
        account_id: "caf\u{E9}",
      },
    },
    /the account ID/,
  ],
  [
    "an empty access token",
    {
      tokens: {
        access_token: "",
        refresh_token: codexRefresh,
        account_id: "a",
      },
    },
    /the access token/,
  ],
  [
    "a refresh token with a space",
    {
      tokens: {
        access_token: accessFor("plus"),
        refresh_token: "a b",
        account_id: "a",
      },
    },
    /the refresh token/,
  ],
] as const)(
  "add codex refuses an auth.json with %s and saves nothing",
  async (_label, stub, rule) => {
    const { root, context, io } = fixture();
    stubCodex(root, stub);
    const message = await failure(
      accountCommand(["add", "codex", "work"], context, io),
    );
    assert.match(message, rule);
    assert.equal(existsSync(path.join(root, "secrets", "codex-pool")), false);
    assert.deepEqual(loginDirectories(root), []);
    noCodexSecrets(message);
  },
);

test.each([
  "team",
  "business",
  "enterprise",
  "edu",
  "self_serve_business_prolite",
  "ent26",
  "sci",
  "mystery",
])("add codex refuses the plan %j and saves nothing", async (plan) => {
  const { root, context, io, calls } = fixture();
  stubCodex(root, {
    tokens: {
      access_token: accessFor(plan),
      refresh_token: codexRefresh,
      account_id: codexAccessId,
    },
  });
  const message = await failure(
    accountCommand(["add", "codex", "work"], context, io),
  );
  assert.match(message, /only personal plans/);
  assert.equal(existsSync(path.join(root, "secrets", "codex-pool")), false);
  assert.deepEqual(loginDirectories(root), []);
  assert.deepEqual(calls, []);
  noCodexSecrets(message);
});

test.each(["free", "go", "plus", "pro", "prolite", "promax"])(
  "add codex accepts the personal plan %j",
  async (plan) => {
    const { root, context, io } = fixture({ codex: usableCodex(1) });
    stubCodex(root, {
      tokens: {
        access_token: accessFor(plan),
        refresh_token: codexRefresh,
        account_id: codexAccessId,
      },
    });
    await accountCommand(["add", "codex", "work"], context, io);
    assert.match(io.out[0] ?? "", new RegExp(String.raw`plan ${plan}\)`));
  },
);

test.each([
  ["an access token that is not a JWT", "not-a-jwt"],
  ["a JWT with no plan claim", accessFor(null)],
])("add codex refuses %s and says why", async (_label, access_token) => {
  const { root, context, io } = fixture();
  stubCodex(root, {
    tokens: { access_token, refresh_token: codexRefresh, account_id: "a" },
  });
  assert.match(
    await failure(accountCommand(["add", "codex", "work"], context, io)),
    /names no ChatGPT plan/,
  );
  assert.equal(existsSync(path.join(root, "secrets", "codex-pool")), false);
});

test("add codex leaves an existing empty directory in place when the write fails", async () => {
  const { root, context, io } = fixture();
  const directory = path.join(root, "secrets", "codex-pool");
  seed(directory, {});
  stubCodex(root);
  io.linkFails = true;
  const message = await failure(
    accountCommand(["add", "codex", "work"], context, io),
  );
  assert.equal(message, "cannot write account work (ENOSPC)");
  assert.deepEqual(readdirSync(directory), []);
  noCodexSecrets(message);
});

test("add codex removes a directory that it made when the write fails", async () => {
  const { root, context, io } = fixture();
  stubCodex(root);
  io.linkFails = true;
  await failure(accountCommand(["add", "codex", "work"], context, io));
  assert.equal(existsSync(path.join(root, "secrets", "codex-pool")), false);
});

test("add codex names its temporary so that the store skips it, and links rather than renames", async () => {
  const { root, context, io } = fixture({ codex: usableCodex(1) });
  const directory = path.join(root, "secrets", "codex-pool");
  stubCodex(root);
  let temporary = "";
  io.afterLink = (existing) => {
    temporary = path.basename(existing);
  };
  await accountCommand(["add", "codex", "work"], context, io);
  assert.match(temporary, /^\.work\.json\.[0-9a-f]{12}$/);
  assert.deepEqual(readdirSync(directory), ["work.json"]);
});

test("add codex removes an old stray temporary and keeps a young one", async () => {
  const { root, context, io } = fixture({ codex: usableCodex(1) });
  const directory = path.join(root, "secrets", "codex-pool");
  seed(directory, {});
  const old = path.join(directory, ".work.json.0123456789ab");
  const young = path.join(directory, ".other.json.0123456789ab");
  writeFileSync(old, "x", { mode: 0o600 });
  writeFileSync(young, "x", { mode: 0o600 });
  const past = new Date(Date.now() - 120_000);
  utimesSync(old, past, past);
  stubCodex(root);
  await accountCommand(["add", "codex", "work"], context, io);
  assert.deepEqual(readdirSync(directory).toSorted(compareCodeUnits), [
    ".other.json.0123456789ab",
    "work.json",
  ]);
});

test("add codex removes a login directory that a killed add left over an hour ago and keeps a young one", async () => {
  const { root, context, io } = fixture({ codex: usableCodex(1) });
  const secrets = path.join(root, "secrets");
  seed(path.join(secrets, "codex-pool"), {});
  const old = path.join(secrets, ".codex-login-0123abcd");
  const young = path.join(secrets, ".codex-login-4567cdef");
  for (const directory of [old, young]) {
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(path.join(directory, "auth.json"), "{}", { mode: 0o600 });
  }
  const past = new Date(Date.now() - 2 * 60 * 60_000);
  utimesSync(old, past, past);
  stubCodex(root);
  await accountCommand(["add", "codex", "work"], context, io);
  assert.deepEqual(loginDirectories(root), [".codex-login-4567cdef"]);
});

test("add codex says that the login is saved when the gateway cannot reload", async () => {
  const { root, context, io } = fixture({ syncFails: true });
  stubCodex(root);
  const message = await failure(
    accountCommand(["add", "codex", "work"], context, io),
  );
  assert.match(message, /is saved in .*, but the gateway could not reload it/);
  assert.ok(existsSync(path.join(root, "secrets", "codex-pool", "work.json")));
  assert.deepEqual(io.out, []);
  noCodexSecrets(message);
});

test("add codex says that the login is saved when the gateway cannot give the state", async () => {
  const { root, context, io } = fixture({
    codex: new Error("gateway administration failed"),
  });
  stubCodex(root);
  assert.match(
    await failure(accountCommand(["add", "codex", "work"], context, io)),
    /is saved in .* and the gateway reloaded it, but the Codex accounts could not be read: gateway administration failed; check it with cog account status$/,
  );
});

test.each([
  [
    {
      state: "unusable",
      reason: "Codex account bad is not JSON",
      accounts: [],
    },
    /not usable: Codex account bad is not JSON/,
  ],
  [{ state: "none", reason: null, accounts: [] }, /not usable: there is none/],
] as [CodexStatus, RegExp][])(
  "add codex fails when the gateway then reports %j",
  async (codex, rule) => {
    const { root, context, io } = fixture({ codex });
    stubCodex(root);
    assert.match(
      await failure(accountCommand(["add", "codex", "work"], context, io)),
      rule,
    );
    assert.ok(
      existsSync(path.join(root, "secrets", "codex-pool", "work.json")),
    );
  },
);

test("add codex ends as interrupted on SIGINT during the login, kills codex and removes the login directory", async () => {
  const { root, context, io, calls } = fixture();
  const stub = stubCodex(root, { wait: true });
  const pending = (async (): Promise<unknown> => {
    try {
      await accountCommand(["add", "codex", "work"], context, io);
      return new Error("the command succeeded");
    } catch (error) {
      return error;
    }
  })();
  const started = Date.now();
  while (!existsSync(stub.ready) && Date.now() - started < 10_000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(existsSync(stub.ready));
  process.kill(process.pid, "SIGINT");
  const error: unknown = await pending;
  assert.ok(error instanceof Interrupted, String(error));
  assert.equal(error.status, 130);
  assert.deepEqual(loginDirectories(root), []);
  assert.equal(existsSync(path.join(root, "secrets", "codex-pool")), false);
  assert.deepEqual(calls, []);
  assert.ok(Date.now() - started < 15_000);
});

test("add codex ends as interrupted when a hangup is ready as codex dies of SIGPIPE", async () => {
  const { root, context, io, calls } = fixture();
  const stub = stubCodex(root, {
    shell: `: > '${path.join(root, "ready")}'
sleep 0.1
kill -HUP $PPID
kill -PIPE $$`,
  });
  onTestFinished(async () => {
    // A failing test leaves its hangup queued for the next one.
    await new Promise((resolve) => setImmediate(resolve));
  });
  const pending = interrupted(
    accountCommand(["add", "codex", "work"], context, io),
  );
  const started = Date.now();
  while (!existsSync(stub.ready) && Date.now() - started < 10_000) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(existsSync(stub.ready));
  // The loop is held once codex runs, so that its hangup and its death are
  // both ready when the next poll reports the death.
  await new Promise<void>((resolve) => {
    setImmediate(() => {
      Bun.sleepSync(300);
      resolve();
    });
  });
  assert.equal(await pending, 129);
  assert.deepEqual(loginDirectories(root), []);
  assert.deepEqual(calls, []);
});

for (const [signal, status] of [
  ["SIGHUP", 129],
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  test(`add codex finishes the write when ${signal} arrives in the middle, then ends as interrupted`, async () => {
    const { root, context, io, calls } = fixture();
    stubCodex(root);
    const before = listeners();
    const index = held.indexOf(signal);
    io.onLink = () => {
      assert.ok(process.listenerCount(signal) > (before[index] ?? 0));
      process.emit(signal, signal);
    };
    assert.equal(
      await interrupted(accountCommand(["add", "codex", "work"], context, io)),
      status,
    );
    const directory = path.join(root, "secrets", "codex-pool");
    assert.deepEqual(readdirSync(directory), ["work.json"]);
    assert.equal(
      statSync(path.join(directory, "work.json")).mode & 0o777,
      0o600,
    );
    assert.deepEqual(calls, []);
    assert.deepEqual(listeners(), before);
  });
}

test("add codex removes its signal handlers after a success and after a failed write", async () => {
  const before = listeners();
  const ok = fixture({ codex: usableCodex(1) });
  stubCodex(ok.root);
  await accountCommand(["add", "codex", "work"], ok.context, ok.io);
  assert.deepEqual(listeners(), before);
  const bad = fixture();
  stubCodex(bad.root);
  bad.io.linkFails = true;
  await failure(accountCommand(["add", "codex", "work"], bad.context, bad.io));
  assert.deepEqual(listeners(), before);
});

test("rm codex asks the gateway and says that the login is revoked", async () => {
  const { context, io, calls } = fixture({
    removal: { result: "removed", revoke: "revoked" },
  });
  await accountCommand(["rm", "codex", "work"], context, io);
  assert.deepEqual(calls, ["remove work"]);
  assert.deepEqual(io.out, [
    "cog: Codex account work is revoked and removed\n",
  ]);
});

test("rm codex of an unusable account says that it was not revoked, and succeeds", async () => {
  const { context, io } = fixture({
    removal: { result: "removed", revoke: "not attempted" },
  });
  await accountCommand(["rm", "codex", "work"], context, io);
  assert.match(
    io.out[0] ?? "",
    /is removed; its login was not revoked, since the gateway had marked it unusable/,
  );
});

test("rm codex whose revoke failed is an error that says the account is removed", async () => {
  const { context, io } = fixture({
    removal: { result: "removed", revoke: "failed" },
  });
  const message = await failure(
    accountCommand(["rm", "codex", "work"], context, io),
  );
  assert.match(
    message,
    /^Codex account work is removed, but the provider did not confirm/,
  );
  assert.deepEqual(io.out, []);
});

test("rm codex of an account that is not there says so", async () => {
  const { context, io } = fixture({ removal: { result: "unknown" } });
  assert.equal(
    await failure(accountCommand(["rm", "codex", "work"], context, io)),
    "there is no Codex account work",
  );
});

test("rm codex shows the gateway's message when the record cannot be removed", async () => {
  const { context, io } = fixture({
    removal: {
      result: "failed",
      message: "cannot remove Codex account work (EACCES)",
    },
  });
  assert.equal(
    await failure(accountCommand(["rm", "codex", "work"], context, io)),
    "cannot remove Codex account work (EACCES)",
  );
});

test.each([
  [
    "an older gateway",
    "the running gateway is older than this cog; run ./install.sh in the cog checkout",
  ],
  ["no gateway", "connect ENOENT /state/admin.sock"],
])(
  "rm codex says what happened with %s and removes no file",
  async (_label, text) => {
    const { root, context, io } = fixture({ removal: new Error(text) });
    const directory = path.join(root, "secrets", "codex-pool");
    seed(directory, {});
    writeFileSync(path.join(directory, "work.json"), "x\n", { mode: 0o600 });
    assert.equal(
      await failure(accountCommand(["rm", "codex", "work"], context, io)),
      `cannot ask the gateway to remove Codex account work: ${text}`,
    );
    assert.deepEqual(readdirSync(directory), ["work.json"]);
  },
);

test.each(["", "Work", "a/b", "..", "a".repeat(33)])(
  "rm codex refuses the name %j without asking the gateway",
  async (name) => {
    const { context, io, calls } = fixture();
    assert.match(
      await failure(accountCommand(["rm", "codex", name], context, io)),
      /account name|usage/,
    );
    assert.deepEqual(calls, []);
  },
);

test("rename codex asks the gateway and says what it did", async () => {
  const { context, io, calls } = fixture({ renaming: { result: "renamed" } });
  await accountCommand(["rename", "codex", "old", "new"], context, io);
  assert.deepEqual(calls, ["rename old new"]);
  assert.deepEqual(io.out, ["cog: Codex account old is renamed to new\n"]);
});

test.each([
  [{ result: "unknown" }, "there is no Codex account old"],
  [
    { result: "exists" },
    "account new already exists; choose another name, or run cog account rm codex new first",
  ],
  [{ result: "invalid" }, "the gateway refused the account names"],
  [
    { result: "failed", message: "cannot rename Codex account old (EIO)" },
    "cannot rename Codex account old (EIO)",
  ],
] as const)(
  "rename codex answered %j fails with the right message",
  async (renaming, message) => {
    const { context, io } = fixture({ renaming });
    assert.equal(
      await failure(
        accountCommand(["rename", "codex", "old", "new"], context, io),
      ),
      message,
    );
    assert.deepEqual(io.out, []);
  },
);

test("rename codex says what happened when the gateway cannot be asked", async () => {
  const { context, io } = fixture({
    renaming: new Error("gateway administration failed"),
  });
  assert.equal(
    await failure(
      accountCommand(["rename", "codex", "old", "new"], context, io),
    ),
    "cannot ask the gateway to rename Codex account old: gateway administration failed",
  );
});

test("rename codex refuses the same name and bad names without asking", async () => {
  const { context, io, calls } = fixture();
  assert.match(
    await failure(accountCommand(["rename", "codex", "a", "a"], context, io)),
    /same/,
  );
  assert.match(
    await failure(accountCommand(["rename", "codex", "a", "B"], context, io)),
    /account name/,
  );
  assert.match(
    await failure(accountCommand(["rename", "codex", "a"], context, io)),
    /^usage/,
  );
  assert.deepEqual(calls, []);
});

test("list prints the Claude names and then the Codex names from the directory only", async () => {
  const { root, pool, context, io, calls } = fixture();
  seed(pool, { alpha });
  const directory = path.join(root, "secrets", "codex-pool");
  seed(directory, {});
  for (const name of [
    "zed.json",
    "work.json",
    ".hidden.json.0123456789ab",
    "x.json.123.456.tmp",
  ]) {
    writeFileSync(path.join(directory, name), "not read made-up\n", {
      mode: 0o600,
    });
  }
  await accountCommand(["list"], context, io);
  assert.deepEqual(io.out, ["claude alpha\n", "codex work\n", "codex zed\n"]);
  assert.deepEqual(calls, []);
});

test("list prints only Codex names when there is no Claude pool, and nothing when there is neither", async () => {
  const { root, context, io } = fixture();
  await accountCommand(["list"], context, io);
  assert.deepEqual(io.out, []);
  const directory = path.join(root, "secrets", "codex-pool");
  seed(directory, {});
  writeFileSync(path.join(directory, "work.json"), "x", { mode: 0o600 });
  await accountCommand(["list"], context, io);
  assert.deepEqual(io.out, ["codex work\n"]);
});

test.each(["notes.txt", "Work.json", "a.json.bak", "dir"])(
  "list fails on the entry %j that is not an account",
  async (entry) => {
    const { root, context, io } = fixture();
    const directory = path.join(root, "secrets", "codex-pool");
    seed(directory, {});
    writeFileSync(path.join(directory, entry), "x", { mode: 0o600 });
    assert.match(
      await failure(accountCommand(["list"], context, io)),
      /holds an entry that is not an account/,
    );
  },
);

test("list fails when the Codex location is a file or a link", async () => {
  const { root, context, io } = fixture();
  mkdirSync(path.join(root, "secrets"), { recursive: true });
  writeFileSync(path.join(root, "secrets", "codex-pool"), "x");
  assert.match(
    await failure(accountCommand(["list"], context, io)),
    /not a real directory/,
  );
});

const codexAt = noon + 3_600_000;

test("status prints the Claude lines unchanged and then one line for each Codex account", async () => {
  const { context, io } = fixture({
    codex: {
      state: "usable",
      reason: null,
      accounts: [
        {
          name: "alpha",
          inUse: true,
          unusable: null,
          expires: codexAt,
          refreshFailure: null,
          saveFailure: null,
          refusedSince: null,
          readings: [
            {
              limit: "premium",
              primary: {
                usedPercent: 12.4,
                windowMinutes: 300,
                resetsAt: codexAt,
              },
              secondary: {
                usedPercent: 3,
                windowMinutes: null,
                resetsAt: null,
              },
              readAt: noon,
            },
            {
              limit: "imagegen_premium",
              primary: null,
              secondary: {
                usedPercent: 100,
                windowMinutes: 10_080,
                resetsAt: null,
              },
              readAt: noon,
            },
          ],
        },
        {
          name: "bravo",
          inUse: false,
          unusable: null,
          expires: null,
          refreshFailure: "the token endpoint answered 503",
          saveFailure: "disk full",
          refusedSince: noon,
          readings: [],
        },
        {
          name: "charlie",
          inUse: false,
          unusable: "the refresh token was already used",
          expires: noon,
          refreshFailure: null,
          saveFailure: null,
          refusedSince: null,
          readings: [],
        },
      ],
    },
    status: {
      state: "usable",
      reason: null,
      accounts: [
        {
          name: "claude1",
          held: false,
          heldUntil: null,
          hold: null,
          holdEstimated: null,
          buckets: [],
        },
      ],
    },
  });
  await accountCommand(["status"], context, io);
  assert.deepEqual(io.out, [
    "claude claude1; not held; no rate-limit reading\n",
    "codex alpha; in use; expires 2026-11-24T13:00:00Z; premium primary 12% over 300 min, resets 2026-11-24T13:00:00Z, secondary 3%, read 2026-11-24T12:00:00Z; imagegen_premium secondary 100% over 10080 min, read 2026-11-24T12:00:00Z\n",
    "codex bravo; not in use; expiry unknown; last refresh failed: the token endpoint answered 503; not saved: disk full; refused since 2026-11-24T12:00:00Z; no rate-limit reading\n",
    "codex charlie; unusable: the refresh token was already used; expires 2026-11-24T12:00:00Z; no rate-limit reading\n",
  ]);
});

test("status with no Claude account and a Codex account prints both", async () => {
  const { context, io } = fixture({ codex: usableCodex(1) });
  await accountCommand(["status"], context, io);
  assert.equal(io.out.length, 2);
  assert.match(io.out[0] ?? "", /^the Claude pool is not configured/);
  assert.match(
    io.out[1] ?? "",
    /^codex n0; in use; expiry unknown; no rate-limit reading/,
  );
});

test("status of Codex accounts that are unusable prints the Claude lines and then fails with the reason", async () => {
  const { context, io } = fixture({
    codex: {
      state: "unusable",
      reason: "Codex account bad is not JSON",
      accounts: [],
    },
  });
  assert.equal(
    await failure(accountCommand(["status"], context, io)),
    "the Codex accounts are not usable: Codex account bad is not JSON",
  );
  assert.equal(io.out.length, 1);
});

test("status says that an older gateway must be installed again", async () => {
  const { context, io } = fixture({
    codex: new Error(
      "the running gateway is older than this cog; run ./install.sh in the cog checkout",
    ),
  });
  assert.match(
    await failure(accountCommand(["status"], context, io)),
    /^cannot read the Codex state from the gateway: the running gateway is older than this cog; run \.\/install\.sh/,
  );
});
