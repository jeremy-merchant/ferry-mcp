import { z } from "zod";
import { hostPath } from "../../code/host-path.js";
import { applyPatch, createFile, type FileChange } from "../../code/patch.js";
import { readSlice } from "../../code/read-slice.js";
import { listCommands } from "../../exec/command-runner.js";
import { acceptedOperationKinds } from "../../exec/operation-jobs.js";
import { resolveInProject } from "../../policy/paths.js";
import { redact } from "../../policy/secrets.js";
import { isTrustedOwnerRemote } from "../../policy/trusted-owner.js";
import { saveChange } from "../../state/undo.js";
import { DomainError, ErrorCode, makeResult, type ProjectRegistryEntry } from "../../types.js";
import { requireProjectLease } from "../../workspace/lease-guard.js";
import { capFileReadSlicesPayload } from "../payload-reducers.js";
import { chatGptToolMeta, guardSecretPath, LOCAL_WRITE_ANNOTATIONS, READ_ONLY_ANNOTATIONS, resolveOrThrow } from "../tool-support.js";
import type { ToolHost } from "./tool-host.js";

/** Tools that read and change a project's files. Every change can be undone with change_undo. */

export function registerFileTools({ ctx, registerTool, run }: ToolHost): void {
  /** The owner's trusted connection may use files outside the project, and files that hold secrets. */
  const editOptions = () => ({ unrestricted: isTrustedOwnerRemote(ctx.remote) });

  async function projectToChange(projectId: string): Promise<ProjectRegistryEntry> {
    const entry = await resolveOrThrow(ctx, { projectId });
    await requireProjectLease(ctx, projectId, "write");
    return entry;
  }

  /** Keeps what the files held before, and logs the change. */
  async function recordChange(entry: ProjectRegistryEntry, reason: string, changes: readonly FileChange[], logged: Record<string, unknown>): Promise<string> {
    const changeId = await saveChange(ctx.stateDir, entry.root, reason, changes);
    await ctx.ledger.append({ type: "file.changed", projectId: entry.projectId, changeId, ...logged });
    return changeId;
  }

  registerTool(
    "file_read_slice",
    {
      title: "Read file slice",
      description: "Read line-range slice with returned-range SHA-256 and full-file precondition hash. Capped at 2000 lines/50KB; truncated exposes nextOffset.",
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: chatGptToolMeta("Reading file slice...", "File slice loaded"),
      inputSchema: {
        projectId: z.string(),
        path: z.string(),
        start: z.number().int().min(1).optional(),
        end: z.number().int().optional(),
        offset: z.number().int().optional(),
      },
    },
    async (input) => run("file_read_slice", input, async () => {
      const entry = await resolveOrThrow(ctx, { projectId: input.projectId });
      const unrestricted = isTrustedOwnerRemote(ctx.remote);
      const absolute = unrestricted ? hostPath(entry.root, input.path) : await resolveInProject(entry.root, input.path, { allowSymlink: false });
      await guardSecretPath(ctx, absolute, "file_read_slice");
      // offset counts the lines to skip, as an earlier answer returned it in nextOffset.
      const start = input.start ?? (input.offset === undefined ? undefined : Math.max(0, input.offset) + 1);
      const slice = await readSlice(entry.root, input.path, start, input.end, { unrestricted }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") throw new DomainError(ErrorCode.NOT_A_FILE, `File does not exist: ${input.path}`, { path: input.path });
        throw error;
      });
      const more = slice.firstLineExceedsLimit
        ? ` Line ${slice.start} alone exceeds the ${Math.round(slice.maxBytes / 1024)}KB read limit; use a bounded byte-level shell read if inspection is required.`
        : slice.truncated && slice.nextOffset !== null
          ? ` Truncated by ${slice.truncatedBy} limit; use offset=${slice.nextOffset} to continue.`
          : "";
      const range = slice.end < slice.start ? `no lines (the file has ${slice.totalLines})` : `lines ${slice.start}-${slice.end} of ${slice.totalLines}`;
      return makeResult(
        { ...slice, content: unrestricted ? slice.content : redact(slice.content) },
        `Read ${input.path} ${range}.${more}`,
      );
    }),
  );

  registerTool(
    "file_read_slices",
    {
      title: "Read multiple file slices",
      description: "Read project file slices concurrently, preserving order and per-item errors. Each capped at 2000 lines/50KB with nextOffset when truncated.",
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: chatGptToolMeta("Reading file slices...", "File slices loaded"),
      inputSchema: {
        projectId: z.string(),
        slices: z.array(z.object({
          path: z.string(),
          start: z.number().int().min(1).optional(),
          end: z.number().int().optional(),
        })).min(1).max(16),
      },
    },
    async (input) => {
      return run("file_read_slices", input, async () => {
        const entry = await resolveOrThrow(ctx, { projectId: input.projectId });
        const unrestricted = isTrustedOwnerRemote(ctx.remote);
        const results = new Array<Record<string, unknown>>(input.slices.length);
        let next = 0;
        const workers = Array.from({ length: Math.min(4, input.slices.length) }, async () => {
          while (next < input.slices.length) {
            const index = next++;
            const request = input.slices[index]!;
            try {
              const abs = unrestricted
                ? hostPath(entry.root, request.path)
                : await resolveInProject(entry.root, request.path, { allowSymlink: false });
              await guardSecretPath(ctx, abs, "file_read_slices");
              const slice = await readSlice(entry.root, request.path, request.start, request.end, { unrestricted });
              results[index] = {
                ...slice,
                path: request.path,
                ok: true,
                content: unrestricted ? slice.content : redact(slice.content),
              };
            } catch (error) {
              const failure = error instanceof DomainError
                ? { code: error.code, error: redact(error.message) }
                : (error as NodeJS.ErrnoException).code === "ENOENT"
                  ? { code: ErrorCode.NOT_A_FILE, error: "File does not exist" }
                  : { code: ErrorCode.NOT_IMPLEMENTED, error: redact(error instanceof Error ? error.message : String(error)) };
              results[index] = { path: request.path, ok: false, ...failure };
            }
          }
        });
        await Promise.all(workers);
        const payload = capFileReadSlicesPayload({ slices: results });
        return makeResult(
          payload,
          `Read ${results.filter((result) => result.ok === true).length}/${results.length} file slices.`,
        );
      });
    },
  );

  registerTool(
    "file_apply_patch",
    {
      title: "Apply file patch",
      description: "Apply coherent multi-file patch envelope (add/update/delete/move) with per-path hash preconditions and transactional rollback. One call per coherent change. The answer has a changeId for change_undo.",
      annotations: LOCAL_WRITE_ANNOTATIONS,
      _meta: chatGptToolMeta("Applying file patch...", "File patch applied"),
      inputSchema: {
        projectId: z.string(),
        patch: z.string().describe("*** Begin Patch, then one part for each file, then *** End Patch. The parts are *** Add File: path with +lines, *** Delete File: path, and *** Update File: path (optionally followed by *** Move to: path) with hunks. A hunk is @@, then lines that start with a space (kept), - (removed) or + (added). Give enough kept lines to make the place clear."),
        preconditionHashes: z.record(z.string(), z.string()).optional().describe("Path to the fileHash that you read. If a file has changed since, nothing is changed."),
      },
    },
    async (input) => run("file_apply_patch", input, async () => {
      const entry = await projectToChange(input.projectId);
      const { applied, changes } = await applyPatch(entry.root, input.patch, input.preconditionHashes, editOptions());
      const changeId = await recordChange(entry, "patch", changes, { applied });
      return makeResult(
        {
          applied: applied.map(({ added, removed, ...change }) => ({ ...change, "+lines": added, "-lines": removed })),
          changeId,
        },
        `Applied patch: ${applied.length} file operation(s).`,
      );
    }),
  );

  registerTool(
    "file_create",
    {
      title: "Create project file",
      description: "Create one new project file (fails if exists unless overwrite=true). For multiple adds or mixed edits, prefer one file_apply_patch call.",
      annotations: LOCAL_WRITE_ANNOTATIONS,
      _meta: chatGptToolMeta("Creating project file...", "Project file created"),
      inputSchema: { projectId: z.string(), path: z.string(), content: z.string(), overwrite: z.boolean().optional() },
    },
    async (input) => run("file_create", input, async () => {
      const entry = await projectToChange(input.projectId);
      const { changes, ...created } = await createFile(entry.root, input.path, input.content, input.overwrite, editOptions());
      const changeId = await recordChange(entry, "create", changes, { created: created.path });
      return makeResult({ ...created, changeId }, `Created ${created.path} (${created.bytes} bytes).`);
    }),
  );
}

export function registerCommandListTool({ ctx, registerTool, run }: ToolHost): void {
  registerTool(
    "command_list",
    {
      title: "List project commands",
      description: "List the commands a project defines (package.json scripts, Makefile targets and the like) with their ids for command_run, and how risky each one is.",
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: chatGptToolMeta("Listing project commands...", "Project commands listed"),
      inputSchema: { projectId: z.string() },
    },
    async (input) => run("command_list", input, async () => {
      const entry = await resolveOrThrow(ctx, { projectId: input.projectId });
      const commands = (await listCommands(entry.root)).map((command) => ({ ...command, durableKinds: acceptedOperationKinds(command) }));
      return makeResult({ commands }, `Found ${commands.length} allowlisted command(s).`);
    }),
  );
}
