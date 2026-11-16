import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DECLINED, type ApprovalAsk } from "../approvals.ts";
import { calendarTools } from "../tools/calendar.ts";
import type { ToolContext } from "../tools/registry.ts";
import { GoogleAccounts } from "./accounts.ts";
import { Calendar, dayString, freeSlots, parseLocal, type CalendarEvent } from "./calendar.ts";

const at = (h: number, m = 0, day = 20) => new Date(2026, 10, day, h, m);
const ev = (title: string, start: Date, end: Date, extra: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id: title, calendarId: "primary", calendarName: "me", title, start, end, allDay: false, location: "", busy: true, link: "", ...extra,
});

test("reads the times the model writes", () => {
  assert.equal(parseLocal("2026-11-20T14:00")?.getTime(), at(14).getTime());
  assert.equal(parseLocal("2026-11-20")?.getTime(), at(0).getTime());
  assert.equal(parseLocal("2026-11-20T14:00:00Z")?.toISOString(), "2026-11-20T14:00:00.000Z");
  assert.equal(parseLocal("Friday at 3"), null);
  assert.equal(dayString(at(9)), "2026-11-20");
});

test("free time skips busy events, merges overlaps and ignores free or all-day ones", () => {
  const gaps = freeSlots(
    [
      ev("a", at(9), at(10)),
      ev("b", at(9, 30), at(11)),
      ev("c", at(13), at(13, 20)),
      ev("tentative", at(15), at(16), { busy: false }),
      ev("holiday", at(0), at(0, 0, 21), { allDay: true }),
    ],
    at(8),
    at(18),
  );
  assert.deepEqual(gaps.map((g) => [g.start.getHours() * 60 + g.start.getMinutes(), g.end.getHours() * 60 + g.end.getMinutes()]), [
    [480, 540],
    [660, 780],
    [800, 1080],
  ]);
});

// --- The tools, against a fake Calendar ------------------------------------------

async function fakeCalendar() {
  const events = new Map<string, Record<string, any>>([
    ["x1", { id: "x1", summary: "Standup", start: { dateTime: at(9).toISOString() }, end: { dateTime: at(9, 30).toISOString() } }],
    ["x2", { id: "x2", summary: "Dentist", location: "Bole", start: { dateTime: at(14).toISOString() }, end: { dateTime: at(15).toISOString() } }],
    ["x3", { id: "x3", status: "cancelled", summary: "Old", start: { dateTime: at(11).toISOString() }, end: { dateTime: at(12).toISOString() } }],
  ]);
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    let text = "";
    for await (const c of req) text += c;
    calls.push(`${req.method} ${url.pathname}`);
    const json = (status: number, v?: unknown) => (v === undefined ? res.writeHead(status).end() : res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(v)));
    if (url.pathname.endsWith("/calendarList")) {
      return json(200, { items: [{ id: "me@gmail.com", summary: "me@gmail.com", primary: true, accessRole: "owner" }, { id: "hidden", summary: "Hidden", selected: false }] });
    }
    const one = url.pathname.match(/\/events\/(\w+)$/);
    if (one && req.method === "DELETE") return events.delete(one[1]), json(204);
    if (one && req.method === "PATCH") return events.set(one[1], { ...events.get(one[1]), ...JSON.parse(text) }), json(200, {});
    if (url.pathname.endsWith("/events") && req.method === "POST") {
      const id = `n${events.size}`;
      events.set(id, { id, ...JSON.parse(text) });
      return json(200, { id });
    }
    if (url.pathname.endsWith("/events")) {
      const from = new Date(url.searchParams.get("timeMin")!);
      const to = new Date(url.searchParams.get("timeMax")!);
      const items = [...events.values()].filter((e) => new Date(e.start.dateTime ?? e.start.date) < to && new Date(e.end.dateTime ?? e.end.date) > from);
      return json(200, { items });
    }
    json(404, { error: { message: "nope" } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, events, calls, close: () => new Promise((r) => server.close(r)) };
}

function setup(base: string, answer: boolean, accounts = ["personal"]) {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-cal-"));
  mkdirSync(join(dir, "google"));
  writeFileSync(join(dir, "google", "client.json"), JSON.stringify({ clientId: "c", clientSecret: "s" }));
  writeFileSync(
    join(dir, "google", "accounts.json"),
    JSON.stringify(accounts.map((label) => ({ email: `${label}@gmail.com`, label, healthy: true, mail: true, calendar: true, addedAt: "", refreshToken: "r" }))),
  );
  const tools = calendarTools(new GoogleAccounts(dir, "http://unused"), { calendar: () => new Calendar(async () => "t", base), now: () => at(8) });
  const asked: ApprovalAsk[] = [];
  const kept: string[] = [];
  const ctx: ToolContext = { signal: new AbortController().signal, requestApproval: async (ask) => (asked.push(ask), answer), keep: (n) => kept.push(n) };
  return {
    run: (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.run(args, ctx),
    asked,
    kept,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("lists the day with ids and the free time between events", async () => {
  const g = await fakeCalendar();
  const s = setup(g.base, true);
  try {
    const out = await s.run("check_calendar", {});
    assert.equal(
      out,
      "Today, Fri 20 Nov:\n- [e1] 09:00–09:30 Standup\n- [e2] 14:00–15:00 Dentist @ Bole\n  Free: 08:00–09:00, 09:30–14:00, 15:00–20:00",
    );
    assert.match(s.kept[0], /e2 = Fri 20 Nov 14:00–15:00 "Dentist"/);
    const tomorrow = await s.run("check_calendar", { start_date: "2026-11-21", free_from: "09:00", free_until: "17:00" });
    assert.equal(tomorrow, "Sat 21 Nov: nothing scheduled.\n  Free: 09:00–17:00");
  } finally {
    s.cleanup();
    await g.close();
  }
});

test("adds an event after approval, warning about clashes", async () => {
  const g = await fakeCalendar();
  const s = setup(g.base, true);
  try {
    const out = await s.run("add_event", { title: "Call Sara", start: "2026-11-20T14:30" });
    assert.equal(out, 'Added "Call Sara" on Fri 20 Nov, 14:30–15:30 to the personal calendar.');
    assert.equal(s.asked[0].question, "Call Sara on Friday 20 November at 14:30 clashes with Dentist. Shall I add it anyway?");
    assert.match(s.asked[0].detail, /Clashes with: 14:00–15:00 Dentist/);
    const added = [...g.events.values()].find((e) => e.summary === "Call Sara")!;
    assert.equal(added.start.dateTime, at(14, 30).toISOString());
    assert.equal(added.end.dateTime, at(15, 30).toISOString());
    assert.ok(added.start.timeZone);
    await s.run("add_event", { title: "Holiday", start: "2026-11-23" });
    const holiday = [...g.events.values()].find((e) => e.summary === "Holiday")!;
    assert.deepEqual([holiday.start, holiday.end], [{ date: "2026-11-23" }, { date: "2026-11-24" }]);
    assert.match(await s.run("add_event", { title: "Late", start: "2026-11-19T10:00" }), /in the past/);
  } finally {
    s.cleanup();
    await g.close();
  }
});

test("moves keeping the length, and cancels, only by listed id and after approval", async () => {
  const g = await fakeCalendar();
  const s = setup(g.base, true);
  try {
    assert.match(await s.run("change_event", { id: "e2", start: "2026-11-20T16:00" }), /don't know that event id/);
    await s.run("check_calendar", {});
    assert.equal(await s.run("change_event", { id: "e2", start: "2026-11-20T16:00" }), 'Done: "Dentist" is now Fri 20 Nov 16:00–17:00.');
    assert.equal(s.asked[0].title, 'Move "Dentist" to Fri 20 Nov 16:00–17:00');
    assert.equal(g.events.get("x2")!.end.dateTime, at(17).toISOString());
    assert.equal(await s.run("cancel_event", { id: "e1" }), 'Deleted "Standup".');
    assert.equal(g.events.has("x1"), false);
  } finally {
    s.cleanup();
    await g.close();
  }
});

test("nothing changes on a no", async () => {
  const g = await fakeCalendar();
  const s = setup(g.base, false);
  try {
    await s.run("check_calendar", {});
    assert.equal(await s.run("cancel_event", { id: "e1" }), DECLINED);
    assert.equal(await s.run("add_event", { title: "X", start: "2026-11-20T18:00" }), DECLINED);
    assert.equal(g.calls.filter((c) => !c.startsWith("GET")).length, 0);
  } finally {
    s.cleanup();
    await g.close();
  }
});

test("asks which calendar when adding with several accounts", async () => {
  const g = await fakeCalendar();
  const s = setup(g.base, true, ["personal", "work"]);
  try {
    assert.match(await s.run("add_event", { title: "X", start: "2026-11-20T18:00" }), /^Ask the user which calendar to use: personal/);
    assert.match(await s.run("check_calendar", {}), /Standup \(personal\)/);
  } finally {
    s.cleanup();
    await g.close();
  }
});
