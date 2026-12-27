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
import { test } from "bun:test";
import { compareCodeUnits } from "../gateway/policy.ts";
import { CloudAuthority, type Fetch } from "./authority.ts";

const now = Math.floor(Date.now() / 1000);

class MemoryStorage {
  private values = new Map<string, unknown>();

  get<T>(key: string): Promise<T | undefined> {
    return Promise.resolve(
      structuredClone(this.values.get(key)) as T | undefined,
    );
  }

  put(key: string, value: unknown): Promise<void> {
    this.values.set(key, structuredClone(value));
    return Promise.resolve();
  }

  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  delete(input: string | string[]): Promise<boolean | number> {
    return Array.isArray(input)
      ? Promise.resolve(
          input.reduce(
            (count, key) => count + Number(this.values.delete(key)),
            0,
          ),
        )
      : Promise.resolve(this.values.delete(input));
  }

  list<T>(options: {
    prefix?: string;
    reverse?: boolean;
    limit?: number;
    startAfter?: string;
  }): Promise<Map<string, T>> {
    const keys = [...this.values.keys()]
      .filter(
        (key) =>
          key.startsWith(options.prefix ?? "") &&
          (options.startAfter === undefined || key > options.startAfter),
      )
      .toSorted(compareCodeUnits);
    if (options.reverse) {
      keys.reverse();
    }
    return Promise.resolve(
      new Map(
        keys
          .slice(0, options.limit)
          .map((key) => [key, structuredClone(this.values.get(key)) as T]),
      ),
    );
  }

  async transaction<T>(
    work: (transaction: DurableObjectTransaction) => Promise<T>,
  ): Promise<T> {
    const snapshot = new MemoryStorage();
    snapshot.values = new Map(this.values);
    const result = await work(snapshot as unknown as DurableObjectTransaction);
    this.values = snapshot.values;
    return result;
  }
}

function authority(
  request: Fetch = () => Promise.resolve(new Response(null, { status: 200 })),
  storage = new MemoryStorage(),
): CloudAuthority {
  return new CloudAuthority(
    storage as unknown as DurableObjectStorage,
    "Iv23lim5x4MdkNNgv28z",
    request,
  );
}

function authorization() {
  return {
    repository: "shields/dotfiles",
    accessToken: "access-token",
    accessExpiresAt: now + 3600,
    refreshToken: "refresh-token",
    refreshExpiresAt: now + 86_400,
  };
}

test("live grants and revocations use immutable VM IDs", async () => {
  const state = authority();
  await state.installAuthorization(authorization());
  const instance = await state.register("work", "owner");
  const granted = await state.update(
    instance.id,
    0,
    { "shields/dotfiles": { read: true, pushCogBranches: true } },
    "owner",
  );
  assert.equal(granted.revision, 1);
  const read = await state.allow(instance.id, {
    repository: "shields/dotfiles",
    operation: "api.read",
    refs: [],
  });
  assert.equal(read.allowed, true);
  assert.ok(read.allowed);
  assert.equal(read.token?.reveal(), "access-token");
  await state.finish(read.requestId, 200, 12, "completed");
  assert.equal((await state.logs(instance.id))[0]?.upstreamStatus, 200);

  await state.update(instance.id, 1, {}, "owner");
  const revoked = await state.allow(instance.id, {
    repository: "shields/dotfiles",
    operation: "git.push",
    refs: [`refs/heads/cog/${instance.id}/work`],
  });
  assert.deepEqual(revoked, {
    allowed: false,
    reason: "repository is not granted to this VM",
  });
  await state.disable(instance.id, "owner");
  const replacement = await state.register("work", "owner");
  assert.notEqual(replacement.id, instance.id);
  assert.deepEqual(replacement.grants, {});
  const events = await state.events(instance.id);
  assert.equal(events.length, 4);
  assert.deepEqual(events.find((event) => event.newRevision === 1)?.changes, {
    previous: {},
    current: { "shields/dotfiles": { read: true, pushCogBranches: true } },
  });
});

test("an authorization is verified with its access token before it is stored", async () => {
  const seen: { url: string; authorization: string | null }[] = [];
  const state = authority((input, init) => {
    seen.push({
      url:
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return Promise.resolve(new Response(null, { status: 200 }));
  });
  await state.installAuthorization(authorization());
  assert.deepEqual(seen, [
    {
      url: "https://api.github.com/repos/shields/dotfiles",
      authorization: "Bearer access-token",
    },
  ]);
});

test("refresh is shared across concurrent calls and never appears in logs", async () => {
  let refreshes = 0;
  const bodies: string[] = [];
  const request = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.includes("/login/oauth/access_token")) {
      refreshes += 1;
      bodies.push(
        init?.body instanceof URLSearchParams ? init.body.toString() : "",
      );
      return Promise.resolve(
        Response.json({
          access_token: "new-access-token",
          expires_in: 28_800,
          refresh_token: "new-refresh-token",
          refresh_token_expires_in: 86_400,
        }),
      );
    }
    return Promise.resolve(new Response(null, { status: 200 }));
  }) as Fetch;
  const storage = new MemoryStorage();
  const state = authority(request, storage);
  await state.installAuthorization({
    ...authorization(),
    accessExpiresAt: now + 120,
  });
  const instance = await state.register("work", "owner");
  await state.update(
    instance.id,
    0,
    { "shields/dotfiles": { read: true, pushCogBranches: false } },
    "owner",
  );
  const classification = {
    repository: "shields/dotfiles",
    operation: "git.read" as const,
    refs: [],
  };
  const results = await Promise.all([
    state.allow(instance.id, classification),
    state.allow(instance.id, classification),
  ]);
  assert.equal(refreshes, 1);
  assert.match(bodies[0] ?? "", /(?:^|&)refresh_token=refresh-token(?:&|$)/);
  assert.deepEqual(
    results.map((result) => result.allowed && result.token?.reveal()),
    ["new-access-token", "new-access-token"],
  );
  assert.doesNotMatch(JSON.stringify(await state.logs(instance.id)), /token/);
  const stored = await state.allow(instance.id, classification);
  assert.equal(refreshes, 1);
  assert.ok(stored.allowed);
  assert.equal(stored.token?.reveal(), "new-access-token");
  const record = await storage.get<{
    accessToken: string;
    refreshToken: string;
  }>("auth:shields/dotfiles");
  assert.equal(record?.accessToken, "new-access-token");
  assert.equal(record.refreshToken, "new-refresh-token");
});

test("ungranted repository reads are anonymous, audited, and revoked with the VM", async () => {
  const state = authority(() => {
    throw new Error("anonymous access must not request a token");
  });
  const instance = await state.register("work", "owner");
  for (const repository of ["shields/dotfiles", "octocat/hello-world"]) {
    for (const operation of ["git.read", "api.read", "public.read"] as const) {
      const allowed = await state.allow(instance.id, {
        repository,
        operation,
        refs: [],
      });
      assert.ok(allowed.allowed);
      assert.equal(allowed.access, "anonymous");
      assert.equal(allowed.token, null);
      const log = (await state.logs(instance.id)).find(
        (entry) => entry.id === allowed.requestId,
      );
      assert.equal(log?.repository, repository);
      assert.equal(log.operation, operation);
      assert.equal(log.reason, "anonymous read");
    }
    for (const operation of [
      "git.push",
      "graphql.read",
      "identity.read",
      "pull.create",
    ] as const) {
      assert.deepEqual(
        await state.allow(instance.id, { repository, operation, refs: [] }),
        {
          allowed: false,
          reason: "repository is not granted to this VM",
        },
      );
    }
  }
  await state.disable(instance.id, "owner");
  assert.deepEqual(
    await state.allow(instance.id, {
      repository: "shields/dotfiles",
      operation: "git.read",
      refs: [],
    }),
    { allowed: false, reason: "VM access has been revoked" },
  );
});

test("a read-only grant allows neither a push nor a pull request", async () => {
  const state = authority();
  await state.installAuthorization(authorization());
  const instance = await state.register("work", "owner");
  await state.update(
    instance.id,
    0,
    { "shields/dotfiles": { read: true, pushCogBranches: false } },
    "owner",
  );
  for (const [operation, reason] of [
    ["git.push", "cog-branch pushes are not granted for this repository"],
    ["pull.create", "pull requests are not granted for this repository"],
  ] as const) {
    assert.deepEqual(
      await state.allow(instance.id, {
        repository: "shields/dotfiles",
        operation,
        refs: [],
      }),
      { allowed: false, reason },
    );
  }
});

test("revoking a grant removes credentials while preserving anonymous reads", async () => {
  const state = authority();
  await state.installAuthorization(authorization());
  const instance = await state.register("work", "owner");
  await state.update(
    instance.id,
    0,
    {
      "shields/dotfiles": { read: true, pushCogBranches: true },
    },
    "owner",
  );
  const publicRead = await state.allow(instance.id, {
    repository: "shields/dotfiles",
    operation: "public.read",
    refs: [],
  });
  assert.ok(publicRead.allowed);
  assert.equal(publicRead.access, "anonymous");
  assert.equal(publicRead.token, null);
  await state.update(instance.id, 1, {}, "owner");
  const read = await state.allow(instance.id, {
    repository: "shields/dotfiles",
    operation: "api.read",
    refs: [],
  });
  assert.ok(read.allowed);
  assert.equal(read.access, "anonymous");
  assert.equal(read.token, null);
});

test("identity reads use the first granted repository in code-unit order", async () => {
  const state = authority();
  for (const repository of ["owner/a_b", "owner/a-b"]) {
    await state.installAuthorization({
      ...authorization(),
      repository,
      accessToken: `access-${repository}`,
    });
  }
  const instance = await state.register("work", "owner");
  await state.update(
    instance.id,
    0,
    {
      "owner/a_b": { read: true, pushCogBranches: false },
      "owner/a-b": { read: true, pushCogBranches: false },
    },
    "owner",
  );
  const identity = await state.allow(instance.id, {
    repository: null,
    operation: "identity.read",
    refs: [],
  });
  assert.ok(identity.allowed);
  assert.equal(identity.token?.reveal(), "access-owner/a-b");
  assert.equal((await state.logs(instance.id))[0]?.repository, "owner/a-b");
});

test("stale policy revisions and missing authorization fail closed", async () => {
  const state = authority();
  const instance = await state.register("work", "owner");
  await assert.rejects(
    state.update(
      instance.id,
      0,
      { "shields/dotfiles": { read: true, pushCogBranches: false } },
      "owner",
    ),
    /authorization.*missing/,
  );
  await state.installAuthorization(authorization());
  await state.update(
    instance.id,
    0,
    { "shields/dotfiles": { read: true, pushCogBranches: false } },
    "owner",
  );
  await assert.rejects(
    state.update(instance.id, 0, {}, "owner"),
    /policy changed/,
  );
  assert.equal((await state.instance(instance.id))?.revision, 1);
  await assert.rejects(
    state.installAuthorization(null),
    /invalid GitHub authorization/,
  );
  await assert.rejects(
    state.installAuthorization({ ...authorization(), accessToken: null }),
    /invalid GitHub authorization/,
  );
});

test("grants that are not a mapping of valid grants are rejected", async () => {
  const state = authority();
  await state.installAuthorization(authorization());
  const instance = await state.register("work", "owner");
  const grant = { read: true, pushCogBranches: false };
  const rejected: [unknown, string][] = [
    [null, "repositories must be a mapping"],
    [{ "shields/dotfiles": "read" }, "invalid grant for shields/dotfiles"],
    [
      { "Shields/Dotfiles": grant, "shields/dotfiles": grant },
      "duplicate repository shields/dotfiles",
    ],
  ];
  for (const [grants, message] of rejected) {
    await assert.rejects(state.update(instance.id, 0, grants, "owner"), {
      name: "PolicyError",
      message,
    });
  }
  assert.equal((await state.instance(instance.id))?.revision, 0);
});

test("revocation during token refresh prevents forwarding", async () => {
  const refreshStarted = Promise.withResolvers<undefined>();
  const refreshResponse = Promise.withResolvers<Response>();
  const request = ((input: RequestInfo | URL) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.includes("/login/oauth/access_token")) {
      refreshStarted.resolve(undefined);
      return refreshResponse.promise;
    }
    return Promise.resolve(new Response(null, { status: 200 }));
  }) as Fetch;
  const state = authority(request);
  await state.installAuthorization({
    ...authorization(),
    accessExpiresAt: now + 120,
  });
  const vm = await state.register("work", "owner");
  await state.update(
    vm.id,
    0,
    {
      "shields/dotfiles": { read: true, pushCogBranches: false },
    },
    "owner",
  );
  const pending = state.allow(vm.id, {
    repository: "shields/dotfiles",
    operation: "git.read",
    refs: [],
  });
  await refreshStarted.promise;
  await state.update(vm.id, 1, {}, "owner");
  refreshResponse.resolve(
    Response.json({
      access_token: "new-access-token",
      expires_in: 28_800,
      refresh_token: "new-refresh-token",
      refresh_token_expires_in: 86_400,
    }),
  );
  assert.deepEqual(await pending, {
    allowed: false,
    reason: "repository is not granted to this VM",
  });
  assert.deepEqual(await state.logs(vm.id), []);
});

test("pruning preserves recent records across storage pages", async () => {
  const storage = new MemoryStorage();
  const state = new CloudAuthority(
    storage as unknown as DurableObjectStorage,
    "Iv23lim5x4MdkNNgv28z",
  );
  const vm = await state.register("work", "owner");
  const current = Date.now();
  for (let index = 0; index < 501; index += 1) {
    await storage.put(`access:${vm.id}:${String(index).padStart(13, "0")}`, {
      createdAt: current - 31 * 86_400_000,
    });
  }
  await storage.put(`access:${vm.id}:recent`, { createdAt: current });
  await state.prune(current);
  assert.equal((await storage.list({ prefix: `access:${vm.id}:` })).size, 1);
  assert.equal((await state.events(vm.id)).length, 1);
});
