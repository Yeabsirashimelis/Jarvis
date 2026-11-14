/**
 * Playing an exact song in the Spotify desktop app without the Web API, which
 * needs Premium since 2026. The track id comes from a web search for its
 * open.spotify.com page and is checked against Spotify's public oEmbed
 * endpoint; `spotify:track:<id>:play` then starts it, on free accounts too.
 */

import { baseTitle, normalize, type Track } from "./catalog.ts";
import { powershell, shellOpen } from "./windows.ts";

const TRACK_ID = /open\.spotify\.com(?:%2F|\/)track(?:%2F|\/)([A-Za-z0-9]{22})/g;

/** Spotify ids found in a page of search results, in order, without repeats. */
export function trackIds(html: string): string[] {
  return [...new Set([...html.matchAll(TRACK_ID)].map((m) => m[1]))];
}

/** oEmbed titles look like "Yellow" or "Tizita, Mahmoud Ahmed". */
export function titleMatches(track: Track, embedTitle: string): boolean {
  const wanted = baseTitle(track.title);
  const found = normalize(embedTitle);
  return wanted.length > 0 && (found === wanted || found.startsWith(`${wanted} `) || found.includes(wanted));
}

/** Ids already found this session, so a song is only looked up once. */
const found = new Map<string, string>();

export async function findTrackId(track: Track, signal?: AbortSignal): Promise<string | null> {
  const key = `${baseTitle(track.title)}|${normalize(track.artist)}`;
  const cached = found.get(key);
  if (cached) return cached;

  // The search endpoint occasionally drops connections; one retry covers it.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const id = await searchTrackId(track, signal);
      if (id) found.set(key, id);
      return id;
    } catch (err) {
      if (signal?.aborted) throw err;
      console.warn("[spotify] track lookup failed:", err instanceof Error ? err.message : err);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  return null;
}

async function searchTrackId(track: Track, signal?: AbortSignal): Promise<string | null> {
  const query = `site:open.spotify.com/track ${track.title} ${track.artist}`;
  const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: { "User-Agent": "Mozilla/5.0" },
    signal,
  });
  // Errors and empty pages are usually momentary; throwing lets the caller retry.
  if (!res.ok) throw new Error(`search returned ${res.status}`);
  const ids = trackIds(await res.text());
  if (ids.length === 0) throw new Error("search returned no Spotify links");

  for (const id of ids.slice(0, 5)) {
    const embed = await fetch(`https://open.spotify.com/oembed?url=https://open.spotify.com/track/${id}`, { signal });
    if (!embed.ok) continue;
    const { title } = (await embed.json()) as { title?: string };
    if (title && titleMatches(track, title)) return id;
  }
  return null;
}

/** The Spotify window shows "Artist - Song" while playing, "Spotify Free" otherwise. */
async function nowPlaying(): Promise<string | null> {
  const title = (
    await powershell(
      "(Get-Process Spotify -ErrorAction SilentlyContinue | Where-Object MainWindowTitle | Select-Object -First 1).MainWindowTitle",
    )
  ).trim();
  return title && !/^spotify( free| premium)?$/i.test(title) ? title : null;
}

/**
 * Starts the track and waits until Spotify reports it playing. Returns the
 * window title ("Coldplay - Yellow"), or null if it didn't start in time.
 */
export async function playTrack(id: string, track: Track, signal?: AbortSignal): Promise<string | null> {
  await shellOpen(`spotify:track:${id}:play`);
  const wanted = baseTitle(track.title);
  for (let waited = 0; waited < 8000; waited += 500) {
    await new Promise((r) => setTimeout(r, 500));
    if (signal?.aborted) return null;
    const title = await nowPlaying();
    if (title && normalize(title).includes(wanted)) return title;
  }
  return null;
}
