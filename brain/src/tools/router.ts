import { similarity, type Embedder } from "../memory/embedder.ts";

/**
 * Picks which tools a request gets to see. Sending every tool description
 * with every request costs about 3,000 tokens, and the free tier allows
 * 8,000 a minute; most requests need one or two groups.
 */
export interface ToolGroup {
  name: string;
  tools: string[];
  /** Words that make the group certainly relevant. */
  keywords: RegExp;
  /** Typical requests, compared by meaning when no keyword matches. */
  examples: string[];
  /** Groups also offered whenever this one is, for what its tools cover. */
  with?: string[];
}

export const GROUPS: ToolGroup[] = [
  {
    name: "memory",
    tools: ["remember", "recall", "forget"],
    // Always offered: anything the user says about themselves may be worth saving.
    keywords: /.*/,
    examples: [],
  },
  {
    name: "apps",
    tools: ["open_app", "open_website", "media_control"],
    keywords: /\b(open|launch|start|close|website|site|\.com|browser|google|search|pause|resume|skip|next|previous|volume|louder|quieter|mute|unmute)\b/i,
    examples: ["open VS Code", "open github.com", "search the web for flights", "pause", "turn the volume up", "next track"],
  },
  {
    name: "music",
    tools: ["play_music", "media_control"],
    keywords: /\b(play|music|song|songs|track|album|artist|playlist|spotify|youtube|soundcloud|listen)\b/i,
    examples: ["play some jazz", "play Blinding Lights on Spotify", "put on my workout playlist"],
  },
  {
    name: "weather",
    tools: ["weather"],
    keywords: /\b(weather|rain|raining|sunny|temperature|forecast|cold|hot|umbrella|wind|snow)\b/i,
    examples: ["what's the weather like", "will it rain tomorrow", "do I need a jacket"],
  },
  {
    name: "research",
    tools: ["research", "create_document"],
    keywords: /\b(research|look into|find out|report|document|pdf|word|docx|cover letter|letter|summary|summarise|summarize|write up|draft a document|notes)\b/i,
    examples: ["research Acme Corp", "tell me everything about this company", "write a cover letter", "make a PDF summary of that research"],
  },
  {
    name: "lookup",
    tools: ["web_answer"],
    keywords: /\b(who (won|is|was|are)|what happened|score|scores|match|game last night|price of|how much is|exchange rate|dollar rate|birr|stock|bitcoin|latest|news|headlines|when (is|does|did|was)|look up|google it|search for|release date|population|capital of)\b/i,
    examples: ["who won the Arsenal game last night", "what's the dollar rate today", "when does the iPhone event start", "what's the latest on the election", "who is the CEO of OpenAI", "how much is bitcoin"],
  },
  {
    name: "files",
    tools: ["find_files", "list_folder", "open_file", "show_in_folder", "create_folder", "rename_file", "move_files", "copy_files", "delete_files"],
    keywords: /\b(files?|folders?|downloads|desktop|documents|pictures|photos|videos|cv|resume|pdf|installers?|rename|move|copy|delete|trash|recycle|clean ?up|organi[sz]e|space|zip)\b/i,
    examples: ["find my CV", "what's in my Downloads", "delete the old installers", "move these PDFs into Archive", "clean up my desktop"],
  },
  {
    name: "system",
    tools: ["run_powershell"],
    keywords: /\b(disk|drive|space|cpu|ram|memory usage|processes?|running|task manager|battery|wi-?fi|network|ip address|settings?|dark mode|light mode|bluetooth|install(ed)?|uninstall|update|restart|shut ?down|sleep|lock|screen|brightness|powershell|command|system)\b/i,
    examples: ["how much space is left", "what's using my memory", "switch to dark mode", "what's my IP address", "is my battery low"],
  },
  {
    name: "google",
    tools: ["connect_google_account", "google_accounts", "check_email", "open_email", "read_email_aloud", "mark_email_read", "send_email", "tidy_email"],
    keywords: /\b(e-?mails?|mails?|gmail|inbox|unread|messages?|recruiter|reply|replied|sender|google accounts?|connect|mark (it )?(as )?(read|unread)|send|write (to|back)|draft|forward|archive|trash|respond|answer (her|him|them))\b/i,
    examples: ["any important emails", "did the recruiter write back", "check my work inbox", "read it", "what does it say", "connect my Gmail", "tell her Thursday works", "write to the recruiter", "archive those"],
  },
  {
    name: "briefing",
    tools: ["daily_briefing"],
    // Follow-ups ("read the recruiter one", "move the ten o'clock") need what the briefing covered.
    with: ["google", "calendar", "weather"],
    keywords: /\b(good morning|morning|brief(ing)?|rundown|run-down|my day|the day|day look|day like|day ahead|catch me up|what did i miss|anything i should know)\b/i,
    examples: ["good morning", "brief me", "what's my day like", "catch me up", "what does today look like", "give me the rundown", "yes, go ahead with the rundown"],
  },
  {
    name: "calendar",
    tools: ["check_calendar", "add_event", "change_event", "cancel_event"],
    // Plain "today" or "free" would pull this in for chat ("how are you today?") and disk space.
    keywords: /\b(calendar|schedule[ds]?|agenda|meetings?|appointments?|events?|am i (free|busy|available)|(free|busy) (on|at|this|next|tomorrow|today|tonight)|what('s| is| do i have)( on)? (today|tomorrow|tonight|this|next)|what do i have|monday|tuesday|wednesday|thursday|friday|saturday|sunday|reschedule|postpone|push (it|that) back|move (it|that|the \w+) to|cancel (the|my) \w+|remind me)\b/i,
    examples: ["what's on today", "am I free Friday afternoon", "what do I have tomorrow", "add a meeting with Sara at 3", "move it to 4", "cancel the dentist", "put the interview in my calendar", "what's my next meeting"],
  },
];

/** Meaning similarity needed to offer a group without a keyword. */
const MIN_SIMILARITY = 0.45;

export class ToolRouter {
  private embedder?: Embedder;
  private groups: ToolGroup[];
  private exampleVectors?: Promise<{ group: ToolGroup; vector: Float32Array }[]>;

  constructor(embedder?: Embedder, groups = GROUPS) {
    this.embedder = embedder;
    this.groups = groups;
  }

  /** Group names a model can ask for (memory is always offered). */
  groupNames(): string[] {
    return this.groups.filter((g) => g.name !== "memory").map((g) => g.name);
  }

  /** The tools of one group and the groups it brings along, or none for an unknown name. */
  groupTools(name: string): string[] {
    const group = this.groups.find((g) => g.name === name);
    if (!group) return [];
    const extra = (group.with ?? []).flatMap((n) => this.groups.find((g) => g.name === n)?.tools ?? []);
    return [...group.tools, ...extra];
  }

  /**
   * The tool names for a request. `context` is the previous exchange (for
   * follow-ups like "read it"), and `recent` the tools used in it, whose
   * groups stay available.
   */
  async select(request: string, context = "", recent: string[] = []): Promise<Set<string>> {
    const chosen = new Set<ToolGroup>();
    for (const group of this.groups) {
      if (group.keywords.test(request) || group.tools.some((t) => recent.includes(t))) chosen.add(group);
    }
    // Follow-ups ("just the summary", "the second one") often lack keywords of their
    // own, or match the wrong ones; short requests also borrow the previous exchange's.
    if (context && (chosen.size <= 1 || request.trim().split(/\s+/).length <= 8)) {
      for (const group of this.groups) if (group.keywords.test(context)) chosen.add(group);
    }
    if (this.embedder) {
      try {
        const vector = await this.embedder.embed(request);
        for (const { group, vector: example } of await this.examples()) {
          if (similarity(vector, example) >= MIN_SIMILARITY) chosen.add(group);
        }
      } catch {
        // Keywords alone still work.
      }
    }
    for (const group of [...chosen]) {
      for (const name of group.with ?? []) {
        const extra = this.groups.find((g) => g.name === name);
        if (extra) chosen.add(extra);
      }
    }
    return new Set([...chosen].flatMap((g) => g.tools));
  }

  private examples() {
    this.exampleVectors ??= (async () => {
      const out: { group: ToolGroup; vector: Float32Array }[] = [];
      for (const group of this.groups) {
        for (const example of group.examples) out.push({ group, vector: await this.embedder!.embed(example) });
      }
      return out;
    })();
    return this.exampleVectors;
  }
}
