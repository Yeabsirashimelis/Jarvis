import { test } from "node:test";
import assert from "node:assert/strict";
import { SentenceChunker } from "./chunker.ts";

function run(deltas: string[]): string[] {
  const chunker = new SentenceChunker();
  const out = deltas.flatMap((d) => chunker.push(d));
  const rest = chunker.flush();
  return rest ? [...out, rest] : out;
}

test("splits on sentence boundaries", () => {
  assert.deepEqual(run(["Hello there. How are", " you? Fine!"]), ["Hello there.", "How are you?", "Fine!"]);
});

test("waits for whitespace before closing a sentence", () => {
  const chunker = new SentenceChunker();
  assert.deepEqual(chunker.push("It costs 3."), []);
  assert.deepEqual(chunker.push("5 dollars. Ok"), ["It costs 3.5 dollars."]);
  assert.equal(chunker.flush(), "Ok");
});

test("does not split on common abbreviations or initials", () => {
  assert.deepEqual(run(["Ask Dr. Banner and J. Rhodes. Now."]), ["Ask Dr. Banner and J. Rhodes.", "Now."]);
});

test("treats newlines as boundaries", () => {
  assert.deepEqual(run(["First line\nSecond line"]), ["First line", "Second line"]);
});

test("flush returns null when empty", () => {
  assert.equal(new SentenceChunker().flush(), null);
});
