import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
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

export interface KeyFact {
  label: string;
  value: string;
}

export interface Report {
  question: string;
  /** One or two sentences, meant to be spoken. */
  verdict: string;
  /** The full report body in Markdown, citing sources as [n]. */
  markdown: string;
  sources: Source[];
  /** A few short facts for the report's side panel ("New Year: 11 September"). Older reports have none. */
  keyFacts?: KeyFact[];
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

## Key facts
- <label of one to three words>: <value of a few words, like "11 September" or "1978">
<three to six facts from the excerpts, numbers, dates and names where they exist, no citations and no full sentences; leave the section out if nothing fits>

## Overview
<a short paragraph>

## <two to four further sections with headings that fit the question, e.g. Background, Reputation, Pros and cons, Things to check>

## Uncertainties
<what the sources didn't cover or disagreed on>`;

/** Takes the "## Key facts" list out of the body: "- New Year: 11 September" lines. */
function splitKeyFacts(markdown: string): { markdown: string; keyFacts: KeyFact[] } {
  const section = markdown.match(/^##\s*Key facts[^\n]*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/im);
  if (!section) return { markdown, keyFacts: [] };
  const keyFacts = section[1]
    .split("\n")
    .map((line) => line.match(/^\s*[-*]\s*\**([^:*]{1,40}?)\**\s*:\s*(.+?)\s*$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({ label: m[1].trim(), value: m[2].replace(/\s*\[\d+\]/g, "").trim() }))
    .filter((f) => f.value)
    .slice(0, 8);
  return { markdown: markdown.replace(section[0], "").trim(), keyFacts };
}

/** Splits the writer's output into the spoken verdict, the key facts and the report body. */
export function parseReport(raw: string): { verdict: string; markdown: string; keyFacts: KeyFact[] } {
  // gpt-oss models sometimes cite in their own 【4†】 style.
  const text = raw.replace(/【(\d+)[^】]*】/g, "[$1]");
  const match = text.match(/^\s*VERDICT:\s*(.+?)\s*(?:\n\s*\n|\n(?=#)|$)/s);
  if (!match) {
    const firstParagraph = text.trim().split(/\n\s*\n/)[0].replace(/^#+\s*/, "");
    return { verdict: firstParagraph.replace(/\s*\[\d+\]/g, "").trim(), ...splitKeyFacts(text.trim()) };
  }
  return {
    verdict: match[1].replace(/\s*\[\d+\]/g, "").replace(/\s+/g, " ").trim(),
    ...splitKeyFacts(text.slice(match[0].length).trim()),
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
  const { verdict, markdown, keyFacts } = parseReport(text);

  // Only list the sources the report actually drew on.
  const used = new Set(passages.map((p) => p.source));
  return { question, verdict, markdown, keyFacts, sources: sources.filter((s) => used.has(s.n)) };
}

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

/** "[2]" in the text becomes a small superscript linking to source 2. */
const citations = (html: string) => html.replace(/\[(\d+)\]/g, '<sup class="cite"><a href="#s$1">$1</a></sup>');

/** The body's "## …" sections, each with an anchor for the section tabs. */
function sections(markdown: string): { id: string; title: string; html: string; open: boolean }[] {
  const text = markdown.trim();
  // Text before the first heading becomes an untitled "Overview".
  const startsTitled = text.startsWith("##");
  return text
    .split(/^##\s+/m)
    .filter((p) => p.trim())
    .map((part, i) => {
      const titled = startsTitled || i > 0;
      const newline = part.indexOf("\n");
      const heading = titled ? (newline < 0 ? part : part.slice(0, newline)).trim() : "Overview";
      const body = titled ? (newline < 0 ? "" : part.slice(newline + 1)) : part;
      const open = /^(uncertaint|open question|caveat|limitation)/i.test(heading);
      const title = open ? "Open questions" : heading;
      return { id: `sec-${slug(title)}`, title, html: citations(marked.parse(body) as string), open };
    });
}

/**
 * The report page: the short answer, key facts and sources pinned on the left,
 * the full report on the right. Dark by default, a paper look in light mode
 * (shared with the Command Center), and a clean paper version when printed.
 */
export function renderHtml(report: Report, date = new Date()): string {
  const parts = sections(report.markdown);
  const words = `${report.verdict} ${report.markdown}`.split(/\s+/).length;
  const minutes = Math.max(1, Math.round(words / 220));
  const asked = `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}, ${date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
  const facts = report.keyFacts?.length
    ? `<section class="facts"><h2 class="label">Key facts</h2><dl>${report.keyFacts.map((f) => `<div><dt>${escape(f.label)}</dt><dd>${escape(f.value)}</dd></div>`).join("")}</dl></section>`
    : "";
  const sources = report.sources
    .map((s) => `<li id="s${s.n}"><span class="n">${s.n}</span><a href="${escape(s.url)}" target="_blank" rel="noopener">${escape(s.title)}</a> <span class="host">· ${escape(hostOf(s.url))}</span></li>`)
    .join("");
  const tabs = parts.map((p) => `<a href="#${p.id}">${escape(p.title)}</a>`).join("");
  const body = parts
    .map((p) => `<section id="${p.id}" class="part${p.open ? " open" : ""}"><h2${p.open ? ' class="label"' : ""}>${escape(p.title)}</h2>${p.html}</section>`)
    .join("\n");

  return `<!doctype html>
<html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<title>${escape(report.question)} · Jarvis research</title>
<script>try { document.documentElement.dataset.theme = localStorage.getItem("jarvis-theme") || "dark"; } catch {}</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Instrument+Serif&family=Newsreader:ital,opsz,wght@0,6..72,400;0,6..72,500;1,6..72,400&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400&display=swap" rel="stylesheet">
<style>
:root{color-scheme:dark;--bg:#121314;--side:#17181a;--card:#1f2123;--chip:#1e2022;--line:#26282b;--rule:#3a3c3f;--ring:#2c2e31;--text:#e8e8e6;--body:#d4d5d6;--muted:#a3a5a8;--faint:#8a8c8f;
--display:"Instrument Serif",Georgia,serif;--reading:Inter,system-ui,sans-serif;--head-weight:400;--body-size:17px;--answer-size:17px}
:root[data-theme="light"]{color-scheme:light;--bg:#f6f6f3;--side:#efefea;--card:#fff;--chip:#e6e6e0;--line:#e0e0da;--rule:#1c1c1a;--ring:#d6d6d0;--text:#1c1c1a;--body:#33332f;--muted:#55554f;--faint:#6b6b64;
--display:Newsreader,Georgia,serif;--reading:Newsreader,Georgia,serif;--head-weight:500;--body-size:19px;--answer-size:19px}
*{box-sizing:border-box}html,body{margin:0}
body{background:var(--bg);color:var(--text);font:15px/1.5 Inter,system-ui,sans-serif;display:flex;flex-wrap:wrap;min-height:100vh}
a{color:inherit}a:hover{opacity:.75}
.label{margin:0;font:500 11px Inter,sans-serif;letter-spacing:.16em;text-transform:uppercase;color:var(--faint)}
aside{flex:0 0 min(470px,100%);padding:48px;background:var(--side);border-right:1px solid var(--line);display:flex;flex-direction:column;gap:36px}
@media (min-width:900px){aside{position:sticky;top:0;height:100vh;overflow-y:auto}}
.bar{display:flex;align-items:center;justify-content:space-between;gap:12px}
.wordmark{font:26px "Instrument Serif",Georgia,serif;text-decoration:none}
.actions{display:flex;gap:8px}
.actions button{height:40px;border-radius:10px;cursor:pointer;font:13px Inter,sans-serif}
.theme{width:40px;border:1px solid var(--ring);background:transparent;color:var(--text);display:grid;place-items:center}
.theme svg{width:16px;height:16px}
.print{padding:0 14px;border:0;background:var(--text);color:var(--bg)}
.asked{font:12px "JetBrains Mono",ui-monospace,monospace;color:var(--faint)}
h1{margin:14px 0 0;font:var(--head-weight) 42px/1.1 var(--display);text-wrap:balance}
.answer{display:flex;flex-direction:column;gap:10px;padding:22px;border-radius:14px;background:var(--card);border:1px solid var(--rule)}
.answer .label{color:var(--muted)}
.answer p{margin:0;font:var(--answer-size)/1.6 var(--reading)}
.facts dl{margin:12px 0 0}
.facts dl div{display:flex;justify-content:space-between;gap:16px;padding:12px 0;border-top:1px solid var(--line)}
.facts dl div:first-child{border-top-color:var(--rule)}
.facts dl div:last-child{border-bottom:1px solid var(--line)}
.facts dt{color:var(--muted)}.facts dd{margin:0;text-align:right}
.sources ol{list-style:none;margin:12px 0 0;padding:0;display:flex;flex-direction:column;gap:10px;font-size:13px}
.sources li{line-height:1.4}.sources a{text-decoration:none}
.n{font:12px "JetBrains Mono",monospace;color:var(--faint);margin-right:6px}.host{color:var(--faint)}
main{flex:999 1 520px;min-width:0;padding:64px 72px 120px;display:flex;flex-direction:column;gap:48px}
.tabs{display:flex;flex-wrap:wrap;gap:8px;font-size:13px}
.tabs a{text-decoration:none;padding:7px 12px;border-radius:999px;color:var(--muted)}
.tabs a:first-child{background:var(--chip);color:var(--text)}
.part{max-width:680px;display:flex;flex-direction:column;gap:16px;scroll-margin-top:24px}
.part h2{margin:0;font:var(--head-weight) 30px/1.2 var(--display)}
.part p,.part li{font:var(--body-size)/1.75 var(--reading);color:var(--body);margin:0}
.part ul,.part ol{margin:0;padding:0;list-style:none;counter-reset:item}
.part li{position:relative;padding:14px 0 14px 44px;border-top:1px solid var(--line);counter-increment:item}
.part li:first-child{border-top-color:var(--rule)}.part li:last-child{border-bottom:1px solid var(--line)}
.part li::before{content:counter(item,decimal-leading-zero);position:absolute;left:0;top:18px;font:13px "JetBrains Mono",monospace;color:var(--faint)}
.part strong{font-weight:500;color:var(--text)}
.part.open{padding-top:18px;border-top:1px solid var(--rule);gap:10px}
.part.open .label{color:var(--muted)}
.part.open p,.part.open li{font-style:italic;font-size:16px;color:var(--muted)}
.part.open li{padding-left:0;border:0}.part.open li::before{content:none}
sup.cite{font:11px Inter,sans-serif;margin-left:2px}sup.cite a{color:var(--faint);text-decoration:none}
@media (max-width:700px){aside{padding:28px 20px}main{padding:32px 20px 80px}h1{font-size:34px}}
@media print{
  :root,:root[data-theme]{--bg:#fff;--side:#fff;--card:#fff;--chip:#fff;--line:#ddd;--rule:#1c1c1a;--text:#111;--body:#222;--muted:#555;--faint:#666;
  --display:Newsreader,Georgia,serif;--reading:Newsreader,Georgia,serif;--body-size:12pt;--answer-size:12pt}
  body{display:block}aside{position:static;height:auto;max-width:none;border:0;padding:0 0 24px}
  .actions,.tabs{display:none}main{padding:0;gap:28px}.part,.answer,.facts{max-width:680px}.part{break-inside:avoid-page}
}
</style></head><body>
<aside aria-label="The short answer">
  <div class="bar">
    <a class="wordmark" href="/">Jarvis</a>
    <div class="actions">
      <button type="button" class="theme" id="theme" aria-label="Switch to light mode" title="Switch to light mode"></button>
      <button type="button" class="print" onclick="window.print()">Save as PDF</button>
    </div>
  </div>
  <div>
    <span class="asked">You asked · ${escape(asked)} · ${minutes} min read</span>
    <h1>${escape(report.question)}</h1>
  </div>
  <section class="answer"><h2 class="label">Short answer</h2><p>${escape(report.verdict)}</p></section>
  ${facts}
  <section class="sources"><h2 class="label">${report.sources.length} source${report.sources.length === 1 ? "" : "s"}</h2><ol>${sources}</ol></section>
</aside>
<main>
  <nav class="tabs" aria-label="Sections">${tabs}</nav>
${body}
</main>
<script>
(() => {
  const sun = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/></svg>';
  const moon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z"/></svg>';
  const button = document.getElementById("theme");
  const show = (theme) => {
    document.documentElement.dataset.theme = theme;
    const next = theme === "dark" ? "light" : "dark";
    button.innerHTML = theme === "dark" ? sun : moon;
    button.title = button.ariaLabel = "Switch to " + next + " mode";
  };
  show(document.documentElement.dataset.theme === "light" ? "light" : "dark");
  button.addEventListener("click", () => {
    const theme = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    show(theme);
    try { localStorage.setItem("jarvis-theme", theme); } catch {}
  });
})();
</script>
</body></html>`;
}

/**
 * Renders every saved report again from its .json, so a new design reaches
 * reports written before it. The date comes from the file name's UTC stamp.
 */
export async function rerenderReports(folder: string): Promise<number> {
  const files = await readdir(folder).catch(() => [] as string[]);
  let count = 0;
  for (const file of files.filter((f) => f.endsWith(".json"))) {
    try {
      const report = JSON.parse(await readFile(join(folder, file), "utf8")) as Report;
      const stamp = file.match(/^(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})-/);
      const date = stamp ? new Date(Date.UTC(+stamp[1], +stamp[2] - 1, +stamp[3], +stamp[4], +stamp[5])) : new Date();
      await writeFile(join(folder, file.replace(/\.json$/, ".html")), renderHtml(report, date), "utf8");
      count++;
    } catch {
      // A damaged report keeps its old page.
    }
  }
  return count;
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
