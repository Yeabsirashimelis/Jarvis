import { test } from "node:test";
import assert from "node:assert/strict";
import type { Embedder } from "../memory/embedder.ts";
import { selectPassages, splitPassages } from "./passages.ts";

const VOCAB = ["salary", "pay", "culture", "hours", "founded", "office", "weather"];
const embedder: Embedder = {
  async embed(text) {
    const t = text.toLowerCase();
    const v = new Float32Array(VOCAB.map((w) => (t.includes(w) ? 1 : 0)));
    const n = Math.hypot(...v) || 1;
    return v.map((x) => x / n);
  },
};

test("groups paragraphs into passages under the size limit", () => {
  const text = ["a".repeat(300), "b".repeat(300), "c".repeat(300)].join("\n\n");
  const passages = splitPassages(text, 700);
  assert.equal(passages.length, 2);
  assert.ok(passages.every((p) => p.length <= 700));
});

test("picks the passages about the question and cites their source", async () => {
  const filler = " ".padEnd(400, "x");
  const pages = [
    { url: "a", title: "A", text: `The company was founded in 2019.${filler}\n\nThe weather in the city is mild.${filler}` },
    { url: "b", title: "B", text: `Employees say the culture is friendly.${filler}\n\nPay is above average.${filler}` },
  ];
  const picked = await selectPassages("What is the culture and pay like?", pages, embedder, { limit: 4 });
  assert.deepEqual(picked.map((p) => p.source), [2, 2]);
  assert.ok(picked.every((p) => /culture|pay/i.test(p.text)));
});

test("limits how many passages come from one page", async () => {
  const pages = [
    { url: "a", title: "A", text: Array.from({ length: 6 }, (_, i) => `Salary note ${i} ${"x".repeat(650)}`).join("\n\n") },
    { url: "b", title: "B", text: "Pay is reviewed every year." },
  ];
  const picked = await selectPassages("salary and pay", pages, embedder, { limit: 5, perSource: 2 });
  assert.equal(picked.filter((p) => p.source === 1).length, 2);
  assert.ok(picked.some((p) => p.source === 2));
});
