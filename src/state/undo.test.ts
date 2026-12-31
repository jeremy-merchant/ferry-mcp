import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registeredTools, temporaryWorkspace, toolContext, type ToolAnswer, type ToolContextOptions, type Workspace } from "../testing/fixtures.js";

describe("undoing what an AI changed", () => {
  let workspace: Workspace;
  const file = (name: string) => path.join(workspace.projectRoot, name);
  const read = (name: string) => fs.readFile(file(name), "utf8");

  beforeEach(async () => { workspace = await temporaryWorkspace(); });
  afterEach(() => workspace.remove());

  async function call(tool: string, input: Record<string, unknown> = {}, options: ToolContextOptions = { lease: "full-write" }): Promise<ToolAnswer> {
    return (await registeredTools(toolContext(workspace, options).ctx))[tool]!.handler!({ projectId: "proj", ...input });
  }
  const patch = (...lines: string[]) => call("file_apply_patch", { patch: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") });
  const undo = (answer: ToolAnswer) => call("change_undo", { changeId: answer.structuredContent?.changeId });

  it("puts back every file of one change, and leaves other work alone", async () => {
    await fs.writeFile(file("a.txt"), "one\n");
    await fs.writeFile(file("gone.txt"), "bye\n");
    await fs.writeFile(file("mine.txt"), "not committed, and not yours\n");
    const changed = await patch("*** Update File: a.txt", "@@", "-one", "+two", "*** Delete File: gone.txt", "*** Add File: new.txt", "+new");
    expect(changed.isError).toBeUndefined();
    expect((await fs.readdir(workspace.projectRoot)).sort()).toEqual(["a.txt", "mine.txt", "new.txt"]);

    expect((await undo(changed)).structuredContent?.files).toHaveLength(3);
    expect([await read("a.txt"), await read("gone.txt"), await read("mine.txt")]).toEqual(["one\n", "bye\n", "not committed, and not yours\n"]);
    await expect(fs.access(file("new.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("changes nothing when a file was edited again since", async () => {
    await fs.writeFile(file("a.txt"), "one\n");
    const changed = await patch("*** Update File: a.txt", "@@", "-one", "+two", "*** Add File: b.txt", "+b");
    await fs.writeFile(file("a.txt"), "three\n");
    expect(await undo(changed)).toMatchObject({ isError: true, structuredContent: { code: "HASH_MISMATCH" } });
    expect([await read("a.txt"), await read("b.txt")]).toEqual(["three\n", "b\n"]);
  });

  it("can be undone itself, and gives back secrets as they were", async () => {
    const secret = "key = \"sk-abcdefghijklmnopqrstuvwxyz0123456789\"\n";
    await fs.writeFile(file("a.txt"), secret + "one\n");
    const changed = await patch("*** Update File: a.txt", "@@", "-one", "+two");
    const undone = await undo(changed);
    expect(await read("a.txt")).toBe(secret + "one\n");
    await undo(undone);
    expect(await read("a.txt")).toBe(secret + "two\n");
  });

  it("lists the changes of this project, newest first", async () => {
    // The way to a project can lead over a link, as /tmp does on a Mac.
    const link = path.join(path.dirname(workspace.projectRoot), "link");
    await fs.mkdir(path.join(workspace.projectRoot, "sub"));
    await fs.symlink(workspace.projectRoot, link, "junction");
    workspace.projectRoot = link;
    const first = await call("file_create", { path: "one.txt", content: "1" });
    const second = await patch("*** Add File: sub/two.txt", "+2");
    const { structuredContent } = await call("change_list");
    expect(structuredContent?.changes).toMatchObject([
      { changeId: second.structuredContent?.changeId, files: ["sub/two.txt"] },
      { changeId: first.structuredContent?.changeId, files: ["one.txt"] },
    ]);
    expect((await undo(second)).structuredContent?.files).toEqual(["sub/two.txt"]);
  });

  it("needs permission to write, and an id of this project", async () => {
    const created = await call("file_create", { path: "one.txt", content: "1" });
    expect(await call("change_undo", { changeId: created.structuredContent?.changeId }, { lease: "read-only" })).toMatchObject({ isError: true });
    for (const changeId of ["change_1_00000000", "../../projects", ""]) {
      expect(await call("change_undo", { changeId })).toMatchObject({ isError: true, structuredContent: { code: "CHANGE_NOT_FOUND" } });
    }
    expect(await read("one.txt")).toBe("1");
  });

  it.runIf(process.platform !== "win32")("keeps the copies for the owner only", async () => {
    await call("file_create", { path: "one.txt", content: "1" });
    const [folder] = await fs.readdir(path.join(workspace.stateDir, "undo"));
    const saved = path.join(workspace.stateDir, "undo", folder!);
    expect((await fs.stat(saved)).mode & 0o777).toBe(0o700);
    for (const name of await fs.readdir(saved)) expect((await fs.stat(path.join(saved, name))).mode & 0o777).toBe(0o600);
  });
});
