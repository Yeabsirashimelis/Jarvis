import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { DECLINED } from "../approvals.ts";
import type { Tool } from "./registry.ts";

const MAX_COMMAND = 4000;
/** Output handed back to the model; the rest is cut (it costs tokens). */
const MAX_OUTPUT = 2500;
const DEFAULT_TIMEOUT_S = 60;
const MAX_TIMEOUT_S = 300;

export interface CommandResult {
  output: string;
  errors: string;
  exitCode: number | null;
  timedOut: boolean;
}

// The user's command runs inside a script block so that everything it prints,
// errors included, comes back as text, and so we know whether it failed.
function wrap(command: string): string {
  return [
    "$ErrorActionPreference = 'Continue'",
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$Error.Clear()",
    "$__out = & {",
    command,
    "} *>&1 | Out-String -Width 160",
    "[Console]::Out.Write($__out)",
    "if ($Error.Count -gt 0) { [Console]::Error.Write((($Error | Select-Object -First 5 | ForEach-Object { $_.ToString() }) -join [Environment]::NewLine)); exit 1 }",
    "exit 0",
  ].join("\n");
}

/**
 * Runs a PowerShell command as the user (never elevated), from their home
 * folder, with no window and no way to prompt for input. A command still
 * running at the time limit is stopped along with anything it started.
 */
export function runPowerShell(command: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    // Encoded as one argument so multi-line scripts parse whole (stdin is read line by line).
    const encoded = Buffer.from(wrap(command), "utf16le").toString("base64");
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      cwd: homedir(),
      windowsHide: true,
    });
    let output = "";
    let errors = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (d: string) => (output += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (errors += d));

    // Killing powershell.exe alone would leave what it started running.
    const killTree = () => {
      if (child.pid) spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_S * 1000);
    const onAbort = () => killTree();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (options.signal?.aborted) return reject(options.signal.reason);
      resolve({ output: output.trim(), errors: errors.trim(), exitCode: code, timedOut });
    });
    child.stdin.end();
  });
}

function clip(text: string, max = MAX_OUTPUT): string {
  return text.length > max ? `${text.slice(0, max)}\n…(${text.length - max} more characters cut)` : text;
}

/** What the model reads back: short, honest about failures and timeouts. */
export function describeResult(result: CommandResult, timeoutS: number): string {
  const output = result.output ? `Output:\n${clip(result.output)}` : "It printed nothing.";
  if (result.timedOut) return `Stopped after ${timeoutS} seconds because it was still running. ${output}`;
  if (result.exitCode !== 0) {
    const why = result.errors ? `Errors:\n${clip(result.errors, 800)}` : `Exit code ${result.exitCode}.`;
    return `Error: the command failed. ${why}${result.output ? `\n${output}` : ""}`;
  }
  return `Ran it. ${output}`;
}

export function shellTools(run = runPowerShell): Tool[] {
  return [
    {
      name: "run_powershell",
      description:
        "Runs a PowerShell command on the user's PC, as the user (not administrator). Use it for system tasks no other tool covers: settings, processes, disk space, network, installed programs and the like. Prefer the dedicated tools for apps, files, music and media. Keep commands short and non-interactive.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "The PowerShell command or short script." },
          summary: { type: "string", description: 'What it does, in a few plain words for the user, e.g. "Check free disk space".' },
          timeout_seconds: { type: "number", description: `Default ${DEFAULT_TIMEOUT_S}, at most ${MAX_TIMEOUT_S}.` },
        },
        required: ["command", "summary"],
      },
      async run(args, ctx) {
        const command = String(args.command ?? "").trim();
        const summary = String(args.summary ?? "").trim().replace(/[.!?]+$/, "") || "Run a PowerShell command";
        if (!command) return "Error: no command was given.";
        if (command.length > MAX_COMMAND) return `Error: that command is ${command.length} characters; keep it under ${MAX_COMMAND}.`;
        if (!ctx.requestApproval) return "Error: approvals are not available here, so I can't run commands.";
        const timeoutS = Math.min(Math.max(Number(args.timeout_seconds) || DEFAULT_TIMEOUT_S, 5), MAX_TIMEOUT_S);

        const ok = await ctx.requestApproval({
          title: summary,
          detail: `Runs in PowerShell as you (not as administrator). It is stopped if it takes longer than ${timeoutS} seconds.`,
          command,
        });
        if (!ok) return DECLINED;
        const result = await run(command, { timeoutMs: timeoutS * 1000, signal: ctx.signal });
        return describeResult(result, timeoutS);
      },
    },
  ];
}
