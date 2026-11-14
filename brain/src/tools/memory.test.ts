import { test } from "node:test";
import assert from "node:assert/strict";
import type { Embedder } from "../memory/embedder.ts";
import { MemoryService } from "../memory/index.ts";
import { MemoryStore } from "../memory/store.ts";
import { memoryTools } from "./memory.ts";
import { ToolRegistry } from "./registry.ts";

// Bag-of-words vectors: enough to rank memories that share words.
const VOCAB = ["sister", "birthday", "job", "acme", "interview", "music", "youtube"];
const wordEmbedder: Embedder = {
  async embed(text) {
    const words = text.toLowerCase();
    const v = new Float32Array(VOCAB.map((w) => (words.includes(w) ? 1 : 0)));
    const norm = Math.hypot(...v) || 1;
    return v.map((x) => x / norm);
  },
};

function setup() {
  const memory = new MemoryService(new MemoryStore(":memory:"), wordEmbedder);
  const registry = new ToolRegistry().register(...memoryTools(memory));
  const ctx = { signal: new AbortController().signal };
  const call = (name: string, args: object) => registry.call({ id: "t", name, arguments: JSON.stringify(args) }, ctx);
  return { memory, call };
}

test("remembers and recalls by relevance", async () => {
  const { call } = setup();
  await call("remember", { kind: "person", content: "The user's sister's birthday is March 3rd." });
  await call("remember", { kind: "event", content: "Acme invited the user to a job interview." });

  const found = await call("recall", { query: "when is my sister's birthday" });
  assert.match(found.split("\n")[0], /sister's birthday is March 3rd/);
});

test("refuses to store secrets", async () => {
  const { call, memory } = setup();
  const result = await call("remember", { kind: "fact", content: "My bank password is tiger77" });

  assert.match(result, /^Not saved/);
  assert.equal(memory.store.active().length, 0);
});

test("updates and forgets memories by id", async () => {
  const { call, memory } = setup();
  await call("remember", { kind: "event", content: "Acme invited the user to a job interview." });
  assert.equal(await call("remember", { kind: "fact", content: "The user got the job at Acme.", replaces: 1 }), "Saved as #2, replacing #1.");
  assert.equal(await call("forget", { id: 2 }), "Forgot #2.");
  assert.equal(memory.store.active().length, 0);
});

test("stores preferences by key", async () => {
  const { call, memory } = setup();
  await call("remember", { kind: "preference", key: "music.platform", content: "youtube" });
  assert.equal(memory.store.preference("music.platform"), "youtube");
});

test("asks for a bare value when a preference is written as a sentence", async () => {
  const { call, memory } = setup();
  const result = await call("remember", { kind: "preference", key: "home.location", content: "The user lives in Addis Ababa." });

  assert.match(result, /^Not saved: for a preference, content must be only the value/);
  assert.equal(memory.store.preference("home.location"), undefined);
  assert.equal(await call("remember", { kind: "preference", key: "home.location", content: "Addis Ababa" }), "Saved as #1.");
});
