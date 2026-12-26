'use strict';
/*
 * Singapore Food Finder — zero-dependency Node server.
 *
 * - Serves the static frontend from /public
 * - Google (Gmail) OAuth 2.0 authorization-code sign-in, signed httpOnly cookie
 * - JSON APIs: /api/config, /api/me, /api/places, /api/creators, /api/feed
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
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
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
