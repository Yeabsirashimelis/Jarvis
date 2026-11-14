const ABBREVIATIONS = new Set(["mr", "mrs", "ms", "dr", "st", "vs", "etc", "e.g", "i.e", "approx", "no"]);

/**
 * Splits a streamed reply into sentences so speech can start before the
 * model finishes. Feed text deltas with push(); call flush() at the end.
 */
export class SentenceChunker {
  private buffer = "";

  push(delta: string): string[] {
    this.buffer += delta;
    const sentences: string[] = [];

    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer[i];
      if (ch !== "." && ch !== "!" && ch !== "?" && ch !== "\n") continue;

      // Need to see the next character to know the sentence really ended.
      const next = this.buffer[i + 1];
      if (next === undefined) break;
      if (ch !== "\n" && !/\s/.test(next)) continue;
      if (ch === "." && this.isAbbreviation(start, i)) continue;

      const sentence = this.buffer.slice(start, i + 1).trim();
      if (sentence) sentences.push(sentence);
      start = i + 1;
    }

    this.buffer = this.buffer.slice(start);
    return sentences;
  }

  flush(): string | null {
    const rest = this.buffer.trim();
    this.buffer = "";
    return rest || null;
  }

  private isAbbreviation(start: number, dot: number): boolean {
    const word = this.buffer.slice(start, dot).split(/\s+/).pop() ?? "";
    return ABBREVIATIONS.has(word.toLowerCase()) || /^[A-Z]$/.test(word);
  }
}
