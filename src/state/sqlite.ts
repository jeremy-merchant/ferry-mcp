import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const DB_FILE = "state.sqlite3";
const INIT_LOCK_DB_FILE = ".state-init-lock.sqlite3";
const STATE_SCHEMA_VERSION = 1;
const DEFAULT_BUSY_TIMEOUT_MS = 10_000;
// Startup contention is intentionally bounded: a writer that holds the state DB
// beyond this window still fails closed with SQLITE_BUSY instead of hanging forever.
const INITIALIZATION_BUSY_TIMEOUT_MS = 60_000;
const STATE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS kv_state (
    namespace TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (namespace, key)
  );
  CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS audit_events_ts_idx ON audit_events(ts);
  CREATE TABLE IF NOT EXISTS leader_leases (
    resource TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    lease_until INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS tasks (
    task_id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    payload TEXT,
    result TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(host_id, idempotency_key)
  );
  CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks(host_id, status, updated_at);
  CREATE TABLE IF NOT EXISTS terminal_output_state (
    terminal_id TEXT PRIMARY KEY,
    base_cursor INTEGER NOT NULL,
    end_cursor INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS terminal_output_chunks (
    terminal_id TEXT NOT NULL,
    start_cursor INTEGER NOT NULL,
    end_cursor INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (terminal_id, start_cursor)
  );
  CREATE INDEX IF NOT EXISTS terminal_output_chunks_terminal_end_idx
    ON terminal_output_chunks(terminal_id, end_cursor);
`;

export interface StateDatabaseStatus {
  path: string;
  schemaVersion: number;
  journalMode: string;
  synchronousMode: string;
  writable: boolean;
}

export interface LeaderLease {
  resource: string;
  ownerId: string;
  leaseUntil: number;
  revision: number;
}

export interface DurableTaskRecord {
  taskId: string;
  hostId: string;
  sessionId: string;
  runId: string;
  idempotencyKey: string;
  kind: string;
  status: "queued" | "running" | "blocked" | "cancelled" | "done" | "failed";
  payload?: unknown;
  result?: unknown;
  createdAt: number;
  updatedAt: number;
}

export interface TerminalOutputSnapshot {
  output: string;
  baseCursor: number;
  endCursor: number;
}

export interface AuditEvent {
  type: string;
  /** Milliseconds since 1970. */
  ts: number;
  [field: string]: unknown;
}

type SqlRow = Record<string, unknown>;

function isAsyncCallback(fn: () => unknown): boolean {
  const tag = Object.prototype.toString.call(fn);
  return tag === "[object AsyncFunction]" || tag === "[object AsyncGeneratorFunction]";
}

function isThenable(value: unknown): boolean {
  return (typeof value === "object" && value !== null) || typeof value === "function"
    ? typeof (value as { then?: unknown }).then === "function"
    : false;
}

export class StateDatabase {
  readonly path: string;
  private readonly db: DatabaseSyncType;

  constructor(stateDir: string, options: { readOnly?: boolean } = {}) {
    const root = path.resolve(stateDir);
    if (!options.readOnly) {
      mkdirSync(root, { recursive: true, mode: DIR_MODE });
      try {
        chmodSync(root, DIR_MODE);
      } catch {
        // Filesystems such as FAT/SMB may not expose POSIX permission bits.
      }
    }
    this.path = path.join(root, DB_FILE);
    this.db = new DatabaseSync(this.path, options.readOnly ? { readOnly: true } : {});
    try {
      // Startup/schema work must outwait transient writers and another process
      // that sets up the same database. Normal operations return to the shorter
      // contention window once initialization succeeds.
      this.db.exec(
        `PRAGMA busy_timeout = ${options.readOnly ? DEFAULT_BUSY_TIMEOUT_MS : INITIALIZATION_BUSY_TIMEOUT_MS}; `
        + "PRAGMA foreign_keys = ON;",
      );
      // Reject a known future schema before changing journal, schema, or setup-lock state.
      this.assertSupportedSchemaVersion();
      if (options.readOnly) {
        this.db.exec("PRAGMA query_only = ON;");
        return;
      }
      try {
        this.withInitializationLock(root, () => {
          // Reinspect after waiting because another initializer may have changed the schema.
          this.assertSupportedSchemaVersion();
          this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
          this.initializeSchema();
        });
      } finally {
        this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
      }
      try {
        chmodSync(this.path, FILE_MODE);
      } catch {
        // Non-fatal on filesystems without POSIX modes.
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    if (isAsyncCallback(fn)) throw new TypeError("State database transaction callbacks must be synchronous");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      if (isThenable(result)) throw new TypeError("State database transaction callbacks must be synchronous");
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw error;
    }
  }

  getJson<T>(namespace: string, key: string): T | undefined {
    const row = this.db.prepare(
      "SELECT value FROM kv_state WHERE namespace = ? AND key = ?",
    ).get(namespace, key) as SqlRow | undefined;
    return typeof row?.value === "string" ? JSON.parse(row.value) as T : undefined;
  }

  setJson(namespace: string, key: string, value: unknown): number {
    const now = Date.now();
    const row = this.db.prepare(
      `INSERT INTO kv_state(namespace, key, value, revision, updated_at)
       VALUES(?, ?, ?, 1, ?)
       ON CONFLICT(namespace, key) DO UPDATE SET
         value=excluded.value,
         revision=kv_state.revision + 1,
         updated_at=excluded.updated_at
       RETURNING revision`,
    ).get(namespace, key, JSON.stringify(value), now) as SqlRow;
    return Number(row.revision);
  }

  updateJson<T>(namespace: string, key: string, fallback: T, update: (current: T) => T): T {
    return this.inTransaction(() => {
      const current = this.getJson<T>(namespace, key) ?? fallback;
      const next = update(structuredClone(current));
      this.setJson(namespace, key, next);
      return next;
    });
  }

  delete(namespace: string, key: string): boolean {
    return Number(this.db.prepare(
      "DELETE FROM kv_state WHERE namespace = ? AND key = ?",
    ).run(namespace, key).changes) > 0;
  }

  deleteJsonIf<T>(namespace: string, key: string, predicate: (current: T) => boolean): boolean {
    return this.transaction(() => {
      const current = this.getJson<T>(namespace, key);
      if (current === undefined || !predicate(structuredClone(current))) return false;
      return this.delete(namespace, key);
    });
  }

  /** Start a new terminal lifetime without carrying forward stale output. */
  resetTerminalOutput(terminalId: string): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM terminal_output_chunks WHERE terminal_id = ?").run(terminalId);
      this.db.prepare("DELETE FROM terminal_output_state WHERE terminal_id = ?").run(terminalId);
      this.db.prepare(
        "INSERT INTO terminal_output_state(terminal_id, base_cursor, end_cursor) VALUES(?, 0, 0)",
      ).run(terminalId);
    });
  }

  /** Persist one PTY delta immediately while retaining at most maxChars UTF-16 code units. */
  appendTerminalOutput(
    terminalId: string,
    data: string,
    maxChars: number,
  ): { baseCursor: number; endCursor: number } {
    const limit = Math.max(1, Math.floor(maxChars));
    return this.transaction(() => {
      let state = this.db.prepare(
        "SELECT base_cursor, end_cursor FROM terminal_output_state WHERE terminal_id = ?",
      ).get(terminalId) as SqlRow | undefined;
      if (!state) {
        this.db.prepare(
          "INSERT INTO terminal_output_state(terminal_id, base_cursor, end_cursor) VALUES(?, 0, 0)",
        ).run(terminalId);
        state = { base_cursor: 0, end_cursor: 0 };
      }

      let baseCursor = Number(state.base_cursor);
      const startCursor = Number(state.end_cursor);
      const endCursor = startCursor + data.length;
      if (data.length > 0) {
        this.db.prepare(
          `INSERT INTO terminal_output_chunks(terminal_id, start_cursor, end_cursor, data)
           VALUES(?, ?, ?, ?)`,
        ).run(terminalId, startCursor, endCursor, data);
      }

      const targetBase = Math.max(baseCursor, endCursor - limit);
      if (targetBase > baseCursor) {
        this.db.prepare(
          "DELETE FROM terminal_output_chunks WHERE terminal_id = ? AND end_cursor <= ?",
        ).run(terminalId, targetBase);
        const overlap = this.db.prepare(
          `SELECT start_cursor, end_cursor, data
             FROM terminal_output_chunks
            WHERE terminal_id = ? AND start_cursor < ? AND end_cursor > ?
            ORDER BY start_cursor
            LIMIT 1`,
        ).get(terminalId, targetBase, targetBase) as SqlRow | undefined;
        if (overlap) {
          const oldStart = Number(overlap.start_cursor);
          const chunkEnd = Number(overlap.end_cursor);
          const trimmed = String(overlap.data).slice(targetBase - oldStart);
          this.db.prepare(
            "DELETE FROM terminal_output_chunks WHERE terminal_id = ? AND start_cursor = ?",
          ).run(terminalId, oldStart);
          this.db.prepare(
            `INSERT INTO terminal_output_chunks(terminal_id, start_cursor, end_cursor, data)
             VALUES(?, ?, ?, ?)`,
          ).run(terminalId, targetBase, chunkEnd, trimmed);
        }
        baseCursor = targetBase;
      }

      this.db.prepare(
        "UPDATE terminal_output_state SET base_cursor = ?, end_cursor = ? WHERE terminal_id = ?",
      ).run(baseCursor, endCursor, terminalId);
      return { baseCursor, endCursor };
    });
  }

  getTerminalOutput(terminalId: string): TerminalOutputSnapshot | undefined {
    const state = this.db.prepare(
      "SELECT base_cursor, end_cursor FROM terminal_output_state WHERE terminal_id = ?",
    ).get(terminalId) as SqlRow | undefined;
    if (!state) return undefined;
    const chunks = this.db.prepare(
      "SELECT data FROM terminal_output_chunks WHERE terminal_id = ? ORDER BY start_cursor",
    ).all(terminalId) as SqlRow[];
    return {
      output: chunks.map((row) => String(row.data)).join(""),
      baseCursor: Number(state.base_cursor),
      endCursor: Number(state.end_cursor),
    };
  }

  listJson<T>(namespace: string, limit = 100): Array<{ key: string; value: T; revision: number; updatedAt: number }> {
    const rows = this.db.prepare(
      "SELECT key, value, revision, updated_at FROM kv_state WHERE namespace = ? ORDER BY updated_at DESC LIMIT ?",
    ).all(namespace, Math.max(1, Math.min(10_000, limit))) as SqlRow[];
    return rows.map((row) => ({
      key: String(row.key), value: JSON.parse(String(row.value)) as T,
      revision: Number(row.revision), updatedAt: Number(row.updated_at),
    }));
  }

  appendAudit(event: { type: string; [key: string]: unknown }, ts = Date.now()): void {
    this.db.prepare("INSERT INTO audit_events(ts, type, payload) VALUES(?, ?, ?)").run(ts, event.type, JSON.stringify({ ...event, ts }));
  }

  /** The latest events, oldest first. */
  listAudit(limit: number): AuditEvent[] {
    const rows = this.db.prepare("SELECT payload FROM audit_events ORDER BY id DESC LIMIT ?").all(limit) as SqlRow[];
    return rows.reverse().map(({ payload }) => JSON.parse(String(payload)) as AuditEvent);
  }

  deleteAuditBefore(ts: number): void {
    this.db.prepare("DELETE FROM audit_events WHERE ts < ?").run(ts);
  }

  tryAcquireLeader(resource: string, ownerId: string, ttlMs: number, now = Date.now()): LeaderLease | null {
    const leaseUntil = now + Math.max(1_000, ttlMs);
    return this.transaction(() => {
      const existing = this.db.prepare(
        "SELECT resource, owner_id, lease_until, revision FROM leader_leases WHERE resource = ?",
      ).get(resource) as SqlRow | undefined;
      if (existing && String(existing.owner_id) !== ownerId && Number(existing.lease_until) > now) return null;
      const row = this.db.prepare(
        `INSERT INTO leader_leases(resource, owner_id, lease_until, revision)
         VALUES(?, ?, ?, 1)
         ON CONFLICT(resource) DO UPDATE SET
           owner_id=excluded.owner_id,
           lease_until=excluded.lease_until,
           revision=leader_leases.revision + 1
         RETURNING resource, owner_id, lease_until, revision`,
      ).get(resource, ownerId, leaseUntil) as SqlRow;
      return {
        resource: String(row.resource),
        ownerId: String(row.owner_id),
        leaseUntil: Number(row.lease_until),
        revision: Number(row.revision),
      };
    });
  }

  releaseLeader(resource: string, ownerId: string): boolean {
    return Number(this.db.prepare(
      "DELETE FROM leader_leases WHERE resource = ? AND owner_id = ?",
    ).run(resource, ownerId).changes) > 0;
  }

  getLeader(resource: string, now = Date.now()): LeaderLease | null {
    const row = this.db.prepare(
      "SELECT resource, owner_id, lease_until, revision FROM leader_leases WHERE resource = ? AND lease_until > ?",
    ).get(resource, now) as SqlRow | undefined;
    return row ? {
      resource: String(row.resource),
      ownerId: String(row.owner_id),
      leaseUntil: Number(row.lease_until),
      revision: Number(row.revision),
    } : null;
  }

  createTask(input: Omit<DurableTaskRecord, "taskId" | "createdAt" | "updatedAt"> & { taskId?: string }): DurableTaskRecord {
    const now = Date.now();
    const taskId = input.taskId ?? `task_${randomUUID()}`;
    return this.transaction(() => {
      const existing = this.db.prepare(
        "SELECT * FROM tasks WHERE host_id = ? AND idempotency_key = ?",
      ).get(input.hostId, input.idempotencyKey) as SqlRow | undefined;
      if (existing) return this.taskFromRow(existing);
      const record: DurableTaskRecord = { ...input, taskId, createdAt: now, updatedAt: now };
      this.db.prepare(
        `INSERT INTO tasks(task_id, host_id, session_id, run_id, idempotency_key, kind, status, payload, result, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(taskId, input.hostId, input.sessionId, input.runId, input.idempotencyKey, input.kind,
        input.status, input.payload === undefined ? null : JSON.stringify(input.payload),
        input.result === undefined ? null : JSON.stringify(input.result), now, now);
      return record;
    });
  }

  getTask(taskId: string): DurableTaskRecord | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as SqlRow | undefined;
    return row ? this.taskFromRow(row) : null;
  }

  /** A cancelled task stays cancelled: a result that arrives later, also from another process, does not bring it back. */
  updateTask(taskId: string, status: DurableTaskRecord["status"], result?: unknown): DurableTaskRecord | null {
    this.db.prepare(
      "UPDATE tasks SET status = ?1, result = ?2, updated_at = ?3 WHERE task_id = ?4 AND (status <> 'cancelled' OR ?1 = 'cancelled')",
    ).run(status, result === undefined ? null : JSON.stringify(result), Date.now(), taskId);
    return this.getTask(taskId);
  }

  status(): StateDatabaseStatus {
    let writable = false;
    try {
      this.transaction(() => {
        this.db.prepare(
          `INSERT INTO metadata(key, value, updated_at) VALUES('readiness_probe', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        ).run(String(Date.now()), Date.now());
      });
      writable = true;
    } catch {
      writable = false;
    }
    const journal = this.db.prepare("PRAGMA journal_mode").get() as SqlRow;
    const synchronous = this.db.prepare("PRAGMA synchronous").get() as SqlRow;
    const synchronousValue = Number(synchronous.synchronous);
    return {
      path: this.path,
      schemaVersion: STATE_SCHEMA_VERSION,
      journalMode: String(journal.journal_mode ?? "unknown"),
      synchronousMode: synchronousValue === 3 ? "extra" : synchronousValue === 2 ? "full"
        : synchronousValue === 1 ? "normal" : synchronousValue === 0 ? "off" : "unknown",
      writable,
    };
  }

  private withInitializationLock(root: string, initialize: () => void): void {
    const lockPath = path.join(root, INIT_LOCK_DB_FILE);
    const lock = new DatabaseSync(lockPath);
    try {
      lock.exec(`PRAGMA busy_timeout = ${INITIALIZATION_BUSY_TIMEOUT_MS}; BEGIN EXCLUSIVE;`);
      try {
        chmodSync(lockPath, FILE_MODE);
      } catch {
        // Non-fatal on filesystems without POSIX modes.
      }
      initialize();
    } finally {
      try {
        if (lock.isTransaction) lock.exec("ROLLBACK");
      } finally {
        lock.close();
      }
    }
  }

  private assertSupportedSchemaVersion(): void {
    const metadataExists = this.db.prepare(
      "SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = 'metadata'",
    ).get() as SqlRow | undefined;
    const storedVersion = metadataExists
      ? this.db.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get() as SqlRow | undefined
      : undefined;
    if (!storedVersion) return;
    const parsed = Number(storedVersion.value);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > STATE_SCHEMA_VERSION) {
      throw new Error(`Unsupported state database schema version: ${String(storedVersion.value)}`);
    }
  }

  private initializeSchema(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.assertSupportedSchemaVersion();
      this.db.exec(STATE_SCHEMA);
      const schemaRow = this.db.prepare(
        "SELECT value FROM metadata WHERE key = 'schema_version'",
      ).get() as SqlRow | undefined;
      if (String(schemaRow?.value ?? "") !== String(STATE_SCHEMA_VERSION)) {
        this.db.prepare(
          `INSERT INTO metadata(key, value, updated_at) VALUES('schema_version', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        ).run(String(STATE_SCHEMA_VERSION), Date.now());
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Preserve the schema initialization failure.
      }
      throw error;
    }
  }

  private inTransaction<T>(fn: () => T): T {
    return this.db.isTransaction ? fn() : this.transaction(fn);
  }

  private taskFromRow(row: SqlRow): DurableTaskRecord {
    return {
      taskId: String(row.task_id),
      hostId: String(row.host_id),
      sessionId: String(row.session_id),
      runId: String(row.run_id),
      idempotencyKey: String(row.idempotency_key),
      kind: String(row.kind),
      status: String(row.status) as DurableTaskRecord["status"],
      payload: typeof row.payload === "string" ? JSON.parse(row.payload) : undefined,
      result: typeof row.result === "string" ? JSON.parse(row.result) : undefined,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }
}
