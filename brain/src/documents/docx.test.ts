import { test } from "node:test";
import assert from "node:assert/strict";
import { strFromU8, unzipSync } from "fflate";
import { markdownToDocx } from "./docx.ts";

async function documentXml(title: string, markdown: string): Promise<string> {
  const buffer = await markdownToDocx(title, markdown);
  return strFromU8(unzipSync(new Uint8Array(buffer))["word/document.xml"]);
}

test("produces a valid Word package with the title and headings", async () => {
  const buffer = await markdownToDocx("Acme Corp", "## Overview\nAcme builds logistics software.");
  const files = unzipSync(new Uint8Array(buffer));
  assert.ok(files["word/document.xml"] && files["[Content_Types].xml"]);

  const xml = strFromU8(files["word/document.xml"]);
  assert.match(xml, /w:pStyle w:val="Title"/);
  assert.match(xml, /Acme Corp/);
  assert.match(xml, /w:pStyle w:val="Heading2"/);
  assert.match(xml, /Acme builds logistics software\./);
});

test("keeps bold and italic text", async () => {
  const xml = await documentXml("T", "Pay is **above average** and hours are *long*.");
  assert.match(xml, /<w:b\/>[\s\S]*above average/);
  assert.match(xml, /<w:i\/>[\s\S]*long/);
});

test("turns Markdown lists into Word bullet and numbered lists", async () => {
  const xml = await documentXml("T", "- First point\n- Second point\n\n1. Step one\n2. Step two");
  assert.equal((xml.match(/<w:numPr>/g) ?? []).length, 4);
  assert.match(xml, /First point[\s\S]*Second point[\s\S]*Step one[\s\S]*Step two/);
});

test("decodes HTML entities and escapes XML", async () => {
  const xml = await documentXml("Q&A", "Salary & benefits <reviewed> yearly.");
  // Word may split a sentence across several runs; compare the joined text.
  const text = [...xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((m) => m[1]).join("");
  assert.match(text, /Salary &amp; benefits &lt;reviewed&gt; yearly\./);
});

test("keeps single line breaks, as in an address block", async () => {
  const xml = await documentXml("Letter", "[Your Address]\n[City]\n[Your Email]");
  const firstParagraph = xml.match(/<w:p>(?:(?!<\/w:p>)[\s\S])*\[Your Address\][\s\S]*?<\/w:p>/)?.[0] ?? "";
  assert.equal((firstParagraph.match(/<w:br\/>/g) ?? []).length, 2);
});
