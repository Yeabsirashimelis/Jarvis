import { EventEmitter } from "node:events";
import { WebSocketServer, type WebSocket } from "ws";
import { PROTOCOL_VERSION, parseCoreMessage, type BrainMessage } from "./protocol.ts";

export interface CoreEvents {
  utterance: [turn: number, pcm: Buffer];
  interrupt: [];
  connected: [];
  disconnected: [];
}

/**
 * Accepts a single core connection and turns its messages into events.
 * A new connection replaces the previous one.
 */
export class CoreServer extends EventEmitter<CoreEvents> {
  private wss: WebSocketServer;
  private socket: WebSocket | null = null;
  private turn = -1;
  private chunks: Buffer[] = [];

  constructor(host: string, port: number) {
    super();
    this.wss = new WebSocketServer({ host, port });
    this.wss.on("connection", (ws) => this.attach(ws));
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
        break;
      case "utterance_end":
        if (message.turn === this.turn) {
          this.emit("utterance", message.turn, Buffer.concat(this.chunks));
          this.chunks = [];
        }
        break;
      case "interrupt":
        this.emit("interrupt");
        break;
    }
  }
}
