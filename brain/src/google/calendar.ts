export const CALENDAR_API = "https://www.googleapis.com/calendar/v3";

export interface CalendarInfo {
  id: string;
  name: string;
  primary: boolean;
  /** "owner" and "writer" can add events; others only read. */
  canWrite: boolean;
}

export interface CalendarEvent {
  id: string;
  calendarId: string;
  calendarName: string;
  title: string;
  /** Start and end; for all-day events, midnight local time. */
  start: Date;
  end: Date;
  allDay: boolean;
  location: string;
  /** False for events marked "free" (they don't block time). */
  busy: boolean;
  link: string;
}

export interface NewEvent {
  title: string;
  start: Date;
  end: Date;
  allDay?: boolean;
  location?: string;
  description?: string;
}

interface RawEvent {
  id: string;
  status?: string;
  summary?: string;
  location?: string;
  transparency?: string;
  htmlLink?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
}

/** "2026-11-20" as local midnight. */
function localDate(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d);
}

/** "2026-11-20" for a local date (what Google wants for all-day events). */
export function dayString(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** A thin Google Calendar REST client for one account. */
export class Calendar {
  private token: () => Promise<string>;
  private base: string;

  constructor(token: () => Promise<string>, base = CALENDAR_API) {
    this.token = token;
    this.base = base;
  }

  private async call<T>(path: string, signal?: AbortSignal, init: { method?: string; body?: string } = {}): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${await this.token()}` };
    if (init.body) headers["Content-Type"] = "application/json";
    const res = await fetch(`${this.base}${path}`, { ...init, headers, signal });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new Error(`Google Calendar said ${res.status}: ${body.error?.message ?? res.statusText}`);
    }
    return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
  }

  /** The calendars the user shows in Google Calendar (ticked in the side list). */
  async calendars(signal?: AbortSignal): Promise<CalendarInfo[]> {
    const list = await this.call<{ items?: { id: string; summary?: string; summaryOverride?: string; primary?: boolean; selected?: boolean; accessRole?: string }[] }>(
      "/users/me/calendarList?minAccessRole=reader",
      signal,
    );
    return (list.items ?? [])
      .filter((c) => c.primary || c.selected)
      .map((c) => ({
        id: c.id,
        name: c.summaryOverride ?? c.summary ?? c.id,
        primary: Boolean(c.primary),
        canWrite: c.accessRole === "owner" || c.accessRole === "writer",
      }));
  }

  async events(calendar: CalendarInfo, from: Date, to: Date, signal?: AbortSignal): Promise<CalendarEvent[]> {
    const params = new URLSearchParams({
      timeMin: from.toISOString(),
      timeMax: to.toISOString(),
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: "100",
    });
    const list = await this.call<{ items?: RawEvent[] }>(`/calendars/${encodeURIComponent(calendar.id)}/events?${params}`, signal);
    return (list.items ?? []).filter((e) => e.status !== "cancelled").map((e) => toEvent(e, calendar));
  }

  async insert(calendarId: string, event: NewEvent, signal?: AbortSignal): Promise<{ id: string; htmlLink?: string }> {
    return this.call(`/calendars/${encodeURIComponent(calendarId)}/events`, signal, { method: "POST", body: JSON.stringify(toBody(event)) });
  }

  async update(calendarId: string, eventId: string, event: Partial<NewEvent> & Pick<NewEvent, "start" | "end">, signal?: AbortSignal): Promise<void> {
    await this.call(`/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, signal, {
      method: "PATCH",
      body: JSON.stringify(toBody(event as NewEvent)),
    });
  }

  async remove(calendarId: string, eventId: string, signal?: AbortSignal): Promise<void> {
    await this.call(`/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, signal, { method: "DELETE" });
  }
}

function toEvent(e: RawEvent, calendar: CalendarInfo): CalendarEvent {
  const allDay = Boolean(e.start?.date);
  return {
    id: e.id,
    calendarId: calendar.id,
    calendarName: calendar.name,
    title: e.summary?.trim() || "(no title)",
    start: allDay ? localDate(e.start!.date!) : new Date(e.start?.dateTime ?? 0),
    end: allDay ? localDate(e.end?.date ?? e.start!.date!) : new Date(e.end?.dateTime ?? e.start?.dateTime ?? 0),
    allDay,
    location: e.location ?? "",
    busy: e.transparency !== "transparent",
    link: e.htmlLink ?? "",
  };
}

/** The request body: all-day events by date, timed ones in UTC plus the PC's time zone. */
function toBody(e: NewEvent): Record<string, unknown> {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const when = (d: Date) => (e.allDay ? { date: dayString(d) } : { dateTime: d.toISOString(), timeZone: zone });
  return {
    ...(e.title !== undefined ? { summary: e.title } : {}),
    ...(e.location ? { location: e.location } : {}),
    ...(e.description ? { description: e.description } : {}),
    start: when(e.start),
    end: when(e.end),
  };
}

/** Busy stretches merged, then the gaps between them inside [from, to) that last at least `minMinutes`. */
export function freeSlots(events: CalendarEvent[], from: Date, to: Date, minMinutes = 30): { start: Date; end: Date }[] {
  const busy = events
    .filter((e) => e.busy && !e.allDay && e.end > from && e.start < to)
    .map((e) => ({ start: Math.max(e.start.getTime(), from.getTime()), end: Math.min(e.end.getTime(), to.getTime()) }))
    .sort((a, b) => a.start - b.start);
  const gaps: { start: Date; end: Date }[] = [];
  let cursor = from.getTime();
  for (const b of busy) {
    if (b.start - cursor >= minMinutes * 60_000) gaps.push({ start: new Date(cursor), end: new Date(b.start) });
    cursor = Math.max(cursor, b.end);
  }
  if (to.getTime() - cursor >= minMinutes * 60_000) gaps.push({ start: new Date(cursor), end: to });
  return gaps;
}

/**
 * Reads a time the model gives: "2026-11-20T14:00" (local), or with an
 * offset or Z. Returns null for anything it can't read.
 */
export function parseLocal(value: unknown): Date | null {
  const text = String(value ?? "").trim();
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    const [, y, mo, d, h = "0", mi = "0", s = "0"] = m;
    const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const date = new Date(text);
  return /\d{4}-\d{2}-\d{2}T/.test(text) && !Number.isNaN(date.getTime()) ? date : null;
}
