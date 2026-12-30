import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { hostPath } from "./host-path.js";
import { createFile } from "./patch.js";

describe("hostPath", () => {
  it("reads ~ as the home folder and everything else as before", () => {
    expect(hostPath("/work", "~/Documents/a.txt")).toBe(path.join(os.homedir(), "Documents", "a.txt"));
    expect(hostPath("/work", "~")).toBe(os.homedir());
    expect(hostPath("/work", "a/b.txt")).toBe(path.resolve("/work/a/b.txt"));
    expect(hostPath("/work", "~backup/a.txt")).toBe(path.resolve("/work/~backup/a.txt"));
    expect(hostPath("/work", path.resolve("/other/a.txt"))).toBe(path.resolve("/other/a.txt"));
  });

  it("makes a file in the real home folder instead of a folder named ~ in the project", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ferry-home-"));
    const name = path.basename(root) + ".txt";
    const inHome = path.join(os.homedir(), name);
    try {
      await createFile(root, "~/" + name, "hi", false, { unrestricted: true });
      expect(await fs.readFile(inHome, "utf8")).toBe("hi");
      expect(await fs.readdir(root)).toEqual([]);
    } finally {
      await fs.rm(inHome, { force: true });
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
