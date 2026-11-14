import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";

export interface Page {
  url: string;
  title: string;
  /** Main readable text, paragraphs separated by blank lines. */
  text: string;
}

const MAX_HTML_BYTES = 3_000_000;
const TIMEOUT_MS = 10_000;

/**
 * Pulls the readable content out of a web page, the way a browser's reader
 * view does: article text without menus, ads, cookie banners or scripts.
 */
export function extractText(html: string, url: string): Page | null {
  const { document } = parseHTML(html);
  const fallbackTitle = document.querySelector("title")?.textContent?.trim() ?? url;

  const article = new Readability(document as unknown as Document, { charThreshold: 200 }).parse();
  // Read the cleaned article block by block: its plain-text form runs
  // paragraphs together ("…goals.We launched…").
  const container = article?.content ? parseHTML(`<html><body>${article.content}</body></html>`).document : document;
  const blocks = [...container.querySelectorAll("p, li, h1, h2, h3, h4, blockquote, td, pre")]
    .map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim())
    .filter((p) => p.length > 30);
  const text = [...new Set(blocks)].join("\n\n");
  if (text.length < 200) return null;
  return { url, title: article?.title?.trim() || fallbackTitle, text };
}

/** Downloads and extracts a page; returns null for anything unreadable. */
export async function fetchPage(url: string, signal?: AbortSignal): Promise<Page | null> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36",
      "Accept-Language": "en",
    },
    redirect: "follow",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch(() => null);
  if (!res?.ok || !res.headers.get("content-type")?.includes("html")) return null;

  const html = (await res.text()).slice(0, MAX_HTML_BYTES);
  return extractText(html, res.url || url);
}
