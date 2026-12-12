import express from 'express';
import { createServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import cors from 'cors';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { existsSync } from 'fs';
import { createHash, randomBytes } from 'crypto';
import { Readable } from 'stream';
import 'dotenv/config';
import { searchYouTube, getSuggestions, fetchVideoTitle, extractPlaylistId, fetchYouTubePlaylist, getAudioStreamInfo } from './ytSearch.js';
import { extractSpotifyInfo, resolveSpotifyToYouTube, resolveSpotifyTracksBatch } from './spotify.js';
import { isCommandOrAiTrigger, handleAiCommand } from './aiAgent.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const clientDistPath = join(__dirname, '../client/dist');

const app = express();
app.set('trust proxy', 1); // Respect X-Forwarded-Proto / X-Forwarded-Host on Render
const server = createServer(app);
// Only handle WS upgrades on the /ws path so it doesn't conflict with Vite HMR
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  if (req.url === '/ws') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  } else {
    socket.destroy();
  }
});

const PORT = process.env.PORT || 3000;
const HYPERBEAM_API_KEY = process.env.HYPERBEAM_API_KEY;
// Max 2 concurrent Hyperbeam VM sessions
const MAX_HB_SESSIONS = parseInt(process.env.MAX_HB_SESSIONS || process.env.MAX_ROOMS || '2');
const HYPERBEAM_API = 'https://engine.hyperbeam.com/v0/vm';

// In-memory room store:
// rooms[roomId] = {
//   id, name, source: 'drawer' | 'youtube' | 'hyperbeam',
//   sessionId, embedUrl, adminToken,
//   ytState: { videoId, isPlaying, time, lastUpdate },
//   createdAt, users: Set, messages: [], emptyTimeout: timer
// }
const rooms = new Map();

// WebSocket clients: clients[ws] = { roomId, username }
const clients = new Map();
// Grace period timers for temporary disconnects: key = `${roomId}:${username}`
const pendingDepartures = new Map();

app.use(cors());
app.use(express.json());

// ─── Hyperbeam Pool Helpers ───────────────────────────────────────────────────

function getActiveHbCount() {
  let count = 0;
  for (const r of rooms.values()) {
    if (r.sessionId && r.source === 'hyperbeam') count++;
  }
  return count;
}

async function createHbSession() {
  if (!HYPERBEAM_API_KEY || HYPERBEAM_API_KEY === 'your_hyperbeam_api_key_here') {
    throw new Error('Server missing HYPERBEAM_API_KEY in .env');
  }

  const hbRes = await fetch(HYPERBEAM_API, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${HYPERBEAM_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      url: 'https://www.youtube.com',
      timeout: { offline: 300 }, // destroy after 5 min of no one connected
    }),
  });

  if (!hbRes.ok) {
    const err = await hbRes.text();
    console.error('HyperBeam error:', hbRes.status, err);
    throw new Error(`HyperBeam API returned error ${hbRes.status}`);
  }

  return await hbRes.json();
}

async function terminateHbSession(room) {
  if (room && room.sessionId) {
    const sid = room.sessionId;
    room.sessionId = null;
    room.embedUrl = null;
    room.adminToken = null;
    try {
      await fetch(`${HYPERBEAM_API}/${sid}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${HYPERBEAM_API_KEY}` },
      });
      console.log(`[HyperBeam] Terminated VM session for room "${room.name}"`);
    } catch (e) {
      console.warn('Could not terminate HB session:', e.message);
    }
  }
}

function getCalculatedYtState(room) {
  let currentTime = room.ytState.time || 0;
  if (room.ytState.isPlaying) {
    currentTime += (Date.now() - room.ytState.lastUpdate) / 1000;
  }
  return {
    videoId: room.ytState.videoId,
    title: room.ytState.title || null,
    isPlaying: room.ytState.isPlaying,
    time: Math.max(0, currentTime),
  };
}

// ─── URL, Auth & Media Helpers ────────────────────────────────────────────────

function getBaseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  const host = req.get('x-forwarded-host') || req.get('host');
  if (host) {
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    return `${proto}://${host}`;
  }
  if (process.env.RENDER_EXTERNAL_URL) return process.env.RENDER_EXTERNAL_URL.replace(/\/+$/, '');
  return `http://localhost:${PORT}`;
}

function buildRoomUrl(req, roomId, inviteToken = null) {
  const base = `${getBaseUrl(req)}/?room=${encodeURIComponent(roomId)}`;
  return inviteToken ? `${base}&invite=${encodeURIComponent(inviteToken)}` : base;
}

function extractYoutubeId(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
  const match = trimmed.match(/(?:youtube\.com\/(?:watch\?.*v=|embed\/|shorts\/|live\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  return match ? match[1] : null;
}

function hashPassword(password) {
  if (!password || typeof password !== 'string') return null;
  return createHash('sha256').update(password).digest('hex');
}

function generateInviteToken() {
  return randomBytes(8).toString('hex');
}

function getRoomAuthFromReq(req) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  return {
    password: req.query.password || req.headers['x-room-password'] || body.password || '',
    invite: req.query.invite || req.headers['x-room-invite'] || body.invite || '',
  };
}

function isRoomAuthorized(room, { password = '', invite = '' } = {}) {
  if (room.visibility !== 'private') return true;
  if (invite && room.inviteToken && invite === room.inviteToken) return true;
  if (password && room.passwordHash && hashPassword(String(password)) === room.passwordHash) return true;
  return false;
}

function requireRoomAccess(req, res) {
  const room = rooms.get(req.params.id);
  if (!room) {
    res.status(404).json({ error: 'Room not found or has expired.' });
    return null;
  }
  if (!isRoomAuthorized(room, getRoomAuthFromReq(req))) {
    res.status(403).json({
      error: 'This room is private. Enter the password or use an invite link.',
      requiresAuth: true,
      isPrivate: true,
      hasPassword: Boolean(room.passwordHash),
      id: room.id,
      name: room.name,
    });
    return null;
  }
  return room;
}

function formatDurationSec(sec = 0) {
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const sStr = s < 10 ? `0${s}` : `${s}`;
  if (h > 0) return `${h}:${m < 10 ? `0${m}` : m}:${sStr}`;
  return `${m}:${sStr}`;
}

function buildNowPlaying(room) {
  const yt = getCalculatedYtState(room);
  const videoId = yt.videoId || null;
  return {
    source: room.source,
    playbackMode: room.playbackMode || 'video',
    sourceType: room.ytState.sourceType || 'youtube',
    audioUrl: room.ytState.audioUrl || null,
    videoId,
    title: yt.title || (videoId ? `YouTube (${videoId})` : null),
    url: videoId ? `https://www.youtube.com/watch?v=${videoId}` : null,
    thumbnail: room.ytState.coverUrl || (videoId ? `https://img.youtube.com/vi/${videoId}/mqdefault.jpg` : null),
    isPlaying: yt.isPlaying,
    time: Number(yt.time.toFixed(2)),
    formattedTime: formatDurationSec(yt.time),
  };
}

function formatQueueItem(item) {
  return {
    ...item,
    url: `https://www.youtube.com/watch?v=${item.videoId}`,
    thumbnail: `https://img.youtube.com/vi/${item.videoId}/default.jpg`,
  };
}

function formatMembers(room) {
  return [...room.users].map(username => ({
    username,
    role: room.creator && username === room.creator ? 'host' : 'member',
  }));
}

function schedulePublicCleanupIfEmpty(room, delayMs) {
  if (room.visibility === 'private') return; // Private rooms stay online 24/7
  if (room.emptyTimeout) clearTimeout(room.emptyTimeout);
  room.emptyTimeout = setTimeout(async () => {
    if (room.users.size === 0 && rooms.has(room.id) && room.visibility !== 'private') {
      await terminateHbSession(room);
      rooms.delete(room.id);
      console.log(`[Room] Deleted inactive public room "${room.name}" (${room.id}).`);
    }
  }, delayMs);
}

async function resolveVideoInput({ videoId, youtubeUrl, url, query, title }) {
  const rawInput = videoId || youtubeUrl || url || '';
  let resolvedId = extractYoutubeId(rawInput);
  let resolvedTitle = title ? sanitize(title, 100) : null;

  if (!resolvedId && (query || rawInput)) {
    const searchQuery = String(query || rawInput).trim();
    if (searchQuery) {
      try {
        const results = await searchYouTube(searchQuery, 1);
        if (results && results.length > 0) {
          resolvedId = results[0].id || results[0].videoId;
          if (!resolvedTitle) resolvedTitle = sanitize(results[0].title, 100);
        }
      } catch (err) {
        console.warn('[API] resolveVideoInput search failed:', err.message);
      }
    }
  }

  if (resolvedId && !resolvedTitle) {
    const fetched = await fetchVideoTitle(resolvedId);
    if (fetched) resolvedTitle = sanitize(fetched, 100);
  }

  return {
    videoId: resolvedId,
    title: resolvedTitle || (resolvedId ? `YouTube (${resolvedId})` : null),
  };
}

async function resolveMediaInput({ playlistId, playlistUrl, spotifyUrl, videoId, youtubeUrl, url, query, title, immediateCount = 3 }) {
  const rawCandidate = spotifyUrl || playlistUrl || youtubeUrl || url || query || videoId || '';

  // 1. Check Spotify link/URI (track, album, or playlist) -> resolve to YouTube audio
  const spInfo = extractSpotifyInfo(rawCandidate);
  if (spInfo) {
    try {
      const sp = await resolveSpotifyToYouTube(spInfo, { maxTracks: 100, immediateCount });
      if (sp && (sp.videos.length > 0 || (sp.remainingTracks && sp.remainingTracks.length > 0))) {
        return {
          isSpotify: true,
          isPlaylist: sp.isPlaylist,
          playlistId: spInfo.id,
          playlistTitle: sp.playlistTitle,
          coverUrl: sp.coverUrl,
          skippedCount: sp.skippedCount || 0,
          remainingTracks: sp.remainingTracks || [],
          videos: sp.videos.map(v => ({
            videoId: v.videoId,
            title: sanitize(v.title, 100) || `YouTube (${v.videoId})`,
            sourceType: 'spotify',
            coverUrl: v.coverUrl || sp.coverUrl || null,
          })),
        };
      }
      return {
        isSpotify: true,
        isPlaylist: spInfo.type !== 'track',
        playlistTitle: sp?.playlistTitle || 'Spotify',
        skippedCount: sp?.skippedCount || 0,
        remainingTracks: [],
        videos: [],
      };
    } catch (err) {
      console.warn('[API] resolveMediaInput Spotify fetch failed:', err.message);
      return { isSpotify: true, isPlaylist: spInfo.type !== 'track', remainingTracks: [], videos: [], error: err.message };
    }
  }

  // 2. Check YouTube playlist link
  const plId = extractPlaylistId(playlistId || rawCandidate);
  if (plId) {
    try {
      const pl = await fetchYouTubePlaylist(plId, 100);
      if (pl.videos && pl.videos.length > 0) {
        return {
          isSpotify: false,
          isPlaylist: true,
          playlistId: pl.playlistId,
          playlistTitle: pl.title,
          skippedCount: pl.skippedCount || 0,
          videos: pl.videos.map(v => ({
            videoId: v.id,
            title: sanitize(v.title, 100) || `YouTube (${v.id})`,
            sourceType: 'youtube',
          })),
        };
      }
    } catch (err) {
      console.warn('[API] resolveMediaInput playlist fetch failed:', err.message);
    }
  }

  // 3. Direct audio URL (.mp3, .ogg, .wav, .m4a, .aac, .flac)
  if (typeof rawCandidate === 'string' && /^https?:\/\/.+\.(mp3|ogg|wav|m4a|aac|flac)(\?.*)?$/i.test(rawCandidate.trim())) {
    return {
      isSpotify: false,
      isPlaylist: false,
      videos: [{
        videoId: null,
        audioUrl: rawCandidate.trim(),
        title: title ? sanitize(title, 100) : 'Audio Stream',
        sourceType: 'audio_url',
      }],
    };
  }

  // 4. Single YouTube video or search query
  const single = await resolveVideoInput({ videoId, youtubeUrl, url, query, title });
  if (!single.videoId) return { isSpotify: false, isPlaylist: false, videos: [] };
  return {
    isSpotify: false,
    isPlaylist: false,
    videos: [{ ...single, sourceType: 'youtube' }],
  };
}

function enqueuePlaylistVideos(room, videos, addedBy) {
  if (!room.queue) room.queue = [];
  const addedItems = videos.map(v => ({
    id: generateId(),
    videoId: v.videoId,
    title: v.title || `YouTube (${v.videoId})`,
    sourceType: v.sourceType || 'youtube',
    coverUrl: v.coverUrl || null,
    audioUrl: v.audioUrl || null,
    addedBy,
  }));
  room.queue.push(...addedItems);
  return addedItems;
}

function scheduleRemainingSpotifyResolution(room, resolved, actor = 'API') {
  if (!resolved?.remainingTracks || resolved.remainingTracks.length === 0) return;
  const remaining = resolved.remainingTracks;
  const coverUrl = resolved.coverUrl || null;
  const plTitle = resolved.playlistTitle || 'Spotify Playlist';

  resolveSpotifyTracksBatch(remaining, coverUrl, async (batchVideos) => {
    if (!rooms.has(room.id) || batchVideos.length === 0) return;
    enqueuePlaylistVideos(room, batchVideos.map(v => ({
      videoId: v.videoId,
      title: sanitize(v.title, 100) || `YouTube (${v.videoId})`,
      sourceType: 'spotify',
      coverUrl: v.coverUrl || coverUrl,
    })), actor);
    broadcastToRoom(room.id, {
      type: 'yt_queue_update',
      queue: room.queue,
      username: actor,
    });
  }).then(({ videos, skippedCount }) => {
    if (!rooms.has(room.id)) return;
    if (skippedCount > 0) {
      addSystemMessage(room, `Finished loading "${plTitle}" (+${videos.length} tracks, ${skippedCount} unavailable skipped) 🎵`);
    }
  }).catch(err => {
    console.warn('[SpotifyBg] Background playlist resolution error:', err.message);
  });
}

// ─── REST API ─────────────────────────────────────────────────────────────────

// GET /api/health — health check for Render & external API consumers
app.get('/api/health', (req, res) => {
  let publicCount = 0;
  let privateCount = 0;
  for (const r of rooms.values()) {
    if (r.visibility === 'private') privateCount++;
    else publicCount++;
  }
  res.json({
    status: 'ok',
    rooms: rooms.size,
    publicRooms: publicCount,
    privateRooms: privateCount,
    uptime: Math.floor(process.uptime()),
  });
});

// GET /api/rooms — list PUBLIC rooms + Hyperbeam slot availability (private rooms are hidden)
app.get('/api/rooms', (req, res) => {
  const activeHb = getActiveHbCount();
  const list = [...rooms.values()]
    .filter(r => r.visibility !== 'private')
    .map(r => {
      const link = buildRoomUrl(req, r.id);
      return {
        id: r.id,
        name: r.name,
        visibility: r.visibility,
        source: r.source,
        lockSource: Boolean(r.lockSource),
        hasHyperbeam: Boolean(r.sessionId),
        userCount: r.users.size,
        users: [...r.users],
        createdAt: r.createdAt,
        url: link,
        link,
      };
    });
  res.json({
    rooms: list,
    hyperbeam: {
      active: activeHb,
      max: MAX_HB_SESSIONS,
      available: Math.max(0, MAX_HB_SESSIONS - activeHb),
    },
  });
});

// POST /api/rooms — create a public or private room (with optional locked source & initial YouTube video)
app.post('/api/rooms', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const roomId = generateId();
  const rawName = typeof body.name === 'string' ? body.name.trim() : '';
  const roomName = (rawName ? sanitize(rawName, 40) : '') || `Watch Party (${roomId})`;
  const creator = (body.username && sanitize(body.username, 30)) ||
    (body.creator && sanitize(body.creator, 30)) || null;

  const isPrivate = body.visibility === 'private' || body.isPrivate === true;
  const visibility = isPrivate ? 'private' : 'public';
  const rawPassword = typeof body.password === 'string' ? body.password.trim() : '';
  const passwordHash = isPrivate && rawPassword ? hashPassword(rawPassword) : null;
  const inviteToken = isPrivate ? generateInviteToken() : null;

  const resolvedMedia = await resolveMediaInput({
    playlistId: body.playlistId,
    playlistUrl: body.playlistUrl,
    spotifyUrl: body.spotifyUrl,
    videoId: body.videoId,
    youtubeUrl: body.youtubeUrl,
    url: body.url,
    query: body.query,
    title: body.title,
  });

  const firstVideo = resolvedMedia.videos[0] || null;
  const hasInitialVideo = Boolean(firstVideo?.videoId || firstVideo?.audioUrl);
  const source = ['drawer', 'youtube', 'hyperbeam'].includes(body.source)
    ? body.source
    : (hasInitialVideo ? 'youtube' : 'drawer');

  const playbackMode = (body.playbackMode === 'audio' || body.audioOnly === true)
    ? 'audio'
    : (body.playbackMode === 'video' ? 'video' : (resolvedMedia.isSpotify ? 'audio' : 'video'));

  // Specific rooms (youtube / hyperbeam) lock out the App Drawer by default unless lockSource: false
  const lockSource = typeof body.lockSource === 'boolean'
    ? body.lockSource
    : (source !== 'drawer');

  let embedUrl = null;
  let sessionId = null;
  let adminToken = null;

  if (source === 'hyperbeam') {
    const activeHb = getActiveHbCount();
    if (activeHb >= MAX_HB_SESSIONS) {
      return res.status(429).json({
        error: `All ${MAX_HB_SESSIONS} Hyperbeam browser slots are currently in use.`,
      });
    }
    try {
      const hb = await createHbSession();
      sessionId = hb.session_id;
      embedUrl = hb.embed_url;
      adminToken = hb.admin_token;
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  const initialVideoId = firstVideo?.videoId || '4xDzrJKXOOY';
  let initialTitle = firstVideo?.title;
  if (!initialTitle) {
    initialTitle = initialVideoId === '4xDzrJKXOOY'
      ? 'Synthwave Radio — Lofi Girl'
      : ((await fetchVideoTitle(initialVideoId)) || `YouTube (${initialVideoId})`);
  }

  const initialQueue = resolvedMedia.isPlaylist && resolvedMedia.videos.length > 1
    ? resolvedMedia.videos.slice(1).map(v => ({
      id: generateId(),
      videoId: v.videoId,
      title: v.title,
      sourceType: v.sourceType || 'youtube',
      coverUrl: v.coverUrl || null,
      audioUrl: v.audioUrl || null,
      addedBy: creator || 'API',
    }))
    : [];

  const room = {
    id: roomId,
    name: roomName,
    creator,
    visibility,
    passwordHash,
    inviteToken,
    source,
    playbackMode,
    lockSource,
    embedUrl,
    sessionId,
    adminToken,
    ytState: {
      videoId: initialVideoId,
      title: initialTitle,
      sourceType: firstVideo?.sourceType || 'youtube',
      coverUrl: firstVideo?.coverUrl || null,
      audioUrl: firstVideo?.audioUrl || null,
      isPlaying: hasInitialVideo,
      time: 0,
      lastUpdate: Date.now(),
    },
    createdAt: new Date().toISOString(),
    users: new Set(),
    messages: [],
    queue: initialQueue,
    emptyTimeout: null,
  };

  // Public rooms auto-clean if unjoined for 15 minutes; private rooms stay online 24/7
  if (visibility !== 'private') {
    schedulePublicCleanupIfEmpty(room, 15 * 60 * 1000);
  }

  rooms.set(roomId, room);
  scheduleRemainingSpotifyResolution(room, resolvedMedia, creator || 'API');
  const publicUrl = buildRoomUrl(req, roomId);
  const inviteUrl = inviteToken ? buildRoomUrl(req, roomId, inviteToken) : publicUrl;
  const link = isPrivate ? inviteUrl : publicUrl;

  console.log(`[Room] Created ${visibility} "${room.name}" (${roomId}) [${source}${lockSource ? ', locked' : ''}]`);

  res.status(201).json({
    id: roomId,
    name: room.name,
    creator: room.creator,
    visibility: room.visibility,
    isPrivate,
    hasPassword: Boolean(passwordHash),
    source: room.source,
    playbackMode: room.playbackMode,
    lockSource: room.lockSource,
    url: link,
    link,
    roomUrl: link,
    publicUrl,
    inviteUrl: isPrivate ? inviteUrl : null,
    inviteToken,
    embedUrl: room.embedUrl,
    nowPlaying: buildNowPlaying(room),
    ytState: getCalculatedYtState(room),
    createdAt: room.createdAt,
  });
});

// POST /api/rooms/:id/verify — verify password or invite token for a private room
app.post('/api/rooms/:id/verify', (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return res.status(404).json({ error: 'Room not found or has expired.' });

  const { password, invite } = getRoomAuthFromReq(req);
  if (!isRoomAuthorized(room, { password, invite })) {
    return res.status(403).json({
      authorized: false,
      error: 'Incorrect password or invalid invite link.',
    });
  }

  const inviteUrl = room.inviteToken ? buildRoomUrl(req, room.id, room.inviteToken) : buildRoomUrl(req, room.id);
  res.json({
    authorized: true,
    id: room.id,
    name: room.name,
    inviteToken: room.inviteToken,
    inviteUrl,
  });
});

// GET /api/rooms/:id — get full room info + live slot availability
app.get('/api/rooms/:id', (req, res) => {
  const room = requireRoomAccess(req, res);
  if (!room) return;

  const activeHb = getActiveHbCount();
  const link = buildRoomUrl(req, room.id, room.visibility === 'private' ? room.inviteToken : null);
  res.json({
    id: room.id,
    name: room.name,
    creator: room.creator || null,
    visibility: room.visibility,
    isPrivate: room.visibility === 'private',
    hasPassword: Boolean(room.passwordHash),
    source: room.source,
    playbackMode: room.playbackMode || 'video',
    lockSource: Boolean(room.lockSource),
    url: link,
    link,
    embedUrl: room.embedUrl,
    userCount: room.users.size,
    users: [...room.users],
    members: formatMembers(room),
    createdAt: room.createdAt,
    messages: room.messages.slice(-50),
    queue: (room.queue || []).map(formatQueueItem),
    nowPlaying: buildNowPlaying(room),
    ytState: getCalculatedYtState(room),
    hyperbeam: {
      active: activeHb,
      max: MAX_HB_SESSIONS,
      available: Math.max(0, MAX_HB_SESSIONS - activeHb),
      canSwitchToHb: !room.lockSource && (Boolean(room.sessionId) || activeHb < MAX_HB_SESSIONS),
    },
  });
});

// GET /api/rooms/:id/users — list connected users & roles (Discord bot friendly)
app.get('/api/rooms/:id/users', (req, res) => {
  const room = requireRoomAccess(req, res);
  if (!room) return;

  res.json({
    roomId: room.id,
    name: room.name,
    visibility: room.visibility,
    userCount: room.users.size,
    users: [...room.users],
    members: formatMembers(room),
  });
});

// GET /api/rooms/:id/now-playing — current playback & video metadata
app.get('/api/rooms/:id/now-playing', (req, res) => {
  const room = requireRoomAccess(req, res);
  if (!room) return;

  res.json({
    roomId: room.id,
    name: room.name,
    source: room.source,
    nowPlaying: buildNowPlaying(room),
    ytState: getCalculatedYtState(room),
  });
});

// GET /api/rooms/:id/queue — view room queue + now playing
app.get('/api/rooms/:id/queue', (req, res) => {
  const room = requireRoomAccess(req, res);
  if (!room) return;

  const queue = (room.queue || []).map(formatQueueItem);
  res.json({
    roomId: room.id,
    name: room.name,
    count: queue.length,
    nowPlaying: buildNowPlaying(room),
    queue,
  });
});

// POST /api/rooms/:id/queue — add a video (URL, videoId, or search query) to queue
app.post('/api/rooms/:id/queue', async (req, res) => {
  const room = requireRoomAccess(req, res);
  if (!room) return;

  if (room.source !== 'youtube') {
    return res.status(409).json({
      error: `Room is currently in "${room.source}" mode. Switch to "youtube" mode first.`,
    });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const resolved = await resolveMediaInput({
    playlistId: body.playlistId,
    playlistUrl: body.playlistUrl,
    spotifyUrl: body.spotifyUrl,
    videoId: body.videoId,
    youtubeUrl: body.youtubeUrl,
    url: body.url,
    query: body.query,
    title: body.title,
  });

  if (!resolved.videos.length) {
    return res.status(400).json({
      error: resolved.error || 'Provide a valid youtubeUrl, playlistUrl, spotifyUrl, videoId, or search query.',
      skippedCount: resolved.skippedCount || 0,
    });
  }

  const addedBy = sanitize(body.username || body.addedBy || 'API', 30) || 'API';
  const addedItems = enqueuePlaylistVideos(room, resolved.videos, addedBy);

  broadcastToRoom(room.id, {
    type: 'yt_queue_update',
    queue: room.queue,
    addedItem: addedItems[0],
    username: addedBy,
  });

  const skipNote = resolved.skippedCount ? ` (${resolved.skippedCount} unavailable skipped)` : '';
  if (resolved.isPlaylist) {
    const pendingNote = resolved.remainingTracks?.length ? ` + loading ${resolved.remainingTracks.length} more` : '';
    addSystemMessage(room, `${addedBy} added ${resolved.isSpotify ? 'Spotify ' : ''}playlist "${resolved.playlistTitle}" (${addedItems.length} tracks${pendingNote}${skipNote}) to queue 📋`);
  } else {
    addSystemMessage(room, `${addedBy} added "${addedItems[0].title}" to queue 📋`);
  }

  scheduleRemainingSpotifyResolution(room, resolved, addedBy);

  res.status(201).json({
    success: true,
    isPlaylist: resolved.isPlaylist,
    isSpotify: Boolean(resolved.isSpotify),
    playlistTitle: resolved.playlistTitle || null,
    addedCount: addedItems.length,
    pendingTracks: resolved.remainingTracks?.length || 0,
    skippedCount: resolved.skippedCount || 0,
    addedItem: formatQueueItem(addedItems[0]),
    addedItems: addedItems.map(formatQueueItem),
    count: room.queue.length,
    queue: room.queue.map(formatQueueItem),
    nowPlaying: buildNowPlaying(room),
  });
});

// DELETE /api/rooms/:id/queue — clear entire queue
app.delete('/api/rooms/:id/queue', (req, res) => {
  const room = requireRoomAccess(req, res);
  if (!room) return;

  const actor = sanitize(req.query.username || req.body?.username || 'API', 30) || 'API';
  room.queue = [];
  broadcastToRoom(room.id, {
    type: 'yt_queue_update',
    queue: room.queue,
    username: actor,
  });
  addSystemMessage(room, `${actor} cleared the queue 🗑️`);

  res.json({ success: true, count: 0, queue: [] });
});

// DELETE /api/rooms/:id/queue/:itemId — remove one item from queue
app.delete('/api/rooms/:id/queue/:itemId', (req, res) => {
  const room = requireRoomAccess(req, res);
  if (!room) return;

  if (!room.queue) room.queue = [];
  const idx = room.queue.findIndex(q => q.id === req.params.itemId);
  if (idx === -1) {
    return res.status(404).json({ error: 'Queue item not found.' });
  }

  const [removed] = room.queue.splice(idx, 1);
  const actor = sanitize(req.query.username || req.body?.username || 'API', 30) || 'API';
  broadcastToRoom(room.id, {
    type: 'yt_queue_update',
    queue: room.queue,
    username: actor,
  });

  res.json({
    success: true,
    removedItem: formatQueueItem(removed),
    count: room.queue.length,
    queue: room.queue.map(formatQueueItem),
  });
});

// POST /api/rooms/:id/playback — control YouTube playback via API (play, pause, toggle, seek, skip/next, load/change_video)
app.post('/api/rooms/:id/playback', async (req, res) => {
  const room = requireRoomAccess(req, res);
  if (!room) return;

  if (room.source !== 'youtube') {
    return res.status(409).json({
      error: `Playback control is only available in "youtube" mode (current: "${room.source}").`,
    });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const action = String(body.action || '').toLowerCase().trim();
  const actor = sanitize(body.username || 'API', 30) || 'API';
  const calculated = getCalculatedYtState(room);

  if (action === 'play' || action === 'resume') {
    const targetTime = typeof body.time === 'number' ? Math.max(0, body.time) : calculated.time;
    room.ytState.isPlaying = true;
    room.ytState.time = targetTime;
    room.ytState.lastUpdate = Date.now();
    broadcastToRoom(room.id, {
      type: 'yt_sync',
      action: 'play',
      time: targetTime,
      username: actor,
    });
    addSystemMessage(room, `${actor} resumed playback ▶️`);
  } else if (action === 'pause') {
    const targetTime = typeof body.time === 'number' ? Math.max(0, body.time) : calculated.time;
    room.ytState.isPlaying = false;
    room.ytState.time = targetTime;
    room.ytState.lastUpdate = Date.now();
    broadcastToRoom(room.id, {
      type: 'yt_sync',
      action: 'pause',
      time: targetTime,
      username: actor,
    });
    addSystemMessage(room, `${actor} paused playback ⏸️`);
  } else if (action === 'toggle') {
    const nextPlaying = !calculated.isPlaying;
    room.ytState.isPlaying = nextPlaying;
    room.ytState.time = calculated.time;
    room.ytState.lastUpdate = Date.now();
    broadcastToRoom(room.id, {
      type: 'yt_sync',
      action: nextPlaying ? 'play' : 'pause',
      time: calculated.time,
      username: actor,
    });
    addSystemMessage(room, `${actor} ${nextPlaying ? 'resumed ▶️' : 'paused ⏸️'}`);
  } else if (action === 'seek') {
    if (typeof body.time !== 'number' || Number.isNaN(body.time)) {
      return res.status(400).json({ error: 'Numeric "time" (in seconds) is required for seek.' });
    }
    const seekTime = Math.max(0, body.time);
    const shouldResume = typeof body.isPlaying === 'boolean' ? body.isPlaying : calculated.isPlaying;
    room.ytState.time = seekTime;
    room.ytState.isPlaying = shouldResume;
    room.ytState.lastUpdate = Date.now();
    broadcastToRoom(room.id, {
      type: 'yt_sync',
      action: 'seek',
      time: seekTime,
      wasPlaying: shouldResume,
      username: actor,
    });
  } else if (action === 'skip' || action === 'next') {
    if (!room.queue || room.queue.length === 0) {
      return res.status(400).json({ error: 'Queue is empty. Nothing to skip to.' });
    }
    const nextItem = room.queue.shift();
    room.ytState.videoId = nextItem.videoId;
    room.ytState.title = nextItem.title;
    room.ytState.sourceType = nextItem.sourceType || 'youtube';
    room.ytState.coverUrl = nextItem.coverUrl || null;
    room.ytState.audioUrl = nextItem.audioUrl || null;
    room.ytState.time = 0;
    room.ytState.isPlaying = true;
    room.ytState.lastUpdate = Date.now();

    broadcastToRoom(room.id, {
      type: 'yt_sync',
      action: 'change_video',
      videoId: nextItem.videoId,
      audioUrl: room.ytState.audioUrl,
      title: room.ytState.title,
      sourceType: room.ytState.sourceType,
      coverUrl: room.ytState.coverUrl,
      username: actor,
    });
    broadcastToRoom(room.id, {
      type: 'yt_queue_update',
      queue: room.queue,
      username: actor,
    });
    addSystemMessage(room, `${actor} skipped to "${nextItem.title}" ⏭️`);
  } else if (action === 'set_playback_mode' || action === 'audio' || action === 'video' || action === 'toggle_audio') {
    const requestedMode = (action === 'audio' || action === 'video')
      ? action
      : (action === 'toggle_audio'
        ? (room.playbackMode === 'audio' ? 'video' : 'audio')
        : (body.playbackMode === 'audio' ? 'audio' : 'video'));
    room.playbackMode = requestedMode;
    broadcastToRoom(room.id, {
      type: 'playback_mode_changed',
      playbackMode: room.playbackMode,
      username: actor,
    });
    addSystemMessage(room, `${actor} switched to ${room.playbackMode === 'audio' ? '🎵 Audio-Only' : '🎬 Video'} mode`);
  } else if (action === 'change_video' || action === 'load') {
    const resolved = await resolveMediaInput({
      playlistId: body.playlistId,
      playlistUrl: body.playlistUrl,
      spotifyUrl: body.spotifyUrl,
      videoId: body.videoId,
      youtubeUrl: body.youtubeUrl,
      url: body.url,
      query: body.query,
      title: body.title,
    });
    if (!resolved.videos.length) {
      return res.status(400).json({ error: resolved.error || 'Provide a valid youtubeUrl, playlistUrl, spotifyUrl, videoId, or query.' });
    }
    const first = resolved.videos[0];
    room.ytState.videoId = first.videoId;
    room.ytState.title = first.title;
    room.ytState.sourceType = first.sourceType || 'youtube';
    room.ytState.coverUrl = first.coverUrl || null;
    room.ytState.audioUrl = first.audioUrl || null;
    room.ytState.time = 0;
    room.ytState.isPlaying = true;
    room.ytState.lastUpdate = Date.now();

    if (body.playbackMode === 'audio' || body.playbackMode === 'video') {
      room.playbackMode = body.playbackMode;
      broadcastToRoom(room.id, {
        type: 'playback_mode_changed',
        playbackMode: room.playbackMode,
        username: actor,
      });
    }

    broadcastToRoom(room.id, {
      type: 'yt_sync',
      action: 'change_video',
      videoId: first.videoId,
      audioUrl: room.ytState.audioUrl,
      title: room.ytState.title,
      sourceType: room.ytState.sourceType,
      coverUrl: room.ytState.coverUrl,
      username: actor,
    });

    const skipNote = resolved.skippedCount ? ` (${resolved.skippedCount} unavailable skipped)` : '';
    if (resolved.isPlaylist && (resolved.videos.length > 1 || resolved.remainingTracks?.length)) {
      if (resolved.videos.length > 1) {
        enqueuePlaylistVideos(room, resolved.videos.slice(1), actor);
      }
      broadcastToRoom(room.id, {
        type: 'yt_queue_update',
        queue: room.queue,
        username: actor,
      });
      scheduleRemainingSpotifyResolution(room, resolved, actor);
      const pendingNote = resolved.remainingTracks?.length ? ` + loading ${resolved.remainingTracks.length} more` : '';
      addSystemMessage(room, `${actor} loaded ${resolved.isSpotify ? 'Spotify ' : ''}playlist "${resolved.playlistTitle}" (${resolved.videos.length} tracks${pendingNote}${skipNote}) 🎬`);
    } else {
      addSystemMessage(room, `${actor} loaded "${first.title}" 🎬`);
    }
  } else {
    return res.status(400).json({
      error: 'Invalid action. Supported actions: play, pause, resume, toggle, seek, skip, next, change_video, load, set_playback_mode, audio, video, toggle_audio.',
    });
  }

  res.json({
    success: true,
    action,
    playbackMode: room.playbackMode || 'video',
    nowPlaying: buildNowPlaying(room),
    ytState: getCalculatedYtState(room),
    queue: (room.queue || []).map(formatQueueItem),
  });
});

// POST /api/rooms/:id/playback-mode — switch between 'audio' and 'video' playback
app.post('/api/rooms/:id/playback-mode', (req, res) => {
  const room = requireRoomAccess(req, res);
  if (!room) return;

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const mode = body.playbackMode === 'audio' || body.audioOnly === true
    ? 'audio'
    : (body.playbackMode === 'video' || body.audioOnly === false
      ? 'video'
      : (room.playbackMode === 'audio' ? 'video' : 'audio'));

  const actor = sanitize(body.username || 'API', 30) || 'API';
  room.playbackMode = mode;

  broadcastToRoom(room.id, {
    type: 'playback_mode_changed',
    playbackMode: room.playbackMode,
    username: actor,
  });
  addSystemMessage(room, `${actor} switched to ${room.playbackMode === 'audio' ? '🎵 Audio-Only' : '🎬 Video'} mode`);

  res.json({
    success: true,
    playbackMode: room.playbackMode,
    nowPlaying: buildNowPlaying(room),
  });
});

// GET /api/audio/:videoId — Pure audio-only proxy stream (Range-capable, zero video bytes)
app.get('/api/audio/:videoId', async (req, res) => {
  const videoId = req.params.videoId;
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return res.status(400).json({ error: 'Invalid video ID.' });
  }

  try {
    const info = await getAudioStreamInfo(videoId);
    if (!info || !info.url) {
      return res.status(502).json({ error: 'Audio stream unavailable.' });
    }

    const upstreamHeaders = {
      'User-Agent': 'com.google.android.apps.youtube.vr.oculus/1.56.21 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
    };
    if (req.headers.range) {
      upstreamHeaders.Range = req.headers.range;
    }

    const upstream = await fetch(info.url, { headers: upstreamHeaders });
    if (!upstream.ok && upstream.status !== 206) {
      return res.status(502).json({ error: `Upstream audio returned ${upstream.status}` });
    }

    res.status(upstream.status);
    res.setHeader('Content-Type', upstream.headers.get('content-type') || info.mimeType || 'audio/mp4');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=1800');

    const contentLength = upstream.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);

    if (!upstream.body) return res.end();

    const nodeStream = Readable.fromWeb(upstream.body);
    req.on('close', () => {
      nodeStream.destroy();
    });
    nodeStream.pipe(res);
  } catch (err) {
    console.warn('[API] /api/audio error:', err.message);
    if (!res.headersSent) {
      res.status(502).json({ error: 'Audio stream failed.' });
    }
  }
});

// GET /api/yt/search?q=... — Free YouTube video search
app.get('/api/yt/search', async (req, res) => {
  const q = req.query.q;
  if (!q) return res.json({ videos: [] });
  try {
    const videos = await searchYouTube(q, 8);
    res.json({ videos });
  } catch (err) {
    console.error('[API] /yt/search error:', err.message);
    res.status(500).json({ error: 'Search failed' });
  }
});

// GET /api/yt/suggest?q=... — Free live YouTube search autocompletions
app.get('/api/yt/suggest', async (req, res) => {
  const q = req.query.q;
  if (!q) return res.json({ suggestions: [] });
  try {
    const suggestions = await getSuggestions(q);
    res.json({ suggestions });
  } catch (err) {
    res.json({ suggestions: [] });
  }
});

// POST /api/rooms/:id/switch-mode — select YouTube, Hyperbeam, or return to App Drawer
app.post('/api/rooms/:id/switch-mode', async (req, res) => {
  const room = requireRoomAccess(req, res);
  if (!room) return;

  const targetSource = req.body?.source; // 'hyperbeam' | 'youtube' | 'drawer'

  if (room.lockSource && targetSource !== room.source) {
    return res.status(403).json({
      error: `This room is locked to "${room.source}" mode. App Drawer and mode switching are disabled.`,
      lockSource: true,
      source: room.source,
    });
  }

  if (targetSource === room.source) {
    const activeHb = getActiveHbCount();
    return res.json({
      success: true,
      source: room.source,
      embedUrl: room.embedUrl,
      ytState: getCalculatedYtState(room),
      hyperbeam: {
        active: activeHb,
        max: MAX_HB_SESSIONS,
        available: Math.max(0, MAX_HB_SESSIONS - activeHb),
        canSwitchToHb: Boolean(room.sessionId) || activeHb < MAX_HB_SESSIONS,
      },
    });
  }

  if (targetSource === 'hyperbeam') {
    // Needs a Hyperbeam VM session
    if (!room.sessionId) {
      const activeHb = getActiveHbCount();
      if (activeHb >= MAX_HB_SESSIONS) {
        return res.status(409).json({
          error: `All ${MAX_HB_SESSIONS} Hyperbeam virtual browser slots are currently in use by other rooms.`,
        });
      }
      try {
        const hbData = await createHbSession();
        room.sessionId = hbData.session_id;
        room.embedUrl = hbData.embed_url;
        room.adminToken = hbData.admin_token;
      } catch (err) {
        return res.status(502).json({ error: err.message });
      }
    }
    room.source = 'hyperbeam';
    broadcastToRoom(room.id, {
      type: 'mode_changed',
      source: 'hyperbeam',
      embedUrl: room.embedUrl,
    });
  } else if (targetSource === 'youtube') {
    // Switched to YouTube: terminate Hyperbeam VM immediately to free slot for other rooms!
    await terminateHbSession(room);
    room.source = 'youtube';
    broadcastToRoom(room.id, {
      type: 'mode_changed',
      source: 'youtube',
      ytState: getCalculatedYtState(room),
    });
  } else if (targetSource === 'drawer') {
    // Return to App Drawer
    // If was on Hyperbeam, release VM so other rooms can use it while in drawer
    await terminateHbSession(room);
    room.source = 'drawer';
    broadcastToRoom(room.id, {
      type: 'mode_changed',
      source: 'drawer',
    });
  }

  console.log(`[Room] "${room.name}" switched mode to: ${room.source}`);
  const activeHb = getActiveHbCount();
  res.json({
    success: true,
    source: room.source,
    embedUrl: room.embedUrl,
    ytState: getCalculatedYtState(room),
    hyperbeam: {
      active: activeHb,
      max: MAX_HB_SESSIONS,
      available: Math.max(0, MAX_HB_SESSIONS - activeHb),
    },
  });
});

// DELETE /api/rooms/:id — destroy a room
app.delete('/api/rooms/:id', async (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return res.status(404).json({ error: 'Room not found.' });

  if (room.emptyTimeout) clearTimeout(room.emptyTimeout);
  await terminateHbSession(room);

  broadcastToRoom(room.id, {
    type: 'room_closed',
    message: 'This room has been closed by the host.',
  });

  rooms.delete(room.id);
  console.log(`[Room] Deleted "${room.name}" (${room.id})`);
  res.json({ success: true });
});

// ─── WebSocket ────────────────────────────────────────────────────────────────

wss.on('connection', (ws, req) => {
  clients.set(ws, { roomId: null, username: null });

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    const client = clients.get(ws);

    switch (msg.type) {

      case 'join': {
        const room = rooms.get(msg.roomId);
        if (!room) {
          ws.send(JSON.stringify({ type: 'error', message: 'Room not found.' }));
          return;
        }

        if (!isRoomAuthorized(room, { password: msg.password || '', invite: msg.invite || '' })) {
          ws.send(JSON.stringify({
            type: 'auth_required',
            message: 'Password or valid invite link required to join this private room.',
          }));
          return;
        }

        // Cancel inactive room deletion timer if active
        if (room.emptyTimeout) {
          clearTimeout(room.emptyTimeout);
          room.emptyTimeout = null;
        }

        const username = sanitize(msg.username);
        client.roomId = msg.roomId;
        client.username = username;

        const depKey = `${room.id}:${username}`;
        const wasReconnecting = pendingDepartures.has(depKey);
        if (wasReconnecting) {
          clearTimeout(pendingDepartures.get(depKey));
          pendingDepartures.delete(depKey);
        }

        const isNewJoin = !room.users.has(username) || !wasReconnecting;
        room.users.add(username);

        const activeHb = getActiveHbCount();

        // Send history & initial state
        ws.send(JSON.stringify({
          type: 'history',
          messages: room.messages.slice(-50),
          source: room.source,
          playbackMode: room.playbackMode || 'video',
          lockSource: Boolean(room.lockSource),
          visibility: room.visibility,
          embedUrl: room.embedUrl,
          nowPlaying: buildNowPlaying(room),
          ytState: getCalculatedYtState(room),
          queue: room.queue || [],
          users: [...room.users],
          hyperbeam: {
            active: activeHb,
            max: MAX_HB_SESSIONS,
            available: Math.max(0, MAX_HB_SESSIONS - activeHb),
          },
        }));

        // Notify room if genuinely new join
        if (isNewJoin) {
          broadcastToRoom(room.id, {
            type: 'user_joined',
            username,
            userCount: room.users.size,
            users: [...room.users],
          });
          console.log(`[WS] ${username} joined "${room.name}" (${room.users.size} viewers)`);
        }
        break;
      }

      case 'chat': {
        if (!client.roomId || !client.username) return;
        const room = rooms.get(client.roomId);
        if (!room) return;

        const text = sanitize(msg.text, 500);
        if (!text) return;

        const msgId = msg.id || generateId();
        const chatMsg = {
          id: msgId,
          type: 'chat',
          username: client.username,
          text,
          replyTo: msg.replyTo && typeof msg.replyTo === 'object' ? {
            id: sanitize(msg.replyTo.id, 32),
            username: sanitize(msg.replyTo.username, 32),
            text: sanitize(msg.replyTo.text, 120),
          } : null,
          ts: Date.now(),
        };

        room.messages.push(chatMsg);
        if (room.messages.length > 200) room.messages.shift();

        broadcastToRoom(room.id, chatMsg);

        // Check if message targets Discord slash commands or pseudo-AI (@ai / @bot)
        if (isCommandOrAiTrigger(text)) {
          handleAiCommand({
            room,
            client,
            rawText: text,
            userMsgId: msgId,
            broadcastToRoom,
            addSystemMessage,
          }).catch(err => console.error('[AI] Handler error:', err));
        }
        break;
      }

      case 'reaction': {
        if (!client.roomId) return;
        const emoji = typeof msg.emoji === 'string' ? sanitize(msg.emoji, 16) : null;
        if (!emoji) return;
        broadcastToRoom(client.roomId, {
          type: 'reaction',
          username: client.username,
          emoji,
        });
        break;
      }

      // YouTube Sync Events: play, pause, seek, change_video
      case 'yt_action': {
        if (!client.roomId || !client.username) return;
        const room = rooms.get(client.roomId);
        if (!room || room.source !== 'youtube') return;

        const { action, time, videoId, wasPlaying } = msg;

        if (action === 'set_playback_mode') {
          const mode = msg.playbackMode === 'audio' ? 'audio' : 'video';
          room.playbackMode = mode;
          broadcastToRoom(room.id, {
            type: 'playback_mode_changed',
            playbackMode: room.playbackMode,
            username: client.username,
          });
          addSystemMessage(room, `${client.username} switched to ${room.playbackMode === 'audio' ? '🎵 Audio-Only' : '🎬 Video'} mode`);
          return;
        }

        if (action === 'change_video') {
          if (msg.spotifyUrl || msg.playlistId || msg.url) {
            const resolved = await resolveMediaInput({
              playlistId: msg.playlistId,
              spotifyUrl: msg.spotifyUrl,
              url: msg.url,
            });
            if (resolved.videos.length > 0) {
              const first = resolved.videos[0];
              room.ytState.videoId = first.videoId;
              room.ytState.title = first.title;
              room.ytState.sourceType = first.sourceType || 'youtube';
              room.ytState.coverUrl = first.coverUrl || null;
              room.ytState.audioUrl = first.audioUrl || null;
              room.ytState.time = 0;
              room.ytState.isPlaying = true;
              room.ytState.lastUpdate = Date.now();

              broadcastToRoom(room.id, {
                type: 'yt_sync',
                action: 'change_video',
                videoId: first.videoId,
                audioUrl: room.ytState.audioUrl,
                title: room.ytState.title,
                sourceType: room.ytState.sourceType,
                coverUrl: room.ytState.coverUrl,
                username: client.username,
              });

              if (resolved.isPlaylist && (resolved.videos.length > 1 || resolved.remainingTracks?.length)) {
                if (resolved.videos.length > 1) {
                  enqueuePlaylistVideos(room, resolved.videos.slice(1), client.username);
                }
                broadcastToRoom(room.id, {
                  type: 'yt_queue_update',
                  queue: room.queue,
                  username: client.username,
                });
                scheduleRemainingSpotifyResolution(room, resolved, client.username);
              }
              const skipNote = resolved.skippedCount ? ` (${resolved.skippedCount} unavailable skipped)` : '';
              if (resolved.isPlaylist) {
                addSystemMessage(room, `${client.username} loaded ${resolved.isSpotify ? 'Spotify ' : ''}playlist "${resolved.playlistTitle}" (${resolved.videos.length} tracks${skipNote}) 🎬`);
              } else {
                addSystemMessage(room, `${client.username} loaded "${first.title}" 🎬`);
              }
            }
            return;
          }

          const cleanVid = sanitize(videoId, 64);
          if (!cleanVid) return;
          room.ytState.videoId = cleanVid;
          room.ytState.title = (await fetchVideoTitle(cleanVid)) || `YouTube (${cleanVid})`;
          room.ytState.time = 0;
          room.ytState.isPlaying = true;
          room.ytState.lastUpdate = Date.now();

          broadcastToRoom(room.id, {
            type: 'yt_sync',
            action: 'change_video',
            videoId: cleanVid,
            username: client.username,
          });

          addSystemMessage(room, `${client.username} loaded a new video 🎬`);
        } else if (action === 'seek') {
          const seekTime = typeof time === 'number' ? Math.max(0, time) : 0;
          const shouldResume = Boolean(wasPlaying);

          room.ytState.time = seekTime;
          room.ytState.isPlaying = shouldResume;
          room.ytState.lastUpdate = Date.now();

          broadcastToRoom(room.id, {
            type: 'yt_sync',
            action: 'seek',
            time: seekTime,
            wasPlaying: shouldResume,
            username: client.username,
          });
        } else if (action === 'play') {
          room.ytState.isPlaying = true;
          room.ytState.time = typeof time === 'number' ? Math.max(0, time) : 0;
          room.ytState.lastUpdate = Date.now();

          // Exclude sender to prevent echo feedback loop on local play
          broadcastToRoom(room.id, {
            type: 'yt_sync',
            action: 'play',
            time: room.ytState.time,
            username: client.username,
          }, ws);
        } else if (action === 'pause') {
          room.ytState.isPlaying = false;
          room.ytState.time = typeof time === 'number' ? Math.max(0, time) : 0;
          room.ytState.lastUpdate = Date.now();

          // Exclude sender to prevent echo feedback loop on local pause
          broadcastToRoom(room.id, {
            type: 'yt_sync',
            action: 'pause',
            time: room.ytState.time,
            username: client.username,
          }, ws);
        } else if (action === 'queue_add') {
          if (msg.spotifyUrl || msg.playlistId || msg.url) {
            const resolved = await resolveMediaInput({
              playlistId: msg.playlistId,
              spotifyUrl: msg.spotifyUrl,
              url: msg.url,
            });
            if (resolved.videos.length > 0) {
              const addedItems = enqueuePlaylistVideos(room, resolved.videos, client.username);
              broadcastToRoom(room.id, {
                type: 'yt_queue_update',
                queue: room.queue,
                addedItem: addedItems[0],
                username: client.username,
              });
              scheduleRemainingSpotifyResolution(room, resolved, client.username);
              const skipNote = resolved.skippedCount ? ` (${resolved.skippedCount} unavailable skipped)` : '';
              if (resolved.isPlaylist) {
                addSystemMessage(room, `${client.username} added ${resolved.isSpotify ? 'Spotify ' : ''}playlist "${resolved.playlistTitle}" (${addedItems.length} tracks${skipNote}) to queue 📋`);
              } else {
                addSystemMessage(room, `${client.username} added "${addedItems[0].title}" to queue 📋`);
              }
            }
            return;
          }

          const cleanVid = sanitize(videoId, 64);
          if (!cleanVid) return;
          if (!room.queue) room.queue = [];

          let title = sanitize(msg.title, 100);
          if (!title || title.startsWith('YouTube (')) {
            const resolved = await fetchVideoTitle(cleanVid);
            if (resolved) title = resolved;
          }
          if (!title) title = `YouTube (${cleanVid})`;

          const item = {
            id: generateId(),
            videoId: cleanVid,
            title,
            addedBy: client.username,
          };
          room.queue.push(item);
          broadcastToRoom(room.id, {
            type: 'yt_queue_update',
            queue: room.queue,
            addedItem: item,
            username: client.username,
          });
          addSystemMessage(room, `${client.username} added "${title}" to queue 📋`);
        } else if (action === 'queue_remove') {
          if (!room.queue) room.queue = [];
          const index = room.queue.findIndex(q => q.id === msg.itemId);
          if (index !== -1) {
            room.queue.splice(index, 1);
            broadcastToRoom(room.id, {
              type: 'yt_queue_update',
              queue: room.queue,
              username: client.username,
            });
          }
        } else if (action === 'queue_play_next') {
          if (!room.queue) room.queue = [];
          if (room.lastQueueAdvance && (Date.now() - room.lastQueueAdvance < 2500)) {
            return; // Prevent duplicate rapid skip triggers from multiple clients
          }
          if (room.queue.length > 0) {
            room.lastQueueAdvance = Date.now();
            const nextItem = room.queue.shift();
            room.ytState.videoId = nextItem.videoId;
            room.ytState.title = nextItem.title || `YouTube (${nextItem.videoId})`;
            room.ytState.time = 0;
            room.ytState.isPlaying = true;
            room.ytState.lastUpdate = Date.now();
            broadcastToRoom(room.id, {
              type: 'yt_sync',
              action: 'change_video',
              videoId: nextItem.videoId,
              username: client.username,
            });
            broadcastToRoom(room.id, {
              type: 'yt_queue_update',
              queue: room.queue,
              username: client.username,
            });
            addSystemMessage(room, `Playing next in queue: ${nextItem.title || nextItem.videoId} 🎬`);
          }
        } else if (action === 'queue_play_item') {
          if (!room.queue) room.queue = [];
          const index = room.queue.findIndex(q => q.id === msg.itemId);
          if (index !== -1) {
            const [item] = room.queue.splice(index, 1);
            room.ytState.videoId = item.videoId;
            room.ytState.title = item.title || `YouTube (${item.videoId})`;
            room.ytState.time = 0;
            room.ytState.isPlaying = true;
            room.ytState.lastUpdate = Date.now();
            broadcastToRoom(room.id, {
              type: 'yt_sync',
              action: 'change_video',
              videoId: item.videoId,
              username: client.username,
            });
            broadcastToRoom(room.id, {
              type: 'yt_queue_update',
              queue: room.queue,
              username: client.username,
            });
            addSystemMessage(room, `Playing from queue: ${item.title || item.videoId} 🎬`);
          }
        } else if (action === 'queue_clear') {
          room.queue = [];
          broadcastToRoom(room.id, {
            type: 'yt_queue_update',
            queue: room.queue,
            username: client.username,
          });
          addSystemMessage(room, `${client.username} cleared the video queue 🧹`);
        }
        break;
      }

      case 'sync_request': {
        if (!client.roomId) return;
        const room = rooms.get(client.roomId);
        if (!room) return;
        ws.send(JSON.stringify({
          type: 'yt_sync_state',
          ytState: getCalculatedYtState(room),
          playbackMode: room.playbackMode || 'video',
        }));
        break;
      }

      case 'ping': {
        ws.send(JSON.stringify({ type: 'pong' }));
        break;
      }
    }
  });

  ws.on('close', () => {
    const client = clients.get(ws);
    clients.delete(ws);
    if (client?.roomId && client?.username) {
      const room = rooms.get(client.roomId);
      if (room) {
        const depKey = `${room.id}:${client.username}`;
        if (pendingDepartures.has(depKey)) {
          clearTimeout(pendingDepartures.get(depKey));
        }

        // Grace period before announcing departure to absorb quick idle reconnects
        const timer = setTimeout(() => {
          pendingDepartures.delete(depKey);
          const isStillConnected = [...clients.values()].some(c => c.roomId === room.id && c.username === client.username);
          if (!isStillConnected) {
            room.users.delete(client.username);
            broadcastToRoom(room.id, {
              type: 'user_left',
              username: client.username,
              userCount: room.users.size,
              users: [...room.users],
            });
            console.log(`[WS] ${client.username} left "${room.name}" (${room.users.size} remaining)`);

            // If public room is now empty, schedule auto-deletion in 5 minutes (private rooms stay online 24/7)
            if (room.users.size === 0) {
              if (room.visibility === 'private') {
                console.log(`[Room] Private room "${room.name}" (${room.id}) is empty — staying online 24/7.`);
              } else {
                console.log(`[Room] "${room.name}" is now empty. Auto-cleanup scheduled in 5 minutes.`);
                schedulePublicCleanupIfEmpty(room, 5 * 60 * 1000);
              }
            }
          }
        }, 3500);

        pendingDepartures.set(depKey, timer);
      }
    }
  });

  ws.on('error', (err) => console.error('[WS] Error:', err.message));
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

function broadcastToRoom(roomId, data, excludeWs = null) {
  const payload = JSON.stringify(data);
  for (const [ws, client] of clients) {
    if (client.roomId === roomId && ws !== excludeWs && ws.readyState === WebSocket.OPEN) {
      ws.send(payload);
    }
  }
}

function addSystemMessage(room, text) {
  const sysMsg = {
    type: 'chat',
    username: 'System',
    text,
    ts: Date.now(),
    isSystem: true,
  };
  room.messages.push(sysMsg);
  if (room.messages.length > 200) room.messages.shift();
  broadcastToRoom(room.id, sysMsg);
}

function generateId() {
  return Math.random().toString(36).slice(2, 10);
}

function sanitize(str = '', maxLen = 60) {
  return String(str).replace(/[<>]/g, '').trim().slice(0, maxLen);
}

// ─── Static Files (Production Single-Server Deploy) ───────────────────────────

if (existsSync(clientDistPath)) {
  app.use(express.static(clientDistPath));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path === '/ws') return next();
    res.sendFile(join(clientDistPath, 'index.html'));
  });
}

// ─── Start ────────────────────────────────────────────────────────────────────

server.listen(PORT, () => {
  console.log(`\n🎬  WatchBeam server running on http://localhost:${PORT}`);
  console.log(`⚡  Hyperbeam Max VM Concurrency: ${MAX_HB_SESSIONS}`);
  if (!HYPERBEAM_API_KEY || HYPERBEAM_API_KEY === 'your_hyperbeam_api_key_here') {
    console.warn('⚠️  HYPERBEAM_API_KEY not set — Hyperbeam rooms disabled, YouTube Sync fully active!');
  }
});
