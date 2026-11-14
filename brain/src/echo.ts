/**
 * Recognises Jarvis's own voice picked up by the microphone. If what was
 * heard is mostly words she has just said, it is an echo, not the user.
 */

/** Share of heard words that must come from her recent speech to count as an echo. */
const ECHO_SHARE = 0.7;

const words = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

export function isEcho(heard: string, recentSpeech: string[]): boolean {
  const heardWords = words(heard);
  if (heardWords.length < 2 || recentSpeech.length === 0) return false;
  const spoken = new Set(recentSpeech.flatMap(words));
  const matched = heardWords.filter((w) => spoken.has(w)).length;
  return matched / heardWords.length >= ECHO_SHARE;
}

/** Keeps what Jarvis said in the last `windowMs`, for echo checks. */
export class RecentSpeech {
  private lines: { text: string; at: number }[] = [];
  private windowMs: number;

  constructor(windowMs = 20_000) {
    this.windowMs = windowMs;
  }

  add(text: string, at = Date.now()): void {
    this.lines.push({ text, at });
  }

  texts(now = Date.now()): string[] {
    this.lines = this.lines.filter((l) => now - l.at <= this.windowMs);
    return this.lines.map((l) => l.text);
  }
}
