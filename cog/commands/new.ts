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

import fs from "node:fs";
import path from "node:path";
import {
  codexPlaceholderLogin,
  placeholderCredential,
} from "../../gateway/models.ts";
import { grantProfiles } from "../../gateway/policy.ts";
import {
  RegistrationFailedHere,
  socketName,
  type CodexStatus,
  type Control,
  type FireworksKeyStatus,
  type PoolStatus,
} from "../../gateway/control.ts";
import type { Instance } from "../../gateway/state.ts";
import { dotfilesRepo, guestLib, guestRepo } from "../config.ts";
import { CogError, CommandFailed, Interrupted } from "../errors.ts";
import { herdrAccepts, herdrMachine, herdrVia } from "../herdr.ts";
import {
  gatewayName,
  shellWord,
  sizeArgs,
  validName,
  validRepository,
} from "../names.ts";
import { note, say } from "../output.ts";
import {
  deleteTailscale,
  enrollTailscale,
  tailscaleCredential,
} from "../tailscale.ts";
import { signals } from "../proc.ts";
import { toBytes } from "../secrets.ts";
import type { Context, LifecycleContext } from "./context.ts";
import { inferRepository } from "./lifecycle.ts";

type NewContext = LifecycleContext<
  | "boot"
  | "clone"
  | "edit"
  | "enter"
  | "exists"
  | "guestHome"
  | "hasGatewaySocket"
  | "remove"
  | "shell"
  | "shellOutput"
  | "sshConfigFile",
  | "certificates"
  | "close"
  | "codex"
  | "disable"
  | "grant"
  | "health"
  | "location"
  | "pool"
  | "prepareRepository"
  | "fireworksKey"
  | "state"
  | "sync"
  | "register"
> &
  Pick<Context, "herdr">;

function defaultName(now: Date): string {
  const pair = (value: number): string => String(value).padStart(2, "0");
  return `vm-${pair(now.getFullYear() % 100)}${pair(now.getMonth() + 1)}${pair(now.getDate())}-${pair(now.getHours())}${pair(now.getMinutes())}${pair(now.getSeconds())}`;
}

function parseArgs(args: readonly string[]): {
  name: string;
  repository: string | undefined;
  noRepo: boolean;
  noClaude: boolean;
  noCodex: boolean;
} {
  let name: string | undefined;
  let repository: string | undefined;
  let noRepo = false;
  let noClaude = false;
  let noCodex = false;
  const options = args.values();
  for (const argument of options) {
    switch (argument) {
      case "--repo":
        repository = options.next().value;
        if (repository === undefined) {
          throw new CogError("--repo needs OWNER/REPO");
        }
        break;
      case "--no-repo":
        noRepo = true;
        break;
      case "--no-claude":
        noClaude = true;
        break;
      case "--no-codex":
        noCodex = true;
        break;
      default:
        if (argument.startsWith("--repo=")) {
          repository = argument.slice("--repo=".length);
        } else if (argument.startsWith("-")) {
          throw new CogError(`unknown option ${argument}`);
        } else if (name === undefined) {
          name = argument;
        } else {
          throw new CogError(
            "usage: cog new [NAME] [--repo OWNER/REPO | --no-repo] [--no-claude] [--no-codex]",
          );
        }
    }
  }
  return {
    name: name ?? defaultName(new Date()),
    repository,
    noRepo,
    noClaude,
    noCodex,
  };
}

const reason = (error: unknown): string =>
  error instanceof Error ? error.message : "unknown error";

async function requireUsablePool(
  gateway: Pick<Control, "pool">,
  sync: () => Promise<void>,
): Promise<void> {
  const skip = "or pass --no-claude";
  try {
    // The gateway reads the pool directory when it starts and when it syncs,
    // so a bad entry that was fixed by hand counts only after a sync. The
    // registration syncs too, so skipping the pool does not get past a sync
    // that fails.
    await sync();
  } catch (error) {
    throw new CogError(
      `cannot make the gateway read the Claude pool again: ${reason(error)}; see ~/Library/Logs/dev.msrl.cog.gateway.err`,
    );
  }
  let status: PoolStatus;
  try {
    status = await gateway.pool();
  } catch (error) {
    throw new CogError(
      `cannot read the Claude pool state from the gateway: ${reason(error)}, ${skip}`,
    );
  }
  if (status.state === "unconfigured") {
    throw new CogError(
      `the Claude pool has no account; run cog account add claude NAME, ${skip}`,
    );
  }
  if (status.state === "unusable") {
    throw new CogError(
      `the Claude pool is not usable: ${status.reason ?? "unknown reason"}; fix that (cog account rm claude NAME removes an account), ${skip}`,
    );
  }
}

const unusableAccounts = (accounts: CodexStatus["accounts"]): string =>
  accounts
    .map((account) => `${account.name} (${account.unusable ?? "unknown"})`)
    .join(", ");

async function requireUsableCodex(
  gateway: Pick<Control, "codex">,
  sync: () => Promise<void>,
): Promise<void> {
  const skip = "or pass --no-codex";
  try {
    await sync();
  } catch (error) {
    throw new CogError(
      `cannot make the gateway read the Codex accounts again: ${reason(error)}; see ~/Library/Logs/dev.msrl.cog.gateway.err`,
    );
  }
  let status: CodexStatus;
  try {
    status = await gateway.codex();
  } catch (error) {
    throw new CogError(
      `cannot read the Codex state from the gateway: ${reason(error)}, ${skip}`,
    );
  }
  if (status.state === "none") {
    throw new CogError(
      `there is no Codex account; run cog account add codex NAME, ${skip}`,
    );
  }
  if (status.state === "unusable") {
    throw new CogError(
      `the Codex accounts are not usable: ${status.reason ?? "unknown reason"}; fix that by hand in the codex-pool directory (cog account rm codex cannot remove a bad entry), ${skip}`,
    );
  }
  if (status.accounts.every((account) => !account.inUse)) {
    throw new CogError(
      `no Codex account is in use, since every account is unusable: ${unusableAccounts(status.accounts)}; run cog account rm codex NAME for each and cog account add codex NAME, ${skip}`,
    );
  }
}

const joinNames = (names: readonly string[]): string =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;

// The gateway judges the file, since it runs under a profile that allows
// reading only the path that the installer resolved.
async function fireworksWired(
  gateway: Pick<Control, "fireworksKey">,
  file: string,
): Promise<boolean> {
  let status: FireworksKeyStatus;
  try {
    status = await gateway.fireworksKey();
  } catch (error) {
    throw new CogError(
      `cannot read the Fireworks key state from the gateway: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  }
  if (status.state === "unusable") {
    const reason = status.reason ?? "is not usable";
    throw new CogError(
      reason.startsWith("cannot be read")
        ? `the gateway's ${file} ${reason}; if the file or link was moved since the install, run ./install.sh in the cog checkout again, otherwise fix it or remove it`
        : `${file} ${reason}; fix it or remove it`,
    );
  }
  return status.state === "usable";
}

// Lima expands "{{" in a host socket and passes the path to ssh, which expands
// "%" and "${" in it, reads ":" as the end of the path and drops a "\" as an
// escape, so a path that holds one would name a different socket or none.
const limaUnsafe = /\{\{|[%$:\\]/u;

function requireLimaSafe(location: string): void {
  const found = limaUnsafe.exec(location)?.[0];
  if (found !== undefined) {
    throw new CogError(
      `the gateway's socket location ${location} contains "${found}", which Lima or ssh would read as something else; use a state directory without it`,
    );
  }
}

function requireLimaSocket(socket: string, directory: string): void {
  if (
    !path.isAbsolute(socket) ||
    path.dirname(socket) !== directory ||
    !socketName.test(path.basename(socket))
  ) {
    throw new CogError("the gateway returned an invalid socket");
  }
}

function cleanupNote(text: string): void {
  try {
    note(text);
  } catch {
    // A closed terminal cannot take a diagnostic but the VM still needs cleanup.
  }
}

// A killed limactl clone leaves a directory without lima.yaml, which
// limactl delete --force refuses to remove. The note is only for that state: a
// directory with lima.yaml is a VM, and a missing one means nothing was left.
// Nothing is deleted, since the directory may be another run's clone in
// progress.
export function partialCloneNote(
  name: string,
  home: string,
): string | undefined {
  const configured = process.env.LIMA_HOME;
  // Printed absolute, so that the command works from any directory.
  const directory = path.resolve(
    configured === undefined || configured === ""
      ? path.join(home, ".lima")
      : configured,
    name,
  );
  const present = (target: string): boolean => {
    try {
      fs.lstatSync(target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  };
  const removal = `rm -rf ${shellWord(directory)}`;
  try {
    return present(directory) && !present(path.join(directory, "lima.yaml"))
      ? `cog: the clone was interrupted and may have left ${directory}; if no other cog new is cloning ${name}, remove it with: ${removal}`
      : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "an error";
    return `cog: cannot tell whether the interrupted clone left ${directory} (${code}); if it did, and it holds no lima.yaml, and no other cog new is cloning ${name}, remove it with: ${removal}`;
  }
}

const probe = (seconds: string, url: string): string[] => [
  "curl",
  "--fail",
  "--silent",
  "--show-error",
  "--max-time",
  seconds,
  "--noproxy",
  "*",
  "--output",
  "/dev/null",
  url,
];

// Claude Code in a guest needs the CA bundle and, for Claude, the placeholder
// token that the dotfiles' .zshenv and .zshrc export, so a variable that is
// only set in the shell does not count. With only Codex wired the CA check is
// the only one, though Codex does not read NODE_EXTRA_CA_CERTS: it trusts the
// system's roots and the file that CODEX_CA_CERTIFICATE, or else
// SSL_CERT_FILE, names. Only fixed words leave the guest, since the token
// variable could hold a real credential. zsh's startup noise ("can't change
// option: zle" without a terminal) goes to /dev/null. The startup files may
// leave a partial line on stdout, which the first print ends so that no word is
// glued to it.
const guestExportsCheck = (claude: boolean): string[] => [
  "sh",
  "-c",
  'exec zsh -i -c "$1" 2>/dev/null',
  "sh",
  [
    "print",
    `[[ \${(t)NODE_EXTRA_CA_CERTS} == *export* && -r $NODE_EXTRA_CA_CERTS && $NODE_EXTRA_CA_CERTS -ef /etc/ssl/certs/ca-certificates.crt ]] || print ca`,
    ...(claude
      ? [
          `[[ \${(t)CLAUDE_CODE_OAUTH_TOKEN} == *export* && $CLAUDE_CODE_OAUTH_TOKEN == ${placeholderCredential} ]] || print token`,
        ]
      : []),
    "print done",
  ].join("; "),
];

const guestExportsMissing = {
  ca: "NODE_EXTRA_CA_CERTS is not exported as the guest's CA bundle (.zshenv)",
  token: `CLAUDE_CODE_OAUTH_TOKEN is not exported as the placeholder ${placeholderCredential} (.zshrc)`,
};

export async function newVM(
  args: readonly string[],
  context: NewContext,
): Promise<number> {
  const {
    name: inputName,
    repository: explicitRepo,
    noRepo,
    noClaude,
    noCodex,
  } = parseArgs(args);
  const name = validName(inputName);
  const { base, githubWebUrl, cpus, memory, fireworksKeyFile } = context.config;
  if (name === base || name === "cog-base") {
    throw new CogError(`${name} is the base VM; choose another name`);
  }
  if (noRepo && explicitRepo !== undefined) {
    throw new CogError("--repo and --no-repo exclude each other");
  }
  const repository =
    explicitRepo === undefined
      ? noRepo
        ? null
        : await inferRepository(githubWebUrl)
      : validRepository(explicitRepo);
  if (explicitRepo === undefined && repository !== null) {
    note(
      `cog: using ${repository} from the origin of this checkout (--no-repo skips it)`,
    );
  }
  const lima = context.lima;
  const gateway = context.gateway();
  try {
    await gateway.health();
  } catch {
    throw new CogError(
      "the gateway is not running; run ./install.sh in the cog checkout",
    );
  }
  requireLimaSafe(gateway.location.sockets);
  // eslint-disable-next-line unicorn/no-declarations-before-early-exit -- Invalid sizes fail before querying Lima.
  const size = sizeArgs(cpus, memory);
  if (!(await lima.exists(base))) {
    throw new CogError(`${base} does not exist; run cog base first`);
  }
  if (await lima.exists(name)) {
    throw new CogError(`${name} already exists`);
  }
  const gatewayVM = gatewayName(name);
  if (gateway.state.tailscaleNode(gatewayVM)) {
    throw new CogError(
      `Tailscale cleanup is pending; run cog rm ${name} first`,
    );
  }
  const herdr = context.herdr();
  const machine = herdrMachine(name);
  if (herdr !== null && !herdrAccepts(machine)) {
    throw new CogError(
      `Herdr cannot name a machine ${machine}; choose a VM name of at most 27 lowercase letters, digits, ".", "_" and "-"`,
    );
  }
  // No VM has the name, so a machine of Herdr's that does is left from one
  // that is gone, or is not cog's. A pending Tailscale cleanup is refused
  // first, since the cog rm that finishes it removes the machine too.
  if (herdr !== null && (await herdr.machines()).includes(machine)) {
    throw new CogError(
      `Herdr already has a machine named ${machine}; if it is not in use, run: ${herdr.command} machine rm ${machine}`,
    );
  }
  const credential = tailscaleCredential(context.config.tailscaleFile);
  const fireworks = await fireworksWired(gateway, fireworksKeyFile);
  let syncing: Promise<void> | undefined;
  const sync = (): Promise<void> => (syncing ??= gateway.sync());
  if (!noClaude) {
    await requireUsablePool(gateway, sync);
  }
  if (!noCodex) {
    await requireUsableCodex(gateway, sync);
  }
  const access =
    repository === null
      ? "anonymous"
      : await gateway.prepareRepository(repository);

  let ownsClone = false;
  let registeredId: string | undefined;
  let enrollment: Instance | undefined;
  let herdrAdding = false;
  let guestDir: string | undefined;
  signals.install();
  try {
    await lima.clone(base, name, size);
    ownsClone = true;
    let registration: Instance;
    try {
      registration = await gateway.register(gatewayVM);
      registeredId = registration.id;
    } catch (error) {
      signals.check();
      throw new CogError(
        error instanceof RegistrationFailedHere
          ? `cannot register ${name} with the gateway: ${error.message.replaceAll(/\s+/g, " ")}`
          : `cannot register ${name} with the gateway; see ~/Library/Logs/dev.msrl.cog.gateway.err`,
      );
    }
    signals.check();
    const { id, socket } = registration;
    requireLimaSocket(socket, gateway.location.sockets);
    const rule = {
      guestSocket: "/tmp/cog-github.sock",
      hostSocket: socket,
      reverse: true,
    };
    await lima.edit(
      name,
      `.portForwards = ${JSON.stringify([rule])} + .portForwards`,
    );
    await lima.boot(name);
    await lima.shell(name, [
      "/home/linuxbrew/.linuxbrew/bin/brew",
      "upgrade",
      "--cask",
      "claude-code@latest",
      "codex",
    ]);

    const guestHome = await lima.guestHome(name);
    let ca: string;
    try {
      ca = gateway.certificates().ca;
    } catch {
      throw new CogError("cannot find the gateway CA certificate");
    }
    await lima.shell(name, ["sudo", `${guestLib}/setup-github-gateway`, id], {
      stdin: { file: ca },
    });
    await lima.shell(
      name,
      probe("10", "https://api.github.com/__cog__/health"),
    );
    const models = [
      ...(noClaude ? [] : ["claude"]),
      ...(fireworks ? ["fireworks"] : []),
      ...(noCodex ? [] : ["codex"]),
    ];
    const wired = joinNames([
      ...(noClaude ? [] : ["Claude"]),
      ...(fireworks ? ["Fireworks"] : []),
      ...(noCodex ? [] : ["Codex"]),
    ]);
    if (models.length > 0) {
      try {
        await lima.shell(name, [
          "sudo",
          `${guestLib}/setup-model-gateway`,
          ...models,
        ]);
        if (!noClaude) {
          await lima.shell(
            name,
            probe("10", "https://api.anthropic.com/__cog__/health"),
          );
        }
        if (fireworks) {
          await lima.shell(
            name,
            probe("10", "https://api.fireworks.ai/__cog__/health"),
          );
        }
        if (!noCodex) {
          await lima.shell(
            name,
            probe("10", "https://chatgpt.com/__cog__/health"),
          );
        }
      } catch (error) {
        if (!(error instanceof CommandFailed)) {
          throw error;
        }
        throw new CogError(
          `${name} cannot reach ${wired} through the gateway; if cog gateway health fails, start the gateway, and a base built by an older cog lacks this wiring, so run cog base again`,
        );
      }
    }

    let cloned = false;
    if (repository !== null) {
      if (access === "authenticated") {
        const revision = await gateway.grant(
          gatewayVM,
          repository,
          grantProfiles.read,
        );
        signals.check();
        say(`policy revision ${String(revision)}`);
        await lima.shell(
          name,
          probe("20", `https://api.github.com/repos/${repository}`),
        );
      }
      if (repository.toLowerCase() === dotfilesRepo) {
        guestDir = `${guestHome}/${guestRepo}`;
      } else {
        guestDir = `${guestHome}/src/github.com/${repository}`;
        await lima.shell(name, [
          "env",
          "GIT_TERMINAL_PROMPT=0",
          "git",
          "clone",
          "--quiet",
          `${githubWebUrl}/${repository}.git`,
          guestDir,
        ]);
        cloned = true;
      }
    }
    const secrets: readonly (readonly [string, Uint8Array | undefined])[] = [
      [
        "CLAUDE_CODE_OAUTH_TOKEN",
        noClaude ? undefined : toBytes(`${placeholderCredential}\n`),
      ],
      [
        "CODEX_AUTH",
        noCodex ? undefined : toBytes(`${codexPlaceholderLogin(new Date())}\n`),
      ],
      [
        "FIREWORKS_API_KEY",
        fireworks ? toBytes(`${placeholderCredential}\n`) : undefined,
      ],
    ];
    for (const [key, bytes] of secrets) {
      if (bytes !== undefined) {
        await lima.shell(name, [`${guestLib}/setup-secrets`, key], {
          stdin: bytes,
        });
      }
    }

    if (models.length > 0) {
      let words: string[];
      try {
        words = (
          await lima.shellOutput(name, guestExportsCheck(!noClaude))
        ).split("\n");
      } catch (error) {
        if (!(error instanceof CommandFailed)) {
          throw error;
        }
        throw new CogError(
          `cannot check ${name}'s shell for ${wired} through the gateway (${error.message}); run cog new again, and if it fails the same way, the dotfiles in the base may break zsh, so update the dotfiles checkout and run cog base again`,
        );
      }
      const problems = words.includes("done")
        ? (["ca", "token"] as const)
            .filter((word) => words.includes(word))
            .map((word) => guestExportsMissing[word])
        : ["zsh did not run to the end of the check"];
      if (problems.length > 0) {
        throw new CogError(
          `${name}'s shell is not set up for ${wired} through the gateway: ${problems.join("; ")}; the base was built from dotfiles that lack this, so update the dotfiles checkout and run cog base again`,
        );
      }
    }

    if (credential) {
      enrollment = registration;
      const address = await enrollTailscale(
        lima,
        gateway.state,
        credential,
        name,
        id,
      );
      say(`cog: SSH / Herdr: ${address}`);
    }
    if (herdr !== null) {
      const via = herdrVia(await lima.sshConfigFile(name), name);
      // A signal can end cog after Herdr registered the machine, so the
      // rollback removes it from here on.
      herdrAdding = true;
      await herdr.add(machine, via);
    }
    say(`cog: ${name} is ready.`);
    if (repository === null || guestDir === undefined) {
      say(`cog: ${name} can read public GitHub repositories anonymously.`);
    } else {
      const checkout = cloned ? "cloned" : `from ${base}`;
      say(`cog: ${repository} at ${guestDir} (${checkout}, ${access} reads).`);
    }
    if (noClaude) {
      say(
        "cog: no Claude token was installed; run claude auth login in the VM.",
      );
    }
    if (noCodex) {
      say(
        "cog: Codex is not signed in; run\n\n    codex login --device-auth\n\nin the VM, after turning on device code login in ChatGPT's security settings.",
      );
    }
    signals.check();
    gateway.close();
  } catch (error) {
    // A signal recorded while limactl clone runs makes run() throw Interrupted
    // whatever the child did, and a VM under the name may be another one's,
    // since limactl clone fails on a name that exists. Only an exit status of
    // 0 shows that this clone made the VM.
    const cloneSucceeded =
      error instanceof Interrupted && error.childStatus === 0;
    if (!ownsClone && !cloneSucceeded) {
      if (error instanceof Interrupted && error.childStatus !== undefined) {
        const leftover = partialCloneNote(name, context.config.home);
        if (leftover !== undefined) {
          cleanupNote(leftover);
        }
      }
      throw error;
    }
    // A hangup that arrived during synchronous work, such as the openssl of
    // the registration, is delivered on this turn.
    await signals.settle();
    const status = signals.status;
    await signals.cleanup(async () => {
      if (enrollment) {
        const active = gateway.state.byName(gatewayVM);
        if (active && active.id !== enrollment.id) return;
      }
      cleanupNote(`cog: removing ${name} after the failure`);
      if (registeredId !== undefined) {
        try {
          await gateway.disable(gatewayVM);
        } catch {
          cleanupNote(
            `cog: could not disable gateway access for ${name}; run: cog disable ${name}`,
          );
        }
      }
      let deleted = false;
      try {
        if (
          !enrollment ||
          (await lima.hasGatewaySocket(name, enrollment.socket))
        ) {
          await lima.remove(name);
        }
        deleted = true;
      } catch {
        cleanupNote(
          `cog: could not delete ${name}; run: limactl delete --force ${name}`,
        );
      }
      if (herdr !== null && herdrAdding) {
        try {
          await herdr.remove(machine);
        } catch {
          cleanupNote(
            `cog: could not remove ${machine} from Herdr; run: ${herdr.command} machine rm ${machine}`,
          );
        }
      }
      if (registeredId !== undefined) {
        try {
          const record = gateway.state.tailscaleNode(gatewayVM);
          if (record?.instanceId === registeredId) {
            await deleteTailscale(context.config.tailscaleFile, record);
            if (deleted) {
              gateway.state.forgetTailscale(registeredId);
            }
          }
        } catch {
          cleanupNote(
            `cog: Tailscale cleanup is pending; retry with cog rm ${name}`,
          );
        }
      }
    });
    throw status === null ? error : new Interrupted(status);
  } finally {
    signals.uninstall();
  }
  return lima.enter(name, guestDir);
}
