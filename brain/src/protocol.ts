// Message shapes shared with the Rust core. Keep in sync with docs/protocol.md.

export type CoreMessage =
  | { type: "hello"; version: number }
  | { type: "utterance_start"; turn: number }
  | { type: "utterance_end"; turn: number }
  | { type: "utterance_cancel"; turn: number }
  | { type: "interrupt" }
  | { type: "level"; mic: number; voice: number };

export type BrainMessage =
  | { type: "transcript"; turn: number; text: string }
  | { type: "no_speech"; turn: number }
  | { type: "speak"; turn: number; text: string }
  /** `listen`: Jarvis asked something, so the core should hear the answer without the wake word. */
  | { type: "reply_end"; turn: number; listen?: true }
  | { type: "stop" }
  /** Start listening now, as if the wake word was heard (the Command Center's mic button). */
  | { type: "listen" }
  | { type: "error"; message: string };

export const PROTOCOL_VERSION = 1;

export function parseCoreMessage(raw: string): CoreMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null || !("type" in data)) return null;
  return data as CoreMessage;
}
