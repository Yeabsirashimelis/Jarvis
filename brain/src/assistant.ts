import type { ActivityLog } from "./activity.ts";
import { Approvals, parseYesNo, soundsLikeAnswer, type ApprovalAsk } from "./approvals.ts";
import { SentenceChunker } from "./chunker.ts";
import { isEcho, RecentSpeech } from "./echo.ts";
import type { Config } from "./config.ts";
import { GroqError, GroqTimeoutError, RateLimitError, type ChatMessage, type GroqClient, type ToolCall, type ToolDefinition } from "./groq.ts";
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

/** Words Whisper should expect; without them "RAM" comes out as "rum", "Spotify" as "Spockify". */
const VOCABULARY = "Hey Jarvis. RAM, CPU, disk, PowerShell, Spotify, YouTube, YouTube Music, SoundCloud, Gmail, inbox, Google Calendar, Command Center, Downloads, Desktop, approve, cancel.";

const MORE_TOOLS_NAME = "more_tools";

/** What each tool group covers, so the model can ask for the right one. */
const GROUP_HINTS: Record<string, string> = {
  apps: "open apps and websites, pause, skip, volume",
  music: "play songs on any platform",
  weather: "forecasts",
  research: "cited research reports and PDF or Word documents",
  lookup: "quick answers from the web: scores, prices, news, who someone is",
  files: "find, open, move, copy, rename and delete files and folders",
  system: "PowerShell on this PC: settings, running programs, memory, processor, disk, network, battery",
  google: "email: check, read, reply, send, tidy; Google accounts",
  calendar: "calendar events: check, add, move, cancel",
  briefing: "the day's rundown",
};

/**
 * Offered when a request gets only some tools: if the model needs one it
 * wasn't given, it asks for that group instead of telling the user "I can't".
 * One group at a time keeps requests within the free tier's size limit.
 */
function moreTools(groups: string[]): ToolDefinition {
  return {
    type: "function",
    function: {
      name: MORE_TOOLS_NAME,
      description: `Call this when the latest message needs an ability you have (see the list in your instructions) but whose tool you weren't given; that group's tools then become available. Groups: ${groups.map((g) => `${g} (${GROUP_HINTS[g] ?? g})`).join("; ")}. Never tell the user you can't do something in your abilities list without calling this first.`,
      parameters: { type: "object", properties: { group: { type: "string", enum: groups } }, required: ["group"] },
    },
  };
}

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
  /** The sentence before `lastSpoken`. */
  private prevSpoken = "";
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
    this.send({ type: "reply_end", turn, ...(invitesAnswer("", text) ? { listen: true } : {}) });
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

      const text = await this.groq.transcribe(this.config.sttModel, pcm, signal, this.vocabulary());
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

  /** Words for Whisper to expect: common commands plus the user's own preferences (their city). */
  private vocabulary(): string {
    const own = (this.memory?.preferences() ?? []).map((m) => m.content).filter((c) => c.length < 40);
    return [VOCABULARY, ...own].join(" ").slice(0, 600);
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
    if (answer === null) {
      // A short reply is an answer we couldn't read ("I'll let you not run it"); asking
      // keeps the card waiting. Anything longer is a new request, which cancels it.
      if (!soundsLikeAnswer(text)) return text;
      console.log(`[turn ${turn}] unclear approval answer: ${text}`);
      const question = `Sorry, ${this.config.userTitle}, was that a yes or a no?`;
      this.recentSpeech.add(question);
      this.send({ type: "speak", turn, text: question });
      this.send({ type: "reply_end", turn, listen: true });
      return null;
    }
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
      // A plain "thanks, that's all" needs no thinking, and a model given the chance
      // sometimes reads it as "carry on" and redoes the last task.
      if (isSignOff(text)) {
        const line = `You're welcome, ${this.config.userTitle}.`;
        this.recentSpeech.add(line);
        this.send({ type: "speak", turn: live.turn, text: line });
        this.history.push({ role: "assistant", content: line });
        this.memory?.store.archive("assistant", line);
        this.trimHistory();
        this.lastTools = [];
        this.send({ type: "reply_end", turn: live.turn });
        return;
      }
      const reply = await this.respond(live, text, started);
      // Notes ride along in history (for "the second one" next turn) but are never spoken or archived.
      const notes = this.notes.length ? `\n[Notes for later turns: ${this.notes.join(" ")}]` : "";
      this.history.push({ role: "assistant", content: `${reply}${notes}` });
      if (reply) this.memory?.store.archive("assistant", reply);
      this.trimHistory();

      // Only a reply that invites an answer (a question, "let me know", "just say the word")
      // keeps the mic open; after a plain reply, what it hears (the TV) isn't meant for her.
      this.send({ type: "reply_end", turn: live.turn, ...(invitesAnswer(this.prevSpoken, this.lastSpoken) ? { listen: true } : {}) });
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
      // Never fail silently: say so, and note it so the next request isn't mistaken for a retry.
      const tooBig = err instanceof GroqError && err.status === 413;
      const line = tooBig
        ? `Sorry, ${this.config.userTitle}, that was too much for me to take in just now. Please ask again in a moment.`
        : `Sorry, ${this.config.userTitle}, something went wrong on my side. Please try that again.`;
      this.send({ type: "speak", turn, text: line });
      this.history.push({ role: "assistant", content: `${line} [That request failed and was not finished.]` });
      this.trimHistory();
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
    const offered = await this.toolsFor(request);
    const groups = this.router?.groupNames() ?? [];
    let names = offered;
    const toolsFor = () => (names && groups.length ? [...this.tools.definitions(names), moreTools(groups)] : this.tools.definitions(names));
    let tools = toolsFor();
    let nudged = false;
    let lastResult = "";
    const used: string[] = [];
    this.notes = [];
    this.lastSpoken = "";
    this.prevSpoken = "";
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
      this.prevSpoken = this.lastSpoken;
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

        if (calls.length === 0) {
          // The model sometimes finishes after a tool without saying anything; silence
          // leaves the user wondering whether she heard. Ask it once to answer.
          if (!reply.trim() && !silenced && !nudged) {
            nudged = true;
            console.warn(`[turn ${live.turn}] the model said nothing; asking it to answer`);
            messages.push({ role: "system", content: "You haven't said anything to the user yet. Answer them now, briefly, about what they just said and what your tools did." });
            continue;
          }
          break;
        }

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
          if (call.name === MORE_TOOLS_NAME) {
            let group = "";
            try {
              group = String(JSON.parse(call.arguments || "{}").group ?? "");
            } catch {
              // An unreadable argument gets the list of groups back.
            }
            const extra = this.router?.groupTools(group) ?? [];
            if (names && extra.length) {
              names = new Set([...names, ...extra]);
              tools = toolsFor();
            }
            console.log(`[turn ${live.turn}] more_tools(${group}): ${extra.length ? extra.join(", ") : "unknown group"}`);
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: extra.length ? `Now available: ${extra.join(", ")}. Carry on with the user's request.` : `No group called "${group}". Groups: ${groups.join(", ")}.`,
            });
            continue;
          }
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
          lastResult = result;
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

    // Still nothing after asking: never leave the user in silence.
    if (!reply.trim() && !silenced) {
      const title = this.config.userTitle;
      const line = !lastResult
        ? `Sorry, ${title}, I didn't catch that. Could you say it again?`
        : looksFailed(lastResult)
          ? `Sorry, ${title}, that didn't work.`
          : `Done, ${title}.`;
      speak(line);
      reply = line;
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
    // That question has its answer; it mustn't keep the mic open after the reply.
    this.prevSpoken = this.lastSpoken = "";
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

/**
 * Where a second answer starts glued onto the first: a sentence end followed
 * at once by a capital ("afternoon.Yes"). -1 if there is none.
 */
export function secondReplyAt(text: string): number {
  const m = /[a-z]{2}[.!?]["'”’)]?(?=[A-Z])/.exec(text);
  return m ? m.index + m[0].length : -1;
}

/** True if the reply ends by asking the user something. */
export function asksQuestion(reply: string): boolean {
  return /\?["'”’)\]]*\s*$/.test(reply.trim());
}

/** Offers phrased as statements still wait for an answer: "If you'd like, just say the word." */
const INVITATION = /\b(let me know|say the word|just say|if you(?:'d| would) like|if you want|would you like|do you want|want me to|shall i|should i|tell me (?:if|whether|which|what|when|where)|which (?:one|would you)|anything else)\b/i;

/**
 * Whether her last words wait for the user's answer, so the mic stays open
 * without the wake word. Looks at the last two sentences, so "Shall I close
 * it? Just say the word." and "Let me know if you need more. Enjoy!" both count.
 */
/**
 * Thanks or a sign-off and nothing else: "Thanks, that's all", "OK thank you",
 * "No, that's it". Anything with a request in it ("thanks, now play music") isn't.
 */
export function isSignOff(text: string): boolean {
  const t = ` ${text.toLowerCase().replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim()} `;
  if (!SIGN_OFF_CORE.test(t)) return false;
  // Nothing may be left once the sign-off phrases and fillers are taken out.
  return SIGN_OFF_PARTS.reduce((rest, part) => rest.replace(part, " "), t).trim() === "";
}

const SIGN_OFF_CORE = / (thanks?|thank you|cheers|appreciate it|that's all|that is all|that's it|that is it|nothing else|that will be all) /;
const SIGN_OFF_PARTS = [
  / (thank you very much|thanks a lot|thank you|thanks|thank|cheers|appreciate it) /g,
  / (that will be all|that's all|that is all|that's it|that is it|nothing else|i'm good|i am good|all good|for now) /g,
  / (ok|okay|alright|great|perfect|cool|nice|good|no|nope|sir|jarvis|so|and|then) /g,
];

export function invitesAnswer(previous: string, last: string): boolean {
  return asksQuestion(last) || INVITATION.test(last) || (last.length < 30 && (asksQuestion(previous) || INVITATION.test(previous)));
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
