import { DECLINED } from "../approvals.ts";
import type { AccountInfo, GoogleAccounts } from "../google/accounts.ts";
import { Calendar, dayString, freeSlots, parseLocal, type CalendarEvent, type CalendarInfo } from "../google/calendar.ts";
import type { Tool } from "./registry.ts";

const MAX_DAYS = 14;

export interface CalendarToolsOptions {
  calendar?: (account: AccountInfo) => Calendar;
  now?: () => Date;
}

/** "Thu 20 Nov". */
export function day(date: Date): string {
  return date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}

/** "Friday 20 November", for speaking. */
function spokenDay(date: Date): string {
  return date.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
}

/** "14:00". */
export function clock(date: Date): string {
  return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** "personal", or "Work rota (personal)" for a second calendar. */
function calendarLabel(account: AccountInfo, event: CalendarEvent): string {
  return event.calendarName.includes("@") ? account.label : `${event.calendarName} (${account.label})`;
}

function span(e: { start: Date; end: Date; allDay?: boolean }): string {
  if (e.allDay) return "all day";
  return `${clock(e.start)}–${clock(e.end)}`;
}

/** "14:00" or "14:30" -> minutes after midnight. */
function minutesOf(text: string): number | null {
  const m = text.trim().match(/^(\d{1,2})(?::(\d{2}))?$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  return h < 24 && min < 60 ? h * 60 + min : null;
}

export function calendarTools(google: GoogleAccounts, options: CalendarToolsOptions = {}): Tool[] {
  const calendarFor = options.calendar ?? ((a: AccountInfo) => new Calendar(() => google.token(a.email)));
  const now = options.now ?? (() => new Date());
  /** Short names (e1, e2…) for events Jarvis has listed, so she can refer back to them. */
  const refs = new Map<string, { account: AccountInfo; event: CalendarEvent }>();
  let nextRef = 1;
  const refFor = (account: AccountInfo, event: CalendarEvent) => {
    for (const [ref, known] of refs) if (known.event.id === event.id && known.account.email === account.email) return ref;
    const ref = `e${nextRef++}`;
    refs.set(ref, { account, event });
    return ref;
  };

  function pick(account: unknown): AccountInfo[] | string {
    const status = google.status();
    if (!status.configured || status.accounts.length === 0) {
      return "No Google account is connected. The user can connect one from Accounts in the Command Center.";
    }
    const wanted = typeof account === "string" && account.trim() ? account : undefined;
    const found = google.resolve(wanted).filter((a) => a.calendar && a.healthy);
    if (found.length) return found;
    return `There's no connected account called "${wanted}" with a calendar. Connected: ${status.accounts.map((a) => `${a.label} (${a.email})`).join(", ")}.`;
  }

  /** Every event in [from, to) across the accounts' shown calendars, sorted. */
  async function eventsBetween(accounts: AccountInfo[], from: Date, to: Date, signal: AbortSignal) {
    const all: { account: AccountInfo; event: CalendarEvent }[] = [];
    const problems: string[] = [];
    await Promise.all(
      accounts.map(async (account) => {
        try {
          const cal = calendarFor(account);
          const calendars = await cal.calendars(signal);
          const lists = await Promise.all(calendars.map((c) => cal.events(c, from, to, signal)));
          for (const event of lists.flat()) all.push({ account, event });
        } catch (err) {
          problems.push(`${account.label}: couldn't read the calendar. ${(err as Error).message}`);
        }
      }),
    );
    all.sort((a, b) => a.event.start.getTime() - b.event.start.getTime());
    return { all, problems };
  }

  return [
    {
      name: "check_calendar",
      ack: ["Let me check your calendar, {title}.", "One moment, looking at your calendar."],
      description:
        "Lists the user's events for a day or a few days across every connected account, with free time between them. Use for \"what's on today\", \"am I free Friday afternoon\" or before adding an event. Each event gets a short id (e1, e2…) for change_event and cancel_event.",
      parameters: {
        type: "object",
        properties: {
          start_date: { type: "string", description: "YYYY-MM-DD. Default today." },
          days: { type: "number", description: `How many days, 1 to ${MAX_DAYS}. Default 1.` },
          free_from: { type: "string", description: 'Start of the day for free time, like "08:00". Default 08:00.' },
          free_until: { type: "string", description: 'End of the day for free time, like "20:00". Default 20:00.' },
          account: { type: "string" },
        },
      },
      async run(args, ctx) {
        const accounts = pick(args.account);
        if (typeof accounts === "string") return accounts;
        const today = new Date(now().getFullYear(), now().getMonth(), now().getDate());
        const first = args.start_date ? parseLocal(args.start_date) : today;
        if (!first) return `Error: "${args.start_date}" isn't a date like 2026-11-20.`;
        const startDay = new Date(first.getFullYear(), first.getMonth(), first.getDate());
        const days = Math.min(Math.max(Math.round(Number(args.days) || 1), 1), MAX_DAYS);
        const endDay = new Date(startDay.getFullYear(), startDay.getMonth(), startDay.getDate() + days);
        const freeFrom = minutesOf(String(args.free_from ?? "08:00")) ?? 8 * 60;
        const freeUntil = minutesOf(String(args.free_until ?? "20:00")) ?? 20 * 60;

        const { all, problems } = await eventsBetween(accounts, startDay, endDay, ctx.signal);
        const many = accounts.length > 1;
        const lines: string[] = [];
        const memo: string[] = [];
        for (let i = 0; i < days; i++) {
          const dayStart = new Date(startDay.getFullYear(), startDay.getMonth(), startDay.getDate() + i);
          const dayEnd = new Date(dayStart.getFullYear(), dayStart.getMonth(), dayStart.getDate() + 1);
          const todays = all.filter(({ event }) => event.start < dayEnd && event.end > dayStart);
          const label = dayString(dayStart) === dayString(today) ? `Today, ${day(dayStart)}` : day(dayStart);
          lines.push(`${label}:${todays.length ? "" : " nothing scheduled."}`);
          for (const { account, event } of todays) {
            const ref = refFor(account, event);
            const where = [many && account.label, !event.calendarName.includes("@") && event.calendarName !== account.email && event.calendarName].filter(Boolean).join(", ");
            lines.push(`- [${ref}] ${span(event)} ${event.title}${event.location ? ` @ ${event.location}` : ""}${where ? ` (${where})` : ""}${event.busy ? "" : " (marked free)"}`);
            memo.push(`${ref} = ${day(event.start)} ${span(event)} "${event.title}"`);
          }
          // Free time only from now on for today, from the next quarter hour.
          const quarter = 15 * 60_000;
          const soonest = dayString(dayStart) === dayString(today) ? Math.ceil(now().getTime() / quarter) * quarter : 0;
          const from = new Date(Math.max(dayStart.getTime() + freeFrom * 60_000, soonest));
          const until = new Date(dayStart.getTime() + freeUntil * 60_000);
          if (from < until) {
            const gaps = freeSlots(todays.map((t) => t.event), from, until);
            lines.push(`  Free: ${gaps.length ? gaps.map((g) => `${clock(g.start)}–${clock(g.end)}`).join(", ") : "nothing between those hours"}`);
          }
        }
        if (memo.length) ctx.keep?.(`Calendar events listed: ${memo.slice(0, 12).join("; ")}.`);
        return [...lines, ...problems].join("\n");
      },
    },
    {
      name: "add_event",
      description:
        "Adds an event to the user's Google Calendar after they approve. Times are local, like 2026-11-20T14:00. If the user gave no end, use a sensible length (an hour for a meeting) and say so.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          start: { type: "string", description: "Local start, like 2026-11-20T14:00, or a date for an all-day event." },
          end: { type: "string", description: "Local end. Or give duration_minutes." },
          duration_minutes: { type: "number" },
          all_day: { type: "boolean" },
          location: { type: "string" },
          description: { type: "string" },
          account: { type: "string", description: "Which account's calendar, if the user has several." },
        },
        required: ["title", "start"],
      },
      async run(args, ctx) {
        const title = String(args.title ?? "").trim();
        if (!title) return "Error: the event needs a title.";
        const start = parseLocal(args.start);
        if (!start) return `Error: "${args.start}" isn't a time like 2026-11-20T14:00.`;
        const allDay = args.all_day === true || /^\d{4}-\d{2}-\d{2}$/.test(String(args.start).trim());
        const end = allDay
          ? parseLocal(args.end) ?? new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1)
          : parseLocal(args.end) ?? new Date(start.getTime() + (Number(args.duration_minutes) || 60) * 60_000);
        if (end <= start) return "Error: the event ends before it starts.";
        if (start.getTime() < now().getTime() - 60 * 60_000 && !allDay) return `Error: ${day(start)} ${clock(start)} is in the past. Check the date with the user.`;

        const accounts = pick(args.account);
        if (typeof accounts === "string") return accounts;
        if (accounts.length > 1) return `Ask the user which calendar to use: ${accounts.map((a) => `${a.label} (${a.email})`).join(", ")}.`;
        const account = accounts[0];

        const { all } = await eventsBetween([account], start, end, ctx.signal);
        const clashes = all.filter(({ event }) => event.busy && !event.allDay);
        const when = allDay ? `${day(start)}, all day` : `${day(start)}, ${clock(start)}–${clock(end)}`;
        const ok = await ctx.requestApproval?.({
          title: `Add "${title}" on ${when}`,
          detail: [
            `Calendar: ${account.label} (${account.email})`,
            ...(args.location ? [`Where: ${args.location}`] : []),
            ...(args.description ? [`Notes: ${args.description}`] : []),
            ...(clashes.length ? [`Clashes with: ${clashes.map(({ event }) => `${span(event)} ${event.title}`).join("; ")}`] : []),
          ].join("\n"),
          question: (() => {
            const spoken = allDay ? spokenDay(start) : `${spokenDay(start)} at ${clock(start)}`;
            return clashes.length
              ? `${title} on ${spoken} clashes with ${clashes[0].event.title}. Shall I add it anyway?`
              : `Shall I add ${title} on ${spoken}?`;
          })(),
        });
        if (ok === undefined) return "Error: approvals aren't available here.";
        if (!ok) return DECLINED;
        await calendarFor(account).insert("primary", {
          title,
          start,
          end,
          allDay,
          location: args.location ? String(args.location) : undefined,
          description: args.description ? String(args.description) : undefined,
        }, ctx.signal);
        return `Added "${title}" on ${when} to the ${account.label} calendar.`;
      },
    },
    {
      name: "change_event",
      description: "Moves or renames an event listed by check_calendar (by its id, like e2), after the user approves. Keeps its length if only the start changes.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          start: { type: "string", description: "New local start, like 2026-11-20T15:00." },
          end: { type: "string" },
          title: { type: "string" },
        },
        required: ["id"],
      },
      async run(args, ctx) {
        const known = refs.get(String(args.id ?? "").trim());
        if (!known) return "Error: I don't know that event id. Check the calendar again first.";
        const { account, event } = known;
        const start = args.start ? parseLocal(args.start) : event.start;
        if (!start) return `Error: "${args.start}" isn't a time like 2026-11-20T15:00.`;
        const end = args.end ? parseLocal(args.end) : new Date(start.getTime() + (event.end.getTime() - event.start.getTime()));
        if (!end || end <= start) return "Error: the event would end before it starts.";
        const title = String(args.title ?? "").trim() || event.title;
        if (start.getTime() === event.start.getTime() && end.getTime() === event.end.getTime() && title === event.title) return "Nothing to change.";

        const from = `${day(event.start)} ${span(event)}`;
        const to = event.allDay ? day(start) : `${day(start)} ${clock(start)}–${clock(end)}`;
        const ok = await ctx.requestApproval?.({
          title: title !== event.title ? `Rename "${event.title}" to "${title}"${from !== to ? `, ${to}` : ""}` : `Move "${event.title}" to ${to}`,
          detail: `Was: ${from}\nNow: ${to}\nCalendar: ${calendarLabel(account, event)}`,
          question:
            title !== event.title
              ? `Shall I rename ${event.title} to ${title}?`
              : `Shall I move ${event.title} to ${event.allDay ? spokenDay(start) : `${spokenDay(start)} at ${clock(start)}`}?`,
        });
        if (ok === undefined) return "Error: approvals aren't available here.";
        if (!ok) return DECLINED;
        await calendarFor(account).update(event.calendarId, event.id, { title, start, end, allDay: event.allDay }, ctx.signal);
        known.event = { ...event, title, start, end };
        return `Done: "${title}" is now ${to}.`;
      },
    },
    {
      name: "cancel_event",
      description: "Deletes an event listed by check_calendar (by its id, like e2), after the user approves.",
      parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      async run(args, ctx) {
        const ref = String(args.id ?? "").trim();
        const known = refs.get(ref);
        if (!known) return "Error: I don't know that event id. Check the calendar again first.";
        const { account, event } = known;
        const ok = await ctx.requestApproval?.({
          title: `Delete "${event.title}" on ${day(event.start)} ${span(event)}`,
          question: `Shall I cancel ${event.title} on ${spokenDay(event.start)}${event.allDay ? "" : ` at ${clock(event.start)}`}?`,
          detail: `Calendar: ${calendarLabel(account, event)}\nIt can be restored from Google Calendar's Trash for 30 days.`,
        });
        if (ok === undefined) return "Error: approvals aren't available here.";
        if (!ok) return DECLINED;
        await calendarFor(account).remove(event.calendarId, event.id, ctx.signal);
        refs.delete(ref);
        return `Deleted "${event.title}".`;
      },
    },
  ];
}

export const CALENDAR_TOOLS = ["check_calendar", "add_event", "change_event", "cancel_event"];

/** "A reminder, sir: Dentist starts in 10 minutes, at Bole." */
export function reminderText(event: { title: string; location: string }, minutes: number, userTitle: string): string {
  const when = minutes <= 1 ? "in a minute" : `in ${minutes} minutes`;
  return `A reminder, ${userTitle}: ${event.title} starts ${when}${event.location ? `, at ${event.location}` : ""}.`;
}
