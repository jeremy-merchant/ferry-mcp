import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { temporaryWorkspace, type Workspace } from "../testing/fixtures.js";
import { ErrorCode } from "../types.js";
import { rangeHash } from "../util/hash.js";
import { applyPatch, createFile } from "./patch.js";
import { readSlice } from "./read-slice.js";

let workspace: Workspace;
let root: string;

beforeEach(async () => {
  workspace = await temporaryWorkspace();
  root = workspace.projectRoot;
});
afterEach(() => workspace.remove());

const write = (name: string, text: string) => fs.writeFile(path.join(root, name), text);
const read = (name: string) => fs.readFile(path.join(root, name), "utf8");
const envelope = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
/** Everything inside the workspace, to show that a refused edit left nothing behind. */
const files = async () => (await fs.readdir(path.dirname(root), { recursive: true })).sort();

describe("applying a patch", () => {
  it("adds, changes and deletes files in one go", async () => {
    await write("kept.txt", "one\ntwo\nthree\n");
    await write("gone.txt", "bye\n");
    const { applied } = await applyPatch(root, envelope(
      "*** Add File: docs/new.txt", "+hello", "+world",
      "*** Update File: kept.txt", "@@", " one", "-two", "+TWO", "+two and a half", " three",
      "*** Delete File: gone.txt",
    ));
    expect(applied).toEqual([
      { path: "docs/new.txt", action: "add", added: 2, removed: 0 },
      { path: "kept.txt", action: "update", added: 2, removed: 1 },
      { path: "gone.txt", action: "delete", added: 0, removed: 0 },
    ]);
    expect(await read("docs/new.txt")).toBe("hello\nworld\n");
    expect(await read("kept.txt")).toBe("one\nTWO\ntwo and a half\nthree\n");
    await expect(read("gone.txt")).rejects.toMatchObject({ code: "ENOENT" });
  });

it("reports the first unmatched hunk index and bounded anchor without applying earlier hunks", async () => {
const original = "a\nb\nc\nd\ne\n";
    await write("existing.txt", original);
    const patch = envelope(
      "*** Update File: existing.txt",
      "@@",
" a",
"-b",
"+b2",
"@@",
" missing-anchor",
"-never-there",
"+replacement",
    );
    await expect(applyPatch(root, patch)).rejects.toMatchObject({
  code: ErrorCode.HASH_MISMATCH,
  details: {
    reason: "hunk_context_mismatch",
    path: "existing.txt",
    hunkIndex: 1,
    searchStartLine: 3,
    searchLineCount: 2,
    anchorPreview: ["missing-anchor", "never-there"],
  },
});
expect(await fs.readFile(path.join(root, "existing.txt"), "utf8")).toBe(original);
});

  it("writes nothing when a later section does not fit", async () => {
    await write("a.txt", "a\n");
    const before = await files();
    const patch = envelope("*** Add File: new.txt", "+new", "*** Update File: a.txt", "@@", "-not there", "+x");
    await expect(applyPatch(root, patch)).rejects.toMatchObject({ code: ErrorCode.HASH_MISMATCH, details: { effectMayExist: false } });
    expect(await files()).toEqual(before);
    expect(await read("a.txt")).toBe("a\n");
  });

  it("applies only to the content the caller last saw", async () => {
    await write("a.txt", "now\n");
    const patch = envelope("*** Update File: a.txt", "@@", "-now", "+later");
    await expect(applyPatch(root, patch, { "a.txt": rangeHash("then\n") })).rejects.toMatchObject({
      code: ErrorCode.HASH_MISMATCH,
      details: { path: "a.txt", expected: rangeHash("then\n"), actual: rangeHash("now\n") },
    });
    expect(await read("a.txt")).toBe("now\n");
    await applyPatch(root, patch, { "a.txt": rangeHash("now\n") });
    expect(await read("a.txt")).toBe("later\n");
  });

it("accepts the fileHash returned by a narrow readSlice as an update precondition", async () => {
  const original = "a\nb\nc\nd\n";
    await write("existing.txt", original);
const narrow = await readSlice(root, "existing.txt", 2, 3);
    const patch = envelope(
      "*** Update File: existing.txt",
      "@@",
" b",
"-c",
"+c2",
    );

const result = await applyPatch(root, patch, { "existing.txt": narrow.fileHash });
    expect(result.applied).toHaveLength(1);
  expect(await fs.readFile(path.join(root, "existing.txt"), "utf8")).toBe("a\nb\nc2\nd\n");
});

  it("stays inside the project", async () => {
    const before = await files();
    for (const target of ["../outside.txt", "docs/../../outside.txt", path.join(path.dirname(root), "outside.txt")]) {
      await expect(applyPatch(root, envelope("*** Add File: " + target, "+x"))).rejects.toMatchObject({ code: ErrorCode.PATH_OUTSIDE_PROJECT });
    }
    for (const target of [".", "docs/.."]) {
      await expect(applyPatch(root, envelope("*** Add File: " + target, "+x"))).rejects.toThrow();
    }
    expect(await files()).toEqual(before);
  });

  it("refuses text that is not a patch", async () => {
    await expect(applyPatch(root, envelope("*** Add File: a.txt", "+a\0b"))).rejects.toMatchObject({ code: ErrorCode.NULLBYTE_REJECTED });
    await expect(applyPatch(root, "+just a line")).rejects.toMatchObject({ details: { reason: "malformed_envelope" } });
  });
});

describe("creating a file", () => {
  it("counts bytes, not characters", async () => {
    expect(await createFile(root, "docs/hello.txt", "안녕\n")).toMatchObject({ path: "docs/hello.txt", bytes: 7 });
    expect(await read("docs/hello.txt")).toBe("안녕\n");
  });

  it("replaces a file only when asked", async () => {
    await write("a.txt", "old");
    await expect(createFile(root, "a.txt", "new")).rejects.toMatchObject({ code: ErrorCode.FILE_EXISTS });
    expect(await read("a.txt")).toBe("old");
    await createFile(root, "a.txt", "new", true);
    expect(await read("a.txt")).toBe("new");
  });

  it("stays inside the project, also when it may replace files", async () => {
    const before = await files();
    await expect(createFile(root, "../outside.txt", "x")).rejects.toMatchObject({ code: ErrorCode.PATH_OUTSIDE_PROJECT });
    for (const target of [".", "", "docs/.."]) await expect(createFile(root, target, "x", true)).rejects.toThrow();
    expect(await files()).toEqual(before);
  });
});
