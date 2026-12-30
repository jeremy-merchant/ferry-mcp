import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registeredTools, temporaryWorkspace, toolContext, type ToolAnswer, type Workspace } from "../testing/fixtures.js";
import type { ToolContext } from "../types.js";

describe("worktrees", () => {
  let workspace: Workspace;
  let ctx: ToolContext;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const source = (...args: string[]) => git(workspace.projectRoot, ...args);

  beforeEach(async () => {
    workspace = await temporaryWorkspace();
    ({ ctx } = toolContext(workspace, { lease: "full-write" }));
    source("init", "-q", "-b", "main");
    for (const [name, value] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"]]) source("config", name!, value!);
    await fs.writeFile(path.join(workspace.projectRoot, "a.txt"), "a\n");
    source("add", ".");
    source("commit", "-qm", "first");
  });
  afterEach(() => workspace.remove());

  async function call(tool: string, input: Record<string, unknown>, as = ctx): Promise<ToolAnswer> {
    return (await registeredTools(as))[tool]!.handler!({ projectId: "proj", ...input });
  }
  const create = (input: Record<string, unknown> = {}) => call("workspace_create_worktree", { path: "task", branch: "task", base: "main", ...input });
  const made = async () => (await create()).structuredContent as { worktreeId: string; path: string; worktreeProjectId: string };

  it("get a branch of their own and are projects themselves", async () => {
    const worktree = await made();
    expect(git(worktree.path, "branch", "--show-current")).toBe("task");
    expect(ctx.registry.map(({ projectId }) => projectId)).toEqual(["proj", worktree.worktreeProjectId]);
  });

  it("never replace what exists, and never leave the workspace", async () => {
    await made();
    source("branch", "other");
    for (const input of [{ branch: "new" }, { path: "new" }, { path: "new", branch: "other" }, { path: "new", branch: "new", base: "nowhere" }, { path: "new", branch: "-x" }, { path: "../../new", branch: "new" }]) {
      expect(await create(input), JSON.stringify(input)).toMatchObject({ isError: true });
    }
    expect(source("branch", "--format=%(refname:short)").split("\n")).toEqual(["main", "other", "task"]);
  });

  it("are removed only when everything in them is committed", async () => {
    const { worktreeId, path: folder } = await made();
    await fs.writeFile(path.join(folder, "new.txt"), "new\n");
    expect(await call("workspace_remove_worktree", { worktreeId })).toMatchObject({ isError: true, structuredContent: { details: { files: ["?? new.txt"] } } });

    git(folder, "add", ".");
    git(folder, "commit", "-qm", "work");
    // This work is on no other branch, so its branch stays.
    expect(await call("workspace_remove_worktree", { worktreeId, deleteBranchIfMerged: true }))
      .toMatchObject({ structuredContent: { branchDeleted: false, branchKept: expect.stringContaining("task") } });
    await expect(fs.access(folder)).rejects.toMatchObject({ code: "ENOENT" });
    expect(source("log", "--format=%s", "-1", "task")).toBe("work");
    expect(ctx.registry.map(({ projectId }) => projectId)).toEqual(["proj"]);
  });

  it("take their merged branch along, if that is wanted", async () => {
    const { worktreeId } = await made();
    expect(await call("workspace_remove_worktree", { worktreeId, deleteBranchIfMerged: true })).toMatchObject({ structuredContent: { branchDeleted: true } });
    expect(source("branch", "--format=%(refname:short)")).toBe("main");
  });

  it("belong to whoever made them", async () => {
    const { worktreeId } = await made();
    expect(await call("workspace_remove_worktree", { worktreeId }, { ...ctx, ownerId: "somebody else" })).toMatchObject({ isError: true });
    expect(await call("workspace_remove_worktree", { worktreeId: "worktree_unknown" })).toMatchObject({ isError: true });
  });
});
