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

import { Secret } from "../gateway/secret.ts";
import { CogError, CommandFailed } from "./errors.ts";
import { capture, run } from "./proc.ts";

export const keychainService = "dev.msrl.cog.sessions";
export const keychainAccount = "age-identity";

export interface Keychain {
  // The item as it is stored, which may not be an age identity.
  load(): Promise<Secret | null>;
  store(identity: Secret): Promise<void>;
}

const security = "/usr/bin/security";
const itemNotFound = 44;

// The identity goes to security -i on standard input, never in an argument.
// The store reads the item back and compares, so that a command that exits 0
// without storing it is an error.
export function macKeychain(program: string = security): Keychain {
  const load = async (): Promise<Secret | null> => {
    let text: string;
    try {
      text = await capture(
        [
          program,
          "find-generic-password",
          "-s",
          keychainService,
          "-a",
          keychainAccount,
          "-w",
        ],
        { label: "security find-generic-password", quiet: true },
      );
    } catch (error) {
      if (error instanceof CommandFailed && error.status === itemNotFound) {
        return null;
      }
      throw error;
    }
    return new Secret(text.trim());
  };
  return {
    load: async () => {
      try {
        return await load();
      } catch (error) {
        if (error instanceof CommandFailed) {
          throw new CogError("cannot read the age identity from the keychain");
        }
        throw error;
      }
    },
    store: async (identity) => {
      try {
        await run([program, "-i"], {
          label: "security",
          quiet: true,
          stdin: Buffer.from(
            `add-generic-password -U -s ${keychainService} -a ${keychainAccount} -w ${identity.reveal()}\n`,
          ),
        });
      } catch (error) {
        if (error instanceof CommandFailed) {
          throw new CogError("cannot store the age identity in the keychain");
        }
        throw error;
      }
      let stored: Secret | null = null;
      try {
        stored = await load();
      } catch {
        // The comparison below fails, and says so.
      }
      if (stored?.reveal() !== identity.reveal()) {
        throw new CogError("cannot store the age identity in the keychain");
      }
    },
  };
}
