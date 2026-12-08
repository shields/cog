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
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { compareCodeUnits } from "../gateway/policy.ts";
import {
  decrypt,
  generateIdentity,
  recipientOf,
  writeRecipient,
} from "./age.ts";
import { pull, stoppedMessage } from "./archive.ts";
import { remove, list } from "./commands/lifecycle.ts";
import { Interrupted } from "./errors.ts";
import {
  sessionHooks,
  sessionsCommand,
  type SessionsContext,
} from "./commands/sessions.ts";
import { readStatus, sessionsDirectory, statusFile } from "./session-state.ts";
import {
  adminToken,
  captureOutput,
  fakeKeychain,
  fakeLima,
  setupHome,
  startWorker,
  type GuestFixture,
} from "./sessions.fixture.ts";
import { connectStore, maxObjectBytes } from "./session-store.ts";
import { manifestKey, objectKey } from "./sessions.ts";

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const decode = (value: Uint8Array): string => new TextDecoder().decode(value);

const claudeFile = ".claude/projects/-h-src-github-com-o-r/s1.jsonl";
const codexFile = ".codex/sessions/2026/12/rollout-x-abc.jsonl";
const line1 = '{"cwd":"/h/src/github.com/o/r","note":"secret text"}\n';
const line2 = '{"b":2}\n';

async function fixture() {
  const worker = startWorker();
  const home = setupHome(worker.origin);
  const keychain = fakeKeychain();
  const identity = await generateIdentity();
  keychain.item = identity;
  writeRecipient(home.config, await recipientOf(identity));
  const limas = fakeLima();
  const context = {
    config: home.config,
    env: home.env,
    lima: limas.lima,
    gateway: () => ({ state: home.state }),
  } as unknown as SessionsContext;
  let clock = Date.parse("2026-12-07T10:00:00Z");
  const now = (): Date => new Date(clock);
  const options = { keychain, now };
  const addVm = (
    name: string,
    guest: Partial<GuestFixture> = {},
  ): { id: string; guest: GuestFixture } => {
    const { id, socket } = home.register(name);
    limas.up.add(name);
    limas.sockets.set(name, socket);
    const fixture: GuestFixture = {
      files: new Map([
        [claudeFile, text(`${line1}${line2}{"partial`)],
        [codexFile, text('{"type":"session_meta"}\n')],
      ]),
      sessions: [
        {
          agent: "claude",
          id: "s1",
          cwd: "/h/src/github.com/o/r",
          origin: "https://tok:SECRETTOKEN@github.com/o/r.git",
        },
        { agent: "codex", id: "abc", cwd: null, origin: null },
      ],
      ...guest,
    };
    limas.guests.set(name, fixture);
    return { id, guest: fixture };
  };
  const run = async (...args: string[]): Promise<number> =>
    await sessionsCommand(args, context, options);
  const puts = (): string[] =>
    worker.requests.filter((r) => r.method === "PUT").map((r) => r.path);
  return {
    worker,
    home,
    keychain,
    identity,
    limas,
    context,
    options,
    addVm,
    run,
    puts,
    advance: (milliseconds: number) => {
      clock += milliseconds;
    },
    now,
    statusOf: () =>
      readStatus(statusFile(sessionsDirectory(home.stateDirectory))),
    plain: async (key: string): Promise<string> => {
      const blob = worker.objects.get(key);
      assert.ok(blob, `no object ${key}`);
      return decode(await decrypt(blob.bytes, identity));
    },
  };
}

test("a pull saves each transcript up to its last complete line, encrypted, and a manifest", async () => {
  const f = await fixture();
  const { id } = f.addVm("vm");
  const out = captureOutput();
  assert.equal(await f.run("pull"), 0);
  assert.deepEqual([...f.worker.objects.keys()].toSorted(compareCodeUnits), [
    objectKey(id, claudeFile),
    objectKey(id, codexFile),
    manifestKey(id),
  ]);
  assert.equal(await f.plain(objectKey(id, claudeFile)), `${line1}${line2}`);
  const manifest: unknown = JSON.parse(await f.plain(manifestKey(id)));
  assert.deepEqual(manifest, {
    version: 1,
    backend: "lima",
    vm: "vm",
    instance: id,
    updated: "2026-12-07T10:00:00.000Z",
    sessions: {
      s1: {
        agent: "claude",
        cwd: "/h/src/github.com/o/r",
        repository: "github.com/o/r",
        source: "origin",
      },
      abc: { agent: "codex", cwd: null, repository: null, source: null },
    },
  });
  for (const blob of f.worker.objects.values()) {
    const raw = decode(blob.bytes);
    assert.ok(!raw.includes("secret text") && !raw.includes("SECRETTOKEN"));
  }
  const directory = sessionsDirectory(f.home.stateDirectory);
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  const saved = JSON.parse(
    readFileSync(path.join(directory, `${id}.json`), "utf8"),
  ) as {
    files: Record<string, unknown>;
    manifest: { vm: string };
  };
  assert.deepEqual(saved.files[claudeFile], {
    seen: line1.length + line2.length + '{"partial'.length,
    uploaded: line1.length + line2.length,
  });
  assert.equal(saved.manifest.vm, "vm");
  assert.equal(JSON.stringify(saved).includes("SECRETTOKEN"), false);
  const status = f.statusOf();
  assert.equal(status.lastSuccess, "2026-12-07T10:00:00.000Z");
  assert.deepEqual(status.vms, {
    vm: { at: "2026-12-07T10:00:00.000Z", ok: true },
  });
  assert.deepEqual(out.out, ["cog: saved 2 transcript(s) of vm\n"]);
  const everything = [...out.out, ...out.err].join("");
  for (const secret of [
    adminToken,
    f.identity.reveal(),
    "secret text",
    "SECRETTOKEN",
  ]) {
    assert.ok(!everything.includes(secret));
  }
});

test("a second pull sends nothing, a grown file is replaced and an unfinished line is not sent", async () => {
  const f = await fixture();
  const { id, guest } = f.addVm("vm");
  await f.run("pull");
  const sent = f.puts().length;
  const reads = f.limas.reads.length;
  assert.equal(await f.run("pull"), 0);
  assert.equal(f.puts().length, sent);
  assert.equal(f.limas.reads.length, reads);

  guest.files.set(claudeFile, text(`${line1}${line2}{"partial more`));
  await f.run("pull");
  assert.equal(f.puts().length, sent);
  assert.equal(f.limas.reads.length, reads + 1);

  const line3 = '{"c":3}\n';
  guest.files.set(claudeFile, text(`${line1}${line2}${line3}`));
  const manifest = f.worker.objects.get(manifestKey(id))?.etag;
  await f.run("pull");
  assert.equal(f.puts().length, sent + 1);
  assert.equal(
    await f.plain(objectKey(id, claudeFile)),
    `${line1}${line2}${line3}`,
  );
  assert.equal(f.worker.objects.get(manifestKey(id))?.etag, manifest);

  guest.files.set(claudeFile, text(line2));
  await f.run("pull");
  assert.equal(await f.plain(objectKey(id, claudeFile)), line2);

  guest.files.delete(codexFile);
  guest.sessions.pop();
  await f.run("pull");
  const kept = JSON.parse(await f.plain(manifestKey(id))) as {
    sessions: Record<string, unknown>;
  };
  assert.ok("abc" in kept.sessions);
});

test("a transcript over the object limit fails the VM after the rest is saved", async () => {
  const f = await fixture();
  const { id, guest } = f.addVm("vm");
  guest.sizes = new Map([[claudeFile, maxObjectBytes + 1]]);
  const out = captureOutput();
  assert.equal(await f.run("pull"), 1);
  assert.match(
    out.err.join(""),
    /sessions of vm not saved: 1 transcript\(s\) are too large to archive; the limit is 100 MiB/,
  );
  assert.deepEqual(f.limas.reads, [`vm:${codexFile}`]);
  assert.ok(f.worker.objects.has(objectKey(id, codexFile)));
  assert.ok(f.worker.objects.has(manifestKey(id)));
  assert.ok(!f.worker.objects.has(objectKey(id, claudeFile)));
  const status = f.statusOf();
  assert.equal(status.lastSuccess, null);
  assert.equal(status.vms.vm?.ok, false);
  delete guest.sizes;
  assert.equal(await f.run("pull"), 0);
  assert.ok(f.worker.objects.has(objectKey(id, claudeFile)));
});

test("every call into a guest has a size limit and a timeout", async () => {
  const f = await fixture();
  f.addVm("vm");
  await f.run("pull");
  assert.ok(f.limas.limits.length >= 3);
  for (const limit of f.limas.limits) {
    assert.equal(typeof limit.maxBytes, "number");
    assert.equal(typeof limit.timeout, "number");
  }
  assert.ok(f.limas.limits.some((limit) => limit.maxBytes === maxObjectBytes));
});

test("a new key sends every transcript and the manifest again, and fetch reads them", async () => {
  const f = await fixture();
  const { id } = f.addVm("vm");
  await f.run("pull");
  const first = f.puts().length;
  assert.equal(first, 3);
  const identity = await generateIdentity();
  writeRecipient(f.home.config, await recipientOf(identity));
  f.keychain.item = identity;
  await f.run("pull");
  assert.equal(f.puts().length, 2 * first);
  await f.run("pull");
  assert.equal(f.puts().length, 2 * first);
  for (const key of [objectKey(id, claudeFile), manifestKey(id)]) {
    const blob = f.worker.objects.get(key);
    assert.ok(blob);
    await decrypt(blob.bytes, identity);
  }
  const target = mkdtempSync(path.join(os.tmpdir(), "cog-fetch-"));
  await f.run("fetch", target);
  assert.ok(
    existsSync(path.join(target, objectKey(id, claudeFile).slice(0, -4))),
  );
});

test("a file with no complete line is not sent until it has one", async () => {
  const f = await fixture();
  const { id, guest } = f.addVm("vm", {
    files: new Map([[claudeFile, text("{no newline")]]),
    sessions: [],
  });
  await f.run("pull");
  assert.equal(f.worker.objects.has(objectKey(id, claudeFile)), false);
  guest.files.set(claudeFile, text('{"a":1}\n{no newline'));
  await f.run("pull");
  assert.equal(await f.plain(objectKey(id, claudeFile)), '{"a":1}\n');
});

test("a compressed rollout is sent whole", async () => {
  const f = await fixture();
  const zst = ".codex/sessions/2026/12/rollout-x-abc.jsonl.zst";
  const bytes = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x0a, 0x00, 0xff]);
  const { id } = f.addVm("vm", {
    files: new Map([[zst, bytes]]),
    sessions: [],
  });
  await f.run("pull");
  const blob = f.worker.objects.get(objectKey(id, zst));
  assert.ok(blob);
  assert.deepEqual([...(await decrypt(blob.bytes, f.identity))], [...bytes]);
});

test("only running VMs that the gateway registered and still forwards to are pulled", async () => {
  const f = await fixture();
  const { id } = f.addVm("mine");
  f.addVm("stopped");
  f.limas.up.delete("stopped");
  f.addVm("foreign");
  f.limas.sockets.set("foreign", "/elsewhere.sock");
  f.limas.up.add("cog-base");
  f.limas.guests.set("cog-base", { files: new Map(), sessions: [] });
  f.limas.up.add("unregistered");
  f.limas.guests.set("unregistered", { files: new Map(), sessions: [] });
  f.limas.up.add("other-base");
  await f.run("pull");
  assert.ok(
    f.worker.objects.keys().every((key) => key.startsWith(`lima/${id}/`)),
  );
  assert.deepEqual(Object.keys(f.statusOf().vms), ["mine"]);
});

test("the newest registration of a name gives the instance, even when disabled", async () => {
  const f = await fixture();
  const old = f.home.register("vm");
  f.home.state.disable("lima:vm", "test");
  const next = f.home.register("vm");
  f.limas.up.add("vm");
  f.limas.sockets.set("vm", next.socket);
  f.limas.guests.set("vm", {
    files: new Map([[claudeFile, text(line1)]]),
    sessions: [],
  });
  await f.run("pull");
  assert.ok(f.worker.objects.has(objectKey(next.id, claudeFile)));
  assert.notEqual(old.id, next.id);
  f.home.state.disable("lima:vm", "test");
  f.limas.guests.get("vm")?.files.set(claudeFile, text(`${line1}${line2}`));
  await f.run("pull");
  assert.equal(
    await f.plain(objectKey(next.id, claudeFile)),
    `${line1}${line2}`,
  );
});

test("one VM's failure does not stop the others, exits 1 and holds lastSuccess back", async () => {
  const f = await fixture();
  const a = f.addVm("a");
  const b = f.addVm("b", {});
  b.guest.failRead = claudeFile;
  const out = captureOutput();
  assert.equal(await f.run("pull"), 1);
  assert.ok(f.worker.objects.has(objectKey(a.id, claudeFile)));
  assert.equal(f.worker.objects.has(objectKey(b.id, claudeFile)), false);
  assert.deepEqual(out.err, [
    "cog: sessions of b not saved: unexpected error (Error)\n",
  ]);
  const status = f.statusOf();
  assert.equal(status.lastSuccess, null);
  assert.equal(status.lastAttempt, "2026-12-07T10:00:00.000Z");
  assert.equal(status.vms.a?.ok, true);
  assert.deepEqual(status.vms.b, {
    at: "2026-12-07T10:00:00.000Z",
    ok: false,
    error: "unexpected error (Error)",
  });
  assert.ok(![...out.out, ...out.err].join("").includes("secret text"));

  delete b.guest.failRead;
  f.advance(60_000);
  assert.equal(await f.run("pull"), 0);
  assert.equal(f.statusOf().lastSuccess, "2026-12-07T10:01:00.000Z");
  assert.ok(f.worker.objects.has(objectKey(b.id, claudeFile)));
});

test("a failed upload names the HTTP status and leaves the file to be sent again", async () => {
  const f = await fixture();
  const { id } = f.addVm("vm");
  f.worker.failing.add(objectKey(id, claudeFile));
  const out = captureOutput();
  assert.equal(await f.run("pull"), 1);
  assert.deepEqual(out.err, [
    "cog: sessions of vm not saved: Cloudflare session store request failed with HTTP 500\n",
  ]);
  f.worker.failing.clear();
  assert.equal(await f.run("pull"), 0);
  assert.ok(f.worker.objects.has(objectKey(id, claudeFile)));
});

test("a transcript whose name cannot be a key fails the VM after the rest is saved", async () => {
  const f = await fixture();
  const { id, guest } = f.addVm("vm");
  const odd = ".claude/projects/-h/a b.jsonl";
  guest.files.set(odd, text(line1));
  const out = captureOutput();
  assert.equal(await f.run("pull"), 1);
  assert.deepEqual(out.err, [
    "cog: sessions of vm not saved: 1 transcript(s) have names that cannot be archived\n",
  ]);
  assert.ok(!f.limas.reads.includes(`vm:${odd}`));
  assert.ok(f.worker.objects.has(objectKey(id, claudeFile)));
  assert.ok(f.worker.objects.has(objectKey(id, codexFile)));
  assert.ok(f.worker.objects.has(manifestKey(id)));
  guest.files.delete(odd);
  assert.equal(await f.run("pull"), 0);
});

test("a listing that names a path outside the transcript directories fails the VM", async () => {
  const f = await fixture();
  f.addVm("vm", {
    rawListing: '{"type":"file","path":".ssh/id_rsa","size":1}',
  });
  const out = captureOutput();
  assert.equal(await f.run("pull"), 1);
  assert.match(out.err.join(""), /not archivable/);
  assert.equal(f.limas.reads.length, 0);
});

test("pull without a configuration is silent with --if-configured and an error without", async () => {
  const f = await fixture();
  f.addVm("vm");
  const recipient = path.join(
    f.home.config.home,
    ".config",
    "cog",
    "sessions-recipient",
  );
  rmFile(recipient);
  assert.equal(await f.run("pull", "--if-configured"), 0);
  assert.equal(f.worker.requests.length, 0);
  await assert.rejects(f.run("pull"), {
    message:
      "sessions are not configured; run cog sessions key new or cog sessions key import",
  });
  await assert.rejects(f.run("pull", "--bogus"), /usage: cog sessions/);
});

function rmFile(file: string): void {
  rmSync(file);
}

test("pull needs the Cloudflare URL and token", async () => {
  const f = await fixture();
  f.addVm("vm");
  rmFile(path.join(f.home.config.home, ".config", "cog", "cloudflare-url"));
  await assert.rejects(f.run("pull"), {
    message: "cannot read cloudflare-url; run cog cloud config",
  });
  assert.equal(existsSync(sessionsDirectory(f.home.stateDirectory)), false);
});

test("a named pull takes only those VMs and leaves lastSuccess alone", async () => {
  const f = await fixture();
  const a = f.addVm("a");
  f.addVm("b");
  assert.equal(await f.run("pull", "a"), 0);
  assert.deepEqual(Object.keys(f.statusOf().vms), ["a"]);
  assert.equal(f.statusOf().lastSuccess, null);
  assert.ok(f.worker.objects.has(objectKey(a.id, claudeFile)));
  assert.equal(
    f.limas.reads.every((read) => read.startsWith("a:")),
    true,
  );

  f.limas.up.delete("b");
  const out = captureOutput();
  assert.equal(await f.run("pull", "b"), 1);
  assert.deepEqual(out.err, [
    "cog: sessions of b not saved: the VM is not running\n",
  ]);
  await assert.rejects(f.run("pull", "cog-base"), /base VM/);
});

test("a pull waits for the lock and then names it", async () => {
  const f = await fixture();
  f.addVm("vm");
  const directory = sessionsDirectory(f.home.stateDirectory);
  const lock = path.join(directory, ".lock");
  mkdirSync(lock, { recursive: true });
  const deps = {
    config: f.home.config,
    state: f.home.stateDirectory,
    lima: f.limas.lima,
    instance: () => null,
    store: () => connectStore(f.home.config),
    lockTimeout: 250,
  };
  await assert.rejects(pull(deps, null), {
    message: `another cog sessions command holds the lock; if none is running, remove ${lock}`,
  });
  rmdirSync(lock);
  await pull(deps, null);
  assert.equal(existsSync(lock), false);
});

test("two pulls at once take turns", async () => {
  const f = await fixture();
  f.addVm("vm");
  const listing = f.limas.lima.runScript;
  let active = 0;
  let peak = 0;
  f.limas.lima.runScript = async (...args) => {
    active++;
    peak = Math.max(peak, active);
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return await listing(...args);
    } finally {
      active--;
    }
  };
  const results = await Promise.all([f.run("pull"), f.run("pull")]);
  assert.deepEqual(results, [0, 0]);
  assert.equal(peak, 1);
  assert.equal(
    existsSync(path.join(sessionsDirectory(f.home.stateDirectory), ".lock")),
    false,
  );
});

test("fetch decrypts every object into a private tree and fetches only what changed", async () => {
  const f = await fixture();
  const { id, guest } = f.addVm("vm");
  await f.run("pull");
  const target = path.join(
    mkdtempSync(path.join(os.tmpdir(), "cog-fetch-")),
    "out",
  );
  const out = captureOutput();
  assert.equal(await f.run("fetch", target), 0);
  assert.deepEqual(out.out, ["cog: fetched 3 object(s), 0 already current\n"]);
  const file = path.join(target, "lima", id, claudeFile);
  assert.equal(readFileSync(file, "utf8"), `${line1}${line2}`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(statSync(target).mode & 0o777, 0o700);
  assert.ok(existsSync(path.join(target, "lima", id, "sessions.json")));
  assert.ok(existsSync(path.join(target, ".cog-fetch.json")));

  out.out.length = 0;
  await f.run("fetch", target);
  assert.deepEqual(out.out, ["cog: fetched 0 object(s), 3 already current\n"]);

  guest.files.set(claudeFile, text(`${line1}${line2}{"c":3}\n`));
  await f.run("pull");
  out.out.length = 0;
  await f.run("fetch", target);
  assert.deepEqual(out.out, ["cog: fetched 1 object(s), 2 already current\n"]);
  assert.equal(readFileSync(file, "utf8"), `${line1}${line2}{"c":3}\n`);
});

test("fetch pages through the whole list", async () => {
  const f = await fixture();
  const { id } = f.addVm("vm");
  f.worker.pageSize = 1;
  await f.run("pull");
  const target = mkdtempSync(path.join(os.tmpdir(), "cog-fetch-"));
  await f.run("fetch", target);
  assert.ok(existsSync(path.join(target, "lima", id, claudeFile)));
  assert.ok(existsSync(path.join(target, "lima", id, codexFile)));
  assert.ok(f.worker.requests.filter((r) => r.method === "GET").length >= 4);
});

test("fetch writes a transcript whose file name is 255 characters", async () => {
  const f = await fixture();
  const relative = `.claude/projects/p/${"a".repeat(249)}.jsonl`;
  const { id } = f.addVm("vm", {
    files: new Map([[relative, text(line1)]]),
    sessions: [],
  });
  assert.equal(await f.run("pull"), 0);
  const target = mkdtempSync(path.join(os.tmpdir(), "cog-fetch-"));
  await f.run("fetch", target);
  assert.equal(
    readFileSync(path.join(target, "lima", id, relative), "utf8"),
    line1,
  );
});

test("fetch refuses a key that would leave the directory, and a link in the way", async () => {
  const f = await fixture();
  const { id } = f.addVm("vm");
  await f.run("pull");
  const blob = f.worker.objects.get(manifestKey(id));
  assert.ok(blob);
  for (const key of [
    `lima/${id}/../../escape.age`,
    `lima/${id}/a/../../escape.age`,
    "../escape.age",
    `lima/${id}//x.age`,
  ]) {
    f.worker.objects.set(key, blob);
    const target = mkdtempSync(path.join(os.tmpdir(), "cog-fetch-"));
    await assert.rejects(f.run("fetch", target), {
      message: "the store listed a key that is not valid",
    });
    f.worker.objects.delete(key);
  }
  const outside = mkdtempSync(path.join(os.tmpdir(), "cog-outside-"));
  const target = mkdtempSync(path.join(os.tmpdir(), "cog-fetch-"));
  symlinkSync(outside, path.join(target, "lima"));
  await assert.rejects(f.run("fetch", target), /is not a directory/);
  assert.deepEqual(existsSync(path.join(outside, id)), false);
});

test("fetch needs the identity, and a wrong one fails without a plaintext", async () => {
  const f = await fixture();
  f.addVm("vm");
  await f.run("pull");
  const target = mkdtempSync(path.join(os.tmpdir(), "cog-fetch-"));
  f.keychain.item = await generateIdentity();
  await assert.rejects(f.run("fetch", target), {
    message:
      /^cannot decrypt an object with the keychain identity: lima\/.+\.age$/,
  });
  f.keychain.item = null;
  await assert.rejects(f.run("fetch", target), /no age identity/);
});

test("status reports the configuration and each VM", async () => {
  const f = await fixture();
  f.addVm("vm");
  const out = captureOutput();
  await f.run("pull");
  out.out.length = 0;
  await f.run("status");
  const printed = out.out.join("");
  assert.match(printed, /configured: yes/);
  assert.match(printed, /recipient: age1/);
  assert.match(printed, /last success: 2026-12-07T10:00:00.000Z/);
  assert.match(printed, /vm: saved at 2026-12-07T10:00:00.000Z/);
});

function removal(f: Awaited<ReturnType<typeof fixture>>, socket: string) {
  const calls: string[] = [];
  const context = {
    config: f.home.config,
    lima: {
      hasGatewaySocket: () => Promise.resolve(true),
      remove: (name: string) => {
        calls.push(`remove ${name}`);
        return Promise.resolve();
      },
    },
    gateway: () => ({
      state: { retiredSocket: () => socket },
      disable: () => Promise.resolve(null),
    }),
  };
  return {
    calls,
    run: async (...args: string[]) => {
      await remove(args, context as never, sessionHooks(f.context, f.options));
    },
  };
}

test("rm saves the sessions of a running VM first", async () => {
  const f = await fixture();
  const { id } = f.addVm("vm");
  const rm = removal(f, "/s");
  await rm.run("vm");
  assert.deepEqual(rm.calls, ["remove vm"]);
  assert.ok(f.worker.objects.has(objectKey(id, claudeFile)));
});

test("rm stops when the sessions cannot be saved, and --discard-sessions deletes anyway", async () => {
  const f = await fixture();
  const { guest } = f.addVm("vm");
  guest.failRead = claudeFile;
  const rm = removal(f, "/s");
  await assert.rejects(rm.run("vm"), {
    message:
      "cannot save the sessions of vm: unexpected error (Error); --discard-sessions deletes it without saving them",
  });
  assert.deepEqual(rm.calls, []);
  const before = f.worker.requests.length;
  await rm.run("vm", "--discard-sessions");
  await rm.run("--discard-sessions", "vm");
  assert.deepEqual(rm.calls, ["remove vm", "remove vm"]);
  assert.equal(f.worker.requests.length, before);
});

function interruptAtListing(f: Awaited<ReturnType<typeof fixture>>): void {
  const listing = f.limas.lima.runScript;
  f.limas.lima.runScript = (...args) => {
    process.emit("SIGINT", "SIGINT");
    return listing(...args);
  };
}

test("rm deletes nothing when a signal arrives after the last check of the save", async () => {
  const f = await fixture();
  f.addVm("vm", { files: new Map(), sessions: [] });
  await f.run("pull");
  interruptAtListing(f);
  const rm = removal(f, "/s");
  await assert.rejects(rm.run("vm"), Interrupted);
  assert.deepEqual(rm.calls, []);
});

test("pull ends as interrupted when a signal arrives after its last check", async () => {
  const f = await fixture();
  f.addVm("vm", { files: new Map(), sessions: [] });
  await f.run("pull");
  interruptAtListing(f);
  await assert.rejects(f.run("pull"), Interrupted);
});

test("rm of a stopped VM says how to save its sessions", async () => {
  const f = await fixture();
  f.addVm("vm");
  f.limas.up.delete("vm");
  const rm = removal(f, "/s");
  await assert.rejects(rm.run("vm"), { message: stoppedMessage("vm") });
  assert.match(stoppedMessage("vm"), /limactl start vm .*--discard-sessions/);
  assert.deepEqual(rm.calls, []);
  await rm.run("vm", "--discard-sessions");
  assert.deepEqual(rm.calls, ["remove vm"]);
});

test("rm without a configuration, or of a VM cog never registered, is unchanged", async () => {
  const f = await fixture();
  f.addVm("vm");
  const rm = removal(f, "/s");
  await rm.run("unknown");
  assert.deepEqual(rm.calls, ["remove unknown"]);
  rmFile(path.join(f.home.config.home, ".config", "cog", "sessions-recipient"));
  await rm.run("vm");
  assert.deepEqual(rm.calls, ["remove unknown", "remove vm"]);
  assert.equal(f.worker.requests.length, 0);
  await assert.rejects(
    rm.run("--bogus", "vm"),
    /usage: cog rm NAME \[--discard-sessions\]/,
  );
});

test("list warns when the sessions were not saved in the last 45 minutes", async () => {
  const f = await fixture();
  f.addVm("vm");
  const listed: string[] = [];
  const context = {
    config: f.home.config,
    lima: {
      list: () => {
        listed.push("list");
        return Promise.resolve();
      },
    },
    gateway: () => ({}),
  };
  const hooks = sessionHooks(f.context, f.options);
  const out = captureOutput();
  await list([], context, hooks);
  assert.deepEqual(out.err, [
    "cog: sessions were last saved never; see cog sessions status\n",
  ]);
  out.err.length = 0;
  await f.run("pull");
  f.advance(44 * 60_000);
  await list([], context, hooks);
  assert.deepEqual(out.err, []);
  f.advance(2 * 60_000);
  await list([], context, hooks);
  assert.deepEqual(out.err, [
    "cog: sessions were last saved 2026-12-07T10:00:00.000Z; see cog sessions status\n",
  ]);
  out.err.length = 0;
  rmFile(path.join(f.home.config.home, ".config", "cog", "sessions-recipient"));
  await list([], context, hooks);
  await list([], context);
  assert.deepEqual(out.err, []);
  assert.equal(listed.length, 5);
});
