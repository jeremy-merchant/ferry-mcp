import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode, type LeasePreset } from "../../types.js";
import { clearRuntimeSettings, registeredTools, temporaryWorkspace, toolContext, type ToolAnswer, type Workspace } from "../../testing/fixtures.js";

const SECRET = "sk-abcdefghijklmnopqrstuvwxyz0123456789";

describe("running programs", () => {
  let workspace: Workspace;
  let events: Array<Record<string, unknown>>;

  beforeEach(async () => {
    clearRuntimeSettings();
    workspace = await temporaryWorkspace();
    await fs.writeFile(path.join(workspace.projectRoot, "package.json"), JSON.stringify({ scripts: {
      test: "node -e \"console.log(process.argv.slice(1).join('|'))\"",
      lint: `node -e "console.log('${SECRET}'); process.exit(2)"`,
      deploy: "touch deployed",
    } }));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await workspace.remove();
  });

  async function call(lease: LeasePreset | undefined, tool: string, input: Record<string, unknown>, remote?: boolean): Promise<ToolAnswer> {
    const made = toolContext(workspace, { lease, remote });
    events = made.events;
    return (await registeredTools(made.ctx))[tool]!.handler!({ projectId: "proj", ...input });
  }
  const refused = (code: string) => ({ isError: true, structuredContent: { code } });
  const processes = () => events.filter((event) => String(event.type).startsWith("process."));

  it("runs a project script with its arguments", async () => {
    const answer = await call("tests-only", "command_run", { commandId: "npm:test", args: ["one", "two words"] });
    expect(answer).toMatchObject({ structuredContent: { exitCode: 0, stdoutSummary: expect.stringContaining("one|two words") } });
    expect(processes().map((event) => event.type)).toEqual(["process.started", "process.output.redacted"]);
  });

  it("masks secrets that a script prints, for the trusted owner too", async () => {
    vi.stubEnv("FERRY_REMOTE_POLICY", "trusted-owner");
    for (const remote of [false, true]) {
      const answer = await call("full-write", "command_run", { commandId: "npm:lint" }, remote);
      expect(answer).toMatchObject({ structuredContent: { exitCode: 2 } });
      expect(JSON.stringify(answer)).not.toContain(SECRET);
    }
  });

  it("runs only what the project defines, and asks the owner before anything risky", async () => {
    for (const tool of ["command_run", "command_start"]) {
      const job = tool === "command_run" ? {} : { kind: "tests", idempotencyKey: "key" };
      expect(await call("full-write", tool, { commandId: "npm:unknown", ...job }), tool).toMatchObject(refused(ErrorCode.ARBITRARY_SHELL_DENIED));
      expect(await call("full-write", tool, { commandId: "npm:deploy", ...job }), tool).toMatchObject(refused(ErrorCode.APPROVAL_REQUIRED));
      expect(await call("read-only", tool, { commandId: "npm:test", ...job }), tool).toMatchObject(refused(ErrorCode.PERMISSION_DENIED));
      expect(processes()).toEqual([]);
    }
    expect(await fs.readdir(workspace.projectRoot)).not.toContain("deployed");
  });

  it("needs a kind and a key for a job that outlives the call", async () => {
    for (const input of [{ kind: "tests" }, { idempotencyKey: "key" }, { timeoutSec: 5 }]) {
      expect(await call("tests-only", "command_run", { commandId: "npm:test", ...input })).toMatchObject(refused(ErrorCode.INVALID_INPUT));
    }
  });

  it("reports how a shell command ended", async () => {
    const answer = await call("tests-only", "local_shell_run", { command: `echo ${SECRET}${process.platform === "win32" ? "&" : ";"} exit 4` });
    expect(answer).toMatchObject({ structuredContent: { transportSuccess: true, executionSuccess: false, commandSuccess: false, commandExitCode: 4, cwd: "." } });
    expect(JSON.stringify([answer, processes()])).not.toContain(SECRET);
  });

  it("limits what a shell command may do without the owner", async () => {
    for (const [input, code] of [
      [{ command: "true", intent: { needsNetwork: true } }, ErrorCode.APPROVAL_REQUIRED],
      [{ command: "true", intent: { destructive: true } }, ErrorCode.APPROVAL_REQUIRED],
      [{ command: "true", intent: { writesWorkspace: true } }, ErrorCode.PERMISSION_DENIED],
      [{ command: "true", background: true }, ErrorCode.PERMISSION_DENIED],
      [{ command: "true", cwd: ".." }, ErrorCode.PATH_OUTSIDE_PROJECT],
      [{ command: "cat .env" }, ErrorCode.SECRET_BLOCKED],
    ] as const) {
      expect(await call("tests-only", "local_shell_run", input), JSON.stringify(input)).toMatchObject(refused(code));
    }
  });
});
