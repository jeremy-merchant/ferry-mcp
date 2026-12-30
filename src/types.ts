import type { ResourceLink } from "@modelcontextprotocol/sdk/types.js";

/** Types and errors that every part of Ferry shares. */

/** A project folder that Ferry knows, as it is saved in projects.json. */
export interface ProjectRegistryEntry {
  /** Short name that tools use; unique among the known projects. */
  projectId: string;
  name: string;
  root: string;
  /** Other names that people use for it. */
  aliases: string[];
  branch?: string;
  /** Whether Git reported changes when the folder was last looked at. */
  dirty?: boolean;
  hasAgentsMd?: boolean;
  /** What the project is built with, for example "node". */
  packageHints?: string[];
  lastSeenAt?: string;
}

/** What a lease allows. src/workspace/lease-guard.ts says which capabilities each one covers. */
export type LeasePreset = "read-only" | "tests-only" | "full-write";

/** Permission to work in one project for a limited time. project_select grants it. */
export interface Lease {
  projectId: string;
  leaseId: string;
  projectRoot: string;
  preset: LeasePreset;
  /** Both in milliseconds since 1970. */
  issuedAt: number;
  expiresAt: number;
}

export interface Config {
  workspaceRoot: string;
  stateDir: string;
  /** The address clients use, when the server has one. */
  publicUrl?: string;
}

/** Which running Ferry this is, and which connection asks. */
export interface ToolRuntime {
  hostId: string;
  instanceId: string;
  sessionId: string;
  releaseId: string;
  startedAt: number;
}

/** Everything a tool needs to know about where it runs and who calls. */
export interface ToolContext {
  /** Folder that holds the owner's projects. */
  workspaceRoot: string;
  /** Folder for Ferry's own data. */
  stateDir: string;
  /** The known projects. Read them through currentRegistry, which loads them when needed. */
  registry: ProjectRegistryEntry[];
  /** The audit log. */
  ledger: { append(event: { type: string; [field: string]: unknown }): Promise<void> };
  store: {
    loadProjects(): Promise<ProjectRegistryEntry[]>;
    saveProjects(projects: ProjectRegistryEntry[]): Promise<void>;
    getSession(): Promise<unknown>;
    setSession(session: unknown): Promise<void>;
    /** Leases of remote callers, kept by project, so that they survive a reconnect. */
    getProjectLeases(projectId: string): Promise<Lease[]>;
    addProjectLease(lease: Lease): Promise<void>;
  };
  config: Config;
  /** Left out when tools run without a server, as in tests. */
  runtime?: ToolRuntime;
  /** Who asks, as the sign-in proved it. Never taken from what the caller says. */
  ownerId?: string;
  /** True for calls from outside this computer. Those are never trusted by default. */
  remote?: boolean;
}

/** Codes that a client can act on. The names are part of the answers, so they do not change. */
export enum ErrorCode {
  // Finding a project, and permission to work in it
  PROJECT_NOT_FOUND = "PROJECT_NOT_FOUND",
  PROJECT_NOT_SELECTED = "PROJECT_NOT_SELECTED",
  AMBIGUOUS_PROJECT = "AMBIGUOUS_PROJECT",
  PENDING_WORK_IN_ACTIVE = "PENDING_WORK_IN_ACTIVE",
  WORKSPACE_NOT_READY = "WORKSPACE_NOT_READY",
  LEASE_REQUIRED = "LEASE_REQUIRED",
  PERMISSION_DENIED = "PERMISSION_DENIED",
  APPROVAL_REQUIRED = "APPROVAL_REQUIRED",
  SECRET_BLOCKED = "SECRET_BLOCKED",
  // Input
  INVALID_INPUT = "INVALID_INPUT",
  NULLBYTE_REJECTED = "NULLBYTE_REJECTED",
  PATH_OUTSIDE_PROJECT = "PATH_OUTSIDE_PROJECT",
  PATH_OUTSIDE_WORKSPACE = "PATH_OUTSIDE_WORKSPACE",
  // Files and patches
  NOT_A_FILE = "NOT_A_FILE",
  FILE_EXISTS = "FILE_EXISTS",
  FILE_TOO_LARGE = "FILE_TOO_LARGE",
  HASH_MISMATCH = "HASH_MISMATCH",
  PATCH_TOO_LARGE = "PATCH_TOO_LARGE",
  CHANGE_NOT_FOUND = "CHANGE_NOT_FOUND",
  // Running programs
  COMMAND_NOT_ALLOWED = "COMMAND_NOT_ALLOWED",
  ARBITRARY_SHELL_DENIED = "ARBITRARY_SHELL_DENIED",
  TIMEOUT = "TIMEOUT",
  CANCELLED = "CANCELLED",
  /** Someone else is using it at this moment, or the same call is already running. */
  CONFLICT = "CONFLICT",
  /** Not possible here, for example on this system. Also stands for errors that nobody expected. */
  NOT_IMPLEMENTED = "NOT_IMPLEMENTED",
}

/** An error whose code and details may be shown to the client. */
export class DomainError extends Error {
  override readonly name = "DomainError";

  constructor(readonly code: ErrorCode, message: string = code, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" | "image/jpeg" }
  | ResourceLink;

/** What a tool returns. */
export interface ToolResult<T = Record<string, unknown>> {
  /** For programs. */
  structuredContent: T;
  /** For the model and the person. */
  content: ToolContent[];
  isError?: boolean;
  /** For the client only; the model does not see it. */
  _meta?: Record<string, unknown>;
}

export function makeResult<T extends Record<string, unknown>>(structured: T, text: string, isError = false): ToolResult<T> {
  return { structuredContent: structured, content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
}
