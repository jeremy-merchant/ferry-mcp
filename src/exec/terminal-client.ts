import { spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import type { TerminalRequest } from "./terminal-supervisor.js";
import { terminalSocketPath } from "./terminal-supervisor.js";

export const TERMINAL_PUBLIC_WAIT_MAX_MS = 30 * 60 * 1_000;
export const TERMINAL_COARSE_WAIT_MAX_MS = 30 * 60 * 1_000;

export type TerminalWaitOutcome = "exit" | "timeout" | "aborted" | "transport-error";
export interface TerminalWaitResult {
  outcome: TerminalWaitOutcome;
  result?: unknown;
  error?: string;
}

class TerminalSupervisorRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TerminalSupervisorRequestError";
  }
}

class TerminalTransportError extends Error {
  readonly code?: string;
  constructor(error: Error, readonly connected: boolean) {
    super(error.message, { cause: error });
    this.name = "TerminalTransportError";
    this.code = (error as NodeJS.ErrnoException).code;
  }
}

function definitelyNotConnected(error: unknown): boolean {
  return error instanceof TerminalTransportError && !error.connected
    && (error.code === "ENOENT" || error.code === "ECONNREFUSED" || error.code === "ECONNRESET" || error.code === "EPIPE");
}

interface RequestOnceOptions {
  timeoutMs?: number;
  onSubscribed?: () => void;
  signal?: AbortSignal;
}

function abortError(): Error {
  const error = new Error("Terminal supervisor request aborted");
  error.name = "AbortError";
  return error;
}

function requestOnce(socketPath: string, request: TerminalRequest, options: RequestOnceOptions = {}): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let raw = "";
    let settled = false;
    let connected = false;
    let onSubscribed = options.onSubscribed;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback();
    };
    const onAbort = () => {
      finish(() => reject(abortError()));
      socket.destroy();
    };

    socket.setEncoding("utf8");
    socket.once("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk) => {
      if (settled) return;
      raw += chunk;
      const newline = raw.indexOf("\n");
      if (newline < 0) return;
      try {
        const acknowledgment = JSON.parse(raw.slice(0, newline)) as { subscribed?: boolean };
        if (acknowledgment.subscribed) {
          raw = raw.slice(newline + 1);
          onSubscribed?.();
          onSubscribed = undefined;
        }
      } catch { /* The terminal response is parsed at end. */ }
    });
    socket.once("end", () => finish(() => {
      try {
        const response = JSON.parse(raw) as { ok: boolean; result?: unknown; error?: string };
        response.ok
          ? resolve(response.result)
          : reject(new TerminalSupervisorRequestError(response.error ?? "Terminal supervisor error"));
      } catch (error) { reject(error); }
    }));
    socket.once("error", (error) => finish(() => reject(new TerminalTransportError(error, connected))));
    socket.once("close", () => finish(() => reject(new TerminalTransportError(new Error("Terminal supervisor socket closed before a response"), connected))));
    timer = setTimeout(() => {
      finish(() => reject(new Error(`Terminal supervisor request timed out after ${timeoutMs}ms`)));
      socket.destroy();
    }, timeoutMs);
    timer.unref?.();
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/** Read the supervisor if it is already available; status calls must not
 * spawn a new process or wait through the normal five-second startup path. */
export async function peekTerminalSupervisor(stateDir: string, request: TerminalRequest): Promise<unknown | undefined> {
  return requestOnce(terminalSocketPath(stateDir), request, { timeoutMs: 250 }).catch(() => undefined);
}

/** Whether a supervisor answers at this address. */
async function answersAt(socketPath: string): Promise<boolean> {
  return requestOnce(socketPath, { op: "status" }, { timeoutMs: 150 }).then(() => true, () => false);
}

/** Starts the supervisor as a process of its own, so that running commands outlive this server. */
async function startSupervisor(stateDir: string): Promise<void> {
  const main = fileURLToPath(new URL("./terminal-supervisor-main.js", import.meta.url));
  let failure: Error | undefined;
  const child = spawn(process.execPath, [main, "--state-dir", stateDir], { detached: true, stdio: "ignore", windowsHide: true });
  child.once("error", (error) => { failure = error; });
  child.unref();
  for (const until = Date.now() + 5_000; Date.now() < until; await new Promise((done) => setTimeout(done, 50))) {
    if (await answersAt(terminalSocketPath(stateDir))) return;
    if (failure) throw failure;
  }
  throw new Error("The process that runs commands did not start");
}

export async function waitForTerminalSupervisorDetailed(
  stateDir: string,
  request: TerminalRequest & { op: "wait" },
  options: { maxTimeoutMs?: number; onSubscribed?: () => void; signal?: AbortSignal } = {},
): Promise<TerminalWaitResult> {
  const maxTimeoutMs = Math.min(Math.max(options.maxTimeoutMs ?? TERMINAL_PUBLIC_WAIT_MAX_MS, 1), TERMINAL_COARSE_WAIT_MAX_MS);
  const timeoutMs = Math.min(Math.max(request.timeoutMs ?? 30_000, 1), maxTimeoutMs);
  try {
    const result = await requestOnce(
      terminalSocketPath(stateDir),
      { ...request, timeoutMs },
      { timeoutMs: timeoutMs + 1_000, onSubscribed: options.onSubscribed, signal: options.signal },
    );
    const explicit = (result as { waitOutcome?: unknown } | undefined)?.waitOutcome;
    const outcome: TerminalWaitOutcome = explicit === "exit" || explicit === "timeout"
      ? explicit
      : (result as { status?: unknown } | undefined)?.status === "running" ? "timeout" : "exit";
    return { outcome, result };
  } catch (error) {
    if ((error as Error | undefined)?.name === "AbortError" || options.signal?.aborted) {
      return { outcome: "aborted", error: "Terminal wait aborted" };
    }
    return { outcome: "transport-error", error: error instanceof Error ? error.message : String(error) };
  }
}

export async function waitForTerminalSupervisor(
  stateDir: string,
  request: TerminalRequest & { op: "wait" },
  onSubscribed?: () => void,
): Promise<unknown | undefined> {
  const waited = await waitForTerminalSupervisorDetailed(stateDir, request, {
    maxTimeoutMs: TERMINAL_PUBLIC_WAIT_MAX_MS,
    onSubscribed,
  });
  return waited.result;
}

export async function callTerminalSupervisor(stateDir: string, request: TerminalRequest): Promise<unknown> {
  const socketPath = terminalSocketPath(stateDir);
  try {
    return await requestOnce(socketPath, request);
  } catch (error) {
    // Once connected the daemon may have accepted the command even if its
    // response was lost. Never replay such an effect or replace its owner.
    if (!definitelyNotConnected(error)) throw error;
    await startSupervisor(stateDir);
    return await requestOnce(socketPath, request);
  }
}
