import type { ApprovalAsk } from "../approvals.ts";
import type { ToolCall, ToolDefinition } from "../groq.ts";

export interface ToolContext {
  signal: AbortSignal;
  /** Resolves once Jarvis has finished saying what was queued so far. */
  untilQuiet?: () => Promise<void>;
  /** Drops anything else the model says this turn, e.g. once music is playing. */
  silenceReply?: () => void;
  /** Speaks a sentence right away, e.g. to acknowledge a slow task. */
  say?: (sentence: string) => void;
  /** Announces a file the tool produced, e.g. a report or document. */
  publish?: (artifact: Artifact) => void;
  /**
   * Asks the user before doing something that changes the PC. Resolves true
   * only on an explicit yes; silence, a timeout or a cancel all mean no.
   */
  requestApproval?: (ask: ApprovalAsk) => Promise<boolean>;
}

/** A tool result that starts with an error or a refusal counts as a failure. */
export function looksFailed(result: string): boolean {
  return /^(error|not saved|couldn't|no installed app|there is no)/i.test(result.trim());
}

export interface Artifact {
  kind: "report" | "document";
  title: string;
  path: string;
}

export interface Tool {
  name: string;
  /** Shown to the model; say when to use the tool, not just what it does. */
  description: string;
  /** JSON Schema for the arguments object. */
  parameters: object;
  /** Returns a short plain-text result for the model to read. */
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  register(...tools: Tool[]): this {
    for (const tool of tools) {
      if (this.tools.has(tool.name)) throw new Error(`Tool ${tool.name} registered twice`);
      this.tools.set(tool.name, tool);
    }
    return this;
  }

  definitions(): ToolDefinition[] {
    return [...this.tools.values()].map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  }

  /**
   * Runs a tool call from the model. Failures come back as text so the model
   * can explain them or try something else, rather than ending the turn.
   */
  async call(call: ToolCall, ctx: ToolContext): Promise<string> {
    const tool = this.tools.get(call.name);
    if (!tool) return `Error: there is no tool called ${call.name}.`;

    let args: Record<string, unknown>;
    try {
      args = call.arguments.trim() ? JSON.parse(call.arguments) : {};
    } catch {
      return `Error: the arguments for ${call.name} were not valid JSON.`;
    }

    try {
      return await tool.run(args, ctx);
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      return `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}
