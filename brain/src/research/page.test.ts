import { test } from "node:test";
import assert from "node:assert/strict";
import { extractText } from "./page.ts";

const article = `<!doctype html><html><head><title>Acme Corp raises funding</title></head><body>
<nav><a href="/">Home</a> <a href="/about">About</a> <a href="/jobs">Jobs</a></nav>
<div class="cookie-banner">We use cookies to improve your experience. Accept all cookies?</div>
<article>
  <h1>Acme Corp raises funding</h1>
  <p>Acme Corp, a logistics software company based in Nairobi, said on Tuesday that it had raised new funding from regional investors to expand into Ethiopia and Uganda next year.</p>
  <p>The company was founded in 2019 and now employs around two hundred people across three offices, according to its chief executive, who spoke at a press event in the city.</p>
  <p>Employees describe a fast-paced culture with long hours during product launches but say managers are approachable and promotions come quickly for strong performers.</p>
</article>
<footer>Copyright 2026. All rights reserved. Terms. Privacy.</footer>
<script>trackEverything();</script>
</body></html>`;

test("keeps the article and drops navigation, banners and scripts", () => {
  const page = extractText(article, "https://news.example/acme");
  assert.ok(page);
  assert.equal(page.url, "https://news.example/acme");
  assert.match(page.title, /Acme Corp raises funding/);
  assert.match(page.text, /logistics software company based in Nairobi/);
  assert.match(page.text, /fast-paced culture/);
  assert.doesNotMatch(page.text, /trackEverything|Accept all cookies/);
});

test("rejects pages with almost no text", () => {
  assert.equal(extractText("<html><body><p>Loading…</p></body></html>", "https://x.example"), null);
});
