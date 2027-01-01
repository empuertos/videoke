import express from 'express';
import { createServer } from 'node:http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

const SESSION_TTL_MS = 48 * 60 * 60 * 1000;
const ADMIN_TOKEN_TTL = 24 * 60 * 60 * 1000;
const MAX_PARTIES = 300;
const ONLINE_WINDOW_MS = 5 * 60 * 1000;

fs.mkdirSync(DATA_DIR, { recursive: true });
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const SECRET_FILE = path.join(DATA_DIR, '.secret');

// --- Security ---
function loadSecret() {
  if (process.env.ADMIN_SECRET) return process.env.ADMIN_SECRET;
  try {
    if (fs.existsSync(SECRET_FILE)) {
      const s = fs.readFileSync(SECRET_FILE, 'utf8').trim();
      if (s) return s;
    }
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(SECRET_FILE, generated, { mode: 0o600 });
    return generated;
  } catch {
    return 'default_secret_videoke_123';
  }
}

const AES_KEY = crypto.createHash('sha256').update(loadSecret()).digest();

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', AES_KEY, iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}

function decrypt(payload) {
  const buf = Buffer.from(payload, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const d = crypto.createDecipheriv('aes-256-gcm', AES_KEY, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

// --- State ---
const sessions = new Map();
const partyIndex = new Map();
const adminTokens = new Map();
const rateBuckets = new Map();
const onlineMap = new Map();
const allVisitors = new Set();
let peakOnline = 0;

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const randCode = (n) => {
  let s = '';
  const b = crypto.randomBytes(n);
  for (let i = 0; i < n; i++) s += ALPHABET[b[i] % ALPHABET.length];
  return s;
};
const randHostCode = () => crypto.randomBytes(9).toString('hex');
const randToken = () => crypto.randomBytes(24).toString('hex');

function uniquePartyCode() {
  for (let i = 0; i < 50; i++) {
    const c = randCode(6);
    if (!partyIndex.has(c)) return c;
  }
  return null;
}

// --- Persistence ---
let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const data = Array.from(sessions.values());
      fs.writeFileSync(SESSIONS_FILE, JSON.stringify(data), 'utf8');
    } catch (err) {
      console.error('Failed to save sessions:', err.message);
    }
  }, 1000);
}

function loadSessions() {
  try {
    if (!fs.existsSync(SESSIONS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    if (!Array.isArray(raw)) return;
    const now = Date.now();
    for (const s of raw) {
      if (!s?.hostCode || !s?.partyCode) continue;
      if (now - (s.lastActivityAt || 0) > SESSION_TTL_MS) continue;
      s.queue = Array.isArray(s.queue) ? s.queue : [];
      s.history = Array.isArray(s.history) ? s.history : [];
      s.favorites = Array.isArray(s.favorites) ? s.favorites : [];
      s.failedVideos = Array.isArray(s.failedVideos) ? s.failedVideos : [];
      s.bannerText = typeof s.bannerText === 'string' ? s.bannerText.slice(0, 80) : '';
      s.queueLocked = Boolean(s.queueLocked);
      sessions.set(s.hostCode, s);
      partyIndex.set(s.partyCode, s.hostCode);
    }
  } catch (err) {
    console.error('Failed to load sessions:', err.message);
  }
}

loadSessions();

function cleanup() {
  const now = Date.now();
  let removed = false;
  for (const [hc, s] of sessions.entries()) {
    if (now - (s.lastActivityAt || 0) > SESSION_TTL_MS) {
      partyIndex.delete(s.partyCode);
      sessions.delete(hc);
      removed = true;
    }
  }
  for (const [tok, info] of adminTokens.entries()) {
    if (now > info.expiresAt || !sessions.has(info.hostCode)) {
      adminTokens.delete(tok);
    }
  }
  for (const [key, bucket] of rateBuckets.entries()) {
    if (now > bucket.reset) rateBuckets.delete(key);
  }
  for (const [ip, ts] of onlineMap.entries()) {
    if (now - ts > ONLINE_WINDOW_MS) onlineMap.delete(ip);
  }
  if (removed) scheduleSave();
}
setInterval(cleanup, 60 * 60 * 1000).unref();

// --- Express Setup ---
const app = express();
const allowedOrigins = process.env.FRONTEND_URL
  ? process.env.FRONTEND_URL.split(',').map((o) => o.trim()).filter(Boolean)
  : null;

const corsOptions = {
  origin: allowedOrigins && allowedOrigins.length > 0 ? allowedOrigins : true,
  credentials: true,
};

app.use(cors(corsOptions));
app.use(express.json({ limit: '32kb' }));

// Visitor tracking
app.use((req, _res, next) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  onlineMap.set(ip, now);
  allVisitors.add(ip);
  let online = 0;
  for (const t of onlineMap.values()) {
    if (now - t < ONLINE_WINDOW_MS) online++;
  }
  if (online > peakOnline) peakOnline = online;
  next();
});

// Rate Limiter
function rateLimit(endpoint, maxPerMin) {
  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = ip + ':' + endpoint;
    const now = Date.now();
    let b = rateBuckets.get(key);
    if (!b || now > b.reset) {
      b = { count: 0, reset: now + 60_000 };
      rateBuckets.set(key, b);
    }
    b.count++;
    if (b.count > maxPerMin) return res.status(429).json({ error: 'Too many requests' });
    next();
  };
}

// Helpers
function getSessionByParty(code) {
  if (!code) return null;
  const hc = partyIndex.get(String(code).trim().toUpperCase());
  if (!hc) return null;
  return sessions.get(hc) || null;
}

function getSessionBySocket(socket, fallbackPartyCode) {
  if (socket.data.hostCode) {
    const s = sessions.get(socket.data.hostCode);
    if (s) return s;
  }
  if (fallbackPartyCode) {
    const s = getSessionByParty(fallbackPartyCode);
    if (s) {
      socket.data.hostCode = s.hostCode;
      socket.join('party:' + s.hostCode);
      return s;
    }
  }
  return null;
}

function verifyAdminToken(token, hostCode) {
  if (!token) return false;
  const info = adminTokens.get(token);
  if (!info) return false;
  if (hostCode && info.hostCode !== hostCode) return false;
  if (Date.now() > info.expiresAt) {
    adminTokens.delete(token);
    return false;
  }
  info.expiresAt = Date.now() + ADMIN_TOKEN_TTL;
  return true;
}

function requireAdmin(req, res, next) {
  const token = req.headers['x-admin-token'];
  if (!token) return res.status(401).json({ error: 'Missing admin token' });
  const info = adminTokens.get(token);
  if (!info || Date.now() > info.expiresAt) {
    if (token) adminTokens.delete(token);
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  const session = sessions.get(info.hostCode);
  if (!session) {
    adminTokens.delete(token);
    return res.status(401).json({ error: 'Party not found' });
  }
  info.expiresAt = Date.now() + ADMIN_TOKEN_TTL;
  req.adminToken = token;
  req.adminSession = session;
  next();
}

function computeStats(session) {
  const uniqueSingers = new Set(
    session.queue.map((q) => String(q.singer || '').replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase()).filter(Boolean)
  );
  const mins = session.queue.length * 3;
  return {
    singerCount: uniqueSingers.size,
    queueLength: session.queue.length,
    totalWaitText: mins >= 60 ? Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm' : mins + ' min',
  };
}

function publicSong(song) {
  if (!song) return song;
  const { ownerToken, ...rest } = song;
  return rest;
}

function computeLeaderboard(session) {
  const counts = new Map();
  for (const h of session.history || []) {
    const raw = String(h.singer || 'Guest').replace(/\s*\([^)]*\)\s*$/, '').trim();
    const key = raw.toLowerCase();
    if (!key) continue;
    const prev = counts.get(key);
    if (prev) prev.count += 1;
    else counts.set(key, { singer: raw, count: 1 });
  }
  return Array.from(counts.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);
}

function buildStatePayload(session) {
  return {
    partyCode: session.partyCode,
    partyActive: session.partyActive !== false,
    bannerText: session.bannerText || '',
    queueLocked: Boolean(session.queueLocked),
    queue: session.queue.map(publicSong),
    nowPlaying: publicSong(session.nowPlaying),
    history: session.history.slice(0, 20).map(publicSong),
    favorites: session.favorites,
    stats: computeStats(session),
    leaderboard: computeLeaderboard(session),
  };
}

// --- API ROUTES ---
app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'videoke-backend', activeParties: sessions.size, uptime: process.uptime() });
});

app.get('/health', (_req, res) => res.json({ ok: true, uptime: process.uptime() }));

app.get('/api/stats', (_req, res) => {
  const now = Date.now();
  let online = 0;
  for (const t of onlineMap.values()) {
    if (now - t < ONLINE_WINDOW_MS) online++;
  }
  res.json({
    onlineVisitors: online,
    totalVisitors: allVisitors.size,
    activeParties: sessions.size,
    peakOnlineAllTime: peakOnline,
    uptime: process.uptime(),
  });
});

app.post('/api/session/create', rateLimit('create', 5), (_req, res) => {
  if (sessions.size >= MAX_PARTIES) {
    cleanup();
    if (sessions.size >= MAX_PARTIES) {
      return res.status(503).json({ error: 'Server party limit reached. Please try again later.' });
    }
  }
  const partyCode = uniquePartyCode();
  if (!partyCode) return res.status(503).json({ error: 'Could not allocate party code.' });

  const hostCode = randHostCode();
  const adminPassword = randCode(8);

  const session = {
    hostCode,
    partyCode,
    partyActive: true,
    adminPasswordEnc: encrypt(adminPassword),
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    queue: [],
    history: [],
    favorites: [],
    failedVideos: [],
    nowPlaying: null,
    nextSongId: 1,
  };

  sessions.set(hostCode, session);
  partyIndex.set(partyCode, hostCode);
  scheduleSave();
  res.json({ hostCode, partyCode, adminPassword });
});

app.get('/api/host/verify', rateLimit('verify', 30), (req, res) => {
  const hc = String(req.query.host || '').trim();
  const session = sessions.get(hc);
  if (!session) return res.status(404).json({ valid: false });

  let adminPassword;
  try {
    adminPassword = decrypt(session.adminPasswordEnc);
  } catch {
    return res.status(500).json({ valid: false, error: 'Failed to decrypt session credentials' });
  }

  const token = randToken();
  adminTokens.set(token, { hostCode: hc, expiresAt: Date.now() + ADMIN_TOKEN_TTL });
  session.lastActivityAt = Date.now();
  res.json({ valid: true, partyCode: session.partyCode, token, adminPassword });
});

app.get('/api/verify-party', rateLimit('verify', 60), (req, res) => {
  const session = getSessionByParty(req.query.code);
  if (!session || session.partyActive === false) return res.json({ valid: false });
  session.lastActivityAt = Date.now();
  res.json({ valid: true, partyCode: session.partyCode });
});

app.get('/api/party', rateLimit('verify', 60), (req, res) => {
  const session = getSessionByParty(req.query.party);
  if (!session) return res.status(404).json({ error: 'Party not found' });
  res.json(buildStatePayload(session));
});

app.get('/api/favorites', rateLimit('verify', 60), (req, res) => {
  const session = getSessionByParty(req.query.party);
  if (!session) return res.json([]);
  res.json(session.favorites);
});

app.get('/api/history', rateLimit('verify', 60), (req, res) => {
  const session = getSessionByParty(req.query.party);
  if (!session) return res.json([]);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
  res.json(session.history.slice(0, limit));
});

app.get('/api/yt-info/:videoId', rateLimit('yt-info', 30), async (req, res) => {
  const videoId = String(req.params.videoId || '').trim();
  if (!/^[\w-]{11}$/.test(videoId)) return res.status(400).json({ error: 'Invalid video ID' });
  try {
    const r = await fetch(
      'https://www.youtube.com/oembed?url=https://youtu.be/' + encodeURIComponent(videoId) + '&format=json',
      { signal: AbortSignal.timeout(8000) }
    );
    if (!r.ok) return res.status(404).json({ error: 'Video info not found' });
    const data = await r.json();
    res.json({ title: (data.title || '').trim(), author: (data.author_name || '').trim() });
  } catch {
    res.status(502).json({ error: 'Failed to fetch YouTube info' });
  }
});

// --- Admin REST Endpoints ---
app.post('/api/admin/login', rateLimit('login', 10), (req, res) => {
  const { partyCode, party, code, password } = req.body || {};
  const session = getSessionByParty(partyCode || party || code);
  if (!session) return res.status(404).json({ error: 'Party not found' });

  let expected;
  try {
    expected = decrypt(session.adminPasswordEnc);
  } catch {
    return res.status(500).json({ error: 'Session credential error' });
  }

  if (expected !== String(password || '').trim()) {
    return res.status(401).json({ error: 'Wrong password' });
  }

  const token = randToken();
  adminTokens.set(token, { hostCode: session.hostCode, expiresAt: Date.now() + ADMIN_TOKEN_TTL });
  session.lastActivityAt = Date.now();
  res.json({ token, partyCode: session.partyCode });
});

app.post('/api/admin/ping', (req, res) => {
  const token = req.headers['x-admin-token'];
  const info = adminTokens.get(token);
  if (!info || Date.now() > info.expiresAt || !sessions.has(info.hostCode)) {
    if (token) adminTokens.delete(token);
    return res.status(401).json({ valid: false });
  }
  info.expiresAt = Date.now() + ADMIN_TOKEN_TTL;
  res.json({ valid: true });
});

app.post('/api/admin/logout', (req, res) => {
  const token = req.headers['x-admin-token'];
  if (token) adminTokens.delete(token);
  res.json({ ok: true });
});

app.post('/api/admin/stop', requireAdmin, (req, res) => {
  const session = req.adminSession;
  session.nowPlaying = null;
  session.lastActivityAt = Date.now();
  io.to('host:' + session.hostCode).emit('command', { type: 'stop' });
  broadcastState(session);
  scheduleSave();
  res.json({ ok: true });
});

app.post('/api/admin/end-party', requireAdmin, (req, res) => {
  const session = req.adminSession;
  session.partyActive = false;
  session.nowPlaying = null;
  session.queue = [];
  io.to('host:' + session.hostCode).emit('command', { type: 'stop' });
  io.to('party:' + session.hostCode).emit('partyChanged', { active: false });
  broadcastState(session);
  partyIndex.delete(session.partyCode);
  sessions.delete(session.hostCode);
  for (const [tok, info] of adminTokens.entries()) {
    if (info.hostCode === session.hostCode) adminTokens.delete(tok);
  }
  scheduleSave();
  res.json({ ok: true });
});

app.post('/api/admin/kick-all', requireAdmin, async (req, res) => {
  const session = req.adminSession;
  const room = io.sockets.adapter.rooms.get('party:' + session.hostCode);
  if (room) {
    for (const sid of room) {
      const s = io.sockets.sockets.get(sid);
      if (s && s.data.role === 'guest') {
        s.emit('kicked', 'Removed by the host.');
        s.leave('party:' + session.hostCode);
        s.data.hostCode = null;
      }
    }
  }
  res.json({ ok: true });
});

app.post('/api/admin/clear-history', requireAdmin, (req, res) => {
  const session = req.adminSession;
  session.history = [];
  session.lastActivityAt = Date.now();
  io.to('party:' + session.hostCode).emit('historyCleared');
  broadcastState(session);
  scheduleSave();
  res.json({ ok: true });
});

app.post('/api/admin/clear-failed', requireAdmin, (req, res) => {
  const session = req.adminSession;
  session.failedVideos = [];
  session.lastActivityAt = Date.now();
  scheduleSave();
  res.json({ ok: true });
});

app.post('/api/admin/banner', requireAdmin, (req, res) => {
  const session = req.adminSession;
  const text = String(req.body?.text || '').trim().slice(0, 80);
  session.bannerText = text;
  session.lastActivityAt = Date.now();
  broadcastState(session);
  scheduleSave();
  res.json({ ok: true, bannerText: text });
});

// --- UPGRADED SEARCH API (Multi-Instance Parallel Fallback) ---
const PIPED_INSTANCES = [
  'https://pipedapi.adminforge.de',
  'https://pipedapi.drgns.space',
  'https://api.piped.private.coffee',
  'https://pipedapi.reallyaweso.me',
  'https://pipedapi.leptons.xyz',
];

const DUET_RE = /\b(duet|boy\s*\/?\s*girl|male\s*\/?\s*female|with\s+vocal\s+guide)\b/i;
const NON_KARAOKE_RE = /(#shorts|\bshorts\b|\bofficial\s+(music\s+)?video\b|\bofficial\s+mv\b|\bvevo\b|\blive\s+(at|in|performance|concert)\b|\bconcert\b|\bmusic\s+video\b|\bofficial\s+audio\b|\bteaser\b|\btrailer\b|\breaction\b|\bpodcast\b|\btiktok\s+compilation\b)/i;
const KARAOKE_STRONG_RE = /\b(karaoke|ktv|minus\s*one|videoke)\b/i;
const KARAOKE_MED_RE = /\b(instrumental|backing\s*track|sing\s*along|no\s*vocals|vocal\s*removed)\b/i;
const KARAOKE_HINT_RE = /\b(karaoke|ktv|minus\s*one|videoke|instrumental|backing\s*track|sing\s*along|no\s*vocals|vocal\s*removed|lyrics)\b/i;

function extractVideoId(urlOrId) {
  if (!urlOrId) return '';
  if (/^[A-Za-z0-9_-]{11}$/.test(String(urlOrId))) return String(urlOrId);
  const m = String(urlOrId).match(/(?:youtu\.be\/|[?&]v=|\/embed\/|\/watch\?v=|\/shorts\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : '';
}

async function pipedSearch(instance, q, signal) {
  const res = await fetch(instance + '/search?q=' + encodeURIComponent(q) + '&filter=videos', { signal });
  if (!res.ok) throw new Error('piped ' + res.status);
  const data = await res.json();
  return (data.items || [])
    .map((x) => {
      if (x.isShort === true || /\/shorts\//i.test(x.url || '')) return null;
      const vid = extractVideoId(x.url || x.videoId || '');
      if (!vid) return null;
      const title = x.title || '';
      return {
        videoId: vid,
        title,
        author: x.uploaderName || x.uploader || '',
        thumbnail: x.thumbnail || 'https://i.ytimg.com/vi/' + vid + '/mqdefault.jpg',
        isDuet: DUET_RE.test(title),
      };
    })
    .filter(Boolean);
}

async function youtubeFallbackSearch(q, signal) {
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) return [];
  const url = 'https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=15&q=' + encodeURIComponent(q) + '&key=' + encodeURIComponent(apiKey);
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error('youtube ' + res.status);
  const data = await res.json();
  return (data.items || [])
    .map((it) => {
      const vid = it?.id?.videoId;
      if (!vid) return null;
      const title = it?.snippet?.title || '';
      return {
        videoId: vid,
        title,
        author: it?.snippet?.channelTitle || '',
        thumbnail: it?.snippet?.thumbnails?.medium?.url || 'https://i.ytimg.com/vi/' + vid + '/mqdefault.jpg',
        isDuet: DUET_RE.test(title),
      };
    })
    .filter(Boolean);
}

async function parallelSearch(q) {
  const signal = AbortSignal.timeout(8000);
  const attempts = PIPED_INSTANCES.map((inst) => pipedSearch(inst, q, signal));
  try {
    return await Promise.any(attempts);
  } catch {
    try {
      return await youtubeFallbackSearch(q, AbortSignal.timeout(8000));
    } catch {
      return [];
    }
  }
}

function scoreKaraokeResult(item, filter) {
  const t = item.title || '';
  let score = 0;
  if (KARAOKE_STRONG_RE.test(t)) score += 5;
  if (KARAOKE_MED_RE.test(t)) score += 3;
  if (/\blyrics\b/i.test(t)) score += 1;
  if (NON_KARAOKE_RE.test(t)) score -= 10;
  if (filter === 'duet' && item.isDuet) score += 4;
  return score;
}

app.get('/api/search', rateLimit('search', 40), async (req, res) => {
  const q = String(req.query.q || '').trim();
  const filter = String(req.query.filter || 'karaoke').toLowerCase();
  if (!q) return res.json({ results: [] });

  const searchQuery = filter === 'duet' && !/duet/i.test(q)
    ? q + ' duet karaoke'
    : (!KARAOKE_STRONG_RE.test(q) && !/\binstrumental\b/i.test(q) ? q + ' karaoke' : q);
  const results = await parallelSearch(searchQuery);

  const ranked = results
    .map((item, idx) => ({ item, idx, score: scoreKaraokeResult(item, filter) }))
    .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
    .map((entry) => entry.item);

  const clean = ranked.filter((x) => !NON_KARAOKE_RE.test(x.title));
  const karaokeOnly = clean.filter((x) => KARAOKE_HINT_RE.test(x.title));
  let finalList = karaokeOnly.length > 0 ? karaokeOnly : (clean.length > 0 ? clean : ranked);

  if (filter === 'duet') {
    const duets = finalList.filter((x) => x.isDuet);
    finalList = duets.length > 0 ? duets : ranked.filter((x) => x.isDuet && !NON_KARAOKE_RE.test(x.title));
    if (finalList.length === 0) finalList = karaokeOnly.length > 0 ? karaokeOnly : ranked;
  }

  res.json({ results: finalList });
});

app.get('/api/recommend', rateLimit('search', 40), async (_req, res) => {
  try {
    const results = await parallelSearch('opm karaoke');
    res.json({ results: results.slice(0, 10) });
  } catch {
    res.json({ results: [] });
  }
});

// --- SOCKET.IO SETUP ---
const httpServer = createServer(app);
const io = new SocketIOServer(httpServer, { cors: corsOptions });

function broadcastState(session) {
  io.to('party:' + session.hostCode).emit('state', buildStatePayload(session));
}

function advance(session, markHistory = true) {
  if (session.nowPlaying && markHistory) {
    session.history.unshift({ ...session.nowPlaying, playedAt: Date.now() });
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
  session.lastActivityAt = Date.now();
  broadcastState(session);
  scheduleSave();
}

io.on('connection', (socket) => {
  socket.on('registerHost', ({ hostCode, partyCode } = {}) => {
    let session = null;
    if (hostCode) session = sessions.get(String(hostCode));
    else if (partyCode) session = getSessionByParty(partyCode);
    if (!session) return socket.emit('hostRejected');

    socket.data.role = 'host';
    socket.data.hostCode = session.hostCode;
    socket.join('party:' + session.hostCode);
    socket.join('host:' + session.hostCode);
    socket.emit('state', buildStatePayload(session));
  });

  function handleGuestJoin(payload = {}, eventName = 'partyJoined') {
    const rawCode = payload.code || payload.partyCode || payload.party;
    const session = getSessionByParty(rawCode);
    if (!session || session.partyActive === false) {
      if (eventName === 'partyJoined') {
        socket.emit('partyJoined', { ok: false, reason: session ? 'no_party' : 'invalid' });
      } else {
        socket.emit('guestRejected');
      }
      return;
    }

    socket.data.role = 'guest';
    socket.data.hostCode = session.hostCode;
    socket.join('party:' + session.hostCode);
    session.lastActivityAt = Date.now();
    if (eventName === 'partyJoined') {
      socket.emit('partyJoined', { ok: true, partyCode: session.partyCode });
    }
    socket.emit('state', buildStatePayload(session));
  }

  // Support both joinParty (remote.html) and registerGuest (legacy)
  socket.on('joinParty', (payload) => handleGuestJoin(payload, 'partyJoined'));
  socket.on('registerGuest', (payload) => handleGuestJoin(payload, 'guestRejected'));

  socket.on('leaveParty', () => {
    if (socket.data.hostCode) {
      socket.leave('party:' + socket.data.hostCode);
      socket.leave('host:' + socket.data.hostCode);
      socket.data.hostCode = null;
    }
  });

  socket.on('addSong', ({ videoId, title, singer, duetPart, party, ownerToken } = {}) => {
    const session = getSessionBySocket(socket, party);
    if (!session || session.partyActive === false) {
      return socket.emit('error', 'Join a valid party first.');
    }
    if (session.queueLocked) {
      return socket.emit('error', 'Queue is paused by the host right now.');
    }
    const cleanVid = extractVideoId(videoId);
    if (!cleanVid) return socket.emit('error', 'Invalid YouTube video ID.');
    const cleanOwner = typeof ownerToken === 'string' ? ownerToken.trim().slice(0, 80) : '';

    const song = {
      id: session.nextSongId++,
      videoId: cleanVid,
      title: String(title || 'YouTube Video (' + cleanVid + ')').slice(0, 200),
      singer: String(singer || 'Guest').slice(0, 60),
      duetPart: duetPart || null,
      ownerToken: cleanOwner || null,
      addedAt: Date.now(),
    };
    session.queue.push(song);
    session.lastActivityAt = Date.now();
    socket.emit('mySongAdded', { id: song.id, partyCode: session.partyCode });
    if (!session.nowPlaying) advance(session, false);
    else {
      broadcastState(session);
      scheduleSave();
    }
  });

  socket.on('songEnded', ({ partyCode, party } = {}) => {
    const session = getSessionBySocket(socket, partyCode || party);
    if (session) advance(session, true);
  });

  socket.on('videoFailed', ({ videoId, partyCode, party } = {}) => {
    const session = getSessionBySocket(socket, partyCode || party);
    if (session && session.nowPlaying?.videoId === videoId) {
      if (videoId && !session.failedVideos.includes(videoId)) {
        session.failedVideos.push(videoId);
      }
      advance(session, false);
    }
  });

  function requireSocketAdmin(adminToken, party, action) {
    const session = getSessionBySocket(socket, party);
    if (!session) {
      socket.emit('error', 'Party not found or expired.');
      return null;
    }
    if (!verifyAdminToken(adminToken, session.hostCode)) {
      socket.emit('adminRejected', { action });
      socket.emit('error', 'Admin session expired. Please unlock again.');
      return null;
    }
    return session;
  }

  socket.on('skip', ({ adminToken, party } = {}) => {
    const session = requireSocketAdmin(adminToken, party, 'skip');
    if (session) advance(session, true);
  });

  socket.on('pause', ({ adminToken, party } = {}) => {
    const session = requireSocketAdmin(adminToken, party, 'pause');
    if (session) {
      io.to('host:' + session.hostCode).emit('command', { type: 'pause' });
    }
  });

  socket.on('resume', ({ adminToken, party } = {}) => {
    const session = requireSocketAdmin(adminToken, party, 'resume');
    if (session) {
      io.to('host:' + session.hostCode).emit('command', { type: 'resume' });
    }
  });

  socket.on('stop', ({ adminToken, party } = {}) => {
    const session = requireSocketAdmin(adminToken, party, 'stop');
    if (session) {
      session.nowPlaying = null;
      session.lastActivityAt = Date.now();
      io.to('host:' + session.hostCode).emit('command', { type: 'stop' });
      broadcastState(session);
      scheduleSave();
    }
  });

  socket.on('volume', ({ value, adminToken, party } = {}) => {
    const session = requireSocketAdmin(adminToken, party, 'volume');
    if (session) {
      const vol = Math.min(Math.max(Number(value) || 0, 0), 100);
      io.to('host:' + session.hostCode).emit('command', { type: 'volume', value: vol });
    }
  });

  socket.on('setBanner', ({ text, adminToken, party } = {}) => {
    const session = requireSocketAdmin(adminToken, party, 'setBanner');
    if (session) {
      session.bannerText = String(text || '').trim().slice(0, 80);
      session.lastActivityAt = Date.now();
      broadcastState(session);
      scheduleSave();
    }
  });

  socket.on('setQueueLocked', ({ locked, adminToken, party } = {}) => {
    const session = requireSocketAdmin(adminToken, party, 'setQueueLocked');
    if (session) {
      session.queueLocked = Boolean(locked);
      session.lastActivityAt = Date.now();
      broadcastState(session);
      scheduleSave();
    }
  });

  socket.on('removeSong', ({ songId, id, adminToken, ownerToken, party } = {}) => {
    const targetId = songId ?? id;
    const session = getSessionBySocket(socket, party);
    if (!session) {
      socket.emit('error', 'Party not found or expired.');
      return;
    }
    const isAdmin = verifyAdminToken(adminToken, session.hostCode);
    if (!isAdmin) {
      const target = session.queue.find((q) => q.id === targetId);
      const cleanOwner = typeof ownerToken === 'string' ? ownerToken.trim().slice(0, 80) : '';
      const isOwner = Boolean(target && target.ownerToken && cleanOwner && target.ownerToken === cleanOwner);
      if (!isOwner) {
        socket.emit('adminRejected', { action: 'removeSong' });
        socket.emit('error', 'Only the song owner or admin can remove this song.');
        return;
      }
    }
    session.queue = session.queue.filter((q) => q.id !== targetId);
    session.lastActivityAt = Date.now();
    broadcastState(session);
    scheduleSave();
  });

  socket.on('moveSong', ({ songId, id, direction, adminToken, party } = {}) => {
    const targetId = songId ?? id;
    const session = requireSocketAdmin(adminToken, party, 'moveSong');
    if (session) {
      const idx = session.queue.findIndex((q) => q.id === targetId);
      if (idx > -1) {
        const [item] = session.queue.splice(idx, 1);
        const newIdx = direction === 'top' ? 0 : (direction === 'up' ? Math.max(0, idx - 1) : Math.min(session.queue.length, idx + 1));
        session.queue.splice(newIdx, 0, item);
        session.lastActivityAt = Date.now();
        broadcastState(session);
        scheduleSave();
      }
    }
  });

  socket.on('toggleFavorite', ({ videoId, title, singer, party } = {}) => {
    const session = getSessionBySocket(socket, party);
    if (!session || !videoId) return;
    const idx = session.favorites.findIndex((f) => f.videoId === videoId);
    if (idx >= 0) session.favorites.splice(idx, 1);
    else session.favorites.unshift({ videoId, title, singer, addedAt: Date.now() });
    session.favorites = session.favorites.slice(0, 100);
    session.lastActivityAt = Date.now();
    broadcastState(session);
    scheduleSave();
  });
});

httpServer.listen(PORT, HOST, () => {
  console.log('Videoke backend listening on ' + HOST + ':' + PORT);
});