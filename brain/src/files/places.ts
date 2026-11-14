import { homedir } from "node:os";
import { win32 } from "node:path";
import { powershell } from "../tools/windows.ts";

/** The user's main folders, by the names people use for them. */
export type Places = Record<"home" | "desktop" | "documents" | "downloads" | "pictures" | "music" | "videos", string>;

const ALIASES: Record<string, keyof Places> = {
  home: "home",
  "my files": "home",
  desktop: "desktop",
  documents: "documents",
  "my documents": "documents",
  docs: "documents",
  downloads: "downloads",
  download: "downloads",
  pictures: "pictures",
  photos: "pictures",
  images: "pictures",
  music: "music",
  videos: "videos",
  movies: "videos",
};

export function defaultPlaces(home = homedir()): Places {
  return {
    home,
    desktop: win32.join(home, "Desktop"),
    documents: win32.join(home, "Documents"),
    downloads: win32.join(home, "Downloads"),
    pictures: win32.join(home, "Pictures"),
    music: win32.join(home, "Music"),
    videos: win32.join(home, "Videos"),
  };
}

/**
 * Asks Windows where the main folders really are: Desktop and Documents are
 * often moved into OneDrive. Falls back to the usual places.
 */
export async function findPlaces(): Promise<Places> {
  const places = defaultPlaces();
  try {
    const out = await powershell(
      [
        "$f = [Environment]",
        "'desktop=' + $f::GetFolderPath('Desktop')",
        "'documents=' + $f::GetFolderPath('MyDocuments')",
        "'pictures=' + $f::GetFolderPath('MyPictures')",
        "'music=' + $f::GetFolderPath('MyMusic')",
        "'videos=' + $f::GetFolderPath('MyVideos')",
        "'downloads=' + (New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path",
      ].join("; "),
    );
    for (const line of out.split(/\r?\n/)) {
      const [key, value] = line.split("=", 2) as [keyof Places, string | undefined];
      if (value?.trim() && key in places) places[key] = value.trim();
    }
  } catch {
    // Keep the defaults.
  }
  return places;
}

/**
 * Turns what the model passes ("Downloads", "desktop\notes.txt",
 * "%USERPROFILE%\x", "D:\Projects") into an absolute Windows path, or null
 * if it can't tell where that is.
 */
export function resolvePath(input: string, places: Places): string | null {
  let text = input.trim().replace(/^["']|["']$/g, "").replace(/\//g, "\\");
  if (!text) return null;
  text = text
    .replace(/%(\w+)%/g, (all, name: string) => (name.toLowerCase() === "userprofile" ? places.home : process.env[name] ?? all))
    .replace(/^\$env:(\w+)/i, (all, name: string) => (name.toLowerCase() === "userprofile" ? places.home : process.env[name] ?? all))
    .replace(/^~(?=\\|$)/, places.home);
  if (/^[a-z]:(\\|$)/i.test(text)) return win32.resolve(/^[a-z]:$/i.test(text) ? `${text}\\` : text);

  const [first, ...rest] = text.split("\\");
  const place = ALIASES[first.toLowerCase()];
  if (place) return win32.join(places[place], ...rest);
  return null;
}

/** "Downloads" for the Downloads folder itself, otherwise the folder's own name. */
export function friendlyName(path: string, places: Places): string {
  for (const [key, value] of Object.entries(places)) {
    if (win32.resolve(value).toLowerCase() === win32.resolve(path).toLowerCase()) {
      return key === "home" ? "your home folder" : key.charAt(0).toUpperCase() + key.slice(1);
    }
  }
  return win32.basename(path) || path;
}
