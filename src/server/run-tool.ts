import { randomUUID } from "node:crypto";
import {
  isModelToolDeadlineError, MODEL_TOOL_COLLECT_CLEANUP_GRACE_MS, MODEL_TOOL_COMMAND_CLEANUP_GRACE_MS, MODEL_TOOL_DEFAULT_BUDGET_MS,
  runWithModelToolDeadline, withinModelToolDeadline, type ModelToolDeadlineOptions,
} from "../model-tool-deadline.js";
import { makeResult, type ToolContext, type ToolResult } from "../types.js";
import { mapError, redactUnknown } from "./tool-support.js";
import { truncateUtf8, type CallToolResultLike } from "./tool-result.js";

/** The audit log says what was asked. It does not need whole files. */
const LOGGED_TEXT_BYTES = 2_000;

/**
 * Runs one tool call: it is written to the audit log, it has a time limit, and its errors become answers, because a
 * client can only show an answer. Every answer carries a receipt, so that a model cannot take work for done that
 * never reached this computer.
 */
export async function runTool(
  ctx: ToolContext,
  tool: string,
  input: unknown,
  handler: () => Promise<ToolResult<Record<string, unknown>>>,
): Promise<CallToolResultLike> {
  const toolCallId = randomUUID();
  const log = (type: string, fields: Record<string, unknown> = {}) => ctx.ledger.append({
    type, tool, toolCallId, remote: ctx.remote === true, ...(ctx.runtime ? { sessionId: ctx.runtime.sessionId } : {}), ...fields,
  });
  await log("tool.call.started", { input: loggable(input) });
  const { content, structuredContent, isError, _meta } = await runWithModelToolDeadline(async () => {
    try {
      const result = await withinModelToolDeadline(handler(), "tool:" + tool);
      const { commandExitCode: exitCode } = result.structuredContent;
      await log("tool.call.completed", { ok: succeeded(result), ...(exitCode === undefined ? {} : { exitCode }) });
      return result;
    } catch (error) {
      const result = isModelToolDeadlineError(error)
        // The work goes on, because it cannot be called back. So nobody may take this for "not done".
        ? makeResult({ code: error.code, error: error.message, resultUncertain: true }, "The time is up. The work may still finish, so look before you repeat it.", true)
        : mapError(error);
      const { code, error: message } = result.structuredContent;
      await log("tool.call.failed", { code, error: message });
      return result as ToolResult<Record<string, unknown>>;
    }
  }, timeLimit(tool, input));
  return {
    content,
    structuredContent: {
      ...structuredContent,
      ferryToolCall: { tool, ok: succeeded({ structuredContent, content, isError }), toolCallId, at: new Date().toISOString() },
    },
    ...(isError ? { isError } : {}),
    ...(_meta ? { _meta } : {}),
  };
}

function succeeded({ structuredContent, isError }: ToolResult<Record<string, unknown>>): boolean {
  return typeof structuredContent.commandSuccess === "boolean" ? structuredContent.commandSuccess : isError !== true;
}

function loggable(input: unknown): unknown {
  return JSON.parse(JSON.stringify(redactUnknown(input) ?? null), (_name, value: unknown) =>
    typeof value === "string" ? truncateUtf8(value, LOGGED_TEXT_BYTES).text : value);
}

/** How long a call may take: what the caller asked for, plus the time to clean up. */
function timeLimit(tool: string, input: unknown): ModelToolDeadlineOptions {
  const { timeoutSec, timeoutMs, kind, intent } = (input ?? {}) as { timeoutSec?: number; timeoutMs?: number; kind?: string; intent?: { expectedDurationSec?: number } };
  const seconds = (value: number | undefined, grace: number): ModelToolDeadlineOptions => ({
    requestedBudgetMs: value === undefined ? undefined : value * 1_000 + grace, defaultBudgetMs: 30_000 + grace,
  });
  if (tool === "command_run" && kind === undefined) return seconds(intent?.expectedDurationSec, MODEL_TOOL_COMMAND_CLEANUP_GRACE_MS);
  if (tool === "command_run" || tool === "command_collect") return seconds(timeoutSec, MODEL_TOOL_COLLECT_CLEANUP_GRACE_MS);
  if (tool === "local_shell_run") return { requestedBudgetMs: timeoutSec === undefined ? undefined : timeoutSec * 1_000, defaultBudgetMs: 60_000 };
  if (tool.startsWith("browser_")) return { requestedBudgetMs: timeoutMs, defaultBudgetMs: 30_000 };
  return { defaultBudgetMs: MODEL_TOOL_DEFAULT_BUDGET_MS };
}
