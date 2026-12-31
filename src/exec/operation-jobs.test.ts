import { watch } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { StateDatabase } from "../state/sqlite.js";
import type { Lease, ToolContext } from "../types.js";
import { runWithModelToolDeadline } from "../model-tool-deadline.js";
import { DurableOperationJobs } from "./operation-jobs.js";
import { startTerminalSupervisor } from "./terminal-supervisor.js";

const roots: string[] = [];
const supervisors: net.Server[] = [];

function listening(server: net.Server): Promise<void> {
  if (server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
}

function close(server: net.Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function fileChanged(root: string, filename: string): { promise: Promise<void>; close(): void } {
  let timer: NodeJS.Timeout;
  const watcher = watch(path.join(root, filename));
  const promise = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${filename}`)), 5_000);
    timer.unref();
    watcher.once("change", () => { clearTimeout(timer); resolve(); });
    watcher.on("error", reject);
  });
  return { promise, close: () => { clearTimeout(timer); watcher.close(); } };
}

async function fixture(): Promise<{ root: string; stateDir: string; ctx: ToolContext; lease: Lease }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ferry-operation-"));
  roots.push(root);
  const stateDir = path.join(root, "state");
  const child = `
import { writeFileSync } from "node:fs";
import http from "node:http";
const ready = process.argv[2];
const port = Number(process.argv[3]);
const server = http.createServer((req, res) => {
  res.end("ok");
  if (req.url === "/stop") server.close();
});
server.listen(port, "127.0.0.1", () => { console.log("server-ready"); writeFileSync(ready, "ready"); });
`;
  await writeFile(path.join(root, "child.mjs"), child);
  await writeFile(path.join(root, "quick.mjs"), `console.log("quick-" + process.argv.slice(2).join("-"));\n`);
  await writeFile(path.join(root, "long.mjs"), `setTimeout(() => process.exit(0), 60_000);\n`);
  await writeFile(path.join(root, "output.mjs"), `
const count = Number(process.argv[2] ?? 1);
const width = Number(process.argv[3] ?? 0);
const mode = process.argv[4] ?? "plain";
for (let i = 1; i <= count; i += 1) {
  const line = "line-" + String(i).padStart(4, "0") + ":" + "x".repeat(width);
  process.stdout.write(mode === "ansi" ? "\\x1b[31m" + line + "\\x1b[0m\\n" : line + "\\n");
}
if (mode === "ansi") process.stdout.write("\\x1b[33mprogress-1\\x1b[0m\\rprogress-2\\rprogress-final\\n");
`);
  await writeFile(path.join(root, "ready"), "");
  await writeFile(path.join(root, "package.json"), JSON.stringify({
    scripts: {
      dev: "node child.mjs",
      test: "node child.mjs",
      build: "node quick.mjs",
      deploy: "node quick.mjs",
      greet: "node quick.mjs",
      wait: "node long.mjs",
      output: "node output.mjs",
      verify: "npm run test && npm run build",
    },
  }));
  const lease: Lease = { projectId: "project", projectRoot: root, leaseId: "lease-a", preset: "tests-only", issuedAt: Date.now(), expiresAt: Date.now() + 60_000 };
  const ctx: ToolContext = {
    root, workspaceRoot: root, stateDir, registry: [{ projectId: "project", name: "project", root, aliases: [] }],
    ownerId: "owner-a",
    runtime: { hostId: "host", instanceId: "instance", sessionId: "transport-a", releaseId: "test", startedAt: Date.now() },
    ledger: { append: async () => undefined }, store: {} as ToolContext["store"], config: {} as ToolContext["config"],
  } as ToolContext;
  return { root, stateDir, ctx, lease };
}

async function freePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map((server) => close(server).catch(() => undefined)));
  // The fixture-owned Windows ConPTY helper can release a directory handle
  // shortly after the supervisor and its child have closed. Retry only the
  // exact test temp root for a bounded interval; never treat persistent
  // EBUSY as a successful process cleanup.
  await Promise.all(roots.splice(0).map((root) => rm(root, {
    recursive: true, force: true, maxRetries: 20, retryDelay: 150,
  })));
});

describe("durable operation jobs", () => {
  it("persists the operation identity before launch and never starts it after the model deadline", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const jobs = new DurableOperationJobs(stateDir);
    const previous = process.env.FERRY_MODEL_TOOL_DEADLINE_MS;
    process.env.FERRY_MODEL_TOOL_DEADLINE_MS = "10";
    const request = {
      ctx, projectId: "project", projectRoot: root, lease, kind: "shell" as const,
      commandId: "npm:wait", idempotencyKey: "deadline-before-launch",
    };
    try {
      await expect(runWithModelToolDeadline(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return jobs.start(request);
      })).rejects.toMatchObject({ code: "TOOL_DEADLINE_EXCEEDED" });

      const replay = await jobs.start(request);
      expect(replay).toMatchObject({ replayed: true, job: { status: "failed" } });
      expect(replay.job.pid).toBeUndefined();
      expect(replay.job.resultUncertain).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.FERRY_MODEL_TOOL_DEADLINE_MS;
      else process.env.FERRY_MODEL_TOOL_DEADLINE_MS = previous;
    }
  });

  it("starts an intentionally long discovered operation without waiting for completion", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const jobs = new DurableOperationJobs(stateDir);
    const startedAt = Date.now();
    const started = await jobs.start({
      ctx, projectId: "project", projectRoot: root, lease, kind: "shell", commandId: "npm:wait",
      idempotencyKey: "long-wait-once",
    });
    expect(started.job.status).toBe("running");
    expect(Date.now() - startedAt).toBeLessThan(process.platform === "win32" ? 5_000 : 1_000);
    await expect(jobs.cancel({ ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId }))
      .resolves.toMatchObject({ status: "cancelled" });
  });

  it("returns before completion, streams bounded output, reports readiness, and cancels the process tree", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const port = await freePort();
    const ready = fileChanged(root, "ready");
    const jobs = new DurableOperationJobs(stateDir);
    const started = await jobs.start({
      ctx, projectId: "project", projectRoot: root, lease, kind: "server", commandId: "npm:dev",
      idempotencyKey: "server-once", args: ["--", "ready", String(port)], readinessUrl: `http://127.0.0.1:${port}/`,
    });
    expect(started.job.status).toBe("running");
    await ready.promise; ready.close();
    const status = await jobs.status({ ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId });
    expect(status).toMatchObject({ status: "running", boundHost: "127.0.0.1", boundPort: port, readiness: { ready: true, status: 200 } });
    const output = await jobs.output({ ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId });
    expect(output.output).toContain("server-ready");
    expect(output.output.length).toBeLessThanOrEqual(status.logLimitChars);
    const cancelled = await jobs.cancel({ ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId });
    expect(cancelled).toMatchObject({ status: "cancelled", resultUncertain: false });
  });

  it("tail-limits durable command output by lines while advancing the full cursor", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const jobs = new DurableOperationJobs(stateDir);
    const started = await jobs.start({
      ctx, projectId: "project", projectRoot: root, lease, kind: "shell", commandId: "npm:output",
      idempotencyKey: "line-limit", args: ["--", "2505", "0", "plain"],
    });
    await jobs.wait({ ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId, timeoutMs: 5_000 });

    const first = await jobs.output({ ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId });
    expect(first.truncated).toBe(true);
    expect(first.truncatedBy).toBe("lines");
    expect(first.outputLines).toBe(2000);
    expect(first.maxLines).toBe(2000);
    expect(first.maxBytes).toBe(50 * 1024);
    expect(first.output).toContain("line-2505:");
    expect(first.output).not.toContain("line-0001:");
    expect(first.cursor).toBeGreaterThan(first.output.length);

    const next = await jobs.output({
      ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId, cursor: first.cursor,
    });
    expect(next.output).toBe("");
    expect(next.truncated).toBe(false);
    expect(next.cursor).toBe(first.cursor);
  });

  it("tail-limits durable command output by bytes after stripping ANSI and collapsing redraws", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const jobs = new DurableOperationJobs(stateDir);
    const started = await jobs.start({
      ctx, projectId: "project", projectRoot: root, lease, kind: "shell", commandId: "npm:output",
      idempotencyKey: "byte-limit", args: ["--", "400", "256", "ansi"],
    });
    await jobs.wait({ ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId, timeoutMs: 5_000 });

    const result = await jobs.output({ ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId });
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toBe("bytes");
    expect(result.outputBytes).toBeLessThanOrEqual(50 * 1024);
    expect(result.output).toContain("line-0400:");
    expect(result.output).not.toContain("line-0001:");
    expect(result.output).not.toContain("\x1b");
    expect(result.output).toContain("progress-final");
    expect(result.output).not.toContain("progress-1");
    expect(result.output).not.toContain("progress-2");
  });

  it("collects terminal status plus bounded final output in one event-driven operation", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const jobs = new DurableOperationJobs(stateDir);
    const started = await jobs.start({
      ctx, projectId: "project", projectRoot: root, lease, kind: "build", commandId: "npm:build",
      idempotencyKey: "collect-success", args: ["--", "COLLECT_OK"],
    });
    const collected = await jobs.collect({
      ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId, timeoutMs: 5_000,
    });
    expect(collected).toMatchObject({
      waitOutcome: expect.stringMatching(/^(?:exit|already-terminal)$/u),
      job: { status: "succeeded", exitCode: 0, resultUncertain: false },
      truncated: false,
    });
    expect(collected.output).toContain("quick-COLLECT_OK");
  });

  it("runs a trusted-owner shell command durably with the owner's environment and keeps it running past the wait", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const jobs = new DurableOperationJobs(stateDir);
    const quick = await jobs.startTrustedShell({
      ctx, projectId: "project", projectRoot: root, lease, idempotencyKey: "shell-quick",
      shellCommand: process.platform === "win32"
        ? "if defined USERPROFILE for %I in (.) do @echo shell-home-%~nxI"
        : "echo shell-${HOME:+home}-$(basename \"$PWD\")",
      cwd: path.join(root, "state"),
    });
    const done = await jobs.collect({ ctx, projectId: "project", projectRoot: root, lease, operationId: quick.job.operationId, timeoutMs: 5_000 });
    expect(done.job).toMatchObject({ status: "succeeded", exitCode: 0, commandId: "local_shell" });
    expect(done.output).toContain("shell-home-state");

    const slow = await jobs.startTrustedShell({
      ctx, projectId: "project", projectRoot: root, lease, idempotencyKey: "shell-slow",
      shellCommand: process.platform === "win32" ? "ping -n 30 127.0.0.1" : "sleep 30", cwd: root,
    });
    const waited = await jobs.collect({ ctx, projectId: "project", projectRoot: root, lease, operationId: slow.job.operationId, timeoutMs: 300 });
    expect(waited.job.status).toBe("running");
    const cancelled = await jobs.cancel({ ctx, projectId: "project", projectRoot: root, lease, operationId: slow.job.operationId });
    expect(cancelled.status).toBe("cancelled");
  });

  it("collect timeout and abort never cancel or replay the durable operation", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const jobs = new DurableOperationJobs(stateDir);
    const started = await jobs.start({
      ctx, projectId: "project", projectRoot: root, lease, kind: "shell", commandId: "npm:wait", idempotencyKey: "collect-long",
    });
    const timed = await jobs.collect({
      ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId, timeoutMs: 40,
    });
    expect(timed).toMatchObject({ waitOutcome: "timeout", job: { operationId: started.job.operationId, status: "running" } });

    const controller = new AbortController();
    const pending = jobs.collect({
      ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId, timeoutMs: 60_000, signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 30).unref?.();
    const aborted = await pending;
    expect(aborted).toMatchObject({ waitOutcome: "aborted", job: { operationId: started.job.operationId, status: "running" } });
    await expect(jobs.status({ ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId }))
      .resolves.toMatchObject({ status: "running" });
    const replay = await jobs.start({
      ctx, projectId: "project", projectRoot: root, lease, kind: "shell", commandId: "npm:wait", idempotencyKey: "collect-long",
    });
    expect(replay).toMatchObject({ replayed: true, job: { operationId: started.job.operationId } });
    await jobs.cancel({ ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId });
  });

  it("collects persisted output after the operation already reached terminal state", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const jobs = new DurableOperationJobs(stateDir);
    const started = await jobs.start({
      ctx, projectId: "project", projectRoot: root, lease, kind: "shell", commandId: "npm:output",
      idempotencyKey: "collect-after-exit", args: ["--", "4", "0", "plain"],
    });
    await jobs.wait({ ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId, timeoutMs: 5_000 });
    const collected = await jobs.collect({ ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId, cursor: 0 });
    expect(collected.waitOutcome).toBe("already-terminal");
    expect(collected.job.status).toBe("succeeded");
    expect(collected.output).toContain("line-0004:");
  });

  it("notifies exact completion without status polling", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const port = await freePort();
    const ready = fileChanged(root, "ready");
    const jobs = new DurableOperationJobs(stateDir);
    const started = await jobs.start({
      ctx, projectId: "project", projectRoot: root, lease, kind: "tests", commandId: "npm:test",
      idempotencyKey: "wait-once", args: ["--", "ready", String(port)],
    });
    await ready.promise; ready.close();

    let releaseSubscription!: () => void;
    const subscribed = new Promise<void>((resolve) => { releaseSubscription = resolve; });
    const completed = jobs.wait({
      ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId, timeoutMs: 5_000,
      onSubscribed: releaseSubscription,
    });
    await subscribed;
    await fetch(`http://127.0.0.1:${port}/stop`);

    await expect(completed).resolves.toMatchObject({ status: "succeeded", exitCode: 0, resultUncertain: false });
  }, 15_000);

  it("survives transport and lease churn for the same owner/project while denying foreign owners", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const port = await freePort();
    const ready = fileChanged(root, "ready");
    const jobs = new DurableOperationJobs(stateDir);
    const input = { ctx, projectId: "project", projectRoot: root, lease, kind: "server" as const, commandId: "npm:dev", idempotencyKey: "same", args: ["--", "ready", String(port)] };
    const first = await jobs.start(input);
    await ready.promise; ready.close();
    const replay = await jobs.start(input);
    expect(replay).toMatchObject({ replayed: true, job: { operationId: first.job.operationId } });

    const reconnectCtx = { ...ctx, runtime: { ...ctx.runtime!, sessionId: "transport-b" } };
    const renewedLease = { ...lease, leaseId: "lease-b", issuedAt: Date.now(), expiresAt: Date.now() + 120_000 };
    await expect(jobs.status({ ctx: reconnectCtx, projectId: "project", projectRoot: root, lease: renewedLease, operationId: first.job.operationId }))
      .resolves.toMatchObject({ operationId: first.job.operationId, status: "running" });
    const reconnectReplay = await jobs.start({ ...input, ctx: reconnectCtx, lease: renewedLease });
    expect(reconnectReplay).toMatchObject({ replayed: true, job: { operationId: first.job.operationId } });

    const foreignCtx = { ...reconnectCtx, ownerId: "owner-b" };
    await expect(jobs.status({ ctx: foreignCtx, projectId: "project", projectRoot: root, lease: renewedLease, operationId: first.job.operationId }))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(jobs.collect({ ctx: foreignCtx, projectId: "project", projectRoot: root, lease: renewedLease, operationId: first.job.operationId, timeoutMs: 10 }))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await jobs.cancel({ ctx: reconnectCtx, projectId: "project", projectRoot: root, lease: renewedLease, operationId: first.job.operationId });
  });

  it("reconciles a supervisor restart to uncertainty and never retries the command", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const firstSupervisor = startTerminalSupervisor(stateDir); supervisors.push(firstSupervisor); await listening(firstSupervisor);
    const port = await freePort();
    const ready = fileChanged(root, "ready");
    const jobs = new DurableOperationJobs(stateDir);
    const started = await jobs.start({ ctx, projectId: "project", projectRoot: root, lease, kind: "tests", commandId: "npm:test", idempotencyKey: "restart", args: ["--", "ready", String(port)] });
    await ready.promise; ready.close();
    await close(firstSupervisor); supervisors.splice(supervisors.indexOf(firstSupervisor), 1);
    const secondSupervisor = startTerminalSupervisor(stateDir); supervisors.push(secondSupervisor); await listening(secondSupervisor);
    const reconciled = await jobs.status({ ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId });
    expect(reconciled).toMatchObject({ status: "uncertain", resultUncertain: true });
    const replay = await jobs.start({ ctx, projectId: "project", projectRoot: root, lease, kind: "tests", commandId: "npm:test", idempotencyKey: "restart", args: ["--", "ready", String(port)] });
    expect(replay).toMatchObject({ replayed: true, job: { status: "uncertain", operationId: started.job.operationId } });
  });

  it("never replays a build result for a deploy request that reuses the caller key", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const jobs = new DurableOperationJobs(stateDir);
    const build = await jobs.start({ ctx, projectId: "project", projectRoot: root, lease, kind: "build", commandId: "npm:build", idempotencyKey: "shared-key" });
    const deploy = await jobs.start({ ctx, projectId: "project", projectRoot: root, lease, kind: "deploy", commandId: "npm:deploy", idempotencyKey: "shared-key" });
    expect(deploy.replayed).toBe(false);
    expect(deploy.job.operationId).not.toBe(build.job.operationId);
    expect(deploy.job.kind).toBe("deploy");
    expect(deploy.job.commandId).toBe("npm:deploy");
    expect(deploy.job.callerIdempotencyKey).toBe("shared-key");
    expect(build.job.callerIdempotencyKey).toBe("shared-key");
    expect(deploy.job.idempotencyKey).not.toBe(build.job.idempotencyKey);
    await jobs.cancel({ ctx, projectId: "project", projectRoot: root, lease, operationId: build.job.operationId });
    await jobs.cancel({ ctx, projectId: "project", projectRoot: root, lease, operationId: deploy.job.operationId });
  });

  it("does not let one caller key squat the host for other projects or owners, while lease renewal replays", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const jobs = new DurableOperationJobs(stateDir);
    const base = { ctx, projectId: "project", projectRoot: root, lease, kind: "build" as const, commandId: "npm:build", idempotencyKey: "dos-key" };
    const first = await jobs.start(base);
    const otherProject = await jobs.start({ ...base, projectId: "project-two" });
    const otherOwner = await jobs.start({ ...base, ctx: { ...ctx, ownerId: "owner-two" } as typeof ctx });
    const otherLease = await jobs.start({ ...base, lease: { ...lease, leaseId: "lease-b" } });
    expect(otherLease).toMatchObject({ replayed: true, job: { operationId: first.job.operationId } });
    const ids = [first, otherProject, otherOwner].map((result) => result.job.operationId);
    expect(new Set(ids).size).toBe(3);
    for (const result of [otherProject, otherOwner]) expect(result.replayed).toBe(false);
    for (const operationId of ids) {
      await jobs.cancel({ ctx, projectId: "project", projectRoot: root, lease, operationId }).catch(() => undefined);
    }
  });

  it("accepts composite manifest verification under kind=verify and reports it when another kind is requested", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const jobs = new DurableOperationJobs(stateDir);
    const base = { ctx, projectId: "project", projectRoot: root, lease, commandId: "npm:verify", idempotencyKey: "verify-kind" };

    await expect(jobs.start({ ...base, kind: "tests" })).rejects.toMatchObject({
      code: "COMMAND_NOT_ALLOWED",
      details: { requestedKind: "tests", acceptedKinds: ["verify"] },
    });
    const started = await jobs.start({ ...base, kind: "verify" });
    expect(started.job).toMatchObject({ kind: "verify", commandId: "npm:verify" });
    await jobs.wait({ ctx, projectId: "project", projectRoot: root, lease, operationId: started.job.operationId, timeoutMs: 5_000 });
  });

  it("refuses to run categorized commands under kind=shell and enforces every semantic kind", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const jobs = new DurableOperationJobs(stateDir);
    const base = { ctx, projectId: "project", projectRoot: root, lease, idempotencyKey: "kind-check" };
    for (const commandId of ["npm:deploy", "npm:build", "npm:test", "npm:dev"]) {
      await expect(jobs.start({ ...base, kind: "shell", commandId })).rejects.toMatchObject({ code: "COMMAND_NOT_ALLOWED" });
    }
    await expect(jobs.start({ ...base, kind: "deploy", commandId: "npm:build" })).rejects.toMatchObject({ code: "COMMAND_NOT_ALLOWED" });
    await expect(jobs.start({ ...base, kind: "tests", commandId: "npm:deploy" })).rejects.toMatchObject({ code: "COMMAND_NOT_ALLOWED" });
    await expect(jobs.start({ ...base, kind: "git", commandId: "npm:build" })).rejects.toMatchObject({ code: "COMMAND_NOT_ALLOWED" });
    await expect(jobs.start({ ...base, kind: "server", commandId: "npm:build" })).rejects.toMatchObject({ code: "COMMAND_NOT_ALLOWED" });
    await expect(jobs.start({ ...base, kind: "typecheck", commandId: "npm:build" })).rejects.toMatchObject({ code: "COMMAND_NOT_ALLOWED" });
    const residual = await jobs.start({ ...base, kind: "shell", commandId: "npm:greet" });
    expect(residual.job).toMatchObject({ kind: "shell", commandId: "npm:greet" });
    await jobs.cancel({ ctx, projectId: "project", projectRoot: root, lease, operationId: residual.job.operationId });
  });

  it("replays only the byte-identical request and forks a distinct job when args differ", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const jobs = new DurableOperationJobs(stateDir);
    const base = { ctx, projectId: "project", projectRoot: root, lease, kind: "build" as const, commandId: "npm:build", idempotencyKey: "args-key" };
    const first = await jobs.start({ ...base, args: ["--", "alpha"] });
    const replay = await jobs.start({ ...base, args: ["--", "alpha"] });
    expect(replay).toMatchObject({ replayed: true, job: { operationId: first.job.operationId } });
    const different = await jobs.start({ ...base, args: ["--", "beta"] });
    expect(different.replayed).toBe(false);
    expect(different.job.operationId).not.toBe(first.job.operationId);
    const noArgs = await jobs.start({ ...base });
    expect(noArgs.replayed).toBe(false);
    expect(noArgs.job.operationId).not.toBe(first.job.operationId);
    for (const operationId of [first.job.operationId, different.job.operationId, noArgs.job.operationId]) {
      await jobs.cancel({ ctx, projectId: "project", projectRoot: root, lease, operationId });
    }
  });

  it("keeps derived keys stable across process restarts so the same request still replays", async () => {
    const { root, stateDir, ctx, lease } = await fixture();
    const supervisor = startTerminalSupervisor(stateDir); supervisors.push(supervisor); await listening(supervisor);
    const request = { ctx, projectId: "project", projectRoot: root, lease, kind: "build" as const, commandId: "npm:build", idempotencyKey: "persist-key", args: ["--", "once"] };
    const first = await new DurableOperationJobs(stateDir).start(request);
    const restarted = new DurableOperationJobs(stateDir);
    const replay = await restarted.start(request);
    expect(replay).toMatchObject({ replayed: true, job: { operationId: first.job.operationId, callerIdempotencyKey: "persist-key" } });
    const forked = await restarted.start({ ...request, kind: "deploy", commandId: "npm:deploy" });
    expect(forked.replayed).toBe(false);
    for (const operationId of [first.job.operationId, forked.job.operationId]) {
      await restarted.cancel({ ctx, projectId: "project", projectRoot: root, lease, operationId });
    }
  });

});
