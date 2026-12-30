import { randomUUID } from "node:crypto";
import { DomainError, ErrorCode, type Lease, type LeasePreset, type ProjectRegistryEntry } from "../types.js";

const LEASE_LIFETIME_MS = 30 * 60_000;

export function makeLease(entry: ProjectRegistryEntry, preset: LeasePreset): Lease {
  const issuedAt = Date.now();
  return {
    projectId: entry.projectId,
    leaseId: "lease_" + randomUUID(),
    projectRoot: entry.root,
    preset,
    issuedAt,
    expiresAt: issuedAt + LEASE_LIFETIME_MS,
  };
}

/** Returns the session's live lease for this project, or throws LEASE_REQUIRED. */
export function requireLease(session: unknown, projectId: string): Lease {
  const refuse = (reason: string, details: Record<string, unknown> = {}): never => {
    throw new DomainError(ErrorCode.LEASE_REQUIRED, reason, { projectId, ...details });
  };
  if (typeof session !== "object" || session === null) return refuse("No active session/lease");
  const { lease, activeLease } = session as { lease?: Lease; activeLease?: Lease };
  const current = lease ?? activeLease;
  if (!current) return refuse("No active lease for project");
  if (current.projectId !== projectId) {
    return refuse("Active lease is for a different project", { leaseProjectId: current.projectId });
  }
  if (current.expiresAt <= Date.now()) return refuse("Lease expired", { expiresAt: current.expiresAt });
  return current;
}
