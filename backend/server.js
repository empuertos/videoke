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

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const ADMIN_TOKEN_TTL = 10 * 60 * 1000;
const MAX_PARTIES = 300;

fs.mkdirSync(DATA_DIR, { recursive: true });

// Security
const AES_KEY = crypto.createHash('sha256').update(process.env.ADMIN_SECRET || 'default_secret_videoke_123').digest();
function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', AES_KEY, iv);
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

// State
const sessions = new Map();
const partyIndex = new Map();
const adminTokens = new Map();
const rateBuckets = new Map();
const onlineMap = new Map();
const allVisitors = new Set();
let peakOnline = 0;

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const randCode = (n) => { let s = ''; const b = crypto.randomBytes(n); for (let i=0;i<n;i++) s += ALPHABET[b[i]%ALPHABET.length]; return s; };
const randHostCode = () => crypto.randomBytes(9).toString('hex');
const randToken = () => crypto.randomBytes(24).toString('hex');

function uniquePartyCode() {
  for (let i = 0; i < 30; i++) { const c = randCode(6); if (!partyIndex.has(c)) return c; }
  return null;
}

// Express Setup
const app = express();

// ✅ CORS FIX
const corsOptions = {
  origin: true, 
  credentials: true,
};

app.use(cors(corsOptions));
app.use(express.json({ limit: '32kb' }));

// Visitor tracking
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

// Rate Limiter (Anti-spam)
function rateLimit(endpoint, maxPerMin) {
  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${ip}:${endpoint}`;
    const now = Date.now();
    let b = rateBuckets.get(key);
    if (!b || now > b.reset) { b = { count: 0, reset: now + 60_000 }; rateBuckets.set(key, b); }
    b.count++;
    if (b.count > maxPerMin) return res.status(429).json({ error: 'Too many requests' });
    next();
  };
}

// --- API ROUTES ---
app.get('/health', (_req, res) => res.json({ ok: true, uptime: process.uptime() }));

app.get('/api/stats', (_req, res) => {
  const now = Date.now();
  let online = 0;
  for (const t of onlineMap.values()) if (now - t < 5 * 60 * 1000) online++;
  res.json({
    onlineVisitors: online,
    totalVisitors: allVisitors.size,
    activeParties: sessions.size,
    peakOnlineAllTime: peakOnline,
    uptime: process.uptime(),
  });
});

app.post('/api/session/create', rateLimit('create', 5), (_req, res) => {
  const partyCode = uniquePartyCode();
  const hostCode = randHostCode();
  const adminPassword = randCode(8);
  
  const session = {
    hostCode, partyCode,
    adminPasswordEnc: encrypt(adminPassword),
    createdAt: Date.now(), lastActivityAt: Date.now(),
    queue: [], history: [], favorites: [], nowPlaying: null, nextSongId: 1,
  };
  
  sessions.set(hostCode, session);
  partyIndex.set(partyCode, hostCode);
  res.json({ hostCode, partyCode, adminPassword });
});

app.get('/api/host/verify', rateLimit('verify', 30), (req, res) => {
  const hc = String(req.query.host || '');
  const session = sessions.get(hc);
  if (!session) return res.status(404).json({ valid: false });
  
  const adminPassword = decrypt(session.adminPasswordEnc);
  const token = randToken();
  adminTokens.set(token, { hostCode: hc, expiresAt: Date.now() + ADMIN_TOKEN_TTL });
  session.lastActivityAt = Date.now();
  
  res.json({ valid: true, partyCode: session.partyCode, token, adminPassword });
});

app.get('/api/verify-party', rateLimit('verify', 60), (req, res) => {
  const code = String(req.query.code || '').toUpperCase();
  const hc = partyIndex.get(code);
  if (!hc) return res.json({ valid: false });
  sessions.get(hc).lastActivityAt = Date.now();
  res.json({ valid: true, partyCode: code });
});

app.get('/api/favorites', rateLimit('verify', 60), (req, res) => {
  const hc = partyIndex.get(String(req.query.party || '').toUpperCase());
  if (!hc) return res.json({ favorites: [] });
  res.json({ favorites: sessions.get(hc).favorites });
});

app.post('/api/admin/login', rateLimit('login', 10), (req, res) => {
  const { partyCode, password } = req.body || {};
  const hc = partyIndex.get(String(partyCode).toUpperCase());
  if (!hc) return res.status(404).json({ error: 'Party not found' });
  
  const session = sessions.get(hc);
  if (decrypt(session.adminPasswordEnc) !== password) return res.status(401).json({ error: 'Wrong password' });
  
  const token = randToken();
  adminTokens.set(token, { hostCode: hc, expiresAt: Date.now() + ADMIN_TOKEN_TTL });
  res.json({ token });
});

app.post('/api/admin/ping', (req, res) => {
  const token = req.headers['x-admin-token'];
  const info = adminTokens.get(token);
  if (!info || Date.now() > info.expiresAt) return res.status(401).json({ valid: false });
  info.expiresAt = Date.now() + ADMIN_TOKEN_TTL; // Refresh
  res.json({ valid: true });
});

// --- UPGRADED SEARCH API (Multi-Instance Parallel Fallback) ---
const PIPED_INSTANCES = [
  'https://pipedapi.adminforge.de',
  'https://pipedapi.drgns.space',
  'https://api.piped.private.coffee',
  'https://pipedapi.reallyaweso.me',
  'https://pipedapi.leptons.xyz'
];

function extractVideoId(urlOrId) {
  if (!urlOrId) return '';
  const m = String(urlOrId).match(/(?:youtu\.be\/|[?&]v=|\/embed\/|\/watch\?v=)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : '';
}

async function pipedSearch(instance, q, signal) {
  const res = await fetch(`${instance}/search?q=${encodeURIComponent(q)}&filter=videos`, { signal });
  if (!res.ok) throw new Error('piped ' + res.status);
  const data = await res.json();
  return (data.items || []).map((x) => {
    const vid = extractVideoId(x.url || x.videoId || '');
    if (!vid) return null;
    return {
      videoId: vid,
      title: x.title || '',
      author: x.uploaderName || x.uploader || '',
    };
  }).filter(Boolean);
}

async function parallelSearch(q) {
  const signal = AbortSignal.timeout(8000); // 8 seconds max timeout
  const attempts = PIPED_INSTANCES.map((inst) => pipedSearch(inst, q, signal));
  try {
    return await Promise.any(attempts);
  } catch {
    return []; 
  }
}

app.get('/api/search', rateLimit('search', 40), async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ results: [] });
  
  const results = await parallelSearch(q);
  const NON_KARAOKE = /\b(official\s+(music\s+)?video|vevo|live\s+(at|in|performance|concert)|concert|music\s+video|official\s+audio)\b/i;
  const KARAOKE_HINT = /\b(karaoke|ktv|minus\s*one|instrumental|backing\s*track|sing\s*along|lyrics)\b/i;
  
  const filtered = results.filter(x => KARAOKE_HINT.test(x.title) && !NON_KARAOKE.test(x.title));
  res.json({ results: filtered.length > 0 ? filtered : results });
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
  io.to('party:' + session.hostCode).emit('state', {
    partyCode: session.partyCode,
    queue: session.queue,
    nowPlaying: session.nowPlaying,
    history: session.history.slice(0, 20),
    favorites: session.favorites
  });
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
    
    socket.emit('state', {
      partyCode: session.partyCode,
      queue: session.queue,
      nowPlaying: session.nowPlaying,
      history: session.history.slice(0, 20),
      favorites: session.favorites
    });
  });

  socket.on('registerGuest', ({ partyCode }) => {
    const hc = partyIndex.get(String(partyCode || '').toUpperCase());
    if (!hc) return socket.emit('guestRejected');
    
    socket.data.role = 'guest';
    socket.data.hostCode = hc;
    socket.join('party:' + hc);
    
    const s = sessions.get(hc);
    socket.emit('state', { partyCode: s.partyCode, queue: s.queue, nowPlaying: s.nowPlaying, history: s.history, favorites: s.favorites });
  });

  socket.on('addSong', ({ videoId, title, singer, duetPart }) => {
    const session = sessions.get(socket.data.hostCode);
    if (!session) return;
    const song = { id: session.nextSongId++, videoId, title, singer, duetPart, addedAt: Date.now() };
    session.queue.push(song);
    if (!session.nowPlaying) advance(session, false);
    else broadcastState(session);
  });

  socket.on('songEnded', () => {
    const session = sessions.get(socket.data.hostCode);
    if (session) advance(session, true);
  });

  socket.on('videoFailed', ({ videoId }) => {
    const session = sessions.get(socket.data.hostCode);
    if (session && session.nowPlaying?.videoId === videoId) advance(session, false);
  });

  socket.on('skip', ({ adminToken }) => {
    const session = sessions.get(socket.data.hostCode);
    if (session && verifyAdminToken(adminToken, session.hostCode)) advance(session, true);
  });

  socket.on('pause', ({ adminToken }) => {
    const session = sessions.get(socket.data.hostCode);
    if (session && verifyAdminToken(adminToken, session.hostCode)) io.to('host:' + session.hostCode).emit('command', { type: 'pause' });
  });

  socket.on('resume', ({ adminToken }) => {
    const session = sessions.get(socket.data.hostCode);
    if (session && verifyAdminToken(adminToken, session.hostCode)) io.to('host:' + session.hostCode).emit('command', { type: 'resume' });
  });

  socket.on('removeSong', ({ songId, adminToken }) => {
    const session = sessions.get(socket.data.hostCode);
    if (session && verifyAdminToken(adminToken, session.hostCode)) {
      session.queue = session.queue.filter(q => q.id !== songId);
      broadcastState(session);
    }
  });

  socket.on('moveSong', ({ songId, direction, adminToken }) => {
    const session = sessions.get(socket.data.hostCode);
    if (session && verifyAdminToken(adminToken, session.hostCode)) {
      const idx = session.queue.findIndex(q => q.id === songId);
      if (idx > -1) {
        const [item] = session.queue.splice(idx, 1);
        const newIdx = direction === 'up' ? Math.max(0, idx - 1) : Math.min(session.queue.length, idx + 1);
        session.queue.splice(newIdx, 0, item);
        broadcastState(session);
      }
    }
  });

  socket.on('toggleFavorite', ({ videoId, title, singer }) => {
    const session = sessions.get(socket.data.hostCode);
    if (!session) return;
    const idx = session.favorites.findIndex(f => f.videoId === videoId);
    if (idx >= 0) session.favorites.splice(idx, 1);
    else session.favorites.unshift({ videoId, title, singer, addedAt: Date.now() });
    session.favorites = session.favorites.slice(0, 100);
    broadcastState(session);
  });
});

httpServer.listen(PORT, HOST, () => {
  console.log(`🎤 Videoke backend listening on ${HOST}:${PORT}`);
});