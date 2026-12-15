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

import path from "node:path";
import type { Env } from "./config.ts";
import { CogError } from "./errors.ts";
import { shellWord } from "./names.ts";
import { capture, run } from "./proc.ts";

// The machines of Herdr's core on this Mac, through herdr-core, the CLI that
// Herdr installs (also as hc). add and remove leave its output on the terminal,
// where it says what it did or why it failed.
export interface Herdr {
  // What a shell runs herdr-core by, for a message that says what to run:
  // herdrCommand when PATH has it, or else its path as one sh word.
  readonly command: string;
  machines(): Promise<string[]>;
  add(name: string, via: string): Promise<void>;
  // Resolves to false when Herdr has no machine of that name.
  remove(name: string): Promise<boolean>;
}

export const herdrCommand = "herdr-core";

// The name of the Lima VM's ssh host, which Herdr's own Add machine offers
// when ~/.ssh/config includes Lima's files.
export const herdrMachine = (name: string): string => `lima-${name}`;

// Herdr refuses any other machine name, which a VM name with a capital or of
// more than 27 characters would give.
export const herdrAccepts = (machine: string): boolean =>
  /^[a-z0-9][a-z0-9._-]{0,31}$/u.test(machine);

// Lima's ssh configuration for the VM, in place of the user's, so that the
// connection needs no Include in ~/.ssh/config. Herdr runs this as an sh line
// with the remote command appended, and the app's PATH may lack Homebrew.
export const herdrVia = (sshConfigFile: string, name: string): string =>
  `/usr/bin/ssh -F ${shellWord(sshConfigFile)} ${herdrMachine(name)}`;

function machineNames(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CogError(
      `${herdrCommand} machine ls printed JSON that cog cannot read`,
    );
  }
  const machines =
    parsed && typeof parsed === "object" && "machines" in parsed
      ? parsed.machines
      : undefined;
  if (!Array.isArray(machines)) {
    throw new CogError(`${herdrCommand} machine ls printed no machine list`);
  }
  return machines.map((machine: unknown) => {
    if (
      !machine ||
      typeof machine !== "object" ||
      !("name" in machine) ||
      typeof machine.name !== "string"
    ) {
      throw new CogError(
        `${herdrCommand} machine ls printed a machine without a name`,
      );
    }
    return machine.name;
  });
}

export function createHerdr(
  program: string,
  command: string = herdrCommand,
): Herdr {
  const label = (subcommand: string): { label: string } => ({
    label: `${herdrCommand} machine ${subcommand}`,
  });
  const machines = async (): Promise<string[]> =>
    machineNames(
      await capture([program, "machine", "ls", "--json"], label("ls")),
    );
  return {
    command,
    machines,
    // --install puts this Mac's herdr-core in the guest when the base's is too
    // old for it, where it would otherwise ask.
    add: (name, via) =>
      run(
        [program, "machine", "add", "--via", via, "--name", name, "--install"],
        label("add"),
      ),
    remove: async (name) => {
      if (!(await machines()).includes(name)) {
        return false;
      }
      await run([program, "machine", "rm", name], label("rm"));
      return true;
    },
  };
}

// Herdr installs herdr-core in ~/.local/bin, which PATH may lack, and cog rm
// that finds no Herdr leaves the VM's machine behind without a word. That file
// is looked up by its own path, since a PATH of its directory would be read as
// two directories when HOME holds a colon.
export function findHerdr(env: Env): Herdr | null {
  const onPath = Bun.which(herdrCommand, { PATH: env.PATH ?? "" });
  if (onPath !== null) {
    return createHerdr(path.resolve(onPath));
  }
  const home = env.HOME ?? "";
  const installed =
    home === ""
      ? null
      : Bun.which(path.resolve(home, ".local", "bin", herdrCommand), {
          PATH: "",
        });
  return installed === null
    ? null
    : createHerdr(installed, shellWord(installed));
}
