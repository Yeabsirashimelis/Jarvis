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
      if (ch !== "\n" && !/\s/.test(next) && !missingSpace(this.buffer, i)) continue;
      if (ch === ".") {
        // A lowercase word after the dot means it was an abbreviation such as
        // "p.m." or "etc.", not the end of a sentence.
        const following = this.buffer.slice(i + 1).match(/\S/)?.[0];
        if (following === undefined) break;
        if (/\p{Ll}/u.test(following)) continue;
        if (this.isAbbreviation(start, i)) continue;
      }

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
    // Single initials ("J.") and dotted ones ("U.S.", "U.K.").
    return ABBREVIATIONS.has(word.toLowerCase()) || /^([A-Z]\.)*[A-Z]$/.test(word);
  }
}

/**
 * Models sometimes drop the space between sentences ("no rain.Shall I").
 * A lowercase letter, then the punctuation, then a capital is treated as a
 * boundary; "Node.js" and "U.S." are left alone.
 */
function missingSpace(text: string, i: number): boolean {
  return /\p{Ll}/u.test(text[i - 1] ?? "") && /\p{Lu}/u.test(text[i + 1] ?? "");
}
