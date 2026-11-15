import { test } from "node:test";
import assert from "node:assert/strict";
import { allowNullOptionals, ToolRegistry, type Tool } from "./registry.ts";

const ctx = { signal: new AbortController().signal };

const echo: Tool = {
  name: "echo",
  description: "Repeats text.",
  parameters: { type: "object", properties: { text: { type: "string" } } },
  run: async (args) => `echo: ${args.text}`,
};

const broken: Tool = {
  name: "broken",
  description: "Always fails.",
  parameters: { type: "object", properties: {} },
  run: async () => {
    throw new Error("disk on fire");
  },
};

test("describes tools in the chat API format", () => {
  const registry = new ToolRegistry().register(echo);
  assert.deepEqual(registry.definitions(), [
    {
      type: "function",
      function: { name: "echo", description: "Repeats text.", parameters: { type: "object", properties: { text: { type: ["string", "null"] } } } },
    },
  ]);
});

test("optional arguments may be null; required ones may not", () => {
  const schema = allowNullOptionals({
    type: "object",
    properties: { id: { type: "string" }, sort: { type: "string", enum: ["a", "b"] }, paths: { type: "array", items: { type: "string" } } },
    required: ["id"],
  });
  assert.deepEqual(schema, {
    type: "object",
    properties: { id: { type: "string" }, sort: { type: ["string", "null"], enum: ["a", "b", null] }, paths: { type: ["array", "null"], items: { type: "string" } } },
    required: ["id"],
  });
});

test("offers only the tools asked for", () => {
  const registry = new ToolRegistry().register(echo, broken);
  assert.deepEqual(registry.definitions(new Set(["broken"])).map((d) => d.function.name), ["broken"]);
  assert.equal(registry.definitions().length, 2);
});

test("runs a tool with parsed arguments", async () => {
  const registry = new ToolRegistry().register(echo);
  assert.equal(await registry.call({ id: "1", name: "echo", arguments: '{"text":"hi"}' }, ctx), "echo: hi");
});

test("reports problems as text instead of throwing", async () => {
  const registry = new ToolRegistry().register(echo, broken);
  assert.match(await registry.call({ id: "1", name: "nope", arguments: "{}" }, ctx), /no tool called nope/);
  assert.match(await registry.call({ id: "2", name: "echo", arguments: "{bad" }, ctx), /not valid JSON/);
  assert.equal(await registry.call({ id: "3", name: "broken", arguments: "" }, ctx), "Error: disk on fire");
});

test("rejects duplicate names", () => {
  assert.throws(() => new ToolRegistry().register(echo, echo), /registered twice/);
});
