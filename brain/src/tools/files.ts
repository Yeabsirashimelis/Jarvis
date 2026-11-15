import { existsSync } from "node:fs";
import { cp, mkdir, rename, rm, stat } from "node:fs/promises";
import { win32 } from "node:path";
import { DECLINED } from "../approvals.ts";
import { friendlyName, resolvePath, type Places } from "../files/places.ts";
import { recycle } from "../files/recycle.ts";
import { formatDate, formatSize, KINDS, listFolder, measure, searchFiles, type FileInfo, type Kind, type Measured, type SortOrder } from "../files/search.ts";
import type { Tool, ToolContext } from "./registry.ts";
import { shellOpen } from "./windows.ts";

/** Opening these runs a program, so it needs approval like any other change. */
const RUNS_CODE = new Set(["exe", "msi", "msix", "appx", "bat", "cmd", "com", "ps1", "vbs", "vbe", "js", "jse", "wsf", "scr", "reg", "hta", "lnk", "url"]);
const MAX_PATHS = 200;
const LIST_LIMIT = 40;

export interface FileToolsOptions {
  /** Where the user's main folders are; looked up once, on first use. */
  places: () => Promise<Places>;
  /** Sends paths to the Recycle Bin (replaced in tests). */
  recycle?: typeof recycle;
  /** Opens a file or folder, or reveals it with "/select," (replaced in tests). */
  open?: (target: string) => Promise<void>;
  /** Fixed drives to include in an "everywhere" search. */
  drives?: () => string[];
}

const KIND_NAMES = Object.keys(KINDS) as Kind[];

function line(f: FileInfo): string {
  return `${f.path} — ${f.isFolder ? "folder" : formatSize(f.size)} — ${formatDate(f.modified)}`;
}

function names(paths: string[], max = 12): string {
  const shown = paths.slice(0, max).map((p) => win32.basename(p));
  return paths.length > max ? `${shown.join("\n")}\n…and ${paths.length - max} more` : shown.join("\n");
}

function count(n: number, what: string): string {
  return `${n} ${what}${n === 1 ? "" : /(s|ch|sh|x)$/.test(what) ? "es" : "s"}`;
}

/** "holiday.jpg", "the folder Old", "3 files", "2 folders and 1 file". */
function picked(paths: string[], m: Measured): string {
  if (paths.length === 1) return m.pickedFolders ? `the folder ${win32.basename(paths[0])}` : win32.basename(paths[0]);
  const parts = [m.pickedFolders && count(m.pickedFolders, "folder"), m.pickedFiles && count(m.pickedFiles, "file")].filter(Boolean);
  return parts.join(" and ");
}

/** "500 KB", or for folders "12 files, 1.4 GB" (with "at least" if not fully counted). */
function contents(m: Measured): string {
  const size = `${m.complete ? "" : "at least "}${formatSize(m.bytes)}`;
  return m.pickedFolders ? `${m.complete ? "" : "at least "}${count(m.files, "file")}, ${formatSize(m.bytes)}` : size;
}

function fixedDrives(): string[] {
  return "CDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((l) => `${l}:\\`).filter((d) => existsSync(d));
}

/** Moves across drives too, where a plain rename isn't possible. */
async function moveOne(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    await cp(from, to, { recursive: true, errorOnExist: true, force: false });
    await rm(from, { recursive: true });
  }
}

async function ask(ctx: ToolContext, ask: Parameters<NonNullable<ToolContext["requestApproval"]>>[0]): Promise<boolean> {
  if (!ctx.requestApproval) throw new Error("approvals are not available here, so I can't change files");
  return ctx.requestApproval(ask);
}

export function fileTools(options: FileToolsOptions): Tool[] {
  const doRecycle = options.recycle ?? recycle;
  const open = options.open ?? shellOpen;
  const drives = options.drives ?? fixedDrives;

  /** Resolves every path argument, or explains which one it couldn't place. */
  async function resolveAll(inputs: unknown): Promise<{ paths: string[]; places: Places } | string> {
    const places = await options.places();
    const list = (Array.isArray(inputs) ? inputs : [inputs]).map((p) => String(p ?? "").trim()).filter(Boolean);
    if (list.length === 0) return "Error: no file or folder was given.";
    if (list.length > MAX_PATHS) return `Error: that's ${list.length} items; I handle at most ${MAX_PATHS} at a time.`;
    const paths: string[] = [];
    for (const input of list) {
      const path = resolvePath(input, places);
      if (!path) return `Error: I can't tell where "${input}" is. Use a full path, or start with a folder like Downloads or Desktop.`;
      paths.push(path);
    }
    return { paths, places };
  }

  return [
    {
      name: "find_files",
      ack: ["Let me look, {title}.", "Searching now.", "One moment, I'll find it."],
      description:
        "Finds the user's files by name, type, size or age (in their main folders unless a folder is given). Use it to get exact paths before opening, moving or deleting.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: 'Name words, e.g. "cv", or a pattern like "*.pdf".' },
          folder: { type: "string" },
          kind: { type: "string", enum: KIND_NAMES },
          newer_than_days: { type: "number" },
          older_than_days: { type: "number" },
          larger_than_mb: { type: "number" },
          folders_only: { type: "boolean" },
          everywhere: { type: "boolean", description: "Search all drives; only if the usual folders found nothing." },
        },
      },
      async run(args, ctx) {
        const places = await options.places();
        let roots: string[];
        if (args.folder) {
          const folder = resolvePath(String(args.folder), places);
          if (!folder || !existsSync(folder)) return `Error: I couldn't find the folder "${args.folder}".`;
          roots = [folder];
        } else {
          roots = [places.desktop, places.documents, places.downloads, places.pictures, places.music, places.videos, places.home];
          if (args.everywhere) roots.push(...drives());
        }
        const result = await searchFiles(roots, {
          query: args.query ? String(args.query) : undefined,
          kind: KIND_NAMES.includes(args.kind as Kind) ? (args.kind as Kind) : undefined,
          newerThanDays: typeof args.newer_than_days === "number" ? args.newer_than_days : undefined,
          olderThanDays: typeof args.older_than_days === "number" ? args.older_than_days : undefined,
          largerThanMb: typeof args.larger_than_mb === "number" ? args.larger_than_mb : undefined,
          foldersOnly: args.folders_only === true,
          budgetMs: args.everywhere ? 12_000 : 6_000,
          limit: 20,
          signal: ctx.signal,
        });
        const where = args.folder ? friendlyName(roots[0], places) : args.everywhere ? "all drives" : "your usual folders";
        const note = result.partial ? " The search ran out of time before finishing, so there may be more." : "";
        if (result.files.length === 0) return `Nothing matched in ${where}.${note}`;
        const shown = result.matched > result.files.length ? ` Showing the best ${result.files.length} of ${result.matched}.` : "";
        const total = formatSize(result.files.reduce((sum, f) => sum + f.size, 0));
        return `Found ${count(result.matched, "match")} in ${where} (${total} in those shown).${shown}${note}\n${result.files.map((f, i) => `${i + 1}. ${line(f)}`).join("\n")}`;
      },
    },
    {
      name: "list_folder",
      ack: ["Let me have a look.", "One moment."],
      description: "Lists one folder's contents (sort by largest for what takes space).",
      parameters: {
        type: "object",
        properties: {
          folder: { type: "string", description: 'Full path, or a name like "Downloads".' },
          sort: { type: "string", enum: ["newest", "oldest", "largest", "name"] },
          kind: { type: "string", enum: KIND_NAMES },
          limit: { type: "number" },
        },
        required: ["folder"],
      },
      async run(args) {
        const resolved = await resolveAll(args.folder);
        if (typeof resolved === "string") return resolved;
        const [folder] = resolved.paths;
        const info = await stat(folder).catch(() => null);
        if (!info?.isDirectory()) return `Error: "${args.folder}" is not a folder I can find.`;
        const sort = (["newest", "oldest", "largest", "name"] as SortOrder[]).find((s) => s === args.sort) ?? "newest";
        const kind = KIND_NAMES.includes(args.kind as Kind) ? (args.kind as Kind) : undefined;
        const items = await listFolder(folder, sort, kind);
        const files = items.filter((i) => !i.isFolder);
        const limit = Math.min(Math.max(Number(args.limit) || 15, 1), LIST_LIMIT);
        const summary = `${friendlyName(folder, resolved.places)} (${folder}) has ${count(files.length, "file")} (${formatSize(files.reduce((s, f) => s + f.size, 0))}) and ${count(items.length - files.length, "folder")}${kind ? ` of that kind` : ""}.`;
        if (items.length === 0) return `${summary} It's empty.`;
        const more = items.length > limit ? `\nShowing ${limit} of ${items.length}, ${sort} first.` : "";
        return `${summary}${more}\n${items.slice(0, limit).map((f, i) => `${i + 1}. ${line(f)}`).join("\n")}`;
      },
    },
    {
      name: "open_file",
      description: "Opens a file in its usual app, or a folder in File Explorer.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      async run(args, ctx) {
        const resolved = await resolveAll(args.path);
        if (typeof resolved === "string") return resolved;
        const [path] = resolved.paths;
        if (!existsSync(path)) return `Error: ${path} doesn't exist.`;
        const ext = win32.extname(path).slice(1).toLowerCase();
        if (RUNS_CODE.has(ext)) {
          const ok = await ask(ctx, {
            title: `Run ${win32.basename(path)}`,
            detail: `Opening this ${ext} file runs it as a program.\n${path}`,
            paths: [path],
          });
          if (!ok) return DECLINED;
        }
        await open(path);
        return `Opened ${win32.basename(path) || path}.`;
      },
    },
    {
      name: "show_in_folder",
      description: "Shows a file selected in File Explorer.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      async run(args) {
        const resolved = await resolveAll(args.path);
        if (typeof resolved === "string") return resolved;
        const [path] = resolved.paths;
        if (!existsSync(path)) return `Error: ${path} doesn't exist.`;
        await open(`/select,${path}`);
        return `Showing ${win32.basename(path)} in File Explorer.`;
      },
    },
    {
      name: "create_folder",
      description: "Creates a folder.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      async run(args, ctx) {
        const resolved = await resolveAll(args.path);
        if (typeof resolved === "string") return resolved;
        const [path] = resolved.paths;
        if (existsSync(path)) return `${path} already exists.`;
        const parent = friendlyName(win32.dirname(path), resolved.places);
        const ok = await ask(ctx, { title: `Create the folder ${win32.basename(path)} in ${parent}`, detail: path, paths: [path] });
        if (!ok) return DECLINED;
        await mkdir(path, { recursive: true });
        return `Created ${path}.`;
      },
    },
    {
      name: "rename_file",
      description: "Renames a file or folder in place; keep the extension unless asked.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, new_name: { type: "string", description: "Name only, not a path." } },
        required: ["path", "new_name"],
      },
      async run(args, ctx) {
        const resolved = await resolveAll(args.path);
        if (typeof resolved === "string") return resolved;
        const [path] = resolved.paths;
        const newName = String(args.new_name ?? "").trim();
        if (!newName || /[\\/:*?"<>|]/.test(newName)) return "Error: the new name is empty or has characters Windows doesn't allow (\\ / : * ? \" < > |).";
        if (!existsSync(path)) return `Error: ${path} doesn't exist.`;
        const target = win32.join(win32.dirname(path), newName);
        if (existsSync(target) && target.toLowerCase() !== path.toLowerCase()) return `Error: ${newName} already exists there.`;
        const ok = await ask(ctx, { title: `Rename ${win32.basename(path)} to ${newName}`, detail: path, paths: [path, target] });
        if (!ok) return DECLINED;
        await rename(path, target);
        return `Renamed to ${target}.`;
      },
    },
    {
      name: "move_files",
      description: "Moves files or folders into a folder (created if missing).",
      parameters: {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" } },
          destination: { type: "string" },
        },
        required: ["paths", "destination"],
      },
      run: (args, ctx) => transfer("move", args, ctx),
    },
    {
      name: "copy_files",
      description: "Copies files or folders into a folder (created if missing).",
      parameters: {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" } },
          destination: { type: "string" },
        },
        required: ["paths", "destination"],
      },
      run: (args, ctx) => transfer("copy", args, ctx),
    },
    {
      name: "delete_files",
      description:
        "Deletes files or folders to the Recycle Bin (restorable). Use exact paths from find_files or list_folder, never guesses.",
      parameters: {
        type: "object",
        properties: { paths: { type: "array", items: { type: "string" } } },
        required: ["paths"],
      },
      async run(args, ctx) {
        const resolved = await resolveAll(args.paths);
        if (typeof resolved === "string") return resolved;
        const paths = [...new Set(resolved.paths)];
        const missing = paths.filter((p) => !existsSync(p));
        const present = paths.filter((p) => existsSync(p));
        if (present.length === 0) return `Error: none of those exist${missing.length ? ` (${names(missing, 5)})` : ""}.`;
        const parents = [...new Set(present.map((p) => friendlyName(win32.dirname(p), resolved.places)))];
        const from = parents.length === 1 ? ` from ${parents[0]}` : "";
        const m = await measure(present);
        const ok = await ask(ctx, {
          title: `Delete ${picked(present, m)}${from} (${contents(m)})`,
          detail: `${present.length === 1 ? "It goes" : "They go"} to the Recycle Bin, so you can restore ${present.length === 1 ? "it" : "them"}.\n${names(present)}`,
          paths: present,
        });
        if (!ok) return DECLINED;
        const result = await doRecycle(present, ctx.signal);
        const parts = [`Moved ${count(result.recycled.length, "item")} to the Recycle Bin.`];
        if (result.failed.length) parts.push(`Couldn't remove ${result.failed.map((f) => `${win32.basename(f.path)} (${f.reason})`).join("; ")}.`);
        if (missing.length) parts.push(`Skipped ${count(missing.length, "path")} that didn't exist.`);
        return parts.join(" ");
      },
    },
  ];

  async function transfer(mode: "move" | "copy", args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    const sources = await resolveAll(args.paths);
    if (typeof sources === "string") return sources;
    const dest = await resolveAll(args.destination);
    if (typeof dest === "string") return dest;
    const [destination] = dest.paths;
    const destInfo = await stat(destination).catch(() => null);
    if (destInfo && !destInfo.isDirectory()) return `Error: ${destination} is a file, not a folder.`;

    const plan: { from: string; to: string }[] = [];
    const problems: string[] = [];
    for (const from of [...new Set(sources.paths)]) {
      const to = win32.join(destination, win32.basename(from));
      if (!existsSync(from)) problems.push(`${win32.basename(from)} doesn't exist`);
      else if (to.toLowerCase() === from.toLowerCase()) problems.push(`${win32.basename(from)} is already there`);
      else if (`${destination.toLowerCase()}\\`.startsWith(`${from.toLowerCase()}\\`)) problems.push(`${win32.basename(from)} can't go inside itself`);
      else if (existsSync(to)) problems.push(`${win32.basename(from)} already exists in the destination`);
      else plan.push({ from, to });
    }
    if (plan.length === 0) return `Error: nothing to ${mode}: ${problems.join("; ")}.`;

    const target = friendlyName(destination, dest.places);
    const verb = mode === "move" ? "Move" : "Copy";
    const ok = await ask(ctx, {
      title: `${verb} ${count(plan.length, "item")} to ${target}`,
      detail: `${destInfo ? "" : `The folder ${destination} will be created.\n`}${names(plan.map((p) => p.from))}\n→ ${destination}`,
      // Copying only adds files, so only where they land matters.
      paths: mode === "move" ? plan.flatMap((p) => [p.from, p.to]) : plan.map((p) => p.to),
    });
    if (!ok) return DECLINED;

    await mkdir(destination, { recursive: true });
    const done: string[] = [];
    for (const { from, to } of plan) {
      try {
        if (mode === "move") await moveOne(from, to);
        else await cp(from, to, { recursive: true, errorOnExist: true, force: false });
        done.push(win32.basename(from));
      } catch (err) {
        problems.push(`${win32.basename(from)}: ${(err as Error).message}`);
      }
    }
    const result = `${mode === "move" ? "Moved" : "Copied"} ${count(done.length, "item")} to ${destination}.`;
    return problems.length ? `${result} Not done: ${problems.join("; ")}.` : result;
  }
}
