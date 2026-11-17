import type { Embedder } from "../memory/embedder.ts";
import { fetchPage, type Page } from "../research/page.ts";
import { selectPassages } from "../research/passages.ts";
import { searchWeb } from "../research/search.ts";
import type { Tool } from "./registry.ts";

const MAX_SOURCES = 5;
const MAX_SNIPPET = 250;
/** Pages read for the facts search snippets often leave out (scores, rates). */
const PAGES_TO_READ = 3;
const MAX_PASSAGES = 4;

const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

export interface LookupDeps {
  search?: typeof searchWeb;
  /** Scores page passages against the question; without it only snippets are used. */
  embedder?: Embedder;
  fetchPage?: (url: string, signal?: AbortSignal) => Promise<Page | null>;
}

/** Quick, spoken answers from the web: scores, prices, dates, "who is", "latest on". */
export function lookupTools(deps: LookupDeps = {}): Tool[] {
  const search = deps.search ?? searchWeb;
  const read = deps.fetchPage ?? fetchPage;
  return [
    {
      name: "web_answer",
      ack: ["Let me look that up.", "One moment, checking the web."],
      description:
        "Looks something up on the web and returns what the top pages say. Use for quick factual or current questions a sentence can answer: scores, prices and exchange rates, dates and times of events, who someone is, the latest on a topic. Write the query the way a person types it into Google, without adding today's date. Use research instead only when the user wants a report.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: 'Like "Arsenal last match result" or "USD to ETB rate".' } },
        required: ["query"],
      },
      async run(args, ctx) {
        const query = String(args.query ?? "").trim();
        if (!query) return "Error: nothing to look up.";
        const found = await search(query, { max: 8 }, ctx.signal);
        const top = found.results.slice(0, MAX_SOURCES);

        let passages: string[] = [];
        if (deps.embedder) {
          const chosen = top.slice(0, PAGES_TO_READ);
          const pages = (await Promise.all(chosen.map((r) => read(r.url, ctx.signal).catch(() => null)))).filter((p): p is Page => p !== null);
          if (pages.length) {
            const picked = await selectPassages(query, pages, deps.embedder, { limit: MAX_PASSAGES, perSource: 2 });
            passages = picked
              // Reference lists ("Archived from the original… Retrieved…") match by name but say nothing.
              .filter((p) => !/\b(Archived from the original|Retrieved \w+ \d)/.test(p.text))
              .map((p) => `- (${host(pages[p.source - 1].url)}) ${p.text}`);
          }
        }
        const snippets = top.map((r) => {
          const text = r.snippet.length > MAX_SNIPPET ? `${r.snippet.slice(0, MAX_SNIPPET)}…` : r.snippet;
          return `- ${r.title} (${host(r.url)}): ${text}`;
        });
        return [
          found.answer ? `Search answer (check it against the sources): ${found.answer}` : "",
          passages.length ? `From the top pages:\n${passages.join("\n")}` : "",
          `Search results:\n${snippets.join("\n")}`,
          "Answer in a sentence or two, with the date if it matters (\"on Saturday\"). If the sources don't say, say so rather than guess.",
        ]
          .filter(Boolean)
          .join("\n\n");
      },
    },
  ];
}
