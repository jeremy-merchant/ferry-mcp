import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { listCommands, runCommand } from "../../exec/command-runner.js";
import { assertShellFocusSafe, classifyLongSynchronousWait, LOCAL_SHELL_MAX_TIMEOUT_SEC, runLocalShell } from "../../exec/local-shell.js";
import { DurableOperationJobs, OPERATION_KINDS, type OperationKind } from "../../exec/operation-jobs.js";
import { MODEL_TOOL_COARSE_MAX_TIMEOUT_SEC, MODEL_TOOL_SYNC_MAX_TIMEOUT_SEC } from "../../model-tool-deadline.js";
import { redact } from "../../policy/secrets.js";
import { isTrustedOwnerRemote } from "../../policy/trusted-owner.js";
import { DomainError, ErrorCode, makeResult, type ToolContext, type ToolResult } from "../../types.js";
import { requireProjectLease } from "../../workspace/lease-guard.js";
import { chatGptToolMeta, COMMAND_RUN_ANNOTATIONS, LOCAL_WRITE_ANNOTATIONS, READ_ONLY_ANNOTATIONS, resolveOrThrow } from "../tool-support.js";
import type { ToolHost } from "./tool-host.js";

/** Tools that run programs: commands a project defines, and any shell command. */

/**
 * Finds a command that the project itself defines and checks that this caller
 * may run it. Commands that reach the network or can destroy something need
 * the owner, unless the caller is the owner's own trusted connection.
 */
async function admitCommand(ctx: ToolContext, { projectId, commandId }: { projectId: string; commandId: string }) {
  const entry = await resolveOrThrow(ctx, { projectId });
  const command = (await listCommands(entry.root)).find((candidate) => candidate.commandId === commandId);
  if (!command) {
    throw new DomainError(ErrorCode.ARBITRARY_SHELL_DENIED, `commandId "${commandId}" is not an allowlisted discovered command`);
  }
  const { riskTier } = command;
  const lease = await requireProjectLease(ctx, projectId, riskTier === "verify" || riskTier === "read" ? riskTier : "remote");
  if (!isTrustedOwnerRemote(ctx.remote) && ["network", "destructive"].includes(riskTier)) {
    throw new DomainError(
      ErrorCode.APPROVAL_REQUIRED,
      `command "${commandId}" requires explicit human approval (riskTier=${riskTier})`,
      { commandId, riskTier },
    );
  }
  return { projectRoot: entry.root, lease };
}

/** Starts a command as a job that outlives this call, or finds the job that the same key already started. */
async function startOperation(
  ctx: ToolContext,
  input: { projectId: string; commandId: string; kind: OperationKind; idempotencyKey: string; args?: string[]; readinessUrl?: string },
) {
  const admitted = await admitCommand(ctx, input);
  const { projectId, commandId, kind, idempotencyKey, args, readinessUrl } = input;
  const started = await new DurableOperationJobs(ctx.stateDir).start({ ctx, projectId, ...admitted, idempotencyKey, kind, commandId, args, readinessUrl });
  return { ...started, ...admitted };
}

export function registerCommandTools({ ctx, registerTool, run }: ToolHost): void {
  const operationFields = {
    args: z.array(z.string()).max(100).optional(),
    readinessUrl: z.string().optional(),
  };
  const collectFields = {
    cursor: z.number().int().min(0).optional(),
    timeoutSec: z.number().int().positive().max(MODEL_TOOL_COARSE_MAX_TIMEOUT_SEC).optional(),
  };
  const logStart = (input: { projectId: string; commandId: string }, operationId: string, replayed: boolean) =>
    ctx.ledger.append({ type: "operation.started", operationId, projectId: input.projectId, commandId: input.commandId, replayed });

  registerTool(
    "command_run",
    {
      title: "Run project command",
      description: "Run a command from command_list, such as a test, build or typecheck script. Without kind+idempotencyKey it runs once and waits for the result; with them it starts or reuses a durable operation and collects its output (use command_collect if it is still running).",
      annotations: COMMAND_RUN_ANNOTATIONS,
      _meta: chatGptToolMeta("Running project command...", "Project command finished"),
      inputSchema: {
        projectId: z.string(),
        commandId: z.string(),
        args: operationFields.args,
        kind: z.enum(OPERATION_KINDS).optional(),
        idempotencyKey: z.string().min(1).max(200).optional(),
        readinessUrl: operationFields.readinessUrl,
        ...collectFields,
        intent: z.object({
          writesWorkspace: z.boolean().optional(),
          needsNetwork: z.boolean().optional(),
          expectedDurationSec: z.number().int().positive().max(MODEL_TOOL_SYNC_MAX_TIMEOUT_SEC).optional(),
        }).optional(),
      },
    },
    async (input, extra) => run<Record<string, unknown>>("command_run", input, async () => {
      const { projectId, commandId, args, kind, idempotencyKey, readinessUrl, cursor, timeoutSec } = input;
      if ([kind, idempotencyKey, readinessUrl, cursor, timeoutSec].some((value) => value !== undefined)) {
        if (!kind || !idempotencyKey) {
          throw new DomainError(ErrorCode.INVALID_INPUT, "Durable command_run requires both kind and idempotencyKey");
        }
        const { job, replayed, projectRoot, lease } = await startOperation(ctx, { projectId, commandId, kind, idempotencyKey, args, readinessUrl });
        await logStart(input, job.operationId, replayed);
        const result = await new DurableOperationJobs(ctx.stateDir).collect({
          ctx, projectId, projectRoot, lease,
          operationId: job.operationId,
          cursor,
          timeoutMs: (timeoutSec ?? 30) * 1_000,
          signal: extra?.signal,
        });
        return makeResult(
          { ...result, replayed },
          `Operation ${job.operationId}: ${result.job.status} (${result.waitOutcome}, waited ${result.waitedMs}ms).`,
        );
      }

      const { projectRoot } = await admitCommand(ctx, input);
      await ctx.ledger.append({ type: "process.started", projectId, commandId });
      const result = await runCommand(projectRoot, commandId, args, input.intent?.expectedDurationSec, { unrestricted: isTrustedOwnerRemote(ctx.remote) });
      await ctx.ledger.append({ type: "process.output.redacted", projectId, commandId, exitCode: result.exitCode });
      return makeResult(
        // Project scripts echo their own settings, so secrets are masked even for the trusted owner.
        { ...result, stdoutSummary: redact(result.stdoutSummary), stderrSummary: redact(result.stderrSummary) },
        `Command ${commandId} exited ${result.exitCode} in ${result.durationMs}ms.`,
      );
    }),
  );

  registerTool(
    "command_start",
    {
      title: "Start durable project operation",
      description: "Start durable non-blocking operation from closed kind and discovered command ID. Never invokes arbitrary inherited shell.",
      annotations: COMMAND_RUN_ANNOTATIONS,
      _meta: chatGptToolMeta("Starting durable operation...", "Durable operation started"),
      inputSchema: {
        projectId: z.string(),
        kind: z.enum(OPERATION_KINDS),
        commandId: z.string(),
        idempotencyKey: z.string().min(1).max(200),
        ...operationFields,
      },
    },
    async (input) => run("command_start", input, async () => {
      const { job, replayed } = await startOperation(ctx, input);
      await logStart(input, job.operationId, replayed);
      return makeResult({ ...job, replayed }, `Operation ${job.operationId} is ${job.status}.`);
    }),
  );

  registerTool(
    "command_collect",
    {
      title: "Collect durable operation checkpoint",
      description: "Wait for durable operation terminal event (observation only). Returns final state+bounded output; 30m max, may return earlier checkpoint.",
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: chatGptToolMeta("Collecting durable operation...", "Durable operation collected"),
      inputSchema: { projectId: z.string(), operationId: z.string(), ...collectFields },
    },
    async (input, extra) => run("command_collect", input, async () => {
      const entry = await resolveOrThrow(ctx, { projectId: input.projectId });
      const lease = await requireProjectLease(ctx, input.projectId, "read");
      const result = await new DurableOperationJobs(ctx.stateDir).collect({
        ctx,
        projectId: input.projectId,
        projectRoot: entry.root,
        lease,
        operationId: input.operationId,
        cursor: input.cursor,
        timeoutMs: (input.timeoutSec ?? 30) * 1_000,
        signal: extra?.signal,
      });
      return makeResult(
        { ...result },
        `Operation ${input.operationId}: ${result.job.status} (${result.waitOutcome}, waited ${result.waitedMs}ms).`,
      );
    }),
  );

  registerTool(
    "command_cancel",
    {
      title: "Cancel durable project operation",
      description: "Stop a durable operation that this owner started, with every process it started.",
      annotations: LOCAL_WRITE_ANNOTATIONS,
      _meta: chatGptToolMeta("Cancelling durable operation...", "Durable operation cancelled"),
      inputSchema: { projectId: z.string(), operationId: z.string() },
    },
    async (input) => run("command_cancel", input, async () => {
      const entry = await resolveOrThrow(ctx, { projectId: input.projectId });
      const lease = await requireProjectLease(ctx, input.projectId, "read");
      const job = await new DurableOperationJobs(ctx.stateDir).cancel({ ctx, projectId: input.projectId, projectRoot: entry.root, lease, operationId: input.operationId });
      return makeResult({ ...job }, `Operation ${input.operationId}: ${job.status}.`);
    }),
  );

  registerTool(
    "local_shell_run",
    {
      title: "Run local project shell",
      description:
        "Run a shell command (30m max). Trusted owner is unrestricted, and background=true (automatic for long sleeps/polling loops) runs it as a durable job: waits up to timeoutSec (default 20), returns output so far plus operationId if still running; then command_collect/command_cancel. Otherwise project-confined and long sleeps fail fast. Foreground focus needs intent.foregroundFocus=true.",
      annotations: COMMAND_RUN_ANNOTATIONS,
      _meta: chatGptToolMeta("Running local shell...", "Local shell finished"),
      inputSchema: {
        projectId: z.string(),
        command: z.string(),
        cwd: z.string().optional(),
        timeoutSec: z.number().int().positive().max(LOCAL_SHELL_MAX_TIMEOUT_SEC).optional(),
        background: z.boolean().optional(),
        intent: z.object({
          reason: z.string().optional(),
          writesWorkspace: z.boolean().optional(),
          needsNetwork: z.boolean().optional(),
          destructive: z.boolean().optional(),
          foregroundFocus: z.boolean().optional(),
        }).optional(),
      },
    },
    async (input, extra) => run("local_shell_run", input, async () => {
      const { projectRoot, unrestricted } = await admitShell(ctx, input, "This local shell request requires explicit approval");
      if (unrestricted && (input.background === true || classifyLongSynchronousWait(input.command))) {
        return await runTrustedShellInBackground(ctx, projectRoot, input, extra?.signal);
      }
      if (input.background === true) {
        throw new DomainError(ErrorCode.PERMISSION_DENIED, "background=true needs a trusted-owner remote; use command_start for discovered commands");
      }

      const shown = { projectId: input.projectId, command: redact(input.command) };
      await ctx.ledger.append({ type: "process.started", ...shown, shell: true });
      const result = await runLocalShell(projectRoot, input.command, input.cwd, input.timeoutSec, {
        unrestricted,
        allowForegroundFocus: input.intent?.foregroundFocus === true,
      });
      const outcome = { commandExitCode: result.exitCode, commandSuccess: result.exitCode === 0 };
      await ctx.ledger.append({ type: "process.output.redacted", ...shown, exitCode: result.exitCode, ...outcome });
      return makeResult(
        { transportSuccess: true, executionSuccess: outcome.commandSuccess, ...outcome, ...result },
        `Local shell exited ${result.exitCode} in ${result.durationMs}ms.`,
      );
    }),
  );
}

/** Checks that this caller may run a shell command in a project. What the command itself may do is checked when it runs. */
async function admitShell(
  ctx: ToolContext,
  input: { projectId: string; command: string; intent?: { writesWorkspace?: boolean; needsNetwork?: boolean; destructive?: boolean } },
  refusal: string,
) {
  const entry = await resolveOrThrow(ctx, { projectId: input.projectId });
  await requireProjectLease(ctx, input.projectId, input.intent?.writesWorkspace ? "write" : "verify");
  const unrestricted = isTrustedOwnerRemote(ctx.remote);
  if (!unrestricted && (input.intent?.needsNetwork || input.intent?.destructive)) {
    throw new DomainError(ErrorCode.APPROVAL_REQUIRED, refusal);
  }
  return { projectRoot: entry.root, unrestricted };
}

/**
 * Trusted-owner local_shell_run in the background: start the command in a durable terminal, wait up to
 * timeoutSec, and hand back the output so far plus an operationId when it is
 * still running. Nothing is killed at the tool deadline.
 */
async function runTrustedShellInBackground(
  ctx: ToolContext,
  projectRoot: string,
  input: { projectId: string; command: string; cwd?: string; timeoutSec?: number; intent?: { foregroundFocus?: boolean } },
  signal?: AbortSignal,
): Promise<ToolResult<Record<string, unknown>>> {
  await assertShellFocusSafe(input.command, { allowForegroundFocus: input.intent?.foregroundFocus === true });
  const root = await fs.realpath(projectRoot);
  const cwd = input.cwd ? await fs.realpath(path.isAbsolute(input.cwd) ? input.cwd : path.resolve(root, input.cwd)) : root;
  const stat = await fs.stat(cwd).catch(() => null);
  if (!stat?.isDirectory()) throw new DomainError(ErrorCode.PATH_OUTSIDE_PROJECT, "cwd is not a directory", { cwd: input.cwd });
  const lease = await requireProjectLease(ctx, input.projectId, "write");
  const jobs = new DurableOperationJobs(ctx.stateDir);
  const started = await jobs.startTrustedShell({
    ctx, projectId: input.projectId, projectRoot, lease,
    idempotencyKey: `local_shell:${randomUUID()}`,
    shellCommand: input.command,
    cwd,
  });
  await ctx.ledger.append({ type: "operation.started", operationId: started.job.operationId, projectId: input.projectId, commandId: "local_shell", command: redact(input.command), replayed: false });
  const collected = await jobs.collect({
    ctx, projectId: input.projectId, projectRoot, lease,
    operationId: started.job.operationId,
    timeoutMs: Math.min(input.timeoutSec ?? 20, LOCAL_SHELL_MAX_TIMEOUT_SEC) * 1_000,
    signal,
  });
  const running = !["succeeded", "failed", "cancelled", "uncertain"].includes(collected.job.status);
  return makeResult(
    {
      background: true,
      operationId: started.job.operationId,
      status: collected.job.status,
      running,
      ...(collected.job.exitCode === undefined ? {} : { exitCode: collected.job.exitCode, commandExitCode: collected.job.exitCode, commandSuccess: collected.job.exitCode === 0 }),
      cwd,
      output: collected.output,
      cursor: collected.cursor,
      truncated: collected.truncated,
      waitedMs: collected.waitedMs,
    },
    running
      ? `Still running as ${started.job.operationId} after ${collected.waitedMs}ms; collect with command_collect {projectId, operationId, cursor: ${collected.cursor}}.`
      : `Background shell ${started.job.operationId} finished: ${collected.job.status}${collected.job.exitCode === undefined ? "" : ` (exit ${collected.job.exitCode})`}.`,
  );
}
