import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { GoogleAccounts } from "../google/accounts.ts";
import { Calendar } from "../google/calendar.ts";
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

/** One of today's events, as the TODAY panel shows it. */
export interface AgendaItem {
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  account: string;
}

export interface AgendaSummary {
  /** All of today's events, in order; the panel dims the ones that are over. */
  events: AgendaItem[];
  checkedAt: string;
}

export interface CalendarWatchOptions {
  everyMs?: number;
  tickMs?: number;
  /** How long before an event to remind the user. */
  leadMinutes?: number;
  calendar?: (email: string) => Calendar;
  now?: () => Date;
}

/**
 * Keeps today's events for the TODAY panel, read straight from Google Calendar
 * (no model) every few minutes, and calls `remind` shortly before each timed
 * event. `remind` returns false when Jarvis can't speak right now; it is then
 * tried again on the next tick until the event starts.
 */
export function watchCalendar(
  google: GoogleAccounts,
  onChange: (agenda: AgendaSummary | null) => void,
  remind: (event: AgendaItem, minutes: number) => boolean,
  options: CalendarWatchOptions = {},
): { stop: () => void; refresh: () => void } {
  const calendarFor = options.calendar ?? ((email: string) => new Calendar(() => google.token(email)));
  const now = options.now ?? (() => new Date());
  const leadMs = (options.leadMinutes ?? 10) * 60_000;
  let events: (AgendaItem & { key: string; busy: boolean })[] = [];
  const reminded = new Set<string>();
  let running = false;
  let again = false;

  const check = async () => {
    if (running) return void (again = true);
    running = true;
    try {
      const accounts = google.status().accounts.filter((a) => a.calendar && a.healthy);
      if (accounts.length === 0) {
        events = [];
        return onChange(null);
      }
      const today = now();
      const from = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      const to = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1);
      const found = await Promise.all(
        accounts.map(async (a) => {
          const cal = calendarFor(a.email);
          const calendars = await cal.calendars();
          const lists = await Promise.all(calendars.map((c) => cal.events(c, from, to)));
          return lists.flat().map((e) => ({
            key: `${a.email}/${e.id}@${e.start.toISOString()}`,
            title: e.title,
            start: e.start.toISOString(),
            end: e.end.toISOString(),
            allDay: e.allDay,
            location: e.location,
            account: a.label,
            busy: e.busy,
          }));
        }),
      );
      events = found.flat().sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
      onChange({ events: events.map(({ key, busy, ...item }) => item), checkedAt: new Date().toISOString() });
      tick();
    } catch (err) {
      // Keep the last list; the next check may well work.
      console.warn(`[calendar] couldn't read today's events: ${(err as Error).message}`);
    } finally {
      running = false;
      if (again) {
        again = false;
        void check();
      }
    }
  };

  const tick = () => {
    const at = now().getTime();
    for (const e of events) {
      const left = Date.parse(e.start) - at;
      if (e.allDay || !e.busy || reminded.has(e.key) || left <= 0 || left > leadMs) continue;
      if (remind(e, Math.max(1, Math.round(left / 60_000)))) reminded.add(e.key);
    }
  };

  void check();
  const refresher = setInterval(() => void check(), options.everyMs ?? 5 * 60_000);
  const ticker = setInterval(tick, options.tickMs ?? 30_000);
  const onAccounts = () => void check();
  google.on("changed", onAccounts);
  return {
    refresh: () => void check(),
    stop: () => {
      clearInterval(refresher);
      clearInterval(ticker);
      google.off("changed", onAccounts);
    },
  };
}
