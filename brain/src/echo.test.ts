import { test } from "node:test";
import assert from "node:assert/strict";
import { isEcho, RecentSpeech } from "./echo.ts";

const said = ["I'm here to assist with any tasks you have, sir.", "What would you like me to do?"];

test("recognises her own words coming back through the microphone", () => {
  assert.equal(isEcho("I'm here to assist with any tasks you have sir. What would you like me to do?", said), true);
  assert.equal(isEcho("What would you like me to do", said), true);
});

test("lets real requests through, even ones that reuse a few of her words", () => {
  assert.equal(isEcho("Open the calculator.", said), false);
  assert.equal(isEcho("I would like you to play some music", said), false);
  assert.equal(isEcho("Yes", said), false);
  assert.equal(isEcho("What's the weather like?", []), false);
});

test("only remembers recent speech", () => {
  const recent = new RecentSpeech(20_000);
  recent.add("How may I assist you?", 1_000);
  assert.deepEqual(recent.texts(15_000), ["How may I assist you?"]);
  assert.deepEqual(recent.texts(30_000), []);
});
