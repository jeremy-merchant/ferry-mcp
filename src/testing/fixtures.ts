import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { vi } from "vitest";
import { renewOwnerToken } from "../auth/sign-in-store.js";
import { createHttpServer, defaultHttpServerConfig, type HttpServerConfig } from "../server/http.js";
import { createServer } from "../server/mcp-server.js";
import type { LeasePreset, ToolContext } from "../types.js";

/** Shared setup for tests. Not part of the built app. */

export const OWNER_TOKEN = "owner-token-for-tests-only";
export const REDIRECT_URI = "https://chatgpt.com/connector/oauth/test";

/** Hides the settings of a Ferry that runs these tests, except how to start a browser here. Undo with vi.unstubAllEnvs(). */
export function clearRuntimeSettings(): void {
  for (const name of Object.keys(process.env)) if (name.startsWith("FERRY_") && !name.startsWith("FERRY_CHROME_")) vi.stubEnv(name, undefined);
}

export interface Workspace {
  stateDir: string;
  projectRoot: string;
  remove: () => Promise<void>;
}

/** An empty state folder and an empty project. */
export async function temporaryWorkspace(): Promise<Workspace> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ferry-test-")));
  const [stateDir, projectRoot] = [path.join(root, "state"), path.join(root, "project")];
  await Promise.all([fs.mkdir(stateDir), fs.mkdir(projectRoot)]);
  return { stateDir, projectRoot, remove: () => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

export interface ToolContextOptions {
  /** Selects the project "proj" with this lease. Without it no project is selected. */
  lease?: LeasePreset;
  remote?: boolean;
}

/** A context with one project, "proj". The session lives in memory and audit events are collected. */
export function toolContext(
  { stateDir, projectRoot }: Pick<Workspace, "stateDir" | "projectRoot">,
  { lease, remote }: ToolContextOptions = {},
): { ctx: ToolContext; events: Array<Record<string, unknown>> } {
  const events: Array<Record<string, unknown>> = [];
  const registry = [{ projectId: "proj", name: "proj", root: projectRoot, aliases: [] }];
  const now = Date.now();
  let session: unknown = {
    activeProjectId: lease ? "proj" : null,
    mode: "read",
    lease: lease ? { projectId: "proj", projectRoot, leaseId: "lease", preset: lease, issuedAt: now, expiresAt: now + 60_000 } : null,
  };
  const workspaceRoot = path.dirname(projectRoot);
  const ctx: ToolContext = {
    workspaceRoot,
    stateDir,
    registry,
    ...(remote === undefined ? {} : { remote }),
    ledger: { append: async (event) => { events.push(event); } },
    store: {
      loadProjects: async () => registry,
      saveProjects: async () => undefined,
      getSession: async () => session,
      setSession: async (next) => { session = next; },
      getProjectLeases: async () => [],
      addProjectLease: async () => undefined,
    },
    config: {
      workspaceRoot,
      stateDir,
    },
  };
  return { ctx, events };
}

export interface ToolAnswer {
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type?: string; text?: string }>;
  isError?: boolean;
}

export interface RegisteredTool {
  handler?: (input: Record<string, unknown>, extra?: unknown) => Promise<ToolAnswer>;
  inputSchema?: { safeParse: (value: unknown) => { success: boolean } };
}

/** The tools a server offers, by name, without a client in between. */
export async function registeredTools(ctx: ToolContext): Promise<Record<string, RegisteredTool>> {
  return (createServer(ctx) as unknown as { _registeredTools: Record<string, RegisteredTool> })._registeredTools;
}

export interface RunningFerry {
  baseUrl: string;
  stop: () => Promise<void>;
}

/** Serves the context over HTTP on this computer, with OWNER_TOKEN as its owner token. */
export async function startFerry(ctx: ToolContext, settings: Partial<HttpServerConfig> = {}): Promise<RunningFerry> {
  renewOwnerToken(ctx.stateDir, OWNER_TOKEN);
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const running = createHttpServer(ctx, defaultHttpServerConfig({ port, publicUrl: baseUrl, ...settings }));
  const server = running.app.listen(port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => server.once("listening", resolve).once("error", reject));
  return {
    baseUrl,
    stop: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      running.close();
    },
  };
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** A chat app that has registered with Ferry. */
export interface ChatApp {
  clientId: string;
  redirectUri: string;
  /** Shows, when the code is exchanged, that the same app asked for it (PKCE). */
  verifier: string;
}

export function requestRegistration(baseUrl: string, redirectUri: string, name = "Test client"): Promise<Response> {
  return fetch(`${baseUrl}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
  });
}

export async function registerApp(baseUrl: string, redirectUri = REDIRECT_URI, name?: string): Promise<ChatApp> {
  const { client_id } = await (await requestRegistration(baseUrl, redirectUri, name)).json() as { client_id: string };
  return { clientId: client_id, redirectUri, verifier: randomBytes(32).toString("base64url") };
}

/** What an app asks for on the approval page. A field set to undefined is left out. */
export function approvalFields(baseUrl: string, app: ChatApp, changes: Record<string, string | undefined> = {}): URLSearchParams {
  const fields: Record<string, string | undefined> = {
    response_type: "code",
    client_id: app.clientId,
    redirect_uri: app.redirectUri,
    code_challenge: createHash("sha256").update(app.verifier).digest("base64url"),
    code_challenge_method: "S256",
    scope: "ferry",
    state: "state-of-the-app",
    resource: `${baseUrl}/mcp`,
    ...changes,
  };
  return new URLSearchParams(Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/** Sends the approval page's form, without following the redirect back to the app. */
export function approve(baseUrl: string, fields: URLSearchParams, ownerToken = OWNER_TOKEN, headers: Record<string, string> = {}): Promise<Response> {
  const body = new URLSearchParams(fields);
  body.set("owner_token", ownerToken);
  return fetch(`${baseUrl}/authorize`, { method: "POST", redirect: "manual", headers, body });
}

export function requestToken(baseUrl: string, fields: Record<string, string>): Promise<Response> {
  return fetch(`${baseUrl}/token`, { method: "POST", body: new URLSearchParams(fields) });
}

/** The fields that turn an approval's code into tokens. */
export function codeFields(baseUrl: string, app: ChatApp, code: string): Record<string, string> {
  return { grant_type: "authorization_code", client_id: app.clientId, redirect_uri: app.redirectUri, code, code_verifier: app.verifier, resource: `${baseUrl}/mcp` };
}

/** Goes through registration, owner approval and the code exchange like a chat client does. */
export async function signIn(baseUrl: string, publicUrl = baseUrl): Promise<string> {
  const app = await registerApp(baseUrl);
  const approved = await approve(baseUrl, approvalFields(publicUrl, app));
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  const exchanged = await requestToken(baseUrl, codeFields(publicUrl, app, code));
  const { access_token } = await exchanged.json() as { access_token?: string };
  if (!access_token) throw new Error(`sign-in failed with status ${exchanged.status}`);
  return access_token;
}

/** Signs in and connects a real MCP client, the way a chat app reaches Ferry. */
export async function connectClient(baseUrl: string, name = "test-client"): Promise<Client> {
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${await signIn(baseUrl)}` } },
  }));
  return client;
}
