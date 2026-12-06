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
import { mock, test } from "bun:test";
import { Secret } from "../gateway/secret.ts";

class Base {
  ctx: unknown;
  env: unknown;
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }
}

await mock.module("cloudflare:workers", () => ({
  DurableObject: Base,
  WorkerEntrypoint: Base,
}));

const { default: worker, AuthorityDO } = await import("./worker.ts");

const adminToken = "ab".repeat(32);

type WorkerEnv = Parameters<typeof worker.fetch>[1];

function env(token: string | undefined): WorkerEnv {
  return { ADMIN_TOKEN: token } as unknown as WorkerEnv;
}

function health(token: string): Request {
  return new Request("https://worker.example/instances", {
    headers: { authorization: `Bearer ${token}` },
  });
}

test("a missing or short admin token refuses every request with 401", async () => {
  for (const configured of [undefined, "", "short"]) {
    const response = await worker.fetch(health(adminToken), env(configured));
    assert.equal(response.status, 401);
  }
});

test("the admin token compares against the supplied bearer value", async () => {
  const wrong = await worker.fetch(health("cd".repeat(32)), env(adminToken));
  assert.equal(wrong.status, 401);
});

test("the authority reveals the token so that the RPC reply survives cloning", async () => {
  const result = {
    allowed: true,
    requestId: "request-1",
    token: new Secret("access-token"),
    access: "authenticated",
  };
  const authorityObject = Object.create(AuthorityDO.prototype) as {
    state: unknown;
    allow(id: string, classification: unknown): Promise<unknown>;
  };
  authorityObject.state = { allow: () => Promise.resolve(result) };
  const wire = await authorityObject.allow("id", {});
  assert.deepEqual(structuredClone(wire), { ...result, token: "access-token" });
});
