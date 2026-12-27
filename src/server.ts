/*
 * Singapore Food Finder — zero-dependency Node server (TypeScript, ESM).
 *
 * - Serves the static frontend from /public
 * - Google (Gmail) OAuth 2.0 authorization-code sign-in with PKCE (S256),
 *   signed httpOnly cookie session
 * - JSON APIs: /api/config, /api/me, /api/places, /api/creators, /api/feed,
 *   /api/leaderboard (opt-in public ranking by places eaten; see below),
 *   /api/eaten (signed-in user's own check-offs, synced across devices)
 * - Security headers (incl. a strict CSP) on every response, per-IP rate
 *   limits on auth / API reads / API writes, traversal-proof static files.
 *
 * Durable per-user data (leaderboard entries + eaten docs) lives in ONE
 * JSON file — see "durable store" below. Env: APP_DATA_PATH (preferred;
 * point it at a Railway volume, e.g. /data/app-data.json), falling back to
 * the older LEADERBOARD_DATA_PATH, then os.tmpdir() for local dev.
 * - /api/feed pulls creator RSS feeds live (cached), falling back to
 *   data/latest.json (refreshed daily by GitHub Actions) on any failure.
 *
 * Auth behaviour:
 * - If GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / SESSION_SECRET are set,
 *   the data APIs require a signed-in session.
 * - If they are not set, the app runs in an open "preview" mode and the
 *   landing page clearly says sign-in is being set up. No fake login.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { isRecord } from './shared/types.js';
import type {
  ConfigResponse,
  Creator,
  CreatorsFile,
  EatenDoc,
  EatenEntry,
  FeedItem,
  HalalStatus,
  LeaderboardEntryStored,
  MeResponse,
  Mention,
  Place,
  PlacesFile,
  Platform,
  PriceBand,
  PublicLeaderboard,
  Region,
  SessionUser,
} from './shared/types.js';

// Compiled output is dist/server.js, so the repo root is one level up.
// public/ and data/ resolve from there in both dev (build then run) and
// production; .env is read from the repo root too.
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');

// Tiny .env loader for local dev (Railway injects real env vars).
(function loadDotEnv(): void {
  try {
    const text = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    for (const line of text.split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      const key = m?.[1];
      const value = m?.[2];
      if (key !== undefined && value !== undefined && !(key in process.env)) {
        process.env[key] = value.replace(/^["']|["']$/g, '');
      }
    }
  } catch {
    /* no .env file — fine */
  }
})();

function parsePort(raw: string | undefined): number {
  const n = Number(raw || 3000);
  if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  console.warn(`Ignoring invalid PORT ${JSON.stringify(raw)} — using 3000.`);
  return 3000;
}

const PORT = parsePort(process.env.PORT);

function parseAppUrl(raw: string | undefined): string {
  const candidate = (raw || `http://localhost:${PORT}`).replace(/\/+$/, '');
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('bad scheme');
    return candidate;
  } catch {
    console.warn(`Ignoring invalid APP_URL ${JSON.stringify(raw)} — using http://localhost:${PORT}.`);
    return `http://localhost:${PORT}`;
  }
}

const APP_URL = parseAppUrl(process.env.APP_URL);
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY || '';
const AUTH_ENABLED = Boolean(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && SESSION_SECRET);
const IS_HTTPS = APP_URL.startsWith('https://');
const SESSION_COOKIE = 'sff_session';
const STATE_COOKIE = 'sff_oauth_state';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

if (AUTH_ENABLED && SESSION_SECRET.length < 32) {
  // Warn, don't refuse to start: breaking an existing deploy over this
  // would be worse. `openssl rand -hex 32` gives a good one.
  console.warn(
    'SESSION_SECRET is shorter than 32 characters — use a long random value (e.g. `openssl rand -hex 32`).',
  );
}
if (AUTH_ENABLED && !IS_HTTPS && !APP_URL.includes('localhost') && !APP_URL.includes('127.0.0.1')) {
  console.warn('APP_URL is not https:// — session cookies will not get the Secure attribute.');
}

// ---------- security headers ----------
// SHA-256 of the exact inline theme script in public/index.html (the only
// inline script; everything else is an external file). If that script's
// text changes, recompute: base64(sha256(script text between the tags)).
// script-src deliberately has no 'unsafe-inline'/'unsafe-eval'.
// - Google Maps JS bootstraps from maps.googleapis.com and loads modules
//   from maps.gstatic.com; tiles/images come from *.googleapis.com,
//   *.ggpht.com and maps.gstatic.com; it injects inline styles (hence
//   style-src 'unsafe-inline') and a Roboto stylesheet from
//   fonts.googleapis.com / fonts.gstatic.com.
// - Leaflet fallback (no Maps key): JS/CSS + marker images from unpkg.com,
//   tiles from *.tile.openstreetmap.org.
// - Google profile pictures: *.googleusercontent.com. Favicon: data: SVG.
// - privacy.html has an inline <style> block, covered by style-src above.
const INLINE_THEME_SCRIPT_HASH = 'sha256-Y9CY6MN3j9QSJviHqY44riDuhpPX74gxx0EPXlsoCSo=';
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  `script-src 'self' '${INLINE_THEME_SCRIPT_HASH}' https://maps.googleapis.com https://maps.gstatic.com https://unpkg.com`,
  "style-src 'self' 'unsafe-inline' https://unpkg.com https://fonts.googleapis.com",
  "img-src 'self' data: https://maps.gstatic.com https://*.googleapis.com https://*.ggpht.com https://*.googleusercontent.com https://*.tile.openstreetmap.org https://unpkg.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "connect-src 'self' https://maps.googleapis.com",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "manifest-src 'self'",
  "worker-src 'self' blob:",
].join('; ');

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'geolocation=(self), camera=(), microphone=(), payment=(), fullscreen=(self)',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Permitted-Cross-Domain-Policies': 'none',
  // HSTS only over HTTPS: sending it from a plain-http origin is ignored
  // by browsers anyway, and could pin a local dev host to https.
  ...(IS_HTTPS ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
};

function applySecurityHeaders(res: http.ServerResponse): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
}

// Creator feeds verified to return RSS XML (tested 2026-12-26).
// SethLui / DanielFoodDiary / Ladyironchef feeds sit behind bot checks and
// Miss Tam Chiak publishes no feed, so they are credited via place sources
// instead of the live feed. See README.
interface FeedSource {
  creator: string;
  platform: Platform;
  url: string;
}
const FEEDS: FeedSource[] = [
  // YouTube channel RSS (verified channel IDs; no API key needed).
  {
    creator: 'Eatbook',
    platform: 'youtube',
    url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC9YZFtyku73zkyXx1a8Ez-g',
  },
  {
    creator: 'Get Fed',
    platform: 'youtube',
    url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UCN4KjsqbovLvPiAnyp64mIQ',
  },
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

// ---------- untrusted-JSON narrowing helpers ----------
function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}
function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
const PLATFORMS: readonly Platform[] = ['instagram', 'youtube', 'tiktok', 'article', 'facebook'];
function asPlatform(value: unknown): Platform | null {
  return PLATFORMS.find((p) => p === value) ?? null;
}
function asLiteral<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return allowed.find((a) => a === value) ?? null;
}
const REGIONS: readonly Region[] = ['Central', 'East', 'West', 'North', 'North-East'];
const PRICE_BANDS: readonly PriceBand[] = ['$', '$$', '$$$', 'unknown'];
const HALAL_STATUSES: readonly HalalStatus[] = ['yes', 'unknown'];
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

// ---------- data files (committed JSON, still validated) ----------
function readDataJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8')) as unknown;
  } catch {
    return null;
  }
}

function normaliseMention(raw: unknown): Mention | null {
  if (!isRecord(raw)) return null;
  const platform = asPlatform(raw.platform);
  const url = asString(raw.url);
  if (!platform || !isHttpUrl(url)) return null;
  return {
    creator: asString(raw.creator),
    platform,
    title: asString(raw.title),
    url,
    date: asNullableString(raw.date),
  };
}

function normalisePlace(raw: unknown): Place | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  const name = asString(raw.name);
  const lat = asFiniteNumber(raw.lat);
  const lng = asFiniteNumber(raw.lng);
  const region = asLiteral(raw.region, REGIONS);
  if (!id || !name || lat === null || lng === null || region === null) return null;
  return {
    id,
    name,
    dish: asString(raw.dish),
    area: asString(raw.area),
    region,
    address: asString(raw.address),
    lat,
    lng,
    priceBand: asLiteral(raw.priceBand, PRICE_BANDS) ?? 'unknown',
    tags: Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string') : [],
    halal: asLiteral(raw.halal, HALAL_STATUSES) ?? 'unknown',
    dateAdded: asString(raw.dateAdded),
    coordAccuracy: asString(raw.coordAccuracy),
    mentions: Array.isArray(raw.mentions)
      ? raw.mentions.map(normaliseMention).filter((m): m is Mention => m !== null)
      : [],
    matchKey: asString(raw.matchKey),
  };
}

function loadPlaces(): PlacesFile {
  const parsed = readDataJson('places.json');
  if (!isRecord(parsed) || !Array.isArray(parsed.places)) return { places: [] };
  return { places: parsed.places.map(normalisePlace).filter((p): p is Place => p !== null) };
}

function normaliseCreator(raw: unknown): Creator | null {
  if (!isRecord(raw)) return null;
  const name = asString(raw.name);
  if (!name) return null;
  return {
    name,
    blurb: asString(raw.blurb),
    url: asString(raw.url),
    instagram: asNullableString(raw.instagram),
    youtube: asNullableString(raw.youtube),
    youtubeChannelId: asNullableString(raw.youtubeChannelId),
    youtubeHandle: asNullableString(raw.youtubeHandle),
    tiktok: asNullableString(raw.tiktok),
  };
}

function loadCreators(): CreatorsFile {
  const parsed = readDataJson('creators.json');
  if (!isRecord(parsed) || !Array.isArray(parsed.creators)) return { creators: [] };
  return { creators: parsed.creators.map(normaliseCreator).filter((c): c is Creator => c !== null) };
}

function normaliseFeedItem(raw: unknown): FeedItem | null {
  if (!isRecord(raw)) return null;
  const platform = asPlatform(raw.platform);
  const title = asString(raw.title);
  const url = asString(raw.url);
  if (!platform || !title || !isHttpUrl(url)) return null;
  return {
    creator: asString(raw.creator),
    platform,
    title,
    url,
    date: asNullableString(raw.date),
    summary: asString(raw.summary),
  };
}

function loadLatestItems(): FeedItem[] {
  const parsed = readDataJson('latest.json');
  if (!isRecord(parsed) || !Array.isArray(parsed.items)) return [];
  return parsed.items.map(normaliseFeedItem).filter((i): i is FeedItem => i !== null);
}

// Places/creators change only when data/ changes (a deploy/refresh commit
// restarts the process), so parse + serialise once and reuse the bytes and
// ETag. The mtime check keeps local data edits working without a restart.
interface DataPayload<T> {
  value: T;
  body: Buffer;
  etag: string;
}
function makePayload<T>(value: T): DataPayload<T> {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  return { value, body, etag: etagFor(body) };
}
function dataMtimeMs(file: string): number {
  try {
    return fs.statSync(path.join(DATA_DIR, file)).mtimeMs;
  } catch {
    return 0; // missing file: loader returns the empty shape
  }
}
let placesCache: { mtimeMs: number; payload: DataPayload<PlacesFile> } | null = null;
function placesPayload(): DataPayload<PlacesFile> {
  const mtimeMs = dataMtimeMs('places.json');
  if (!placesCache || placesCache.mtimeMs !== mtimeMs) {
    placesCache = { mtimeMs, payload: makePayload(loadPlaces()) };
  }
  return placesCache.payload;
}
let creatorsCache: { mtimeMs: number; payload: DataPayload<CreatorsFile> } | null = null;
function creatorsPayload(): DataPayload<CreatorsFile> {
  const mtimeMs = dataMtimeMs('creators.json');
  if (!creatorsCache || creatorsCache.mtimeMs !== mtimeMs) {
    creatorsCache = { mtimeMs, payload: makePayload(loadCreators()) };
  }
  return creatorsCache.payload;
}

// ---------- response helpers ----------
// Compression + conditional requests in one place. Text/JSON bodies over
// 1 KB are brotli- (preferred) or gzip-encoded when Accept-Encoding allows
// — /api/places drops from ~141 KB to ~22 KB (br) / ~29 KB (gzip), which
// is the single biggest load-time win on mobile data. Compressed variants
// are memoised by ETag (bodies repeat: static assets, places/creators), so
// the sync zlib cost is paid once per distinct body, not per request.
// ETags are per-encoding (strong ETags must differ between representations
// that differ byte-wise): identity "abc", brotli "abc-br", gzip "abc-gzip".
const COMPRESSIBLE_TYPE = /^(text\/|application\/json|application\/manifest\+json|image\/svg\+xml)/;
const MIN_COMPRESS_BYTES = 1024;
type ContentEncoding = 'br' | 'gzip';
const compressedCache = new Map<string, Buffer>();

function negotiateEncoding(req: http.IncomingMessage): ContentEncoding | null {
  const header = req.headers['accept-encoding'];
  if (!header) return null;
  const quality = new Map<string, number>();
  for (const part of (Array.isArray(header) ? header.join(',') : header).split(',')) {
    const [tokenRaw, ...params] = part.split(';');
    const token = (tokenRaw || '').trim().toLowerCase();
    if (!token) continue;
    let q = 1;
    for (const param of params) {
      const m = param.trim().match(/^q=([0-9.]+)$/);
      if (m?.[1] !== undefined) q = Number(m[1]);
    }
    quality.set(token, q);
  }
  const accepted = (token: ContentEncoding): boolean => (quality.get(token) ?? quality.get('*') ?? 0) > 0;
  if (accepted('br')) return 'br';
  if (accepted('gzip')) return 'gzip';
  return null;
}

function compressBody(body: Buffer, encoding: ContentEncoding, cacheKey: string): Buffer {
  const key = `${cacheKey}:${encoding}`;
  const hit = compressedCache.get(key);
  if (hit) return hit;
  const compressed =
    encoding === 'br'
      ? zlib.brotliCompressSync(body, {
          params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
        })
      : zlib.gzipSync(body, { level: 6 });
  if (compressedCache.size > 64) compressedCache.clear();
  compressedCache.set(key, compressed);
  return compressed;
}

interface SendOptions {
  cacheControl?: string;
  etag?: string;
  lastModified?: Date;
}

function sendBuffer(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  body: Buffer,
  contentType: string,
  options: SendOptions = {},
): void {
  if (res.destroyed || res.writableEnded) return;
  const cacheControl = options.cacheControl ?? 'no-store';
  const compressible = COMPRESSIBLE_TYPE.test(contentType);
  const encoding = compressible && body.length >= MIN_COMPRESS_BYTES ? negotiateEncoding(req) : null;
  const etag = options.etag
    ? encoding
      ? options.etag.replace(/"$/, `-${encoding}"`)
      : options.etag
    : undefined;
  const headers: http.OutgoingHttpHeaders = { 'Cache-Control': cacheControl };
  // Vary whenever the response could differ by Accept-Encoding, so caches
  // never serve a brotli body to a gzip-only (or identity) client.
  if (compressible) headers.Vary = 'Accept-Encoding';
  if (etag) headers.ETag = etag;
  if (options.lastModified) headers['Last-Modified'] = options.lastModified.toUTCString();
  if (
    etag &&
    status === 200 &&
    (req.method === 'GET' || req.method === 'HEAD') &&
    isNotModified(req, etag, options.lastModified?.getTime() ?? 0)
  ) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const outBody = encoding ? compressBody(body, encoding, etag ?? contentType) : body;
  headers['Content-Type'] = contentType;
  headers['Content-Length'] = outBody.length;
  if (encoding) headers['Content-Encoding'] = encoding;
  res.writeHead(status, headers);
  // HEAD responses carry headers only.
  res.end(req.method === 'HEAD' ? undefined : outBody);
}

function sendJson(res: http.ServerResponse, status: number, obj: unknown, options: SendOptions = {}): void {
  sendBuffer(
    res.req,
    res,
    status,
    Buffer.from(JSON.stringify(obj), 'utf8'),
    'application/json; charset=utf-8',
    options,
  );
}

function sendText(res: http.ServerResponse, status: number, text: string): void {
  sendBuffer(res.req, res, status, Buffer.from(text, 'utf8'), 'text/plain; charset=utf-8');
}

function redirect(
  res: http.ServerResponse,
  location: string,
  extraHeaders: http.OutgoingHttpHeaders = {},
): void {
  if (res.destroyed || res.writableEnded) return;
  // All redirect targets in this server are fixed local paths (or the
  // Google auth URL built from constants) — never user input, so there
  // is no open-redirect surface. no-store: several set cookies.
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...extraHeaders });
  res.end();
}

function parseCookies(req: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    const rawValue = part.slice(i + 1).trim();
    try {
      out[name] = decodeURIComponent(rawValue);
    } catch {
      out[name] = rawValue; // malformed % escape — keep raw; signature checks will reject it
    }
  }
  return out;
}

function cookie(name: string, value: string, maxAgeSec: number): string {
  // Note: no __Host- prefix. It would require renaming the cookie only
  // when IS_HTTPS, so the name would differ between local dev and prod
  // and every existing prod session would be invalidated on deploy.
  // HttpOnly + SameSite=Lax + Path=/ + Secure-when-https already cover
  // the practical risks here.
  const bits = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (IS_HTTPS) bits.push('Secure');
  return bits.join('; ');
}

function sign(payloadB64: string): string {
  return crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function makeSession(user: SessionUser): string {
  const payload = Buffer.from(JSON.stringify({ ...user, exp: Date.now() + SESSION_TTL_MS })).toString(
    'base64url',
  );
  return `${payload}.${sign(payload)}`;
}

function readSession(req: http.IncomingMessage): SessionUser | null {
  if (!AUTH_ENABLED) return null;
  const raw = parseCookies(req)[SESSION_COOKIE];
  if (!raw || raw.length > 8192) return null;
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!sig || !timingSafeStringEqual(sig, sign(payload))) return null;
  try {
    const data: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!isRecord(data)) return null;
    const exp = asFiniteNumber(data.exp);
    if (exp === null || exp < Date.now()) return null;
    const email = asString(data.email);
    if (!email) return null;
    return { name: asString(data.name), email, picture: asString(data.picture) };
  } catch {
    return null;
  }
}

function requireAuth(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if (!AUTH_ENABLED) return true; // preview mode until OAuth is configured
  if (readSession(req)) return true;
  sendJson(res, 401, {
    error: 'sign_in_required',
    message: 'Please sign in with Gmail to see the food map.',
  });
  return false;
}

// ---------- rate limiting ----------
// Per-IP sliding windows. Behind Railway's proxy the client IP is the
// first x-forwarded-for hop; direct local requests fall back to the
// socket address. (If this ever runs without a trusted proxy in front,
// x-forwarded-for is spoofable and limits become advisory only.)
const RATE_WINDOW_MS = 60 * 1000;
const rateBuckets = new Map<string, number[]>();
let lastRatePrune = 0;

function clientIp(req: http.IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
  return first || req.socket.remoteAddress || 'unknown';
}

function pruneRateBuckets(now: number): void {
  lastRatePrune = now;
  for (const [key, hits] of rateBuckets) {
    const fresh = hits.filter((t) => now - t < RATE_WINDOW_MS);
    if (fresh.length) rateBuckets.set(key, fresh);
    else rateBuckets.delete(key);
  }
}

function rateLimited(req: http.IncomingMessage, bucket: string, limit: number): boolean {
  const now = Date.now();
  // Bounded memory: prune expired buckets periodically (and if the map
  // somehow grows huge between prunes), instead of clearing everything.
  if (now - lastRatePrune > RATE_WINDOW_MS || rateBuckets.size > 5000) pruneRateBuckets(now);
  const key = `${bucket}:${clientIp(req)}`;
  const hits = (rateBuckets.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (hits.length >= limit) {
    rateBuckets.set(key, hits);
    return true;
  }
  hits.push(now);
  rateBuckets.set(key, hits);
  return false;
}

function sendRateLimited(res: http.ServerResponse): void {
  res.setHeader('Retry-After', '60');
  sendJson(res, 429, { error: 'rate_limited', message: 'Slow down a bit — try again in a minute.' });
}

// ---------- outbound fetch with a size cap ----------
// Feed and OAuth responses are read with a hard byte cap so a hostile or
// broken upstream cannot exhaust memory with an endless body.
async function readResponseTextCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader: ReadableStreamDefaultReader<Uint8Array> = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    // Stream reads are inherently sequential.
    // oxlint-disable-next-line no-await-in-loop
    const { done, value } = await reader.read();
    if (done || value === undefined) break;
    total += value.byteLength;
    if (total > maxBytes) {
      void reader.cancel().catch(() => undefined);
      throw new Error('response_too_large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// ---------- RSS ----------
function safeCodePoint(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n > 0x10ffff) return '';
  return String.fromCodePoint(n);
}

function decodeEntities(s: string): string {
  return (s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_match: string, n: string) => safeCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_match: string, n: string) => safeCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRss(xml: string, creator: string, platform: Platform = 'article'): FeedItem[] {
  const items: FeedItem[] = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/g) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/g) || [];
  for (const block of blocks.slice(0, 12)) {
    const pick = (tag: string): string => {
      const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
      return m?.[1] !== undefined ? decodeEntities(m[1]) : '';
    };
    let link = pick('link');
    if (!link) {
      const m = block.match(/<link[^>]*href="([^"]+)"/i);
      if (m?.[1] !== undefined) link = decodeEntities(m[1]);
    }
    const title = pick('title');
    // Only http(s) links ever reach the client — javascript:, data: and
    // friends are dropped here, not just escaped later.
    if (!title || !isHttpUrl(link)) continue;
    const dateRaw = pick('pubDate') || pick('published') || pick('updated') || pick('dc:date');
    const date = dateRaw && !Number.isNaN(Date.parse(dateRaw)) ? new Date(dateRaw).toISOString() : null;
    items.push({ creator, platform, title, url: link, date, summary: pick('description').slice(0, 220) });
  }
  return items;
}

const FEED_MAX_BYTES = 2 * 1024 * 1024;
let feedCache: { at: number; items: FeedItem[] | null } = { at: 0, items: null };

async function fetchFeed(): Promise<FeedItem[]> {
  if (feedCache.items && Date.now() - feedCache.at < 30 * 60 * 1000) return feedCache.items;
  // URL allowlist is the fixed FEEDS list above — no user input reaches
  // these fetches, so there is no SSRF surface.
  const results = await Promise.allSettled(
    FEEDS.map(async (feed) => {
      const res = await fetch(feed.url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; SingaporeFoodFinder/1.0; +creator-credit aggregator)',
          Accept: 'application/rss+xml, application/xml, text/xml',
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await readResponseTextCapped(res, FEED_MAX_BYTES);
      if (!/<(rss|feed)[\s>]/.test(xml)) throw new Error('not a feed');
      return parseRss(xml, feed.creator, feed.platform);
    }),
  );
  const items = results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  items.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  if (items.length) {
    feedCache = { at: Date.now(), items };
    return items;
  }
  // Live fetch failed everywhere — serve the committed snapshot.
  return loadLatestItems();
}

// ---------- static files ----------
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

// Cache-busting: index.html is served no-cache (revalidated every load)
// with its CSS/JS URLs stamped ?v=<content-hash> (see stampAssetUrls).
// A deploy that changes any asset therefore changes the URLs in the very
// next HTML response, so a phone can never pair new HTML with cached old
// CSS/JS again (the 2026-12-27 de-cramp incident: footer picker from new
// HTML + header swatches/dead taps from hour-old cached assets).
// Stamping at serve time (hash computed once at startup; deploys restart
// the process) beats build-time stamping: it also covers styles.css-only
// changes and can never drift from the files actually on disk.
const VERSIONED_ASSETS = ['styles.css', 'theme.js', 'app.js', 'eaten.js', 'leaderboard.js'] as const;
const ASSET_VERSION: string = (() => {
  const hash = crypto.createHash('sha256');
  for (const name of VERSIONED_ASSETS) {
    try {
      hash.update(name);
      hash.update(fs.readFileSync(path.join(PUBLIC_DIR, name)));
    } catch {
      hash.update('missing');
    }
  }
  return hash.digest('hex').slice(0, 12);
})();

function stampAssetUrls(html: string): string {
  return html.replace(
    new RegExp(`(href|src)="/(${VERSIONED_ASSETS.join('|').replaceAll('.', '\\.')})(\\?v=[^"]*)?"`, 'g'),
    `$1="/$2?v=${ASSET_VERSION}"`,
  );
}

function etagFor(body: Buffer): string {
  return `"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
}

// Conditional requests: If-None-Match wins over If-Modified-Since
// (RFC 9110). Weak comparison: strip any W/ prefix before comparing.
function isNotModified(req: http.IncomingMessage, etag: string, mtimeMs: number): boolean {
  const ifNoneMatch = req.headers['if-none-match'];
  if (ifNoneMatch) {
    return ifNoneMatch
      .split(',')
      .map((tag) => tag.trim().replace(/^W\//, ''))
      .some((tag) => tag === '*' || tag === etag);
  }
  const ifModifiedSince = req.headers['if-modified-since'];
  if (ifModifiedSince) {
    const since = Date.parse(ifModifiedSince);
    // HTTP dates have one-second resolution; compare at that grain.
    if (!Number.isNaN(since) && mtimeMs > 0) return Math.floor(mtimeMs / 1000) <= Math.floor(since / 1000);
  }
  return false;
}

function serveStatic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  searchParams: URLSearchParams,
): void {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendText(res, 400, 'Bad request');
    return;
  }
  if (decoded.includes('\0')) {
    sendText(res, 400, 'Bad request');
    return;
  }
  const rel =
    decoded === '/' ? 'index.html' : decoded === '/privacy' ? 'privacy.html' : decoded.replace(/^\/+/, '');
  // Dotfiles/dot-directories are never served (.env, .git, ...), and any
  // ".." segment dies here too. data/ lives outside PUBLIC_DIR and is
  // unreachable by construction (see the containment check below).
  if (rel.split('/').some((segment) => segment.startsWith('.'))) {
    sendText(res, 404, 'Not found');
    return;
  }
  const file = path.resolve(PUBLIC_DIR, rel);
  // Separator-boundary containment: a plain startsWith(PUBLIC_DIR) would
  // also match a sibling like "public-evil/".
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    sendText(res, 404, 'Not found');
    return;
  }
  const contentType = MIME[path.extname(file).toLowerCase()];
  if (!contentType) {
    sendText(res, 404, 'Not found');
    return;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    sendText(res, 404, 'Not found');
    return;
  }
  if (!stat.isFile()) {
    sendText(res, 404, 'Not found');
    return;
  }
  // Cache policy (see ASSET_VERSION above):
  // - HTML: no-cache — stored but revalidated every load (cheap 304 via
  //   ETag), so deploys take effect on the next visit.
  // - CSS/JS at the current ?v=<hash> URL: immutable for a year; the URL
  //   changes whenever content does. The same files unversioned or at a
  //   stale version: no-cache + ETag, so they can never be served stale
  //   from a browser cache (e.g. an old bookmarked HTML shell).
  // - Icons/manifest/other: one day, revalidatable via ETag.
  const isHtml = rel.endsWith('.html');
  const isVersionedAsset = (VERSIONED_ASSETS as readonly string[]).includes(rel);
  const cacheControl = isHtml
    ? 'no-cache'
    : isVersionedAsset
      ? searchParams.get('v') === ASSET_VERSION
        ? 'public, max-age=31536000, immutable'
        : 'no-cache'
      : 'public, max-age=86400';
  let body: Buffer;
  try {
    body = fs.readFileSync(file);
  } catch {
    sendText(res, 404, 'Not found');
    return;
  }
  if (rel === 'index.html') body = Buffer.from(stampAssetUrls(body.toString('utf8')), 'utf8');
  sendBuffer(req, res, 200, body, contentType, {
    cacheControl,
    etag: etagFor(body),
    lastModified: stat.mtime,
  });
}

// ---------- auth (Google OAuth 2.0 + PKCE) ----------
// The state cookie carries "state.code_verifier": both are base64url
// (no dots), the cookie is httpOnly, and the pair is single-use because
// the callback always clears it. PKCE S256 binds the authorization code
// to this browser even if the code leaks.
function authStart(res: http.ServerResponse): void {
  if (!AUTH_ENABLED) {
    redirect(res, '/?auth=setup');
    return;
  }
  const state = crypto.randomBytes(24).toString('base64url');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: `${APP_URL}/auth/google/callback`,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  redirect(res, `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`, {
    'Set-Cookie': cookie(STATE_COOKIE, `${state}.${codeVerifier}`, 600),
  });
}

async function authCallback(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const clearState = cookie(STATE_COOKIE, '', 0);
  if (!AUTH_ENABLED) {
    redirect(res, '/?auth=setup');
    return;
  }
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const stateCookie = parseCookies(req)[STATE_COOKIE] || '';
  const dot = stateCookie.indexOf('.');
  const expectedState = dot > 0 ? stateCookie.slice(0, dot) : '';
  const codeVerifier = dot > 0 ? stateCookie.slice(dot + 1) : '';
  if (
    url.searchParams.get('error') ||
    !code ||
    !state ||
    !expectedState ||
    !timingSafeStringEqual(state, expectedState) ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(codeVerifier)
  ) {
    redirect(res, '/?auth=error', { 'Set-Cookie': clearState });
    return;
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
        code_verifier: codeVerifier,
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!tokenRes.ok) throw new Error(`token exchange HTTP ${tokenRes.status}`);
    const tokens: unknown = JSON.parse(await readResponseTextCapped(tokenRes, 64 * 1024)) as unknown;
    const accessToken = isRecord(tokens) ? asString(tokens.access_token) : '';
    if (!accessToken) throw new Error('token response missing access_token');
    const infoRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!infoRes.ok) throw new Error(`userinfo HTTP ${infoRes.status}`);
    const info: unknown = JSON.parse(await readResponseTextCapped(infoRes, 64 * 1024)) as unknown;
    if (!isRecord(info)) throw new Error('userinfo response not an object');
    const email = asString(info.email);
    if (!email || info.email_verified === false) throw new Error('email not verified');
    const picture = asString(info.picture);
    const session = makeSession({
      name: asString(info.name),
      email,
      // Only https profile pictures are stored/rendered (CSP img-src
      // would block anything else anyway).
      picture: picture.startsWith('https://') ? picture : '',
    });
    redirect(res, '/#app', {
      'Set-Cookie': [cookie(SESSION_COOKIE, session, SESSION_TTL_MS / 1000), clearState],
    });
  } catch (err) {
    console.error('Google sign-in failed:', err instanceof Error ? err.message : String(err));
    redirect(res, '/?auth=error', { 'Set-Cookie': clearState });
  }
}

// ---------- durable store (leaderboard + eaten) ----------
// One JSON file holds both kinds of per-user data:
//   { version: 2,
//     leaderboard: { entries: { [internalKey]: entry } },
//     eaten:       { users:   { [internalKey]: { doc, updatedAt } } } }
// Internal keys are hashes (see leaderboardKey / eatenKey) — raw emails and
// guest tokens are never written to disk or returned by any API.
//
// Path resolution: APP_DATA_PATH (preferred — on Railway attach a volume
// and set APP_DATA_PATH=/data/app-data.json), else the legacy
// LEADERBOARD_DATA_PATH, else os.tmpdir() for local dev (ephemeral: data
// resets on redeploy until a volume path is configured).
// Migration: the old leaderboard-only shape { version: 1, entries: {...} }
// is recognised and upgraded in memory, then written back in the new shape
// on the next persist. If APP_DATA_PATH points at a fresh volume while a
// legacy LEADERBOARD_DATA_PATH file exists, the legacy file is read once
// and migrated. Missing/corrupt files start empty — never crash.
// Everything read back is re-validated/sanitised field by field, so a
// hand-edited or corrupted store cannot inject odd shapes into APIs.
const APP_DATA_PATH =
  process.env.APP_DATA_PATH ||
  process.env.LEADERBOARD_DATA_PATH ||
  path.join(os.tmpdir(), 'singapore-food-finder-app-data.json');
const LEGACY_LEADERBOARD_PATH = process.env.LEADERBOARD_DATA_PATH || null;
const LEADERBOARD_MAX_IDS = 1000;
const LEADERBOARD_MAX_BODY = 64 * 1024;
const EATEN_MAX_ENTRIES = 1000;
const EATEN_MAX_BODY = 256 * 1024;
const STORE_MAX_USERS = 10000;

interface EatenUserRecord {
  doc: EatenDoc;
  updatedAt: string;
}
interface AppData {
  version: 2;
  leaderboard: { entries: Record<string, LeaderboardEntryStored> };
  eaten: { users: Record<string, EatenUserRecord> };
}

function emptyAppData(): AppData {
  return { version: 2, leaderboard: { entries: {} }, eaten: { users: {} } };
}

// Strip markup brackets, C0/C1-style controls, zero-width and bidi
// override characters (display-name spoofing), collapse whitespace.
function sanitiseDisplayName(value: unknown): string {
  const cleaned = asString(value)
    // oxlint-disable-next-line no-control-regex -- stripping controls/bidi is the point
    .replace(/[<>\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 40);
}

function normaliseLeaderboardEntry(raw: unknown): LeaderboardEntryStored | null {
  if (!isRecord(raw)) return null;
  const displayName = sanitiseDisplayName(raw.displayName);
  if (!displayName) return null;
  const epoch = new Date(0).toISOString();
  return {
    displayName,
    guest: raw.guest === true,
    eatenPlaceIds: Array.isArray(raw.eatenPlaceIds)
      ? raw.eatenPlaceIds.filter((id): id is string => typeof id === 'string').slice(0, LEADERBOARD_MAX_IDS)
      : [],
    lastActiveAt: asNullableString(raw.lastActiveAt),
    joinedAt: asString(raw.joinedAt) || epoch,
    updatedAt: asString(raw.updatedAt) || epoch,
  };
}

function normaliseEntries<T>(raw: unknown, normalise: (value: unknown) => T | null): Record<string, T> {
  const out: Record<string, T> = {};
  if (!isRecord(raw)) return out;
  for (const [key, value] of Object.entries(raw).slice(0, STORE_MAX_USERS)) {
    const entry = normalise(value);
    if (entry !== null) out[key] = entry;
  }
  return out;
}

function normaliseAppData(parsed: unknown): AppData | null {
  if (!isRecord(parsed)) return null;
  const data = emptyAppData();
  // Legacy leaderboard-only shape.
  if (isRecord(parsed.entries) && !parsed.leaderboard && !parsed.eaten) {
    data.leaderboard.entries = normaliseEntries(parsed.entries, normaliseLeaderboardEntry);
    return data;
  }
  if (isRecord(parsed.leaderboard)) {
    data.leaderboard.entries = normaliseEntries(parsed.leaderboard.entries, normaliseLeaderboardEntry);
  }
  if (isRecord(parsed.eaten)) {
    data.eaten.users = normaliseEntries(parsed.eaten.users, (raw: unknown): EatenUserRecord | null => {
      if (!isRecord(raw)) return null;
      return {
        doc: normaliseEatenDoc(raw.doc),
        updatedAt: asString(raw.updatedAt) || new Date(0).toISOString(),
      };
    });
  }
  return data;
}

const appStore = ((): { load: () => AppData; persist: () => void } => {
  let cache: AppData | null = null;
  function tryLoad(file: string): AppData | null {
    try {
      return normaliseAppData(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown);
    } catch {
      return null;
    }
  }
  function load(): AppData {
    if (cache) return cache;
    cache = tryLoad(APP_DATA_PATH);
    if (!cache && LEGACY_LEADERBOARD_PATH && LEGACY_LEADERBOARD_PATH !== APP_DATA_PATH) {
      cache = tryLoad(LEGACY_LEADERBOARD_PATH); // one-time migration source
    }
    if (!cache) cache = emptyAppData();
    return cache;
  }
  function persist(): void {
    // Atomic-ish: write a temp file in the same directory, then rename.
    // A failed write (e.g. volume not mounted yet) must not crash a
    // request — in-memory cache keeps serving, next write retries.
    try {
      const dir = path.dirname(APP_DATA_PATH);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = path.join(dir, `.app-data-${process.pid}-${Date.now()}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(cache));
      fs.renameSync(tmp, APP_DATA_PATH);
    } catch (err) {
      console.error('Failed to persist app data:', err instanceof Error ? err.message : String(err));
    }
  }
  return { load, persist };
})();

const leaderboardStore = {
  all: (): LeaderboardEntryStored[] => Object.values(appStore.load().leaderboard.entries),
  get: (key: string): LeaderboardEntryStored | null => appStore.load().leaderboard.entries[key] ?? null,
  put: (key: string, entry: LeaderboardEntryStored): void => {
    appStore.load().leaderboard.entries[key] = entry;
    appStore.persist();
  },
  remove: (key: string): boolean => {
    const entries = appStore.load().leaderboard.entries;
    if (!entries[key]) return false;
    delete entries[key];
    appStore.persist();
    return true;
  },
};

const eatenStore = {
  get: (key: string): EatenDoc => {
    const rec = appStore.load().eaten.users[key];
    return rec?.doc ?? { version: 1, entries: {} };
  },
  put: (key: string, doc: EatenDoc): void => {
    appStore.load().eaten.users[key] = { doc, updatedAt: new Date().toISOString() };
    appStore.persist();
  },
};

function userKeyForEmail(email: string): string {
  return `user:${crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex')}`;
}

interface LeaderboardIdentity {
  key: string;
  guest: boolean;
}

function leaderboardKey(req: http.IncomingMessage, body: unknown): LeaderboardIdentity | null {
  const user = readSession(req);
  if (user && user.email) {
    return { key: userKeyForEmail(user.email), guest: false };
  }
  const token = isRecord(body) && typeof body.guestToken === 'string' ? body.guestToken : '';
  if (/^[A-Za-z0-9_-]{16,128}$/.test(token)) {
    return { key: `guest:${crypto.createHash('sha256').update(token).digest('hex')}`, guest: true };
  }
  return null;
}

// JSON request bodies: capped, content-type checked (when the header is
// present it must be JSON — blocks simple-request CSRF-style posts with
// text/plain), and settled exactly once on end/error/abort/oversize so a
// handler never hangs waiting for a body that will not arrive.
function readJsonBody(req: http.IncomingMessage, maxBody: number = LEADERBOARD_MAX_BODY): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const contentType = req.headers['content-type'];
    if (contentType !== undefined) {
      const mediaType = contentType.split(';')[0]?.trim().toLowerCase() || '';
      if (mediaType !== 'application/json' && !mediaType.endsWith('+json')) {
        req.resume(); // drain and discard so the socket can close cleanly
        reject(new Error('unsupported_media_type'));
        return;
      }
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk: Buffer) => {
      if (settled) return; // oversized: keep draining, discard the rest
      size += chunk.length;
      if (size > maxBody) {
        fail(new Error('body_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        resolve(chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown) : {});
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', (err: Error) => fail(err));
    req.on('close', () => {
      if (!req.complete) fail(new Error('request_aborted'));
    });
  });
}

function sendBodyError(res: http.ServerResponse, err: unknown): void {
  const code = err instanceof Error ? err.message : 'invalid_json';
  const status = code === 'body_too_large' ? 413 : code === 'unsupported_media_type' ? 415 : 400;
  sendJson(res, status, { error: code });
}

function validPlaceIds(): { ids: Set<string>; total: number } {
  const { places } = placesPayload().value;
  return { ids: new Set(places.map((p) => p.id)), total: places.length };
}

interface RankedLeaderboardEntry {
  displayName: string;
  guest: boolean;
  eatenCount: number;
  totalPlaces: number;
  pct: number;
  lastActiveAt: string | null;
  updatedAt: string;
}

function publicLeaderboard(): PublicLeaderboard {
  const { total } = validPlaceIds();
  const sorted: RankedLeaderboardEntry[] = leaderboardStore.all().map((e) => {
    const eatenCount = e.eatenPlaceIds.length;
    return {
      displayName: e.displayName,
      guest: e.guest,
      eatenCount,
      totalPlaces: total,
      pct: total ? Math.round((eatenCount / total) * 100) : 0,
      lastActiveAt: e.lastActiveAt,
      updatedAt: e.updatedAt,
    };
  });
  // Most eaten first; ties go to whoever reached the count first.
  sorted.sort(
    (a, b) =>
      b.eatenCount - a.eatenCount ||
      a.updatedAt.localeCompare(b.updatedAt) ||
      a.displayName.localeCompare(b.displayName),
  );
  let rank = 0;
  let prevCount: number | null = null;
  const entries = sorted.map((e, i) => {
    if (e.eatenCount !== prevCount) {
      rank = i + 1; // competition ranking: 1, 2, 2, 4
      prevCount = e.eatenCount;
    }
    return {
      rank,
      displayName: e.displayName,
      guest: e.guest,
      eatenCount: e.eatenCount,
      totalPlaces: e.totalPlaces,
      pct: e.pct,
      lastActiveAt: e.lastActiveAt,
    };
  });
  const byRecency = [...sorted];
  byRecency.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const recent = byRecency.slice(0, 8).map((e) => ({
    displayName: e.displayName,
    guest: e.guest,
    eatenCount: e.eatenCount,
    lastActiveAt: e.lastActiveAt,
  }));
  return { totalPlaces: total, entries, recent, updatedAt: new Date().toISOString() };
}

async function leaderboardSync(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendBodyError(res, err);
    return;
  }
  const identity = leaderboardKey(req, body);
  if (!identity) {
    sendJson(res, 401, {
      error: 'identity_required',
      message: 'Sign in with Gmail, or send a guest token.',
    });
    return;
  }
  if (!isRecord(body)) {
    sendJson(res, 400, { error: 'invalid_body' });
    return;
  }
  const displayName = sanitiseDisplayName(body.displayName);
  if (!displayName) {
    sendJson(res, 400, {
      error: 'display_name_required',
      message: 'Pick a display name for the leaderboard.',
    });
    return;
  }
  if (!Array.isArray(body.eatenPlaceIds)) {
    sendJson(res, 400, { error: 'eaten_place_ids_required' });
    return;
  }
  if (body.eatenPlaceIds.length > LEADERBOARD_MAX_IDS) {
    sendJson(res, 400, { error: 'too_many_place_ids', max: LEADERBOARD_MAX_IDS });
    return;
  }
  const { ids, total } = validPlaceIds();
  const eatenPlaceIds = [
    ...new Set(body.eatenPlaceIds.filter((id): id is string => typeof id === 'string' && ids.has(id))),
  ];
  const ignored = body.eatenPlaceIds.length - eatenPlaceIds.length;
  const lastActiveAt =
    typeof body.lastActiveAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(body.lastActiveAt)
      ? body.lastActiveAt.slice(0, 10)
      : null;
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
    updatedAt:
      existing &&
      existing.displayName === displayName &&
      JSON.stringify(existing.eatenPlaceIds) === JSON.stringify(eatenPlaceIds)
        ? existing.updatedAt
        : now,
  });
  {
    sendJson(res, 200, {
      ok: true,
      entry: {
        displayName,
        guest: identity.guest,
        eatenCount: eatenPlaceIds.length,
        totalPlaces: total,
        ignoredPlaceIds: ignored,
      },
      leaderboard: publicLeaderboard(),
    });
    return;
  }
}

async function leaderboardOptOut(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let body: unknown = {};
  try {
    body = await readJsonBody(req);
  } catch {
    /* empty body is fine for signed-in users */
  }
  const identity = leaderboardKey(req, body);
  if (!identity) {
    sendJson(res, 401, { error: 'identity_required' });
    return;
  }
  const removed = leaderboardStore.remove(identity.key);
  {
    sendJson(res, 200, { ok: true, removed, leaderboard: publicLeaderboard() });
    return;
  }
}

async function leaderboardMe(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let body: unknown = {};
  try {
    body = await readJsonBody(req);
  } catch {
    /* see opt-out */
  }
  const identity = leaderboardKey(req, body);
  if (!identity) {
    sendJson(res, 200, { optedIn: false });
    return;
  }
  const entry = leaderboardStore.get(identity.key);
  if (!entry) {
    sendJson(res, 200, { optedIn: false, guest: identity.guest });
    return;
  }
  {
    sendJson(res, 200, {
      optedIn: true,
      guest: identity.guest,
      displayName: entry.displayName,
      eatenCount: entry.eatenPlaceIds.length,
    });
    return;
  }
}

// ---------- eaten sync ----------
// A signed-in user's check-offs, synced across devices. The doc shape is
// the one the client maintains:
//   { version: 1, entries: { [placeId]: { date, rating, note, updatedAt,
//                                          deletedAt? } } }
// Unchecking writes a tombstone ({ deletedAt }) instead of removing the
// entry, so a stale device syncing later cannot resurrect it. Merge rule
// (same as the client's mergeDocs): per place, the entry with the newer
// timestamp (deletedAt || updatedAt) wins; ties prefer the tombstone,
// then fill rating/note/date gaps from the losing live entry.
// Privacy: the doc is keyed by a hash of the session email and is only
// ever returned to that signed-in owner. Guests never sync (local only).
function eatenEntryTime(e: EatenEntry): number {
  const t = Date.parse(e.deletedAt || e.updatedAt || '');
  return Number.isNaN(t) ? 0 : t;
}

function isoOrNull(v: unknown): string | null {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null;
}

function sanitiseEatenEntry(raw: unknown): EatenEntry {
  const e: Record<string, unknown> = isRecord(raw) ? raw : {};
  const date =
    typeof e.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.date) && !Number.isNaN(Date.parse(e.date))
      ? e.date
      : null;
  const deletedAt = isoOrNull(e.deletedAt);
  return {
    date,
    rating: typeof e.rating === 'number' && [1, 2, 3, 4, 5].includes(e.rating) ? e.rating : null,
    note:
      typeof e.note === 'string'
        ? e.note
            // oxlint-disable-next-line no-control-regex -- stripping controls/bidi is the point
            .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
            .slice(0, 280)
        : '',
    updatedAt: isoOrNull(e.updatedAt) || new Date().toISOString(),
    ...(deletedAt ? { deletedAt } : {}),
  };
}

function normaliseEatenDoc(raw: unknown): EatenDoc {
  const doc: EatenDoc = { version: 1, entries: {} };
  if (!isRecord(raw) || !isRecord(raw.entries)) return doc;
  for (const [id, entry] of Object.entries(raw.entries).slice(0, EATEN_MAX_ENTRIES)) {
    doc.entries[id] = sanitiseEatenEntry(entry);
  }
  return doc;
}

function mergeEatenDocs(base: EatenDoc, extra: EatenDoc): EatenDoc {
  const out: EatenDoc = { version: 1, entries: {} };
  const ids = new Set([...Object.keys(base.entries), ...Object.keys(extra.entries)]);
  for (const id of ids) {
    const aRaw = base.entries[id];
    const bRaw = extra.entries[id];
    const a = aRaw ? sanitiseEatenEntry(aRaw) : null;
    const b = bRaw ? sanitiseEatenEntry(bRaw) : null;
    if (!a && b) {
      out.entries[id] = b;
      continue;
    }
    if (!b && a) {
      out.entries[id] = a;
      continue;
    }
    if (!a || !b) continue;
    const ta = eatenEntryTime(a);
    const tb = eatenEntryTime(b);
    let winner: EatenEntry;
    let loser: EatenEntry;
    if (tb > ta || (tb === ta && b.deletedAt && !a.deletedAt)) {
      winner = b;
      loser = a;
    } else {
      winner = a;
      loser = b;
    }
    if (!winner.deletedAt && !loser.deletedAt) {
      if (winner.rating == null && loser.rating != null) winner.rating = loser.rating;
      if (!winner.note && loser.note) winner.note = loser.note;
      if (!winner.date && loser.date) winner.date = loser.date;
    }
    out.entries[id] = winner;
  }
  return out;
}

function eatenIdentity(req: http.IncomingMessage, res: http.ServerResponse): string | null {
  const user = readSession(req);
  if (!user || !user.email) {
    sendJson(res, 401, { error: 'sign_in_required', message: 'Sign in with Gmail to sync your check-offs.' });
    return null;
  }
  return userKeyForEmail(user.email);
}

function eatenGet(req: http.IncomingMessage, res: http.ServerResponse): void {
  const key = eatenIdentity(req, res);
  if (!key) return;
  {
    sendJson(res, 200, eatenStore.get(key));
    return;
  }
}

async function eatenPut(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const key = eatenIdentity(req, res);
  if (!key) return;
  let body: unknown;
  try {
    body = await readJsonBody(req, EATEN_MAX_BODY);
  } catch (err) {
    sendBodyError(res, err);
    return;
  }
  if (!isRecord(body) || !isRecord(body.entries)) {
    sendJson(res, 400, {
      error: 'entries_required',
      message: 'Send { version: 1, entries: { [placeId]: entry } }.',
    });
    return;
  }
  const ids = Object.keys(body.entries);
  if (ids.length > EATEN_MAX_ENTRIES) {
    sendJson(res, 400, { error: 'too_many_entries', max: EATEN_MAX_ENTRIES });
    return;
  }
  const { ids: validIds } = validPlaceIds();
  const invalid = ids.filter((id) => !validIds.has(id));
  if (invalid.length) {
    sendJson(res, 400, { error: 'invalid_place_ids', invalidPlaceIds: invalid.slice(0, 20) });
    return;
  }
  const incoming: EatenDoc = { version: 1, entries: {} };
  for (const id of ids) incoming.entries[id] = sanitiseEatenEntry(body.entries[id]);
  const merged = mergeEatenDocs(eatenStore.get(key), incoming);
  eatenStore.put(key, merged);
  {
    sendJson(res, 200, { ok: true, ...merged });
    return;
  }
}

// ---------- server ----------
async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  // Security headers go on first so every response — HTML, JSON,
  // redirects, 4xx/5xx — carries them, whatever path handles it.
  applySecurityHeaders(res);
  res.on('error', () => undefined);
  let url: URL;
  try {
    url = new URL(req.url || '/', APP_URL);
  } catch {
    sendJson(res, 400, { error: 'bad_request' });
    return;
  }
  const { pathname } = url;
  const method = req.method || 'GET';
  try {
    if (pathname === '/healthz') {
      sendJson(res, 200, { ok: true });
      return;
    }

    // Rate limits: auth endpoints are the credential-stuffing / OAuth
    // abuse surface (20/min/IP); API reads are generous (300/min/IP);
    // API writes keep the original 30/min/IP (plenty for a debounced
    // check-off sync). Static files and /healthz are unlimited.
    if (pathname === '/auth/google' || pathname === '/auth/google/callback' || pathname === '/auth/logout') {
      if (rateLimited(req, 'auth', 20)) {
        sendRateLimited(res);
        return;
      }
    } else if (pathname.startsWith('/api/')) {
      const isRead = method === 'GET' || method === 'HEAD';
      if (rateLimited(req, isRead ? 'api-read' : 'api-write', isRead ? 300 : 30)) {
        sendRateLimited(res);
        return;
      }
    }

    if (pathname === '/api/config') {
      const payload: ConfigResponse = {
        authEnabled: AUTH_ENABLED,
        previewMode: !AUTH_ENABLED,
        mapsApiKey: GOOGLE_MAPS_API_KEY || null,
        user: readSession(req),
      };
      {
        sendJson(res, 200, payload);
        return;
      }
    }
    if (pathname === '/api/me') {
      const payload: MeResponse = {
        authEnabled: AUTH_ENABLED,
        previewMode: !AUTH_ENABLED,
        user: readSession(req),
      };
      {
        sendJson(res, 200, payload);
        return;
      }
    }
    // Places/creators are identical for every signed-in user and change
    // only on deploy/data refresh, so browsers may cache them privately
    // (never shared caches — the payload is auth-gated) and revalidate
    // with the ETag. max-age=300 keeps repeat visits instant; SWR lets a
    // stale copy render while the browser revalidates in the background.
    // Sign-out sends Clear-Site-Data: "cache" and the client drops its
    // localStorage copy, so cached content does not outlive the session
    // on a shared device beyond that short window.
    if (pathname === '/api/places') {
      if (!requireAuth(req, res)) return;
      {
        const payload = placesPayload();
        sendBuffer(req, res, 200, payload.body, 'application/json; charset=utf-8', {
          cacheControl: 'private, max-age=300, stale-while-revalidate=86400',
          etag: payload.etag,
        });
        return;
      }
    }
    if (pathname === '/api/creators') {
      if (!requireAuth(req, res)) return;
      {
        const payload = creatorsPayload();
        sendBuffer(req, res, 200, payload.body, 'application/json; charset=utf-8', {
          cacheControl: 'private, max-age=300, stale-while-revalidate=86400',
          etag: payload.etag,
        });
        return;
      }
    }
    if (pathname === '/api/feed') {
      if (!requireAuth(req, res)) return;
      const items = (await fetchFeed()).slice(0, 30);
      {
        // Short private cache + SWR, aligned with the 30-minute server
        // feed cache. ETag is over the items only, so a revalidation
        // after max-age is a cheap 304 until the feed actually changes.
        // fetchedAt falls back to the snapshot file's mtime (stable)
        // rather than now, for the same reason.
        let fetchedAtMs = feedCache.at;
        if (!fetchedAtMs) {
          try {
            fetchedAtMs = fs.statSync(path.join(DATA_DIR, 'latest.json')).mtimeMs;
          } catch {
            fetchedAtMs = Date.now();
          }
        }
        sendJson(
          res,
          200,
          { items, fetchedAt: new Date(fetchedAtMs).toISOString() },
          {
            cacheControl: 'private, max-age=60, stale-while-revalidate=1800',
            etag: etagFor(Buffer.from(JSON.stringify(items), 'utf8')),
          },
        );
        return;
      }
    }
    // Leaderboard is public to view (that's the point); writes are opt-in.
    if (pathname === '/api/leaderboard' && method === 'GET') {
      sendJson(res, 200, publicLeaderboard());
      return;
    }
    if (pathname === '/api/leaderboard/sync' && method === 'POST') {
      await leaderboardSync(req, res);
      return;
    }
    if (pathname === '/api/leaderboard/opt-out' && (method === 'POST' || method === 'DELETE')) {
      await leaderboardOptOut(req, res);
      return;
    }
    if (pathname === '/api/leaderboard/me' && method === 'POST') {
      await leaderboardMe(req, res);
      return;
    }
    // Eaten sync: owner-only (see eatenIdentity); guests stay local.
    if (pathname === '/api/eaten' && method === 'GET') {
      eatenGet(req, res);
      return;
    }
    if (pathname === '/api/eaten' && method === 'PUT') {
      await eatenPut(req, res);
      return;
    }
    if (pathname === '/auth/google') {
      authStart(res);
      return;
    }
    if (pathname === '/auth/google/callback') {
      await authCallback(req, res, url);
      return;
    }
    if (pathname === '/auth/logout') {
      redirect(res, '/', {
        'Set-Cookie': [cookie(SESSION_COOKIE, '', 0), cookie(STATE_COOKIE, '', 0)],
        // Drop the browser HTTP cache (privately-cached places/creators)
        // with the session. Deliberately NOT "storage": localStorage
        // holds the eaten check-offs' offline source of truth.
        'Clear-Site-Data': '"cache"',
      });
      return;
    }
    if (pathname.startsWith('/api/') || pathname.startsWith('/auth/')) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      {
        sendText(res, 405, 'Method not allowed');
        return;
      }
    }
    {
      serveStatic(req, res, pathname, url.searchParams);
      return;
    }
  } catch (err) {
    // Details stay server-side; clients only ever see a generic error.
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: 'server_error' });
    else if (!res.writableEnded) res.end();
  }
}

const server = http.createServer((req, res) => {
  void handleRequest(req, res).catch((err: unknown) => {
    console.error(err);
    if (!res.headersSent && !res.destroyed) sendJson(res, 500, { error: 'server_error' });
    else if (!res.writableEnded && !res.destroyed) res.end();
  });
});

// Slow-loris / hung-connection hygiene. Generous enough for the feed
// fetch (8s upstream timeout) and small JSON uploads.
server.headersTimeout = 20 * 1000;
server.requestTimeout = 60 * 1000;
server.keepAliveTimeout = 5 * 1000;
server.timeout = 120 * 1000;

// Malformed HTTP never reaches handleRequest; answer it with the same
// security headers and a plain 400, no internals.
server.on('clientError', (err: Error, socket) => {
  console.error('Client error:', err.message);
  if (socket.writable) {
    const headerLines = Object.entries(SECURITY_HEADERS)
      .map(([name, value]) => `${name}: ${value}`)
      .join('\r\n');
    socket.end(
      `HTTP/1.1 400 Bad Request\r\n${headerLines}\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\nBad request`,
    );
  } else {
    socket.destroy();
  }
});

server.listen(PORT, () => {
  console.log(
    `Singapore Food Finder listening on :${PORT} (auth ${AUTH_ENABLED ? 'enabled' : 'preview mode — set Google OAuth env vars'}, maps ${GOOGLE_MAPS_API_KEY ? 'Google Maps' : 'OpenStreetMap fallback'})`,
  );
});
