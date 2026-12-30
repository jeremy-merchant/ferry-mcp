import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitExecOptions {
  timeout?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  canonicalCwd?: string;
}

export interface GitExecResult {
  stdout: string;
  stderr: string;
}

export type GitExecRunner = (
  executable: string,
  args: string[],
  options: {
    cwd: string;
    timeout?: number;
    maxBuffer: number;
    windowsHide: boolean;
    env?: NodeJS.ProcessEnv;
    encoding: BufferEncoding;
  },
) => Promise<GitExecResult>;

export function isGitDubiousOwnershipError(error: unknown): boolean {
  const candidate = error as { stderr?: unknown; stdout?: unknown; message?: unknown } | null;
  const text = [candidate?.stderr, candidate?.stdout, candidate?.message]
    .map((value) => Buffer.isBuffer(value) ? value.toString("utf8") : value)
    .filter((value): value is string => typeof value === "string")
    .join("\n")
    .toLowerCase();
  return text.includes("dubious ownership")
    || (text.includes("safe.directory") && text.includes("git config"));
}

export function normalizeGitSafeDirectory(
  directory: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (directory.includes("\0") || /[\r\n]/u.test(directory)) {
    throw new Error("Invalid Git safe.directory path");
  }
  if (platform === "win32") {
    const normalized = directory.replaceAll("\\", "/");
    return /^[A-Za-z]:\//u.test(normalized)
      ? `${normalized[0]!.toUpperCase()}${normalized.slice(1)}`
      : normalized;
  }
  return path.resolve(directory);
}

async function defaultRunner(
  executable: string,
  args: string[],
  options: Parameters<GitExecRunner>[2],
): Promise<GitExecResult> {
  const result = await execFileAsync(executable, args, options);
  return { stdout: result.stdout, stderr: result.stderr };
}

export async function execGitWithRunner(
  cwd: string,
  args: string[],
  runner: GitExecRunner,
  options: GitExecOptions = {},
): Promise<GitExecResult> {
  const execOptions = {
    cwd,
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    maxBuffer: options.maxBuffer ?? 20 * 1024 * 1024,
    windowsHide: true,
    ...(options.env ? { env: options.env } : {}),
    encoding: "utf8" as const,
  };
  try {
    return await runner("git", args, execOptions);
  } catch (error) {
    if (!isGitDubiousOwnershipError(error)) throw error;
    const canonicalCwd = options.canonicalCwd
      ?? await fs.realpath(cwd).catch(() => cwd);
    const safeDirectory = normalizeGitSafeDirectory(canonicalCwd, options.platform);
    return await runner("git", ["-c", `safe.directory=${safeDirectory}`, ...args], execOptions);
  }
}

export async function execGit(
  cwd: string,
  args: string[],
  options: GitExecOptions = {},
): Promise<GitExecResult> {
  return await execGitWithRunner(cwd, args, defaultRunner, options);
}
