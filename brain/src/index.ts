import { Assistant } from "./assistant.ts";
import { loadConfig } from "./config.ts";
import { GroqClient } from "./groq.ts";
import { CoreServer } from "./server.ts";
import { createTools } from "./tools/index.ts";

const config = loadConfig();
const server = new CoreServer(config.host, config.port);
const tools = await createTools(config);
const assistant = new Assistant(config, new GroqClient(config.groqApiKey), tools, (message) => server.send(message));

server.on("connected", () => console.log("core connected"));
server.on("disconnected", () => {
  console.log("core disconnected");
  assistant.interrupt();
});
server.on("interrupt", () => assistant.interrupt());
server.on("utterance", (turn, pcm) => void assistant.handleUtterance(turn, pcm));

console.log(`jarvis brain listening on ws://${config.host}:${config.port} (model ${config.chatModel})`);

const shutdown = async () => {
  await server.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
