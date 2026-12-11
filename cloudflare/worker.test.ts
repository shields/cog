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

const { AgentContainer } = await import("./worker.ts");

const minute = 60_000;

class FakeStorage {
  readonly values = new Map<string, unknown>();
  alarm: number | null = null;

  get<T>(key: string): Promise<T | undefined> {
    return Promise.resolve(this.values.get(key) as T | undefined);
  }

  put(key: string | Record<string, unknown>, value?: unknown): Promise<void> {
    const entries = typeof key === "string" ? { [key]: value } : key;
    for (const [name, entry] of Object.entries(entries)) {
      this.values.set(name, entry);
    }
    return Promise.resolve();
  }

  delete(key: string): Promise<boolean> {
    return Promise.resolve(this.values.delete(key));
  }

  getAlarm(): Promise<number | null> {
    return Promise.resolve(this.alarm);
  }

  setAlarm(time: number): Promise<void> {
    this.alarm = time;
    return Promise.resolve();
  }

  deleteAlarm(): Promise<void> {
    this.alarm = null;
    return Promise.resolve();
  }
}

class FakeContainer {
  running = true;
  check: number | Error = 10;
  readonly images = { base: "image" };
  readonly started: unknown[] = [];
  readonly destroyed: unknown[] = [];
  readonly timeouts: number[] = [];
  readonly commands: string[][] = [];

  start(options: unknown): void {
    this.started.push(options);
    this.running = true;
  }

  destroy(reason: unknown): Promise<void> {
    this.destroyed.push(reason);
    this.running = false;
    return Promise.resolve();
  }

  setInactivityTimeout(duration: number): Promise<void> {
    this.timeouts.push(duration);
    return Promise.resolve();
  }

  interceptAllOutboundHttp(): Promise<void> {
    return Promise.resolve();
  }

  interceptOutboundHttps(): Promise<void> {
    return Promise.resolve();
  }

  exec(command: string[]): Promise<unknown> {
    this.commands.push(command);
    const { check } = this;
    return check instanceof Error
      ? Promise.reject(check)
      : Promise.resolve({
          output: () =>
            Promise.resolve({
              exitCode: check,
              stdout: new ArrayBuffer(0),
              stderr: new TextEncoder().encode("check failed").buffer,
            }),
        });
  }
}

function agentContainer(container: FakeContainer) {
  const storage = new FakeStorage();
  const pending: Promise<unknown>[] = [];
  const ctx = {
    id: { name: uuid },
    storage,
    container,
    exports: { Outbound: () => ({}) },
    blockConcurrencyWhile: (work: () => Promise<unknown>) => {
      const done = work();
      pending.push(done);
      return done;
    },
  };
  const authorityStub = {
    instance: () => Promise.resolve({ disabled: false }),
  };
  const object = new AgentContainer(
    ctx as unknown as ConstructorParameters<typeof AgentContainer>[0],
    {
      AUTHORITY: { idFromName: () => "global", get: () => authorityStub },
    } as unknown as ConstructorParameters<typeof AgentContainer>[1],
  );
  return { object, storage, settled: () => Promise.all(pending) };
}

function clock(start: number) {
  let now = start;
  const spy = spyOn(Date, "now").mockImplementation(() => now);
  return {
    advance(ms: number) {
      now += ms;
    },
    get now() {
      return now;
    },
    restore() {
      spy.mockRestore();
    },
  };
}

test("start gives the container 4 vCPU and 12 GiB, the backstop, a first use and an alarm", async () => {
  const time = clock(1_000_000);
  try {
    const container = new FakeContainer();
    container.running = false;
    const { object, storage } = agentContainer(container);
    await object.start();
    assert.deepEqual((container.started[0] as { instance: unknown }).instance, {
      vcpu: 4,
      memoryMib: 12_288,
      diskMb: 20_000,
    });
    assert.deepEqual(container.timeouts, [21_600_000]);
    assert.equal(storage.values.get("lastUse"), time.now);
    assert.equal(storage.values.get("started"), time.now);
    assert.equal(storage.alarm, time.now + 5 * minute);

    time.advance(minute);
    await storage.deleteAlarm();
    await object.start();
    assert.equal(container.started.length, 1);
    assert.equal(storage.values.get("lastUse"), time.now);
    assert.equal(storage.values.get("started"), time.now - minute);
    assert.equal(storage.alarm, time.now + 5 * minute);
  } finally {
    time.restore();
  }
});

test("the alarm keeps a container in use, stops one idle for an hour, and checks again in five minutes", async () => {
  const time = clock(1_000_000);
  try {
    const container = new FakeContainer();
    const { object, storage } = agentContainer(container);
    await storage.put("lastUse", time.now);

    container.check = 0;
    time.advance(90 * minute);
    await object.alarm();
    assert.deepEqual(container.commands, [
      ["/usr/local/lib/cog/cloudflare/in-use.sh"],
    ]);
    assert.deepEqual(container.timeouts, [21_600_000, 21_600_000]);
    assert.equal(storage.values.get("lastUse"), time.now);
    assert.equal(storage.alarm, time.now + 5 * minute);
    assert.deepEqual(container.destroyed, []);

    container.check = 10;
    time.advance(59 * minute);
    await object.alarm();
    assert.deepEqual(container.destroyed, []);
    assert.equal(storage.alarm, time.now + 5 * minute);

    time.advance(minute);
    await object.alarm();
    assert.deepEqual(container.destroyed, ["idle"]);
    assert.equal(storage.alarm, null);
    assert.equal(storage.values.has("started"), false);

    await object.alarm();
    assert.equal(storage.alarm, null);
    assert.equal(container.destroyed.length, 1);
  } finally {
    time.restore();
  }
});

test("a model request counts as use, and a stopped container records none", async () => {
  const time = clock(1_000_000);
  try {
    const container = new FakeContainer();
    const { object, storage } = agentContainer(container);
    await storage.put("lastUse", time.now);
    time.advance(50 * minute);
    await object.used();
    time.advance(50 * minute);
    await object.alarm();
    assert.deepEqual(container.destroyed, []);

    container.running = false;
    storage.values.clear();
    await object.used();
    assert.equal(storage.values.has("lastUse"), false);
  } finally {
    time.restore();
  }
});

test("a failed in-use check is neither use nor idleness: the backstop's six hours apply", async () => {
  for (const failure of [1, 2, 127, new Error("exec failed")]) {
    const time = clock(1_000_000);
    const errors = spyOn(console, "error").mockReturnValue();
    try {
      const container = new FakeContainer();
      container.check = failure;
      const { object, storage } = agentContainer(container);
      await storage.put("lastUse", time.now);
      time.advance(5 * 60 * minute);
      await object.alarm();
      assert.deepEqual(container.destroyed, [], String(failure));
      assert.equal(storage.values.get("lastUse"), 1_000_000);
      assert.ok(errors.mock.calls.length > 0);
      if (typeof failure === "number") {
        assert.deepEqual(errors.mock.calls[0], [
          "the in-use check failed",
          uuid,
          failure,
          "check failed",
        ]);
      }
      time.advance(60 * minute);
      await object.alarm();
      assert.deepEqual(container.destroyed, ["idle"], String(failure));
    } finally {
      errors.mockRestore();
      time.restore();
    }
  }
});

test("a container with no recorded use gets an hour from the first alarm", async () => {
  const time = clock(1_000_000);
  try {
    const container = new FakeContainer();
    const { object, storage } = agentContainer(container);
    await object.alarm();
    assert.equal(storage.values.get("lastUse"), time.now);
    assert.deepEqual(container.destroyed, []);
  } finally {
    time.restore();
  }
});

test("a restarted object over a running container sets the backstop and an alarm if none is set", async () => {
  const time = clock(1_000_000);
  try {
    const container = new FakeContainer();
    const { storage, settled } = agentContainer(container);
    await settled();
    assert.deepEqual(container.timeouts, [21_600_000]);
    assert.equal(storage.alarm, time.now + 5 * minute);
  } finally {
    time.restore();
  }
});

test("stop removes the alarm and destroys the container", async () => {
  const container = new FakeContainer();
  const { object, storage, settled } = agentContainer(container);
  await settled();
  assert.notEqual(storage.alarm, null);
  await storage.put("started", 1);
  await object.stop();
  assert.equal(storage.alarm, null);
  assert.equal(storage.values.has("started"), false);
  assert.deepEqual(container.destroyed, ["VM removed"]);
});

test("the outbound entrypoint reports model requests as use at most once a minute", async () => {
  const time = clock(1_000_000);
  const upstream = spyOn(globalThis, "fetch").mockImplementation((() =>
    Promise.resolve(new Response("ok"))) as unknown as typeof fetch);
  try {
    const instanceId = "11111111-89ab-4cde-8fab-0123456789ab";
    const used: string[] = [];
    const waited: Promise<unknown>[] = [];
    const outbound = new Outbound(
      {
        props: { instanceId },
        waitUntil: (promise: Promise<unknown>) => waited.push(promise),
      } as unknown as ConstructorParameters<typeof Outbound>[0],
      {
        AUTHORITY: { idFromName: () => "global", get: () => ({}) },
        AGENTS: {
          idFromName: (name: string) => name,
          get: (id: string) => ({
            used: () => {
              used.push(id);
              return Promise.resolve();
            },
          }),
        },
      } as unknown as WorkerEnv,
    );
    const model = () =>
      new Request("https://api.anthropic.com/v1/messages?beta=true", {
        method: "POST",
        body: "{}",
      });
    await outbound.fetch(model());
    await outbound.fetch(model());
    await outbound.fetch(
      new Request("https://api.anthropic.com/api/event_logging/batch", {
        method: "POST",
        body: "{}",
      }),
    );
    await outbound.fetch(new Request("https://example.com/"));
    assert.deepEqual(used, [instanceId]);
    time.advance(minute);
    await outbound.fetch(
      new Request("https://chatgpt.com/backend-api/codex/responses", {
        method: "POST",
        body: "{}",
      }),
    );
    await Promise.all(waited);
    assert.deepEqual(used, [instanceId, instanceId]);
  } finally {
    upstream.mockRestore();
    time.restore();
  }
});

test("a use report that fails is logged and the next model request reports again", async () => {
  const time = clock(5_000_000);
  const upstream = spyOn(globalThis, "fetch").mockImplementation((() =>
    Promise.resolve(new Response("ok"))) as unknown as typeof fetch);
  const errors = spyOn(console, "error").mockReturnValue();
  try {
    const instanceId = "22222222-89ab-4cde-8fab-0123456789ab";
    let calls = 0;
    const waited: Promise<unknown>[] = [];
    const outbound = new Outbound(
      {
        props: { instanceId },
        waitUntil: (promise: Promise<unknown>) => waited.push(promise),
      } as unknown as ConstructorParameters<typeof Outbound>[0],
      {
        AUTHORITY: { idFromName: () => "global", get: () => ({}) },
        AGENTS: {
          idFromName: (name: string) => name,
          get: () => ({
            used: () => {
              calls += 1;
              return calls === 1
                ? Promise.reject(new Error("overloaded"))
                : Promise.resolve();
            },
          }),
        },
      } as unknown as WorkerEnv,
    );
    const model = () =>
      new Request("https://api.anthropic.com/v1/messages", {
        method: "POST",
        body: "{}",
      });
    await outbound.fetch(model());
    await Promise.all(waited);
    assert.deepEqual(errors.mock.calls[0], [
      "cannot record container use",
      instanceId,
      "Error: overloaded",
    ]);
    await outbound.fetch(model());
    await Promise.all(waited);
    assert.equal(calls, 2);
  } finally {
    errors.mockRestore();
    upstream.mockRestore();
    time.restore();
  }
});

test("a container in use is stopped 20 hours after it started", async () => {
  const time = clock(1_000_000);
  try {
    const container = new FakeContainer();
    container.running = false;
    const { object, storage } = agentContainer(container);
    await object.start();
    container.check = 0;
    time.advance(20 * 60 * minute - minute);
    await object.used();
    await object.start();
    await object.alarm();
    assert.deepEqual(container.destroyed, []);
    time.advance(minute);
    await object.alarm();
    assert.deepEqual(container.destroyed, ["age limit"]);
    assert.equal(storage.alarm, null);
    assert.equal(storage.values.has("started"), false);
  } finally {
    time.restore();
  }
});

test("a container started before the age limit existed gets 20 hours from its first alarm", async () => {
  const time = clock(1_000_000);
  try {
    const container = new FakeContainer();
    container.check = 0;
    const { object, storage } = agentContainer(container);
    await object.alarm();
    assert.equal(storage.values.get("started"), time.now);
    time.advance(20 * 60 * minute);
    await object.alarm();
    assert.deepEqual(container.destroyed, ["age limit"]);
  } finally {
    time.restore();
  }
});
