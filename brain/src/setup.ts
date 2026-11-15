import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ActivityLog } from "./activity.ts";
import { Approvals } from "./approvals.ts";
import { Assistant, type AssistantDeps } from "./assistant.ts";
import type { Config } from "./config.ts";
import { GoogleAccounts } from "./google/accounts.ts";
import { CALLBACK_PATH } from "./google/pages.ts";
import { GroqClient } from "./groq.ts";
import { LocalEmbedder } from "./memory/embedder.ts";
import { MemoryService } from "./memory/index.ts";
import { MemoryStore } from "./memory/store.ts";
import { SafetyPolicy } from "./policy.ts";
import { createTools } from "./tools/index.ts";
import { ToolRouter } from "./tools/router.ts";

/** Jarvis's own code and models: she must not be talked into breaking herself. */
const JARVIS_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** Where the brain is reached on this PC; Google sends the browser back here. */
export function baseUrl(config: Config): string {
  return `http://127.0.0.1:${config.port}`;
}

export function createGoogle(config: Config): GoogleAccounts {
  return new GoogleAccounts(config.dataDir, `${baseUrl(config)}${CALLBACK_PATH}`);
}

/** Wires the assistant to its memory and tools; shared by the server and the chat CLI. */
export async function createAssistant(
  config: Config,
  hooks: Pick<AssistantDeps, "send" | "onTool" | "onArtifact" | "currentTurn">,
  google: GoogleAccounts = createGoogle(config),
): Promise<Assistant> {
  const embedder = new LocalEmbedder();
  const memory = new MemoryService(new MemoryStore(join(config.dataDir, "memory.db")), embedder);
  // Load the embedding model now so the first request does not wait for it.
  void embedder.embed("warm up").catch((err) => console.error("memory search unavailable:", err));

  const groq = new GroqClient(config.groqApiKey);
  const tools = await createTools(config, memory, { groq, embedder, google, baseUrl: baseUrl(config) });
  const approvals = new Approvals(new SafetyPolicy({ protect: [JARVIS_ROOT, config.dataDir] }));
  const activity = new ActivityLog(join(config.dataDir, "activity.db"));
  const router = new ToolRouter(embedder);
  return new Assistant({ config, groq, tools, memory, approvals, activity, router, ...hooks });
}
