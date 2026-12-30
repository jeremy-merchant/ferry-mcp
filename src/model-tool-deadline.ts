import { AsyncLocalStorage } from "node:async_hooks";

export const MODEL_TOOL_MAX_BUDGET_MS = 30 * 60 * 1_000;
export const MODEL_TOOL_DEFAULT_BUDGET_MS = 60_000;
// ChatGPT's MCP transport has been observed closing an otherwise healthy
// in-flight request at roughly 125 seconds. Keep every model-facing request
// comfortably below that boundary so Ferry can return a deterministic
// TOOL_DEADLINE_EXCEEDED result while any already-started effect remains
// reconcilable on the host. Long work belongs on durable operation surfaces.
export const MODEL_TOOL_TRANSPORT_SAFE_BUDGET_MS = 100_000;
export const MODEL_TOOL_SYNC_MAX_TIMEOUT_SEC = 30 * 60;
export const MODEL_TOOL_COARSE_MAX_TIMEOUT_SEC = 30 * 60;
export const MODEL_TOOL_COLLECT_CLEANUP_GRACE_MS = 2_000;
export const MODEL_TOOL_COMMAND_CLEANUP_GRACE_MS = 30_000;
export const MODEL_TOOL_BROWSER_MAX_TIMEOUT_MS = 120_000;
const MODEL_TOOL_MIN_BUDGET_MS = 10;

export interface ModelToolDeadlineOptions {
  requestedBudgetMs?: number;
  defaultBudgetMs?: number;
  maxBudgetMs?: number;
}

export interface ModelToolDeadlineState {
  readonly startedAt: number;
  readonly expiresAt: number;
}

const storage = new AsyncLocalStorage<ModelToolDeadlineState>();

function positiveBudgetMs(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.max(MODEL_TOOL_MIN_BUDGET_MS, Math.floor(value));
}

function configuredBudgetMs(options: ModelToolDeadlineOptions): number {
  const requested = positiveBudgetMs(options.requestedBudgetMs);
  const fallback = positiveBudgetMs(options.defaultBudgetMs) ?? MODEL_TOOL_DEFAULT_BUDGET_MS;
  const maximum = positiveBudgetMs(options.maxBudgetMs) ?? MODEL_TOOL_MAX_BUDGET_MS;
  const base = Math.min(
    requested ?? fallback,
    maximum,
    MODEL_TOOL_TRANSPORT_SAFE_BUDGET_MS,
  );
  const raw = process.env.FERRY_MODEL_TOOL_DEADLINE_MS?.trim();
  if (!raw) return base;
  const parsed = Number(raw);
  const administrativeCap = positiveBudgetMs(parsed);
  if (administrativeCap === undefined) return base;
  return Math.min(
    base,
    administrativeCap,
    maximum,
    MODEL_TOOL_TRANSPORT_SAFE_BUDGET_MS,
  );
}

export class ModelToolDeadlineError extends Error {
  readonly code = "TOOL_DEADLINE_EXCEEDED";
  constructor(readonly stage: string, readonly deadline: ModelToolDeadlineState) {
    super(`Ferry model-facing tool deadline exceeded during ${stage}`);
    this.name = "ModelToolDeadlineError";
  }
}

export function isModelToolDeadlineError(error: unknown): error is ModelToolDeadlineError {
  return error instanceof ModelToolDeadlineError;
}

export function currentModelToolDeadline(): ModelToolDeadlineState | undefined {
  return storage.getStore();
}

export async function runWithModelToolDeadline<T>(
  operation: (deadline: ModelToolDeadlineState) => Promise<T> | T,
  options: ModelToolDeadlineOptions = {},
): Promise<T> {
  const inherited = storage.getStore();
  if (inherited) return await operation(inherited);
  const startedAt = Date.now();
  const deadline: ModelToolDeadlineState = {
    startedAt,
    expiresAt: startedAt + configuredBudgetMs(options),
  };
  return await storage.run(deadline, async () => await operation(deadline));
}

export function assertModelToolDeadline(stage: string): ModelToolDeadlineState | undefined {
  const deadline = storage.getStore();
  if (deadline && Date.now() >= deadline.expiresAt) throw new ModelToolDeadlineError(stage, deadline);
  return deadline;
}

export async function withinModelToolDeadline<T>(promise: PromiseLike<T>, stage: string): Promise<T> {
  const deadline = storage.getStore();
  if (!deadline) return await promise;
  const remainingMs = deadline.expiresAt - Date.now();
  if (remainingMs <= 0) throw new ModelToolDeadlineError(stage, deadline);
  const operation = Promise.resolve(promise);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ModelToolDeadlineError(stage, deadline)), remainingMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
