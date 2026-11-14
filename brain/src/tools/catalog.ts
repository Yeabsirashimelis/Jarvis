/**
 * Finding the exact song someone asked for, before handing it to a player.
 * Deezer's public search (free, no key) supplies titles, artists and
 * popularity; the decision of whether to play or ask is made here.
 */

export interface Track {
  title: string;
  artist: string;
  album: string;
  /** Deezer popularity score; higher is more popular. */
  rank: number;
}

export type Pick = { kind: "play"; track: Track } | { kind: "ask"; options: Track[] } | { kind: "none" };

/** A runner-up at least this popular, relative to the top hit, counts as a real alternative. */
const CLOSE_RANK = 0.3;

export const normalize = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** "Yellow (Live in Buenos Aires)" and "Yellow - Remastered" are versions of "Yellow". */
export function baseTitle(title: string): string {
  return normalize(title.replace(/\s*[([].*?[)\]]/g, "").replace(/\s+-\s+.*$/, ""));
}

const VERSION_WORDS = /\b(live|remix|acoustic|cover|instrumental|karaoke|remaster(ed)?|version|edit|demo|sped up|slowed)\b/;

export async function searchCatalog(query: string, signal?: AbortSignal): Promise<Track[]> {
  const res = await fetch(`https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=15`, { signal });
  if (!res.ok) throw new Error(`music search failed (${res.status})`);
  const data = (await res.json()) as { data?: { title: string; rank: number; artist: { name: string }; album: { title: string } }[] };
  return (data.data ?? []).map((t) => ({ title: t.title, artist: t.artist.name, album: t.album.title, rank: t.rank }));
}

/**
 * Decides what to play for `query`. Plays straight away when the request is
 * clear (artist named, one obvious song, or a mood/genre search); returns a
 * few options when different songs or artists share the requested title.
 */
export function pickTrack(query: string, results: Track[]): Pick {
  const q = normalize(query);
  const wantsVersion = VERSION_WORDS.test(q);

  // Prefer original recordings unless a live/remix/etc. version was asked for,
  // and keep one entry per song-and-artist.
  const seen = new Set<string>();
  const tracks = results
    .filter((t) => wantsVersion || !VERSION_WORDS.test(normalize(t.title)))
    .filter((t) => {
      const title = wantsVersion ? normalize(t.title) : baseTitle(t.title);
      const key = `${title}|${normalize(t.artist)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  if (tracks.length === 0) return results.length ? { kind: "play", track: results[0] } : { kind: "none" };

  // An artist named in the request settles it.
  const byArtist = tracks.filter((t) => {
    const artist = normalize(t.artist);
    return artist.length > 1 && ` ${q} `.includes(` ${artist} `);
  });
  if (byArtist.length > 0) {
    const titled = byArtist.filter((t) => q.includes(baseTitle(t.title)));
    const versioned = wantsVersion ? titled.filter((t) => VERSION_WORDS.test(normalize(t.title))) : [];
    return { kind: "play", track: versioned[0] ?? titled[0] ?? byArtist[0] };
  }

  // Several different artists with a song of exactly this name: ask.
  const titleMatches = tracks.filter((t) => baseTitle(t.title) === q);
  if (titleMatches.length > 1) {
    const top = titleMatches[0].rank || 1;
    const close = titleMatches.filter((t) => t.rank >= top * CLOSE_RANK);
    if (close.length > 1) return { kind: "ask", options: close.slice(0, 3) };
  }

  return { kind: "play", track: titleMatches[0] ?? tracks[0] };
}

export function describeTrack(t: Track): string {
  return `"${t.title}" by ${t.artist} (from ${t.album})`;
}
