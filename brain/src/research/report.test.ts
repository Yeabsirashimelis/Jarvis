import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReport, renderHtml, rerenderReports, slug } from "./report.ts";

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
  assert.match(html, /<sup class="cite"><a href="#s1">1<\/a><\/sup>/);
  assert.match(html, /<li id="s1">.*href="https:\/\/acme\.example\/about"/);
  assert.match(html, /Tell me about Acme &lt;Corp&gt;/);
});

test("takes the key facts out of the body for the side panel", () => {
  const { markdown, keyFacts } = parseReport(
    "VERDICT: It lags by seven years.\n\n## Key facts\n- Months: 13\n- **New Year**: 11 September [2]\n- not a fact line\n\n## Overview\nSolar calendar [1].",
  );
  assert.deepEqual(keyFacts, [
    { label: "Months", value: "13" },
    { label: "New Year", value: "11 September" },
  ]);
  assert.equal(markdown, "## Overview\nSolar calendar [1].");
  assert.deepEqual(parseReport("VERDICT: Fine.\n\n## Overview\nText.").keyFacts, []);
});

test("lays the report out as tabs and sections, the uncertainties as open questions", () => {
  const html = renderHtml(
    {
      question: "History of the Ethiopian calendar?",
      verdict: "It grew out of the Egyptian calendar.",
      markdown: "## Overview\nSolar [1].\n\n## Origins and Development\n- **Egyptian roots**: first.\n\n## Uncertainties\nDates are unclear.",
      sources: [{ n: 1, title: "Ethiopian calendar", url: "https://en.wikipedia.org/wiki/Ethiopian_Calendar" }],
      keyFacts: [{ label: "Months", value: "13" }],
    },
    new Date("2026-11-14T17:50:00Z"),
  );
  assert.match(html, /<nav class="tabs"[^>]*><a href="#sec-overview">Overview<\/a><a href="#sec-origins-and-development">Origins and Development<\/a><a href="#sec-open-questions">Open questions<\/a><\/nav>/);
  assert.match(html, /<section id="sec-open-questions" class="part open">/);
  assert.match(html, /<dt>Months<\/dt><dd>13<\/dd>/);
  assert.match(html, /<h2 class="label">Short answer<\/h2><p>It grew out of the Egyptian calendar\.<\/p>/);
  assert.match(html, /· en\.wikipedia\.org/);
  assert.match(html, /1 source</);
});

test("re-renders saved reports in the current design", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-reports-"));
  try {
    const report = { question: "Old one?", verdict: "Yes.", markdown: "## Overview\nText.", sources: [] };
    writeFileSync(join(dir, "2026-11-14-17-50-old-one.json"), JSON.stringify(report));
    writeFileSync(join(dir, "2026-11-14-17-50-old-one.html"), "<old>");
    assert.equal(await rerenderReports(dir), 1);
    const html = readFileSync(join(dir, "2026-11-14-17-50-old-one.html"), "utf8");
    assert.match(html, /<aside aria-label="The short answer">/);
    assert.doesNotMatch(html, /class="facts"/, "no key facts panel for old reports");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("makes safe file names", () => {
  assert.equal(slug("Tell me about Acme Corp, please!"), "tell-me-about-acme-corp-please");
  assert.equal(slug("???"), "report");
});
