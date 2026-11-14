import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "./store.ts";

const contents = (store: MemoryStore) => store.active().map((m) => m.content);

test("remembers facts across reopening the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-mem-"));
  const path = join(dir, "memory.db");
  try {
    const first = new MemoryStore(path);
    first.add({ kind: "fact", content: "The user's sister's birthday is March 3rd." });
    first.close();

    const second = new MemoryStore(path);
    assert.deepEqual(contents(second), ["The user's sister's birthday is March 3rd."]);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a correction replaces the old memory but keeps it as history", () => {
  const store = new MemoryStore(":memory:");
  const old = store.add({ kind: "fact", content: "The user is looking for a job." });
  const updated = store.add({ kind: "fact", content: "The user accepted a job at Acme Corp.", replaces: old });

  assert.deepEqual(contents(store), ["The user accepted a job at Acme Corp."]);
  assert.equal(store.get(old)?.content, "The user is looking for a job.");
  assert.notEqual(old, updated);
});

test("a preference with the same key replaces the previous value", () => {
  const store = new MemoryStore(":memory:");
  store.add({ kind: "preference", key: "music.platform", content: "youtube" });
  store.add({ kind: "preference", key: "Music.Platform", content: "spotify" });

  assert.equal(store.preference("music.platform"), "spotify");
  assert.deepEqual(contents(store), ["spotify"]);
});

test("forgetting removes a memory from use", () => {
  const store = new MemoryStore(":memory:");
  const id = store.add({ kind: "fact", content: "Temporary." });

  assert.equal(store.forget(id), true);
  assert.equal(store.forget(id), false);
  assert.deepEqual(contents(store), []);
});

test("stores and returns embeddings", () => {
  const store = new MemoryStore(":memory:");
  const id = store.add({ kind: "fact", content: "x" });
  store.setEmbedding(id, new Float32Array([0.5, -0.25, 1]));

  assert.deepEqual([...store.embedded()[0].vector!], [0.5, -0.25, 1]);
});

test("archives the conversation in order", () => {
  const store = new MemoryStore(":memory:");
  store.archive("user", "one");
  store.archive("assistant", "two");
  store.archive("user", "three");

  assert.deepEqual(
    store.recentMessages(2).map((m) => `${m.role}:${m.content}`),
    ["assistant:two", "user:three"],
  );
});
