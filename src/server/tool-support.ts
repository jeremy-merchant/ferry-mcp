import { promises as fs } from "node:fs";
import path from "node:path";
import { isSecretPath, redact } from "../policy/secrets.js";
import { isTrustedOwnerRemote } from "../policy/trusted-owner.js";
import type { SessionDocument } from "../state/store.js";
import { DomainError, ErrorCode, makeResult, type ProjectRegistryEntry, type ToolContext, type ToolResult } from "../types.js";
import { findProject } from "../workspace/registry.js";

/** What the tool modules share: hints for clients, the session, finding a project, and turning errors into answers. */

/**
 * Hints that tell a client how careful to be with a tool. Reading is safe to
 * repeat, "destructive" can lose something, and "open world" reaches beyond
 * this computer.
 */
const hints = <Read extends boolean, Destroy extends boolean, World extends boolean>(readOnlyHint: Read, destructiveHint: Destroy, openWorldHint: World) =>
  ({ readOnlyHint, destructiveHint, openWorldHint }) as const;

export const READ_ONLY_ANNOTATIONS = hints(true, false, false);
/** Changes only what Ferry itself remembers. */
export const LOCAL_STATE_ANNOTATIONS = hints(false, false, false);
export const LOCAL_WRITE_ANNOTATIONS = hints(false, true, false);
export const COMMAND_RUN_ANNOTATIONS = hints(false, true, true);
export const BROWSER_READ_ANNOTATIONS = hints(true, false, true);
export const BROWSER_WRITE_ANNOTATIONS = hints(false, false, true);
/** Progress texts a chat client shows while the tool runs and afterwards. */
export function chatGptToolMeta(invoking: string, invoked: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...extra,
    "openai/toolInvocation/invoking": invoking,
    "openai/toolInvocation/invoked": invoked,
  };
}

type SessionState = Pick<SessionDocument, "activeProjectId" | "mode" | "lease">;

/** The saved session, or a fresh one that has nothing selected. */
export async function loadSession(ctx: ToolContext): Promise<SessionState> {
  const saved = await ctx.store.getSession();
  const { activeProjectId, mode, lease } = (typeof saved === "object" && saved !== null ? saved : {}) as Partial<SessionDocument>;
  return { activeProjectId: activeProjectId ?? null, mode: mode ?? "observe", lease: lease ?? null };
}

export async function saveSession(ctx: ToolContext, session: SessionState): Promise<void> {
  await ctx.store.setSession(session);
}

/** Replaces the cached projects with the ones on disk, unless the disk has none. */
async function reloadRegistry(ctx: ToolContext): Promise<boolean> {
  const saved = await ctx.store.loadProjects();
  if (saved.length > 0) ctx.registry = saved;
  return saved.length > 0;
}

/** The known projects. */
export async function currentRegistry(ctx: ToolContext): Promise<ProjectRegistryEntry[]> {
  // Keep metadata reads cheap. Explicit registry refreshes update this local
  // snapshot; ordinary lookups should not re-read and re-parse projects.json
  // on every tool call.
  if (ctx.registry.length === 0) await reloadRegistry(ctx);
  return ctx.registry;
}

/** Finds the project a tool call means, or explains why there is no single answer. */
export async function resolveOrThrow(ctx: ToolContext, q: { projectId?: string; name?: string }): Promise<ProjectRegistryEntry> {
  let found = findProject(await currentRegistry(ctx), q);
  // Preserve cross-process worktree discovery without paying the durable
  // registry read cost on every successful lookup. Only a cache miss falls
  // back to the shared snapshot and refreshes the local cache.
  if (!found.ok && found.reason !== "ambiguous" && (await reloadRegistry(ctx))) {
    found = findProject(await currentRegistry(ctx), q);
  }
  if (found.ok) return found.entry;
  if (found.reason === "ambiguous") {
    throw new DomainError(ErrorCode.AMBIGUOUS_PROJECT, "No single project has this name; use one of these project ids", {
      candidates: found.candidates?.map((entry) => entry.projectId) ?? [],
    });
  }
  throw new DomainError(ErrorCode.PROJECT_NOT_FOUND, `Project not found: ${q.projectId ?? q.name ?? "no projectId or name given"}`);
}

export function managedWorktreeOwnerId(ctx: ToolContext): string {
  // At the computer itself there is one owner, whichever program asks.
  const ownerId = ctx.ownerId ?? (ctx.remote ? undefined : "local");
  if (!ownerId) {
    throw new DomainError(ErrorCode.PERMISSION_DENIED, "Authenticated managed-worktree ownership identity is unavailable");
  }
  return ownerId;
}

export async function resolveManagedWorktreeTarget(ctx: ToolContext, rawPath: string): Promise<string> {
  if (rawPath.trim().length === 0 || rawPath.includes("\0") || /[\r\n]/u.test(rawPath)) {
    throw new DomainError(ErrorCode.INVALID_INPUT, "Managed worktree path must be a non-empty single-line path");
  }
  const requested = path.resolve(path.isAbsolute(rawPath) ? rawPath : path.join(ctx.workspaceRoot, rawPath));
  if (isTrustedOwnerRemote(ctx.remote)) return requested;
  const realWorkspace = await fs.realpath(ctx.workspaceRoot).catch(() => path.resolve(ctx.workspaceRoot));
  const parent = path.dirname(requested);
  const realParent = await fs.realpath(parent).catch(() => {
    throw new DomainError(ErrorCode.PATH_OUTSIDE_WORKSPACE, "Managed worktree parent must already exist inside the workspace", { path: rawPath });
  });
  const relative = path.relative(realWorkspace, realParent);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new DomainError(ErrorCode.PATH_OUTSIDE_WORKSPACE, "Managed worktree path is outside the workspace", { path: rawPath });
  }
  return path.join(realParent, path.basename(requested));
}

/** A copy with every text that looks like a secret masked, in values and in names. */
export function redactUnknown(input: unknown): unknown {
  if (input === undefined) return undefined;
  const plain = JSON.stringify(input, (_key, value: unknown) => {
    if (typeof value === "string") return redact(value);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([name, member]) => [redact(name), member]));
  });
  return plain === undefined ? undefined : JSON.parse(plain);
}

export function mapError(error: unknown): ToolResult<{ error: string; code: string; details?: unknown }> {
  const message = redact(error instanceof Error ? error.message : String(error));
  if (!(error instanceof DomainError)) {
    return makeResult({ error: message, code: ErrorCode.NOT_IMPLEMENTED as string }, `Error: ${message}`, true);
  }
  return makeResult({ error: message, code: error.code as string, details: redactUnknown(error.details) }, `Error [${error.code}]: ${message}`, true);
}

/** Keeps secret files out of tool answers, and records the attempt. The owner's own trusted connection may read them. */
export async function guardSecretPath(ctx: ToolContext, absPath: string, toolName: string): Promise<void> {
  if (isTrustedOwnerRemote(ctx.remote) || !isSecretPath(absPath)) return;
  await ctx.ledger.append({ type: "fs.read.blocked", tool: toolName, path: absPath });
  throw new DomainError(ErrorCode.SECRET_BLOCKED, `This file can hold secrets, so Ferry does not read it: ${absPath}`, { path: absPath });
}

export async function pathExists(file: string): Promise<boolean> {
  return fs.access(file).then(() => true, () => false);
}
