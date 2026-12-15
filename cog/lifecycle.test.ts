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
  mkdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished, spyOn, test } from "bun:test";
import {
  Control,
  locations,
  RegistrationFailedHere,
} from "../gateway/control.ts";
import { codexPlaceholderLogin } from "../gateway/models.ts";
import { Secret } from "../gateway/secret.ts";
import { State } from "../gateway/state.ts";
import { grant, list, remove } from "./commands/lifecycle.ts";
import { newVM, partialCloneNote } from "./commands/new.ts";
import { loadConfig } from "./config.ts";
import { CommandFailed, Interrupted } from "./errors.ts";
import { signals } from "./proc.ts";
import { captureOutput } from "./sessions.fixture.ts";
import {
  configureTailscale,
  enrollTailscale,
  tailscaleCredential,
} from "./tailscale.ts";

function home(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "cog-lifecycle-"));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

function fixture() {
  const config = loadConfig({ HOME: home(), COG_BASE: "base", COG_CPUS: "2" });
  const state = new State(path.join(config.home, "state"));
  onTestFinished(() => {
    state.close();
  });
  const calls: unknown[][] = [];
  const mark = (method: string, ...args: unknown[]): void => {
    calls.push([method, ...args]);
  };
  const location = locations({ COG_ROOT: config.home });
  const id = "12345678-0000-4000-8000-123456789abc";
  const socket = path.join(location.sockets, `github-${id}.sock`);
  const ca = path.join(config.home, "ca.pem");
  const failures = {
    stopAt: "",
    signal: "SIGTERM" as "SIGHUP" | "SIGINT" | "SIGQUIT" | "SIGTERM",
    disableFails: false,
    interruptCleanup: false,
    fireworks: "missing" as "missing" | "usable" | "old" | { reason: string },
    pool: "usable" as "unconfigured" | "unusable" | "usable" | "old",
    codex: "usable" as "none" | "unusable" | "spent" | "usable" | "old",
    probeFails: "",
    guestCheck: "done" as string | Error,
    syncFails: false,
    herdr: false,
    herdrAdd: "adds" as "adds" | "adds and fails" | "fails",
    herdrListFails: false,
  };
  const herdrMachines: string[] = [];
  const herdrList = (): string[] => {
    if (failures.herdrListFails) {
      throw new CommandFailed("herdr-core machine ls", 1);
    }
    return [...herdrMachines];
  };
  const boundary = (stage: string): void => {
    if (failures.stopAt === stage) {
      process.emit(failures.signal, failures.signal);
    }
  };
  const context: Parameters<typeof newVM>[1] & Parameters<typeof remove>[1] = {
    config,
    lima: {
      hasGatewaySocket: () =>
        Promise.reject(new Error("unexpected socket query")),
      exists: (name) => {
        mark("exists", name);
        return Promise.resolve(name === config.base);
      },
      clone: (base, name, size) => {
        mark("clone", base, name, size);
        return Promise.resolve();
      },
      edit: (name, rule) => {
        mark("edit", name, rule);
        return Promise.resolve();
      },
      boot: (name) => {
        mark("boot", name);
        return Promise.resolve();
      },
      guestHome: (name) => {
        mark("guestHome", name);
        return Promise.resolve("/home/guest");
      },
      sshConfigFile: (name) => {
        mark("sshConfigFile", name);
        return Promise.resolve(`/Lima's home/${name}/ssh.config`);
      },
      remove: (name) => {
        signals.check();
        mark("remove", name);
        return Promise.resolve();
      },
      shell: (name, argv, options) => {
        mark("shell", name, argv, options?.stdin ?? null);
        if (failures.stopAt === "upgrade-error" && argv[1] === "upgrade") {
          return Promise.reject(new CommandFailed("limactl shell", 7));
        }
        if (failures.probeFails !== "" && argv.at(-1) === failures.probeFails) {
          return Promise.reject(new CommandFailed("limactl shell", 1));
        }
        boundary(argv[1] ?? "");
        signals.check();
        return Promise.resolve();
      },
      shellOutput: (name, argv) => {
        mark("shellOutput", name, argv);
        return typeof failures.guestCheck === "string"
          ? Promise.resolve(failures.guestCheck)
          : Promise.reject(failures.guestCheck);
      },
      enter: (name, workdir) => {
        mark("enter", name, workdir);
        return Promise.resolve(17);
      },
    },
    gateway: () => ({
      state,
      location,
      health: () => {
        mark("health");
        return Promise.resolve();
      },
      sync: () => {
        mark("sync");
        return failures.syncFails
          ? Promise.reject(new Error("gateway administration failed"))
          : Promise.resolve();
      },
      fireworksKey: () => {
        mark("fireworksKey");
        if (failures.fireworks === "old") {
          return Promise.reject(
            new Error(
              "the running gateway is older than this cog; run ./install.sh in the cog checkout",
            ),
          );
        }
        return Promise.resolve(
          typeof failures.fireworks === "object"
            ? { state: "unusable" as const, reason: failures.fireworks.reason }
            : { state: failures.fireworks, reason: null },
        );
      },
      pool: () => {
        mark("pool");
        if (failures.pool === "old") {
          return Promise.reject(
            new Error(
              "the running gateway is older than this cog; run ./install.sh in the cog checkout",
            ),
          );
        }
        return Promise.resolve({
          state: failures.pool,
          reason:
            failures.pool === "unusable" ? "account work is broken" : null,
          accounts: [],
        });
      },
      codex: () => {
        mark("codex");
        if (failures.codex === "old") {
          return Promise.reject(
            new Error(
              "the running gateway is older than this cog; run ./install.sh in the cog checkout",
            ),
          );
        }
        const account = {
          name: "work",
          inUse: failures.codex === "usable",
          unusable: failures.codex === "spent" ? "refresh failed" : null,
          expires: null,
          refreshFailure: null,
          saveFailure: null,
          refusedSince: null,
          readings: [],
        };
        return Promise.resolve({
          state:
            failures.codex === "none" || failures.codex === "unusable"
              ? failures.codex
              : "usable",
          reason:
            failures.codex === "unusable" ? "account work is broken" : null,
          accounts: failures.codex === "none" ? [] : [account],
        } as const);
      },
      prepareRepository: (repository) => {
        mark("prepareRepository", repository);
        return Promise.resolve("authenticated");
      },
      register: (name) => {
        mark("register", name);
        boundary("register");
        return Promise.resolve({
          name,
          id,
          socket,
          revision: 0,
          disabled: false,
        });
      },
      certificates: () => {
        mark("certificates");
        return { ca, key: "unused", cert: "unused" };
      },
      grant: (name, repository, profile) => {
        mark("grant", name, repository, profile.pushCogBranches);
        return Promise.resolve(1);
      },
      disable: (name) => {
        mark("disable", name);
        if (failures.interruptCleanup) {
          process.emit("SIGHUP", "SIGHUP");
        }
        return failures.disableFails
          ? Promise.reject(new Error("cannot sync"))
          : Promise.resolve(null);
      },
      close: () => {
        mark("close");
      },
    }),
    herdr: () =>
      failures.herdr
        ? {
            command: "herdr-core",
            machines: async () => {
              mark("herdr machines");
              await Promise.resolve();
              return herdrList();
            },
            add: (name, via) => {
              mark("herdr add", name, via);
              boundary("herdr add");
              if (failures.herdrAdd !== "fails") {
                herdrMachines.push(name);
              }
              return failures.herdrAdd === "adds"
                ? Promise.resolve()
                : Promise.reject(
                    new CommandFailed("herdr-core machine add", 1),
                  );
            },
            remove: async (name) => {
              mark("herdr remove", name);
              await Promise.resolve();
              const index = herdrList().indexOf(name);
              if (index === -1) {
                return false;
              }
              herdrMachines.splice(index, 1);
              return true;
            },
          }
        : null,
  };
  return { calls, mark, context, id, socket, ca, failures, herdrMachines };
}

test("list only calls Lima and rm disables the gateway before deleting", async () => {
  const { calls, mark, context } = fixture();
  await list([], {
    ...context,
    lima: {
      list: () => {
        mark("list");
        return Promise.resolve();
      },
    },
  });
  await remove(["vm"], context);
  assert.deepEqual(calls, [["list"], ["disable", "lima:vm"], ["remove", "vm"]]);
});

test("rm does not delete if disable fails and refuses both base names", async () => {
  const { calls, context, failures } = fixture();
  for (const name of ["base", "cog-base"]) {
    await assert.rejects(remove([name], context), /refusing to delete/);
  }
  failures.disableFails = true;
  await assert.rejects(remove(["vm"], context), /cannot sync/);
  assert.deepEqual(calls, [["disable", "lima:vm"]]);
});

test("grant validates the VM and applies the selected profile", async () => {
  const { calls, context, mark } = fixture();
  await assert.rejects(
    grant(["vm", "owner/repo"], context),
    /vm does not exist/,
  );
  const running = {
    ...context,
    lima: {
      exists: (name: string) => {
        mark("exists", name);
        return Promise.resolve(true);
      },
    },
  };
  await grant(
    ["vm", "owner/repo", "--profile", "read", "owner/other"],
    running,
  );
  await assert.rejects(
    grant(["vm", "owner/repo", "invalid"], running),
    /invalid repository/,
  );
  await grant(["vm", "owner/repo"], running);
  await assert.rejects(
    grant(["vm", "owner/repo", "--profile=other"], running),
    /usage: cog grant/,
  );
  assert.deepEqual(calls, [
    ["exists", "vm"],
    ["exists", "vm"],
    ["grant", "lima:vm", ["owner/repo", "owner/other"], false],
    ["exists", "vm"],
    ["grant", "lima:vm", ["owner/repo"], true],
  ]);
});

test("new authorizes a private repository before cloning and grants only reads", async () => {
  const { calls, context, socket, ca, id, failures } = fixture();
  failures.fireworks = "usable";
  const { fireworksKeyFile } = context.config;
  mkdirSync(path.dirname(fireworksKeyFile), { recursive: true });
  writeFileSync(fireworksKeyFile, " fake-fireworks \n");
  const result = await newVM(["vm", "--repo=owner/repo"], context);
  assert.equal(result, 17);
  const guest = "/home/guest/src/github.com/owner/repo";
  const curl = ["curl", "--fail", "--silent", "--show-error", "--max-time"];
  const output = ["--noproxy", "*", "--output", "/dev/null"];
  const codexLogin = new TextDecoder().decode(
    calls
      .filter(([method]) => method === "shell")
      .find(
        (call) => (call[2] as string[]).at(-1) === "CODEX_AUTH",
      )?.[3] as Uint8Array,
  );
  const { last_refresh: refreshed } = JSON.parse(codexLogin) as {
    last_refresh: string;
  };
  assert.equal(codexLogin, `${codexPlaceholderLogin(new Date(refreshed))}\n`);
  assert.ok(Math.abs(Date.now() - Date.parse(refreshed)) < 60_000);
  assert.deepEqual(calls, [
    ["health"],
    ["exists", "base"],
    ["exists", "vm"],
    ["fireworksKey"],
    ["sync"],
    ["pool"],
    ["codex"],
    ["prepareRepository", "owner/repo"],
    ["clone", "base", "vm", ["--cpus", "2"]],
    ["register", "lima:vm"],
    [
      "edit",
      "vm",
      `.portForwards = [{"guestSocket":"/tmp/cog-github.sock","hostSocket":${JSON.stringify(socket)},"reverse":true}] + .portForwards`,
    ],
    ["boot", "vm"],
    [
      "shell",
      "vm",
      [
        "/home/linuxbrew/.linuxbrew/bin/brew",
        "upgrade",
        "--cask",
        "claude-code@latest",
        "codex",
      ],
      null,
    ],
    ["guestHome", "vm"],
    ["certificates"],
    [
      "shell",
      "vm",
      ["sudo", "/usr/local/lib/cog/setup-github-gateway", id],
      { file: ca },
    ],
    [
      "shell",
      "vm",
      [...curl, "10", ...output, "https://api.github.com/__cog__/health"],
      null,
    ],
    [
      "shell",
      "vm",
      [
        "sudo",
        "/usr/local/lib/cog/setup-model-gateway",
        "claude",
        "fireworks",
        "codex",
      ],
      null,
    ],
    [
      "shell",
      "vm",
      [...curl, "10", ...output, "https://api.anthropic.com/__cog__/health"],
      null,
    ],
    [
      "shell",
      "vm",
      [...curl, "10", ...output, "https://api.fireworks.ai/__cog__/health"],
      null,
    ],
    [
      "shell",
      "vm",
      [...curl, "10", ...output, "https://chatgpt.com/__cog__/health"],
      null,
    ],
    ["grant", "lima:vm", "owner/repo", false],
    [
      "shell",
      "vm",
      [...curl, "20", ...output, "https://api.github.com/repos/owner/repo"],
      null,
    ],
    [
      "shell",
      "vm",
      [
        "env",
        "GIT_TERMINAL_PROMPT=0",
        "git",
        "clone",
        "--quiet",
        "https://github.com/owner/repo.git",
        guest,
      ],
      null,
    ],
    ...[
      ["CLAUDE_CODE_OAUTH_TOKEN", "cog\n"],
      ["CODEX_AUTH", codexLogin],
      ["FIREWORKS_API_KEY", "cog\n"],
    ].map(([key, value]) => [
      "shell",
      "vm",
      ["/usr/local/lib/cog/setup-secrets", key],
      new TextEncoder().encode(value),
    ]),
    ["shellOutput", "vm", calls.find(([m]) => m === "shellOutput")?.[2]],
    ["close"],
    ["enter", "vm", guest],
  ]);
  const everything = JSON.stringify(calls, (_, value: unknown) =>
    value instanceof Uint8Array ? new TextDecoder().decode(value) : value,
  );
  assert.equal(everything.includes("fake-fireworks"), false);
});

function fireworksFixture(fireworks: "missing" | "usable") {
  const made = fixture();
  made.failures.fireworks = fireworks;
  return made;
}

const wiring = (calls: unknown[][]): string[][] =>
  calls
    .filter(
      ([method, , argv]) =>
        method === "shell" &&
        (argv as string[]).some((word) =>
          /setup-model-gateway|__cog__\/health/.test(word),
        ),
    )
    .map((call) => (call[2] as string[]).filter((word) => word !== "sudo"));

test("new wires only Fireworks when --no-claude is given with a key file", async () => {
  const { calls, context } = fireworksFixture("usable");
  await newVM(noSecrets, context);
  const lines = wiring(calls).map((argv) => argv.at(-1));
  assert.deepEqual(lines, [
    "https://api.github.com/__cog__/health",
    "fireworks",
    "https://api.fireworks.ai/__cog__/health",
  ]);
  const secrets = calls
    .filter(([method]) => method === "shell")
    .filter((call) => (call[2] as string[])[0]?.endsWith("setup-secrets"));
  assert.deepEqual(
    secrets.map((call) => [
      (call[2] as string[])[1],
      new TextDecoder().decode(call[3] as Uint8Array),
    ]),
    [["FIREWORKS_API_KEY", "cog\n"]],
  );
});

test("new checks only the CA export in the guest's shell when only Fireworks is wired", async () => {
  const { calls, context, failures } = fireworksFixture("usable");
  await newVM(noSecrets, context);
  const checks = guestCheckCalls(calls);
  assert.equal(checks.length, 1);
  const script = (checks[0]?.[2] as string[])[4] ?? "";
  assert.match(script, /NODE_EXTRA_CA_CERTS/);
  assert.doesNotMatch(script, /CLAUDE_CODE_OAUTH_TOKEN/);
  failures.guestCheck = "ca\ndone";
  await assert.rejects(newVM(noSecrets, context), {
    message:
      "vm's shell is not set up for Fireworks through the gateway: NODE_EXTRA_CA_CERTS is not exported as the guest's CA bundle (.zshenv); the base was built from dotfiles that lack this, so update the dotfiles checkout and run cog base again",
  });
});

test("new wires nothing for Fireworks without a key file", async () => {
  const { calls, context } = fireworksFixture("missing");
  await newVM(["vm", "--no-repo", "--no-codex"], context);
  const text = JSON.stringify(
    calls.filter(([method]) => method !== "fireworksKey"),
  );
  assert.equal(text.includes("fireworks"), false);
  assert.equal(text.includes("FIREWORKS"), false);
});

const gatewayCannotRead = "cannot be read (EPERM)";

test.each(["is empty", "holds more than one word", "is not a regular file"])(
  "a Fireworks key file that the gateway says %s fails before any VM work, naming the file and the reason",
  async (reason) => {
    const { calls, context, failures } = fixture();
    failures.fireworks = { reason };
    await assert.rejects(
      newVM(["vm", "--repo", "owner/repo", "--no-codex"], context),
      {
        message: `${context.config.fireworksKeyFile} ${reason}; fix it or remove it`,
      },
    );
    assert.deepEqual(calls, [
      ["health"],
      ["exists", "base"],
      ["exists", "vm"],
      ["fireworksKey"],
    ]);
  },
);

test("a Fireworks key file that the gateway cannot read says to run the installer again", async () => {
  const { calls, context, failures } = fixture();
  failures.fireworks = { reason: gatewayCannotRead };
  await assert.rejects(
    newVM(["vm", "--repo", "owner/repo", "--no-codex"], context),
    {
      message: `the gateway's ${context.config.fireworksKeyFile} ${gatewayCannotRead}; if the file or link was moved since the install, run ./install.sh in the cog checkout again, otherwise fix it or remove it`,
    },
  );
  assert.deepEqual(calls.at(-1), ["fireworksKey"]);
});

test("new fails before any VM work when the gateway cannot answer about the Fireworks key", async () => {
  const { calls, context, failures } = fixture();
  failures.fireworks = "old";
  await assert.rejects(
    newVM(["vm", "--repo", "owner/repo", "--no-codex"], context),
    {
      message:
        "cannot read the Fireworks key state from the gateway: the running gateway is older than this cog; run ./install.sh in the cog checkout",
    },
  );
  assert.deepEqual(calls.at(-1), ["fireworksKey"]);
});

test("a failure of the Fireworks probe names Fireworks and rolls back", async () => {
  const { calls, context, failures } = fireworksFixture("usable");
  failures.probeFails = "https://api.fireworks.ai/__cog__/health";
  await assert.rejects(newVM(noSecrets, context), {
    message:
      "vm cannot reach Fireworks through the gateway; if cog gateway health fails, start the gateway, and a base built by an older cog lacks this wiring, so run cog base again",
  });
  assert.deepEqual(calls.slice(-2), [
    ["disable", "lima:vm"],
    ["remove", "vm"],
  ]);
});

test("a failure of the Fireworks probe with Claude wired names both models and both causes", async () => {
  const { calls, context, failures } = fireworksFixture("usable");
  failures.probeFails = "https://api.fireworks.ai/__cog__/health";
  await assert.rejects(newVM(["vm", "--no-repo", "--no-codex"], context), {
    message:
      "vm cannot reach Claude and Fireworks through the gateway; if cog gateway health fails, start the gateway, and a base built by an older cog lacks this wiring, so run cog base again",
  });
  assert.deepEqual(calls.slice(-2), [
    ["disable", "lima:vm"],
    ["remove", "vm"],
  ]);
});

test("new asks no one for a Claude token and fails before any VM work when the pool cannot serve", async () => {
  for (const [pool, message] of [
    [
      "unconfigured",
      "the Claude pool has no account; run cog account add claude NAME, or pass --no-claude",
    ],
    [
      "unusable",
      "the Claude pool is not usable: account work is broken; fix that (cog account rm claude NAME removes an account), or pass --no-claude",
    ],
    [
      "old",
      "cannot read the Claude pool state from the gateway: the running gateway is older than this cog; run ./install.sh in the cog checkout, or pass --no-claude",
    ],
  ] as const) {
    const { calls, context, failures } = fixture();
    failures.pool = pool;
    await assert.rejects(newVM(["vm", "--no-repo", "--no-codex"], context), {
      message,
    });
    assert.deepEqual(calls, [
      ["health"],
      ["exists", "base"],
      ["exists", "vm"],
      ["fireworksKey"],
      ["sync"],
      ["pool"],
    ]);
  }
});

test("new stops before any VM work when the gateway cannot read the pool again", async () => {
  const { calls, context, failures } = fixture();
  failures.syncFails = true;
  await assert.rejects(newVM(["vm", "--no-repo", "--no-codex"], context), {
    message:
      "cannot make the gateway read the Claude pool again: gateway administration failed; see ~/Library/Logs/dev.msrl.cog.gateway.err",
  });
  assert.deepEqual(calls, [
    ["health"],
    ["exists", "base"],
    ["exists", "vm"],
    ["fireworksKey"],
    ["sync"],
  ]);
});

test.each([
  [
    "the wiring step",
    ["sudo", "/usr/local/lib/cog/setup-model-gateway", "claude"],
  ],
  [
    "the Anthropic probe",
    [
      "curl",
      "--fail",
      "--silent",
      "--show-error",
      "--max-time",
      "10",
      "--noproxy",
      "*",
      "--output",
      "/dev/null",
      "https://api.anthropic.com/__cog__/health",
    ],
  ],
] as const)(
  "a failure of %s says to run cog base and rolls back",
  async (_, step) => {
    const { calls, context, failures } = fixture();
    failures.probeFails = step.at(-1) ?? "";
    await assert.rejects(newVM(["vm", "--no-repo", "--no-codex"], context), {
      message:
        "vm cannot reach Claude through the gateway; if cog gateway health fails, start the gateway, and a base built by an older cog lacks this wiring, so run cog base again",
    });
    assert.deepEqual(calls.slice(-2), [
      ["disable", "lima:vm"],
      ["remove", "vm"],
    ]);
    assert.equal(
      calls.some(
        ([method, , argv]) =>
          method === "shell" &&
          (argv as string[])[0]?.endsWith("setup-secrets"),
      ),
      false,
    );
  },
);

const guestCheckCalls = (calls: readonly unknown[][]): unknown[][] =>
  calls.filter(([method]) => method === "shellOutput");

test("new checks the guest's shell after the secrets and before it is ready", async () => {
  const { calls, context } = fixture();
  await newVM(["vm", "--no-repo", "--no-codex"], context);
  const checks = guestCheckCalls(calls);
  assert.equal(checks.length, 1);
  const argv = checks[0]?.[2] as string[];
  assert.deepEqual(argv.slice(0, 4), [
    "sh",
    "-c",
    'exec zsh -i -c "$1" 2>/dev/null',
    "sh",
  ]);
  assert.match(argv[4] ?? "", /^print; /);
  assert.match(argv[4] ?? "", /NODE_EXTRA_CA_CERTS/);
  assert.match(argv[4] ?? "", /CLAUDE_CODE_OAUTH_TOKEN == cog/);
  const index = calls.findIndex(([method]) => method === "shellOutput");
  const secret = calls.findLastIndex(
    ([method, , command]) =>
      method === "shell" && (command as string[])[0]?.endsWith("setup-secrets"),
  );
  assert.ok(secret !== -1 && secret < index);
  const enter = calls.findIndex(([method]) => method === "enter");
  assert.ok(index < enter);
});

test.each([
  [
    "CA",
    "ca\ndone",
    "NODE_EXTRA_CA_CERTS is not exported as the guest's CA bundle (.zshenv)",
  ],
  [
    "token",
    "token\ndone",
    "CLAUDE_CODE_OAUTH_TOKEN is not exported as the placeholder cog (.zshrc)",
  ],
  [
    "both",
    "ca\ntoken\ndone",
    "NODE_EXTRA_CA_CERTS is not exported as the guest's CA bundle (.zshenv); CLAUDE_CODE_OAUTH_TOKEN is not exported as the placeholder cog (.zshrc)",
  ],
  [
    "a check that did not finish",
    "",
    "zsh did not run to the end of the check",
  ],
] as const)(
  "a guest shell with %s fails new and rolls back",
  async (_, output, problem) => {
    const { calls, context, failures } = fixture();
    failures.guestCheck = output;
    await assert.rejects(newVM(["vm", "--no-repo", "--no-codex"], context), {
      message: `vm's shell is not set up for Claude through the gateway: ${problem}; the base was built from dotfiles that lack this, so update the dotfiles checkout and run cog base again`,
    });
    assert.deepEqual(calls.slice(-2), [
      ["disable", "lima:vm"],
      ["remove", "vm"],
    ]);
  },
);

test("a guest shell check that limactl cannot run fails new and rolls back without blaming the dotfiles", async () => {
  const { calls, context, failures } = fixture();
  failures.guestCheck = new CommandFailed("limactl shell", 255);
  await assert.rejects(newVM(["vm", "--no-repo", "--no-codex"], context), {
    message:
      "cannot check vm's shell for Claude through the gateway (limactl shell failed with status 255); run cog new again, and if it fails the same way, the dotfiles in the base may break zsh, so update the dotfiles checkout and run cog base again",
  });
  assert.deepEqual(calls.slice(-2), [
    ["disable", "lima:vm"],
    ["remove", "vm"],
  ]);
});

test.each([
  ["cog", ["ca", "done"]],
  ["sk-ant-made-up", ["ca", "token", "done"]],
  ["", ["ca", "token", "done"]],
] as const)(
  "the guest check script reports a token of %p with fixed words only",
  async (token, words) => {
    const { calls, context } = fixture();
    await newVM(["vm", "--no-repo", "--no-codex"], context);
    const script = (guestCheckCalls(calls)[0]?.[2] as string[])[4] ?? "";
    const child = Bun.spawn(["zsh", "-f", "-c", script], {
      env: { PATH: process.env.PATH ?? "", CLAUDE_CODE_OAUTH_TOKEN: token },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(child.stdout).text();
    const err = await new Response(child.stderr).text();
    assert.equal(await child.exited, 0);
    assert.deepEqual(out.trim().split("\n"), words);
    assert.equal((out + err).includes("sk-ant"), false);
  },
);

test("the guest check script accepts the system bundle, or a link to it, as NODE_EXTRA_CA_CERTS and nothing else", async () => {
  const { calls, context } = fixture();
  await newVM(["vm", "--no-repo", "--no-codex"], context);
  const script = (guestCheckCalls(calls)[0]?.[2] as string[])[4] ?? "";
  const directory = home();
  const bundle = path.join(directory, "bundle.crt");
  const copy = path.join(directory, "copy.crt");
  const link = path.join(directory, "link.crt");
  writeFileSync(bundle, "certificates\n");
  writeFileSync(copy, "certificates\n");
  symlinkSync(bundle, link);
  const system = "/etc/ssl/certs/ca-certificates.crt";
  assert.ok(script.includes(system));
  for (const [value, words] of [
    [bundle, ["done"]],
    [link, ["done"]],
    [copy, ["ca", "done"]],
    [path.join(directory, "missing.crt"), ["ca", "done"]],
    ["", ["ca", "done"]],
  ] as const) {
    const child = Bun.spawn(
      ["zsh", "-f", "-c", script.replace(system, bundle)],
      {
        env: {
          PATH: process.env.PATH ?? "",
          CLAUDE_CODE_OAUTH_TOKEN: "cog",
          NODE_EXTRA_CA_CERTS: value,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const out = await new Response(child.stdout).text();
    assert.equal(await child.exited, 0);
    assert.deepEqual(out.trim().split("\n"), words, value);
  }
});

test("the guest check script wants the variables exported, not only set in the shell", async () => {
  const { calls, context } = fixture();
  await newVM(["vm", "--no-repo", "--no-codex"], context);
  const script = (guestCheckCalls(calls)[0]?.[2] as string[])[4] ?? "";
  const directory = home();
  const bundle = path.join(directory, "bundle.crt");
  writeFileSync(bundle, "certificates\n");
  const bundled = script.replace("/etc/ssl/certs/ca-certificates.crt", bundle);
  for (const [setup, words] of [
    [
      `NODE_EXTRA_CA_CERTS=${bundle}; CLAUDE_CODE_OAUTH_TOKEN=cog`,
      ["ca", "token", "done"],
    ],
    [
      `export NODE_EXTRA_CA_CERTS=${bundle}; export CLAUDE_CODE_OAUTH_TOKEN=cog`,
      ["done"],
    ],
    [
      `typeset -x NODE_EXTRA_CA_CERTS=${bundle} CLAUDE_CODE_OAUTH_TOKEN=cog`,
      ["done"],
    ],
  ] as const) {
    const child = Bun.spawn(["zsh", "-f", "-c", `${setup}; ${bundled}`], {
      env: { PATH: process.env.PATH ?? "" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(child.stdout).text();
    assert.equal(await child.exited, 0);
    assert.deepEqual(out.trim().split("\n"), words, setup);
  }
});

test("an unexpected error from the guest check is not reworded", async () => {
  const { context, failures } = fixture();
  failures.guestCheck = new Error("boom");
  await assert.rejects(newVM(["vm", "--no-repo", "--no-codex"], context), {
    message: "boom",
  });
});

test("--no-claude skips the pool, the wiring and the placeholder", async () => {
  const { calls, context, failures } = fixture();
  failures.pool = "unconfigured";
  await newVM(noSecrets, context);
  const text = JSON.stringify(calls);
  assert.equal(text.includes('"pool"'), false);
  assert.equal(text.includes("setup-model-gateway"), false);
  assert.equal(text.includes("api.anthropic.com"), false);
  assert.equal(text.includes("setup-secrets"), false);
  assert.deepEqual(guestCheckCalls(calls), []);
});

const noSecrets = ["vm", "--no-repo", "--no-claude", "--no-codex"];

test("new takes --no-claude and --no-codex and refuses the longer spellings", async () => {
  const { calls, context } = fixture();
  for (const earlier of [
    ["--no-claude", "token"],
    ["--no-codex", "auth"],
  ].map((parts) => parts.join("-"))) {
    await assert.rejects(newVM(["vm", "--no-repo", earlier], context), {
      message: `unknown option ${earlier}`,
    });
  }
  assert.deepEqual(calls, []);
  await newVM(["vm", "--no-repo", "--no-claude", "--no-codex"], context);
  assert.ok(calls.length > 0);
});

test("new does not delete a VM if the name is taken during clone", async () => {
  const { calls, context } = fixture();
  context.lima.clone = () => Promise.reject(new Error("name already taken"));
  await assert.rejects(newVM(noSecrets, context), /name already taken/);
  assert.deepEqual(calls, [
    ["health"],
    ["exists", "base"],
    ["exists", "vm"],
    ["fireworksKey"],
  ]);
});

test("a signal during a clone that succeeded deletes the VM and ends with its status", async () => {
  const { calls, context } = fixture();
  context.lima.clone = () => {
    process.emit("SIGTERM", "SIGTERM");
    return Promise.reject(new Interrupted(143, 0));
  };
  await assert.rejects(newVM(noSecrets, context), { status: 143 });
  assert.deepEqual(calls.at(-1), ["remove", "vm"]);
  assert.ok(calls.every(([method]) => method !== "disable"));
});

test.each([
  ["that the signal killed", 143],
  ["that failed on its own", 1],
  ["that never started", undefined],
] as const)(
  "a signal during a clone %s deletes nothing, though a VM holds the name",
  async (_, childStatus) => {
    const { calls, context } = fixture();
    let held = false;
    context.lima.exists = (name) => {
      calls.push(["exists", name]);
      return Promise.resolve(name === "base" || (name === "vm" && held));
    };
    context.lima.clone = () => {
      held = true;
      process.emit("SIGTERM", "SIGTERM");
      return Promise.reject(new Interrupted(143, childStatus));
    };
    await assert.rejects(newVM(noSecrets, context), { status: 143 });
    assert.ok(
      calls.every(([method]) => method !== "remove" && method !== "disable"),
    );
  },
);

function withLimaHome(value: string | undefined): void {
  const saved = process.env.LIMA_HOME;
  if (value === undefined) delete process.env.LIMA_HOME;
  else process.env.LIMA_HOME = value;
  onTestFinished(() => {
    if (saved === undefined) delete process.env.LIMA_HOME;
    else process.env.LIMA_HOME = saved;
  });
}

function captureNotes(): string[] {
  const notes: string[] = [];
  const write = fs.writeSync;
  const spy = spyOn(fs, "writeSync").mockImplementation(((
    descriptor: number,
    data: Uint8Array,
    offset: number | null = 0,
  ) => {
    const start = offset ?? 0;
    if (descriptor !== 2) return write(descriptor, data, start);
    notes.push(Buffer.from(data).subarray(start).toString());
    return data.length - start;
  }) as typeof fs.writeSync);
  onTestFinished(() => {
    spy.mockRestore();
  });
  return notes;
}

test.each([
  ["holds no lima.yaml", true, false, true],
  ["holds a lima.yaml", true, true, false],
  ["does not exist", false, false, false],
] as const)(
  "the note for a clone killed by a signal: the directory %s",
  (_, exists, configured, noted) => {
    const limaHome = home();
    if (exists) {
      mkdirSync(path.join(limaHome, "vm"));
    }
    if (configured) {
      writeFileSync(path.join(limaHome, "vm", "lima.yaml"), "");
    }
    withLimaHome(limaHome);
    const text = partialCloneNote("vm", "/unused");
    if (noted) {
      assert.ok(
        text?.endsWith(`remove it with: rm -rf ${path.join(limaHome, "vm")}`),
      );
    } else {
      assert.equal(text, undefined);
    }
  },
);

test.each([
  ["is unset", undefined],
  ["is empty", ""],
] as const)(
  "the note for a clone killed by a signal looks in the home's .lima when LIMA_HOME %s",
  (_, value) => {
    const base = home();
    mkdirSync(path.join(base, ".lima", "vm"), { recursive: true });
    withLimaHome(value);
    assert.ok(
      partialCloneNote("vm", base)?.endsWith(
        `rm -rf ${path.join(base, ".lima", "vm")}`,
      ),
    );
  },
);

test("the note for a clone killed by a signal quotes a directory that a shell would split", () => {
  const limaHome = path.join(home(), "it's here");
  mkdirSync(path.join(limaHome, "vm"), { recursive: true });
  withLimaHome(limaHome);
  assert.ok(
    partialCloneNote("vm", "/unused")?.endsWith(
      `rm -rf '${limaHome.replaceAll("'", "'\\''")}/vm'`,
    ),
  );
});

test("the note for a clone killed by a signal gives a relative LIMA_HOME as an absolute path", () => {
  const limaHome = home();
  mkdirSync(path.join(limaHome, "vm"));
  withLimaHome(path.relative(process.cwd(), limaHome));
  assert.ok(
    partialCloneNote("vm", "/unused")?.endsWith(
      `rm -rf ${path.join(limaHome, "vm")}`,
    ),
  );
});

test("the note for a clone killed by a signal says so when it cannot look", () => {
  const limaHome = home();
  writeFileSync(path.join(limaHome, "file"), "");
  withLimaHome(path.join(limaHome, "file"));
  const text = partialCloneNote("vm", "/unused");
  assert.ok(text?.includes("cannot tell whether"));
  assert.ok(text?.includes("ENOTDIR"));
});

test.each([
  ["a clone that a signal killed", new Interrupted(143, 143), true],
  [
    "a clone that a signal ended after it failed",
    new Interrupted(143, 1),
    true,
  ],
  ["a clone that never started", new Interrupted(143), false],
  ["a clone that failed with no signal", new Error("clone failed"), false],
] as const)(
  "new names a directory that %s leaves: %s",
  async (_, failure, noted) => {
    const limaHome = home();
    mkdirSync(path.join(limaHome, "vm"));
    withLimaHome(limaHome);
    const notes = captureNotes();
    const { calls, context } = fixture();
    context.lima.clone = () => {
      if (failure instanceof Interrupted) {
        process.emit("SIGTERM", "SIGTERM");
      }
      return Promise.reject(failure);
    };
    await assert.rejects(newVM(noSecrets, context), failure);
    assert.equal(
      notes.some((text) => text.includes("remove it with")),
      noted,
    );
    assert.ok(calls.every(([method]) => method !== "remove"));
    assert.ok(statSync(path.join(limaHome, "vm")).isDirectory());
  },
);

test.each([
  ["a socket outside the socket directory", "/elsewhere/github-ab-12.sock"],
  ["a socket in a subdirectory", "SOCKETS/sub/github-ab-12.sock"],
  ["a relative socket", "github-ab-12.sock"],
  ["a socket with the wrong name", "SOCKETS/other.sock"],
  ["a socket with an uppercase name", "SOCKETS/github-AB.sock"],
] as const)(
  "new refuses %s before it edits the Lima config",
  async (_, bad) => {
    const { calls, context } = fixture();
    const { location } = context.gateway();
    const socket = bad.replace("SOCKETS", location.sockets);
    const gateway = context.gateway;
    await assert.rejects(
      newVM(noSecrets, {
        ...context,
        gateway: () => ({
          ...gateway(),
          register: (name: string) =>
            Promise.resolve({
              name,
              id: "id",
              socket,
              revision: 0,
              disabled: false,
            }),
        }),
      }),
      { message: "the gateway returned an invalid socket" },
    );
    assert.ok(calls.every(([method]) => method !== "edit"));
    assert.deepEqual(calls.at(-2), ["disable", "lima:vm"]);
    assert.deepEqual(calls.at(-1), ["remove", "vm"]);
  },
);

test.each([
  ["{{", "/state/{{.Home}}/sock"],
  ["%", "/state/%h/sock"],
  ["$", "/state/${HOME}/sock"],
  [":", "/state/a:b/sock"],
  ["\\", String.raw`/state/a\b/sock`],
] as const)(
  "new refuses a state directory with %s in it, before cloning",
  async (character, sockets) => {
    const { calls, context } = fixture();
    const gateway = context.gateway;
    await assert.rejects(
      newVM(noSecrets, {
        ...context,
        gateway: () => ({
          ...gateway(),
          location: { ...gateway().location, sockets },
        }),
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(
          error.message.includes(
            `contains "${character}", which Lima or ssh would read as something else`,
          ),
          error.message,
        );
        return true;
      },
    );
    assert.ok(calls.every(([method]) => method !== "clone"));
  },
);

function registering(
  context: ReturnType<typeof fixture>["context"],
  register: Control["register"],
): ReturnType<typeof fixture>["context"] {
  const gateway = context.gateway;
  return { ...context, gateway: () => ({ ...gateway(), register }) };
}

test("new says why a registration failed when it failed in this process, on one line", async () => {
  const { calls, context } = fixture();
  await assert.rejects(
    newVM(
      noSecrets,
      registering(context, () =>
        Promise.reject(
          new RegistrationFailedHere(
            "gateway CA files are incomplete:\n  ca.pem exists without ca-key.pem",
          ),
        ),
      ),
    ),
    {
      message:
        "cannot register vm with the gateway: gateway CA files are incomplete: ca.pem exists without ca-key.pem",
    },
  );
  assert.deepEqual(calls.at(-1), ["remove", "vm"]);
  assert.ok(calls.every(([method]) => method !== "disable"));
});

test("new ends as interrupted when a hangup that reached the process fails the registration", async () => {
  const { calls, context } = fixture();
  onTestFinished(async () => {
    // A failing test leaves its hangup queued for the next one.
    await new Promise((resolve) => setImmediate(resolve));
  });
  await assert.rejects(
    newVM(
      noSecrets,
      registering(context, () => {
        process.kill(process.pid, "SIGHUP");
        Bun.sleepSync(50);
        return Promise.reject(new RegistrationFailedHere("openssl was killed"));
      }),
    ),
    (error: unknown) => error instanceof Interrupted && error.status === 129,
  );
  assert.deepEqual(calls.at(-1), ["remove", "vm"]);
});

test("new says that the socket path is too long, which only the registration finds", async () => {
  const { context } = fixture();
  const long = new Control(
    locations({ COG_ROOT: path.join(context.config.home, "x".repeat(100)) }),
    { actor: "test" },
  );
  await assert.rejects(
    newVM(
      noSecrets,
      registering(context, (name) => long.register(name)),
    ),
    {
      message:
        "cannot register vm with the gateway: the state directory is too long for a Unix socket",
    },
  );
});

test("new names the gateway's log, and shows nothing of the reason, when the daemon fails the registration", async () => {
  const { context } = fixture();
  await assert.rejects(
    newVM(
      noSecrets,
      registering(context, () =>
        Promise.reject(new Error("gateway administration failed")),
      ),
    ),
    {
      message:
        "cannot register vm with the gateway; see ~/Library/Logs/dev.msrl.cog.gateway.err",
    },
  );
});

test("rm deletes a VM whose registration is already disabled, when the VM still forwards to the registered socket", async () => {
  const { context } = fixture();
  const gateway = context.gateway();
  const { state } = gateway;
  const socket = "/old/lima/vm/sock/github-ab-12.sock";
  state.register("lima:vm", socket, "test");
  state.disable("lima:vm", "test");
  state.register("lima:reused", "/old/lima/reused/sock/github-cd-34.sock", "t");
  state.disable("lima:reused", "test");
  const removed: string[] = [];
  const retired = {
    ...context,
    lima: {
      ...context.lima,
      hasGatewaySocket: (name: string, saved: string) =>
        Promise.resolve(name === "vm" && saved === socket),
      remove: (name: string) => {
        removed.push(name);
        return Promise.resolve();
      },
    },
    gateway: () => ({
      ...gateway,
      disable: (name: string, options?: { forRemoval?: boolean }) =>
        Promise.resolve(state.disable(name, "test", options)),
    }),
  };
  await remove(["vm"], retired);
  assert.deepEqual(removed, ["vm"]);
  await assert.rejects(remove(["reused"], retired), /VM is not active/);
  await assert.rejects(remove(["never"], retired), /VM is not active/);
  assert.deepEqual(removed, ["vm"]);
});

test("a shell handoff failure leaves the ready VM and registration intact", async () => {
  const { calls, context } = fixture();
  context.lima.enter = () => Promise.reject(new Error("shell unavailable"));
  await assert.rejects(
    newVM(["vm", "--repo=owner/repo", "--no-claude", "--no-codex"], context),
    /shell unavailable/,
  );
  const methods = new Set(calls.map(([method]) => method));
  assert.ok(methods.has("grant"));
  assert.ok(!methods.has("disable") && !methods.has("remove"));
});

test.each([
  [
    "none",
    "there is no Codex account; run cog account add codex NAME, or pass --no-codex",
  ],
  [
    "unusable",
    "the Codex accounts are not usable: account work is broken; fix that by hand in the codex-pool directory (cog account rm codex cannot remove a bad entry), or pass --no-codex",
  ],
  [
    "spent",
    "no Codex account is in use, since every account is unusable: work (refresh failed); run cog account rm codex NAME for each and cog account add codex NAME, or pass --no-codex",
  ],
  [
    "old",
    "cannot read the Codex state from the gateway: the running gateway is older than this cog; run ./install.sh in the cog checkout, or pass --no-codex",
  ],
] as const)(
  "a Codex state of %s fails before any VM work, authorization or clone",
  async (codex, message) => {
    const { calls, context, failures } = fixture();
    failures.codex = codex;
    await assert.rejects(newVM(["vm", "--repo", "owner/repo"], context), {
      message,
    });
    assert.deepEqual(calls, [
      ["health"],
      ["exists", "base"],
      ["exists", "vm"],
      ["fireworksKey"],
      ["sync"],
      ["pool"],
      ["codex"],
    ]);
  },
);

test("new stops before any VM work when the gateway cannot read the Codex accounts again", async () => {
  const { calls, context, failures } = fixture();
  failures.syncFails = true;
  await assert.rejects(newVM(["vm", "--no-repo", "--no-claude"], context), {
    message:
      "cannot make the gateway read the Codex accounts again: gateway administration failed; see ~/Library/Logs/dev.msrl.cog.gateway.err",
  });
  assert.deepEqual(calls.slice(-2), [["fireworksKey"], ["sync"]]);
});

test("new syncs once for both checks and still checks Codex when Claude is skipped", async () => {
  const both = fixture();
  await newVM(["vm", "--no-repo"], both.context);
  assert.equal(both.calls.filter(([m]) => m === "sync").length, 1);
  const codexOnly = fixture();
  codexOnly.failures.pool = "unconfigured";
  await newVM(["vm", "--no-repo", "--no-claude"], codexOnly.context);
  assert.equal(codexOnly.calls.filter(([m]) => m === "sync").length, 1);
  assert.equal(codexOnly.calls.filter(([m]) => m === "pool").length, 0);
  assert.equal(codexOnly.calls.filter(([m]) => m === "codex").length, 1);
});

test("new wires only Codex when --no-claude is given without a key file", async () => {
  const { calls, context, failures } = fixture();
  await newVM(["vm", "--no-repo", "--no-claude"], context);
  assert.deepEqual(
    wiring(calls).map((argv) => argv.slice(-1)),
    [
      ["https://api.github.com/__cog__/health"],
      ["codex"],
      ["https://chatgpt.com/__cog__/health"],
    ],
  );
  const secrets = calls
    .filter(([method]) => method === "shell")
    .filter((call) => (call[2] as string[])[0]?.endsWith("setup-secrets"));
  assert.deepEqual(
    secrets.map((call) => (call[2] as string[])[1]),
    ["CODEX_AUTH"],
  );
  const checks = guestCheckCalls(calls);
  assert.equal(checks.length, 1);
  const script = (checks[0]?.[2] as string[])[4] ?? "";
  assert.match(script, /NODE_EXTRA_CA_CERTS/);
  assert.doesNotMatch(script, /CLAUDE_CODE_OAUTH_TOKEN/);
  failures.guestCheck = "ca\ndone";
  await assert.rejects(newVM(["vm", "--no-repo", "--no-claude"], context), {
    message:
      "vm's shell is not set up for Codex through the gateway: NODE_EXTRA_CA_CERTS is not exported as the guest's CA bundle (.zshenv); the base was built from dotfiles that lack this, so update the dotfiles checkout and run cog base again",
  });
});

test("--no-codex skips the check, the mapping and the placeholder", async () => {
  const { calls, context, failures } = fixture();
  failures.codex = "none";
  await newVM(["vm", "--no-repo", "--no-codex"], context);
  const text = JSON.stringify(calls);
  assert.equal(
    calls.some(([method]) => method === "codex"),
    false,
  );
  assert.equal(text.includes("chatgpt.com"), false);
  assert.equal(text.includes("CODEX_AUTH"), false);
});

test("new never sends the Mac's own Codex login", async () => {
  const { calls, context } = fixture();
  const login = path.join(context.config.home, ".codex", "auth.json");
  mkdirSync(path.dirname(login), { recursive: true });
  writeFileSync(login, '{"tokens":{"access_token":"mac-login-marker"}}');
  await newVM(["vm", "--no-repo"], context);
  const sent = JSON.stringify(calls, (_key, value: unknown) =>
    value instanceof Uint8Array ? new TextDecoder().decode(value) : value,
  );
  assert.equal(sent.includes("mac-login-marker"), false);
});

test("a failed Codex probe names Codex among what is wired and rolls back", async () => {
  const { calls, context, failures } = fixture();
  failures.probeFails = "https://chatgpt.com/__cog__/health";
  await assert.rejects(newVM(["vm", "--no-repo"], context), {
    message:
      "vm cannot reach Claude and Codex through the gateway; if cog gateway health fails, start the gateway, and a base built by an older cog lacks this wiring, so run cog base again",
  });
  assert.deepEqual(calls.slice(-2), [
    ["disable", "lima:vm"],
    ["remove", "vm"],
  ]);
  assert.equal(JSON.stringify(calls).includes("setup-secrets"), false);
});

test("the wired names read Claude, Fireworks and Codex when all three are wired", async () => {
  const { context, failures } = fixture();
  failures.fireworks = "usable";
  failures.probeFails = "https://chatgpt.com/__cog__/health";
  await assert.rejects(newVM(["vm", "--no-repo"], context), {
    message: /^vm cannot reach Claude, Fireworks and Codex through/,
  });
});

test("an upgrade failure sends no inputs and keeps its status through a hangup during cleanup", async () => {
  const { calls, context, failures } = fixture();
  failures.stopAt = "upgrade-error";
  failures.interruptCleanup = true;
  await assert.rejects(newVM(noSecrets, context), { status: 7 });
  assert.deepEqual(calls.slice(-2), [
    ["disable", "lima:vm"],
    ["remove", "vm"],
  ]);
  assert.equal(calls.filter(([method]) => method === "shell").length, 1);
});

test.each([
  ["SIGHUP", 129],
  ["SIGINT", 130],
  ["SIGQUIT", 131],
  ["SIGTERM", 143],
] as const)(
  "%s received mid-registration disables and deletes the VM",
  async (signal, status) => {
    const { calls, context, failures } = fixture();
    failures.stopAt = "register";
    failures.signal = signal;
    failures.disableFails = true;
    await assert.rejects(
      newVM(noSecrets, context),
      (error: unknown) =>
        error instanceof Interrupted && error.status === status,
    );
    assert.deepEqual(calls.slice(-2), [
      ["disable", "lima:vm"],
      ["remove", "vm"],
    ]);
    assert.equal(
      calls.some(([method]) => method === "edit"),
      false,
    );
  },
);

async function tailnetVM() {
  const { context, socket, failures, herdrMachines } = fixture();
  const { config, lima } = context;
  const promptInput = path.join(config.home, "prompt");
  const clientSecret = "tskey-client-test";
  const key = "tskey-auth-test";
  writeFileSync(promptInput, clientSecret);
  await configureTailscale(["config", "client"], { ...config, promptInput });
  assert.equal(statSync(config.tailscaleFile).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(config.tailscaleFile, "utf8")), {
    clientId: "client",
    clientSecret,
  });
  const gateway = context.gateway();
  const { state } = gateway;
  const remote = {
    hostname: "",
    dnsSuffix: "",
    nodeId: "node-test",
    enrolled: false,
    interrupted: false,
    unavailable: false,
    deleted: [] as string[],
    present: true,
    revoked: false,
  };
  const request = (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    assert.ok(typeof input === "string");
    const route = input.replace("https://api.tailscale.com/api/v2/", "");
    assert.equal(init?.redirect, "error");
    if (route === "oauth/token") {
      assert.ok(init.body instanceof URLSearchParams);
      assert.equal(init.body.get("client_secret"), clientSecret);
      return Promise.resolve(Response.json({ access_token: "api-test" }));
    }
    assert.equal(
      new Headers(init.headers).get("authorization"),
      "Bearer api-test",
    );
    if (route === "tailnet/-/keys") {
      assert.ok(typeof init.body === "string");
      const body: unknown = JSON.parse(init.body);
      assert.partialDeepStrictEqual(body, {
        capabilities: {
          devices: {
            create: { reusable: false, ephemeral: false, tags: ["tag:cog"] },
          },
        },
        expirySeconds: 600,
      });
      return Promise.resolve(Response.json({ id: "auth-id", key }));
    }
    if (route === "tailnet/-/keys/auth-id" && init.method === "DELETE") {
      remote.revoked = true;
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    const device = {
      nodeId: remote.nodeId,
      hostname: remote.hostname,
      name: remote.hostname + remote.dnsSuffix + ".example.ts.net",
      sshEnabled: true,
      authorized: true,
      tags: ["tag:cog"],
    };
    if (route.startsWith("tailnet/-/devices?")) {
      const query = new URLSearchParams(route.split("?", 2)[1]);
      assert.equal(query.get("tags"), "tag:cog");
      assert.equal(query.get("hostname"), remote.hostname);
      return Promise.resolve(
        Response.json({
          devices: remote.enrolled
            ? [device, { ...device, hostname: "different", nodeId: "other" }]
            : [],
        }),
      );
    }
    if (init.method === "DELETE") {
      assert.equal(route, "device/" + remote.nodeId);
      if (remote.unavailable)
        return Promise.resolve(new Response(key, { status: 503 }));
      remote.deleted.push(remote.nodeId);
      remote.enrolled = false;
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    assert.equal(route, `device/${remote.nodeId}?fields=all`);
    return Promise.resolve(Response.json(device));
  };
  const api = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(request, { preconnect: fetch.preconnect }),
  );
  onTestFinished(() => {
    api.mockRestore();
  });
  const shell = lima.shell;
  lima.shell = async (name, args, options) => {
    assert.ok(!args.join(" ").includes(clientSecret));
    assert.ok(!args.join(" ").includes(key));
    if (args.includes("tailscale")) {
      remote.hostname =
        args.find((arg) => arg.startsWith("--hostname="))?.slice(11) ?? "";
      if (args.includes("up")) {
        assert.equal(options?.quiet, true);
        assert.deepEqual(options.stdin, new TextEncoder().encode(key));
        assert.ok(args.includes("--auth-key=file:/dev/stdin"));
        assert.ok(
          args.includes("--accept-dns=false") &&
            args.includes("--accept-routes=false") &&
            args.includes("--ssh"),
        );
        remote.enrolled = true;
        if (remote.interrupted) process.emit("SIGTERM", "SIGTERM");
      }
    }
    await shell(name, args, options);
  };
  lima.shellOutput = (_name, args) => {
    assert.deepEqual(args, ["id", "-un"]);
    return Promise.resolve("shields");
  };
  lima.hasGatewaySocket = (_name, savedSocket) =>
    Promise.resolve(remote.present && savedSocket === socket);
  lima.remove = () => {
    remote.present = false;
    return Promise.resolve();
  };
  return {
    context: {
      ...context,
      gateway: () => ({
        ...gateway,
        register: (name: string) =>
          Promise.resolve(state.register(name, socket, "test")),
        disable: (name: string, options?: { forRemoval?: boolean }) =>
          Promise.resolve(state.disable(name, "test", options)),
      }),
    },
    state,
    remote,
    failures,
    herdrMachines,
  };
}

test("new enrolls with a one-use key and rm retries after deleting the stopped VM", async () => {
  const { context, state, remote } = await tailnetVM();
  assert.equal(await newVM(noSecrets, context), 17);
  const record = state.tailscaleNode("lima:vm");
  assert.ok(record);
  assert.equal(record.nodeId, remote.nodeId);
  assert.equal(remote.hostname, "cog-vm");
  remote.unavailable = true;
  await assert.rejects(remove(["vm"], context), {
    message: "Tailscale API request failed with HTTP 503",
  });
  assert.equal(remote.present, false);
  assert.equal(state.byId(record.instanceId)?.disabled, true);
  assert.throws(
    () => state.register("lima:vm", "/other", "test"),
    /pending Tailscale cleanup/,
  );
  remote.unavailable = false;
  await remove(["vm"], context);
  assert.deepEqual(remote.deleted, ["node-test"]);
  assert.equal(state.tailscaleNode("lima:vm"), null);
  assert.notEqual(
    state.register("lima:vm", "/other", "test").id,
    record.instanceId,
  );
});

test("interrupted enrollment revokes the key and cleans up the device before its ID was saved", async () => {
  const { context, state, remote } = await tailnetVM();
  remote.interrupted = true;
  await assert.rejects(newVM(noSecrets, context), { status: 143 });
  assert.equal(remote.revoked, true);
  assert.deepEqual(remote.deleted, ["node-test"]);
  assert.equal(state.tailscaleNode("lima:vm"), null);
  assert.equal(remote.present, false);
});

test("a malformed Tailscale credential fails before cloning without quoting its contents", async () => {
  const { context, calls } = fixture();
  const file = context.config.tailscaleFile;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "private-broken-credential", { mode: 0o600 });
  await assert.rejects(newVM(noSecrets, context), {
    message:
      "cannot read Tailscale credential; run cog tailscale config CLIENT-ID",
  });
  assert.ok(calls.every(([method]) => method !== "clone"));
});

test("each clone gets its own device and reports the assigned MagicDNS name", async () => {
  const { context, state, remote } = await tailnetVM();
  const credential = tailscaleCredential(context.config.tailscaleFile);
  assert.ok(credential);
  assert.ok(credential.clientSecret instanceof Secret);
  assert.equal(credential.clientSecret.reveal(), "tskey-client-test");
  for (const [name, nodeId] of [
    ["A_1", "first"],
    ["A.1", "second"],
  ] as const) {
    const instance = state.register("lima:" + name, "/" + name, "test");
    remote.nodeId = nodeId;
    remote.dnsSuffix = nodeId === "first" ? "" : "-1";
    const address = await enrollTailscale(
      context.lima,
      state,
      credential,
      name,
      instance.id,
    );
    assert.equal(address, `shields@cog-a-1${remote.dnsSuffix}.example.ts.net`);
    assert.equal(state.tailscaleNode(instance.name)?.nodeId, nodeId);
  }
});

test("late enrollment failure cannot revoke or delete a replacement VM", async () => {
  const { context, state, remote } = await tailnetVM();
  const shell = context.lima.shell;
  context.lima.shell = async (name, args, options) => {
    if (args.includes("set")) {
      await remove([name], context);
      state.register("lima:" + name, "/different/socket", "test");
      remote.present = true;
      throw new Error("original VM disappeared");
    }
    await shell(name, args, options);
  };
  await assert.rejects(newVM(noSecrets, context), /original VM disappeared/);
  assert.equal(remote.present, true);
  assert.equal(state.byName("lima:vm")?.socket, "/different/socket");
});

const herdrVia = "/usr/bin/ssh -F '/Lima'\\''s home/vm/ssh.config' lima-vm";

test("new adds the VM to Herdr last, reached through Lima's ssh configuration", async () => {
  const { calls, context, failures, herdrMachines } = fixture();
  failures.herdr = true;
  assert.equal(await newVM(["vm", "--no-repo", "--no-codex"], context), 17);
  assert.deepEqual(herdrMachines, ["lima-vm"]);
  const methods = calls.map(([method]) => method);
  assert.equal(
    methods.filter((method) => method === "herdr machines").length,
    1,
  );
  assert.ok(methods.indexOf("herdr machines") < methods.indexOf("clone"));
  const add = methods.indexOf("herdr add");
  assert.deepEqual(calls[add], ["herdr add", "lima-vm", herdrVia]);
  assert.deepEqual(calls[add - 1], ["sshConfigFile", "vm"]);
  assert.ok(methods.indexOf("shellOutput") < add);
  assert.deepEqual(methods.slice(add + 1), ["close", "enter"]);
});

test("new asks nothing of Herdr when it is not installed", async () => {
  const { calls, context } = fixture();
  await newVM(noSecrets, context);
  assert.deepEqual(
    calls.filter(
      ([method]) =>
        typeof method === "string" &&
        (method.startsWith("herdr") || method === "sshConfigFile"),
    ),
    [],
  );
});

test("new refuses a name that Herdr already has before any VM work", async () => {
  const { calls, context, failures, herdrMachines } = fixture();
  failures.herdr = true;
  herdrMachines.push("lima-vm");
  await assert.rejects(newVM(noSecrets, context), {
    message:
      "Herdr already has a machine named lima-vm; if it is not in use, run: herdr-core machine rm lima-vm",
  });
  assert.deepEqual(herdrMachines, ["lima-vm"]);
  assert.equal(
    calls.some(([method]) => method === "clone" || method === "register"),
    false,
  );
});

test("new stops before any VM work when Herdr cannot list its machines", async () => {
  const { calls, context, failures } = fixture();
  failures.herdr = true;
  failures.herdrListFails = true;
  await assert.rejects(newVM(noSecrets, context), {
    message: "herdr-core machine ls failed with status 1",
  });
  assert.equal(
    calls.some(([method]) => method === "clone"),
    false,
  );
});

test.each(["fails", "adds and fails"] as const)(
  "a Herdr add that %s rolls the VM back and leaves Herdr without the machine",
  async (outcome) => {
    const { calls, context, failures, herdrMachines } = fixture();
    failures.herdr = true;
    failures.herdrAdd = outcome;
    herdrMachines.push("lima-other");
    await assert.rejects(newVM(noSecrets, context), {
      message: "herdr-core machine add failed with status 1",
    });
    assert.deepEqual(herdrMachines, ["lima-other"]);
    const methods = calls.map(([method]) => method);
    assert.deepEqual(methods.slice(methods.indexOf("herdr add") + 1), [
      "disable",
      "remove",
      "herdr remove",
    ]);
    assert.deepEqual(calls.at(-1), ["herdr remove", "lima-vm"]);
  },
);

test("a signal while Herdr adds the machine removes it along with the VM", async () => {
  const { calls, context, failures, herdrMachines } = fixture();
  failures.herdr = true;
  failures.stopAt = "herdr add";
  await assert.rejects(newVM(noSecrets, context), { status: 143 });
  assert.deepEqual(herdrMachines, []);
  assert.deepEqual(calls.slice(-3), [
    ["disable", "lima:vm"],
    ["remove", "vm"],
    ["herdr remove", "lima-vm"],
  ]);
});

test("a rollback that cannot reach Herdr names the command that removes the machine", async () => {
  const { context, failures, herdrMachines } = fixture();
  failures.herdr = true;
  failures.herdrAdd = "adds and fails";
  const herdr = context.herdr();
  assert.ok(herdr);
  const unreachable = {
    ...herdr,
    add: async (name: string, via: string) => {
      failures.herdrListFails = true;
      await herdr.add(name, via);
    },
  };
  const out = captureOutput();
  await assert.rejects(
    newVM(noSecrets, { ...context, herdr: () => unreachable }),
    {
      message: "herdr-core machine add failed with status 1",
    },
  );
  assert.deepEqual(herdrMachines, ["lima-vm"]);
  assert.ok(
    out.err.includes(
      "cog: could not remove lima-vm from Herdr; run: herdr-core machine rm lima-vm\n",
    ),
    out.err.join(""),
  );
});

test("rm removes the VM's Herdr machine after it deletes the VM", async () => {
  const { calls, context, failures, herdrMachines } = fixture();
  failures.herdr = true;
  herdrMachines.push("lima-vm", "lima-other");
  await remove(["vm"], context);
  assert.deepEqual(calls, [
    ["disable", "lima:vm"],
    ["remove", "vm"],
    ["herdr remove", "lima-vm"],
  ]);
  assert.deepEqual(herdrMachines, ["lima-other"]);
  await remove(["vm"], context);
  assert.deepEqual(herdrMachines, ["lima-other"]);
});

test("rm leaves Herdr alone when it deletes nothing", async () => {
  const { calls, context, failures, herdrMachines } = fixture();
  failures.herdr = true;
  failures.disableFails = true;
  herdrMachines.push("lima-vm");
  await assert.rejects(remove(["vm"], context), /cannot sync/);
  assert.deepEqual(calls, [["disable", "lima:vm"]]);
  assert.deepEqual(herdrMachines, ["lima-vm"]);
});

test("rm that cannot reach Herdr after it deletes the VM names the command that finishes", async () => {
  const { calls, context, failures, herdrMachines } = fixture();
  failures.herdr = true;
  failures.herdrListFails = true;
  herdrMachines.push("lima-vm");
  await assert.rejects(remove(["vm"], context), {
    message:
      "vm is deleted, but Herdr may still have its machine lima-vm (herdr-core machine ls failed with status 1); run: herdr-core machine rm lima-vm",
  });
  assert.deepEqual(calls.slice(0, 2), [
    ["disable", "lima:vm"],
    ["remove", "vm"],
  ]);
});

test("a herdr-core that PATH lacks is named by its path in each command to run", async () => {
  const command = "'/Users/a b/.local/bin/herdr-core'";
  const elsewhere = (context: ReturnType<typeof fixture>["context"]) => {
    const herdr = context.herdr();
    assert.ok(herdr);
    return { ...context, herdr: () => ({ ...herdr, command }) };
  };
  const taken = fixture();
  taken.failures.herdr = true;
  taken.herdrMachines.push("lima-vm");
  await assert.rejects(newVM(noSecrets, elsewhere(taken.context)), {
    message: `Herdr already has a machine named lima-vm; if it is not in use, run: ${command} machine rm lima-vm`,
  });
  const removed = fixture();
  removed.failures.herdr = true;
  removed.failures.herdrListFails = true;
  await assert.rejects(remove(["vm"], elsewhere(removed.context)), {
    message: `vm is deleted, but Herdr may still have its machine lima-vm (herdr-core machine ls failed with status 1); run: ${command} machine rm lima-vm`,
  });
  const rolledBack = fixture();
  rolledBack.failures.herdr = true;
  rolledBack.failures.herdrAdd = "adds and fails";
  const context = elsewhere(rolledBack.context);
  const herdr = context.herdr();
  const out = captureOutput();
  await assert.rejects(
    newVM(noSecrets, {
      ...context,
      herdr: () => ({
        ...herdr,
        add: async (name: string, via: string) => {
          rolledBack.failures.herdrListFails = true;
          await herdr.add(name, via);
        },
      }),
    }),
    { message: "herdr-core machine add failed with status 1" },
  );
  assert.ok(
    out.err.includes(
      `cog: could not remove lima-vm from Herdr; run: ${command} machine rm lima-vm\n`,
    ),
    out.err.join(""),
  );
});

test("rm removes the Herdr machine of a VM whose registration is already disabled", async () => {
  const { context, failures, herdrMachines } = fixture();
  failures.herdr = true;
  herdrMachines.push("lima-vm");
  const gateway = context.gateway();
  const socket = "/old/lima/vm/sock/github-ab-12.sock";
  gateway.state.register("lima:vm", socket, "test");
  gateway.state.disable("lima:vm", "test");
  await remove(["vm"], {
    ...context,
    lima: {
      ...context.lima,
      hasGatewaySocket: (name: string, saved: string) =>
        Promise.resolve(name === "vm" && saved === socket),
    },
  });
  assert.deepEqual(herdrMachines, []);
});

test("rm removes the Herdr machine only once the Tailscale device is gone, and new asks for that rm meanwhile", async () => {
  const { context, remote, failures, herdrMachines } = await tailnetVM();
  failures.herdr = true;
  await newVM(noSecrets, context);
  assert.deepEqual(herdrMachines, ["lima-vm"]);
  remote.unavailable = true;
  await assert.rejects(remove(["vm"], context), /HTTP 503/);
  assert.deepEqual(herdrMachines, ["lima-vm"]);
  await assert.rejects(newVM(noSecrets, context), {
    message: "Tailscale cleanup is pending; run cog rm vm first",
  });
  remote.unavailable = false;
  await remove(["vm"], context);
  assert.deepEqual(herdrMachines, []);
});

test("rm leaves the Herdr machine when another VM has the name of the one whose Tailscale device it removes", async () => {
  const { context, state, remote, failures, herdrMachines } = await tailnetVM();
  failures.herdr = true;
  await newVM(noSecrets, context);
  assert.deepEqual(herdrMachines, ["lima-vm"]);
  context.lima.hasGatewaySocket = () => Promise.resolve(false);
  context.lima.exists = (name) => Promise.resolve(name === "vm");
  await remove(["vm"], context);
  assert.equal(remote.present, true);
  assert.deepEqual(remote.deleted, ["node-test"]);
  assert.equal(state.tailscaleNode("lima:vm"), null);
  assert.deepEqual(herdrMachines, ["lima-vm"]);
});

test.each(["Dev", "v".repeat(28)])(
  "new refuses %s before any VM work when Herdr cannot name its machine",
  async (name) => {
    const { calls, context, failures } = fixture();
    failures.herdr = true;
    await assert.rejects(
      newVM([name, "--no-repo", "--no-claude", "--no-codex"], context),
      {
        message: `Herdr cannot name a machine lima-${name}; choose a VM name of at most 27 lowercase letters, digits, ".", "_" and "-"`,
      },
    );
    assert.equal(
      calls.some(
        ([method]) => method === "clone" || method === "herdr machines",
      ),
      false,
    );
  },
);

test("new takes a name that Herdr cannot hold when Herdr is not installed", async () => {
  const { context } = fixture();
  assert.equal(
    await newVM(["Dev", "--no-repo", "--no-claude", "--no-codex"], context),
    17,
  );
});
