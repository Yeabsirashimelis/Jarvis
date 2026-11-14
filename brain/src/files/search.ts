import { opendir, stat } from "node:fs/promises";
import { win32 } from "node:path";

export type Kind = "document" | "image" | "video" | "audio" | "archive" | "installer" | "code";

export const KINDS: Record<Kind, string[]> = {
  document: ["pdf", "doc", "docx", "txt", "rtf", "odt", "xls", "xlsx", "csv", "ppt", "pptx", "md", "epub"],
  image: ["jpg", "jpeg", "png", "gif", "bmp", "webp", "heic", "svg", "tif", "tiff"],
  video: ["mp4", "mkv", "avi", "mov", "wmv", "webm", "m4v"],
  audio: ["mp3", "wav", "flac", "m4a", "aac", "ogg", "wma"],
  archive: ["zip", "rar", "7z", "tar", "gz", "iso"],
  installer: ["exe", "msi", "msix", "appx", "appxbundle"],
  code: ["js", "ts", "py", "rs", "java", "c", "cpp", "cs", "go", "html", "css", "json"],
};

/** Folders that are never worth walking into for a user's own files. */
const SKIP = new Set([
  "node_modules", ".git", ".svn", ".hg", ".venv", "venv", "__pycache__", ".cache", ".npm", ".gradle",
  "appdata", "$recycle.bin", "system volume information", "windows", "program files", "program files (x86)",
  "programdata", "recovery", "$windows.~bt", "$winreagent", "msocache",
]);

export interface FileInfo {
  path: string;
  name: string;
  isFolder: boolean;
  size: number;
  modified: Date;
}

export interface SearchOptions {
  /** Words that must all appear in the name; "*.pdf" style patterns work too. */
  query?: string;
  kind?: Kind;
  /** Only things changed in the last N days. */
  newerThanDays?: number;
  /** Only things not changed for at least N days. */
  olderThanDays?: number;
  largerThanMb?: number;
  foldersOnly?: boolean;
  limit?: number;
  maxDepth?: number;
  /** Stop after this long, and say so. */
  budgetMs?: number;
  signal?: AbortSignal;
  now?: Date;
}

export interface SearchResult {
  files: FileInfo[];
  /** How many matched in total (more than `files` when cut to the limit). */
  matched: number;
  scanned: number;
  /** True if the time budget ran out before every folder was searched. */
  partial: boolean;
}

const words = (s: string) => s.toLowerCase().replace(/[_\-.()[\]]+/g, " ").split(/\s+/).filter(Boolean);

/** Builds the name test for a query: a glob if it has * or ?, otherwise all words. */
export function nameMatcher(query: string | undefined): (name: string) => number {
  const q = (query ?? "").trim();
  if (!q) return () => 1;
  if (/[*?]/.test(q)) {
    const pattern = q.replace(/[.+^$(){}|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    const re = new RegExp(`^${pattern}$`, "i");
    return (name) => (re.test(name) ? 1 : 0);
  }
  const wanted = words(q);
  const whole = q.toLowerCase();
  return (name) => {
    const lower = name.toLowerCase();
    const stem = lower.replace(/\.[^.]+$/, "");
    if (stem === whole || lower === whole) return 3;
    const have = words(name);
    if (!wanted.every((w) => have.some((h) => h.includes(w)) || lower.includes(w))) return 0;
    return stem.startsWith(whole) ? 2 : 1;
  };
}

/** Walks the given folders breadth-first and returns the best matches. */
export async function searchFiles(roots: string[], options: SearchOptions = {}): Promise<SearchResult> {
  const limit = options.limit ?? 15;
  const maxDepth = options.maxDepth ?? 8;
  const deadline = Date.now() + (options.budgetMs ?? 6000);
  const now = (options.now ?? new Date()).getTime();
  const day = 86_400_000;
  const match = nameMatcher(options.query);
  const exts = options.kind ? new Set(KINDS[options.kind]) : null;

  const found: { info: FileInfo; score: number }[] = [];
  let scanned = 0;
  let partial = false;
  const queue: { dir: string; depth: number }[] = roots.map((dir) => ({ dir, depth: 0 }));
  const seen = new Set<string>();

  while (queue.length) {
    if (options.signal?.aborted) throw options.signal.reason;
    if (Date.now() > deadline) {
      partial = true;
      break;
    }
    const { dir, depth } = queue.shift()!;
    const key = dir.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    let handle;
    try {
      handle = await opendir(dir);
    } catch {
      continue; // No access, or gone.
    }
    for await (const entry of handle) {
      scanned++;
      // Junctions and links can loop or lead into system folders.
      if (entry.isSymbolicLink()) continue;
      const path = win32.join(dir, entry.name);
      const isFolder = entry.isDirectory();
      if (isFolder && depth < maxDepth && !SKIP.has(entry.name.toLowerCase()) && !entry.name.startsWith(".")) {
        queue.push({ dir: path, depth: depth + 1 });
      }
      if (options.foldersOnly && !isFolder) continue;
      if (exts && (isFolder || !exts.has(win32.extname(entry.name).slice(1).toLowerCase()))) continue;
      const score = match(entry.name);
      if (!score) continue;

      const info = await stat(path).catch(() => null);
      if (!info) continue;
      const age = (now - info.mtimeMs) / day;
      if (options.newerThanDays !== undefined && age > options.newerThanDays) continue;
      if (options.olderThanDays !== undefined && age < options.olderThanDays) continue;
      if (options.largerThanMb !== undefined && (isFolder || info.size < options.largerThanMb * 1_048_576)) continue;
      found.push({ info: { path, name: entry.name, isFolder, size: isFolder ? 0 : info.size, modified: info.mtime }, score });
    }
  }

  found.sort((a, b) => b.score - a.score || b.info.modified.getTime() - a.info.modified.getTime());
  return { files: found.slice(0, limit).map((f) => f.info), matched: found.length, scanned, partial };
}

export type SortOrder = "newest" | "oldest" | "largest" | "name";

/** One folder's contents, sorted, without walking into subfolders. */
export async function listFolder(dir: string, sort: SortOrder = "newest", kind?: Kind): Promise<FileInfo[]> {
  const exts = kind ? new Set(KINDS[kind]) : null;
  const items: FileInfo[] = [];
  for await (const entry of await opendir(dir)) {
    if (exts && (entry.isDirectory() || !exts.has(win32.extname(entry.name).slice(1).toLowerCase()))) continue;
    const path = win32.join(dir, entry.name);
    const info = await stat(path).catch(() => null);
    if (!info) continue;
    items.push({ path, name: entry.name, isFolder: info.isDirectory(), size: info.isDirectory() ? 0 : info.size, modified: info.mtime });
  }
  const by: Record<SortOrder, (a: FileInfo, b: FileInfo) => number> = {
    newest: (a, b) => b.modified.getTime() - a.modified.getTime(),
    oldest: (a, b) => a.modified.getTime() - b.modified.getTime(),
    largest: (a, b) => b.size - a.size,
    name: (a, b) => Number(b.isFolder) - Number(a.isFolder) || a.name.localeCompare(b.name),
  };
  return items.sort(by[sort]);
}

export interface Measured {
  /** What was picked: files and folders at the top level. */
  pickedFiles: number;
  pickedFolders: number;
  /** Every file, including those inside picked folders, and their total size. */
  files: number;
  bytes: number;
  /** False if a huge folder couldn't be measured within the time budget. */
  complete: boolean;
}

/** Counts files and bytes, walking into folders, so an approval shows what's really at stake. */
export async function measure(paths: string[], budgetMs = 3000): Promise<Measured> {
  const deadline = Date.now() + budgetMs;
  const result: Measured = { pickedFiles: 0, pickedFolders: 0, files: 0, bytes: 0, complete: true };
  const queue: string[] = [];
  for (const path of paths) {
    const info = await stat(path).catch(() => null);
    if (!info) continue;
    if (info.isDirectory()) {
      result.pickedFolders++;
      queue.push(path);
    } else {
      result.pickedFiles++;
      result.files++;
      result.bytes += info.size;
    }
  }
  while (queue.length) {
    if (Date.now() > deadline) {
      result.complete = false;
      break;
    }
    const dir = queue.shift()!;
    let handle;
    try {
      handle = await opendir(dir);
    } catch {
      continue;
    }
    for await (const entry of handle) {
      const path = win32.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) queue.push(path);
      else {
        result.files++;
        result.bytes += (await stat(path).catch(() => null))?.size ?? 0;
      }
    }
  }
  return result;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, "")} ${units[unit]}`;
}

export function formatDate(date: Date): string {
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}
