import { searchWeb, type SearchOptions } from "../research/search.ts";
import type { Tool } from "./registry.ts";

const MAX_SOURCES = 4;
const MAX_SNIPPET = 300;

const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

/** Quick, spoken answers from the web: scores, prices, dates, "who is", "latest on". */
export function lookupTools(search = searchWeb): Tool[] {
  return [
    {
      name: "web_answer",
      ack: ["Let me look that up.", "One moment, checking the web."],
      description:
        "Looks something up on the web and returns a short answer with its sources. Use for quick factual or current questions a sentence can answer: scores, prices and exchange rates, dates and times of events, who someone is, the latest on a topic. Use research instead only when the user wants a report.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "A search query, specific and with the year or place if it matters." },
          recent: { type: "string", enum: ["day", "week", "month"], description: "Only news from this period, for latest or ongoing things." },
        },
        required: ["query"],
      },
      async run(args, ctx) {
        const query = String(args.query ?? "").trim();
        if (!query) return "Error: nothing to look up.";
        const options: SearchOptions = { max: 6 };
        if (args.recent === "day" || args.recent === "week" || args.recent === "month") options.recent = args.recent;
        const found = await search(query, options, ctx.signal);
        const sources = found.results.slice(0, MAX_SOURCES).map((r) => {
          const text = r.snippet.length > MAX_SNIPPET ? `${r.snippet.slice(0, MAX_SNIPPET)}…` : r.snippet;
          return `- ${r.title} (${host(r.url)}): ${text}`;
        });
        return [
          found.answer ? `Search answer (check it against the sources): ${found.answer}` : "No direct answer; work it out from the sources.",
          `Sources:\n${sources.join("\n")}`,
          "Answer in a sentence or two. If the sources disagree or don't say, say so rather than guess.",
        ].join("\n\n");
      },
    },
  ];
}
