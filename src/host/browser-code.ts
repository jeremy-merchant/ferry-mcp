import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { DomainError, ErrorCode } from "../types.js";

/**
 * Model-written browser code for an isolated browser session.
 *
 * One code field drives Playwright directly instead of one MCP tool per
 * gesture. The code runs in a separate Node process per browser session, attached to the
 * same Chromium over CDP. That keeps model code out of the Ferry server
 * process and lets a timeout kill only the worker. It is not a filesystem
 * sandbox: the worker runs as the same OS user, which is why the MCP handler
 * only enables it in trusted-owner mode, where local_shell_run already runs
 * arbitrary commands.
 */

export const BROWSER_CODE_DEFAULT_TIMEOUT_MS = 20_000;
export const BROWSER_CODE_MAX_CODE_CHARS = 20_000;
const WORKER_IDLE_MS = 10 * 60_000;
const MAX_RESULT_CHARS = 20_000;
const MAX_LOG_CHARS = 8_000;
const MAX_STDERR_CHARS = 4_000;

export interface BrowserCodeResult {
  ok: boolean;
  value?: string;
  valueTruncated?: boolean;
  error?: string;
  logs: string[];
  logsTruncated?: boolean;
  url?: string;
  title?: string;
  durationMs: number;
  workerRestarted: boolean;
  timedOut?: boolean;
  /** Image files written by display(); the MCP handler attaches previews. */
  images?: string[];
  /** Files downloaded during (or since) the call, saved in the session downloads folder. */
  downloads?: BrowserCodeDownload[];
  /** Tabs the page opened during the call. */
  openedTabs?: Array<{ url: string; title: string }>;
  /** Set by handOff(); the session layer shows the page after the call. */
  handOffRequest?: { targetId?: string; url?: string; reason?: string };
}

export interface BrowserCodeDownload {
  file?: string;
  suggestedFilename: string;
  url: string;
  bytes?: number;
  error?: string;
}

interface WorkerEntry {
  child: ChildProcess;
  stderr: string;
  idleTimer?: NodeJS.Timeout;
  pending?: { id: number; resolve: (message: WorkerResultMessage) => void; reject: (error: Error) => void };
  nextId: number;
  onExit?: () => void;
}

interface WorkerResultMessage {
  type: "result";
  id: number;
  ok: boolean;
  value?: string;
  valueTruncated?: boolean;
  error?: string;
  logs: string[];
  logsTruncated?: boolean;
  url?: string;
  title?: string;
  images?: string[];
  downloads?: BrowserCodeDownload[];
  openedTabs?: Array<{ url: string; title: string }>;
  handOffRequest?: { targetId?: string; url?: string; reason?: string };
}

const workers = new Map<string, WorkerEntry>();

/** True while a code worker is attached to the session. The main Ferry
 * Playwright connection then leaves JavaScript dialogs to the worker so code
 * can accept a confirm() instead of losing it to an automatic dismiss. */
export function isBrowserCodeWorkerActive(browserSessionId: string): boolean {
  const entry = workers.get(browserSessionId);
  return entry !== undefined && entry.child.exitCode === null && entry.child.signalCode === null;
}

function playwrightModuleUrl(): string {
  const resolved = createRequire(import.meta.url).resolve("playwright-core");
  return pathToFileURL(resolved).href;
}

function workerEnv(): NodeJS.ProcessEnv {
  // Only what Node and Chromium-adjacent tooling need. No Ferry tokens,
  // OAuth state, or provider keys cross into model-controlled code.
  const env: NodeJS.ProcessEnv = { FERRY_BROWSER_CODE_PLAYWRIGHT: playwrightModuleUrl() };
  for (const key of ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "SystemRoot", "USERPROFILE"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function scheduleIdleShutdown(browserSessionId: string, entry: WorkerEntry): void {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => closeBrowserCodeWorker(browserSessionId), WORKER_IDLE_MS);
  entry.idleTimer.unref();
}

function startWorker(browserSessionId: string, cwd: string, onExit?: () => void): WorkerEntry {
  const child = spawn(process.execPath, ["--input-type=module", "-e", WORKER_SOURCE], {
    cwd,
    env: workerEnv(),
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
  });
  const entry: WorkerEntry = { child, stderr: "", nextId: 1, onExit };
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    if (entry.stderr.length < MAX_STDERR_CHARS) entry.stderr += chunk.slice(0, MAX_STDERR_CHARS - entry.stderr.length);
  });
  child.on("message", (message: WorkerResultMessage) => {
    if (message?.type !== "result" || !entry.pending || entry.pending.id !== message.id) return;
    const pending = entry.pending;
    entry.pending = undefined;
    pending.resolve(message);
  });
  child.on("exit", (code, signal) => {
    if (workers.get(browserSessionId) === entry) workers.delete(browserSessionId);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    const pending = entry.pending;
    entry.pending = undefined;
    pending?.reject(new Error("browser code worker exited (" + (signal ?? code) + ")" + (entry.stderr ? ": " + entry.stderr.trim().slice(-1_000) : "")));
    entry.onExit?.();
  });
  workers.set(browserSessionId, entry);
  return entry;
}

export function closeBrowserCodeWorker(browserSessionId: string): boolean {
  const entry = workers.get(browserSessionId);
  if (!entry) return false;
  workers.delete(browserSessionId);
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  if (entry.child.exitCode === null && entry.child.signalCode === null) entry.child.kill("SIGKILL");
  return true;
}

export async function runBrowserCode(input: {
  browserSessionId: string;
  cdpPort: number;
  targetId: string;
  projectRoot: string;
  /** Session artifact folder where display() writes images. */
  artifactsDir: string;
  /** Session downloads folder, exposed to code as downloadsDir. */
  downloadsDir: string;
  code: string;
  timeoutMs?: number;
  /** Called after the worker process exits (idle, timeout, crash, close). */
  onWorkerExit?: () => void;
}): Promise<BrowserCodeResult> {
  if (input.code.length > BROWSER_CODE_MAX_CODE_CHARS) {
    throw new DomainError(ErrorCode.INVALID_INPUT, "Browser code exceeds " + BROWSER_CODE_MAX_CODE_CHARS + " characters");
  }
  const timeoutMs = Math.max(1_000, input.timeoutMs ?? BROWSER_CODE_DEFAULT_TIMEOUT_MS);
  let entry = workers.get(input.browserSessionId);
  const workerRestarted = entry === undefined || !isBrowserCodeWorkerActive(input.browserSessionId);
  if (!entry || workerRestarted) entry = startWorker(input.browserSessionId, input.projectRoot, input.onWorkerExit);
  if (entry.pending) throw new DomainError(ErrorCode.CONFLICT, "Browser code is already running in this session", { retryable: true });
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  const started = Date.now();
  const id = entry.nextId++;
  const current = entry;
  const response = new Promise<WorkerResultMessage>((resolve, reject) => { current.pending = { id, resolve, reject }; });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    // The budget includes starting a fresh worker (about one second).
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  current.child.send({
    type: "run",
    id,
    cdpUrl: "http://127.0.0.1:" + input.cdpPort,
    targetId: input.targetId,
    projectRoot: input.projectRoot,
    artifactsDir: input.artifactsDir,
    downloadsDir: input.downloadsDir,
    code: input.code,
    limits: { result: MAX_RESULT_CHARS, logs: MAX_LOG_CHARS },
  });
  try {
    const outcome = await Promise.race([response, timeout]);
    if (outcome === "timeout") {
      current.pending = undefined;
      closeBrowserCodeWorker(input.browserSessionId);
      return {
        ok: false,
        timedOut: true,
        error: "Browser code did not finish within " + timeoutMs + " ms. The worker was stopped, so values kept on globalThis are gone. Steps that already ran in the page are not undone.",
        logs: [],
        durationMs: Date.now() - started,
        workerRestarted,
      };
    }
    scheduleIdleShutdown(input.browserSessionId, current);
    return {
      ok: outcome.ok,
      ...(outcome.value === undefined ? {} : { value: outcome.value }),
      ...(outcome.valueTruncated ? { valueTruncated: true } : {}),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
      logs: outcome.logs,
      ...(outcome.logsTruncated ? { logsTruncated: true } : {}),
      ...(outcome.url === undefined ? {} : { url: outcome.url }),
      ...(outcome.title === undefined ? {} : { title: outcome.title }),
      ...(outcome.images?.length ? { images: outcome.images } : {}),
      ...(outcome.downloads?.length ? { downloads: outcome.downloads } : {}),
      ...(outcome.openedTabs?.length ? { openedTabs: outcome.openedTabs } : {}),
      ...(outcome.handOffRequest ? { handOffRequest: outcome.handOffRequest } : {}),
      durationMs: Date.now() - started,
      workerRestarted,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      logs: [],
      durationMs: Date.now() - started,
      workerRestarted,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const WORKER_SOURCE = String.raw`
import vm from "node:vm";
import util from "node:util";
import fsPromises from "node:fs/promises";
import pathModule from "node:path";
const playwright = await import(process.env.FERRY_BROWSER_CODE_PLAYWRIGHT);
const chromium = playwright.chromium ?? playwright.default?.chromium;
let browser;
let cdpUrl;
const targetIds = new WeakMap();
let sandbox = vm.createContext({});
let resetRequested = false;
const lastTrees = new WeakMap();
// Downloads are saved into the session downloads folder as they happen and
// reported with the next result. Tabs the
// page opens during a call are reported too.
const watchedPages = new WeakSet();
const watchedContexts = new WeakSet();
let pendingSaves = [];
let savedDownloads = [];
let openedTabs = [];
let downloadsDirForWatch;
const INTERACTIVE_LINE = /^\s*- (?:button|link|textbox|searchbox|checkbox|radio|combobox|listbox|option|menuitem|menuitemcheckbox|menuitemradio|tab|switch|slider|spinbutton|treeitem|heading|iframe)\b/u;

async function uniqueDownloadPath(dir, suggested) {
  const safe = (pathModule.basename(String(suggested || "download")).replace(/[\\/:*?"<>|\u0000-\u001f]/gu, "_") || "download").slice(0, 180);
  const ext = pathModule.extname(safe);
  const stem = safe.slice(0, safe.length - ext.length);
  for (let i = 0; i < 1000; i += 1) {
    const candidate = pathModule.join(dir, i === 0 ? safe : stem + "-" + i + ext);
    try { await fsPromises.access(candidate); } catch { return candidate; }
  }
  return pathModule.join(dir, stem + "-" + Date.now() + ext);
}

function watchPage(target) {
  if (watchedPages.has(target)) return;
  watchedPages.add(target);
  target.on("download", (download) => {
    const save = (async () => {
      if (!downloadsDirForWatch) return;
      await fsPromises.mkdir(downloadsDirForWatch, { recursive: true });
      const file = await uniqueDownloadPath(downloadsDirForWatch, download.suggestedFilename());
      await download.saveAs(file);
      const stat = await fsPromises.stat(file).catch(() => null);
      savedDownloads.push({ file, suggestedFilename: download.suggestedFilename(), url: download.url(), bytes: stat ? stat.size : undefined });
    })().catch((error) => savedDownloads.push({ error: String(error && error.message || error).slice(0, 300), suggestedFilename: download.suggestedFilename(), url: download.url() }));
    pendingSaves.push(save);
  });
}

function watchContext(context) {
  for (const existing of context.pages()) watchPage(existing);
  if (watchedContexts.has(context)) return;
  watchedContexts.add(context);
  context.on("page", (opened) => {
    watchPage(opened);
    openedTabs.push(opened);
  });
}

async function drainNotices(timeoutMs) {
  const saves = pendingSaves;
  pendingSaves = [];
  if (saves.length) await Promise.race([Promise.allSettled(saves), new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
  const downloads = savedDownloads;
  savedDownloads = [];
  const tabsOpened = [];
  for (const opened of openedTabs) {
    if (opened.isClosed()) continue;
    tabsOpened.push({ url: opened.url(), title: await opened.title().catch(() => "") });
  }
  openedTabs = [];
  return { ...(downloads.length ? { downloads } : {}), ...(tabsOpened.length ? { openedTabs: tabsOpened } : {}) };
}
const MAX_DISPLAY = 3;
const truncate = (text, limit) => text.length > limit ? [text.slice(0, limit), true] : [text, false];

async function targetIdOf(context, page) {
  if (targetIds.has(page)) return targetIds.get(page);
  const session = await context.newCDPSession(page);
  try {
    const { targetInfo } = await session.send("Target.getTargetInfo");
    targetIds.set(page, targetInfo.targetId);
    return targetInfo.targetId;
  } finally {
    await session.detach().catch(() => undefined);
  }
}

function serialize(value) {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  const seen = new WeakSet();
  try {
    const json = JSON.stringify(value, (_key, item) => {
      if (typeof item === "bigint") return item.toString();
      if (typeof item === "function") return "[function]";
      if (item && typeof item === "object") {
        if (seen.has(item)) return "[circular]";
        seen.add(item);
        if (typeof item.ariaSnapshot === "function" || typeof item.goto === "function") return "[" + (item.constructor?.name ?? "object") + "]";
      }
      return item;
    }, 2);
    return json === undefined ? util.inspect(value, { depth: 4 }) : json;
  } catch {
    return util.inspect(value, { depth: 4 });
  }
}

process.on("message", async (message) => {
  if (!message || message.type !== "run") return;
  const logs = [];
  let logChars = 0;
  let logsTruncated = false;
  const push = (level, args) => {
    const line = (level === "log" ? "" : "[" + level + "] ") + args.map((arg) => typeof arg === "string" ? arg : util.inspect(arg, { depth: 3, breakLength: 120 })).join(" ");
    if (logChars + line.length > message.limits.logs) { logsTruncated = true; return; }
    logChars += line.length;
    logs.push(line);
  };
  let page;
  const images = [];
  let handOffRequest;
  try {
    if (!browser || !browser.isConnected() || cdpUrl !== message.cdpUrl) {
      browser = await chromium.connectOverCDP(message.cdpUrl, { timeout: 8000 });
      cdpUrl = message.cdpUrl;
    }
    const context = browser.contexts()[0];
    downloadsDirForWatch = message.downloadsDir;
    watchContext(context);
    for (const candidate of context.pages()) {
      if (await targetIdOf(context, candidate) === message.targetId) { page = candidate; break; }
    }
    if (!page) throw new Error("The selected page is not visible to the browser code worker");
    // snapshot() accepts a Page, Frame, FrameLocator or Locator.
    // { interactive: true } keeps only controls, headings and frames, for a
    // much smaller read.
    const snapshot = async (target = sandbox.page ?? page, options = {}) => {
      const { interactive, ...ariaOptions } = options ?? {};
      const locator = typeof target.goto === "function" || typeof target.ariaSnapshot !== "function" ? target.locator("body") : target;
      const tree = await locator.ariaSnapshot({ mode: "ai", ...ariaOptions });
      return interactive ? tree.split("\n").filter((line) => INTERACTIVE_LINE.test(line)).join("\n") : tree;
    };
    // Only the lines that changed since the last
    // snapshotDiff() of the same target, or the full tree the first time.
    const snapshotDiff = async (target = sandbox.page ?? page, options = {}) => {
      const tree = await snapshot(target, options);
      const previous = lastTrees.get(target);
      lastTrees.set(target, tree);
      if (previous === undefined) return tree;
      const before = previous.split("\n");
      const after = tree.split("\n");
      const counts = new Map();
      for (const line of before) counts.set(line, (counts.get(line) ?? 0) + 1);
      const added = [];
      for (const line of after) {
        const n = counts.get(line) ?? 0;
        if (n > 0) counts.set(line, n - 1); else added.push("+ " + line);
      }
      const removed = [];
      for (const [line, n] of counts) for (let i = 0; i < n; i += 1) removed.push("- " + line);
      return added.length + removed.length === 0 ? "(no changes)" : [...removed, ...added].join("\n");
    };
    const display = async (input) => {
      if (images.length >= MAX_DISPLAY) { push("warn", ["display(): only " + MAX_DISPLAY + " images per call"]); return; }
      let bytes;
      if (typeof input === "string") {
        const match = /^data:[^;,]+;base64,(.*)$/su.exec(input);
        bytes = Buffer.from(match ? match[1] : input, "base64");
      } else bytes = Buffer.from(input);
      const png = bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
      if (!png && !jpeg) throw new Error("display() accepts PNG or JPEG bytes, base64 or a data URL");
      await fsPromises.mkdir(message.artifactsDir, { recursive: true });
      const file = pathModule.join(message.artifactsDir, "display-" + Date.now() + "-" + images.length + (png ? ".png" : ".jpg"));
      await fsPromises.writeFile(file, bytes);
      images.push(file);
    };
    // handOff(tab, {reason}): the page is shown to the person after
    // this call returns (see handOffIsolatedSession).
    const handOff = async (tab = sandbox.page ?? page, options = {}) => {
      handOffRequest = { targetId: await targetIdOf(context, tab), url: tab.url(), ...(options && options.reason ? { reason: String(options.reason).slice(0, 300) } : {}) };
      return "This page will be shown to the user when this call ends.";
    };
    // annotatedScreenshot(page): a screenshot with each interactive
    // element's ref drawn on it, returned like display().
    const annotatedScreenshot = async (target = sandbox.page ?? page, options = {}) => {
      const tree = await snapshot(target, { interactive: true });
      const ids = [...tree.matchAll(/\[ref=([a-z0-9]+)\]/gu)].map((match) => match[1]).slice(0, Math.max(1, Math.min(Number(options.max) || 150, 300)));
      const boxes = [];
      for (const id of ids) {
        const box = await target.locator("aria-ref=" + id).boundingBox({ timeout: 300 }).catch(() => null);
        if (box && box.width > 0 && box.height > 0) boxes.push({ id, x: box.x, y: box.y, width: box.width, height: box.height });
      }
      await target.evaluate((items) => {
        const root = document.createElement("div");
        root.id = "__ferry_annotations";
        root.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483647";
        for (const item of items) {
          const box = document.createElement("div");
          box.style.cssText = "position:fixed;left:" + item.x + "px;top:" + item.y + "px;width:" + item.width + "px;height:" + item.height + "px;outline:2px solid #e11d48;box-sizing:border-box";
          const label = document.createElement("span");
          label.textContent = item.id;
          label.style.cssText = "position:absolute;left:-2px;top:-15px;font:bold 11px/14px monospace;color:#fff;background:#e11d48;padding:0 3px;border-radius:2px";
          box.appendChild(label);
          root.appendChild(box);
        }
        document.documentElement.appendChild(root);
      }, boxes);
      try {
        await display(await target.screenshot({ type: "jpeg", quality: 70 }));
      } finally {
        await target.evaluate(() => document.getElementById("__ferry_annotations")?.remove()).catch(() => undefined);
      }
      return { labelled: boxes.length, refs: boxes.map((item) => item.id) };
    };
    const openTab = async (url, options = {}) => {
      const opened = await context.newPage();
      if (url) await opened.goto(url, { waitUntil: "domcontentloaded", timeout: 30000, ...options });
      sandbox.page = opened;
      return opened;
    };
    const closeTab = async (tab = sandbox.page) => {
      await tab.close();
      if (sandbox.page === tab) sandbox.page = context.pages().at(-1) ?? null;
    };
    Object.assign(sandbox, {
      page,
      context,
      request: context.request,
      projectRoot: message.projectRoot,
      pwd: message.projectRoot,
      downloadsDir: message.downloadsDir,
      fs: fsPromises,
      path: pathModule,
      snapshot,
      snapshotDiff,
      display,
      handOff,
      annotatedScreenshot,
      openTab,
      closeTab,
      tabs: () => context.pages(),
      ref: (id) => (sandbox.page ?? page).locator("aria-ref=" + String(id).replace(/^@/u, "")),
      resetRepl: () => { resetRequested = true; },
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(Number(ms) || 0, 60000)))),
      console: { log: (...a) => push("log", a), info: (...a) => push("info", a), warn: (...a) => push("warn", a), error: (...a) => push("error", a) },
      setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams, TextEncoder, TextDecoder, fetch, Buffer,
    });
    const run = vm.runInContext("(async () => {\n" + message.code + "\n})()", sandbox, { filename: "browser-code.js" });
    const value = serialize(await run);
    const [shown, valueTruncated] = value === undefined ? [undefined, false] : truncate(value, message.limits.result);
    const current = sandbox.page ?? page;
    const notices = await drainNotices(3000);
    process.send({ type: "result", id: message.id, ok: true, value: shown, valueTruncated, logs, logsTruncated, url: current.url(), title: await current.title().catch(() => ""), images, ...notices, ...(handOffRequest ? { handOffRequest } : {}) });
    if (resetRequested) { sandbox = vm.createContext({}); resetRequested = false; }
  } catch (error) {
    const text = error && error.stack ? String(error.stack) : String(error);
    const notices = await drainNotices(1000).catch(() => ({}));
    process.send({ type: "result", id: message.id, ok: false, error: text.slice(0, 4000), logs, logsTruncated, url: page?.url(), title: page ? await page.title().catch(() => "") : undefined, images, ...notices, ...(handOffRequest ? { handOffRequest } : {}) });
    if (resetRequested) { sandbox = vm.createContext({}); resetRequested = false; }
  }
});
process.on("disconnect", () => process.exit(0));
`;

