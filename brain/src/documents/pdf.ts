import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { marked } from "marked";

const run = promisify(execFile);

const EDGE_PATHS = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
];

export function findEdge(): string | null {
  return EDGE_PATHS.find((p) => existsSync(p)) ?? null;
}

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** A clean, print-friendly page: dark text on white with gold accents. */
export function documentHtml(title: string, markdown: string, date = new Date()): string {
  // breaks: single newlines are real line breaks (addresses, signatures).
  const body = marked.parse(markdown, { breaks: true }) as string;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escape(title)}</title>
<style>
@page{size:A4;margin:22mm 20mm}
*{box-sizing:border-box}
body{margin:0;color:#1d1a16;font:11pt/1.6 Calibri,"Segoe UI",Inter,sans-serif;background:#fff}
main{max-width:720px;margin:0 auto;padding:32px 0}
.tag{font:600 8pt/1 "Segoe UI",sans-serif;letter-spacing:.24em;color:#b36b00}
h1{font-size:22pt;line-height:1.2;margin:8px 0 2px}
.date{color:#6b6157;font-size:9pt;margin-bottom:18px;padding-bottom:12px;border-bottom:2px solid #e8a33d}
h2{font-size:13pt;color:#8a5200;margin:22px 0 6px}
h3{font-size:11.5pt;margin:16px 0 4px}
a{color:#8a5200}ul,ol{padding-left:22px}li{margin:3px 0}
blockquote{margin:12px 0;padding:6px 14px;border-left:3px solid #e8a33d;color:#4a433b}
code{font-family:Consolas,monospace;font-size:10pt}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #ddd;padding:6px 8px;text-align:left}
</style></head><body><main>
<div class="tag">PREPARED BY JARVIS</div>
<h1>${escape(title)}</h1>
<div class="date">${date.toLocaleDateString("en-GB", { dateStyle: "long" })}</div>
${body}
</main></body></html>`;
}

/**
 * Prints an HTML file to PDF with Edge in headless mode, which ships with
 * Windows, so no extra software is needed.
 */
export async function htmlFileToPdf(htmlPath: string, pdfPath: string): Promise<void> {
  const edge = findEdge();
  if (!edge) throw new Error("Microsoft Edge was not found, so PDFs can't be made");
  await run(
    edge,
    ["--headless=new", "--disable-gpu", "--no-pdf-header-footer", `--print-to-pdf=${pdfPath}`, `file:///${htmlPath.replace(/\\/g, "/")}`],
    { windowsHide: true, timeout: 60_000 },
  );
  if (!existsSync(pdfPath)) throw new Error("Edge did not produce the PDF");
}

/** Writes the document as HTML next to the PDF and prints it. */
export async function markdownToPdf(title: string, markdown: string, pdfPath: string): Promise<void> {
  const htmlPath = pdfPath.replace(/\.pdf$/i, ".html");
  await writeFile(htmlPath, documentHtml(title, markdown), "utf8");
  await htmlFileToPdf(htmlPath, pdfPath);
}
