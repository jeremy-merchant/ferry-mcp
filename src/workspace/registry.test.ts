import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ErrorCode, type ProjectRegistryEntry } from "../types.js";
import { findProject, inspectProjectAtPath, mergeWorkspaceScan, scanWorkspace, scanWorkspaceOptionsFromEnv } from "./registry.js";

const run = promisify(execFile);

async function initGitRepo(dir: string): Promise<void> {
  await run("git", ["init", "-q", "-b", "main", dir]);
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
  await run("git", ["-C", dir, ...identity, "commit", "-q", "--allow-empty", "-m", "first"]);
}

describe("scanning a workspace", () => {
  let root: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "ferry-scan-")));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** Creates a folder holding these files. */
  async function folder(name: string, ...files: string[]): Promise<string> {
    const dir = path.join(root, name);
    await mkdir(dir, { recursive: true });
    for (const file of files) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), "");
    }
    return dir;
  }

  it("describes a repository", async () => {
    const dir = await folder("My Shop");
    await initGitRepo(dir);
    const [clean] = await scanWorkspace(root);
    expect(clean).toMatchObject({
      projectId: "my-shop", name: "My Shop", root: dir, branch: "main", dirty: false,
      hasAgentsMd: false, packageHints: [],
    });
    expect(clean!.aliases).toEqual(expect.arrayContaining(["My Shop", "my-shop"]));

    await folder("My Shop", "package.json", "Cargo.toml", "AGENTS.md", ".ai/bin/ai");
    expect(await scanWorkspace(root)).toEqual([
      expect.objectContaining({ dirty: true, hasAgentsMd: true, packageHints: ["node", "rust"] }),
    ]);
  });

  it("needs a repository or a project file, and skips hidden folders", async () => {
    await folder("web", "package.json");
    await folder("saved", ".ferry/state.json");
    await folder("photos", "cat.jpg");
    await folder(".hidden", "package.json");
    const entries = await scanWorkspace(root);
    expect(entries.map((entry) => entry.name)).toEqual(["saved", "web"]);
    expect(entries[1]).not.toHaveProperty("branch");
  });

  it("counts the workspace itself when it is a project", async () => {
    await writeFile(path.join(root, "go.mod"), "module x\n");
    await folder("inner", "package.json");
    expect((await scanWorkspace(root)).map((entry) => entry.root)).toEqual([root, path.join(root, "inner")]);
  });

  it("says so when the workspace cannot be read", async () => {
    await expect(scanWorkspace(path.join(root, "missing"))).rejects.toMatchObject({ code: ErrorCode.WORKSPACE_NOT_READY });
  });

  it("counts the owner's work folder as a project even when it is empty", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ferry-work-folder-"));
    try {
      expect(await scanWorkspace(dir)).toEqual([]);
      const options = { ...scanWorkspaceOptionsFromEnv({}), rootIsProject: true };
      const scanned = await scanWorkspace(dir, options);
      expect(scanned.map((entry) => entry.root)).toEqual([dir]);
      // A later rescan keeps it, and folders inside still need a marker.
      await mkdir(path.join(dir, "photos"));
      expect(mergeWorkspaceScan(dir, scanned, await scanWorkspace(dir, options), options).map((entry) => entry.root)).toEqual([dir]);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("honors recursive depth and discovers repositories in isolated clone containers", async () => {
    const outer = path.join(root, "project", "radc_dev");
    const isolated = path.join(outer, "isolated", "edge-trainer-ux-20260730");
    await mkdir(isolated, { recursive: true });
    await initGitRepo(outer);
    await initGitRepo(isolated);

    expect(await scanWorkspace(root, { depth: 1 })).toHaveLength(0);

    const entries = await scanWorkspace(root, { depth: 4 });
    expect(entries.map((entry) => entry.root)).toEqual(expect.arrayContaining([outer, isolated]));
  });

  it("includes ordinary hidden projects only when includeHidden is enabled", async () => {
    const hidden = path.join(root, ".private-project");
    await mkdir(hidden);
    await initGitRepo(hidden);

    expect(await scanWorkspace(root, { depth: 1 })).toHaveLength(0);
    expect(await scanWorkspace(root, { depth: 1, includeHidden: true })).toEqual([
      expect.objectContaining({ root: hidden }),
    ]);
  });

  it("assigns deterministic readable IDs to same-name isolated clones and worktrees", async () => {
    const isolated = path.join(root, "owner", "isolated", "shared-name");
    const worktree = path.join(root, "owner", "worktrees", "shared-name");
    await mkdir(isolated, { recursive: true });
    await mkdir(worktree, { recursive: true });
    await initGitRepo(isolated);
    await initGitRepo(worktree);

    const entries = await scanWorkspace(root, { depth: 3 });
    expect(entries.map((entry) => entry.projectId).sort()).toEqual([
      "shared-name-isolated",
      "shared-name-worktrees",
    ]);
    expect(entries.every((entry) => entry.aliases.includes("shared-name"))).toBe(true);
  });

  it("does not promote marker-only directories inside a Git project", async () => {
    const packageRoot = path.join(root, "packages", "alpha");
    const nestedRepo = path.join(root, "nested-repo");
    await Promise.all([
      mkdir(packageRoot, { recursive: true }),
      mkdir(nestedRepo, { recursive: true }),
    ]);
    await initGitRepo(root);
    await initGitRepo(nestedRepo);
    await Promise.all([
      writeFile(path.join(root, "package.json"), "{}\n"),
      writeFile(path.join(packageRoot, "package.json"), "{}\n"),
    ]);

    const entries = await scanWorkspace(root, { depth: 4 });
    expect(entries.map((entry) => entry.root).sort()).toEqual([root, nestedRepo].sort());
  });
});

describe("scanWorkspaceOptionsFromEnv", () => {
  it("uses bounded persistent startup scan settings", () => {
    expect(scanWorkspaceOptionsFromEnv({ FERRY_SCAN_DEPTH: "4" })).toEqual({
      depth: 4,
      includeHidden: false,
    });
    expect(scanWorkspaceOptionsFromEnv({
      FERRY_SCAN_DEPTH: "99",
      FERRY_SCAN_INCLUDE_HIDDEN: "true",
    })).toEqual({ depth: 6, includeHidden: true });
    expect(scanWorkspaceOptionsFromEnv({ FERRY_SCAN_DEPTH: "invalid" })).toEqual({
      depth: 2,
      includeHidden: false,
    });
  });
});

describe("mergeWorkspaceScan", () => {
  it("preserves hidden and deeper durable projects outside a narrow refresh while pruning covered stale entries", () => {
    const root = "/Users/test";
    const previous: ProjectRegistryEntry[] = [
      { projectId: "visible", name: "visible", root: `${root}/visible`, aliases: ["visible"] },
      { projectId: "stale", name: "stale", root: `${root}/stale`, aliases: ["stale"] },
      { projectId: "sot", name: "sot", root: `${root}/.hidden/worktrees/sot`, aliases: ["sot"] },
      { projectId: "deep", name: "deep", root: `${root}/one/two/deep`, aliases: ["deep"] },
    ];
    const scanned: ProjectRegistryEntry[] = [
      { projectId: "visible-new", name: "visible", root: `${root}/visible`, aliases: ["visible-new"], branch: "main" },
    ];
    const merged = mergeWorkspaceScan(root, previous, scanned, { depth: 1, includeHidden: false });
    expect(merged.map((entry) => entry.projectId).sort()).toEqual(["deep", "sot", "visible"]);
    expect(merged.find((entry) => entry.root.endsWith("/visible"))).toMatchObject({ projectId: "visible", branch: "main" });
  });
});

describe("inspectProjectAtPath", () => {
  it("inspects an explicit Git project without persisting it in a registry", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ferry-explicit-project-"));
    try {
      await initGitRepo(dir);
      await writeFile(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest" } }));
      const entry = await inspectProjectAtPath(dir, "nalang");
      expect(entry).toMatchObject({
        name: "nalang",
        root: dir,
        dirty: true,
      });
      expect(entry?.projectId).toMatch(/^explicit-nalang-[a-f0-9]{8}$/u);
      expect(entry?.packageHints).toContain("node");
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("refuses an arbitrary directory with no project markers", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ferry-explicit-empty-"));
    try {
      expect(await inspectProjectAtPath(dir, "empty")).toBeNull();
      // Unless the caller asked for exactly this folder. A file is never a project.
      expect(await inspectProjectAtPath(dir, "empty", { plainFolder: true })).toMatchObject({ root: dir, name: "empty", packageHints: [] });
      await writeFile(path.join(dir, "note.txt"), "hi");
      expect(await inspectProjectAtPath(path.join(dir, "note.txt"), "note", { plainFolder: true })).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("finding a project by name", () => {
  const project = (projectId: string, name: string, ...aliases: string[]): ProjectRegistryEntry => ({ projectId, name, root: "/work/" + projectId, aliases });
  const entries = [
    project("photo-album", "Photo Album", "pics"),
    project("shop-api", "shop", "store"),
    project("shop-web", "shop", "storefront"),
    project("notes", "notes"),
  ];
  const found = (name: string): string | undefined => {
    const result = findProject(entries, { name });
    return result.ok ? result.entry.projectId : undefined;
  };

  it("takes an id only as it is", () => {
    expect(findProject(entries, { projectId: "shop-web" })).toMatchObject({ ok: true, entry: { root: "/work/shop-web" } });
    expect(findProject(entries, { projectId: "Shop-Web" })).toEqual({ ok: false, reason: "not_found" });
  });

  it("takes a name or an alias in any spelling", () => {
    for (const name of ["Photo Album", "photo-album", "PHOTO_ALBUM", "photoalbum", " pics "]) expect(found(name), name).toBe("photo-album");
    expect(found("store")).toBe("shop-api");
  });

  it("forgives a typo when only one project is close", () => {
    expect(found("photo albun")).toBe("photo-album");
    expect(found("notse")).toBeUndefined();
  });

  it("offers the candidates when several projects fit", () => {
    expect(findProject(entries, { name: "shop" })).toEqual({ ok: false, reason: "ambiguous", candidates: [entries[1], entries[2]] });
    const vague = findProject(entries, { name: "sho" });
    expect(vague).toMatchObject({ ok: false, reason: "ambiguous" });
    const names = vague.ok ? [] : vague.candidates!.map((entry) => entry.projectId);
    expect(names).toHaveLength(3);
    expect(names.slice(0, 2).sort()).toEqual(["shop-api", "shop-web"]);
  });

  it("finds nothing without a name or without projects", () => {
    for (const query of [{}, { name: "" }, { name: "  " }]) expect(findProject(entries, query)).toEqual({ ok: false, reason: "not_found" });
    expect(findProject([], { name: "shop" })).toEqual({ ok: false, reason: "not_found" });
  });
});
