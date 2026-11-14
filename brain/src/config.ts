import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Config {
  groqApiKey: string;
  chatModel: string;
  /** Tried in order when the chat model is rate limited; each has its own quota. */
  fallbackModels: string[];
  sttModel: string;
  host: string;
  port: number;
  userTitle: string;
  /** Where personal data such as the memory database lives. */
  dataDir: string;
  /** Where research reports are saved. */
  reportsDir: string;
  /** Where documents Jarvis writes are saved. */
  documentsDir: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable ${name}. See brain/.env.example.`);
  }
  return value;
}

export function loadConfig(): Config {
  return {
    groqApiKey: required("GROQ_API_KEY"),
    chatModel: process.env.JARVIS_CHAT_MODEL ?? "openai/gpt-oss-120b",
    fallbackModels: (process.env.JARVIS_FALLBACK_MODELS ?? "openai/gpt-oss-20b,qwen/qwen3.8-27b")
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean),
    sttModel: process.env.JARVIS_STT_MODEL ?? "whisper-large-v3-turbo",
    host: process.env.JARVIS_HOST ?? "127.0.0.1",
    port: Number(process.env.JARVIS_PORT ?? 7777),
    userTitle: process.env.JARVIS_USER_TITLE ?? "sir",
    dataDir: process.env.JARVIS_DATA_DIR ?? fileURLToPath(new URL("../../data", import.meta.url)),
    reportsDir: process.env.JARVIS_REPORTS_DIR ?? join(homedir(), "Documents", "Jarvis", "Research"),
    documentsDir: process.env.JARVIS_DOCUMENTS_DIR ?? join(homedir(), "Documents", "Jarvis", "Documents"),
  };
}
