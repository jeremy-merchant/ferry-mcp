import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Lease } from "../types.js";
import { Store } from "./store.js";

describe("the saved projects and session", () => {
  let base: string;
  let stateDir: string;
  let store: Store;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), "ferry-store-"));
    stateDir = path.join(base, "state");
    store = new Store(stateDir);
  });
  afterEach(() => fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const project = (projectId: string) => ({ projectId, name: projectId, root: `/work/${projectId}`, aliases: ["short"], packageHints: ["node"], hasAgentsMd: true });

  it("starts empty", async () => {
    expect(await store.loadProjects()).toEqual([]);
    expect(await store.getSession()).toMatchObject({ activeProjectId: null, mode: "observe", lease: null });
  });

  it("gives back what was saved last, also to another process", async () => {
    await store.saveProjects([project("one"), project("two")]);
    await store.saveProjects([project("three")]);
    const lease: Lease = { projectId: "three", leaseId: "l", projectRoot: "/work/three", preset: "full-write", issuedAt: 1, expiresAt: 2 };
    await store.setSession({ activeProjectId: "three", mode: "read", lease, updatedAt: 5, unknown: true });

    const other = new Store(stateDir);
    expect(await other.loadProjects()).toEqual([project("three")]);
    const session = await other.getSession();
    expect(session).toMatchObject({ activeProjectId: "three", mode: "read", lease });
    expect(session.updatedAt).toBeGreaterThan(Date.now() - 60_000);
    expect(session).not.toHaveProperty("unknown");

    await store.setSession({});
    expect(await other.getSession()).toMatchObject({ activeProjectId: null, lease: null });
  });

  it("is for the owner only, and leaves no drafts behind", async () => {
    await store.saveProjects([project("one")]);
    await store.setSession({});
    expect((await fs.readdir(stateDir)).sort()).toEqual(["projects.json", "sessions.json"]);
    if (process.platform === "win32") return;
    expect((await fs.stat(stateDir)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(path.join(stateDir, "projects.json"))).mode & 0o777).toBe(0o600);
  });

  it.each(["{", "[]", '{"version":1,"updatedAt":1,"projects":[{"projectId":"no root"}]}'])("does not pass over a damaged file: %s", async (content) => {
    await fs.mkdir(stateDir);
    await fs.writeFile(path.join(stateDir, "projects.json"), content);
    await expect(store.loadProjects()).rejects.toThrow(/projects\.json/u);
    expect(await fs.readFile(path.join(stateDir, "projects.json"), "utf8")).toBe(content);
  });

  it("retains concurrent remote leases per project and prunes expired leases", async () => {
    const now = Date.now();
    const leases: Lease[] = [
      { projectId: "alpha", leaseId: "write", projectRoot: "/alpha", preset: "full-write", issuedAt: now, expiresAt: now + 60_000 },
      { projectId: "alpha", leaseId: "tests", projectRoot: "/alpha", preset: "tests-only", issuedAt: now + 1, expiresAt: now + 60_000 },
      { projectId: "beta", leaseId: "beta", projectRoot: "/beta", preset: "read-only", issuedAt: now + 2, expiresAt: now + 60_000 },
      { projectId: "alpha", leaseId: "expired", projectRoot: "/alpha", preset: "full-write", issuedAt: 1, expiresAt: 2 },
    ];
    await Promise.all(leases.map((lease) => store.addProjectLease(lease)));

    await expect(store.getProjectLeases("alpha")).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ leaseId: "write" }),
        expect.objectContaining({ leaseId: "tests" }),
      ]),
    );
    expect((await store.getProjectLeases("alpha")).map((lease) => lease.leaseId)).not.toContain("expired");
    await expect(store.getProjectLeases("beta")).resolves.toEqual([
      expect.objectContaining({ leaseId: "beta" }),
    ]);
  });
});
