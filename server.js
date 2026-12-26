'use strict';
/*
 * Singapore Food Finder — zero-dependency Node server.
 *
 * - Serves the static frontend from /public
 * - Google (Gmail) OAuth 2.0 authorization-code sign-in, signed httpOnly cookie
 * - JSON APIs: /api/config, /api/me, /api/places, /api/creators, /api/feed,
 *   /api/leaderboard (opt-in public ranking by places eaten; see below)
 * - /api/feed pulls creator RSS feeds live (cached), falling back to
 *   data/latest.json (refreshed daily by GitHub Actions) on any failure.
 *
 * Auth behaviour:
 * - If GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / SESSION_SECRET are set,
 *   the data APIs require a signed-in session.
 * - If they are not set, the app runs in an open "preview" mode and the
 *   landing page clearly says sign-in is being set up. No fake login.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');

// Tiny .env loader for local dev (Railway injects real env vars).
(function loadDotEnv() {
  try {
    const text = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    for (const line of text.split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* no .env file — fine */ }
})();

const PORT = Number(process.env.PORT || 3000);
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY || '';
const AUTH_ENABLED = Boolean(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && SESSION_SECRET);
const IS_HTTPS = APP_URL.startsWith('https://');
const SESSION_COOKIE = 'sff_session';
const STATE_COOKIE = 'sff_oauth_state';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Creator feeds verified to return RSS XML (tested 2026-12-26).
// SethLui / DanielFoodDiary / Ladyironchef feeds sit behind bot checks and
// Miss Tam Chiak publishes no feed, so they are credited via place sources
// instead of the live feed. See README.
const FEEDS = [
  // YouTube channel RSS (verified channel IDs; no API key needed).
  { creator: 'Eatbook', platform: 'youtube', url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC9YZFtyku73zkyXx1a8Ez-g' },
  { creator: 'Get Fed', platform: 'youtube', url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UCN4KjsqbovLvPiAnyp64mIQ' },
  // Article RSS (verified to return RSS XML).
  { creator: 'Eatbook', platform: 'article', url: 'https://eatbook.sg/feed/' },
  { creator: 'ieatishootipost', platform: 'article', url: 'https://ieatishootipost.sg/feed/' },
  { creator: 'The Smart Local', platform: 'article', url: 'https://thesmartlocal.com/feed/' },
  { creator: 'Time Out Singapore', platform: 'article', url: 'https://www.timeout.com/singapore/feed' },
  // Instagram has no public RSS and scraping violates Meta's terms, so IG
  // mentions are curated in data/places.json (see README for the official
  // Meta Graph API route). TikTok ingestion is stubbed in the refresh
  // script pending official API access — not live yet.
];

// ---------- helpers ----------
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8')); }
  catch { return fallback; }
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}
function redirect(res, location, extraHeaders = {}) {
  res.writeHead(302, { Location: location, ...extraHeaders });
  res.end();
}
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function cookie(name, value, maxAgeSec) {
  const bits = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (IS_HTTPS) bits.push('Secure');
  return bits.join('; ');
}
function sign(payloadB64) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
}
function makeSession(user) {
  const payload = Buffer.from(JSON.stringify({ ...user, exp: Date.now() + SESSION_TTL_MS })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}
function readSession(req) {
  if (!AUTH_ENABLED) return null;
  const raw = parseCookies(req)[SESSION_COOKIE];
  if (!raw) return null;
  const [payload, sig] = raw.split('.');
  if (!payload || !sig) return null;
  const expected = sign(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.exp || data.exp < Date.now()) return null;
    return { name: data.name || '', email: data.email || '', picture: data.picture || '' };
  } catch { return null; }
}
function requireAuth(req, res) {
  if (!AUTH_ENABLED) return true; // preview mode until OAuth is configured
  if (readSession(req)) return true;
  sendJson(res, 401, { error: 'sign_in_required', message: 'Please sign in with Gmail to see the food map.' });
  return false;
}

// ---------- RSS ----------
function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}
function parseRss(xml, creator, platform = 'article') {
  const items = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/g) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/g) || [];
  for (const block of blocks.slice(0, 12)) {
    const pick = (tag) => {
      const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
      return m ? decodeEntities(m[1]) : '';
    };
    let link = pick('link');
    if (!link) {
      const m = block.match(/<link[^>]*href="([^"]+)"/i);
      if (m) link = m[1];
    }
    const title = pick('title');
    if (!title || !/^https?:\/\//.test(link)) continue;
    const dateRaw = pick('pubDate') || pick('published') || pick('updated') || pick('dc:date');
    const date = dateRaw && !Number.isNaN(Date.parse(dateRaw)) ? new Date(dateRaw).toISOString() : null;
    items.push({ creator, platform, title, url: link, date, summary: pick('description').slice(0, 220) });
  }
  return items;
}
let feedCache = { at: 0, items: null };
async function fetchFeed() {
  if (feedCache.items && Date.now() - feedCache.at < 30 * 60 * 1000) return feedCache.items;
  const results = await Promise.allSettled(FEEDS.map(async (feed) => {
    const res = await fetch(feed.url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SingaporeFoodFinder/1.0; +creator-credit aggregator)', Accept: 'application/rss+xml, application/xml, text/xml' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();
    if (!/<(rss|feed)[\s>]/.test(xml)) throw new Error('not a feed');
    return parseRss(xml, feed.creator, feed.platform);
  }));
  const items = results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  items.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  if (items.length) {
    feedCache = { at: Date.now(), items };
    return items;
  }
  // Live fetch failed everywhere — serve the committed snapshot.
  const snapshot = readJson('latest.json', { items: [] });
  return Array.isArray(snapshot.items) ? snapshot.items : [];
}

// ---------- static files ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};
function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname === '/privacy' ? 'privacy.html' : pathname.replace(/^\/+/, '');
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': rel === 'index.html' ? 'no-cache' : 'public, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  });
  fs.createReadStream(file).pipe(res);
}

// ---------- auth ----------
function authStart(req, res) {
  if (!AUTH_ENABLED) return redirect(res, '/?auth=setup');
  const state = crypto.randomBytes(24).toString('base64url');
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: `${APP_URL}/auth/google/callback`,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  });
  redirect(res, `https://accounts.google.com/o/oauth2/v2/auth?${params}`, {
    'Set-Cookie': cookie(STATE_COOKIE, state, 600),
  });
}
async function authCallback(req, res, url) {
  const clearState = cookie(STATE_COOKIE, '', 0);
  if (!AUTH_ENABLED) return redirect(res, '/?auth=setup');
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const expectedState = parseCookies(req)[STATE_COOKIE];
  if (url.searchParams.get('error') || !code || !state || state !== expectedState) {
    return redirect(res, '/?auth=error', { 'Set-Cookie': clearState });
  }
  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: `${APP_URL}/auth/google/callback`,
        grant_type: 'authorization_code',
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!tokenRes.ok) throw new Error(`token exchange HTTP ${tokenRes.status}`);
    const tokens = await tokenRes.json();
    const infoRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!infoRes.ok) throw new Error(`userinfo HTTP ${infoRes.status}`);
    const info = await infoRes.json();
    if (!info.email || info.email_verified === false) throw new Error('email not verified');
    const session = makeSession({ name: info.name || '', email: info.email, picture: info.picture || '' });
    redirect(res, '/#app', { 'Set-Cookie': [cookie(SESSION_COOKIE, session, SESSION_TTL_MS / 1000), clearState] });
  } catch (err) {
    console.error('Google sign-in failed:', err.message);
    redirect(res, '/?auth=error', { 'Set-Cookie': clearState });
  }
}

// ---------- leaderboard ----------
// Opt-in public ranking: display name + how many places someone has eaten.
// Privacy: GET responses never contain emails, session data, guest tokens or
// internal keys — only displayName, guest flag, counts and last-active date.
// Identity: signed-in users are keyed server-side by a hash of their email;
// guests by a hash of a random client token (localStorage). Opting out
// deletes the entry outright.
//
// Persistence honesty: entries live in one JSON file. Railway's filesystem
// is ephemeral, so by default (os.tmpdir) the board resets on redeploy.
// For durability, attach a Railway volume and set LEADERBOARD_DATA_PATH to
// a path on it (e.g. /data/leaderboard.json), or swap this storage layer
// for Postgres — all reads/writes go through leaderboardStore below, so
// that swap stays contained. No DB is bundled (zero dependencies).
const LEADERBOARD_DATA_PATH = process.env.LEADERBOARD_DATA_PATH
  || path.join(os.tmpdir(), 'singapore-food-finder-leaderboard.json');
const LEADERBOARD_MAX_IDS = 1000;
const LEADERBOARD_MAX_BODY = 64 * 1024;

const leaderboardStore = (() => {
  let cache = null; // { version: 1, entries: { [internalKey]: entry } }
  function load() {
    if (cache) return cache;
    try {
      const parsed = JSON.parse(fs.readFileSync(LEADERBOARD_DATA_PATH, 'utf8'));
      cache = parsed && parsed.entries && typeof parsed.entries === 'object'
        ? { version: 1, entries: parsed.entries } : { version: 1, entries: {} };
    } catch { cache = { version: 1, entries: {} }; }
    return cache;
  }
  function persist() {
    // Atomic-ish: write a temp file in the same directory, then rename.
    const dir = path.dirname(LEADERBOARD_DATA_PATH);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.leaderboard-${process.pid}-${Date.now()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, LEADERBOARD_DATA_PATH);
  }
  return {
    all: () => Object.values(load().entries),
    get: (key) => load().entries[key] || null,
    put: (key, entry) => { load().entries[key] = entry; persist(); },
    remove: (key) => {
      if (!load().entries[key]) return false;
      delete cache.entries[key];
      persist();
      return true;
    },
  };
})();

function leaderboardKey(req, body) {
  const user = readSession(req);
  if (user && user.email) {
    return { key: `user:${crypto.createHash('sha256').update(user.email.trim().toLowerCase()).digest('hex')}`, guest: false };
  }
  const token = body && typeof body.guestToken === 'string' ? body.guestToken : '';
  if (/^[A-Za-z0-9_-]{16,128}$/.test(token)) {
    return { key: `guest:${crypto.createHash('sha256').update(token).digest('hex')}`, guest: true };
  }
  return null;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > LEADERBOARD_MAX_BODY) { reject(new Error('body_too_large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new Error('invalid_json')); }
    });
    req.on('error', reject);
  });
}

// Basic per-IP rate limit for leaderboard writes (30/min is plenty for a
// debounced check-off sync; reads are cheap and unlimited).
const leaderboardHits = new Map();
function leaderboardRateLimited(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  const now = Date.now();
  const hits = (leaderboardHits.get(ip) || []).filter((t) => now - t < 60 * 1000);
  hits.push(now);
  if (leaderboardHits.size > 5000) leaderboardHits.clear();
  leaderboardHits.set(ip, hits);
  return hits.length > 30;
}

function validPlaceIds() {
  const data = readJson('places.json', { places: [] });
  const places = Array.isArray(data.places) ? data.places : [];
  return { ids: new Set(places.map((p) => p.id)), total: places.length };
}

function publicLeaderboard() {
  const { total } = validPlaceIds();
  const sorted = leaderboardStore.all()
    .map((e) => ({
      displayName: e.displayName,
      guest: Boolean(e.guest),
      eatenCount: Array.isArray(e.eatenPlaceIds) ? e.eatenPlaceIds.length : 0,
      totalPlaces: total,
      pct: total ? Math.round(((Array.isArray(e.eatenPlaceIds) ? e.eatenPlaceIds.length : 0) / total) * 100) : 0,
      lastActiveAt: e.lastActiveAt || null,
      updatedAt: e.updatedAt || null,
    }))
    // Most eaten first; ties go to whoever reached the count first.
    .sort((a, b) => b.eatenCount - a.eatenCount
      || String(a.updatedAt || '').localeCompare(String(b.updatedAt || ''))
      || a.displayName.localeCompare(b.displayName));
  let rank = 0;
  let prevCount = null;
  const entries = sorted.map((e, i) => {
    if (e.eatenCount !== prevCount) { rank = i + 1; prevCount = e.eatenCount; } // competition ranking: 1, 2, 2, 4
    const { updatedAt, ...pub } = e;
    return { rank, ...pub };
  });
  const recent = [...sorted]
    .filter((e) => e.updatedAt)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, 8)
    .map((e) => ({ displayName: e.displayName, guest: e.guest, eatenCount: e.eatenCount, lastActiveAt: e.lastActiveAt }));
  return { totalPlaces: total, entries, recent, updatedAt: new Date().toISOString() };
}

async function leaderboardSync(req, res) {
  if (leaderboardRateLimited(req)) return sendJson(res, 429, { error: 'rate_limited', message: 'Slow down a bit — try again in a minute.' });
  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendJson(res, err.message === 'body_too_large' ? 413 : 400, { error: err.message }); }
  const identity = leaderboardKey(req, body);
  if (!identity) return sendJson(res, 401, { error: 'identity_required', message: 'Sign in with Gmail, or send a guest token.' });
  const displayName = String(body.displayName || '').replace(/[<>\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!displayName) return sendJson(res, 400, { error: 'display_name_required', message: 'Pick a display name for the leaderboard.' });
  if (!Array.isArray(body.eatenPlaceIds)) return sendJson(res, 400, { error: 'eaten_place_ids_required' });
  if (body.eatenPlaceIds.length > LEADERBOARD_MAX_IDS) return sendJson(res, 400, { error: 'too_many_place_ids', max: LEADERBOARD_MAX_IDS });
  const { ids, total } = validPlaceIds();
  const eatenPlaceIds = [...new Set(body.eatenPlaceIds.filter((id) => typeof id === 'string' && ids.has(id)))];
  const ignored = body.eatenPlaceIds.length - eatenPlaceIds.length;
  const lastActiveAt = typeof body.lastActiveAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(body.lastActiveAt)
    ? body.lastActiveAt.slice(0, 10) : null;
  const existing = leaderboardStore.get(identity.key);
  const now = new Date().toISOString();
  leaderboardStore.put(identity.key, {
    displayName,
    guest: identity.guest,
    eatenPlaceIds,
    lastActiveAt,
    // Keep the original join time; updatedAt only moves when the count or
    // name actually changes, so tie-breaking rewards reaching a count first.
    joinedAt: existing ? existing.joinedAt : now,
    updatedAt: existing && existing.displayName === displayName
      && JSON.stringify(existing.eatenPlaceIds) === JSON.stringify(eatenPlaceIds)
      ? existing.updatedAt : now,
  });
  return sendJson(res, 200, {
    ok: true,
    entry: { displayName, guest: identity.guest, eatenCount: eatenPlaceIds.length, totalPlaces: total, ignoredPlaceIds: ignored },
    leaderboard: publicLeaderboard(),
  });
}

async function leaderboardOptOut(req, res) {
  if (leaderboardRateLimited(req)) return sendJson(res, 429, { error: 'rate_limited' });
  let body = {};
  try { body = await readJsonBody(req); } catch { /* empty body is fine for signed-in users */ }
  const identity = leaderboardKey(req, body);
  if (!identity) return sendJson(res, 401, { error: 'identity_required' });
  const removed = leaderboardStore.remove(identity.key);
  return sendJson(res, 200, { ok: true, removed, leaderboard: publicLeaderboard() });
}

async function leaderboardMe(req, res) {
  let body = {};
  try { body = await readJsonBody(req); } catch { /* see opt-out */ }
  const identity = leaderboardKey(req, body);
  if (!identity) return sendJson(res, 200, { optedIn: false });
  const entry = leaderboardStore.get(identity.key);
  if (!entry) return sendJson(res, 200, { optedIn: false, guest: identity.guest });
  return sendJson(res, 200, {
    optedIn: true,
    guest: identity.guest,
    displayName: entry.displayName,
    eatenCount: Array.isArray(entry.eatenPlaceIds) ? entry.eatenPlaceIds.length : 0,
  });
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, APP_URL);
  const { pathname } = url;
  try {
    if (pathname === '/healthz') return sendJson(res, 200, { ok: true });
    if (pathname === '/api/config') {
      return sendJson(res, 200, {
        authEnabled: AUTH_ENABLED,
        previewMode: !AUTH_ENABLED,
        mapsApiKey: GOOGLE_MAPS_API_KEY || null,
        user: readSession(req),
      });
    }
    if (pathname === '/api/me') {
      const user = readSession(req);
      return sendJson(res, 200, { authEnabled: AUTH_ENABLED, previewMode: !AUTH_ENABLED, user });
    }
    if (pathname === '/api/places') {
      if (!requireAuth(req, res)) return;
      const data = readJson('places.json', { places: [] });
      return sendJson(res, 200, data);
    }
    if (pathname === '/api/creators') {
      if (!requireAuth(req, res)) return;
      return sendJson(res, 200, readJson('creators.json', { creators: [] }));
    }
    if (pathname === '/api/feed') {
      if (!requireAuth(req, res)) return;
      const items = await fetchFeed();
      return sendJson(res, 200, { items: items.slice(0, 30), fetchedAt: new Date(feedCache.at || Date.now()).toISOString() });
    }
    // Leaderboard is public to view (that's the point); writes are opt-in.
    if (pathname === '/api/leaderboard' && req.method === 'GET') {
      return sendJson(res, 200, publicLeaderboard());
    }
    if (pathname === '/api/leaderboard/sync' && req.method === 'POST') return await leaderboardSync(req, res);
    if (pathname === '/api/leaderboard/opt-out' && (req.method === 'POST' || req.method === 'DELETE')) return await leaderboardOptOut(req, res);
    if (pathname === '/api/leaderboard/me' && req.method === 'POST') return await leaderboardMe(req, res);
    if (pathname === '/auth/google') return authStart(req, res);
    if (pathname === '/auth/google/callback') return await authCallback(req, res, url);
    if (pathname === '/auth/logout') {
      return redirect(res, '/', { 'Set-Cookie': cookie(SESSION_COOKIE, '', 0) });
    }
    if (pathname.startsWith('/api/') || pathname.startsWith('/auth/')) {
      return sendJson(res, 404, { error: 'not_found' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      return res.end('Method not allowed');
    }
    return serveStatic(req, res, pathname);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: 'server_error' });
  }
});

server.listen(PORT, () => {
  console.log(`Singapore Food Finder listening on :${PORT} (auth ${AUTH_ENABLED ? 'enabled' : 'preview mode — set Google OAuth env vars'}, maps ${GOOGLE_MAPS_API_KEY ? 'Google Maps' : 'OpenStreetMap fallback'})`);
});
