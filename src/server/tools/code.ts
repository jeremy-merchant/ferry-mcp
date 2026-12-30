import path from "node:path";
import { z } from "zod";
import { promises as fs } from "node:fs";
import { readSlice } from "../../code/read-slice.js";
import { codeSearch } from "../../code/search.js";
import { listCommands } from "../../exec/command-runner.js";
import { gitDiffSummary, gitRepositoryStatus, gitStatus } from "../../git/git.js";
import { resolveInProject } from "../../policy/paths.js";
import { isSecretPath, redact } from "../../policy/secrets.js";
import { DomainError, ErrorCode, makeResult } from "../../types.js";
import { capInspectBundlePayload, capSearchPayload } from "../payload-reducers.js";
import { chatGptToolMeta, pathExists, READ_ONLY_ANNOTATIONS, resolveOrThrow } from "../tool-support.js";
import type { ToolHost } from "./tool-host.js";

/** Tools that find code in a project. None of them changes anything, and none of them shows files that hold secrets. */

const MAX_SEARCH_RESULTS = 200;
const INSPECT_BUNDLE_MAX_SEARCHES = 8;
const INSPECT_BUNDLE_MAX_SLICES = 8;
const INSPECT_BUNDLE_MAX_SEARCH_RESULTS = 20;
const INSPECT_BUNDLE_MAX_SLICE_LINES = 500;

export function registerCodeTools({ ctx, registerTool, run }: ToolHost): void {
  registerTool(
    "inspect_bundle",
    {
      title: "Inspect project in one bounded bundle",
      description: "Read-only bundle: project status/rules, repo diff, code searches and file slices. <=8 searches, <=8 slices, <=20 matches, <=500 lines/slice, <=64KiB output.",
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: chatGptToolMeta("Inspecting project bundle...", "Project bundle inspected"),
      inputSchema: {
        projectId: z.string(),
        includeProjectStatus: z.boolean().default(true),
        includeProjectRules: z.boolean().default(true),
        includeRepoStatus: z.boolean().default(true),
        includeRepoDiff: z.boolean().default(true),
        searches: z.array(z.object({
          query: z.string().max(2_000),
          mode: z.enum(["text", "symbol"]).optional(),
          maxResults: z.number().int().min(1).max(INSPECT_BUNDLE_MAX_SEARCH_RESULTS).optional(),
          timeoutMs: z.number().int().min(100).max(30_000).optional(),
        })).max(INSPECT_BUNDLE_MAX_SEARCHES).optional(),
        slices: z.array(z.object({
          path: z.string().max(2_000),
          start: z.number().int().min(1).optional(),
          end: z.number().int().optional(),
        })).max(INSPECT_BUNDLE_MAX_SLICES).optional(),
      },
    },
    async (input, extra) => run("inspect_bundle", input, async () => {
      const entry = await resolveOrThrow(ctx, { projectId: input.projectId });
      if ((input.searches?.length ?? 0) > INSPECT_BUNDLE_MAX_SEARCHES || (input.slices?.length ?? 0) > INSPECT_BUNDLE_MAX_SLICES) {
        throw new DomainError(ErrorCode.INVALID_INPUT, "inspect_bundle exceeds its bounded item count");
      }
      const payload: Record<string, any> = { projectId: entry.projectId, bundleTruncated: false };
      const failure = (error: unknown) => error instanceof DomainError
        ? { ok: false, code: error.code, error: redact(error.message) }
        : { ok: false, code: ErrorCode.NOT_IMPLEMENTED, error: redact(error instanceof Error ? error.message : String(error)) };

      await Promise.all([
        (async () => {
          if (input.includeProjectStatus !== false) {
            try {
              const [status, commands] = await Promise.all([gitStatus(entry.root), listCommands(entry.root)]);
              const ruleFiles: string[] = [];
              for (const candidate of ["AGENTS.md", "CLAUDE.md"]) {
                if (await pathExists(path.join(entry.root, candidate))) ruleFiles.push(candidate);
              }
              payload.projectStatus = {
                ok: true,
                branch: status.branch,
                dirtyFiles: status.dirtyFiles.filter((rel) => !isSecretPath(path.resolve(entry.root, rel))),
                staged: status.staged.filter((rel) => !isSecretPath(path.resolve(entry.root, rel))),
                packageHints: entry.packageHints ?? [], ruleFiles,
                knownCommands: commands.map((command) => command.commandId),
              };
            } catch (error) { payload.projectStatus = failure(error); }
          }
        })(),
        (async () => {
          if (input.includeProjectRules !== false) {
            try {
              const rules: Array<{ file: string; summary: string }> = [];
              for (const candidate of ["AGENTS.md", "CLAUDE.md"]) {
                const abs = await resolveInProject(entry.root, candidate, { allowSymlink: true }).catch(() => null);
                if (!abs || !(await pathExists(abs)) || isSecretPath(abs)) continue;
                const raw = await fs.readFile(abs, "utf8").catch(() => "");
                rules.push({ file: candidate, summary: redact(raw).split("\n").slice(0, 20).join("\n").slice(0, 2000) });
              }
              payload.projectRules = { ok: true, rules };
            } catch (error) { payload.projectRules = failure(error); }
          }
        })(),
        (async () => {
          if (input.includeRepoStatus !== false) {
            try {
              const status = await gitRepositoryStatus(entry.root);
              payload.repoStatus = {
                ok: true, ...status,
                dirtyFiles: status.dirtyFiles.filter((rel) => !isSecretPath(path.resolve(entry.root, rel))),
                staged: status.staged.filter((rel) => !isSecretPath(path.resolve(entry.root, rel))),
              };
            } catch (error) { payload.repoStatus = failure(error); }
          }
        })(),
        (async () => {
          if (input.includeRepoDiff !== false) {
            try {
              const diff = await gitDiffSummary(entry.root);
              payload.repoDiff = {
                ok: true,
                files: diff.files.filter((file) => !isSecretPath(path.resolve(entry.root, file.path))).map((file) => ({ path: file.path, "+": file.added, "-": file.removed })),
                summary: redact(diff.summary),
              };
            } catch (error) { payload.repoDiff = failure(error); }
          }

        })(),
        (async () => {
          payload.searches = await Promise.all((input.searches ?? []).map(async (request) => {
            if (!request.query.trim()) return { query: request.query, ok: false, code: ErrorCode.INVALID_INPUT, error: "Search query must not be empty" };
            if ((request.maxResults ?? INSPECT_BUNDLE_MAX_SEARCH_RESULTS) > INSPECT_BUNDLE_MAX_SEARCH_RESULTS) {
              return { query: request.query, ok: false, code: ErrorCode.INVALID_INPUT, error: `maxResults must be <= ${INSPECT_BUNDLE_MAX_SEARCH_RESULTS}` };
            }
            try {
              const found = await codeSearch(entry.root, request.query, request.mode, request.maxResults ?? INSPECT_BUNDLE_MAX_SEARCH_RESULTS, request.timeoutMs ?? 30_000, extra?.signal);
              const matches = found.matches
                .filter((match) => !isSecretPath(path.resolve(entry.root, match.path)))
                .map((match) => ({ ...match, snippet: redact(match.snippet) }));
              return { query: request.query, ok: true, backend: found.backend, matchCount: matches.length, matches };
            } catch (error) { return { query: request.query, ...failure(error) }; }
          }));

        })(),
        (async () => {
          payload.slices = await Promise.all((input.slices ?? []).map(async (request) => {
            try {
              if (path.isAbsolute(request.path)) throw new DomainError(ErrorCode.PATH_OUTSIDE_PROJECT, "inspect_bundle file paths must be project-relative");
              const start = request.start ?? 1;
              const end = request.end ?? start + INSPECT_BUNDLE_MAX_SLICE_LINES - 1;
              if (end < start || end - start + 1 > INSPECT_BUNDLE_MAX_SLICE_LINES) {
                throw new DomainError(ErrorCode.INVALID_INPUT, `inspect_bundle slices are limited to ${INSPECT_BUNDLE_MAX_SLICE_LINES} lines`);
              }
              const abs = await resolveInProject(entry.root, request.path, { allowSymlink: false });
              if (isSecretPath(abs)) throw new DomainError(ErrorCode.SECRET_BLOCKED, "inspect_bundle blocks secret-classified paths");
              const slice = await readSlice(entry.root, request.path, start, end, { unrestricted: false });
              return { ...slice, path: request.path, ok: true, content: redact(slice.content) };
            } catch (error) {
              const missing = (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { ok: false, code: ErrorCode.NOT_A_FILE, error: "File does not exist" } : failure(error);
              return { path: request.path, ...missing };
            }
          }));

        })(),
      ]);

      if (payload.projectStatus?.ok === true && payload.repoStatus?.ok === true) {
        delete payload.projectStatus.branch;
        delete payload.projectStatus.dirtyFiles;
        delete payload.projectStatus.staged;
      }
      if (payload.projectStatus?.ok === true && payload.projectRules?.ok === true) {
        delete payload.projectStatus.ruleFiles;
      }

      capInspectBundlePayload(payload);
      return makeResult(payload, `Inspect bundle completed: ${payload.searches.length} search(es), ${payload.slices.length} slice(s), ${payload.bundleBytes} bytes.`);
    }),
  );

  registerTool(
    "code_search",
    {
      title: "Search project code",
      description: `Search a project's files for text or a symbol. Returns path, line and the matching line, at most ${MAX_SEARCH_RESULTS}. Files that hold secrets are left out.`,
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: chatGptToolMeta("Searching project code...", "Project code search complete"),
      inputSchema: {
        projectId: z.string(),
        query: z.string(),
        mode: z.enum(["text", "symbol"]).optional(),
        maxResults: z.number().int().positive().max(MAX_SEARCH_RESULTS).optional(),
      },
    },
    async (input, extra) => run<Record<string, unknown>>("code_search", input, async () => {
      const entry = await resolveOrThrow(ctx, { projectId: input.projectId });
      const limit = input.maxResults ?? MAX_SEARCH_RESULTS;
      const found = await codeSearch(entry.root, input.query, input.mode, limit, undefined, extra?.signal);
      const matches = found.matches
        .filter((match) => !isSecretPath(path.resolve(entry.root, match.path)))
        .map((match) => ({ ...match, snippet: redact(match.snippet) }));
      const bounded = capSearchPayload(matches, found.backend);
      // At the limit the search stopped, so nobody knows how many more there are.
      const stoppedEarly = found.matches.length >= limit;
      const count = stoppedEarly ? `the first ${String(bounded.returnedMatches)}` : `${String(bounded.returnedMatches)} of ${String(bounded.totalMatches)}`;
      return makeResult(
        { ...bounded, ...(stoppedEarly ? { limitReached: true } : {}) },
        `Found ${count} match(es) via ${found.backend}${stoppedEarly || bounded.truncated ? "; narrow the query to see others." : "."}`,
      );
    }),
  );
}
