import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "./ledger.js";

let dir: string;
let ledger: Ledger;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "ferry-ledger-"));
  ledger = new Ledger(dir);
});

afterEach(async () => {
  vi.useRealTimers();
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("the audit log", () => {
  it("keeps events in order, with the time, also for the next start", async () => {
    const before = Date.now();
    for (let step = 0; step < 5; step += 1) await ledger.append({ type: "step", step });
    ledger.close();
    ledger = new Ledger(dir);
    const events = ledger.latest(3);
    expect(events.map(({ step }) => step)).toEqual([2, 3, 4]);
    for (const { ts } of events) expect(ts).toBeGreaterThanOrEqual(before);
  });

  it("forgets what is older than 30 days at the next start", async () => {
    vi.useFakeTimers({ now: Date.now() - 31 * 24 * 60 * 60_000, toFake: ["Date"] });
    await ledger.append({ type: "old" });
    vi.useRealTimers();
    ledger.close();
    ledger = new Ledger(dir);
    await ledger.append({ type: "new" });
    expect(ledger.latest(10).map(({ type }) => type)).toEqual(["new"]);
  });

  it.each([{}, { type: "" }, { type: 5 }])("needs a type: %j", async (event) => {
    await expect(ledger.append(event as never)).rejects.toThrow(/type/u);
  });

  it.runIf(process.platform !== "win32")("is for the owner only", async () => {
    await ledger.append({ type: "step" });
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(path.join(dir, "state.sqlite3"))).mode & 0o777).toBe(0o600);
  });
});
