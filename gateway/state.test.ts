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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, mock, spyOn, test } from "bun:test";
import { compareCodeUnits } from "./policy.ts";
import { macInstance, State } from "./state.ts";

afterEach(() => {
  mock.restore();
});

test("state waits for locks before changing the journal mode", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-state-"));
  const exec = spyOn(DatabaseSync.prototype, "exec");
  try {
    const state = new State(directory);
    state.close();
    const statements = exec.mock.calls.map(([sql]) => sql);
    const timeout = statements.indexOf("PRAGMA busy_timeout = 5000;");
    const journal = statements.findIndex((sql) =>
      sql.includes("PRAGMA journal_mode"),
    );
    assert.ok(timeout !== -1 && journal > timeout);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("live grants are additive, conflict checked, and tied to immutable VM identities", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-state-"));
  const state = new State(directory);
  try {
    const instance = state.register(
      "lima:work",
      path.join(directory, "work.sock"),
      "tester",
    );
    assert.equal(
      state.update(
        "lima:work",
        0,
        { "shields/dotfiles": { read: true, pushCogBranches: true } },
        "tester",
      ),
      1,
    );
    assert.equal(
      state.update(
        "lima:work",
        1,
        {
          ...state.grants(instance.id),
          "shields/library": { read: true, pushCogBranches: false },
        },
        "tester",
      ),
      2,
    );
    assert.deepEqual(state.grant(instance.id, "SHIELDS/LIBRARY"), {
      read: true,
      pushCogBranches: false,
    });
    assert.throws(
      () => state.update("lima:work", 1, {}, "tester"),
      /policy changed/,
    );
    assert.deepEqual(state.grants(instance.id), {
      "shields/dotfiles": { read: true, pushCogBranches: true },
      "shields/library": { read: true, pushCogBranches: false },
    });
    assert.throws(
      () =>
        state.update(
          "lima:work",
          2,
          {
            "shields/new": "invalid" as unknown as {
              read: true;
              pushCogBranches: true;
            },
          },
          "tester",
        ),
      /invalid grant/,
    );
    state.disable("lima:work", "tester");
    const replacement = state.register(
      "lima:work",
      path.join(directory, "new.sock"),
      "tester",
    );
    assert.notEqual(replacement.id, instance.id);
    assert.deepEqual(state.grants(replacement.id), {});
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a policy that repeats a repository in another case changes nothing", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-state-"));
  const state = new State(directory);
  try {
    const instance = state.register(
      "lima:work",
      path.join(directory, "work.sock"),
      "tester",
    );
    const read = { read: true, pushCogBranches: false };
    const cog = { read: true, pushCogBranches: true };
    state.update("lima:work", 0, { "shields/dotfiles": read }, "tester");
    assert.throws(
      () =>
        state.update(
          "lima:work",
          1,
          { "Shields/Dotfiles": read, "shields/dotfiles": cog },
          "tester",
        ),
      /duplicate repository shields\/dotfiles/,
    );
    assert.equal(state.byName("lima:work")?.revision, 1);
    assert.deepEqual(state.grants(instance.id), { "shields/dotfiles": read });
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the base VM and malformed names cannot be registered", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-state-"));
  const state = new State(directory);
  try {
    for (const name of ["lima:cog-base", "cog-base", "lima:", "lima:a b"]) {
      assert.throws(
        () => state.register(name, path.join(directory, "x.sock"), "tester"),
        /invalid VM name/,
        name,
      );
    }
    assert.equal(
      state.register("lima:work", path.join(directory, "w.sock"), "tester")
        .name,
      "lima:work",
    );
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the configured base VM cannot be registered either", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-state-"));
  const state = new State(directory, { baseName: "my-base" });
  try {
    for (const name of ["lima:my-base", "lima:cog-base"]) {
      assert.throws(
        () => state.register(name, path.join(directory, "x.sock"), "tester"),
        /invalid VM name/,
        name,
      );
    }
    assert.equal(
      state.register("lima:work", path.join(directory, "w.sock"), "tester")
        .name,
      "lima:work",
    );
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an unset base name leaves only cog-base refused", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-state-"));
  const state = new State(directory, { baseName: undefined });
  try {
    assert.throws(
      () =>
        state.register(
          "lima:cog-base",
          path.join(directory, "x.sock"),
          "tester",
        ),
      /invalid VM name/,
    );
    assert.equal(
      state.register("lima:my-base", path.join(directory, "w.sock"), "tester")
        .name,
      "lima:my-base",
    );
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("audit record precedes a request and an interrupted request retains an unknown outcome", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-audit-"));
  const state = new State(directory);
  try {
    const instance = state.register(
      "lima:work",
      path.join(directory, "work.sock"),
      "tester",
    );
    state.logDecision({
      id: "request-1",
      instanceId: instance.id,
      repository: "shields/dotfiles",
      operation: "git.read",
      refs: [],
      allowed: true,
      reason: "granted",
      revision: 0,
      method: "GET",
      target: "/",
    });
    assert.equal(state.logs(instance.id)[0]?.outcome, "unknown");
    state.finish("request-1", 200, 15, "completed");
    assert.equal(state.logs(instance.id)[0]?.upstreamStatus, 200);
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

const day = 86_400_000;

function withState(run: (state: State) => void): void {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-prune-"));
  const state = new State(directory);
  try {
    run(state);
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("a retired socket is that of the newest registration of a name with no active one and no Tailscale cleanup pending", () => {
  withState((state) => {
    assert.equal(state.retiredSocket("lima:vm"), null);
    state.register("lima:vm", "/sock/first.sock", "tester");
    assert.equal(state.retiredSocket("lima:vm"), null);
    state.disable("lima:vm", "tester");
    assert.equal(state.retiredSocket("lima:vm"), "/sock/first.sock");
    const second = state.register("lima:vm", "/sock/second.sock", "tester");
    state.beginTailscale(second.id, "key");
    state.disable("lima:vm", "tester");
    assert.equal(state.retiredSocket("lima:vm"), null);
    state.forgetTailscale(second.id);
    assert.equal(state.retiredSocket("lima:vm"), "/sock/second.sock");
    assert.equal(state.retiredSocket("lima:other"), null);
    assert.throws(
      () => state.disable("lima:vm", "tester", { forRemoval: true }),
      /VM is not active/,
    );
  });
});

function insertLog(state: State, id: string, createdAt: number): void {
  state.db
    .prepare(
      "INSERT INTO access_logs (id, created_at, instance_id, operation, refs, allowed, reason, revision, outcome) VALUES (?, ?, 'instance', 'git.read', '[]', 1, 'granted', 0, 'completed')",
    )
    .run(id, createdAt);
}

test("model requests are audited with no repository, and rows from before the model operations still read back", () => {
  withState((state) => {
    const instance = state.register(
      "lima:work",
      path.join(tmpdir(), "work.sock"),
      "tester",
    );
    state.logDecision({
      id: "model.claude",
      instanceId: instance.id,
      repository: null,
      operation: "model.claude",
      refs: [],
      allowed: true,
      reason: "pool account work",
      revision: 0,
      method: "GET",
      target: "/",
    });
    state.finish("model.claude", 429, 12, "completed");
    insertLog(state, "older", Date.now() - day);
    state.db
      .prepare("UPDATE access_logs SET instance_id = ? WHERE id = 'older'")
      .run(instance.id);
    assert.deepEqual(
      state
        .logs(instance.id)
        .map(({ id, operation, repository, upstreamStatus, outcome }) => ({
          id,
          operation,
          repository,
          upstreamStatus,
          outcome,
        }))
        .toSorted((a, b) => compareCodeUnits(a.id, b.id)),
      [
        {
          id: "model.claude",
          operation: "model.claude",
          repository: null,
          upstreamStatus: 429,
          outcome: "completed",
        },
        {
          id: "older",
          operation: "git.read",
          repository: null,
          upstreamStatus: null,
          outcome: "completed",
        },
      ],
    );
  });
});

test("a Fireworks model request is audited with its own operation", () => {
  withState((state) => {
    const instance = state.register(
      "lima:work",
      path.join(tmpdir(), "work.sock"),
      "tester",
    );
    state.logDecision({
      id: "model.fireworks",
      instanceId: instance.id,
      repository: null,
      operation: "model.fireworks",
      refs: [],
      allowed: true,
      reason: "fireworks key",
      revision: 0,
      method: "GET",
      target: "/",
    });
    state.finish("model.fireworks", 200, 3, "completed");
    const [row, ...others] = state.logs(instance.id);
    assert.deepEqual(others, []);
    assert.equal(row?.operation, "model.fireworks");
    assert.equal(row.reason, "fireworks key");
    assert.equal(row.repository, null);
    assert.equal(row.upstreamStatus, 200);
  });
});

function insertEvent(state: State, id: string, createdAt: number): void {
  state.db
    .prepare(
      "INSERT INTO policy_events (id, created_at, actor, instance_id, old_revision, new_revision, changes) VALUES (?, ?, 'tester', 'instance', 0, 1, '{}')",
    )
    .run(id, createdAt);
}

function ids(state: State, table: string): string[] {
  return state.db
    .prepare(`SELECT id FROM ${table} ORDER BY id`)
    .all()
    .map((row) => row.id as string);
}

test("pruning finds expired audit rows through an index on their time", () => {
  withState((state) => {
    const prepared: string[] = [];
    const prepare = state.db.prepare.bind(state.db);
    spyOn(state.db, "prepare").mockImplementation((sql: string) => {
      prepared.push(sql);
      return prepare(sql);
    });
    state.prune();
    mock.restore();
    const deletes = prepared.filter((sql) =>
      sql.startsWith("DELETE FROM access_logs"),
    );
    assert.equal(deletes.length, 1);
    const plan = state.db
      .prepare(`EXPLAIN QUERY PLAN ${deletes[0] ?? ""}`)
      .all(0)
      .map((row) => row.detail as string);
    assert.equal(plan.length, 1);
    assert.match(
      plan[0] ?? "",
      /^SEARCH access_logs USING (COVERING )?INDEX access_logs_created \(created_at<\?\)$/,
    );
  });
});

test("rows fetched by ID are found through the ID index, not by reading the VM's history", () => {
  withState((state) => {
    const prepared: string[] = [];
    const prepare = state.db.prepare.bind(state.db);
    spyOn(state.db, "prepare").mockImplementation((sql: string) => {
      prepared.push(sql);
      return prepare(sql);
    });
    state.logsById("instance", ["a"]);
    mock.restore();
    const lookups = prepared.filter((sql) => sql.includes("json_each"));
    assert.equal(lookups.length, 1);
    const plan = state.db
      .prepare(`EXPLAIN QUERY PLAN ${lookups[0] ?? ""}`)
      .all()
      .map((row) => row.detail as string)
      .join("\n");
    assert.match(
      plan,
      /^SEARCH access_logs USING INDEX sqlite_autoindex_access_logs_1 \(id=\?\)$/m,
    );
    assert.doesNotMatch(plan, /access_logs_instance_time/);
  });
});

test("rows fetched by ID are the asking VM's, once each, and unknown IDs are ignored", () => {
  withState((state) => {
    for (const [id, instanceId] of [
      ["a", "one"],
      ["b", "two"],
      ["c", "one"],
    ] as const) {
      state.logDecision({
        id,
        instanceId,
        repository: null,
        operation: "model.claude",
        refs: [],
        allowed: true,
        reason: "granted",
        revision: 0,
        method: "GET",
        target: "/",
      });
    }
    state.finish("c", 200, 4, "completed");
    const fetched = (instanceId: string, wanted: string[]) =>
      state
        .logsById(instanceId, wanted)
        .map((row) => `${row.id} ${String(row.durationMs)}`)
        .toSorted(compareCodeUnits);
    assert.deepEqual(fetched("one", ["c", "b", "a", "a", "x"]), [
      "a null",
      "c 4",
    ]);
    assert.deepEqual(fetched("one", ["b"]), []);
    assert.deepEqual(fetched("one", []), []);
    assert.deepEqual(fetched("none", ["a", "b", "c"]), []);
  });
});

test("pruning deletes exactly the rows older than the retention periods", () => {
  withState((state) => {
    const now = 1_800_000_000_000;
    const logCutoff = now - 30 * day;
    const eventCutoff = now - 365 * day;
    for (const [id, createdAt] of [
      ["a-expired", logCutoff - 1],
      ["b-boundary", logCutoff],
      ["c-recent", logCutoff + 1],
      ["d-now", now],
    ] as const) {
      insertLog(state, id, createdAt);
    }
    for (const [id, createdAt] of [
      ["a-expired", eventCutoff - 1],
      ["b-boundary", eventCutoff],
      ["c-recent", eventCutoff + 1],
      ["d-now", now],
    ] as const) {
      insertEvent(state, id, createdAt);
    }
    state.prune(now);
    const kept = ["b-boundary", "c-recent", "d-now"];
    assert.deepEqual(ids(state, "access_logs"), kept);
    assert.deepEqual(ids(state, "policy_events"), kept);
  });
});

test("opening a database that lacks the time index adds it and keeps its rows", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-index-"));
  try {
    const legacy = new State(directory);
    try {
      insertLog(legacy, "kept", Date.now());
      legacy.db.exec("DROP INDEX access_logs_created");
    } finally {
      legacy.close();
    }
    const reopened = new State(directory);
    try {
      assert.deepEqual(
        reopened.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'access_logs_created'",
          )
          .all()
          .map((row) => row.name as string),
        ["access_logs_created"],
      );
      assert.deepEqual(ids(reopened, "access_logs"), ["kept"]);
    } finally {
      reopened.close();
    }
    const again = new State(directory);
    again.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a row holds the request's method and the path before its query or fragment, bounded and in visible ASCII", () => {
  withState((state) => {
    const instance = state.register(
      "lima:work",
      path.join(tmpdir(), "work.sock"),
      "tester",
    );
    const stored = (method: string, target: string): unknown[] => {
      const id = `request-${String(state.logs(instance.id, -1).length)}`;
      state.logDecision({
        id,
        instanceId: instance.id,
        repository: null,
        operation: "unknown",
        refs: [],
        allowed: false,
        reason: "denied",
        revision: 0,
        method,
        target,
      });
      const [row] = state.logsById(instance.id, [id]);
      return [row?.method, row?.path];
    };
    assert.deepEqual(stored("POST", "/v1/messages?beta=true"), [
      "POST",
      "/v1/messages",
    ]);
    assert.deepEqual(stored("GET", "/a/b#part?key=made-up"), ["GET", "/a/b"]);
    assert.deepEqual(stored("GET", "/a?key=made-up#part"), ["GET", "/a"]);
    assert.deepEqual(stored("GET", "http://user:word@other.example/p?q"), [
      "GET",
      "http://user:word@other.example/p",
    ]);
    assert.deepEqual(stored("", ""), ["", ""]);
    assert.deepEqual(stored("G".repeat(33), `/${"a".repeat(2000)}?q`), [
      "G".repeat(32),
      `/${"a".repeat(1023)}`,
    ]);
    assert.deepEqual(
      stored("G\u{1B}T", "/a b\u{7F}\u{9B}\u{202E}\u{1F600}\n/c"),
      ["G?T", "/a?b?????/c"],
    );
  });
});

test("opening a database that lacks the method and path columns adds them, and its rows read back with neither", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-columns-"));
  const columns = (state: State): string[] =>
    state.db
      .prepare("SELECT name FROM pragma_table_info('access_logs')")
      .all()
      .map((column) => String(column.name));
  try {
    const legacy = new State(directory);
    try {
      insertLog(legacy, "kept", Date.now());
      legacy.db.exec(
        "ALTER TABLE access_logs DROP COLUMN method; ALTER TABLE access_logs DROP COLUMN path",
      );
      assert.equal(columns(legacy).at(-1), "outcome");
    } finally {
      legacy.close();
    }
    const reopened = new State(directory);
    try {
      assert.deepEqual(columns(reopened).slice(-3), [
        "outcome",
        "method",
        "path",
      ]);
      const [row] = reopened.logs("instance");
      assert.deepEqual([row?.id, row?.method, row?.path], ["kept", null, null]);
    } finally {
      reopened.close();
    }
    const again = new State(directory);
    again.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a database whose columns another process adds first still opens", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-columns-"));
  try {
    const legacy = new State(directory);
    legacy.db.exec(
      "ALTER TABLE access_logs DROP COLUMN method; ALTER TABLE access_logs DROP COLUMN path",
    );
    legacy.close();
    const exec = Reflect.get(DatabaseSync.prototype, "exec");
    let raced = false;
    spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql === "BEGIN IMMEDIATE" && !raced) {
        raced = true;
        const other = new DatabaseSync(path.join(directory, "state.sqlite"));
        try {
          exec.call(
            other,
            "ALTER TABLE access_logs ADD COLUMN method TEXT; ALTER TABLE access_logs ADD COLUMN path TEXT",
          );
        } finally {
          other.close();
        }
      }
      exec.call(this, sql);
    });
    const state = new State(directory);
    try {
      assert.ok(raced);
      assert.deepEqual(
        state.db
          .prepare("SELECT name FROM pragma_table_info('access_logs')")
          .all()
          .map((column) => String(column.name))
          .slice(-2),
        ["method", "path"],
      );
    } finally {
      state.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a policy that is not a mapping is rejected and leaves the grants in place", () => {
  withState((state) => {
    const instance = state.register("lima:work", "work.sock", "tester");
    const read = { read: true, pushCogBranches: false };
    state.update("lima:work", 0, { "shields/dotfiles": read }, "tester");
    for (const grants of [5, true, "", [], null, undefined]) {
      assert.throws(
        () =>
          state.update(
            "lima:work",
            1,
            grants as unknown as Record<string, typeof read>,
            "tester",
          ),
        { name: "PolicyError", message: "repositories must be a mapping" },
      );
    }
    assert.equal(state.byName("lima:work")?.revision, 1);
    assert.deepEqual(state.grants(instance.id), { "shields/dotfiles": read });
  });
});

test("the Mac is registered by the exact name mac, and other names without the lima: prefix stay refused", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-state-"));
  const state = new State(directory);
  try {
    for (const name of [
      "mac2",
      "host",
      "Mac",
      "mac:1",
      "MAC",
      "mac ",
      "lima",
    ]) {
      assert.throws(
        () => state.register(name, path.join(directory, "x.sock"), "tester"),
        /invalid VM name/,
        name,
      );
    }
    const mac = state.register(
      macInstance,
      path.join(directory, "mac.sock"),
      "tester",
    );
    assert.equal(mac.name, "mac");
    assert.equal(state.byName("mac")?.id, mac.id);
    assert.throws(
      () => state.register("mac", path.join(directory, "m2.sock"), "tester"),
      /already registered/,
    );
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the Mac can be disabled and registered again as a new instance", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-state-"));
  const state = new State(directory);
  try {
    const first = state.register("mac", path.join(directory, "a.sock"), "t");
    state.disable("mac", "tester");
    assert.equal(state.byName("mac"), null);
    const second = state.register("mac", path.join(directory, "b.sock"), "t");
    assert.notEqual(second.id, first.id);
    assert.equal(second.name, "mac");
    assert.equal(state.byName("mac")?.id, second.id);
    assert.equal(state.byId(first.id)?.disabled, true);
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the saved pool accounts are read in name order, replaced one by one or all together, and outlive the handle that wrote them", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-state-"));
  const row = (
    name: string,
    heldUntil = 0,
  ): {
    name: string;
    fingerprint: string;
    heldUntil: number;
    holdEstimated: number;
    cause: string;
    buckets: string;
  } => ({
    name,
    fingerprint: `mark-${name}`,
    heldUntil,
    holdEstimated: 0,
    cause: "limit",
    buckets: "[]",
  });
  let state = new State(directory);
  try {
    assert.deepEqual(state.poolAccounts(), []);
    state.savePoolAccount(row("bravo"));
    state.savePoolAccount(row("alpha", 5));
    assert.deepEqual(state.poolAccounts(), [row("alpha", 5), row("bravo")]);
    const changed = {
      name: "alpha",
      fingerprint: "another",
      heldUntil: 1_796_000_000_000,
      holdEstimated: 1,
      cause: "refused",
      buckets:
        '[{"bucket":"7d","utilization":0.5,"expires":1796000000000,"estimated":false}]',
    };
    state.savePoolAccount(changed);
    assert.deepEqual(state.poolAccounts(), [changed, row("bravo")]);
    state.close();
    state = new State(directory);
    assert.deepEqual(state.poolAccounts(), [changed, row("bravo")]);
    state.replacePoolAccounts([row("charlie"), row("bravo", 7)]);
    assert.deepEqual(state.poolAccounts(), [row("bravo", 7), row("charlie")]);
    assert.throws(() => {
      state.replacePoolAccounts([
        row("delta"),
        { ...row("echo"), fingerprint: null as unknown as string },
      ]);
    });
    assert.deepEqual(state.poolAccounts(), [row("bravo", 7), row("charlie")]);
    state.replacePoolAccounts([]);
    assert.deepEqual(state.poolAccounts(), []);
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("saved pool accounts that have no stored estimate read as estimated, and the table stays as an earlier build inserts into it", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-state-"));
  try {
    const old = new DatabaseSync(path.join(directory, "state.sqlite"));
    try {
      old.exec(`
        CREATE TABLE pool_accounts (
          name TEXT PRIMARY KEY,
          fingerprint TEXT NOT NULL,
          held_until INTEGER NOT NULL,
          cause TEXT NOT NULL,
          buckets TEXT NOT NULL
        );
        INSERT INTO pool_accounts VALUES ('alpha', 'mark-alpha', 5, 'limit', '[]'), ('bravo', 'mark-bravo', 0, 'refused', '[]');
      `);
    } finally {
      old.close();
    }
    const row = (
      name: string,
      heldUntil: number,
      holdEstimated: number,
      cause: string,
    ) => ({
      name,
      fingerprint: `mark-${name}`,
      heldUntil,
      holdEstimated,
      cause,
      buckets: "[]",
    });
    const earlierInsert = (state: State, heldUntil: number): void => {
      state.db
        .prepare("INSERT OR REPLACE INTO pool_accounts VALUES (?, ?, ?, ?, ?)")
        .run("alpha", "mark-alpha", heldUntil, "limit", "[]");
    };
    for (let opening = 0; opening < 2; opening += 1) {
      const state = new State(directory);
      try {
        assert.deepEqual(state.poolAccounts(), [
          row("alpha", 5, 1, "limit"),
          row("bravo", 0, 1, "refused"),
        ]);
        assert.deepEqual(
          state.db
            .prepare("SELECT name FROM pragma_table_info('pool_accounts')")
            .all()
            .map((column) => column.name),
          ["name", "fingerprint", "held_until", "cause", "buckets"],
        );
        earlierInsert(state, 5);
      } finally {
        state.close();
      }
    }
    const state = new State(directory);
    try {
      state.savePoolAccount(row("alpha", 5, 0, "limit"));
      assert.equal(state.poolAccounts()[0]?.holdEstimated, 0);
      earlierInsert(state, 9);
      assert.deepEqual(state.poolAccounts()[0], row("alpha", 9, 1, "limit"));
    } finally {
      state.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("every table still takes this build's writes after a later build has added a column to it", () => {
  withState((state) => {
    const tables = state.db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((table) => String(table.name));
    assert.deepEqual(tables.toSorted(compareCodeUnits), [
      "access_logs",
      "grants",
      "instances",
      "policy_events",
      "pool_accounts",
      "pool_hold_estimates",
      "tailscale_nodes",
    ]);
    for (const table of tables) {
      state.db.exec(`ALTER TABLE ${table} ADD COLUMN later TEXT`);
    }
    const instance = state.register("lima:work", "/tmp/work.sock", "tester");
    state.update(
      instance.name,
      0,
      { "shields/dotfiles": { read: true, pushCogBranches: false } },
      "tester",
    );
    state.beginTailscale(instance.id, "key-1");
    state.logDecision({
      id: "request-1",
      instanceId: instance.id,
      repository: null,
      operation: "model.claude",
      refs: [],
      allowed: true,
      reason: "pool",
      revision: 0,
      method: "GET",
      target: "/",
    });
    state.savePoolAccount({
      name: "alpha",
      fingerprint: "mark-alpha",
      heldUntil: 5,
      holdEstimated: 0,
      cause: "limit",
      buckets: "[]",
    });
    assert.equal(state.logs(instance.id).length, 1);
    assert.equal(state.events(instance.id).length, 2);
    assert.deepEqual(Object.keys(state.grants(instance.id)), [
      "shields/dotfiles",
    ]);
    assert.equal(state.tailscaleNode(instance.name)?.keyId, "key-1");
    assert.equal(state.poolAccounts()[0]?.holdEstimated, 0);
  });
});

test("a stored estimate that is not 0 or 1 is still read, as one that no saved row has", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-state-"));
  const state = new State(directory);
  try {
    state.db.exec(`
      INSERT INTO pool_accounts(name, fingerprint, held_until, cause, buckets) VALUES
        ('a-huge', 'm', 7, 'limit', '[]'), ('b-two', 'm', 7, 'limit', '[]'),
        ('c-half', 'm', 7, 'limit', '[]'), ('d-blank', 'm', 7, 'limit', '[]'),
        ('e-text', 'm', 7, 'limit', '[]'), ('f-blob', 'm', 7, 'limit', '[]'),
        ('g-zero', 'm', 7, 'limit', '[]'), ('h-one', 'm', 7, 'limit', '[]'),
        ('i-none', 'm', 7, 'limit', '[]'), ('j-other-end', 'm', 7, 'limit', '[]');
      INSERT INTO pool_hold_estimates(name, held_until, estimated) VALUES
        ('a-huge', 7, 4611686018427387904), ('b-two', 7, 2), ('c-half', 7, 0.5),
        ('d-blank', 7, ''), ('e-text', 7, 'abc'), ('f-blob', 7, x'00'),
        ('g-zero', 7, 0), ('h-one', 7, 1), ('j-other-end', 8, 0);
    `);
    assert.deepEqual(
      state
        .poolAccounts()
        .map(({ name, holdEstimated }) => [name, holdEstimated]),
      [
        ["a-huge", -1],
        ["b-two", -1],
        ["c-half", -1],
        ["d-blank", -1],
        ["e-text", -1],
        ["f-blob", -1],
        ["g-zero", 0],
        ["h-one", 1],
        ["i-none", 1],
        ["j-other-end", 1],
      ],
    );
    state.replacePoolAccounts([]);
    assert.deepEqual(state.poolAccounts(), []);
    assert.equal(
      state.db.prepare("SELECT count(*) AS n FROM pool_hold_estimates").get()
        ?.n,
      0,
    );
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("opening an up-to-date database waits for no write lock", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-state-"));
  try {
    new State(directory).close();
    const writer = new DatabaseSync(path.join(directory, "state.sqlite"));
    try {
      writer.exec("BEGIN IMMEDIATE");
      new State(directory).close();
    } finally {
      writer.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an error for which SQLite has already ended the transaction is the one reported, and the next transaction works", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-state-"));
  const row = (name: string): Parameters<State["savePoolAccount"]>[0] => ({
    name,
    fingerprint: `mark-${name}`,
    heldUntil: 0,
    holdEstimated: 0,
    cause: "limit",
    buckets: "[]",
  });
  const state = new State(directory);
  try {
    state.savePoolAccount(row("alpha"));
    state.db.exec(
      "CREATE TRIGGER full BEFORE INSERT ON pool_accounts BEGIN SELECT RAISE(ROLLBACK, 'disk is full'); END",
    );
    assert.throws(() => {
      state.replacePoolAccounts([row("bravo")]);
    }, /disk is full/u);
    assert.equal(state.db.isTransaction, false);
    assert.deepEqual(state.poolAccounts(), [row("alpha")]);
    state.db.exec("DROP TRIGGER full");
    state.replacePoolAccounts([row("bravo")]);
    assert.deepEqual(state.poolAccounts(), [row("bravo")]);
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a saved hold that no safe integer holds is still read, and the next rewrite replaces the row", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-state-"));
  const state = new State(directory);
  try {
    state.db.exec(
      "INSERT INTO pool_accounts(name, fingerprint, held_until, cause, buckets) VALUES ('alpha', 'mark-alpha', 4611686018427387904, 'limit', '[]'), ('bravo', 'mark-bravo', 7, 'limit', '[]')",
    );
    assert.deepEqual(
      state
        .poolAccounts()
        .map(({ name, heldUntil }) => [name, Number.isSafeInteger(heldUntil)]),
      [
        ["alpha", false],
        ["bravo", true],
      ],
    );
    state.replacePoolAccounts([]);
    assert.deepEqual(state.poolAccounts(), []);
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
