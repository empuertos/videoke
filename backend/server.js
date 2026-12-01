// backend/server.js — VIDEoke backend (Render-ready)
// Fly.io → Render changes marked with 🔁 RENDER

import express from 'express';
import { createServer } from 'node:http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/* ─────────────── 🔁 RENDER: config ─────────────── */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT         = Number(process.env.PORT) || 3000;   // Render injects PORT
const HOST         = '0.0.0.0';
const DATA_DIR     = process.env.DATA_DIR || path.join(__dirname, 'data');
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || '';
const ADMIN_SECRET_ENV = process.env.ADMIN_SECRET || '';
const FRONTEND_URLS = (process.env.FRONTEND_URL || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

const SESSION_TTL_MS  = 24 * 60 * 60 * 1000; // 24h
const ADMIN_TOKEN_TTL = 10 * 60 * 1000;      // 10 min idle
const MAX_PARTIES     = 300;
const SAVE_DEBOUNCE   = 2000;

fs.mkdirSync(DATA_DIR, { recursive: true });
/* ──────────────────────────────────────────────── */

/* ─────────────── AES-256-GCM for admin passwords ─────────────── */
function loadOrCreateSecret() {
  if (ADMIN_SECRET_ENV) return ADMIN_SECRET_ENV;
  const f = path.join(DATA_DIR, '.secret');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  const s = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(f, s);
  return s;
}
const AES_KEY = crypto.createHash('sha256').update(loadOrCreateSecret()).digest();

function encrypt(plain) {
  const iv  = crypto.randomBytes(12);
  const c   = crypto.createCipheriv('aes-256-gcm', AES_KEY, iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}
function decrypt(payload) {
  const buf = Buffer.from(payload, 'base64');
  const iv = buf.subarray(0, 12), tag = buf.subarray(12, 28), enc = buf.subarray(28);
  const d = crypto.createDecipheriv('aes-256-gcm', AES_KEY, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

/* ─────────────── State ─────────────── */
const sessions    = new Map(); // hostCode → session
const partyIndex  = new Map(); // partyCode → hostCode
const adminTokens = new Map(); // token → { hostCode, expiresAt }
const rateBuckets = new Map(); // `${ip}:${endpoint}` → { count, reset }
const onlineMap   = new Map(); // ip → lastSeen
const allVisitors = new Set();
let peakOnline    = 0;

/* ─────────────── Helpers ─────────────── */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const randCode = (n) => { let s = ''; const b = crypto.randomBytes(n); for (let i=0;i<n;i++) s += ALPHABET[b[i]%ALPHABET.length]; return s; };
const randHostCode = () => crypto.randomBytes(9).toString('hex');
const randToken    = () => crypto.randomBytes(24).toString('hex');

function uniquePartyCode() {
  for (let i = 0; i < 30; i++) { const c = randCode(6); if (!partyIndex.has(c)) return c; }
  return null;
}

function touchSession(s) { s.lastActivityAt = Date.now(); scheduleSave(); }

/* ─────────────── Persistence ─────────────── */
let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const data = { sessions: [...sessions.values()] };
      fs.writeFileSync(path.join(DATA_DIR, 'sessions.json'), JSON.stringify(data, null, 2));
    } catch (e) { console.warn('[sessions] save failed', e.message); }
  }, SAVE_DEBOUNCE);
}

function loadSessions() {
  const file = path.join(DATA_DIR, 'sessions.json');
  if (!fs.existsSync(file)) return;
  try {
    const { sessions: arr = [] } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const now = Date.now();
    for (const s of arr) {
      if (now - (s.lastActivityAt || s.createdAt || 0) > SESSION_TTL_MS) continue;
      sessions.set(s.hostCode, s);
      partyIndex.set(s.partyCode, s.hostCode);
    }
    console.log(`[sessions] loaded ${sessions.size} from disk`);
  } catch (e) { console.warn('[sessions] load failed', e.message); }
}
loadSessions();

/* ─────────────── Express ─────────────── */
const app = express();

/* 🔁 RENDER: dynamic CORS driven by FRONTEND_URL (comma-separated list) */
const corsOptions = {
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);                       // native apps / curl
    if (FRONTEND_URLS.length === 0) return cb(null, true);    // dev fallback
    if (FRONTEND_URLS.includes(origin)) return cb(null, true);
    return cb(new Error('CORS: origin not allowed: ' + origin));
  },
  credentials: true,
};
app.use(cors(corsOptions));
app.use(express.json({ limit: '32kb' }));

/* Visitor tracking */
app.use((req, _res, next) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  onlineMap.set(ip, Date.now());
  allVisitors.add(ip);
  const now = Date.now();
  let online = 0;
  for (const t of onlineMap.values()) if (now - t < 5 * 60 * 1000) online++;
  if (online > peakOnline) peakOnline = online;
  next();
});

/* Rate limiter */
function rateLimit(endpoint, maxPerMin) {
  return (req, res, next) => {
    const ip  = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${ip}:${endpoint}`;
    const now = Date.now();
    let b = rateBuckets.get(key);
    if (!b || now > b.reset) { b = { count: 0, reset: now + 60_000 }; rateBuckets.set(key, b); }
    b.count++;
    if (b.count > maxPerMin) {
      return res.status(429).json({ error: 'Too many requests', retryAfter: Math.ceil((b.reset - now) / 1000) });
    }
    next();
  };
}

/* ─────────────── REST: health & stats ─────────────── */
app.get('/', (_req, res) => {
  res.json({ ok: true, name: 'VIDEoke YT backend', sessions: sessions.size, uptime: process.uptime() });
});

app.get('/health', (_req, res) => res.json({ ok: true, uptime: process.uptime() }));

app.get('/api/stats', (_req, res) => {
  const now = Date.now();
  let online = 0;
  for (const t of onlineMap.values()) if (now - t < 5 * 60 * 1000) online++;
  res.json({
    onlineVisitors: online,
    totalVisitors:  allVisitors.size,
    activeParties:  sessions.size,
    peakOnlineAllTime: peakOnline,
    uptime: process.uptime(),
  });
});

/* ─────────────── REST: sessions ─────────────── */
app.post('/api/session/create', rateLimit('session-create', 5), (_req, res) => {
  if (sessions.size >= MAX_PARTIES) return res.status(503).json({ error: 'Too many active parties' });
  const partyCode = uniquePartyCode();
  if (!partyCode) return res.status(503).json({ error: 'Could not generate party code' });
  const hostCode      = randHostCode();
  const adminPassword = randCode(8);
  const session = {
    hostCode, partyCode,
    adminPasswordEnc: encrypt(adminPassword),
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    queue: [], history: [], favorites: [],
    nowPlaying: null,
    nextSongId: 1,
  };
  sessions.set(hostCode, session);
  partyIndex.set(partyCode, hostCode);
  scheduleSave();
  res.json({ hostCode, partyCode, adminPassword });
});

app.get('/api/host/verify', rateLimit('host-verify', 30), (req, res) => {
  const hc = String(req.query.host || '');
  const session = sessions.get(hc);
  if (!session) return res.status(404).json({ valid: false });
  const adminPassword = decrypt(session.adminPasswordEnc);
  const token = randToken();
  adminTokens.set(token, { hostCode: hc, expiresAt: Date.now() + ADMIN_TOKEN_TTL });
  touchSession(session);
  res.json({ valid: true, partyCode: session.partyCode, token, adminPassword });
});

app.get('/api/verify-party', rateLimit('verify-party', 60), (req, res) => {
  const code = String(req.query.code || '').toUpperCase();
  const hc   = partyIndex.get(code);
  if (!hc) return res.json({ valid: false });
  touchSession(sessions.get(hc));
  res.json({ valid: true, partyCode: code });
});

app.get('/api/party', rateLimit('party', 60), (req, res) => {
  const code = String(req.query.party || '').toUpperCase();
  const hc   = partyIndex.get(code);
  if (!hc) return res.json({ active: false });
  const s = sessions.get(hc);
  touchSession(s);
  res.json({
    active: true,
    code,
    queueLength:  s.queue.length,
    nowPlaying:   s.nowPlaying ? { title: s.nowPlaying.title, singer: s.nowPlaying.singer } : null,
  });
});

app.get('/api/history', rateLimit('party', 60), (req, res) => {
  const hc = partyIndex.get(String(req.query.party || '').toUpperCase());
  if (!hc) return res.json({ history: [] });
  res.json({ history: sessions.get(hc).history.slice(0, 50) });
});

app.get('/api/favorites', rateLimit('party', 60), (req, res) => {
  const hc = partyIndex.get(String(req.query.party || '').toUpperCase());
  if (!hc) return res.json({ favorites: [] });
  res.json({ favorites: sessions.get(hc).favorites });
});

/* ─────────────── REST: admin ─────────────── */
function getSessionFromToken(req) {
  const token = req.headers['x-admin-token'] || req.body?.adminToken;
  if (!token) return null;
  const info = adminTokens.get(token);
  if (!info) return null;
  if (Date.now() > info.expiresAt) { adminTokens.delete(token); return null; }
  info.expiresAt = Date.now() + ADMIN_TOKEN_TTL; // refresh idle timer
  return sessions.get(info.hostCode) || null;
}

app.post('/api/admin/login', rateLimit('admin-login', 10), (req, res) => {
  const { hostCode, partyCode, password } = req.body || {};
  let session;
  if (hostCode) session = sessions.get(String(hostCode));
  else if (partyCode) {
    const hc = partyIndex.get(String(partyCode).toUpperCase());
    if (hc) session = sessions.get(hc);
  }
  if (!session) return res.status(404).json({ error: 'Party not found' });
  if (decrypt(session.adminPasswordEnc) !== password) return res.status(401).json({ error: 'Wrong password' });
  const token = randToken();
  adminTokens.set(token, { hostCode: session.hostCode, expiresAt: Date.now() + ADMIN_TOKEN_TTL });
  touchSession(session);
  res.json({ token });
});

app.post('/api/admin/ping', (req, res) => {
  const s = getSessionFromToken(req);
  if (!s) return res.status(401).json({ valid: false });
  res.json({ valid: true, expiresIn: ADMIN_TOKEN_TTL });
});

app.post('/api/admin/logout', (req, res) => {
  const token = req.headers['x-admin-token'] || req.body?.adminToken;
  if (token) adminTokens.delete(token);
  res.json({ ok: true });
});

app.post('/api/admin/stop', (req, res) => {
  const s = getSessionFromToken(req);
  if (!s) return res.status(401).json({ error: 'Unauthorized' });
  advance(s, true);
  res.json({ ok: true });
});

app.post('/api/admin/end-party', (req, res) => {
  const s = getSessionFromToken(req);
  if (!s) return res.status(401).json({ error: 'Unauthorized' });
  endParty(s);
  res.json({ ok: true });
});

app.post('/api/admin/kick-all', (req, res) => {
  const s = getSessionFromToken(req);
  if (!s) return res.status(401).json({ error: 'Unauthorized' });
  io.to('party:' + s.hostCode).emit('sessionEnded');
  res.json({ ok: true });
});

/* ─────────────── REST: content ─────────────── */
const PIPED_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.leptons.xyz',
  'https://piped-api.lunar.icu',
];

function extractVideoId(urlOrId) {
  if (!urlOrId) return '';
  const m = String(urlOrId).match(/(?:youtu\.be\/|[?&]v=|\/embed\/|\/watch\?v=)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : '';
}

const NON_KARAOKE = /\b(official\s+(music\s+)?video|vevo|live\s+(at|in|performance|concert)|concert|music\s+video|official\s+audio)\b/i;
const KARAOKE_HINT = /\b(karaoke|ktv|minus\s*one|instrumental|backing\s*track|sing\s*along|lyrics)\b/i;
const filterKaraoke = (items) => items.filter((x) => KARAOKE_HINT.test(x.title) && !NON_KARAOKE.test(x.title));

async function pipedSearch(instance, q, signal) {
  const res = await fetch(`${instance}/search?q=${encodeURIComponent(q)}&filter=videos`, { signal });
  if (!res.ok) throw new Error('piped ' + res.status);
  const data = await res.json();
  return (data.items || [])
    .map((x) => {
      const vid = extractVideoId(x.url || x.videoId || '');
      if (!vid) return null;
      return {
        videoId: vid,
        title: x.title || '',
        author: x.uploaderName || x.uploader || '',
        thumbnail: x.thumbnail || `https://i.ytimg.com/vi/${vid}/mqdefault.jpg`,
        duration: x.duration || 0,
      };
    })
    .filter(Boolean);
}

async function ytSearchFallback(q, signal) {
  if (!YOUTUBE_API_KEY) throw new Error('no YT key');
  const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&maxResults=25&key=${YOUTUBE_API_KEY}&q=${encodeURIComponent(q)}`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error('yt ' + res.status);
  const data = await res.json();
  return (data.items || []).map((x) => ({
    videoId: x.id.videoId,
    title: x.snippet.title,
    author: x.snippet.channelTitle,
    thumbnail: x.snippet.thumbnails?.medium?.url || `https://i.ytimg.com/vi/${x.id.videoId}/mqdefault.jpg`,
    duration: 0,
  }));
}

async function parallelSearch(q) {
  const signal = AbortSignal.timeout(5000);
  const attempts = PIPED_INSTANCES.map((inst) => pipedSearch(inst, q, signal));
  try { return await Promise.any(attempts); }
  catch { return ytSearchFallback(q, signal).catch(() => []); }
}

app.get('/api/search', rateLimit('search', 40), async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ results: [] });
  const raw = await parallelSearch(q);
  const wantKaraoke = String(req.query.filter || 'karaoke') !== 'none';
  res.json({ results: wantKaraoke ? filterKaraoke(raw) : raw });
});

const RECOMMEND_TTL = 15 * 60 * 1000;
let recommendCache = { ts: 0, data: [] };
const TRENDING = [
  'opm karaoke', 'pinoy karaoke hits', 'love songs karaoke', 'opm 80s karaoke',
  'opm 90s karaoke', 'taylor swift karaoke', 'ed sheeran karaoke', 'duet karaoke',
  'oldies karaoke', 'christmas karaoke',
];

app.get('/api/recommend', rateLimit('search', 40), async (_req, res) => {
  if (Date.now() - recommendCache.ts < RECOMMEND_TTL && recommendCache.data.length) {
    return res.json({ results: recommendCache.data });
  }
  const picks = [...TRENDING].sort(() => Math.random() - 0.5).slice(0, 3);
  const settled = await Promise.allSettled(picks.map((q) => parallelSearch(q)));
  const merged = [], seen = new Set();
  for (const r of settled) {
    if (r.status !== 'fulfilled') continue;
    for (const item of filterKaraoke(r.value)) {
      if (seen.has(item.videoId)) continue;
      seen.add(item.videoId); merged.push(item);
      if (merged.length >= 20) break;
    }
    if (merged.length >= 20) break;
  }
  if (merged.length) recommendCache = { ts: Date.now(), data: merged };
  res.json({ results: recommendCache.data });
});

app.get('/api/yt-info/:videoId', rateLimit('yt-info', 30), async (req, res) => {
  const vid = extractVideoId(req.params.videoId);
  if (!vid) return res.status(400).json({ error: 'Bad videoId' });
  try {
    const r = await fetch(
      `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${vid}&format=json`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (r.ok) {
      const d = await r.json();
      return res.json({ videoId: vid, title: d.title, author: d.author_name, thumbnail: d.thumbnail_url });
    }
  } catch {}
  res.status(404).json({ error: 'Not found' });
});

/* ─────────────── Socket.IO ─────────────── */
const httpServer = createServer(app);
const io = new SocketIOServer(httpServer, { cors: corsOptions });

function broadcastState(session) {
  const state = {
    partyCode: session.partyCode,
    queue: session.queue,
    nowPlaying: session.nowPlaying,
    history: session.history.slice(0, 20),
  };
  io.to('party:' + session.hostCode).emit('state', state);
}

function advance(session, markHistory = true) {
  const cur = session.nowPlaying;
  if (cur && markHistory) {
    session.history.unshift({ ...cur, playedAt: Date.now() });
    session.history = session.history.slice(0, 100);
  }
  session.nowPlaying = null;
  const next = session.queue.shift();
  if (next) {
    session.nowPlaying = next;
    io.to('host:' + session.hostCode).emit('command', { type: 'play', song: next });
  } else {
    io.to('host:' + session.hostCode).emit('command', { type: 'stop' });
  }
  touchSession(session);
  broadcastState(session);
}

function endParty(session) {
  io.to('party:' + session.hostCode).emit('partyChanged', { active: false });
  io.to('party:' + session.hostCode).emit('sessionEnded');
  sessions.delete(session.hostCode);
  partyIndex.delete(session.partyCode);
  for (const [tok, info] of adminTokens) if (info.hostCode === session.hostCode) adminTokens.delete(tok);
  scheduleSave();
}

function verifyAdminToken(token, hostCode) {
  if (!token) return false;
  const info = adminTokens.get(token);
  if (!info || info.hostCode !== hostCode) return false;
  if (Date.now() > info.expiresAt) { adminTokens.delete(token); return false; }
  info.expiresAt = Date.now() + ADMIN_TOKEN_TTL;
  return true;
}

io.on('connection', (socket) => {
  /* ── Host ── */
  socket.on('registerHost', ({ hostCode, partyCode }) => {
    let session = null;
    if (hostCode) session = sessions.get(String(hostCode));
    else if (partyCode) {
      const hc = partyIndex.get(String(partyCode).toUpperCase());
      if (hc) session = sessions.get(hc);
    }
    if (!session) return socket.emit('hostRejected');
    socket.data.role = 'host';
    socket.data.hostCode = session.hostCode;
    socket.join('party:' + session.hostCode);
    socket.join('host:' + session.hostCode);
    touchSession(session);
    socket.emit('state', {
      partyCode: session.partyCode,
      queue: session.queue,
      nowPlaying: session.nowPlaying,
      history: session.history.slice(0, 20),
    });
  });

  /* ── Guest ── */
  socket.on('registerGuest', ({ partyCode }) => {
    const hc = partyIndex.get(String(partyCode || '').toUpperCase());
    if (!hc) return socket.emit('guestRejected');
    socket.data.role = 'guest';
    socket.data.hostCode = hc;
    socket.data.partyCode = String(partyCode).toUpperCase();
    socket.join('party:' + hc);
    touchSession(sessions.get(hc));
    const s = sessions.get(hc);
    socket.emit('state', { partyCode: s.partyCode, queue: s.queue, nowPlaying: s.nowPlaying });
  });

  /* ── Guest actions ── */
  socket.on('addSong', ({ videoId, title, singer, duetPart }) => {
    if (socket.data.role !== 'guest' && socket.data.role !== 'host') return;
    const session = sessions.get(socket.data.hostCode);
    if (!session) return;
    const vid = extractVideoId(videoId) || videoId;
    if (!vid) return;
    const song = {
      id: session.nextSongId++,
      videoId: vid,
      title: String(title || 'Unknown Song').slice(0, 200),
      singer: String(singer || 'Guest').slice(0, 60),
      duetPart: duetPart === 'boy' || duetPart === 'girl' ? duetPart : null,
      addedAt: Date.now(),
    };
    session.queue.push(song);
    touchSession(session);
    if (!session.nowPlaying) advance(session, false);
    else broadcastState(session);
  });

  socket.on('removeSong', ({ songId, adminToken }) => {
    const session = sessions.get(socket.data.hostCode);
    if (!session) return;
    if (!verifyAdminToken(adminToken, session.hostCode)) return;
    session.queue = session.queue.filter((q) => q.id !== Number(songId));
    touchSession(session); broadcastState(session);
  });

  socket.on('moveSong', ({ songId, direction, adminToken }) => {
    const session = sessions.get(socket.data.hostCode);
    if (!session) return;
    if (!verifyAdminToken(adminToken, session.hostCode)) return;
    const idx = session.queue.findIndex((q) => q.id === Number(songId));
    if (idx < 0) return;
    const [item] = session.queue.splice(idx, 1);
    const newIdx = direction === 'up' ? Math.max(0, idx - 1) : Math.min(session.queue.length, idx + 1);
    session.queue.splice(newIdx, 0, item);
    touchSession(session); broadcastState(session);
  });

  socket.on('toggleFavorite', ({ videoId, title, singer }) => {
    const session = sessions.get(socket.data.hostCode);
    if (!session) return;
    const vid = extractVideoId(videoId) || videoId;
    const existing = session.favorites.findIndex((f) => f.videoId === vid);
    if (existing >= 0) session.favorites.splice(existing, 1);
    else session.favorites.unshift({ videoId: vid, title, singer, addedAt: Date.now() });
    session.favorites = session.favorites.slice(0, 100);
    touchSession(session);
    socket.emit('state', { partyCode: session.partyCode, queue: session.queue, nowPlaying: session.nowPlaying });
  });

  /* ── Host actions ── */
  socket.on('songEnded', () => {
    const session = sessions.get(socket.data.hostCode);
    if (session) advance(session, true);
  });

  socket.on('videoFailed', ({ videoId }) => {
    const session = sessions.get(socket.data.hostCode);
    if (!session) return;
    if (session.nowPlaying && session.nowPlaying.videoId === videoId) advance(session, false);
  });

  socket.on('skip', ({ adminToken }) => {
    const session = sessions.get(socket.data.hostCode);
    if (!session) return;
    if (!verifyAdminToken(adminToken, session.hostCode)) return;
    advance(session, true);
  });

  socket.on('pause', ({ adminToken }) => {
    const session = sessions.get(socket.data.hostCode);
    if (!session || !verifyAdminToken(adminToken, session.hostCode)) return;
    io.to('host:' + session.hostCode).emit('command', { type: 'pause' });
  });

  socket.on('resume', ({ adminToken }) => {
    const session = sessions.get(socket.data.hostCode);
    if (!session || !verifyAdminToken(adminToken, session.hostCode)) return;
    io.to('host:' + session.hostCode).emit('command', { type: 'resume' });
  });

  socket.on('stop', ({ adminToken }) => {
    const session = sessions.get(socket.data.hostCode);
    if (!session || !verifyAdminToken(adminToken, session.hostCode)) return;
    advance(session, true);
  });

  socket.on('volume', ({ value, adminToken }) => {
    const session = sessions.get(socket.data.hostCode);
    if (!session || !verifyAdminToken(adminToken, session.hostCode)) return;
    io.to('host:' + session.hostCode).emit('command', { type: 'volume', value });
  });

  socket.on('disconnect', () => { /* rooms auto-clean */ });
});

/* ─────────────── Periodic cleanup ─────────────── */
setInterval(() => {
  const now = Date.now();
  for (const [hc, s] of sessions) {
    if (now - s.lastActivityAt > SESSION_TTL_MS) {
      io.to('party:' + hc).emit('sessionEnded');
      io.to('party:' + hc).emit('partyChanged', { active: false });
      sessions.delete(hc);
      partyIndex.delete(s.partyCode);
    }
  }
  for (const [tok, info] of adminTokens) if (now > info.expiresAt) adminTokens.delete(tok);
  for (const [key, b] of rateBuckets) if (now > b.reset) rateBuckets.delete(key);
  if (sessions.size) scheduleSave();
}, 60_000);

/* ─────────────── Start ─────────────── */
httpServer.listen(PORT, HOST, () => {
  console.log(`🎤 Videoke backend listening on ${HOST}:${PORT}`);
  console.log(`   CORS origins: ${FRONTEND_URLS.length ? FRONTEND_URLS.join(', ') : '(open — dev mode)'}`);
  console.log(`   DATA_DIR:     ${DATA_DIR}`);
  console.log(`   YT API key:   ${YOUTUBE_API_KEY ? 'set' : 'not set (Piped only)'}`);
});