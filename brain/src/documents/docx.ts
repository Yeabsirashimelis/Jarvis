import { Document, ExternalHyperlink, HeadingLevel, LevelFormat, Packer, Paragraph, TextRun, type ParagraphChild } from "docx";
import { marked, type Token, type Tokens } from "marked";

const HEADINGS = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4];

interface Style {
  bold?: boolean;
  italics?: boolean;
  code?: boolean;
}

/** Converts inline Markdown (bold, italics, links, code) into Word runs. */
function inline(tokens: Token[] | undefined, style: Style = {}): ParagraphChild[] {
  const runs: ParagraphChild[] = [];
  for (const token of tokens ?? []) {
    switch (token.type) {
      case "strong":
        runs.push(...inline((token as Tokens.Strong).tokens, { ...style, bold: true }));
        break;
      case "em":
        runs.push(...inline((token as Tokens.Em).tokens, { ...style, italics: true }));
        break;
      case "codespan":
        runs.push(new TextRun({ text: (token as Tokens.Codespan).text, font: "Consolas", ...style }));
        break;
      case "link": {
        const link = token as Tokens.Link;
        runs.push(
          new ExternalHyperlink({
            link: link.href,
            children: [new TextRun({ text: link.text, style: "Hyperlink", ...style })],
          }),
        );
        break;
      }
      case "br":
        runs.push(new TextRun({ text: "", break: 1 }));
        break;
      default: {
        const t = token as Tokens.Text;
        if (t.tokens?.length) runs.push(...inline(t.tokens, style));
        else runs.push(new TextRun({ text: decode(t.text ?? token.raw), bold: style.bold, italics: style.italics }));
      }
    }
  }
  return runs;
}

const decode = (s: string) =>
  s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

function blocks(tokens: Token[], listLevel = 0): Paragraph[] {
  const out: Paragraph[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case "heading": {
        const h = token as Tokens.Heading;
        out.push(new Paragraph({ heading: HEADINGS[Math.min(h.depth, 4) - 1], children: inline(h.tokens) }));
        break;
      }
      case "paragraph":
        out.push(new Paragraph({ children: inline((token as Tokens.Paragraph).tokens), spacing: { after: 160 } }));
        break;
      case "list": {
        const list = token as Tokens.List;
        for (const item of list.items) {
          const [first, ...rest] = item.tokens;
          const children = first && "tokens" in first ? inline((first as Tokens.Text).tokens) : inline([first]);
          out.push(
            new Paragraph({
              children,
              numbering: { reference: list.ordered ? "numbered" : "bullets", level: Math.min(listLevel, 2) },
            }),
          );
          out.push(...blocks(rest, listLevel + 1));
        }
        break;
      }
      case "blockquote":
        for (const p of blocks((token as Tokens.Blockquote).tokens, listLevel)) out.push(p);
        break;
      case "code":
        for (const line of (token as Tokens.Code).text.split("\n")) {
          out.push(new Paragraph({ children: [new TextRun({ text: line, font: "Consolas", size: 20 })] }));
        }
        break;
      case "hr":
        out.push(new Paragraph({ border: { bottom: { style: "single", size: 6, color: "B0B0B0", space: 1 } } }));
        break;
      case "space":
        break;
      default:
        if ("text" in token && typeof token.text === "string" && token.text.trim()) {
          out.push(new Paragraph({ children: [new TextRun(decode(token.text))] }));
        }
    }
  }
  return out;
}

const listLevels = (format: (typeof LevelFormat)[keyof typeof LevelFormat], text: (level: number) => string) =>
  [0, 1, 2].map((level) => ({
    level,
    format,
    text: text(level),
    style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
  }));

/** Builds a Word document from Markdown. The title becomes the document's first heading. */
export async function markdownToDocx(title: string, markdown: string): Promise<Buffer> {
  const doc = new Document({
    creator: "Jarvis",
    title,
    styles: { default: { document: { run: { font: "Calibri", size: 22 } } } },
    numbering: {
      config: [
        { reference: "bullets", levels: listLevels(LevelFormat.BULLET, (l) => ["•", "◦", "▪"][l]) },
        { reference: "numbered", levels: listLevels(LevelFormat.DECIMAL, (l) => `%${l + 1}.`) },
      ],
    },
    sections: [
      {
        // A configured Lexer: marked.lexer() ignores options passed to it, and
        // `breaks` is needed so single newlines (addresses, signatures) survive.
        children: [
          new Paragraph({ heading: HeadingLevel.TITLE, children: [new TextRun(title)] }),
          ...blocks(new marked.Lexer({ gfm: true, breaks: true }).lex(markdown)),
        ],
      },
    ],
  });
  return Packer.toBuffer(doc);
}
