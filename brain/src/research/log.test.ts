import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResearchLog } from "./log.ts";

const report = (question: string) => ({ question, verdict: "v", markdown: "m", sources: [] });

test("returns the report added most recently", async () => {
  const log = new ResearchLog();
  log.add(report("first"));
  log.add(report("second"));
  assert.equal((await log.latest())?.question, "second");
});

test("loads the newest saved report after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-research-"));
  try {
    writeFileSync(join(dir, "2026-11-13-09-00-older.json"), JSON.stringify(report("older")));
    writeFileSync(join(dir, "2026-11-14-15-14-newer.json"), JSON.stringify(report("newer")));
    writeFileSync(join(dir, "2026-11-14-15-14-newer.html"), "<html></html>");
    assert.equal((await new ResearchLog(dir).latest())?.question, "newer");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("has nothing when no research was ever saved", async () => {
  assert.equal(await new ResearchLog(join(tmpdir(), "does-not-exist-jarvis")).latest(), undefined);
});
