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

// Lines are queued and answered one at a time. readline's async iterator
// drops lines that arrive while a request is running once input ends, which
// breaks piped input.
const queue: string[] = [];
let inputClosed = false;
let busy = false;
let turn = 0;

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "you: " });

async function drain(): Promise<void> {
  if (busy) return;
  busy = true;
  while (queue.length > 0) {
    const line = queue.shift()!;
    if (line === "exit") {
      process.exit(0);
    }
    await assistant.handleText(++turn, line);
  }
  busy = false;
  if (inputClosed) process.exit(0);
  rl.prompt();
}

rl.on("line", (raw) => {
  const line = raw.trim();
  if (line) queue.push(line);
  void drain();
});
rl.on("close", () => {
  inputClosed = true;
  void drain();
});

console.log('Type to Jarvis. "exit" quits.');
rl.prompt();
