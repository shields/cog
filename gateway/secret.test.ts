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
import { format, inspect } from "node:util";
import { test } from "bun:test";
import { Secret } from "./secret.ts";

const value = "ghu_not-a-real-token";

test("only reveal() gives the value", () => {
  assert.equal(new Secret(value).reveal(), value);
});

test("string conversions, inspection and formatting redact the value", () => {
  const secret = new Secret(value);
  const renderings = [
    String(secret),
    // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
    `x${secret}`,
    // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
    "x" + secret,
    inspect(secret),
    inspect({ nested: { secret } }, { depth: 10 }),
    Bun.inspect(secret),
    Bun.inspect({ nested: [secret] }),
    format("%s %o %O %j", secret, secret, secret, { other: 1 }),
    new Error(String(secret)).message,
    Object.keys(secret).join(","),
    // eslint-disable-next-line @typescript-eslint/no-misused-spread
    JSON.stringify({ ...secret }),
  ];
  for (const rendering of renderings) {
    assert.ok(!rendering.includes(value), rendering);
  }
  assert.equal(String(secret), "[redacted]");
  assert.equal(inspect(secret), "Secret([redacted])");
});

test("Buffer.from refuses a Secret instead of encoding the placeholder", () => {
  const secret = new Secret(value);
  // @ts-expect-error a Secret must not satisfy WithImplicitCoercion<string>
  assert.throws(() => Buffer.from(secret), TypeError);
});

test("JSON serialization throws instead of writing a placeholder", () => {
  const secret = new Secret(value);
  assert.throws(() => JSON.stringify(secret), TypeError);
  assert.throws(() => JSON.stringify({ token: secret }), /call reveal\(\)/);
  assert.throws(() => format("%j", { token: secret }), TypeError);
});

test("a structured clone keeps no value", () => {
  const clone: unknown = structuredClone(new Secret(value));
  assert.ok(!Bun.inspect(clone).includes(value));
  assert.ok(!(clone instanceof Secret));
});
