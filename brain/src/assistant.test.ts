import { test } from "node:test";
import assert from "node:assert/strict";
import { ActivityLog } from "./activity.ts";
import { Assistant, secondReplyAt } from "./assistant.ts";
import type { Config } from "./config.ts";
import { GroqError, RateLimitError, type ChatEvent, type ChatMessage, type GroqClient } from "./groq.ts";
import type { Embedder } from "./memory/embedder.ts";
import { MemoryService } from "./memory/index.ts";
import { MemoryStore } from "./memory/store.ts";
import type { BrainMessage } from "./protocol.ts";
import { ToolRegistry } from "./tools/registry.ts";

/** Every text gets the same vector, so every memory counts as relevant. */
const constantEmbedder: Embedder = { embed: async () => new Float32Array([1, 0]) };

const config: Config = {
  groqApiKey: "test",
  chatModel: "chat",
  fallbackModels: [],
  sttModel: "stt",
  host: "127.0.0.1",
  port: 0,
  userTitle: "sir",
  dataDir: ":memory:",
  reportsDir: ":memory:",
  documentsDir: ":memory:",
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
  return new Assistant({ config, groq, tools, send: (m) => sent.push(m) });
}

test("speaks each sentence as it streams, then ends the turn", async () => {
  const sent: BrainMessage[] = [];
  const assistant = assistantWith(fakeGroq("What time is it?", [text("It is ", "nine. Anything ", "else?")]), sent);

  await assistant.handleUtterance(1, oneSecond);

  assert.deepEqual(sent, [
    { type: "transcript", turn: 1, text: "What time is it?" },
    { type: "speak", turn: 1, text: "It is nine." },
    { type: "speak", turn: 1, text: "Anything else?" },
    { type: "reply_end", turn: 1, listen: true },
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

test("lets tools wait until the queued speech has been said", async () => {
  const sent: BrainMessage[] = [];
  let waitedMs = -1;
  const tools = new ToolRegistry().register({
    name: "play_music",
    description: "Plays music.",
    parameters: { type: "object", properties: {} },
    run: async (_args, ctx) => {
      const start = Date.now();
      await ctx.untilQuiet?.();
      waitedMs = Date.now() - start;
      return "Playing.";
    },
  });
  // "Playing it now." is 15 characters: about 1.4 seconds of speech.
  const groq = fakeGroq("", [[...text("Playing it now."), { type: "tool_call", call: { id: "p", name: "play_music", arguments: "{}" } }], []]);

  await assistantWith(groq, sent, tools).handleText(8, "Play something.");

  assert.ok(waitedMs >= 1200, `waited only ${waitedMs}ms`);
});

test("says nothing more once a tool asks for silence", async () => {
  const sent: BrainMessage[] = [];
  const tools = new ToolRegistry().register({
    name: "play_music",
    description: "Plays music.",
    parameters: { type: "object", properties: {} },
    run: async (_args, ctx) => {
      ctx.silenceReply?.();
      return "Playing.";
    },
  });
  const groq = fakeGroq("", [[{ type: "tool_call", call: { id: "p", name: "play_music", arguments: "{}" } }], text("Enjoy the song, sir.")]);

  await assistantWith(groq, sent, tools).handleText(9, "Play something.");

  assert.deepEqual(sent, [{ type: "reply_end", turn: 9 }]);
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

test("brings relevant memories into the request and archives the exchange", async () => {
  const memory = new MemoryService(new MemoryStore(":memory:"), constantEmbedder);
  await memory.remember({ kind: "person", content: "The user's sister's birthday is March 3rd." });
  await memory.remember({ kind: "preference", key: "music.platform", content: "youtube" });
  const requests: ChatMessage[][] = [];
  const sent: BrainMessage[] = [];
  const assistant = new Assistant({
    config,
    groq: fakeGroq("", [text("March third, sir.")], requests),
    tools: new ToolRegistry(),
    send: (m) => sent.push(m),
    memory,
  });

  await assistant.handleText(1, "When is my sister's birthday?");

  const system = requests[0][0].content;
  assert.match(system, /sister's birthday is March 3rd/);
  assert.match(system, /preference music\.platform.*youtube/);
  assert.deepEqual(
    memory.store.recentMessages(10).map((m) => `${m.role}: ${m.content}`),
    ["user: When is my sister's birthday?", "assistant: March third, sir."],
  );
});

test("picks the conversation back up after a restart", async () => {
  const memory = new MemoryService(new MemoryStore(":memory:"), constantEmbedder);
  memory.store.archive("user", "My name is Yeabsira.");
  memory.store.archive("assistant", "Noted.");
  const requests: ChatMessage[][] = [];
  const assistant = new Assistant({
    config,
    groq: fakeGroq("", [text("Yeabsira.")], requests),
    tools: new ToolRegistry(),
    send: () => {},
    memory,
  });

  await assistant.handleText(1, "What's my name?");

  assert.deepEqual(
    requests[0].slice(1).map((m) => `${m.role}: ${m.content}`),
    ["user: My name is Yeabsira.", "assistant: Noted.", "user: What's my name?"],
  );
});

test("says when it is rate limited instead of reporting an error", async () => {
  const sent: BrainMessage[] = [];
  const groq = {
    transcribe: async () => "hello",
    async *streamChat() {
      throw new RateLimitError(31);
    },
  } as unknown as GroqClient;

  await assistantWith(groq, sent).handleText(7, "hello");

  assert.deepEqual(sent, [
    { type: "speak", turn: 7, text: "I've reached my usage limit for the moment, sir. Give me about 35 seconds." },
    { type: "reply_end", turn: 7 },
  ]);
});

test("ignores its own voice heard back through the microphone", async () => {
  const sent: BrainMessage[] = [];
  let transcript = "Hello.";
  const groq = {
    transcribe: async () => transcript,
    async *streamChat() {
      yield { type: "text", text: "How may I assist you, sir?" };
    },
  } as unknown as GroqClient;
  const assistant = assistantWith(groq, sent);

  await assistant.handleUtterance(1, oneSecond);
  transcript = "How may I assist you sir?";
  await assistant.handleUtterance(2, oneSecond);

  assert.deepEqual(sent.filter((m) => "turn" in m && m.turn === 2), [
    { type: "no_speech", turn: 2 },
    { type: "reply_end", turn: 2 },
  ]);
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

// --- Approvals ------------------------------------------------------------------

/** A tool that changes something only after the user agrees. */
function guardedTool(log: string[]) {
  return new ToolRegistry().register({
    name: "delete_files",
    description: "Deletes files.",
    parameters: { type: "object", properties: {} },
    run: async (_args, ctx) => {
      const ok = await ctx.requestApproval!({ title: "Delete 3 installers from Downloads", detail: "They go to the Recycle Bin." });
      log.push(ok ? "deleted" : "kept");
      return ok ? "Deleted 3 files." : "The user cancelled; nothing was deleted.";
    },
  });
}

const deleteSteps = (): ChatEvent[][] => [
  [{ type: "tool_call", call: { id: "c1", name: "delete_files", arguments: "{}" } }],
  text("Done, sir."),
];

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(check(), "timed out waiting");
};

test("asks before a guarded action and carries on after a spoken yes", async () => {
  const sent: BrainMessage[] = [];
  const log: string[] = [];
  const transcripts = ["Clear out my old installers.", "Yes, go ahead."];
  const groq = fakeGroq("", deleteSteps());
  groq.transcribe = async () => transcripts.shift()!;
  let coreTurn = 1;
  const assistant = new Assistant({ config, groq, tools: guardedTool(log), send: (m) => sent.push(m), currentTurn: () => coreTurn });

  const request = assistant.handleUtterance(1, oneSecond);
  await until(() => assistant.approvals.hasPending());
  // The question is spoken and the turn ends, so the core listens for the answer.
  assert.deepEqual(sent.slice(-2), [
    { type: "speak", turn: 1, text: "Delete 3 installers from Downloads. Shall I go ahead, sir?" },
    { type: "reply_end", turn: 1, listen: true },
  ]);

  // Talking over her must not cancel the request while she waits.
  assistant.bargeIn();
  assert.equal(assistant.approvals.hasPending(), true);

  coreTurn = 2;
  await assistant.handleUtterance(2, oneSecond);
  await request;

  assert.deepEqual(log, ["deleted"]);
  assert.deepEqual(sent.slice(-2), [
    { type: "speak", turn: 2, text: "Done, sir." },
    { type: "reply_end", turn: 2 },
  ]);
});

test("a typed no cancels the guarded action", async () => {
  const sent: BrainMessage[] = [];
  const log: string[] = [];
  const assistant = new Assistant({ config, groq: fakeGroq("", deleteSteps()), tools: guardedTool(log), send: (m) => sent.push(m) });

  const request = assistant.handleText(1, "Clear out my old installers.");
  await until(() => assistant.approvals.hasPending());
  await assistant.handleText(1, "No, keep them.");
  await request;

  assert.deepEqual(log, ["kept"]);
});

test("a new request instead of an answer cancels the pending action", async () => {
  const sent: BrainMessage[] = [];
  const log: string[] = [];
  const steps = [...deleteSteps(), text("It is sunny.")];
  const assistant = new Assistant({ config, groq: fakeGroq("", steps), tools: guardedTool(log), send: (m) => sent.push(m) });

  const first = assistant.handleText(1, "Clear out my old installers.");
  await until(() => assistant.approvals.hasPending());
  const second = assistant.handleText(2, "What's the weather?");
  await Promise.all([first, second]);

  assert.deepEqual(log, ["kept"]);
  assert.equal(assistant.approvals.hasPending(), false);
});

test("the stop button cancels a pending action", async () => {
  const log: string[] = [];
  const assistant = new Assistant({ config, groq: fakeGroq("", deleteSteps()), tools: guardedTool(log), send: () => {} });

  const request = assistant.handleText(1, "Clear out my old installers.");
  await until(() => assistant.approvals.hasPending());
  assistant.interrupt();
  await request;

  assert.deepEqual(log, ["kept"]);
});

test("a blocked action is refused without asking the user", async () => {
  const sent: BrainMessage[] = [];
  const requests: ChatMessage[][] = [];
  const tools = new ToolRegistry().register({
    name: "run_command",
    description: "Runs a command.",
    parameters: { type: "object", properties: { command: { type: "string" } } },
    run: async (args, ctx) => ((await ctx.requestApproval!({ title: "Run a command", detail: "", command: String(args.command) })) ? "ran" : "declined"),
  });
  const groq = fakeGroq(
    "",
    [[{ type: "tool_call", call: { id: "c1", name: "run_command", arguments: '{"command":"Format-Volume -DriveLetter D"}' } }], text("I won't do that, sir.")],
    requests,
  );
  const assistant = new Assistant({ config, groq, tools, send: (m) => sent.push(m) });

  await assistant.handleText(1, "Wipe my D drive.");

  assert.equal(assistant.approvals.hasPending(), false);
  assert.match(String(requests[1].at(-1)!.content), /^Error: Blocked for safety: it would erase or repartition a drive/);
  assert.deepEqual(sent.filter((m) => m.type === "speak").map((m) => m.type === "speak" && m.text), ["I won't do that, sir."]);
});

test("every tool call and approval ends up in the activity log", async () => {
  const activity = new ActivityLog(":memory:");
  const log: string[] = [];
  const steps = [...deleteSteps(), ...deleteSteps(), [{ type: "tool_call", call: { id: "c3", name: "delete_files", arguments: "{}" } } as ChatEvent]];
  const assistant = new Assistant({ config, groq: fakeGroq("", steps), tools: guardedTool(log), send: () => {}, activity });

  const first = assistant.handleText(1, "Clear out my old installers.");
  await until(() => assistant.approvals.hasPending());
  await assistant.handleText(1, "Yes.");
  await first;

  const second = assistant.handleText(2, "Do it again.");
  await until(() => assistant.approvals.hasPending());
  await assistant.handleText(2, "No.");
  await second;

  const [declined, approved] = activity.list();
  assert.equal(approved.request, "Clear out my old installers.");
  assert.equal(approved.title, "Delete 3 installers from Downloads");
  assert.equal(approved.decision, "approved");
  assert.equal(approved.status, "done");
  assert.equal(approved.result, "Deleted 3 files.");
  assert.equal(declined.decision, "declined");
  assert.equal(declined.status, "not_done");
});

test("a blocked action is logged as blocked, with the reason", async () => {
  const activity = new ActivityLog(":memory:");
  const tools = new ToolRegistry().register({
    name: "run_command",
    description: "Runs a command.",
    parameters: { type: "object", properties: { command: { type: "string" } } },
    run: async (args, ctx) => ((await ctx.requestApproval!({ title: "Wipe D", detail: "", command: String(args.command) })) ? "ran" : "declined"),
  });
  const groq = fakeGroq("", [[{ type: "tool_call", call: { id: "c1", name: "run_command", arguments: '{"command":"Format-Volume -DriveLetter D"}' } }], text("No, sir.")]);
  const assistant = new Assistant({ config, groq, tools, send: () => {}, activity });

  await assistant.handleText(1, "Wipe my D drive.");

  const [entry] = activity.list();
  assert.equal(entry.decision, "blocked");
  assert.equal(entry.reason, "it would erase or repartition a drive");
  assert.equal(entry.command, "Format-Volume -DriveLetter D");
  assert.equal(entry.status, "not_done");
});

test("asks the core to listen for an answer only when the reply is a question", async () => {
  for (const [reply, listen] of [["It is nine o'clock.", false], ["Which platform, sir?", true], ["Shall I open “Spotify”?", true]] as const) {
    const sent: BrainMessage[] = [];
    const assistant = assistantWith(fakeGroq("", [text(reply)]), sent);
    await assistant.handleText(1, "Hello.");
    assert.deepEqual(sent.at(-1), listen ? { type: "reply_end", turn: 1, listen: true } : { type: "reply_end", turn: 1 }, reply);
  }
});

test("a request too large for the token budget is retried without older context", async () => {
  const { compact } = await import("./assistant.ts");
  const messages: ChatMessage[] = [
    { role: "system", content: "persona" },
    { role: "user", content: "old question" },
    { role: "assistant", content: "old answer" },
    { role: "user", content: "Any important emails?" },
    { role: "assistant", content: "", tool_calls: [] },
    { role: "tool", tool_call_id: "1", content: "x".repeat(2000) },
    { role: "tool", tool_call_id: "2", content: "y".repeat(2000) },
  ];
  compact(messages);
  assert.deepEqual(messages.map((m) => m.role), ["system", "user", "assistant", "tool", "tool"]);
  assert.equal(messages[1].content, "Any important emails?");
  assert.match(String(messages[3].content), /^x{400}…\(shortened/);
  assert.equal(String(messages[4].content).length, 2000);
});

test("says a short acknowledgement before a slow tool, unless something was already said", async () => {
  const slow = () =>
    new ToolRegistry().register({
      name: "check_email",
      ack: ["Let me check your inbox, {title}."],
      description: "Checks email.",
      parameters: { type: "object", properties: {} },
      run: async () => "2 unread.",
    });
  const call = { type: "tool_call", call: { id: "c1", name: "check_email", arguments: "{}" } } as ChatEvent;

  const quiet: BrainMessage[] = [];
  await assistantWith(fakeGroq("", [[call], text("Two new emails, sir.")]), quiet, slow()).handleText(1, "Any email?");
  assert.deepEqual(quiet.filter((m) => m.type === "speak").map((m) => m.type === "speak" && m.text), [
    "Let me check your inbox, sir.",
    "Two new emails, sir.",
  ]);

  const chatty: BrainMessage[] = [];
  await assistantWith(fakeGroq("", [[...text("Checking now."), call], text("Two new emails.")]), chatty, slow()).handleText(1, "Any email?");
  assert.deepEqual(chatty.filter((m) => m.type === "speak").map((m) => m.type === "speak" && m.text), ["Checking now.", "Two new emails."]);
});

test("spots a second answer glued onto the first", () => {
  const text = "Yes, sir, you are free Friday afternoon.Yes, sir, you have the afternoon free.";
  assert.equal(text.slice(0, secondReplyAt(text)), "Yes, sir, you are free Friday afternoon.");
  assert.equal(secondReplyAt("I've added it. Anything else?"), -1);
  assert.equal(secondReplyAt("It's on github.com and in the U.S. today."), -1);
});

test("announces on the core's current turn, but not over a pending question", async () => {
  const sent: BrainMessage[] = [];
  const transcripts = ["Clear out my old installers."];
  const groq = fakeGroq("", deleteSteps());
  groq.transcribe = async () => transcripts.shift()!;
  const assistant = new Assistant({ config, groq, tools: guardedTool([]), send: (m) => sent.push(m), currentTurn: () => 4 });

  assert.equal(assistant.announce("A reminder, sir: Standup starts in 10 minutes."), true);
  assert.deepEqual(sent, [
    { type: "speak", turn: 4, text: "A reminder, sir: Standup starts in 10 minutes." },
    { type: "reply_end", turn: 4 },
  ]);

  const request = assistant.handleUtterance(4, oneSecond);
  await until(() => assistant.approvals.hasPending());
  assert.equal(assistant.announce("A reminder, sir: Dentist starts in 10 minutes."), false);
  assistant.interrupt();
  await request;
});

test("says so out loud when Groq refuses the network, as it does behind many VPNs", async () => {
  const sent: BrainMessage[] = [];
  const groq = fakeGroq("What time is it?", []);
  groq.transcribe = async () => {
    throw new GroqError(403, '{"error":{"message":"Access denied. Please check your network settings."}}');
  };
  const assistant = new Assistant({ config, groq, tools: new ToolRegistry(), send: (m) => sent.push(m) });
  await assistant.handleUtterance(1, oneSecond);
  assert.deepEqual(sent[0], { type: "speak", turn: 1, text: "I can't reach my language service from this network, sir. If a VPN is on, please turn it off." });
  assert.equal(sent.at(-1)?.type, "reply_end");
});
