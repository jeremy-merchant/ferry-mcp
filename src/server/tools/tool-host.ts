import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolContext, ToolResult } from "../../types.js";
import type { CallToolResultLike } from "../tool-result.js";

/** What a group of tools gets from the server that offers them. */
export interface ToolHost {
  ctx: ToolContext;
  registerTool: McpServer["registerTool"];
  /** Runs a handler: time limit, audit log, receipt, and errors as answers. `input` is what the log may show. */
  run: <T extends Record<string, unknown>>(toolName: string, input: unknown, handler: () => Promise<ToolResult<T>>) => Promise<CallToolResultLike>;
}
