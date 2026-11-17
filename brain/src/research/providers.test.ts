import { test } from "node:test";
import assert from "node:assert/strict";
import { lookupTools } from "../tools/lookup.ts";
import { searchWeb, serper, tavily, type ProviderName, type SearchOptions } from "./search.ts";

const fake = (name: ProviderName, outcome: "ok" | "empty" | "fail" | "nokey", seen: string[]) => ({
  name,
  available: () => outcome !== "nokey",
  async search(_q: string, _o: SearchOptions) {
    seen.push(name);
    if (outcome === "fail") throw new Error("432 plan limit");
    return { results: outcome === "ok" ? [{ title: name, url: `https://${name}.test`, snippet: "" }] : [] };
  },
});

test("falls through providers that fail, find nothing or have no key", async () => {
  const seen: string[] = [];
  const found = await searchWeb("q", {}, undefined, [fake("tavily", "fail", seen), fake("serper", "nokey", seen), fake("duckduckgo", "ok", seen)]);
  assert.equal(found.provider, "duckduckgo");
  assert.deepEqual(seen, ["tavily", "duckduckgo"]);

  seen.length = 0;
  await searchWeb("q", { prefer: "serper" }, undefined, [fake("tavily", "ok", seen), fake("serper", "empty", seen), fake("duckduckgo", "ok", seen)]);
  assert.deepEqual(seen, ["serper", "tavily"], "the preferred one goes first");

  await assert.rejects(searchWeb("q", {}, undefined, [fake("tavily", "fail", [])]), /web search failed \(tavily: 432 plan limit\)/);
});

/** Swaps in a fake fetch that records the request and answers with `reply`. */
async function withFetch(reply: unknown, run: (requests: { url: string; body: any; headers: any }[]) => Promise<void>) {
  const real = globalThis.fetch;
  const requests: { url: string; body: any; headers: any }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)), headers: init.headers });
    return new Response(JSON.stringify(reply), { status: 200 });
  }) as typeof fetch;
  try {
    await run(requests);
  } finally {
    globalThis.fetch = real;
  }
}

test("reads Tavily results and its answer, and asks for news when recent", async () => {
  process.env.TAVILY_API_KEY = "tvly-test";
  await withFetch(
    { answer: "Arsenal won 2-1.", results: [{ title: "Match report", url: "https://bbc.co.uk/sport/1", content: "Arsenal  beat\nChelsea 2-1." }] },
    async (requests) => {
      const found = await tavily.search("arsenal result", { recent: "day", site: "bbc.co.uk/sport" });
      assert.equal(found.answer, "Arsenal won 2-1.");
      assert.deepEqual(found.results, [{ title: "Match report", url: "https://bbc.co.uk/sport/1", snippet: "Arsenal beat Chelsea 2-1." }]);
      assert.equal(requests[0].headers.Authorization, "Bearer tvly-test");
      assert.equal(requests[0].body.topic, "news");
      assert.equal(requests[0].body.time_range, "day");
      assert.deepEqual(requests[0].body.include_domains, ["bbc.co.uk"]);
    },
  );
});

test("reads Serper's Google results and answer box, restricting to a site", async () => {
  process.env.SERPER_API_KEY = "serper-test";
  await withFetch(
    { answerBox: { answer: "1 USD = 155 ETB" }, organic: [{ title: "Blinding Lights", link: "https://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b", snippet: "Song" }] },
    async (requests) => {
      const found = await serper.search("blinding lights the weeknd", { site: "open.spotify.com/track" });
      assert.equal(found.answer, "1 USD = 155 ETB");
      assert.equal(found.results[0].url, "https://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b");
      assert.equal(requests[0].body.q, "site:open.spotify.com/track blinding lights the weeknd");
      assert.equal(requests[0].url, "https://google.serper.dev/search");
    },
  );
});

test("web_answer gives the answer with a few short sources", async () => {
  const long = "x".repeat(500);
  const search = async () => ({
    provider: "tavily" as const,
    answer: "Arsenal won 2-1.",
    results: Array.from({ length: 6 }, (_, i) => ({ title: `Report ${i}`, url: `https://www.site${i}.com/a`, snippet: long })),
  });
  const out = await lookupTools(search)[0].run({ query: "arsenal score", recent: "day" }, { signal: new AbortController().signal });
  assert.match(out, /^Search answer \(check it against the sources\): Arsenal won 2-1\./);
  assert.equal(out.match(/^- Report/gm)?.length, 4);
  assert.match(out, /- Report 0 \(site0\.com\): x{300}…/);
});
