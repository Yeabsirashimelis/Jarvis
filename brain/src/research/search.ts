/**
 * Web search. Tavily and Serper are proper search APIs with free keys
 * (TAVILY_API_KEY, SERPER_API_KEY in brain/.env); DuckDuckGo's HTML page
 * needs no key but blocks automated use after a few searches, so it is the
 * last resort. Each is tried in turn until one returns results.
 */

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchOptions {
  /** Only results from this site, like "open.spotify.com/track". */
  site?: string;
  /** Only recent results, for news and "latest" questions. */
  recent?: "day" | "week" | "month";
  /** Try this provider first (Serper finds exact Spotify pages best). */
  prefer?: ProviderName;
  max?: number;
}

/** What a search found, plus a direct answer when the provider has one. */
export interface SearchResponse {
  results: SearchResult[];
  answer?: string;
  provider: ProviderName;
}

export type ProviderName = "tavily" | "serper" | "duckduckgo";

interface Provider {
  name: ProviderName;
  available(): boolean;
  search(query: string, options: SearchOptions, signal?: AbortSignal): Promise<Omit<SearchResponse, "provider">>;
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

async function postJson(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const error = new Error(`${new URL(url).hostname} returned ${res.status}: ${(await res.text()).replace(/\s+/g, " ").slice(0, 120)}`);
    (error as Error & { status?: number }).status = res.status;
    throw error;
  }
  return res.json();
}

/**
 * Refused (blocked region, bad key) or out of free searches: these won't fix
 * themselves within seconds, so the provider is skipped for a while rather
 * than costing every search a wasted round trip.
 */
const COOLDOWN_STATUSES = new Set([401, 402, 403, 429, 432, 433]);
const COOLDOWN_MS = 3 * 60 * 60_000;
const resting = new Map<ProviderName, number>();

/** For tests: forget which providers are resting. */
export function resetCooldowns(): void {
  resting.clear();
}

export const tavily: Provider = {
  name: "tavily",
  available: () => Boolean(process.env.TAVILY_API_KEY),
  async search(query, options, signal) {
    const domain = options.site?.split("/")[0];
    const json = await postJson(
      "https://api.tavily.com/search",
      { Authorization: `Bearer ${process.env.TAVILY_API_KEY}` },
      {
        query,
        max_results: options.max ?? 8,
        include_answer: "basic",
        ...(options.recent ? { topic: "news", time_range: options.recent } : {}),
        ...(domain ? { include_domains: [domain] } : {}),
      },
      signal,
    );
    const results: SearchResult[] = (json.results ?? []).map((r: { title?: string; url: string; content?: string }) => ({
      title: r.title ?? r.url,
      url: r.url,
      snippet: (r.content ?? "").replace(/\s+/g, " ").trim(),
    }));
    return { results: options.site ? results.filter((r) => r.url.includes(options.site!)) : results, answer: json.answer || undefined };
  },
};

const SERPER_RECENT = { day: "qdr:d", week: "qdr:w", month: "qdr:m" } as const;

export const serper: Provider = {
  name: "serper",
  available: () => Boolean(process.env.SERPER_API_KEY),
  async search(query, options, signal) {
    const json = await postJson(
      `https://google.serper.dev/${options.recent ? "news" : "search"}`,
      { "X-API-KEY": process.env.SERPER_API_KEY! },
      {
        q: options.site ? `site:${options.site} ${query}` : query,
        num: options.max ?? 8,
        ...(options.recent ? { tbs: SERPER_RECENT[options.recent] } : {}),
      },
      signal,
    );
    const items: { title?: string; link: string; snippet?: string; date?: string }[] = json.organic ?? json.news ?? [];
    const box = json.answerBox;
    return {
      results: items.map((r) => ({ title: r.title ?? r.link, url: r.link, snippet: [r.date, r.snippet].filter(Boolean).join(" — ") })),
      answer: box?.answer ?? box?.snippet ?? json.knowledgeGraph?.description ?? undefined,
    };
  },
};

export const duckduckgo: Provider = {
  name: "duckduckgo",
  available: () => true,
  async search(query, options, signal) {
    const q = options.site ? `site:${options.site} ${query}` : query;
    const recent = options.recent ? `&df=${options.recent[0]}` : "";
    let lastError: unknown;
    // The endpoint sometimes drops a connection or returns an empty page.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}${recent}`, {
          headers: { "User-Agent": "Mozilla/5.0", "Accept-Language": "en" },
          signal,
        });
        if (!res.ok) throw new Error(`search returned ${res.status}`);
        const results = parseResults(await res.text());
        if (results.length > 0) return { results };
        lastError = new Error("search returned no results");
      } catch (err) {
        if (signal?.aborted) throw err;
        lastError = err;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  },
};

const PROVIDERS = [tavily, serper, duckduckgo];

/** Searches with the first provider that has a key and finds something. */
export async function searchWeb(
  query: string,
  options: SearchOptions = {},
  signal?: AbortSignal,
  providers: Provider[] = PROVIDERS,
): Promise<SearchResponse> {
  const order = options.prefer ? [...providers.filter((p) => p.name === options.prefer), ...providers.filter((p) => p.name !== options.prefer)] : providers;
  const problems: string[] = [];
  for (const provider of order) {
    if (!provider.available()) continue;
    if ((resting.get(provider.name) ?? 0) > Date.now()) continue;
    try {
      const found = await provider.search(query, options, signal);
      if (found.results.length > 0 || found.answer) return { ...found, provider: provider.name };
      problems.push(`${provider.name}: no results`);
    } catch (err) {
      if (signal?.aborted) throw err;
      // Out of free searches, a bad key or a blip: the next provider takes over.
      const status = (err as { status?: number }).status;
      if (status && COOLDOWN_STATUSES.has(status)) {
        resting.set(provider.name, Date.now() + COOLDOWN_MS);
        console.warn(`[search] ${provider.name} refused (${status}); skipping it for 3 hours`);
      } else {
        console.warn(`[search] ${provider.name} failed: ${(err as Error).message}`);
      }
      problems.push(`${provider.name}: ${(err as Error).message}`);
    }
  }
  throw new Error(`web search failed (${problems.join("; ")})`);
}

/** Just the results, for research. */
export async function webSearch(query: string, signal?: AbortSignal, options: SearchOptions = {}): Promise<SearchResult[]> {
  return (await searchWeb(query, options, signal)).results;
}
