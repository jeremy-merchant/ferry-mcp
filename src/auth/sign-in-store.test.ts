import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { temporaryWorkspace, type Workspace } from "../testing/fixtures.js";
import { DamagedSignInError, hasOwnerToken, renewOwnerToken, SignInStore } from "./sign-in-store.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const SERVER = "https://ferry.example/mcp";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let workspace: Workspace;
let stateDir: string;
let file: string;
const open: SignInStore[] = [];

function store(): SignInStore {
  const opened = new SignInStore(stateDir);
  open.push(opened);
  return opened;
}

/** A store with an owner and one app. */
function ready(): SignInStore {
  renewOwnerToken(stateDir, "the owner token");
  const made = store();
  made.saveApp({ client_id: "app", redirect_uris: ["https://chat.example/"] });
  return made;
}
const approve = (made: SignInStore, app = "app") => made.approve({ owner: made.owner!, app, server: SERVER })!;

beforeEach(async () => {
  workspace = await temporaryWorkspace();
  stateDir = path.join(workspace.stateDir, "new");
  file = path.join(stateDir, "sign-in.sqlite3");
});
afterEach(async () => {
  vi.useRealTimers();
  for (const opened of open.splice(0)) opened.close();
  await workspace.remove();
});

it("knows the owner by the owner token", () => {
  expect(hasOwnerToken(stateDir)).toBe(false);
  expect(existsSync(stateDir)).toBe(false);
  expect(store().ownerWith("")).toBeUndefined();
  expect(hasOwnerToken(stateDir)).toBe(false);

  const token = renewOwnerToken(stateDir);
  expect(token.length).toBeGreaterThan(40);
  expect(hasOwnerToken(stateDir)).toBe(true);
  expect(store().ownerWith(token)).toBe(store().owner);
  expect(store().ownerWith(token + "x")).toBeUndefined();
});

it("ends everything with a new owner token, also an approval that is under way", () => {
  const made = ready();
  const before = made.owner!;
  const { access, renewal } = approve(made);
  expect(made.approvalOf(access)).toMatchObject({ owner: before, app: "app", server: SERVER });

  renewOwnerToken(stateDir);
  expect(made.approvalOf(access)).toBeUndefined();
  expect(made.renew("app", renewal)).toBeUndefined();
  expect(made.approve({ owner: before, app: "app", server: SERVER })).toBeUndefined();
  // The app itself is known as before, and can ask the owner again.
  expect(made.app("app")).toBeDefined();
});

it("keeps an app connected for as long as it is in use", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const made = ready();
  const { access, renewal } = approve(made);
  vi.advanceTimersByTime(59 * MINUTE);
  expect(made.approvalOf(access)).toBeDefined();
  vi.advanceTimersByTime(MINUTE);
  expect(made.approvalOf(access)).toBeUndefined();

  for (let month = 0; month < 6; month += 1) {
    vi.advanceTimersByTime(30 * DAY);
    const renewed = made.renew("app", renewal)!;
    expect(renewed.renewal).toBe(renewal);
    expect(made.approvalOf(renewed.access)).toBeDefined();
  }
  vi.advanceTimersByTime(90 * DAY);
  expect(made.renew("app", renewal)).toBeUndefined();
});

it("answers a repeated renewal without breaking the first one", () => {
  const made = ready();
  const { renewal } = approve(made);
  const [first, second] = [made.renew("app", renewal)!, store().renew("app", renewal)!];
  expect(first.access).not.toBe(second.access);
  expect(made.approvalOf(first.access)).toBeDefined();
  expect(made.approvalOf(second.access)).toBeDefined();
});

it("lets an app use and end only what is its own", () => {
  const made = ready();
  made.saveApp({ client_id: "other", redirect_uris: ["https://chat.example/"] });
  const [mine, other] = [approve(made), approve(made, "other")];
  expect(made.renew("other", mine.renewal)).toBeUndefined();
  for (const token of [mine.access, mine.renewal]) made.end("other", token);
  expect(made.approvalOf(mine.access)).toBeDefined();

  made.end("app", mine.access);
  expect(made.approvalOf(mine.access)).toBeUndefined();
  const again = made.renew("app", mine.renewal)!;
  made.end("app", mine.renewal);
  expect(made.approvalOf(again.access)).toBeUndefined();
  expect(made.renew("app", mine.renewal)).toBeUndefined();
  expect(made.approvalOf(other.access)).toBeDefined();
});

it("does not collect apps that nobody approved", () => {
  const made = ready();
  approve(made);
  made.atOnce(() => { for (let i = 0; i < 1_005; i += 1) made.saveApp({ client_id: "app-" + i, redirect_uris: [] }); });
  expect(made.app("app-4")).toBeUndefined();
  expect(made.app("app-5")).toBeDefined();
  expect(made.app("app")).toBeDefined();
});

it("writes no token down, and lets nobody else read the file", () => {
  const made = ready();
  const { access, renewal } = approve(made);
  const written = readdirSync(stateDir).map((name) => readFileSync(path.join(stateDir, name), "latin1")).join("");
  for (const token of ["the owner token", access, renewal]) expect(written).not.toContain(token);
  if (process.platform === "win32") return;
  expect(statSync(stateDir).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

it("lets nobody in with a damaged file, and keeps that file when it starts anew", () => {
  ready();
  for (const opened of open.splice(0)) opened.close();
  truncateSync(file, statSync(file).size / 2);
  expect(() => store()).toThrow(DamagedSignInError);
  writeFileSync(file, "not a database, but long enough to look like something else was here before".repeat(20));
  expect(() => hasOwnerToken(stateDir)).toThrow(DamagedSignInError);
  expect(readFileSync(file, "utf8")).toContain("not a database");

  renewOwnerToken(stateDir, "the next token");
  expect(store().ownerWith("the next token")).toBeDefined();
  expect(readFileSync(file + ".damaged", "utf8")).toContain("not a database");
});

it("leaves the data of a newer Ferry alone", () => {
  ready();
  const db = new DatabaseSync(file);
  db.exec("PRAGMA user_version = 2");
  db.close();
  expect(() => store()).toThrow("newer version");
  expect(() => renewOwnerToken(stateDir)).toThrow("newer version");
});

it("lets nobody write between the parts of one step", () => {
  const made = ready();
  const other = new DatabaseSync(file);
  made.atOnce(() => expect(() => other.exec("DELETE FROM owner")).toThrow("locked"));
  other.exec("DELETE FROM owner");
  other.close();
  expect(made.owner).toBeUndefined();
});

it("can be used by several processes, from the first moment", async () => {
  const code = `
    import { SignInStore } from "./src/auth/sign-in-store.ts";
    const store = new SignInStore(process.argv[1]);
    for (let i = 0; i < 20; i += 1) store.atOnce(() => store.saveApp({ client_id: process.argv[2] + i, redirect_uris: [] }));
    store.close();`;
  const names = ["a", "b", "c", "d"];
  await Promise.all(names.map((name) => new Promise<void>((done, failed) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code, stateDir, name], { stdio: ["ignore", "ignore", "pipe"] });
    let problem = "";
    child.stderr.on("data", (part) => { problem += part; });
    child.on("exit", (status) => { if (status === 0) done(); else failed(new Error(problem)); });
  })));
  for (const name of names) for (let i = 0; i < 20; i += 1) expect(store().app(name + i), name + i).toBeDefined();
}, 60_000);
