import { DomainError, ErrorCode } from "../types.js";
import { StateDatabase, type AuditEvent } from "./sqlite.js";

const KEPT_MS = 30 * 24 * 60 * 60_000;

/** The audit log: what Ferry did, and for whom. It stays on this computer for 30 days, and "ferry log" shows it. */
export class Ledger {
  private database?: StateDatabase;

  constructor(private readonly stateDir: string) {}

  async append(event: { type: string; [field: string]: unknown }): Promise<void> {
    if (typeof event?.type !== "string" || event.type === "") throw new DomainError(ErrorCode.INVALID_INPUT, "An audit event needs a type");
    this.open().appendAudit(event);
  }

  /** The latest events, oldest first. */
  latest(limit: number): AuditEvent[] {
    return this.open().listAudit(limit);
  }

  close(): void {
    this.database?.close();
    this.database = undefined;
  }

  private open(): StateDatabase {
    if (!this.database) {
      this.database = new StateDatabase(this.stateDir);
      this.database.deleteAuditBefore(Date.now() - KEPT_MS);
    }
    return this.database;
  }
}
