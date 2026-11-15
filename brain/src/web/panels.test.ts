import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoogleAccounts } from "../google/accounts.ts";
import type { Gmail } from "../google/gmail.ts";
import { newestReport, watchMail, WORTH_A_LOOK, type MailSummary } from "./panels.ts";

test("finds the newest saved research report", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-reports-"));
  try {
    assert.equal(await newestReport(dir), null);
    const report = (question: string, sources: number) => JSON.stringify({ question, verdict: `${question}: yes.`, markdown: "", sources: Array(sources).fill({}) });
    writeFileSync(join(dir, "2026-11-10-0900 acme.json"), report("Is Acme legit?", 3));
    writeFileSync(join(dir, "2026-11-14-2215 widgets.json"), report("Are widgets back?", 7));
    writeFileSync(join(dir, "notes.txt"), "ignored");
    const newest = await newestReport(dir);
    assert.equal(newest?.title, "Are widgets back?");
    assert.equal(newest?.verdict, "Are widgets back?: yes.");
    assert.equal(newest?.sources, 7);
    assert.equal(newest?.file, "2026-11-14-2215 widgets.html");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("counts unread mail worth a look across healthy accounts, and recounts when accounts change", async () => {
  const google = Object.assign(new EventEmitter(), {
    accounts: [
      { email: "a@gmail.com", mail: true, healthy: true },
      { email: "b@gmail.com", mail: true, healthy: true },
      { email: "old@gmail.com", mail: true, healthy: false },
    ],
    status() {
      return { accounts: this.accounts };
    },
  });
  const queries: string[] = [];
  const counts: Record<string, number> = { "a@gmail.com": 3, "b@gmail.com": 2, "old@gmail.com": 99 };
  const gmail = (email: string) => ({ count: async (q: string) => (queries.push(q), counts[email]) }) as unknown as Gmail;
  const seen: (MailSummary | null)[] = [];
  const stop = watchMail(google as unknown as GoogleAccounts, (m) => seen.push(m), { gmail, everyMs: 60_000 });
  try {
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(seen.at(-1)?.unread, 5);
    assert.equal(seen.at(-1)?.accounts, 2);
    assert.ok(queries.every((q) => q === WORTH_A_LOOK));

    google.accounts = [];
    google.emit("changed");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(seen.at(-1), null);
  } finally {
    stop();
  }
});
