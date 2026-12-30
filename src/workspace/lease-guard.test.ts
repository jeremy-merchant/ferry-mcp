import { afterEach, describe, expect, it } from "vitest";
import type { ToolContext } from "../types.js";
import { requireProjectLease } from "./lease-guard.js";

const previousPolicy = process.env.FERRY_REMOTE_POLICY;

afterEach(() => {
  if (previousPolicy === undefined) delete process.env.FERRY_REMOTE_POLICY;
  else process.env.FERRY_REMOTE_POLICY = previousPolicy;
});

describe("trusted-owner lease bypass", () => {
  it("grants host operations without a persisted or session lease", async () => {
    process.env.FERRY_REMOTE_POLICY = "trusted-owner";
    const ctx = {
      remote: true,
      workspaceRoot: "/workspace",
      registry: [{ projectId: "demo", root: "/workspace/demo" }],
      store: {
        loadProjects: async () => [],
        saveProjects: async () => undefined,
        getSession: async () => null,
        setSession: async () => undefined,
        getProjectLeases: async () => [],
        addProjectLease: async () => undefined,
      },
    } as unknown as ToolContext;

    await expect(requireProjectLease(ctx, "demo", "write")).resolves.toMatchObject({
      projectId: "demo",
      projectRoot: "/workspace/demo",
      preset: "full-write",
    });
  });

  it("never reuses an unrelated active project lease for an exact project operation", async () => {
    delete process.env.FERRY_REMOTE_POLICY;
    const now = Date.now();
    const ctx = {
      remote: false,
      workspaceRoot: "/workspace",
      registry: [
        { projectId: "project-a", root: "/workspace/a" },
        { projectId: "project-b", root: "/workspace/b" },
      ],
      store: {
        loadProjects: async () => [],
        saveProjects: async () => undefined,
        getSession: async () => ({
          activeProjectId: "project-a",
          lease: {
            projectId: "project-a",
            projectRoot: "/workspace/a",
            leaseId: "lease-a",
            preset: "full-write",
            issuedAt: now,
            expiresAt: now + 60_000,
          },
        }),
        setSession: async () => undefined,
        getProjectLeases: async () => [],
        addProjectLease: async () => undefined,
      },
    } as unknown as ToolContext;

    await expect(requireProjectLease(ctx, "project-b", "write")).rejects.toMatchObject({
      code: "LEASE_REQUIRED",
    });
  });

  it("keeps what a chat was allowed to do when its app reconnects, until that ends", async () => {
    delete process.env.FERRY_REMOTE_POLICY;
    const now = Date.now();
    const earlier = { projectId: "demo", projectRoot: "/workspace/demo", leaseId: "earlier", preset: "tests-only", issuedAt: now, expiresAt: now + 60_000 };
    const reconnected = (remote: boolean) => ({
      remote, workspaceRoot: "/workspace", registry: [],
      store: { getSession: async () => ({ activeProjectId: null, lease: null }), getProjectLeases: async () => [earlier] },
    }) as unknown as ToolContext;
    await expect(requireProjectLease(reconnected(true), "demo", "verify")).resolves.toMatchObject({ leaseId: "earlier" });
    await expect(requireProjectLease(reconnected(true), "demo", "write")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    // Nobody reconnects to the program at this computer.
    await expect(requireProjectLease(reconnected(false), "demo", "verify")).rejects.toMatchObject({ code: "LEASE_REQUIRED" });
  });
});
