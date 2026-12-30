import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { DomainError, ErrorCode } from "../types.js";

interface ResolveOptions {
  /** Follow a symlink in the last component, provided its target stays inside. */
  allowSymlink?: boolean;
  /** Refuse paths that name the project root itself. */
  rejectRoot?: boolean;
}

/**
 * Turns a caller-supplied path into an absolute one that is certain to stay in
 * the project. Links are refused rather than followed, because a link that is
 * harmless now can be repointed before the file is opened. The target itself
 * does not have to exist.
 */
export async function resolveInProject(root: string, rel: string, opts: ResolveOptions = {}): Promise<string> {
  rejectNullByte(root);
  rejectNullByte(rel);
  const base = await realpath(root).catch(() => {
    throw new DomainError(ErrorCode.PATH_OUTSIDE_PROJECT, "project root does not exist", { root });
  });
  const refuse = (reason: string, details: Record<string, unknown> = {}): never => {
    throw new DomainError(ErrorCode.PATH_OUTSIDE_PROJECT, reason, { root: base, rel, ...details });
  };

  const target = path.resolve(base, rel);
  if (!contains(base, target)) return refuse("path escapes project root");
  if (target === base) return opts.rejectRoot ? refuse("path must not resolve to the project root itself") : base;

  const names = path.relative(base, target).split(path.sep);
  let current = base;
  for (const [index, name] of names.entries()) {
    current = path.join(current, name);
    const kind = await linkState(current);
    if (kind === "absent") break;
    if (kind !== "link") continue;
    if (!opts.allowSymlink || index < names.length - 1) {
      return refuse("path traverses a symlink; symlink escapes are not permitted", { component: name });
    }
    const destination = await realpath(current);
    assertInWorkspace(destination, base);
    return destination;
  }
  return target;
}

export function assertInWorkspace(abs: string, workspaceRoot: string): void {
  rejectNullByte(abs);
  const target = path.resolve(abs);
  const base = path.resolve(workspaceRoot);
  if (!contains(base, target)) {
    throw new DomainError(ErrorCode.PATH_OUTSIDE_WORKSPACE, "path escapes workspace root", { workspaceRoot: base, abs: target });
  }
}

/** Lexical containment. Stricter than needed: a name starting with ".." is refused too. */
function contains(base: string, target: string): boolean {
  const relative = path.relative(base, target);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function linkState(file: string): Promise<"link" | "plain" | "absent"> {
  try {
    return (await lstat(file)).isSymbolicLink() ? "link" : "plain";
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return "absent";
    throw error;
  }
}

function rejectNullByte(value: string): void {
  if (value.includes("\0")) throw new DomainError(ErrorCode.NULLBYTE_REJECTED, "path contains a null byte");
}
