import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approvalFields, approve, clearRuntimeSettings, codeFields, OWNER_TOKEN, registerApp, requestRegistration, requestToken, startFerry, temporaryWorkspace, toolContext,
  type ChatApp, type RunningFerry, type Workspace,
} from "../testing/fixtures.js";
import { renewOwnerToken } from "./sign-in-store.js";

let workspace: Workspace;
let ferry: RunningFerry;
let events: Array<Record<string, unknown>>;

beforeEach(async () => {
  clearRuntimeSettings();
  workspace = await temporaryWorkspace();
  const made = toolContext(workspace);
  events = made.events;
  ferry = await startFerry(made.ctx);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await ferry.stop();
  await workspace.remove();
});

const back = (response: Response): URL => new URL(response.headers.get("location")!);
const mayCall = async (access: string) => (await fetch(ferry.baseUrl + "/mcp", { headers: { authorization: "Bearer " + access } })).status !== 401;
const askFor = (app: ChatApp, changes: Record<string, string | undefined> = {}) =>
  fetch(`${ferry.baseUrl}/authorize?${approvalFields(ferry.baseUrl, app, changes)}`, { redirect: "manual" });

async function codeFor(app: ChatApp, changes: Record<string, string | undefined> = {}): Promise<string> {
  return back(await approve(ferry.baseUrl, approvalFields(ferry.baseUrl, app, changes))).searchParams.get("code")!;
}
async function tokensFor(fields: Record<string, string>) {
  const response = await requestToken(ferry.baseUrl, fields);
  return { status: response.status, ...await response.json() as { access_token: string; refresh_token: string; expires_in: number; scope: string; error?: string } };
}

describe("an app", () => {
  it("gets in through the owner's page", async () => {
    const app = await registerApp(ferry.baseUrl, undefined, 'My "chat" <app>');
    const page = await askFor(app, { ui_locales: "ko" });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('lang="ko"');
    expect(html).toContain("My &#34;chat&#34; &#60;app&#62;");
    expect(html).toContain(app.redirectUri);
    for (const script of /src="([^"]+)"/u.exec(html)!.slice(1)) expect((await fetch(ferry.baseUrl + script)).status).toBe(200);

    // What the page's form sends, together with the token as it comes out of a password manager.
    const form = new URLSearchParams([...html.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/gu)].map(([, name, value]) => [name!, value!]));
    const approved = back(await approve(ferry.baseUrl, form, ` ${OWNER_TOKEN}\n`));
    expect(approved.href).toContain(app.redirectUri);
    expect(approved.searchParams.get("state")).toBe("state-of-the-app");

    const first = await tokensFor(codeFields(ferry.baseUrl, app, approved.searchParams.get("code")!));
    expect(first).toMatchObject({ status: 200, token_type: "bearer", expires_in: 3600, scope: "ferry" });
    expect(await mayCall(first.access_token)).toBe(true);

    const renewal = { grant_type: "refresh_token", client_id: app.clientId, refresh_token: first.refresh_token };
    const second = await tokensFor(renewal);
    expect(second.refresh_token).toBe(first.refresh_token);
    expect(await mayCall(second.access_token)).toBe(true);

    await fetch(ferry.baseUrl + "/revoke", { method: "POST", body: new URLSearchParams({ client_id: app.clientId, token: first.refresh_token }) });
    expect(await mayCall(second.access_token)).toBe(false);
    expect(await tokensFor(renewal)).toMatchObject({ status: 400, error: "invalid_grant" });
    expect(events).toEqual([expect.objectContaining({ type: "sign_in", outcome: "approved", appName: 'My "chat" <app>' })]);
  });

  it("need not name a scope, but cannot ask for one that Ferry does not have", async () => {
    const app = await registerApp(ferry.baseUrl);
    expect(await (await askFor(app, { scope: undefined })).text()).not.toContain('name="scope"');
    for (const scope of [undefined, ""]) expect(await codeFor(app, { scope }), scope).toBeTruthy();
    expect(back(await askFor(app, { scope: "ferry admin" })).searchParams.get("error")).toBe("invalid_scope");
  });

  it("has to ask for this Ferry", async () => {
    const app = await registerApp(ferry.baseUrl);
    for (const resource of [undefined, "https://other.example/mcp"]) {
      expect(back(await askFor(app, { resource })).searchParams.get("error")).toBe("invalid_target");
    }
    expect(await tokensFor({ ...codeFields(ferry.baseUrl, app, await codeFor(app)), resource: "https://other.example/mcp" })).toMatchObject({ error: "invalid_target" });

    const muse = await registerApp(ferry.baseUrl, "https://agent.meta.ai/api/hatch/oauth/callback");
    const code = await codeFor(muse, { resource: undefined });
    const { resource: _none, ...fields } = codeFields(ferry.baseUrl, muse, code);
    expect(await mayCall((await tokensFor(fields)).access_token)).toBe(true);
  });

  it("can use its code once, and no other app can", async () => {
    const [app, other] = [await registerApp(ferry.baseUrl), await registerApp(ferry.baseUrl)];
    const code = await codeFor(app);
    expect(await tokensFor({ ...codeFields(ferry.baseUrl, app, code), client_id: other.clientId })).toMatchObject({ status: 400, error: "invalid_grant" });
    expect(await tokensFor(codeFields(ferry.baseUrl, app, code))).toMatchObject({ status: 200 });
    expect(await tokensFor(codeFields(ferry.baseUrl, app, code))).toMatchObject({ status: 400, error: "invalid_grant" });
    expect(await tokensFor({ ...codeFields(ferry.baseUrl, app, await codeFor(app)), redirect_uri: "https://chatgpt.com/other" })).toMatchObject({ error: "invalid_grant" });

    vi.useFakeTimers({ toFake: ["Date"] });
    const late = await codeFor(app);
    vi.advanceTimersByTime(5 * 60_000);
    expect(await tokensFor(codeFields(ferry.baseUrl, app, late))).toMatchObject({ error: "invalid_grant" });
  });

  it("is out as soon as there is a new owner token", async () => {
    const app = await registerApp(ferry.baseUrl);
    const { access_token } = await tokensFor(codeFields(ferry.baseUrl, app, await codeFor(app)));
    const code = await codeFor(app);
    renewOwnerToken(workspace.stateDir);
    expect(await mayCall(access_token)).toBe(false);
    expect(await tokensFor(codeFields(ferry.baseUrl, app, code))).toMatchObject({ error: "invalid_grant" });
    expect((await approve(ferry.baseUrl, approvalFields(ferry.baseUrl, app))).status).toBe(401);
  });

  it("may only return to a place that Ferry knows", async () => {
    // A browser drops the way back if the page's own rules do not name it.
    const local = await askFor(await registerApp(ferry.baseUrl, "http://localhost:4100/back"));
    expect(local.headers.get("content-security-policy")).toMatch(/form-action 'self' https: http:\/\/localhost:\* http:\/\/127\.0\.0\.1:\*(;|$)/u);

    const refused = await requestRegistration(ferry.baseUrl, "https://attacker.example/back");
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "invalid_redirect_uri" });
    const app = await registerApp(ferry.baseUrl);
    expect((await askFor({ ...app, redirectUri: "https://chatgpt.com/other" })).status).toBe(400);
  });
});

it("makes whoever guesses the owner token wait, and nobody else", async () => {
  const app = await registerApp(ferry.baseUrl);
  const attempt = (token: string, from: string) => approve(ferry.baseUrl, approvalFields(ferry.baseUrl, app), token, { "x-forwarded-for": from });
  vi.useFakeTimers({ toFake: ["Date"] });
  for (let i = 0; i < 5; i += 1) expect((await attempt("a guess", "192.0.2.1")).status).toBe(401);
  const paused = await attempt(OWNER_TOKEN, "192.0.2.1");
  expect(paused.status).toBe(429);
  expect(paused.headers.get("retry-after")).toBe("900");
  expect((await attempt(OWNER_TOKEN, "192.0.2.2")).status).toBe(302);
  vi.advanceTimersByTime(15 * 60_000);
  expect((await attempt(OWNER_TOKEN, "192.0.2.1")).status).toBe(302);

  expect(events.map(({ outcome }) => outcome)).toEqual([...Array<string>(5).fill("wrong-token"), "paused", "approved", "approved"]);
  expect(JSON.stringify(events)).not.toMatch(/a guess|192\.0\.2|owner-token-for/u);
});

it("lets one Gemini app connect several Google accounts to this Ferry", async () => {
  const account = (id: number, server = "ferry_example_com") => `https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-${id}-${server}`;
  const app = await registerApp(ferry.baseUrl, account(100000001));
  const second = { ...app, redirectUri: account(100000002) };
  expect((await askFor(second)).status).toBe(200);
  expect((await askFor(app)).status).toBe(200);
  expect((await askFor({ ...app, redirectUri: account(100000003, "other_example_com") })).status).toBe(400);
  expect((await askFor({ ...await registerApp(ferry.baseUrl), redirectUri: account(100000002) })).status).toBe(400);

  // A page takes the owner back to Google, because some phones drop the redirect.
  const approved = await approve(ferry.baseUrl, approvalFields(ferry.baseUrl, second));
  expect(approved.status).toBe(200);
  const code = /href="[^"]*[?&#0-9;]code=([\w-]+)/u.exec(await approved.text())![1]!;
  expect(await tokensFor(codeFields(ferry.baseUrl, second, code))).toMatchObject({ status: 200 });
});

it("takes an app back whose registration was deleted, if it returns to a known place", async () => {
  const lost = (redirectUri: string, clientId = "ferry-" + randomUUID()): ChatApp => ({ clientId, redirectUri, verifier: "v".repeat(43) });
  const app = lost("https://claude.ai/back");
  expect(await (await askFor(app)).text()).toContain("<dd>claude.ai</dd>");
  expect(await tokensFor(codeFields(ferry.baseUrl, app, await codeFor(app)))).toMatchObject({ status: 200 });
  expect((await askFor(lost("https://attacker.example/back"))).status).toBe(400);
  expect((await askFor(lost("https://claude.ai/back", "chosen-by-someone"))).status).toBe(400);
});
