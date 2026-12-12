// ─── Free Spotify Track / Album / Playlist Resolver ───────────────────────────
// Extracts public track/album/playlist metadata from Spotify embed pages (no API key)
// and resolves playable YouTube audio matches, skipping unavailable tracks cleanly.

import { searchYouTube } from './ytSearch.js';

const spotifyCache = new Map();
const CACHE_MAX = 80;
const CACHE_TTL_MS = 10 * 60 * 1000;

function getCached(key) {
  const item = spotifyCache.get(key);
  if (!item) return null;
  if (Date.now() - item.ts > CACHE_TTL_MS) {
    spotifyCache.delete(key);
    return null;
  }
  return item.data;
}

function setCache(key, data) {
  if (spotifyCache.size >= CACHE_MAX) {
    const oldestKey = spotifyCache.keys().next().value;
    spotifyCache.delete(oldestKey);
  }
  spotifyCache.set(key, { data, ts: Date.now() });
}

/**
 * Extracts Spotify entity type and ID from URLs or URIs:
 * - https://open.spotify.com/track/...
 * - https://open.spotify.com/intl-en/playlist/...
 * - https://open.spotify.com/album/...
 * - spotify:track:...
 */
export function extractSpotifyInfo(input = '') {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();

  const urlMatch = trimmed.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|playlist|album)\/([a-zA-Z0-9]+)/i);
  if (urlMatch) {
    return { type: urlMatch[1].toLowerCase(), id: urlMatch[2] };
  }

  const uriMatch = trimmed.match(/^spotify:(track|playlist|album):([a-zA-Z0-9]+)$/i);
  if (uriMatch) {
    return { type: uriMatch[1].toLowerCase(), id: uriMatch[2] };
  }

  return null;
}

/**
 * Fetches track or playlist/album metadata from Spotify's public embed page.
 */
export async function fetchSpotifyEntity(type, id) {
  const cacheKey = `sp:${type}:${id}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const url = `https://open.spotify.com/embed/${encodeURIComponent(type)}/${encodeURIComponent(id)}`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });

  if (!res.ok) {
    throw new Error(`Spotify returned status ${res.status}`);
  }

  const html = await res.text();
  const idx = html.indexOf('__NEXT_DATA__');
  if (idx === -1) {
    throw new Error('Could not parse Spotify metadata.');
  }

  const start = html.indexOf('>', idx) + 1;
  const end = html.indexOf('</script>', start);
  if (start <= 0 || end === -1) {
    throw new Error('Could not parse Spotify JSON.');
  }

  const parsed = JSON.parse(html.slice(start, end));
  const entity = parsed?.props?.pageProps?.state?.data?.entity;
  if (!entity) {
    throw new Error('Spotify track or playlist not found or is private.');
  }

  const coverUrl =
    entity?.visualIdentity?.image?.[0]?.url ||
    entity?.coverArt?.sources?.[0]?.url ||
    null;

  const title = (entity.name || entity.title || 'Spotify').trim();
  let tracks = [];

  if (type === 'track') {
    const artist = (entity.artists || []).map(a => a.name).filter(Boolean).join(', ');
    tracks = [{
      title,
      artist,
      query: artist ? `${title} - ${artist}` : title,
    }];
  } else {
    const rawList = Array.isArray(entity.trackList) ? entity.trackList : [];
    tracks = rawList
      .filter(t => t && (t.title || t.name) && t.isPlayable !== false)
      .map(t => {
        const tTitle = (t.title || t.name || '').trim();
        const tArtist = (t.subtitle || '').replace(/\u00a0/g, ' ').trim();
        return {
          title: tTitle,
          artist: tArtist,
          query: tArtist ? `${tTitle} - ${tArtist}` : tTitle,
        };
      });
  }

  const result = { type, id, title, coverUrl, tracks };
  setCache(cacheKey, result);
  return result;
}

async function matchTrackOnYouTube(track) {
  const candidates = [
    `${track.query} audio`,
    track.query,
  ];

  for (const q of candidates) {
    try {
      const results = await searchYouTube(q, 1);
      if (results && results.length > 0 && results[0].id) {
        return {
          videoId: results[0].id,
          title: track.artist ? `${track.title} — ${track.artist}` : (track.title || results[0].title),
          sourceType: 'spotify',
        };
      }
    } catch {
      // Try next candidate or skip
    }
  }
  return null;
}

/**
 * Resolves a list of Spotify tracks into YouTube matches in small concurrent batches,
 * invoking `onBatch(batchVideos, batchSkipped)` as each batch completes.
 */
export async function resolveSpotifyTracksBatch(tracks, coverUrl = null, onBatch = null) {
  const CONCURRENCY = 6;
  const allVideos = [];
  let totalSkipped = 0;

  for (let i = 0; i < tracks.length; i += CONCURRENCY) {
    const batch = tracks.slice(i, i + CONCURRENCY);
    const settled = await Promise.allSettled(batch.map(t => matchTrackOnYouTube(t)));
    const batchVideos = [];
    let batchSkipped = 0;

    for (const res of settled) {
      if (res.status === 'fulfilled' && res.value) {
        const item = {
          ...res.value,
          coverUrl: coverUrl || `https://img.youtube.com/vi/${res.value.videoId}/mqdefault.jpg`,
        };
        batchVideos.push(item);
        allVideos.push(item);
      } else {
        batchSkipped++;
        totalSkipped++;
      }
    }

    if (onBatch) {
      await onBatch(batchVideos, batchSkipped);
    }
  }

  return { videos: allVideos, skippedCount: totalSkipped };
}

/**
 * Resolves a Spotify track, album, or playlist URL into playable YouTube matches.
 * When `immediateCount` is set (e.g. for fast HTTP API responses), resolves only
 * the first `immediateCount` tracks synchronously and returns `remainingTracks`
 * so the caller can stream the rest into the room queue in the background.
 */
export async function resolveSpotifyToYouTube(input, { maxTracks = 100, immediateCount = null } = {}) {
  const info = typeof input === 'string' ? extractSpotifyInfo(input) : input;
  if (!info) return null;

  const entity = await fetchSpotifyEntity(info.type, info.id);
  const sliced = entity.tracks.slice(0, maxTracks);
  const capNoteSkipped = Math.max(0, entity.tracks.length - sliced.length);

  if (immediateCount && sliced.length > immediateCount) {
    const firstSlice = sliced.slice(0, immediateCount);
    const remainingTracks = sliced.slice(immediateCount);
    const firstBatch = await resolveSpotifyTracksBatch(firstSlice, entity.coverUrl);

    return {
      isSpotify: true,
      isPlaylist: info.type !== 'track',
      spotifyType: info.type,
      playlistTitle: entity.title,
      coverUrl: entity.coverUrl,
      totalCount: entity.tracks.length,
      skippedCount: firstBatch.skippedCount + capNoteSkipped,
      videos: firstBatch.videos,
      remainingTracks,
    };
  }

  const fullBatch = await resolveSpotifyTracksBatch(sliced, entity.coverUrl);

  return {
    isSpotify: true,
    isPlaylist: info.type !== 'track',
    spotifyType: info.type,
    playlistTitle: entity.title,
    coverUrl: entity.coverUrl,
    totalCount: entity.tracks.length,
    skippedCount: fullBatch.skippedCount + capNoteSkipped,
    videos: fullBatch.videos,
    remainingTracks: [],
  };
}
