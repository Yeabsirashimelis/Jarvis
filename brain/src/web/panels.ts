import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { GoogleAccounts } from "../google/accounts.ts";
import { Gmail } from "../google/gmail.ts";
import type { Report } from "../research/report.ts";

/** The newest research report, as the Command Center's LAST REPORT panel shows it. */
export interface ReportSummary {
  title: string;
  verdict: string;
  sources: number;
  at: string;
  /** Path under the reports mount, for the "Open" link. */
  file: string;
}

/** Reads the newest report saved in `dir` (each report is saved as .json beside its .html). */
export async function newestReport(dir: string): Promise<ReportSummary | null> {
  const files = await readdir(dir).catch(() => [] as string[]);
  // File names start with a sortable timestamp.
  const newest = files.filter((f) => f.endsWith(".json")).sort().at(-1);
  if (!newest) return null;
  try {
    const path = join(dir, newest);
    const [report, info] = await Promise.all([readFile(path, "utf8").then((t) => JSON.parse(t) as Report), stat(path)]);
    return {
      title: report.question,
      verdict: report.verdict,
      sources: report.sources?.length ?? 0,
      at: info.mtime.toISOString(),
      file: newest.replace(/\.json$/, ".html"),
    };
  } catch {
    return null;
  }
}

/** Unread mail worth a look, across connected accounts. */
export interface MailSummary {
  unread: number;
  accounts: number;
  checkedAt: string;
}

/** Mail that check_email would list: unread, in the inbox, not promotions or social. */
export const WORTH_A_LOOK = "in:inbox is:unread newer_than:14d -category:promotions -category:social -category:forums";

/**
 * Keeps an unread count for the TODAY panel and the Mail badge. It talks to
 * Gmail directly (no model, no tokens) every few minutes and whenever the
 * connected accounts change.
 */
export function watchMail(
  google: GoogleAccounts,
  onChange: (summary: MailSummary | null) => void,
  options: { everyMs?: number; gmail?: (email: string) => Gmail } = {},
): () => void {
  const gmailFor = options.gmail ?? ((email: string) => new Gmail(() => google.token(email)));
  let running = false;
  const check = async () => {
    if (running) return;
    running = true;
    try {
      const accounts = google.status().accounts.filter((a) => a.mail && a.healthy);
      if (accounts.length === 0) return onChange(null);
      const counts = await Promise.all(accounts.map((a) => gmailFor(a.email).count(WORTH_A_LOOK).catch(() => 0)));
      onChange({ unread: counts.reduce((a, b) => a + b, 0), accounts: accounts.length, checkedAt: new Date().toISOString() });
    } finally {
      running = false;
    }
  };
  void check();
  const timer = setInterval(() => void check(), options.everyMs ?? 3 * 60_000);
  const onAccounts = () => void check();
  google.on("changed", onAccounts);
  return () => {
    clearInterval(timer);
    google.off("changed", onAccounts);
  };
}
