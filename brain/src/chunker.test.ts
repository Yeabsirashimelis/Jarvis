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

test("keeps a.m./p.m. and other lowercase continuations together", () => {
  assert.deepEqual(run(["It is 3:59 p.m.", " today, sir. Anything", " else?"]), [
    "It is 3:59 p.m. today, sir.",
    "Anything else?",
  ]);
  assert.deepEqual(run(["Bring the suits, gloves, etc. and the car."]), ["Bring the suits, gloves, etc. and the car."]);
});

test("waits for the next word before closing on a dot", () => {
  const chunker = new SentenceChunker();
  assert.deepEqual(chunker.push("It is 9 p.m. "), []);
  assert.deepEqual(chunker.push("Shall I"), ["It is 9 p.m."]);
  assert.equal(chunker.flush(), "Shall I");
});

test("splits sentences the model forgot to space", () => {
  assert.deepEqual(run(["Today will be dry with no rain.Shall I play", " some music?"]), [
    "Today will be dry with no rain.",
    "Shall I play some music?",
  ]);
  assert.deepEqual(run(["Use Node.js and the U.S. Army manual."]), ["Use Node.js and the U.S. Army manual."]);
});

test("treats newlines as boundaries", () => {
  assert.deepEqual(run(["First line\nSecond line"]), ["First line", "Second line"]);
});

test("flush returns null when empty", () => {
  assert.equal(new SentenceChunker().flush(), null);
});
