import { lstat, readFile } from "node:fs/promises";
import { resolveInProject } from "../policy/paths.js";
import { DomainError, ErrorCode } from "../types.js";
import { rangeHash } from "../util/hash.js";
import { hostPath } from "./host-path.js";

export const READ_SLICE_MAX_LINES = 2000;
export const READ_SLICE_MAX_BYTES = 50 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

type ReadSliceTruncationReason = "lines" | "bytes";

interface ReadSlice {
  path: string;
  start: number;
  end: number;
  /** Each line as number, tab, text. */
  content: string;
  /** Digest of the returned lines, without their numbers. */
  rangeHash: string;
  /** Digest of the whole file: what file_apply_patch checks before editing. */
  fileHash: string;
  eol: string;
  totalLines: number;
  truncated: boolean;
  truncatedBy: ReadSliceTruncationReason | null;
  /** The last line returned, when there is more to read. */
  nextOffset: number | null;
  outputBytes: number;
  firstLineExceedsLimit: boolean;
  maxLines: number;
  maxBytes: number;
}

/** Reads part of a text file, never cutting a line to fit the limits. */
export async function readSlice(
  root: string,
  rel: string,
  start?: number,
  end?: number,
  options: { unrestricted?: boolean } = {},
): Promise<ReadSlice> {
  if (rel.includes("\0")) {
    throw new DomainError(ErrorCode.NULLBYTE_REJECTED, "Path contains a null byte");
  }
  const abs = options.unrestricted ? hostPath(root, rel) : await resolveInProject(root, rel);
  const info = await lstat(abs);
  if (!info.isFile()) throw new DomainError(ErrorCode.NOT_A_FILE, "Not a regular file: " + rel, { path: rel });
  if (info.size > MAX_FILE_BYTES) {
    throw new DomainError(ErrorCode.FILE_TOO_LARGE, "File exceeds " + MAX_FILE_BYTES + " bytes", { path: rel, size: info.size });
  }

  const raw = await readFile(abs, "utf8");
  const text = raw.replaceAll("\r\n", "\n");
  const lines = text.split("\n");
  const first = Math.max(1, wholeNumber(start, 1));
  const last = Math.min(lines.length, wholeNumber(end, lines.length));

  const kept: string[] = [];
  let outputBytes = 0;
  let truncatedBy: ReadSliceTruncationReason | null = null;
  for (let number = first; number <= last; number++) {
    if (kept.length === READ_SLICE_MAX_LINES) {
      truncatedBy = "lines";
      break;
    }
    const line = lines[number - 1]!;
    const cost = Buffer.byteLength(number + "\t" + line) + (kept.length > 0 ? 1 : 0);
    if (outputBytes + cost > READ_SLICE_MAX_BYTES) {
      truncatedBy = "bytes";
      break;
    }
    kept.push(line);
    outputBytes += cost;
  }

  const lastKept = first + kept.length - 1;
  return {
    path: rel,
    start: first,
    end: lastKept,
    content: kept.map((line, index) => first + index + "\t" + line).join("\n"),
    rangeHash: rangeHash(kept.join("\n")),
    fileHash: rangeHash(text),
    eol: raw.includes("\r\n") ? "crlf" : "lf",
    totalLines: lines.length,
    truncated: truncatedBy !== null,
    truncatedBy,
    nextOffset: truncatedBy !== null && kept.length > 0 ? lastKept : null,
    outputBytes,
    firstLineExceedsLimit: truncatedBy === "bytes" && kept.length === 0,
    maxLines: READ_SLICE_MAX_LINES,
    maxBytes: READ_SLICE_MAX_BYTES,
  };
}

function wholeNumber(value: number | undefined, fallback: number): number {
  return value === undefined || value === null || Number.isNaN(value) ? fallback : Math.trunc(value);
}
