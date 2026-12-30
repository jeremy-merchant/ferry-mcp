import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { execGit } from "../git/exec.js";
import { DomainError, ErrorCode, type ProjectRegistryEntry } from "../types.js";

/** Files that make a folder a project, and what each says about it. */
const MANIFESTS: ReadonlyArray<readonly [file: string, hint: string]> = [
  ["package.json", "node"],
  ["pubspec.yaml", "flutter"],
  ["Cargo.toml", "rust"],
  ["go.mod", "go"],
  ["requirements.txt", "python"],
];
const PROJECT_MARKERS = [...MANIFESTS.map(([file]) => file), ".ferry"];
const AGENT_GUIDES = ["AGENTS.md", "CLAUDE.md"];
const MAX_SUGGESTIONS = 3;

export interface ScanWorkspaceOptions {
  /** How many directory levels below `root` may contain projects. */
  depth?: number;
  /** Include ordinary dot-directories. Generated/system directories stay excluded. */
  includeHidden?: boolean;
  /** The workspace root is a folder its owner picked to work in, so it counts even without a project marker. */
  rootIsProject?: boolean;
}

export const MAX_SCAN_DEPTH = 6;
const DEFAULT_SCAN_DEPTH = 2;

function scanCoversProjectPath(root: string, projectRoot: string, options: { depth: number; includeHidden: boolean }): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(projectRoot));
  if (relative === "") return true;
  if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
  const parts = relative.split(path.sep).filter(Boolean);
  if (parts.length > options.depth) return false;
  if (!options.includeHidden && parts.some((part) => part.startsWith("."))) return false;
  if (parts.some((part) => NEVER_DESCEND_DIRECTORY_NAMES.has(part.toLowerCase()))) return false;
  return true;
}

/** Merge a scoped rescan into durable registry state. A refresh is not
 * authority to delete entries that the requested scan could not observe
 * (for example hidden/deeper worktrees). Entries inside the covered scope
 * are refreshed/pruned normally. Existing roots retain their stable IDs. */
export function mergeWorkspaceScan(
  root: string,
  previous: ProjectRegistryEntry[],
  scanned: ProjectRegistryEntry[],
  options: ScanWorkspaceOptions = {},
): ProjectRegistryEntry[] {
  const normalized = {
    depth: Math.min(MAX_SCAN_DEPTH, Math.max(0, options.depth ?? DEFAULT_SCAN_DEPTH)),
    includeHidden: options.includeHidden ?? false,
  };
  const previousByRoot = new Map(previous.map((entry) => [path.resolve(entry.root), entry]));
  const scannedRoots = new Set(scanned.map((entry) => path.resolve(entry.root)));
  const next: ProjectRegistryEntry[] = [];
  const usedIds = new Set<string>();

  for (const entry of previous) {
    const resolved = path.resolve(entry.root);
    const fresh = scanned.find((candidate) => path.resolve(candidate.root) === resolved);
    if (fresh) {
      const merged = {
        ...fresh,
        projectId: entry.projectId,
        aliases: Array.from(new Set([...entry.aliases, ...fresh.aliases, entry.projectId])),
      };
      next.push(merged);
      usedIds.add(merged.projectId);
      continue;
    }
    if (!scanCoversProjectPath(root, entry.root, normalized)) {
      next.push(entry);
      usedIds.add(entry.projectId);
    }
  }

  for (const entry of scanned) {
    const resolved = path.resolve(entry.root);
    if (previousByRoot.has(resolved) || scannedRoots.has(resolved) && next.some((item) => path.resolve(item.root) === resolved)) continue;
    let projectId = entry.projectId;
    if (usedIds.has(projectId)) {
      const parentId = slugify(path.basename(path.dirname(entry.root)));
      projectId = `${projectId}-${parentId}`;
      if (usedIds.has(projectId)) {
        projectId = `${projectId}-${createHash("sha256").update(path.resolve(entry.root)).digest("hex").slice(0, 8)}`;
      }
    }
    const merged = projectId === entry.projectId ? entry : {
      ...entry,
      projectId,
      aliases: Array.from(new Set([...entry.aliases, entry.projectId, projectId])),
    };
    next.push(merged);
    usedIds.add(merged.projectId);
  }
  return next.sort((a, b) => a.root.localeCompare(b.root));
}

/** Never recurse into repository internals, dependency trees, caches, or common
 * build outputs. This keeps a depth-6 home-directory scan bounded. */
const NEVER_DESCEND_DIRECTORY_NAMES = new Set([
  ".git",
  ".cache",
  ".codex",
  ".npm",
  ".pnpm-store",
  ".trash",
  ".venv",
  ".yarn",
  "applications",
  "build",
  "caches",
  "coverage",
  "deriveddata",
  "dist",
  "library",
  "node_modules",
  "pods",
  "target",
  "vendor",
  "venv",
]);

/** A repository is normally a recursion boundary. These conventional
 * containers may intentionally hold isolated clones/worktrees. */
const NESTED_PROJECT_CONTAINER_NAMES = new Set([
  ".worktrees",
  "isolated",
  "worktrees",
]);

export function scanWorkspaceOptionsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ScanWorkspaceOptions & { depth: number; includeHidden: boolean } {
  const isOn = (name: string): boolean => /^(?:1|true|yes)$/iu.test(env[name]?.trim() ?? "");
  const depth = Number.parseInt(env.FERRY_SCAN_DEPTH ?? "", 10);
  return {
    depth: Number.isFinite(depth) ? Math.min(MAX_SCAN_DEPTH, Math.max(0, depth)) : DEFAULT_SCAN_DEPTH,
    includeHidden: isOn("FERRY_SCAN_INCLUDE_HIDDEN"),
  };
}

async function pathExists(file: string): Promise<boolean> {
  return await fs.access(file).then(() => true, () => false);
}

async function anyExists(dir: string, names: readonly string[]): Promise<boolean> {
  return (await Promise.all(names.map((name) => pathExists(path.join(dir, name))))).some(Boolean);
}

/** Worktrees and submodules have a .git file instead of a directory. */
const isGitRepo = (dir: string): Promise<boolean> => pathExists(path.join(dir, ".git"));
const hasAnyProjectMarker = (dir: string): Promise<boolean> => anyExists(dir, PROJECT_MARKERS);

/** Project ids are saved on disk, so this must keep producing the same ones. */
function slugify(name: string): string {
  const slug = name.toLowerCase().replace(/[\s_]+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-");
  return slug || name;
}

async function describeProject(dir: string, name: string, projectId: string, isGit: boolean): Promise<ProjectRegistryEntry> {
  const git = async (args: string[], timeout: number): Promise<string | undefined> =>
    isGit ? await execGit(dir, args, { timeout }).then(({ stdout }) => String(stdout).trim(), () => undefined) : undefined;
  const [branch, changes, hasAgentsMd, found] = await Promise.all([
    git(["rev-parse", "--abbrev-ref", "HEAD"], 5_000),
    git(["status", "--porcelain"], 10_000),
    anyExists(dir, AGENT_GUIDES),
    Promise.all(MANIFESTS.map(([file]) => pathExists(path.join(dir, file)))),
  ]);
  return {
    projectId,
    name,
    root: dir,
    aliases: [...new Set([name, projectId, name.toLowerCase()])],
    ...(branch ? { branch } : {}),
    ...(changes === undefined ? {} : { dirty: changes !== "" }),
    hasAgentsMd,
    packageHints: MANIFESTS.filter((_, index) => found[index]).map(([, hint]) => hint),
    lastSeenAt: new Date().toISOString(),
  };
}

/** Inspect one explicit directory as a project without persisting it in the
 * workspace registry. Used only after the caller/path policy has already
 * authorized that exact path. With plainFolder, a folder without any project
 * marker (documents, photos, a new empty folder) is a project too. */
export async function inspectProjectAtPath(
  dir: string,
  name = path.basename(dir),
  options: { plainFolder?: boolean } = {},
): Promise<ProjectRegistryEntry | null> {
  const isGit = await isGitRepo(dir);
  const hasMarker = isGit || await hasAnyProjectMarker(dir);
  if (!hasMarker) {
    const isFolder = options.plainFolder === true && (await fs.stat(dir).catch(() => null))?.isDirectory() === true;
    if (!isFolder) return null;
  }
  const suffix = createHash("sha256").update(path.resolve(dir)).digest("hex").slice(0, 8);
  return await describeProject(dir, name, "explicit-" + slugify(name) + "-" + suffix, isGit);
}

/** Nested clones/worktrees commonly share a basename. Keep IDs readable and
 * deterministic while preserving the shared basename as an alias. */
function makeProjectIdsUnique(entries: ProjectRegistryEntry[]): void {
  const groups = new Map<string, ProjectRegistryEntry[]>();
  for (const entry of entries) {
    const group = groups.get(entry.projectId) ?? [];
    group.push(entry);
    groups.set(entry.projectId, group);
  }

  const usedIds = new Set(
    [...groups.entries()]
      .filter(([, group]) => group.length === 1)
      .map(([projectId]) => projectId),
  );
  for (const [baseId, group] of groups) {
    if (group.length === 1) continue;
    for (const entry of [...group].sort((a, b) => a.root.localeCompare(b.root))) {
      const parentId = slugify(path.basename(path.dirname(entry.root)));
      let candidate = `${baseId}-${parentId}`;
      if (usedIds.has(candidate)) {
        const suffix = createHash("sha256").update(entry.root).digest("hex").slice(0, 8);
        candidate = `${candidate}-${suffix}`;
      }
      entry.projectId = candidate;
      entry.aliases = Array.from(new Set([...entry.aliases, baseId, candidate]));
      usedIds.add(candidate);
    }
  }
}

/** Lists the projects under a workspace, ordered by path. */
export async function scanWorkspace(
  root: string,
  options: ScanWorkspaceOptions = {},
): Promise<ProjectRegistryEntry[]> {
  let rootDirents: import("node:fs").Dirent[];
  try {
    rootDirents = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    throw new DomainError(
      ErrorCode.WORKSPACE_NOT_READY,
      "Cannot read workspace root: " + (error instanceof Error ? error.message : String(error)),
      { root },
    );
  }

  const entries: ProjectRegistryEntry[] = [];
  const depth = Math.min(MAX_SCAN_DEPTH, Math.max(0, options.depth ?? DEFAULT_SCAN_DEPTH));
  const includeHidden = options.includeHidden ?? false;

  const pushProject = async (dir: string, name: string): Promise<void> => {
    const isGit = await isGitRepo(dir);
    const hasMarker = isGit || await hasAnyProjectMarker(dir);
    if (!hasMarker && !(options.rootIsProject && dir === root)) return;
    entries.push(await describeProject(dir, name, slugify(name), isGit));
  };

  const scanDirectory = async (
    dir: string,
    name: string,
    currentDepth: number,
    knownDirents?: import("node:fs").Dirent[],
    insideGitProject = false,
  ): Promise<void> => {
    const isGitProject = await isGitRepo(dir);
    if (!insideGitProject || isGitProject) await pushProject(dir, name);
    if (currentDepth >= depth) return;

    let dirents = knownDirents;
    if (!dirents) {
      try {
        dirents = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        // An unreadable descendant should not invalidate every other project.
        return;
      }
    }
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      const normalizedName = dirent.name.toLowerCase();
      if (NEVER_DESCEND_DIRECTORY_NAMES.has(normalizedName)) continue;
      if (dirent.name.startsWith(".") && !includeHidden) continue;
      if (currentDepth > 0 && isGitProject && !NESTED_PROJECT_CONTAINER_NAMES.has(normalizedName)) continue;

      await scanDirectory(
        path.join(dir, dirent.name),
        dirent.name,
        currentDepth + 1,
        undefined,
        insideGitProject || isGitProject,
      );
    }
  };

  await scanDirectory(root, path.basename(root), 0, rootDirents);
  makeProjectIdsUnique(entries);
  return entries.sort((left, right) => left.root.localeCompare(right.root));
}

type FindResult =
  | { ok: true; entry: ProjectRegistryEntry }
  | { ok: false; reason: "not_found" | "ambiguous"; candidates?: ProjectRegistryEntry[] };

/** Finds a project by id, or by a name typed loosely. Anything beyond an obvious typo returns suggestions. */
export function findProject(entries: ProjectRegistryEntry[], q: { projectId?: string; name?: string }): FindResult {
  if (q.projectId) {
    const entry = entries.find((candidate) => candidate.projectId === q.projectId);
    return entry ? { ok: true, entry } : { ok: false, reason: "not_found" };
  }
  const wanted = q.name?.trim().toLowerCase();
  if (!wanted || entries.length === 0) return { ok: false, reason: "not_found" };

  const namesOf = (entry: ProjectRegistryEntry): string[] => [entry.name, entry.projectId, ...entry.aliases].map((name) => name.toLowerCase());
  const letters = (value: string): string => value.replace(/[^\p{L}\p{N}]+/gu, "");
  const loose = letters(wanted);
  for (const matches of [
    entries.filter((entry) => namesOf(entry).includes(wanted)),
    loose ? entries.filter((entry) => namesOf(entry).some((name) => letters(name) === loose)) : [],
  ]) {
    if (matches.length === 1) return { ok: true, entry: matches[0]! };
    if (matches.length > 1) return { ok: false, reason: "ambiguous", candidates: matches };
  }

  const ranked = entries
    .map((entry) => ({
      entry,
      partial: namesOf(entry).some((name) => name.includes(wanted)),
      distance: Math.min(...namesOf(entry).map((name) => editDistance(name, wanted))),
    }))
    .sort((left, right) => left.distance - right.distance);
  const [nearest, rival] = ranked;
  const typos = Math.max(1, Math.floor(wanted.length / 4));
  if (nearest!.distance <= typos && (!rival || rival.distance >= nearest!.distance + 2)) return { ok: true, entry: nearest!.entry };
  ranked.sort((left, right) => Number(right.partial) - Number(left.partial));
  return { ok: false, reason: "ambiguous", candidates: ranked.slice(0, MAX_SUGGESTIONS).map(({ entry }) => entry) };
}

/** How many single-character edits separate two names. */
function editDistance(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const next = [i];
    for (let j = 1; j <= right.length; j++) {
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + Number(left[i - 1] !== right[j - 1])));
    }
    row = next;
  }
  return row[right.length]!;
}
