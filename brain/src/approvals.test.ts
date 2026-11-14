import { test } from "node:test";
import assert from "node:assert/strict";
import { Approvals, parseYesNo } from "./approvals.ts";

test("reads spoken answers as yes or no", () => {
  for (const yes of ["Yes.", "yeah go ahead", "Sure, do it", "OK", "Proceed please", "Go for it!"]) assert.equal(parseYesNo(yes), true, yes);
  for (const no of ["No.", "nope", "Cancel that", "Stop!", "Don't do it", "never mind", "Wait"]) assert.equal(parseYesNo(no), false, no);
  for (const other of ["What files?", "Play some music", "I'm not sure", ""]) assert.equal(parseYesNo(other), null, other);
});

test("a request waits for the user's decision", async () => {
  const approvals = new Approvals();
  const seen: string[] = [];
  approvals.on("requested", (r) => seen.push(r.title));
  const decision = approvals.request({ title: "Delete old installers", detail: "14 files" }, new AbortController().signal);

  assert.equal(approvals.hasPending(), true);
  assert.deepEqual(seen, ["Delete old installers"]);
  assert.equal(approvals.resolve(approvals.list()[0].id, true), true);
  assert.equal(await decision, "approved");
  assert.equal(approvals.hasPending(), false);
});

test("a spoken answer resolves the latest request", async () => {
  const approvals = new Approvals();
  const decision = approvals.request({ title: "Move files", detail: "" }, new AbortController().signal);
  assert.equal(approvals.answerLatest(false), true);
  assert.equal(await decision, "declined");
  assert.equal(approvals.answerLatest(true), false);
});

test("no answer in time counts as no", async () => {
  const approvals = new Approvals();
  assert.equal(await approvals.request({ title: "Rename", detail: "" }, new AbortController().signal, 20), "expired");
  assert.equal(approvals.hasPending(), false);
});

test("cancelling the request counts as no", async () => {
  const approvals = new Approvals();
  const controller = new AbortController();
  const decision = approvals.request({ title: "Run command", detail: "" }, controller.signal);
  controller.abort();
  assert.equal(await decision, "cancelled");
});
