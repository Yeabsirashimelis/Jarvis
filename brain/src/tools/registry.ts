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
   * Leaves a short note in the conversation for later turns, e.g. the ids of
   * the emails just listed (tool results themselves aren't kept).
   */
  keep?: (note: string) => void;
  /**
   * How the task should show on the Command Center when it isn't plainly done
   * or failed: waiting on the user ("which platform?"), or done another way
   * (opened a search instead of the exact song).
   */
  status?: (status: TaskOutcome) => void;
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

export type TaskOutcome = "waiting" | "partial";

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
  /**
   * Said as the tool starts, when Jarvis hasn't spoken yet this turn, so a
   * slow lookup isn't met with silence ("Let me check your inbox"). One is
   * picked at random; "{title}" becomes how the user is addressed.
   */
  ack?: string[];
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

  /** Definitions for the model; `only` limits them to the tools a request needs. */
  definitions(only?: Set<string>): ToolDefinition[] {
    return [...this.tools.values()]
      .filter((t) => !only || only.has(t.name))
      .map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: allowNullOptionals(t.parameters) },
      }));
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** A spoken acknowledgement for a tool that has some, else null. */
  ack(name: string, title: string): string | null {
    const phrases = this.tools.get(name)?.ack;
    if (!phrases?.length) return null;
    return phrases[Math.floor(Math.random() * phrases.length)].replaceAll("{title}", title);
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

type Schema = { type?: string | string[]; enum?: unknown[]; properties?: Record<string, Schema>; required?: string[] };

/**
 * Models often send null for an optional argument they don't use, and Groq
 * rejects the whole call if the schema doesn't allow it. Tools already treat
 * null like a missing value, so optional properties accept it.
 */
export function allowNullOptionals(parameters: object): object {
  const schema = parameters as Schema;
  if (!schema.properties) return parameters;
  const required = new Set(schema.required ?? []);
  const properties: Record<string, Schema> = {};
  for (const [name, prop] of Object.entries(schema.properties)) {
    if (required.has(name) || typeof prop.type !== "string") {
      properties[name] = prop;
      continue;
    }
    properties[name] = { ...prop, type: [prop.type, "null"], ...(prop.enum ? { enum: [...prop.enum, null] } : {}) };
  }
  return { ...schema, properties };
}
