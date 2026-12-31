import { promises as fs } from "node:fs";
import path from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approvalFields, approve, clearRuntimeSettings, codeFields, connectClient, registerApp, requestRegistration, requestToken, signIn, startFerry,
  temporaryWorkspace, toolContext, type RunningFerry, type ToolAnswer, type Workspace,
} from "../testing/fixtures.js";
import { Store } from "../state/store.js";
import type { HttpServerConfig } from "./http.js";

let workspace: Workspace;
let ferry: RunningFerry;
const clients: Client[] = [];

async function start(settings: Partial<HttpServerConfig> = {}): Promise<void> {
  const { ctx } = toolContext(workspace);
  const store = new Store(workspace.stateDir);
  await store.saveProjects(ctx.registry);
  ferry = await startFerry({ ...ctx, store, runtime: { hostId: "host", instanceId: "i", sessionId: "s", releaseId: "test", startedAt: 0 } }, settings);
}
async function connect(name?: string): Promise<Client> {
  const client = await connectClient(ferry.baseUrl, name);
  clients.push(client);
  return client;
}
const call = async (client: Client, name: string, input: Record<string, unknown> = {}) => await client.callTool({ name, arguments: { projectId: "proj", ...input } }) as ToolAnswer;
const post = (headers: Record<string, string>, body: unknown = { jsonrpc: "2.0", id: 1, method: "tools/list" }) =>
  fetch(ferry.baseUrl + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });

beforeEach(async () => {
  clearRuntimeSettings();
  workspace = await temporaryWorkspace();
  await fs.writeFile(path.join(workspace.projectRoot, "hello.txt"), "hello\n");
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
  await ferry?.stop();
  vi.unstubAllEnvs();
  await workspace.remove();
});

describe("a chat app", () => {
  it("works on a project after the owner approved it", async () => {
    await start();
    const client = await connect();
    expect(client.getInstructions()).toContain("project_select");
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name)).toEqual(expect.arrayContaining(["project_select", "file_apply_patch", "change_undo", "local_shell_run", "browser_page_open"]));
    for (const tool of tools) expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: expect.any(Boolean), destructiveHint: expect.any(Boolean) });

    expect(await call(client, "file_read_slice", { path: "hello.txt" })).toMatchObject({ structuredContent: { content: expect.stringContaining("hello") } });
    expect(await call(client, "file_create", { path: "new.txt", content: "x" })).toMatchObject({ isError: true, structuredContent: { code: "LEASE_REQUIRED" } });
    await call(client, "project_select", { preset: "full-write" });
    expect(await call(client, "file_create", { path: "new.txt", content: "x" })).toMatchObject({ structuredContent: { path: "new.txt", ferryToolCall: { tool: "file_create", ok: true } } });
    expect(await fs.readFile(path.join(workspace.projectRoot, "new.txt"), "utf8")).toBe("x");
  });

  it("keeps its permission when it opens a new connection", async () => {
    await start();
    await call(await connect(), "project_select", { preset: "tests-only" });
    const again = await connect();
    expect(await call(again, "local_shell_run", { command: "echo again" })).toMatchObject({ structuredContent: { commandExitCode: 0 } });
    expect(await call(again, "file_create", { path: "new.txt", content: "x" })).toMatchObject({ isError: true, structuredContent: { code: "PERMISSION_DENIED" } });
  });

  it("stays inside the project, and sees no secrets", async () => {
    await start();
    await fs.writeFile(path.join(workspace.projectRoot, ".env"), "TOKEN=1\n");
    await fs.writeFile(path.join(workspace.projectRoot, "..", "outside.txt"), "outside\n");
    const client = await connect();
    await call(client, "project_select", { preset: "full-write" });
    for (const [tool, input] of [
      ["file_read_slice", { path: "../outside.txt" }], ["file_read_slice", { path: ".env" }], ["file_create", { path: "../made.txt", content: "x" }],
      ["local_shell_run", { command: "cat .env" }], ["local_shell_run", { command: "curl https://example.com" }], ["local_shell_run", { command: "true", cwd: ".." }],
      ["project_select", { path: path.dirname(workspace.stateDir), projectId: undefined }],
    ] as const) {
      expect(await call(client, tool, input), JSON.stringify(input)).toMatchObject({ isError: true });
    }
  });

  it("gets the data in the text too, unless it is known to read the data", async () => {
    await start();
    const text = async (name?: string) => (await call(await connect(name), "file_read_slice", { path: "hello.txt" })).content?.[0]?.text;
    expect(await text("some-client")).toContain('"content":"1\\thello');
    expect(await text("openai-mcp")).not.toContain('"content"');
  });

  it("may do everything in trusted mode", async () => {
    vi.stubEnv("FERRY_REMOTE_POLICY", "trusted-owner");
    await start();
    const outside = path.join(workspace.projectRoot, "..", "outside.txt");
    await fs.writeFile(outside, "outside\n");
    expect(await call(await connect(), "file_read_slice", { path: outside })).toMatchObject({ structuredContent: { content: expect.stringContaining("outside") } });
  });
});

describe("whoever is not approved", () => {
  it("gets in nowhere", async () => {
    await start();
    const refused = await post({});
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp");
    expect((await post({ authorization: "Bearer wrong" })).status).toBe(401);
    expect((await requestRegistration(ferry.baseUrl, "https://attacker.example/callback")).status).toBe(400);

    const app = await registerApp(ferry.baseUrl);
    const denied = await approve(ferry.baseUrl, approvalFields(ferry.baseUrl, app), "wrong-token-wrong-token");
    expect(denied.headers.get("location")).toBeNull();
  });

  it("is locked out after five wrong tokens", async () => {
    await start();
    const app = await registerApp(ferry.baseUrl);
    const attempt = (token?: string) => approve(ferry.baseUrl, approvalFields(ferry.baseUrl, app), token);
    for (let round = 0; round < 5; round += 1) await attempt("wrong-token-wrong-token");
    expect((await attempt()).headers.get("location")).toBeNull();
  });

  it("cannot use the session or the token of another app", async () => {
    await start();
    const [mine, other] = [await signIn(ferry.baseUrl), await signIn(ferry.baseUrl)];
    const opened = await post({ authorization: "Bearer " + mine }, {
      jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mine", version: "1" } },
    });
    const session = opened.headers.get("mcp-session-id")!;
    expect(session).toBeTruthy();
    expect((await post({ authorization: "Bearer " + mine, "mcp-session-id": session })).status).toBe(200);
    expect((await post({ authorization: "Bearer " + other, "mcp-session-id": session })).status).toBe(403);

    // A code is worth nothing without the secret of the app that asked for it.
    const app = await registerApp(ferry.baseUrl);
    const approved = await approve(ferry.baseUrl, approvalFields(ferry.baseUrl, app));
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    expect((await requestToken(ferry.baseUrl, { ...codeFields(ferry.baseUrl, app, code), code_verifier: "x".repeat(43) })).status).toBe(400);
  });

  it("cannot come through another site", async () => {
    await start();
    const token = await signIn(ferry.baseUrl);
    const status = (headers: Record<string, string>, target = "/healthz") => fetch(ferry.baseUrl + target, { headers }).then((response) => response.status);
    expect(await status({})).toBe(200);
    expect(await status({ origin: "https://attacker.example" })).toBe(403);
    expect((await post({ origin: "http://attacker.example", authorization: "Bearer " + token })).status).toBe(403);
  });
});

it("closes sessions that nobody uses, and reports it once when nobody is left", async () => {
  const onIdleTimeout = vi.fn();
  // Long enough for a slow computer to finish connecting.
  await start({ sessionTtlMs: 2_000, idleShutdownMs: 2_500, onIdleTimeout });
  await connect();
  expect(onIdleTimeout).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(onIdleTimeout).toHaveBeenCalledTimes(1), { timeout: 20_000 });
  // Ferry looks every second here, so a second report would come by then.
  await new Promise((done) => setTimeout(done, 1_500));
  expect(onIdleTimeout).toHaveBeenCalledTimes(1);
});
