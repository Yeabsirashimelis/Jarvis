import { SentenceChunker } from "./chunker.ts";
import type { Config } from "./config.ts";
import type { ChatMessage, GroqClient } from "./groq.ts";
import { systemPrompt } from "./persona.ts";
import type { BrainMessage } from "./protocol.ts";
import { durationSeconds } from "./wav.ts";

const MIN_UTTERANCE_SECONDS = 0.3;
const MAX_HISTORY_MESSAGES = 20;

// Whisper tends to invent these on silence or background noise.
const PHANTOM_TRANSCRIPTS = new Set(["", "you", "thank you.", "thanks for watching!", "bye.", "."]);

/** Runs one conversation: transcript in, spoken sentences out. */
export class Assistant {
  private history: ChatMessage[] = [];
  private inFlight: AbortController | null = null;
  private config: Config;
  private groq: GroqClient;
  private send: (message: BrainMessage) => void;

  constructor(config: Config, groq: GroqClient, send: (message: BrainMessage) => void) {
    this.config = config;
    this.groq = groq;
    this.send = send;
  }

  interrupt(): void {
    if (this.inFlight) {
      this.inFlight.abort();
      this.inFlight = null;
    }
    this.send({ type: "stop" });
  }

  async handleUtterance(turn: number, pcm: Buffer): Promise<void> {
    this.inFlight?.abort();
    const controller = new AbortController();
    this.inFlight = controller;
    const { signal } = controller;

    try {
      if (durationSeconds(pcm) < MIN_UTTERANCE_SECONDS) {
        this.noSpeech(turn);
        return;
      }

      const started = performance.now();
      const text = await this.groq.transcribe(this.config.sttModel, pcm, signal);
      if (PHANTOM_TRANSCRIPTS.has(text.toLowerCase())) {
        this.noSpeech(turn);
        return;
      }
      this.send({ type: "transcript", turn, text });
      console.log(`[turn ${turn}] heard (${ms(started)}): ${text}`);

      this.history.push({ role: "user", content: text });
      const reply = await this.respond(turn, signal, started);
      this.history.push({ role: "assistant", content: reply });
      this.trimHistory();

      this.send({ type: "reply_end", turn });
    } catch (err) {
      if (signal.aborted) return;
      console.error(`[turn ${turn}]`, err);
      this.send({ type: "error", message: err instanceof Error ? err.message : String(err) });
      this.send({ type: "reply_end", turn });
    } finally {
      if (this.inFlight === controller) this.inFlight = null;
    }
  }

  private noSpeech(turn: number): void {
    console.log(`[turn ${turn}] no speech detected`);
    this.send({ type: "no_speech", turn });
    this.send({ type: "reply_end", turn });
  }

  private async respond(turn: number, signal: AbortSignal, started: number): Promise<string> {
    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt(this.config.userTitle) },
      ...this.history,
    ];
    const chunker = new SentenceChunker();
    let reply = "";
    let first = true;

    const speak = (sentence: string) => {
      if (first) {
        console.log(`[turn ${turn}] first sentence after ${ms(started)}`);
        first = false;
      }
      this.send({ type: "speak", turn, text: sentence });
    };

    try {
      for await (const event of this.groq.streamChat(this.config.chatModel, messages, { signal })) {
        if (event.type !== "text") continue;
        reply += event.text;
        chunker.push(event.text).forEach(speak);
      }
      const rest = chunker.flush();
      if (rest) speak(rest);
    } catch (err) {
      // Keep whatever was said before an interruption so the context stays honest.
      if (signal.aborted && reply.trim()) {
        this.history.push({ role: "assistant", content: `${reply.trim()} [interrupted]` });
      }
      throw err;
    }

    console.log(`[turn ${turn}] reply: ${reply.trim()}`);
    return reply.trim();
  }

  private trimHistory(): void {
    if (this.history.length > MAX_HISTORY_MESSAGES) {
      this.history = this.history.slice(-MAX_HISTORY_MESSAGES);
    }
  }
}

function ms(since: number): string {
  return `${Math.round(performance.now() - since)}ms`;
}
