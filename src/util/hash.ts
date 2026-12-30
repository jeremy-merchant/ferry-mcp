import { createHash } from "node:crypto";

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function rangeHash(text: string): string {
  return sha256Hex(toLf(text));
}

function toLf(text: string): string {
  return text.replaceAll("\r\n", "\n");
}
