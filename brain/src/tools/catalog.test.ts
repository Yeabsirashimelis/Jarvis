import { test } from "node:test";
import assert from "node:assert/strict";
import { pickTrack, type Track } from "./catalog.ts";

const t = (title: string, artist: string, rank: number, album = "Album"): Track => ({ title, artist, album, rank });

// Shaped like a real search for "yellow".
const yellow = [
  t("Yellow", "Coldplay", 971942, "Parachutes"),
  t("Yellow", "Laza Bossa", 701092),
  t("Yellow (Live in Buenos Aires)", "Coldplay", 488017),
  t("Yellow", "L'Allemand", 504165),
  t("Yellow (Live)", "Coldplay", 478612),
];

test("asks when different artists share the requested title", () => {
  const pick = pickTrack("yellow", yellow);
  assert.equal(pick.kind, "ask");
  assert.deepEqual(
    pick.kind === "ask" && pick.options.map((o) => o.artist),
    ["Coldplay", "Laza Bossa", "L'Allemand"],
  );
});

test("plays straight away when the artist is named", () => {
  const pick = pickTrack("yellow coldplay", yellow);
  assert.deepEqual(pick.kind === "play" && [pick.track.title, pick.track.artist], ["Yellow", "Coldplay"]);
});

test("prefers the original over live versions unless asked", () => {
  assert.equal(pickTrack("Yellow Coldplay", yellow).kind === "play" && (pickTrack("Yellow Coldplay", yellow) as { track: Track }).track.title, "Yellow");
  const live = pickTrack("yellow coldplay live", yellow);
  assert.match(live.kind === "play" ? live.track.title : "", /Live/);
});

test("plays the most popular song for an artist on their own", () => {
  const pick = pickTrack("coldplay", [t("Viva La Vida", "Coldplay", 900000), t("Yellow", "Coldplay", 880000), t("Fix You", "Coldplay", 850000)]);
  assert.deepEqual(pick.kind === "play" && pick.track.title, "Viva La Vida");
});

test("plays the top hit for a mood or genre", () => {
  const pick = pickTrack("lofi beats", [t("Snowman", "WYS", 700000), t("Coffee", "Kupla", 650000)]);
  assert.deepEqual(pick.kind === "play" && pick.track.title, "Snowman");
});

test("plays the only well-known song when the others are obscure", () => {
  const pick = pickTrack("tizita", [t("Tizita", "Mahmoud Ahmed", 400000), t("Tizita", "Unknown Band", 20000)]);
  assert.deepEqual(pick.kind === "play" && pick.track.artist, "Mahmoud Ahmed");
});

test("reports when nothing was found", () => {
  assert.deepEqual(pickTrack("zzzz", []), { kind: "none" });
});
