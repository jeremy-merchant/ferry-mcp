import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type FileChange, writeChanges } from "../code/patch.js";
import { DomainError, ErrorCode } from "../types.js";
import { projectPath } from "../util/project-path.js";

/**
 * Undo for the files an AI changed. Before each change Ferry keeps what the touched files held, and only those files.
 * Undoing puts exactly that back, so work that was there before the AI came stays. If a file was edited again since,
 * nothing is changed.
 */

const KEPT_CHANGES = 100;

interface SavedFile {
  file: string;
  /** What the file held, in base64. Null when there was no file. */
  before: string | null;
  mode?: number;
  /** SHA-256 of what the change left. Null when it removed the file. */
  after: string | null;
}

interface SavedChange {
  changeId: string;
  createdAt: number;
  reason: string;
  files: SavedFile[];
}

export interface ChangeSummary {
  changeId: string;
  createdAt: number;
  reason: string;
  files: string[];
}

const sha256 = (content: Buffer | string): string => createHash("sha256").update(content).digest("hex");

function changesFolder(stateDir: string, projectRoot: string): string {
  return path.join(stateDir, "undo", sha256(path.resolve(projectRoot)).slice(0, 24));
}

export async function saveChange(stateDir: string, projectRoot: string, reason: string, changes: readonly FileChange[]): Promise<string> {
  const folder = changesFolder(stateDir, projectRoot);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const createdAt = Date.now();
  const saved: SavedChange = {
    changeId: `change_${createdAt}_${randomUUID().slice(0, 8)}`,
    createdAt,
    reason,
    files: changes.map(({ file, before, mode, after }) => ({
      file, before: before === null ? null : before.toString("base64"), mode, after: after === null ? null : sha256(after),
    })),
  };
  // These are copies of the owner's files, so only the owner may read them.
  await writeFile(path.join(folder, saved.changeId + ".json"), JSON.stringify(saved), { mode: 0o600 });
  const names = (await readdir(folder)).filter((name) => name.endsWith(".json")).sort();
  await Promise.all(names.slice(0, -KEPT_CHANGES).map((name) => rm(path.join(folder, name), { force: true })));
  return saved.changeId;
}

/** Names files as the project does. The saved ones are without links, but the way to the project can have some. */
async function namesIn(projectRoot: string): Promise<(saved: { file: string }) => string> {
  const root = await realpath(projectRoot);
  return ({ file }) => projectPath(root, file);
}

/** Newest first. */
export async function listChanges(stateDir: string, projectRoot: string): Promise<ChangeSummary[]> {
  const names = (await readdir(changesFolder(stateDir, projectRoot)).catch(() => [])).filter((name) => name.endsWith(".json")).sort().reverse();
  const found = await Promise.all(names.map((name) => readChange(stateDir, projectRoot, name.slice(0, -".json".length)).catch(() => undefined)));
  const nameOf = await namesIn(projectRoot);
  return found.flatMap((change) => change
    ? [{ changeId: change.changeId, createdAt: change.createdAt, reason: change.reason, files: change.files.map(nameOf) }]
    : []);
}

async function readChange(stateDir: string, projectRoot: string, changeId: string): Promise<SavedChange> {
  if (!/^change_\d+_[0-9a-f]{8}$/u.test(changeId)) throw notFound(changeId);
  return JSON.parse(await readFile(path.join(changesFolder(stateDir, projectRoot), changeId + ".json"), "utf8").catch(() => { throw notFound(changeId); })) as SavedChange;
}

const notFound = (changeId: string) => new DomainError(ErrorCode.CHANGE_NOT_FOUND, "There is no such change in this project", { changeId });

/** Puts back what the change replaced. The undo is saved as a change too, so it can be undone. */
export async function undoChange(stateDir: string, projectRoot: string, changeId: string): Promise<{ undoneBy: string; files: string[] }> {
  const { files, reason } = await readChange(stateDir, projectRoot, changeId);
  const nameOf = await namesIn(projectRoot);
  const changes = await Promise.all(files.map(async ({ file, before, mode, after }): Promise<FileChange> => {
    const now = await readFile(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if ((now === null ? null : sha256(now)) !== after) {
      throw new DomainError(ErrorCode.HASH_MISMATCH, "This file was changed again since, so nothing was undone: " + nameOf({ file }), { path: file });
    }
    return { file, before: now, after: before === null ? null : Buffer.from(before, "base64"), mode };
  }));
  await writeChanges(changes);
  return { undoneBy: await saveChange(stateDir, projectRoot, "undo of: " + reason, changes), files: files.map(nameOf) };
}
