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
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnSyncReturns,
} from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { onTestFinished, test } from "bun:test";
import YAML from "yaml";
import { Control, controlOptions, locations } from "../gateway/control.ts";
import { compareCodeUnits, grantProfiles } from "../gateway/policy.ts";
import { proxyUrl } from "../gateway/proxy.ts";
import { Secret } from "../gateway/secret.ts";
import { macInstance, State } from "../gateway/state.ts";
import { toBytes, writeSecretFile } from "./secrets.ts";

const main = path.join(import.meta.dirname, "main.ts");

async function daemonHealthy(
  control: Control,
  service: ChildProcess,
): Promise<boolean> {
  for (let attempt = 0; attempt < 600; attempt++) {
    try {
      await control.health();
      return true;
    } catch {
      if (service.exitCode !== null || service.signalCode !== null) {
        return false;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }
  }
  return false;
}

test("CLI grants and edits apply live and disabled VM logs stay addressable by ID", async () => {
  const root = mkdtempSync("/tmp/cog-");
  const secrets = path.join(root, "secrets");
  mkdirSync(secrets);
  const repository = "shields/dotfiles";
  writeFileSync(
    path.join(secrets, `${Buffer.from(repository).toString("base64url")}.json`),
    JSON.stringify({
      client_id: "Iv-test",
      repository,
      access_token: "ghu_test",
      access_expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: "ghr_test",
      refresh_expires_at: Math.floor(Date.now() / 1000) + 86_400,
      web_url: "https://github.com",
      api_url: "https://api.github.com",
    }),
  );
  const poolToken = "sk-ant-oat01-cli-test-token";
  mkdirSync(path.join(secrets, "claude-pool"), { mode: 0o700 });
  const accountFile = path.join(secrets, "claude-pool", "work");
  writeFileSync(accountFile, `${poolToken}\n`);
  chmodSync(accountFile, 0o644);
  const environment = { ...process.env, COG_ROOT: root };
  const bundle = path.join(root, "main.mjs");
  const build = spawnSync(
    process.execPath,
    ["build", main, "--target=bun", "--outfile", bundle],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(build.status, 0, build.stderr);
  const service = spawn(process.execPath, [bundle, "gateway", "serve"], {
    env: environment,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let serviceError = "";
  service.stderr.on("data", (chunk: Buffer) => {
    serviceError += chunk.toString();
  });
  const call = (args: string[], extra: NodeJS.ProcessEnv = {}): string => {
    const result = spawnSync(process.execPath, [bundle, ...args], {
      env: { ...environment, ...extra },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const control = new Control(locations(environment), {
    ...controlOptions(environment),
    actor: "tester",
  });
  try {
    assert.equal(await daemonHealthy(control, service), true, serviceError);
    assert.equal(
      serviceError.split(
        "cog: Claude pool unavailable: account work is accessible to group or other\n",
      ).length - 1,
      1,
      serviceError,
    );
    assert.ok(!serviceError.includes(poolToken));
    assert.equal(call(["gateway", "health"]), "ready\n");
    assert.equal(
      statSync(path.join(root, "state", "admin.sock")).mode & 0o077,
      0,
    );
    const attempt = (
      args: string[],
      extra: NodeJS.ProcessEnv = {},
    ): SpawnSyncReturns<string> =>
      spawnSync(process.execPath, [bundle, ...args], {
        env: { ...environment, ...extra },
        encoding: "utf8",
        timeout: 30_000,
      });
    const unusable = attempt(["account", "status"]);
    assert.equal(unusable.status, 1);
    assert.equal(unusable.stdout, "");
    assert.equal(
      unusable.stderr,
      "cog: the Claude pool is not usable: account work is accessible to group or other\n",
    );
    assert.equal(attempt(["account", "list"]).status, 1);
    chmodSync(accountFile, 0o600);
    assert.equal(call(["account", "list"]), "claude work\n");
    const typed = path.join(root, "typed");
    writeFileSync(typed, "sk-ant-oat01-cli-test-added\n");
    const added = attempt(["account", "add", "claude", "bravo"], {
      COG_PROMPT_INPUT: typed,
    });
    assert.equal(added.status, 0, added.stderr);
    assert.match(added.stdout, /the token for bravo is saved in .*2 account/);
    assert.ok(!added.stdout.includes("cli-test"));
    assert.equal(call(["account", "list"]), "claude bravo\nclaude work\n");
    const lines = call(["account", "status"]).trim().split("\n");
    assert.deepEqual(
      lines,
      ["bravo", "work"].map(
        (name) => `claude ${name}; not held; no rate-limit reading`,
      ),
    );
    const again = attempt(["account", "add", "claude", "bravo"], {
      COG_PROMPT_INPUT: typed,
    });
    assert.equal(again.status, 1);
    assert.match(again.stderr, /run cog account rm claude bravo first/);
    assert.match(
      call(["account", "rename", "claude", "work", "main"]),
      /account work is renamed to main in .*2 account/,
    );
    assert.equal(call(["account", "list"]), "claude bravo\nclaude main\n");
    assert.deepEqual(
      call(["account", "status"]).trim().split("\n"),
      ["bravo", "main"].map(
        (name) => `claude ${name}; not held; no rate-limit reading`,
      ),
    );
    assert.match(
      call(["account", "rm", "claude", "bravo"]),
      /account bravo is removed/,
    );
    assert.equal(call(["account", "list"]), "claude main\n");
    const refused = attempt(["pool", "list"]);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /^usage: cog base /);
    const instance = await control.register("lima:trial");
    assert.match(instance.id, /^[0-9a-f-]{36}$/);
    assert.match(instance.socket, /\/state\/sock\/github-[0-9a-f-]{36}\.sock$/);
    assert.equal(
      await control.grant("lima:trial", repository, grantProfiles.cog),
      1,
    );
    control.close();
    assert.match(call(["show", "trial"]), /revision: 1/);
    const initial = YAML.parse(call(["show", "trial"])) as {
      vm: string;
      repositories: Record<string, { pushCogBranches: boolean }>;
    };
    assert.equal(initial.vm, "lima:trial");
    assert.equal(initial.repositories[repository]?.pushCogBranches, true);
    const editor = path.join(root, "editor");
    writeFileSync(
      editor,
      '#!/bin/sh\nset -eu\nsed \'s/pushCogBranches: true/pushCogBranches: false/\' "$1" > "$1.tmp"\nmv "$1.tmp" "$1"\n',
    );
    chmodSync(editor, 0o700);
    assert.match(
      call(["edit", "trial"], { EDITOR: editor, VISUAL: editor }),
      /revision 2/,
    );
    const edited = YAML.parse(call(["show", "trial"])) as {
      repositories: Record<string, { pushCogBranches: boolean }>;
    };
    assert.equal(edited.repositories[repository]?.pushCogBranches, false);
    assert.match(call(["revoke", "trial", repository]), /revision 3/);
    assert.deepEqual(
      (YAML.parse(call(["show", "trial"])) as { repositories: object })
        .repositories,
      {},
    );
    assert.equal(call(["disable", "trial"]), "");
    const state = new State(path.join(root, "state"));
    try {
      for (let index = 0; index < 101; index++) {
        state.logDecision({
          id: `request-${String(index)}`,
          instanceId: instance.id,
          repository,
          operation: "git.read",
          refs: [],
          allowed: true,
          reason: "granted",
          revision: 2,
          method: "GET",
          target: "/",
        });
      }
    } finally {
      state.close();
    }
    assert.equal(call(["logs", instance.id]).trim().split("\n").length, 105);
    const history = call(["logs", instance.id, "--all"])
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            kind: string;
            vm: string;
            method?: string;
            path?: string;
          },
      );
    assert.equal(history.length, 106);
    assert.ok(history.every((entry) => entry.vm === "lima:trial"));
    assert.equal(history.filter((entry) => entry.kind === "policy").length, 5);
    assert.ok(
      history
        .filter((entry) => entry.kind === "request")
        .every((entry) => entry.method === "GET" && entry.path === "/"),
    );
  } finally {
    control.close();
    if (service.exitCode === null && service.signalCode === null) {
      const exited = once(service, "exit");
      service.kill("SIGTERM");
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

interface Sandbox {
  root: string;
  ghCalls: string;
  run: (args: string[], extra?: NodeJS.ProcessEnv) => SpawnSyncReturns<string>;
}

// gh records its arguments and fails, so reaching GitHub authorization shows
// up as a call.
function sandbox(): Sandbox {
  const root = mkdtempSync("/tmp/cog-");
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const bin = path.join(root, "bin");
  const ghCalls = path.join(root, "gh-calls");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "gh"),
    `#!/bin/sh\necho "$*" >> ${ghCalls}\nexit 1\n`,
    { mode: 0o700 },
  );
  const state = new State(path.join(root, "state"));
  try {
    state.register(
      "lima:trial",
      path.join(root, "state", "sock", "github-aa-11.sock"),
      "tester",
    );
  } finally {
    state.close();
  }
  return {
    root,
    ghCalls,
    run: (args, extra = {}) =>
      spawnSync(process.execPath, [main, ...args], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          COG_ROOT: root,
          ...extra,
        },
        encoding: "utf8",
        timeout: 30_000,
      }),
  };
}

test("grant copies the user code before opening the verification URL on first authorization", async () => {
  const { root } = sandbox();
  const bin = path.join(root, "bin");
  for (const [command, script] of Object.entries({
    limactl: '[ "$*" = "--log-level error list -q" ] && echo trial',
    gh: "echo 4242",
    pbcopy: '[ "$#" -eq 0 ] && /bin/cat >> "$COG_ROOT/prompt"',
    open: 'printf "\\n%s\\n" "$@" >> "$COG_ROOT/prompt"',
  })) {
    writeFileSync(path.join(bin, command), `#!/bin/sh\n${script}\n`, {
      mode: 0o700,
    });
  }
  const validPrompt = {
    user_code: "USER-CODE",
    verification_uri: "https://example.test/login/device",
  };
  let prompt = validPrompt;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/login/device/code":
          return Response.json({
            device_code: "device-code",
            ...prompt,
            interval: 0,
            expires_in: 900,
          });
        case "/login/oauth/access_token":
          return Response.json({
            access_token: "ghu_test",
            expires_in: 3600,
            refresh_token: "ghr_test",
            refresh_token_expires_in: 86_400,
          });
        case "/repos/owner/repo":
          return Response.json({ id: 4242, full_name: "owner/repo" });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  onTestFinished(() => server.stop(true));
  const runGrant = () =>
    Bun.spawn([process.execPath, main, "grant", "trial", "owner/repo"], {
      env: {
        HOME: root,
        PATH: bin,
        COG_ROOT: root,
        COG_GITHUB_WEB_URL: server.url.origin,
        COG_GITHUB_API_URL: server.url.origin,
      },
      stderr: "pipe",
    });
  const promptLog = path.join(root, "prompt");
  for (const invalid of [
    { ...validPrompt, user_code: "" },
    { ...validPrompt, verification_uri: "https://" },
  ]) {
    prompt = invalid;
    const child = runGrant();
    assert.equal(await child.exited, 1);
    assert.match(
      await new Response(child.stderr).text(),
      /invalid device authorization response/,
    );
    assert.equal(existsSync(promptLog), false);
  }
  prompt = validPrompt;
  for (let attempt = 0; attempt < 2; attempt++) {
    const child = runGrant();
    assert.equal(
      await child.exited,
      0,
      await new Response(child.stderr).text(),
    );
    assert.equal(
      readFileSync(promptLog, "utf8"),
      `USER-CODE\n${validPrompt.verification_uri}\n`,
    );
  }
});

function repositoriesEditor(root: string): string {
  const editor = path.join(root, "editor");
  writeFileSync(
    editor,
    '#!/bin/sh\nset -eu\nsed "/^repositories:/,\\$d" "$1" > "$1.tmp"\nprintf "repositories: %s\\n" "$REPOSITORIES" >> "$1.tmp"\nmv "$1.tmp" "$1"\n',
    { mode: 0o700 },
  );
  return editor;
}

test("edit rejects an invalid policy before it authorizes anything", () => {
  const { root, ghCalls, run } = sandbox();
  const editor = repositoriesEditor(root);
  const valid = "{read: true, pushCogBranches: false}";
  for (const [repositories, message] of [
    [
      "{shields/new: {read: true, pushCogBranches: maybe}}",
      "invalid grant for shields/new",
    ],
    [
      `{shields/new: ${valid}, Shields/New: ${valid}}`,
      "duplicate repository Shields/New",
    ],
    [`{"not a repository": ${valid}}`, "repository must be OWNER/REPO"],
    ["null", "repositories must be a mapping"],
    ["5", "repositories must be a mapping"],
    ["[]", "repositories must be a mapping"],
  ] as const) {
    const result = run(["edit", "trial"], {
      EDITOR: editor,
      VISUAL: editor,
      REPOSITORIES: repositories,
    });
    assert.equal(result.status, 1, result.stdout);
    assert.equal(result.stderr, `cog: ${message}\n`);
  }
  assert.equal(existsSync(ghCalls), false);
});

test("edit keeps the grants when repositories is a set, an ordered map, or a timestamp", () => {
  const { root, ghCalls, run } = sandbox();
  const read = { read: true, pushCogBranches: false };
  const seeded = new State(path.join(root, "state"));
  try {
    seeded.update("lima:trial", 0, { "shields/dotfiles": read }, "tester");
  } finally {
    seeded.close();
  }
  const editor = repositoriesEditor(root);
  for (const repositories of [
    "!!set {shields/dotfiles}",
    "!!omap [{shields/dotfiles: {read: true, pushCogBranches: false}}]",
    "!!timestamp 2001-12-14",
  ]) {
    const result = run(["edit", "trial"], {
      EDITOR: editor,
      VISUAL: editor,
      REPOSITORIES: repositories,
    });
    assert.equal(result.status, 1, result.stdout);
    assert.equal(result.stderr, "cog: repositories must be a mapping\n");
  }
  const state = new State(path.join(root, "state"));
  try {
    const instance = state.byName("lima:trial");
    assert.ok(instance);
    assert.equal(instance.revision, 1);
    assert.deepEqual(state.grants(instance.id), { "shields/dotfiles": read });
  } finally {
    state.close();
  }
  assert.equal(existsSync(ghCalls), false);
});

test("edit authorizes a repository it adds", () => {
  const { root, ghCalls, run } = sandbox();
  const editor = repositoriesEditor(root);
  const result = run(["edit", "trial"], {
    EDITOR: editor,
    VISUAL: editor,
    REPOSITORIES: "{shields/new: {read: true, pushCogBranches: false}}",
  });
  assert.equal(result.status, 1, result.stdout);
  assert.equal(
    result.stderr,
    "cog: gh cannot read shields/new; check the repository and your Mac gh login\n",
  );
  assert.equal(
    readFileSync(ghCalls, "utf8"),
    "api repos/shields/new --jq .id\n",
  );
});

test("edit leaves the policy alone when the editor fails, and removes its file", () => {
  const { root, run } = sandbox();
  const editor = path.join(root, "failing-editor");
  writeFileSync(editor, '#!/bin/sh\nprintf %s "$1" > "$0.file"\nexit 3\n', {
    mode: 0o700,
  });
  const result = run(["edit", "trial"], { EDITOR: editor, VISUAL: editor });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "cog: editor failed; policy is unchanged\n");
  const file = readFileSync(`${editor}.file`, "utf8");
  assert.match(file, /\/cog-edit-[^/]+\/policy\.yaml$/);
  assert.equal(existsSync(path.dirname(file)), false);
});

test("the gateway verbs take bare names and refuse the other spelling", () => {
  const { run } = sandbox();
  for (const args of [
    ["show", "lima:trial"],
    ["edit", "lima:trial"],
    ["revoke", "lima:trial", "shields/dotfiles"],
    ["disable", "lima:trial"],
  ]) {
    const result = run(args);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stderr, "cog: invalid VM name: lima:trial\n");
  }
});

test("a VM that is not registered is reported by its gateway name", () => {
  const { run } = sandbox();
  for (const args of [
    ["show", "other"],
    ["revoke", "other", "shields/dotfiles"],
  ]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "cog: lima:other is not a registered VM\n");
  }
  const logs = run(["logs", "other"]);
  assert.equal(logs.status, 1);
  assert.equal(logs.stderr, "cog: other is not a known VM\n");
});

test("revoke names a grant that is not there", () => {
  const { run } = sandbox();
  const result = run(["revoke", "trial", "shields/dotfiles"]);
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr,
    "cog: shields/dotfiles is not granted to lima:trial\n",
  );
});

test("usage errors name the command and exit 1", () => {
  const { run } = sandbox();
  for (const [args, usage] of [
    [["show"], "usage: cog show NAME"],
    [["show", "a", "b"], "usage: cog show NAME"],
    [["edit"], "usage: cog edit NAME"],
    [["revoke", "a"], "usage: cog revoke NAME OWNER/REPO"],
    [["logs"], "usage: cog logs NAME|VM-ID [--follow|--all]"],
    [["logs", "a", "--tail"], "usage: cog logs NAME|VM-ID [--follow|--all]"],
    [["authorize"], "usage: cog authorize OWNER/REPO"],
    [["gateway"], "usage: cog gateway serve|health"],
    [["disable"], "usage: cog disable NAME"],
    [["disable", "a", "b"], "usage: cog disable NAME"],
    [["gateway", "serve", "x"], "usage: cog gateway serve"],
    [["gateway", "health", "x"], "usage: cog gateway health"],
    [["gateway", "disable", "a"], "usage: cog gateway serve|health"],
    [["gateway", "init"], "usage: cog gateway serve|health"],
  ] as const) {
    const result = run([...args]);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stderr, `cog: ${usage}\n`);
    assert.equal(result.stdout, "");
  }
});

test("no command, or an unknown one, prints the usage to stderr and exits 2", () => {
  const { run } = sandbox();
  for (const args of [
    [],
    ["frobnicate"],
    ["register"],
    ["ca-path"],
    ["github"],
  ]) {
    const result = run(args);
    assert.equal(result.status, 2, args.join(" "));
    assert.equal(result.stdout, "");
    assert.match(
      result.stderr,
      /^usage: cog base \[--dotfiles DIR\] \[MODULE\.\.\.\]\n/,
    );
  }
});

test("the moved executable ignores dotenv and Bun preloads in the current directory", () => {
  const { root } = sandbox();
  const binary = path.join(root, "cog-built");
  const build = spawnSync(
    process.execPath,
    [
      "compile",
      "--no-script",
      main,
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--outfile",
      binary,
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(build.status, 0, build.stderr);
  const cwd = path.join(root, "checkout");
  mkdirSync(cwd);
  const installed = path.join(root, "cog-installed");
  renameSync(binary, installed);
  writeFileSync(
    path.join(cwd, ".env"),
    "COG_GITHUB_WEB_URL=https://untrusted.example.invalid\n",
  );
  writeFileSync(path.join(cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  writeFileSync(path.join(cwd, "preload.ts"), "process.exit(89);\n");
  const limactl = path.join(root, "limactl");
  writeFileSync(
    limactl,
    '#!/bin/sh\n[ "$*" = list ] || exit 90\nprintf "%s\\n" "${COG_GITHUB_WEB_URL:-clean}"\n',
    { mode: 0o700 },
  );
  chmodSync(limactl, 0o700);
  const result = spawnSync(installed, ["list"], {
    cwd,
    env: { HOME: root, PATH: root },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "clean\n");
  assert.equal(result.stderr, "");
  const alias = spawnSync(installed, ["ls"], {
    cwd,
    env: { HOME: root, PATH: root },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(alias.status, 0, alias.stderr);
  assert.equal(alias.stdout, "clean\n");
  assert.equal(alias.stderr, "");
}, 60_000);

test("help prints the usage to stdout and exits 0", () => {
  const { run } = sandbox();
  for (const word of ["help", "-h", "--help"]) {
    const result = run([word]);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /^usage: cog base /);
    assert.match(result.stdout, /cog gateway serve\|health\n/);
    assert.match(
      result.stdout,
      /cog account add claude\|codex NAME \| rm claude\|codex NAME \| rename claude\|codex OLD NEW \| list \| status/,
    );
    assert.match(result.stdout, /cog-base/);
  }
  const renamed = run(["help"], { COG_BASE: "other-base" });
  assert.match(renamed.stdout, /build other-base from/);
});

test("HOME is required, even by help", () => {
  const { root } = sandbox();
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name !== "HOME"),
  );
  const result = spawnSync(process.execPath, [main, "help"], {
    env: { ...environment, COG_ROOT: root },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "cog: HOME is not set\n");
});

test("an invalid COG_BASE is refused before anything runs", () => {
  const { run } = sandbox();
  const result = run(["help"], { COG_BASE: "not a name" });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "cog: invalid VM name: not a name\n");
});

test("lifecycle verbs reject invalid arguments before using a VM", () => {
  const { run } = sandbox();
  for (const [args, message] of [
    [
      ["base", "dev", "--dotfiles", "/unused"],
      "option --dotfiles must come before the modules",
    ],
    [["new", "invalid name"], "invalid VM name: invalid name"],
    [["grant"], "usage: cog grant NAME [OWNER/REPO ...] [--profile read|cog]"],
    [
      ["account"],
      "usage: cog account add claude|codex NAME | rm claude|codex NAME | rename claude|codex OLD NEW | list | status",
    ],
    [["account", "add", "claude", "Bad"], /^cog: the account name must be/],
    [
      ["account", "add", "work"],
      'unknown provider "work"; claude and codex are the providers',
    ],
    [["rm"], "usage: cog rm NAME [--discard-sessions]"],
    [["list", "x"], "usage: cog list"],
    [["ls", "x"], "usage: cog list"],
  ] as const) {
    const result = run([...args]);
    assert.equal(result.status, 1, args.join(" "));
    if (typeof message === "string") {
      assert.equal(result.stderr, `cog: ${message}\n`);
    } else {
      assert.match(result.stderr, message);
    }
  }
});

test("help creates no state, and a command that needs the gateway creates it privately under any umask", () => {
  const { root } = sandbox();
  const fresh = path.join(root, "fresh");
  const run = (args: string[]): SpawnSyncReturns<string> =>
    spawnSync(
      "/bin/sh",
      ["-c", 'umask 000; exec "$@"', "sh", process.execPath, main, ...args],
      {
        env: { ...process.env, COG_ROOT: fresh },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
  assert.equal(run(["help"]).status, 0);
  assert.equal(existsSync(fresh), false);
  assert.equal(run(["show", "nobody"]).status, 1);
  const state = path.join(fresh, "state");
  assert.equal(statSync(state).mode & 0o777, 0o700);
  const files = readdirSync(state);
  assert.ok(files.includes("state.sqlite"));
  for (const file of files) {
    assert.equal(statSync(path.join(state, file)).mode & 0o077, 0, file);
  }
  assert.equal(existsSync(path.join(fresh, "secrets")), false);
});

test("serve closes the listeners it opened and exits when it cannot open one for a registered VM", () => {
  const { root, run } = sandbox();
  const state = new State(path.join(root, "state"));
  const sockets = path.join(root, "state", "sock");
  const blocked = path.join(sockets, "github-bb-22.sock");
  try {
    // The gateway opens the listeners in the order of the VMs' names, so the
    // listener for lima:trial is already open when this one fails.
    state.register("lima:vanished", blocked, "tester");
  } finally {
    state.close();
  }
  mkdirSync(blocked, { recursive: true });
  const result = run(["gateway", "serve"]);
  assert.deepEqual(
    { status: result.status, signal: result.signal },
    { status: 1, signal: null },
    result.stderr,
  );
  assert.match(result.stderr, /^cog: [^\n]*github-bb-22\.sock[^\n]*\n$/);
  assert.equal(existsSync(path.join(sockets, "github-aa-11.sock")), false);
}, 60_000);

test("gateway serve reads the Fireworks key file under the daemon's HOME", async () => {
  const root = mkdtempSync("/tmp/cog-");
  mkdirSync(path.join(root, "home", ".config", "secrets"), { recursive: true });
  const marker = "fw-made-up-one";
  writeFileSync(
    path.join(root, "home", ".config", "secrets", "FIREWORKS_API_KEY"),
    `${marker} ${marker}\n`,
  );
  const environment = {
    ...process.env,
    COG_ROOT: path.join(root, "cog"),
    HOME: path.join(root, "home"),
  };
  const service = spawn(process.execPath, [main, "gateway", "serve"], {
    env: environment,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let serviceError = "";
  const seen = Promise.withResolvers<undefined>();
  const reasonSeen = seen.promise;
  service.stderr.on("data", (chunk: Buffer) => {
    serviceError += chunk.toString();
    if (serviceError.includes("holds more than one word")) {
      seen.resolve(undefined);
    }
  });
  const control = new Control(locations(environment), {
    ...controlOptions(environment),
    actor: "tester",
  });
  try {
    assert.equal(await daemonHealthy(control, service), true, serviceError);
    const instance = await control.register("lima:trial");
    const reply = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const request = https.request({
          socketPath: instance.socket,
          servername: "api.fireworks.ai",
          rejectUnauthorized: false,
          method: "GET",
          path: "/inference/v1/models",
          agent: false,
          headers: { host: "api.fireworks.ai", authorization: "Bearer cog" },
        });
        request.once("error", reject);
        request.once("response", (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
          incoming.once("end", () => {
            resolve({
              status: incoming.statusCode ?? 0,
              body: Buffer.concat(chunks).toString(),
            });
          });
        });
        request.end();
      },
    );
    assert.equal(reply.status, 503);
    assert.ok(!reply.body.includes(marker));
    await reasonSeen;
    assert.ok(serviceError.includes("FIREWORKS_API_KEY"), serviceError);
    assert.ok(!serviceError.includes(marker), serviceError);
  } finally {
    control.close();
    if (service.exitCode === null && service.signalCode === null) {
      const exited = once(service, "exit");
      service.kill("SIGTERM");
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("gateway serve disables older registrations, clears stale sockets and removes its own", async () => {
  const root = mkdtempSync("/tmp/cog-");
  const environment = {
    ...process.env,
    COG_ROOT: root,
    HOME: path.join(root, "home"),
  };
  const sockets = path.join(root, "state", "sock");
  const seeded = new State(path.join(root, "state"));
  let oldId: string;
  let freshId: string;
  try {
    oldId = seeded.register(
      "lima:old",
      path.join(root, "lima", "old", "sock", "github-aa-11.sock"),
      "tester",
    ).id;
    freshId = seeded.register(
      "lima:fresh",
      path.join(sockets, "github-bb-22.sock"),
      "tester",
    ).id;
  } finally {
    seeded.close();
  }
  mkdirSync(sockets, { recursive: true });
  writeFileSync(path.join(sockets, "github-cc-33.sock"), "");
  writeFileSync(path.join(sockets, "notes.txt"), "");
  const service = spawn(process.execPath, [main, "gateway", "serve"], {
    env: environment,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let serviceError = "";
  service.stderr.on("data", (chunk: Buffer) => {
    serviceError += chunk.toString();
  });
  const control = new Control(locations(environment), {
    ...controlOptions(environment),
    actor: "tester",
  });
  const health = (socket: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const request = https.request({
        socketPath: socket,
        servername: "api.github.com",
        rejectUnauthorized: false,
        method: "GET",
        path: "/__cog__/health",
        agent: false,
        headers: { host: "api.github.com" },
      });
      request.once("error", reject);
      request.once("response", (incoming) => {
        incoming.resume();
        resolve(incoming.statusCode ?? 0);
      });
      request.end();
    });
  try {
    assert.equal(await daemonHealthy(control, service), true, serviceError);
    assert.equal(
      serviceError,
      `cog: old (${oldId}) was registered by an older cog; its gateway access is disabled; run cog rm old and make it again with cog new\n`,
    );
    assert.equal(control.state.byId(oldId)?.disabled, true);
    assert.equal(control.state.byId(freshId)?.disabled, false);
    assert.deepEqual(readdirSync(sockets).toSorted(compareCodeUnits), [
      "github-bb-22.sock",
      "notes.txt",
    ]);
    const fresh = control.state.byId(freshId);
    assert.ok(fresh);
    assert.equal(statSync(fresh.socket).isSocket(), true);
    assert.equal(await health(fresh.socket), 200);

    await control.disable("lima:fresh");
    assert.equal(existsSync(fresh.socket), false);

    const second = await control.register("lima:second");
    assert.equal(statSync(second.socket).isSocket(), true);
    const exited = once(service, "exit");
    service.kill("SIGTERM");
    await exited;
    assert.equal(existsSync(second.socket), false);
    assert.equal(existsSync(path.join(root, "state", "admin.sock")), false);
    assert.deepEqual(readdirSync(sockets), ["notes.txt"]);
  } finally {
    control.close();
    if (service.exitCode === null && service.signalCode === null) {
      const exited = once(service, "exit");
      service.kill("SIGTERM");
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("gateway serve disables a Mac registration outside the socket directory and says to run cog proxy enable", async () => {
  const root = mkdtempSync("/tmp/cog-");
  const environment = {
    ...process.env,
    COG_ROOT: root,
    HOME: path.join(root, "home"),
  };
  const seeded = new State(path.join(root, "state"));
  let macId: string;
  try {
    macId = seeded.register(
      macInstance,
      path.join(root, "elsewhere", "sock", "github-aa-11.sock"),
      "tester",
    ).id;
  } finally {
    seeded.close();
  }
  const service = spawn(process.execPath, [main, "gateway", "serve"], {
    env: environment,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let serviceError = "";
  service.stderr.on("data", (chunk: Buffer) => {
    serviceError += chunk.toString();
  });
  const control = new Control(locations(environment), {
    ...controlOptions(environment),
    actor: "tester",
  });
  try {
    assert.equal(await daemonHealthy(control, service), true, serviceError);
    assert.equal(
      serviceError,
      `cog: the Mac's proxy registration (${macId}) was made outside this state directory; its gateway access is disabled; run cog proxy enable\n`,
    );
    assert.equal(control.state.byId(macId)?.disabled, true);
  } finally {
    control.close();
    if (service.exitCode === null && service.signalCode === null) {
      const exited = once(service, "exit");
      service.kill("SIGTERM");
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("gateway serve starts the Mac's proxy from the URL file, on the port that COG_PROXY_PORT names", async () => {
  const root = mkdtempSync("/tmp/cog-");
  const probe = net.createServer();
  await new Promise<void>((resolve) => {
    probe.listen({ host: "::1", port: 0, ipv6Only: true }, resolve);
  });
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => {
    probe.close(() => {
      resolve();
    });
  });
  const environment = {
    ...process.env,
    COG_ROOT: root,
    HOME: path.join(root, "home"),
    COG_PROXY_PORT: String(port),
  };
  const service = spawn(process.execPath, [main, "gateway", "serve"], {
    env: environment,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let serviceError = "";
  service.stderr.on("data", (chunk: Buffer) => {
    serviceError += chunk.toString();
  });
  const control = new Control(locations(environment), {
    ...controlOptions(environment),
    actor: "tester",
  });
  try {
    assert.equal(await daemonHealthy(control, service), true, serviceError);
    assert.deepEqual(await control.proxy(), { state: "off", reason: null });
    writeSecretFile(
      control.location.proxy,
      toBytes(`${proxyUrl(new Secret("k".repeat(43)), port)}\n`),
    );
    await control.register("mac");
    assert.deepEqual(await control.proxy(), {
      state: "listening",
      reason: null,
    });
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = net.connect({ host: "::1", port });
      let text = "";
      socket.on("data", (chunk: Buffer) => {
        text += chunk.toString("latin1");
      });
      socket.once("error", reject);
      socket.once("close", () => {
        resolve(text);
      });
      socket.write(
        "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com\r\n\r\n",
      );
    });
    assert.match(answer, /^HTTP\/1\.1 407 /u);
    assert.equal(serviceError, "");
  } finally {
    control.close();
    if (service.exitCode === null && service.signalCode === null) {
      const exited = once(service, "exit");
      service.kill("SIGTERM");
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("a second gateway serve is refused and leaves the first daemon's sockets answering", async () => {
  const root = mkdtempSync("/tmp/cog-");
  const environment = {
    ...process.env,
    COG_ROOT: root,
    HOME: path.join(root, "home"),
  };
  const service = spawn(process.execPath, [main, "gateway", "serve"], {
    env: environment,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let serviceError = "";
  service.stderr.on("data", (chunk: Buffer) => {
    serviceError += chunk.toString();
  });
  const control = new Control(locations(environment), {
    ...controlOptions(environment),
    actor: "tester",
  });
  try {
    assert.equal(await daemonHealthy(control, service), true, serviceError);
    const vm = await control.register("lima:first");
    // No registration owns this file, so a serve that reached
    // removeStaleSockets would delete it.
    const stray = path.join(path.dirname(vm.socket), "github-ff-99.sock");
    writeFileSync(stray, "");
    const second = spawnSync(process.execPath, [main, "gateway", "serve"], {
      env: environment,
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.deepEqual(
      { status: second.status, signal: second.signal },
      { status: 1, signal: null },
      second.stderr,
    );
    assert.equal(
      second.stderr,
      `cog: a gateway is already running: ${path.join(root, "state", "admin.sock")} accepts connections\n`,
    );
    assert.equal(service.exitCode, null);
    assert.equal(existsSync(stray), true);
    await control.health();
    assert.equal(statSync(vm.socket).isSocket(), true);
    const status = await new Promise<number>((resolve, reject) => {
      const request = https.request({
        socketPath: vm.socket,
        servername: "api.github.com",
        rejectUnauthorized: false,
        method: "GET",
        path: "/__cog__/health",
        agent: false,
        headers: { host: "api.github.com" },
      });
      request.once("error", reject);
      request.once("response", (incoming) => {
        incoming.resume();
        resolve(incoming.statusCode ?? 0);
      });
      request.end();
    });
    assert.equal(status, 200);
  } finally {
    control.close();
    if (service.exitCode === null && service.signalCode === null) {
      const exited = once(service, "exit");
      service.kill("SIGTERM");
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

// A daemon that was killed leaves its socket file behind.
function leaveDeadSocket(file: string): void {
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      'import net from "node:net";net.createServer().listen(process.argv[1],()=>{process.kill(process.pid,"SIGKILL")})',
      file,
    ],
    { timeout: 20_000 },
  );
  assert.equal(result.signal, "SIGKILL");
  assert.equal(existsSync(file), true);
}

test("gateway serve starts over an admin socket file that nothing listens on", async () => {
  const root = mkdtempSync("/tmp/cog-");
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const environment = {
    ...process.env,
    COG_ROOT: root,
    HOME: path.join(root, "home"),
  };
  const leftover = path.join(root, "state", "admin.sock");
  mkdirSync(path.dirname(leftover), { recursive: true });
  leaveDeadSocket(leftover);
  const service = spawn(process.execPath, [main, "gateway", "serve"], {
    env: environment,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let serviceError = "";
  service.stderr.on("data", (chunk: Buffer) => {
    serviceError += chunk.toString();
  });
  const control = new Control(locations(environment), {
    ...controlOptions(environment),
    actor: "tester",
  });
  try {
    assert.equal(await daemonHealthy(control, service), true, serviceError);
  } finally {
    control.close();
    if (service.exitCode === null && service.signalCode === null) {
      const exited = once(service, "exit");
      service.kill("SIGTERM");
      await exited;
    }
  }
}, 60_000);

test("gateway serve that is signalled while it issues the certificates ends cleanly and leaves no lock", async () => {
  const root = mkdtempSync("/tmp/cog-");
  const shims = path.join(root, "shims");
  mkdirSync(shims);
  const marker = path.join(root, "issuing");
  const real = spawnSync("sh", ["-c", "command -v openssl"], {
    encoding: "utf8",
  }).stdout.trim();
  writeFileSync(
    path.join(shims, "openssl"),
    `#!/bin/sh\nif [ ! -e "${marker}" ]; then : >"${marker}"; sleep 1; fi\nexec "${real}" "$@"\n`,
    { mode: 0o700 },
  );
  const secrets = path.join(root, "secrets");
  const service = spawn(process.execPath, [main, "gateway", "serve"], {
    env: {
      ...process.env,
      COG_ROOT: root,
      HOME: path.join(root, "home"),
      PATH: `${shims}:${process.env.PATH ?? ""}`,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let serviceError = "";
  service.stderr.on("data", (chunk: Buffer) => {
    serviceError += chunk.toString();
  });
  try {
    for (let attempt = 0; attempt < 600 && !existsSync(marker); attempt++) {
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }
    assert.ok(existsSync(marker), serviceError);
    assert.ok(existsSync(path.join(secrets, ".lock")), serviceError);
    const exited = once(service, "exit");
    service.kill("SIGTERM");
    await exited;
    assert.deepEqual(
      { status: service.exitCode, signal: service.signalCode },
      { status: 0, signal: null },
      serviceError,
    );
    assert.deepEqual(
      readdirSync(secrets).filter((name) => name.startsWith(".")),
      [],
    );
  } finally {
    if (service.exitCode === null && service.signalCode === null) {
      const exited = once(service, "exit");
      service.kill("SIGKILL");
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
