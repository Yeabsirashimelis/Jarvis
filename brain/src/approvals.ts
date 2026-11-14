import { EventEmitter } from "node:events";

/** Something Jarvis wants to do that changes the PC, shown to the user for a decision. */
export interface ApprovalRequest {
  id: number;
  /** One line, e.g. "Delete 14 files from Downloads". */
  title: string;
  /** What exactly will happen, including how to undo it if possible. */
  detail: string;
  /** The exact command, when there is one, so the user can see it. */
  command?: string;
  createdAt: string;
}

/** What a tool asks for. */
export type ApprovalAsk = Omit<ApprovalRequest, "id" | "createdAt"> & {
  /** What to say out loud; defaults to the title plus "Shall I go ahead?". */
  question?: string;
};

/** What a tool returns when the user says no, so the model drops it. */
export const DECLINED = "The user declined, so nothing was changed. Acknowledge it in a few words and do not ask again.";

export interface ApprovalEvents {
  requested: [request: ApprovalRequest];
  resolved: [id: number, approved: boolean];
}

const YES = /^(yes|yeah|yep|yup|sure|ok|okay|go ahead|do it|proceed|approve|approved|confirm|confirmed|please do|affirmative|go for it)\b/;
const NO = /^(no|nope|nah|cancel|stop|don't|do not|abort|never mind|nevermind|deny|denied|negative|hold on|wait)\b/;

/** Reads a spoken or typed answer as yes, no, or neither. */
export function parseYesNo(text: string): boolean | null {
  const t = text.toLowerCase().replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim();
  if (NO.test(t)) return false;
  if (YES.test(t)) return true;
  return null;
}

/**
 * Pending decisions on risky actions. A tool asks and waits; the user answers
 * by voice, by typing, or with the Command Center's buttons. No answer means no.
 */
export class Approvals extends EventEmitter<ApprovalEvents> {
  private nextId = 1;
  private pending = new Map<number, { request: ApprovalRequest; settle: (ok: boolean) => void }>();

  hasPending(): boolean {
    return this.pending.size > 0;
  }

  list(): ApprovalRequest[] {
    return [...this.pending.values()].map((p) => p.request);
  }

  /** Resolves true only if the user approves before the timeout or abort. */
  request(ask: Omit<ApprovalRequest, "id" | "createdAt">, signal: AbortSignal, timeoutMs = 60_000): Promise<boolean> {
    const request: ApprovalRequest = { ...ask, id: this.nextId++, createdAt: new Date().toISOString() };
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.resolve(request.id, false), timeoutMs);
      const onAbort = () => this.resolve(request.id, false);
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(request.id, {
        request,
        settle: (ok) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          resolve(ok);
        },
      });
      this.emit("requested", request);
    });
  }

  /** Returns false if there was no such pending request. */
  resolve(id: number, approved: boolean): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    entry.settle(approved);
    this.emit("resolved", id, approved);
    return true;
  }

  /** Answers the most recent request, as a spoken "yes" or "no" would. */
  answerLatest(approved: boolean): boolean {
    const latest = [...this.pending.keys()].at(-1);
    return latest !== undefined && this.resolve(latest, approved);
  }
}
