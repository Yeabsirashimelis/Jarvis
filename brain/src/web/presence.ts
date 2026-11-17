import { basename } from "node:path";
import { DECLINED, type ApprovalRequest } from "../approvals.ts";
import type { ToolCall } from "../groq.ts";
import type { BrainMessage } from "../protocol.ts";
import { looksFailed as failed, type Artifact } from "../tools/registry.ts";
import type { UiHub } from "./ui-hub.ts";

/** Piper speaks roughly this many characters a second (same estimate as the assistant). */
const SPOKEN_CHARS_PER_SECOND = 14;
/**
 * If Jarvis shows "listening" or "thinking" this long with nothing happening
 * (no speech, no running task), something upstream was lost: stand by again
 * rather than leave the Command Center stuck.
 */
const STUCK_MS = 60_000;

/** What a tool call looks like as a task on the Command Center. */
export function taskLabel(call: ToolCall): string | null {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(call.arguments || "{}");
  } catch {
    // Fall through with no arguments.
  }
  const s = (key: string) => String(args[key] ?? "").trim();
  switch (call.name) {
    case "research":
      return `Researching: ${s("question")}`;
    case "create_document":
      return `Writing: ${s("title")}`;
    case "play_music":
      return `Playing ${s("query")}${s("platform") ? ` on ${s("platform").replace("_", " ")}` : ""}`;
    case "open_app":
      return `Opening ${s("name")}`;
    case "open_website":
      return `Opening ${s("target")}`;
    case "weather":
      return `Checking the weather${s("location") ? ` in ${s("location")}` : ""}`;
    case "find_files":
      return `Searching files${s("query") ? `: ${s("query")}` : ""}`;
    case "list_folder":
      return `Looking in ${s("folder")}`;
    case "open_file":
      return `Opening ${s("path").split(/[\\/]/).pop()}`;
    case "show_in_folder":
      return "Showing a file in Explorer";
    case "create_folder":
      return `Creating folder ${s("path").split(/[\\/]/).pop()}`;
    case "rename_file":
      return `Renaming to ${s("new_name")}`;
    case "move_files":
    case "copy_files":
    case "delete_files": {
      const n = Array.isArray(args.paths) ? args.paths.length : 0;
      const verb = call.name === "move_files" ? "Moving" : call.name === "copy_files" ? "Copying" : "Deleting";
      return `${verb} ${n} item${n === 1 ? "" : "s"}`;
    }
    case "run_powershell":
      return `Running: ${s("summary") || "a command"}`;
    case "media_control":
      return `Media: ${s("action").replace("_", " ")}`;
    // Memory bookkeeping isn't worth a task card.
    case "remember":
    case "recall":
    case "forget":
      return null;
    default:
      return call.name;
  }
}

export { looksFailed as failed } from "../tools/registry.ts";

/**
 * Turns the brain's traffic into what the Command Center shows: Jarvis's
 * state, the conversation, task cards and feed entries.
 */
export class Presence {
  private hub: UiHub;
  private mounts: { reports: string; documents: string };
  private speakingUntil = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private afterSpeech: ReturnType<typeof setTimeout> | null = null;
  /** True from a request until its reply has ended. */
  private busy = false;
  private stuckTimer: ReturnType<typeof setTimeout> | null = null;
  private stuckMs: number;

  constructor(hub: UiHub, mounts: { reports: string; documents: string }, options: { stuckMs?: number } = {}) {
    this.hub = hub;
    this.mounts = mounts;
    this.stuckMs = options.stuckMs ?? STUCK_MS;
  }

  /** (Re)starts the stuck check; any sign of progress calls this again. */
  private watch(): void {
    if (this.stuckTimer) clearTimeout(this.stuckTimer);
    this.stuckTimer = setTimeout(() => {
      const state = this.hub.state;
      if (state.state !== "listening" && state.state !== "thinking") return;
      // A long research or document task is progress, not a hang.
      if (state.tasks.some((t) => t.status === "running")) return this.watch();
      this.busy = false;
      this.hub.feed("No reply came back, so I stopped waiting. Please ask again.", "attention");
      this.becomeIdle();
    }, this.stuckMs);
    // The check alone mustn't keep the process alive.
    this.stuckTimer.unref?.();
  }

  coreConnected(connected: boolean): void {
    this.hub.setCoreConnected(connected);
    if (!connected) {
      this.busy = false;
      this.becomeIdle();
    }
  }

  listening(): void {
    this.watch();
    this.cancelIdle();
    this.busy = true;
    this.hub.setState("listening");
  }

  /** The core listened (after the wake word or a reply) but nobody spoke. */
  cancelled(): void {
    this.busy = false;
    this.becomeIdle();
  }

  /** A typed request, or a spoken one once the recording has ended. */
  thinking(userText?: string): void {
    this.watch();
    this.cancelIdle();
    this.busy = true;
    if (userText) this.hub.chat("user", userText);
    this.hub.setState("thinking");
  }

  /** Mirrors a message the brain sends to the core. */
  sent(message: BrainMessage): void {
    switch (message.type) {
      case "transcript":
        this.thinking(message.text);
        break;
      case "speak": {
        this.watch();
        this.cancelIdle();
        this.hub.chat("jarvis", message.text);
        this.hub.setState("speaking");
        const seconds = message.text.length / SPOKEN_CHARS_PER_SECOND + 0.3;
        this.speakingUntil = Math.max(Date.now(), this.speakingUntil) + seconds * 1000;
        // After an acknowledgement ("On it"), she is still working, not talking.
        if (this.afterSpeech) clearTimeout(this.afterSpeech);
        this.afterSpeech = setTimeout(() => {
          if (this.busy) this.hub.setState("thinking");
        }, this.speakingUntil - Date.now());
        break;
      }
      case "reply_end":
      case "no_speech":
        this.busy = false;
        this.scheduleIdle();
        break;
      case "stop":
        this.busy = false;
        this.speakingUntil = 0;
        this.becomeIdle();
        break;
      case "error":
        this.busy = false;
        this.hub.feed(message.message, "attention");
        this.scheduleIdle();
        break;
    }
  }

  toolStarted(call: ToolCall): ((result: string, outcome?: "waiting" | "partial") => void) | void {
    this.watch();
    const label = taskLabel(call);
    if (!label) return;
    const id = this.hub.startTask(label);
    return (result, outcome) => {
      // A "no" to the approval card isn't a failure, and certainly not done.
      const status = result.startsWith(DECLINED) ? "cancelled" : (outcome ?? !failed(result));
      this.hub.finishTask(id, status, status === "cancelled" ? "You said no, so nothing was changed." : result.split("\n")[0].slice(0, 160));
    };
  }

  artifact(artifact: Artifact): void {
    const folder = artifact.kind === "report" ? this.mounts.reports : this.mounts.documents;
    const link = `${folder}/${encodeURIComponent(basename(artifact.path))}`;
    const label = artifact.kind === "report" ? "Report ready" : `Document saved (${artifact.path.split(".").pop()!.toUpperCase()})`;
    this.hub.feed(`${label}: ${artifact.title}`, "done", link);
  }

  approvalRequested(request: ApprovalRequest): void {
    this.hub.approvalRequested(request);
    this.hub.feed(`Waiting for your approval: ${request.title}`, "attention");
  }

  blocked(title: string, reason: string): void {
    this.hub.feed(`Refused for safety: ${title} (${reason})`, "attention");
  }

  approvalResolved(id: number, approved: boolean): void {
    const request = this.hub.state.approvals.find((a) => a.id === id);
    this.hub.approvalResolved(id, approved);
    if (request) this.hub.feed(`${approved ? "Approved" : "Cancelled"}: ${request.title}`, approved ? "done" : "info");
  }

  private scheduleIdle(): void {
    this.cancelIdle();
    this.idleTimer = setTimeout(() => this.becomeIdle(), Math.max(0, this.speakingUntil - Date.now()));
  }

  private becomeIdle(): void {
    if (this.stuckTimer) clearTimeout(this.stuckTimer);
    this.stuckTimer = null;
    this.cancelIdle();
    this.hub.setState("idle");
  }

  private cancelIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}
