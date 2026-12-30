import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveInProject } from "../policy/paths.js";
import { DomainError, ErrorCode } from "../types.js";
import { rangeHash } from "../util/hash.js";
import { hostPath } from "./host-path.js";

interface AppliedEntry {
  path: string;
  action: string;
  added: number;
  removed: number;
}

interface EditOptions {
  unrestricted?: boolean;
}

interface Hunk {
  /** Text after "@@": a line the change comes after. */
  anchor: string;
  /** Lines the file must contain (context and removals), in order. */
  before: string[];
  /** What replaces them (context and additions). */
  after: string[];
  added: number;
  removed: number;
  atEnd: boolean;
}

type Operation =
  | { kind: "add"; path: string; content: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; newPath?: string; hunks: Hunk[] };

const HEADER = /^\*\*\* (Add|Delete|Update) File: (.*)$/;

function parsePatch(patch: string): Operation[] {
  if (patch.includes("\0")) throw new DomainError(ErrorCode.NULLBYTE_REJECTED, "Patch contains a null byte");
  const lines = patch.replaceAll("\r\n", "\n").split("\n");
  if (lines[0]?.trim() !== "*** Begin Patch") {
    throw new DomainError(ErrorCode.NULLBYTE_REJECTED, "Patch missing '*** Begin Patch' header", { reason: "malformed_envelope" });
  }
  const end = lines.findIndex((line) => line.trim() === "*** End Patch");
  const body = lines.slice(1, end === -1 ? undefined : end);

  const operations: Operation[] = [];
  for (let at = 0; at < body.length; ) {
    const header = HEADER.exec(body[at++]!);
    if (!header) continue;
    const from = at;
    while (at < body.length && !HEADER.test(body[at]!)) at++;
    const file = header[2]!.trim();
    const section = body.slice(from, at);
    if (header[1] === "Delete") operations.push({ kind: "delete", path: file });
    else if (header[1] === "Add") operations.push({ kind: "add", path: file, content: section.map((line) => line.replace(/^\+/, "") + "\n").join("") });
    else operations.push(parseUpdate(file, section));
  }
  return operations;
}

function parseUpdate(file: string, section: string[]): Operation {
  const move = /^\*\*\* Move to: (.*)$/.exec(section[0] ?? "");
  const hunks: Hunk[] = [];
  const open = (anchor: string): Hunk => {
    const hunk: Hunk = { anchor, before: [], after: [], added: 0, removed: 0, atEnd: false };
    hunks.push(hunk);
    return hunk;
  };
  let hunk: Hunk | undefined;
  for (const line of move ? section.slice(1) : section) {
    if (line.startsWith("@@")) {
      hunk = open(line.slice(2).trim());
      continue;
    }
    hunk ??= open("");
    if (line === "*** End of File") {
      hunk.atEnd = true;
    } else if (line.startsWith("+")) {
      hunk.after.push(line.slice(1));
      hunk.added++;
    } else if (line.startsWith("-")) {
      hunk.before.push(line.slice(1));
      hunk.removed++;
    } else {
      const context = line.startsWith(" ") ? line.slice(1) : line;
      hunk.before.push(context);
      hunk.after.push(context);
    }
  }
  return { kind: "update", path: file, hunks, ...(move ? { newPath: move[1]!.trim() } : {}) };
}

function applyHunks(original: string, hunks: Hunk[], file: string): string {
  const crlf = original.includes("\r\n");
  const lines = original.replaceAll("\r\n", "\n").split("\n");
  let cursor = 0;
  for (const [hunkIndex, hunk] of hunks.entries()) {
    const at = locate(lines, hunk, cursor);
    if (at === -1) {
      throw new DomainError(ErrorCode.HASH_MISMATCH, "Patch hunk context did not match file content", {
        reason: "hunk_context_mismatch",
        path: file,
        hunkIndex,
        searchStartLine: cursor + 1,
        searchLineCount: hunk.before.length,
        anchorPreview: hunk.before.slice(0, 4).map((line) => line.slice(0, 160)),
      });
    }
    lines.splice(at, hunk.before.length, ...hunk.after);
    cursor = at + hunk.after.length;
  }
  return lines.join(crlf ? "\r\n" : "\n");
}

/** Finds where a hunk applies, at or after the previous one. */
function locate(lines: string[], hunk: Hunk, cursor: number): number {
  const matches = (at: number): boolean => hunk.before.every((line, offset) => lines[at + offset] === line);
  if (hunk.atEnd) {
    // The empty string after a final newline is not a line of the file.
    const length = lines.at(-1) === "" ? lines.length - 1 : lines.length;
    const at = length - hunk.before.length;
    return at >= cursor && matches(at) ? at : -1;
  }
  const search = (from: number): number => {
    for (let at = from; at + hunk.before.length <= lines.length; at++) if (matches(at)) return at;
    return -1;
  };
  if (hunk.anchor) {
    // Repeated code makes the first match the wrong one, so start after the
    // anchor. One that names no line (such as "-1,4 +1,4 @@") says nothing.
    const anchor = lines.findIndex((line, index) => index >= cursor && line.trim() === hunk.anchor);
    const at = anchor === -1 ? -1 : search(anchor + 1);
    if (at !== -1) return at;
  }
  return search(cursor);
}

async function resolveEditPath(root: string, requested: string, options: EditOptions): Promise<string> {
  if (!options.unrestricted) return resolveInProject(root, requested, { allowSymlink: false, rejectRoot: true });
  if (requested.includes("\0")) {
    throw new DomainError(ErrorCode.NULLBYTE_REJECTED, "Path contains a null byte");
  }
  const abs = hostPath(root, requested);
  if (abs === path.parse(abs).root) {
    throw new DomainError(ErrorCode.PATH_OUTSIDE_PROJECT, "Editing the filesystem root itself is not supported");
  }
  return abs;
}

/** One file as it was and as it became. Null means no file. */
export interface FileChange {
  file: string;
  before: Buffer | null;
  after: Buffer | string | null;
  /** The file's permissions, so that a file that was removed can come back as it was. */
  mode?: number;
}

/** What each touched file held on disk, and the text it will hold. */
type Plan = Map<string, { raw: Buffer | null; mode?: number; before: string | null; after: string | null }>;

/**
 * Applies a "*** Begin Patch" envelope. The whole result is worked out in
 * memory first, so a patch that does not fit changes nothing, and several
 * sections for one file build on each other.
 */
export async function applyPatch(
  root: string,
  patch: string,
  preconditionHashes: Record<string, string> = {},
  options: EditOptions = {},
): Promise<{ applied: AppliedEntry[]; changes: FileChange[] }> {
  const plan: Plan = new Map();
  const applied: AppliedEntry[] = [];
  try {
    for (const operation of parsePatch(patch)) {
      applied.push(await planOperation(plan, operation, root, preconditionHashes, options));
    }
  } catch (error) {
    throw patchPreflightError(error);
  }
  const changes = [...plan].flatMap(([file, { raw, mode, before, after }]) => (before === after ? [] : [{ file, before: raw, after, mode }]));
  await writeChanges(changes);
  return { applied, changes };
}

async function planOperation(
  plan: Plan,
  operation: Operation,
  root: string,
  preconditionHashes: Record<string, string>,
  options: EditOptions,
): Promise<AppliedEntry> {
  const file = await planned(plan, await resolveEditPath(root, operation.path, options));
  const expected = preconditionHashes[operation.path];
  if (expected !== undefined && file.before !== null) {
    const actual = rangeHash(file.before);
    if (actual !== expected) {
      throw new DomainError(ErrorCode.HASH_MISMATCH, "Hash precondition failed for " + operation.path, {
        path: operation.path,
        expected,
        actual,
      });
    }
  }

  if (operation.kind === "add") {
    file.after = operation.content;
    return { path: operation.path, action: "add", added: operation.content.split("\n").length - 1, removed: 0 };
  }
  if (file.after === null) throw new Error("ENOENT: no such file, " + operation.kind + " '" + operation.path + "'");
  if (operation.kind === "delete") {
    file.after = null;
    return { path: operation.path, action: "delete", added: 0, removed: 0 };
  }

  if (file.raw !== null && !file.raw.equals(Buffer.from(file.raw.toString("utf8")))) {
    throw new DomainError(ErrorCode.NOT_A_FILE, "This file is not text, so a patch cannot change it: " + operation.path, { path: operation.path });
  }
  const content = operation.hunks.length > 0 ? applyHunks(file.after, operation.hunks, operation.path) : file.after;
  if (operation.newPath === undefined) {
    file.after = content;
  } else {
    const destination = await planned(plan, await resolveEditPath(root, operation.newPath, options));
    file.after = null;
    destination.after = content;
  }
  const total = (key: "added" | "removed"): number => operation.hunks.reduce((sum, hunk) => sum + hunk[key], 0);
  return {
    path: operation.path,
    action: operation.newPath === undefined ? "update" : "move",
    added: total("added"),
    removed: total("removed"),
  };
}

async function planned(plan: Plan, abs: string): Promise<{ raw: Buffer | null; before: string | null; after: string | null }> {
  let entry = plan.get(abs);
  if (!entry) {
    const { before: raw, mode } = await currentFile(abs);
    const before = raw === null ? null : raw.toString("utf8");
    entry = { raw, mode, before, after: before };
    plan.set(abs, entry);
  }
  return entry;
}

async function currentFile(abs: string): Promise<{ before: Buffer | null; mode?: number }> {
  try {
    return { before: await readFile(abs), mode: (await stat(abs)).mode & 0o777 };
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return { before: null };
    throw error;
  }
}

/** Writes new content before removing anything, and puts files back if a step fails. */
export async function writeChanges(changes: readonly FileChange[]): Promise<void> {
  const ordered = [...changes].sort((left, right) => Number(left.after === null) - Number(right.after === null));
  const undo: Array<() => Promise<void>> = [];
  try {
    for (const { file, before, after, mode } of ordered) {
      await setContent(file, after, mode);
      undo.unshift(() => setContent(file, before, mode));
    }
  } catch (error) {
    let restored = true;
    for (const step of undo) await step().catch(() => (restored = false));
    throw new DomainError(
      ErrorCode.HASH_MISMATCH,
      "The files could not be written: " + (error instanceof Error ? error.message : String(error)),
      { effectMayExist: !restored },
    );
  }
}

async function setContent(abs: string, content: Buffer | string | null, mode?: number): Promise<void> {
  if (content === null) await rm(abs, { force: true });
  else await replaceFile(abs, content, mode);
}

function patchPreflightError(err: unknown): DomainError {
  if (err instanceof DomainError) {
    return new DomainError(err.code, err.message, { ...(err.details ?? {}), effectMayExist: false });
  }
  return new DomainError(
    ErrorCode.HASH_MISMATCH,
    `Patch preflight failed: ${err instanceof Error ? err.message : String(err)}`,
    { effectMayExist: false },
  );
}

export async function createFile(
  root: string,
  rel: string,
  content: string,
  overwrite = false,
  options: EditOptions = {},
): Promise<{ path: string; bytes: number; changes: FileChange[] }> {
  const abs = await resolveEditPath(root, rel, options);
  const { before, mode } = await currentFile(abs);
  if (before !== null && !overwrite) {
    throw new DomainError(ErrorCode.FILE_EXISTS, "File already exists: " + rel, { path: rel });
  }
  await replaceFile(abs, content);
  return { path: rel, bytes: Buffer.byteLength(content, "utf8"), changes: [{ file: abs, before, after: content, mode }] };
}

/** Swaps the content in one step, so readers never see half a file, and keeps its permissions. */
async function replaceFile(abs: string, content: Buffer | string, formerMode?: number): Promise<void> {
  await mkdir(path.dirname(abs), { recursive: true });
  const target = await realpath(abs).catch(() => abs);
  const mode = await stat(target).then((current) => current.mode & 0o777, () => formerMode);
  const draft = path.join(path.dirname(target), ".ferry.tmp." + randomUUID());
  try {
    await writeFile(draft, content);
    if (mode !== undefined) await chmod(draft, mode);
    await rename(draft, target);
  } catch (error) {
    await rm(draft, { force: true });
    throw error;
  }
}
