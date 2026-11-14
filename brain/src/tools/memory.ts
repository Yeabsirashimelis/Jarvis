import { describe, type MemoryKind, type MemoryService } from "../memory/index.ts";
import { sensitiveReason } from "../memory/sensitive.ts";
import type { Tool } from "./registry.ts";

const KINDS: MemoryKind[] = ["fact", "preference", "person", "event"];

export function memoryTools(memory: MemoryService): Tool[] {
  const remember: Tool = {
    name: "remember",
    description:
      "Save something to long-term memory so it is never forgotten. Use it whenever the user tells you something lasting about " +
      "themselves, people they know, plans or events, or a preference — not only when they say 'remember'. Write the content as a " +
      "standalone sentence about the user (\"The user's sister is called Sara.\"). For preferences, set a short dotted key such as " +
      "music.platform or browser.default and put just the value in content. If this corrects or updates an existing memory, pass its id " +
      "as replaces.",
    parameters: {
      type: "object",
      properties: {
        content: { type: "string" },
        kind: { type: "string", enum: KINDS },
        key: { type: "string", description: "Only for preferences." },
        replaces: { type: "integer", description: "Id of the memory this one updates." },
      },
      required: ["content", "kind"],
    },
    async run(args) {
      const content = String(args.content ?? "").trim();
      const kind = String(args.kind) as MemoryKind;
      if (!content) return "Error: nothing to remember.";
      if (!KINDS.includes(kind)) return `Error: kind must be one of ${KINDS.join(", ")}.`;

      const reason = sensitiveReason(content);
      if (reason) return `Not saved: ${reason}. Tell the user you never store secrets or payment details.`;

      const replaces = typeof args.replaces === "number" ? args.replaces : undefined;
      const key = typeof args.key === "string" && args.key.trim() ? args.key : undefined;

      // Other tools read preference values directly (a city, a platform), so
      // they must be the bare value rather than a sentence about it.
      if (kind === "preference" && key && (/^the user\b/i.test(content) || content.split(/\s+/).length > 5)) {
        return `Not saved: for a preference, content must be only the value (for example "Addis Ababa" or "youtube"), not a sentence. Call remember again.`;
      }
      const id = await memory.remember({ kind, content, key, replaces });
      return replaces !== undefined ? `Saved as #${id}, replacing #${replaces}.` : `Saved as #${id}.`;
    },
  };

  const recall: Tool = {
    name: "recall",
    description:
      "Search long-term memory by meaning. Use it when the user refers to something from the past or asks what you know about them " +
      "or a topic. The most relevant memories are already shown to you each turn; use this to look further.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
    async run(args) {
      const found = await memory.search(String(args.query ?? ""), 12);
      return found.length ? found.map(describe).join("\n") : "No matching memories.";
    },
  };

  const forget: Tool = {
    name: "forget",
    description: "Permanently stop using a memory, by id. Only when the user asks you to forget something.",
    parameters: {
      type: "object",
      properties: { id: { type: "integer" } },
      required: ["id"],
    },
    async run(args) {
      const id = Number(args.id);
      return memory.store.forget(id) ? `Forgot #${id}.` : `There is no active memory #${id}.`;
    },
  };

  return [remember, recall, forget];
}
