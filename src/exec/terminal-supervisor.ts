import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { IPty } from "node-pty";
import { spawn as spawnPty } from "node-pty";
import { StateDatabase } from "../state/sqlite.js";
import { buildSafeChildEnv } from "./command-runner.js";

const MAX_OUTPUT_CHARS = 2_000_000;
const TERMINAL_SUPERVISOR_WAIT_MAX_MS = 60 * 60 * 1_000;
const TERMINAL_SUPERVISOR_OWNER_LOCK = ".terminal-supervisor-owner";
const WATCH_INTERVAL_MS = 30_000;
const FLUSH_INTERVAL_MS = 100;
const TERMINAL_SUPERVISOR_STALE_LOCK_MS = 15_000;

export interface TerminalRequest {
  op: "start" | "list" | "status" | "read" | "wait" | "write" | "resize" | "signal" | "close";
  terminalId?: string;
  cwd?: string;
  shell?: string;
  args?: string[];
  cols?: number;
  rows?: number;
  data?: string;
  cursor?: number;
  signal?: string;
  envMode?: "safe" | "inherit";
  safeEnv?: Record<string, string>;
  timeoutMs?: number;
}

interface ManagedTerminal {
  terminalId: string;
  pty: IPty;
  cwd: string;
  shell: string;
  args: string[];
  envMode: "safe" | "inherit";
  cols: number;
  rows: number;
  output: string;
  baseCursor: number;
  pendingDurableOutput: string;
  flushTimer?: NodeJS.Timeout;
  createdAt: number;
  updatedAt: number;
  exitedAt?: number;
  exitCode?: number;
}

export interface TerminalSupervisorOptions {
  /** Test/diagnostic observer for active wait subscriptions. */
  onWaitSubscriptionCount?: (count: number) => void;
  /** Ends the supervisor when nothing runs and nobody asked for this long. */
  idleExitMs?: number;
  /** How often to look whether it is still needed. Tests shorten it. */
  watchIntervalMs?: number;
}

interface TerminalReceipt {
  terminalId: string;
  pid?: number;
  cwd: string;
  shell: string;
  args: string[];
  envMode?: "safe" | "inherit";
  cols?: number;
  rows?: number;
  status: "running" | "exited" | "interrupted";
  createdAt: number;
  updatedAt: number;
  exitedAt?: number;
  exitCode?: number;
  cursor?: number;
  recovery?: "interrupted";
  previousPid?: number;
}

export function terminalSocketPath(stateDir: string): string {
  const digest = createHash("sha256").update(path.resolve(stateDir)).digest("hex").slice(0, 20);
  if (process.platform === "win32") return "\\\\.\\pipe\\ferry-terminal-" + digest;
  // AF_UNIX paths are limited to roughly 104 bytes on macOS. State roots
  // can be deeply nested, so use a hashed, owner-only socket in the OS temp
  // directory while keeping durable receipts in stateDir.
  return path.join(os.tmpdir(), "ferry-terminal-" + digest + ".sock");
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function acquireSupervisorOwnership(stateDir: string): string {
  const lockPath = path.join(stateDir, TERMINAL_SUPERVISOR_OWNER_LOCK);
  const ownerPath = path.join(lockPath, "pid");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      mkdirSync(lockPath, { mode: 0o700 });
      try {
        writeFileSync(ownerPath, `${process.pid}\n`, { mode: 0o600 });
      } catch (error) {
        rmSync(lockPath, { recursive: true, force: true });
        throw error;
      }
      return lockPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let ownerPid: number | undefined;
      try {
        const parsed = Number.parseInt(readFileSync(ownerPath, "utf8").trim(), 10);
        if (Number.isInteger(parsed) && parsed > 0) ownerPid = parsed;
      } catch {
        // Another process may have created the lock directory but not written
        // its owner record yet. The short bootstrap-age guard below handles it.
      }
      if (ownerPid !== undefined) {
        if (processIsAlive(ownerPid)) {
          throw new Error(`Terminal supervisor already active for state directory (pid ${ownerPid})`);
        }
        rmSync(lockPath, { recursive: true, force: true });
        continue;
      }
      const ageMs = Date.now() - statSync(lockPath).mtimeMs;
      if (ageMs < TERMINAL_SUPERVISOR_STALE_LOCK_MS) {
        throw new Error("Terminal supervisor bootstrap already active for state directory");
      }
      rmSync(lockPath, { recursive: true, force: true });
    }
  }
  throw new Error("Could not acquire terminal supervisor ownership");
}

function releaseSupervisorOwnership(lockPath: string): void {
  try {
    const ownerPid = Number.parseInt(readFileSync(path.join(lockPath, "pid"), "utf8").trim(), 10);
    if (ownerPid !== process.pid) return;
  } catch {
    return;
  }
  rmSync(lockPath, { recursive: true, force: true });
}

function summary(terminal: ManagedTerminal) {
  return {
    terminalId: terminal.terminalId,
    pid: terminal.pty.pid,
    cwd: terminal.cwd,
    shell: terminal.shell,
    args: terminal.args,
    envMode: terminal.envMode,
    cols: terminal.cols,
    rows: terminal.rows,
    status: terminal.exitedAt ? "exited" : "running",
    createdAt: terminal.createdAt,
    updatedAt: terminal.updatedAt,
    exitedAt: terminal.exitedAt,
    exitCode: terminal.exitCode,
    cursor: terminal.baseCursor + terminal.output.length,
  };
}

export function startTerminalSupervisor(
  stateDir: string,
  options: TerminalSupervisorOptions = {},
): net.Server {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const ownershipLock = acquireSupervisorOwnership(stateDir);
  const socketPath = terminalSocketPath(stateDir);
  try {
    if (process.platform !== "win32") rmSync(socketPath, { force: true });
  } catch (error) {
    releaseSupervisorOwnership(ownershipLock);
    throw error;
  }
  const terminals = new Map<string, ManagedTerminal>();
  const receipts = new Map<string, TerminalReceipt>();
  let database: StateDatabase;
  try {
    database = new StateDatabase(stateDir);
  } catch (error) {
    releaseSupervisorOwnership(ownershipLock);
    throw error;
  }
  let closing = false;
  let activeWaitSubscriptions = 0;
  const changeWaitSubscriptionCount = (delta: number) => {
    activeWaitSubscriptions += delta;
    options.onWaitSubscriptionCount?.(activeWaitSubscriptions);
  };

  const persist = () => database.setJson("terminal", "sessions", [
    ...receipts.values(),
    ...[...terminals.values()].map(summary),
  ]);
  const persistBestEffort = () => {
    try { persist(); } catch { /* A transient state-store failure must not kill the PTY supervisor. */ }
  };
  const flushDurableOutput = (terminal: ManagedTerminal) => {
    if (!terminal.pendingDurableOutput) return;
    try {
      const durable = database.appendTerminalOutput(
        terminal.terminalId,
        terminal.pendingDurableOutput,
        MAX_OUTPUT_CHARS,
      );
      terminal.pendingDurableOutput = "";
      terminal.baseCursor = durable.baseCursor;
    } catch {
      // Keep enough pending output to retry after transient SQLite contention.
      // Never let an event-callback persistence failure terminate every PTY
      // owned by this detached supervisor.
      if (terminal.pendingDurableOutput.length > MAX_OUTPUT_CHARS) {
        terminal.pendingDurableOutput = terminal.pendingDurableOutput.slice(-MAX_OUTPUT_CHARS);
      }
    }
  };
  /**
   * Output is written to the disk in batches. After a program ends, node-pty waits only 200 ms for output that nobody has
   * read yet. Writing every piece at once took longer than that on a slow disk, and the end of the output was lost.
   */
  const flushSoon = (terminal: ManagedTerminal) => {
    terminal.flushTimer ??= setTimeout(() => {
      terminal.flushTimer = undefined;
      if (closing) return;
      flushDurableOutput(terminal);
      if (terminal.pendingDurableOutput) flushSoon(terminal);
    }, FLUSH_INTERVAL_MS);
  };
  const start = (request: TerminalRequest) => {
    const terminalId = request.terminalId ?? `term_${randomUUID()}`;
    if (terminals.has(terminalId)) return summary(terminals.get(terminalId)!);
    const shell = request.shell ?? (process.platform === "win32" ? "powershell.exe" : process.env.SHELL ?? "/bin/sh");
    const args = request.args ?? (process.platform === "win32" ? ["-NoLogo"] : ["-l"]);
    const cwd = path.resolve(request.cwd ?? os.homedir());
    const cols = Math.min(Math.max(request.cols ?? 120, 20), 500);
    const rows = Math.min(Math.max(request.rows ?? 40, 5), 200);
    const envMode = request.envMode ?? "inherit";
    const childEnv = envMode === "safe" ? buildSafeChildEnv() : { ...process.env };
    // Establish the durable lifetime before spawning the process. If SQLite is
    // unavailable, fail before any command can run and become an untracked
    // side effect that a caller might retry.
    database.resetTerminalOutput(terminalId);
    const pty = spawnPty(shell, args, {
      cwd,
      env: { ...childEnv, ...(request.safeEnv ?? {}), TERM: process.env.TERM ?? "xterm-256color" },
      cols,
      rows,
      name: "xterm-256color",
    });
    const terminal: ManagedTerminal = {
      terminalId, pty, cwd, shell, args, envMode, cols, rows,
      output: "", baseCursor: 0, pendingDurableOutput: "", createdAt: Date.now(), updatedAt: Date.now(),
    };
    receipts.delete(terminalId);
    terminals.set(terminalId, terminal);
    pty.onData((data) => {
      terminal.output += data;
      terminal.updatedAt = Date.now();
      if (terminal.output.length > MAX_OUTPUT_CHARS) {
        const remove = terminal.output.length - MAX_OUTPUT_CHARS;
        terminal.output = terminal.output.slice(remove);
        terminal.baseCursor += remove;
      }
      terminal.pendingDurableOutput += data;
      flushSoon(terminal);
    });
    pty.onExit(({ exitCode }) => {
      flushDurableOutput(terminal);
      terminal.exitCode = exitCode;
      terminal.exitedAt = Date.now();
      terminal.updatedAt = terminal.exitedAt;
      if (!closing) persistBestEffort();
    });
    persist();
    return summary(terminal);
  };

  const recoverPersisted = () => {
    const persisted = database.getJson<TerminalReceipt[]>("terminal", "sessions") ?? [];
    for (const record of persisted) {
      if (!record || typeof record.terminalId !== "string") continue;
      receipts.set(record.terminalId, {
        ...record,
        status: record.status === "running" ? "interrupted" : record.status,
        recovery: record.status === "running" ? "interrupted" : record.recovery,
        previousPid: record.status === "running" ? record.pid : record.previousPid,
        updatedAt: record.status === "running" ? Date.now() : record.updatedAt,
      });
    }
    persist();
  };

  try {
    recoverPersisted();
  } catch (error) {
    database.close();
    releaseSupervisorOwnership(ownershipLock);
    throw error;
  }

  const handle = (request: TerminalRequest, signal?: AbortSignal): unknown => {
    if (request.op === "start") return start(request);
    // Counts only: the command lines are nobody's business here.
    if (request.op === "status") {
      let running = 0;
      for (const terminal of terminals.values()) if (!terminal.exitedAt) running++;
      return { sessions: receipts.size + terminals.size, running };
    }
    if (request.op === "list") return [...receipts.values(), ...[...terminals.values()].map(summary)];
    const terminal = request.terminalId ? terminals.get(request.terminalId) : undefined;
    if (!terminal) {
      const receipt = request.terminalId ? receipts.get(request.terminalId) : undefined;
      if (receipt && request.op === "read") {
        const chunked = database.getTerminalOutput(receipt.terminalId);
        const output = chunked?.output ?? "";
        const baseCursor = chunked?.baseCursor ?? 0;
        const endCursor = chunked?.endCursor ?? baseCursor + output.length;
        const wanted = Math.max(0, request.cursor ?? baseCursor);
        return {
          ...receipt,
          output: output.slice(Math.max(0, wanted - baseCursor)),
          cursor: endCursor,
          cursorReset: wanted < baseCursor,
        };
      }
      throw new Error(`Terminal not running: ${request.terminalId ?? "(missing)"}`);
    }
    if (request.op === "read") {
      const wanted = Math.max(0, request.cursor ?? terminal.baseCursor);
      const startAt = Math.max(0, wanted - terminal.baseCursor);
      return { ...summary(terminal), output: terminal.output.slice(startAt), cursorReset: wanted < terminal.baseCursor };
    }
    if (request.op === "wait") {
      if (terminal.exitedAt) return { ...summary(terminal), waitOutcome: "exit" as const };
      const timeoutMs = Math.min(Math.max(request.timeoutMs ?? 30_000, 1), TERMINAL_SUPERVISOR_WAIT_MAX_MS);
      return new Promise((resolve) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        let subscription: { dispose(): void } | undefined;
        let subscriptionActive = false;
        const onAbort = () => finish("aborted");
        const finish = (waitOutcome: "exit" | "timeout" | "aborted") => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (subscriptionActive) {
            subscription?.dispose();
            subscriptionActive = false;
            changeWaitSubscriptionCount(-1);
          }
          signal?.removeEventListener("abort", onAbort);
          resolve({ ...summary(terminal), waitOutcome });
        };
        subscription = terminal.pty.onExit(() => finish("exit"));
        subscriptionActive = true;
        changeWaitSubscriptionCount(1);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) finish("aborted");
        else if (terminal.exitedAt) finish("exit");
        if (!settled) {
          timer = setTimeout(() => finish("timeout"), timeoutMs);
          timer.unref();
        }
      });
    }
    if (terminal.exitedAt) throw new Error(`Terminal already exited: ${terminal.terminalId}`);
    if (request.op === "write") terminal.pty.write(request.data ?? "");
    if (request.op === "resize") {
      terminal.cols = Math.min(Math.max(request.cols ?? 120, 20), 500);
      terminal.rows = Math.min(Math.max(request.rows ?? 40, 5), 200);
      terminal.pty.resize(terminal.cols, terminal.rows);
    }
    if (request.op === "signal") terminal.pty.kill(request.signal ?? "SIGINT");
    if (request.op === "close") {
      if (process.platform !== "win32") {
        try { process.kill(-terminal.pty.pid, "SIGKILL"); }
        catch { terminal.pty.kill("SIGKILL"); }
      } else {
        terminal.pty.kill();
      }
    }
    terminal.updatedAt = Date.now();
    persist();
    return summary(terminal);
  };

  let lastRequestAt = Date.now();
  const server = net.createServer((socket) => {
    lastRequestAt = Date.now();
    let raw = "";
    let requestSettled = false;
    const requestAbort = new AbortController();
    socket.setEncoding("utf8");
    socket.once("close", () => {
      if (!requestSettled) requestAbort.abort();
    });
    // Whoever asked may be gone before the answer. Without this, that would end the supervisor and every running command.
    socket.on("error", () => undefined);
    const finishRequest = (payload: Record<string, unknown>) => {
      if (requestSettled) return;
      requestSettled = true;
      socket.end(`${JSON.stringify(payload)}\n`);
    };
    socket.on("data", (chunk) => {
      if (requestSettled) return;
      raw += chunk;
      const newline = raw.indexOf("\n");
      if (newline < 0) return;
      let request: TerminalRequest;
      try {
        request = JSON.parse(raw.slice(0, newline)) as TerminalRequest;
      } catch (error) {
        finishRequest({ ok: false, error: error instanceof Error ? error.message : String(error) });
        return;
      }
      try {
        const result = handle(request, requestAbort.signal);
        if (request.op === "wait") socket.write(`${JSON.stringify({ ok: true, subscribed: true })}\n`);
        Promise.resolve(result).then(
          (value) => finishRequest({ ok: true, result: value }),
          (error: unknown) => finishRequest({ ok: false, error: error instanceof Error ? error.message : String(error) }),
        );
      } catch (error) {
        finishRequest({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    });
  });
  server.on("close", () => {
    closing = true;
    for (const terminal of terminals.values()) {
      clearTimeout(terminal.flushTimer);
      flushDurableOutput(terminal);
      if (!terminal.exitedAt) terminal.pty.kill();
    }
    database.close();
    releaseSupervisorOwnership(ownershipLock);
  });
  server.once("error", () => {
    if (!server.listening) releaseSupervisorOwnership(ownershipLock);
  });
  try {
    server.listen(socketPath, () => {
      if (process.platform !== "win32") chmodSync(socketPath, 0o600);
    });
  } catch (error) {
    database.close();
    releaseSupervisorOwnership(ownershipLock);
    throw error;
  }
  // Once nothing runs, the supervisor ends after a quiet time, and at once when its socket file is gone: the system may
  // clean the temporary folder, and without the file nobody can reach this process. A running command is never left alone.
  const watch = setInterval(() => {
    if (closing || !server.listening || [...terminals.values()].some((terminal) => !terminal.exitedAt)) return;
    const reachable = process.platform === "win32" || existsSync(socketPath);
    if (reachable && Date.now() - lastRequestAt < (options.idleExitMs ?? Infinity)) return;
    clearInterval(watch);
    server.close();
  }, options.watchIntervalMs ?? WATCH_INTERVAL_MS);
  watch.unref();
  server.on("close", () => clearInterval(watch));
  return server;
}
