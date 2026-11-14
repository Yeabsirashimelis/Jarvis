/**
 * Web search through DuckDuckGo's HTML results page, which needs no key.
 */

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", "#x27": "'", nbsp: " " };

export function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z#0-9]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m);
}

const stripTags = (html: string) => decodeEntities(html.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

/** Result links point at a DuckDuckGo redirect carrying the real address in `uddg`. */
function realUrl(href: string): string | null {
  const decoded = decodeEntities(href);
  const target = decoded.match(/[?&]uddg=([^&]+)/)?.[1];
  const url = target ? decodeURIComponent(target) : decoded.startsWith("http") ? decoded : null;
  return url && /^https?:\/\//.test(url) ? url : null;
}

export function parseResults(html: string): SearchResult[] {
  const results: SearchResult[] = [];
  const blocks = html.split(/<div class="result results_links/).slice(1);
  for (const block of blocks) {
    if (block.includes("result--ad")) continue;
    const link = block.match(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!link) continue;
    const url = realUrl(link[1]);
    if (!url || /duckduckgo\.com\/y\.js/.test(url)) continue;
    const snippet = block.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/)?.[1] ?? "";
    results.push({ title: stripTags(link[2]), url, snippet: stripTags(snippet) });
  }
  return results;
}

export async function webSearch(query: string, signal?: AbortSignal): Promise<SearchResult[]> {
  let lastError: unknown;
  // The endpoint sometimes drops a connection or returns an empty page.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
        headers: { "User-Agent": "Mozilla/5.0", "Accept-Language": "en" },
        signal,
      });
      if (!res.ok) throw new Error(`search returned ${res.status}`);
      const results = parseResults(await res.text());
      if (results.length > 0) return results;
      lastError = new Error("search returned no results");
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
