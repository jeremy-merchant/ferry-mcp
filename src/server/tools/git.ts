import { z } from "zod";
import { gitDiffSummary, gitPush, gitRepositoryStatus, gitStageAndCommit, gitWorkingDiff } from "../../git/git.js";
import { resolveInProject } from "../../policy/paths.js";
import { redact } from "../../policy/secrets.js";
import { isTrustedOwnerRemote } from "../../policy/trusted-owner.js";
import { listChanges, undoChange } from "../../state/undo.js";
import { makeResult } from "../../types.js";
import { requireProjectLease } from "../../workspace/lease-guard.js";
import { boundedLineView } from "../line-view.js";
import { chatGptToolMeta, COMMAND_RUN_ANNOTATIONS, guardSecretPath, LOCAL_WRITE_ANNOTATIONS, READ_ONLY_ANNOTATIONS, resolveOrThrow } from "../tool-support.js";
import type { ToolHost } from "./tool-host.js";

/** Tools for a project's Git repository, and for undoing what Ferry changed in its files. */

const projectOnly = { projectId: z.string() };
/** Where to go on in a long diff, as the previous answer returned it. */
const position = {
  offset: z.number().int().min(0).optional(),
  byteOffset: z.number().int().min(0).optional(),
};

export function registerGitTools({ ctx, registerTool, run }: ToolHost): void {
  registerTool(
    "repo_status",
    {
      title: "Inspect repository status",
      description: "Show the Git status of the working tree: branch, changed and staged files, remotes, and how far the branch is ahead of or behind its upstream. Only reads local data; it never fetches or changes anything.",
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: chatGptToolMeta("Inspecting repository status...", "Repository status loaded"),
      inputSchema: projectOnly,
    },
    async (input) => run("repo_status", input, async () => {
      const entry = await resolveOrThrow(ctx, input);
      const status = await gitRepositoryStatus(entry.root);
      return makeResult(
        { ...status },
        `Repository ${status.branch || "n/a"}: ${status.dirtyFiles.length} dirty, ${status.staged.length} staged, upstream=${status.upstream ?? "none"}, ${status.syncState}.`,
      );
    }),
  );

  registerTool(
    "repo_diff_summary",
    {
      title: "Summarize repository diff",
      description: "Count added and removed lines per changed file. New files that Git does not track yet are not included; repo_status lists them.",
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: chatGptToolMeta("Summarizing repository diff...", "Repository diff summarized"),
      inputSchema: projectOnly,
    },
    async (input) => run("repo_diff_summary", input, async () => {
      const entry = await resolveOrThrow(ctx, input);
      const { files, summary } = await gitDiffSummary(entry.root);
      return makeResult({ files: files.map(({ path, added, removed }) => ({ path, "+": added, "-": removed })), summary }, summary);
    }),
  );

  registerTool(
    "git_commit",
    {
      title: "Commit project changes",
      description:
        "Stage and commit project changes with a message after inspecting repo_status/repo_diff_summary. A separate user confirmation is not required for a verified atomic work unit; stage only reviewed task-owned paths and never include unrelated dirty files. git_push remains separate and requires explicit user intent.",
      annotations: LOCAL_WRITE_ANNOTATIONS,
      _meta: chatGptToolMeta("Committing project changes...", "Project changes committed"),
      inputSchema: { projectId: z.string(), message: z.string(), paths: z.array(z.string()).optional() },
    },
    async (input) => run("git_commit", input, async () => {
      const entry = await resolveOrThrow(ctx, { projectId: input.projectId });
      await requireProjectLease(ctx, input.projectId, "write");
      const unrestricted = isTrustedOwnerRemote(ctx.remote);
      if (!unrestricted) for (const file of input.paths ?? []) await guardSecretPath(ctx, await resolveInProject(entry.root, file), "git_commit");
      const { commit, branch, stagedFiles, stdout, stderr } = await gitStageAndCommit(entry.root, input.message, input.paths, { unrestricted });
      await ctx.ledger.append({ type: "git.commit.completed", projectId: entry.projectId, commit, branch, stagedFiles });
      return makeResult(
        { commit, branch, stagedFiles, stdoutSummary: redact(stdout), stderrSummary: redact(stderr) },
        `Committed ${commit} on ${branch || "a detached HEAD"}.`,
      );
    }),
  );

  registerTool(
    "git_push",
    {
      title: "Push project branch",
      description: "Push a branch to its remote (the current branch and origin by default). Never forces.",
      annotations: COMMAND_RUN_ANNOTATIONS,
      _meta: chatGptToolMeta("Pushing project branch...", "Project branch pushed"),
      inputSchema: { projectId: z.string(), remote: z.string().optional(), branch: z.string().optional() },
    },
    async (input) => run("git_push", input, async () => {
      const entry = await resolveOrThrow(ctx, { projectId: input.projectId });
      await requireProjectLease(ctx, input.projectId, "remote");
      const { remote, branch, stdout, stderr } = await gitPush(entry.root, input.remote, input.branch);
      await ctx.ledger.append({ type: "git.push.completed", projectId: entry.projectId, remote, branch });
      return makeResult(
        { remote, branch, stdoutSummary: redact(stdout), stderrSummary: redact(stderr) },
        `Pushed ${branch} to ${remote}.`,
      );
    }),
  );

  registerTool(
    "show_changes",
    {
      title: "Show project changes",
      description: "Return bounded resumable slice of redacted working diff. Continue oversized line via offset + nextByteOffset.",
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: chatGptToolMeta("Loading project changes...", "Project changes loaded"),
      inputSchema: { projectId: z.string(), ...position },
    },
    async (input) => {
      return run("show_changes", input, async () => {
        const entry = await resolveOrThrow(ctx, { projectId: input.projectId });
        const diff = redact(await gitWorkingDiff(entry.root));
        const view = boundedLineView(diff, input.offset ?? 0, input.byteOffset ?? 0);
        return makeResult(
          {
            diff: view.content,
            bytes: view.totalBytes,
            totalBytes: view.totalBytes,
            returnedBytes: view.returnedBytes,
            totalLines: view.totalLines,
            startLine: view.startLine,
            endLine: view.endLine,
            startByteOffset: view.startByteOffset,
            truncated: view.truncated,
            nextOffset: view.nextOffset,
            nextByteOffset: view.nextByteOffset,
            firstLineExceedsLimit: view.firstLineExceedsLimit,
          },
          diff
            ? `Working diff lines ${view.startLine}-${view.endLine} of ${view.totalLines}${view.truncated ? `; continue with offset=${view.nextOffset}${view.nextByteOffset ? `, byteOffset=${view.nextByteOffset}` : ""}.` : "."}`
            : "No working diff.",
        );
      });
    },
  );
}

export function registerUndoTools({ ctx, registerTool, run }: ToolHost): void {
  registerTool(
    "change_list",
    {
      title: "List file changes",
      description: "List the latest file changes Ferry made in this project, newest first, with the changeId that change_undo takes.",
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: chatGptToolMeta("Listing file changes...", "File changes listed"),
      inputSchema: projectOnly,
    },
    async (input) => run("change_list", input, async () => {
      const entry = await resolveOrThrow(ctx, input);
      const changes = await listChanges(ctx.stateDir, entry.root);
      return makeResult({ changes }, `Found ${changes.length} change(s).`);
    }),
  );

  registerTool(
    "change_undo",
    {
      title: "Undo file change",
      description: "Put back exactly what one file change replaced. Other uncommitted work stays. If a file was edited again since, nothing is changed. The undo is a change too, so it can be undone.",
      annotations: LOCAL_WRITE_ANNOTATIONS,
      _meta: chatGptToolMeta("Undoing file change...", "File change undone"),
      inputSchema: { projectId: z.string(), changeId: z.string() },
    },
    async (input) => run("change_undo", input, async () => {
      const entry = await resolveOrThrow(ctx, { projectId: input.projectId });
      await requireProjectLease(ctx, input.projectId, "write");
      const { undoneBy, files } = await undoChange(ctx.stateDir, entry.root, input.changeId);
      await ctx.ledger.append({ type: "file.change.undone", projectId: input.projectId, changeId: input.changeId, undoneBy });
      return makeResult({ files, changeId: undoneBy }, `Undid ${input.changeId}: ${files.join(", ")}.`);
    }),
  );
}
