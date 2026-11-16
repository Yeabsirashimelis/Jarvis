import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatStreamParser, GroqClient, GroqTimeoutError, RateLimitError, retryDelaySeconds } from "./groq.ts";

test("reads how long to wait from rate limit headers", () => {
  assert.equal(retryDelaySeconds(new Headers({ "retry-after": "12" })), 12);
  assert.equal(retryDelaySeconds(new Headers({ "x-ratelimit-reset-tokens": "31.342s" })), 32);
  assert.equal(retryDelaySeconds(new Headers({ "x-ratelimit-reset-tokens": "1m2.5s" })), 63);
  assert.equal(retryDelaySeconds(new Headers()), 5);
});

/** Replaces fetch with canned responses per model, recording which were asked. */
function stubFetch(responses: Record<string, () => Response>): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const model = JSON.parse(String(init.body)).model as string;
    asked.push(model);
    return responses[model]();
  }) as typeof fetch;
  return asked;
}

const limited = (seconds: string) => () => new Response("slow down", { status: 429, headers: { "retry-after": seconds } });
const answer = (text: string) => () =>
  new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`, { status: 200 });

async function collect(models: string[]): Promise<string> {
  let out = "";
  for await (const event of new GroqClient("key").streamChat(models, [{ role: "user", content: "hi" }])) {
    if (event.type === "text") out += event.text;
  }
  return out;
}

test("falls back to the next model when one is rate limited", async () => {
  const realFetch = globalThis.fetch;
  try {
    const asked = stubFetch({ small: limited("30"), large: answer("Hello from the large model.") });
    assert.equal(await collect(["small", "large"]), "Hello from the large model.");
    assert.deepEqual(asked, ["small", "large"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("gives up with the wait time when every model is limited for long", async () => {
  const realFetch = globalThis.fetch;
  try {
    stubFetch({ small: limited("40"), large: limited("25") });
    await assert.rejects(collect(["small", "large"]), (err: unknown) => err instanceof RateLimitError && err.waitSeconds === 25);
  } finally {
    globalThis.fetch = realFetch;
  }
});

const line = (delta: object) => `data: ${JSON.stringify({ choices: [{ delta }] })}`;

test("emits text deltas as they arrive", () => {
  const parser = new ChatStreamParser();
  assert.deepEqual(parser.push(line({ content: "Hello" })), [{ type: "text", text: "Hello" }]);
  assert.deepEqual(parser.push(line({ content: ", sir." })), [{ type: "text", text: ", sir." }]);
  assert.deepEqual(parser.toolCalls(), []);
});

test("assembles tool calls split across chunks", () => {
  const parser = new ChatStreamParser();
  parser.push(line({ tool_calls: [{ index: 0, id: "call_1", function: { name: "open_app", arguments: '{"na' } }] }));
  parser.push(line({ tool_calls: [{ index: 0, function: { arguments: 'me":"VS Code"}' } }] }));
  parser.push(line({ tool_calls: [{ index: 1, id: "call_2", function: { name: "weather", arguments: "{}" } }] }));
  parser.push("data: [DONE]");

  assert.equal(parser.finished, true);
  assert.deepEqual(parser.toolCalls(), [
    { type: "tool_call", call: { id: "call_1", name: "open_app", arguments: '{"name":"VS Code"}' } },
    { type: "tool_call", call: { id: "call_2", name: "weather", arguments: "{}" } },
  ]);
});

test("ignores comments and empty lines", () => {
  const parser = new ChatStreamParser();
  assert.deepEqual(parser.push(""), []);
  assert.deepEqual(parser.push(": keep-alive"), []);
});

test("sends each model family its own reasoning options", async () => {
  const { reasoningOptions } = await import("./groq.ts");
  assert.deepEqual(reasoningOptions("openai/gpt-oss-20b"), { reasoning_effort: "low", include_reasoning: false });
  assert.deepEqual(reasoningOptions("qwen/qwen3.8-27b"), { reasoning_format: "hidden" });
});

test("asks again when a stream ends before saying anything", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = (async () => {
      calls++;
      // First response is cut off: no content, no finish_reason, no [DONE].
      return calls === 1
        ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", content: "" } }] })}\n\n`, { status: 200 })
        : new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "Noted, sir." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { status: 200 });
    }) as typeof fetch;
    let out = "";
    for await (const event of new GroqClient("key").streamChat(["a", "b"], [{ role: "user", content: "hi" }])) {
      if (event.type === "text") out += event.text;
    }
    assert.equal(out, "Noted, sir.");
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a request that never answers times out instead of hanging", async () => {
  const realFetch = globalThis.fetch;
  // A server that accepts the request and then says nothing, until cancelled.
  globalThis.fetch = ((_url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
  try {
    const groq = new GroqClient("key", { transcribe: 100, firstReply: 100 });
    const started = Date.now();
    await assert.rejects(groq.transcribe("whisper", Buffer.alloc(32_000)), (err: Error) => err instanceof GroqTimeoutError && /Transcribing/.test(err.message));
    await assert.rejects(
      (async () => {
        for await (const _ of groq.streamChat(["m"], [{ role: "user", content: "hi" }])) void _;
      })(),
      GroqTimeoutError,
    );
    assert.ok(Date.now() - started < 2000);

    // The user cancelling is not a timeout.
    const controller = new AbortController();
    const pending = groq.transcribe("whisper", Buffer.alloc(32_000), controller.signal);
    controller.abort(new Error("user stopped"));
    await assert.rejects(pending, (err: Error) => !(err instanceof GroqTimeoutError));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a reply that stalls halfway times out too", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'));
        init.signal?.addEventListener("abort", () => controller.error(init.signal!.reason));
      },
    });
    return new Response(body, { status: 200 });
  }) as typeof fetch;
  try {
    const groq = new GroqClient("key", { firstReply: 1000, streamGap: 100 });
    const got: string[] = [];
    await assert.rejects(
      (async () => {
        for await (const e of groq.streamChat(["m"], [{ role: "user", content: "hi" }])) if (e.type === "text") got.push(e.text);
      })(),
      GroqTimeoutError,
    );
    assert.deepEqual(got, ["Hello"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
