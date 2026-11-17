import { pcmToWav } from "./wav.ts";

const BASE_URL = "https://api.groq.com/openai/v1";

export interface ToolCall {
  id: string;
  name: string;
  /** JSON-encoded arguments, exactly as the model produced them. */
  arguments: string;
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | {
      role: "assistant";
      content: string;
      tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolDefinition {
  type: "function";
  function: { name: string; description: string; parameters: object };
}

export type ChatEvent = { type: "text"; text: string } | { type: "tool_call"; call: ToolCall };

export class GroqError extends Error {
  readonly status: number;

  constructor(status: number, body: string) {
    super(`Groq request failed (${status}): ${body.slice(0, 300)}`);
    this.status = status;
  }
}

/** Every model is over its free-tier limit; `waitSeconds` until one frees up. */
export class RateLimitError extends Error {
  readonly waitSeconds: number;

  constructor(waitSeconds: number) {
    super(`Groq rate limit reached; try again in ${waitSeconds}s`);
    this.waitSeconds = waitSeconds;
  }
}

/** Longest we will silently wait for a limit to reset before giving up. */
const MAX_SILENT_WAIT_SECONDS = 8;
/**
 * A stalled connection must not leave Jarvis silently "listening": by default
 * Node waits up to five minutes for a reply. These bound every request.
 */
const TRANSCRIBE_TIMEOUT_MS = 20_000;
/** Until the first piece of a reply arrives. */
const FIRST_REPLY_TIMEOUT_MS = 30_000;
/** Between pieces of a streamed reply. */
const STREAM_GAP_TIMEOUT_MS = 20_000;

/** The language service didn't answer in time (as opposed to the user cancelling). */
export class GroqTimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`${what} took longer than ${ms / 1000} seconds`);
    this.name = "GroqTimeoutError";
  }
}

/**
 * An abort signal that fires when `outer` does, or when `touch()` hasn't been
 * called for `ms`. The timeout carries a GroqTimeoutError so it can be told
 * apart from the user cancelling.
 */
function watchdog(outer: AbortSignal | undefined, what: string, ms: number) {
  const timeout = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const touch = (next = ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => timeout.abort(new GroqTimeoutError(what, next)), next);
  };
  touch();
  const signal = outer ? AbortSignal.any([outer, timeout.signal]) : timeout.signal;
  return {
    signal,
    touch,
    done: () => clearTimeout(timer),
    /** The timeout error if that's what stopped the request, else the original error. */
    explain: (err: unknown) => (timeout.signal.aborted && !outer?.aborted ? timeout.signal.reason : err),
  };
}

/**
 * Seconds until a rate limit resets, from `retry-after` ("12") or Groq's
 * reset headers ("31.34s", "1m2.5s"). Defaults to a few seconds.
 */
export function retryDelaySeconds(headers: Headers): number {
  const retryAfter = Number(headers.get("retry-after"));
  if (retryAfter > 0) return Math.ceil(retryAfter);

  const reset = headers.get("x-ratelimit-reset-tokens") ?? headers.get("x-ratelimit-reset-requests");
  const match = reset?.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?$/);
  if (match && reset) {
    const [, h = "0", m = "0", s = "0"] = match;
    return Math.max(1, Math.ceil(Number(h) * 3600 + Number(m) * 60 + Number(s)));
  }
  return 5;
}

/**
 * Spoken replies should start fast, so keep hidden reasoning short and out
 * of the reply. Each model family takes different options for that.
 */
export function reasoningOptions(model: string): Record<string, string | boolean> {
  if (model.startsWith("openai/gpt-oss")) return { reasoning_effort: "low", include_reasoning: false };
  return { reasoning_format: "hidden" };
}

const sleep = (seconds: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, seconds * 1000);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });

/**
 * Turns server-sent event lines from a streamed completion into events.
 * Tool call arguments can arrive split across chunks, so calls are only
 * emitted once the stream finishes.
 */
export class ChatStreamParser {
  private calls = new Map<number, ToolCall>();
  private done = false;
  private finishReason: string | null = null;

  /** Feeds one line of the SSE stream. */
  push(line: string): ChatEvent[] {
    if (!line.startsWith("data:")) return [];
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      this.done = true;
      return [];
    }

    const json = JSON.parse(payload);
    if (json.error) throw new GroqError(500, JSON.stringify(json.error));
    const choice = json.choices?.[0];
    if (choice?.finish_reason) this.finishReason = choice.finish_reason;
    const delta = choice?.delta;
    if (!delta) return [];

    for (const part of delta.tool_calls ?? []) {
      const index: number = part.index ?? 0;
      const call = this.calls.get(index) ?? { id: "", name: "", arguments: "" };
      if (part.id) call.id = part.id;
      if (part.function?.name) call.name += part.function.name;
      if (part.function?.arguments) call.arguments += part.function.arguments;
      this.calls.set(index, call);
    }

    return delta.content ? [{ type: "text", text: delta.content }] : [];
  }

  get finished(): boolean {
    return this.done;
  }

  /** False when the stream was cut off before the model said it was done. */
  get complete(): boolean {
    return this.done || this.finishReason !== null;
  }

  /** Tool calls collected over the whole stream, in order. */
  toolCalls(): ChatEvent[] {
    return [...this.calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, call]) => ({ type: "tool_call", call }));
  }
}

export interface ChatOptions {
  tools?: ToolDefinition[];
  signal?: AbortSignal;
  temperature?: number;
}

export interface Timeouts {
  transcribe: number;
  firstReply: number;
  streamGap: number;
}

export class GroqClient {
  private apiKey: string;
  private timeouts: Timeouts;

  constructor(apiKey: string, timeouts: Partial<Timeouts> = {}) {
    this.apiKey = apiKey;
    this.timeouts = {
      transcribe: TRANSCRIBE_TIMEOUT_MS,
      firstReply: FIRST_REPLY_TIMEOUT_MS,
      streamGap: STREAM_GAP_TIMEOUT_MS,
      ...timeouts,
    };
  }

  /**
   * Streams the assistant's reply: text as it arrives, then any tool calls.
   * `models` is tried in order: each has its own free-tier quota, so when one
   * is rate limited the next takes over. If all are, waits briefly once.
   */
  async *streamChat(models: string[], messages: ChatMessage[], options: ChatOptions = {}): AsyncGenerator<ChatEvent> {
    // Groq occasionally ends a stream early with nothing in it. If that
    // happens before anything was produced, ask again, preferring another model.
    for (let attempt = 0; attempt < 2; attempt++) {
      const order = attempt === 0 || models.length < 2 ? models : [...models.slice(1), models[0]];
      let produced = false;
      for await (const event of this.streamOnce(order, messages, options)) {
        if (event.type === "incomplete") {
          if (produced) return;
          break;
        }
        produced = true;
        yield event;
      }
      if (produced) return;
      console.warn("[groq] stream ended before any reply; retrying");
    }
    throw new GroqError(502, "the model returned an empty reply twice");
  }

  private async *streamOnce(
    models: string[],
    messages: ChatMessage[],
    options: ChatOptions,
  ): AsyncGenerator<ChatEvent | { type: "incomplete" }> {
    const guard = watchdog(options.signal, "The language model", this.timeouts.firstReply);
    try {
      yield* this.streamGuarded(models, messages, options, guard);
    } catch (err) {
      throw guard.explain(err);
    } finally {
      guard.done();
    }
  }

  private async *streamGuarded(
    models: string[],
    messages: ChatMessage[],
    options: ChatOptions,
    guard: ReturnType<typeof watchdog>,
  ): AsyncGenerator<ChatEvent | { type: "incomplete" }> {
    const res = await this.withFallback(models, guard.signal, (model) =>
      fetch(`${BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages,
          tools: options.tools?.length ? options.tools : undefined,
          stream: true,
          temperature: options.temperature ?? 0.6,
          max_completion_tokens: 1024,
          ...reasoningOptions(model),
        }),
        signal: guard.signal,
      }),
    );
    if (!res.body) throw new GroqError(res.status, "empty response");
    guard.touch(this.timeouts.streamGap);

    const parser = new ChatStreamParser();
    const decoder = new TextDecoder();
    let pending = "";
    for await (const bytes of res.body) {
      guard.touch(this.timeouts.streamGap);
      pending += decoder.decode(bytes, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        yield* parser.push(line);
      }
      if (parser.finished) break;
    }
    const calls = parser.toolCalls();
    yield* calls;
    if (!parser.complete && calls.length === 0) yield { type: "incomplete" };
  }

  /** Transcribes 16 kHz mono PCM. */
  /**
   * `prompt` primes Whisper with words it should expect ("RAM", "Spotify",
   * the user's city), which it would otherwise hear as "rum" or "Spockify".
   */
  async transcribe(model: string, pcm: Buffer, signal?: AbortSignal, prompt?: string): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(pcmToWav(pcm))], { type: "audio/wav" }), "utterance.wav");
    form.append("model", model);
    form.append("language", "en");
    form.append("response_format", "json");
    if (prompt) form.append("prompt", prompt);

    const guard = watchdog(signal, "Transcribing what you said", this.timeouts.transcribe);
    try {
      const res = await this.withFallback([model], guard.signal, () =>
        fetch(`${BASE_URL}/audio/transcriptions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.apiKey}` },
          body: form,
          signal: guard.signal,
        }),
      );
      const data = (await res.json()) as { text?: string };
      return data.text?.trim() ?? "";
    } catch (err) {
      throw guard.explain(err);
    } finally {
      guard.done();
    }
  }

  private async withFallback(
    models: string[],
    signal: AbortSignal | undefined,
    request: (model: string) => Promise<Response>,
  ): Promise<Response> {
    let shortestWait = Infinity;
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const model of models) {
        const res = await request(model);
        if (res.ok) {
          if (model !== models[0] || attempt > 0) console.warn(`[groq] answered by ${model}`);
          return res;
        }
        if (res.status !== 429) throw new GroqError(res.status, await res.text());

        const wait = retryDelaySeconds(res.headers);
        await res.body?.cancel();
        console.warn(`[groq] ${model} rate limited, resets in ${wait}s`);
        shortestWait = Math.min(shortestWait, wait);
      }
      if (attempt > 0 || shortestWait > MAX_SILENT_WAIT_SECONDS) break;
      await sleep(shortestWait, signal);
    }
    throw new RateLimitError(shortestWait);
  }
}
