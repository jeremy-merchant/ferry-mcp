import path from "node:path";
import { isSecretPath, redact } from "../policy/secrets.js";
import { DomainError, ErrorCode } from "../types.js";
import { execGit } from "./exec.js";

async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return await execGit(cwd, args, { maxBuffer: 10 * 1024 * 1024 });
}

/** For questions whose answer may simply not exist, such as an upstream. */
async function askGit(cwd: string, args: string[]): Promise<string> {
  return await runGit(cwd, args).then(({ stdout }) => stdout, () => "");
}

/**
 * Every list of file names is read NUL-separated. Otherwise git quotes names
 * with spaces or non-ASCII letters, and a quoted "비밀/.env" no longer looks
 * like a secret file.
 */
const STAGED_NAMES = ["diff", "--cached", "--no-renames", "--name-only", "-z"];

function nulList(value: string): string[] {
  return value.split("\0").filter(Boolean);
}

export async function gitStatus(root: string): Promise<{ branch: string; dirtyFiles: string[]; staged: string[] }> {
  const [branch, status] = await Promise.all([
    askGit(root, ["branch", "--show-current"]),
    askGit(root, ["status", "--porcelain", "-z"]),
  ]);
  const dirtyFiles: string[] = [];
  const staged: string[] = [];
  const records = nulList(status);
  for (let at = 0; at < records.length; at++) {
    const [index, worktree] = records[at]!;
    const file = records[at]!.slice(3);
    if (index === "R" || index === "C") at++; // the next record is the old name
    if (worktree !== " ") dirtyFiles.push(file);
    if (index !== " " && index !== "?") staged.push(file);
  }
  return { branch: branch.trim(), dirtyFiles, staged };
}

export interface GitRepositoryStatus {
  branch: string;
  dirtyFiles: string[];
  staged: string[];
  remotes: Array<{ name: string; url: string }>;
  upstream: string | null;
  ahead: number;
  behind: number;
  syncState: "unknown" | "up-to-date" | "ahead" | "behind" | "diverged";
}

/** Compares with what was last fetched; it does not contact the remote. */
export async function gitRepositoryStatus(root: string): Promise<GitRepositoryStatus> {
  const [status, remoteList, upstreamName, counts] = await Promise.all([
    gitStatus(root),
    askGit(root, ["remote", "-v"]),
    askGit(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]),
    askGit(root, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]),
  ]);
  const remotes = remoteList.split("\n").flatMap((line) => {
    const [, name, url] = /^(\S+)\t(.+) \(fetch\)$/.exec(line) ?? [];
    return name && url ? [{ name, url: redact(url) }] : [];
  });
  const [, aheadText, behindText] = /^(\d+)\s+(\d+)/.exec(counts) ?? [];
  const ahead = Number(aheadText ?? 0);
  const behind = Number(behindText ?? 0);
  let syncState: GitRepositoryStatus["syncState"] = "unknown";
  if (aheadText !== undefined) {
    if (ahead > 0) syncState = behind > 0 ? "diverged" : "ahead";
    else syncState = behind > 0 ? "behind" : "up-to-date";
  }
  return { ...status, remotes, upstream: upstreamName.trim() || null, ahead, behind, syncState };
}

/** Summarizes changes that are not staged yet. */
export async function gitDiffSummary(
  root: string,
): Promise<{ files: { path: string; added: number; removed: number }[]; summary: string }> {
  const files = nulList(await askGit(root, ["diff", "--numstat", "--no-renames", "-z"])).flatMap(parseNumstat);
  if (files.length === 0) return { files, summary: "No changes." };
  const total = (key: "added" | "removed"): number => files.reduce((sum, file) => sum + file[key], 0);
  const details = files.map((file) => `${file.path} (+${file.added}/-${file.removed})`).join(", ");
  return { files, summary: `${files.length} file(s) changed, +${total("added")}/-${total("removed")}: ${details}` };
}

/** Commits the given files and nothing else, or everything when none are given. Files that hold secrets are never committed, unless the owner's own connection asks. */
export async function gitStageAndCommit(
  root: string,
  message: string,
  paths: string[] = [],
  options: { unrestricted?: boolean } = {},
): Promise<{ commit: string; branch: string; stagedFiles: string[]; stdout: string; stderr: string }> {
  const only = paths.length > 0 ? ["--", ...paths] : [];
  await runGit(root, paths.length > 0 ? ["add", ...only] : ["add", "--all"]);
  const stagedFiles = nulList((await runGit(root, [...STAGED_NAMES, ...only])).stdout).sort();
  const secretFiles = options.unrestricted ? [] : stagedFiles.filter((file) => isSecretPath(path.resolve(root, file)));
  if (secretFiles.length > 0) {
    await runGit(root, ["--literal-pathspecs", "reset", "--quiet", "--", ...secretFiles]);
    throw new DomainError(ErrorCode.SECRET_BLOCKED, "Refusing to commit files that can hold secrets", { paths: secretFiles });
  }
  if (stagedFiles.length === 0) throw new DomainError(ErrorCode.COMMAND_NOT_ALLOWED, "There is nothing to commit");
  const { stdout, stderr } = await runGit(root, ["commit", "-m", message, ...only]);
  const [commit, branch] = await Promise.all([runGit(root, ["rev-parse", "--short", "HEAD"]), runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"])]);
  return { commit: commit.stdout.trim(), branch: branch.stdout.trim(), stagedFiles, stdout: redact(stdout), stderr: redact(stderr) };
}

export async function gitPush(root: string, remote = "origin", branch?: string): Promise<{ remote: string; branch: string; stdout: string; stderr: string }> {
  // git would read a leading dash as an option, such as --force.
  if (remote.startsWith("-")) throw new DomainError(ErrorCode.COMMAND_NOT_ALLOWED, "Invalid Git remote: " + remote);
  const targetBranch = branch?.trim() || (await runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
  await runGit(root, ["check-ref-format", "--branch", targetBranch]);
  const result = await runGit(root, ["push", "-u", remote, targetBranch]);
  return { remote, branch: targetBranch, stdout: redact(result.stdout), stderr: redact(result.stderr) };
}

/** Changes to tracked files that are not staged yet; empty when git cannot tell. */
export async function gitWorkingDiff(root: string): Promise<string> {
  return redact(await askGit(root, ["diff"]));
}

/** Reads git's "added, removed, path" lines. Binary files count as zero, renames as their new name. */
export function parseNumstat(numstat: string): { path: string; added: number; removed: number }[] {
  return numstat.split("\n").flatMap((line) => {
    const [, added, removed, name] = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line) ?? [];
    if (!name) return [];
    const count = (value: string | undefined): number => (value === "-" ? 0 : Number(value));
    const file = name.replace(/\{.* => (.*)\}/, "$1").replace(/^.* => /, "").replaceAll("//", "/");
    return [{ path: file, added: count(added), removed: count(removed) }];
  });
}
