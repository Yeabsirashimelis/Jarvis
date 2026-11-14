import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { markdownToDocx } from "../documents/docx.ts";
import { markdownToPdf } from "../documents/pdf.ts";
import type { ChatMessage, GroqClient } from "../groq.ts";
import { describe, type MemoryService } from "../memory/index.ts";
import type { ResearchLog } from "../research/log.ts";
import { slug } from "../research/report.ts";
import type { Tool } from "./registry.ts";
import { powershell, shellOpen } from "./windows.ts";

export const FORMAT_KEY = "documents.format";
export type DocFormat = "pdf" | "docx" | "both";

export function parseFormat(value: unknown): DocFormat | null {
  const text = String(value ?? "").toLowerCase();
  if (/both|pdf.*(word|docx)|(word|docx).*pdf/.test(text)) return "both";
  if (/pdf/.test(text)) return "pdf";
  if (/word|docx|doc\b/.test(text)) return "docx";
  return null;
}

const WRITER_PROMPT = `You write documents for the user of a personal assistant. Output only the document body in Markdown: no title (it is added separately), no preamble, no closing remarks to the assistant.

Most important rule: the ONLY things you know about the user are the lines under "What you know about the user". Their skills, projects, achievements, working practices and experience are exactly those lines and nothing more. Anything a document needs beyond them goes in a square-bracket placeholder for the user to fill in. For example, if all you know is "builds web apps with Node.js and React", write "I build web applications with Node.js and React. [Describe a project you built, what it did and the result]" and never "I integrated REST APIs" or "I collaborated with cross-functional teams".

Rules:
- Follow the request's purpose and tone (a cover letter reads like a letter; a summary uses ## headings and short paragraphs).
- Every factual statement must come from the material given to you: what you know about the user, and the research notes if provided. Do not add facts from general knowledge, and do not speculate about benefits, culture, pay, projects or policies.
- If the request asks for something the material doesn't support (for example why a company is a good employer when the notes don't say), state plainly that the sources don't cover it, and list what to ask or check instead. Never fill the gap with plausible-sounding claims.
- Don't tailor claims to the user (for example by attaching their skills to a company's offering) unless the notes actually connect them.
- Never invent personal details, numbers, names or experience; write a clear placeholder in square brackets instead, e.g. [your phone number].
- In letters, applications and CVs, claim only skills, projects, practices and achievements the user has told you about. Where the letter needs more, add a placeholder such as [a project you are proud of and its result] rather than writing one.
- Put research findings in your own words. In reports and summaries that use research notes, end with a "## Sources" section listing each source you used as a Markdown link with its title, exactly as given. Letters never have a Sources section.
- Write each line of an address or signature block on its own line.
- Keep it tight and well organised; use headings and lists where they help reading.`;

export interface DocumentToolDeps {
  groq: GroqClient;
  models: string[];
  memory: MemoryService;
  research: ResearchLog;
  documentsDir: string;
}

let docxHandler: Promise<boolean> | null = null;

/** Whether any installed app opens .docx files (Word, LibreOffice, ...). */
function canOpenDocx(): Promise<boolean> {
  docxHandler ??= powershell(
    "$c = (Get-ItemProperty 'Registry::HKEY_CLASSES_ROOT\\.docx' -ErrorAction SilentlyContinue).'(default)'; " +
      "$u = (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.docx\\UserChoice' -ErrorAction SilentlyContinue).ProgId; " +
      "if ($c -or $u) { 'yes' } else { 'no' }",
  )
    .then((out) => out.trim() === "yes")
    .catch(() => false);
  return docxHandler;
}

/**
 * Shifts heading levels so the first section heading becomes "##" (the
 * document title is the only "#"). Models often write "###" sections, which
 * would otherwise look like small bold text next to a full-size "## Sources".
 */
export function normalizeHeadings(markdown: string): string {
  const first = markdown.match(/^(#{1,6})\s/m)?.[1].length;
  if (!first) return markdown;
  const shift = first - 2;
  if (shift === 0) return markdown;
  return markdown.replace(/^(#{1,6})(\s)/gm, (_, hashes: string, space: string) => "#".repeat(Math.min(6, Math.max(2, hashes.length - shift))) + space);
}

async function write(deps: DocumentToolDeps, request: string, useResearch: boolean, signal: AbortSignal): Promise<string> {
  const facts = (await deps.memory.search(request, 10)).map(describe);
  const report = useResearch ? await deps.research.latest() : undefined;

  const parts = [`Request: ${request}`];
  if (facts.length) parts.push(`What you know about the user:\n${facts.join("\n")}`);
  if (report) {
    const sources = report.sources.map((s) => `[${s.n}] ${s.title} - ${s.url}`).join("\n");
    parts.push(`Research notes on "${report.question}":\n${report.verdict}\n\n${report.markdown}\n\nSources:\n${sources}`);
  }

  const messages: ChatMessage[] = [
    { role: "system", content: WRITER_PROMPT },
    { role: "user", content: parts.join("\n\n") },
  ];
  const draft = await complete(deps, messages, signal);
  // Writers still slip in experience the user never mentioned, which is
  // harmful in a cover letter, so a second pass checks claims about the user.
  const checked = await complete(
    deps,
    [
      { role: "system", content: CHECKER_PROMPT },
      { role: "user", content: `Facts about the user:\n${facts.join("\n") || "(none)"}\n\nDraft:\n${draft}` },
    ],
    signal,
  );
  // Same citation clean-up as research reports.
  return normalizeHeadings((checked.trim() || draft).replace(/【(\d+)[^】]*】/g, "[$1]").trim());
}

const CHECKER_PROMPT = `You check a draft document for statements about the user that aren't supported by the facts you are given.

Return the full draft in Markdown, unchanged except for this: every claim about the user's own skills, tools, projects, achievements, working practices, roles or experience that the facts don't state is removed, and where the text then needs something, a square-bracket placeholder is put in its place (for example [describe a relevant project]). Statements about other people or companies, and placeholders already present, stay as they are. Keep line breaks. Output only the corrected draft.`;

async function complete(deps: DocumentToolDeps, messages: ChatMessage[], signal: AbortSignal): Promise<string> {
  let out = "";
  for await (const event of deps.groq.streamChat(deps.models, messages, { signal, temperature: 0.2 })) {
    if (event.type === "text") out += event.text;
  }
  return out;
}

export function documentTools(deps: DocumentToolDeps): Tool[] {
  const createDocument: Tool = {
    name: "create_document",
    description:
      "Write a document and save it as PDF and/or Word: summaries, reports, cover letters, letters, notes, plans. Set use_research " +
      "to true when it should build on the research you did most recently (\"make a document about that\"). Leave format out " +
      "unless the user named one; the saved default is used, and if there is none this asks you to find out. An acknowledgement " +
      "is spoken automatically.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Document title, e.g. 'Cover Letter - Gebeya'." },
        request: { type: "string", description: "What to write and for what purpose, in detail." },
        use_research: { type: "boolean" },
        format: { type: "string", enum: ["pdf", "docx", "both"] },
      },
      required: ["title", "request"],
    },
    async run(args, ctx) {
      const title = String(args.title ?? "").trim() || "Document";
      const request = String(args.request ?? "").trim();
      if (!request) return "Error: say what the document should contain.";

      const format = parseFormat(args.format) ?? parseFormat(deps.memory.store.preference(FORMAT_KEY));
      if (!format) {
        return (
          "No format chosen and no default saved. Ask the user: PDF, Word, or both? Mention that this PC has no app that opens " +
          `Word files yet if that matters to them. Then offer to save the choice with remember (kind preference, key ${FORMAT_KEY}).`
        );
      }
      if (args.use_research === true && !(await deps.research.latest())) {
        return "There is no recent research to build on. Ask what the document should be about, or offer to research it first.";
      }

      ctx.say?.("On it. Writing that now.");
      const markdown = await write(deps, request, args.use_research === true, ctx.signal);

      const folder = deps.documentsDir;
      await mkdir(folder, { recursive: true });
      const base = join(folder, `${new Date().toISOString().slice(0, 10)}-${slug(title)}`);
      const saved: string[] = [];
      if (format === "pdf" || format === "both") {
        await markdownToPdf(title, markdown, `${base}.pdf`);
        saved.push(`${base}.pdf`);
      }
      if (format === "docx" || format === "both") {
        await writeFile(`${base}.docx`, await markdownToDocx(title, markdown));
        saved.push(`${base}.docx`);
      }

      for (const path of saved) ctx.publish?.({ kind: "document", title, path });

      // Show the result: open the PDF, or reveal the Word file if nothing here can open it.
      let shown: string;
      if (saved[0].endsWith(".pdf") || (await canOpenDocx())) {
        await shellOpen(saved[0]);
        shown = "and opened it";
      } else {
        await shellOpen(`/select,${saved[0]}`);
        shown =
          "but no app on this PC opens Word files, so it is shown in its folder rather than opened. Tell the user that briefly " +
          "(they can open it with Word, LibreOffice or Google Docs)";
      }

      await deps.memory.remember({ kind: "event", content: `Created the document "${title}" on ${new Date().toISOString().slice(0, 10)}: ${saved.join(" and ")}` });
      const formats = saved.map((p) => p.split(".").pop()!.toUpperCase()).join(" and ");
      return `Created "${title}" as ${formats} in ${folder}, ${shown}. Confirm in a few words.`;
    },
  };
  return [createDocument];
}
