import { test } from "node:test";
import assert from "node:assert/strict";
import type { GroqClient } from "../groq.ts";
import type { Embedder } from "../memory/embedder.ts";
import { MemoryService } from "../memory/index.ts";
import { MemoryStore } from "../memory/store.ts";
import { ResearchLog } from "../research/log.ts";
import { documentTools, normalizeHeadings, parseFormat } from "./documents.ts";

test("makes the top heading level of a document ##", () => {
  assert.equal(normalizeHeadings("### Business\ntext\n#### Detail\n## Sources"), "## Business\ntext\n### Detail\n## Sources");
  assert.equal(normalizeHeadings("# Intro\n## Part"), "## Intro\n### Part");
  assert.equal(normalizeHeadings("## Already\n### Fine"), "## Already\n### Fine");
  assert.equal(normalizeHeadings("No headings."), "No headings.");
});

test("understands how people name formats", () => {
  assert.equal(parseFormat("PDF"), "pdf");
  assert.equal(parseFormat("a Word document"), "docx");
  assert.equal(parseFormat("docx"), "docx");
  assert.equal(parseFormat("both pdf and word"), "both");
  assert.equal(parseFormat(undefined), null);
});

function setup() {
  const embedder: Embedder = { embed: async () => new Float32Array([1]) };
  const memory = new MemoryService(new MemoryStore(":memory:"), embedder);
  const [tool] = documentTools({
    groq: {} as GroqClient,
    models: [],
    memory,
    research: new ResearchLog(),
    documentsDir: ":memory:",
  });
  const run = (args: object) => tool.run(args as Record<string, unknown>, { signal: new AbortController().signal });
  return { memory, run };
}

test("asks for a format when none was named or saved", async () => {
  const { run } = setup();
  const result = await run({ title: "Notes", request: "Notes about my week" });
  assert.match(result, /Ask the user: PDF, Word, or both\?/);
  assert.match(result, /documents\.format/);
});

test("says so when asked to build on research that doesn't exist", async () => {
  const { run, memory } = setup();
  await memory.remember({ kind: "preference", key: "documents.format", content: "pdf" });
  const result = await run({ title: "Summary", request: "Summarize the company", use_research: true });
  assert.match(result, /no recent research/);
});
