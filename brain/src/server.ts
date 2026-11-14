import { EventEmitter } from "node:events";
import { WebSocketServer, type WebSocket } from "ws";
import { PROTOCOL_VERSION, parseCoreMessage, type BrainMessage } from "./protocol.ts";

export interface CoreEvents {
  /** The core started recording the user. */
  listening: [];
  utterance: [turn: number, pcm: Buffer];
  /** The core listened but nobody spoke. */
  cancelled: [];
  /** Loudness of the user's microphone and of Jarvis's voice, 0 to 1. */
  level: [mic: number, voice: number];
  interrupt: [];
  connected: [];
  disconnected: [];
}

/**
 * Accepts a single core connection and turns its messages into events.
 * A new connection replaces the previous one. Connections are handed over
 * by the HTTP server, which also serves the Command Center.
 */
export class CoreServer extends EventEmitter<CoreEvents> {
  readonly wss = new WebSocketServer({ noServer: true });
  private socket: WebSocket | null = null;
  private turn = -1;
  private chunks: Buffer[] = [];

  constructor() {
    super();
    this.wss.on("connection", (ws) => this.attach(ws));
  }

  /** The core's current turn, so typed requests are spoken in the same turn. */
  get currentTurn(): number {
    return Math.max(this.turn, 0);
  }

  send(message: BrainMessage): void {
    if (this.socket && this.socket.readyState === this.socket.OPEN) {
      this.socket.send(JSON.stringify(message));
    }
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.wss.close(() => resolve()));
  }

  private attach(ws: WebSocket): void {
    this.socket?.close(1000, "replaced by new connection");
    this.socket = ws;
    this.emit("connected");

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        this.chunks.push(Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]));
        return;
      }
      this.handleText(data.toString());
    });

    ws.on("close", () => {
      if (this.socket === ws) {
        this.socket = null;
        this.emit("disconnected");
      }
    });
  }

  private handleText(raw: string): void {
    const message = parseCoreMessage(raw);
    if (!message) return;

    switch (message.type) {
      case "hello":
        if (message.version !== PROTOCOL_VERSION) {
          this.send({ type: "error", message: `Unsupported protocol version ${message.version}` });
        }
        break;
      case "utterance_start":
        this.turn = message.turn;
        this.chunks = [];
        this.emit("listening");
        break;
      case "utterance_end":
        if (message.turn === this.turn) {
          this.emit("utterance", message.turn, Buffer.concat(this.chunks));
          this.chunks = [];
        }
        break;
      case "utterance_cancel":
        if (message.turn === this.turn) {
          this.chunks = [];
          this.emit("cancelled");
        }
        break;
      case "interrupt":
        this.emit("interrupt");
        break;
      case "level":
        this.emit("level", Number(message.mic) || 0, Number(message.voice) || 0);
        break;
    }
  }
}
