import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoogleAccounts } from "../google/accounts.ts";
import type { Gmail } from "../google/gmail.ts";
import type { Calendar, CalendarEvent } from "../google/calendar.ts";
import { reminderText } from "../tools/calendar.ts";
import { newestReport, watchCalendar, watchMail, WORTH_A_LOOK, type AgendaSummary, type MailSummary } from "./panels.ts";

test("finds the newest saved research report", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-reports-"));
  try {
    assert.equal(await newestReport(dir), null);
    const report = (question: string, sources: number) => JSON.stringify({ question, verdict: `${question}: yes.`, markdown: "", sources: Array(sources).fill({}) });
    writeFileSync(join(dir, "2026-11-10-0900 acme.json"), report("Is Acme legit?", 3));
    writeFileSync(join(dir, "2026-11-14-2215 widgets.json"), report("Are widgets back?", 7));
    writeFileSync(join(dir, "notes.txt"), "ignored");
    const newest = await newestReport(dir);
    assert.equal(newest?.title, "Are widgets back?");
    assert.equal(newest?.verdict, "Are widgets back?: yes.");
    assert.equal(newest?.sources, 7);
    assert.equal(newest?.file, "2026-11-14-2215 widgets.html");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("counts unread mail worth a look across healthy accounts, and recounts when accounts change", async () => {
  const google = Object.assign(new EventEmitter(), {
    accounts: [
      { email: "a@gmail.com", mail: true, healthy: true },
      { email: "b@gmail.com", mail: true, healthy: true },
      { email: "old@gmail.com", mail: true, healthy: false },
    ],
    status() {
      return { accounts: this.accounts };
    },
  });
  const queries: string[] = [];
  const counts: Record<string, number> = { "a@gmail.com": 3, "b@gmail.com": 2, "old@gmail.com": 99 };
  const gmail = (email: string) => ({ count: async (q: string) => (queries.push(q), counts[email]) }) as unknown as Gmail;
  const seen: (MailSummary | null)[] = [];
  const stop = watchMail(google as unknown as GoogleAccounts, (m) => seen.push(m), { gmail, everyMs: 60_000 });
  try {
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(seen.at(-1)?.unread, 5);
    assert.equal(seen.at(-1)?.accounts, 2);
    assert.ok(queries.every((q) => q === WORTH_A_LOOK));

    google.accounts = [];
    google.emit("changed");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(seen.at(-1), null);
  } finally {
    stop();
  }
});

test("shows today's events and reminds once, shortly before each timed, busy one", async () => {
  const google = Object.assign(new EventEmitter(), {
    status: () => ({ accounts: [{ email: "a@gmail.com", label: "personal", calendar: true, healthy: true }] }),
  });
  let clock = new Date(2026, 10, 20, 8, 45).getTime();
  const at = (h: number, m = 0) => new Date(2026, 10, 20, h, m);
  const event = (id: string, title: string, start: Date, end: Date, extra: Partial<CalendarEvent> = {}): CalendarEvent => ({
    id, calendarId: "primary", calendarName: "a@gmail.com", title, start, end, allDay: false, location: "", busy: true, link: "", ...extra,
  });
  const events = [
    event("1", "Standup", at(9), at(9, 15), { location: "Zoom" }),
    event("2", "Holiday", at(0), new Date(2026, 10, 21), { allDay: true }),
    event("3", "Focus time", at(9, 5), at(10), { busy: false }),
    event("4", "Dentist", at(14), at(15)),
  ];
  const calendar = () => ({ calendars: async () => [{ id: "primary", name: "a", primary: true, canWrite: true }], events: async () => events }) as unknown as Calendar;
  const seen: (AgendaSummary | null)[] = [];
  const reminders: string[] = [];
  let free = false;
  const watch = watchCalendar(
    google as unknown as GoogleAccounts,
    (a) => seen.push(a),
    (e, minutes) => (free ? (reminders.push(reminderText(e, minutes, "sir")), true) : false),
    { calendar, now: () => new Date(clock), tickMs: 10, everyMs: 60_000 },
  );
  try {
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(seen.at(-1)?.events.map((e) => e.title), ["Holiday", "Standup", "Focus time", "Dentist"]);
    assert.equal(reminders.length, 0, "15 minutes out is too early");

    clock = at(8, 52).getTime();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(reminders.length, 0, "busy Jarvis waits");
    free = true;
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(reminders, ["A reminder, sir: Standup starts in 8 minutes, at Zoom."]);

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(reminders.length, 1, "only once");
    clock = at(13, 59, ).getTime() + 30_000;
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(reminders.at(-1), "A reminder, sir: Dentist starts in a minute.");
  } finally {
    watch.stop();
  }
});
