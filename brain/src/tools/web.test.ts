import { test } from "node:test";
import assert from "node:assert/strict";
import { toUrl } from "./web.ts";

test("keeps full web addresses", () => {
  assert.equal(toUrl("https://news.ycombinator.com/item?id=1"), "https://news.ycombinator.com/item?id=1");
});

test("adds https to bare domains", () => {
  assert.equal(toUrl("github.com"), "https://github.com/");
  assert.equal(toUrl("docs.rs/tokio"), "https://docs.rs/tokio");
});

test("searches for anything that is not an address", () => {
  assert.equal(toUrl("weather in Addis Ababa"), "https://www.google.com/search?q=weather%20in%20Addis%20Ababa");
});

test("never produces non-web links", () => {
  assert.match(toUrl("file:///C:/Windows/System32"), /^https:\/\/www\.google\.com\/search/);
  assert.match(toUrl("ms-settings:privacy"), /^https:\/\/www\.google\.com\/search/);
});
