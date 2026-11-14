// Type to Jarvis in the terminal. Uses the same assistant and tools as the
// voice pipeline, without the core: handy for trying tools quickly.

import * as readline from "node:readline";
import { Assistant } from "./assistant.ts";
import { loadConfig } from "./config.ts";
import { GroqClient } from "./groq.ts";
import { createTools } from "./tools/index.ts";

const config = loadConfig();
const tools = await createTools(config);
const assistant = new Assistant(config, new GroqClient(config.groqApiKey), tools, (message) => {
  if (message.type === "speak") console.log(`jarvis: ${message.text}`);
  if (message.type === "error") console.log(`error: ${message.message}`);
});

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "you: " });
let turn = 0;
console.log('Type to Jarvis. "exit" quits.');
rl.prompt();
for await (const raw of rl) {
  const line = raw.trim();
  if (line === "exit") break;
  if (line) await assistant.handleText(++turn, line);
  rl.prompt();
}
rl.close();
