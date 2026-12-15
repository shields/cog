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
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { onTestFinished, spyOn, test } from "bun:test";
import { compareCodeUnits } from "../gateway/policy.ts";
import { Secret } from "../gateway/secret.ts";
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
  type SessionsOptions,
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

function scratch(prefix: string): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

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

test("a second pull sends nothing, a grown file is replaced, a shrunken one is kept apart and an unfinished line is not sent", async () => {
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
  assert.equal(
    await f.plain(objectKey(id, claudeFile)),
    `${line1}${line2}${line3}`,
  );
  assert.equal(
    await f.plain(objectKey(id, `versions/20261207T100000Z/${claudeFile}`)),
    line2,
  );

  guest.files.delete(codexFile);
  guest.sessions.pop();
  await f.run("pull");
  const kept = JSON.parse(await f.plain(manifestKey(id))) as {
    sessions: Record<string, unknown>;
  };
  assert.ok("abc" in kept.sessions);
});

test("a file that vanishes between the listing and the read is skipped without failing the VM", async () => {
  const f = await fixture();
  const { id, guest } = f.addVm("vm");
  const gone = ".claude/projects/-h/gone.jsonl";
  guest.vanished = new Map([[gone, 100]]);
  const out = captureOutput();
  assert.equal(await f.run("pull"), 0);
  assert.deepEqual(out.err, []);
  assert.ok(f.limas.reads.includes(`vm:${gone}`));
  assert.ok(f.worker.objects.has(objectKey(id, claudeFile)));
  assert.ok(f.worker.objects.has(objectKey(id, codexFile)));
  assert.ok(f.worker.objects.has(manifestKey(id)));
  assert.ok(!f.worker.objects.has(objectKey(id, gone)));
  const saved = JSON.parse(
    readFileSync(
      path.join(sessionsDirectory(f.home.stateDirectory), `${id}.json`),
      "utf8",
    ),
  ) as { files: Record<string, unknown> };
  assert.ok(!(gone in saved.files));
  const sent = f.puts().length;
  assert.equal(await f.run("pull"), 0);
  assert.equal(f.puts().length, sent);
  assert.deepEqual(out.err, []);
  assert.equal(f.statusOf().vms.vm?.ok, true);
});

test("a file that shrank goes to a new versioned key and the archived object stays", async () => {
  const f = await fixture();
  const { id, guest } = f.addVm("vm");
  await f.run("pull");
  const original = f.worker.objects.get(objectKey(id, claudeFile))?.etag;
  const version = (stamp: string): string =>
    objectKey(id, `versions/${stamp}/${claudeFile}`);

  guest.files.set(claudeFile, text(line2));
  assert.equal(await f.run("pull"), 0);
  assert.equal(f.worker.objects.get(objectKey(id, claudeFile))?.etag, original);
  assert.equal(await f.plain(version("20261207T100000Z")), line2);

  const line3 = '{"c":3}\n';
  guest.files.set(claudeFile, text(`${line2}${line3}`));
  await f.run("pull");
  assert.equal(await f.plain(version("20261207T100000Z")), `${line2}${line3}`);
  assert.equal(f.worker.objects.get(objectKey(id, claudeFile))?.etag, original);

  f.advance(1000);
  guest.files.set(claudeFile, text(line3));
  await f.run("pull");
  assert.equal(await f.plain(version("20261207T100001Z")), line3);
  assert.equal(await f.plain(version("20261207T100000Z")), `${line2}${line3}`);
  const saved = JSON.parse(
    readFileSync(
      path.join(sessionsDirectory(f.home.stateDirectory), `${id}.json`),
      "utf8",
    ),
  ) as { files: Record<string, { key?: string }> };
  assert.equal(saved.files[claudeFile]?.key, version("20261207T100001Z"));
  assert.equal(saved.files[codexFile]?.key, undefined);
});

test("a shrunken file whose versioned key would pass 1024 characters is counted and changes no state", async () => {
  const f = await fixture();
  const { id, guest } = f.addVm("vm", { files: new Map(), sessions: [] });
  const prefix = ".claude/projects/-h/";
  const suffix = ".jsonl";
  const room = 1024 - objectKey(id, `${prefix}${suffix}`).length;
  const long = `${prefix}${"a".repeat(room)}${suffix}`;
  guest.files.set(long, text(`${line1}${line2}`));
  assert.equal(await f.run("pull"), 0);
  const file = path.join(
    sessionsDirectory(f.home.stateDirectory),
    `${id}.json`,
  );
  const before = readFileSync(file, "utf8");
  guest.files.set(long, text(line2));
  const out = captureOutput();
  assert.equal(await f.run("pull"), 1);
  assert.deepEqual(out.err, [
    "cog: sessions of vm not saved: 1 transcript(s) have names that cannot be archived\n",
  ]);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(await f.plain(objectKey(id, long)), `${line1}${line2}`);
});

test.each(["../x", "a b.age", 7, ""])(
  "a damaged key %j in the state of an instance is refused",
  async (key) => {
    const f = await fixture();
    const { id } = f.addVm("vm");
    await f.run("pull");
    const file = path.join(
      sessionsDirectory(f.home.stateDirectory),
      `${id}.json`,
    );
    const state = JSON.parse(readFileSync(file, "utf8")) as {
      files: Record<string, Record<string, unknown>>;
    };
    state.files[claudeFile] = { ...state.files[claudeFile], key };
    writeFileSync(file, JSON.stringify(state));
    const out = captureOutput();
    assert.equal(await f.run("pull"), 1);
    assert.equal(out.err.length, 1);
    assert.match(out.err[0] ?? "", /is damaged; remove it/);
  },
);

function countStateWrites(file: string): () => number {
  const rename = fs.renameSync;
  let writes = 0;
  const spy = spyOn(fs, "renameSync").mockImplementation(((
    from: string,
    to: string,
  ) => {
    if (to === file) {
      writes++;
    }
    rename(from, to);
  }) as typeof fs.renameSync);
  onTestFinished(() => {
    spy.mockRestore();
  });
  return () => writes;
}

test("the state is written once for many uploads, and again after a failure with the progress kept", async () => {
  const f = await fixture();
  const names = Array.from(
    { length: 30 },
    (_, i) => `.claude/projects/-h/f${String(i).padStart(2, "0")}.jsonl`,
  );
  const { id, guest } = f.addVm("vm", {
    files: new Map(names.map((n) => [n, text(line1)])),
    sessions: [],
  });
  const file = path.join(
    sessionsDirectory(f.home.stateDirectory),
    `${id}.json`,
  );
  const writes = countStateWrites(file);
  assert.equal(await f.run("pull"), 0);
  assert.equal(writes(), 1);
  assert.equal(f.puts().length, 31);

  for (const [n, bytes] of guest.files) {
    guest.files.set(
      n,
      text(`${bytes.length === 0 ? "" : decode(bytes)}${line2}`),
    );
  }
  const failing = names[20] ?? "";
  f.worker.failing.add(objectKey(id, failing));
  f.limas.reads.length = 0;
  const before = writes();
  const out = captureOutput();
  assert.equal(await f.run("pull"), 1);
  assert.equal(writes(), before + 1);
  assert.equal(out.err.length, 1);

  f.worker.failing.clear();
  f.limas.reads.length = 0;
  assert.equal(await f.run("pull"), 0);
  assert.deepEqual(
    f.limas.reads,
    names.slice(20).map((n) => `vm:${n}`),
  );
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
  const target = scratch("cog-fetch-");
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

test("a transcript whose object key would pass 1024 characters is skipped like one with an odd name", async () => {
  const f = await fixture();
  const { id, guest } = f.addVm("vm");
  const prefix = ".claude/projects/-h/";
  const suffix = ".jsonl";
  const room = 1024 - objectKey(id, `${prefix}${suffix}`).length;
  const fits = `${prefix}${"a".repeat(room)}${suffix}`;
  const long = `${prefix}${"a".repeat(room + 1)}${suffix}`;
  guest.files.set(fits, text(line1));
  guest.files.set(long, text(line1));
  const out = captureOutput();
  assert.equal(await f.run("pull"), 1);
  assert.deepEqual(out.err, [
    "cog: sessions of vm not saved: 1 transcript(s) have names that cannot be archived\n",
  ]);
  assert.ok(f.limas.reads.includes(`vm:${fits}`));
  assert.ok(!f.limas.reads.includes(`vm:${long}`));
  assert.ok(f.worker.objects.has(objectKey(id, fits)));
  assert.ok(f.worker.objects.has(objectKey(id, claudeFile)));
  assert.ok(f.worker.objects.has(objectKey(id, codexFile)));
  assert.ok(f.worker.objects.has(manifestKey(id)));
  guest.files.delete(long);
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
  const urlFile = path.join(
    f.home.config.home,
    ".config",
    "cog",
    "cloudflare-url",
  );
  rmFile(urlFile);
  await assert.rejects(f.run("pull"), {
    message: `cannot read ${urlFile}; save the Worker URL that cloudflare/deploy.sh prints with cog cloud config https://cog-agent.SUBDOMAIN.workers.dev`,
  });
  assert.equal(existsSync(sessionsDirectory(f.home.stateDirectory)), false);
});

test("a Worker without the session routes or that refuses the token says what to do", async () => {
  const f = await fixture();
  f.addVm("vm");
  f.worker.withoutSessions = true;
  const out = captureOutput();
  assert.equal(await f.run("pull"), 1);
  assert.deepEqual(out.err, [
    `cog: sessions of vm not saved: the Worker at ${f.worker.origin} has no session store; deploy this version of it with cloudflare/deploy.sh, or save its URL with cog cloud config\n`,
  ]);
  f.worker.withoutSessions = false;
  const tokenFile = path.join(
    f.home.config.home,
    ".config",
    "secrets",
    "cog",
    "cloudflare-admin-token",
  );
  writeFileSync(tokenFile, `${"cd".repeat(32)}\n`);
  out.err.length = 0;
  assert.equal(await f.run("pull"), 1);
  assert.deepEqual(out.err, [
    `cog: sessions of vm not saved: the Worker at ${f.worker.origin} refused the admin token in ${tokenFile}; run cloudflare/deploy.sh, which gives the Worker that token\n`,
  ]);
  assert.ok(!out.err.join("").includes("cd".repeat(32)));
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

test("a pull looks up the registration of each VM when its turn comes", async () => {
  const f = await fixture();
  f.addVm("a");
  const old = f.addVm("b");
  let replaced: { id: string; socket: string } | undefined;
  const listing = f.limas.lima.runScript;
  f.limas.lima.runScript = (name, ...rest) => {
    if (name === "a" && replaced === undefined) {
      f.home.state.disable("lima:b", "test");
      replaced = f.home.register("b");
      f.limas.sockets.set("b", replaced.socket);
    }
    return listing(name, ...rest);
  };
  assert.equal(await f.run("pull"), 0);
  assert.ok(replaced);
  assert.ok(f.worker.objects.has(objectKey(replaced.id, claudeFile)));
  assert.ok(f.worker.objects.has(manifestKey(replaced.id)));
  assert.ok(!f.worker.objects.has(objectKey(old.id, claudeFile)));
  assert.ok(!f.worker.objects.has(manifestKey(old.id)));

  f.limas.sockets.set("b", "/replaced-again.sock");
  const out = captureOutput();
  assert.equal(await f.run("pull", "b"), 1);
  assert.deepEqual(out.err, [
    "cog: sessions of b not saved: the VM is not registered with the gateway\n",
  ]);
});

function lockDeps(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    config: f.home.config,
    state: f.home.stateDirectory,
    lima: f.limas.lima,
    instance: () => null,
    store: () => connectStore(f.home.config),
    lockTimeout: 250,
  };
}

test("a pull waits for the lock and then fails", async () => {
  const f = await fixture();
  f.addVm("vm");
  const directory = sessionsDirectory(f.home.stateDirectory);
  mkdirSync(directory, { recursive: true });
  const holder = new Database(path.join(directory, "lock.sqlite"));
  holder.run("BEGIN EXCLUSIVE");
  try {
    const started = Date.now();
    await assert.rejects(pull(lockDeps(f), null), {
      message: "another cog sessions command is running",
    });
    assert.ok(Date.now() - started >= 250);
  } finally {
    holder.run("ROLLBACK");
    holder.close();
  }
  await pull(lockDeps(f), null);
});

test("the lock of a process killed with SIGKILL is free", async () => {
  const f = await fixture();
  f.addVm("vm");
  const directory = sessionsDirectory(f.home.stateDirectory);
  mkdirSync(directory, { recursive: true });
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { Database } = require("bun:sqlite");
       globalThis.lock = new Database(process.argv[1]);
       globalThis.lock.run("BEGIN EXCLUSIVE");
       console.log("held");
       setInterval(() => globalThis.lock.inTransaction, 1000);`,
      path.join(directory, "lock.sqlite"),
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "inherit" },
  );
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  const reader = child.stdout.getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value).trim(), "held");
  await assert.rejects(pull(lockDeps(f), null), {
    message: "another cog sessions command is running",
  });
  child.kill("SIGKILL");
  await child.exited;
  await pull(lockDeps(f), null);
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
});

test("fetch decrypts every object into a private tree and fetches only what changed", async () => {
  const f = await fixture();
  const { id, guest } = f.addVm("vm");
  await f.run("pull");
  const target = path.join(scratch("cog-fetch-"), "out");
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

test("an object that the list names and a GET cannot find is a plain 404", async () => {
  const f = await fixture();
  const { id } = f.addVm("vm");
  await f.run("pull");
  f.worker.gone.add(objectKey(id, claudeFile));
  await assert.rejects(f.run("fetch", scratch("cog-fetch-")), {
    message: "Cloudflare session store request failed with HTTP 404",
  });
});

test("fetch pages through the whole list", async () => {
  const f = await fixture();
  const { id } = f.addVm("vm");
  f.worker.pageSize = 1;
  await f.run("pull");
  const target = scratch("cog-fetch-");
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
  const target = scratch("cog-fetch-");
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
    const target = scratch("cog-fetch-");
    await assert.rejects(f.run("fetch", target), {
      message: "the store listed a key that is not valid",
    });
    f.worker.objects.delete(key);
  }
  const outside = scratch("cog-outside-");
  const target = scratch("cog-fetch-");
  symlinkSync(outside, path.join(target, "lima"));
  await assert.rejects(f.run("fetch", target), /is not a directory/);
  assert.deepEqual(existsSync(path.join(outside, id)), false);
});

test("fetch leaves out an object whose directory is another object's file, fetches the rest and then fails", async () => {
  const f = await fixture();
  const { id, guest } = f.addVm("vm");
  const file = ".claude/projects/p/a.jsonl";
  guest.files.set(file, text(line1));
  guest.files.set(`${file}/b.jsonl`, text(line2));
  assert.equal(await f.run("pull"), 0);
  const parent = scratch("cog-fetch-");
  const target = path.join(parent, "out");
  const blocked = `lima/${id}/${file}/b.jsonl.age`;
  const message = `1 object(s) were not fetched; the first is ${blocked}: ${path.join(realpathSync(parent), "out", "lima", id, file)} is not a directory`;
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(f.run("fetch", target), { message });
  }
  const tree = path.join(target, "lima", id);
  assert.equal(readFileSync(path.join(tree, file), "utf8"), line1);
  assert.equal(
    readFileSync(path.join(tree, claudeFile), "utf8"),
    line1 + line2,
  );
  assert.ok(existsSync(path.join(tree, codexFile)));
  assert.ok(existsSync(path.join(tree, "sessions.json")));
  const index = readFileSync(path.join(target, ".cog-fetch.json"), "utf8");
  assert.ok(index.includes(`lima/${id}/${file}.age`));
  assert.ok(!index.includes(blocked));
});

test("fetch leaves out a file whose name is a directory it already made, and one whose name is too long", async () => {
  const f = await fixture();
  const { id, guest } = f.addVm("vm");
  const file = ".claude/projects/p/a.jsonl";
  guest.files.set(`${file}/b.jsonl`, text(line2));
  assert.equal(await f.run("pull"), 0);
  const parent = scratch("cog-fetch-");
  const target = path.join(parent, "out");
  await f.run("fetch", target);

  guest.files.delete(`${file}/b.jsonl`);
  guest.files.set(file, text(line1));
  const long = `.claude/projects/p/${"a".repeat(251)}.jsonl`;
  guest.files.set(long, text(line1));
  assert.equal(await f.run("pull"), 0);
  const tree = path.join(realpathSync(target), "lima", id);
  await assert.rejects(f.run("fetch", target), {
    message: `2 object(s) were not fetched; the first is lima/${id}/${file}.age: cannot write ${path.join(tree, file)}`,
  });
  assert.ok(statSync(path.join(tree, file)).isDirectory());
  assert.equal(
    readFileSync(path.join(tree, claudeFile), "utf8"),
    line1 + line2,
  );
  const index = readFileSync(path.join(target, ".cog-fetch.json"), "utf8");
  assert.ok(!index.includes(`lima/${id}/${file}.age`));
  assert.ok(!index.includes(long));
});

test("fetch stops at a write that the disk refuses, with nothing fetched or left behind", async () => {
  const f = await fixture();
  f.addVm("vm");
  await f.run("pull");
  const target = scratch("cog-fetch-");
  const refuse = spyOn(fs, "renameSync").mockImplementation(() => {
    throw Object.assign(new Error("no space left on device"), {
      code: "ENOSPC",
    });
  });
  onTestFinished(() => {
    refuse.mockRestore();
  });
  await assert.rejects(f.run("fetch", target), { message: /^cannot write / });
  refuse.mockRestore();
  assert.equal(existsSync(path.join(target, ".cog-fetch.json")), false);
  const left = readdirSync(target, { recursive: true }).filter((entry) =>
    path.basename(String(entry)).startsWith(".cog-"),
  );
  assert.deepEqual(left, []);
});

test("fetch makes a new directory 700, keeps an existing 700 one, refuses one open to others, and refuses an option", async () => {
  const f = await fixture();
  f.addVm("vm");
  await f.run("pull");
  const parent = scratch("cog-fetch-");
  const fresh = path.join(parent, "a", "b");
  await f.run("fetch", fresh);
  assert.equal(statSync(fresh).mode & 0o777, 0o700);

  const private700 = scratch("cog-fetch-");
  chmodSync(private700, 0o700);
  await f.run("fetch", private700);
  assert.equal(statSync(private700).mode & 0o777, 0o700);

  const open755 = scratch("cog-fetch-");
  chmodSync(open755, 0o755);
  await assert.rejects(f.run("fetch", open755), {
    message: `${open755} is open to other users; make it mode 700 or name a new directory`,
  });
  assert.equal(statSync(open755).mode & 0o777, 0o755);
  assert.deepEqual(readdirSync(open755), []);

  for (const argument of ["--help", "-x"]) {
    const stray = path.resolve(argument);
    onTestFinished(() => {
      rmSync(stray, { recursive: true, force: true });
    });
    await assert.rejects(f.run("fetch", argument), {
      message: "usage: cog sessions fetch DIR",
    });
    assert.equal(existsSync(stray), false);
  }
});

test("fetch needs the identity, and a wrong one fails without a plaintext", async () => {
  const f = await fixture();
  f.addVm("vm");
  await f.run("pull");
  const target = scratch("cog-fetch-");
  f.keychain.item = await generateIdentity();
  await assert.rejects(f.run("fetch", target), {
    message:
      /^cannot decrypt an object with the keychain identity: lima\/.+\.age$/,
  });
  f.keychain.item = new Secret("not an identity");
  await assert.rejects(f.run("fetch", target), {
    message:
      "the keychain item is not an age identity; run cog sessions key import",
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

function removal(
  f: Awaited<ReturnType<typeof fixture>>,
  socket: string,
  options: SessionsOptions = f.options,
) {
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
    herdr: () => null,
  };
  return {
    calls,
    run: async (...args: string[]) => {
      await remove(args, context as never, sessionHooks(f.context, options));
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

test("a pull stops starting transcripts of a VM once its budget is spent, saves one at least, and the next pull goes on", async () => {
  const f = await fixture();
  const { id } = f.addVm("vm");
  const spent = { ...f.options, vmBudget: 0 };
  const out = captureOutput();
  assert.equal(await sessionsCommand(["pull"], f.context, spent), 1);
  assert.deepEqual(out.err, [
    "cog: sessions of vm not saved: 1 transcript(s) are left for the next pull\n",
  ]);
  assert.ok(f.worker.objects.has(objectKey(id, claudeFile)));
  assert.ok(!f.worker.objects.has(objectKey(id, codexFile)));
  assert.ok(f.worker.objects.has(manifestKey(id)));
  assert.equal(f.statusOf().vms.vm?.ok, false);
  assert.equal(f.statusOf().lastSuccess, null);

  assert.equal(await sessionsCommand(["pull"], f.context, spent), 0);
  assert.ok(f.worker.objects.has(objectKey(id, codexFile)));
  assert.equal(f.statusOf().vms.vm?.ok, true);
  assert.notEqual(f.statusOf().lastSuccess, null);
});

test("rm keeps a VM whose transcripts are not all saved within the budget, and finishes at the next try", async () => {
  const f = await fixture();
  f.addVm("vm");
  const rm = removal(f, "/s", { ...f.options, vmBudget: 0 });
  await assert.rejects(rm.run("vm"), {
    message:
      "cannot save the sessions of vm: 1 transcript(s) are left for the next pull; --discard-sessions deletes it without saving them",
  });
  assert.deepEqual(rm.calls, []);
  await rm.run("vm");
  assert.deepEqual(rm.calls, ["remove vm"]);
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

test("list shows the VMs and then fails when the status of the archive is damaged", async () => {
  const f = await fixture();
  f.addVm("vm");
  await f.run("pull");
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
  const status = statusFile(sessionsDirectory(f.home.stateDirectory));
  writeFileSync(status, "{");
  await assert.rejects(list([], context, sessionHooks(f.context, f.options)), {
    message: `${status} is damaged; remove it`,
  });
  assert.deepEqual(listed, ["list"]);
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
