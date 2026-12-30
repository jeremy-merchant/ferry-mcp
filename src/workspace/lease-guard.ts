import { isTrustedOwnerRemote } from "../policy/trusted-owner.js";
import { DomainError, ErrorCode, type Lease, type LeasePreset, type ToolContext } from "../types.js";
import { requireLease } from "./project-select.js";

export type LeaseCapability = "read" | "verify" | "write" | "remote";

const ALLOWED_CAPABILITIES: Record<LeasePreset, ReadonlySet<LeaseCapability>> = {
  "read-only": new Set(["read"]),
  "tests-only": new Set(["read", "verify"]),
  "full-write": new Set(["read", "verify", "write", "remote"]),
};

/** Returns the lease that lets this caller act on the project, or refuses. */
export async function requireProjectLease(
  ctx: ToolContext,
  projectId: string,
  capability: LeaseCapability = "read",
): Promise<Lease> {
  if (isTrustedOwnerRemote(ctx.remote)) {
    const projects = ctx.registry.length > 0 ? ctx.registry : await ctx.store.loadProjects();
    const projectRoot = projects.find((entry) => entry.projectId === projectId)?.root ?? ctx.workspaceRoot;
    return {
      projectId,
      projectRoot,
      leaseId: `trusted-owner:${projectId}:${capability}`,
      preset: "full-write",
      issuedAt: Date.now(),
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
  }
  const allows = (lease: Lease) => ALLOWED_CAPABILITIES[lease.preset].has(capability);
  let lease: Lease;
  try {
    lease = requireLease(await ctx.store.getSession(), projectId);
    if (allows(lease)) return lease;
  } catch (error) {
    // Chat apps open a new connection whenever they like, even between two calls of one chat. What the chat was
    // allowed before still counts until it expires.
    const earlier = ctx.remote ? await ctx.store.getProjectLeases(projectId) : [];
    const usable = earlier.find(allows) ?? earlier[0];
    if (!usable) throw error;
    if (allows(usable)) return usable;
    lease = usable;
  }
  throw new DomainError(ErrorCode.PERMISSION_DENIED, `Lease preset ${lease.preset} does not allow ${capability}`, {
    projectId,
    presets: [lease.preset],
    capability,
  });
}
