import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findSystemChromium } from "../../host/browser-sessions.js";
import { clearRuntimeSettings, registeredTools, temporaryWorkspace, toolContext, type ToolAnswer, type Workspace } from "../../testing/fixtures.js";
import type { ToolContext } from "../../types.js";

const PAGE = '<!doctype html><title>Shop</title><button onclick="this.textContent = \'Bought\'">Buy</button><input aria-label="Name"><input type="file" aria-label="Photo" onchange="document.title = this.files[0].name">';
const noBrowser = (await findSystemChromium()) === undefined;

describe.skipIf(noBrowser)("the background browser", () => {
  let workspace: Workspace;
  let ctx: ToolContext;
  let events: Array<Record<string, unknown>>;
  let site: http.Server;
  let address: string;
  let browserSessionId: string;

  beforeEach(async () => {
    clearRuntimeSettings();
    workspace = await temporaryWorkspace();
    ({ ctx, events } = toolContext(workspace, { lease: "tests-only" }));
    site = http.createServer((_request, response) => { response.setHeader("content-type", "text/html").end(PAGE); });
    await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
    address = "http://127.0.0.1:" + (site.address() as AddressInfo).port;
    browserSessionId = (await call("browser_session_create", { projectId: "proj" })).structuredContent!.browserSessionId as string;
  });
  afterEach(async () => {
    await call("browser_session_close");
    site.closeAllConnections();
    await new Promise((done) => site.close(done));
    vi.unstubAllEnvs();
    await workspace.remove();
  });

  async function call(tool: string, input: Record<string, unknown> = {}, as: ToolContext = ctx): Promise<ToolAnswer> {
    return (await registeredTools(as))[tool]!.handler!({ browserSessionId, ...(tool.startsWith("browser_page") ? { pageName: "shop" } : {}), ...input });
  }
  const refused = (code: string) => ({ isError: true, structuredContent: { code } });

  it("opens, reads and uses a page, and shows it", async () => {
    expect(await call("browser_page_open", { url: address })).toMatchObject({ structuredContent: { title: "Shop", status: 200 } });
    const read = (await call("browser_page_snapshot")).structuredContent as { snapshotId: string; snapshot: { elements: Array<{ ref: string; text?: string; label?: string }> } };
    const ref = (name: string) => read.snapshot.elements.find(({ text, label }) => text === name || label === name)!.ref;
    const act = (input: Record<string, unknown>) => call("browser_page_action", { snapshotId: read.snapshotId, ...input });

    expect(await act({ ref: ref("Buy"), action: "click" })).toMatchObject({ structuredContent: { outcome: "executed", after: { text: "Bought" } } });
    expect(await act({ ref: ref("Name"), action: "setValue", value: "my secret name" })).toMatchObject({ structuredContent: { after: { value: "my secret name" } } });
    expect(JSON.stringify(events)).not.toContain("my secret name");

    await fs.writeFile(path.join(workspace.projectRoot, "cat.png"), "cat");
    await fs.writeFile(path.join(workspace.projectRoot, ".env"), "TOKEN=1");
    expect(await act({ ref: ref("Photo"), action: "upload", files: [".env"] })).toMatchObject(refused("SECRET_BLOCKED"));
    expect(await act({ ref: ref("Photo"), action: "upload", files: ["../state"] })).toMatchObject(refused("PATH_OUTSIDE_PROJECT"));
    expect((await act({ ref: ref("Photo"), action: "upload", files: ["cat.png"] })).isError).toBeUndefined();

    // The page renames itself when it gets the file.
    const { structuredContent: status } = await call("browser_session_status");
    expect(status).toMatchObject({ status: "active", pages: expect.arrayContaining([expect.objectContaining({ pageName: "shop", title: "cat.png" })]) });
    expect(status).not.toHaveProperty("cdpPort");

    const shot = await call("browser_page_screenshot");
    expect(shot.content?.map(({ type }) => type)).toEqual(["text", "image"]);
    expect((await fs.stat(shot.structuredContent!.path as string)).size).toBe(shot.structuredContent!.bytes);
  }, 60_000);

  it("opens files of its project only, and no file with secrets", async () => {
    await fs.writeFile(path.join(workspace.projectRoot, "report.html"), "<title>Report</title>");
    await fs.writeFile(path.join(workspace.projectRoot, ".env"), "TOKEN=1");
    await fs.writeFile(path.join(workspace.projectRoot, "..", "outside.html"), "outside");
    const open = (file: string) => call("browser_page_open", { url: "file://" + path.join(workspace.projectRoot, file) });
    expect(await open("report.html")).toMatchObject({ structuredContent: { title: "Report" } });
    expect(await open(".env")).toMatchObject(refused("SECRET_BLOCKED"));
    expect(await open("../outside.html")).toMatchObject(refused("PATH_OUTSIDE_PROJECT"));
    for (const url of ["javascript:alert(1)", "http://user:password@example.com", "not an address"]) {
      expect(await call("browser_page_open", { url }), url).toMatchObject(refused("INVALID_INPUT"));
    }
  }, 60_000);

  it("runs code only for the owner's trusted connection", async () => {
    await call("browser_page_open", { url: address });
    const code = "await page.getByText('Buy').click(); return page.locator('button').textContent();";
    expect(await call("browser_page_action", { code })).toMatchObject(refused("PERMISSION_DENIED"));

    vi.stubEnv("FERRY_REMOTE_POLICY", "trusted-owner");
    const trusted = { ...ctx, remote: true, ownerId: "owner" };
    const mine = (await call("browser_session_create", { projectId: "proj" }, trusted)).structuredContent!.browserSessionId;
    await call("browser_page_open", { browserSessionId: mine, url: address }, trusted);
    expect(await call("browser_page_action", { browserSessionId: mine, code }, trusted)).toMatchObject({ structuredContent: { ok: true, value: "Bought" } });
    // Another owner cannot use it.
    expect(await call("browser_page_snapshot", { browserSessionId: mine }, { ...trusted, ownerId: "someone else" })).toMatchObject(refused("PERMISSION_DENIED"));
    await call("browser_session_close", { browserSessionId: mine }, trusted);
  }, 60_000);
});
