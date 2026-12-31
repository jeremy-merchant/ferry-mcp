import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import path from "node:path";
import { StateDatabase, type DurableTaskRecord } from "../state/sqlite.js";
import { DomainError, ErrorCode, type Lease, type ToolContext } from "../types.js";
import { redact } from "../policy/secrets.js";
import { isLocalHttpUrl } from "../util/local-url.js";
import { resolveDiscoveredCommand, type DiscoveredCommand } from "./command-runner.js";
import {
  TERMINAL_COARSE_WAIT_MAX_MS,
  callTerminalSupervisor,
  peekTerminalSupervisor,
  waitForTerminalSupervisor,
  waitForTerminalSupervisorDetailed,
  type TerminalWaitOutcome,
} from "./terminal-client.js";
import {
  assertModelToolDeadline,
  currentModelToolDeadline,
  MODEL_TOOL_COLLECT_CLEANUP_GRACE_MS,
  MODEL_TOOL_MAX_BUDGET_MS,
} from "../model-tool-deadline.js";
export const OPERATION_KINDS = ["verify", "typecheck", "tests", "build", "shell", "deploy", "git", "server"] as const;
export type OperationKind = typeof OPERATION_KINDS[number];
export type OperationStatus = "queued" | "running" | "cancelled" | "succeeded" | "failed" | "uncertain";

export type OperationCollectWaitOutcome = TerminalWaitOutcome | "already-terminal";

const JOB_NAMESPACE = "operation_jobs";
const TERMINAL_PREFIX = "operation:";
const OPERATION_OUTPUT_MAX_LINES = 2_000;
const OPERATION_OUTPUT_MAX_BYTES = 50 * 1024;

type OperationOutputTruncationReason = "lines" | "bytes";

interface FormattedOperationOutput {
  output: string;
  truncated: boolean;
  truncatedBy: OperationOutputTruncationReason | null;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
  outputBytes: number;
  lastLinePartial: boolean;
  maxLines: number;
  maxBytes: number;
}

const TERMINAL_OSC_PATTERN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const TERMINAL_CSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const TERMINAL_DESIGNATE_PATTERN = /\x1b(?:[()#%*+][0-9A-Za-z]|[0-9<=>@-Z\\-_])/g;
const TERMINAL_C0_PATTERN = /[\x00-\x07\x0b\x0c\x0e-\x1f\x7f]/g;

function collapseTerminalRedraws(line: string): string {
  const cells: string[] = [];
  let cursor = 0;
  for (const ch of line) {
    if (ch === "\r") {
      cursor = 0;
    } else if (ch === "\b") {
      if (cursor > 0) cursor -= 1;
    } else {
      cells[cursor] = ch;
      cursor += 1;
    }
  }
  return cells.join("");
}

function sanitizeTerminalOutput(raw: string): string {
  return raw
    .replace(TERMINAL_OSC_PATTERN, "")
    .replace(TERMINAL_CSI_PATTERN, "")
    .replace(TERMINAL_DESIGNATE_PATTERN, "")
    .replace(TERMINAL_C0_PATTERN, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map(collapseTerminalRedraws)
    .join("\n")
    .trimEnd();
}

function splitOutputLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split("\n");
  if (content.endsWith("\n")) lines.pop();
  return lines;
}

function utf8Tail(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return text;
  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString("utf8");
}

function formatOperationOutput(raw: string): FormattedOperationOutput {
  const sanitized = sanitizeTerminalOutput(raw);
  const lines = splitOutputLines(sanitized);
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(sanitized, "utf8");

  if (totalLines <= OPERATION_OUTPUT_MAX_LINES && totalBytes <= OPERATION_OUTPUT_MAX_BYTES) {
    return {
      output: sanitized,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      lastLinePartial: false,
      maxLines: OPERATION_OUTPUT_MAX_LINES,
      maxBytes: OPERATION_OUTPUT_MAX_BYTES,
    };
  }

  const kept: string[] = [];
  let keptBytes = 0;
  let truncatedBy: OperationOutputTruncationReason = "lines";
  let lastLinePartial = false;

  for (let index = lines.length - 1; index >= 0 && kept.length < OPERATION_OUTPUT_MAX_LINES; index -= 1) {
    const line = lines[index]!;
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (keptBytes + lineBytes > OPERATION_OUTPUT_MAX_BYTES) {
      truncatedBy = "bytes";
      if (kept.length === 0) {
        const partial = utf8Tail(line, OPERATION_OUTPUT_MAX_BYTES);
        kept.unshift(partial);
        keptBytes = Buffer.byteLength(partial, "utf8");
        lastLinePartial = true;
      }
      break;
    }
    kept.unshift(line);
    keptBytes += lineBytes;
  }

  if (kept.length >= OPERATION_OUTPUT_MAX_LINES && kept.length < totalLines && keptBytes <= OPERATION_OUTPUT_MAX_BYTES) {
    truncatedBy = "lines";
  }

  const content = kept.join("\n");
  const outputBytes = Buffer.byteLength(content, "utf8");
  const outputLines = kept.length;
  const marker = lastLinePartial
    ? `[Showing last ${outputBytes} bytes of a single line; earlier output dropped]`
    : `[Showing lines ${Math.max(1, totalLines - outputLines + 1)}-${totalLines} of ${totalLines}; earlier output dropped]`;

  return {
    output: content ? `${content}\n\n${marker}` : marker,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines,
    outputBytes,
    lastLinePartial,
    maxLines: OPERATION_OUTPUT_MAX_LINES,
    maxBytes: OPERATION_OUTPUT_MAX_BYTES,
  };
}

export interface OperationBinding {
  hostId: string;
  ownerId: string;
  transportId: string;
  projectId: string;
  projectRoot: string;
  leaseId: string;
}

/** Exact request replayed under one derived idempotency key. */
export interface OperationRequest {
  kind: OperationKind;
  commandId: string;
  args: string[];
  readinessUrl?: string;
}

type StartOperationInput = {
  ctx: ToolContext;
  projectId: string;
  projectRoot: string;
  lease: Lease;
  idempotencyKey: string;
  kind: OperationKind;
  commandId: string;
  args?: string[];
  readinessUrl?: string;
};

export interface OperationJob extends OperationBinding {
  operationId: string;
  /** Derived key actually stored in the durable task table. */
  idempotencyKey: string;
  /** Caller-supplied key, preserved verbatim for correlation only. */
  callerIdempotencyKey: string;
  request: OperationRequest;
  kind: OperationKind;
  commandId: string;
  terminalId: string;
  status: OperationStatus;
  pid?: number;
  exitCode?: number;
  cursor: number;
  logLimitChars: number;
  logArtifact: { storage: "state-database"; namespace: "terminal_output"; key: string; maxChars: number };
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
  resultUncertain?: boolean;
  readinessUrl?: string;
  readiness?: { ready: boolean; status?: number; error?: string; checkedAt: number };
  boundHost?: string;
  boundPort?: number;
}

interface TerminalView {
  terminalId: string;
  pid?: number;
  status: "running" | "exited" | "interrupted";
  exitCode?: number;
  output?: string;
  cursor?: number;
  cursorReset?: boolean;
}

function identity(ctx: ToolContext, projectId: string, projectRoot: string, lease: Lease): OperationBinding {
  const transportId = ctx.runtime?.sessionId;
  const ownerId = ctx.ownerId ?? (ctx.remote ? undefined : transportId ?? "local-session");
  if (ctx.remote && (!transportId || !ownerId)) {
    throw new DomainError(ErrorCode.PERMISSION_DENIED, "Authenticated durable-work ownership identity is unavailable");
  }
  return {
    hostId: ctx.runtime?.hostId ?? process.env.FERRY_HOST_ID ?? "local-host",
    ownerId: ownerId ?? "local-session",
    transportId: transportId ?? "local-stdio",
    projectId,
    projectRoot: path.resolve(projectRoot),
    leaseId: lease.leaseId,
  };
}

function sameDurableBinding(job: OperationBinding, caller: OperationBinding): boolean {
  // transportId and leaseId are launch provenance, not durable ownership.
  // Long-running jobs must survive benign MCP reconnects and lease renewal,
  // while remaining bound to the same authenticated owner, host and project.
  return job.hostId === caller.hostId && job.ownerId === caller.ownerId &&
    job.projectId === caller.projectId && job.projectRoot === caller.projectRoot;
}

function denyForeign(): never {
  // Deliberately do not reveal whether the supplied operation id exists.
  throw new DomainError(ErrorCode.PERMISSION_DENIED, "Operation not found for the current owner and project");
}

/**
 * Semantic classification of a discovered command. Every category is matched
 * against the discovered command name *and* its declared metadata (display
 * string), so `kind` can never be used to smuggle a command of one category
 * into another (e.g. `kind="shell"` running `npm:deploy`).
 */
const KIND_PATTERNS: Record<Exclude<OperationKind, "shell" | "verify">, RegExp> = {
  typecheck: /(^|[\s:/_-])(typecheck|type-check|tsc|check)([\s:/_-]|$)/iu,
  tests: /(^|[\s:/_-])(test|tests|e2e|spec|vitest|jest|pytest)([\s:/_-]|$)/iu,
  build: /(^|[\s:/_-])(build|compile|bundle|package)([\s:/_-]|$)/iu,
  deploy: /(deploy|release|publish|ship|rollout|provision)/iu,
  git: /(^|[\s:/_-])git([\s:/_-]|$)/iu,
  server: /(^|[\s:/_-])(server|serve|dev|start|watch|preview)([\s:/_-]|$)/iu,
};

const SEMANTIC_KINDS = Object.keys(KIND_PATTERNS) as Array<Exclude<OperationKind, "shell" | "verify">>;

function commandSemantics(command: DiscoveredCommand): string {
  const name = command.commandId.replace(/^[^:]+:/u, "");
  return `${name} ${command.commandId} ${command.display}`;
}

/** Return every durable-operation kind that is semantically valid for a discovered command. */
export function acceptedOperationKinds(
  command: Pick<DiscoveredCommand, "commandId" | "display" | "riskTier">,
): OperationKind[] {
  const semantics = commandSemantics(command as DiscoveredCommand);
  const accepted: OperationKind[] = [];
  if (command.riskTier === "verify") accepted.push("verify");
  for (const candidate of SEMANTIC_KINDS) {
    if (KIND_PATTERNS[candidate].test(semantics)) accepted.push(candidate);
  }
  if (accepted.length === 0) accepted.push("shell");
  return [...new Set(accepted)];
}

/**
 * Exhaustive kind check. `verify` is the composite verification bucket for
 * manifest commands such as `npm:verify` that intentionally combine
 * typecheck/tests/build. `shell` remains residual-only.
 */
function validateKind(kind: OperationKind, command: DiscoveredCommand): void {
  const acceptedKinds = acceptedOperationKinds(command);
  if (acceptedKinds.includes(kind)) return;
  throw new DomainError(
    ErrorCode.COMMAND_NOT_ALLOWED,
    `Command ${command.commandId} cannot run as ${kind}; accepted durable kinds: ${acceptedKinds.join(", ")}`,
    { commandId: command.commandId, requestedKind: kind, acceptedKinds },
  );
}

/**
 * Derive the durable idempotency key.
 *
 * The caller-supplied key alone is not safe as the SQLite dedup key: the task
 * table is unique on `(host_id, idempotency_key)`, so one caller reusing a key
 * for a different request would replay a foreign result (build replayed as a
 * successful deploy), and two callers/projects sharing a key would poison each
 * other host-wide. The stored key therefore binds the caller key to a
 * canonical hash of the full binding and the exact request.
 */
function derivedIdempotencyKey(callerKey: string, binding: OperationBinding, request: OperationRequest): string {
  const canonical = JSON.stringify([
    callerKey,
    binding.hostId,
    binding.ownerId,
    binding.projectId,
    binding.projectRoot,
    request.kind,
    request.commandId,
    request.args,
    request.readinessUrl ?? null,
  ]);
  return `op:${createHash("sha256").update(canonical).digest("hex")}`;
}

function sameRequest(job: OperationJob, callerKey: string, request: OperationRequest): boolean {
  const previous = job.request;
  return !!previous && job.callerIdempotencyKey === callerKey &&
    previous.kind === request.kind && previous.commandId === request.commandId &&
    (previous.readinessUrl ?? undefined) === (request.readinessUrl ?? undefined) &&
    previous.args.length === request.args.length &&
    previous.args.every((value, index) => value === request.args[index]);
}

function publicJob(job: OperationJob): OperationJob {
  return { ...job, projectRoot: job.projectRoot };
}

async function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid || pid < 1) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => execFile("taskkill.exe", ["/pid", String(pid), "/t", "/f"], { windowsHide: true }, () => resolve()));
    return;
  }
  try { process.kill(-pid, "SIGKILL"); }
  catch {
    try { process.kill(pid, "SIGKILL"); } catch { /* Process already exited. */ }
  }
}

function processIsAlive(pid: number | undefined): boolean | undefined {
  if (!pid || pid < 1) return undefined;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined;
  }
}

export class DurableOperationJobs {
  constructor(private readonly stateDir: string) {}

  async start(input: StartOperationInput): Promise<{ job: OperationJob; replayed: boolean }> {
    return this.startPrepared(input, async () => await resolveDiscoveredCommand(input.projectRoot, input.commandId));
  }

  /**
   * Trusted-owner shell job: an arbitrary /bin/sh -c command in a durable
   * terminal, with the owner's full environment, for command_collect and
   * command_cancel. Long or open-ended work keeps running instead of being
   * killed at the tool deadline. Callers must check isTrustedOwnerRemote.
   */
  async startTrustedShell(input: Omit<StartOperationInput, "kind" | "commandId" | "args" | "readinessUrl"> & {
    shellCommand: string;
    cwd: string;
  }): Promise<{ job: OperationJob; replayed: boolean }> {
    const shell = process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : "/bin/sh";
    const command: DiscoveredCommand = {
      commandId: "local_shell",
      display: input.shellCommand,
      source: "trusted-owner-shell",
      riskTier: "shell",
      argv: process.platform === "win32" ? [shell, "/d", "/s", "/c"] : [shell, "-c"],
    };
    return this.startPrepared(
      { ...input, kind: "shell", commandId: "local_shell", args: [input.shellCommand] },
      async () => command,
      { envMode: "inherit", cwd: input.cwd, skipKindCheck: true },
    );
  }

  private async startPrepared(
    input: StartOperationInput,
    resolveCommand: () => Promise<DiscoveredCommand>,
    launch: { envMode?: "safe" | "inherit"; cwd?: string; skipKindCheck?: boolean } = {},
  ): Promise<{ job: OperationJob; replayed: boolean }> {
    if (!input.idempotencyKey.trim() || input.idempotencyKey.length > 200) {
      throw new DomainError(ErrorCode.COMMAND_NOT_ALLOWED, "A non-empty idempotencyKey of at most 200 characters is required");
    }
    if (input.readinessUrl && !isLocalHttpUrl(input.readinessUrl)) {
      throw new DomainError(ErrorCode.APPROVAL_REQUIRED, "Server readiness must use a loopback HTTP URL");
    }
    const binding = identity(input.ctx, input.projectId, input.projectRoot, input.lease);
    const request: OperationRequest = {
      kind: input.kind,
      commandId: input.commandId,
      args: [...(input.args ?? [])],
      readinessUrl: input.readinessUrl,
    };
    const idempotencyKey = derivedIdempotencyKey(input.idempotencyKey, binding, request);
    const database = new StateDatabase(this.stateDir);
    const operationId = `op_${randomUUID()}`;
    const task = database.createTask({
      taskId: operationId,
      hostId: binding.hostId,
      sessionId: binding.transportId,
      runId: binding.ownerId,
      idempotencyKey,
      kind: `operation:${input.kind}`,
      status: "queued",
      payload: { ...binding, commandId: input.commandId, callerIdempotencyKey: input.idempotencyKey, request },
    });
    if (task.taskId !== operationId) {
      const existing = database.getJson<OperationJob>(JOB_NAMESPACE, task.taskId);
      database.close();
      // Replay only the exact same binding and request; anything else would be
      // reading a foreign result under a colliding key.
      if (!existing || !sameDurableBinding(existing, binding) || !sameRequest(existing, input.idempotencyKey, request)) denyForeign();
      return { job: await this.statusAuthorized(existing, binding), replayed: true };
    }

    const now = Date.now();
    const parsed = input.readinessUrl ? new URL(input.readinessUrl) : undefined;
    let job: OperationJob = {
      ...binding,
      operationId,
      idempotencyKey,
      callerIdempotencyKey: input.idempotencyKey,
      request,
      kind: input.kind,
      commandId: input.commandId,
      terminalId: `${TERMINAL_PREFIX}${operationId}`,
      status: "queued",
      cursor: 0,
      logLimitChars: 2_000_000,
      logArtifact: { storage: "state-database", namespace: "terminal_output", key: `${TERMINAL_PREFIX}${operationId}`, maxChars: 2_000_000 },
      createdAt: now,
      updatedAt: now,
      readinessUrl: input.readinessUrl,
      boundHost: parsed?.hostname,
      boundPort: parsed ? Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)) : undefined,
    };
    database.setJson(JOB_NAMESPACE, operationId, job);
    database.close();

    try {
      const command = await resolveCommand();
      if (!launch.skipKindCheck) validateKind(input.kind, command);
      const [file, ...baseArgs] = command.argv;
      if (!file) throw new DomainError(ErrorCode.COMMAND_NOT_ALLOWED, `Command ${input.commandId} has no executable`);
      assertModelToolDeadline("durable-operation-effect-start");
      const terminal = await callTerminalSupervisor(this.stateDir, {
        op: "start",
        terminalId: job.terminalId,
        cwd: launch.cwd ?? input.projectRoot,
        shell: file,
        args: [...baseArgs, ...request.args],
        envMode: launch.envMode ?? "safe",
      }) as TerminalView;
      job = { ...job, status: "running", pid: terminal.pid, startedAt: Date.now(), updatedAt: Date.now() };
      this.save(job, "running");
      return { job: publicJob(job), replayed: false };
    } catch (error) {
      job = { ...job, status: "failed", resultUncertain: false, finishedAt: Date.now(), updatedAt: Date.now() };
      this.save(job, "failed", { error: redact(error instanceof Error ? error.message : String(error)), resultUncertain: false });
      throw error;
    }
  }

  async status(input: { ctx: ToolContext; projectId: string; projectRoot: string; lease: Lease; operationId: string }): Promise<OperationJob> {
    const binding = identity(input.ctx, input.projectId, input.projectRoot, input.lease);
    const job = this.load(input.operationId);
    if (!job || !sameDurableBinding(job, binding)) denyForeign();
    return this.statusAuthorized(job, binding);
  }

  async output(input: { ctx: ToolContext; projectId: string; projectRoot: string; lease: Lease; operationId: string; cursor?: number }): Promise<{
    job: OperationJob;
    output: string;
    cursor: number;
    cursorReset: boolean;
    truncated: boolean;
    truncatedBy: OperationOutputTruncationReason | null;
    totalLines: number;
    totalBytes: number;
    outputLines: number;
    outputBytes: number;
    lastLinePartial: boolean;
    maxLines: number;
    maxBytes: number;
  }> {
    const job = await this.status(input);
    const view = await peekTerminalSupervisor(this.stateDir, { op: "read", terminalId: job.terminalId, cursor: input.cursor ?? 0 }) as TerminalView | undefined;
    const formatted = formatOperationOutput(redact(view?.output ?? ""));
    return {
      job,
      ...formatted,
      cursor: view?.cursor ?? job.cursor,
      cursorReset: view?.cursorReset ?? false,
    };
  }

  async wait(input: { ctx: ToolContext; projectId: string; projectRoot: string; lease: Lease; operationId: string; timeoutMs?: number; onSubscribed?: () => void }): Promise<OperationJob> {
    const binding = identity(input.ctx, input.projectId, input.projectRoot, input.lease);
    const job = this.load(input.operationId);
    if (!job || !sameDurableBinding(job, binding)) denyForeign();
    if (["succeeded", "failed", "cancelled", "uncertain"].includes(job.status)) return publicJob(job);
    const deadline = currentModelToolDeadline();
    const remainingMs = deadline ? Math.max(1, deadline.expiresAt - Date.now()) : MODEL_TOOL_MAX_BUDGET_MS;
    const timeoutMs = Math.min(Math.max(input.timeoutMs ?? 30_000, 1), remainingMs, MODEL_TOOL_MAX_BUDGET_MS);
    await waitForTerminalSupervisor(this.stateDir, {
      op: "wait",
      terminalId: job.terminalId,
      timeoutMs,
    }, input.onSubscribed);
    return this.statusAuthorized(job, binding);
  }

  async collect(input: {
    ctx: ToolContext;
    projectId: string;
    projectRoot: string;
    lease: Lease;
    operationId: string;
    cursor?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    onSubscribed?: () => void;
  }): Promise<Awaited<ReturnType<DurableOperationJobs["output"]>> & {
    waitOutcome: OperationCollectWaitOutcome;
    waitedMs: number;
  }> {
    const binding = identity(input.ctx, input.projectId, input.projectRoot, input.lease);
    const loaded = this.load(input.operationId);
    if (!loaded || !sameDurableBinding(loaded, binding)) denyForeign();
    let job = await this.statusAuthorized(loaded, binding);
    let waitOutcome: OperationCollectWaitOutcome = "already-terminal";
    let waitedMs = 0;

    if (!["succeeded", "failed", "cancelled", "uncertain"].includes(job.status)) {
      const deadline = currentModelToolDeadline();
      const remainingMs = deadline
        ? Math.max(1, deadline.expiresAt - Date.now() - MODEL_TOOL_COLLECT_CLEANUP_GRACE_MS)
        : MODEL_TOOL_MAX_BUDGET_MS - MODEL_TOOL_COLLECT_CLEANUP_GRACE_MS;
      const timeoutMs = Math.min(
        Math.max(input.timeoutMs ?? 30_000, 1),
        remainingMs,
        TERMINAL_COARSE_WAIT_MAX_MS,
      );
      const startedAt = Date.now();
      const waited = await waitForTerminalSupervisorDetailed(
        this.stateDir,
        { op: "wait", terminalId: job.terminalId, timeoutMs },
        {
          maxTimeoutMs: TERMINAL_COARSE_WAIT_MAX_MS,
          signal: input.signal,
          onSubscribed: input.onSubscribed,
        },
      );
      waitedMs = Date.now() - startedAt;
      waitOutcome = waited.outcome;
      job = await this.statusAuthorized(job, binding);
    }

    const output = await this.output({
      ctx: input.ctx,
      projectId: input.projectId,
      projectRoot: input.projectRoot,
      lease: input.lease,
      operationId: input.operationId,
      cursor: input.cursor,
    });
    return { ...output, waitOutcome, waitedMs };
  }

  async cancel(input: { ctx: ToolContext; projectId: string; projectRoot: string; lease: Lease; operationId: string }): Promise<OperationJob> {
    const job = await this.status(input);
    if (["succeeded", "failed", "cancelled", "uncertain"].includes(job.status)) return job;
    const closed = await peekTerminalSupervisor(this.stateDir, { op: "close", terminalId: job.terminalId });
    if (!closed) {
      await killProcessTree(job.pid);
      // The end of a killed program is noticed a little later, on Windows more than elsewhere.
      let ended = false;
      for (const until = Date.now() + 3_000; !ended && Date.now() < until; await new Promise((done) => setTimeout(done, 100))) {
        const afterKill = await peekTerminalSupervisor(this.stateDir, { op: "read", terminalId: job.terminalId }) as TerminalView | undefined;
        const alive = processIsAlive(job.pid);
        ended = afterKill?.status !== "running" && alive !== true && (alive === false || afterKill !== undefined);
      }
      if (!ended) {
        const uncertain = { ...job, status: "uncertain" as const, finishedAt: Date.now(), updatedAt: Date.now(), resultUncertain: true };
        this.save(uncertain, "failed", { reason: "cancel-unverified", processTreeCleanup: true, resultUncertain: true });
        return publicJob(uncertain);
      }
    }
    const cancelled = { ...job, status: "cancelled" as const, finishedAt: Date.now(), updatedAt: Date.now(), resultUncertain: false };
    this.save(cancelled, "cancelled", { reason: "cancel-requested", processTreeCleanup: true });
    return publicJob(cancelled);
  }

  private async statusAuthorized(job: OperationJob, binding: OperationBinding): Promise<OperationJob> {
    if (!sameDurableBinding(job, binding)) denyForeign();
    if (["succeeded", "failed", "cancelled", "uncertain"].includes(job.status)) return publicJob(job);
    const view = await peekTerminalSupervisor(this.stateDir, { op: "read", terminalId: job.terminalId, cursor: job.cursor }) as TerminalView | undefined;
    let next = job;
    if (!view) {
      next = { ...job, status: "uncertain", resultUncertain: true, finishedAt: Date.now(), updatedAt: Date.now() };
    } else if (view.status === "interrupted") {
      next = { ...job, status: "uncertain", resultUncertain: true, finishedAt: Date.now(), updatedAt: Date.now() };
    } else if (view.status === "exited") {
      next = { ...job, status: view.exitCode === 0 ? "succeeded" : "failed", exitCode: view.exitCode, cursor: view.cursor ?? job.cursor, finishedAt: Date.now(), updatedAt: Date.now(), resultUncertain: false };
    } else {
      next = { ...job, status: "running", pid: view.pid ?? job.pid, cursor: view.cursor ?? job.cursor, updatedAt: Date.now() };
    }
    if (next.readinessUrl && next.status === "running") next = { ...next, readiness: await this.checkReadiness(next.readinessUrl) };
    if (next.updatedAt !== job.updatedAt) this.save(next, next.status === "succeeded" ? "done" : next.status === "uncertain" ? "failed" : next.status);
    return publicJob(next);
  }

  private async checkReadiness(url: string): Promise<OperationJob["readiness"]> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 500);
    timeout.unref();
    try {
      const response = await fetch(url, { signal: controller.signal });
      return { ready: response.status < 500, status: response.status, checkedAt: Date.now() };
    } catch (error) {
      return { ready: false, error: redact(error instanceof Error ? error.message : String(error)), checkedAt: Date.now() };
    } finally {
      clearTimeout(timeout);
    }
  }

  private load(operationId: string): OperationJob | undefined {
    const database = new StateDatabase(this.stateDir);
    try { return database.getJson<OperationJob>(JOB_NAMESPACE, operationId); }
    finally { database.close(); }
  }

  private save(job: OperationJob, status: DurableTaskRecord["status"] | OperationStatus, result?: unknown): void {
    const database = new StateDatabase(this.stateDir);
    try {
      database.setJson(JOB_NAMESPACE, job.operationId, job);
      const taskStatus: DurableTaskRecord["status"] = status === "succeeded" ? "done" : status === "uncertain" ? "failed" : status as DurableTaskRecord["status"];
      database.updateTask(job.operationId, taskStatus, result ?? { status: job.status, exitCode: job.exitCode, resultUncertain: job.resultUncertain });
    } finally { database.close(); }
  }
}
