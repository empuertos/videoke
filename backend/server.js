// backend/server.js — VIDEoke backend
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
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || '';
const ADMIN_SECRET_ENV = process.env.ADMIN_SECRET || '';

// Set TRUST_PROXY to the number of trusted proxy hops, if applicable.
// Do not set this blindly: incorrect proxy settings can allow IP spoofing.
const TRUST_PROXY = Number(process.env.TRUST_PROXY) || 0;

// Optional comma-separated allowlist, e.g. https://app.example.com.
// An empty list retains the original behavior of allowing all origins.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const ADMIN_TOKEN_TTL = 10 * 60 * 1000;
const MAX_PARTIES = 300;
const MAX_QUEUE = 200;
const MAX_SOCKET_EVENTS_PER_MINUTE = 120;
const MAX_ADD_SONGS_PER_MINUTE = 20;
const SAVE_DEBOUNCE = 2000;

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadOrCreateSecret() {
  if (ADMIN_SECRET_ENV) return ADMIN_SECRET_ENV;

  const file = path.join(DATA_DIR, '.secret');

  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const secret = crypto.randomBytes(32).toString('hex');

  try {
    fs.writeFileSync(file, secret, { flag: 'wx', mode: 0o600 });
    return secret;
  } catch (error) {
    if (error.code === 'EEXIST') {
      return fs.readFileSync(file, 'utf8').trim();
    }
    throw error;
  }
}

const AES_KEY = crypto
  .createHash('sha256')
  .update(loadOrCreateSecret())
  .digest();

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', AES_KEY, iv);
  const encrypted = Buffer.concat([
    cipher.update(String(plain), 'utf8'),
    cipher.final(),
  ]);

  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

function decrypt(payload) {
  const buffer = Buffer.from(payload, 'base64');
  if (buffer.length < 28) throw new Error('Invalid encrypted payload');

  const iv = buffer.subarray(0, 12);
  const tag = buffer.subarray(12, 28);
  const encrypted = buffer.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', AES_KEY, iv);

  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(encrypted),
    decipher.final(),
  ]).toString('utf8');
}

function safePasswordMatches(actual, supplied) {
  if (typeof supplied !== 'string') return false;

  const a = Buffer.from(actual);
  const b = Buffer.from(supplied);

  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const sessions = new Map();
const partyIndex = new Map();
const adminTokens = new Map();
const rateBuckets = new Map();
const socketRateBuckets = new Map();
const onlineMap = new Map();
const allVisitors = new Set();

let peakOnline = 0;
let saveTimer = null;

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randCode(length) {
  let result = '';

  for (let i = 0; i < length; i++) {
    result += ALPHABET[crypto.randomInt(ALPHABET.length)];
  }

  return result;
}

const randHostCode = () => crypto.randomBytes(9).toString('hex');
const randToken = () => crypto.randomBytes(24).toString('hex');

function uniquePartyCode() {
  for (let i = 0; i < 30; i++) {
    const code = randCode(6);
    if (!partyIndex.has(code)) return code;
  }
  return null;
}

function uniqueHostCode() {
  let code;
  do {
    code = randHostCode();
  } while (sessions.has(code));
  return code;
}

function saveSessions() {
  const file = path.join(DATA_DIR, 'sessions.json');
  const temporaryFile = path.join(DATA_DIR, `sessions.${process.pid}.tmp`);

  try {
    const data = JSON.stringify({ sessions: [...sessions.values()] }, null, 2);
    fs.writeFileSync(temporaryFile, data, { mode: 0o600 });
    fs.renameSync(temporaryFile, file);
  } catch (error) {
    console.warn('[sessions] save failed:', error.message);

    try {
      fs.unlinkSync(temporaryFile);
    } catch {
      // The temporary file may not exist.
    }
  }
}

function scheduleSave() {
  if (saveTimer) return;

  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveSessions();
  }, SAVE_DEBOUNCE);
}

function touchSession(session) {
  session.lastActivityAt = Date.now();
  scheduleSave();
}

function loadSessions() {
  const file = path.join(DATA_DIR, 'sessions.json');
  if (!fs.existsSync(file)) return;

  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = Array.isArray(data.sessions) ? data.sessions : [];
    const now = Date.now();

    for (const session of entries) {
      if (!session || typeof session !== 'object') continue;
      if (typeof session.hostCode !== 'string') continue;
      if (typeof session.partyCode !== 'string') continue;
      if (typeof session.adminPasswordEnc !== 'string') continue;
      if (now - (session.lastActivityAt || session.createdAt || 0) > SESSION_TTL_MS) {
        continue;
      }
      if (sessions.has(session.hostCode) || partyIndex.has(session.partyCode)) {
        continue;
      }

      session.queue = Array.isArray(session.queue) ? session.queue : [];
      session.history = Array.isArray(session.history) ? session.history : [];
      session.favorites = Array.isArray(session.favorites) ? session.favorites : [];
      session.nextSongId = Number.isSafeInteger(session.nextSongId)
        ? session.nextSongId
        : 1;

      sessions.set(session.hostCode, session);
      partyIndex.set(session.partyCode, session.hostCode);
    }

    console.log(`[sessions] loaded ${sessions.size} from disk`);
  } catch (error) {
    console.warn('[sessions] load failed:', error.message);
  }
}

loadSessions();

const app = express();

if (TRUST_PROXY > 0) {
  app.set('trust proxy', TRUST_PROXY);
}

const corsOptions = {
  origin(origin, callback) {
    if (!origin || ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Origin not allowed'));
  },
  credentials: true,
};

app.use(cors(corsOptions));
app.use(express.json({ limit: '32kb' }));

function clientIp(req) {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

app.use((req, _res, next) => {
  const ip = clientIp(req);
  const now = Date.now();

  onlineMap.set(ip, now);
  allVisitors.add(ip);

  let online = 0;
  for (const timestamp of onlineMap.values()) {
    if (now - timestamp < 5 * 60 * 1000) online++;
  }

  peakOnline = Math.max(peakOnline, online);
  next();
});

function rateLimit(endpoint, maxPerMinute) {
  return (req, res, next) => {
    const key = `${clientIp(req)}:${endpoint}`;
    const now = Date.now();

    let bucket = rateBuckets.get(key);
    if (!bucket || now >= bucket.reset) {
      bucket = { count: 0, reset: now + 60_000 };
      rateBuckets.set(key, bucket);
    }

    bucket.count++;

    if (bucket.count > maxPerMinute) {
      const retryAfter = Math.ceil((bucket.reset - now) / 1000);
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({ error: 'Too many requests', retryAfter });
    }

    next();
  };
}

function objectPayload(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : null;
}

function text(value, fallback, maxLength) {
  if (typeof value !== 'string') return fallback;
  return value.trim().slice(0, maxLength) || fallback;
}

function issueAdminToken(hostCode) {
  const token = randToken();
  adminTokens.set(token, {
    hostCode,
    expiresAt: Date.now() + ADMIN_TOKEN_TTL,
  });
  return token;
}

function verifyAdminToken(token, hostCode) {
  if (typeof token !== 'string') return false;

  const info = adminTokens.get(token);
  if (!info || info.hostCode !== hostCode) return false;

  if (Date.now() >= info.expiresAt) {
    adminTokens.delete(token);
    return false;
  }

  info.expiresAt = Date.now() + ADMIN_TOKEN_TTL;
  return true;
}

function getSessionFromToken(req) {
  const token = req.headers['x-admin-token'] || req.body?.adminToken;
  if (typeof token !== 'string') return null;

  const info = adminTokens.get(token);
  if (!info || !verifyAdminToken(token, info.hostCode)) return null;

  return sessions.get(info.hostCode) || null;
}

function getPassword(session, res) {
  try {
    return decrypt(session.adminPasswordEnc);
  } catch {
    console.error('[sessions] unable to decrypt admin password');
    res.status(500).json({ error: 'Session credentials unavailable' });
    return null;
  }
}

app.get('/', (_req, res) => {
  res.json({
    ok: true,
    name: 'VIDEoke YT backend',
    sessions: sessions.size,
    uptime: process.uptime(),
  });
});

app.get('/health', (_req, res) => {
  res.json({ ok: true, uptime: process.uptime() });
});

app.get('/api/stats', (_req, res) => {
  const now = Date.now();
  let online = 0;

  for (const timestamp of onlineMap.values()) {
    if (now - timestamp < 5 * 60 * 1000) online++;
  }

  res.json({
    onlineVisitors: online,
    totalVisitors: allVisitors.size,
    activeParties: sessions.size,
    peakOnlineAllTime: peakOnline,
    uptime: process.uptime(),
  });
});

app.post('/api/session/create', rateLimit('session-create', 5), (_req, res) => {
  if (sessions.size >= MAX_PARTIES) {
    return res.status(503).json({ error: 'Too many active parties' });
  }

  const partyCode = uniquePartyCode();
  if (!partyCode) {
    return res.status(503).json({ error: 'Could not generate party code' });
  }

  const hostCode = uniqueHostCode();
  const adminPassword = randCode(8);
  const now = Date.now();

  const session = {
    hostCode,
    partyCode,
    adminPasswordEnc: encrypt(adminPassword),
    createdAt: now,
    lastActivityAt: now,
    queue: [],
    history: [],
    favorites: [],
    nowPlaying: null,
    nextSongId: 1,
  };

  sessions.set(hostCode, session);
  partyIndex.set(partyCode, hostCode);
  scheduleSave();

  res.set('Cache-Control', 'no-store');
  res.json({ hostCode, partyCode, adminPassword });
});

// The host code is a bearer credential. Keep it private.
app.get('/api/host/verify', rateLimit('host-verify', 30), (req, res) => {
  const hostCode = String(req.query.host || '');
  const session = sessions.get(hostCode);

  res.set('Cache-Control', 'no-store');
  if (!session) return res.status(404).json({ valid: false });

  const adminPassword = getPassword(session, res);
  if (adminPassword === null) return;

  const token = issueAdminToken(hostCode);
  touchSession(session);

  res.json({
    valid: true,
    partyCode: session.partyCode,
    token,
    adminPassword,
  });
});

app.get('/api/verify-party', rateLimit('verify-party', 60), (req, res) => {
  const code = String(req.query.code || '').toUpperCase();
  const hostCode = partyIndex.get(code);
  const session = sessions.get(hostCode);

  if (!session) return res.json({ valid: false });

  touchSession(session);
  res.json({ valid: true, partyCode: code });
});

app.get('/api/party', rateLimit('party', 60), (req, res) => {
  const code = String(req.query.party || '').toUpperCase();
  const session = sessions.get(partyIndex.get(code));

  if (!session) return res.json({ active: false });

  touchSession(session);
  res.json({
    active: true,
    code,
    queueLength: session.queue.length,
    nowPlaying: session.nowPlaying
      ? {
          title: session.nowPlaying.title,
          singer: session.nowPlaying.singer,
        }
      : null,
  });
});

app.get('/api/history', rateLimit('party', 60), (req, res) => {
  const code = String(req.query.party || '').toUpperCase();
  const session = sessions.get(partyIndex.get(code));
  res.json({ history: session ? session.history.slice(0, 50) : [] });
});

app.get('/api/favorites', rateLimit('party', 60), (req, res) => {
  const code = String(req.query.party || '').toUpperCase();
  const session = sessions.get(partyIndex.get(code));
  res.json({ favorites: session ? session.favorites : [] });
});

app.post('/api/admin/login', rateLimit('admin-login', 10), (req, res) => {
  const body = objectPayload(req.body);
  if (!body) return res.status(400).json({ error: 'Invalid request' });

  let session;

  if (typeof body.hostCode === 'string' && body.hostCode) {
    session = sessions.get(body.hostCode);
  } else if (typeof body.partyCode === 'string') {
    session = sessions.get(partyIndex.get(body.partyCode.toUpperCase()));
  }

  if (!session) return res.status(404).json({ error: 'Party not found' });

  const password = getPassword(session, res);
  if (password === null) return;

  if (!safePasswordMatches(password, body.password)) {
    return res.status(401).json({ error: 'Wrong password' });
  }

  const token = issueAdminToken(session.hostCode);
  touchSession(session);

  res.set('Cache-Control', 'no-store');
  res.json({ token });
});

app.post('/api/admin/ping', (req, res) => {
  const session = getSessionFromToken(req);
  if (!session) return res.status(401).json({ valid: false });

  res.json({ valid: true, expiresIn: ADMIN_TOKEN_TTL });
});

app.post('/api/admin/logout', (req, res) => {
  const token = req.headers['x-admin-token'] || req.body?.adminToken;
  if (typeof token === 'string') adminTokens.delete(token);
  res.json({ ok: true });
});

app.post('/api/admin/stop', (req, res) => {
  const session = getSessionFromToken(req);
  if (!session) return res.status(401).json({ error: 'Unauthorized' });

  advance(session, true);
  res.json({ ok: true });
});

app.post('/api/admin/end-party', (req, res) => {
  const session = getSessionFromToken(req);
  if (!session) return res.status(401).json({ error: 'Unauthorized' });

  endParty(session);
  res.json({ ok: true });
});

app.post('/api/admin/kick-all', (req, res) => {
  const session = getSessionFromToken(req);
  if (!session) return res.status(401).json({ error: 'Unauthorized' });

  const room = 'party:' + session.hostCode;
  io.to(room).emit('sessionEnded');

  // Disconnect guests, but keep authenticated host sockets connected.
  for (const socket of io.sockets.sockets.values()) {
    if (
      socket.data.role === 'guest' &&
      socket.data.hostCode === session.hostCode
    ) {
      socket.disconnect(true);
    }
  }

  res.json({ ok: true });
});

const PIPED_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.leptons.xyz',
  'https://piped-api.lunar.icu',
];

function extractVideoId(urlOrId) {
  if (typeof urlOrId !== 'string') return '';

  const value = urlOrId.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(value)) return value;

  try {
    // The base also supports relative Piped URLs such as /watch?v=...
    const url = new URL(value, 'https://www.youtube.com');
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const parts = url.pathname.split('/');
    let id = '';

    if (host === 'youtu.be') {
      id = parts[1] || '';
    } else if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'youtube-nocookie.com'
    ) {
      id = url.searchParams.get('v') || '';

      if (!id && ['embed', 'shorts', 'live'].includes(parts[1])) {
        id = parts[2] || '';
      }
    }

    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : '';
  } catch {
    return '';
  }
}

const NON_KARAOKE =
  /\b(official\s+(music\s+)?video|vevo|live\s+(at|in|performance|concert)|concert|music\s+video|official\s+audio)\b/i;

const KARAOKE_HINT =
  /\b(karaoke|ktv|minus\s*one|instrumental|backing\s*track|sing\s*along|lyrics)\b/i;

function filterKaraoke(items) {
  return items.filter(
    (item) => KARAOKE_HINT.test(item.title) && !NON_KARAOKE.test(item.title)
  );
}

async function pipedSearch(instance, query, signal) {
  const url = `${instance}/search?q=${encodeURIComponent(query)}&filter=videos`;
  const response = await fetch(url, { signal });

  if (!response.ok) throw new Error(`Piped returned ${response.status}`);

  const data = await response.json();
  const items = Array.isArray(data.items) ? data.items : [];

  return items
    .map((item) => {
      const videoId = extractVideoId(item.url || item.videoId || '');
      if (!videoId) return null;

      return {
        videoId,
        title: text(item.title, '', 200),
        author: text(item.uploaderName || item.uploader, '', 200),
        thumbnail:
          item.thumbnail || `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
        duration: Number(item.duration) || 0,
      };
    })
    .filter(Boolean);
}

async function ytSearchFallback(query, signal) {
  if (!YOUTUBE_API_KEY) throw new Error('No YouTube API key');

  const params = new URLSearchParams({
    part: 'snippet',
    type: 'video',
    videoEmbeddable: 'true',
    maxResults: '25',
    key: YOUTUBE_API_KEY,
    q: query,
  });

  const response = await fetch(
    `https://www.googleapis.com/youtube/v3/search?${params}`,
    { signal }
  );

  if (!response.ok) throw new Error(`YouTube returned ${response.status}`);

  const data = await response.json();
  const items = Array.isArray(data.items) ? data.items : [];

  return items
    .map((item) => {
      const videoId = extractVideoId(item.id?.videoId);
      if (!videoId) return null;

      return {
        videoId,
        title: text(item.snippet?.title, '', 200),
        author: text(item.snippet?.channelTitle, '', 200),
        thumbnail:
          item.snippet?.thumbnails?.medium?.url ||
          `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
        duration: 0,
      };
    })
    .filter(Boolean);
}

async function parallelSearch(query) {
  const attempts = PIPED_INSTANCES.map(async (instance) => {
    const results = await pipedSearch(instance, query, AbortSignal.timeout(5000));
    if (!results.length) throw new Error('Empty Piped result');
    return results;
  });

  try {
    return await Promise.any(attempts);
  } catch {
    return ytSearchFallback(query, AbortSignal.timeout(5000)).catch(() => []);
  }
}

app.get('/api/search', rateLimit('search', 40), async (req, res) => {
  const query = String(req.query.q || '').trim().slice(0, 200);
  if (!query) return res.json({ results: [] });

  const raw = await parallelSearch(query);
  const wantKaraoke = String(req.query.filter || 'karaoke') !== 'none';

  res.json({ results: wantKaraoke ? filterKaraoke(raw) : raw });
});

const RECOMMEND_TTL = 15 * 60 * 1000;
let recommendCache = { ts: 0, data: [] };

const TRENDING = [
  'opm karaoke',
  'pinoy karaoke hits',
  'love songs karaoke',
  'opm 80s karaoke',
  'opm 90s karaoke',
  'taylor swift karaoke',
  'ed sheeran karaoke',
  'duet karaoke',
  'oldies karaoke',
  'christmas karaoke',
];

app.get('/api/recommend', rateLimit('search', 40), async (_req, res) => {
  if (
    Date.now() - recommendCache.ts < RECOMMEND_TTL &&
    recommendCache.data.length
  ) {
    return res.json({ results: recommendCache.data });
  }

  const picks = [...TRENDING].sort(() => Math.random() - 0.5).slice(0, 3);
  const settled = await Promise.allSettled(picks.map(parallelSearch));
  const merged = [];
  const seen = new Set();

  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;

    for (const item of filterKaraoke(result.value)) {
      if (seen.has(item.videoId)) continue;

      seen.add(item.videoId);
      merged.push(item);

      if (merged.length >= 20) break;
    }

    if (merged.length >= 20) break;
  }

  if (merged.length) {
    recommendCache = { ts: Date.now(), data: merged };
  }

  res.json({ results: recommendCache.data });
});

app.get('/api/yt-info/:videoId', rateLimit('yt-info', 30), async (req, res) => {
  const videoId = extractVideoId(req.params.videoId);
  if (!videoId) return res.status(400).json({ error: 'Bad videoId' });

  try {
    const params = new URLSearchParams({
      url: `https://www.youtube.com/watch?v=${videoId}`,
      format: 'json',
    });

    const response = await fetch(
      `https://www.youtube.com/oembed?${params}`,
      { signal: AbortSignal.timeout(5000) }
    );

    if (response.ok) {
      const data = await response.json();
      return res.json({
        videoId,
        title: data.title,
        author: data.author_name,
        thumbnail: data.thumbnail_url,
      });
    }
  } catch {
    // Report unavailable metadata below.
  }

  res.status(404).json({ error: 'Not found' });
});

const httpServer = createServer(app);

const io = new SocketIOServer(httpServer, {
  cors: corsOptions,
  maxHttpBufferSize: 32 * 1024,
  allowRequest(req, callback) {
    const origin = req.headers.origin;
    const allowed =
      !origin ||
      ALLOWED_ORIGINS.length === 0 ||
      ALLOWED_ORIGINS.includes(origin);

    callback(null, allowed);
  },
});

function stateFor(session) {
  return {
    partyCode: session.partyCode,
    queue: session.queue,
    nowPlaying: session.nowPlaying,
    history: session.history.slice(0, 20),
  };
}

function broadcastState(session) {
  io.to('party:' + session.hostCode).emit('state', stateFor(session));
}

function advance(session, markHistory = true) {
  const current = session.nowPlaying;

  if (current && markHistory) {
    session.history.unshift({ ...current, playedAt: Date.now() });
    session.history = session.history.slice(0, 100);
  }

  session.nowPlaying = session.queue.shift() || null;

  if (session.nowPlaying) {
    io.to('host:' + session.hostCode).emit('command', {
      type: 'play',
      song: session.nowPlaying,
    });
  } else {
    io.to('host:' + session.hostCode).emit('command', { type: 'stop' });
  }

  touchSession(session);
  broadcastState(session);
}

function endParty(session) {
  const room = 'party:' + session.hostCode;

  io.to(room).emit('partyChanged', { active: false });
  io.to(room).emit('sessionEnded');

  for (const socket of io.sockets.sockets.values()) {
    if (socket.data.hostCode === session.hostCode) {
      socket.leave('party:' + session.hostCode);
      socket.leave('host:' + session.hostCode);
      delete socket.data.role;
      delete socket.data.hostCode;
      delete socket.data.partyCode;
      delete socket.data.hostToken;
    }
  }

  sessions.delete(session.hostCode);
  partyIndex.delete(session.partyCode);

  for (const [token, info] of adminTokens) {
    if (info.hostCode === session.hostCode) adminTokens.delete(token);
  }

  scheduleSave();
}

function leaveCurrentParty(socket) {
  const oldHostCode = socket.data.hostCode;

  if (oldHostCode) {
    socket.leave('party:' + oldHostCode);
    socket.leave('host:' + oldHostCode);
  }

  delete socket.data.role;
  delete socket.data.hostCode;
  delete socket.data.partyCode;
  delete socket.data.hostToken;
}

function socketAllowed(socket, event, limit) {
  // If TRUST_PROXY is enabled, Express resolves the proxy chain.
  // Otherwise the direct peer address is used.
  const ip = socket.request.ip || socket.handshake.address || 'unknown';
  const key = `${ip}:${event}`;
  const now = Date.now();

  let bucket = socketRateBuckets.get(key);
  if (!bucket || now >= bucket.reset) {
    bucket = { count: 0, reset: now + 60_000 };
    socketRateBuckets.set(key, bucket);
  }

  bucket.count++;
  return bucket.count <= limit;
}

function isAuthorizedHost(socket, session) {
  return (
    socket.data.role === 'host' &&
    verifyAdminToken(socket.data.hostToken, session.hostCode)
  );
}

io.on('connection', (socket) => {
  // This IP is shared across reconnects, unlike a per-socket counter.
  // Express trust-proxy configuration is not automatically applied by
  // Socket.IO, so use the direct peer unless a trusted proxy setup supplies
  // a separately verified client address.
  socket.use(([event], next) => {
    if (!socketAllowed(socket, 'all', MAX_SOCKET_EVENTS_PER_MINUTE)) {
      return next(new Error('Too many socket events'));
    }

    if (
      event === 'addSong' &&
      !socketAllowed(socket, 'addSong', MAX_ADD_SONGS_PER_MINUTE)
    ) {
      return next(new Error('Too many song requests'));
    }

    next();
  });

  socket.on('registerHost', (payload) => {
    const body = objectPayload(payload);
    if (!body) return socket.emit('hostRejected');

    const hostCode = typeof body.hostCode === 'string' ? body.hostCode : '';
    const session = sessions.get(hostCode);

    if (!session || !verifyAdminToken(body.adminToken, hostCode)) {
      return socket.emit('hostRejected');
    }

    leaveCurrentParty(socket);

    socket.data.role = 'host';
    socket.data.hostCode = hostCode;
    socket.data.hostToken = body.adminToken;
    socket.join('party:' + hostCode);
    socket.join('host:' + hostCode);

    touchSession(session);
    socket.emit('state', stateFor(session));
  });

  socket.on('registerGuest', (payload) => {
    const body = objectPayload(payload);
    if (!body || typeof body.partyCode !== 'string') {
      return socket.emit('guestRejected');
    }

    const partyCode = body.partyCode.toUpperCase();
    const hostCode = partyIndex.get(partyCode);
    const session = sessions.get(hostCode);

    if (!session) return socket.emit('guestRejected');

    leaveCurrentParty(socket);

    socket.data.role = 'guest';
    socket.data.hostCode = hostCode;
    socket.data.partyCode = partyCode;
    socket.join('party:' + hostCode);

    touchSession(session);
    socket.emit('state', stateFor(session));
  });

  socket.on('addSong', (payload) => {
    const body = objectPayload(payload);
    if (!body) return;

    if (socket.data.role !== 'guest' && socket.data.role !== 'host') return;

    const session = sessions.get(socket.data.hostCode);
    if (!session) return;

    const videoId = extractVideoId(body.videoId);
    if (!videoId) return socket.emit('songRejected', { error: 'Bad videoId' });

    if (session.queue.length >= MAX_QUEUE) {
      return socket.emit('songRejected', { error: 'Queue is full' });
    }

    const song = {
      id: session.nextSongId++,
      videoId,
      title: text(body.title, 'Unknown Song', 200),
      singer: text(body.singer, 'Guest', 60),
      duetPart: ['boy', 'girl'].includes(body.duetPart) ? body.duetPart : null,
      addedAt: Date.now(),
    };

    session.queue.push(song);
    touchSession(session);

    if (!session.nowPlaying) advance(session, false);
    else broadcastState(session);
  });

  socket.on('removeSong', (payload) => {
    const body = objectPayload(payload);
    const session = sessions.get(socket.data.hostCode);
    if (!body || !session) return;
    if (!verifyAdminToken(body.adminToken, session.hostCode)) return;

    session.queue = session.queue.filter((song) => song.id !== Number(body.songId));
    touchSession(session);
    broadcastState(session);
  });

  socket.on('moveSong', (payload) => {
    const body = objectPayload(payload);
    const session = sessions.get(socket.data.hostCode);
    if (!body || !session) return;
    if (!verifyAdminToken(body.adminToken, session.hostCode)) return;
    if (!['up', 'down'].includes(body.direction)) return;

    const index = session.queue.findIndex(
      (song) => song.id === Number(body.songId)
    );
    if (index < 0) return;

    const [song] = session.queue.splice(index, 1);
    const newIndex =
      body.direction === 'up'
        ? Math.max(0, index - 1)
        : Math.min(session.queue.length, index + 1);

    session.queue.splice(newIndex, 0, song);
    touchSession(session);
    broadcastState(session);
  });

  socket.on('toggleFavorite', (payload) => {
    const body = objectPayload(payload);
    const session = sessions.get(socket.data.hostCode);
    if (!body || !session) return;
    if (socket.data.role !== 'guest' && socket.data.role !== 'host') return;

    const videoId = extractVideoId(body.videoId);
    if (!videoId) return;

    const existing = session.favorites.findIndex(
      (favorite) => favorite.videoId === videoId
    );

    if (existing >= 0) {
      session.favorites.splice(existing, 1);
    } else {
      session.favorites.unshift({
        videoId,
        title: text(body.title, 'Unknown Song', 200),
        singer: text(body.singer, 'Guest', 60),
        addedAt: Date.now(),
      });
    }

    session.favorites = session.favorites.slice(0, 100);
    touchSession(session);
    socket.emit('state', stateFor(session));
  });

  socket.on('songEnded', (payload) => {
    const body = objectPayload(payload);
    const session = sessions.get(socket.data.hostCode);

    if (!body || !session?.nowPlaying) return;
    if (!isAuthorizedHost(socket, session)) return;
    if (Number(body.songId) !== session.nowPlaying.id) return;

    advance(session, true);
  });

  socket.on('videoFailed', (payload) => {
    const body = objectPayload(payload);
    const session = sessions.get(socket.data.hostCode);

    if (!body || !session?.nowPlaying) return;
    if (!isAuthorizedHost(socket, session)) return;
    if (Number(body.songId) !== session.nowPlaying.id) return;

    advance(session, false);
  });

  socket.on('skip', (payload) => {
    const body = objectPayload(payload);
    const session = sessions.get(socket.data.hostCode);
    if (!body || !session) return;
    if (!verifyAdminToken(body.adminToken, session.hostCode)) return;

    advance(session, true);
  });

  socket.on('pause', (payload) => {
    const body = objectPayload(payload);
    const session = sessions.get(socket.data.hostCode);
    if (!body || !session) return;
    if (!verifyAdminToken(body.adminToken, session.hostCode)) return;

    io.to('host:' + session.hostCode).emit('command', { type: 'pause' });
  });

  socket.on('resume', (payload) => {
    const body = objectPayload(payload);
    const session = sessions.get(socket.data.hostCode);
    if (!body || !session) return;
    if (!verifyAdminToken(body.adminToken, session.hostCode)) return;

    io.to('host:' + session.hostCode).emit('command', { type: 'resume' });
  });

  socket.on('stop', (payload) => {
    const body = objectPayload(payload);
    const session = sessions.get(socket.data.hostCode);
    if (!body || !session) return;
    if (!verifyAdminToken(body.adminToken, session.hostCode)) return;

    advance(session, true);
  });

  socket.on('volume', (payload) => {
    const body = objectPayload(payload);
    const session = sessions.get(socket.data.hostCode);
    if (!body || !session) return;
    if (!verifyAdminToken(body.adminToken, session.hostCode)) return;

    const value = Number(body.value);
    if (!Number.isFinite(value)) return;

    io.to('host:' + session.hostCode).emit('command', {
      type: 'volume',
      value: Math.max(0, Math.min(100, value)),
    });
  });
});

setInterval(() => {
  const now = Date.now();

  for (const session of sessions.values()) {
    if (now - session.lastActivityAt > SESSION_TTL_MS) {
      endParty(session);
    }
  }

  for (const [token, info] of adminTokens) {
    if (now >= info.expiresAt) adminTokens.delete(token);
  }

  for (const [key, bucket] of rateBuckets) {
    if (now >= bucket.reset) rateBuckets.delete(key);
  }

  for (const [key, bucket] of socketRateBuckets) {
    if (now >= bucket.reset) socketRateBuckets.delete(key);
  }

  for (const [ip, timestamp] of onlineMap) {
    if (now - timestamp >= 5 * 60 * 1000) onlineMap.delete(ip);
  }
}, 60_000);

httpServer.listen(PORT, HOST, () => {
  console.log(`Videoke backend listening on ${HOST}:${PORT}`);
});
```