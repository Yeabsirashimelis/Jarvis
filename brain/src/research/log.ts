import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Report } from "./report.ts";

/**
 * Recent research reports, so follow-ups like "make a document about that"
 * can use them. Reports are also saved as JSON beside their HTML page, so the
 * most recent one is still available after a restart.
 */
export class ResearchLog {
  private reports: Report[] = [];
  private limit: number;
  private dir: string | null;

  constructor(dir: string | null = null, limit = 5) {
    this.dir = dir;
    this.limit = limit;
  }

  add(report: Report): void {
    this.reports.push(report);
    if (this.reports.length > this.limit) this.reports.shift();
  }

  async latest(): Promise<Report | undefined> {
    return this.reports.at(-1) ?? (await this.loadNewest());
  }

  private async loadNewest(): Promise<Report | undefined> {
    if (!this.dir) return undefined;
    const files = await readdir(this.dir).catch(() => [] as string[]);
    // File names start with a sortable timestamp.
    const newest = files.filter((f) => f.endsWith(".json")).sort().at(-1);
    if (!newest) return undefined;
    try {
      const report = JSON.parse(await readFile(join(this.dir, newest), "utf8")) as Report;
      this.add(report);
      return report;
    } catch {
      return undefined;
    }
  }
}
