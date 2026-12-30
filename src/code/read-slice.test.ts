import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ErrorCode } from "../types.js";
import { rangeHash } from "../util/hash.js";
import { readSlice } from "./read-slice.js";

describe("reading part of a file", () => {
  let base: string;
  let root: string;

  beforeEach(async () => {
    base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ferry-slice-")));
    root = path.join(base, "project");
    await fs.mkdir(root);
  });
  afterEach(() => fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const write = (name: string, text: string | Buffer) => fs.writeFile(path.join(root, name), text);

  it("numbers the lines and gives the digests that a patch checks", async () => {
    await write("a.txt", "line1\nline2\nline3\n");
    const slice = await readSlice(root, "a.txt", 1, 2);
    expect(slice).toMatchObject({ path: "a.txt", start: 1, end: 2, content: "1\tline1\n2\tline2", eol: "lf", totalLines: 4, truncated: false, nextOffset: null });
    expect(slice.rangeHash).toBe(rangeHash("line1\nline2"));
    expect(slice.fileHash).toBe(rangeHash("line1\nline2\nline3\n"));
    expect(slice).not.toHaveProperty("lineHashes");
    expect(await readSlice(root, "a.txt", 1, 2)).toEqual(slice);
  });

  it("reads the whole file when no lines are named, and nothing past its end", async () => {
    await write("a.txt", "one\ntwo");
    expect(await readSlice(root, "a.txt")).toMatchObject({ start: 1, end: 2, content: "1\tone\n2\ttwo" });
    expect(await readSlice(root, "a.txt", -5, 99)).toMatchObject({ start: 1, end: 2 });
    expect(await readSlice(root, "a.txt", 50, 60)).toMatchObject({ content: "", fileHash: rangeHash("one\ntwo") });
  });

  it("tells Windows line ends apart, with the same digests", async () => {
    await write("win.txt", "one\r\ntwo\r\n");
    expect(await readSlice(root, "win.txt")).toMatchObject({ eol: "crlf", content: "1\tone\n2\ttwo\n3\t", fileHash: rangeHash("one\ntwo\n") });
  });

  it("caps an implicit full-file read at 2000 lines and exposes a continuation offset", async () => {
    const lines = Array.from({ length: 2505 }, (_, index) => `line-${index + 1}`);
    await fs.writeFile(path.join(root, "many-lines.txt"), lines.join("\n"), "utf8");

    const result = await readSlice(root, "many-lines.txt");

    expect(result.start).toBe(1);
    expect(result.end).toBe(2000);
    expect(result.totalLines).toBe(2505);
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toBe("lines");
    expect(result.nextOffset).toBe(2000);
    expect(result.firstLineExceedsLimit).toBe(false);
    expect(result.rangeHash).toBe(rangeHash(lines.slice(0, 2000).join("\n")));
    expect(result).not.toHaveProperty("lineHashes");
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(50 * 1024);
  });

  it("caps returned content at 50KB without splitting a line", async () => {
    const lines = Array.from({ length: 100 }, (_, index) => `${index + 1}-${"x".repeat(1024)}`);
    await fs.writeFile(path.join(root, "many-bytes.txt"), lines.join("\n"), "utf8");

    const result = await readSlice(root, "many-bytes.txt");

    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toBe("bytes");
    expect(result.end).toBeGreaterThan(1);
    expect(result.end).toBeLessThan(100);
    expect(result.nextOffset).toBe(result.end);
    expect(result.outputBytes).toBe(Buffer.byteLength(result.content, "utf8"));
    expect(result.outputBytes).toBeLessThanOrEqual(50 * 1024);
    expect(result.content.split("\n").at(-1)).toBe(`${result.end}\t${lines[result.end - 1]}`);

    const continuation = await readSlice(root, "many-bytes.txt", result.end + 1);
    expect(continuation.start).toBe(result.end + 1);
    expect(continuation.content.startsWith(`${result.end + 1}\t`)).toBe(true);
  });

  it("returns no partial content when the first requested line alone exceeds 50KB", async () => {
    const oversized = "z".repeat(50 * 1024 + 1);
    await fs.writeFile(path.join(root, "oversized-line.txt"), `${oversized}\nsmall`, "utf8");

    const result = await readSlice(root, "oversized-line.txt");

    expect(result.start).toBe(1);
    expect(result.end).toBe(0);
    expect(result.content).toBe("");
    expect(result.rangeHash).toBe(rangeHash(""));
    expect(result).not.toHaveProperty("lineHashes");
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toBe("bytes");
    expect(result.firstLineExceedsLimit).toBe(true);
    expect(result.nextOffset).toBeNull();
  });

  it("reads regular files of the project only, up to 10 MB", async () => {
    await write("large.txt", Buffer.alloc(10 * 1024 * 1024 + 1, "a"));
    await fs.mkdir(path.join(root, "folder"));
    await fs.writeFile(path.join(base, "outside.txt"), "private");
    for (const [name, code] of [
      ["large.txt", ErrorCode.FILE_TOO_LARGE],
      ["folder", ErrorCode.NOT_A_FILE],
      ["../outside.txt", ErrorCode.PATH_OUTSIDE_PROJECT],
      [path.join(base, "outside.txt"), ErrorCode.PATH_OUTSIDE_PROJECT],
      ["a\0b", ErrorCode.NULLBYTE_REJECTED],
    ] as const) await expect(readSlice(root, name), name).rejects.toMatchObject({ code });
    expect((await readSlice(root, "../outside.txt", 1, 1, { unrestricted: true })).content).toBe("1\tprivate");
  });
});
