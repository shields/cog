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

import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import { CogError } from "./errors.ts";
import { Secret } from "../gateway/secret.ts";

export function origin(address: string): string {
  const url = URL.parse(address);
  if (
    url?.protocol !== "https:" ||
    address !== address.trim() ||
    !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(address)
  ) {
    throw new CogError("Cloudflare URL must be a bare HTTPS origin");
  }
  return url.origin;
}

export function readConfigFile(file: string, message: string): string {
  try {
    if (statSync(file).isFile()) {
      return readFileSync(file, "utf8").trim();
    }
  } catch {
    throw new CogError(message);
  }
  throw new CogError(message);
}

export function cloudFetch(
  url: string,
  init: BunFetchRequestInit,
): Promise<Response> {
  return fetch(url, {
    ...init,
    verbose: false,
    tls: { ...init.tls, rejectUnauthorized: true },
  });
}

export interface Connection {
  readonly endpoint: string;
  readonly token: Secret;
  readonly tokenFile: string;
}

export function configDirectory(config: Config): string {
  return path.join(config.home, ".config", "cog");
}

export function connectionFiles(config: Config): {
  urlFile: string;
  tokenFile: string;
} {
  return {
    urlFile: path.join(configDirectory(config), "cloudflare-url"),
    tokenFile: path.join(
      config.home,
      ".config",
      "secrets",
      "cog",
      "cloudflare-admin-token",
    ),
  };
}

export function readConnection(urlFile: string, tokenFile: string): Connection {
  const endpoint = origin(
    readConfigFile(
      urlFile,
      `cannot read ${urlFile}; save the Worker URL that cloudflare/deploy.sh prints with cog cloud config https://cog-agent.SUBDOMAIN.workers.dev`,
    ),
  );
  const token = new Secret(
    readConfigFile(
      tokenFile,
      `cannot read ${tokenFile}; cloudflare/deploy.sh writes it`,
    ),
  );
  if (!/^[0-9a-f]{64}$/.test(token.reveal())) {
    throw new CogError("Cloudflare admin token file is invalid");
  }
  return { endpoint, token, tokenFile };
}

export const tokenRefused = (connection: Connection): string =>
  `the Worker at ${connection.endpoint} refused the admin token in ${connection.tokenFile}; run cloudflare/deploy.sh, which gives the Worker that token`;
