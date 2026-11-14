import { similarity, type Embedder } from "./embedder.ts";
import type { Memory, MemoryStore, NewMemory } from "./store.ts";

export type { Memory, MemoryKind, NewMemory } from "./store.ts";

/** Below this, a memory is unlikely to be about the same thing. */
const MIN_SIMILARITY = 0.15;

/** The memory store plus meaning-based search over it. */
export class MemoryService {
  readonly store: MemoryStore;
  private embedder: Embedder;

  constructor(store: MemoryStore, embedder: Embedder) {
    this.store = store;
    this.embedder = embedder;
  }

  async remember(memory: NewMemory): Promise<number> {
    const id = this.store.add(memory);
    this.store.setEmbedding(id, await this.embedder.embed(memory.content));
    return id;
  }

  /** Active memories most related to `query`, best first. */
  async search(query: string, limit = 6): Promise<Memory[]> {
    const rows = this.store.embedded();
    if (rows.length === 0) return [];

    const target = await this.embedder.embed(query);
    const scored: { memory: Memory; score: number }[] = [];
    for (const row of rows) {
      let vector = row.vector;
      if (!vector) {
        // Written before embeddings existed or while the model was unavailable.
        vector = await this.embedder.embed(row.memory.content);
        this.store.setEmbedding(row.memory.id, vector);
      }
      const score = similarity(target, vector);
      if (score >= MIN_SIMILARITY) scored.push({ memory: row.memory, score });
    }
    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => s.memory);
  }

  preferences(): Memory[] {
    return this.store.active().filter((m) => m.kind === "preference");
  }
}

/** One line per memory, as the model sees them. */
export function describe(memory: Memory): string {
  const label = memory.key ? `${memory.kind} ${memory.key}` : memory.kind;
  return `#${memory.id} [${label}, ${memory.createdAt.slice(0, 10)}] ${memory.content}`;
}
