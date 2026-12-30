import { statSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runWithModelToolDeadline, withinModelToolDeadline } from "../model-tool-deadline.js";
import { StateDatabase } from "../state/sqlite.js";
import {
  assertIsolatedBrowserSessionBinding,
  closeIsolatedBrowserSession,
  createIsolatedBrowserSession,
  findSystemChromium,
  isolatedBrowserAction,
  isolatedBrowserAriaSnapshot,
  isolatedBrowserCode,
  browserHandOffInternals,
  isolatedBrowserInternals,
  isolatedBrowserListPages,
  isolatedBrowserNavigate,
  isolatedBrowserScreenshot,
  isolatedBrowserSnapshot,
  isolatedBrowserWait,
  listIsolatedBrowserSessions,
  reconcileIsolatedBrowserSessions,
  startIsolatedBrowserExpirySweep,
  type IsolatedBrowserSession,
} from "./browser-sessions.js";

const roots: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
  await Promise.all(roots.splice(0).map(async (root) => {
    const sessions = listIsolatedBrowserSessions(root);
    await Promise.all(sessions.map((session) => closeIsolatedBrowserSession(
      root,
      session.browserSessionId,
      session.transportSessionId,
      session.ownerId,
      "test-cleanup",
    ).catch(() => undefined)));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }));
});

async function loopback(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback server has no TCP address");
  return `http://127.0.0.1:${address.port}`;
}

async function fixture(overrides: Partial<IsolatedBrowserSession> = {}) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "ferry-browser-session-"));
  roots.push(stateDir);
  const browserSessionId = overrides.browserSessionId ?? "browser-test";
  const profileDir = path.join(stateDir, "browsers", browserSessionId, "profile");
  const downloadsDir = path.join(stateDir, "browsers", browserSessionId, "downloads");
  await mkdir(profileDir, { recursive: true });
  const now = Date.now();
  const record: IsolatedBrowserSession = {
    browserSessionId,
    hostId: "host-test",
    ownerId: "owner-a",
    transportSessionId: "transport-a",
    attachedUntil: now + 60_000,
    status: "active",
    pid: 0,
    cdpPort: 9,
    profileDir,
    downloadsDir,
    createdAt: now,
    updatedAt: now,
    lastActiveAt: now,
    expiresAt: now + 60_000,
    maxPages: 20,
    ...overrides,
  };
  const database = new StateDatabase(stateDir);
  database.setJson(isolatedBrowserInternals.namespace, browserSessionId, record);
  database.close();
  return { stateDir, record };
}

describe("isolated browser session lifecycle", () => {
  it("uses the browser from FERRY_CHROME_EXECUTABLE", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ferry-chrome-env-"));
    roots.push(root);
    const executable = path.join(root, "my-chrome");
    await writeFile(executable, "");
    const previous = process.env.FERRY_CHROME_EXECUTABLE;
    try {
      process.env.FERRY_CHROME_EXECUTABLE = executable;
      await expect(findSystemChromium()).resolves.toBe(executable);
    } finally {
      if (previous === undefined) delete process.env.FERRY_CHROME_EXECUTABLE;
      else process.env.FERRY_CHROME_EXECUTABLE = previous;
    }
  });

  it.skipIf(process.platform === "win32")("says at once when the browser does not run", async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "ferry-chrome-broken-"));
    roots.push(stateDir);
    const executable = path.join(stateDir, "broken-chrome");
    await writeFile(executable, "#!/bin/sh\nexit 7\n", { mode: 0o755 });
    vi.stubEnv("FERRY_CHROME_EXECUTABLE", executable);
    try {
      await expect(createIsolatedBrowserSession({ stateDir, hostId: "host", ownerId: "owner", transportSessionId: "transport" })).rejects.toThrow(/exit code 7/u);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 10_000);

  it("keeps the cross-process command lease beyond every bounded browser operation with margin", () => {
    expect(isolatedBrowserInternals.commandLeaseMs).toBeGreaterThanOrEqual(
      isolatedBrowserInternals.maxBrowserOperationMs + isolatedBrowserInternals.commandLeaseMarginMs,
    );
  });

  it("keeps one deterministic winner for a repeated semantic page-name binding", async () => {
    const { stateDir, record } = await fixture({ pages: {} });
    expect(isolatedBrowserInternals.bindPageName(stateDir, record, "work", "target-a")).toBe("target-a");
    expect(isolatedBrowserInternals.bindPageName(stateDir, record, "work", "target-b")).toBe("target-a");
    expect(listIsolatedBrowserSessions(stateDir)[0]?.pages).toEqual({ work: "target-a" });
  });

  it("releases the command queue when database construction fails", async () => {
    const { stateDir, record } = await fixture();
    const database = new StateDatabase(stateDir);
    database.close();
    await rm(path.join(stateDir, "state.sqlite3"), { force: true });
    await mkdir(path.join(stateDir, "state.sqlite3"));

    await expect(isolatedBrowserInternals.commandLease(stateDir, record, "owner-a", async () => "first"))
      .rejects.toThrow();
    expect(isolatedBrowserInternals.commandQueueSize()).toBe(0);
    await rm(path.join(stateDir, "state.sqlite3"), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

    await expect(isolatedBrowserInternals.commandLease(stateDir, record, "owner-a", async () => "second"))
      .resolves.toBe("second");
  });

  it("never starts a queued browser mutation after its inherited model-tool deadline has expired", async () => {
    const { stateDir, record } = await fixture();
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstEntered = new Promise<void>((resolve) => { firstStarted = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const first = isolatedBrowserInternals.commandLease(stateDir, record, "owner-a", async () => {
      firstStarted();
      await firstGate;
      return "first";
    });
    await firstEntered;

    const previousDeadline = process.env.FERRY_MODEL_TOOL_DEADLINE_MS;
    let secondStarted = false;
    try {
      process.env.FERRY_MODEL_TOOL_DEADLINE_MS = "20";
      const secondOutcome = runWithModelToolDeadline(async () => await withinModelToolDeadline(
        isolatedBrowserInternals.commandLease(stateDir, record, "owner-a", async () => {
          secondStarted = true;
          return "second";
        }),
        "queued-browser-mutation",
      )).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await new Promise((resolve) => setTimeout(resolve, 35));
      releaseFirst();
      await first;
      const outcome = await secondOutcome;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.error).toMatchObject({ code: "TOOL_DEADLINE_EXCEEDED" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(secondStarted).toBe(false);
    } finally {
      releaseFirst();
      if (previousDeadline === undefined) delete process.env.FERRY_MODEL_TOOL_DEADLINE_MS;
      else process.env.FERRY_MODEL_TOOL_DEADLINE_MS = previousDeadline;
      await first.catch(() => undefined);
    }
  });

  it("belongs to one owner and one project", async () => {
    const { stateDir, record } = await fixture({ projectId: "project-a" });
    const caller = { hostId: "host-test", ownerId: "owner-a", projectId: "project-a" };
    const check = (changes: Partial<typeof caller>) => () => assertIsolatedBrowserSessionBinding(stateDir, record.browserSessionId, { ...caller, ...changes });
    expect(check({})).not.toThrow();
    expect(check({ projectId: "project-b" })).toThrowError(expect.objectContaining({ code: "PERMISSION_DENIED" }));
    expect(check({ ownerId: "owner-b" })).toThrowError(expect.objectContaining({ code: "PERMISSION_DENIED" }));
  });

  it("persists semantic page names and scopes refs to a document", async () => {
    const origin = await loopback((request, response) => {
      response.setHeader("content-type", "text/html");
      response.end(`<!doctype html><title>${request.url}</title><button id=old>Old</button><select id=choice><option value=a>A</option><option value=b>B</option></select><input id=text>`);
    });
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "ferry-browser-live-"));
    roots.push(stateDir);
    const transportSessionId = "transport-live";
    const ownerId = "owner-live";
    const record = await createIsolatedBrowserSession({ stateDir, hostId: "host-live", ownerId, transportSessionId });
    try {
      await isolatedBrowserNavigate({ stateDir, browserSessionId: record.browserSessionId, transportSessionId, ownerId, pageName: "work", url: `${origin}/first`, timeoutMs: 5_000 });
      const actionInput = { stateDir, browserSessionId: record.browserSessionId, transportSessionId, ownerId, pageName: "work", action: "setValue" as const };
      const selectResult = await isolatedBrowserAction({ ...actionInput, selector: "#choice", value: "b" });
      expect(selectResult.before?.value).toBe("a");
      expect(selectResult.after?.value).toBe("b");
      const textResult = await isolatedBrowserAction({ ...actionInput, selector: "#text", value: "text still works" });
      expect(textResult.after?.value).toBe("text still works");
      const boundPages = await isolatedBrowserListPages(stateDir, record.browserSessionId, transportSessionId, ownerId);
      expect(boundPages).toHaveLength(2);
      expect(boundPages.filter((page) => page.pageName === "work")).toHaveLength(1);
      await isolatedBrowserNavigate({ stateDir, browserSessionId: record.browserSessionId, transportSessionId, ownerId, pageName: "reference", url: `${origin}/second`, timeoutMs: 5_000 });
      const before = await isolatedBrowserListPages(stateDir, record.browserSessionId, transportSessionId, ownerId);
      expect(before.map((page) => page.pageName)).toEqual(expect.arrayContaining(["work", "reference"]));

      const snapshot = await isolatedBrowserSnapshot({ stateDir, browserSessionId: record.browserSessionId, transportSessionId, ownerId, pageName: "work" });
      expect(snapshot.snapshotId).toMatch(/^browser_snapshot_/u);
      expect(snapshot.snapshot.elements[0]?.ref).toBe("@e1");
      await isolatedBrowserNavigate({ stateDir, browserSessionId: record.browserSessionId, transportSessionId, ownerId, pageName: "work", url: `${origin}/replacement`, timeoutMs: 5_000 });
      await expect(isolatedBrowserAction({ stateDir, browserSessionId: record.browserSessionId, transportSessionId, ownerId, pageName: "work", snapshotId: snapshot.snapshotId, selector: "@e1", action: "click" })).rejects.toThrow(/stale snapshot/u);

      const persisted = listIsolatedBrowserSessions(stateDir)[0]!;
      expect(persisted.pages?.work).toBeTruthy();
      expect(persisted.pages?.reference).toBeTruthy();
    } finally {
      await closeIsolatedBrowserSession(stateDir, record.browserSessionId, transportSessionId, ownerId, "test-complete");
    }
  }, 120_000);

  it("snapshots and acts on elements inside open shadow roots, including nested and repeated widgets", async () => {
    const origin = await loopback((request, response) => {
      response.setHeader("content-type", "text/html");
      if (request.url === "/upload") { response.end("<div class=upload></div><script>{const r=document.querySelector(\".upload\").attachShadow({mode:\"open\"});r.innerHTML='<label for=f>Upload PDF</label><input id=f type=file accept=\"application/pdf\" style=\"display:none\">';}</script>"); return; }
      response.end("<!doctype html><title>widget</title><h1>Order</h1>\n<div id=widget-a class=widget></div><div class=widget></div><div id=sealed></div>\n<script>\nfor (const host of document.querySelectorAll(\".widget\")) {\n  const root = host.attachShadow({ mode: \"open\" });\n  root.innerHTML = '<div><span>Size</span><input type=text aria-label=\"width\"></div><div><button type=button>PDF upload</button><div class=inner></div></div>';\n  const button = root.querySelector(\"button\");\n  button.addEventListener(\"click\", () => { button.textContent = \"PDF selected\"; });\n  const nested = root.querySelector(\".inner\").attachShadow({ mode: \"open\" });\n  nested.innerHTML = '<button type=button>Add to cart</button>';\n  nested.querySelector(\"button\").addEventListener(\"click\", (event) => { event.target.textContent = \"In cart\"; });\n}\ndocument.getElementById(\"sealed\").attachShadow({ mode: \"closed\" }).innerHTML = \"<button>Hidden closed</button>\";\n</script>");
    });
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "ferry-browser-shadow-"));
    roots.push(stateDir);
    const transportSessionId = "transport-shadow";
    const ownerId = "owner-shadow";
    const record = await createIsolatedBrowserSession({ stateDir, hostId: "host-shadow", ownerId, transportSessionId });
    try {
      const base = { stateDir, browserSessionId: record.browserSessionId, transportSessionId, ownerId, pageName: "shop" };
      await isolatedBrowserNavigate({ ...base, url: `${origin}/widget`, timeoutMs: 5_000 });
      const { snapshotId, snapshot } = await isolatedBrowserSnapshot({ ...base, view: "full" });
      const elements = snapshot.elements as Array<{ ref: string; tag: string; text?: string; label?: string | null }>;
      const pdfButtons = elements.filter((el) => el.tag === "button" && el.text === "PDF upload");
      const cartButtons = elements.filter((el) => el.tag === "button" && el.text === "Add to cart");
      const widthInputs = elements.filter((el) => el.tag === "input" && el.label === "width");
      expect(pdfButtons).toHaveLength(2);
      expect(cartButtons).toHaveLength(2);
      expect(widthInputs).toHaveLength(2);
      expect(elements.some((el) => el.text === "Hidden closed")).toBe(false);

      const pdf = await isolatedBrowserAction({ ...base, snapshotId, selector: pdfButtons[1]!.ref, action: "click" });
      expect(pdf.after?.text).toBe("PDF selected");
      const width = await isolatedBrowserAction({ ...base, snapshotId, selector: widthInputs[0]!.ref, action: "setValue", value: "65" });
      expect(width.after?.value).toBe("65");
      const cart = await isolatedBrowserAction({ ...base, snapshotId, selector: cartButtons[0]!.ref, action: "click" });
      expect(cart.after?.text).toBe("In cart");

      const after = await isolatedBrowserSnapshot({ ...base, view: "full" });
      const texts = (after.snapshot.elements as Array<{ tag: string; text?: string }>).filter((el) => el.tag === "button").map((el) => el.text);
      expect(texts).toEqual(["PDF upload", "In cart", "PDF selected", "Add to cart"]);

      // A hidden <input type=file> inside a shadow root stays addressable for upload.
      await isolatedBrowserNavigate({ ...base, url: `${origin}/upload`, timeoutMs: 5_000 });
      const uploadSnapshot = await isolatedBrowserSnapshot({ ...base, view: "full" });
      const fileInput = (uploadSnapshot.snapshot.elements as Array<{ ref: string; tag: string; text?: string }>).find((el) => el.tag === "input" && el.text === "[file input accept=application/pdf]");
      expect(fileInput).toBeTruthy();
      const pdfPath = path.join(stateDir, "label.pdf");
      await writeFile(pdfPath, "%PDF-1.4\n%test\n");
      const uploaded = await isolatedBrowserAction({ ...base, snapshotId: uploadSnapshot.snapshotId, selector: fileInput!.ref, action: "upload", files: [pdfPath] });
      expect(uploaded.after?.value).toContain("label.pdf");
    } finally {
      await closeIsolatedBrowserSession(stateDir, record.browserSessionId, transportSessionId, ownerId, "test-complete");
    }
  }, 120_000);

  it("acts on aria refs across shadow roots and iframes, and runs browser code in a separate worker", async () => {
    const origin = await loopback((request, response) => {
      if (request.url === "/invoice.txt") {
        response.setHeader("content-type", "text/plain");
        response.setHeader("content-disposition", "attachment; filename=invoice.txt");
        response.end("invoice-body");
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end("<!doctype html><title>shop</title><h1>Shop</h1><a id=dl href=/invoice.txt>Invoice</a><button id=pop onclick=\"window.open('/popup')\">Popup</button><div id=w></div><button id=add onclick=\"document.getElementById('out').textContent = confirm('Add to cart?') ? 'accepted' : 'dismissed'\">Add</button><p id=out>none</p><iframe title=\"zip\" srcdoc=\"<input aria-label='road'><button onclick=&quot;this.textContent='searched'&quot;>Search</button>\" width=300 height=80></iframe><script>const r=document.getElementById('w').attachShadow({mode:'open'});r.innerHTML='<label>Width <input id=wd></label><button onclick=\"this.textContent=\\'PDF on\\'\">PDF mode</button>';</script>");
    });
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "ferry-browser-code-"));
    roots.push(stateDir);
    const transportSessionId = "transport-code";
    const ownerId = "owner-code";
    const record = await createIsolatedBrowserSession({ stateDir, hostId: "host-code", ownerId, transportSessionId });
    const previousSecret = process.env.FERRY_TEST_SECRET_TOKEN;
    process.env.FERRY_TEST_SECRET_TOKEN = "do-not-leak";
    try {
      const base = { stateDir, browserSessionId: record.browserSessionId, transportSessionId, ownerId, pageName: "shop" };
      await isolatedBrowserNavigate({ ...base, url: `${origin}/`, timeoutMs: 5_000 });

      // aria view: one ref space over shadow DOM and frames, usable by ref actions.
      const aria = await isolatedBrowserAriaSnapshot(base);
      expect(aria.snapshot.text).toContain('button "PDF mode"');
      expect(aria.snapshot.text).toMatch(/textbox "road" \[ref=f1e\d+\]/u);
      const refFor = (pattern: RegExp) => aria.snapshot.text.split("\n").find((line) => pattern.test(line))?.match(/\[ref=([a-z0-9]+)\]/u)?.[1];
      const pdf = await isolatedBrowserAction({ ...base, snapshotId: aria.snapshotId, selector: refFor(/button "PDF mode"/u)!, action: "click" });
      expect(pdf.after?.text).toBe("PDF on");
      const road = await isolatedBrowserAction({ ...base, snapshotId: aria.snapshotId, selector: refFor(/textbox "road"/u)!, action: "setValue", value: "Sanun-ro 160" });
      expect(road.after?.value).toBe("Sanun-ro 160");
      await expect(isolatedBrowserAction({ ...base, snapshotId: aria.snapshotId, selector: "e999", action: "click" })).rejects.toThrow(/unavailable in this snapshot/u);

      // Without a code worker, ref actions keep the old automatic dismiss.
      const before = await isolatedBrowserSnapshot({ ...base, view: "full" });
      const addRef = (before.snapshot.elements as Array<{ ref: string; text?: string }>).find((el) => el.text === "Add")!.ref;
      await isolatedBrowserAction({ ...base, snapshotId: before.snapshotId, selector: addRef, action: "click" });

      const code = (source: string, timeoutMs?: number) => isolatedBrowserCode({ ...base, code: source, timeoutMs, projectRoot: stateDir });
      const first = await code(`
        const dismissed = await page.locator("#out").textContent();
        page.once("dialog", (dialog) => dialog.accept());
        await page.locator("#add").click();
        await page.frameLocator("iframe").getByRole("button", { name: "Search" }).click();
        const tree = await snapshot();
        globalThis.visits = (globalThis.visits ?? 0) + 1;
        console.log("tree has", tree.includes("PDF on"));
        return { dismissed, accepted: await page.locator("#out").textContent(), frame: await page.frameLocator("iframe").locator("button").textContent(), visits: globalThis.visits };
      `);
      expect(first.ok).toBe(true);
      expect(JSON.parse(first.value!)).toEqual({ dismissed: "dismissed", accepted: "accepted", frame: "searched", visits: 1 });
      expect(first.logs).toEqual(["tree has true"]);
      expect(first.workerRestarted).toBe(true);

      const second = await code("globalThis.visits += 1; return globalThis.visits;");
      expect(second).toMatchObject({ ok: true, value: "2", workerRestarted: false });

      // Snapshot diff, display(), fs/path/pwd, cookie
      // request context, extra tabs, downloadsDir, resetRepl().
      const extras = await code(`
        const full = await snapshotDiff();
        await page.locator("#out").evaluate((el) => { el.textContent = "changed-by-code"; });
        const changed = await snapshotDiff();
        await display(await page.screenshot());
        await fs.writeFile(path.join(pwd, "note.txt"), "hello");
        const status = (await request.get(page.url())).status();
        const opened = await openTab(page.url());
        const count = tabs().length;
        await closeTab(opened);
        return { full: full.includes("Shop"), changed, note: await fs.readFile(path.join(pwd, "note.txt"), "utf8"), status, count, downloadsDir: typeof downloadsDir };
      `);
      expect(extras.ok).toBe(true);
      const extraValue = JSON.parse(extras.value!) as { full: boolean; changed: string; note: string; status: number; count: number; downloadsDir: string };
      expect(extraValue).toMatchObject({ full: true, note: "hello", status: 200, downloadsDir: "string" });
      expect(extraValue.count).toBeGreaterThanOrEqual(2);
      expect(extraValue.changed).toMatch(/^\+ .*changed-by-code/mu);
      expect(extraValue.changed).not.toContain('heading "Shop"');
      expect(extras.images).toHaveLength(1);
      expect(statSync(extras.images![0]!).size).toBeGreaterThan(100);

      // Downloads land in the session folder by themselves; popups are reported.
      const fetched = await code(`
        const controls = await snapshot(page, { interactive: true });
        await page.locator("#dl").click();
        await page.locator("#pop").click();
        await sleep(500);
        return { controls };
      `);
      expect(fetched.ok).toBe(true);
      const controls = (JSON.parse(fetched.value!) as { controls: string }).controls;
      expect(controls).toMatch(/button "Add"/u);
      expect(controls).not.toMatch(/paragraph|- text:/u);
      expect(fetched.downloads).toHaveLength(1);
      expect(fetched.downloads![0]).toMatchObject({ suggestedFilename: "invoice.txt", bytes: 12 });
      expect(await readFile(fetched.downloads![0]!.file!, "utf8")).toBe("invoice-body");
      expect(fetched.openedTabs?.[0]?.url).toMatch(/\/popup$/u);

      await code("globalThis.keep = 1; resetRepl(); return 1;");
      expect(await code("return typeof globalThis.keep;")).toMatchObject({ ok: true, value: "undefined", workerRestarted: false });
      await code("globalThis.visits = 2;");

      // The worker does not inherit Ferry's environment.
      const leak = await code('return String(this.constructor.constructor("return process.env.FERRY_TEST_SECRET_TOKEN")());');
      expect(leak).toMatchObject({ ok: true, value: "undefined" });

      const failed = await code("await page.locator('#missing').click({ timeout: 300 });");
      expect(failed.ok).toBe(false);
      expect(failed.error).toMatch(/Timeout|missing/u);

      const slow = await code("await sleep(5_000); return 'late';", 1_000);
      expect(slow).toMatchObject({ ok: false, timedOut: true });
      const fresh = await code("return typeof globalThis.visits;");
      expect(fresh).toMatchObject({ ok: true, value: "undefined", workerRestarted: true });
    } finally {
      if (previousSecret === undefined) delete process.env.FERRY_TEST_SECRET_TOKEN;
      else process.env.FERRY_TEST_SECRET_TOKEN = previousSecret;
      await closeIsolatedBrowserSession(stateDir, record.browserSessionId, transportSessionId, ownerId, "test-complete");
    }
  }, 120_000);


  it("hands a session off by relaunching it with its cookies and pages, and annotates screenshots", async () => {
    const origin = await loopback((request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url === "/login") response.setHeader("set-cookie", "sid=signed-in; Path=/");
      response.end("<!doctype html><title>verify</title><h1>Enter the code</h1><input aria-label=code><button>Verify</button>");
    });
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "ferry-browser-handoff-"));
    roots.push(stateDir);
    const transportSessionId = "transport-handoff";
    const ownerId = "owner-handoff";
    const record = await createIsolatedBrowserSession({ stateDir, hostId: "host-handoff", ownerId, transportSessionId });
    browserHandOffInternals.visible = false;
    try {
      const base = { stateDir, browserSessionId: record.browserSessionId, transportSessionId, ownerId, pageName: "otp" };
      await isolatedBrowserNavigate({ ...base, url: `${origin}/login`, timeoutMs: 5_000 });
      const code = (source: string) => isolatedBrowserCode({ ...base, code: source, projectRoot: stateDir });

      const annotated = await code("return await annotatedScreenshot();");
      expect(annotated.ok).toBe(true);
      expect(JSON.parse(annotated.value!).labelled).toBeGreaterThanOrEqual(2);
      expect(annotated.images).toHaveLength(1);
      expect(await code('return await page.evaluate(() => document.getElementById("__ferry_annotations") === null);')).toMatchObject({ value: "true" });

      const handed = await code('return await handOff(page, { reason: "texted code" });');
      expect(handed.ok).toBe(true);
      expect(handed.handOff).toMatchObject({ shown: true, relaunched: true, pageName: "otp", reason: "texted code" });
      expect(handed.handOff?.url).toBe(`${origin}/login`);
      const after = await code("return await page.evaluate(() => ({ cookie: document.cookie, title: document.title }));");
      expect(JSON.parse(after.value!)).toEqual({ cookie: "sid=signed-in", title: "verify" });
      expect(after.workerRestarted).toBe(true);
    } finally {
      browserHandOffInternals.visible = true;
      await closeIsolatedBrowserSession(stateDir, record.browserSessionId, transportSessionId, ownerId, "test-complete");
    }
  }, 120_000);

  it("waits on exact browser events and captures background screenshots", async () => {
    let releaseDelayed!: () => void;
    const delayed = new Promise<void>((resolve) => { releaseDelayed = resolve; });
    let delayedRequested!: () => void;
    const requested = new Promise<void>((resolve) => { delayedRequested = resolve; });
    const origin = await loopback(async (request, response) => {
      if (request.url === "/delayed") {
        delayedRequested();
        await delayed;
      }
      response.setHeader("content-type", "text/html");
      response.end(request.url === "/delayed"
        ? "<!doctype html><title>ready</title><button id=ready>Ready now</button>"
        : "<!doctype html><title>initial</title>");
    });
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "ferry-browser-events-"));
    roots.push(stateDir);
    const transportSessionId = "transport-events";
    const ownerId = "owner-events";
    const record = await createIsolatedBrowserSession({ stateDir, hostId: "host-live", ownerId, transportSessionId });
    try {
      await isolatedBrowserNavigate({ stateDir, browserSessionId: record.browserSessionId, transportSessionId, ownerId, pageName: "work", url: `${origin}/initial`, timeoutMs: 5_000 });
      const wait = isolatedBrowserWait({ stateDir, browserSessionId: record.browserSessionId, transportSessionId, ownerId, pageName: "work", condition: "selector", value: "#ready", timeoutMs: 5_000 });
      const navigation = isolatedBrowserNavigate({ stateDir, browserSessionId: record.browserSessionId, transportSessionId, ownerId, pageName: "work", url: `${origin}/delayed`, timeoutMs: 5_000 });
      await requested;
      releaseDelayed();
      await navigation;
      expect(await wait).toEqual(expect.objectContaining({ matched: true, pageName: "work" }));
      expect(await isolatedBrowserWait({ stateDir, browserSessionId: record.browserSessionId, transportSessionId, ownerId, pageName: "work", condition: "text", value: "Ready now", timeoutMs: 5_000 })).toEqual(expect.objectContaining({ matched: true }));
      const shot = await isolatedBrowserScreenshot({ stateDir, browserSessionId: record.browserSessionId, transportSessionId, ownerId, pageName: "work", timeoutMs: 5_000 });
      expect(shot.path).toContain(path.join("browsers", record.browserSessionId, "artifacts"));
      expect((await readFile(shot.path)).subarray(1, 4).toString("ascii")).toBe("PNG");
    } finally {
      await closeIsolatedBrowserSession(stateDir, record.browserSessionId, transportSessionId, ownerId, "test-complete");
    }
  }, 30_000);

  it("reconciles startup state deterministically, preserving only attached live sessions", async () => {
    const origin = await loopback((_request, response) => response.end("{}"));
    const port = Number(new URL(origin).port);
    const liveSession = await fixture({ browserSessionId: "live", cdpPort: port, attachedUntil: Date.now() + 60_000 });
    const deadSession = await fixture({ browserSessionId: "dead", cdpPort: 9, attachedUntil: Date.now() + 60_000 });
    const expiredSession = await fixture({ browserSessionId: "expired", cdpPort: port, attachedUntil: Date.now() - 1, expiresAt: Date.now() - 1 });

    const liveResult = await reconcileIsolatedBrowserSessions(liveSession.stateDir);
    expect(liveResult).toMatchObject({ removed: [], preserved: ["live"] });
    const deadResult = await reconcileIsolatedBrowserSessions(deadSession.stateDir);
    expect(deadResult.removed).toEqual(["dead"]);
    const expiredResult = await reconcileIsolatedBrowserSessions(expiredSession.stateDir);
    expect(expiredResult.removed).toEqual(["expired"]);
  });

  it("never schedules the isolated browser liveness recovery sweep more frequently than ten minutes", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    try {
      const stop = startIsolatedBrowserExpirySweep("/unused-browser-state", 1_000);
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 10 * 60_000);
      stop();
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    } finally {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });

  it("close terminates its spawned Chrome process and removes only the scoped temp root", async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "ferry-browser-close-"));
    roots.push(stateDir);
    const transportSessionId = "transport-close";
    const ownerId = "owner-close";
    const record = await createIsolatedBrowserSession({ stateDir, hostId: "host-close", ownerId, transportSessionId });
    const sibling = path.join(stateDir, "browsers", "sibling", "keep");
    await mkdir(sibling, { recursive: true });
    await closeIsolatedBrowserSession(stateDir, record.browserSessionId, transportSessionId, ownerId, "test-close");
    await expect(isolatedBrowserInternals.processIdentity(record.pid)).resolves.toBeUndefined();
    await expect(readFile(path.join(record.profileDir, "Local State"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(sibling)).rejects.not.toMatchObject({ code: "ENOENT" });
  }, 30_000);

});
