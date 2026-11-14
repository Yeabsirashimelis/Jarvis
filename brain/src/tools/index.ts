import type { Config } from "../config.ts";
import type { MemoryService } from "../memory/index.ts";
import { appTools } from "./apps.ts";
import { mediaTools } from "./media.ts";
import { memoryTools } from "./memory.ts";
import { musicTools } from "./music.ts";
import { ToolRegistry } from "./registry.ts";
import { weatherTools } from "./weather.ts";
import { webTools } from "./web.ts";

/** Builds the registry with every tool Jarvis can use. */
export async function createTools(_config: Config, memory: MemoryService): Promise<ToolRegistry> {
  return new ToolRegistry().register(...memoryTools(memory), ...appTools(), ...webTools(), ...mediaTools(), ...musicTools(memory), ...weatherTools(memory));
}
