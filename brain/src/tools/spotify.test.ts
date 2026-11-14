import { test } from "node:test";
import assert from "node:assert/strict";
import { titleMatches, trackIds } from "./spotify.ts";

const track = (title: string) => ({ title, artist: "Someone", album: "Album", rank: 1 });

test("collects track ids from plain and encoded links", () => {
  const html =
    '<a href="https://open.spotify.com/track/3AJwUDP919kvQ9QcozQPxg">x</a>' +
    '<a href="/l/?uddg=https%3A%2F%2Fopen.spotify.com%2Ftrack%2F0g20LMpRVrmZFRACnymzjB">y</a>' +
    '<a href="https://open.spotify.com/track/3AJwUDP919kvQ9QcozQPxg">again</a>' +
    '<a href="https://open.spotify.com/album/1234567890123456789012">album</a>';
  assert.deepEqual(trackIds(html), ["3AJwUDP919kvQ9QcozQPxg", "0g20LMpRVrmZFRACnymzjB"]);
});

test("accepts oEmbed titles for the same song", () => {
  assert.equal(titleMatches(track("Yellow"), "Yellow"), true);
  assert.equal(titleMatches(track("Tizita"), "Tizita, Mahmoud Ahmed"), true);
  assert.equal(titleMatches(track("Yellow (Live)"), "Yellow"), true);
});

test("rejects a different song", () => {
  assert.equal(titleMatches(track("Tizita"), "Tezeta"), false);
  assert.equal(titleMatches(track("Hello"), "Goodbye"), false);
});
