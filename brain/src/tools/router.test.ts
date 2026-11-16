import { test } from "node:test";
import assert from "node:assert/strict";
import type { Embedder } from "../memory/embedder.ts";
import { GROUPS, ToolRouter } from "./router.ts";
import { createTools } from "./index.ts";

const groupsOf = (names: Set<string>) =>
  GROUPS.filter((g) => g.name !== "memory" && g.tools.every((t) => names.has(t))).map((g) => g.name);

test("offers the groups a request is about, plus memory", async () => {
  const router = new ToolRouter();
  const cases: [string, string[]][] = [
    ["Any important emails?", ["google"]],
    ["Delete the old installers in Downloads", ["files"]],
    ["How much space is left on my C drive?", ["files", "system"]],
    ["Play Blinding Lights on Spotify", ["music"]],
    ["Will it rain tomorrow?", ["weather"]],
    ["Research Acme Corp and make a PDF", ["research", "files"]],
    ["Open VS Code", ["apps"]],
    ["What's on today?", ["calendar"]],
    ["Am I free Friday afternoon?", ["calendar"]],
    ["Move the dentist to 4", ["calendar"]],
    ["Brief me", ["briefing", "calendar", "google", "weather"]],
  ];
  for (const [request, expected] of cases) {
    const names = await router.select(request);
    assert.ok(names.has("remember"), request);
    for (const group of expected) assert.ok(groupsOf(names).includes(group), `${request} -> ${group} (got ${groupsOf(names)})`);
  }
  assert.deepEqual(groupsOf(await router.select("How are you today?")), []);
  assert.deepEqual(groupsOf(await router.select("Will it rain tomorrow?")), ["weather"]);
});

test("keeps the last request's tools for follow-ups like \"read it\"", async () => {
  const router = new ToolRouter();
  assert.deepEqual(groupsOf(await router.select("Yes, read it")), []);
  assert.deepEqual(groupsOf(await router.select("Yes, read it", "", ["open_email"])), ["google"]);
  // Or borrow the previous exchange's subject when the request has none.
  assert.deepEqual(groupsOf(await router.select("The second one", "Any new email?\nTwo from recruiters.")), ["google"]);
});

test("uses meaning when no keyword matches", async () => {
  // A toy embedder: texts about jackets and weather share a direction.
  const embedder: Embedder = {
    embed: async (text) => (/jacket|weather|rain|cold|umbrella/i.test(text) ? new Float32Array([1, 0]) : new Float32Array([0, 1])),
  };
  const names = await new ToolRouter(embedder).select("Should I bring a jacket?");
  assert.ok(names.has("weather"));
});

test("every real tool belongs to a group", async () => {
  const fake = {} as never;
  const registry = await createTools(
    { chatModel: "m", fallbackModels: [], reportsDir: "D:\\tmp\\x", documentsDir: "D:\\tmp\\x" } as never,
    fake,
    { groq: fake, embedder: fake, google: { status: () => ({ configured: false, accounts: [] }) } as never, baseUrl: "http://x" },
  );
  const grouped = new Set(GROUPS.flatMap((g) => g.tools));
  for (const def of registry.definitions()) assert.ok(grouped.has(def.function.name), `${def.function.name} has no group`);
});

test("a briefing brings along the groups it covers, now and for follow-ups", async () => {
  const router = new ToolRouter();
  assert.deepEqual(groupsOf(await router.select("Good morning")).sort(), ["briefing", "calendar", "google", "weather"]);
  assert.ok((await router.select("Read the second one", "", ["daily_briefing"])).has("read_email_aloud"));
});
