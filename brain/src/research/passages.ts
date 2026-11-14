import { similarity, type Embedder } from "../memory/embedder.ts";
import type { Page } from "./page.ts";

export interface Passage {
  /** 1-based index of the page in the source list, used for citations. */
  source: number;
  text: string;
}

const MAX_PASSAGE_CHARS = 700;
const MAX_PASSAGES_PER_PAGE = 40;
/** Below this similarity a passage is about something else. */
const MIN_SCORE = 0.1;

/** Splits a page into passages of a few paragraphs each. */
export function splitPassages(text: string, maxChars = MAX_PASSAGE_CHARS): string[] {
  const passages: string[] = [];
  let current = "";
  for (const paragraph of text.split(/\n\n+/)) {
    const p = paragraph.length > maxChars ? paragraph.slice(0, maxChars) : paragraph;
    if (current && current.length + p.length + 1 > maxChars) {
      passages.push(current);
      current = "";
    }
    current = current ? `${current} ${p}` : p;
  }
  if (current) passages.push(current);
  return passages;
}

/**
 * The passages most related to the question, scored locally with the
 * embedding model so no tokens are spent reading whole pages. At most
 * `perSource` come from any one page, so a single site can't dominate.
 */
export async function selectPassages(
  question: string,
  pages: Page[],
  embedder: Embedder,
  { limit = 14, perSource = 4 } = {},
): Promise<Passage[]> {
  const target = await embedder.embed(question);
  const scored: { passage: Passage; score: number }[] = [];
  for (const [i, page] of pages.entries()) {
    for (const text of splitPassages(page.text).slice(0, MAX_PASSAGES_PER_PAGE)) {
      scored.push({ passage: { source: i + 1, text }, score: similarity(target, await embedder.embed(text)) });
    }
  }
  scored.sort((a, b) => b.score - a.score);

  const taken = new Map<number, number>();
  const picked: Passage[] = [];
  for (const { passage, score } of scored) {
    if (score < MIN_SCORE) break;
    const count = taken.get(passage.source) ?? 0;
    if (count >= perSource) continue;
    taken.set(passage.source, count + 1);
    picked.push(passage);
    if (picked.length >= limit) break;
  }
  // Grouped by source reads more coherently for the report writer.
  return picked.sort((a, b) => a.source - b.source);
}
