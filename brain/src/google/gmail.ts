import { parseHTML } from "linkedom";

export const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";

export interface MailSummary {
  id: string;
  threadId: string;
  from: string;
  subject: string;
  date: Date;
  snippet: string;
  unread: boolean;
  /** Gmail's own guess that it matters. */
  important: boolean;
  /** primary, updates, promotions, social or forums. */
  category: string;
}

export interface Mail extends MailSummary {
  to: string;
  cc: string;
  /** Plain text, with quoted earlier messages removed. */
  text: string;
  words: number;
  messageId: string;
  references: string;
  /** Where replies should go, if the sender set it. */
  replyTo: string;
  attachments: string[];
}

interface Part {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: Part[];
}

interface RawMessage {
  id: string;
  threadId: string;
  snippet?: string;
  labelIds?: string[];
  internalDate?: string;
  payload?: Part;
}

/** A thin Gmail REST client for one account. */
export class Gmail {
  private token: () => Promise<string>;
  private base: string;

  constructor(token: () => Promise<string>, base = GMAIL_API) {
    this.token = token;
    this.base = base;
  }

  /** Sends a message built by compose.ts; a threadId keeps a reply in its conversation. */
  async send(raw: string, threadId?: string, signal?: AbortSignal): Promise<{ id: string; threadId: string }> {
    return this.get("/messages/send", signal, { method: "POST", body: JSON.stringify({ raw, ...(threadId ? { threadId } : {}) }) });
  }

  /** Saves it as a draft in Gmail instead, for the user to finish and send. */
  async draft(raw: string, threadId?: string, signal?: AbortSignal): Promise<{ id: string }> {
    return this.get("/drafts", signal, { method: "POST", body: JSON.stringify({ message: { raw, ...(threadId ? { threadId } : {}) } }) });
  }

  /** Moves a message to Trash, where Gmail keeps it for 30 days. */
  async trash(id: string, signal?: AbortSignal): Promise<void> {
    await this.get(`/messages/${encodeURIComponent(id)}/trash`, signal, { method: "POST" });
  }

  /** Adds and removes labels on one message; "UNREAD" is how Gmail marks unread mail. */
  async modify(id: string, change: { add?: string[]; remove?: string[] }, signal?: AbortSignal): Promise<void> {
    await this.get(`/messages/${encodeURIComponent(id)}/modify`, signal, {
      method: "POST",
      body: JSON.stringify({ addLabelIds: change.add ?? [], removeLabelIds: change.remove ?? [] }),
    });
  }

  private async get<T>(path: string, signal?: AbortSignal, init: { method?: string; body?: string } = {}): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${await this.token()}` };
    if (init.method === "POST" && !init.body) init = { ...init, body: "{}" };
    if (init.body) headers["Content-Type"] = "application/json";
    const res = await fetch(`${this.base}${path}`, { ...init, headers, signal });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new Error(`Gmail said ${res.status}: ${body.error?.message ?? res.statusText}`);
    }
    return (await res.json()) as T;
  }

  /** How many unread messages the inbox has in total. */
  async unreadCount(signal?: AbortSignal): Promise<number> {
    const label = await this.get<{ messagesUnread?: number }>("/labels/INBOX", signal);
    return label.messagesUnread ?? 0;
  }

  /**
   * How many messages match a search, counted from one page of ids (Gmail's
   * own "estimate" is too rough to say out loud). Stops at `cap`.
   */
  async count(query: string, signal?: AbortSignal, cap = 500): Promise<number> {
    const params = new URLSearchParams({ q: query, maxResults: String(cap), fields: "messages/id" });
    const list = await this.get<{ messages?: unknown[] }>(`/messages?${params}`, signal);
    return list.messages?.length ?? 0;
  }

  /** Messages matching a Gmail search, newest first, with headers and a snippet. */
  async search(query: string, max: number, signal?: AbortSignal): Promise<MailSummary[]> {
    const params = new URLSearchParams({ q: query, maxResults: String(max) });
    const list = await this.get<{ messages?: { id: string }[] }>(`/messages?${params}`, signal);
    const ids = (list.messages ?? []).map((m) => m.id);
    const headers = ["From", "Subject", "Date"].map((h) => `metadataHeaders=${h}`).join("&");
    const messages = await mapLimited(ids, 12, (id) => this.get<RawMessage>(`/messages/${id}?format=metadata&${headers}`, signal));
    return messages.map(summarize).sort((a, b) => b.date.getTime() - a.date.getTime());
  }

  async read(id: string, signal?: AbortSignal): Promise<Mail> {
    const raw = await this.get<RawMessage>(`/messages/${encodeURIComponent(id)}?format=full`, signal);
    const payload = raw.payload ?? {};
    const text = stripQuoted(bodyText(payload));
    const header = (name: string) => headerOf(payload, name);
    return {
      ...summarize(raw),
      to: header("To"),
      cc: header("Cc"),
      text,
      words: text.split(/\s+/).filter(Boolean).length,
      messageId: header("Message-ID"),
      references: header("References"),
      replyTo: header("Reply-To"),
      attachments: collect(payload, (p) => (p.filename ? [p.filename] : [])),
    };
  }
}

function headerOf(part: Part, name: string): string {
  return part.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}

function summarize(raw: RawMessage): MailSummary {
  const labels = raw.labelIds ?? [];
  const category = labels.find((l) => l.startsWith("CATEGORY_"))?.slice(9).toLowerCase() ?? "primary";
  const payload = raw.payload ?? {};
  return {
    id: raw.id,
    threadId: raw.threadId,
    from: headerOf(payload, "From"),
    subject: headerOf(payload, "Subject") || "(no subject)",
    date: new Date(Number(raw.internalDate ?? 0)),
    snippet: decodeEntities(raw.snippet ?? ""),
    unread: labels.includes("UNREAD"),
    important: labels.includes("IMPORTANT"),
    category: category === "personal" ? "primary" : category,
  };
}

function collect<T>(part: Part, pick: (p: Part) => T[]): T[] {
  return [...pick(part), ...(part.parts ?? []).flatMap((p) => collect(p, pick))];
}

const decode = (data: string) => Buffer.from(data, "base64url").toString("utf8");

/** The message's text: the plain-text part if there is one, else the HTML made readable. */
export function bodyText(payload: Part): string {
  const plain = collect(payload, (p) => (p.mimeType === "text/plain" && p.body?.data && !p.filename ? [decode(p.body.data)] : []));
  if (plain.length) return tidy(plain.join("\n\n"));
  const html = collect(payload, (p) => (p.mimeType === "text/html" && p.body?.data && !p.filename ? [decode(p.body.data)] : []));
  return html.length ? htmlToText(html.join("\n")) : "";
}

export function htmlToText(html: string): string {
  const marked = html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|table)>/gi, "\n");
  const { document } = parseHTML(`<!doctype html><html><body>${marked}</body></html>`);
  return tidy(document.body.textContent ?? "");
}

function decodeEntities(text: string): string {
  const { document } = parseHTML(`<!doctype html><html><body><p></p></body></html>`);
  const p = document.querySelector("p")!;
  p.innerHTML = text;
  return p.textContent ?? text;
}

function tidy(text: string): string {
  return text
    .replace(/\r/g, "")
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Drops the quoted earlier conversation under a reply ("On … wrote:" and "> " lines). */
export function stripQuoted(text: string): string {
  const lines = text.split("\n");
  const cut = lines.findIndex(
    (line, i) =>
      /^On .{6,200} wrote:\s*$/.test(line) ||
      (/^On .{6,200}$/.test(line) && /wrote:\s*$/.test(lines[i + 1] ?? "")) ||
      /^-{2,}\s*Original Message\s*-{2,}/i.test(line) ||
      /^From: .+$/.test(line) && /^(Sent|Date): /.test(lines[i + 1] ?? ""),
  );
  const kept = (cut > 0 ? lines.slice(0, cut) : lines).filter((line) => !line.startsWith(">"));
  return tidy(kept.join("\n"));
}

async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}
