/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Browser, ElementHandle, Page, Request } from "playwright-core";
import { StateDatabase } from "../state/sqlite.js";
import { DomainError, ErrorCode } from "../types.js";
import { assertModelToolDeadline, currentModelToolDeadline, withinModelToolDeadline } from "../model-tool-deadline.js";
import { BROWSER_CODE_DEFAULT_TIMEOUT_MS, closeBrowserCodeWorker, isBrowserCodeWorkerActive, runBrowserCode, type BrowserCodeResult } from "./browser-code.js";

const NAMESPACE = "browser_sessions";
const SNAPSHOT_NAMESPACE = "browser_snapshots";
const DEFAULT_TTL_MS = 30 * 60_000;
const ATTACH_LEASE_MS = 2 * 60_000;
const MAX_BROWSER_OPERATION_MS = 120_000;
const COMMAND_LEASE_MARGIN_MS = 30_000;
const COMMAND_LEASE_MS = MAX_BROWSER_OPERATION_MS + COMMAND_LEASE_MARGIN_MS;
const MAX_SESSIONS = 20;
const MAX_PAGES = 20;
const CDP_STARTUP_TIMEOUT_MS = 25_000;
const PORT_FILE = "DevToolsActivePort";
const CDP_CONNECT_TIMEOUT_MS = 5_000;

export interface IsolatedBrowserSession {
  browserSessionId: string;
  hostId: string;
  /** Full stable authenticated owner identity; immutable for session life. */
  ownerId: string;
  transportSessionId: string;
  projectId?: string;
  attachedUntil: number;
  status: "starting" | "active" | "interrupted" | "closed";
  pid: number;
  cdpPort: number;
  profileDir: string;
  downloadsDir: string;
  artifactsDir?: string;
  /** Semantic page name -> stable CDP target id. */
  pages?: Record<string, string>;
  /** OS process identity captured at launch; prevents killing a reused PID. */
  pidIdentity?: string;
  createdAt: number;
  updatedAt: number;
  lastActiveAt: number;
  expiresAt: number;
  maxPages: number;
  closeReason?: string;
  /** False once the session runs in a visible window (headless: false or after a hand-off). */
  headless?: boolean;
}

interface BrowserStoredElementSummary {
  ref: string;
  selector: string;
  tag: string;
  role: string | null;
  label: string | null;
  text: string;
  enabled: boolean;
  interactive: boolean;
  checked?: string;
  expanded?: string;
}

interface BrowserSnapshotRecord {
  snapshotId: string;
  browserSessionId: string;
  pageName: string;
  targetId: string;
  documentId: string;
  selectors: string[];
  elements?: BrowserStoredElementSummary[];
  /** "aria" snapshots carry Playwright AI refs (e5, f1e3) resolved through
   * the aria-ref= selector engine of the same Ferry connection. */
  kind?: "elements" | "aria";
  ariaRefs?: string[];
  createdAt: number;
}

/** Elements captured per snapshot, independent of how many are returned. Diffs compare all of them. */
const CAPTURE_LIMIT = 500;

function saveSnapshot(stateDir: string, record: BrowserSnapshotRecord): void {
  const database = new StateDatabase(stateDir);
  try { database.setJson(SNAPSHOT_NAMESPACE, record.snapshotId, record); } finally { database.close(); }
}

function loadSnapshot(stateDir: string, snapshotId: string): BrowserSnapshotRecord | undefined {
  const database = new StateDatabase(stateDir);
  try { return database.getJson<BrowserSnapshotRecord>(SNAPSHOT_NAMESPACE, snapshotId); } finally { database.close(); }
}

const connections = new Map<string, Browser>();
interface PageTargetInfo {
  readonly targetId: string;
  readonly title: string;
  readonly openerId?: string;
}

const targetInfos = new WeakMap<Page, Promise<PageTargetInfo>>();
const commandQueues = new Map<string, Promise<void>>();
const launchedProcesses = new Map<number, ReturnType<typeof spawn>>();

type ChromiumRuntime = typeof import("playwright-core")["chromium"];
let chromiumRuntime: Promise<ChromiumRuntime> | undefined;

async function loadChromiumRuntime(): Promise<ChromiumRuntime> {
  chromiumRuntime ??= import("playwright-core")
    .then((module) => module.chromium)
    .catch((error) => {
      chromiumRuntime = undefined;
      throw new DomainError(ErrorCode.WORKSPACE_NOT_READY, "browser_runtime_missing", {
        resolution: "Install a packaged Ferry runtime that includes Playwright Core.",
        cause: error instanceof Error ? error.message : String(error),
      });
    });
  return chromiumRuntime;
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(() => true).catch(() => false);
}

async function executableFromPath(names: string[]): Promise<string | undefined> {
  const separator = process.platform === "win32" ? ";" : ":";
  for (const base of (process.env.PATH ?? "").split(separator)) {
    if (!base) continue;
    for (const name of names) {
      const candidate = path.join(base, name);
      if (await exists(candidate)) return candidate;
    }
  }
  return undefined;
}

async function playwrightCacheExecutable(): Promise<string | undefined> {
  if (process.platform !== "linux") return undefined;
  const cacheRoot = path.join(os.homedir(), ".cache", "ms-playwright");
  const releases = await fs.readdir(cacheRoot, { withFileTypes: true }).catch(() => []);
  for (const release of releases
    .filter((entry) => entry.isDirectory() && /^(?:chromium|chromium_headless_shell)-/u.test(entry.name))
    .sort((left, right) => right.name.localeCompare(left.name))) {
    for (const relative of ["chrome-linux/chrome", "chrome-linux64/chrome", "chrome-headless-shell-linux64/chrome-headless-shell"]) {
      const candidate = path.join(cacheRoot, release.name, relative);
      if (await exists(candidate)) return candidate;
    }
  }
  return undefined;
}

export async function findSystemChromium(): Promise<string | undefined> {
  const configured = process.env.FERRY_CHROME_EXECUTABLE;
  if (configured && path.isAbsolute(configured) && await exists(configured)) return configured;
  const candidates = process.platform === "darwin"
    ? [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      ]
    : process.platform === "win32"
      ? [
          path.join(process.env.PROGRAMFILES ?? "", "Google/Chrome/Application/chrome.exe"),
          path.join(process.env["PROGRAMFILES(X86)"] ?? "", "Google/Chrome/Application/chrome.exe"),
          path.join(process.env.LOCALAPPDATA ?? "", "Google/Chrome/Application/chrome.exe"),
          path.join(process.env.PROGRAMFILES ?? "", "Microsoft/Edge/Application/msedge.exe"),
        ]
      : [];
  for (const candidate of candidates) if (candidate && await exists(candidate)) return candidate;
  return await executableFromPath(process.platform === "win32"
    ? ["chrome.exe", "msedge.exe", "chromium.exe"]
    : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"])
    ?? await playwrightCacheExecutable();
}

function readSession(stateDir: string, browserSessionId: string): IsolatedBrowserSession | undefined {
  const database = new StateDatabase(stateDir);
  try { return database.getJson<IsolatedBrowserSession>(NAMESPACE, browserSessionId); }
  finally { database.close(); }
}

function writeSession(stateDir: string, record: IsolatedBrowserSession): IsolatedBrowserSession {
  const database = new StateDatabase(stateDir);
  try { database.setJson(NAMESPACE, record.browserSessionId, record); return record; }
  finally { database.close(); }
}

export function listIsolatedBrowserSessions(stateDir: string): IsolatedBrowserSession[] {
  const database = new StateDatabase(stateDir);
  try { return database.listJson<IsolatedBrowserSession>(NAMESPACE, 1000).map((item) => item.value); }
  finally { database.close(); }
}

function assertSessionOwner(record: IsolatedBrowserSession, ownerId: string): void {
  if (!record.ownerId || record.ownerId !== ownerId) {
    throw new DomainError(ErrorCode.PERMISSION_DENIED, "Browser session not found for the current owner");
  }
}

function touchSession(stateDir: string, browserSessionId: string, transportSessionId: string, ownerId: string, ttlMs = DEFAULT_TTL_MS): IsolatedBrowserSession {
  const database = new StateDatabase(stateDir);
  try {
    const now = Date.now();
    return database.updateJson<IsolatedBrowserSession | null>(NAMESPACE, browserSessionId, null, (current) => {
      if (!current || current.status === "closed") throw new DomainError(ErrorCode.NOT_IMPLEMENTED, `Browser session not found: ${browserSessionId}`);
      assertSessionOwner(current, ownerId);
      return {
        ...current,
        transportSessionId,
        attachedUntil: now + ATTACH_LEASE_MS,
        lastActiveAt: now,
        updatedAt: now,
        expiresAt: Math.max(current.expiresAt, now + ttlMs),
      };
    })!;
  } finally { database.close(); }
}

/** Chrome picks a free port itself and writes it into its profile. A port chosen here could be taken by then. */
async function waitForCdp(profileDir: string, browser: ChildProcess): Promise<number> {
  const portFile = path.join(profileDir, PORT_FILE);
  for (const until = Date.now() + CDP_STARTUP_TIMEOUT_MS; Date.now() < until; await new Promise((done) => setTimeout(done, 100))) {
    if (browser.exitCode) {
      throw new DomainError(ErrorCode.WORKSPACE_NOT_READY, "The browser ended right after its start (exit code " + browser.exitCode + ")", {
        resolution: "In a container it often needs FERRY_CHROME_NO_SANDBOX=1. FERRY_CHROME_EXECUTABLE names another browser.",
      });
    }
    const port = Number((await fs.readFile(portFile, "utf8").catch(() => "")).split("\n")[0]);
    if (!port) continue;
    const ready = await fetch("http://127.0.0.1:" + port + "/json/version", { signal: AbortSignal.timeout(1_000) }).then((response) => response.ok, () => false);
    if (ready) return port;
  }
  throw new DomainError(ErrorCode.WORKSPACE_NOT_READY, "The browser did not start in time");
}

async function configureDownloads(browser: Browser, downloadsDir: string): Promise<void> {
  await fs.mkdir(downloadsDir, { recursive: true, mode: 0o700 });
  const cdp = await browser.newBrowserCDPSession().catch(() => undefined);
  if (!cdp) return;
  await cdp.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: downloadsDir,
    eventsEnabled: true,
  }).catch(() => undefined);
  await cdp.detach().catch(() => undefined);
}

async function connection(record: IsolatedBrowserSession): Promise<Browser> {
  const cached = connections.get(record.browserSessionId);
  if (cached?.isConnected()) return cached;
  const chromium = await loadChromiumRuntime();
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${record.cdpPort}`, { timeout: CDP_CONNECT_TIMEOUT_MS });
  connections.set(record.browserSessionId, browser);
  browser.on("disconnected", () => {
    if (connections.get(record.browserSessionId) === browser) connections.delete(record.browserSessionId);
  });
  installDialogPolicy(browser, record.browserSessionId);
  await configureDownloads(browser, record.downloadsDir);
  return browser;
}

/** Without a listener Playwright dismisses every JavaScript dialog at once,
 * which made confirm() flows impossible. Keep that dismiss for ref actions,
 * but while a browser-code worker is attached leave the dialog to the worker,
 * whose code can accept it (page.once("dialog", d => d.accept())). */
function installDialogPolicy(browser: Browser, browserSessionId: string): void {
  const watch = (page: Page) => {
    page.on("dialog", (dialog) => {
      if (!isBrowserCodeWorkerActive(browserSessionId)) void dialog.dismiss().catch(() => undefined);
    });
  };
  for (const context of browser.contexts()) {
    for (const page of context.pages()) watch(page);
    context.on("page", watch);
  }
}

async function live(record: IsolatedBrowserSession): Promise<boolean> {
  return fetch(`http://127.0.0.1:${record.cdpPort}/json/version`, {
    signal: AbortSignal.timeout(1_000),
  }).then((response) => response.ok).catch(() => false);
}

async function processIdentity(pid: number): Promise<string | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  if (process.platform === "linux") {
    const [stat, executable] = await Promise.all([
      fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => ""),
      fs.readlink(`/proc/${pid}/exe`).catch(() => ""),
    ]);
    const close = stat.lastIndexOf(")");
    const fields = close >= 0 ? stat.slice(close + 2).split(" ") : [];
    return fields[19] && executable ? `${fields[19]}:${executable}` : undefined;
  }
  if (process.platform === "darwin") {
    return new Promise<string | undefined>((resolve) => {
      const child = spawn("ps", ["-p", String(pid), "-o", "lstart=", "-o", "command="], { stdio: ["ignore", "pipe", "ignore"] });
      let output = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => { output += chunk; });
      child.once("error", () => resolve(undefined));
      child.once("exit", (code) => resolve(code === 0 && output.trim() ? output.trim() : undefined));
    });
  }
  return undefined;
}

async function terminateBrowserProcess(pid: number, expectedIdentity?: string): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  // A PID persisted without an OS identity may have been reused after a
  // crash/restart. Only the process object launched by this runtime is safe
  // to signal without a captured identity.
  if (!expectedIdentity && !launchedProcesses.has(pid)) return;
  if (expectedIdentity && await processIdentity(pid) !== expectedIdentity) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      killer.once("error", () => resolve());
      killer.once("exit", () => resolve());
    });
    return;
  }
  try { process.kill(-pid, "SIGTERM"); }
  catch { try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ } }
}

async function forceTerminateBrowserProcess(pid: number, expectedIdentity?: string): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || process.platform === "win32") return;
  if (!expectedIdentity && !launchedProcesses.has(pid)) return;
  if (expectedIdentity && await processIdentity(pid) !== expectedIdentity) return;
  try { process.kill(-pid, "SIGKILL"); }
  catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}

export async function createIsolatedBrowserSession(input: {
  stateDir: string;
  hostId: string;
  ownerId: string;
  transportSessionId: string;
  projectId?: string;
  ttlMinutes?: number;
  headless?: boolean;
}): Promise<IsolatedBrowserSession> {
  await loadChromiumRuntime();
  const executable = await findSystemChromium();
  if (!executable) throw new DomainError(ErrorCode.WORKSPACE_NOT_READY, "browser_missing", { resolution: "Install Chrome, Chromium, or Edge in the logged-in host session." });
  const sessions = listIsolatedBrowserSessions(input.stateDir);
  const occupied = sessions.filter((item) => item.status !== "closed");
  if (occupied.length >= MAX_SESSIONS) {
    throw new DomainError(ErrorCode.CONFLICT, "Isolated browser session capacity reached; close or clean up an existing session", { maxSessions: MAX_SESSIONS });
  }
  const now = Date.now();
  const browserSessionId = `browser_${randomUUID()}`;
  const root = path.join(input.stateDir, "browsers", browserSessionId);
  const profileDir = path.join(root, "profile");
  const downloadsDir = path.join(root, "downloads");
  const artifactsDir = path.join(root, "artifacts");
  await Promise.all([
    fs.mkdir(profileDir, { recursive: true, mode: 0o700 }),
    fs.mkdir(artifactsDir, { recursive: true, mode: 0o700 }),
  ]);
  const ttlMs = Math.min(Math.max(input.ttlMinutes ?? 30, 1), 24 * 60) * 60_000;
  const child = spawnIsolatedChrome(executable, profileDir, input.headless !== false);
  let record: IsolatedBrowserSession = {
    browserSessionId,
    hostId: input.hostId,
    ownerId: input.ownerId,
    transportSessionId: input.transportSessionId,
    projectId: input.projectId,
    attachedUntil: now + ATTACH_LEASE_MS,
    status: "starting",
    pid: child.pid ?? 0,
    cdpPort: 0,
    profileDir,
    downloadsDir,
    artifactsDir,
    pages: {},
    createdAt: now,
    updatedAt: now,
    lastActiveAt: now,
    expiresAt: now + ttlMs,
    maxPages: MAX_PAGES,
    headless: input.headless !== false,
  };
  writeSession(input.stateDir, record);
  try {
    record = writeSession(input.stateDir, { ...record, cdpPort: await waitForCdp(profileDir, child) });
    const browser = await connection(record);
    const context = browser.contexts()[0];
    if (!context) throw new DomainError(ErrorCode.WORKSPACE_NOT_READY, "Isolated browser has no default context");
    if (context.pages().length === 0) await context.newPage();
    const active = { ...record, pidIdentity: await processIdentity(record.pid), status: "active" as const, updatedAt: Date.now() };
    writeSession(input.stateDir, active);
    await reconcilePages(input.stateDir, active, context.pages());
    return readSession(input.stateDir, browserSessionId)!;
  } catch (error) {
    await terminateBrowserProcess(record.pid, record.pidIdentity);
    writeSession(input.stateDir, { ...record, status: "interrupted", updatedAt: Date.now(), closeReason: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

function spawnIsolatedChrome(executable: string, profileDir: string, headless: boolean): ChildProcess {
  const args = [
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    ...(process.platform === "linux" && process.env.FERRY_CHROME_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
    ...(headless ? ["--headless=new"] : []),
    "about:blank",
  ];
  const child = spawn(executable, args, {
    // The browser belongs to the durable session, not to the active runtime
    // process. After a restart Ferry reconnects to it over CDP.
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  if (child.pid) {
    launchedProcesses.set(child.pid, child);
    child.once("exit", () => {
      if (launchedProcesses.get(child.pid!) === child) launchedProcesses.delete(child.pid!);
    });
  }
  return child;
}

/** Test hook: tests relaunch headless so no window appears on the dev machine. */
export const browserHandOffInternals = { visible: true };

export interface BrowserHandOffResult {
  shown: boolean;
  /** True when a headless session was restarted in a visible window. */
  relaunched: boolean;
  pageName?: string;
  url?: string;
  reason?: string;
  note: string;
}

/**
 * Puts the
 * page in front of the person for a step only they can do (a texted code, a
 * passkey). A headless session has no window, so it restarts in a visible
 * window on the same profile: cookies, including in-memory session cookies,
 * are carried over through CDP and each named page is reopened at its URL.
 * Unsaved in-page state and sessionStorage do not survive the restart.
 * Must run inside the session's command lease.
 */
async function handOffIsolatedSession(stateDir: string, record: IsolatedBrowserSession, targetId: string, reason?: string): Promise<BrowserHandOffResult> {
  let current = readSession(stateDir, record.browserSessionId) ?? record;
  let relaunched = false;
  if (current.headless !== false) {
    const executable = await findSystemChromium();
    if (!executable) throw new DomainError(ErrorCode.WORKSPACE_NOT_READY, "browser_missing");
    const browser = await connection(current);
    const context = browser.contexts()[0];
    const pages = context?.pages() ?? [];
    const urlsByTarget = new Map<string, string>();
    for (const page of pages) urlsByTarget.set(await targetIdFor(page), page.url());
    const named = Object.entries(current.pages ?? {})
      .filter(([, id]) => urlsByTarget.has(id))
      .map(([name, id]) => ({ name, url: urlsByTarget.get(id)!, focus: id === targetId }));
    const cdp = await browser.newBrowserCDPSession();
    const { cookies: liveCookies } = await cdp.send("Storage.getCookies");
    // Session cookies only live in memory; carry every cookie over as a
    // CookieParam so the visible restart stays signed in.
    const cookies = liveCookies.map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
      ...(cookie.session ? {} : { expires: cookie.expires }),
      ...(cookie.priority ? { priority: cookie.priority } : {}),
      ...(cookie.sourceScheme ? { sourceScheme: cookie.sourceScheme } : {}),
      ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
    }));
    await cdp.detach().catch(() => undefined);
    closeBrowserCodeWorker(current.browserSessionId);
    await shutdownOwnedBrowser(current, browser);
    connections.delete(current.browserSessionId);
    await fs.rm(path.join(current.profileDir, PORT_FILE), { force: true });
    const child = spawnIsolatedChrome(executable, current.profileDir, !browserHandOffInternals.visible);
    current = writeSession(stateDir, { ...current, pid: child.pid ?? 0, pidIdentity: undefined, headless: !browserHandOffInternals.visible, pages: {}, status: "starting", updatedAt: Date.now() });
    current = writeSession(stateDir, { ...current, cdpPort: await waitForCdp(current.profileDir, child), pidIdentity: await processIdentity(current.pid), status: "active", updatedAt: Date.now() });
    const visible = await connection(current);
    const restoreCdp = await visible.newBrowserCDPSession();
    await restoreCdp.send("Storage.setCookies", { cookies }).catch(() => undefined);
    await restoreCdp.detach().catch(() => undefined);
    const visibleContext = visible.contexts()[0];
    if (!visibleContext) throw new DomainError(ErrorCode.WORKSPACE_NOT_READY, "Isolated browser has no default context");
    const blank = visibleContext.pages()[0];
    for (const [index, item] of named.entries()) {
      const page = index === 0 && blank ? blank : await visibleContext.newPage();
      await page.goto(item.url, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => undefined);
      bindPageName(stateDir, current, item.name, await targetIdFor(page));
    }
    current = readSession(stateDir, current.browserSessionId) ?? current;
    relaunched = true;
  }
  const browser = await connection(current);
  const pages = browser.contexts()[0]?.pages() ?? [];
  const wantedName = Object.entries(record.pages ?? {}).find(([, id]) => id === targetId)?.[0];
  const wantedTarget = wantedName ? current.pages?.[wantedName] : targetId;
  let shownPage: Page | undefined;
  for (const page of pages) if (await targetIdFor(page) === wantedTarget) shownPage = page;
  await shownPage?.bringToFront().catch(() => undefined);
  return {
    shown: true,
    relaunched,
    ...(wantedName ? { pageName: wantedName } : {}),
    ...(shownPage ? { url: shownPage.url() } : {}),
    ...(reason ? { reason } : {}),
    note: relaunched
      ? "The session now runs in a visible window on the host with its cookies and pages. In-page state and sessionStorage were reset, and the code worker restarted. Ask the user to finish the step there, then continue with the same session."
      : "The page is in front on the host. Ask the user to finish the step there, then continue with the same session.",
  };
}

async function commandLease<T>(
  stateDir: string,
  record: IsolatedBrowserSession,
  ownerId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const resource = `browser-session:${record.browserSessionId}`;
  const queueKey = `${stateDir}:${resource}`;
  const previous = commandQueues.get(queueKey);
  let releaseTurn!: () => void;
  const turn = new Promise<void>((resolve) => { releaseTurn = resolve; });
  commandQueues.set(queueKey, turn);
  const leaseOwner = `${ownerId}:${randomUUID()}`;
  let database: StateDatabase | undefined;
  let acquired = false;
  try {
    if (previous) await withinModelToolDeadline(previous, "browser-command-queue");
    assertModelToolDeadline("browser-command-queue-acquired");
    database = new StateDatabase(stateDir);
    acquired = database.tryAcquireLeader(resource, leaseOwner, COMMAND_LEASE_MS) !== null;
    if (!acquired) {
      const holder = database.getLeader(resource);
      throw new DomainError(ErrorCode.CONFLICT, "Another command is already mutating this browser session", { holder, retryable: true });
    }
    assertModelToolDeadline("browser-command-effect");
    return await operation();
  } finally {
    try {
      if (database) {
        try {
          if (acquired) database.releaseLeader(resource, leaseOwner);
        } finally {
          database.close();
        }
      }
    } finally {
      releaseTurn();
      if (commandQueues.get(queueKey) === turn) commandQueues.delete(queueKey);
    }
  }
}

async function targetInfoFor(page: Page): Promise<PageTargetInfo> {
  const cached = targetInfos.get(page);
  if (cached) return cached;
  const pending = (async () => {
    const cdp = await page.context().newCDPSession(page);
    try {
      const result = await cdp.send("Target.getTargetInfo") as { targetInfo: PageTargetInfo };
      return Object.freeze({
        targetId: result.targetInfo.targetId,
        title: result.targetInfo.title,
        ...(result.targetInfo.openerId ? { openerId: result.targetInfo.openerId } : {}),
      });
    } finally { await cdp.detach().catch(() => undefined); }
  })();
  targetInfos.set(page, pending);
  pending.catch(() => {
    if (targetInfos.get(page) === pending) targetInfos.delete(page);
  });
  return pending;
}

async function targetIdFor(page: Page): Promise<string> {
  return (await targetInfoFor(page)).targetId;
}

async function documentIdFor(page: Page): Promise<string> {
  return page.evaluate((candidate) => {
    const key = "__ferryDocumentIdentity";
    const scoped = document as unknown as Record<string, string>;
    if (!Object.prototype.hasOwnProperty.call(scoped, key)) {
      Object.defineProperty(scoped, key, { value: candidate, enumerable: false, configurable: false });
    }
    return scoped[key]!;
  }, randomUUID());
}

function validPageName(pageName: string): string {
  const normalized = pageName.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(normalized)) {
    throw new DomainError(ErrorCode.NOT_IMPLEMENTED, "Browser pageName must be 1-64 letters, digits, dots, underscores, or hyphens");
  }
  return normalized;
}

async function pageTargets(pages: Page[]): Promise<Array<{ page: Page } & PageTargetInfo>> {
  const values = await Promise.all(pages.map(async (page) => {
    try { return { page, ...await targetInfoFor(page) }; }
    catch { return undefined; }
  }));
  return values.filter((value): value is { page: Page } & PageTargetInfo => Boolean(value));
}

async function reconcilePages(stateDir: string, record: IsolatedBrowserSession, pages: Page[]): Promise<Record<string, string>> {
  const targets = await pageTargets(pages);
  const liveTargets = new Set(targets.map((item) => item.targetId));
  const database = new StateDatabase(stateDir);
  try {
    const updated = database.updateJson<IsolatedBrowserSession | null>(NAMESPACE, record.browserSessionId, null, (current) => {
      if (!current) throw new DomainError(ErrorCode.NOT_IMPLEMENTED, `Browser session not found: ${record.browserSessionId}`);
      const bindings: Record<string, string> = {};
      const claimed = new Set<string>();
      for (const [name, targetId] of Object.entries(current.pages ?? {}).sort(([left], [right]) => left.localeCompare(right))) {
        if (liveTargets.has(targetId) && !claimed.has(targetId)) {
          bindings[name] = targetId;
          claimed.add(targetId);
        }
      }
      let ordinal = 1;
      for (const { targetId } of [...targets].sort((left, right) => left.targetId.localeCompare(right.targetId))) {
        if (claimed.has(targetId)) continue;
        while (bindings[`page-${ordinal}`]) ordinal += 1;
        bindings[`page-${ordinal}`] = targetId;
        claimed.add(targetId);
        ordinal += 1;
      }
      return { ...current, pages: bindings, updatedAt: Date.now() };
    });
    return updated?.pages ?? {};
  } finally { database.close(); }
}

function bindPageName(stateDir: string, record: IsolatedBrowserSession, pageName: string, targetId: string): string {
  const database = new StateDatabase(stateDir);
  let winner = targetId;
  try {
    database.updateJson<IsolatedBrowserSession | null>(NAMESPACE, record.browserSessionId, null, (current) => {
      if (!current) throw new DomainError(ErrorCode.NOT_IMPLEMENTED, `Browser session not found: ${record.browserSessionId}`);
      const existing = current.pages?.[pageName];
      if (existing) {
        winner = existing;
        return current;
      }
      const pages = Object.fromEntries(Object.entries(current.pages ?? {}).filter(([name, id]) => name === pageName || id !== targetId));
      pages[pageName] = targetId;
      return { ...current, pages, updatedAt: Date.now() };
    });
    return winner;
  } finally { database.close(); }
}

async function pagesFor(record: IsolatedBrowserSession): Promise<{ browser: Browser; pages: Page[] }> {
  if (!await live(record)) throw new DomainError(ErrorCode.WORKSPACE_NOT_READY, "browser_process_interrupted", { browserSessionId: record.browserSessionId });
  const browser = await connection(record);
  const context = browser.contexts()[0];
  if (!context) throw new DomainError(ErrorCode.WORKSPACE_NOT_READY, "browser_context_missing");
  return { browser, pages: context.pages() };
}

export async function isolatedBrowserStatus(stateDir: string, browserSessionId: string, transportSessionId: string, ownerId: string) {
  const record = touchSession(stateDir, browserSessionId, transportSessionId, ownerId);
  const isLive = await live(record);
  if (!isLive && record.status === "active") writeSession(stateDir, { ...record, status: "interrupted", updatedAt: Date.now() });
  const pages = isLive ? await isolatedBrowserListPages(stateDir, browserSessionId, transportSessionId, ownerId) : [];
  return {
    ...record,
    status: isLive ? record.status : "interrupted",
    pages: pages.map(({ pageName, url, title }) => ({ pageName, url, title })),
    expiresInMs: record.expiresAt - Date.now(),
    ttlWarning: record.expiresAt - Date.now() < 5 * 60_000,
  };
}

export async function isolatedBrowserListPages(stateDir: string, browserSessionId: string, transportSessionId: string, ownerId: string) {
  const record = touchSession(stateDir, browserSessionId, transportSessionId, ownerId);
  const { pages } = await pagesFor(record);
  const bindings = await reconcilePages(stateDir, record, pages);
  const names = new Map(Object.entries(bindings).map(([name, targetId]) => [targetId, name]));
  const pageTargetList = await pageTargets(pages);
  const targets = new Map(pageTargetList.map(({ page, targetId }) => [page, targetId]));
  const indexesByTarget = new Map(pageTargetList.map(({ page, targetId }) => [targetId, pages.indexOf(page)]));
  const openerByTarget = new Map(pageTargetList.map(({ targetId, openerId }) => [targetId, openerId]));
  const titleByTarget = new Map(pageTargetList.map(({ targetId, title }) => [targetId, title]));
  return Promise.all(pages.map(async (page, pageIndex) => {
    const targetId = targets.get(page)!;
    const openerId = openerByTarget.get(targetId);
    // A page that hangs never tells its title, so the last known one has to do then.
    const title = await Promise.race([page.title().catch(() => undefined), new Promise<undefined>((done) => { setTimeout(() => done(undefined), 1_000).unref(); })]);
    return { pageIndex, pageName: names.get(targetId), targetId, url: page.url(), title: title ?? titleByTarget.get(targetId) ?? "", openerPageIndex: openerId ? indexesByTarget.get(openerId) ?? null : null };
  }));
}

async function selectedPage(stateDir: string, record: IsolatedBrowserSession, selection: { pageIndex?: number; pageName?: string }): Promise<{ page: Page; pages: Page[]; pageName: string; targetId: string }> {
  const { browser, pages } = await pagesFor(record);
  const context = browser.contexts()[0]!;
  let bindings = await reconcilePages(stateDir, record, pages);
  if (selection.pageName !== undefined) {
    const pageName = validPageName(selection.pageName);
    const wanted = bindings[pageName];
    if (wanted) {
      const match = (await pageTargets(pages)).find((item) => item.targetId === wanted);
      if (match) return { page: match.page, pages, pageName, targetId: wanted };
    }
    if (pages.length >= record.maxPages) throw new DomainError(ErrorCode.CONFLICT, "Isolated browser page capacity reached", { maxPages: record.maxPages });
    const page = await context.newPage();
    pages.push(page);
    const targetId = await targetIdFor(page);
    const winner = bindPageName(stateDir, record, pageName, targetId);
    if (winner !== targetId) {
      await page.close();
      const selected = (await pageTargets(context.pages())).find((item) => item.targetId === winner)?.page;
      if (!selected) throw new DomainError(ErrorCode.CONFLICT, `Browser page binding winner is unavailable: ${pageName}`);
      return { page: selected, pages: context.pages(), pageName, targetId: winner };
    }
    return { page, pages, pageName, targetId };
  }
  const pageIndex = selection.pageIndex ?? 0;
  while (pages.length <= pageIndex && pages.length < record.maxPages) pages.push(await context.newPage());
  const page = pages[pageIndex];
  if (!page) throw new DomainError(ErrorCode.NOT_IMPLEMENTED, `Browser page index is unavailable: ${pageIndex}`);
  bindings = await reconcilePages(stateDir, record, pages);
  const targetId = await targetIdFor(page);
  const pageName = Object.entries(bindings).find(([, id]) => id === targetId)?.[0] ?? `page-${pageIndex + 1}`;
  return { page, pages, pageName, targetId };
}

export async function isolatedBrowserNavigate(input: {
  stateDir: string; browserSessionId: string; transportSessionId: string; ownerId: string;
  url: string; pageIndex?: number; pageName?: string; timeoutMs?: number;
}) {
  const url = new URL(input.url);
  // The MCP handler confines file:// to the project (or a trusted owner).
  if (!["http:", "https:", "file:"].includes(url.protocol)) throw new DomainError(ErrorCode.PERMISSION_DENIED, "Isolated browser navigation supports only HTTP(S) and file URLs");
  const record = touchSession(input.stateDir, input.browserSessionId, input.transportSessionId, input.ownerId);
  return commandLease(input.stateDir, record, input.ownerId, async () => {
    const { page, pageName } = await selectedPage(input.stateDir, record, input);
    assertModelToolDeadline("browser-page-navigation");
    const response = await page.goto(url.toString(), { waitUntil: "domcontentloaded", timeout: input.timeoutMs ?? 30_000 });
    return { browserSessionId: record.browserSessionId, pageIndex: input.pageIndex ?? 0, pageName, url: page.url(), title: await page.title(), status: response?.status() ?? null };
  });
}

export interface BrowserSnapshotOptions {
  maxElements?: number;
  view?: "compact" | "full";
  query?: string;
  interactiveOnly?: boolean;
  diffFromSnapshotId?: string;
  includeFrames?: boolean;
  includeSelectors?: boolean;
}

export async function isolatedBrowserSnapshot(input: {
  stateDir: string;
  browserSessionId: string;
  transportSessionId: string;
  ownerId: string;
  pageIndex?: number;
  pageName?: string;
} & BrowserSnapshotOptions) {
  const record = touchSession(input.stateDir, input.browserSessionId, input.transportSessionId, input.ownerId);
  return commandLease(input.stateDir, record, input.ownerId, async () => {
    const selected = await selectedPage(input.stateDir, record, input);
    const captured = await captureSnapshot(input.stateDir, record, selected, input);
    return { browserSessionId: record.browserSessionId, pageIndex: input.pageIndex ?? 0, pageName: selected.pageName, ...captured };
  });
}

/** Read the selected page and store the snapshot. The caller holds the command lease. */
async function captureSnapshot(stateDir: string, record: IsolatedBrowserSession, selected: { page: Page; pageName: string; targetId: string }, input: BrowserSnapshotOptions) {
  const { page, pageName, targetId } = selected;
  const view = input.view ?? "compact";
  const includeFrames = input.includeFrames ?? view === "full";
  const includeSelectors = input.includeSelectors ?? view === "full";
  const interactiveOnly = input.interactiveOnly ?? false;
  const maxElements = Math.min(Math.max(input.maxElements ?? (view === "full" ? 500 : 150), 1), 1000);
  const textCap = view === "full" ? 240 : 160;
  const rawSnapshot = await page.evaluate(({ limit, textLimit, compact }) => {
    const out: Array<{
      ref: string;
      selector: string;
      tag: string;
      role: string | null;
      label: string | null;
      text: string;
      enabled: boolean;
      interactive: boolean;
      semantic: boolean;
      checked?: string;
      expanded?: string;
      frame: { x: number; y: number; width: number; height: number };
    }> = [];
    // A ref belongs to one element for the life of the document, so inserting or removing other elements never makes
    // an old ref point at something else.
    const holder = document as unknown as { __ferryRefs?: { next: number; byElement: WeakMap<Element, string>; byRef: Map<string, WeakRef<Element>> } };
    if (!holder.__ferryRefs) Object.defineProperty(holder, "__ferryRefs", { value: { next: 1, byElement: new WeakMap(), byRef: new Map() }, enumerable: false });
    const refs = holder.__ferryRefs!;
    const refOf = (element: Element): string => {
      let ref = refs.byElement.get(element);
      if (!ref) { ref = "@e" + refs.next++; refs.byElement.set(element, ref); refs.byRef.set(ref, new WeakRef(element)); }
      return ref;
    };
    const interactiveTags = new Set(["A", "BUTTON", "INPUT", "TEXTAREA", "SELECT", "SUMMARY", "OPTION"]);
    const interactiveRoles = new Set([
      "button", "link", "textbox", "searchbox", "combobox", "listbox", "option",
      "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "checkbox", "radio", "switch", "slider",
    ]);
    const semanticContentTags = new Set(["H1", "H2", "H3", "H4", "H5", "H6", "LABEL"]);
    const semanticContentRoles = new Set(["heading", "alert", "status", "dialog", "alertdialog", "banner", "navigation", "main"]);
    const containerTags = new Set(["DIV", "SECTION", "MAIN", "ARTICLE", "HEADER", "FOOTER", "NAV", "ASIDE", "UL", "OL", "LI", "FORM", "SPAN", "P"]);
    const localSelector = (element: Element): string => {
      if (element.id) return `#${CSS.escape(element.id)}`;
      const parts: string[] = [];
      for (let node: Element | null = element; node && parts.length < 8; node = node.parentElement) {
        let part = node.tagName.toLowerCase();
        // Top-level children of a shadow root have no parentElement; their
        // siblings are the shadow root's children.
        const siblingParent: ParentNode | null = node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode : null);
        if (siblingParent) {
          const same = [...siblingParent.children].filter((child) => child.tagName === node!.tagName);
          if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
        }
        parts.unshift(part);
      }
      return parts.join(">");
    };
    // Widgets such as order forms are often rendered inside an open shadow
    // root. An element there gets the Playwright chain
    // "<host selector> >> <selector inside its shadow root>". Playwright's CSS
    // engine pierces open shadow roots and scopes each chain step to the
    // previous match, and isolatedBrowserAction still requires exactly one
    // match, so a ref inside a widget resolves to one element or fails closed.
    const selector = (element: Element): string => {
      const local = localSelector(element);
      const root = element.getRootNode();
      return root instanceof ShadowRoot ? `${selector(root.host)} >> ${local}` : local;
    };
    // Document order, with each open shadow tree visited right after its host.
    // Closed shadow roots are not reachable from page script and stay opaque.
    const candidates: Element[] = [];
    const collect = (elements: Iterable<Element>): void => {
      for (const element of elements) {
        candidates.push(element);
        if (element.shadowRoot) collect(element.shadowRoot.querySelectorAll("*"));
      }
    };
    collect(document.querySelectorAll("body *"));
    const ownDirectText = (element: Element): string => {
      let acc = "";
      for (const node of element.childNodes) {
        if (node.nodeType === Node.TEXT_NODE && node.textContent) {
          acc += ` ${node.textContent}`;
        }
      }
      return acc.trim().replace(/\s+/gu, " ");
    };
    for (const element of candidates) {
      if (out.length >= limit) break;
      const tagName = element.tagName;
      if (tagName === "SCRIPT" || tagName === "STYLE" || tagName === "NOSCRIPT" || tagName === "TEMPLATE" || tagName === "META" || tagName === "LINK") continue;
      const role = element.getAttribute("role");
      const roleLower = role?.toLowerCase() ?? "";
      const ariaLabel = element.getAttribute("aria-label")?.trim() || null;
      const isInteractive =
        interactiveTags.has(tagName)
        || interactiveRoles.has(roleLower)
        || element.hasAttribute("onclick")
        || element.hasAttribute("tabindex")
        || (element as HTMLElement).isContentEditable;
      const isSemantic = semanticContentTags.has(tagName) || semanticContentRoles.has(roleLower);
      if (
        (tagName === "DIV" || tagName === "SECTION" || tagName === "MAIN" || tagName === "ARTICLE" || tagName === "HEADER" || tagName === "FOOTER" || tagName === "NAV" || tagName === "ASIDE" || tagName === "UL" || tagName === "OL" || tagName === "FORM")
        && element.children.length > 0
        && !isInteractive
        && !isSemantic
        && (compact || (!element.id && !role))
        && !ariaLabel
        && ![...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim().length > 0)
      ) continue;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      // Upload widgets usually hide the real <input type=file> behind a styled
      // label. Keep it as a ref anyway: the upload action targets that input,
      // and setting files on a hidden input is how those widgets are used.
      const isFileInput = tagName === "INPUT" && (element as HTMLInputElement).type === "file";
      if (!isFileInput && (rect.width <= 0 || rect.height <= 0 || style.display === "none" || style.visibility === "hidden")) continue;
      const useDirectText = compact && !isInteractive && !isSemantic && containerTags.has(tagName) && element.children.length > 0;
      const rawText = useDirectText
        ? (ownDirectText(element) || ariaLabel || "")
        : ((element as HTMLElement).innerText || (element as HTMLInputElement).placeholder || ariaLabel || "");
      const fileHint = isFileInput ? `[file input${(element as HTMLInputElement).accept ? ` accept=${(element as HTMLInputElement).accept}` : ""}]` : "";
      const text = (rawText.trim() || fileHint).replace(/\s+/gu, " ").slice(0, textLimit);
      if (!text && !isInteractive && (compact || (!element.id && !role))) continue;
      out.push({
        ref: refOf(element),
        selector: selector(element),
        tag: element.tagName.toLowerCase(),
        role,
        label: ariaLabel,
        text,
        enabled: !(element as HTMLInputElement).disabled,
        interactive: isInteractive,
        semantic: isSemantic,
        ...(tagName === "INPUT" && ["checkbox", "radio"].includes((element as HTMLInputElement).type) ? { checked: String((element as HTMLInputElement).checked) }
          : element.hasAttribute("aria-checked") ? { checked: element.getAttribute("aria-checked")! } : {}),
        ...(element.hasAttribute("aria-expanded") ? { expanded: element.getAttribute("aria-expanded")! } : {}),
        frame: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      });
    }
    return { url: location.href, title: document.title, elements: out };
  }, { limit: Math.max(maxElements, CAPTURE_LIMIT), textLimit: textCap, compact: view !== "full" });
  const documentId = await documentIdFor(page);
  const snapshotId = `browser_snapshot_${randomUUID()}`;
  const storedElements: BrowserStoredElementSummary[] = rawSnapshot.elements.map((el) => ({
    ref: el.ref,
    selector: el.selector,
    tag: el.tag,
    role: el.role,
    label: el.label,
    text: el.text,
    enabled: el.enabled,
    interactive: el.interactive,
    ...(el.checked === undefined ? {} : { checked: el.checked }),
    ...(el.expanded === undefined ? {} : { expanded: el.expanded }),
  }));
  const snapshotRecord: BrowserSnapshotRecord = {
    snapshotId, browserSessionId: record.browserSessionId, pageName, targetId,
    documentId,
    selectors: rawSnapshot.elements.map((element) => String(element.selector)),
    elements: storedElements,
    createdAt: Date.now(),
  };
  const prevRecord = input.diffFromSnapshotId ? loadSnapshot(stateDir, input.diffFromSnapshotId) : undefined;
  saveSnapshot(stateDir, snapshotRecord);

  const serializeElement = (el: typeof rawSnapshot.elements[number]): Record<string, unknown> => {
    if (view === "full") {
      return {
        ref: el.ref,
        ...(includeSelectors ? { selector: el.selector } : {}),
        tag: el.tag,
        role: el.role,
        label: el.label,
        text: el.text,
        enabled: el.enabled,
        ...(el.checked === undefined ? {} : { checked: el.checked }),
        ...(el.expanded === undefined ? {} : { expanded: el.expanded }),
        ...(includeFrames ? { frame: el.frame } : {}),
      };
    }
    const compactEl: Record<string, unknown> = { ref: el.ref, tag: el.tag };
    if (includeSelectors) compactEl.selector = el.selector;
    if (el.role) compactEl.role = el.role;
    if (el.label && el.label !== el.text) compactEl.label = el.label;
    if (el.text) compactEl.text = el.text;
    if (!el.enabled) compactEl.enabled = false;
    if (el.checked !== undefined) compactEl.checked = el.checked;
    if (el.expanded !== undefined) compactEl.expanded = el.expanded;
    if (includeFrames) compactEl.frame = el.frame;
    return compactEl;
  };

  let filtered = rawSnapshot.elements;
  // A diff reports every kind of change: the text that appears after a click is usually not a control.
  if (interactiveOnly && !(input.diffFromSnapshotId && view !== "full")) {
    filtered = filtered.filter((el) => el.interactive || el.semantic);
  }
  const queryTokens = (input.query ?? "").trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (queryTokens.length > 0) {
    const keep = new Set<number>();
    for (let i = 0; i < filtered.length; i += 1) {
      const el = filtered[i]!;
      const hay = `${el.tag} ${el.role ?? ""} ${el.label ?? ""} ${el.text}`.toLowerCase();
      if (queryTokens.every((token) => hay.includes(token))) {
        for (let j = Math.max(0, i - 2); j <= Math.min(filtered.length - 1, i + 2); j += 1) keep.add(j);
      }
    }
    filtered = filtered.filter((_, idx) => keep.has(idx));
  }

  let mode: "compact" | "full" | "diff" = view;
  let diffMeta: Record<string, unknown> | undefined;
  let diffFallbackReason: string | undefined;
  let finalElements: Array<Record<string, unknown>>;

  if (input.diffFromSnapshotId && view !== "full") {
    if (!prevRecord || prevRecord.browserSessionId !== record.browserSessionId || prevRecord.targetId !== targetId || prevRecord.documentId !== documentId || !prevRecord.elements) {
      diffFallbackReason = "previous_snapshot_unavailable_or_stale";
      finalElements = filtered.filter((el) => !interactiveOnly || el.interactive || el.semantic).slice(0, maxElements).map(serializeElement);
    } else {
      const fingerprint = (el: BrowserStoredElementSummary) => JSON.stringify([el.tag, el.role, el.label, el.text, el.enabled, el.checked, el.expanded]);
      const prevMap = new Map(prevRecord.elements.map((el) => [el.ref, fingerprint(el)]));
      const changedItems: Array<Record<string, unknown>> = [];
      let addedCount = 0;
      let changedCount = 0;
      let unchangedCount = 0;
      for (const el of filtered) {
        const before = prevMap.get(el.ref);
        if (before === undefined) {
          addedCount += 1;
          changedItems.push({ ...serializeElement(el), change: "added" });
        } else if (before !== fingerprint(el)) {
          changedCount += 1;
          changedItems.push({ ...serializeElement(el), change: "changed" });
        } else {
          unchangedCount += 1;
        }
      }
      // Compared with everything on the page now, so a query does not make elements look removed.
      const present = new Set(rawSnapshot.elements.map((el) => el.ref));
      const removedRefs = [...prevMap.keys()].filter((ref) => !present.has(ref));
      const removedCount = removedRefs.length;
      const changeRatio = (addedCount + changedCount + removedCount) / Math.max(prevRecord.elements.length, filtered.length, 1);
      if (changeRatio <= 0.4) {
        mode = "diff";
        diffMeta = { baseSnapshotId: prevRecord.snapshotId, addedCount, changedCount, removedCount, unchangedCount, ...(removedRefs.length ? { removedRefs: removedRefs.slice(0, 30) } : {}) };
        finalElements = changedItems.slice(0, maxElements);
      } else {
        diffFallbackReason = "change_ratio_exceeded";
        finalElements = filtered.filter((el) => !interactiveOnly || el.interactive || el.semantic).slice(0, maxElements).map(serializeElement);
      }
    }
  } else {
    finalElements = filtered.slice(0, maxElements).map(serializeElement);
  }

  const snapshot = {
    url: rawSnapshot.url,
    title: rawSnapshot.title,
    view,
    mode,
    totalElements: rawSnapshot.elements.length,
    returnedElements: finalElements.length,
    ...(mode !== "diff" && interactiveOnly && !input.query ? { shown: "controls and headings only; use query for other text or view=full for everything" } : {}),
    ...(diffMeta ? { diff: diffMeta } : {}),
    ...(diffFallbackReason ? { diffFallbackReason } : {}),
    elements: finalElements,
  };
  return { snapshotId, snapshot };
}

/** Playwright AI snapshot of the page, including open shadow roots and every
 * frame (refs like e5 and f1e3). Refs resolve through aria-ref= on the same
 * Ferry connection, so isolatedBrowserAction can act on them directly. */
export async function isolatedBrowserAriaSnapshot(input: {
  stateDir: string; browserSessionId: string; transportSessionId: string; ownerId: string;
  pageIndex?: number; pageName?: string; maxChars?: number;
}) {
  const record = touchSession(input.stateDir, input.browserSessionId, input.transportSessionId, input.ownerId);
  return commandLease(input.stateDir, record, input.ownerId, async () => {
    const { page, pageName, targetId } = await selectedPage(input.stateDir, record, input);
    assertModelToolDeadline("browser-aria-snapshot");
    const text = await page.locator("body").ariaSnapshot({ mode: "ai", timeout: 15_000 });
    const ariaRefs = [...new Set([...text.matchAll(/\[ref=((?:f\d+)?e\d+)\]/gu)].map((match) => match[1]!))];
    const documentId = await documentIdFor(page);
    const snapshotId = `browser_snapshot_${randomUUID()}`;
    const snapshotRecord: BrowserSnapshotRecord = {
      snapshotId, browserSessionId: record.browserSessionId, pageName, targetId, documentId,
      selectors: [], kind: "aria", ariaRefs, createdAt: Date.now(),
    };
    saveSnapshot(input.stateDir, snapshotRecord);
    const maxChars = Math.min(Math.max(input.maxChars ?? 30_000, 1_000), 60_000);
    const truncated = text.length > maxChars;
    return {
      browserSessionId: record.browserSessionId,
      pageIndex: input.pageIndex ?? 0,
      pageName,
      snapshotId,
      snapshot: { mode: "aria" as const, url: page.url(), title: await page.title().catch(() => ""), refCount: ariaRefs.length, truncated, text: truncated ? text.slice(0, maxChars) : text },
    };
  });
}

/** Run model-written Playwright code against the selected page in a separate
 * worker process (see browser-code.ts). Serialized with other commands on the
 * same browser session. */
export async function isolatedBrowserCode(input: {
  stateDir: string; browserSessionId: string; transportSessionId: string; ownerId: string;
  pageIndex?: number; pageName?: string; code: string; timeoutMs?: number; projectRoot: string;
}): Promise<BrowserCodeResult & { browserSessionId: string; pageIndex: number; pageName: string; handOff?: BrowserHandOffResult }> {
  const record = touchSession(input.stateDir, input.browserSessionId, input.transportSessionId, input.ownerId);
  return commandLease(input.stateDir, record, input.ownerId, async () => {
    const { pageName, targetId } = await selectedPage(input.stateDir, record, input);
    const deadline = currentModelToolDeadline();
    const remainingMs = deadline ? deadline.expiresAt - Date.now() - 3_000 : Number.POSITIVE_INFINITY;
    const timeoutMs = Math.max(1_000, Math.min(input.timeoutMs ?? BROWSER_CODE_DEFAULT_TIMEOUT_MS, MAX_BROWSER_OPERATION_MS, remainingMs));
    assertModelToolDeadline("browser-code");
    const result = await runBrowserCode({
      browserSessionId: record.browserSessionId,
      cdpPort: record.cdpPort,
      targetId,
      projectRoot: input.projectRoot,
      artifactsDir: record.artifactsDir ?? path.join(path.dirname(record.profileDir), "artifacts"),
      downloadsDir: record.downloadsDir,
      code: input.code,
      timeoutMs,
      onWorkerExit: () => {
        // The worker's Playwright connection redirects downloads to its own
        // folder; hand them back to the session downloads folder.
        const browser = connections.get(record.browserSessionId);
        if (browser?.isConnected()) void configureDownloads(browser, record.downloadsDir).catch(() => undefined);
      },
    });
    const handOff = result.handOffRequest
      ? await handOffIsolatedSession(input.stateDir, record, result.handOffRequest.targetId ?? targetId, result.handOffRequest.reason)
      : undefined;
    const { handOffRequest: _request, ...rest } = result;
    return { browserSessionId: record.browserSessionId, pageIndex: input.pageIndex ?? 0, pageName, ...rest, ...(handOff ? { handOff } : {}) };
  });
}


/** What a failed action did to the page. Only "not_executed" is safe to send again. */
export type BrowserActionOutcome = "not_executed" | "executed" | "unknown";

function actionError(error: unknown, outcome: BrowserActionOutcome, stage: string): DomainError {
  const known = error instanceof DomainError ? error : undefined;
  const message = known?.message ?? (error instanceof Error ? error.message.split("\n")[0]! : String(error));
  const hint = outcome === "not_executed"
    ? "Nothing was done on the page."
    : outcome === "unknown" ? "Ferry cannot tell whether this happened on the page. Do not send it again. Take a new snapshot and check first." : "";
  return new DomainError(known?.code ?? ErrorCode.NOT_IMPLEMENTED, [message, hint].filter(Boolean).join(" "), {
    ...known?.details, outcome, stage, retryable: outcome === "not_executed" && known?.details?.retryable !== false,
  });
}

/** Find the element a ref was given to. A replaced element is accepted only when it still looks the same. */
async function resolveRef(page: Page, snapshot: BrowserSnapshotRecord, ref: string): Promise<ElementHandle<Element>> {
  const stored = snapshot.elements?.find((element) => element.ref === ref);
  if (!stored) throw new DomainError(ErrorCode.NOT_IMPLEMENTED, "Browser element ref is unavailable in this snapshot", { snapshotId: snapshot.snapshotId, ref });
  const held = await page.evaluateHandle((wanted) => {
    const refs = (document as unknown as { __ferryRefs?: { byRef: Map<string, WeakRef<Element>> } }).__ferryRefs;
    const element = refs?.byRef.get(wanted)?.deref();
    return element?.isConnected ? element : null;
  }, ref);
  const exact = held.asElement() as ElementHandle<Element> | null;
  if (exact) return exact;
  const candidates = await page.locator(stored.selector).elementHandles();
  if (candidates.length !== 1) throw new DomainError(ErrorCode.NOT_IMPLEMENTED, "Browser target changed or is ambiguous", { ref, count: candidates.length });
  const replacement = candidates[0] as ElementHandle<Element>;
  const now = await describeTarget(replacement);
  const sameText = !stored.interactive || stored.text.startsWith("[file input") || (stored.text ? now.text.startsWith(stored.text) : !now.text);
  if (now.tag !== stored.tag || now.role !== stored.role || now.label !== stored.label || !sameText) {
    throw new DomainError(ErrorCode.NOT_IMPLEMENTED, "Browser target changed: the page replaced this element with a different one. Take a new snapshot.", { ref });
  }
  return replacement;
}

const describeTarget = (handle: ElementHandle<Element>) => handle.evaluate((element) => ({
  tag: element.tagName.toLowerCase(),
  role: element.getAttribute("role"),
  label: element.getAttribute("aria-label")?.trim() || null,
  text: ((element as HTMLElement).innerText || (element as HTMLInputElement).placeholder || element.getAttribute("aria-label") || "").trim().replace(/\s+/gu, " "),
}));

/** Text and value of a target. Password values never leave the page. */
const readTarget = (handle: ElementHandle<Element>) => handle.evaluate((element) => ({
  text: (element.textContent ?? "").slice(0, 240),
  value: !("value" in element) ? undefined
    : (element as HTMLInputElement).type === "password" ? "[hidden, " + String((element as HTMLInputElement).value).length + " characters]"
      : String((element as HTMLInputElement).value),
}));

const SETTLE_LIMIT_MS = 3_000;

/** Wait until the requests the action started are done and the page stops changing, at most 3 seconds. */
async function settlePage(page: Page, pending: Set<Request>): Promise<boolean> {
  const deadline = Date.now() + SETTLE_LIMIT_MS;
  while (Date.now() < deadline) {
    await page.waitForLoadState("domcontentloaded", { timeout: Math.max(1, deadline - Date.now()) }).catch(() => undefined);
    const quiet = await Promise.race([
      page.evaluate((limit) => new Promise<boolean>((resolve) => {
        const finish = (value: boolean) => { observer.disconnect(); clearTimeout(quietTimer); clearTimeout(limitTimer); resolve(value); };
        let quietTimer = setTimeout(() => finish(true), 120);
        const limitTimer = setTimeout(() => finish(false), limit);
        const observer = new MutationObserver(() => { clearTimeout(quietTimer); quietTimer = setTimeout(() => finish(true), 120); });
        observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      }), Math.max(150, deadline - Date.now())).catch(() => false), // navigation replaced the document
      new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), Math.max(150, deadline - Date.now()) + 200).unref(); }),
    ]);
    if (quiet && pending.size === 0) return true;
    if (quiet) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

interface BrowserActionResult {
  browserSessionId: string;
  pageIndex: number;
  pageName: string;
  action: string;
  outcome: BrowserActionOutcome;
  dialog?: { type: string; message: string };
  url?: string;
  /** The element before and after, without returnState=diff. */
  before?: { text: string; value?: string };
  after?: { text: string; value?: string } | null;
  /** With returnState=diff: what the element holds now, whether the page came to rest, and how the page changed. */
  value?: string;
  settled?: boolean;
  snapshotId?: string;
  snapshot?: Awaited<ReturnType<typeof captureSnapshot>>["snapshot"];
  stateError?: string;
}

export async function isolatedBrowserAction(input: {
  stateDir: string; browserSessionId: string; transportSessionId: string; ownerId: string;
  pageIndex?: number; pageName?: string; snapshotId?: string; selector: string; action: "click" | "setValue" | "press" | "upload";
  value?: string; key?: string; files?: string[];
  /** "diff" also returns what changed on the page since snapshotId, so no extra snapshot call is needed. */
  returnState?: "none" | "diff";
  maxElements?: number;
}): Promise<BrowserActionResult> {

  const record = touchSession(input.stateDir, input.browserSessionId, input.transportSessionId, input.ownerId);
  return commandLease(input.stateDir, record, input.ownerId, async () => {
    const selected = await selectedPage(input.stateDir, record, input);
    const { page, pageName, targetId } = selected;
    const timeout = 30_000;

    const resolveTarget = async (): Promise<ElementHandle<Element>> => {
      let selector = input.selector;
      if (input.snapshotId || /^@e\d+$/u.test(selector)) {
        if (!input.snapshotId) throw new DomainError(ErrorCode.NOT_IMPLEMENTED, "Element refs require snapshotId");
        const snapshot = loadSnapshot(input.stateDir, input.snapshotId);
        const documentId = await documentIdFor(page);
        if (!snapshot || snapshot.browserSessionId !== record.browserSessionId || snapshot.targetId !== targetId || snapshot.documentId !== documentId) {
          throw new DomainError(ErrorCode.NOT_IMPLEMENTED, "Browser stale snapshot: capture a new snapshot after navigation or document replacement", { snapshotId: input.snapshotId, reason: "stale_snapshot" });
        }
        if (snapshot.kind === "aria") {
          const ref = selector.replace(/^@/u, "");
          if (!snapshot.ariaRefs?.includes(ref)) throw new DomainError(ErrorCode.NOT_IMPLEMENTED, "Browser element ref is unavailable in this snapshot", { snapshotId: input.snapshotId, ref: input.selector });
          selector = `aria-ref=${ref}`;
        } else if (/^@e\d+$/u.test(selector)) {
          return resolveRef(page, snapshot, selector);
        }
      }
      const locator = page.locator(selector);
      const count = await locator.count();
      if (count !== 1) throw new DomainError(ErrorCode.NOT_IMPLEMENTED, "Browser target changed or is ambiguous", { selector, count });
      return await locator.elementHandle({ timeout: 5_000 }) as ElementHandle<Element>;
    };

    let target!: ElementHandle<Element>;
    let before!: Awaited<ReturnType<typeof readTarget>>;
    let isSelect = false;
    try {
      if (input.action === "upload" && !input.files?.length) throw new DomainError(ErrorCode.NOT_IMPLEMENTED, "Upload requires at least one file");
      const prepare = async () => {
        target = await resolveTarget();
        before = await readTarget(target);
        isSelect = await target.evaluate((element) => element.tagName === "SELECT");
      };
      await prepare();
      if (input.action === "click") {
        // A trial click does every check without pressing. Whatever fails here has not touched the page, so one repeat is safe.
        try { await target.click({ trial: true, timeout }); }
        catch (error) {
          if (!/not attached|detached/iu.test(String(error))) throw error;
          await prepare();
          await target.click({ trial: true, timeout });
        }
      } else if (input.action === "setValue" && !isSelect) await target.waitForElementState("editable", { timeout });
      assertModelToolDeadline("browser-page-action");
    } catch (error) { throw actionError(error, "not_executed", "find_target"); }

    const returnDiff = input.returnState === "diff";
    const pending = new Set<Request>();
    const onRequest = (request: Request) => { if (["document", "xhr", "fetch"].includes(request.resourceType())) pending.add(request); };
    const onDone = (request: Request) => { pending.delete(request); };
    if (returnDiff) { page.on("request", onRequest); page.on("requestfinished", onDone); page.on("requestfailed", onDone); }
    try {
      let dialog: { type: string; message: string } | undefined;
      const onDialog = (event: { type(): string; message(): string }) => { dialog = { type: event.type(), message: event.message().slice(0, 300) }; };
      page.on("dialog", onDialog);
      try {
        const act = async () => {
          if (input.action === "click") await target.click({ noWaitAfter: true, timeout: Math.min(timeout, 10_000) });
          else if (input.action === "setValue") {
            if (isSelect) await target.selectOption(input.value ?? "", { timeout });
            else await target.fill(input.value ?? "", { timeout });
          } else if (input.action === "press") await target.press(input.key ?? "Enter", { noWaitAfter: true, timeout });
          else await target.setInputFiles(input.files!, { timeout });
        };
        await act();
      } catch (error) {
        if (!dialog) {
          // Setting a value is the one action whose effect can be read back.
          const now = input.action === "setValue" ? await readTarget(target).catch(() => undefined) : undefined;
          throw actionError(error, now && now.value === before.value && before.value !== input.value ? "not_executed" : "unknown", "act");
        }
      } finally { page.off("dialog", onDialog); }

      const base = { browserSessionId: record.browserSessionId, pageIndex: input.pageIndex ?? 0, pageName, action: input.action, outcome: "executed" as BrowserActionOutcome, ...(dialog ? { dialog } : {}) };
      const readAfter = async () => Promise.race([readTarget(target).catch(() => null), new Promise<null>((resolve) => { setTimeout(() => resolve(null), 1_000).unref(); })]);
      if (!returnDiff) {
        const after = await readAfter();
        return { ...base, before, after, url: page.url() };
      }
      const settled = await settlePage(page, pending);
      const after = input.action === "setValue" ? await readAfter() : undefined;
      // The action is done. A page that cannot be read now must not look like an action that failed.
      const state = await captureSnapshot(input.stateDir, record, selected, {
        ...(input.snapshotId ? { diffFromSnapshotId: input.snapshotId } : {}), maxElements: input.maxElements ?? 60, interactiveOnly: true,
      }).catch((error: unknown) => ({ stateError: "The action was done, but the page could not be read: " + (error instanceof Error ? error.message.split("\n")[0] : String(error)) + " Take a new snapshot. Do not repeat the action." }));
      return { ...base, ...(after?.value === undefined ? {} : { value: after.value.slice(0, 240) }), ...(settled ? {} : { settled: false }), ...state };
    } finally {
      page.off("request", onRequest); page.off("requestfinished", onDone); page.off("requestfailed", onDone);
    }
  });
}


export async function isolatedBrowserWait(input: {
  stateDir: string; browserSessionId: string; transportSessionId: string; ownerId: string; pageIndex?: number; pageName?: string;
  condition: "selector" | "text" | "url" | "loadState"; value: string; timeoutMs?: number;
}) {
  const record = touchSession(input.stateDir, input.browserSessionId, input.transportSessionId, input.ownerId);
  const { page, pageName } = await selectedPage(input.stateDir, record, input);
  const timeout = Math.min(Math.max(input.timeoutMs ?? 30_000, 1), 120_000);
  if (input.condition === "selector") await page.locator(input.value).first().waitFor({ state: "visible", timeout });
  else if (input.condition === "text") await page.getByText(input.value, { exact: false }).first().waitFor({ state: "visible", timeout });
  else if (input.condition === "url") await page.waitForURL(input.value, { timeout, waitUntil: "commit" });
  else {
    if (!["load", "domcontentloaded", "networkidle"].includes(input.value)) throw new DomainError(ErrorCode.NOT_IMPLEMENTED, "Unsupported browser load state", { value: input.value });
    await page.waitForLoadState(input.value as "load" | "domcontentloaded" | "networkidle", { timeout });
  }
  return { browserSessionId: record.browserSessionId, pageIndex: input.pageIndex ?? 0, pageName, condition: input.condition, value: input.value, matched: true, url: page.url() };
}

/** A picture up to this size fits into an answer. For a larger one a smaller JPEG is made too. */
export const MAX_INLINE_PICTURE_BYTES = 300 * 1024;

export async function isolatedBrowserScreenshot(input: {
  stateDir: string; browserSessionId: string; transportSessionId: string; ownerId: string; pageIndex?: number; pageName?: string;
  filename?: string; fullPage?: boolean; timeoutMs?: number;
}) {
  if (input.filename && (input.filename !== path.basename(input.filename) || input.filename.includes("\0"))) {
    throw new DomainError(ErrorCode.PATH_OUTSIDE_PROJECT, "Browser screenshot path must stay inside the session artifact directory");
  }
  const record = touchSession(input.stateDir, input.browserSessionId, input.transportSessionId, input.ownerId);
  const artifactsDir = record.artifactsDir ?? path.join(path.dirname(record.profileDir), "artifacts");
  const artifactRoot = path.resolve(artifactsDir);
  const requested = input.filename ?? `screenshot-${Date.now()}-${randomUUID()}.png`;
  const filename = requested.toLowerCase().endsWith(".png") ? requested : `${requested}.png`;
  const target = path.resolve(artifactRoot, filename);
  if (path.dirname(target) !== artifactRoot) throw new DomainError(ErrorCode.PATH_OUTSIDE_PROJECT, "Browser screenshot path escapes the session artifact directory");
  const { page, pageName } = await selectedPage(input.stateDir, record, input);
  await fs.mkdir(artifactRoot, { recursive: true, mode: 0o700 });
  const timeout = Math.min(Math.max(input.timeoutMs ?? 30_000, 1), 120_000);
  await page.screenshot({ path: target, type: "png", fullPage: input.fullPage ?? false, timeout });
  const { size: bytes } = await fs.stat(target);
  let previewPath: string | undefined;
  if (bytes > MAX_INLINE_PICTURE_BYTES) {
    previewPath = target.replace(/\.png$/iu, ".jpg");
    await page.screenshot({ path: previewPath, type: "jpeg", quality: 60, fullPage: input.fullPage ?? false, timeout });
  }
  return { browserSessionId: record.browserSessionId, pageIndex: input.pageIndex ?? 0, pageName, path: target, filename, bytes, mediaType: "image/png", ...(previewPath ? { previewPath } : {}) };
}

async function boundedSignal(signal: Promise<void>, timeoutMs = 3_000): Promise<void> {
  await Promise.race([
    signal,
    new Promise<void>((resolve) => { const timer = setTimeout(resolve, timeoutMs); timer.unref(); }),
  ]);
}

async function shutdownOwnedBrowser(record: IsolatedBrowserSession, browser?: Browser): Promise<void> {
  const launched = launchedProcesses.get(record.pid);
  if (launched) {
    const exited = new Promise<void>((resolve) => launched.once("exit", () => resolve()));
    await terminateBrowserProcess(record.pid, record.pidIdentity);
    await boundedSignal(exited);
    if (launched.exitCode === null) {
      await forceTerminateBrowserProcess(record.pid, record.pidIdentity);
      await boundedSignal(exited);
    }
  } else if (browser?.isConnected()) {
    const disconnected = new Promise<void>((resolve) => browser.once("disconnected", () => resolve()));
    const cdp = await browser.newBrowserCDPSession().catch(() => undefined);
    if (cdp) await cdp.send("Browser.close").catch(() => undefined);
    await boundedSignal(disconnected);
    await terminateBrowserProcess(record.pid, record.pidIdentity);
  } else {
    await terminateBrowserProcess(record.pid, record.pidIdentity);
  }
  if (browser?.isConnected()) await boundedSignal(browser.close().catch(() => undefined));
}

export async function closeIsolatedBrowserSession(stateDir: string, browserSessionId: string, transportSessionId: string, ownerId: string, reason = "explicit-close") {
  const record = readSession(stateDir, browserSessionId);
  if (!record) throw new DomainError(ErrorCode.NOT_IMPLEMENTED, `Browser session not found: ${browserSessionId}`);
  assertSessionOwner(record, ownerId);
  const browser = connections.get(browserSessionId);
  await shutdownOwnedBrowser(record, browser);
  connections.delete(browserSessionId);
  closeBrowserCodeWorker(browserSessionId);
  const closed = writeSession(stateDir, { ...record, status: "closed", closeReason: reason, attachedUntil: 0, updatedAt: Date.now() });
  await fs.rm(path.dirname(record.profileDir), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  return closed;
}

export function assertIsolatedBrowserSessionBinding(
  stateDir: string,
  browserSessionId: string,
  identity: { hostId: string; ownerId: string; projectId: string },
): IsolatedBrowserSession {
  const record = readSession(stateDir, browserSessionId);
  if (!record || record.status === "closed" || record.hostId !== identity.hostId || record.projectId !== identity.projectId) {
    throw new DomainError(ErrorCode.PERMISSION_DENIED, "Browser session not found for this owner and project");
  }
  assertSessionOwner(record, identity.ownerId);
  return record;
}

async function removeBrowserSessionRecord(stateDir: string, database: StateDatabase, record: IsolatedBrowserSession): Promise<void> {
  await shutdownOwnedBrowser(record, connections.get(record.browserSessionId));
  connections.delete(record.browserSessionId);
  closeBrowserCodeWorker(record.browserSessionId);
  await fs.rm(path.dirname(record.profileDir), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  database.delete(NAMESPACE, record.browserSessionId);
  for (const snapshot of database.listJson<BrowserSnapshotRecord>(SNAPSHOT_NAMESPACE, 10_000)) {
    if (snapshot.value.browserSessionId === record.browserSessionId) database.delete(SNAPSHOT_NAMESPACE, snapshot.key);
  }
}

export async function reconcileIsolatedBrowserSessions(stateDir: string, now = Date.now()) {
  const database = new StateDatabase(stateDir);
  const ownerId = `browser-reconcile:${process.pid}:${randomUUID()}`;
  const resource = "browser-session-reconciliation";
  const lease = database.tryAcquireLeader(resource, ownerId, 30_000, now);
  if (!lease) {
    database.close();
    return { removed: [], preserved: [], count: 0, skipped: true };
  }
  const removed: string[] = [];
  const preserved: string[] = [];
  try {
    const records = database.listJson<IsolatedBrowserSession>(NAMESPACE, 1000).map((item) => item.value)
      .sort((left, right) => left.browserSessionId.localeCompare(right.browserSessionId));
    for (const record of records) {
      const isLive = record.status === "active" && await live(record);
      const attached = record.attachedUntil > now;
      if (isLive && attached) {
        preserved.push(record.browserSessionId);
        continue;
      }
      if (record.status === "closed" || !isLive || (record.expiresAt <= now && !attached)) {
        await removeBrowserSessionRecord(stateDir, database, record);
        removed.push(record.browserSessionId);
      } else {
        preserved.push(record.browserSessionId);
      }
    }
  } finally {
    database.releaseLeader(resource, ownerId);
    database.close();
  }
  return { removed, preserved, count: removed.length, skipped: false };
}

export function startIsolatedBrowserExpirySweep(stateDir: string, intervalMs = 10 * 60_000): () => void {
  const timer = setInterval(() => { void reconcileIsolatedBrowserSessions(stateDir); }, Math.max(10 * 60_000, intervalMs));
  timer.unref();
  return () => clearInterval(timer);
}

export const isolatedBrowserInternals = {
  namespace: NAMESPACE,
  maxSessions: MAX_SESSIONS,
  attachLeaseMs: ATTACH_LEASE_MS,
  commandLeaseMs: COMMAND_LEASE_MS,
  maxBrowserOperationMs: MAX_BROWSER_OPERATION_MS,
  commandLeaseMarginMs: COMMAND_LEASE_MARGIN_MS,
  commandLease,
  bindPageName,
  commandQueueSize: () => commandQueues.size,
  processIdentity,
};
