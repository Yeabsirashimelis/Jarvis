import type { Config } from "../config.ts";
import type { GoogleAccounts } from "../google/accounts.ts";
import type { GroqClient } from "../groq.ts";
import type { Embedder } from "../memory/embedder.ts";
import { ResearchLog } from "../research/log.ts";
import type { MemoryService } from "../memory/index.ts";
import { appTools } from "./apps.ts";
import { findPlaces, type Places } from "../files/places.ts";
import { briefingTools } from "./briefing.ts";
import { calendarTools } from "./calendar.ts";
import { documentTools } from "./documents.ts";
import { fileTools } from "./files.ts";
import { googleTools } from "./google.ts";
import { lookupTools } from "./lookup.ts";
import { mailTools } from "./mail.ts";
import { mediaTools } from "./media.ts";
import { memoryTools } from "./memory.ts";
import { musicTools } from "./music.ts";
import { ToolRegistry } from "./registry.ts";
import { researchTools } from "./research.ts";
import { shellTools } from "./shell.ts";
import { weatherTools } from "./weather.ts";
import { webTools } from "./web.ts";

/** Builds the registry with every tool Jarvis can use. */
export async function createTools(
  config: Config,
  memory: MemoryService,
  services: { groq: GroqClient; embedder: Embedder; google: GoogleAccounts; baseUrl: string },
): Promise<ToolRegistry> {
  const models = [config.chatModel, ...config.fallbackModels];
  const log = new ResearchLog(config.reportsDir);
  let places: Promise<Places> | undefined;
  const registry = new ToolRegistry();
  return registry.register(
    ...memoryTools(memory), ...appTools(), ...webTools(), ...mediaTools(), ...musicTools(memory), ...weatherTools(memory),
    ...researchTools({ groq: services.groq, embedder: services.embedder, models, memory, reportsDir: config.reportsDir, log }),
    ...lookupTools({ embedder: services.embedder }),
    ...documentTools({ groq: services.groq, models, memory, research: log, documentsDir: config.documentsDir }),
    ...fileTools({ places: () => (places ??= findPlaces()) }),
    ...shellTools(),
    ...googleTools(services.google, services.baseUrl),
    ...mailTools(services.google),
    ...calendarTools(services.google),
    ...briefingTools((name, args, ctx) => registry.call({ id: `briefing-${name}`, name, arguments: JSON.stringify(args) }, ctx)),
  );
}
