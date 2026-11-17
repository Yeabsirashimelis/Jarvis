import type { ActivityLog } from "./activity.ts";
import { Approvals, parseYesNo, type ApprovalAsk } from "./approvals.ts";
import { SentenceChunker } from "./chunker.ts";
import { isEcho, RecentSpeech } from "./echo.ts";
import type { Config } from "./config.ts";
import { GroqError, GroqTimeoutError, RateLimitError, type ChatMessage, type GroqClient, type ToolCall } from "./groq.ts";
import { describe, type MemoryService } from "./memory/index.ts";
import { systemPrompt } from "./persona.ts";
import type { BrainMessage } from "./protocol.ts";
import { looksFailed, type Artifact, type TaskOutcome, type ToolRegistry } from "./tools/registry.ts";
import type { ToolRouter } from "./tools/router.ts";
import { durationSeconds } from "./wav.ts";

const MIN_UTTERANCE_SECONDS = 0.3;
// Kept small: every request resends the history, and the free tier allows
// 8,000 tokens a minute. Older context is still reachable through memory.
const MAX_HISTORY_MESSAGES = 10;
/** Messages from earlier sessions to pick the conversation back up with. */
const RESTORED_MESSAGES = 10;
/** Piper speaks roughly this many characters a second. */
const SPOKEN_CHARS_PER_SECOND = 14;
/** Model calls per request; stops a confused model from looping forever. */
const MAX_TOOL_STEPS = 6;

// Whisper tends to invent these on silence or background noise.
const PHANTOM_TRANSCRIPTS = new Set(["", "you", "thank you.", "thanks for watching!", "bye.", "."]);

export interface AssistantDeps {
  config: Config;
  groq: GroqClient;
  tools: ToolRegistry;
  send: (message: BrainMessage) => void;
  memory?: MemoryService;
  /** Called when a tool starts; the returned function is called with its result. */
  onTool?: (call: ToolCall) => ((result: string, outcome?: TaskOutcome) => void) | void;
  onArtifact?: (artifact: Artifact) => void;
  approvals?: Approvals;
  /** Permanent record of every tool call. */
  activity?: ActivityLog;
  /** The core's latest turn; a reply that waited on an approval continues there. */
  currentTurn?: () => number;
  /** Offers each request only the tools it needs (all of them without one). */
  router?: ToolRouter;
}

/** The request being answered. Its turn can move on while it waits for an approval. */
interface Live {
  controller: AbortController;
  turn: number;
}

/** Runs one conversation: transcript in, spoken sentences out. */
export class Assistant {
  private history: ChatMessage[] = [];
  private live: Live | null = null;
  /** Risky actions waiting for the user's yes or no. */
  readonly approvals: Approvals;
  private currentTurn?: () => number;
  readonly activity?: ActivityLog;
  private router?: ToolRouter;
  /** Tools the previous request used; their groups stay on offer for follow-ups. */
  private lastTools: string[] = [];
  /** Notes tools left during the current request, added to its history entry. */
  private notes: string[] = [];
  private config: Config;
  private groq: GroqClient;
  private tools: ToolRegistry;
  private send: (message: BrainMessage) => void;
  private memory?: MemoryService;
  private onTool?: AssistantDeps["onTool"];
  private onArtifact?: AssistantDeps["onArtifact"];
  /** Estimated time (ms since epoch) when the speech sent so far ends. */
  private speakingUntil = 0;
  /** The last sentence actually spoken this request (the reply text may include silenced parts). */
  private lastSpoken = "";
  /** What Jarvis said recently, to recognise her own voice coming back. */
  private recentSpeech = new RecentSpeech();

  constructor(deps: AssistantDeps) {
    this.config = deps.config;
    this.groq = deps.groq;
    this.tools = deps.tools;
    this.send = deps.send;
    this.memory = deps.memory;
    this.onTool = deps.onTool;
    this.onArtifact = deps.onArtifact;
    this.approvals = deps.approvals ?? new Approvals();
    this.currentTurn = deps.currentTurn;
    this.activity = deps.activity;
    this.router = deps.router;
    for (const m of this.memory?.store.recentMessages(RESTORED_MESSAGES) ?? []) {
      this.history.push({ role: m.role, content: m.content });
    }
  }

  interrupt(): void {
    this.speakingUntil = 0;
    if (this.live) {
      this.live.controller.abort();
      this.live = null;
    }
    this.send({ type: "stop" });
  }

  /**
   * The user started talking over Jarvis. Normally that cancels the request,
   * but while she is waiting for a yes or no, what they say is the answer.
   */
  bargeIn(): void {
    if (!this.approvals.hasPending()) return this.interrupt();
    this.speakingUntil = 0;
    this.send({ type: "stop" });
  }

  /**
   * Says something nobody asked for (a meeting reminder), unless Jarvis is busy
   * answering or waiting for a yes or no. Returns whether it was said. It goes
   * into the history, and `tools` stay on offer, so "push it back" follows on.
   */
  announce(text: string, tools: string[] = []): boolean {
    if (this.live || this.approvals.hasPending()) return false;
    const turn = this.currentTurn?.() ?? 0;
    this.speakingUntil = Date.now() + (text.length / SPOKEN_CHARS_PER_SECOND + 0.3) * 1000;
    this.recentSpeech.add(text);
    this.lastSpoken = text;
    this.send({ type: "speak", turn, text });
    this.send({ type: "reply_end", turn, ...(asksQuestion(text) ? { listen: true } : {}) });
    this.history.push({ role: "assistant", content: text });
    this.memory?.store.archive("assistant", text);
    this.trimHistory();
    this.lastTools = tools;
    console.log(`[announce] ${text}`);
    return true;
  }

  /** Handles a spoken request: transcribe, then answer. */
  async handleUtterance(turn: number, pcm: Buffer): Promise<void> {
    await this.handle(turn, async (signal, started) => {
      if (durationSeconds(pcm) < MIN_UTTERANCE_SECONDS) return null;

      const text = await this.groq.transcribe(this.config.sttModel, pcm, signal);
      if (PHANTOM_TRANSCRIPTS.has(text.toLowerCase())) return null;
      if (isEcho(text, this.recentSpeech.texts())) {
        console.log(`[turn ${turn}] ignored echo of my own speech: ${text}`);
        return null;
      }

      this.send({ type: "transcript", turn, text });
      console.log(`[turn ${turn}] heard (${ms(started)}): ${text}`);
      return text;
    });
  }

  /** Handles a typed request. */
  async handleText(turn: number, text: string): Promise<void> {
    await this.handle(turn, async () => text.trim() || null);
  }

  private async handle(turn: number, getRequest: GetRequest): Promise<void> {
    if (this.approvals.hasPending() && this.live) {
      const text = await this.answerApproval(turn, getRequest);
      if (text !== null) await this.run(turn, async () => text);
      return;
    }
    await this.run(turn, getRequest);
  }

  /**
   * Reads the user's words while a request waits for approval. A yes or no
   * answers it; anything else is a new request (and the pending one is
   * cancelled). Returns that new request, or null if nothing more to do.
   */
  private async answerApproval(turn: number, getRequest: GetRequest): Promise<string | null> {
    let text: string | null;
    try {
      text = await getRequest(new AbortController().signal, performance.now());
    } catch (err) {
      console.error(`[turn ${turn}]`, err);
      this.send({ type: "error", message: err instanceof Error ? err.message : String(err) });
      this.send({ type: "reply_end", turn });
      return null;
    }
    if (text === null) {
      // Still waiting; the approval times out on its own.
      this.noSpeech(turn);
      return null;
    }
    const answer = parseYesNo(text);
    if (answer === null) return text;
    console.log(`[turn ${turn}] approval ${answer ? "granted" : "refused"}: ${text}`);
    this.approvals.answerLatest(answer);
    return null;
  }

  private async run(turn: number, getRequest: GetRequest): Promise<void> {
    this.live?.controller.abort();
    const controller = new AbortController();
    const live: Live = { controller, turn };
    this.live = live;
    const { signal } = controller;

    try {
      const started = performance.now();
      const text = await getRequest(signal, started);
      if (text === null) {
        this.noSpeech(turn);
        return;
      }

      this.history.push({ role: "user", content: text });
      this.memory?.store.archive("user", text);
      const reply = await this.respond(live, text, started);
      // Notes ride along in history (for "the second one" next turn) but are never spoken or archived.
      const notes = this.notes.length ? `\n[Notes for later turns: ${this.notes.join(" ")}]` : "";
      this.history.push({ role: "assistant", content: `${reply}${notes}` });
      if (reply) this.memory?.store.archive("assistant", reply);
      this.trimHistory();

      // Only a question invites an answer without the wake word; after a plain
      // reply, whatever the mic hears (a video, the TV) is not meant for her.
      this.send({ type: "reply_end", turn: live.turn, ...(asksQuestion(this.lastSpoken) ? { listen: true } : {}) });
    } catch (err) {
      if (signal.aborted) return;
      turn = live.turn;
      if (err instanceof GroqTimeoutError) {
        // A stalled connection: say so, rather than leave the user waiting in silence.
        console.warn(`[turn ${turn}] ${err.message}`);
        this.send({ type: "speak", turn, text: `Sorry, ${this.config.userTitle}, my connection timed out. Please say that again.` });
        this.send({ type: "error", message: `${err.message}; the connection to Groq may be slow.` });
        this.send({ type: "reply_end", turn });
        return;
      }
      if (err instanceof RateLimitError) {
        // Free-tier limits reset within a minute; say so rather than show an error.
        console.warn(`[turn ${turn}] rate limited for ${err.waitSeconds}s`);
        this.send({ type: "speak", turn, text: `I've reached my usage limit for the moment, ${this.config.userTitle}. Give me about ${spokenSeconds(err.waitSeconds)}.` });
        this.send({ type: "reply_end", turn });
        return;
      }
      if (err instanceof GroqError && err.status === 403) {
        // Groq refuses some networks, VPNs above all; silence would leave the user guessing.
        console.warn(`[turn ${turn}] Groq refused this network: ${err.message}`);
        this.send({ type: "speak", turn, text: `I can't reach my language service from this network, ${this.config.userTitle}. If a VPN is on, please turn it off.` });
        this.send({ type: "error", message: "Groq refused this network (403). A VPN is the usual cause." });
        this.send({ type: "reply_end", turn });
        return;
      }
      console.error(`[turn ${turn}]`, err);
      this.send({ type: "error", message: err instanceof Error ? err.message : String(err) });
      this.send({ type: "reply_end", turn });
    } finally {
      if (this.live === live) this.live = null;
    }
  }

  private noSpeech(turn: number): void {
    console.log(`[turn ${turn}] no speech detected`);
    this.send({ type: "no_speech", turn });
    this.send({ type: "reply_end", turn });
  }

  /**
   * Agent loop: stream a reply, run any tools the model asks for, feed the
   * results back, and repeat until the model answers without tools.
   */
  private async respond(live: Live, request: string, started: number): Promise<string> {
    const { signal } = live.controller;
    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt(this.config.userTitle, await this.relevantMemories(request)) },
      ...this.history,
    ];
    const tools = this.tools.definitions(await this.toolsFor(request));
    const used: string[] = [];
    this.notes = [];
    this.lastSpoken = "";
    let reply = "";
    let first = true;
    let silenced = false;
    let compacted = false;

    const speak = (sentence: string) => {
      if (silenced) return;
      if (first) {
        console.log(`[turn ${live.turn}] first sentence after ${ms(started)}`);
        first = false;
      }
      const seconds = sentence.length / SPOKEN_CHARS_PER_SECOND + 0.3;
      this.speakingUntil = Math.max(Date.now(), this.speakingUntil) + seconds * 1000;
      this.recentSpeech.add(sentence);
      this.lastSpoken = sentence;
      this.send({ type: "speak", turn: live.turn, text: sentence });
    };
    const untilQuiet = () => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, this.speakingUntil - Date.now())));

    try {
      for (let step = 0; step < MAX_TOOL_STEPS; step++) {
        const chunker = new SentenceChunker();
        const calls: ToolCall[] = [];
        let text = "";
        let cut = false;

        const models = [this.config.chatModel, ...this.config.fallbackModels];
        try {
          for await (const event of this.groq.streamChat(models, messages, { tools, signal })) {
            if (event.type === "tool_call") {
              calls.push(event.call);
              continue;
            }
            if (cut) continue;
            // gpt-oss sometimes writes a second, reworded answer straight after the
            // first ("...afternoon.Yes, sir, ..."); keep only the first.
            const end = secondReplyAt(text + event.text);
            const piece = end < 0 ? event.text : (text + event.text).slice(text.length, Math.max(end, text.length));
            if (end >= 0) {
              cut = true;
              console.warn(`[turn ${live.turn}] dropped a repeated answer: ${(text + event.text).slice(end, end + 60)}...`);
            }
            text += piece;
            chunker.push(piece).forEach(speak);
          }
        } catch (err) {
          // Too big for the free tier's per-minute budget: drop older context and try once more.
          if (err instanceof GroqError && err.status === 413 && !compacted && !text && calls.length === 0) {
            compacted = true;
            compact(messages);
            console.warn(`[turn ${live.turn}] request too large; retrying without older context`);
            step--;
            continue;
          }
          throw err;
        }
        // Say anything that came before the tool calls ("Opening it now.") right away.
        const rest = chunker.flush();
        if (rest) speak(rest);
        reply = joinText(reply, text);

        if (calls.length === 0) break;

        // Nothing said yet and a slow tool is about to run: say so, rather than go quiet.
        if (first && !silenced) {
          const ack = calls.map((c) => this.tools.ack(c.name, this.config.userTitle)).find(Boolean);
          if (ack) speak(ack);
        }

        messages.push({
          role: "assistant",
          content: text,
          tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })),
        });
        for (const call of calls) {
          used.push(call.name);
          const done = this.onTool?.(call);
          const entry = this.activity?.start(call.name, call.arguments, request);
          let result: string;
          let outcome: TaskOutcome | undefined;
          try {
            result = await this.tools.call(call, {
              signal,
              untilQuiet,
              silenceReply: () => (silenced = true),
              say: speak,
              publish: (artifact) => this.onArtifact?.(artifact),
              requestApproval: (ask) => this.askApproval(live, ask, speak, entry, () => (silenced = true)),
              keep: (note) => void (note.trim() && this.notes.push(note.trim())),
              status: (s) => (outcome = s),
            });
          } catch (err) {
            if (entry !== undefined) this.activity!.finish(entry, signal.aborted ? "Interrupted before it finished." : String(err), true);
            throw err;
          }
          if (entry !== undefined) this.activity!.finish(entry, result, !outcome && looksFailed(result));
          done?.(result, outcome);
          console.log(`[turn ${live.turn}] ${call.name}(${call.arguments}) -> ${result.slice(0, 200)}`);
          messages.push({ role: "tool", tool_call_id: call.id, content: result });
        }
      }
    } catch (err) {
      // Keep whatever was said before an interruption so the context stays honest.
      if (signal.aborted && reply.trim()) {
        this.history.push({ role: "assistant", content: `${reply.trim()} [interrupted]` });
      }
      throw err;
    } finally {
      // Even after a failure, a follow-up ("just the summary") needs the same tools.
      this.lastTools = used;
    }

    console.log(`[turn ${live.turn}] reply: ${reply.trim()}`);
    return reply.trim();
  }

  /**
   * Asks out loud, then ends the spoken turn so the core listens for the
   * answer without the wake word. The reply carries on in whichever turn the
   * answer arrived in.
   */
  private async askApproval(
    live: Live,
    ask: ApprovalAsk,
    speak: (sentence: string) => void,
    entry?: number,
    silence?: () => void,
  ): Promise<boolean> {
    const { question, ...request } = ask;
    const blocked = this.approvals.blockedReason(request);
    if (blocked) {
      if (entry !== undefined) this.activity!.decided(entry, request, "blocked", blocked);
      // Rejects with BlockedError, and lets the Command Center know.
      await this.approvals.request(request, live.controller.signal);
      return false;
    }
    speak(question ?? `${ask.title}. Shall I go ahead, ${this.config.userTitle}?`);
    this.send({ type: "reply_end", turn: live.turn, listen: true });
    const answer = await this.approvals.request(request, live.controller.signal);
    if (entry !== undefined) this.activity!.decided(entry, request, answer);
    live.turn = Math.max(live.turn, this.currentTurn?.() ?? live.turn);
    // A plain no gets one short, fixed answer; the model's own wording tends to ramble.
    if (answer === "declined") {
      speak(`Alright, I've left it, ${this.config.userTitle}.`);
      silence?.();
    }
    return answer === "approved";
  }

  /** The tools to offer for this request, or undefined for all of them. */
  private async toolsFor(request: string): Promise<Set<string> | undefined> {
    if (!this.router) return undefined;
    // The exchange before this request, for follow-ups like "read it".
    const before = this.history.slice(0, -1).slice(-2).map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    const names = await this.router.select(request, before, this.lastTools);
    console.log(`tools offered: ${[...names].join(", ")}`);
    return names;
  }

  /** Every preference, plus the memories closest in meaning to the request. */
  private async relevantMemories(request: string): Promise<string[]> {
    if (!this.memory) return [];
    const picked = new Map<number, string>();
    for (const m of this.memory.preferences()) picked.set(m.id, describe(m));
    for (const m of await this.memory.search(request, 6)) picked.set(m.id, describe(m));
    return [...picked.values()];
  }

  private trimHistory(): void {
    if (this.history.length > MAX_HISTORY_MESSAGES) {
      this.history = this.history.slice(-MAX_HISTORY_MESSAGES);
    }
  }
}

type GetRequest = (signal: AbortSignal, started: number) => Promise<string | null>;

/** True if the reply ends by asking the user something. */
/**
 * Where a second answer starts glued onto the first: a sentence end followed
 * at once by a capital ("afternoon.Yes"). -1 if there is none.
 */
export function secondReplyAt(text: string): number {
  const m = /[a-z]{2}[.!?]["'”’)]?(?=[A-Z])/.exec(text);
  return m ? m.index + m[0].length : -1;
}

export function asksQuestion(reply: string): boolean {
  return /\?["'”’)\]]*\s*$/.test(reply.trim());
}

function spokenSeconds(seconds: number): string {
  if (seconds >= 90) return `${Math.round(seconds / 60)} minutes`;
  if (seconds >= 45) return "a minute";
  return `${Math.max(5, Math.ceil(seconds / 5) * 5)} seconds`;
}

function joinText(a: string, b: string): string {
  const left = a.trim();
  const right = b.trim();
  return left && right ? `${left} ${right}` : left || right;
}

function ms(since: number): string {
  return `${Math.round(performance.now() - since)}ms`;
}

/**
 * Shrinks a request that is over the per-minute token budget: keeps the
 * system prompt, the current request and this turn's tool work, drops the
 * earlier conversation, and shortens all but the newest tool result.
 */
export function compact(messages: ChatMessage[]): void {
  const current = messages.findLastIndex((m) => m.role === "user");
  if (current > 1) messages.splice(1, current - 1);
  const lastTool = messages.findLastIndex((m) => m.role === "tool");
  messages.forEach((m, i) => {
    if (m.role === "tool" && i !== lastTool && typeof m.content === "string" && m.content.length > 400) {
      m.content = `${m.content.slice(0, 400)}…(shortened to save space)`;
    }
  });
}
