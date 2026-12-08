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
import { mock, spyOn, test } from "bun:test";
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

const { default: worker, AuthorityDO, Outbound } = await import("./worker.ts");

const adminToken = "ab".repeat(32);

type WorkerEnv = Parameters<typeof worker.fetch>[1];

const instances = [{ id: "instance-1" }];

function env(token: string | undefined): WorkerEnv {
  const authorityStub = { instances: () => Promise.resolve(instances) };
  return {
    ADMIN_TOKEN: token,
    AUTHORITY: { idFromName: () => "global", get: () => authorityStub },
  } as unknown as WorkerEnv;
}

function health(token: string): Request {
  return new Request("https://worker.example/instances", {
    headers: { authorization: `Bearer ${token}` },
  });
}

test("a missing or short admin token refuses every request with 401", async () => {
  for (const configured of [undefined, "", "short", "x".repeat(31)]) {
    for (const supplied of [adminToken, configured ?? ""]) {
      const response = await worker.fetch(health(supplied), env(configured));
      assert.equal(response.status, 401);
    }
  }
});

test("the admin token compares against the supplied bearer value", async () => {
  const wrong = await worker.fetch(health("cd".repeat(32)), env(adminToken));
  assert.equal(wrong.status, 401);
  for (const token of [adminToken, "x".repeat(32)]) {
    const accepted = await worker.fetch(health(token), env(token));
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), instances);
  }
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

test("the outbound entrypoint wraps the token that the authority replied with and sends it to GitHub", async () => {
  const instanceId = "01234567-89ab-4cde-8fab-0123456789ab";
  const finished: (number | null)[] = [];
  const authorityStub = {
    allow: () =>
      Promise.resolve({
        allowed: true,
        requestId: "request-1",
        token: "access-token",
        access: "authenticated",
      }),
    deny: () => Promise.resolve("request-1"),
    finish: (_id: string, status: number | null) => {
      finished.push(status);
      return Promise.resolve();
    },
  };
  const outbound = new Outbound(
    { props: { instanceId } } as unknown as ConstructorParameters<
      typeof Outbound
    >[0],
    {
      AUTHORITY: { idFromName: () => "global", get: () => authorityStub },
    } as unknown as WorkerEnv,
  );
  const sent: (string | null)[] = [];
  const upstream = spyOn(globalThis, "fetch").mockImplementation(((
    request: Request,
  ) => {
    sent.push(request.headers.get("authorization"));
    return Promise.resolve(new Response("ok"));
  }) as unknown as typeof fetch);
  try {
    const response = await outbound.fetch(
      new Request(
        "https://github.com/shields/dotfiles.git/info/refs?service=git-upload-pack",
      ),
    );
    assert.equal(response.status, 200);
  } finally {
    upstream.mockRestore();
  }
  assert.deepEqual(sent, [`Basic ${btoa("x-access-token:access-token")}`]);
  assert.deepEqual(finished, [200]);
});

const uuid = "01234567-89ab-4cde-8fab-0123456789ab";
const goodKey = `lima/${uuid}/.claude/projects/-home-u-src-x/s.jsonl.age`;

class FakeBucket {
  readonly store = new Map<string, { bytes: Uint8Array; uploaded: Date }>();
  puts = 0;

  async put(key: string, value: ReadableStream | null): Promise<void> {
    this.puts += 1;
    const bytes = new Uint8Array(await new Response(value).arrayBuffer());
    this.store.set(key, { bytes, uploaded: new Date(1_700_000_000_000) });
  }

  get(key: string): Promise<unknown> {
    const entry = this.store.get(key);
    return Promise.resolve(
      entry && {
        body: new Response(entry.bytes.slice().buffer).body,
        size: entry.bytes.length,
        httpEtag: `"${String(entry.bytes.length)}"`,
      },
    );
  }

  list(options: {
    prefix?: string;
    cursor?: string;
    limit: number;
  }): Promise<unknown> {
    const keys = [...this.store.keys()]
      .filter((key) => key.startsWith(options.prefix ?? ""))
      .toSorted((a, b) => a.localeCompare(b));
    const start = options.cursor ? keys.indexOf(options.cursor) + 1 : 0;
    const page = keys.slice(start, start + 2);
    const truncated = start + 2 < keys.length;
    return Promise.resolve({
      objects: page.map((key) => ({
        key,
        size: this.store.get(key)?.bytes.length,
        httpEtag: `"e-${String(key.length)}"`,
        uploaded: this.store.get(key)?.uploaded,
      })),
      truncated,
      cursor: truncated ? page.at(-1) : undefined,
    });
  }
}

function sessionsEnv(bucket: FakeBucket): WorkerEnv {
  return {
    ADMIN_TOKEN: adminToken,
    SESSIONS: bucket,
  } as unknown as WorkerEnv;
}

function sessionRequest(
  path: string,
  init: { method?: string; body?: string; length?: string | null } = {},
): Request {
  const headers: Record<string, string> = {
    authorization: `Bearer ${adminToken}`,
  };
  const body = init.body;
  const length =
    init.length === undefined && body !== undefined
      ? String(new TextEncoder().encode(body).length)
      : init.length;
  if (length) {
    headers["content-length"] = length;
  }
  return new Request(`https://worker.example${path}`, {
    method: init.method ?? "GET",
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

test("session routes require the admin token", async () => {
  const bucket = new FakeBucket();
  for (const method of ["GET", "PUT"]) {
    const response = await worker.fetch(
      new Request(`https://worker.example/sessions/objects/${goodKey}`, {
        method,
        ...(method === "PUT" ? { body: "x" } : {}),
      }),
      sessionsEnv(bucket),
    );
    assert.equal(response.status, 401);
  }
  assert.equal(bucket.puts, 0);
});

test("session object keys are validated", async () => {
  const bucket = new FakeBucket();
  const base = `lima/${uuid}`;
  const good = [
    goodKey,
    `cloudflare/${uuid}/sessions.json.age`,
    `${base}/.codex/sessions/2026/12/07/rollout-a=b,c+d@e.jsonl.zst.age`,
    `${base}/-x/a..b.age`,
  ];
  const bad = [
    `${base}/a.txt`,
    `${base}/a.age/`,
    `${base}//a.age`,
    `${base}/x//a.age`,
    `${base}/../a.age`,
    `${base}/x/%2e%2e/%2e%2e/a.age`,
    `${base}/a%2fb%2f%2e%2e%2fc.age`,
    `${base}/a%2f..%2fc.age`,
    `${base}/a%20b.age`,
    `${base}/a%zz.age`,
    `${base}/a%00.age`,
    `lima/${uuid.toUpperCase()}/a.age`,
    `lima/${uuid.slice(1)}/a.age`,
    `other/${uuid}/a.age`,
    `${base}/${"a".repeat(1100)}.age`,
    `lima/${uuid}`,
    "",
  ];
  for (const key of good) {
    const response = await worker.fetch(
      sessionRequest(`/sessions/objects/${key}`, { method: "PUT", body: "x" }),
      sessionsEnv(bucket),
    );
    assert.equal(response.status, 204, key);
  }
  for (const key of bad) {
    const response = await worker.fetch(
      sessionRequest(`/sessions/objects/${key}`, { method: "PUT", body: "x" }),
      sessionsEnv(bucket),
    );
    assert.ok([403, 404].includes(response.status), key);
  }
  assert.equal(bucket.puts, good.length);
});

test("a query on an object route is refused", async () => {
  const bucket = new FakeBucket();
  for (const method of ["GET", "PUT"]) {
    const response = await worker.fetch(
      sessionRequest(`/sessions/objects/${goodKey}?x=1`, { method, body: "x" }),
      sessionsEnv(bucket),
    );
    assert.equal(response.status, 404);
  }
  assert.equal(bucket.puts, 0);
});

test("a session upload needs a Content-Length of 1 to 100 MiB", async () => {
  const bucket = new FakeBucket();
  const path = `/sessions/objects/${goodKey}`;
  for (const length of [
    null,
    "0",
    "-1",
    "1e3",
    "abc",
    "104857601",
    "1".repeat(12),
  ]) {
    const response = await worker.fetch(
      sessionRequest(path, { method: "PUT", body: "x", length }),
      sessionsEnv(bucket),
    );
    assert.equal(response.status, 403, String(length));
    assert.deepEqual(await response.json(), {
      error: "session object size is missing or too large",
    });
  }
  const empty = await worker.fetch(
    sessionRequest(path, { method: "PUT" }),
    sessionsEnv(bucket),
  );
  assert.equal(empty.status, 403);
  assert.equal(bucket.puts, 0);
});

test("a session object round-trips through put and get", async () => {
  const bucket = new FakeBucket();
  const path = `/sessions/objects/${goodKey}`;
  const missing = await worker.fetch(sessionRequest(path), sessionsEnv(bucket));
  assert.equal(missing.status, 404);
  for (const body of ["first", "second, longer"]) {
    const put = await worker.fetch(
      sessionRequest(path, { method: "PUT", body }),
      sessionsEnv(bucket),
    );
    assert.equal(put.status, 204);
    const got = await worker.fetch(sessionRequest(path), sessionsEnv(bucket));
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "application/octet-stream");
    assert.equal(got.headers.get("content-length"), String(body.length));
    assert.equal(got.headers.get("etag"), `"${String(body.length)}"`);
    assert.equal(await got.text(), body);
  }
});

test("listing session objects filters by prefix and pages by cursor", async () => {
  const bucket = new FakeBucket();
  const other = "11111111-89ab-4cde-8fab-0123456789ab";
  const keys = [
    `lima/${uuid}/a.age`,
    `lima/${uuid}/b.age`,
    `lima/${uuid}/c.age`,
    `lima/${other}/d.age`,
  ];
  for (const key of keys) {
    await worker.fetch(
      sessionRequest(`/sessions/objects/${key}`, { method: "PUT", body: "x" }),
      sessionsEnv(bucket),
    );
  }
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const query: string = new URLSearchParams({
      prefix: `lima/${uuid}/`,
      ...(cursor ? { cursor } : {}),
    }).toString();
    const response = await worker.fetch(
      sessionRequest(`/sessions/objects?${query}`),
      sessionsEnv(bucket),
    );
    assert.equal(response.status, 200);
    const page = await response.json<{
      objects: { key: string; size: number; etag: string; uploaded: string }[];
      cursor: string | null;
    }>();
    for (const object of page.objects) {
      assert.equal(object.size, 1);
      assert.equal(object.uploaded, "2023-11-14T22:13:20.000Z");
      assert.match(object.etag, /^"e-/);
      seen.push(object.key);
    }
    cursor = page.cursor;
  } while (cursor);
  assert.deepEqual(seen, keys.slice(0, 3));
  const all = await worker.fetch(
    sessionRequest("/sessions/objects"),
    sessionsEnv(bucket),
  );
  const first = await all.json<{ cursor: string | null }>();
  assert.equal(first.cursor, `lima/${uuid}/b.age`);
});

test("listing refuses bad prefixes and other parameters", async () => {
  const bucket = new FakeBucket();
  for (const query of [
    "prefix=lima/../x",
    "prefix=lima//x",
    "prefix=a%20b",
    "prefix=./",
  ]) {
    const response = await worker.fetch(
      sessionRequest(`/sessions/objects?${query}`),
      sessionsEnv(bucket),
    );
    assert.equal(response.status, 403, query);
  }
  for (const query of ["limit=1", "prefix=lima/&prefix=x", "delimiter=/"]) {
    const response = await worker.fetch(
      sessionRequest(`/sessions/objects?${query}`),
      sessionsEnv(bucket),
    );
    assert.equal(response.status, 404, query);
  }
});

test("session routes have no delete and no other methods", async () => {
  const bucket = new FakeBucket();
  for (const path of [`/sessions/objects/${goodKey}`, "/sessions/objects"]) {
    for (const method of ["DELETE", "POST", "PATCH"]) {
      const response = await worker.fetch(
        sessionRequest(path, { method, body: "x" }),
        sessionsEnv(bucket),
      );
      assert.equal(response.status, 405, `${method} ${path}`);
    }
  }
  const put = await worker.fetch(
    sessionRequest("/sessions/objects", { method: "PUT", body: "x" }),
    sessionsEnv(bucket),
  );
  assert.equal(put.status, 405);
  const other = await worker.fetch(
    sessionRequest("/sessions/other"),
    sessionsEnv(bucket),
  );
  assert.equal(other.status, 404);
});
