// The conversation failures from the 17 November session, replayed so they can't come back:
// offers that closed the mic, a silent turn, "I approved" cancelling an approval,
// "rum" for RAM, and "I can't" for something she can do.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseYesNo, soundsLikeAnswer } from "./approvals.ts";
import { Assistant, invitesAnswer, isSignOff } from "./assistant.ts";
import type { Config } from "./config.ts";
import type { ChatEvent, ChatMessage, GroqClient, ToolDefinition } from "./groq.ts";
import type { BrainMessage } from "./protocol.ts";
import { ToolRegistry } from "./tools/registry.ts";
import { ToolRouter } from "./tools/router.ts";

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
const say = (...deltas: string[]): ChatEvent[] => deltas.map((d) => ({ type: "text", text: d }));
const call = (name: string, args = "{}"): ChatEvent => ({ type: "tool_call", call: { id: `c-${name}`, name, arguments: args } });

/** Plays back one step per model call and records what each call offered. */
function scriptedGroq(steps: ChatEvent[][], transcripts: string[] = []) {
  const offered: string[][] = [];
  const messages: ChatMessage[][] = [];
  const prompts: (string | undefined)[] = [];
  let step = 0;
  const groq = {
    transcribe: async (_m: string, _pcm: Buffer, _s?: AbortSignal, prompt?: string) => (prompts.push(prompt), transcripts.shift() ?? ""),
    async *streamChat(_models: string[], msgs: ChatMessage[], options?: { tools?: ToolDefinition[] }) {
      offered.push((options?.tools ?? []).map((t) => t.function.name));
      messages.push(structuredClone(msgs));
      for (const event of steps[step++] ?? []) {
        await new Promise((r) => setTimeout(r, 2));
        yield event;
      }
    },
  } as unknown as GroqClient;
  return { groq, offered, messages, prompts };
}

function tools(log: string[] = []) {
  return new ToolRegistry().register(
    { name: "remember", description: "Saves a memory.", parameters: { type: "object", properties: {} }, run: async () => (log.push("remember"), "Saved as #6.") },
    {
      name: "run_powershell",
      description: "Runs PowerShell.",
      parameters: { type: "object", properties: {} },
      run: async (_a, ctx) => {
        const ok = await ctx.requestApproval!({ title: "List top memory-using processes", detail: "Get-Process | Sort-Object WorkingSet" });
        log.push(ok ? "ran" : "declined");
        return ok ? "Ran it. Output: chrome 902 MB" : "The user declined, so nothing was changed.";
      },
    },
  );
}

const ends = (sent: BrainMessage[]) => sent.filter((m) => m.type === "reply_end");
const spoken = (sent: BrainMessage[]) => sent.filter((m) => m.type === "speak").map((m) => (m as { text: string }).text);
const until = async (check: () => boolean) => {
  for (let i = 0; i < 300 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(check(), "timed out waiting");
};

test("offers phrased as statements keep the mic open, plain answers don't", () => {
  // Her actual lines from the session, which closed the mic.
  assert.equal(invitesAnswer("Your system has roughly ninety-six percent of its memory in use.", "If you'd like me to close any programs or investigate further, just say the word."), true);
  assert.equal(invitesAnswer("", "If you'd like me to look at your disk usage, please let me know and I'll run a PowerShell command for you."), true);
  assert.equal(invitesAnswer("", "Would you like a quick rundown of your day?"), true);
  assert.equal(invitesAnswer("Let me know if you need anything else.", "Enjoy!"), true);
  // Plain statements stay closed, so the TV isn't taken for an answer.
  assert.equal(invitesAnswer("", "It is eleven fifty-two in the morning, sir."), false);
  assert.equal(invitesAnswer("You are a Liverpool supporter, sir.", "They play on Saturday at three."), false);
});

test("yes and no are understood however they're said; mixed answers get asked about", () => {
  assert.equal(parseYesNo("I approved."), true);
  assert.equal(parseYesNo("I said yes"), true);
  assert.equal(parseYesNo("Yes, I want to investigate what is using mostly my RAM."), true);
  assert.equal(parseYesNo("no i'm using those processes so no no no"), false);
  assert.equal(parseYesNo("Leave it."), false);
  assert.equal(parseYesNo("I'll let you not run it, okay"), null);
  assert.equal(parseYesNo("What happened?"), null);
  assert.equal(parseYesNo("Can you tell me what the weather in Addis Ababa will be like this weekend please"), null);
  assert.equal(soundsLikeAnswer("I'll let you not run it, okay"), true);
  assert.equal(soundsLikeAnswer("What happened?"), true);
  assert.equal(soundsLikeAnswer("Can you open Spotify and play something by Mahmoud Ahmed"), false);
});

test("a turn where the model says nothing gets one more try, then a plain line", async () => {
  // "I live in Addis Ababa." → remember → (silence). Now the model is asked to answer.
  const s = scriptedGroq([[call("remember")], [], say("Noted, sir. It's twenty-one degrees and clear in Addis Ababa.")]);
  const sent: BrainMessage[] = [];
  await new Assistant({ config, groq: s.groq, tools: tools(), send: (m) => sent.push(m) }).handleText(1, "I live in Addis Ababa.");
  assert.equal(spoken(sent).join(" "), "Noted, sir. It's twenty-one degrees and clear in Addis Ababa.");
  assert.match(String(s.messages[2].at(-1)?.content), /haven't said anything/);

  // And if it still says nothing, she says so herself.
  const quiet = scriptedGroq([[call("remember")], [], []]);
  const sent2: BrainMessage[] = [];
  await new Assistant({ config, groq: quiet.groq, tools: tools(), send: (m) => sent2.push(m) }).handleText(1, "I live in Addis Ababa.");
  assert.deepEqual(spoken(sent2), ["Done, sir."]);
});

test("an unclear answer to an approval asks again instead of cancelling; 'I approved' then runs it", async () => {
  const log: string[] = [];
  const s = scriptedGroq([[call("run_powershell")], say("Chrome is using the most, about nine hundred megabytes, sir.")], [
    "Yes, I want to investigate what is using mostly my RAM.",
    "I'll let you not run it, okay",
    "I approved.",
  ]);
  const sent: BrainMessage[] = [];
  const assistant = new Assistant({ config, groq: s.groq, tools: tools(log), send: (m) => sent.push(m), currentTurn: () => 1 });
  const request = assistant.handleUtterance(1, oneSecond);
  await until(() => assistant.approvals.hasPending());

  await assistant.handleUtterance(1, oneSecond);
  assert.ok(assistant.approvals.hasPending(), "still waiting for a clear answer");
  assert.equal(spoken(sent).at(-1), "Sorry, sir, was that a yes or a no?");
  assert.deepEqual(ends(sent).at(-1), { type: "reply_end", turn: 1, listen: true });

  await assistant.handleUtterance(1, oneSecond);
  await request;
  assert.deepEqual(log, ["ran"]);
  assert.equal(spoken(sent).at(-1), "Chrome is using the most, about nine hundred megabytes, sir.");
});

test("a request whose tools weren't offered asks for that group instead of saying 'I can't'", async () => {
  // "what is eating my rum" matched no tool group, so run_powershell wasn't offered.
  const s = scriptedGroq([[call("more_tools", '{"group":"system"}')], [call("run_powershell")], say("Chrome is using the most, sir.")]);
  const sent: BrainMessage[] = [];
  const assistant = new Assistant({ config, groq: s.groq, tools: tools(), send: (m) => sent.push(m), router: new ToolRouter() });
  assistant.approvals.on("requested", (r) => setTimeout(() => assistant.approvals.resolve(r.id, true), 5));
  await assistant.handleText(1, "I want to know what is eating my rum, I saw it is ninety four percent used");
  assert.ok(s.offered[0].includes("more_tools"));
  assert.ok(!s.offered[0].includes("run_powershell"));
  assert.ok(s.offered[1].includes("run_powershell"), "the system group after more_tools");
  assert.equal(spoken(sent).at(-1), "Chrome is using the most, sir.");
});

test("a failed request is spoken and noted, so it isn't redone by the next one", async () => {
  const { GroqError } = await import("./groq.ts");
  const groq = {
    transcribe: async () => "",
    async *streamChat(): AsyncGenerator<ChatEvent> {
      throw new GroqError(413, "Request too large");
    },
  } as unknown as GroqClient;
  const sent: BrainMessage[] = [];
  await new Assistant({ config, groq, tools: tools(), send: (m) => sent.push(m) }).handleText(1, "What is eating my RAM?");
  assert.equal(spoken(sent)[0], "Sorry, sir, that was too much for me to take in just now. Please ask again in a moment.");
  assert.equal(ends(sent).length, 1);
});

test("a plain thank-you or sign-off is answered directly, never as a cue to redo the last task", async () => {
  for (const t of ["Thanks, that's all.", "Thank you.", "OK thanks", "No, that's it.", "Thank you Jarvis", "That will be all."]) assert.equal(isSignOff(t), true, t);
  for (const t of ["Thanks, now play some music", "Thank you, can you check my email?", "No, open Spotify", "That's all I need to know about the weather tomorrow?"]) assert.equal(isSignOff(t), false, t);

  const s = scriptedGroq([[call("run_powershell")]]);
  const sent: BrainMessage[] = [];
  await new Assistant({ config, groq: s.groq, tools: tools(), send: (m) => sent.push(m) }).handleText(1, "Thanks, that's all.");
  assert.deepEqual(spoken(sent), ["You're welcome, sir."]);
  assert.equal(s.offered.length, 0, "the model isn't asked");
});

test("Whisper is told which words to expect", async () => {
  const s = scriptedGroq([say("Of course, sir.")], ["What is eating my RAM?"]);
  await new Assistant({ config, groq: s.groq, tools: tools(), send: () => {} }).handleUtterance(1, oneSecond);
  assert.match(s.prompts[0] ?? "", /RAM.*Spotify/);
});
