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

import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import * as age from "age-encryption";
import { Secret } from "../gateway/secret.ts";
import { configDirectory } from "./cloud-connection.ts";
import type { Config } from "./config.ts";
import { CogError } from "./errors.ts";
import { toBytes, writeSecretFile } from "./secrets.ts";

const identityPattern =
  /^AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}$/;
const recipientPattern = /^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;

export async function generateIdentity(): Promise<Secret> {
  return new Secret(await age.generateX25519Identity());
}

// The text is one line that may carry whitespace at its ends. The message is
// fixed, since the text may be a mistyped secret.
export async function parseIdentity(text: string): Promise<Secret> {
  const identity = text.trim();
  if (!identityPattern.test(identity)) {
    throw new CogError("not an age identity (AGE-SECRET-KEY-1...)");
  }
  try {
    await age.identityToRecipient(identity);
  } catch {
    throw new CogError("not an age identity (AGE-SECRET-KEY-1...)");
  }
  return new Secret(identity);
}

export async function recipientOf(identity: Secret): Promise<string> {
  return await age.identityToRecipient(identity.reveal());
}

export function validRecipient(text: string): string {
  const recipient = text.trim();
  if (!recipientPattern.test(recipient)) {
    throw new CogError("the sessions recipient is not an age recipient");
  }
  return recipient;
}

export async function encrypt(
  plaintext: Uint8Array,
  recipient: string,
): Promise<Uint8Array> {
  const encrypter = new age.Encrypter();
  encrypter.addRecipient(recipient);
  return await encrypter.encrypt(plaintext);
}

export async function decrypt(
  ciphertext: Uint8Array,
  identity: Secret,
): Promise<Uint8Array> {
  const decrypter = new age.Decrypter();
  decrypter.addIdentity(identity.reveal());
  try {
    return await decrypter.decrypt(ciphertext, "uint8array");
  } catch {
    throw new CogError("cannot decrypt an object with the keychain identity");
  }
}

export function recipientFile(config: Config): string {
  return path.join(configDirectory(config), "sessions-recipient");
}

export function isConfigured(config: Config): boolean {
  try {
    lstatSync(recipientFile(config));
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      return false;
    }
    throw new CogError(`cannot look at ${recipientFile(config)}`);
  }
}

export function readRecipient(config: Config): string | null {
  if (!isConfigured(config)) {
    return null;
  }
  try {
    return validRecipient(readFileSync(recipientFile(config), "utf8"));
  } catch (error) {
    if (error instanceof CogError) {
      throw new CogError(
        `${error.message}; fix ${recipientFile(config)} or run cog sessions key import`,
      );
    }
    throw new CogError(`cannot read ${recipientFile(config)}`);
  }
}

export function writeRecipient(config: Config, recipient: string): void {
  writeSecretFile(recipientFile(config), toBytes(`${recipient}\n`));
}
