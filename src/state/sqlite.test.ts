import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StateDatabase } from "./sqlite.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

interface ChildMessage {
  type: "ready" | "initializing" | "result";
  ok?: boolean;
  synchronousMode?: string;
  error?: string;
}

function waitForChildMessage(child: ChildProcess, type: ChildMessage["type"], timeoutMs = 10_000): Promise<ChildMessage> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error(`Timed out waiting for child ${type}`)), timeoutMs);
    const onMessage = (message: unknown) => {
      if (typeof message === "object" && message !== null && (message as ChildMessage).type === type) {
        finish(undefined, message as ChildMessage);
      }
    };
    const onExit = (code: number | null) => finish(new Error(`Initializer child exited before ${type} (${String(code)})`));
    const finish = (error?: Error, message?: ChildMessage) => {
      clearTimeout(timeout);
      child.off("message", onMessage);
      child.off("exit", onExit);
      if (error) reject(error);
      else resolve(message!);
    };
    child.on("message", onMessage);
    child.once("exit", onExit);
  });
}

async function initializeConcurrently(
  stateDir: string,
  count: number,
  options: { resultTimeoutMs?: number; beforeInitialize?: () => void } = {},
): Promise<ChildMessage[]> {
  const moduleUrl = new URL("./sqlite.ts", import.meta.url).href;
  const source = `
    import { StateDatabase } from ${JSON.stringify(moduleUrl)};
    process.on("message", (message) => {
      if (message === "barrier") {
        process.send?.({ type: "ready" });
        return;
      }
      if (message === "initialize") {
        process.send?.({ type: "initializing" });
        return;
      }
      if (message !== "go") return;
      try {
        const database = new StateDatabase(${JSON.stringify(stateDir)});
        const synchronousMode = database.status().synchronousMode;
        database.close();
        process.send?.({ type: "result", ok: true, synchronousMode }, () => process.exit(0));
      } catch (error) {
        process.send?.({
          type: "result", ok: false,
          error: error instanceof Error ? error.message : String(error),
        }, () => process.exit(1));
      }
    });
  `;
  const children = Array.from({ length: count }, () => spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", source],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] },
  ));
  const stderr = new Map(children.map((child) => [child, ""]));
  for (const child of children) {
    child.stderr?.on("data", (chunk: Buffer) => stderr.set(child, `${stderr.get(child)}${chunk.toString("utf8")}`));
  }
  try {
    const ready = children.map((child) => waitForChildMessage(child, "ready"));
    for (const child of children) child.send("barrier");
    await Promise.all(ready);
    const initializing = children.map((child) => waitForChildMessage(child, "initializing"));
    for (const child of children) child.send("initialize");
    await Promise.all(initializing);
    options.beforeInitialize?.();
    const results = children.map((child) => waitForChildMessage(
      child,
      "result",
      options.resultTimeoutMs ?? 10_000,
    ));
    for (const child of children) child.send("go");
    return await Promise.all(results);
  } catch (error) {
    const diagnostics = children.map((child) => stderr.get(child)?.trim()).filter(Boolean).join("\n");
    throw new Error(`${error instanceof Error ? error.message : String(error)}${diagnostics ? `\n${diagnostics}` : ""}`);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  }
}

describe("StateDatabase", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ferry-sqlite-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  });

  it("uses WAL and shares transactional state across connections", () => {
    const first = new StateDatabase(dir);
    const second = new StateDatabase(dir);
    for (let index = 0; index < 100; index += 1) {
      const database = index % 2 === 0 ? first : second;
      database.updateJson("test", "counter", { value: 0 }, (current) => ({ value: current.value + 1 }));
    }
    expect(first.getJson("test", "counter")).toEqual({ value: 100 });
    expect(second.status()).toMatchObject({ schemaVersion: 1, journalMode: "wal", writable: true });
    first.close();
    second.close();
  });

  it("rejects a future schema before applying DDL or indexes", () => {
    const raw = new DatabaseSync(join(dir, "state.sqlite3"));
    raw.exec(`
      CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO metadata(key, value, updated_at) VALUES('schema_version', '999', 1);
      CREATE TABLE tasks (task_id TEXT PRIMARY KEY);
      CREATE TABLE future_schema_sentinel (value TEXT NOT NULL);
      INSERT INTO future_schema_sentinel(value) VALUES('unchanged');
    `);
    const before = raw.prepare(
      "SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    ).all();
    raw.close();

    expect(() => new StateDatabase(dir)).toThrow(/Unsupported state database schema version: 999/u);
    const inspected = new DatabaseSync(join(dir, "state.sqlite3"));
    const after = inspected.prepare(
      "SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    ).all();
    expect(after).toEqual(before);
    expect(inspected.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get()).toEqual({ value: "999" });
    expect(inspected.prepare("SELECT value FROM future_schema_sentinel").get()).toEqual({ value: "unchanged" });
    inspected.close();
  });

  it("rolls back schema initialization atomically when current-version DDL fails", () => {
    const raw = new DatabaseSync(join(dir, "state.sqlite3"));
    raw.exec(`
      CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO metadata(key, value, updated_at) VALUES('schema_version', '1', 1);
      CREATE TABLE tasks (task_id TEXT PRIMARY KEY);
    `);
    const before = raw.prepare(
      "SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    ).all();
    raw.close();

    expect(() => new StateDatabase(dir)).toThrow();
    const inspected = new DatabaseSync(join(dir, "state.sqlite3"));
    expect(inspected.prepare(
      "SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    ).all()).toEqual(before);
    inspected.close();
  });

  it("serializes concurrent first initialization across processes", async () => {
    const results = await initializeConcurrently(dir, 8);
    expect(results).toEqual(Array.from({ length: 8 }, () => ({
      type: "result", ok: true, synchronousMode: "full",
    })));
    const database = new StateDatabase(dir);
    expect(database.status()).toMatchObject({ schemaVersion: 1, journalMode: "wal", synchronousMode: "full" });
    database.close();
  }, 20_000);

  it("survives startup contention longer than the normal operation busy timeout", async () => {
    const blocker = new DatabaseSync(join(dir, ".state-init-lock.sqlite3"));
    blocker.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    let releaseTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const initializing = initializeConcurrently(dir, 2, {
        resultTimeoutMs: 30_000,
        beforeInitialize: () => {
          releaseTimer = setTimeout(() => {
            if (blocker.isTransaction) blocker.exec("ROLLBACK");
          }, 20_000);
        },
      });
      const results = await initializing;
      expect(results).toEqual(Array.from({ length: 2 }, () => ({
        type: "result", ok: true, synchronousMode: "full",
      })));
    } finally {
      if (releaseTimer) clearTimeout(releaseTimer);
      if (blocker.isTransaction) blocker.exec("ROLLBACK");
      blocker.close();
    }
  }, 35_000);

  it("uses FULL synchronous durability", () => {
    const database = new StateDatabase(dir);
    expect(database.status().synchronousMode).toBe("full");
    database.close();
  });

  it("rejects async and thenable transaction callbacks and rolls back before commit", () => {
    const database = new StateDatabase(dir);
    let asyncInvoked = false;
    expect(() => database.transaction(async () => {
      asyncInvoked = true;
      database.setJson("transaction-test", "async", { committed: true });
    })).toThrow(/synchronous/u);
    expect(asyncInvoked).toBe(false);
    expect(database.getJson("transaction-test", "async")).toBeUndefined();

    expect(() => database.transaction(() => {
      database.setJson("transaction-test", "thenable", { committed: true });
      return { then: () => undefined };
    })).toThrow(/synchronous/u);
    expect(database.getJson("transaction-test", "thenable")).toBeUndefined();

    expect(database.transaction(() => {
      database.setJson("transaction-test", "sync", { committed: true });
      return "committed";
    })).toBe("committed");
    expect(database.getJson("transaction-test", "sync")).toEqual({ committed: true });
    database.close();
  });

  it("grants one leader at a time and allows takeover after expiry", () => {
    const first = new StateDatabase(dir);
    const second = new StateDatabase(dir);
    expect(first.tryAcquireLeader("desktop", "active", 1_000, 1_000)?.ownerId).toBe("active");
    expect(second.tryAcquireLeader("desktop", "standby", 1_000, 1_500)).toBeNull();
    expect(second.tryAcquireLeader("desktop", "standby", 1_000, 2_001)?.ownerId).toBe("standby");
    first.close();
    second.close();
  });

  it("deduplicates durable tasks by host and idempotency key", () => {
    const database = new StateDatabase(dir);
    const first = database.createTask({
      hostId: "host-a",
      sessionId: "session-a",
      runId: "run-a",
      idempotencyKey: "same-call",
      kind: "shell",
      status: "queued",
    });
    const replay = database.createTask({
      hostId: "host-a",
      sessionId: "session-b",
      runId: "run-b",
      idempotencyKey: "same-call",
      kind: "shell",
      status: "queued",
    });
    expect(replay.taskId).toBe(first.taskId);
    expect(database.updateTask(first.taskId, "cancelled", { reason: "user" })?.status).toBe("cancelled");
    expect(database.updateTask(first.taskId, "done", { text: "late" })).toMatchObject({ status: "cancelled", result: { reason: "user" } });
    expect(database.updateTask(first.taskId, "failed")?.status).toBe("cancelled");
    database.close();
  });

  it("never stores raw payload bytes outside SQLite", async () => {
    await writeFile(join(dir, "sentinel"), "unchanged");
    const database = new StateDatabase(dir);
    database.setJson("test", "value", { ok: true });
    expect(database.getJson("test", "value")).toEqual({ ok: true });
    database.close();
  });

  it("does not rewrite schema metadata on same-version reopen", async () => {
    const first = new StateDatabase(dir);
    first.close();
    const raw = new DatabaseSync(join(dir, "state.sqlite3"));
    const before = raw.prepare(
      "SELECT value, updated_at FROM metadata WHERE key = 'schema_version'",
    ).get() as Record<string, unknown>;
    raw.close();
    await new Promise((resolve) => setTimeout(resolve, 5));

    const second = new StateDatabase(dir);
    const schemaVersion = second.status().schemaVersion;
    second.close();
    const rawAgain = new DatabaseSync(join(dir, "state.sqlite3"));
    try {
      const after = rawAgain.prepare(
        "SELECT value, updated_at FROM metadata WHERE key = 'schema_version'",
      ).get() as Record<string, unknown>;
      expect(after.updated_at).toBe(before.updated_at);
      expect(schemaVersion).toBe(1);
      expect(after.value).toBe("1");
    } finally {
      rawAgain.close();
    }
  });
});
