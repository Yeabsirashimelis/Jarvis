import { test } from "node:test";
import assert from "node:assert/strict";
import type { Embedder } from "../memory/embedder.ts";
import { MemoryService } from "../memory/index.ts";
import { MemoryStore } from "../memory/store.ts";
import { firstVideoId, matchingTracks, musicTools, parsePlatform } from "./music.ts";

test("understands platform names however they are said", () => {
  assert.equal(parsePlatform("YouTube"), "youtube");
  assert.equal(parsePlatform("YouTube Music"), "youtube_music");
  assert.equal(parsePlatform("youtube_music"), "youtube_music");
  assert.equal(parsePlatform("Spotify"), "spotify");
  assert.equal(parsePlatform("my local files"), null);
  assert.equal(parsePlatform("local"), "local");
  assert.equal(parsePlatform(undefined), null);
});

test("finds the first video on a results page", () => {
  const html = '..."videoId":"dQw4w9WgXcQ","thumbnail"..."videoId":"aaaaaaaaaaa"...';
  assert.equal(firstVideoId(html), "dQw4w9WgXcQ");
  assert.equal(firstVideoId("<html>no results</html>"), null);
});

test("matches local tracks by every word of the query", () => {
  const files = ["C:/Music/Coldplay - Yellow.mp3", "C:/Music/Coldplay - Fix You.flac", "C:/Music/notes.txt"];
  assert.deepEqual(matchingTracks(files, "coldplay yellow"), ["C:/Music/Coldplay - Yellow.mp3"]);
  assert.deepEqual(matchingTracks(files, "coldplay").length, 2);
});

test("asks for a platform when none was named or saved", async () => {
  const embedder: Embedder = { embed: async () => new Float32Array([1]) };
  const [playMusic] = musicTools(new MemoryService(new MemoryStore(":memory:"), embedder));

  const result = await playMusic.run({ query: "Coldplay" }, { signal: new AbortController().signal });

  assert.match(result, /Ask the user which one to use/);
  assert.match(result, /music\.platform/);
});
