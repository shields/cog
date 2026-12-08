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
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished, test } from "bun:test";
import { Secret } from "../gateway/secret.ts";
import {
  decrypt,
  encrypt,
  generateIdentity,
  parseIdentity,
  recipientFile,
  recipientOf,
  validRecipient,
} from "./age.ts";
import { sessionsCommand } from "./commands/sessions.ts";
import { macKeychain } from "./keychain.ts";
import { validObjectKey, validObjectPrefix } from "./session-store.ts";
import {
  captureOutput,
  fakeKeychain,
  fakeLima,
  setupHome,
} from "./sessions.fixture.ts";
import {
  completeLines,
  mergeSessions,
  objectKey,
  parseListing,
  repositoryFromOrigin,
  repositoryOf,
  transcriptPath,
  type ManifestSession,
} from "./sessions.ts";

test.each([
  ["https://github.com/Owner/repo.git", "github.com/Owner/repo"],
  ["https://GitHub.com/owner/repo", "github.com/owner/repo"],
  [
    "https://x-access-token:SECRET@github.com/owner/repo.git",
    "github.com/owner/repo",
  ],
  ["https://user@github.com:8443/owner/repo/", "github.com/owner/repo"],
  ["git@github.com:owner/repo.git", "github.com/owner/repo"],
  ["git@GitHub.com:owner/repo", "github.com/owner/repo"],
  ["github.com:owner/repo.git", "github.com/owner/repo"],
  ["ssh://git@github.com/owner/repo.git", "github.com/owner/repo"],
  ["ssh://git@github.com:22/owner/repo", "github.com/owner/repo"],
  ["  https://github.com/o/r.git\n", "github.com/o/r"],
  ["https://github.com/owner", null],
  ["https://github.com/a/b/c", null],
  ["https://github.com/../r", null],
  ["/local/path/repo.git", null],
  ["file:///srv/git/repo.git", null],
  ["not a url", null],
  ["", null],
] as const)("the origin %j is %j", (origin, expected) => {
  assert.equal(repositoryFromOrigin(origin), expected);
});

test("a long run of slashes inside an origin takes linear time", () => {
  const slashes = "/".repeat(100_000);
  assert.equal(repositoryFromOrigin(`https://github.com/o${slashes}x`), null);
  assert.equal(repositoryFromOrigin(`git@github.com:o${slashes}x`), null);
  assert.equal(
    repositoryFromOrigin(`https://github.com/o/r${slashes}`),
    "github.com/o/r",
  );
});

test("an origin with a token never appears in what is stored", () => {
  const result = repositoryOf(
    "https://x-access-token:SECRET@github.com/owner/repo.git",
    "/home/u/src/github.com/other/place",
  );
  assert.deepEqual(result, {
    repository: "github.com/owner/repo",
    source: "origin",
  });
  assert.equal(JSON.stringify(result).includes("SECRET"), false);
});

test.each([
  ["/home/u/src/github.com/owner/repo", "github.com/owner/repo"],
  ["/home/u/src/github.com/owner/repo/sub/dir", "github.com/owner/repo"],
  ["/home/u/src/github.com/owner/repo/.worktrees/wt1", "github.com/owner/repo"],
  ["src/github.com/owner/repo", "github.com/owner/repo"],
] as const)("the path %s names %s when there is no origin", (cwd, expected) => {
  assert.deepEqual(repositoryOf(null, cwd), {
    repository: expected,
    source: "path",
  });
});

test.each([
  [null, null],
  [null, "/home/u/scratch"],
  ["garbage", "/home/u/src/gitlab.com/o/r"],
  [null, "/home/u/src/github.com/owner"],
] as const)("origin %j and path %j name no repository", (origin, cwd) => {
  assert.deepEqual(repositoryOf(origin, cwd), {
    repository: null,
    source: null,
  });
});

test("an unparseable origin falls back to the path", () => {
  assert.deepEqual(repositoryOf("garbage", "/h/src/github.com/o/r/x"), {
    repository: "github.com/o/r",
    source: "path",
  });
});

test("only the part up to the last newline is kept", () => {
  const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
  const text = (data: Uint8Array): string => new TextDecoder().decode(data);
  assert.equal(text(completeLines(bytes("a\nb\nc"))), "a\nb\n");
  assert.equal(text(completeLines(bytes("a\nb\n"))), "a\nb\n");
  assert.equal(text(completeLines(bytes("abc"))), "");
  assert.equal(text(completeLines(bytes(""))), "");
  assert.equal(text(completeLines(bytes("\n"))), "\n");
});

test("sessions merge with the stored ones, and a vanished one stays", () => {
  const entry = (
    cwd: string | null,
    repository: string | null,
    source: ManifestSession["source"],
  ): ManifestSession => ({ agent: "claude", cwd, repository, source });
  const merged = mergeSessions(
    {
      gone: entry("/a", "github.com/o/gone", "path"),
      both: entry("/b", "github.com/o/old", "origin"),
      partial: entry("/c", "github.com/o/c", "origin"),
    },
    {
      both: entry("/b2", "github.com/o/new", "path"),
      partial: entry(null, null, null),
      fresh: entry("/d", null, null),
    },
  );
  assert.deepEqual(merged, {
    gone: entry("/a", "github.com/o/gone", "path"),
    both: entry("/b2", "github.com/o/new", "path"),
    partial: entry("/c", "github.com/o/c", "origin"),
    fresh: entry("/d", null, null),
  });
});

test.each(["constructor", "toString", "valueOf", "hasOwnProperty"])(
  "a session id that names an Object.prototype member is a new session: %s",
  (id) => {
    const found: ManifestSession = {
      agent: "claude",
      cwd: "/c",
      repository: null,
      source: null,
    };
    const merged = mergeSessions({}, { [id]: found });
    assert.deepEqual(Object.entries(merged), [[id, found]]);
  },
);

test("the guest listing is checked before it is used", () => {
  const good = parseListing(
    [
      '{"type":"file","path":".claude/projects/d/s.jsonl","size":3}',
      '{"type":"session","agent":"codex","id":"abc","cwd":null,"origin":"x"}',
      "",
    ].join("\n"),
  );
  assert.deepEqual(good.files, [
    { path: ".claude/projects/d/s.jsonl", size: 3 },
  ]);
  assert.deepEqual(good.sessions, [
    { agent: "codex", id: "abc", cwd: null, origin: "x" },
  ]);
  for (const bad of [
    "not json",
    "[]",
    '{"type":"other"}',
    '{"type":"file","path":1,"size":3}',
    '{"type":"file","path":"p","size":-1}',
    '{"type":"file","path":"p","size":1.5}',
    '{"type":"session","agent":"x","id":"a","cwd":null,"origin":null}',
    '{"type":"session","agent":"claude","id":"__proto__","cwd":null,"origin":null}',
    '{"type":"session","agent":"claude","id":"a b","cwd":null,"origin":null}',
    '{"type":"session","agent":"claude","id":"a","cwd":3,"origin":null}',
  ]) {
    assert.throws(() => parseListing(bad), {
      message: "the guest listing of transcripts is not valid",
    });
  }
});

test.each([
  ".claude/projects/-home-u-src-github-com-o-r/s.jsonl",
  ".claude/projects/-h/s/subagents/agent-a.jsonl",
  ".codex/sessions/2026/12/rollout-2026-12-07T10-00-00-abc.jsonl",
  ".codex/sessions/2026/12/rollout-x.jsonl.zst",
  ".claude/projects/..d/s.jsonl",
])("%s is archivable", (file) => {
  assert.equal(transcriptPath(file), true);
});

test.each([
  ".claude/projects/d/a b.jsonl",
  ".claude/projects/d/a'b.jsonl",
  ".claude/projects/dé/s.jsonl",
])("%j is skipped", (file) => {
  assert.equal(transcriptPath(file), false);
});

test.each([
  "/etc/passwd",
  ".ssh/id_rsa",
  ".claude/projects/../../.ssh/x.jsonl",
  ".claude/projects/d/./s.jsonl",
  ".claude/projects/d//s.jsonl",
  ".claude/projects/d/s.txt",
  ".claude/projects/d/s.jsonl\n",
])("%j is refused", (file) => {
  assert.throws(() => {
    transcriptPath(file);
  }, /not archivable/);
});

const uuid = "12345678-1234-4234-8234-123456789abc";

test.each([
  [`lima/${uuid}/.claude/projects/-h/s.jsonl.age`, true],
  [`cloudflare/${uuid}/sessions.json.age`, true],
  [`lima/${uuid}/a/b/c.age`, true],
  [`lima/${uuid}/a@b+c=d,e.age`, true],
  [`lima/${uuid}/../x.age`, false],
  [`lima/${uuid}/a/../x.age`, false],
  [`lima/${uuid}/a/%2e%2e/x.age`, false],
  [`lima/${uuid}/a//x.age`, false],
  [`lima/${uuid}/./x.age`, false],
  [`lima/${uuid}/x.jsonl`, false],
  [`lima/${uuid}/.age`, false],
  [`lima/${uuid}/x y.age`, false],
  [`lima/${uuid}/x\\y.age`, false],
  [`/lima/${uuid}/x.age`, false],
  ["lima/not-a-uuid/x.age", false],
  [`other/${uuid}/x.age`, false],
  [`lima/${uuid}/${"a".repeat(1100)}.age`, false],
] as const)("object key %j is valid: %s", (key, valid) => {
  assert.equal(validObjectKey(key), valid);
});

test("prefixes follow the key alphabet", () => {
  assert.equal(validObjectPrefix(`lima/${uuid}/`), true);
  assert.equal(validObjectPrefix(""), true);
  assert.equal(validObjectPrefix("lima/../x"), false);
  assert.equal(validObjectPrefix("lima/a b"), false);
});

test.each([
  ["lima/", true],
  ["", true],
  ["/", false],
  ["lima", true],
  ["a//b", false],
  ["/lima", false],
  ["lima//", false],
] as const)("prefix %j is valid: %s", (prefix, valid) => {
  assert.equal(validObjectPrefix(prefix), valid);
});

test("an object key is the instance, the path and .age", () => {
  assert.equal(
    objectKey(uuid, ".claude/projects/d/s.jsonl"),
    `lima/${uuid}/.claude/projects/d/s.jsonl.age`,
  );
});

test("age encryption round-trips and the identity is checked", async () => {
  const identity = await generateIdentity();
  const recipient = await recipientOf(identity);
  assert.equal(validRecipient(`${recipient}\n`), recipient);
  assert.throws(() => validRecipient("age1xyz"), /not an age recipient/);
  const parsed = await parseIdentity(`  ${identity.reveal()}\n`);
  assert.equal(parsed.reveal(), identity.reveal());
  const wrong = "AGE-SECRET-KEY-1" + "Q".repeat(58);
  await assert.rejects(parseIdentity(wrong), {
    message: "not an age identity (AGE-SECRET-KEY-1...)",
  });
  const sealed = await encrypt(
    new TextEncoder().encode("secret text"),
    recipient,
  );
  assert.equal(new TextDecoder().decode(sealed).includes("secret text"), false);
  assert.equal(
    new TextDecoder().decode(await decrypt(sealed, identity)),
    "secret text",
  );
  const other = await generateIdentity();
  await assert.rejects(decrypt(sealed, other), {
    message: "cannot decrypt an object with the keychain identity",
  });
});

function keyContext(typed?: string) {
  const home = setupHome("https://127.0.0.1:1");
  let config = home.config;
  if (typed !== undefined) {
    const promptFile = path.join(home.config.home, "typed");
    writeFileSync(promptFile, typed);
    config = { ...config, promptInput: promptFile };
  }
  const context = {
    config,
    env: home.env,
    lima: fakeLima().lima as never,
    gateway: () => ({ state: home.state }),
  };
  return { home, context, config };
}

test("key new makes an identity, keeps it in the keychain and prints only the recipient", async () => {
  const { context, config } = keyContext();
  const keychain = fakeKeychain();
  const out = captureOutput();
  assert.equal(await sessionsCommand(["key", "new"], context, { keychain }), 0);
  const identity = keychain.item?.reveal() ?? "";
  assert.match(identity, /^AGE-SECRET-KEY-1/);
  const recipient = readFileSync(recipientFile(config), "utf8").trim();
  assert.equal(recipient, await recipientOf(new Secret(identity)));
  assert.equal(statSync(recipientFile(config)).mode & 0o777, 0o600);
  const text = [...out.out, ...out.err].join("");
  assert.ok(text.includes(recipient));
  assert.ok(!text.includes(identity));
  assert.match(
    text,
    /security find-generic-password -s dev\.msrl\.cog\.sessions -a age-identity -w \| pbcopy/,
  );
  await assert.rejects(sessionsCommand(["key", "new"], context, { keychain }), {
    message: /already has a key/,
  });
});

test("key new refuses when the keychain has an item, and leaves no recipient", async () => {
  const { context, config } = keyContext();
  const keychain = fakeKeychain();
  keychain.item = await generateIdentity();
  await assert.rejects(sessionsCommand(["key", "new"], context, { keychain }), {
    message: /keychain already holds/,
  });
  assert.throws(() => readFileSync(recipientFile(config)));
});

test("key new writes the recipient only once the keychain holds the identity", async () => {
  const { context, config } = keyContext();
  let recipientDuringStore: boolean | undefined;
  const keychain = {
    load: () => Promise.resolve(null),
    store: () => {
      recipientDuringStore = existsSync(recipientFile(config));
      return Promise.reject(new Error("denied"));
    },
  };
  await assert.rejects(sessionsCommand(["key", "new"], context, { keychain }), {
    message: "denied",
  });
  assert.equal(recipientDuringStore, false);
  assert.throws(() => readFileSync(recipientFile(config)));
});

test("key import reads the identity without echo, replaces the item and derives the recipient", async () => {
  const identity = await generateIdentity();
  const { context, config } = keyContext(`${identity.reveal()}\n`);
  const keychain = fakeKeychain();
  keychain.item = await generateIdentity();
  writeFileSync(recipientFile(config), "age1stale\n");
  const out = captureOutput();
  await sessionsCommand(["key", "import", "--replace"], context, { keychain });
  assert.equal(keychain.item.reveal(), identity.reveal());
  const recipient = await recipientOf(identity);
  assert.equal(readFileSync(recipientFile(config), "utf8").trim(), recipient);
  assert.ok(![...out.out, ...out.err].join("").includes(identity.reveal()));
});

test("key import replaces a different key only with --replace", async () => {
  const identity = await generateIdentity();
  const other = await generateIdentity();
  const otherRecipient = await recipientOf(other);
  for (const where of ["keychain", "recipient"] as const) {
    const { context, config } = keyContext(`${identity.reveal()}\n`);
    const keychain = fakeKeychain();
    if (where === "keychain") {
      keychain.item = other;
    } else {
      writeFileSync(recipientFile(config), `${otherRecipient}\n`);
    }
    await assert.rejects(
      sessionsCommand(["key", "import"], context, { keychain }),
      { message: /different key.*key import --replace/ },
    );
    assert.equal(
      keychain.item?.reveal(),
      where === "keychain" ? other.reveal() : undefined,
    );
    assert.equal(
      existsSync(recipientFile(config)) &&
        readFileSync(recipientFile(config), "utf8").trim(),
      where === "keychain" ? false : otherRecipient,
    );
  }
  const { context, config } = keyContext(`${identity.reveal()}\n`);
  const keychain = fakeKeychain();
  keychain.item = identity;
  writeFileSync(recipientFile(config), `${await recipientOf(identity)}\n`);
  await sessionsCommand(["key", "import"], context, { keychain });
  await assert.rejects(
    sessionsCommand(["key", "import", "--force"], context, { keychain }),
    { message: /^usage:/ },
  );
});

test("key import refuses text that is not an identity without echoing it", async () => {
  const { context } = keyContext("AGE-SECRET-KEY-1-not-an-identity\n");
  const keychain = fakeKeychain();
  await assert.rejects(
    sessionsCommand(["key", "import"], context, { keychain }),
    (error: Error) =>
      error.message === "not an age identity (AGE-SECRET-KEY-1...)" &&
      !error.message.includes("not-an"),
  );
  assert.equal(keychain.item, null);
});

test("key show prints the recipient, and an invalid file is an error", async () => {
  const { context, config } = keyContext();
  await assert.rejects(sessionsCommand(["key", "show"], context), {
    message: /not configured/,
  });
  const recipient = await recipientOf(await generateIdentity());
  writeFileSync(recipientFile(config), `${recipient}\n`);
  const out = captureOutput();
  await sessionsCommand(["key", "show"], context);
  assert.deepEqual(out.out, [`${recipient}\n`]);
  writeFileSync(recipientFile(config), "age1junk\n");
  await assert.rejects(sessionsCommand(["key", "show"], context), {
    message: /not an age recipient/,
  });
});

test("an item that is not an age identity is no key: import replaces it and new refuses", async () => {
  const identity = await generateIdentity();
  const imported = keyContext(`${identity.reveal()}\n`);
  const junk = fakeKeychain();
  junk.item = new Secret("not an identity");
  await sessionsCommand(["key", "import"], imported.context, {
    keychain: junk,
  });
  assert.equal(junk.item.reveal(), identity.reveal());
  assert.equal(
    readFileSync(recipientFile(imported.config), "utf8").trim(),
    await recipientOf(identity),
  );

  const made = keyContext();
  const held = fakeKeychain();
  held.item = new Secret("not an identity");
  await assert.rejects(
    sessionsCommand(["key", "new"], made.context, { keychain: held }),
    { message: /keychain already holds/ },
  );
  assert.equal(held.item.reveal(), "not an identity");
  assert.equal(existsSync(recipientFile(made.config)), false);
});

function stubSecurity(): { program: string; directory: string } {
  const directory = mkdtempSync(path.join(os.tmpdir(), "cog-security-"));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const program = path.join(directory, "security");
  writeFileSync(
    program,
    `#!/bin/bash
here=$(dirname "$0")
printf '%s\\n' "$*" >>"$here/argv"
case $1 in
find-generic-password)
  [ ! -e "$here/fail-find" ] || exit 51
  [ -e "$here/item" ] || exit 44
  cat "$here/item"
  ;;
-i)
  read -r verb flag1 flag2 service flag3 account flag4 value
  [ ! -e "$here/fail-add" ] || exit 161
  printf '%s %s\\n' "$service" "$account" >"$here/added"
  [ -e "$here/no-store" ] || printf '%s\\n' "$value" >"$here/item"
  ;;
*)
  exit 2
  ;;
esac
`,
    { mode: 0o755 },
  );
  return { program, directory };
}

test("the keychain answers null for no item and stores an identity through standard input", async () => {
  const { program, directory } = stubSecurity();
  const keychain = macKeychain(program);
  assert.equal(await keychain.load(), null);
  const identity = await generateIdentity();
  await keychain.store(identity);
  assert.equal((await keychain.load())?.reveal(), identity.reveal());
  assert.equal(
    readFileSync(path.join(directory, "added"), "utf8"),
    "dev.msrl.cog.sessions age-identity\n",
  );
  const argv = readFileSync(path.join(directory, "argv"), "utf8");
  assert.ok(!argv.includes(identity.reveal()));
  assert.match(
    argv,
    /^find-generic-password -s dev\.msrl\.cog\.sessions -a age-identity -w$/m,
  );
  assert.match(argv, /^-i$/m);
});

test("the keychain loads an item that is not an identity as it is stored", async () => {
  const { program, directory } = stubSecurity();
  writeFileSync(path.join(directory, "item"), "something else\n");
  assert.equal((await macKeychain(program).load())?.reveal(), "something else");
});

test.each([
  ["exits 0 and keeps the old item", "no-store"],
  ["fails as on macOS 27", "fail-add"],
] as const)(
  "a keychain store that %s is an error that does not show the identity",
  async (_name, control) => {
    const { program, directory } = stubSecurity();
    const older = await generateIdentity();
    writeFileSync(path.join(directory, "item"), `${older.reveal()}\n`);
    writeFileSync(path.join(directory, control), "");
    const identity = await generateIdentity();
    await assert.rejects(
      macKeychain(program).store(identity),
      (error: Error) =>
        error.message === "cannot store the age identity in the keychain",
    );
    assert.equal(
      readFileSync(path.join(directory, "item"), "utf8").trim(),
      older.reveal(),
    );
  },
);

test("a failing keychain lookup is an error and not a missing item", async () => {
  const { program, directory } = stubSecurity();
  writeFileSync(path.join(directory, "fail-find"), "");
  await assert.rejects(macKeychain(program).load(), {
    message: "cannot read the age identity from the keychain",
  });
});

test("unknown commands name the usage", async () => {
  const { context } = keyContext();
  for (const args of [[], ["key"], ["key", "x"], ["status", "x"], ["nope"]]) {
    await assert.rejects(sessionsCommand(args, context), /usage: cog sessions/);
  }
});
