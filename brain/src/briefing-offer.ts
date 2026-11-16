import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dayString } from "./google/calendar.ts";

/** Hours (local) in which offering a rundown of the day makes sense. */
const FROM_HOUR = 5;
const UNTIL_HOUR = 18;

/**
 * Remembers whether the user has had (or been offered) today's briefing, so
 * Jarvis offers it once, after the first conversation of the day. Kept on disk
 * so a restart doesn't ask again.
 */
export class BriefingOffer {
  private file: string;
  private lastDay: string;
  private now: () => Date;

  constructor(dataDir: string, now: () => Date = () => new Date()) {
    this.file = join(dataDir, "briefing.json");
    this.now = now;
    try {
      this.lastDay = String(JSON.parse(readFileSync(this.file, "utf8")).lastDay ?? "");
    } catch {
      this.lastDay = "";
    }
  }

  /** True if today's briefing hasn't been given or offered yet, and it's a sensible hour. */
  due(): boolean {
    const now = this.now();
    const hour = now.getHours();
    return hour >= FROM_HOUR && hour < UNTIL_HOUR && this.lastDay !== dayString(now);
  }

  /** The briefing was given or offered today. */
  done(): void {
    this.lastDay = dayString(this.now());
    try {
      writeFileSync(this.file, JSON.stringify({ lastDay: this.lastDay }));
    } catch {
      // Worst case it's offered again after a restart.
    }
  }
}

export function offerText(userTitle: string, now = new Date()): string {
  const hour = now.getHours();
  const greeting = hour < 12 ? "By the way" : "Before I forget";
  return `${greeting}, ${userTitle}, would you like a quick rundown of your day?`;
}
