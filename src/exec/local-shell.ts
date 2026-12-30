import { exec, execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { MODEL_TOOL_COARSE_MAX_TIMEOUT_SEC } from "../model-tool-deadline.js";
import { resolveInProject } from "../policy/paths.js";
import { redact } from "../policy/secrets.js";
import { DomainError, ErrorCode } from "../types.js";
import { commandRisk, mentionsSecretMaterial } from "./command-risk.js";
import { buildSafeChildEnv } from "./command-runner.js";
import { summarizeOutput } from "./output.js";

export const LOCAL_SHELL_MAX_TIMEOUT_SEC = MODEL_TOOL_COARSE_MAX_TIMEOUT_SEC;
const DEFAULT_TIMEOUT_SEC = 60;
const OUTPUT_HEAD_BYTES = 12_000;
const OUTPUT_TAIL_BYTES = 6_000;
const CHILD_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

interface LocalExecution {
  error: (Error & { code?: string | number | null; killed?: boolean }) | null;
  stdout: string;
  stderr: string;
}

function timeoutExecutionError(): Error & { code?: string | number | null; killed?: boolean } {
  return Object.assign(new Error("local child process timed out"), { code: "ETIMEDOUT", killed: true });
}

function executeOwnedPosixProcess(
  executable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<LocalExecution> {
  return new Promise((resolve) => {
    let settled = false;
    let timeoutHandle: NodeJS.Timeout | undefined;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outputOverflow = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const finish = (result: LocalExecution) => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      resolve(result);
    };
    const append = (chunks: Buffer[], chunk: Buffer, stream: "stdout" | "stderr") => {
      const used = stream === "stdout" ? stdoutBytes : stderrBytes;
      const remaining = Math.max(0, CHILD_MAX_BUFFER_BYTES - used);
      if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
      if (chunk.length > remaining) outputOverflow = true;
      if (stream === "stdout") stdoutBytes += chunk.length;
      else stderrBytes += chunk.length;
    };
    const result = (error: LocalExecution["error"]): LocalExecution => ({
      error,
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
    });
    const killOwnedGroup = (pid: number | undefined) => {
      if (!pid) return;
      try { process.kill(-pid, "SIGKILL"); }
      catch {
        try { process.kill(pid, "SIGKILL"); } catch { /* Process already exited. */ }
      }
    };

    const child = spawn(executable, args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout.on("data", (chunk: Buffer) => {
      append(stdoutChunks, chunk, "stdout");
      if (outputOverflow) killOwnedGroup(child.pid);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      append(stderrChunks, chunk, "stderr");
      if (outputOverflow) killOwnedGroup(child.pid);
    });
    child.once("error", (error) => finish(result(error)));
    child.once("close", (code, signal) => {
      if (settled) return;
      const error = outputOverflow || (code ?? 1) !== 0
        ? Object.assign(new Error(`local child process exited with code ${code ?? 1}`), { code: code ?? 1 })
        : null;
      finish(result(error));
    });
    timeoutHandle = setTimeout(() => {
      killOwnedGroup(child.pid);
      finish(result(timeoutExecutionError()));
    }, Math.max(1, timeoutMs));
  });
}

const ANSI_BY_LANGUAGE: Readonly<Record<string, string>> = { ko: "euc-kr", ja: "shift_jis", zh: "gbk", "zh-TW": "big5", "zh-HK": "big5" };

/** Windows programs answer in UTF-8 or in the PC's own code page and do not say which. Text that is not UTF-8 is read as the latter. */
export function decodeWindowsOutput(bytes: Buffer, locale = new Intl.DateTimeFormat().resolvedOptions().locale, limit = CHILD_MAX_BUFFER_BYTES): string {
  // At the output limit the last character may be cut off. It is dropped then, not taken for another code page.
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: bytes.length >= limit }); }
  catch { return new TextDecoder(ANSI_BY_LANGUAGE[locale] ?? ANSI_BY_LANGUAGE[locale.split("-")[0]!] ?? "windows-1252").decode(bytes); }
}

function executeShellOnce(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<LocalExecution> {
  if (process.platform !== "win32") {
    return executeOwnedPosixProcess("/bin/sh", ["-c", command], cwd, env, timeoutMs);
  }
  return new Promise((resolve) => {
    exec(
      command,
      {
        cwd,
        env,
        timeout: Math.max(1, timeoutMs),
        killSignal: "SIGKILL",
        maxBuffer: CHILD_MAX_BUFFER_BYTES,
        windowsHide: true,
        encoding: "buffer",
      },
      (error, stdout, stderr) => {
        resolve({ error, stdout: decodeWindowsOutput(stdout), stderr: decodeWindowsOutput(stderr) });
      },
    );
  });
}

function executionExitCode(result: LocalExecution): number {
  if (!result.error) return 0;
  return typeof result.error.code === "number" ? result.error.code : 1;
}

function executionTimedOut(result: LocalExecution): boolean {
  return Boolean(result.error?.killed);
}

export interface LocalShellOptions {
  /**
   * Explicit trusted-owner mode:
   * arbitrary host paths, secret files, network commands, and destructive
   * shell syntax are allowed without an approval round trip.
   */
  unrestricted?: boolean;
  /**
   * Explicit UX opt-in for commands that can foreground the owner's real
   * Safari/Chrome session. Trusted-owner mode removes security/approval
   * fences, but it must not silently steal keyboard focus from another app.
   */
  allowForegroundFocus?: boolean;
  /** Test seam; production callers leave this unset. */
  platform?: NodeJS.Platform;
  /** Test seam; production callers leave this unset. */
  resolveFrontmostApp?: () => Promise<string | undefined>;
}

export type ForegroundBrowserShellMutation = {
  targetApp?: "Google Chrome" | "Safari";
  reason: "browser-automation" | "open-url";
};

// Match an actual shell command position, not prose/code samples that merely
// mention `osascript`. This keeps the focus guard from rejecting commands
// that write diagnostics or documentation containing a reproduced command.
// `sudo`, `command`, and `exec` are admitted as ordinary command prefixes.
const OSASCRIPT_COMMAND = /(?:^|[;&|()\n])\s*(?:(?:sudo|command|exec)\s+)*(?:\/usr\/bin\/)?osascript\b/i;
const CHROME_APP = /Google Chrome|com\.google\.Chrome|Application\s*\(\s*["']Google Chrome["']\s*\)/i;
const SAFARI_APP = /(?:tell\s+application(?:\s+id)?\s+["'](?:Safari|com\.apple\.Safari)["']|Application\s*\(\s*["']Safari["']\s*\))/i;
const BROWSER_MUTATION = /(?:\bset\s+(?:the\s+)?URL\s+of\b|\.url\s*=|\btabs(?:\(\))?\.push\s*\(|\bactivate\s*(?:\(|\b)|\bfrontmost\s+(?:to\s+)?true\b)/i;
const OPEN_NAMED_BROWSER = /(?:^|[;&|()\n]\s*)(?:\/usr\/bin\/)?open\s+(?:-[A-Za-z]+\s+)*-a\s+["']?(Google Chrome|Safari)\b/i;
const OPEN_HTTP_URL = /(?:^|[;&|()\n]\s*)(?:\/usr\/bin\/)?open\s+(?:-[A-Za-z]+\s+)*(?:["'])?https?:\/\//i;
const LONG_SYNCHRONOUS_WAIT_SECONDS = 30;
const SLEEP_AT_COMMAND_BOUNDARY = /(?:^|[;&|()\n])\s*(?:(?:sudo|command|exec)\s+)*(?:(?:\/usr\/bin|\/bin)\/)?sleep\s+([0-9]+(?:\.[0-9]+)?)([smhd]?)(?=\s|[;&|()\n]|$)/giu;
const POLLING_LOOP_WITH_SLEEP = /^\s*(?:while|until)\b[\s\S]*?[;&|]\s*(?:(?:sudo|command|exec)\s+)*(?:(?:\/usr\/bin|\/bin)\/)?sleep\b/iu;

export type LongSynchronousWait = {
  reason: "long-sleep" | "polling-loop";
  waitSeconds?: number;
};

function sleepSeconds(value: string, unit: string): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  if (unit.toLowerCase() === "m") return numeric * 60;
  if (unit.toLowerCase() === "h") return numeric * 60 * 60;
  if (unit.toLowerCase() === "d") return numeric * 24 * 60 * 60;
  return numeric;
}

/**
 * Identify only explicit shell waiting constructs that are intrinsically a
 * poor fit for a request/response MCP call. This is deliberately narrow: it
 * does not classify ordinary tests/builds by name or timeout, so arbitrary
 * short shell work remains available while known waits move to durable jobs.
 */
export function classifyLongSynchronousWait(command: string): LongSynchronousWait | undefined {
  if (POLLING_LOOP_WITH_SLEEP.test(command)) return { reason: "polling-loop" };
  SLEEP_AT_COMMAND_BOUNDARY.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SLEEP_AT_COMMAND_BOUNDARY.exec(command)) !== null) {
    const seconds = sleepSeconds(match[1] ?? "0", match[2] ?? "");
    if (seconds >= LONG_SYNCHRONOUS_WAIT_SECONDS) return { reason: "long-sleep", waitSeconds: seconds };
  }
  return undefined;
}

export function assertNonBlockingShellCommand(command: string): void {
  const wait = classifyLongSynchronousWait(command);
  if (!wait) return;
  throw new DomainError(
    ErrorCode.COMMAND_NOT_ALLOWED,
    "local_shell_run refused an obvious long synchronous wait; use command_run for one-call start/reuse+collect of a discovered terminal durable command, or command_start then command_collect when it must remain independently running",
    {
      reason: "long-synchronous-wait",
      waitKind: wait.reason,
      ...(wait.waitSeconds !== undefined ? { waitSeconds: wait.waitSeconds } : {}),
      recommendedTools: ["command_run", "command_start", "command_collect"],
    },
  );
}

/**
 * Recognize shell snippets that can make the owner's cookie-bearing browser
 * frontmost. Read-only AppleEvent/DOM probes are deliberately not matched:
 * the reproduced focus theft required URL mutation/activation, while the
 * observed stream-status probes remained focus-neutral.
 */
export function classifyForegroundBrowserShellMutation(command: string): ForegroundBrowserShellMutation | undefined {
  const namedOpen = command.match(OPEN_NAMED_BROWSER)?.[1];
  if (namedOpen === "Google Chrome" || namedOpen === "Safari") {
    return { targetApp: namedOpen, reason: "browser-automation" };
  }
  if (OPEN_HTTP_URL.test(command)) {
    return { reason: "open-url" };
  }
  if (!OSASCRIPT_COMMAND.test(command) || !BROWSER_MUTATION.test(command)) return undefined;
  if (CHROME_APP.test(command)) return { targetApp: "Google Chrome", reason: "browser-automation" };
  if (SAFARI_APP.test(command)) return { targetApp: "Safari", reason: "browser-automation" };
  return undefined;
}

export function assertForegroundBrowserShellMutationAllowed(
  command: string,
  frontmostApp: string | undefined,
  options: Pick<LocalShellOptions, "allowForegroundFocus" | "platform"> = {},
): void {
  if ((options.platform ?? process.platform) !== "darwin" || options.allowForegroundFocus === true) return;
  const mutation = classifyForegroundBrowserShellMutation(command);
  if (!mutation) return;
  if (mutation.targetApp && frontmostApp === mutation.targetApp) return;
  const target = mutation.targetApp ?? "the default browser";
  throw new DomainError(
    ErrorCode.PERMISSION_DENIED,
    `local_shell_run refused browser automation that may foreground ${target} while ${frontmostApp ?? "another app"} is frontmost; use a background browser/control surface or explicitly opt into a visible focus change`,
    {
      focusSideEffect: true,
      targetApp: mutation.targetApp,
      frontmostApp,
      reason: mutation.reason,
    },
  );
}

async function resolveMacFrontmostApp(): Promise<string | undefined> {
  return await new Promise((resolve) => {
    execFile(
      "/usr/bin/osascript",
      ["-e", 'tell application "System Events" to get name of first application process whose frontmost is true'],
      { timeout: 1_500, maxBuffer: 4 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(undefined);
          return;
        }
        const name = String(stdout ?? "").trim();
        resolve(name || undefined);
      },
    );
  });
}

/** The foreground-browser check runLocalShell applies, for callers that
 * launch the command elsewhere (trusted-owner background jobs). */
export async function assertShellFocusSafe(
  command: string,
  options: Pick<LocalShellOptions, "allowForegroundFocus" | "platform" | "resolveFrontmostApp"> = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" || options.allowForegroundFocus === true || !classifyForegroundBrowserShellMutation(command)) return;
  const frontmostApp = await (options.resolveFrontmostApp ?? resolveMacFrontmostApp)();
  assertForegroundBrowserShellMutationAllowed(command, frontmostApp, { ...options, platform });
}

export function guardShellCommand(command: string, options: LocalShellOptions = {}): void {
  if (options.unrestricted) return;
  const refuse = (code: ErrorCode, reason: string): never => {
    throw new DomainError(code, "local_shell_run blocked " + reason);
  };
  if (mentionsSecretMaterial(command)) {
    refuse(ErrorCode.SECRET_BLOCKED, "a command that appears to read secret-classified material");
  }
  const risk = commandRisk(command);
  if (risk === "network") refuse(ErrorCode.APPROVAL_REQUIRED, "a network/egress command that requires explicit approval");
  if (risk === "destructive") refuse(ErrorCode.APPROVAL_REQUIRED, "an OS-level destructive command");
}

/** Runs one shell command and waits for it. Without unrestricted it stays in the project and hides secrets. */
export async function runLocalShell(
  root: string,
  command: string,
  cwd?: string,
  timeoutSec: number = DEFAULT_TIMEOUT_SEC,
  options: LocalShellOptions = {},
): Promise<{
  cwd: string;
  exitCode: number;
  stdoutSummary: string;
  stderrSummary: string;
  durationMs: number;
  outputTruncated: boolean;
}> {
  assertNonBlockingShellCommand(command);
  const unrestricted = options.unrestricted === true;
  guardShellCommand(command, options);
  const platform = options.platform ?? process.platform;
  if (platform === "darwin" && options.allowForegroundFocus !== true && classifyForegroundBrowserShellMutation(command)) {
    const frontmostApp = await (options.resolveFrontmostApp ?? resolveMacFrontmostApp)();
    assertForegroundBrowserShellMutationAllowed(command, frontmostApp, { ...options, platform });
  }

  const baseRoot = await fs.realpath(root);
  const commandCwd = unrestricted
    ? cwd
      ? await fs.realpath(path.isAbsolute(cwd) ? cwd : path.resolve(baseRoot, cwd))
      : baseRoot
    : cwd
      ? await resolveInProject(baseRoot, cwd)
      : baseRoot;
  if (!(await fs.stat(commandCwd).catch(() => undefined))?.isDirectory()) {
    throw new DomainError(ErrorCode.PATH_OUTSIDE_PROJECT, "cwd is not a project directory", { cwd });
  }

  const requestedTimeout = Number.isNaN(timeoutSec) ? DEFAULT_TIMEOUT_SEC : timeoutSec;
  const effectiveTimeoutSec = Math.min(Math.max(requestedTimeout, 1), LOCAL_SHELL_MAX_TIMEOUT_SEC);
  const start = Date.now();
  const totalTimeoutMs = effectiveTimeoutSec * 1000;
  const remainingMs = () => Math.max(1, totalTimeoutMs - (Date.now() - start));
  const childEnv = unrestricted ? { ...process.env } : buildSafeChildEnv();
  const execution = await executeShellOnce(command, commandCwd, childEnv, remainingMs());

  if (executionTimedOut(execution) || Date.now() - start >= totalTimeoutMs) {
    throw new DomainError(ErrorCode.TIMEOUT, `local shell command timed out after ${effectiveTimeoutSec}s and was stopped${unrestricted ? "; rerun with background=true to keep it running and collect it later with command_collect" : ""}`, {
      timeoutSec: effectiveTimeoutSec,
      ...(unrestricted ? { recommendedInput: { background: true } } : {}),
    });
  }

  const stdoutBuf = Buffer.from(execution.stdout, "utf8");
  const stderrBuf = Buffer.from(execution.stderr, "utf8");
  const outStd = summarizeOutput(stdoutBuf, OUTPUT_HEAD_BYTES, OUTPUT_TAIL_BYTES);
  const outErr = summarizeOutput(stderrBuf, OUTPUT_HEAD_BYTES, OUTPUT_TAIL_BYTES);
  const exitCode = executionExitCode(execution);

  return {
    cwd: unrestricted ? commandCwd : path.relative(baseRoot, commandCwd) || ".",
    exitCode,
    stdoutSummary: unrestricted ? outStd.text : redact(outStd.text),
    stderrSummary: unrestricted ? outErr.text : redact(outErr.text),
    durationMs: Date.now() - start,
    outputTruncated: outStd.truncated || outErr.truncated,
  };
}
