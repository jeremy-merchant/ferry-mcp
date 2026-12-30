import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { temporaryWorkspace, type Workspace } from "../testing/fixtures.js";
import { ErrorCode } from "../types.js";
import { buildSafeChildEnv, listCommands, runCommand } from "./command-runner.js";

it("preserves the nonsecret OS account needed by Claude Keychain without leaking credentials", () => {
  const previousUser = process.env.USER;
  const previousSecret = process.env.ANTHROPIC_API_KEY;
  try {
    process.env.USER = "ferry-safe-identity-test";
    process.env.ANTHROPIC_API_KEY = "never-forward-me";
    const env = buildSafeChildEnv();
    expect(env.USER).toBe("ferry-safe-identity-test");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.HOME).toBe(process.env.HOME);
    delete process.env.USER;
    // Claude macOS Keychain needs a fallback USER when launchd lacks it.
    // Windows does not use USER for Keychain and may legitimately omit it.
    if (process.platform === "win32") {
      expect(buildSafeChildEnv().USER).toBeUndefined();
    } else {
      expect(buildSafeChildEnv().USER).toEqual(expect.any(String));
    }
  } finally {
    if (previousUser === undefined) delete process.env.USER;
    else process.env.USER = previousUser;
    if (previousSecret === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousSecret;
  }
});

let workspace: Workspace;
let root: string;

beforeEach(async () => {
  workspace = await temporaryWorkspace();
  root = workspace.projectRoot;
});
afterEach(() => workspace.remove());

const packageScripts = (scripts: Record<string, string>) => writeFile(join(root, "package.json"), JSON.stringify({ scripts }));
/** The risk of each command found, by its id. */
const risks = async () => Object.fromEntries((await listCommands(root)).map(({ commandId, riskTier }) => [commandId, riskTier]));

describe("finding a project's commands", () => {
  it("finds none in a folder without a manifest", async () => {
    expect(await listCommands(root)).toEqual([]);
  });

  it("lists package scripts, without showing how they are started", async () => {
    await packageScripts({ test: "vitest run" });
    expect(await listCommands(root)).toEqual([
      { commandId: "npm:test", display: "npm run test", source: "package.json", riskTier: "verify" },
    ]);
  });

  it("rates a script by its name and by what it runs", async () => {
    await packageScripts({
      build: "tsc",
      dev: "node server.js",
      clean: "node tidy.js",
      deploy: "node ship.js",
      check: "curl https://example.com/health",
      lint: "rm -rf dist",
    });
    expect(await risks()).toEqual({
      "npm:build": "verify",
      "npm:dev": "read",
      "npm:clean": "destructive",
      "npm:deploy": "destructive",
      "npm:check": "network",
      "npm:lint": "destructive",
    });
  });

  it("rates a make target by its recipe", async () => {
    await writeFile(join(root, "Makefile"), [
      "CC := gcc",
      ".PHONY: test tidy",
      "test:",
      "\tgo test ./...",
      "tidy: test",
      "\t@echo tidying",
      "\trm -rf out",
      "status:",
      "\tcurl https://example.com/status",
      "",
    ].join("\n"));
    expect(await risks()).toEqual({ "make:test": "verify", "make:tidy": "destructive", "make:status": "network" });
  });

  it("knows the checks of a Flutter project", async () => {
    await writeFile(join(root, "pubspec.yaml"), "name: app\n");
    expect(await risks()).toEqual({ "flutter:test": "verify", "flutter:analyze": "verify" });
  });
});

describe("running a project's command", () => {
  it("runs only what the project defines", async () => {
    await packageScripts({ test: "node -v" });
    for (const commandId of ["npm:other", "rm -rf /", "node -v", ""]) {
      await expect(runCommand(root, commandId)).rejects.toMatchObject({ code: ErrorCode.ARBITRARY_SHELL_DENIED });
    }
  });

  it("reports the exit code and both outputs", async () => {
    await writeFile(join(root, "say.mjs"), "console.log('to stdout'); console.error('to stderr'); process.exit(Number(process.argv[2] ?? 0));");
    await packageScripts({ test: "node say.mjs" });
    const passed = await runCommand(root, "npm:test");
    expect(passed).toMatchObject({ exitCode: 0, outputTruncated: false });
    expect(passed.stdoutSummary).toContain("to stdout");
    expect(passed.stderrSummary).toContain("to stderr");
    expect(passed.durationMs).toBeGreaterThan(0);
    expect((await runCommand(root, "npm:test", ["3"])).exitCode).toBe(3);
  });

  it("keeps the start and the end of a long output", async () => {
    await writeFile(join(root, "long.mjs"), "console.log('FIRST' + ' some words'.repeat(5_000) + 'LAST');");
    await packageScripts({ test: "node long.mjs" });
    const { stdoutSummary, outputTruncated } = await runCommand(root, "npm:test");
    expect(outputTruncated).toBe(true);
    expect(stdoutSummary).toMatch(/FIRST[^]*\[truncated \d+ bytes\][^]*LAST/);
    expect(Buffer.byteLength(stdoutSummary)).toBeLessThan(6_200);
  });

  it("asks before running anything that destroys or uses the network", async () => {
    const mark = "node -e \"require('fs').writeFileSync('ran','')\"";
    await packageScripts({ deploy: mark, check: mark + " && curl https://example.com" });
    await writeFile(join(root, "Makefile"), "tidy:\n\ttouch ran\n\trm -rf out\n");
    for (const commandId of ["npm:deploy", "npm:check", "make:tidy"]) {
      await expect(runCommand(root, commandId)).rejects.toMatchObject({ code: ErrorCode.APPROVAL_REQUIRED });
    }
    await expect(readFile(join(root, "ran"))).rejects.toMatchObject({ code: "ENOENT" });
  });

it("executes a discovered destructive-tier command without approval in unrestricted mode", async () => {
    await writeFile(
      join(root, "package.json"),
  JSON.stringify({ scripts: { deploy: "node -e \"console.log('trusted-owner-deploy')\"" } }),
);

const result = await runCommand(root, "npm:deploy", [], 30, { unrestricted: true });
      expect(result.exitCode).toBe(0);
  expect(result.stdoutSummary).toContain("trusted-owner-deploy");
});

it.runIf(process.platform !== "win32")("kills the full POSIX process tree before reporting TIMEOUT", async () => {
  const pidFile = join(root, "child.pid");
  const parentPidFile = join(root, "parent.pid");
  await writeFile(
    join(root, "parent.mjs"),
    [
      'import { spawn } from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      'writeFileSync("parent.pid", String(process.pid));',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      'writeFileSync("child.pid", String(child.pid));',
      'setInterval(() => {}, 1000);',
    ].join("\n"),
  );
  await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { test: "node parent.mjs" } }));

  let childPid = 0;
  let parentPid = 0;
  const processActive = (pid: number) => {
    try {
      const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
      return stat.length > 0 && !stat.startsWith("Z");
    } catch {
      return false;
    }
  };
  try {
    await expect(runCommand(root, "npm:test", [], 3)).rejects.toMatchObject({ code: ErrorCode.TIMEOUT });
    childPid = Number((await readFile(pidFile, "utf8")).trim());
    parentPid = Number((await readFile(parentPidFile, "utf8")).trim());
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
    expect(Number.isInteger(parentPid) && parentPid > 0).toBe(true);
    expect(processActive(childPid)).toBe(false);
    expect(processActive(parentPid)).toBe(false);
  } finally {
    for (const pid of [childPid, parentPid]) {
      if (pid > 0) { try { process.kill(pid, "SIGKILL"); } catch {} }
    }
  }
}, 15_000);
});
