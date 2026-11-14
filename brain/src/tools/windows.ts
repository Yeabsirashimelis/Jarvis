import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Runs a PowerShell script and returns its standard output. */
export async function powershell(script: string, signal?: AbortSignal): Promise<string> {
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    signal,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/**
 * Opens a URL, file, folder, `shell:` path or registered protocol link the
 * same way double-clicking it would. Arguments are passed straight to
 * Explorer, never through a shell, so the target can't run extra commands.
 */
export async function shellOpen(target: string): Promise<void> {
  // Explorer often exits with code 1 even when it opened the target.
  await run("explorer.exe", [target], { windowsHide: true }).catch((err: { code?: number }) => {
    if (err.code !== 1) throw err;
  });
}

/** Quotes a value for use inside a single-quoted PowerShell string. */
export function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}
