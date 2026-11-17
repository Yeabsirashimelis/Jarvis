import { EventEmitter } from "node:events";
import type { Decision } from "./activity.ts";
import { SafetyPolicy } from "./policy.ts";

/** How a request that reached the user ended (blocked ones never do). */
export type Answer = Exclude<Decision, "blocked">;

/** Something Jarvis wants to do that changes the PC, shown to the user for a decision. */
export interface ApprovalRequest {
  id: number;
  /** One line, e.g. "Delete 14 files from Downloads". */
  title: string;
  /** What exactly will happen, including how to undo it if possible. */
  detail: string;
  /** The exact command, when there is one, so the user can see it. */
  command?: string;
  /** Files or folders the action changes, checked against the safety policy. */
  paths?: string[];
  createdAt: string;
}

/** What a tool asks for. */
export type ApprovalAsk = Omit<ApprovalRequest, "id" | "createdAt"> & {
  /** What to say out loud; defaults to the title plus "Shall I go ahead?". */
  question?: string;
};

/** What a tool returns when the user says no, so the model drops it. */
export const DECLINED = "The user declined, so nothing was changed. Acknowledge it in a few words and do not ask again.";

/** Thrown for actions the safety policy forbids; no approval is asked for. */
export class BlockedError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Blocked for safety: ${reason}. This can't be approved; tell the user you won't do it and why, in a few words. This applies to this action only, not to other requests.`);
    this.reason = reason;
  }
}

export interface ApprovalEvents {
  requested: [request: ApprovalRequest];
  blocked: [title: string, reason: string];
  resolved: [id: number, approved: boolean, answer: Answer];
}

const YES = /^(yes|yeah|yep|yup|sure|ok|okay|go ahead|do it|proceed|approve|approved|confirm|confirmed|please do|affirmative|go for it)\b/;
const NO = /^(no|nope|nah|cancel|stop|don't|do not|abort|never mind|nevermind|deny|denied|negative|hold on|wait)\b/;

/** Yes and no said anywhere in a short answer: "I approved", "I said yes", "no, leave it". */
const YES_ANYWHERE = /\b(yes|yeah|yep|yup|sure|okay|ok|approve|approved|go ahead|do it|run it|proceed|confirm|confirmed|please do|go for it|of course|absolutely)\b/;
const NO_ANYWHERE = /\b(no|nope|nah|not|don't|dont|do not|cancel|cancelled|stop|abort|never mind|nevermind|deny|denied|leave it|skip it)\b/;
/** Longer than this, words are a new request rather than an answer. */
const ANSWER_WORDS = 10;

const normalise = (text: string) => text.toLowerCase().replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim();

/**
 * Reads a spoken or typed answer as yes, no, or neither. A short answer that
 * holds both ("I'll let you not run it") is neither: better to ask than guess.
 */
export function parseYesNo(text: string): boolean | null {
  const t = normalise(text);
  if (NO.test(t)) return false;
  if (YES.test(t)) return true;
  if (t.split(" ").length > ANSWER_WORDS) return null;
  const yes = YES_ANYWHERE.test(t);
  const no = NO_ANYWHERE.test(t);
  return yes === no ? null : yes;
}

/**
 * An attempt at answering rather than a new request: very short, or a short
 * reply that mentions yes or no at all ("I'll let you not run it, okay").
 */
export function soundsLikeAnswer(text: string): boolean {
  const t = normalise(text);
  const words = t.split(" ").filter(Boolean).length;
  if (words === 0) return false;
  return words <= 6 || (words <= ANSWER_WORDS && (YES_ANYWHERE.test(t) || NO_ANYWHERE.test(t)));
}

/**
 * Pending decisions on risky actions. A tool asks and waits; the user answers
 * by voice, by typing, or with the Command Center's buttons. No answer means no.
 */
export class Approvals extends EventEmitter<ApprovalEvents> {
  private nextId = 1;
  private pending = new Map<number, { request: ApprovalRequest; settle: (answer: Answer) => void }>();
  private policy: SafetyPolicy;

  constructor(policy = new SafetyPolicy()) {
    super();
    this.policy = policy;
  }

  hasPending(): boolean {
    return this.pending.size > 0;
  }

  list(): ApprovalRequest[] {
    return [...this.pending.values()].map((p) => p.request);
  }

  /**
   * Resolves "approved" only if the user says yes before the timeout or abort.
   * Rejects with BlockedError, without asking, if the policy forbids it.
   */
  request(ask: Omit<ApprovalRequest, "id" | "createdAt">, signal: AbortSignal, timeoutMs = 60_000): Promise<Answer> {
    const reason = this.blockedReason(ask);
    if (reason) {
      this.emit("blocked", ask.title, reason);
      return Promise.reject(new BlockedError(reason));
    }
    const request: ApprovalRequest = { ...ask, id: this.nextId++, createdAt: new Date().toISOString() };
    return new Promise<Answer>((resolve) => {
      const timer = setTimeout(() => this.settle(request.id, "expired"), timeoutMs);
      const onAbort = () => this.settle(request.id, "cancelled");
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(request.id, {
        request,
        settle: (answer) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          resolve(answer);
        },
      });
      this.emit("requested", request);
    });
  }

  blockedReason(ask: { command?: string; paths?: string[] }): string | null {
    if (ask.command) {
      const reason = this.policy.checkCommand(ask.command);
      if (reason) return reason;
    }
    for (const path of ask.paths ?? []) {
      const reason = this.policy.checkPath(path);
      if (reason) return reason;
    }
    return null;
  }

  /** Returns false if there was no such pending request. */
  resolve(id: number, approved: boolean): boolean {
    return this.settle(id, approved ? "approved" : "declined");
  }

  private settle(id: number, answer: Answer): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    entry.settle(answer);
    this.emit("resolved", id, answer === "approved", answer);
    return true;
  }

  /** Answers the most recent request, as a spoken "yes" or "no" would. */
  answerLatest(approved: boolean): boolean {
    const latest = [...this.pending.keys()].at(-1);
    return latest !== undefined && this.resolve(latest, approved);
  }
}
