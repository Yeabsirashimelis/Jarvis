import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DECLINED, type ApprovalAsk } from "../approvals.ts";
import { mailTools } from "../tools/mail.ts";
import type { ToolContext } from "../tools/registry.ts";
import { GoogleAccounts } from "./accounts.ts";
import { addressList, addressOf, buildMessage, replySubject } from "./compose.ts";
import { Gmail } from "./gmail.ts";

/** Decodes a message built by buildMessage back into headers and body. */
function parse(raw: string) {
  const [head, encoded] = raw.split("\r\n\r\n");
  const headers = Object.fromEntries(head.split("\r\n").map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 2)]));
  return { headers, body: Buffer.from(encoded.replace(/\r\n/g, ""), "base64").toString("utf8") };
}

test("reads addresses the way people write them", () => {
  assert.equal(addressOf("Sarah Lee <sarah@acme.com>"), "sarah@acme.com");
  assert.equal(addressOf("mailto:a@b.co"), "a@b.co");
  assert.equal(addressOf("Sarah"), null);
  assert.deepEqual(addressList("a@b.com, Sarah <s@acme.com>; a@b.com"), ["a@b.com", "s@acme.com"]);
  assert.deepEqual(addressList(["x@y.org"]), ["x@y.org"]);
  assert.equal(addressList("a@b.com, the recruiter"), null);
});

test("builds a plain-text email, encoding what isn't plain ASCII", () => {
  const raw = buildMessage({ to: ["a@b.com"], cc: ["c@d.com"], subject: "Café meeting ☕", body: "Hi Sarah,\nThursday works.\n\nYeabsira" });
  const { headers, body } = parse(raw);
  assert.equal(headers.To, "a@b.com");
  assert.equal(headers.Cc, "c@d.com");
  assert.match(headers.Subject, /^=\?UTF-8\?B\?/);
  assert.equal(Buffer.from(headers.Subject.slice(10, -2), "base64").toString(), "Café meeting ☕");
  assert.equal(body, "Hi Sarah,\r\nThursday works.\r\n\r\nYeabsira");
});

test("a reply carries the thread headers, and a subject can't smuggle in headers", () => {
  const { headers } = parse(buildMessage({ to: ["a@b.com"], subject: "Hi\r\nBcc: evil@x.com", body: "x", inReplyTo: "<m1@mail>", references: "<m0@mail>" }));
  assert.equal(headers.Subject, "Hi Bcc: evil@x.com");
  assert.equal(headers.Bcc, undefined);
  assert.equal(headers["In-Reply-To"], "<m1@mail>");
  assert.equal(headers.References, "<m0@mail> <m1@mail>");
  assert.equal(replySubject("Interview next week"), "Re: Interview next week");
  assert.equal(replySubject("RE: Interview"), "RE: Interview");
});

// --- The tools, against a fake Gmail ---------------------------------------------

async function fakeGmail() {
  const sent: { raw: string; threadId?: string }[] = [];
  const drafts: { raw: string; threadId?: string }[] = [];
  const labels: Record<string, string[]> = { m1: ["INBOX", "UNREAD"], m2: ["INBOX"] };
  const trashed: string[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    let text = "";
    for await (const c of req) text += c;
    const json = (status: number, v: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(v));
    if (url.pathname.endsWith("/messages/send")) return sent.push(JSON.parse(text)), json(200, { id: "s1", threadId: JSON.parse(text).threadId ?? "t-new" });
    if (url.pathname.endsWith("/drafts")) return drafts.push(JSON.parse(text).message), json(200, { id: "d1" });
    const trash = url.pathname.match(/messages\/(\w+)\/trash$/);
    if (trash) return trashed.push(trash[1]), json(200, {});
    const modify = url.pathname.match(/messages\/(\w+)\/modify$/);
    if (modify) {
      const change = JSON.parse(text);
      labels[modify[1]] = labels[modify[1]].filter((l) => !change.removeLabelIds.includes(l));
      return json(200, {});
    }
    const read = url.pathname.match(/messages\/(\w+)$/);
    if (read) {
      const headers = [
        { name: "From", value: read[1] === "m1" ? "Sarah Lee <sarah@acme.com>" : "News <news@x.com>" },
        { name: "Reply-To", value: read[1] === "m1" ? "" : "replies@x.com" },
        { name: "Subject", value: read[1] === "m1" ? "Interview next week" : "Weekly digest" },
        { name: "Message-ID", value: `<${read[1]}@mail>` },
        { name: "References", value: "<m0@mail>" },
      ];
      return json(200, { id: read[1], threadId: `t-${read[1]}`, labelIds: labels[read[1]], internalDate: "0", payload: { headers, parts: [] } });
    }
    json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, sent, drafts, labels, trashed, close: () => new Promise((r) => server.close(r)) };
}

function setup(accounts: string[], answer: boolean, base: string) {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-send-"));
  mkdirSync(join(dir, "google"));
  writeFileSync(join(dir, "google", "client.json"), JSON.stringify({ clientId: "c", clientSecret: "s" }));
  writeFileSync(
    join(dir, "google", "accounts.json"),
    JSON.stringify(accounts.map((label) => ({ email: `${label}@gmail.com`, label, healthy: true, mail: true, calendar: true, addedAt: "", refreshToken: "r" }))),
  );
  const tools = mailTools(new GoogleAccounts(dir, "http://unused"), { gmail: () => new Gmail(async () => "t", base) });
  const asked: ApprovalAsk[] = [];
  const ctx: ToolContext = {
    signal: new AbortController().signal,
    requestApproval: async (ask) => (asked.push(ask), answer),
    keep: () => {},
  };
  return {
    run: (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.run(args, ctx),
    asked,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("a reply goes to the sender in the same thread, after approval showing the full text", async () => {
  const g = await fakeGmail();
  const s = setup(["personal"], true, g.base);
  try {
    const result = await s.run("send_email", { reply_to: "personal:m1", body: "Hi Sarah,\nThursday afternoon works for me.\n\nYeabsira" });
    assert.equal(result, "Sent to sarah@acme.com from personal.");
    assert.equal(s.asked[0].question, "Shall I send it to Sarah Lee?");
    assert.equal(s.asked[0].title, "Reply to sarah@acme.com: Re: Interview next week");
    assert.match(s.asked[0].detail, /^From: personal@gmail\.com\nTo: sarah@acme\.com\nSubject: Re: Interview next week\n\nHi Sarah,\nThursday afternoon works/);
    assert.equal(g.sent[0].threadId, "t-m1");
    const { headers } = parse(Buffer.from(g.sent[0].raw, "base64url").toString());
    assert.equal(headers["In-Reply-To"], "<m1@mail>");
    // A sender's Reply-To wins over From.
    await s.run("send_email", { reply_to: "personal:m2", body: "Thanks." });
    assert.equal(parse(Buffer.from(g.sent[1].raw, "base64url").toString()).headers.To, "replies@x.com");
  } finally {
    s.cleanup();
    await g.close();
  }
});

test("nothing is sent on a no, and drafts skip the approval", async () => {
  const g = await fakeGmail();
  const s = setup(["personal"], false, g.base);
  try {
    const declined = await s.run("send_email", { to: "boss@work.com", subject: "Leave", body: "Hi, I'd like Friday off." });
    assert.ok(declined.startsWith(DECLINED));
    assert.equal(g.sent.length, 0);
    const drafted = await s.run("send_email", { to: "boss@work.com", subject: "Leave", body: "Hi, I'd like Friday off.", save_as_draft: true });
    assert.match(drafted, /^Saved as a draft in personal.*Nothing was sent\.$/);
    assert.equal(g.drafts.length, 1);
    assert.equal(s.asked.length, 1);
  } finally {
    s.cleanup();
    await g.close();
  }
});

test("asks which account with several, and refuses names that aren't addresses", async () => {
  const g = await fakeGmail();
  const s = setup(["personal", "work"], true, g.base);
  try {
    assert.match(await s.run("send_email", { to: "a@b.com", subject: "Hi", body: "Hi" }), /^Ask the user which account to send from: personal \(personal@gmail\.com\), work/);
    assert.match(await s.run("send_email", { to: "the recruiter", subject: "Hi", body: "Hi", account: "work" }), /isn't a valid email address/);
    assert.match(await s.run("send_email", { subject: "Hi", body: "Hi", account: "work" }), /no recipient/);
    assert.equal(g.sent.length, 0);
    assert.equal(s.asked.length, 0);
  } finally {
    s.cleanup();
    await g.close();
  }
});

test("archives or trashes only after approval, listing what goes", async () => {
  const g = await fakeGmail();
  const s = setup(["personal"], true, g.base);
  try {
    assert.equal(await s.run("tidy_email", { ids: ["personal:m2"], action: "archive" }), "Archived 1 email.");
    assert.deepEqual(g.labels.m2, []);
    assert.equal(await s.run("tidy_email", { ids: ["personal:m1", "personal:m2"], action: "trash" }), "Moved 2 emails to Trash.");
    assert.deepEqual(g.trashed, ["m1", "m2"]);
    assert.equal(s.asked[1].title, "Move 2 emails to Trash");
    assert.match(s.asked[1].detail, /30 days[\s\S]*Sarah Lee: Interview next week\nNews: Weekly digest/);
  } finally {
    s.cleanup();
    await g.close();
  }
});
