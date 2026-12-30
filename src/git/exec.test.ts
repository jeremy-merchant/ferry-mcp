import { describe, expect, it } from "vitest";

import {
  execGitWithRunner,
  isGitDubiousOwnershipError,
  normalizeGitSafeDirectory,
  type GitExecRunner,
} from "./exec.js";

describe("Git safe.directory fallback", () => {
  it("recognizes dubious ownership but not unrelated git failures", () => {
    expect(isGitDubiousOwnershipError({
      stderr: "fatal: detected dubious ownership in repository at 'D:/project/nalang'\nTo add an exception, call: git config --global --add safe.directory D:/project/nalang",
    })).toBe(true);
    expect(isGitDubiousOwnershipError({
      stderr: Buffer.from("fatal: detected dubious ownership in repository at 'D:/project/nalang'\nTo add an exception, call: git config --global --add safe.directory D:/project/nalang"),
    })).toBe(true);
    expect(isGitDubiousOwnershipError({ stderr: "fatal: bad revision 'HEAD'" })).toBe(false);
  });

  it("normalizes Windows safe.directory without mutating global config", () => {
    expect(normalizeGitSafeDirectory("d:\\project\\nalang", "win32")).toBe("D:/project/nalang");
    expect(normalizeGitSafeDirectory("C:/Code/_d_project/nalang", "win32")).toBe("C:/Code/_d_project/nalang");
  });

  it("retries exactly once with per-command safe.directory after dubious ownership", async () => {
    const calls: string[][] = [];
    const runner: GitExecRunner = async (_exe, args) => {
      calls.push(args);
      if (calls.length === 1) {
        throw {
          stderr: "fatal: detected dubious ownership in repository at 'D:/project/nalang'\nTo add an exception, call: git config --global --add safe.directory D:/project/nalang",
        };
      }
      return { stdout: "main\n", stderr: "" };
    };

    const result = await execGitWithRunner(
      "D:\\project\\nalang",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      runner,
      { platform: "win32", canonicalCwd: "D:\\project\\nalang" },
    );

    expect(result.stdout).toBe("main\n");
    expect(calls).toEqual([
      ["rev-parse", "--abbrev-ref", "HEAD"],
      ["-c", "safe.directory=D:/project/nalang", "rev-parse", "--abbrev-ref", "HEAD"],
    ]);
    expect(calls.flat()).not.toContain("--global");
  });

  it("does not retry unrelated Git failures", async () => {
    const calls: string[][] = [];
    const runner: GitExecRunner = async (_exe, args) => {
      calls.push(args);
      throw { stderr: "fatal: bad revision 'HEAD'" };
    };
    await expect(execGitWithRunner("/repo", ["show", "HEAD"], runner)).rejects.toMatchObject({
      stderr: "fatal: bad revision 'HEAD'",
    });
    expect(calls).toEqual([["show", "HEAD"]]);
  });

  it("rejects newline/null injection in safe.directory values", () => {
    expect(() => normalizeGitSafeDirectory("D:\\project\\bad\n-c core.fsmonitor=true", "win32")).toThrow(/Invalid Git safe\.directory path/u);
    expect(() => normalizeGitSafeDirectory("/tmp/bad\0path", "linux")).toThrow(/Invalid Git safe\.directory path/u);
  });
});
