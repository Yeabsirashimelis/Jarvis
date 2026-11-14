import { test } from "node:test";
import assert from "node:assert/strict";
import { sensitiveReason } from "./sensitive.ts";

test("rejects passwords, PINs and secrets", () => {
  assert.match(sensitiveReason("My email password is hunter2")!, /password/);
  assert.match(sensitiveReason("the PIN for my card is 4821")!, /password/);
  assert.match(sensitiveReason("Here is my API key: sk-123")!, /password/);
});

test("rejects card numbers that pass the Luhn check", () => {
  assert.match(sensitiveReason("Card 4111 1111 1111 1111 expires soon")!, /card/);
});

test("rejects IBAN-style account numbers", () => {
  assert.match(sensitiveReason("Send it to GB82 WEST 1234 5698 7654 32")!, /bank/);
});

test("keeps ordinary facts, including ones with numbers", () => {
  assert.equal(sensitiveReason("My sister's birthday is March 3rd."), null);
  assert.equal(sensitiveReason("Acme's office phone is 1234 5678 9012 3"), null);
  assert.equal(sensitiveReason("I prefer YouTube for music."), null);
});
