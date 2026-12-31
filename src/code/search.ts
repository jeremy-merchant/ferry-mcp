import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { DomainError, ErrorCode } from "../types.js";
import { projectPath } from "../util/project-path.js";

const HARD_MAX_RESULTS = 200;
/** Generated or vendored trees that drown out the project's own code. */
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set([".git", ".next", ".venv", "build", "dist", "node_modules", "vendor"]);
const FALLBACK_MAX_FILE_BYTES = 10 * 1024 * 1024;
const SYMBOL_CANDIDATE_MIN = 80;

interface Match {
  path: string;
  line: number;
  snippet: string;
  score?: number;
}

interface SearchResult {
  matches: Match[];
  backend: string;
}

/** The part of a ripgrep --json "match" event used here. */
interface RgMatchData {
  path: { text: string };
  line_number: number;
  lines: { text: string };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Score a candidate source line for `mode: "symbol"` so declarations and
 * definitions surface ahead of call sites, imports, and comments.
 */
export function scoreSymbolMatch(snippet: string, query: string): number {
  const trimmed = snippet.trim();
  if (!trimmed || !query) return 0;

  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("--")
  ) {
    return 1;
  }

  if (/^(?:import|from|use)\s+/.test(trimmed) || /^export\s+\{/.test(trimmed)) {
    return 2;
  }

  const escaped = escapeRegExp(query);
  const wordBoundaryEnd = /\w$/.test(query) ? "\\b" : "";
  const wordBoundaryStart = /^\w/.test(query) ? "\\b" : "";

  const topLevelDeclPatterns = [
    new RegExp(
      `^(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\*?|class|interface|type|enum|namespace)\\s+${escaped}${wordBoundaryEnd}`,
    ),
    new RegExp(`^(?:async\\s+)?(?:def|class)\\s+${escaped}${wordBoundaryEnd}`),
    new RegExp(
      `^(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?(?:unsafe\\s+)?(?:fn|struct|enum|trait|type|const|static|mod)\\s+${escaped}${wordBoundaryEnd}`,
    ),
    new RegExp(`^func\\s+(?:\\([^)]*\\)\\s+)?${escaped}${wordBoundaryEnd}`),
    new RegExp(
      `^(?:(?:public|private|protected|internal|fileprivate|open|static|final|override|abstract|virtual|sealed|async|partial)\\s+)*(?:class|struct|interface|protocol|enum|func|actor|record)\\s+${escaped}${wordBoundaryEnd}`,
    ),
  ];
  if (topLevelDeclPatterns.some((pattern) => pattern.test(trimmed))) {
    return 100;
  }

  const bindingOrMethodPatterns = [
    new RegExp(`^(?:export\\s+)?(?:const|let|var)\\s+${escaped}${wordBoundaryEnd}\\s*[:=]`),
    new RegExp(
      `^(?:(?:public|private|protected|readonly|static|async|get|set|override)\\s+)*${escaped}${wordBoundaryEnd}\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*(?::\\s*[^=;{]+)?\\s*\\{`,
    ),
  ];
  if (bindingOrMethodPatterns.some((pattern) => pattern.test(trimmed))) {
    return 80;
  }

  const exactWordPattern = new RegExp(`${wordBoundaryStart}${escaped}${wordBoundaryEnd}`);
  if (exactWordPattern.test(trimmed)) {
    return 40;
  }

  return 10;
}

export function rankSymbolMatches(matches: Match[], query: string, cap: number): Match[] {
  return matches
    .map((match, index) => ({
      match: { ...match, score: scoreSymbolMatch(match.snippet, query) },
      index,
    }))
    .sort((a, b) => (b.match.score ?? 0) - (a.match.score ?? 0) || a.index - b.index)
    .slice(0, cap)
    .map((entry) => entry.match);
}

/**
 * Searches the project's text. The query is a regular expression; when
 * ripgrep is missing or rejects it, plain text is searched instead.
 */
export async function codeSearch(
  root: string,
  query: string,
  mode?: string,
  maxResults = HARD_MAX_RESULTS,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<SearchResult> {
  const realRoot = await fs.realpath(root).catch(() => {
    throw new DomainError(ErrorCode.PATH_OUTSIDE_PROJECT, "project root does not exist", { root });
  });
  if (query === "") return { matches: [], backend: "ripgrep" };
  const wanted = Number.isNaN(maxResults) ? HARD_MAX_RESULTS : Math.trunc(maxResults);
  const cap = Math.min(HARD_MAX_RESULTS, Math.max(1, wanted));

  const startedAt = Date.now();
  const isSymbolMode = mode === "symbol";
  const fetchCap = isSymbolMode
    ? Math.min(HARD_MAX_RESULTS, Math.max(cap * 4, SYMBOL_CANDIDATE_MIN))
    : cap;

  const rgResult = await tryRipgrep(realRoot, query, fetchCap, timeoutMs, signal);
  if (rgResult) {
    if (isSymbolMode) {
      return {
        matches: rankSymbolMatches(rgResult.matches, query, cap),
        backend: "ripgrep-symbol",
      };
    }
    return rgResult;
  }

  const deadline = startedAt + timeoutMs;
  const matches = await jsFallbackSearch(realRoot, query, fetchCap, deadline, signal);
  if (isSymbolMode) {
    return {
      matches: rankSymbolMatches(matches, query, cap),
      backend: "ripgrep-js-fallback-symbol",
    };
  }
  return { matches, backend: "ripgrep-js-fallback" };
}

/** Null means ripgrep could not answer, as opposed to finding nothing. */
async function tryRipgrep(
  root: string,
  query: string,
  cap: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<SearchResult | null> {
  const excluded = [...SKIPPED_DIRECTORIES].flatMap((name) => ["--glob", "!**/" + name + "/**"]);
  const args = ["--no-config", "--json", ...excluded, "--regexp", query, "--", "."];
  try {
    return { matches: await streamRipgrep(args, root, cap, timeoutMs, signal), backend: "ripgrep" };
  } catch (error) {
    const { code } = error as { code?: string | number };
    if (code === 1) return { matches: [], backend: "ripgrep" };
    if (code === "ECANCELLED") {
      throw new DomainError(ErrorCode.CANCELLED, "Search cancelled");
    }
    if (code === "ETIMEDOUT") {
      throw new DomainError(ErrorCode.TIMEOUT, `Search exceeded ${timeoutMs}ms`);
    }
    return null;
  }
}

function streamRipgrep(args: string[], root: string, cap: number, timeoutMs: number, signal?: AbortSignal): Promise<Match[]> {
  return new Promise((resolve, reject) => {
    const child = spawn("rg", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    const lines = readline.createInterface({ input: child.stdout });
    const matches: Match[] = [];
    let stoppedAtCap = false;
    let timedOut = false;
    let cancelled = signal?.aborted ?? false;
    const cancel = () => {
      cancelled = true;
      lines.close();
      child.kill();
    };
    signal?.addEventListener("abort", cancel, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      lines.close();
      child.kill();
    }, timeoutMs);
    lines.on("line", (line) => {
      if (stoppedAtCap || !line.trim()) return;
      try {
        const obj = JSON.parse(line) as { type?: string; data?: RgMatchData };
        if (obj.type !== "match" || !obj.data) return;
        matches.push({
          path: projectPath(root, path.resolve(root, obj.data.path.text)),
          line: obj.data.line_number,
          snippet: obj.data.lines.text.replace(/\r?\n$/, ""),
        });
        if (matches.length === cap) {
          stoppedAtCap = true;
          lines.close();
          child.kill();
        }
      } catch {
        // Ignore non-JSON diagnostics and continue streaming valid events.
      }
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
      lines.close();
      if (cancelled) reject(Object.assign(new Error("ripgrep cancelled"), { code: "ECANCELLED" }));
      else if (timedOut) reject(Object.assign(new Error(`ripgrep exceeded ${timeoutMs}ms`), { code: "ETIMEDOUT" }));
      else if (stoppedAtCap || code === 0) resolve(matches);
      else reject(Object.assign(new Error(`ripgrep exited ${code ?? "unknown"}`), { code }));
    });
  });
}

async function jsFallbackSearch(
  root: string,
  query: string,
  cap: number,
  deadline: number,
  signal?: AbortSignal,
): Promise<Match[]> {
  const matches: Match[] = [];
  for await (const file of projectFiles(root)) {
    if (signal?.aborted) throw new DomainError(ErrorCode.CANCELLED, "Search cancelled");
    if (Date.now() >= deadline) throw new DomainError(ErrorCode.TIMEOUT, "Search ran out of time");
    const info = await fs.stat(file).catch(() => undefined);
    if (!info || info.size > FALLBACK_MAX_FILE_BYTES) continue;
    const content = await fs.readFile(file, "utf8").catch(() => "");
    if (!content.includes(query) || content.includes("\0")) continue;
    for (const [index, line] of content.split("\n").entries()) {
      if (!line.includes(query)) continue;
      matches.push({ path: projectPath(root, file), line: index + 1, snippet: line.trim().slice(0, 400) });
      if (matches.length === cap) return matches;
    }
  }
  return matches;
}

/** Regular files in name order. Hidden ones are left out, as ripgrep does. Links are skipped, so the walk ends and stays inside. */
async function* projectFiles(directory: string): AsyncGenerator<string> {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  entries.sort((left, right) => (left.name < right.name ? -1 : 1));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const file = path.join(directory, entry.name);
    if (entry.isFile()) yield file;
    else if (entry.isDirectory() && !SKIPPED_DIRECTORIES.has(entry.name)) yield* projectFiles(file);
  }
}
