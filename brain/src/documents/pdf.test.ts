import { test } from "node:test";
import assert from "node:assert/strict";
import { documentHtml } from "./pdf.ts";

test("renders the Markdown body under an escaped title", () => {
  const html = documentHtml("Q&A <Notes>", "## Overview\n- **Bold** point", new Date("2026-11-14T12:00:00Z"));
  assert.match(html, /<title>Q&amp;A &lt;Notes&gt;<\/title>/);
  assert.match(html, /<h1>Q&amp;A &lt;Notes&gt;<\/h1>/);
  assert.match(html, /<h2>Overview<\/h2>/);
  assert.match(html, /<li><strong>Bold<\/strong> point<\/li>/);
  assert.match(html, /14 November 2026/);
});

test("uses a print-friendly light page", () => {
  const html = documentHtml("T", "x");
  assert.match(html, /@page\{size:A4/);
  assert.match(html, /background:#fff/);
});

test("keeps single line breaks, as in an address block", () => {
  const html = documentHtml("Letter", "[Your Address]\n[City]");
  assert.match(html, /\[Your Address\]<br>\s*\[City\]/);
});
