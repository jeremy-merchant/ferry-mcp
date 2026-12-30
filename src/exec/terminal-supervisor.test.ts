import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StateDatabase } from "../state/sqlite.js";
import { callTerminalSupervisor } from "./terminal-client.js";
import { startTerminalSupervisor, terminalSocketPath } from "./terminal-supervisor.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const directories: string[] = [];
const servers: net.Server[] = [];

async function waitListening(server: net.Server): Promise<void> {
  if (server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
}

async function closeServer(server: net.Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function waitForTerminal(
  stateDir: string,
  terminalId: string,
  predicate: (value: Record<string, unknown>) => boolean,
  timeoutMs = 10_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    last = await callTerminalSupervisor(stateDir, { op: "read", terminalId }) as Record<string, unknown>;
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for terminal ${terminalId}: ${JSON.stringify(last)}`);
}

function rawStateDatabase(stateDir: string): DatabaseSyncType {
  return new DatabaseSync(path.join(stateDir, "state.sqlite3"));
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => closeServer(server).catch(() => undefined)));
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
});

describe("the process that runs commands", () => {
  const endless = process.platform === "win32"
    ? { shell: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-Command", "while ($true) { Start-Sleep -Seconds 1 }"] }
    : { shell: "/bin/sh", args: ["-c", "while :; do sleep 1; done"] };

  it("does not start a command again after a restart, and says that it was interrupted", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ferry-terminal-restart-"));
    directories.push(stateDir);
    const first = startTerminalSupervisor(stateDir);
    servers.push(first);
    await waitListening(first);
    await callTerminalSupervisor(stateDir, { op: "start", terminalId: "job", cwd: stateDir, ...endless });
    await closeServer(first);
    servers.splice(servers.indexOf(first), 1);

    const second = startTerminalSupervisor(stateDir);
    servers.push(second);
    await waitListening(second);
    await expect(callTerminalSupervisor(stateDir, { op: "list" })).resolves.toMatchObject([{ terminalId: "job", status: "interrupted" }]);
  });

  it("goes on when somebody asks and does not wait for the answer", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ferry-terminal-hangup-"));
    directories.push(stateDir);
    const supervisor = startTerminalSupervisor(stateDir);
    servers.push(supervisor);
    await waitListening(supervisor);
    const errors: unknown[] = [];
    supervisor.on("connection", (socket) => setImmediate(() => { if (socket.listenerCount("error") === 0) errors.push("a lost connection would end the supervisor"); }));
    for (let round = 0; round < 50; round += 1) {
      const socket = net.createConnection(terminalSocketPath(stateDir));
      await new Promise((done) => socket.once("connect", done));
      socket.write('{"op":"list"}\\n');
      socket.destroy();
    }
    await expect(callTerminalSupervisor(stateDir, { op: "list" })).resolves.toEqual([]);
    expect(errors).toEqual([]);
  });

  it("ends when nobody needs it, but never while a command runs", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ferry-terminal-idle-"));
    directories.push(stateDir);
    const supervisor = startTerminalSupervisor(stateDir, { idleExitMs: 50, watchIntervalMs: 20 });
    servers.push(supervisor);
    await waitListening(supervisor);
    await callTerminalSupervisor(stateDir, { op: "start", terminalId: "job", cwd: stateDir, ...endless });
    await new Promise((done) => setTimeout(done, 300));
    expect(supervisor.listening).toBe(true);
    await callTerminalSupervisor(stateDir, { op: "close", terminalId: "job" });
    await vi.waitFor(() => expect(supervisor.listening).toBe(false), { timeout: 5_000 });
  });

  it("enforces one live supervisor per state directory without stealing its socket", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ferry-terminal-singleton-"));
    directories.push(stateDir);
    const first = startTerminalSupervisor(stateDir);
    servers.push(first);
    await waitListening(first);

    let duplicate: net.Server | undefined;
    let duplicateError: unknown;
    try {
      duplicate = startTerminalSupervisor(stateDir);
    } catch (error) {
      duplicateError = error;
    }
    if (duplicate) {
      servers.push(duplicate);
      await waitListening(duplicate);
    }

    expect(duplicateError).toBeInstanceOf(Error);
    expect(String((duplicateError as Error | undefined)?.message ?? "")).toMatch(/supervisor.*already active/iu);
    await expect(callTerminalSupervisor(stateDir, { op: "list" })).resolves.toEqual([]);
  });

  it("reclaims a fresh owner lock when its recorded supervisor pid is already dead", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ferry-terminal-stale-owner-"));
    directories.push(stateDir);
    const lockPath = path.join(stateDir, ".terminal-supervisor-owner");
    await fs.mkdir(lockPath, { mode: 0o700 });
    await fs.writeFile(path.join(lockPath, "pid"), "2147483647\n", { mode: 0o600 });

    const server = startTerminalSupervisor(stateDir);
    servers.push(server);
    await waitListening(server);
    await expect(callTerminalSupervisor(stateDir, { op: "list" })).resolves.toEqual([]);
  });

  it("writes the output of a running command to the disk", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ferry-terminal-delta-"));
    directories.push(stateDir);
    const server = startTerminalSupervisor(stateDir);
    servers.push(server);
    await waitListening(server);

    await callTerminalSupervisor(stateDir, {
      op: "start",
      terminalId: "delta-live",
      cwd: stateDir,
      shell: process.execPath,
      args: ["-e", "process.stdout.write('DELTA_READY'); setInterval(() => {}, 1000)"],
    });
    await waitForTerminal(stateDir, "delta-live", (value) => String(value.output ?? "").includes("DELTA_READY"));

    // It is written in batches.
    await new Promise((done) => setTimeout(done, 500));
    const database = rawStateDatabase(stateDir);
    try {
      const state = database.prepare(
        "SELECT base_cursor, end_cursor FROM terminal_output_state WHERE terminal_id = ?",
      ).get("delta-live") as Record<string, unknown> | undefined;
      const chunks = database.prepare(
        "SELECT start_cursor, end_cursor, data FROM terminal_output_chunks WHERE terminal_id = ? ORDER BY start_cursor",
      ).all("delta-live") as Array<Record<string, unknown>>;
      expect(state).toMatchObject({ base_cursor: 0 });
      expect(Number(state?.end_cursor)).toBeGreaterThanOrEqual("DELTA_READY".length);
      expect(chunks.map((row) => String(row.data)).join("")).toContain("DELTA_READY");
    } finally {
      database.close();
    }
  });

  it("keeps the PTY alive and retries buffered output after a transient SQLite append failure", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ferry-terminal-transient-db-"));
    directories.push(stateDir);
    const originalAppend = StateDatabase.prototype.appendTerminalOutput;
    let failOnce = true;
    vi.spyOn(StateDatabase.prototype, "appendTerminalOutput").mockImplementation(function (this: StateDatabase, ...args) {
      if (failOnce) {
        failOnce = false;
        throw new Error("SQLITE_BUSY: simulated transient terminal output contention");
      }
      return originalAppend.apply(this, args as Parameters<typeof originalAppend>);
    });

    const server = startTerminalSupervisor(stateDir);
    servers.push(server);
    await waitListening(server);
    await callTerminalSupervisor(stateDir, {
      op: "start",
      terminalId: "transient-db",
      cwd: stateDir,
      shell: process.execPath,
      args: [
        "-e",
        "process.stdout.write('FIRST_CHUNK'); setTimeout(() => process.stdout.write('SECOND_CHUNK'), 40); setTimeout(() => process.exit(0), 100)",
      ],
    });

    const finished = await waitForTerminal(
      stateDir,
      "transient-db",
      (value) => value.status === "exited" && String(value.output ?? "").includes("SECOND_CHUNK"),
    );
    expect(server.listening).toBe(true);
    expect(String(finished.output)).toContain("FIRST_CHUNK");
    expect(String(finished.output)).toContain("SECOND_CHUNK");

    const database = rawStateDatabase(stateDir);
    try {
      const chunks = database.prepare(
        "SELECT data FROM terminal_output_chunks WHERE terminal_id = ? ORDER BY start_cursor",
      ).all("transient-db") as Array<Record<string, unknown>>;
      expect(chunks.map((row) => String(row.data)).join("")).toContain("FIRST_CHUNK");
      expect(chunks.map((row) => String(row.data)).join("")).toContain("SECOND_CHUNK");
    } finally {
      database.close();
    }
  });

  it("loses nothing at the end of a long output, even on a slow disk", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ferry-terminal-slow-"));
    directories.push(stateDir);
    const append = StateDatabase.prototype.appendTerminalOutput;
    vi.spyOn(StateDatabase.prototype, "appendTerminalOutput").mockImplementation(function (this: StateDatabase, ...args) {
      for (const until = Date.now() + 20; Date.now() < until;) { /* A disk that takes its time. */ }
      return append.apply(this, args as Parameters<typeof append>);
    });
    const server = startTerminalSupervisor(stateDir);
    servers.push(server);
    await waitListening(server);
    await callTerminalSupervisor(stateDir, {
      op: "start", terminalId: "long", cwd: stateDir, shell: process.execPath, args: ["-e", "process.stdout.write('line\\n'.repeat(100_000) + 'THE END')"],
    });
    const finished = await waitForTerminal(stateDir, "long", (value) => value.status === "exited");
    expect(String(finished.output).slice(-7)).toBe("THE END");
  });

  it("never launches a PTY when durable output initialization fails", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ferry-terminal-init-fail-"));
    directories.push(stateDir);
    const marker = path.join(stateDir, "should-not-exist");
    const reset = vi.spyOn(StateDatabase.prototype, "resetTerminalOutput").mockImplementation(() => {
      throw new Error("SQLITE_BUSY: simulated terminal initialization contention");
    });
    const server = startTerminalSupervisor(stateDir);
    servers.push(server);
    await waitListening(server);

    await expect(callTerminalSupervisor(stateDir, {
      op: "start",
      terminalId: "init-fails",
      cwd: stateDir,
      shell: process.execPath,
      args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'launched')`],
    })).rejects.toThrow(/terminal initialization contention/u);
    expect(reset).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect(fs.access(marker)).rejects.toThrow();
  });

  it("bounds durable chunk output at 2M UTF-16 code units with explicit cursors", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ferry-terminal-retention-"));
    directories.push(stateDir);
    const server = startTerminalSupervisor(stateDir);
    servers.push(server);
    await waitListening(server);

    const payloadChars = 2_000_100;
    await callTerminalSupervisor(stateDir, {
      op: "start",
      terminalId: "delta-retention",
      cwd: stateDir,
      shell: process.execPath,
      args: [
        "-e",
        `process.stdout.write('x'.repeat(${payloadChars}) + '😀TAIL')`,
      ],
    });
    await waitForTerminal(
      stateDir,
      "delta-retention",
      (value) => value.status === "exited" && Number(value.cursor ?? 0) >= payloadChars,
      20_000,
    );

    const database = rawStateDatabase(stateDir);
    try {
      const state = database.prepare(
        "SELECT base_cursor, end_cursor FROM terminal_output_state WHERE terminal_id = ?",
      ).get("delta-retention") as Record<string, unknown> | undefined;
      const chunks = database.prepare(
        "SELECT start_cursor, end_cursor, data FROM terminal_output_chunks WHERE terminal_id = ? ORDER BY start_cursor",
      ).all("delta-retention") as Array<Record<string, unknown>>;
      const retained = chunks.map((row) => String(row.data)).join("");
      const baseCursor = Number(state?.base_cursor);
      const endCursor = Number(state?.end_cursor);

      expect(endCursor - baseCursor).toBeLessThanOrEqual(2_000_000);
      expect(retained.length).toBe(endCursor - baseCursor);
      expect(retained.endsWith("😀TAIL")).toBe(true);
      expect("😀".length).toBe(2);
      expect(baseCursor).toBeGreaterThan(0);
      expect(chunks.every((row) => Number(row.end_cursor) >= Number(row.start_cursor))).toBe(true);
    } finally {
      database.close();
    }
  }, 30_000);

  it("recovers historical output from chunks after legacy output is removed before restart", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ferry-terminal-history-"));
    directories.push(stateDir);
    const first = startTerminalSupervisor(stateDir);
    servers.push(first);
    await waitListening(first);

    await callTerminalSupervisor(stateDir, {
      op: "start",
      terminalId: "delta-history",
      cwd: stateDir,
      shell: process.execPath,
      args: ["-e", "process.stdout.write('HISTORY_FROM_CHUNKS')"],
    });
    const finished = await waitForTerminal(
      stateDir,
      "delta-history",
      (value) => value.status === "exited" && String(value.output ?? "").includes("HISTORY_FROM_CHUNKS"),
    );

    const proof = rawStateDatabase(stateDir);
    try {
      const rows = proof.prepare(
        "SELECT data FROM terminal_output_chunks WHERE terminal_id = ? ORDER BY start_cursor",
      ).all("delta-history") as Array<Record<string, unknown>>;
      expect(rows.map((row) => String(row.data)).join("")).toContain("HISTORY_FROM_CHUNKS");
    } finally {
      proof.close();
    }

    await closeServer(first);
    servers.splice(servers.indexOf(first), 1);

    const cleanup = rawStateDatabase(stateDir);
    try {
      cleanup.prepare(
        "DELETE FROM kv_state WHERE namespace = 'terminal_output' AND key = ?",
      ).run("delta-history");
    } finally {
      cleanup.close();
    }

    const second = startTerminalSupervisor(stateDir);
    servers.push(second);
    await waitListening(second);
    const historical = await callTerminalSupervisor(stateDir, {
      op: "read",
      terminalId: "delta-history",
      cursor: 0,
    }) as Record<string, unknown>;

    expect(historical.status).toBe("exited");
    expect(String(historical.output ?? "")).toContain("HISTORY_FROM_CHUNKS");
    expect(historical.cursor).toBe(finished.cursor);
    expect(historical.cursorReset).toBe(false);
  });
});
