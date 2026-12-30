#!/usr/bin/env node

/**
 * The ferry command.
 *
 *   ferry start        run Ferry for a chat app, if wanted with a public address
 *   ferry serve        run the MCP server alone, on stdio or with --http
 *   ferry owner-token  show whether there is an owner token, or make a new one
 *   ferry doctor       show what is installed and configured
 *   ferry log          show what connected apps did on this computer
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import os from "node:os";
import { promisify } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DamagedSignInError, hasOwnerToken, renewOwnerToken } from "./auth/sign-in-store.js";
import { numberFlag, parseCommandLine, textFlag, type Flags } from "./cli-flags.js";
import { findSystemChromium, reconcileIsolatedBrowserSessions, startIsolatedBrowserExpirySweep } from "./host/browser-sessions.js";
import { isTrustedOwnerRemote } from "./policy/trusted-owner.js";
import { PRODUCT_CLI } from "./product-identity.js";
import { resolveStateDir, resolveWorkspacePath } from "./product-paths.js";
import { createHttpServer, defaultHttpServerConfig, keepConnectionsOpen } from "./server/http.js";
import { createServer } from "./server/mcp-server.js";
import { prepareStart } from "./start.js";
import { Ledger } from "./state/ledger.js";
import { Store } from "./state/store.js";
import type { ToolContext } from "./types.js";
import { VERSION } from "./version.js";
import { projectsAtStart } from "./workspace/startup-registry.js";

const HELP = `ferry ${VERSION} - lets AI chat apps work on this computer, with your permission

usage:
  ferry start [--workspace <folder>] [--tunnel | --public-hostname <name>] [--port 7979] [--trusted]
  ferry serve [--workspace <folder>] [--http [--host 127.0.0.1] [--port 7979] [--public-url <address>]]
  ferry owner-token [--new]
  ferry doctor
  ferry log [--limit 50]

  --workspace   the folder with your projects (default for start: ~/workspace, for serve: the present folder)
  --tunnel      open a temporary public address with Cloudflare, so that a chat app on the web can reach Ferry
  --trusted     give every app you approve the same freedom as yourself: any file, any command, no limits
`;

async function openContext(flags: Flags): Promise<ToolContext> {
  const workspaceRoot = resolveWorkspacePath(textFlag(flags, "workspace"));
  const stateDir = resolveStateDir();
  const store = new Store(stateDir);
  const ctx: ToolContext = {
    workspaceRoot,
    stateDir,
    store,
    registry: [],
    ledger: new Ledger(stateDir),
    config: { workspaceRoot, stateDir },
    runtime: { hostId: os.hostname(), instanceId: "instance_" + randomUUID(), sessionId: "session_" + randomUUID(), releaseId: VERSION, startedAt: Date.now() },
  };
  // Connections share this list, so it is changed and never replaced.
  ctx.registry.push(...await projectsAtStart(store, workspaceRoot, (projects) => { ctx.registry.splice(0, ctx.registry.length, ...projects); }));
  return ctx;
}

async function serve(flags: Flags): Promise<void> {
  if (flags.trusted) process.env.FERRY_REMOTE_POLICY = "trusted-owner";
  if (flags.http) return serveHttp(flags);
  const ctx = await openContext(flags);
  await reconcileIsolatedBrowserSessions(ctx.stateDir);
  startIsolatedBrowserExpirySweep(ctx.stateDir);
  await createServer(ctx).connect(new StdioServerTransport());
  // Standard output belongs to the protocol.
  console.error(`${PRODUCT_CLI} serve: ready on stdio, workspace ${ctx.workspaceRoot}`);
}

function httpAddress(flags: Flags): { host: string; port: number; publicUrl: string } {
  const host = textFlag(flags, "host") || "127.0.0.1";
  const port = numberFlag(flags, "port") ?? 7979;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("--port must be a whole number from 1 to 65535");
  const publicUrl = textFlag(flags, "public-url") ?? `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  if (!/^https?:\/\//iu.test(publicUrl) || !URL.canParse(publicUrl)) throw new Error("--public-url must be a web address such as https://ferry.example.com");
  return { host, port, publicUrl };
}

async function serveHttp(flags: Flags): Promise<void> {
  const { host, port, publicUrl } = httpAddress(flags);
  const idleMinutes = numberFlag(flags, "idle-shutdown-minutes") ?? 0;
  if (!hasOwnerToken(resolveStateDir())) throw new Error(NO_OWNER_TOKEN);

  const ctx = await openContext(flags);
  await reconcileIsolatedBrowserSessions(ctx.stateDir);
  const stopSweep = startIsolatedBrowserExpirySweep(ctx.stateDir);
  let server: Server | undefined;
  const stop = (exitCode: number) => {
    stopSweep();
    running.close();
    server?.closeAllConnections();
    server?.close();
    process.exit(exitCode);
  };
  const running = createHttpServer(ctx, defaultHttpServerConfig({
    port, publicUrl,
    ...(idleMinutes > 0 ? { idleShutdownMs: idleMinutes * 60_000 } : {}),
    onIdleTimeout: () => {
      console.error(`${PRODUCT_CLI}: nobody was connected for ${idleMinutes} minute(s), so it stops.`);
      stop(0);
    },
  }));
  await new Promise<void>((resolve, reject) => {
    server = running.app.listen(port, host, (error?: Error) => { if (error) reject(error); else resolve(); });
    keepConnectionsOpen(server);
  }).catch((error: NodeJS.ErrnoException) => {
    throw new Error(`Cannot listen on ${host}:${port}: ${error.code === "EADDRINUSE" ? "another program already uses this port" : error.message}`);
  });
  // 128 plus the signal's number is what shells expect.
  process.once("SIGINT", () => stop(130));
  process.once("SIGTERM", () => stop(143));
  console.error(`${PRODUCT_CLI}: serving ${ctx.workspaceRoot} at ${new URL("/mcp", publicUrl).href}`);
  if (isTrustedOwnerRemote(true)) console.error(`${PRODUCT_CLI}: trusted mode. Every app you approve can use any file and run any command, as you can.`);
}

const NO_OWNER_TOKEN = `There is no owner token yet. Make one with "${PRODUCT_CLI} owner-token --new".`;

function ownerToken(flags: Flags): void {
  const stateDir = resolveStateDir();
  if (flags.new) console.log(`Your new owner token, shown only now:\n\n  ${renewOwnerToken(stateDir)}\n\nSave it in a password manager. Apps that were connected have to be approved again.`);
  else console.log(hasOwnerToken(stateDir) ? "There is an owner token. Only its fingerprint is stored, so it cannot be shown again." : NO_OWNER_TOKEN);
}

function ownerTokenState(stateDir: string): string {
  try {
    return hasOwnerToken(stateDir) ? "set" : "not set";
  } catch (error) {
    if (error instanceof DamagedSignInError) return error.message;
    throw error;
  }
}

async function versionOf(program: string): Promise<string> {
  return promisify(execFile)(program, ["--version"], { timeout: 10_000, windowsHide: true }).then(({ stdout }) => stdout.split("\n")[0]!.trim(), () => "not found");
}

async function doctor(flags: Flags): Promise<void> {
  const [git, ripgrep, cloudflared, browser] = await Promise.all([versionOf("git"), versionOf("rg"), versionOf("cloudflared"), findSystemChromium()]);
  const stateDir = resolveStateDir();
  console.log([
    `ferry:        ${VERSION}`,
    `node:         ${process.version}`,
    `git:          ${git}`,
    `ripgrep:      ${ripgrep === "not found" ? "not found (search works, but slower)" : ripgrep}`,
    `browser:      ${browser ?? "not found (install Chrome, Edge or Chromium for the browser tools)"}`,
    `cloudflared:  ${cloudflared === "not found" ? "not found (only needed for a public address)" : cloudflared}`,
    `workspace:    ${resolveWorkspacePath(textFlag(flags, "workspace"))}`,
    `data folder:  ${stateDir}`,
    `owner token:  ${ownerTokenState(stateDir)}`,
    `apps:         ${isTrustedOwnerRemote(true) ? "trusted: any file, any command" : "limited to the project they select"}`,
  ].join("\n"));
}

function showLog(flags: Flags): void {
  const limit = numberFlag(flags, "limit") ?? 50;
  if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit needs a whole number from 1");
  const ledger = new Ledger(resolveStateDir());
  for (const { ts, type, ...fields } of ledger.latest(limit)) console.log(new Date(ts).toISOString(), type, JSON.stringify(fields));
  ledger.close();
}

// Node 22 warns about its own database at every start. That helps nobody who runs Ferry.
process.removeAllListeners("warning");
process.on("warning", (warning) => { if (warning.name !== "ExperimentalWarning") console.error(warning.name + ": " + warning.message); });

async function main(): Promise<void> {
  const { command, flags } = parseCommandLine(process.argv.slice(2));
  if (flags.version) return console.log(VERSION);
  if (flags.help) return console.log(HELP);
  switch (command) {
    case "start": return serve(await prepareStart(flags));
    case "serve": return serve(flags);
    case "owner-token": return ownerToken(flags);
    case "doctor": return doctor(flags);
    case "log": return showLog(flags);
    default:
      console.error(HELP);
      process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
  process.exit();
});
