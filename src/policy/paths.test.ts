import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ErrorCode } from "../types.js";
import { assertInWorkspace, resolveInProject } from "./paths.js";

describe("keeping paths inside the project", () => {
  let base: string;
  let project: string;

  beforeEach(async () => {
    base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ferry-paths-")));
    project = path.join(base, "project");
    await fs.mkdir(path.join(project, "src"), { recursive: true });
    await fs.writeFile(path.join(project, "src", "main.ts"), "");
    await fs.mkdir(path.join(base, "elsewhere"));
    await fs.writeFile(path.join(base, "elsewhere", "private.txt"), "");
  });
  afterEach(() => fs.rm(base, { recursive: true, force: true }));

  it.each([
    ["src/main.ts", "src/main.ts"],
    ["./src/../src/main.ts", "src/main.ts"],
    ["src/new/deep/file.ts", "src/new/deep/file.ts"],
    ["", ""],
    [".", ""],
    ["src/..", ""],
  ])("turns %j into a path in the project", async (given, expected) => {
    expect(await resolveInProject(project, given)).toBe(path.join(project, expected));
  });

  it("accepts an absolute path that lies in the project", async () => {
    expect(await resolveInProject(project, path.join(project, "src", "main.ts"))).toBe(path.join(project, "src", "main.ts"));
  });

  it("refuses everything outside", async () => {
    // "project-copy" begins like the project's own folder.
    for (const outside of ["..", "../elsewhere/private.txt", "src/../../elsewhere", "/etc/hosts", path.join(base, "project-copy", "a.txt")]) {
      await expect(resolveInProject(project, outside), outside).rejects.toMatchObject({ code: ErrorCode.PATH_OUTSIDE_PROJECT });
    }
    await expect(resolveInProject(path.join(base, "no-project"), "a")).rejects.toMatchObject({ code: ErrorCode.PATH_OUTSIDE_PROJECT });
  });

  it.runIf(process.platform !== "win32")("does not follow links, wherever they lead", async () => {
    await fs.symlink(path.join(base, "elsewhere"), path.join(project, "folder"));
    await fs.symlink(path.join(base, "elsewhere", "private.txt"), path.join(project, "out.txt"));
    await fs.symlink(path.join(project, "src", "main.ts"), path.join(project, "in.ts"));
    await fs.symlink(path.join(project, "gone"), path.join(project, "broken"));
    for (const link of ["folder/private.txt", "folder/new.txt", "out.txt", "in.ts", "broken"]) {
      await expect(resolveInProject(project, link), link).rejects.toMatchObject({ code: ErrorCode.PATH_OUTSIDE_PROJECT });
    }
    // On request the last part may be a link, as long as it stays inside.
    expect(await resolveInProject(project, "in.ts", { allowSymlink: true })).toBe(path.join(project, "src", "main.ts"));
    for (const link of ["out.txt", "folder/private.txt"]) await expect(resolveInProject(project, link, { allowSymlink: true }), link).rejects.toThrow();
  });

  it("can insist on something below the project folder itself", async () => {
    for (const root of ["", ".", "src/.."]) {
      await expect(resolveInProject(project, root, { rejectRoot: true }), root).rejects.toMatchObject({ code: ErrorCode.PATH_OUTSIDE_PROJECT });
    }
  });

  it("refuses a null byte, which would end the path early for the system", async () => {
    await expect(resolveInProject(project, "src/main.ts\0.png")).rejects.toMatchObject({ code: ErrorCode.NULLBYTE_REJECTED });
    expect(() => assertInWorkspace(base + "\0", base)).toThrow(expect.objectContaining({ code: ErrorCode.NULLBYTE_REJECTED }));
  });

  it("knows what belongs to the workspace", () => {
    for (const inside of [base, project, path.join(base, "not", "there")]) expect(() => assertInWorkspace(inside, base), inside).not.toThrow();
    for (const outside of [path.dirname(base), base + "-copy", "/"]) {
      expect(() => assertInWorkspace(outside, base), outside).toThrow(expect.objectContaining({ code: ErrorCode.PATH_OUTSIDE_WORKSPACE }));
    }
  });
});
