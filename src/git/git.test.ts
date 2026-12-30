import { execFile } from "node:child_process";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitDiffSummary, gitRepositoryStatus, gitStageAndCommit, gitStatus, parseNumstat } from "./git.js";

const execFileAsync = promisify(execFile);
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ferry-git-"));
});
afterEach(async () => {
await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const git = async (...args: string[]) => (await execFileAsync("git", args, { cwd: dir })).stdout.trim();

/** A repository on main with one commit that holds committed.txt. */
async function startRepository(): Promise<void> {
  await git("init", "-q", "-b", "main");
  for (const [name, value] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"]]) await git("config", name!, value!);
  await writeFile(join(dir, "committed.txt"), "first\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "first");
}

describe("reading git's change counts", () => {
  it("gives the path and the lines added and removed", () => {
    expect(parseNumstat("3\t1\tsrc/a.ts\n\n0\t12\tdocs/b c.md\n")).toEqual([
      { path: "src/a.ts", added: 3, removed: 1 },
      { path: "docs/b c.md", added: 0, removed: 12 },
    ]);
    expect(parseNumstat("")).toEqual([]);
  });

  it("counts nothing for a binary file", () => {
    expect(parseNumstat("-\t-\ticon.png\n")).toEqual([{ path: "icon.png", added: 0, removed: 0 }]);
  });

  it("gives a renamed file its new path", () => {
    const paths = parseNumstat("1\t1\tsrc/{old => new}/a.ts\n0\t0\tbefore.ts => after.ts\n").map((entry) => entry.path);
    expect(paths).toEqual(["src/new/a.ts", "after.ts"]);
  });
});

describe("a folder without git", () => {
  it("has no branch and no changes", async () => {
    expect(await gitStatus(dir)).toMatchObject({ dirtyFiles: [], staged: [] });
    expect(await gitRepositoryStatus(dir)).toMatchObject({ remotes: [], dirtyFiles: [], staged: [] });
    expect((await gitDiffSummary(dir)).files).toEqual([]);
  });
});

describe("a repository", () => {
  beforeEach(startRepository);

  it("tells staged changes from the others", async () => {
    expect(await gitStatus(dir)).toMatchObject({ branch: "main", dirtyFiles: [], staged: [] });
    await writeFile(join(dir, "committed.txt"), "changed\n");
    await writeFile(join(dir, "staged.txt"), "staged\n");
    await git("add", "staged.txt");
    await writeFile(join(dir, "untracked.txt"), "untracked\n");
    const status = await gitStatus(dir);
    expect(status.staged).toEqual(["staged.txt"]);
    expect([...status.dirtyFiles].sort()).toEqual(expect.arrayContaining(["committed.txt", "untracked.txt"]));
    expect(status.dirtyFiles).not.toContain("staged.txt");
  });

  it("sums up what changed", async () => {
    expect(await gitDiffSummary(dir)).toEqual({ files: [], summary: "No changes." });
    await writeFile(join(dir, "committed.txt"), "first\nsecond\nthird\n");
    const { files, summary } = await gitDiffSummary(dir);
    expect(files).toEqual([{ path: "committed.txt", added: 2, removed: 0 }]);
    expect(summary).toContain("committed.txt");
  });

  it("compares with the remote as last seen, without asking it", async () => {
    // Unreachable, so a fetch would fail.
    await git("remote", "add", "origin", "https://ferry.invalid/repo.git");
    await git("update-ref", "refs/remotes/origin/main", "HEAD");
    await git("config", "branch.main.remote", "origin");
    await git("config", "branch.main.merge", "refs/heads/main");
    await writeFile(join(dir, "second.txt"), "second\n");
    await git("add", ".");
    await git("commit", "-q", "-m", "second");
    const status = await gitRepositoryStatus(dir);
    expect(status).toMatchObject({ branch: "main", upstream: "origin/main", ahead: 1, behind: 0, syncState: "ahead" });
    expect(JSON.stringify(status.remotes)).toContain("ferry.invalid/repo.git");
  });

  it("commits the named files and nothing else, not even what was staged before", async () => {
    await writeFile(join(dir, "wanted.txt"), "wanted\n");
    await writeFile(join(dir, "other.txt"), "other\n");
    await git("add", "other.txt");
    expect((await gitStageAndCommit(dir, "one file", ["./wanted.txt"])).stagedFiles).toEqual(["wanted.txt"]);
    expect((await gitStatus(dir)).staged).toContain("other.txt");
  });

  it("commits a file that was moved", async () => {
    await writeFile(join(dir, "old.ts"), "export const same = true;\n");
    await gitStageAndCommit(dir, "add", ["old.ts"]);
    await rename(join(dir, "old.ts"), join(dir, "new.ts"));
    expect((await gitStageAndCommit(dir, "move", ["old.ts", "new.ts"])).stagedFiles).toEqual(["new.ts", "old.ts"]);
    expect((await gitStatus(dir)).dirtyFiles).not.toContain("new.ts");
  });
});
