import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { DomainError, ErrorCode, type Lease, type ProjectRegistryEntry } from "../types.js";

const PROJECTS_FILE = "projects.json";
const SESSION_FILE = "sessions.json";
const PROJECT_LEASES_FILE = "remote-project-leases.json";
const MAX_PROJECT_LEASES = 256;

const ProjectSchema = z.object({
  projectId: z.string(),
  name: z.string(),
  root: z.string(),
  aliases: z.array(z.string()),
  branch: z.string().optional(),
  dirty: z.boolean().optional(),
  hasAgentsMd: z.boolean().optional(),
  packageHints: z.array(z.string()).optional(),
  lastSeenAt: z.string().optional(),
}) satisfies z.ZodType<ProjectRegistryEntry>;

const LeaseSchema = z.object({
  projectId: z.string(),
  leaseId: z.string(),
  projectRoot: z.string(),
  preset: z.enum(["read-only", "tests-only", "full-write"]),
  issuedAt: z.number(),
  expiresAt: z.number(),
}) satisfies z.ZodType<Lease>;

const stamped = { version: z.number(), updatedAt: z.number() };

const ProjectsFileSchema = z.object({ ...stamped, projects: z.array(ProjectSchema) });

const SessionSchema = z.object({
  ...stamped,
  activeProjectId: z.string().nullable(),
  mode: z.enum(["observe", "read", "edit", "verify", "danger"]),
  lease: LeaseSchema.nullable(),
});

const ProjectLeasesFileSchema = z.object({ ...stamped, leases: z.array(LeaseSchema) });

export type SessionDocument = z.infer<typeof SessionSchema>;

function newSession(): SessionDocument {
  return { version: 1, updatedAt: Date.now(), activeProjectId: null, mode: "observe", lease: null };
}

/** The local runtime's small JSON documents, readable by the owner only. */
export class Store {
  private projectLeaseWriteTail: Promise<void> = Promise.resolve();

  constructor(private readonly stateDir: string) {}

  async loadProjects(): Promise<ProjectRegistryEntry[]> {
    return (await this.load(PROJECTS_FILE, ProjectsFileSchema))?.projects ?? [];
  }

  async saveProjects(projects: ProjectRegistryEntry[]): Promise<void> {
    await this.save(PROJECTS_FILE, ProjectsFileSchema.parse({ version: 1, updatedAt: Date.now(), projects }));
  }

  async getSession(): Promise<SessionDocument> {
    return (await this.load(SESSION_FILE, SessionSchema)) ?? newSession();
  }

  /** Replaces the session: fields left out return to their defaults. */
  async setSession(session: unknown): Promise<void> {
    const given = typeof session === "object" ? session : {};
    await this.save(SESSION_FILE, SessionSchema.parse({ ...newSession(), ...given, updatedAt: Date.now() }));
  }

  /** Return every unexpired owner-authorized lease for one project. Multiple
   * leases are retained because concurrent chats may intentionally use
   * different capability presets for the same project. */
  async getProjectLeases(projectId: string): Promise<Lease[]> {
    const saved = await this.load(PROJECT_LEASES_FILE, ProjectLeasesFileSchema);
    const now = Date.now();
    return (saved?.leases ?? []).filter((lease) => lease.projectId === projectId && lease.expiresAt >= now);
  }

  /** Add one remote lease without replacing leases held by other chats or
   * projects. Writes are serialized so simultaneous project_select calls
   * cannot lose each other's entries. */
  async addProjectLease(lease: Lease): Promise<void> {
    const added = LeaseSchema.parse(lease);
    const write = this.projectLeaseWriteTail.then(async () => {
      const saved = await this.load(PROJECT_LEASES_FILE, ProjectLeasesFileSchema);
      const now = Date.now();
      const others = (saved?.leases ?? []).filter((item) => item.leaseId !== added.leaseId && item.expiresAt >= now);
      const leases = [added, ...others].slice(0, MAX_PROJECT_LEASES);
      await this.save(PROJECT_LEASES_FILE, { version: 1, updatedAt: now, leases });
    });
    this.projectLeaseWriteTail = write.catch(() => undefined);
    await write;
  }

  /** Undefined when the file was never written; damaged files are an error, not a reset. */
  private async load<T>(name: string, schema: z.ZodType<T>): Promise<T | undefined> {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(path.join(this.stateDir, name), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new DomainError(ErrorCode.NOT_IMPLEMENTED, "Store: failed to read/parse " + name + ": " + (error as Error).message);
    }
    const checked = schema.safeParse(raw);
    if (checked.success) return checked.data;
    throw new DomainError(ErrorCode.NOT_IMPLEMENTED, "Store: " + name + " failed validation: " + checked.error.message);
  }

  private async save(name: string, document: unknown): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await chmod(this.stateDir, 0o700);
    const target = path.join(this.stateDir, name);
    const draft = target + "." + randomUUID() + ".tmp";
    try {
      await writeFile(draft, JSON.stringify(document, null, 2), { mode: 0o600 });
      await rename(draft, target);
    } catch (error) {
      await rm(draft, { force: true });
      throw error;
    }
  }
}
