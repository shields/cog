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
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished, test } from "bun:test";
import { CogError, CommandFailed } from "./errors.ts";
import { createLima, findLimactl } from "./lima.ts";
import { signals } from "./proc.ts";
import { captureOutput } from "./sessions.fixture.ts";

interface Stub {
  limactl: string;
  calls: () => string[][];
  stdin: () => string;
}

// The stub records each call's arguments, one per line with a blank line
// between calls, and what it read from standard input. STUB_OUT is what it
// prints, STUB_ERR what it prints on standard error and STUB_STATUS the status
// it exits with.
function stub(): Stub {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cog-lima-"));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const limactl = path.join(dir, "limactl");
  writeFileSync(
    limactl,
    `#!/bin/sh
for arg in "$@"; do printf '%s\\n' "$arg" >> "${dir}/calls"; done
printf '\\n' >> "${dir}/calls"
cat >> "${dir}/stdin"
[ -z "\${STUB_OUT:-}" ] || printf '%s\\n\\n' "$STUB_OUT"
[ -z "\${STUB_ERR:-}" ] || printf '%s\\n' "$STUB_ERR" >&2
exit "\${STUB_STATUS:-0}"
`,
  );
  chmodSync(limactl, 0o755);
  const read = (name: string): string => {
    try {
      return readFileSync(path.join(dir, name), "utf8");
    } catch {
      return "";
    }
  };
  return {
    limactl,
    calls: () =>
      read("calls")
        .split("\n\n")
        .filter((call) => call !== "")
        .map((call) => call.split("\n")),
    stdin: () => read("stdin"),
  };
}

test("each method calls limactl with the expected arguments", async () => {
  const { limactl, calls } = stub();
  const lima = createLima(limactl);
  await lima.list();
  await lima.unprotect("b");
  await lima.remove("b");
  await lima.create("b", ["--cpus", "4"], "/s/dev.yaml");
  await lima.create("b", [], "/s/dev.yaml");
  await lima.clone("b", "t1", ["--memory", "8"]);
  await lima.edit("t1", ".x = 1");
  await lima.boot("t1");
  await lima.stop("b");
  await lima.setShell("b", "/usr/bin/zsh");
  await lima.protect("b");
  await lima.shell("t1", ["sudo", "x"]);
  await lima.shell("t1", ["./provision.sh", "dev"], { workdir: "/g" });
  assert.deepEqual(calls(), [
    ["list"],
    ["unprotect", "b"],
    ["delete", "--tty=false", "--force", "b"],
    ["start", "--tty=false", "--name=b", "--cpus", "4", "/s/dev.yaml"],
    ["start", "--tty=false", "--name=b", "/s/dev.yaml"],
    ["clone", "--tty=false", "--memory", "8", "b", "t1"],
    ["edit", "--tty=false", "--set", ".x = 1", "t1"],
    ["start", "--tty=false", "t1"],
    ["stop", "--tty=false", "b"],
    ["edit", "--tty=false", "b", "--shell", "/usr/bin/zsh"],
    ["protect", "b"],
    ["shell", "t1", "sudo", "x"],
    ["shell", "--workdir", "/g", "t1", "./provision.sh", "dev"],
  ]);
});

test.each([0, 1] as const)(
  "a signal during clone ends it as Interrupted with limactl's status %i",
  async (status) => {
    const { limactl } = stub();
    const lima = createLima(limactl);
    process.env.STUB_STATUS = String(status);
    signals.install();
    onTestFinished(() => {
      signals.uninstall();
      delete process.env.STUB_STATUS;
    });
    const cloning = lima.clone("b", "t1", []);
    process.emit("SIGTERM", "SIGTERM");
    await assert.rejects(cloning, { status: 143, childStatus: status });
  },
);

test("the queries pass the formats and return the output without trailing newlines", async () => {
  const { limactl, calls } = stub();
  const lima = createLima(limactl);
  process.env.STUB_OUT = "true";
  onTestFinished(() => {
    delete process.env.STUB_OUT;
  });
  assert.equal(await lima.isProtected("b"), true);
  process.env.STUB_OUT = "false";
  assert.equal(await lima.isProtected("b"), false);
  process.env.STUB_OUT = "0";
  assert.equal(await lima.mountCount("b"), "0");
  process.env.STUB_OUT = "/l/t1/ssh.config";
  assert.equal(await lima.sshConfigFile("t1"), "/l/t1/ssh.config");
  assert.deepEqual(calls(), [
    ["list", "--format", "{{.Protected}}", "b"],
    ["list", "--format", "{{.Protected}}", "b"],
    ["list", "--format", "{{len .Config.Mounts}}", "b"],
    ["list", "--format", "{{.SSHConfigFile}}", "t1"],
  ]);
});

test.each(["", "ssh.config", "/l/t1/ssh.config\n/l/t2/ssh.config"])(
  "sshConfigFile refuses %j",
  async (answer) => {
    const { limactl } = stub();
    process.env.STUB_OUT = answer;
    onTestFinished(() => {
      delete process.env.STUB_OUT;
    });
    await assert.rejects(
      createLima(limactl).sshConfigFile("t1"),
      (error: unknown) =>
        error instanceof CogError &&
        error.message === "limactl names no ssh configuration for t1",
    );
  },
);

test("exists looks for the name among all instances", async () => {
  const { limactl, calls } = stub();
  const lima = createLima(limactl);
  process.env.STUB_OUT = "t10\nt1";
  onTestFinished(() => {
    delete process.env.STUB_OUT;
  });
  assert.equal(await lima.exists("t1"), true);
  assert.equal(await lima.exists("t"), false);
  process.env.STUB_OUT = "";
  assert.equal(await lima.exists("t1"), false);
  assert.deepEqual(calls(), [
    ["--log-level", "error", "list", "-q"],
    ["--log-level", "error", "list", "-q"],
    ["--log-level", "error", "list", "-q"],
  ]);
});

test("exists throws when limactl fails instead of reporting absent", async () => {
  const { limactl } = stub();
  const lima = createLima(limactl);
  process.env.STUB_STATUS = "1";
  onTestFinished(() => {
    delete process.env.STUB_STATUS;
  });
  await assert.rejects(
    lima.exists("t1"),
    (error: unknown) =>
      error instanceof CommandFailed &&
      error.status === 1 &&
      error.message.includes("limactl list"),
  );
});

test("a failing call names the subcommand and keeps the status", async () => {
  const { limactl } = stub();
  const lima = createLima(limactl);
  process.env.STUB_STATUS = "5";
  onTestFinished(() => {
    delete process.env.STUB_STATUS;
  });
  for (const [work, label] of [
    [() => lima.boot("t1"), "limactl start"],
    [() => lima.remove("t1"), "limactl delete"],
    [() => lima.shell("t1", ["x"]), "limactl shell"],
    [() => lima.isProtected("t1"), "limactl list"],
  ] as const) {
    await assert.rejects(work(), (error: unknown) => {
      assert.ok(error instanceof CommandFailed);
      assert.equal(error.status, 5);
      assert.equal(error.message, `${label} failed with status 5`);
      return true;
    });
  }
});

test("guestHome asks the guest and wants an absolute path", async () => {
  const { limactl, calls } = stub();
  const lima = createLima(limactl);
  process.env.STUB_OUT = "/home/shields.guest";
  onTestFinished(() => {
    delete process.env.STUB_OUT;
  });
  assert.equal(await lima.guestHome("t1"), "/home/shields.guest");
  assert.deepEqual(calls(), [["shell", "t1", "sh", "-c", 'printf %s "$HOME"']]);
  process.env.STUB_OUT = "home";
  await assert.rejects(
    lima.guestHome("t1"),
    (error: unknown) =>
      error instanceof CogError &&
      error.message === "cannot tell the home directory in t1",
  );
});

test("a call reads no standard input unless it is given some", async () => {
  const { limactl, stdin } = stub();
  const lima = createLima(limactl);
  await lima.shell("t1", ["x"]);
  await lima.stop("t1");
  assert.equal(stdin(), "");
  await lima.shell("t1", ["setup-secrets", "NAME"], {
    stdin: new TextEncoder().encode("secret-on-stdin\n"),
  });
  assert.equal(stdin(), "secret-on-stdin\n");
});

test("a pipe feeds a producer into limactl shell", async () => {
  const { limactl, calls, stdin } = stub();
  const lima = createLima(limactl);
  await lima.pipeInto(["/usr/bin/printf", "tree"], "t1", ["tar", "-x"], {
    producer: { label: "tar" },
  });
  assert.deepEqual(calls(), [["shell", "t1", "tar", "-x"]]);
  assert.equal(stdin(), "tree");
  assert.deepEqual(lima.shellArgv("t1", ["a"], { workdir: "/w" }), [
    limactl,
    "shell",
    "--workdir",
    "/w",
    "t1",
    "a",
  ]);
});

test("the terminal and PID survive handoff to the interactive shell", async () => {
  const { limactl } = stub();
  writeFileSync(
    limactl,
    `#!/bin/sh
set -eu
[ -t 0 ] && [ -t 1 ] && [ -t 2 ]
[ "$*" = "shell --workdir /work t1" ]
printf 'ready:%s\\n' "$$"
IFS= read -r input
[ "$input" = 'from terminal' ]
exit 17
`,
  );
  const { promise, resolve } = Promise.withResolvers<boolean>();
  let output = "";
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `import { createLima } from ${JSON.stringify(path.join(import.meta.dirname, "lima.ts"))};
    process.exitCode = await createLima(${JSON.stringify(limactl)}).enter("t1", "/work");`,
    ],
    {
      terminal: {
        data: (_terminal, bytes) => {
          output += Buffer.from(bytes).toString("utf8");
          if (/ready:\d+\r?\n/.test(output)) {
            resolve(true);
          }
        },
      },
    },
  );
  onTestFinished(() => {
    child.kill();
    child.terminal?.close();
  });
  const exitedEarly = async (): Promise<never> => {
    const status = await child.exited;
    assert.fail(`shell exited before reading: ${String(status)} (${output})`);
  };
  await Promise.race([promise, exitedEarly()]);
  assert.match(output, new RegExp(String.raw`ready:${String(child.pid)}\r?\n`));
  assert.ok(child.terminal);
  child.terminal.write("from terminal\n");
  assert.equal(await child.exited, 17, output);
});

test("findLimactl resolves through PATH once, to an absolute path", () => {
  const { limactl } = stub();
  const previous = process.env.PATH;
  process.env.PATH = path.dirname(limactl);
  try {
    assert.equal(findLimactl(), limactl);
    process.env.PATH = "/nonexistent";
    assert.throws(
      () => findLimactl(),
      (error: unknown) =>
        error instanceof CogError &&
        error.message === "limactl is not installed",
    );
  } finally {
    process.env.PATH = previous;
  }
});

test("a cleanup retry recognizes only the reverse socket belonging to the saved clone", async () => {
  const { limactl, calls } = stub();
  const original = process.env.STUB_OUT;
  try {
    process.env.STUB_OUT =
      "other\t/path with spaces/original.sock\nvm\t/another.sock";
    const lima = createLima(limactl);
    assert.equal(
      await lima.hasGatewaySocket("vm", "/path with spaces/original.sock"),
      false,
    );
    assert.equal(
      await lima.hasGatewaySocket("other", "/path with spaces/original.sock"),
      true,
    );
    const [first] = calls();
    assert.deepEqual(first?.slice(0, 4), [
      "--log-level",
      "error",
      "list",
      "--format",
    ]);
    assert.match(first[4] ?? "", /^\{\{if \.Config\}\}\{\{range /);
  } finally {
    if (original === undefined) delete process.env.STUB_OUT;
    else process.env.STUB_OUT = original;
  }
});

test("running lists the instances whose status is Running", async () => {
  const { limactl, calls } = stub();
  const lima = createLima(limactl);
  process.env.STUB_OUT = [
    '{"name":"a","status":"Running"}',
    '{"name":"b","status":"Stopped"}',
    '{"name":"c","status":"Running"}',
  ].join("\n");
  onTestFinished(() => {
    delete process.env.STUB_OUT;
  });
  assert.deepEqual(await lima.running(), ["a", "c"]);
  assert.deepEqual(calls(), [
    ["--log-level", "error", "list", "--format", "json"],
  ]);
  process.env.STUB_OUT = "not json";
  await assert.rejects(lima.running(), {
    message: "limactl list printed JSON that cog cannot read",
  });
  process.env.STUB_OUT = '{"status":"Running"}';
  await assert.rejects(lima.running(), {
    message: "limactl list printed an unexpected entry",
  });
  delete process.env.STUB_OUT;
  assert.deepEqual(await lima.running(), []);
});

test("a script goes to bash on standard input and a file is read byte for byte", async () => {
  const { limactl, calls, stdin } = stub();
  const lima = createLima(limactl);
  await lima.runScript("t1", "echo hi\n", {});
  await lima.readHomeFile("t1", ".claude/projects/d/s.jsonl", {});
  assert.deepEqual(calls(), [
    [
      "shell",
      "t1",
      "bash",
      "-c",
      'script=$(cat) && [ -n "$script" ] && exec bash -c "$script"',
    ],
    [
      "shell",
      "t1",
      "bash",
      "-c",
      'cd && { [ -e "$1" ] || exit 66; } && exec cat -- "$1"',
      "bash",
      ".claude/projects/d/s.jsonl",
    ],
  ]);
  assert.equal(stdin(), "echo hi\n");
});

test("the wrapper that runs a script from standard input fails when no script arrives", async () => {
  const { limactl, calls } = stub();
  await createLima(limactl).runScript("t1", "echo hi\n", {});
  const wrapper = calls()[0]?.at(-1) ?? "";
  const bash = async (input: string): Promise<[number, string]> => {
    const child = Bun.spawn(["bash", "-c", wrapper], {
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = await new Response(child.stdout).text();
    return [await child.exited, out];
  };
  assert.deepEqual(await bash("echo hi\n"), [0, "hi\n"]);
  assert.deepEqual(await bash(""), [1, ""]);
});

test("a guest call keeps its standard error off the terminal unless it fails, and then shows a cleaned excerpt", async () => {
  const { limactl } = stub();
  const lima = createLima(limactl);
  const shown = captureOutput();
  process.env.STUB_ERR = `\u{1B}]0;pwned\u{7}${"x".repeat(5000)}`;
  onTestFinished(() => {
    delete process.env.STUB_ERR;
    delete process.env.STUB_STATUS;
  });
  await lima.runScript("t1", "echo hi\n", {});
  await lima.readHomeFile("t1", ".claude/projects/d/s.jsonl", {});
  assert.deepEqual(shown.err, []);

  process.env.STUB_STATUS = "1";
  await assert.rejects(lima.runScript("t1", "echo hi\n", {}), CommandFailed);
  await assert.rejects(
    lima.readHomeFile("t1", ".claude/projects/d/s.jsonl", {}),
    CommandFailed,
  );
  assert.equal(shown.err.length, 2);
  for (const text of shown.err) {
    assert.equal(
      text,
      `limactl shell: ?]0;pwned?${"x".repeat(2048 - "\u{1B}]0;pwned\u{7}".length)}\n`,
    );
  }
});

test("a guest call that prints more than its limit fails with a message that quotes nothing", async () => {
  const { limactl } = stub();
  const lima = createLima(limactl);
  process.env.STUB_OUT = "secret transcript text";
  onTestFinished(() => {
    delete process.env.STUB_OUT;
  });
  await assert.rejects(lima.runScript("t1", "echo hi\n", { maxBytes: 8 }), {
    message: "limactl shell printed too much",
  });
  await assert.rejects(
    lima.readHomeFile("t1", ".claude/projects/d/s.jsonl", { maxBytes: 8 }),
    { message: "limactl shell printed too much" },
  );
  assert.equal(
    new TextDecoder().decode(
      (await lima.readHomeFile("t1", ".claude/projects/d/s.jsonl", {
        maxBytes: 1000,
      })) ?? new Uint8Array(),
    ),
    "secret transcript text\n\n",
  );
});

test("a file that is gone reads as null and shows nothing, and any other failure still throws", async () => {
  const { limactl } = stub();
  const lima = createLima(limactl);
  const shown = captureOutput();
  process.env.STUB_STATUS = "66";
  onTestFinished(() => {
    delete process.env.STUB_STATUS;
  });
  assert.equal(
    await lima.readHomeFile("t1", ".claude/projects/d/s.jsonl", {}),
    null,
  );
  assert.deepEqual(shown.err, []);
  assert.deepEqual(shown.out, []);

  process.env.STUB_STATUS = "65";
  await assert.rejects(
    lima.readHomeFile("t1", ".claude/projects/d/s.jsonl", {}),
    { status: 65 },
  );
});

test("the guest command exits 66 for a missing file and prints a present one", async () => {
  const { limactl, calls } = stub();
  await createLima(limactl).readHomeFile("t1", "a.jsonl", {});
  const script = calls()[0]?.at(-3) ?? "";
  const home = mkdtempSync(path.join(os.tmpdir(), "cog-home-"));
  onTestFinished(() => {
    rmSync(home, { recursive: true, force: true });
  });
  writeFileSync(path.join(home, "a.jsonl"), "x\n");
  const run = (file: string) =>
    Bun.spawnSync(["bash", "-c", script, "bash", file], {
      env: { HOME: home, PATH: process.env.PATH ?? "" },
    });
  assert.equal(run("missing.jsonl").exitCode, 66);
  const present = run("a.jsonl");
  assert.equal(present.exitCode, 0);
  assert.equal(present.stdout.toString(), "x\n");
});
