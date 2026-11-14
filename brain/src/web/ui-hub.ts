import { EventEmitter } from "node:events";
import { WebSocketServer, type WebSocket } from "ws";

export type JarvisState = "idle" | "listening" | "thinking" | "speaking";

export interface Task {
  id: number;
  label: string;
  status: "running" | "done" | "failed";
  detail?: string;
  startedAt: string;
}

export interface FeedItem {
  at: string;
  text: string;
  kind: "info" | "done" | "attention";
  link?: string;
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
}

export type UiMessage =
  | ({ type: "snapshot" } & Snapshot)
  | { type: "state"; state: JarvisState }
  | { type: "core"; connected: boolean }
  | { type: "chat"; line: ChatLine }
  | { type: "task"; task: Task }
  | { type: "feed"; item: FeedItem }
  | { type: "stats"; stats: SystemStats }
  | { type: "level"; mic: number; voice: number };

export interface UiEvents {
  say: [text: string];
  stop: [];
}

const KEEP_CHAT = 30;
const KEEP_TASKS = 8;
const KEEP_FEED = 20;

/**
 * Keeps the Command Center pages in sync: holds a snapshot of what Jarvis is
 * doing and broadcasts every change. Pages can also type to Jarvis.
 */
export class UiHub extends EventEmitter<UiEvents> {
  readonly wss = new WebSocketServer({ noServer: true });
  private snapshot: Snapshot = { state: "idle", coreConnected: false, chat: [], tasks: [], feed: [], stats: null };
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

  finishTask(id: number, ok: boolean, detail?: string): void {
    const task = this.snapshot.tasks.find((t) => t.id === id);
    if (!task) return;
    task.status = ok ? "done" : "failed";
    if (detail !== undefined) task.detail = detail;
    this.broadcast({ type: "task", task: { ...task } });
  }

  feed(text: string, kind: FeedItem["kind"] = "info", link?: string): void {
    const item: FeedItem = { at: new Date().toISOString(), text, kind, link };
    this.snapshot.feed = [item, ...this.snapshot.feed].slice(0, KEEP_FEED);
    this.broadcast({ type: "feed", item });
  }

  /** Live loudness for the animated core; not kept in the snapshot. */
  level(mic: number, voice: number): void {
    this.broadcast({ type: "level", mic, voice });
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
    ws.on("message", (data) => {
      let message: { type?: string; text?: unknown };
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (message.type === "say" && typeof message.text === "string" && message.text.trim()) {
        this.emit("say", message.text.trim().slice(0, 2000));
      } else if (message.type === "stop") {
        this.emit("stop");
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
