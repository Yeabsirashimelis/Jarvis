import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** How an action that needed the user's say-so was settled. */
export type Decision = "approved" | "declined" | "expired" | "cancelled" | "blocked";

export type ActivityStatus = "running" | "done" | "failed" | "not_done";

/** One thing Jarvis did, or tried to do, on the user's behalf. */
export interface ActivityEntry {
  id: number;
  at: string;
  /** What the user said that led to it. */
  request: string | null;
  tool: string;
  args: string;
  /** Set when the action asked for approval. */
  title: string | null;
  command: string | null;
  paths: string[];
  decision: Decision | null;
  /** Why the safety policy refused it. */
  reason: string | null;
  status: ActivityStatus;
  result: string | null;
  finishedAt: string | null;
}

interface Row {
  id: number;
  at: string;
  request: string | null;
  tool: string;
  args: string;
  title: string | null;
  command: string | null;
  paths: string;
  decision: Decision | null;
  reason: string | null;
  status: ActivityStatus;
  result: string | null;
  finished_at: string | null;
}

const MAX_RESULT = 2000;

/**
 * A permanent record of every tool Jarvis runs: what was asked, what she
 * did, whether the user approved it, and how it ended. Entries are only
 * ever added and completed, never edited after the fact or deleted.
 */
export class ActivityLog extends EventEmitter<{ changed: [entry: ActivityEntry] }> {
  private db: DatabaseSync;

  constructor(path: string) {
    super();
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS activity (
        id INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        request TEXT,
        tool TEXT NOT NULL,
        args TEXT NOT NULL,
        title TEXT,
        command TEXT,
        paths TEXT NOT NULL DEFAULT '[]',
        decision TEXT,
        reason TEXT,
        status TEXT NOT NULL,
        result TEXT,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS activity_decided ON activity (decision, id);
    `);
    // Anything still "running" was cut off when the brain last stopped.
    this.db.prepare("UPDATE activity SET status = 'failed', result = 'Interrupted: Jarvis was shut down.' WHERE status = 'running'").run();
  }

  start(tool: string, args: string, request: string | null): number {
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO activity (at, request, tool, args, status) VALUES (?, ?, ?, ?, 'running')")
      .run(new Date().toISOString(), request, tool, args);
    const id = Number(lastInsertRowid);
    this.changed(id);
    return id;
  }

  /** Records what the action asked approval for and how the user answered. */
  decided(id: number, ask: { title: string; command?: string; paths?: string[] }, decision: Decision, reason?: string): void {
    this.db
      .prepare("UPDATE activity SET title = ?, command = ?, paths = ?, decision = ?, reason = ? WHERE id = ?")
      .run(ask.title, ask.command ?? null, JSON.stringify(ask.paths ?? []), decision, reason ?? null, id);
    this.changed(id);
  }

  finish(id: number, result: string, failed: boolean): void {
    const entry = this.get(id);
    if (!entry || entry.status !== "running") return;
    const status: ActivityStatus = entry.decision && entry.decision !== "approved" ? "not_done" : failed ? "failed" : "done";
    this.db
      .prepare("UPDATE activity SET status = ?, result = ?, finished_at = ? WHERE id = ?")
      .run(status, result.slice(0, MAX_RESULT), new Date().toISOString(), id);
    this.changed(id);
  }

  get(id: number): ActivityEntry | null {
    const row = this.db.prepare("SELECT * FROM activity WHERE id = ?").get(id) as Row | undefined;
    return row ? toEntry(row) : null;
  }

  /** Newest first. `decidedOnly` keeps actions that needed approval (or were refused). */
  list(options: { limit?: number; before?: number; decidedOnly?: boolean } = {}): ActivityEntry[] {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const rows = this.db
      .prepare(
        `SELECT * FROM activity WHERE id < ? ${options.decidedOnly ? "AND decision IS NOT NULL" : ""} ORDER BY id DESC LIMIT ?`,
      )
      .all(options.before ?? Number.MAX_SAFE_INTEGER, limit) as unknown as Row[];
    return rows.map(toEntry);
  }

  close(): void {
    this.db.close();
  }

  private changed(id: number): void {
    const entry = this.get(id);
    if (entry) this.emit("changed", entry);
  }
}

function toEntry(row: Row): ActivityEntry {
  return {
    id: row.id,
    at: row.at,
    request: row.request,
    tool: row.tool,
    args: row.args,
    title: row.title,
    command: row.command,
    paths: JSON.parse(row.paths),
    decision: row.decision,
    reason: row.reason,
    status: row.status,
    result: row.result,
    finishedAt: row.finished_at,
  };
}
