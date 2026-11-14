import type { Config } from "../config.ts";
import { ToolRegistry } from "./registry.ts";

/** Builds the registry with every tool Jarvis can use. */
export async function createTools(_config: Config): Promise<ToolRegistry> {
  return new ToolRegistry();
}
