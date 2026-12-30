import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "../types.js";
import { makeLease, requireLease } from "./project-select.js";

const project = { projectId: "app", name: "App", root: "/work/app", aliases: [] };

describe("project leases", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("cover one project for half an hour", () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const lease = makeLease(project, "tests-only");
    expect(lease).toEqual({
      projectId: "app", projectRoot: "/work/app", preset: "tests-only", leaseId: expect.stringMatching(/^lease_/u),
      issuedAt: 1_000_000, expiresAt: 1_000_000 + 30 * 60_000,
    });
    expect(makeLease(project, "tests-only").leaseId).not.toBe(lease.leaseId);
  });

  it("are found in the session under both names", () => {
    const lease = makeLease(project, "read-only");
    expect(requireLease({ lease }, "app")).toBe(lease);
    expect(requireLease({ activeLease: lease }, "app")).toBe(lease);
  });

  it.each([
    ["no session", undefined],
    ["an empty session", {}],
    ["no lease", { lease: null }],
    ["another project's lease", { lease: { ...makeLease(project, "full-write"), projectId: "other" } }],
    ["an expired lease", { lease: { ...makeLease(project, "full-write"), expiresAt: Date.now() - 1 } }],
  ])("are required: %s is not enough", (_name, session) => {
    expect(() => requireLease(session, "app")).toThrow(expect.objectContaining({ code: ErrorCode.LEASE_REQUIRED }));
  });
});
