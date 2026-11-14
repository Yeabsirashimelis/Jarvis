import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatStreamParser } from "./groq.ts";

const line = (delta: object) => `data: ${JSON.stringify({ choices: [{ delta }] })}`;

test("emits text deltas as they arrive", () => {
  const parser = new ChatStreamParser();
  assert.deepEqual(parser.push(line({ content: "Hello" })), [{ type: "text", text: "Hello" }]);
  assert.deepEqual(parser.push(line({ content: ", sir." })), [{ type: "text", text: ", sir." }]);
  assert.deepEqual(parser.toolCalls(), []);
});

test("assembles tool calls split across chunks", () => {
  const parser = new ChatStreamParser();
  parser.push(line({ tool_calls: [{ index: 0, id: "call_1", function: { name: "open_app", arguments: '{"na' } }] }));
  parser.push(line({ tool_calls: [{ index: 0, function: { arguments: 'me":"VS Code"}' } }] }));
  parser.push(line({ tool_calls: [{ index: 1, id: "call_2", function: { name: "weather", arguments: "{}" } }] }));
  parser.push("data: [DONE]");

  assert.equal(parser.finished, true);
  assert.deepEqual(parser.toolCalls(), [
    { type: "tool_call", call: { id: "call_1", name: "open_app", arguments: '{"name":"VS Code"}' } },
    { type: "tool_call", call: { id: "call_2", name: "weather", arguments: "{}" } },
  ]);
});

test("ignores comments and empty lines", () => {
  const parser = new ChatStreamParser();
  assert.deepEqual(parser.push(""), []);
  assert.deepEqual(parser.push(": keep-alive"), []);
});
