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

import { grantProfiles, type Profile } from "../../gateway/policy.ts";
import { CogError, CommandFailed } from "../errors.ts";
import {
  gatewayName,
  githubHost,
  originRepository,
  validName,
  validRepository,
} from "../names.ts";
import { herdrMachine } from "../herdr.ts";
import { note, say } from "../output.ts";
import { capture, run } from "../proc.ts";
import { deleteTailscale } from "../tailscale.ts";
import type { Context, LifecycleContext } from "./context.ts";

export async function inferRepository(webUrl: string): Promise<string | null> {
  const git = Bun.which("git");
  if (git === null) {
    throw new CogError("git is not installed");
  }
  try {
    await capture([git, "rev-parse", "--show-toplevel"], { quiet: true });
    const url = await capture([git, "remote", "get-url", "origin"], {
      quiet: true,
    });
    const repository = originRepository(url, webUrl);
    if (repository !== null) {
      try {
        validRepository(repository);
      } catch {
        throw new CogError("the git origin does not name a valid OWNER/REPO");
      }
    }
    return repository;
  } catch (error) {
    if (!(error instanceof CommandFailed)) {
      throw error;
    }
    return null;
  }
}

export interface SessionHooks {
  readonly configured: () => boolean;
  readonly save: (name: string) => Promise<void>;
  readonly staleNote: () => string | null;
}

export async function list(
  args: readonly string[],
  context: LifecycleContext<"list">,
  sessions?: SessionHooks,
): Promise<void> {
  if (args.length !== 0) {
    throw new CogError("usage: cog list");
  }
  await context.lima.list();
  const stale = sessions?.staleNote();
  if (stale) {
    note(stale);
  }
}

export async function disable(
  args: readonly string[],
  context: LifecycleContext<never, "disable">,
): Promise<void> {
  const [name, ...extra] = args;
  if (name === undefined || extra.length > 0) {
    throw new CogError("usage: cog disable NAME");
  }
  await context.gateway().disable(gatewayName(validName(name)));
}

// Once the VM is deleted, cog rm cannot be run again for it, so a failure
// names the command that finishes the job.
async function forgetHerdrMachine(
  context: Pick<Context, "herdr">,
  name: string,
): Promise<void> {
  const herdr = context.herdr();
  if (herdr === null) {
    return;
  }
  const machine = herdrMachine(name);
  try {
    await herdr.remove(machine);
  } catch (error) {
    if (!(error instanceof CogError || error instanceof CommandFailed)) {
      throw error;
    }
    throw new CogError(
      `${name} is deleted, but Herdr may still have its machine ${machine} (${error.message}); run: ${herdr.command} machine rm ${machine}`,
    );
  }
}

export async function remove(
  args: readonly string[],
  context: LifecycleContext<
    "remove" | "hasGatewaySocket" | "exists",
    "disable" | "state"
  > &
    Pick<Context, "herdr">,
  sessions?: SessionHooks,
): Promise<void> {
  const usage = "usage: cog rm NAME [--discard-sessions]";
  const discard = args.includes("--discard-sessions");
  const [first, ...rest] = args.filter((arg) => arg !== "--discard-sessions");
  if (first === undefined || rest.length !== 0 || first.startsWith("-")) {
    throw new CogError(usage);
  }
  const name = validName(first);
  const { base } = context.config;
  if (name === base || name === "cog-base") {
    throw new CogError(`refusing to delete ${name}; cog base rebuilds it`);
  }
  if (!discard && sessions?.configured()) {
    await sessions.save(name);
  }
  const lima = context.lima;
  const gateway = context.gateway();
  // A registration that is already disabled leaves only the name, which a VM
  // made outside cog may have taken, so the VM must still forward to the socket
  // that was registered.
  const retired = gateway.state.retiredSocket(gatewayName(name));
  if (retired !== null && (await lima.hasGatewaySocket(name, retired))) {
    await lima.remove(name);
    await forgetHerdrMachine(context, name);
    say(`cog: ${name} is deleted; its GitHub grants were already disabled.`);
    return;
  }
  const record = await gateway.disable(gatewayName(name), { forRemoval: true });
  if (record) {
    const registered = await lima.hasGatewaySocket(name, record.socket);
    if (registered) {
      await lima.remove(name);
    }
    // A VM that still has the name is not the registered one, and Herdr's
    // machine of that name reaches it. Lima is asked while the device is
    // still pending, so that cog rm can run again if it cannot answer.
    const gone = registered || !(await lima.exists(name));
    await deleteTailscale(context.config.tailscaleFile, record);
    gateway.state.forgetTailscale(record.instanceId);
    if (gone) {
      await forgetHerdrMachine(context, name);
    }
    say(
      `cog: removed the Tailscale device for ${name} and disabled its GitHub grants.`,
    );
    return;
  }
  await lima.remove(name);
  await forgetHerdrMachine(context, name);
  say(`cog: ${name} is deleted and its GitHub grants are disabled.`);
}

const grantUsage =
  "usage: cog grant NAME [OWNER/REPO ...] [--profile read|cog]";

function parseGrant(args: readonly string[]): {
  name: string;
  repositories: string[];
  profile: Profile;
} {
  const [name, ...rest] = args;
  if (name === undefined) {
    throw new CogError(grantUsage);
  }
  const repositories: string[] = [];
  let profile: Profile | undefined;
  const options = rest.values();
  for (const argument of options) {
    if (argument === "--profile" || argument.startsWith("--profile=")) {
      if (profile !== undefined) {
        throw new CogError(grantUsage);
      }
      const value =
        argument === "--profile"
          ? options.next().value
          : argument.slice("--profile=".length);
      if (value !== "read" && value !== "cog") {
        throw new CogError(grantUsage);
      }
      profile = value;
    } else if (argument.startsWith("-")) {
      throw new CogError(grantUsage);
    } else {
      repositories.push(argument);
    }
  }
  return { name, repositories, profile: profile ?? "cog" };
}

export async function grant(
  args: readonly string[],
  context: LifecycleContext<"exists", "grant">,
): Promise<void> {
  const { name: inputName, repositories, profile } = parseGrant(args);
  const name = validName(inputName);
  const { base, githubWebUrl } = context.config;
  if (name === base || name === "cog-base") {
    throw new CogError(`${name} is the base VM; it gets no GitHub access`);
  }
  if (
    repositories.length === 0 ||
    (repositories.length === 1 && repositories[0] === "")
  ) {
    const inferred = await inferRepository(githubWebUrl);
    if (inferred === null) {
      throw new CogError(
        `the current directory has no git origin on ${githubHost(githubWebUrl)}; run cog grant ${name} OWNER/REPO`,
      );
    }
    repositories.splice(0, repositories.length, inferred);
    note(
      `cog: GitHub access for ${inferred}, from the origin of this checkout`,
    );
  }
  for (const repository of repositories) {
    validRepository(repository);
  }
  if (!(await context.lima.exists(name))) {
    throw new CogError(`${name} does not exist`);
  }
  const revision = await context
    .gateway()
    .grant(
      gatewayName(name),
      repositories,
      grantProfiles[profile],
      async (userCode, verificationUri, repository) => {
        await run(["pbcopy"], { stdin: Buffer.from(userCode), quiet: true });
        note(
          `cog: Paste the copied code ${userCode} at ${verificationUri} to authorize ${repository}.`,
        );
        await run(["open", verificationUri]);
      },
    );
  say(`policy revision ${String(revision)}`);
  say(
    `cog: ${name} can now ${profile === "cog" ? "read, push cog branches and open pull requests on" : "read"} ${repositories.join(", ")}.`,
  );
}
