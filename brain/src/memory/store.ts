import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type MemoryKind = "fact" | "preference" | "person" | "event";

export interface Memory {
  id: number;
  kind: MemoryKind;
  /** Preferences carry a stable key such as "music.platform". */
  key: string | null;
  content: string;
  createdAt: string;
}

export interface NewMemory {
  kind: MemoryKind;
  content: string;
  key?: string;
  /** Id of an older memory this one corrects or updates. */
  replaces?: number;
}

export interface ArchivedMessage {
  role: "user" | "assistant";
  content: string;
  at: string;
}

interface MemoryRow {
  id: number;
  kind: MemoryKind;
  key: string | null;
  content: string;
  created_at: string;
}

/**
 * Long-term memory, kept in one SQLite file. Nothing is ever hard-deleted by
 * an update: a corrected memory is marked superseded and stays as history.
 * "Forget" is the only way a memory stops being used.
 */
export class MemoryStore {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL,
        key TEXT,
        content TEXT NOT NULL,
        embedding BLOB,
        created_at TEXT NOT NULL,
        superseded_by INTEGER,
        forgotten_at TEXT
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL
      );
    `);
  }

  add(memory: NewMemory): number {
    const now = new Date().toISOString();
    const key = memory.key?.trim().toLowerCase() || null;
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO memories (kind, key, content, created_at) VALUES (?, ?, ?, ?)")
      .run(memory.kind, key, memory.content.trim(), now);
    const id = Number(lastInsertRowid);

    const supersede = this.db.prepare(
      "UPDATE memories SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL AND forgotten_at IS NULL",
    );
    if (memory.replaces !== undefined && memory.replaces !== id) supersede.run(id, memory.replaces);
    if (key) {
      const older = this.db
        .prepare("SELECT id FROM memories WHERE key = ? AND id != ? AND superseded_by IS NULL")
        .all(key, id) as { id: number }[];
      for (const row of older) supersede.run(id, row.id);
    }
    return id;
  }

  /** Memories currently in use, oldest first. */
  active(): Memory[] {
    const rows = this.db
      .prepare(
        "SELECT id, kind, key, content, created_at FROM memories WHERE superseded_by IS NULL AND forgotten_at IS NULL ORDER BY id",
      )
      .all() as unknown as MemoryRow[];
    return rows.map(toMemory);
  }

  get(id: number): Memory | undefined {
    const row = this.db
      .prepare("SELECT id, kind, key, content, created_at FROM memories WHERE id = ?")
      .get(id) as unknown as MemoryRow | undefined;
    return row ? toMemory(row) : undefined;
  }

  /** Returns false if there was no active memory with that id. */
  forget(id: number): boolean {
    const { changes } = this.db
      .prepare("UPDATE memories SET forgotten_at = ? WHERE id = ? AND forgotten_at IS NULL AND superseded_by IS NULL")
      .run(new Date().toISOString(), id);
    return Number(changes) > 0;
  }

  /** The current value of a preference, if one is set. */
  preference(key: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT content FROM memories WHERE key = ? AND superseded_by IS NULL AND forgotten_at IS NULL ORDER BY id DESC LIMIT 1",
      )
      .get(key.toLowerCase()) as { content: string } | undefined;
    return row?.content;
  }

  setEmbedding(id: number, vector: Float32Array): void {
    this.db.prepare("UPDATE memories SET embedding = ? WHERE id = ?").run(new Uint8Array(vector.buffer.slice(0)), id);
  }

  /** Active memories with their embeddings, for similarity search. */
  embedded(): { memory: Memory; vector: Float32Array | null }[] {
    const rows = this.db
      .prepare(
        "SELECT id, kind, key, content, created_at, embedding FROM memories WHERE superseded_by IS NULL AND forgotten_at IS NULL ORDER BY id",
      )
      .all() as unknown as (MemoryRow & { embedding: Uint8Array | null })[];
    return rows.map((row) => ({
      memory: toMemory(row),
      vector: row.embedding ? new Float32Array(new Uint8Array(row.embedding).buffer) : null,
    }));
  }

  archive(role: "user" | "assistant", content: string): void {
    this.db.prepare("INSERT INTO messages (at, role, content) VALUES (?, ?, ?)").run(new Date().toISOString(), role, content);
  }

  /** The last `limit` archived messages, oldest first. */
  recentMessages(limit: number): ArchivedMessage[] {
    const rows = this.db
      .prepare("SELECT at, role, content FROM messages ORDER BY id DESC LIMIT ?")
      .all(limit) as unknown as ArchivedMessage[];
    return rows.reverse().map((r) => ({ role: r.role, content: r.content, at: r.at }));
  }

  close(): void {
    this.db.close();
  }
}

function toMemory(row: MemoryRow): Memory {
  return { id: row.id, kind: row.kind, key: row.key, content: row.content, createdAt: row.created_at };
}
