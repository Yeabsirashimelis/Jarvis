import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { marked } from "marked";
import type { ChatMessage, GroqClient } from "../groq.ts";
import type { Embedder } from "../memory/embedder.ts";
import { fetchPage, type Page } from "./page.ts";
import { selectPassages, type Passage } from "./passages.ts";
import { webSearch, type SearchResult } from "./search.ts";

export interface Source {
  n: number;
  title: string;
  url: string;
}

export interface Report {
  question: string;
  /** One or two sentences, meant to be spoken. */
  verdict: string;
  /** The full report body in Markdown, citing sources as [n]. */
  markdown: string;
  sources: Source[];
}

export interface ResearchDeps {
  groq: GroqClient;
  models: string[];
  embedder: Embedder;
  signal?: AbortSignal;
}

const PAGES_TO_READ = 6;
// Sites that rarely have readable text for a script, or aren't useful sources.
const SKIP_HOSTS = /(^|\.)(youtube\.com|youtu\.be|facebook\.com|instagram\.com|tiktok\.com|x\.com|twitter\.com|pinterest\.)/;

const WRITER_PROMPT = `You write short research reports for a personal assistant. You are given a question and numbered source excerpts.

Rules:
- Use only the excerpts. If they don't answer something, say so plainly; never fill gaps from guesswork.
- Summarize and paraphrase in your own words. Quote at most a short phrase, and only when the exact wording matters.
- Cite sources inline as [n] after the claims they support.
- Note disagreements between sources and anything that looks outdated.

Format exactly:
VERDICT: <one or two plain sentences answering the question, suitable to be read aloud, no citations>

## Overview
<a short paragraph>

## <two to four further sections with headings that fit the question, e.g. Background, Reputation, Pros and cons, Things to check>

## Uncertainties
<what the sources didn't cover or disagreed on>`;

/** Splits the writer's output into the spoken verdict and the report body. */
export function parseReport(raw: string): { verdict: string; markdown: string } {
  // gpt-oss models sometimes cite in their own 【4†】 style.
  const text = raw.replace(/【(\d+)[^】]*】/g, "[$1]");
  const match = text.match(/^\s*VERDICT:\s*(.+?)\s*(?:\n\s*\n|\n(?=#)|$)/s);
  if (!match) {
    const firstParagraph = text.trim().split(/\n\s*\n/)[0].replace(/^#+\s*/, "");
    return { verdict: firstParagraph.replace(/\s*\[\d+\]/g, "").trim(), markdown: text.trim() };
  }
  return {
    verdict: match[1].replace(/\s*\[\d+\]/g, "").replace(/\s+/g, " ").trim(),
    markdown: text.slice(match[0].length).trim(),
  };
}

function excerpts(passages: Passage[]): string {
  return passages.map((p) => `[${p.source}] ${p.text}`).join("\n\n");
}

async function complete(deps: ResearchDeps, messages: ChatMessage[]): Promise<string> {
  let out = "";
  // Low temperature: a report should stick to the sources, names included.
  for await (const event of deps.groq.streamChat(deps.models, messages, { signal: deps.signal, temperature: 0.2 })) {
    if (event.type === "text") out += event.text;
  }
  return out;
}

/**
 * Searches the web, reads the top pages, keeps the passages that answer the
 * question and has the model write a cited report. Pages that can't be read
 * (many review sites block scripts) are represented by their search snippet.
 */
export async function research(question: string, deps: ResearchDeps): Promise<Report | null> {
  const results = (await webSearch(question, deps.signal)).filter((r) => !SKIP_HOSTS.test(new URL(r.url).hostname));
  const chosen = results.slice(0, PAGES_TO_READ);
  const pages = await Promise.all(chosen.map((r) => fetchPage(r.url, deps.signal).catch(() => null)));

  const docs: Page[] = chosen.map((r: SearchResult, i) => pages[i] ?? { url: r.url, title: r.title, text: r.snippet });
  const sources: Source[] = docs.map((d, i) => ({ n: i + 1, title: d.title || chosen[i].title, url: d.url }));

  const passages = await selectPassages(question, docs, deps.embedder);
  if (passages.length === 0) return null;

  const text = await complete(deps, [
    { role: "system", content: WRITER_PROMPT },
    { role: "user", content: `Question: ${question}\n\nSource excerpts:\n\n${excerpts(passages)}` },
  ]);
  const { verdict, markdown } = parseReport(text);

  // Only list the sources the report actually drew on.
  const used = new Set(passages.map((p) => p.source));
  return { question, verdict, markdown, sources: sources.filter((s) => used.has(s.n)) };
}

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export function renderHtml(report: Report, date = new Date()): string {
  // Citation markers link to the matching source below.
  const body = (marked.parse(report.markdown) as string).replace(/\[(\d+)\]/g, '<a class="cite" href="#s$1">[$1]</a>');
  const sources = report.sources
    .map((s) => `<li id="s${s.n}"><span class="n">${s.n}</span><a href="${escape(s.url)}">${escape(s.title)}</a><small>${escape(new URL(s.url).hostname)}</small></li>`)
    .join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(report.question)} · Jarvis research</title>
<style>
:root{--bg:#08070a;--panel:#16100a;--gold:#ffb255;--soft:#ffd39e;--text:#f4ece2;--muted:#c9b8a4;--line:rgba(255,178,85,.2)}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.65 Inter,system-ui,sans-serif}
main{max-width:760px;margin:0 auto;padding:48px 20px 80px}
.tag{font:600 11px/1 system-ui;letter-spacing:.24em;color:var(--gold)}
h1{font-size:28px;line-height:1.25;margin:12px 0 4px}.date{color:var(--muted);font-size:13px}
.verdict{margin:28px 0;padding:18px 20px;border:1px solid rgba(255,178,85,.45);border-radius:14px;background:rgba(36,24,10,.7);font-size:18px}
h2{font-size:15px;letter-spacing:.12em;text-transform:uppercase;color:var(--soft);margin:36px 0 8px;border-bottom:1px solid var(--line);padding-bottom:6px}
a{color:var(--gold)}a.cite{text-decoration:none;font-size:.8em;vertical-align:super}
ol.sources{list-style:none;padding:0}ol.sources li{display:flex;gap:10px;align-items:baseline;padding:8px 0;border-bottom:1px solid var(--line)}
.n{color:var(--gold);min-width:20px}ol.sources small{color:var(--muted);margin-left:auto;padding-left:12px}
@media print{:root{--bg:#fff;--panel:#fff;--gold:#8a5200;--soft:#8a5200;--text:#1d1a16;--muted:#6b6157;--line:#ddd}.verdict{background:#fff7ec}}
</style></head><body><main>
<div class="tag">JARVIS · RESEARCH</div>
<h1>${escape(report.question)}</h1>
<div class="date">${date.toLocaleString("en-GB", { dateStyle: "long", timeStyle: "short" })}</div>
<div class="verdict">${escape(report.verdict)}</div>
${body}
<h2>Sources</h2>
<ol class="sources">
${sources}
</ol>
</main></body></html>`;
}

export function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || "report"
  );
}

/** Writes the report as an HTML page and returns its path. */
export async function saveReport(report: Report, folder: string, date = new Date()): Promise<string> {
  await mkdir(folder, { recursive: true });
  const stamp = date.toISOString().slice(0, 16).replace(/[:T]/g, "-");
  const base = join(folder, `${stamp}-${slug(report.question)}`);
  await writeFile(`${base}.html`, renderHtml(report, date), "utf8");
  // The raw report, so documents can build on it after a restart.
  await writeFile(`${base}.json`, JSON.stringify(report), "utf8");
  return `${base}.html`;
}
