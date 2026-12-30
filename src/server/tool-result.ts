import type { ToolResult } from "../types.js";

/** The answer as the MCP SDK sends it. */
export interface CallToolResultLike {
  content: ToolResult["content"];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Chat apps drop an answer that is larger than this, or lose the rest of the conversation to it. */
export const MAX_ANSWER_BYTES = 512 * 1024;

/** Limits to try, one after the other, until an answer fits: characters per text, items per list. */
const LIMITS = [[64 * 1024, 64], [16 * 1024, 32], [4 * 1024, 16], [512, 8]] as const;
const MAX_DEPTH = 12;
/** What a client needs to go on, however little room is left. */
const ALWAYS_KEPT = ["ferryToolCall", "ok", "status", "code", "error", "operationId", "projectId", "browserSessionId", "commandExitCode", "resultUncertain"];

export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return { text, truncated: false };
  const marker = "\n[truncated]";
  let end = Math.min(buffer.length, Math.max(0, maxBytes - Buffer.byteLength(marker, "utf8")));
  // Not in the middle of a character.
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1;
  return { text: buffer.subarray(0, end).toString("utf8") + marker, truncated: true };
}

export function modelBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

const answerBytes = ({ content, structuredContent }: CallToolResultLike): number => modelBytes({ content, structuredContent });

function shorten(value: unknown, maxText: number, maxItems: number, depth = 0): unknown {
  if (typeof value === "string") return truncateUtf8(value, maxText).text;
  if (Array.isArray(value)) return value.slice(0, maxItems).map((item) => shorten(item, maxText, maxItems, depth + 1));
  if (typeof value !== "object" || value === null) return value;
  if (depth > MAX_DEPTH) return "[left out]";
  return Object.fromEntries(Object.entries(value).map(([name, member]) => [name, shorten(member, maxText, maxItems, depth + 1)]));
}

/** Cuts an answer that is too large. What the tool did does not change, only how much of it is shown. */
export function limitAnswer(result: CallToolResultLike): CallToolResultLike {
  if (answerBytes(result) <= MAX_ANSWER_BYTES) return result;
  for (const [maxText, maxItems] of LIMITS) {
    const cut: CallToolResultLike = {
      ...result,
      // A cut picture is no picture, so it goes entirely.
      content: result.content.slice(0, maxItems).map((item) => item.type === "image" && item.data.length > maxText
        ? { type: "text", text: "[This picture is too large for the answer]" }
        : shorten(item, maxText, maxItems) as ToolResult["content"][number]),
      structuredContent: { ...shorten(result.structuredContent, maxText, maxItems) as Record<string, unknown>, truncated: true },
    };
    if (answerBytes(cut) <= MAX_ANSWER_BYTES) return cut;
  }
  const kept = Object.entries(result.structuredContent).filter(([name]) => ALWAYS_KEPT.includes(name));
  return {
    ...result,
    content: [{ type: "text", text: "The answer was too large to show. Ask for a smaller part. What the tool did is not affected." }],
    structuredContent: { ...shorten(Object.fromEntries(kept), 2 * 1024, 16) as Record<string, unknown>, truncated: true },
  };
}

/**
 * Many clients show their model only the text of an answer. For those the data goes into the text too, as the MCP
 * specification recommends.
 */
export function withTextCopy(result: CallToolResultLike): CallToolResultLike {
  const [first, ...others] = result.content;
  const summary = first?.type === "text" ? first.text : "";
  const { ferryToolCall: _receipt, ...data } = result.structuredContent;
  if (Object.keys(data).length === 0) return result;
  const rest = first?.type === "text" ? others : result.content;
  for (const [maxText, maxItems] of [[Infinity, Infinity], ...LIMITS] as const) {
    const copy = shorten(data, maxText, maxItems);
    const full: CallToolResultLike = { ...result, content: [{ type: "text", text: summary + "\n\n" + JSON.stringify(copy) }, ...rest] };
    if (answerBytes(full) <= MAX_ANSWER_BYTES) return full;
  }
  return result;
}
