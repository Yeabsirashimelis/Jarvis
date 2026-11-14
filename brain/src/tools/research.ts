import type { GroqClient } from "../groq.ts";
import type { Embedder } from "../memory/embedder.ts";
import type { MemoryService } from "../memory/index.ts";
import type { ResearchLog } from "../research/log.ts";
import { research, saveReport } from "../research/report.ts";
import type { Tool } from "./registry.ts";
import { shellOpen } from "./windows.ts";

export interface ResearchToolDeps {
  groq: GroqClient;
  models: string[];
  embedder: Embedder;
  memory: MemoryService;
  reportsDir: string;
  log: ResearchLog;
}

export function researchTools(deps: ResearchToolDeps): Tool[] {
  const researchTool: Tool = {
    name: "research",
    description:
      "Research anything on the web and produce a cited report: a company (e.g. one offering the user a job), a person, product, " +
      "place, topic or recent news. It takes several seconds; an acknowledgement is spoken automatically, so don't add one. " +
      "Write question as a complete question including what the user wants to know. Afterwards speak only the verdict; the full " +
      "report opens on screen.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "e.g. 'What is Acme Corp like as an employer, and is it reputable?'" },
      },
      required: ["question"],
    },
    async run(args, ctx) {
      const question = String(args.question ?? "").trim();
      if (!question) return "Error: nothing to research.";
      ctx.say?.("On it. This will take a few seconds.");

      const report = await research(question, { groq: deps.groq, models: deps.models, embedder: deps.embedder, signal: ctx.signal });
      if (!report) return `Couldn't find usable sources for "${question}". Suggest rephrasing or being more specific.`;

      deps.log.add(report);
      const path = await saveReport(report, deps.reportsDir);
      ctx.publish?.({ kind: "report", title: question, path });
      await shellOpen(path);

      const date = new Date().toISOString().slice(0, 10);
      await deps.memory.remember({
        kind: "event",
        content: `Researched "${question}" on ${date}. Finding: ${report.verdict} Report saved at ${path}`,
      });

      return (
        `Verdict: ${report.verdict}\n` +
        `The full report (${report.sources.length} sources) is open on screen and the finding is already saved to memory, so don't call remember for it. Tell the user the verdict once, in one or two ` +
        "sentences of your own; don't read the report out."
      );
    },
  };
  return [researchTool];
}
