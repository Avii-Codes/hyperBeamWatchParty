// ─── Free YouTube Video Search & Autocomplete Provider ─────────────────────
// Zero-API-key scraper and public suggestions client. Lightweight & Render-safe.

const searchCache = new Map();
const CACHE_MAX = 80;
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

function getCached(key) {
  const item = searchCache.get(key);
  if (!item) return null;
  if (Date.now() - item.ts > CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  return item.data;
}

function setCache(key, data) {
  if (searchCache.size >= CACHE_MAX) {
    const oldestKey = searchCache.keys().next().value;
    searchCache.delete(oldestKey);
  }
  searchCache.set(key, { data, ts: Date.now() });
}

/**
 * Searches YouTube for videos matching query without API keys.
 * Returns array of { id, title, channel, duration, thumbnail, views }
 */
export async function searchYouTube(query, limit = 8) {
  const cleanQ = (query || '').trim();
  if (!cleanQ) return [];

  const cacheKey = `search:${cleanQ.toLowerCase()}:${limit}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(cleanQ)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  const res = await fetch(url, {
    signal: controller.signal,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  clearTimeout(timeout);

  if (!res.ok) {
    throw new Error(`YouTube search failed with status ${res.status}`);
  }

  const html = await res.text();
  const match = html.match(/ytInitialData\s*=\s*({.+?});<\/script>/);
  if (!match) return [];

  let parsed;
  try {
    parsed = JSON.parse(match[1]);
  } catch (err) {
    console.warn('[YTSearch] Failed to parse ytInitialData JSON:', err.message);
    return [];
  }

  const contents = parsed?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
  const itemSection = contents.find(c => c?.itemSectionRenderer)?.itemSectionRenderer;
  const rawItems = itemSection?.contents || [];

  const videos = [];
  for (const item of rawItems) {
    const v = item?.videoRenderer;
    if (!v || !v.videoId) continue;

    const id = v.videoId;
    const title = v.title?.runs?.[0]?.text || 'Untitled Video';
    const channel = v.ownerText?.runs?.[0]?.text || v.shortBylineText?.runs?.[0]?.text || 'YouTube Creator';
    const duration = v.lengthText?.simpleText || 'Live';
    const thumbnail = `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
    const views = v.viewCountText?.simpleText || '';

    videos.push({ id, title, channel, duration, thumbnail, views });
    if (videos.length >= limit) break;
  }

  setCache(cacheKey, videos);
  return videos;
}

/**
 * Fetches instant autocomplete suggestions for query
 */
export async function getSuggestions(prefix) {
  const q = (prefix || '').trim();
  if (!q) return [];

  const cacheKey = `suggest:${q.toLowerCase()}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  try {
    const url = `https://suggestqueries.google.com/complete/search?client=youtube&ds=yt&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });
    if (!res.ok) return [];

    const text = await res.text();
    // Format: window.google.ac.h(["query",[["suggestion 1",0,[...]], ...]])
    const jsonMatch = text.match(/\((.+)\)$/);
    if (!jsonMatch) return [];

    const data = JSON.parse(jsonMatch[1]);
    const suggestions = (data?.[1] || []).map(item => item[0]).filter(Boolean).slice(0, 6);

    setCache(cacheKey, suggestions);
    return suggestions;
  } catch (err) {
    return [];
  }
}

/**
 * Resolves a YouTube video ID to its real title using YouTube's public oEmbed API.
 * Free, zero-API-key, and lightweight.
 */
export async function fetchVideoTitle(videoId) {
  const cleanId = (videoId || '').trim();
  if (!cleanId) return null;

  const cacheKey = `title:${cleanId}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);

    const oembedUrl = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${encodeURIComponent(cleanId)}&format=json`;
    const res = await fetch(oembedUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });
    clearTimeout(timeout);

    if (res.ok) {
      const data = await res.json();
      if (data && data.title) {
        setCache(cacheKey, data.title);
        return data.title;
      }
    }
  } catch (err) {
    // If oembed fails, try noembed fallback
  }

  try {
    const res2 = await fetch(`https://noembed.com/embed?url=https://www.youtube.com/watch?v=${encodeURIComponent(cleanId)}`);
    if (res2.ok) {
      const data2 = await res2.json();
      if (data2 && data2.title) {
        setCache(cacheKey, data2.title);
        return data2.title;
      }
    }
  } catch {}

  return null;
}

/**
 * Extracts a YouTube playlist ID from a URL or bare playlist ID.
 * Supports youtube.com/playlist?list=..., watch?v=...&list=..., youtu.be/...?list=..., music.youtube.com/...
 */
export function extractPlaylistId(input = '') {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (/^(PL|OLAK5uy_|UU|LL|FL|RD)[a-zA-Z0-9_-]{10,}$/.test(trimmed)) {
    return trimmed;
  }
  const match = trimmed.match(/[?&]list=([a-zA-Z0-9_-]+)/i);
  if (!match) return null;
  const listId = match[1];
  if (listId.toUpperCase() === 'WL') return null; // Watch Later is private
  return listId;
}

/**
 * Fetches videos from a public YouTube playlist without API keys.
 * Returns { playlistId, title, videos: [{ id, title }] }
 */
export async function fetchYouTubePlaylist(playlistId, limit = 100) {
  const cleanListId = (playlistId || '').trim();
  if (!cleanListId) return { playlistId: null, title: null, videos: [] };

  const cacheKey = `playlist:${cleanListId}:${limit}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const url = `https://www.youtube.com/playlist?list=${encodeURIComponent(cleanListId)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  const res = await fetch(url, {
    signal: controller.signal,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  clearTimeout(timeout);

  if (!res.ok) {
    throw new Error(`YouTube playlist fetch failed with status ${res.status}`);
  }

  const html = await res.text();
  const match = html.match(/ytInitialData\s*=\s*({.+?});<\/script>/);
  if (!match) return { playlistId: cleanListId, title: 'YouTube Playlist', videos: [] };

  let parsed;
  try {
    parsed = JSON.parse(match[1]);
  } catch (err) {
    console.warn('[YTPlaylist] Failed to parse ytInitialData JSON:', err.message);
    return { playlistId: cleanListId, title: 'YouTube Playlist', videos: [] };
  }

  const playlistTitle =
    parsed?.metadata?.playlistMetadataRenderer?.title ||
    parsed?.header?.playlistHeaderRenderer?.title?.simpleText ||
    parsed?.header?.pageHeaderRenderer?.pageTitle ||
    'YouTube Playlist';

  const videos = [];
  const seenIds = new Set();
  let skippedCount = 0;

  function isUnavailableTitle(t) {
    const lower = (t || '').trim().toLowerCase();
    return lower === '[deleted video]' || lower === '[private video]' || lower === '[unavailable video]';
  }

  function addVideo(id, title) {
    if (!id || seenIds.has(id) || videos.length >= limit) return;
    if (isUnavailableTitle(title)) {
      skippedCount++;
      return;
    }
    seenIds.add(id);
    videos.push({
      id,
      title: (title || '').trim() || `YouTube (${id})`,
    });
  }

  function walk(node) {
    if (!node || typeof node !== 'object' || videos.length >= limit) return;

    if (node.lockupViewModel?.contentId) {
      const l = node.lockupViewModel;
      const t = l.metadata?.lockupMetadataViewModel?.title?.content;
      addVideo(l.contentId, t);
      return;
    }

    if (node.playlistVideoRenderer?.videoId) {
      const v = node.playlistVideoRenderer;
      const t = v.title?.runs?.[0]?.text || v.title?.simpleText;
      if (v.isPlayable === false) {
        skippedCount++;
        return;
      }
      addVideo(v.videoId, t);
      return;
    }

    if (node.playlistPanelVideoRenderer?.videoId) {
      const v = node.playlistPanelVideoRenderer;
      const t = v.title?.runs?.[0]?.text || v.title?.simpleText;
      addVideo(v.videoId, t);
      return;
    }

    if (Array.isArray(node)) {
      for (const item of node) walk(item);
    } else {
      for (const key of Object.keys(node)) walk(node[key]);
    }
  }

  walk(parsed.contents);

  const result = { playlistId: cleanListId, title: playlistTitle, videos, skippedCount };
  if (videos.length > 0) setCache(cacheKey, result);
  return result;
}

/**
 * Extracts a direct pure-audio stream URL (no video bytes!) from YouTube InnerTube.
 * Prefers audio/mp4 (itag 140/139) for universal iOS/Android/Desktop <audio> compatibility.
 */
export async function getAudioStreamInfo(videoId) {
  const cleanId = (videoId || '').trim();
  if (!/^[a-zA-Z0-9_-]{11}$/.test(cleanId)) return null;

  const cacheKey = `audio_stream:${cleanId}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'com.google.android.apps.youtube.vr.oculus/1.56.21 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
      },
      body: JSON.stringify({
        videoId: cleanId,
        contentCheckOk: true,
        racyCheckOk: true,
        context: {
          client: {
            clientName: 'ANDROID_VR',
            clientVersion: '1.56.21',
            androidSdkVersion: 32,
            hl: 'en',
            gl: 'US',
          },
        },
      }),
    });
    clearTimeout(timeout);

    if (res.ok) {
      const data = await res.json();
      const formats = data?.streamingData?.adaptiveFormats || [];
      const audioFormats = formats.filter(f => f.mimeType?.startsWith('audio/') && f.url);
      if (audioFormats.length) {
        const mp4Formats = audioFormats.filter(f => f.mimeType.includes('audio/mp4'));
        const chosen =
          mp4Formats.find(f => f.itag === 140) ||
          mp4Formats[0] ||
          audioFormats[0];

        const info = {
          url: chosen.url,
          mimeType: (chosen.mimeType || 'audio/mp4').split(';')[0].trim(),
          contentLength: chosen.contentLength ? Number(chosen.contentLength) : null,
          bitrate: chosen.bitrate || null,
        };

        setCache(cacheKey, info);
        return info;
      }
    }
  } catch (err) {
    clearTimeout(timeout);
    console.warn('[YTAudio] InnerTube extraction failed:', err.message);
  }

  // Fallback: public Piped API instances (useful if Render datacenter IP is throttled by InnerTube)
  const pipedHosts = [
    'https://pipedapi.kavin.rocks',
    'https://pipedapi.adminforge.de',
    'https://api.piped.private.coffee',
  ];
  for (const host of pipedHosts) {
    const c2 = new AbortController();
    const t2 = setTimeout(() => c2.abort(), 5000);
    try {
      const pRes = await fetch(`${host}/streams/${encodeURIComponent(cleanId)}`, { signal: c2.signal });
      clearTimeout(t2);
      if (!pRes.ok) continue;
      const pData = await pRes.json();
      const streams = Array.isArray(pData?.audioStreams) ? pData.audioStreams : [];
      const m4a = streams.find(s => (s.mimeType || '').includes('audio/mp4') && s.url) || streams.find(s => s.url);
      if (m4a) {
        const info = {
          url: m4a.url,
          mimeType: (m4a.mimeType || 'audio/mp4').split(';')[0].trim(),
          contentLength: m4a.contentLength ? Number(m4a.contentLength) : null,
          bitrate: m4a.bitrate || null,
        };
        setCache(cacheKey, info);
        return info;
      }
    } catch {
      clearTimeout(t2);
    }
  }

  return null;
}

