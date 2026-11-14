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

/**
 * Turns server-sent event lines from a streamed completion into events.
 * Tool call arguments can arrive split across chunks, so calls are only
 * emitted once the stream finishes.
 */
export class ChatStreamParser {
  private calls = new Map<number, ToolCall>();
  private done = false;

  /** Feeds one line of the SSE stream. */
  push(line: string): ChatEvent[] {
    if (!line.startsWith("data:")) return [];
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      this.done = true;
      return [];
    }

    const delta = JSON.parse(payload).choices?.[0]?.delta;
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
}

export class GroqClient {
  private apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  /** Streams the assistant's reply: text as it arrives, then any tool calls. */
  async *streamChat(model: string, messages: ChatMessage[], options: ChatOptions = {}): AsyncGenerator<ChatEvent> {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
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
        temperature: 0.6,
        max_completion_tokens: 1024,
        // Spoken replies should start fast; keep the model's hidden reasoning short.
        reasoning_effort: "low",
        include_reasoning: false,
      }),
      signal: options.signal,
    });
    if (!res.ok || !res.body) throw new GroqError(res.status, await res.text());

    const parser = new ChatStreamParser();
    const decoder = new TextDecoder();
    let pending = "";
    for await (const bytes of res.body) {
      pending += decoder.decode(bytes, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        yield* parser.push(line);
      }
      if (parser.finished) break;
    }
    yield* parser.toolCalls();
  }

  /** Transcribes 16 kHz mono PCM. */
  async transcribe(model: string, pcm: Buffer, signal?: AbortSignal): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(pcmToWav(pcm))], { type: "audio/wav" }), "utterance.wav");
    form.append("model", model);
    form.append("language", "en");
    form.append("response_format", "json");

    const res = await fetch(`${BASE_URL}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
      signal,
    });
    if (!res.ok) throw new GroqError(res.status, await res.text());

    const data = (await res.json()) as { text?: string };
    return data.text?.trim() ?? "";
  }
}
