import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import type { MemoryService } from "../memory/index.ts";
import { installedApps } from "./apps.ts";
import { describeTrack, pickTrack, searchCatalog, type Pick, type Track } from "./catalog.ts";
import type { Tool, ToolContext } from "./registry.ts";
import { findTrackId, playTrack } from "./spotify.ts";
import { shellOpen } from "./windows.ts";

export const PLATFORMS = ["youtube", "youtube_music", "spotify", "soundcloud", "local"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const PREFERENCE_KEY = "music.platform";

const AUDIO_EXTENSIONS = new Set([".mp3", ".m4a", ".flac", ".wav", ".ogg", ".aac", ".wma", ".opus"]);

/** Maps loose names ("YouTube Music", "yt") to a platform id. */
export function parsePlatform(value: unknown): Platform | null {
  const text = String(value ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (!text) return null;
  if (["youtubemusic", "ytmusic"].includes(text)) return "youtube_music";
  if (["youtube", "yt"].includes(text)) return "youtube";
  if (text === "spotify") return "spotify";
  if (text === "soundcloud") return "soundcloud";
  if (["local", "localfiles", "files", "computer", "pc", "mymusic"].includes(text)) return "local";
  return null;
}

/** The first video id on a YouTube search results page. */
export function firstVideoId(html: string): string | null {
  return html.match(/"videoId":"([\w-]{11})"/)?.[1] ?? null;
}

/** Audio files whose names contain every word of the query. */
export function matchingTracks(files: string[], query: string): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return files.filter((f) => {
    const name = f.toLowerCase();
    return AUDIO_EXTENSIONS.has(extname(name)) && words.every((w) => name.includes(w));
  });
}

async function searchYouTube(query: string, signal: AbortSignal): Promise<string | null> {
  const res = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, {
    headers: { "Accept-Language": "en" },
    signal,
  });
  return res.ok ? firstVideoId(await res.text()) : null;
}

async function listAudioFiles(dir: string, depth = 4): Promise<string[]> {
  if (depth < 0) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listAudioFiles(path, depth - 1)));
    else if (AUDIO_EXTENSIONS.has(extname(entry.name).toLowerCase())) files.push(path);
  }
  return files;
}

/**
 * Plays on a streaming platform. `track` is the exact song when the catalog
 * found one; otherwise the platform is searched with the raw words.
 */
async function playStreaming(platform: Exclude<Platform, "local">, query: string, track: Track | null, ctx: ToolContext): Promise<string> {
  const { signal } = ctx;
  const words = track ? `${track.title} ${track.artist}` : query;
  const what = track ? describeTrack(track) : `"${query}"`;

  switch (platform) {
    case "youtube":
    case "youtube_music": {
      const host = platform === "youtube" ? "www.youtube.com" : "music.youtube.com";
      const id = await searchYouTube(words, signal);
      if (!id) {
        await shellOpen(`https://${host}/search?q=${encodeURIComponent(words)}`);
        ctx.status?.("partial");
        return `Couldn't pick a video automatically, so opened ${label(platform)} search results for ${what}.`;
      }
      // Let Jarvis finish speaking so the music doesn't start under her voice.
      await ctx.untilQuiet?.();
      await shellOpen(`https://${host}/watch?v=${id}`);
      ctx.silenceReply?.();
      return `Playing ${what} on ${label(platform)}.`;
    }
    case "spotify": {
      const apps = await installedApps();
      if (!apps.some((a) => a.name.toLowerCase() === "spotify")) {
        return "Spotify isn't installed on this PC. Offer another platform.";
      }
      const id = track ? await findTrackId(track, signal) : null;
      if (!id || !track) {
        await shellOpen(`spotify:search:${encodeURIComponent(words)}`);
        ctx.status?.("partial");
        return `Couldn't find the exact track on Spotify, so opened Spotify search for ${what}; the user needs to pick it.`;
      }
      await ctx.untilQuiet?.();
      const playing = await playTrack(id, track, signal);
      if (playing) ctx.silenceReply?.();
      return playing
        ? `Now playing on Spotify: ${playing}.`
        : `Asked Spotify to play ${what}, but couldn't confirm it started. Suggest checking the Spotify window.`;
    }
    case "soundcloud":
      await shellOpen(`https://soundcloud.com/search?q=${encodeURIComponent(words)}`);
      return `Opened SoundCloud search for ${what}; the user picks the track.`;
  }
}

async function playLocal(query: string, ctx: ToolContext): Promise<string> {
  const folder = join(homedir(), "Music");
  const tracks = matchingTracks(await listAudioFiles(folder), query);
  if (tracks.length === 0) return `No audio files matching "${query}" in ${folder}.`;
  await ctx.untilQuiet?.();
  await shellOpen(tracks[0]);
  ctx.silenceReply?.();
  return `Playing ${tracks[0]}${tracks.length > 1 ? ` (${tracks.length - 1} other matches)` : ""}.`;
}

/** Looks the request up in the music catalog to find the exact song. */
async function resolve(query: string, signal: AbortSignal): Promise<Pick> {
  try {
    return pickTrack(query, await searchCatalog(query, signal));
  } catch (err) {
    if (signal.aborted) throw err;
    // Catalog unreachable: carry on with a plain platform search.
    return { kind: "none" };
  }
}

function label(platform: Platform): string {
  return { youtube: "YouTube", youtube_music: "YouTube Music", spotify: "Spotify", soundcloud: "SoundCloud", local: "local files" }[
    platform
  ];
}

export function musicTools(memory: MemoryService): Tool[] {
  // The platform used most recently, so follow-ups ("no, the other one")
  // stay on it even before the user has saved a default.
  let lastPlatform: Platform | null = null;

  const playMusic: Tool = {
    name: "play_music",
    description:
      "Play music: a song, artist, album, genre or mood. Put the song title and artist in query when known. Pass platform only if " +
      "the user named one in this request; otherwise " +
      "leave it out and the platform used last or the user's saved default is used. If there is none, this returns a message " +
      "asking you to find out which platform they want. Set choose to true only when the user's latest message explicitly lets you pick (\"you choose\", " +
      "\"any of them\", \"just play it\"): the most popular match is played without asking.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to play, e.g. 'Coldplay Yellow' or 'lo-fi beats'." },
        platform: { type: "string", enum: [...PLATFORMS] },
        choose: { type: "boolean", description: "Only if the user explicitly said you may pick. Never on a first request." },
      },
      required: ["query"],
    },
    async run(args, ctx) {
      // Curly quotes (You’ll) and stray whitespace make catalog and search lookups miss.
      const query = String(args.query ?? "").replace(/[\u2018\u2019\u201B\u2032]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/\s+/g, " ").trim();
      if (!query) return "Error: nothing to play.";

      const platform =
        parsePlatform(args.platform) ?? lastPlatform ?? parsePlatform(memory.store.preference(PREFERENCE_KEY));
      if (!platform) {
        ctx.status?.("waiting");
        return (
          "No platform chosen and no default saved. Ask the user which one to use (YouTube, YouTube Music, Spotify, " +
          `SoundCloud or their local files). After playing, offer to save it as their default with remember (kind preference, key ${PREFERENCE_KEY}).`
        );
      }
      lastPlatform = platform;
      if (platform === "local") return playLocal(query, ctx);

      const pick = await resolve(query, ctx.signal);
      if (pick.kind === "ask" && args.choose !== true) {
        const options = pick.options.map((t, i) => `${i + 1}) ${describeTrack(t)}`).join("; ");
        return (
          `Several different songs match "${query}": ${options}. Ask the user which one they mean (briefly, by artist), ` +
          "then call play_music again with that song's title and artist. If they say to pick, call it again with choose true."
        );
      }
      const track = pick.kind === "play" ? pick.track : pick.kind === "ask" ? pick.options[0] : null;
      return playStreaming(platform, query, track, ctx);
    },
  };
  return [playMusic];
}
