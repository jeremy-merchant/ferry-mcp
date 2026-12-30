import { promises as fs } from "node:fs";
import type { ToolContent, ToolResult } from "../types.js";

/** All pictures of one answer together, as text. The whole answer has to stay below MAX_ANSWER_BYTES. */
const MAX_PICTURES_LENGTH = 440 * 1024;

/** Puts pictures into an answer, as far as there is room. The files stay where they are. */
export async function withPictures<T extends Record<string, unknown>>(result: ToolResult<T>, files: readonly string[]): Promise<ToolResult<T>> {
  const pictures: ToolContent[] = [];
  let room = MAX_PICTURES_LENGTH;
  for (const file of files) {
    const data = await fs.readFile(file, "base64").catch(() => "");
    if (!data || data.length > room) continue;
    room -= data.length;
    pictures.push({ type: "image", data, mimeType: /\.jpe?g$/iu.test(file) ? "image/jpeg" : "image/png" });
  }
  return { ...result, content: [...result.content, ...pictures] };
}
