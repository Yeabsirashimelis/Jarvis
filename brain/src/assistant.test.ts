import { test } from "node:test";
import assert from "node:assert/strict";
import { Assistant } from "./assistant.ts";
import type { Config } from "./config.ts";
import type { GroqClient } from "./groq.ts";
import type { BrainMessage } from "./protocol.ts";

const config: Config = {
  groqApiKey: "test",
  chatModel: "chat",
  sttModel: "stt",
  host: "127.0.0.1",
  port: 0,
  userTitle: "sir",
};

const oneSecond = Buffer.alloc(32_000);

function fakeGroq(transcript: string, deltas: string[]): GroqClient {
  return {
    transcribe: async () => transcript,
    async *streamChat(_model: string, _messages: unknown, options?: { signal?: AbortSignal }) {
      for (const d of deltas) {
        await new Promise((r) => setTimeout(r, 5));
        if (options?.signal?.aborted) throw new Error("aborted");
        yield { type: "text", text: d };
      }
    },
  } as unknown as GroqClient;
}

test("speaks each sentence as it streams, then ends the turn", async () => {
  const sent: BrainMessage[] = [];
  const assistant = new Assistant(config, fakeGroq("What time is it?", ["It is ", "nine. Anything ", "else?"]), (m) => sent.push(m));

  await assistant.handleUtterance(1, oneSecond);

  assert.deepEqual(sent, [
    { type: "transcript", turn: 1, text: "What time is it?" },
    { type: "speak", turn: 1, text: "It is nine." },
    { type: "speak", turn: 1, text: "Anything else?" },
    { type: "reply_end", turn: 1 },
  ]);
});

test("reports utterances that are too short", async () => {
  const sent: BrainMessage[] = [];
  const assistant = new Assistant(config, fakeGroq("hi", ["Hello."]), (m) => sent.push(m));

  await assistant.handleUtterance(2, Buffer.alloc(100));

  assert.deepEqual(sent, [
    { type: "no_speech", turn: 2 },
    { type: "reply_end", turn: 2 },
  ]);
});

test("reports phantom Whisper transcripts as no speech", async () => {
  const sent: BrainMessage[] = [];
  const assistant = new Assistant(config, fakeGroq("Thank you.", ["Hello."]), (m) => sent.push(m));

  await assistant.handleUtterance(3, oneSecond);

  assert.deepEqual(sent, [
    { type: "no_speech", turn: 3 },
    { type: "reply_end", turn: 3 },
  ]);
});

test("interrupt stops the reply without reporting an error", async () => {
  const sent: BrainMessage[] = [];
  const assistant = new Assistant(config, fakeGroq("Tell me a story.", ["Once. ", "Upon. ", "A. ", "Time."]), (m) => sent.push(m));

  const pending = assistant.handleUtterance(4, oneSecond);
  setTimeout(() => assistant.interrupt(), 12);
  await pending;

  assert.ok(sent.some((m) => m.type === "stop"));
  assert.ok(!sent.some((m) => m.type === "error"));
  assert.ok(!sent.some((m) => m.type === "reply_end"));
});
