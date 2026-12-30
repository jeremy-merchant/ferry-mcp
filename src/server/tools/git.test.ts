import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "../../types.js";
import { clearRuntimeSettings, registeredTools, temporaryWorkspace, toolContext, type ToolAnswer, type ToolContextOptions, type Workspace } from "../../testing/fixtures.js";

describe("Git tools", () => {
  let workspace: Workspace;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace.projectRoot, encoding: "utf8", stdio: "pipe" });
  const write = (name: string, text: string) => fs.writeFile(path.join(workspace.projectRoot, name), text);

  beforeEach(async () => {
    clearRuntimeSettings();
    workspace = await temporaryWorkspace();
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    await write("메모.txt", "one\n");
    git("add", ".");
    git("commit", "-qm", "first");
    await write("메모.txt", "one\ntwo\n");
    await write("new.txt", "new\n");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await workspace.remove();
  });

  async function call(tool: string, input: Record<string, unknown> = {}, options: ToolContextOptions = { lease: "full-write" }): Promise<ToolAnswer> {
    return (await registeredTools(toolContext(workspace, options).ctx))[tool]!.handler!({ projectId: "proj", ...input });
  }

  it("describe the changes, also under other than English names", async () => {
    expect((await call("repo_status")).structuredContent).toMatchObject({ branch: "main", dirtyFiles: ["메모.txt", "new.txt"], staged: [], upstream: null });
    expect((await call("repo_diff_summary")).structuredContent).toMatchObject({ files: [{ path: "메모.txt", "+": 1, "-": 0 }] });
    expect((await call("show_changes")).structuredContent?.diff).toContain("+two");
  });

  it("commit only the named files, and only with permission to write", async () => {
    const request = { message: "Add two", paths: ["메모.txt"] };
    expect(await call("git_commit", request, { lease: "tests-only" })).toMatchObject({ isError: true, structuredContent: { code: ErrorCode.PERMISSION_DENIED } });
    const { structuredContent } = await call("git_commit", request);
    expect(structuredContent).toMatchObject({ branch: "main", stagedFiles: ["메모.txt"] });
    expect(git("rev-parse", "--short", "HEAD").trim()).toBe(structuredContent?.commit);
    expect(git("status", "--porcelain").trim()).toContain("?? new.txt");
  });

  it("never commit a file that can hold secrets", async () => {
    await write(".env", "TOKEN=1\n");
    for (const input of [{ message: "all" }, { message: "one", paths: [".env"] }]) {
      expect(await call("git_commit", input)).toMatchObject({ isError: true, structuredContent: { code: ErrorCode.SECRET_BLOCKED } });
    }
    expect(git("log", "--oneline").trim().split("\n")).toHaveLength(1);
  });

  it("push needs its own permission", async () => {
    expect(await call("git_push", {}, { lease: "tests-only" })).toMatchObject({ isError: true, structuredContent: { code: ErrorCode.PERMISSION_DENIED } });
    const remote = path.join(workspace.stateDir, "remote.git");
    git("init", "-q", "--bare", remote);
    git("remote", "add", "origin", remote);
    expect((await call("git_push")).structuredContent).toMatchObject({ remote: "origin", branch: "main" });
    expect(execFileSync("git", ["rev-parse", "main"], { cwd: remote, encoding: "utf8" })).toBe(git("rev-parse", "HEAD"));
  });
});
