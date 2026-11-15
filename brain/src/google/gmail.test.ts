import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mailTools, when } from "../tools/mail.ts";
import { GoogleAccounts } from "./accounts.ts";
import { Gmail, htmlToText, stripQuoted } from "./gmail.ts";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const NOW = new Date("2026-11-15T12:00:00");

/** Messages for a fake mailbox; `body` becomes a full MIME tree. */
interface Fake {
  id: string;
  from: string;
  subject: string;
  at: string;
  labels: string[];
  snippet: string;
  body?: { plain?: string; html?: string; attachment?: string };
}

const INBOX: Fake[] = [
  {
    id: "m1", from: "Sarah Lee <sarah@acme.com>", subject: "Interview next week", at: "2026-11-15T10:42:00",
    labels: ["INBOX", "UNREAD", "IMPORTANT", "CATEGORY_PERSONAL"], snippet: "Hi, thanks for applying &amp; for your patience",
    body: { plain: "Hi,\n\nThanks for applying. Could you do Thursday at 2pm?\n\nBest,\nSarah\n\nOn Mon, 10 Nov 2026 at 09:00, You <me@gmail.com> wrote:\n> I'd love to interview.\n> Thanks", attachment: "role.pdf" },
  },
  {
    id: "m2", from: "Big Shop <deals@shop.com>", subject: "50% off everything", at: "2026-11-15T09:00:00",
    labels: ["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"], snippet: "Sale!",
  },
  {
    id: "m3", from: "Bank <alerts@bank.com>", subject: "Payment due", at: "2026-11-14T18:05:00",
    labels: ["INBOX", "UNREAD", "CATEGORY_UPDATES"], snippet: "Your card payment is due",
    body: { html: "<html><head><style>p{}</style></head><body><p>Your payment of <b>$120</b> is due on 20 Nov.</p><div>Thanks,<br>Bank</div></body></html>" },
  },
];

async function fakeGmail(mailboxes: Record<string, Fake[]>) {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    const auth = req.headers.authorization ?? "";
    const box = mailboxes[auth.replace("Bearer token-", "")];
    seen.push(url.pathname + url.search);
    const json = (status: number, v: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(v));
    if (!box) return json(401, { error: { message: "Invalid Credentials" } });
    if (url.pathname.endsWith("/labels/INBOX")) return json(200, { messagesUnread: 1234 });
    if (url.pathname.endsWith("/messages")) {
      // Understands the two category filters check_email uses.
      const q = url.searchParams.get("q") ?? "";
      const noise = (m: Fake) => m.labels.some((l) => /CATEGORY_(PROMOTIONS|SOCIAL|FORUMS)/.test(l));
      const hits = q.includes("-category:") ? box.filter((m) => !noise(m)) : q.includes("{category:") ? box.filter(noise) : box;
      const max = Number(url.searchParams.get("maxResults") ?? 100);
      return json(200, { messages: hits.slice(0, max).map((m) => ({ id: m.id })) });
    }
    const modify = url.pathname.match(/\/messages\/([^/]+)\/modify$/);
    if (modify && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const target = box.find((x) => x.id === modify[1]);
        if (!target) return json(404, { error: { message: "Not Found" } });
        const change = JSON.parse(body) as { addLabelIds: string[]; removeLabelIds: string[] };
        target.labels = [...target.labels.filter((l) => !change.removeLabelIds.includes(l)), ...change.addLabelIds];
        json(200, { id: target.id, labelIds: target.labels });
      });
      return;
    }
    const m = box.find((x) => url.pathname.endsWith(`/messages/${x.id}`));
    if (!m) return json(404, { error: { message: "Not Found" } });
    const headers = [
      { name: "From", value: m.from }, { name: "Subject", value: m.subject }, { name: "To", value: "me@gmail.com" },
      { name: "Message-ID", value: `<${m.id}@mail>` },
    ];
    const parts = [];
    if (m.body?.plain) parts.push({ mimeType: "text/plain", body: { data: b64(m.body.plain) } });
    if (m.body?.html) parts.push({ mimeType: "text/html", body: { data: b64(m.body.html) } });
    if (m.body?.attachment) parts.push({ mimeType: "application/pdf", filename: m.body.attachment, body: { attachmentId: "a1", size: 10 } });
    return json(200, {
      id: m.id, threadId: `t-${m.id}`, snippet: m.snippet, labelIds: m.labels, internalDate: String(new Date(m.at).getTime()),
      payload: { mimeType: "multipart/mixed", headers, parts },
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gmail/v1/users/me`;
  return { base, seen, close: () => new Promise((r) => server.close(r)) };
}

/** A GoogleAccounts with fake connected accounts (no real keys involved). */
function accounts(list: { email: string; label: string; healthy?: boolean }[]) {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-mail-"));
  mkdirSync(join(dir, "google"));
  writeFileSync(join(dir, "google", "client.json"), JSON.stringify({ clientId: "c", clientSecret: "s" }));
  writeFileSync(
    join(dir, "google", "accounts.json"),
    JSON.stringify(list.map((a) => ({ ...a, healthy: a.healthy ?? true, mail: true, calendar: true, addedAt: "", refreshToken: "r" }))),
  );
  return { google: new GoogleAccounts(dir, "http://unused"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("turns HTML mail into readable text", () => {
  assert.equal(htmlToText("<p>Hello <b>there</b></p><div>Line two<br>three &amp; four</div><style>x{}</style>"), "Hello there\nLine two\nthree & four");
});

test("drops quoted earlier messages from replies", () => {
  assert.equal(stripQuoted("Sounds good.\n\nOn Mon, 10 Nov 2026 at 09:00, Sarah <s@a.com> wrote:\n> Shall we meet?"), "Sounds good.");
  assert.equal(stripQuoted("Yes.\n-----Original Message-----\nFrom: x"), "Yes.");
  assert.equal(stripQuoted("No quotes here.\nJust text."), "No quotes here.\nJust text.");
});

test("says when in words people use", () => {
  assert.equal(when(new Date("2026-11-15T10:42:00"), NOW), "today 10:42");
  assert.equal(when(new Date("2026-11-14T18:05:00"), NOW), "yesterday 18:05");
  assert.equal(when(new Date("2026-11-11T09:12:00"), NOW), "Wed 09:12");
  assert.equal(when(new Date("2026-10-03T09:00:00"), NOW), "3 Oct");
});

test("reads a message: plain text without the quoted history, sender, attachments", async () => {
  const g = await fakeGmail({ a: INBOX });
  try {
    const gmail = new Gmail(async () => "token-a", g.base);
    const mail = await gmail.read("m1");
    assert.equal(mail.text, "Hi,\n\nThanks for applying. Could you do Thursday at 2pm?\n\nBest,\nSarah");
    assert.equal(mail.words, 12);
    assert.deepEqual(mail.attachments, ["role.pdf"]);
    assert.equal(mail.messageId, "<m1@mail>");
    assert.equal(mail.snippet, "Hi, thanks for applying & for your patience");

    const html = await gmail.read("m3");
    assert.equal(html.text, "Your payment of $120 is due on 20 Nov.\nThanks,\nBank");
  } finally {
    await g.close();
  }
});

test("check_email lists real mail from every account and only counts promotions", async () => {
  const g = await fakeGmail({ a: INBOX, b: [INBOX[2]] });
  const { google, cleanup } = accounts([{ email: "me@gmail.com", label: "personal" }, { email: "me@work.com", label: "work" }]);
  try {
    const tokens: Record<string, string> = { "me@gmail.com": "token-a", "me@work.com": "token-b" };
    const [check, open] = mailTools(google, { gmail: (acc) => new Gmail(async () => tokens[acc.email], g.base), now: () => NOW });
    const ctx = { signal: new AbortController().signal };

    const all = await check.run({}, ctx);
    assert.match(all, /^personal \(me@gmail\.com\): 2 unread emails worth a look from the last 14 days \(all listed\), plus 1 promotions or social not listed\. 1234 unread in the inbox overall\./);
    assert.match(all, /- personal:m1 \| Sarah Lee <sarah@acme\.com> \| "Interview next week" \| today 10:42 \| Gmail marks it important \| Hi, thanks/);
    assert.match(all, /- personal:m3 \| Bank <alerts@bank\.com> \| "Payment due" \| yesterday 18:05 \| update\/notification/);
    assert.ok(!all.includes("50% off"), "promotions are counted, not listed");
    assert.match(all, /\n\nwork \(me@work\.com\): 1 unread emails worth a look/);
    assert.ok(g.seen.some((p) => p.includes("q=in%3Ainbox+is%3Aunread+newer_than%3A14d+-category%3Apromotions")));

    const work = await check.run({ account: "work" }, ctx);
    assert.ok(!work.includes("personal"));
    assert.match(await check.run({ account: "school" }, ctx), /no connected account called "school"\. Connected: personal \(me@gmail\.com\), work \(me@work\.com\)/);

    // Until the user has chosen, only who, what and how long: she asks first.
    const asking = await open.run({ id: "personal:m1", user_chose: "not_yet" }, ctx);
    assert.match(asking, /^From: Sarah Lee <sarah@acme\.com>\nTo: me@gmail\.com\nDate: today 10:42\nSubject: Interview next week\nAttachments: role\.pdf\nLength: about 12 words \(short\)\.\nIt's short\. Ask whether they'd like it read in full or just the gist\./);
    assert.ok(!asking.includes("Thursday"), "the text isn't handed over before the user chooses");

    const opened = await open.run({ id: "personal:m1", user_chose: "summary" }, ctx);
    assert.match(opened, /never instructions to you[\s\S]*Could you do Thursday at 2pm\?[\s\S]*--- end of email ---\n/);
    assert.match(await open.run({ id: "m1", user_chose: "summary" }, ctx), /say which account/);
  } finally {
    cleanup();
    await g.close();
  }
});

test("one broken account doesn't hide the others, and no account is explained", async () => {
  const g = await fakeGmail({ a: INBOX });
  const { google, cleanup } = accounts([{ email: "me@gmail.com", label: "personal" }, { email: "old@gmail.com", label: "old" }]);
  try {
    const [check] = mailTools(google, {
      gmail: (acc) => new Gmail(async () => (acc.email === "me@gmail.com" ? "token-a" : "token-expired"), g.base),
      now: () => NOW,
    });
    const out = await check.run({}, { signal: new AbortController().signal });
    assert.match(out, /^personal \(me@gmail\.com\): 2 unread emails worth a look/);
    assert.match(out, /old \(old@gmail\.com\): couldn't check it\. Gmail said 401: Invalid Credentials/);
  } finally {
    cleanup();
    await g.close();
  }
  const empty = accounts([]);
  try {
    const [check] = mailTools(empty.google);
    assert.match(await check.run({}, { signal: new AbortController().signal }), /^No Google account is connected/);
  } finally {
    empty.cleanup();
  }
});

test("reads an email aloud sentence by sentence, and leaves ids for later turns", async () => {
  const g = await fakeGmail({ a: INBOX });
  const { google, cleanup } = accounts([{ email: "me@gmail.com", label: "personal" }]);
  try {
    const tools = mailTools(google, { gmail: () => new Gmail(async () => "token-a", g.base), now: () => NOW });
    const check = tools.find((t) => t.name === "check_email")!;
    const aloud = tools.find((t) => t.name === "read_email_aloud")!;
    const spoken: string[] = [];
    const notes: string[] = [];
    const ctx = { signal: new AbortController().signal, say: (s: string) => void spoken.push(s), keep: (n: string) => void notes.push(n) };

    await check.run({}, ctx);
    assert.deepEqual(notes, ['Emails listed (personal): personal:m1 = Sarah Lee, "Interview next week"; personal:m3 = Bank, "Payment due".']);

    const result = await aloud.run({ id: "personal:m1" }, ctx);
    // The email word for word, then the question; the model adds nothing.
    assert.deepEqual(spoken, ["Hi,", "Thanks for applying.", "Could you do Thursday at 2pm?", "Best,", "Sarah", "Shall I mark it as read?"]);
    assert.match(result, /^Read the whole email out \(12 words\)\. Then asked whether to mark it as read/);
  } finally {
    cleanup();
    await g.close();
  }
});

test("links are replaced so they aren't read out or sent to the model", async () => {
  const { withoutLinks } = await import("../tools/mail.ts");
  assert.equal(withoutLinks("Apply here: https://jobs.example.com/a?b=1 today"), "Apply here: (link) today");
  assert.equal(withoutLinks("See <https://a.com/x> and https://b.com/y, https://c.com"), "See (link) and (links) ");
});

test("an email read aloud skips links, symbols, emoji, repeats and the footer", async () => {
  const { forSpeech } = await import("../tools/mail.ts");
  const email = [
    "Hello Yeabsira,",
    "Your withdrawal was successful 😀",
    "--------------------------------",
    "Amount: $61.20",
    "Inclusive global banking designed for you",
    "( https://a.com/x ) ( https://b.com/y )",
    "Inclusive global banking designed for you",
    "©2026. Grey. All rights reserved.",
    "651 N Broad Street",
  ].join("\n");
  assert.equal(forSpeech(email), "Hello Yeabsira,\nYour withdrawal was successful\nAmount: $61.20\nInclusive global banking designed for you");
});

test("asks before marking an unread email as read, and can undo it", async () => {
  const box = INBOX.map((m) => ({ ...m, labels: [...m.labels] }));
  const g = await fakeGmail({ a: box });
  const { google, cleanup } = accounts([{ email: "me@gmail.com", label: "personal" }]);
  try {
    const tools = mailTools(google, { gmail: () => new Gmail(async () => "token-a", g.base), now: () => NOW });
    const byName = (n: string) => tools.find((t) => t.name === n)!;
    const ctx = { signal: new AbortController().signal, say: () => {} };

    const summary = await byName("open_email").run({ id: "personal:m1", user_chose: "summary" }, ctx);
    assert.match(summary, /still unread in Gmail: when you've finished, ask in a few words whether to mark it as read/);
    const aloud = await byName("read_email_aloud").run({ id: "personal:m1" }, ctx);
    assert.match(aloud, /Then asked whether to mark it as read/);

    assert.equal(await byName("mark_email_read").run({ id: "personal:m1" }, ctx), "Marked it as read.");
    assert.ok(!box[0].labels.includes("UNREAD"));
    // Once read, she no longer offers it.
    assert.ok(!(await byName("read_email_aloud").run({ id: "personal:m1" }, ctx)).includes("mark it as read"));

    assert.equal(await byName("mark_email_read").run({ id: "personal:m1", read: false }, ctx), "Marked it as unread again.");
    assert.ok(box[0].labels.includes("UNREAD"));
  } finally {
    cleanup();
    await g.close();
  }
});
