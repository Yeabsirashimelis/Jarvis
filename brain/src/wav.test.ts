import { test } from "node:test";
import assert from "node:assert/strict";
import { durationSeconds, pcmToWav } from "./wav.ts";

test("writes a valid 16 kHz mono header", () => {
  const pcm = Buffer.alloc(32_000);
  const wav = pcmToWav(pcm);

  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16_000);
  assert.equal(wav.readUInt32LE(40), pcm.length);
});

test("computes duration from sample count", () => {
  assert.equal(durationSeconds(Buffer.alloc(32_000)), 1);
});
