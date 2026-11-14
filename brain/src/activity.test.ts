import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityLog, type ActivityEntry } from "./activity.ts";

test("records an action from start to finish", () => {
  const log = new ActivityLog(":memory:");
  const seen: ActivityEntry[] = [];
  log.on("changed", (e) => seen.push(e));

  const id = log.start("open_app", '{"name":"Spotify"}', "Open Spotify.");
  assert.equal(log.get(id)!.status, "running");
  log.finish(id, "Opened Spotify.", false);

  const entry = log.get(id)!;
  assert.equal(entry.status, "done");
  assert.equal(entry.request, "Open Spotify.");
  assert.equal(entry.result, "Opened Spotify.");
  assert.ok(entry.finishedAt);
  assert.deepEqual(seen.map((e) => e.status), ["running", "done"]);
});

test("an action that wasn't approved counts as not done, whatever the tool said", () => {
  const log = new ActivityLog(":memory:");
  for (const decision of ["declined", "expired", "cancelled", "blocked"] as const) {
    const id = log.start("delete_files", "{}", "Clean up.");
    log.decided(id, { title: "Delete 3 files", paths: ["D:\\tmp\\a.txt"] }, decision, decision === "blocked" ? "a drive" : undefined);
    log.finish(id, "Error: Blocked for safety", true);
    const entry = log.get(id)!;
    assert.equal(entry.status, "not_done", decision);
    assert.equal(entry.decision, decision);
    assert.deepEqual(entry.paths, ["D:\\tmp\\a.txt"]);
  }
});

test("lists newest first, pages backwards, and can keep only decided actions", () => {
  const log = new ActivityLog(":memory:");
  const ids = Array.from({ length: 5 }, (_, i) => log.start(`tool${i}`, "{}", null));
  log.decided(ids[1], { title: "Move a file" }, "approved");
  log.decided(ids[3], { title: "Delete a file" }, "declined");

  assert.deepEqual(log.list().map((e) => e.id), [...ids].reverse());
  assert.deepEqual(log.list({ limit: 2, before: ids[3] }).map((e) => e.id), [ids[2], ids[1]]);
  assert.deepEqual(log.list({ decidedOnly: true }).map((e) => e.title), ["Delete a file", "Move a file"]);
});

test("survives a restart, marking actions cut off by it as failed", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-activity-"));
  try {
    const path = join(dir, "activity.db");
    const first = new ActivityLog(path);
    const done = first.start("weather", "{}", "Weather?");
    first.finish(done, "Sunny.", false);
    const cut = first.start("research", "{}", "Research Acme.");
    first.close();

    const second = new ActivityLog(path);
    assert.equal(second.get(done)!.status, "done");
    assert.equal(second.get(cut)!.status, "failed");
    assert.match(second.get(cut)!.result!, /Interrupted/);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
