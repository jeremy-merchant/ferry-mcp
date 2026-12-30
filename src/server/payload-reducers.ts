import { modelBytes, truncateUtf8 } from "./tool-result.js";

export const INSPECT_BUNDLE_MAX_SLICE_BYTES = 16 * 1024;
export const INSPECT_BUNDLE_MAX_MODEL_BYTES = 60 * 1024;
// Leave a little room for the receipt that every answer carries.
export const CODE_SEARCH_PAYLOAD_BUDGET = 60 * 1024;
export const FILE_READ_SLICES_PAYLOAD_BUDGET = 120 * 1024;

export function capSearchPayload(matches: Array<Record<string, unknown>>, backend: string): Record<string, unknown> {
  const totalMatches = matches.length;
  const returned = [...matches];
  const payload = () => ({
    matches: returned,
    backend,
    totalMatches,
    returnedMatches: returned.length,
    truncated: returned.length < totalMatches,
  });
  while (returned.length > 0 && modelBytes(payload()) > CODE_SEARCH_PAYLOAD_BUDGET) returned.pop();
  return payload();
}

export function capFileReadSlicesPayload(payload: Record<string, any>): Record<string, any> {
  let aggregateTruncated = false;
  const exactPaths = new Map<number, string>();
  for (let index = 0; index < (payload.slices?.length ?? 0); index += 1) {
    const slice = payload.slices[index];
    if (typeof slice?.path === "string") exactPaths.set(index, slice.path);
    for (const key of ["path", "error"] as const) {
      if (typeof slice?.[key] !== "string") continue;
      const bounded = truncateUtf8(slice[key], 2 * 1024);
      slice[key] = bounded.text;
      if (bounded.truncated) {
        slice[`${key}Truncated`] = true;
        aggregateTruncated = true;
      }
    }
  }
  const currentBytes = () => modelBytes({ ...payload, aggregateTruncated });
  for (let index = (payload.slices?.length ?? 0) - 1; index >= 0 && currentBytes() > FILE_READ_SLICES_PAYLOAD_BUDGET; index -= 1) {
    const slice = payload.slices[index];
    if (typeof slice?.content !== "string" || slice.content.length === 0) continue;
    slice.content = "[aggregate payload truncated; request this slice separately]";
    slice.aggregateContentTruncated = true;
    const exactPath = exactPaths.get(index);
    if (exactPath) {
      slice.continuation = {
        tool: "file_read_slice",
        path: exactPath,
        ...(typeof slice.start === "number" ? { start: slice.start } : {}),
        ...(typeof slice.end === "number" ? { end: slice.end } : {}),
      };
    }
    aggregateTruncated = true;
  }
  for (let index = (payload.slices?.length ?? 0) - 1; index >= 0 && currentBytes() > FILE_READ_SLICES_PAYLOAD_BUDGET; index -= 1) {
    const slice = payload.slices[index];
    if (!slice?.continuation) continue;
    delete slice.continuation;
    slice.continuationOmitted = true;
    slice.continuationOmittedReason = "exact_path_exceeds_aggregate_budget";
    aggregateTruncated = true;
  }
  for (let index = (payload.slices?.length ?? 0) - 1; index >= 0 && currentBytes() > FILE_READ_SLICES_PAYLOAD_BUDGET; index -= 1) {
    const slice = payload.slices[index] ?? {};
    payload.slices[index] = {
      ...(typeof slice.path === "string" ? { path: slice.path } : {}),
      ...(typeof slice.ok === "boolean" ? { ok: slice.ok } : {}),
      ...(typeof slice.code === "string" ? { code: slice.code } : {}),
      ...(typeof slice.error === "string" ? { error: slice.error } : {}),
      ...(typeof slice.start === "number" ? { start: slice.start } : {}),
      ...(typeof slice.end === "number" ? { end: slice.end } : {}),
      ...(typeof slice.totalLines === "number" ? { totalLines: slice.totalLines } : {}),
      ...(typeof slice.nextOffset === "number" ? { nextOffset: slice.nextOffset } : {}),
      ...(slice.continuation ? { continuation: slice.continuation } : {}),
      ...(slice.continuationOmitted === true ? {
        continuationOmitted: true,
        continuationOmittedReason: slice.continuationOmittedReason,
      } : {}),
      truncated: true,
      aggregateMetadataTruncated: true,
    };
    aggregateTruncated = true;
  }
  payload.aggregateTruncated = aggregateTruncated;
  return payload;
}

export function capInspectBundlePayload(payload: Record<string, any>): Record<string, any> {
  let truncated = Boolean(payload.bundleTruncated);
  for (const search of payload.searches ?? []) {
    if (!Array.isArray(search.matches)) continue;
    for (const match of search.matches) {
      if (typeof match.snippet !== "string") continue;
      const next = truncateUtf8(match.snippet, 512);
      match.snippet = next.text;
      truncated ||= next.truncated;
    }
  }
  for (const slice of payload.slices ?? []) {
    if (typeof slice.content !== "string") continue;
    const next = truncateUtf8(slice.content, INSPECT_BUNDLE_MAX_SLICE_BYTES);
    slice.content = next.text;
    slice.bundleContentTruncated = next.truncated;
    truncated ||= next.truncated;
  }

  const currentBytes = () => modelBytes({ ...payload, bundleTruncated: truncated, bundleBytes: 0 });
  if (currentBytes() > INSPECT_BUNDLE_MAX_MODEL_BYTES) truncated = true;

  // Drop bulky search matches from the tail first while preserving one result
  // object per requested search and the input order.
  let progress = true;
  while (currentBytes() > INSPECT_BUNDLE_MAX_MODEL_BYTES && progress) {
    progress = false;
    for (let index = (payload.searches?.length ?? 0) - 1; index >= 0 && currentBytes() > INSPECT_BUNDLE_MAX_MODEL_BYTES; index -= 1) {
      const search = payload.searches[index];
      if (!Array.isArray(search?.matches) || search.matches.length === 0) continue;
      search.matches.pop();
      search.matchesTruncated = true;
      progress = true;
    }
  }

  // Then shrink slice bodies while retaining hashes/ranges/errors.
  for (let limit = 8 * 1024; currentBytes() > INSPECT_BUNDLE_MAX_MODEL_BYTES && limit >= 256; limit = Math.floor(limit / 2)) {
    for (let index = (payload.slices?.length ?? 0) - 1; index >= 0; index -= 1) {
      const slice = payload.slices[index];
      if (typeof slice?.content !== "string") continue;
      const next = truncateUtf8(slice.content, limit);
      if (next.truncated) {
        slice.content = next.text;
        slice.bundleContentTruncated = true;
        truncated = true;
      }
      if (currentBytes() <= INSPECT_BUNDLE_MAX_MODEL_BYTES) break;
    }
  }

  // Large repository metadata is bounded last. This never removes the section
  // itself or per-item error identity.
  for (const section of [payload.projectStatus, payload.repoStatus]) {
    for (const key of ["dirtyFiles", "staged", "knownCommands"]) {
      if (Array.isArray(section?.[key]) && section[key].length > 100) {
        section[key] = section[key].slice(0, 100);
        section[`${key}Truncated`] = true;
        truncated = true;
      }
    }
  }
  if (Array.isArray(payload.repoDiff?.files) && payload.repoDiff.files.length > 100) {
    payload.repoDiff.files = payload.repoDiff.files.slice(0, 100);
    payload.repoDiff.filesTruncated = true;
    truncated = true;
  }

  // Absolute final fallback: keep section identity and bounded diagnostics,
  // never exceed the model-visible envelope.
  if (currentBytes() > INSPECT_BUNDLE_MAX_MODEL_BYTES) {
    for (const slice of payload.slices ?? []) {
      if (typeof slice?.content === "string") { slice.content = "[aggregate payload truncated]"; slice.bundleContentTruncated = true; }
    }
    for (const search of payload.searches ?? []) {
      if (Array.isArray(search?.matches) && search.matches.length > 0) { search.matchCount = search.matches.length; search.matches = []; search.matchesTruncated = true; }
    }
    truncated = true;
  }

  if (currentBytes() > INSPECT_BUNDLE_MAX_MODEL_BYTES) {
    const compactStatus = (section: Record<string, any> | undefined) => section
      ? {
          ok: section.ok !== false,
          truncated: true,
          branch: typeof section.branch === "string" ? truncateUtf8(section.branch, 512).text : undefined,
          syncState: typeof section.syncState === "string" ? truncateUtf8(section.syncState, 256).text : undefined,
          dirtyFileCount: Array.isArray(section.dirtyFiles) ? section.dirtyFiles.length : undefined,
          stagedCount: Array.isArray(section.staged) ? section.staged.length : undefined,
          knownCommandCount: Array.isArray(section.knownCommands) ? section.knownCommands.length : undefined,
          code: section.code,
          error: typeof section.error === "string" ? truncateUtf8(section.error, 512).text : undefined,
        }
      : undefined;
    payload.projectStatus = compactStatus(payload.projectStatus);
    payload.repoStatus = compactStatus(payload.repoStatus);
    if (payload.projectRules) {
      payload.projectRules = {
        ok: payload.projectRules.ok !== false,
        truncated: true,
        rules: Array.isArray(payload.projectRules.rules)
          ? payload.projectRules.rules.slice(0, 20).map((rule: Record<string, unknown>) => ({ file: truncateUtf8(String(rule.file ?? ""), 512).text }))
          : [],
      };
    }
    if (payload.repoDiff) {
      payload.repoDiff = {
        ok: payload.repoDiff.ok !== false,
        truncated: true,
        fileCount: Array.isArray(payload.repoDiff.files) ? payload.repoDiff.files.length : undefined,
        summary: typeof payload.repoDiff.summary === "string" ? truncateUtf8(payload.repoDiff.summary, 1_024).text : undefined,
        code: payload.repoDiff.code,
        error: typeof payload.repoDiff.error === "string" ? truncateUtf8(payload.repoDiff.error, 512).text : undefined,
      };
    }
    truncated = true;
  }

  payload.bundleTruncated = truncated;
  payload.bundleBytes = modelBytes({ ...payload, bundleBytes: 0 });
  return payload;
}
