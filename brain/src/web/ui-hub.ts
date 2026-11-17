import { EventEmitter } from "node:events";
import { WebSocketServer, type WebSocket } from "ws";
import type { ActivityEntry } from "../activity.ts";
import type { ApprovalRequest } from "../approvals.ts";
import type { GoogleStatus } from "../google/accounts.ts";
import type { AgendaSummary, MailSummary, ReportSummary } from "./panels.ts";

export type JarvisState = "idle" | "listening" | "thinking" | "speaking";

export interface Task {
  id: number;
  label: string;
  /** waiting: needs the user's answer; partial: done another way than asked. */
  status: "running" | "done" | "failed" | "waiting" | "partial" | "cancelled";
  detail?: string;
  startedAt: string;
}

export interface FeedItem {
  at: string;
  text: string;
  kind: "info" | "done" | "attention";
  link?: string;
  /** Items with the same key replace each other, e.g. one line per account. */
  key?: string;
}

export interface ChatLine {
  role: "user" | "jarvis";
  text: string;
  at: string;
}

export interface SystemStats {
  cpu: number;
  ram: number;
  disks: { name: string; used: number }[];
}

/** Everything a freshly opened page needs to draw the current picture. */
export interface Snapshot {
  state: JarvisState;
  coreConnected: boolean;
  chat: ChatLine[];
  tasks: Task[];
  feed: FeedItem[];
  stats: SystemStats | null;
  /** Actions waiting for the user's yes or no. */
  approvals: ApprovalRequest[];
  /** Latest actions that needed approval or were refused, newest first. */
  activity: ActivityEntry[];
  /** Connected Google accounts (never their keys). */
  google: GoogleStatus | null;
  /** Unread mail worth a look, for the TODAY panel. */
  mail: MailSummary | null;
  /** The newest research report, for the LAST REPORT panel. */
  report: ReportSummary | null;
  /** Today's calendar events, for the TODAY panel. */
  agenda: AgendaSummary | null;
}

export type UiMessage =
  | ({ type: "snapshot" } & Snapshot)
  | { type: "state"; state: JarvisState }
  | { type: "core"; connected: boolean }
  | { type: "chat"; line: ChatLine }
  | { type: "task"; task: Task }
  | { type: "feed"; item: FeedItem }
  | { type: "stats"; stats: SystemStats }
  | { type: "level"; mic: number; voice: number }
  | { type: "approval"; request: ApprovalRequest }
  | { type: "approval_done"; id: number; approved: boolean }
  | { type: "activity"; entry: ActivityEntry }
  | { type: "google"; status: GoogleStatus }
  | { type: "mail"; mail: MailSummary | null }
  | { type: "report"; report: ReportSummary | null }
  | { type: "agenda"; agenda: AgendaSummary | null }
  /** The answer to one page's Google request, sent only to that page. */
  | { type: "google_result"; ok: boolean; message: string };

export interface UiEvents {
  say: [text: string];
  stop: [];
  /** The mic button: start listening without the wake word. */
  listen: [];
  approve: [id: number, approved: boolean];
  googleClient: [fileText: string, reply: Reply];
  googleRename: [email: string, label: string, reply: Reply];
  googleDisconnect: [email: string, reply: Reply];
}

/** Answers the page that made a request: ok, with a message to show. */
export type Reply = (ok: boolean, message: string) => void;

const KEEP_CHAT = 30;
const KEEP_TASKS = 8;
const KEEP_FEED = 20;
const KEEP_ACTIVITY = 8;

/**
 * Keeps the Command Center pages in sync: holds a snapshot of what Jarvis is
 * doing and broadcasts every change. Pages can also type to Jarvis.
 */
export class UiHub extends EventEmitter<UiEvents> {
  readonly wss = new WebSocketServer({ noServer: true });
  private snapshot: Snapshot = { state: "idle", coreConnected: false, chat: [], tasks: [], feed: [], stats: null, approvals: [], activity: [], google: null, mail: null, report: null, agenda: null };
  private nextTaskId = 1;

  constructor() {
    super();
    this.wss.on("connection", (ws) => this.attach(ws));
  }

  get state(): Snapshot {
    return structuredClone(this.snapshot);
  }

  setState(state: JarvisState): void {
    if (this.snapshot.state === state) return;
    this.snapshot.state = state;
    this.broadcast({ type: "state", state });
  }

  setCoreConnected(connected: boolean): void {
    this.snapshot.coreConnected = connected;
    this.broadcast({ type: "core", connected });
  }

  chat(role: ChatLine["role"], text: string): void {
    const line = { role, text, at: new Date().toISOString() };
    this.snapshot.chat = [...this.snapshot.chat, line].slice(-KEEP_CHAT);
    this.broadcast({ type: "chat", line });
  }

  /** Starts a task and returns its id for `finishTask`. */
  startTask(label: string, detail?: string): number {
    const task: Task = { id: this.nextTaskId++, label, status: "running", detail, startedAt: new Date().toISOString() };
    this.snapshot.tasks = [...this.snapshot.tasks, task].slice(-KEEP_TASKS);
    this.broadcast({ type: "task", task });
    return task.id;
  }

  finishTask(id: number, status: boolean | "waiting" | "partial" | "cancelled", detail?: string): void {
    const task = this.snapshot.tasks.find((t) => t.id === id);
    if (!task) return;
    task.status = status === true ? "done" : status === false ? "failed" : status;
    if (detail !== undefined) task.detail = detail;
    this.broadcast({ type: "task", task: { ...task } });
  }

  feed(text: string, kind: FeedItem["kind"] = "info", link?: string, key?: string): void {
    const item: FeedItem = { at: new Date().toISOString(), text, kind, link, ...(key ? { key } : {}) };
    const rest = key ? this.snapshot.feed.filter((f) => f.key !== key) : this.snapshot.feed;
    this.snapshot.feed = [item, ...rest].slice(0, KEEP_FEED);
    this.broadcast({ type: "feed", item });
  }

  /** Live loudness for the animated core; not kept in the snapshot. */
  level(mic: number, voice: number): void {
    this.broadcast({ type: "level", mic, voice });
  }

  approvalRequested(request: ApprovalRequest): void {
    this.snapshot.approvals = [...this.snapshot.approvals, request];
    this.broadcast({ type: "approval", request });
  }

  approvalResolved(id: number, approved: boolean): void {
    const request = this.snapshot.approvals.find((a) => a.id === id);
    if (!request) return;
    this.snapshot.approvals = this.snapshot.approvals.filter((a) => a.id !== id);
    this.broadcast({ type: "approval_done", id, approved });
  }

  /** Seeds the panel from the log when the brain starts. */
  setActivity(entries: ActivityEntry[]): void {
    this.snapshot.activity = entries.slice(0, KEEP_ACTIVITY);
  }

  /** Every change is sent (the full log page shows all of them); the snapshot keeps decided ones. */
  activityChanged(entry: ActivityEntry): void {
    if (entry.decision) {
      const rest = this.snapshot.activity.filter((e) => e.id !== entry.id);
      this.snapshot.activity = [entry, ...rest].sort((a, b) => b.id - a.id).slice(0, KEEP_ACTIVITY);
    }
    this.broadcast({ type: "activity", entry });
  }

  setMail(mail: MailSummary | null): void {
    this.snapshot.mail = mail;
    this.broadcast({ type: "mail", mail });
  }

  setAgenda(agenda: AgendaSummary | null): void {
    this.snapshot.agenda = agenda;
    this.broadcast({ type: "agenda", agenda });
  }

  setReport(report: ReportSummary | null): void {
    this.snapshot.report = report;
    this.broadcast({ type: "report", report });
  }

  setGoogle(status: GoogleStatus): void {
    this.snapshot.google = status;
    this.broadcast({ type: "google", status });
  }

  setStats(stats: SystemStats): void {
    this.snapshot.stats = stats;
    this.broadcast({ type: "stats", stats });
  }

  close(): void {
    for (const client of this.wss.clients) client.close();
    this.wss.close();
  }

  private attach(ws: WebSocket): void {
    ws.send(JSON.stringify({ type: "snapshot", ...this.snapshot } satisfies UiMessage));
    const reply: Reply = (ok, message) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "google_result", ok, message } satisfies UiMessage));
    };
    ws.on("message", (data) => {
      let message: { type?: string; text?: unknown; id?: unknown; approved?: unknown; email?: unknown; label?: unknown };
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (message.type === "say" && typeof message.text === "string" && message.text.trim()) {
        this.emit("say", message.text.trim().slice(0, 2000));
      } else if (message.type === "stop") {
        this.emit("stop");
      } else if (message.type === "listen") {
        this.emit("listen");
      } else if (message.type === "approve" && typeof message.id === "number" && typeof message.approved === "boolean") {
        this.emit("approve", message.id, message.approved);
      } else if (message.type === "google_client" && typeof message.text === "string" && message.text.length < 20_000) {
        this.emit("googleClient", message.text, reply);
      } else if (message.type === "google_rename" && typeof message.email === "string" && typeof message.label === "string") {
        this.emit("googleRename", message.email, message.label, reply);
      } else if (message.type === "google_disconnect" && typeof message.email === "string") {
        this.emit("googleDisconnect", message.email, reply);
      }
    });
  }

  private broadcast(message: UiMessage): void {
    const data = JSON.stringify(message);
    for (const client of this.wss.clients) {
      if (client.readyState === client.OPEN) client.send(data);
    }
  }
}
