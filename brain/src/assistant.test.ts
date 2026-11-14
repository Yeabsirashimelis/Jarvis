import { test } from "node:test";
import assert from "node:assert/strict";
import { Assistant } from "./assistant.ts";
import type { Config } from "./config.ts";
import type { ChatEvent, ChatMessage, GroqClient } from "./groq.ts";
import type { BrainMessage } from "./protocol.ts";
import { ToolRegistry } from "./tools/registry.ts";

const config: Config = {
  groqApiKey: "test",
  chatModel: "chat",
  sttModel: "stt",
  host: "127.0.0.1",
  port: 0,
  userTitle: "sir",
};

const oneSecond = Buffer.alloc(32_000);

const text = (...deltas: string[]): ChatEvent[] => deltas.map((d) => ({ type: "text", text: d }));

/** Each call to streamChat plays back the next step's events. */
function fakeGroq(transcript: string, steps: ChatEvent[][], requests: ChatMessage[][] = []): GroqClient {
  let step = 0;
  return {
    transcribe: async () => transcript,
    async *streamChat(_model: string, messages: ChatMessage[], options?: { signal?: AbortSignal }) {
      requests.push(structuredClone(messages));
      for (const event of steps[step++] ?? []) {
        await new Promise((r) => setTimeout(r, 5));
        if (options?.signal?.aborted) throw new Error("aborted");
        yield event;
      }
    },
  } as unknown as GroqClient;
}

function assistantWith(groq: GroqClient, sent: BrainMessage[], tools = new ToolRegistry()) {
  return new Assistant(config, groq, tools, (m) => sent.push(m));
}

test("speaks each sentence as it streams, then ends the turn", async () => {
  const sent: BrainMessage[] = [];
  const assistant = assistantWith(fakeGroq("What time is it?", [text("It is ", "nine. Anything ", "else?")]), sent);

  await assistant.handleUtterance(1, oneSecond);

  assert.deepEqual(sent, [
    { type: "transcript", turn: 1, text: "What time is it?" },
    { type: "speak", turn: 1, text: "It is nine." },
    { type: "speak", turn: 1, text: "Anything else?" },
    { type: "reply_end", turn: 1 },
  ]);
});

test("runs requested tools and continues with their results", async () => {
  const sent: BrainMessage[] = [];
  const requests: ChatMessage[][] = [];
  const opened: string[] = [];
  const tools = new ToolRegistry().register({
    name: "open_app",
    description: "Opens an app.",
    parameters: { type: "object", properties: { name: { type: "string" } } },
    run: async (args) => {
      opened.push(String(args.name));
      return "Opened Visual Studio Code.";
    },
  });
  const groq = fakeGroq(
    "Open VS Code.",
    [
      [...text("Opening it now."), { type: "tool_call", call: { id: "c1", name: "open_app", arguments: '{"name":"VS Code"}' } }],
      text("Done, sir."),
    ],
    requests,
  );

  await assistantWith(groq, sent, tools).handleUtterance(5, oneSecond);

  assert.deepEqual(opened, ["VS Code"]);
  assert.deepEqual(
    sent.filter((m) => m.type === "speak").map((m) => (m as { text: string }).text),
    ["Opening it now.", "Done, sir."],
  );
  assert.deepEqual(requests[1].slice(-2), [
    {
      role: "assistant",
      content: "Opening it now.",
      tool_calls: [{ id: "c1", type: "function", function: { name: "open_app", arguments: '{"name":"VS Code"}' } }],
    },
    { role: "tool", tool_call_id: "c1", content: "Opened Visual Studio Code." },
  ]);
});

test("stops looping after too many tool steps", async () => {
  const sent: BrainMessage[] = [];
  const loop: ChatEvent[] = [{ type: "tool_call", call: { id: "x", name: "missing", arguments: "{}" } }];
  const requests: ChatMessage[][] = [];
  const groq = fakeGroq("Do it.", Array.from({ length: 20 }, () => loop), requests);

  await assistantWith(groq, sent).handleUtterance(6, oneSecond);

  assert.equal(requests.length, 6);
  assert.equal(sent.at(-1)?.type, "reply_end");
});

test("reports utterances that are too short", async () => {
  const sent: BrainMessage[] = [];
  await assistantWith(fakeGroq("hi", [text("Hello.")]), sent).handleUtterance(2, Buffer.alloc(100));

  assert.deepEqual(sent, [
    { type: "no_speech", turn: 2 },
    { type: "reply_end", turn: 2 },
  ]);
});

test("reports phantom Whisper transcripts as no speech", async () => {
  const sent: BrainMessage[] = [];
  await assistantWith(fakeGroq("Thank you.", [text("Hello.")]), sent).handleUtterance(3, oneSecond);

  assert.deepEqual(sent, [
    { type: "no_speech", turn: 3 },
    { type: "reply_end", turn: 3 },
  ]);
});

test("interrupt stops the reply without reporting an error", async () => {
  const sent: BrainMessage[] = [];
  const assistant = assistantWith(fakeGroq("Tell me a story.", [text("Once. ", "Upon. ", "A. ", "Time.")]), sent);

  const pending = assistant.handleUtterance(4, oneSecond);
  setTimeout(() => assistant.interrupt(), 12);
  await pending;

  assert.ok(sent.some((m) => m.type === "stop"));
  assert.ok(!sent.some((m) => m.type === "error"));
  assert.ok(!sent.some((m) => m.type === "reply_end"));
});
