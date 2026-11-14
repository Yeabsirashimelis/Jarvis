import { pcmToWav } from "./wav.ts";

const BASE_URL = "https://api.groq.com/openai/v1";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export class GroqError extends Error {
  readonly status: number;

  constructor(status: number, body: string) {
    super(`Groq request failed (${status}): ${body.slice(0, 300)}`);
    this.status = status;
  }
}

export class GroqClient {
  private apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  /** Streams the assistant's reply as text deltas. */
  async *streamChat(model: string, messages: ChatMessage[], signal?: AbortSignal): AsyncGenerator<string> {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages,
        stream: true,
        temperature: 0.6,
        max_completion_tokens: 512,
        // Spoken replies should start fast; keep the model's hidden reasoning short.
        reasoning_effort: "low",
        include_reasoning: false,
      }),
      signal,
    });
    if (!res.ok || !res.body) throw new GroqError(res.status, await res.text());

    const decoder = new TextDecoder();
    let pending = "";
    for await (const bytes of res.body) {
      pending += decoder.decode(bytes, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") return;

        const delta = JSON.parse(payload).choices?.[0]?.delta?.content;
        if (delta) yield delta;
      }
    }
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
