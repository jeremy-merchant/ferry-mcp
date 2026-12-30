import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { OAuthClientInformationFull as App } from "@modelcontextprotocol/sdk/shared/auth.js";

/**
 * Who may use this Ferry, in one small database.
 *
 * The owner approves an app with the owner token. The app then holds a renewal token, and gets access tokens for it that
 * last an hour. Each hangs on the one before: a new owner token ends every approval, and the end of an approval ends its
 * access tokens. Of all these tokens only the SHA-256 is written down.
 *
 * A renewal token stays the same when it is used. Chat apps repeat a request whose answer got lost, and with a token
 * that changes every time, such a repetition would disconnect them.
 */
const TABLES = `
  CREATE TABLE owner (id TEXT PRIMARY KEY, token BLOB NOT NULL) STRICT;
  CREATE TABLE app (id TEXT PRIMARY KEY, registration TEXT NOT NULL) STRICT;
  CREATE TABLE approval (
    id INTEGER PRIMARY KEY,
    owner TEXT NOT NULL REFERENCES owner ON DELETE CASCADE,
    app TEXT NOT NULL REFERENCES app ON DELETE CASCADE,
    server TEXT NOT NULL,
    renewal BLOB NOT NULL UNIQUE,
    ends INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE access (
    token BLOB PRIMARY KEY,
    approval INTEGER NOT NULL REFERENCES approval ON DELETE CASCADE,
    ends INTEGER NOT NULL
  ) STRICT;
  PRAGMA user_version = 1;
`;

const FILE = "sign-in.sqlite3";
export const ACCESS_SECONDS = 60 * 60;
/** Counted from the last renewal, so an app that is in use stays connected. */
const APPROVAL_SECONDS = 90 * 24 * 60 * 60;
/** Anyone who knows the address can register an app. Of those that nobody approved only the latest are kept. */
const UNAPPROVED_APPS = 1_000;

// Loaded this way because bundlers and test runners do not know the module yet.
const sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const sha256 = (token: string): Buffer => createHash("sha256").update(token).digest();
const seconds = (): number => Math.floor(Date.now() / 1_000);
export const newToken = (): string => randomBytes(32).toString("base64url");

export interface Approval {
  owner: string;
  app: string;
  /** The address of Ferry that the app asked for. Its tokens are good for no other. */
  server: string;
}

export interface IssuedTokens {
  access: string;
  renewal: string;
}

export class DamagedSignInError extends Error {
  constructor(file: string) {
    super(`The sign-in data is damaged: ${file}. Make a new owner token with "ferry owner-token --new", and approve your apps again.`);
    this.name = "DamagedSignInError";
  }
}

export class SignInStore {
  private readonly db: DatabaseSync;

  constructor(stateDir: string) {
    const file = path.join(stateDir, FILE);
    mkdirSync(stateDir, { recursive: true });
    chmodSync(stateDir, 0o700);
    // SQLite would make a file that others can read.
    closeSync(openSync(file, "a", 0o600));
    this.db = new sqlite.DatabaseSync(file);
    try {
      this.db.exec("PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON;");
      this.atOnce(() => {
        const made = this.row("PRAGMA user_version")?.user_version;
        if (made === 0) this.db.exec(TABLES);
        else if (made !== 1) throw new Error("The sign-in data was made by a newer version of Ferry: " + file);
      });
      if (this.row("PRAGMA quick_check")?.quick_check !== "ok") throw new DamagedSignInError(file);
    } catch (error) {
      this.db.close();
      throw isDamage(error) ? new DamagedSignInError(file) : error;
    }
  }

  close(): void {
    this.db.close();
  }

  /** Does everything in the step or nothing, and lets no other process in between. */
  atOnce<T>(step: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = step();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Changes with the owner token. */
  get owner(): string | undefined {
    return this.row("SELECT id FROM owner")?.id as string | undefined;
  }

  setOwnerToken(token: string): void {
    this.atOnce(() => {
      this.run("DELETE FROM owner");
      this.run("INSERT INTO owner VALUES (?, ?)", randomUUID(), sha256(token));
    });
  }

  /** The owner, if this is the owner token. */
  ownerWith(token: string): string | undefined {
    const owner = this.row("SELECT id, token FROM owner");
    return owner && timingSafeEqual(owner.token as Uint8Array, sha256(token)) ? owner.id as string : undefined;
  }

  app(id: string): App | undefined {
    const found = this.row("SELECT registration FROM app WHERE id = ?", id);
    return found && JSON.parse(found.registration as string) as App;
  }

  saveApp(app: App): void {
    this.run("INSERT INTO app VALUES (?, ?) ON CONFLICT DO UPDATE SET registration = excluded.registration", app.client_id, JSON.stringify(app));
    this.run(
      "DELETE FROM app WHERE id NOT IN (SELECT app FROM approval) AND rowid NOT IN (SELECT rowid FROM app ORDER BY rowid DESC LIMIT ?)",
      UNAPPROVED_APPS,
    );
  }

  /** Nothing, if there is a new owner token by now. */
  approve({ owner, app, server }: Approval): IssuedTokens | undefined {
    return this.atOnce(() => {
      if (owner !== this.owner) return undefined;
      const renewal = newToken();
      const added = this.row(
        "INSERT INTO approval (owner, app, server, renewal, ends) VALUES (?, ?, ?, ?, ?) RETURNING id",
        owner, app, server, sha256(renewal), seconds() + APPROVAL_SECONDS,
      );
      return this.issue(added!.id as number, renewal);
    });
  }

  /** Nothing, if this app has no such approval any more. */
  renew(app: string, renewal: string): IssuedTokens | undefined {
    return this.atOnce(() => {
      const renewed = this.row(
        "UPDATE approval SET ends = ? WHERE renewal = ? AND app = ? AND ends > ? RETURNING id",
        seconds() + APPROVAL_SECONDS, sha256(renewal), app, seconds(),
      );
      return renewed && this.issue(renewed.id as number, renewal);
    });
  }

  private issue(approval: number, renewal: string): IssuedTokens {
    for (const table of ["access", "approval"]) this.run(`DELETE FROM ${table} WHERE ends <= ?`, seconds());
    const access = newToken();
    this.run("INSERT INTO access VALUES (?, ?, ?)", sha256(access), approval, seconds() + ACCESS_SECONDS);
    return { access, renewal };
  }

  /** The approval behind an access token, and the second at which the token ends. */
  approvalOf(access: string): Approval & { ends: number } | undefined {
    return this.row(
      "SELECT owner, app, server, access.ends FROM access JOIN approval ON approval.id = access.approval WHERE access.token = ? AND access.ends > ?",
      sha256(access), seconds(),
    ) as unknown as Approval & { ends: number } | undefined;
  }

  /** Ends one token of this app. Without its renewal token an approval is over. */
  end(app: string, token: string): void {
    this.run("DELETE FROM approval WHERE app = ? AND renewal = ?", app, sha256(token));
    this.run("DELETE FROM access WHERE token = ? AND approval IN (SELECT id FROM approval WHERE app = ?)", sha256(token), app);
  }

  private row(sql: string, ...values: SQLInputValue[]): Record<string, unknown> | undefined {
    return this.db.prepare(sql).get(...values);
  }

  private run(sql: string, ...values: SQLInputValue[]): void {
    this.db.prepare(sql).run(...values);
  }
}

/** SQLITE_CORRUPT and SQLITE_NOTADB. */
function isDamage(error: unknown): boolean {
  return [11, 26].includes(Number((error as { errcode?: unknown } | null)?.errcode) & 0xff);
}

/** Only looks: it makes no folder on a computer where Ferry was never set up. */
export function hasOwnerToken(stateDir: string): boolean {
  if (!existsSync(path.join(stateDir, FILE))) return false;
  const store = new SignInStore(stateDir);
  try {
    return store.owner !== undefined;
  } finally {
    store.close();
  }
}

/** Sets a new owner token and returns it. Every app has to be approved again. */
export function renewOwnerToken(stateDir: string, token = newToken()): string {
  const store = openOrReplace(stateDir);
  try {
    store.setOwnerToken(token);
    return token;
  } finally {
    store.close();
  }
}

/** A damaged database lets nobody in, so nothing is lost with it. It stays beside the new one, for whoever wants to look. */
function openOrReplace(stateDir: string): SignInStore {
  try {
    return new SignInStore(stateDir);
  } catch (error) {
    if (!(error instanceof DamagedSignInError)) throw error;
    // SQLite would apply a journal that is left behind to the new file.
    for (const file of [FILE, FILE + "-journal"].map((name) => path.join(stateDir, name))) {
      if (existsSync(file)) renameSync(file, file + ".damaged");
    }
    return new SignInStore(stateDir);
  }
}
