import type { Tool } from "./registry.ts";
import { shellOpen } from "./windows.ts";

/**
 * Turns what the user said into a URL to open: a web address as-is (https
 * added if missing), anything else as a web search. Only http(s) URLs are
 * ever produced, so a request can't open local files or other protocols.
 */
export function toUrl(target: string): string {
  const text = target.trim();
  if (/^https?:\/\//i.test(text)) return new URL(text).toString();
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(text)) return new URL(`https://${text}`).toString();
  return `https://www.google.com/search?q=${encodeURIComponent(text)}`;
}

export function webTools(): Tool[] {
  const openWebsite: Tool = {
    name: "open_website",
    description:
      "Open a website in the default browser, e.g. 'github.com' or 'https://news.ycombinator.com'. If given words instead of an " +
      "address, it opens a web search for them.",
    parameters: {
      type: "object",
      properties: { target: { type: "string", description: "A web address or search words." } },
      required: ["target"],
    },
    async run(args) {
      const url = toUrl(String(args.target ?? ""));
      await shellOpen(url);
      return `Opened ${url}.`;
    },
  };
  return [openWebsite];
}
