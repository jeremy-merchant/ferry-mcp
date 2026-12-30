import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertModelToolDeadline, currentModelToolDeadline, MODEL_TOOL_MAX_BUDGET_MS, MODEL_TOOL_TRANSPORT_SAFE_BUDGET_MS, runWithModelToolDeadline,
  withinModelToolDeadline, type ModelToolDeadlineOptions,
} from "./model-tool-deadline.js";

const setting = (value: string | undefined) => vi.stubEnv("FERRY_MODEL_TOOL_DEADLINE_MS", value);
const budget = (options?: ModelToolDeadlineOptions) => runWithModelToolDeadline(({ startedAt, expiresAt }) => expiresAt - startedAt, options);

beforeEach(() => { setting(undefined); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("the time limit of a tool call", () => {
  it("is a minute, or what the caller asked for, but never longer than a chat app waits", async () => {
    expect(await budget()).toBe(60_000);
    expect(await budget({ requestedBudgetMs: 45_000, defaultBudgetMs: 30_000 })).toBe(45_000);
    expect(await budget({ requestedBudgetMs: MODEL_TOOL_MAX_BUDGET_MS })).toBe(MODEL_TOOL_TRANSPORT_SAFE_BUDGET_MS);
  });

  it("can be made shorter with the setting, never longer", async () => {
    setting("50");
    expect(await budget({ requestedBudgetMs: 60_000 })).toBe(50);
    setting(String(MODEL_TOOL_MAX_BUDGET_MS));
    expect(await budget({ requestedBudgetMs: MODEL_TOOL_MAX_BUDGET_MS })).toBe(MODEL_TOOL_TRANSPORT_SAFE_BUDGET_MS);
  });

  it("is shared by everything that happens inside the call", async () => {
    setting("60");
    await runWithModelToolDeadline(async (outer) => {
      await runWithModelToolDeadline((inner) => {
        expect(inner).toBe(outer);
        expect(currentModelToolDeadline()).toBe(outer);
      });
      await expect(withinModelToolDeadline(new Promise((done) => setTimeout(done, 500)), "nested")).rejects.toMatchObject({ code: "TOOL_DEADLINE_EXCEEDED" });
      expect(() => assertModelToolDeadline("before anything else starts")).toThrow(/deadline exceeded/iu);
    });
  });
});
