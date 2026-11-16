import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BriefingOffer, offerText } from "./briefing-offer.ts";
import { briefingTools } from "./tools/briefing.ts";
import type { ToolContext } from "./tools/registry.ts";

test("offers the briefing once a day, in sensible hours, and remembers across restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-brief-"));
  try {
    let now = new Date(2026, 10, 16, 4, 30);
    const offer = new BriefingOffer(dir, () => now);
    assert.equal(offer.due(), false, "too early");
    now = new Date(2026, 10, 16, 8, 0);
    assert.equal(offer.due(), true);
    offer.done();
    assert.equal(offer.due(), false);
    assert.equal(new BriefingOffer(dir, () => now).due(), false, "after a restart");
    now = new Date(2026, 10, 17, 9, 0);
    assert.equal(offer.due(), true, "next day");
    now = new Date(2026, 10, 17, 21, 0);
    assert.equal(offer.due(), false, "too late");
    assert.equal(offerText("sir", new Date(2026, 10, 17, 9)), "By the way, sir, would you like a quick rundown of your day?");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the briefing gathers calendar, mail and weather with the same context, and survives a failing part", async () => {
  const calls: string[] = [];
  const ctx: ToolContext = { signal: new AbortController().signal };
  const run = async (name: string, args: Record<string, unknown>, c: ToolContext) => {
    assert.equal(c, ctx);
    calls.push(`${name} ${JSON.stringify(args)}`);
    if (name === "weather") throw new Error("offline");
    return `${name} result`;
  };
  const morning = briefingTools(run, () => new Date(2026, 10, 16, 8))[0];
  assert.equal(
    await morning.run({}, ctx),
    "It is morning.\n\nCALENDAR:\ncheck_calendar result\n\nEMAIL (newest unread, routine mail included; judge which matter):\ncheck_email result\n\nWEATHER:\nCouldn't check: offline",
  );
  assert.deepEqual(calls, ['check_calendar {"days":1}', "check_email {}", 'weather {"days":1}']);

  calls.length = 0;
  const evening = briefingTools(run, () => new Date(2026, 10, 16, 19))[0];
  assert.match(await evening.run({}, ctx), /^It is evening\.\n\nCALENDAR \(today and tomorrow\):/);
  assert.equal(calls[0], 'check_calendar {"days":2}');
});

test("without a saved city the briefing still comes first", async () => {
  const ctx: ToolContext = { signal: new AbortController().signal };
  const run = async (name: string) =>
    name === "weather" ? "No location given and none saved. Ask the user which city they are in, then save it." : `${name} result`;
  const out = await briefingTools(run, () => new Date(2026, 10, 16, 8))[0].run({}, ctx);
  assert.match(out, /WEATHER:\nNo home city is saved\. Give the rest of the briefing first/);
});

test("the briefing names the part of the day and leaves out mail totals", async () => {
  const ctx: ToolContext = { signal: new AbortController().signal };
  const mail =
    "personal (a@gmail.com): 92 unread emails worth a look from the last 14 days (the newest 10 are listed), plus 62 promotions or social not listed. 5858 unread in the inbox overall.\n- Sara: Interview";
  const run = async (name: string) => (name === "check_email" ? mail : `${name} result`);
  const out = await briefingTools(run, () => new Date(2026, 10, 16, 13, 31))[0].run({}, ctx);
  assert.match(out, /^It is afternoon\./);
  assert.match(out, /EMAIL \(newest unread, routine mail included; judge which matter\):\npersonal \(a@gmail\.com\):\n- Sara: Interview/);
  assert.doesNotMatch(out, /92/);
});
