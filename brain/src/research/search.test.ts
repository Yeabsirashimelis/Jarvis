import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeEntities, parseResults } from "./search.ts";

const page = `
<div id="links" class="results">
<div class="result results_links results_links_deep result--ad">
  <h2 class="result__title"><a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad_domain=x">Sponsored</a></h2>
</div>
<div class="result results_links results_links_deep web-result ">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.anthropic.com%2Fcompany&amp;rut=abc">Company &#92; Anthropic</a>
  </h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=x">Anthropic is an <b>AI safety</b> and research company.</a>
</div>
<div class="result results_links results_links_deep web-result ">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fen.wikipedia.org%2Fwiki%2FAnthropic&amp;rut=def">Anthropic - Wikipedia</a>
  </h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=y">Founded in 2021 &amp; based in San Francisco.</a>
</div>
</div>`;

test("extracts real result addresses, titles and snippets, skipping ads", () => {
  assert.deepEqual(parseResults(page), [
    {
      title: "Company \\ Anthropic",
      url: "https://www.anthropic.com/company",
      snippet: "Anthropic is an AI safety and research company.",
    },
    {
      title: "Anthropic - Wikipedia",
      url: "https://en.wikipedia.org/wiki/Anthropic",
      snippet: "Founded in 2021 & based in San Francisco.",
    },
  ]);
});

test("returns nothing for a page without results", () => {
  assert.deepEqual(parseResults("<html><body>No results.</body></html>"), []);
});

test("decodes numeric and named entities", () => {
  assert.equal(decodeEntities("Q&amp;A &#39;quoted&#39; &#x2014; done"), "Q&A 'quoted' — done");
});
