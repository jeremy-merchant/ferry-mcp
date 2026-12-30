import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { listCommands } from "../../exec/command-runner.js";
import { gitStatus } from "../../git/git.js";
import { createWorktree, removeWorktree } from "../../git/worktree.js";
import { redact } from "../../policy/secrets.js";
import { isTrustedOwnerRemote } from "../../policy/trusted-owner.js";
import { DomainError, ErrorCode, makeResult, type ProjectRegistryEntry, type ToolContext } from "../../types.js";
import { classifyExplicitProjectPath, type ExplicitProjectPathDecision } from "../../workspace/explicit-path.js";
import { requireProjectLease } from "../../workspace/lease-guard.js";
import { makeLease } from "../../workspace/project-select.js";
import { inspectProjectAtPath, MAX_SCAN_DEPTH } from "../../workspace/registry.js";
import { refreshProjects } from "../../workspace/startup-registry.js";
import {
  chatGptToolMeta, currentRegistry, guardSecretPath, loadSession, LOCAL_STATE_ANNOTATIONS, LOCAL_WRITE_ANNOTATIONS, managedWorktreeOwnerId,
  pathExists, READ_ONLY_ANNOTATIONS, resolveManagedWorktreeTarget, resolveOrThrow, saveSession,
} from "../tool-support.js";
import type { ToolHost } from "./tool-host.js";

/** Tools that find projects, choose the one to work on, and tell what is in it. */

const DEFAULT_LIST_LIMIT = 100;
const RULE_FILES = ["AGENTS.md", "CLAUDE.md"];
const RULE_SUMMARY_LENGTH = 2_000;

interface ProjectPath {
  requestedPath: string;
  realPath: string;
  decision: ExplicitProjectPathDecision;
  /** The registered project at this path, if there is one. */
  registered?: ProjectRegistryEntry;
}

/** Checks a folder a caller named by path. Only the owner's trusted connection may go outside the workspace. */
async function inspectProjectPath(ctx: ToolContext, given: string, entries: ProjectRegistryEntry[]): Promise<ProjectPath> {
  const requestedPath = path.resolve(given);
  const [realWorkspaceRoot, realPath] = await Promise.all([
    fs.realpath(ctx.workspaceRoot).catch(() => path.resolve(ctx.workspaceRoot)),
    fs.realpath(requestedPath).catch(() => {
      throw new DomainError(ErrorCode.PATH_OUTSIDE_WORKSPACE, "path does not exist", { path: given });
    }),
  ]);
  const decision = classifyExplicitProjectPath({
    workspaceRoot: path.resolve(ctx.workspaceRoot),
    realWorkspaceRoot,
    requestedPath,
    realPath,
    trustedOwner: isTrustedOwnerRemote(ctx.remote),
  });
  if (!decision.allowed) {
    throw new DomainError(ErrorCode.PATH_OUTSIDE_WORKSPACE, "path is outside workspace root", { path: given, reason: decision.reason });
  }
  const registered = entries.find((entry) => [requestedPath, path.resolve(realPath)].includes(path.resolve(entry.root)));
  return { requestedPath, realPath, decision, registered };
}

/** Describes a folder that is not registered. Only the owner's trusted connection may use one, by absolute path. */
async function inspectUnregistered(ctx: ToolContext, given: string, { realPath, decision }: ProjectPath): Promise<ProjectRegistryEntry> {
  if (!isTrustedOwnerRemote(ctx.remote) || !decision.requestedAbsolute) {
    throw new DomainError(ErrorCode.PROJECT_NOT_FOUND, "No project registered at path", { path: given });
  }
  const inspected = await inspectProjectAtPath(realPath, path.basename(realPath), { plainFolder: true });
  if (!inspected) throw new DomainError(ErrorCode.PROJECT_NOT_FOUND, "The path is not a folder", { path: given });
  return inspected;
}

async function saveRegistry(ctx: ToolContext, entries: ProjectRegistryEntry[]): Promise<void> {
  ctx.registry.splice(0, ctx.registry.length, ...entries);
  await ctx.store.saveProjects(entries);
}

/** The project that project_select means. Selecting an unregistered folder also registers it. */
async function projectToSelect(ctx: ToolContext, { projectId, path: given }: { projectId?: string; path?: string }): Promise<ProjectRegistryEntry> {
  if (projectId && given) throw new DomainError(ErrorCode.INVALID_INPUT, "project_select accepts either projectId or path, not both");
  if (projectId) return resolveOrThrow(ctx, { projectId });
  if (!given) throw new DomainError(ErrorCode.INVALID_INPUT, "project_select requires projectId or path");

  const entries = await currentRegistry(ctx);
  const location = await inspectProjectPath(ctx, given, entries);
  if (location.registered) return location.registered;
  const added = await inspectUnregistered(ctx, given, location);
  const others = entries.filter((entry) => path.resolve(entry.root) !== path.resolve(location.realPath) && entry.projectId !== added.projectId);
  await saveRegistry(ctx, [...others, added]);
  return added;
}

/** The instruction files a project keeps for AI tools. */
async function ruleFilesIn(root: string): Promise<string[]> {
  const present = await Promise.all(RULE_FILES.map((name) => pathExists(path.join(root, name))));
  return RULE_FILES.filter((_name, index) => present[index]);
}

export function registerWorkspaceTools({ ctx, registerTool, run }: ToolHost): void {
  registerTool(
    "workspace_list_projects",
    {
      title: "List workspace projects",
      description: "List the projects Ferry knows on this computer, optionally only those whose name, id or alias contains query.",
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: chatGptToolMeta("Listing workspace projects...", "Workspace projects listed"),
      inputSchema: {
        query: z.string().optional(),
        includeDirty: z.boolean().optional(),
        includeRecent: z.boolean().optional(),
        limit: z.number().int().positive().max(100).optional(),
      },
    },
    async (input) => run("workspace_list_projects", input, async () => {
      const query = input.query?.trim().toLowerCase();
      const matching = (await currentRegistry(ctx)).filter((entry) =>
        !query || [entry.projectId, entry.name, ...(entry.aliases ?? [])].some((name) => name.toLowerCase().includes(query)));
      const projects = matching.slice(0, input.limit ?? DEFAULT_LIST_LIMIT);
      return makeResult(
        { projects },
        `Found ${matching.length} project(s)${projects.length < matching.length ? `; showing ${projects.length}` : ""}.`,
      );
    }),
  );

  registerTool(
    "workspace_get_project",
    {
      title: "Get project metadata",
      description: "Describe one project, by projectId or by the path of its folder. Nothing is selected or registered.",
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: chatGptToolMeta("Loading project metadata...", "Project metadata loaded"),
      inputSchema: { projectId: z.string().optional(), path: z.string().optional() },
    },
    async (input) => run<Record<string, unknown>>("workspace_get_project", input, async () => {
      if (!input.path) {
        if (!input.projectId) throw new DomainError(ErrorCode.PROJECT_NOT_FOUND, "Must provide projectId or path");
        const project = await resolveOrThrow(ctx, { projectId: input.projectId });
        return makeResult({ project }, `Project: ${project.name}`);
      }
      const location = await inspectProjectPath(ctx, input.path, await currentRegistry(ctx));
      const { decision, registered } = location;
      const access = { accessMode: decision.accessMode, junctionResolvedOutsideWorkspace: decision.junctionResolvedOutsideWorkspace };
      if (registered) return makeResult({ project: registered, registered: true, ...access }, `Project: ${registered.name}`);
      const project = await inspectUnregistered(ctx, input.path, location);
      return makeResult(
        { project, registered: false, ...access, workspaceRootMismatch: !decision.realInsideWorkspace },
        `Explicit owner project: ${project.name}`,
      );
    }),
  );

  registerTool(
    "workspace_create_worktree",
    {
      title: "Create Git worktree",
      description: "Make a new branch of a project with a folder of its own, so that a task can work beside others. The folder becomes a project too. base is a commit or branch. Nothing that exists is overwritten.",
      annotations: LOCAL_WRITE_ANNOTATIONS,
      _meta: chatGptToolMeta("Creating worktree...", "Worktree created"),
      inputSchema: { projectId: z.string(), path: z.string().min(1), branch: z.string().min(1), base: z.string().min(1) },
    },
    async (input) => run("workspace_create_worktree", input, async () => {
      await requireProjectLease(ctx, input.projectId, "write");
      const source = await resolveOrThrow(ctx, { projectId: input.projectId });
      const root = await resolveManagedWorktreeTarget(ctx, input.path);
      const made = await createWorktree(ctx.stateDir, {
        ownerId: managedWorktreeOwnerId(ctx), sourceProjectId: source.projectId, sourceRoot: source.root, root, branch: input.branch, base: input.base,
      });
      const project = await inspectProjectAtPath(made.root, path.basename(made.root), { plainFolder: true });
      if (!project) throw new DomainError(ErrorCode.PROJECT_NOT_FOUND, "The new worktree is gone already");
      await saveRegistry(ctx, [...(await currentRegistry(ctx)).filter(({ root: known, projectId }) => known !== made.root && projectId !== project.projectId), project]);
      const { worktreeId, branch, base } = made;
      await ctx.ledger.append({ type: "worktree.created", projectId: source.projectId, worktreeId, path: made.root, branch });
      return makeResult({ worktreeId, worktreeProjectId: project.projectId, path: made.root, branch, base }, `Created worktree ${branch} at ${made.root}.`);
    }),
  );

  registerTool(
    "workspace_remove_worktree",
    {
      title: "Remove Git worktree",
      description: "Remove a worktree that workspace_create_worktree made. Refuses while it has work that is not committed. The branch stays, unless deleteBranchIfMerged is true and Git finds it merged.",
      annotations: LOCAL_WRITE_ANNOTATIONS,
      _meta: chatGptToolMeta("Removing worktree...", "Worktree removed"),
      inputSchema: { projectId: z.string(), worktreeId: z.string().min(1), deleteBranchIfMerged: z.boolean().optional() },
    },
    async (input) => run("workspace_remove_worktree", input, async () => {
      await requireProjectLease(ctx, input.projectId, "write");
      const source = await resolveOrThrow(ctx, { projectId: input.projectId });
      const { worktreeId, root, branch, branchDeleted, branchKept } = await removeWorktree(ctx.stateDir, {
        worktreeId: input.worktreeId, ownerId: managedWorktreeOwnerId(ctx), sourceProjectId: source.projectId, deleteBranchIfMerged: input.deleteBranchIfMerged,
      });
      await saveRegistry(ctx, (await currentRegistry(ctx)).filter((entry) => entry.root !== root));
      await ctx.ledger.append({ type: "worktree.removed", projectId: source.projectId, worktreeId, path: root, branch, branchDeleted });
      return makeResult({ worktreeId, path: root, branch, branchDeleted, ...(branchKept ? { branchKept } : {}) }, `Removed worktree ${branch}.`);
    }),
  );

  registerTool(
    "workspace_refresh_index",
    {
      title: "Refresh workspace index",
      description: `Look through the workspace folder for projects and update the list. depth says how many folder levels to search (0 to ${MAX_SCAN_DEPTH}).`,
      annotations: LOCAL_STATE_ANNOTATIONS,
      _meta: chatGptToolMeta("Refreshing workspace index...", "Workspace index refreshed"),
      inputSchema: { depth: z.number().int().min(0).max(MAX_SCAN_DEPTH).optional(), includeHidden: z.boolean().optional() },
    },
    async (input) => run("workspace_refresh_index", input, async () => {
      const found = await refreshProjects(ctx.store, ctx.workspaceRoot, input);
      ctx.registry.splice(0, ctx.registry.length, ...found);
      return makeResult({ count: found.length, projects: found.map(({ projectId, root }) => ({ projectId, root })) }, `Ferry knows ${found.length} project(s) now.`);
    }),
  );

  registerTool(
    "project_select",
    {
      title: "Select active project",
      description: "Select (and lease) the active project by id/name, or register and select one exact trusted-owner path, for subsequent tool calls.",
      annotations: LOCAL_STATE_ANNOTATIONS,
      _meta: chatGptToolMeta("Selecting active project...", "Active project selected"),
      inputSchema: {
        projectId: z.string().optional(),
        path: z.string().min(1).optional(),
        reason: z.string().optional(),
        preset: z.enum(["read-only", "tests-only", "full-write"]).optional(),
        confirmSwitch: z.boolean().optional(),
      },
    },
    async (input) => run("project_select", input, async () => {
      const entry = await projectToSelect(ctx, input);
      const { activeProjectId, lease: current } = await loadSession(ctx);
      const leavesWork = activeProjectId !== null && activeProjectId !== entry.projectId && current !== null && current.expiresAt > Date.now();
      // At this computer one session is shared. Each remote conversation has its own.
      if (leavesWork && !ctx.remote && input.confirmSwitch !== true) {
        throw new DomainError(
          ErrorCode.PENDING_WORK_IN_ACTIVE,
          `Project "${activeProjectId}" is still in use; pass confirmSwitch=true to switch to another one`,
          { activeProjectId, required: "confirmSwitch" },
        );
      }

      const preset = input.preset ?? "read-only";
      const lease = makeLease(entry, preset);
      await saveSession(ctx, { activeProjectId: entry.projectId, mode: "read", lease });
      if (ctx.remote) await ctx.store.addProjectLease(lease);

      const reason = input.reason?.trim() || "project selected";
      await ctx.ledger.append({ type: "project.selected", projectId: entry.projectId, reason, preset });
      const rules = await ruleFilesIn(entry.root);
      return makeResult(
        {
          lease: { projectId: lease.projectId, leaseId: lease.leaseId, preset: lease.preset, expiresAt: lease.expiresAt },
          instruction: `Active project is now "${entry.name}" (${rules.length > 0 ? `read ${rules.join(" and ")} with project_rules` : "it has no rules file"}). Scope confined to ${entry.root}.`,
        },
        `Selected project ${entry.projectId} with preset ${preset}.`,
      );
    }),
  );
}

export function registerProjectInfoTools({ ctx, registerTool, run }: ToolHost): void {
  registerTool(
    "project_status",
    {
      title: "Get project status",
      description: "Show a project's Git branch, changed and staged files, rule files, and the commands it defines.",
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: chatGptToolMeta("Checking project status...", "Project status loaded"),
      inputSchema: { projectId: z.string() },
    },
    async (input) => run("project_status", input, async () => {
      const entry = await resolveOrThrow(ctx, { projectId: input.projectId });
      const [git, ruleFiles, commands] = await Promise.all([gitStatus(entry.root), ruleFilesIn(entry.root), listCommands(entry.root)]);
      return makeResult(
        {
          ...git,
          packageHints: entry.packageHints ?? [],
          ruleFiles,
          knownCommands: commands.map((command) => command.commandId),
        },
        `Project ${entry.name}: branch=${git.branch || "n/a"}, ${git.dirtyFiles.length} dirty file(s).`,
      );
    }),
  );

  registerTool(
    "project_rules",
    {
      title: "Read project rules",
      description: `Read the instructions a project keeps for AI tools (${RULE_FILES.join(", ")}). Long files are cut and marked truncated; read the rest with file_read_slice.`,
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: chatGptToolMeta("Reading project rules...", "Project rules loaded"),
      inputSchema: { projectId: z.string() },
    },
    async (input) => run("project_rules", input, async () => {
      const entry = await resolveOrThrow(ctx, { projectId: input.projectId });
      const rules = await Promise.all((await ruleFilesIn(entry.root)).map(async (file) => {
        const absolute = path.join(entry.root, file);
        await guardSecretPath(ctx, absolute, "project_rules");
        const text = await fs.readFile(absolute, "utf8");
        return { file, summary: redact(text.slice(0, RULE_SUMMARY_LENGTH)), ...(text.length > RULE_SUMMARY_LENGTH ? { truncated: true } : {}) };
      }));
      return makeResult({ rules }, `Found ${rules.length} rule file(s) for ${entry.name}.`);
    }),
  );
}
