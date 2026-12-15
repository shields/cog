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
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished, test } from "bun:test";
import { CogError, CommandFailed } from "./errors.ts";
import { shellWord } from "./names.ts";
import {
  createHerdr,
  findHerdr,
  herdrAccepts,
  herdrMachine,
  herdrVia,
} from "./herdr.ts";

// The stub records each call's arguments, one per line with a blank line
// between calls, and what it read from standard input. It prints the file
// machines for machine ls, and the call whose subcommand is in STUB_FAIL exits
// 1.
function stub(machines: string): {
  program: string;
  calls: () => string[][];
  stdin: () => string;
} {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cog-herdr-"));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(path.join(dir, "machines"), machines);
  const program = path.join(dir, "herdr-core");
  writeFileSync(
    program,
    `#!/bin/sh
for arg in "$@"; do printf '%s\\n' "$arg" >> "${dir}/calls"; done
printf '\\n' >> "${dir}/calls"
cat >> "${dir}/stdin"
[ "\${STUB_FAIL:-}" != "$2" ] || exit 1
[ "$2" != ls ] || cat "${dir}/machines"
`,
  );
  chmodSync(program, 0o755);
  const read = (name: string): string => {
    try {
      return readFileSync(path.join(dir, name), "utf8");
    } catch {
      return "";
    }
  };
  return {
    program,
    calls: () =>
      read("calls")
        .split("\n\n")
        .filter((call) => call !== "")
        .map((call) => call.split("\n")),
    stdin: () => read("stdin"),
  };
}

const listing = JSON.stringify({
  machines: [
    { name: "lima-vm", target: "lima-vm", via: false },
    { name: "vps", target: "vps", via: false },
  ],
});

function failing(subcommand: string): void {
  process.env.STUB_FAIL = subcommand;
  onTestFinished(() => {
    delete process.env.STUB_FAIL;
  });
}

test("the machine is the Lima ssh host, reached with Lima's own ssh configuration", () => {
  assert.equal(herdrMachine("vm-1"), "lima-vm-1");
  assert.equal(
    herdrVia("/Volumes/Lima/.lima/vm-1/ssh.config", "vm-1"),
    "/usr/bin/ssh -F /Volumes/Lima/.lima/vm-1/ssh.config lima-vm-1",
  );
  const via = herdrVia("/Lima's $HOME/vm/ssh.config", "vm");
  assert.equal(
    via,
    "/usr/bin/ssh -F '/Lima'\\''s $HOME/vm/ssh.config' lima-vm",
  );
  const words = spawnSync(
    "/bin/sh",
    ["-c", String.raw`set -- ${via}; printf '%s\n' "$@"`],
    { encoding: "utf8" },
  );
  assert.equal(
    words.stdout,
    "/usr/bin/ssh\n-F\n/Lima's $HOME/vm/ssh.config\nlima-vm\n",
  );
});

test("machines lists the names that machine ls prints", async () => {
  const { program, calls } = stub(listing);
  assert.deepEqual(await createHerdr(program).machines(), ["lima-vm", "vps"]);
  assert.deepEqual(calls(), [["machine", "ls", "--json"]]);
});

test.each([
  ["not JSON", "printed JSON that cog cannot read"],
  ["{}", "printed no machine list"],
  ['{"machines":{}}', "printed no machine list"],
  ['{"machines":[{"target":"vps"}]}', "printed a machine without a name"],
  ['{"machines":[null]}', "printed a machine without a name"],
])("machines refuses a listing of %s", async (text, problem) => {
  const { program } = stub(text);
  await assert.rejects(
    createHerdr(program).machines(),
    (error: unknown) =>
      error instanceof CogError &&
      error.message === `herdr-core machine ls ${problem}`,
  );
});

test("add names the machine, its connection and the install of a newer herdr-core", async () => {
  const { program, calls, stdin } = stub(listing);
  await createHerdr(program).add("lima-vm", herdrVia("/l/vm/ssh.config", "vm"));
  assert.deepEqual(calls(), [
    [
      "machine",
      "add",
      "--via",
      "/usr/bin/ssh -F /l/vm/ssh.config lima-vm",
      "--name",
      "lima-vm",
      "--install",
    ],
  ]);
  assert.equal(stdin(), "");
});

test("remove forgets a machine that Herdr has and says whether there was one", async () => {
  const { program, calls } = stub(listing);
  const herdr = createHerdr(program);
  assert.equal(await herdr.remove("lima-vm"), true);
  assert.equal(await herdr.remove("lima-gone"), false);
  assert.deepEqual(calls(), [
    ["machine", "ls", "--json"],
    ["machine", "rm", "lima-vm"],
    ["machine", "ls", "--json"],
  ]);
});

test.each([
  ["add", (program: string) => createHerdr(program).add("lima-vm", "x")],
  ["ls", (program: string) => createHerdr(program).machines()],
  ["rm", (program: string) => createHerdr(program).remove("lima-vm")],
] as const)(
  "a failing machine %s names the subcommand",
  async (subcommand, call) => {
    const { program } = stub(listing);
    failing(subcommand);
    await assert.rejects(
      call(program),
      (error: unknown) =>
        error instanceof CommandFailed &&
        error.message ===
          `herdr-core machine ${subcommand} failed with status 1`,
    );
  },
);

test("findHerdr looks for herdr-core on the PATH it is given", () => {
  const { program } = stub(listing);
  assert.equal(
    findHerdr({ PATH: path.dirname(program) })?.command,
    "herdr-core",
  );
  assert.equal(findHerdr({ PATH: "/nonexistent" }), null);
  assert.equal(findHerdr({}), null);
});

test("findHerdr falls back to herdr-core in ~/.local/bin", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "cog-herdr-home-"));
  onTestFinished(() => {
    rmSync(home, { recursive: true, force: true });
  });
  assert.equal(findHerdr({ HOME: home, PATH: "/nonexistent" }), null);
  const bin = path.join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const installed = stub(JSON.stringify({ machines: [{ name: "home" }] }));
  symlinkSync(installed.program, path.join(bin, "herdr-core"));
  const fromHome = findHerdr({ HOME: home, PATH: "/nonexistent" });
  assert.deepEqual(await fromHome?.machines(), ["home"]);
  assert.equal(fromHome?.command, shellWord(path.join(bin, "herdr-core")));
  assert.deepEqual(await findHerdr({ HOME: home })?.machines(), ["home"]);
  const onPath = stub(JSON.stringify({ machines: [{ name: "path" }] }));
  const first = findHerdr({ HOME: home, PATH: path.dirname(onPath.program) });
  assert.deepEqual(await first?.machines(), ["path"]);
  assert.equal(first?.command, "herdr-core");
});

test("findHerdr finds herdr-core under a HOME that a PATH or a shell would split", async () => {
  const parent = mkdtempSync(path.join(os.tmpdir(), "cog-herdr-home-"));
  onTestFinished(() => {
    rmSync(parent, { recursive: true, force: true });
  });
  const bin = path.join(parent, "a:b c", ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const installed = stub(JSON.stringify({ machines: [{ name: "home" }] }));
  symlinkSync(installed.program, path.join(bin, "herdr-core"));
  // A PATH of that directory would name this one first, up to the colon.
  const decoy = stub(JSON.stringify({ machines: [{ name: "decoy" }] }));
  mkdirSync(path.join(parent, "a"));
  symlinkSync(decoy.program, path.join(parent, "a", "herdr-core"));
  const herdr = findHerdr({ HOME: path.join(parent, "a:b c"), PATH: "" });
  assert.deepEqual(await herdr?.machines(), ["home"]);
  const words = spawnSync(
    "/bin/sh",
    ["-c", String.raw`set -- ${herdr?.command ?? ""}; printf '%s\n' "$@"`],
    { encoding: "utf8" },
  );
  assert.equal(words.stdout, `${path.join(bin, "herdr-core")}\n`);
});

test.each(["missing", "not executable", "a directory"])(
  "findHerdr takes no herdr-core in ~/.local/bin that is %s",
  (kind) => {
    const home = mkdtempSync(path.join(os.tmpdir(), "cog-herdr-home-"));
    onTestFinished(() => {
      rmSync(home, { recursive: true, force: true });
    });
    const file = path.join(home, ".local", "bin", "herdr-core");
    mkdirSync(kind === "a directory" ? file : path.dirname(file), {
      recursive: true,
    });
    if (kind === "not executable") {
      writeFileSync(file, "#!/bin/sh\n", { mode: 0o644 });
    }
    assert.equal(findHerdr({ HOME: home, PATH: "" }), null);
  },
);

test("herdrAccepts takes the names that Herdr takes", () => {
  for (const name of [
    "lima-vm-261215-080600",
    "lima-a.b_c-1",
    `lima-${"x".repeat(27)}`,
  ]) {
    assert.equal(herdrAccepts(name), true, name);
  }
  for (const name of [
    "lima-Dev",
    `lima-${"x".repeat(28)}`,
    "",
    "-lima",
    "lima vm",
  ]) {
    assert.equal(herdrAccepts(name), false, name);
  }
});
