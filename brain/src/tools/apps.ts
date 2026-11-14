import type { Tool } from "./registry.ts";
import { powershell, shellOpen } from "./windows.ts";

export interface StartApp {
  name: string;
  appId: string;
}

/** Common spoken names that don't share words with the real app name. */
const ALIASES: Record<string, string> = {
  vscode: "visual studio code",
  "vs code": "visual studio code",
  code: "visual studio code",
  chrome: "google chrome",
  edge: "microsoft edge",
  browser: "microsoft edge",
  explorer: "file explorer",
  files: "file explorer",
  "control panel": "control panel",
  cmd: "command prompt",
  powershell: "windows powershell",
  calc: "calculator",
};

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function score(query: string, name: string): number {
  const q = normalize(query);
  const n = normalize(name);
  if (!q) return 0;
  if (n === q) return 100;
  if (n.startsWith(q)) return 85;
  const qWords = q.split(" ");
  const nWords = n.split(" ");
  if (qWords.every((w) => nWords.includes(w))) return 75;
  if (n.includes(q)) return 65;
  if (qWords.every((w) => nWords.some((nw) => nw.startsWith(w)))) return 55;
  const initials = nWords.map((w) => w[0]).join("");
  if (q.replace(/ /g, "") === initials) return 50;
  return 0;
}

/**
 * Picks the app the user most likely meant. Returns several when the top
 * candidates tie, so the assistant can ask instead of guessing.
 */
export function matchApps(query: string, apps: StartApp[]): StartApp[] {
  const wanted = ALIASES[normalize(query)] ?? query;
  const scored = apps
    .map((app) => ({ app, score: Math.max(score(wanted, app.name), score(query, app.name)) }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.app.name.length - b.app.name.length);
  if (scored.length === 0) return [];
  const best = scored[0].score;
  if (best === 100) return [scored[0].app];
  return scored.filter((s) => s.score === best).slice(0, 5).map((s) => s.app);
}

async function listApps(): Promise<StartApp[]> {
  const json = await powershell("Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress");
  const rows = JSON.parse(json) as { Name: string; AppID: string }[] | { Name: string; AppID: string };
  return (Array.isArray(rows) ? rows : [rows]).map((r) => ({ name: r.Name, appId: r.AppID }));
}

let cache: { apps: StartApp[]; at: number } | null = null;

/** Apps in the Start menu, re-read every few minutes so new installs show up. */
export async function installedApps(): Promise<StartApp[]> {
  if (!cache || Date.now() - cache.at > 10 * 60_000) cache = { apps: await listApps(), at: Date.now() };
  return cache.apps;
}

export function appTools(): Tool[] {
  const apps = installedApps;

  const openApp: Tool = {
    name: "open_app",
    description: "Open an installed application by name, e.g. 'VS Code', 'Chrome', 'Calculator', 'Spotify', 'Settings'.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
    async run(args) {
      const name = String(args.name ?? "").trim();
      const matches = matchApps(name, await apps());
      if (matches.length === 0) return `No installed app matches "${name}".`;
      if (matches.length > 1) {
        return `Several apps match "${name}": ${matches.map((m) => m.name).join(", ")}. Ask the user which one.`;
      }
      await shellOpen(`shell:AppsFolder\\${matches[0].appId}`);
      return `Opened ${matches[0].name}.`;
    },
  };

  return [openApp];
}
