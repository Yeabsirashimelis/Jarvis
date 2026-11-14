import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReport, renderHtml, slug } from "./report.ts";

test("separates the spoken verdict from the report body", () => {
  const { verdict, markdown } = parseReport(
    "VERDICT: Acme looks like a stable employer with long hours [2].\n\n## Overview\nAcme builds logistics software [1].",
  );
  assert.equal(verdict, "Acme looks like a stable employer with long hours.");
  assert.equal(markdown, "## Overview\nAcme builds logistics software [1].");
});

test("turns 【n†】 citations into [n]", () => {
  const { verdict, markdown } = parseReport("VERDICT: Fine employer.\n\n## Overview\nGood culture【4†L1-L3】 and awards【3†】.");
  assert.equal(verdict, "Fine employer.");
  assert.equal(markdown, "## Overview\nGood culture[4] and awards[3].");
});

test("falls back to the first paragraph when no verdict line is given", () => {
  const { verdict } = parseReport("Acme is a logistics company [1].\n\n## Details\nMore.");
  assert.equal(verdict, "Acme is a logistics company.");
});

test("renders citations as links to the source list", () => {
  const html = renderHtml(
    {
      question: "Tell me about Acme <Corp>",
      verdict: "Looks fine.",
      markdown: "## Overview\nFounded in 2019 [1].",
      sources: [{ n: 1, title: "Acme - About", url: "https://acme.example/about" }],
    },
    new Date("2026-11-14T18:00:00Z"),
  );
  assert.match(html, /<a class="cite" href="#s1">\[1\]<\/a>/);
  assert.match(html, /<li id="s1">.*href="https:\/\/acme\.example\/about"/);
  assert.match(html, /Tell me about Acme &lt;Corp&gt;/);
});

test("makes safe file names", () => {
  assert.equal(slug("Tell me about Acme Corp, please!"), "tell-me-about-acme-corp-please");
  assert.equal(slug("???"), "report");
});
