import { execFile, spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { MODEL_TOOL_SYNC_MAX_TIMEOUT_SEC } from "../model-tool-deadline.js";
import { redact } from "../policy/secrets.js";
import { DomainError, ErrorCode } from "../types.js";
import { commandRisk } from "./command-risk.js";
import { summarizeOutput } from "./output.js";

export interface DiscoveredCommand {
  commandId: string;
  display: string;
  source: string;
  riskTier: string;
  argv: string[];
}

const DEFAULT_TIMEOUT_SEC = 30;
const MAX_TIMEOUT_SEC = MODEL_TOOL_SYNC_MAX_TIMEOUT_SEC;
const OUTPUT_HEAD_BYTES = 4_000;
const OUTPUT_TAIL_BYTES = 2_000;
const MAX_CAPTURED_BYTES = 64 * 1024 * 1024;

const SAFE_ENV_NAMES = [
  "PATH",
  "HOME",
  // Claude Code resolves its macOS Keychain account using USER. Safe PTY
  // workers must preserve this nonsecret identity even with envMode="safe".
  "USER",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TMP",
  "TEMP",
  // Windows programs do not start without these.
  "SystemRoot",
  "ComSpec",
  "COMSPEC",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
];

/** An environment without the owner's credentials. */
export function buildSafeChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of SAFE_ENV_NAMES) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  // launchd and system service managers may not supply USER. Resolve the
  // invoking OS account instead of passing arbitrary environment secrets.
  if (process.platform !== "win32" && !env.USER) {
    try { env.USER = userInfo().username; }
    catch { /* Failed identity probe stays unset; never fabricate credentials. */ }
  }
  return env;
}

const VERIFY_NAMES = new Set([
  "analyze", "build", "check", "compile", "lint", "quick", "test", "tests", "type-check", "typecheck", "verify",
]);

/** A harmless name does not excuse what the script itself does. */
function riskTier(name: string, body: string): string {
  const risk = commandRisk(body);
  if (risk === "destructive" || /clean|delete|deploy|destroy|drop|nuke|publish|purge|release|reset|wipe/i.test(name)) return "destructive";
  if (risk === "network" || /fetch|install|pull/i.test(name)) return "network";
  return VERIFY_NAMES.has(name.toLowerCase()) ? "verify" : "read";
}

async function readManifest(root: string, names: readonly string[]): Promise<string | undefined> {
  for (const name of names) {
    const content = await fs.readFile(path.join(root, name), "utf8").catch(() => undefined);
    if (content !== undefined) return content;
  }
  return undefined;
}

async function npmCommands(root: string): Promise<DiscoveredCommand[]> {
  const content = await readManifest(root, ["package.json"]);
  let scripts: unknown;
  try {
    scripts = (JSON.parse(content ?? "null") as { scripts?: unknown } | null)?.scripts;
  } catch {
    return [];
  }
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) return [];
  return Object.entries(scripts).flatMap(([name, body]) => {
    // npm would read a leading dash as an option.
    if (typeof body !== "string" || name === "" || name.startsWith("-")) return [];
    return [{
      commandId: "npm:" + name,
      display: "npm run " + name,
      source: "package.json",
      riskTier: riskTier(name, body),
      argv: [...npmProgram(), "run", name],
    }];
  });
}

/** npm's script run by this Node, because npm itself is a shell script (npm.cmd on Windows). */
function npmProgram(): string[] {
  const nodeDirectory = path.dirname(process.execPath);
  const script = [
    process.env.npm_execpath,
    path.join(nodeDirectory, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDirectory, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ].find((candidate) => candidate?.endsWith("npm-cli.js") && existsSync(candidate));
  return script ? [process.execPath, script] : ["npm"];
}

async function makeCommands(root: string): Promise<DiscoveredCommand[]> {
  const content = await readManifest(root, ["Makefile", "makefile"]);
  if (content === undefined) return [];
  const recipes = new Map<string, string[]>();
  let current: string[][] = [];
  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith("\t")) {
      for (const recipe of current) recipe.push(line);
      continue;
    }
    if (line.trim() === "" || line.startsWith("#")) continue;
    // "name other: prerequisites ; first command", but not "NAME := value".
    const rule = /^([\w.-]+(?:\s+[\w.-]+)*)\s*::?(?![:=])([^;]*)(?:;(.*))?$/.exec(line);
    current = [];
    if (!rule || /^[^#]*=/.test(rule[2]!)) continue;
    for (const target of rule[1]!.split(/\s+/)) {
      if (target.startsWith(".") || target.startsWith("-")) continue;
      const recipe = recipes.get(target) ?? [];
      if (rule[3]) recipe.push(rule[3]);
      recipes.set(target, recipe);
      current.push(recipe);
    }
  }
  return [...recipes].map(([target, recipe]) => ({
    commandId: "make:" + target,
    display: "make " + target,
    source: "Makefile",
    riskTier: riskTier(target, recipe.join("\n")),
    argv: ["make", target],
  }));
}

async function flutterCommands(root: string): Promise<DiscoveredCommand[]> {
  if ((await readManifest(root, ["pubspec.yaml"])) === undefined) return [];
  return ["test", "analyze"].map((name) => ({
    commandId: "flutter:" + name,
    display: "flutter " + name,
    source: "pubspec.yaml",
    riskTier: "verify",
    argv: ["flutter", name],
  }));
}

async function discoverAllCommands(root: string): Promise<DiscoveredCommand[]> {
  return (await Promise.all([npmCommands(root), makeCommands(root), flutterCommands(root)])).flat();
}

/** Resolve one manifest-discovered command to literal argv without invoking a
 * shell. Shared by synchronous command_run and durable operation jobs. */
export async function resolveDiscoveredCommand(root: string, commandId: string): Promise<DiscoveredCommand> {
  const found = (await discoverAllCommands(root)).find((command) => command.commandId === commandId);
  if (!found) {
    throw new DomainError(
      ErrorCode.ARBITRARY_SHELL_DENIED,
      `commandId "${commandId}" is not an allowlisted discovered command`,
      { commandId },
    );
  }
  return found;
}

export async function listCommands(
  root: string,
): Promise<{ commandId: string; display: string; source: string; riskTier: string }[]> {
  return (await discoverAllCommands(root)).map(({ argv: _argv, ...listed }) => listed);
}

/** Windows starts .cmd and .bat programs only through cmd.exe, which would interpret these characters. */
function windowsInvocation(argv: readonly string[]): { file: string; args: string[] } {
  const [file, ...args] = argv as [string, ...string[]];
  if (process.platform !== "win32" || path.isAbsolute(file)) return { file, args };
  if (args.some((arg) => /[&|<>^%!"\r\n]/.test(arg))) {
    throw new DomainError(ErrorCode.COMMAND_NOT_ALLOWED, "Command arguments contain characters cmd.exe would interpret");
  }
  return { file: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", file, ...args] };
}

async function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      execFile("taskkill.exe", ["/pid", String(pid), "/t", "/f"], { windowsHide: true }, () => resolve());
    });
    return;
  }
  // POSIX commands are spawned detached below so the child PID is also the
  // process-group id. Kill that owned group directly instead of enumerating
  // the host process table: `ps` can itself stall under host pressure, and a
  // timeout path must never depend on an unbounded global process snapshot.
  try { process.kill(-pid, "SIGKILL"); }
  catch {
    try { process.kill(pid, "SIGKILL"); } catch { /* Process already exited. */ }
  }
}

/** Collects one stream up to the capture limit. */
class Capture {
  readonly chunks: Buffer[] = [];
  bytes = 0;

  /** False once the limit is exceeded. */
  add(chunk: Buffer): boolean {
    const room = MAX_CAPTURED_BYTES - this.bytes;
    if (room > 0) this.chunks.push(chunk.subarray(0, room));
    this.bytes += chunk.length;
    return this.bytes <= MAX_CAPTURED_BYTES;
  }

  summary(): { text: string; truncated: boolean } {
    return summarizeOutput(Buffer.concat(this.chunks), OUTPUT_HEAD_BYTES, OUTPUT_TAIL_BYTES);
  }
}

/** Runs a command the project itself defines and waits for it to end. */
export async function runCommand(
  root: string,
  commandId: string,
  args: string[] = [],
  timeoutSec: number = DEFAULT_TIMEOUT_SEC,
  options: { unrestricted?: boolean } = {},
): Promise<{
  exitCode: number;
  stdoutSummary: string;
  stderrSummary: string;
  durationMs: number;
  outputTruncated: boolean;
}> {
  const found = await resolveDiscoveredCommand(root, commandId);
  if (!options.unrestricted && (found.riskTier === "destructive" || found.riskTier === "network")) {
    throw new DomainError(
      ErrorCode.APPROVAL_REQUIRED,
      `command "${commandId}" requires explicit human approval (riskTier=${found.riskTier})`,
      { commandId, riskTier: found.riskTier },
    );
  }

  // Without the separator npm keeps options such as --force for itself.
  const separator = commandId.startsWith("npm:") && args.length > 0 ? ["--"] : [];
  const invocation = windowsInvocation([...found.argv, ...separator, ...args]);
  const seconds = Number.isNaN(timeoutSec) ? DEFAULT_TIMEOUT_SEC : Math.min(MAX_TIMEOUT_SEC, Math.max(1, timeoutSec));
  const startedAt = Date.now();
  const stdout = new Capture();
  const stderr = new Capture();
  const child = spawn(invocation.file, invocation.args, {
    cwd: root,
    env: options.unrestricted ? { ...process.env } : buildSafeChildEnv(),
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let ended: "exit" | "overflow" | "timeout" = "exit";
  const stop = (reason: "overflow" | "timeout"): void => {
    if (ended !== "exit") return;
    ended = reason;
    void killProcessTree(child.pid);
  };
  const timer = setTimeout(() => stop("timeout"), seconds * 1_000);
  child.stdout.on("data", (chunk: Buffer) => stdout.add(chunk) || stop("overflow"));
  child.stderr.on("data", (chunk: Buffer) => stderr.add(chunk) || stop("overflow"));
  const exitCode = await new Promise<number>((resolve) => {
    child.once("error", (error) => {
      stderr.add(Buffer.from(error.message));
      resolve(1);
    });
    child.once("close", (code) => resolve(code ?? 1));
  });
  clearTimeout(timer);

  // TypeScript cannot see that stop() may have run in the meantime.
  const outcome = ended as "exit" | "overflow" | "timeout";
  if (outcome === "timeout") {
    throw new DomainError(ErrorCode.TIMEOUT, `command "${commandId}" timed out after ${seconds}s`, { commandId, timeoutSec: seconds });
  }
  const out = stdout.summary();
  const err = stderr.summary();
  return {
    exitCode: outcome === "overflow" ? 1 : exitCode,
    stdoutSummary: options.unrestricted ? out.text : redact(out.text),
    stderrSummary: options.unrestricted ? err.text : redact(err.text),
    durationMs: Date.now() - startedAt,
    outputTruncated: outcome === "overflow" || out.truncated || err.truncated,
  };
}
