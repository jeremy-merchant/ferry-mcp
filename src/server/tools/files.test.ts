import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "../../types.js";
import { clearRuntimeSettings, registeredTools, temporaryWorkspace, toolContext, type ToolAnswer, type ToolContextOptions, type Workspace } from "../../testing/fixtures.js";

const KEY = "sk-" + "abcdefghijklmnopqrstuvwxyz0123456789";

describe("finding, reading and changing files", () => {
  let workspace: Workspace;
  const file = (name: string) => path.join(workspace.projectRoot, name);

  beforeEach(async () => {
    clearRuntimeSettings();
    workspace = await temporaryWorkspace();
    await fs.writeFile(file("a.ts"), `const orange = 1;\nconst key = "${KEY}";\n`);
    await fs.writeFile(file("b.ts"), "orange\norange\norange\n");
    await fs.writeFile(file(".env"), "orange=secret\n");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await workspace.remove();
  });

  async function call(tool: string, input: Record<string, unknown>, options: ToolContextOptions = { lease: "read-only" }): Promise<ToolAnswer> {
    return (await registeredTools(toolContext(workspace, options).ctx))[tool]!.handler!({ projectId: "proj", ...input });
  }

  it("searches without secret files, and says when it stopped at the limit", async () => {
    const all = await call("code_search", { query: "orange" });
    expect(all.structuredContent).toMatchObject({ totalMatches: 4 });
    expect(all.structuredContent).not.toHaveProperty("limitReached");
    const some = await call("code_search", { query: "orange", maxResults: 2 });
    expect(some.structuredContent).toMatchObject({ returnedMatches: 2, limitReached: true });
    expect(some.content?.[0]?.text).toContain("the first 2");
  });

  it("reads part of a file without its secrets", async () => {
    const { structuredContent } = await call("file_read_slice", { path: "a.ts", offset: 1, end: 2 });
    expect(structuredContent).toMatchObject({ start: 2, end: 2 });
    expect(structuredContent?.content).toContain("const key");
    expect(structuredContent?.content).not.toContain(KEY);
    expect(await call("file_read_slice", { path: ".env" })).toMatchObject({ isError: true, structuredContent: { code: ErrorCode.SECRET_BLOCKED } });
    expect(await call("file_read_slice", { path: "gone.ts" })).toMatchObject({ isError: true, structuredContent: { code: ErrorCode.NOT_A_FILE } });
  });

  it("changes files only with permission to write, and so that it can be undone", async () => {
    const patch = "*** Begin Patch\n*** Update File: b.ts\n@@\n-orange\n+apple\n*** End Patch";
    expect(await call("file_apply_patch", { patch })).toMatchObject({ isError: true, structuredContent: { code: ErrorCode.PERMISSION_DENIED } });
    const changed = await call("file_apply_patch", { patch }, { lease: "full-write" });
    expect(changed.structuredContent).toMatchObject({ applied: [{ path: "b.ts", action: "update", "+lines": 1, "-lines": 1 }], changeId: expect.stringMatching(/^change_/u) });
    expect(await fs.readFile(file("b.ts"), "utf8")).toBe("apple\norange\norange\n");

    const created = await call("file_create", { path: "new/c.ts", content: "c" }, { lease: "full-write" });
    expect(created.structuredContent).toMatchObject({ path: "new/c.ts", bytes: 1, changeId: expect.stringMatching(/^change_/u) });
    expect(await call("file_create", { path: "new/c.ts", content: "d" }, { lease: "full-write" })).toMatchObject({ isError: true });
    expect(await fs.readFile(file("new/c.ts"), "utf8")).toBe("c");
  });
});
