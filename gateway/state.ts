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

import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SavedAccount } from "./pool.ts";
import {
  normalizeRepository,
  parseGrants,
  type Grant,
  type Operation,
} from "./policy.ts";

export interface Instance {
  id: string;
  name: string;
  socket: string;
  revision: number;
  disabled: boolean;
}

export interface TailscaleNode {
  instanceId: string;
  socket: string;
  keyId: string;
  nodeId: string | null;
}

export interface AccessLog {
  id: string;
  createdAt: number;
  instanceId: string;
  repository: string | null;
  operation: string;
  refs: string[];
  allowed: boolean;
  reason: string;
  revision: number;
  upstreamStatus: number | null;
  durationMs: number | null;
  outcome: string;
  // Null in a row that an earlier build wrote.
  method: string | null;
  path: string | null;
}

// A guest writes the text, and `cog logs` prints it on a terminal.
function bounded(text: string, limit: number): string {
  return text.slice(0, limit).replaceAll(/[^!-~]/gu, "?");
}

export interface PolicyEvent {
  id: string;
  createdAt: number;
  actor: string;
  instanceId: string;
  oldRevision: number;
  newRevision: number;
  changes: Record<string, unknown>;
}

interface InstanceRow {
  id: string;
  name: string;
  socket: string;
  revision: number;
  disabled: number;
}

interface GrantRow {
  repository: string;
  capabilities: string;
}

// The Mac itself, for the Claude Code that runs on it. A VM's name starts with
// "lima:", so no VM has this name.
export const macInstance = "mac";

export class State {
  readonly db: DatabaseSync;
  readonly #base: string;

  // baseName is the base VM that is cloned for every other: the VM it names
  // is never registered, whatever it is called.
  constructor(
    directory: string,
    options: { baseName?: string | undefined } = {},
  ) {
    this.#base = options.baseName ?? "cog-base";
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    this.db = new DatabaseSync(path.join(directory, "state.sqlite"));
    chmodSync(path.join(directory, "state.sqlite"), 0o600);
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS instances (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        socket TEXT NOT NULL UNIQUE,
        revision INTEGER NOT NULL DEFAULT 0,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS instances_active_name ON instances(name) WHERE disabled = 0;
      CREATE TABLE IF NOT EXISTS tailscale_nodes (
        instance_id TEXT PRIMARY KEY REFERENCES instances(id),
        key_id TEXT NOT NULL,
        node_id TEXT UNIQUE
      );
      CREATE TABLE IF NOT EXISTS grants (
        instance_id TEXT NOT NULL REFERENCES instances(id),
        repository TEXT NOT NULL,
        capabilities TEXT NOT NULL,
        PRIMARY KEY (instance_id, repository)
      );
      CREATE TABLE IF NOT EXISTS policy_events (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        actor TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        old_revision INTEGER NOT NULL,
        new_revision INTEGER NOT NULL,
        changes TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS access_logs (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        instance_id TEXT NOT NULL,
        repository TEXT,
        operation TEXT NOT NULL,
        refs TEXT NOT NULL,
        allowed INTEGER NOT NULL,
        reason TEXT NOT NULL,
        revision INTEGER NOT NULL,
        upstream_status INTEGER,
        duration_ms INTEGER,
        outcome TEXT NOT NULL,
        method TEXT,
        path TEXT
      );
      CREATE INDEX IF NOT EXISTS access_logs_instance_time ON access_logs(instance_id, created_at);
      CREATE INDEX IF NOT EXISTS access_logs_created ON access_logs(created_at);
      CREATE TABLE IF NOT EXISTS pool_accounts (
        name TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        held_until INTEGER NOT NULL,
        cause TEXT NOT NULL,
        buckets TEXT NOT NULL
      );
      -- Not a column of pool_accounts: install.sh's rollback can restore a
      -- build that inserts into it without naming its columns.
      CREATE TABLE IF NOT EXISTS pool_hold_estimates (
        name TEXT PRIMARY KEY,
        held_until INTEGER NOT NULL,
        estimated INTEGER NOT NULL
      );
    `);
    // A database that an earlier build made lacks these columns. The first
    // read takes no write lock, which opening an up-to-date database must not
    // wait for; the read under the lock sees what another process has added
    // since.
    const missing = (): string[] => {
      const present = new Set(
        this.db
          .prepare("SELECT name FROM pragma_table_info('access_logs')")
          .all()
          .map((column) => String(column.name)),
      );
      return ["method", "path"].filter((column) => !present.has(column));
    };
    if (missing().length > 0) {
      this.transaction(() => {
        for (const column of missing()) {
          this.db.exec(`ALTER TABLE access_logs ADD COLUMN ${column} TEXT`);
        }
      });
    }
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      // SQLite has already ended the transaction for some errors (a full
      // disk, RAISE(ROLLBACK)), and a ROLLBACK then fails and would replace
      // the error that says why.
      if (this.db.isTransaction) {
        this.db.exec("ROLLBACK");
      }
      throw error;
    }
  }

  private instance(row: InstanceRow | undefined): Instance | null {
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      name: row.name,
      socket: row.socket,
      revision: row.revision,
      disabled: row.disabled !== 0,
    };
  }

  byName(name: string): Instance | null {
    const row = this.db
      .prepare(
        "SELECT id, name, socket, revision, disabled FROM instances WHERE name = ? AND disabled = 0",
      )
      .get(name) as unknown as InstanceRow | undefined;
    return this.instance(row);
  }

  byId(id: string): Instance | null {
    const row = this.db
      .prepare(
        "SELECT id, name, socket, revision, disabled FROM instances WHERE id = ?",
      )
      .get(id) as unknown as InstanceRow | undefined;
    return this.instance(row);
  }

  active(): Instance[] {
    const rows = this.db
      .prepare(
        "SELECT id, name, socket, revision, disabled FROM instances WHERE disabled = 0",
      )
      .all() as unknown as InstanceRow[];
    return rows
      .map((row) => this.instance(row))
      .filter((instance): instance is Instance => instance !== null);
  }

  register(name: string, socket: string, actor: string): Instance {
    if (
      name !== macInstance &&
      (!/^lima:[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$/.test(name) ||
        name === "lima:cog-base" ||
        name === `lima:${this.#base}`)
    ) {
      throw new Error("invalid VM name");
    }
    return this.transaction(() => {
      const existing = this.byName(name);
      if (existing && !existing.disabled) {
        throw new Error("VM is already registered");
      }
      if (this.tailscaleNode(name)) {
        throw new Error("VM still has pending Tailscale cleanup");
      }
      const id = randomUUID();
      this.db
        .prepare(
          "INSERT INTO instances(id, name, socket, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(id, name, socket, Date.now());
      this.event(actor, id, 0, 0, { registered: true });
      return (
        this.byId(id) ??
        (() => {
          throw new Error("registered VM vanished");
        })()
      );
    });
  }

  disable(
    name: string,
    actor: string,
    options: { forRemoval?: boolean } = {},
  ): TailscaleNode | null {
    return this.transaction(() => {
      const node = this.tailscaleNode(name);
      const instance = this.byName(name);
      if (!instance || instance.disabled) {
        if (options.forRemoval && node) return node;
        throw new Error("VM is not active");
      }
      const old = this.grants(instance.id);
      const next = instance.revision + 1;
      this.db
        .prepare("UPDATE instances SET disabled = 1, revision = ? WHERE id = ?")
        .run(next, instance.id);
      this.db
        .prepare("DELETE FROM grants WHERE instance_id = ?")
        .run(instance.id);
      this.event(actor, instance.id, instance.revision, next, {
        disabled: true,
        removed: old,
      });
      return node;
    });
  }

  retiredSocket(name: string): string | null {
    if (this.byName(name) || this.tailscaleNode(name)) {
      return null;
    }
    const row = this.db
      .prepare(
        "SELECT socket FROM instances WHERE name = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(name) as unknown as { socket: string } | undefined;
    return row?.socket ?? null;
  }

  tailscaleNode(name: string): TailscaleNode | null {
    const row = this.db
      .prepare(
        `SELECT i.id AS instanceId, i.socket, t.key_id AS keyId, t.node_id AS nodeId
         FROM instances i JOIN tailscale_nodes t ON t.instance_id = i.id WHERE i.name = ?`,
      )
      .get(name);
    return (row as unknown as TailscaleNode | undefined) ?? null;
  }

  beginTailscale(instanceId: string, keyId: string): void {
    const result = this.db
      .prepare(
        `INSERT INTO tailscale_nodes(instance_id, key_id)
         SELECT id, ? FROM instances WHERE id = ? AND disabled = 0`,
      )
      .run(keyId, instanceId);
    if (!result.changes) {
      throw new Error("VM is not active");
    }
  }

  setTailscaleNode(instanceId: string, nodeId: string): void {
    const result = this.db
      .prepare(
        `UPDATE tailscale_nodes SET node_id = ?
        WHERE instance_id = ? AND node_id IS NULL AND instance_id IN
          (SELECT id FROM instances WHERE disabled = 0)`,
      )
      .run(nodeId, instanceId);
    if (!result.changes) {
      throw new Error("Tailscale enrollment is no longer pending");
    }
  }

  forgetTailscale(instanceId: string): void {
    this.db
      .prepare("DELETE FROM tailscale_nodes WHERE instance_id = ?")
      .run(instanceId);
  }

  grants(instanceId: string): Record<string, Grant> {
    const rows = this.db
      .prepare(
        "SELECT repository, capabilities FROM grants WHERE instance_id = ? ORDER BY repository",
      )
      .all(instanceId) as unknown as GrantRow[];
    return Object.fromEntries(
      rows.map((row) => [
        row.repository,
        JSON.parse(row.capabilities) as Grant,
      ]),
    );
  }

  grant(instanceId: string, repository: string): Grant | null {
    const row = this.db
      .prepare(
        "SELECT capabilities FROM grants WHERE instance_id = ? AND repository = ?",
      )
      .get(instanceId, normalizeRepository(repository)) as unknown as
      { capabilities: string } | undefined;
    return row ? (JSON.parse(row.capabilities) as Grant) : null;
  }

  update(
    name: string,
    expectedRevision: number | null,
    nextGrants: Record<string, Grant>,
    actor: string,
  ): number {
    return this.transaction(() => {
      const instance = this.byName(name);
      if (!instance || instance.disabled) {
        throw new Error("VM is not active");
      }
      if (expectedRevision !== null && instance.revision !== expectedRevision) {
        throw new Error(
          `policy changed while editing: expected revision ${String(expectedRevision)}, now ${String(instance.revision)}`,
        );
      }
      const normalized = parseGrants(nextGrants);
      const old = this.grants(instance.id);
      const added = Object.fromEntries(
        Object.entries(normalized).filter(
          ([repository, grant]) =>
            JSON.stringify(old[repository]) !== JSON.stringify(grant),
        ),
      );
      const removed = Object.fromEntries(
        Object.entries(old).filter(
          ([repository]) => !Object.hasOwn(normalized, repository),
        ),
      );
      if (
        Object.keys(added).length === 0 &&
        Object.keys(removed).length === 0
      ) {
        return instance.revision;
      }
      const revision = instance.revision + 1;
      this.db
        .prepare("DELETE FROM grants WHERE instance_id = ?")
        .run(instance.id);
      const insert = this.db.prepare(
        "INSERT INTO grants(instance_id, repository, capabilities) VALUES (?, ?, ?)",
      );
      for (const [repository, grant] of Object.entries(normalized)) {
        insert.run(instance.id, repository, JSON.stringify(grant));
      }
      this.db
        .prepare("UPDATE instances SET revision = ? WHERE id = ?")
        .run(revision, instance.id);
      this.event(actor, instance.id, instance.revision, revision, {
        added,
        removed,
      });
      return revision;
    });
  }

  private event(
    actor: string,
    instanceId: string,
    oldRevision: number,
    newRevision: number,
    changes: object,
  ): void {
    this.db
      .prepare(
        "INSERT INTO policy_events(id, created_at, actor, instance_id, old_revision, new_revision, changes) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        randomUUID(),
        Date.now(),
        actor,
        instanceId,
        oldRevision,
        newRevision,
        JSON.stringify(changes),
      );
  }

  logDecision(input: {
    id: string;
    instanceId: string;
    repository: string | null;
    operation: Operation | "unknown";
    refs: string[];
    allowed: boolean;
    reason: string;
    revision: number;
    method: string;
    // Stored without its query or fragment, which can hold a credential.
    target: string;
  }): void {
    this.db
      .prepare(
        "INSERT INTO access_logs(id, created_at, instance_id, repository, operation, refs, allowed, reason, revision, outcome, method, path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        input.id,
        Date.now(),
        input.instanceId,
        input.repository,
        input.operation,
        JSON.stringify(input.refs),
        input.allowed ? 1 : 0,
        input.reason,
        input.revision,
        input.allowed ? "unknown" : "denied",
        bounded(input.method, 32),
        bounded(input.target.split(/[?#]/u, 1)[0] ?? "", 1024),
      );
  }

  finish(
    id: string,
    upstreamStatus: number | null,
    durationMs: number,
    outcome: string,
  ): void {
    this.db
      .prepare(
        "UPDATE access_logs SET upstream_status = ?, duration_ms = ?, outcome = ? WHERE id = ?",
      )
      .run(upstreamStatus, durationMs, outcome, id);
  }

  logs(instanceId: string, limit = 100): AccessLog[] {
    return this.accessLogs(
      "WHERE instance_id = ? ORDER BY created_at DESC LIMIT ?",
      [instanceId, limit],
    );
  }

  // The unary plus keeps SQLite on the index of the IDs; without it the
  // statement reads every row of the VM.
  logsById(instanceId: string, ids: readonly string[]): AccessLog[] {
    return ids.length === 0
      ? []
      : this.accessLogs(
          "WHERE +instance_id = ? AND id IN (SELECT value FROM json_each(?))",
          [instanceId, JSON.stringify(ids)],
        );
  }

  private accessLogs(
    clause: string,
    parameters: (string | number)[],
  ): AccessLog[] {
    const rows = this.db
      .prepare(
        `SELECT id, created_at, instance_id, repository, operation, refs, allowed, reason, revision, upstream_status, duration_ms, outcome, method, path FROM access_logs ${clause}`,
      )
      .all(...parameters) as unknown as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      createdAt: Number(row.created_at),
      instanceId: String(row.instance_id),
      repository: row.repository === null ? null : (row.repository as string),
      operation: String(row.operation),
      refs: JSON.parse(String(row.refs)) as string[],
      allowed: Number(row.allowed) !== 0,
      reason: String(row.reason),
      revision: Number(row.revision),
      upstreamStatus:
        row.upstream_status === null ? null : Number(row.upstream_status),
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      outcome: String(row.outcome),
      method: row.method === null ? null : (row.method as string),
      path: row.path === null ? null : (row.path as string),
    }));
  }

  events(instanceId: string, limit = 100): PolicyEvent[] {
    const rows = this.db
      .prepare(
        "SELECT id, created_at, actor, instance_id, old_revision, new_revision, changes FROM policy_events WHERE instance_id = ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(instanceId, limit) as unknown as Record<string, unknown>[];
    return rows.map((row) => ({
      id: row.id as string,
      createdAt: Number(row.created_at),
      actor: row.actor as string,
      instanceId: row.instance_id as string,
      oldRevision: Number(row.old_revision),
      newRevision: Number(row.new_revision),
      changes: JSON.parse(row.changes as string) as Record<string, unknown>,
    }));
  }

  poolAccounts(): SavedAccount[] {
    // An integer that no JavaScript number holds would fail the whole read, so
    // held_until is read as a REAL and an estimate that is not 0 or 1 as -1;
    // restore() ignores a row with either. An estimate is for the end of the
    // hold it was saved with, so a row that another build rewrote has none and
    // reads as 1.
    const rows = this.db
      .prepare(
        `SELECT p.name AS name, p.fingerprint AS fingerprint,
          CAST(p.held_until AS REAL) AS held_until,
          CASE
            WHEN e.name IS NULL THEN 1
            WHEN e.estimated IN (0, 1) THEN e.estimated
            ELSE -1
          END AS hold_estimated,
          p.cause AS cause, p.buckets AS buckets
        FROM pool_accounts p
        LEFT JOIN pool_hold_estimates e
          ON e.name = p.name AND e.held_until = p.held_until
        ORDER BY p.name`,
      )
      .all() as unknown as Record<string, unknown>[];
    return rows.map((row) => ({
      name: String(row.name),
      fingerprint: String(row.fingerprint),
      heldUntil: Number(row.held_until),
      holdEstimated: Number(row.hold_estimated),
      cause: String(row.cause),
      buckets: String(row.buckets),
    }));
  }

  savePoolAccount(account: SavedAccount): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO pool_accounts(name, fingerprint, held_until, cause, buckets) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        account.name,
        account.fingerprint,
        account.heldUntil,
        account.cause,
        account.buckets,
      );
    this.db
      .prepare(
        "INSERT OR REPLACE INTO pool_hold_estimates(name, held_until, estimated) VALUES (?, ?, ?)",
      )
      .run(account.name, account.heldUntil, account.holdEstimated);
  }

  replacePoolAccounts(accounts: readonly SavedAccount[]): void {
    this.transaction(() => {
      this.db.exec(
        "DELETE FROM pool_accounts; DELETE FROM pool_hold_estimates",
      );
      for (const account of accounts) {
        this.savePoolAccount(account);
      }
    });
  }

  prune(now = Date.now()): void {
    this.transaction(() => {
      this.db
        .prepare("DELETE FROM access_logs WHERE created_at < ?")
        .run(now - 30 * 86_400_000);
      this.db
        .prepare("DELETE FROM policy_events WHERE created_at < ?")
        .run(now - 365 * 86_400_000);
    });
  }
}
