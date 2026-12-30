import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { StateDatabase } from "../state/sqlite.js";
import { DomainError, ErrorCode } from "../types.js";
import { execGit } from "./exec.js";

/** Git worktrees that Ferry makes, so that several tasks can work on one repository side by side. It removes only its own. */

const NAMESPACE = "git_worktrees";

export interface ManagedWorktree {
  worktreeId: string;
  /** Who made it. Nobody else may remove it. */
  ownerId: string;
  sourceProjectId: string;
  sourceRoot: string;
  root: string;
  branch: string;
  /** The commit it started from. */
  base: string;
  createdAt: number;
}

const notReady = (message: string, details?: Record<string, unknown>) => new DomainError(ErrorCode.WORKSPACE_NOT_READY, message, details);

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execGit(cwd, args, { timeout: 120_000, maxBuffer: 20 * 1024 * 1024 })).stdout.trim();
}
const succeeds = (cwd: string, ...args: string[]) => git(cwd, ...args).then(() => true, () => false);

function withDatabase<T>(stateDir: string, use: (database: StateDatabase) => T): T {
  const database = new StateDatabase(stateDir);
  try {
    return use(database);
  } finally {
    database.close();
  }
}

/** Makes a new branch at base, with a folder of its own. Nothing that exists is used or overwritten. */
export async function createWorktree(stateDir: string, input: Pick<ManagedWorktree, "ownerId" | "sourceProjectId" | "sourceRoot" | "root" | "branch" | "base">): Promise<ManagedWorktree> {
  const sourceRoot = await fs.realpath(input.sourceRoot);
  if (!(await succeeds(sourceRoot, "check-ref-format", "--branch", input.branch))) throw new DomainError(ErrorCode.INVALID_INPUT, "Not a valid branch name: " + input.branch);
  const base = await git(sourceRoot, "rev-parse", "--verify", "--end-of-options", input.base + "^{commit}").catch(() => {
    throw notReady("There is no such commit or branch: " + input.base);
  });
  if (await fs.lstat(input.root).then(() => true, () => false)) throw notReady("This folder already exists: " + input.root);
  if (await succeeds(sourceRoot, "show-ref", "--verify", "--quiet", "refs/heads/" + input.branch)) throw notReady("This branch already exists: " + input.branch);

  await git(sourceRoot, "worktree", "add", "-b", input.branch, input.root, base);
  const made: ManagedWorktree = {
    ...input, worktreeId: "worktree_" + randomUUID(), sourceRoot, root: await fs.realpath(input.root), base, createdAt: Date.now(),
  };
  withDatabase(stateDir, (database) => database.setJson(NAMESPACE, made.worktreeId, made));
  return made;
}

export interface RemovedWorktree extends ManagedWorktree {
  branchDeleted: boolean;
  /** Why the branch is still there, although its deletion was wanted. */
  branchKept?: string;
}

/** Removes the folder if all work in it is committed. The branch stays, unless it is merged and its deletion is wanted. */
export async function removeWorktree(
  stateDir: string,
  { worktreeId, ownerId, sourceProjectId, deleteBranchIfMerged = false }: Pick<ManagedWorktree, "worktreeId" | "ownerId" | "sourceProjectId"> & { deleteBranchIfMerged?: boolean },
): Promise<RemovedWorktree> {
  const found = withDatabase(stateDir, (database) => database.getJson<ManagedWorktree>(NAMESPACE, worktreeId));
  if (!found || found.ownerId !== ownerId || found.sourceProjectId !== sourceProjectId) throw notReady("Ferry made no such worktree for this owner and project");
  const { sourceRoot, root, branch } = found;
  if (await fs.lstat(root).then(() => true, () => false)) {
    // Git itself refuses changed and new files, but it deletes ignored ones without a word.
    const left = await git(root, "status", "--porcelain", "--untracked-files=all");
    if (left) throw notReady("The worktree has work that is not committed", { files: left.split("\n").slice(0, 50) });
    await git(sourceRoot, "worktree", "remove", path.resolve(root));
  } else {
    await git(sourceRoot, "worktree", "prune");
  }
  withDatabase(stateDir, (database) => database.delete(NAMESPACE, worktreeId));
  if (!deleteBranchIfMerged) return { ...found, branchDeleted: false };
  return git(sourceRoot, "branch", "-d", branch).then(
    () => ({ ...found, branchDeleted: true }),
    (error: Error) => ({ ...found, branchDeleted: false, branchKept: /^error: (.*)$/mu.exec(error.message)?.[1] ?? "Git did not delete it" }),
  );
}
