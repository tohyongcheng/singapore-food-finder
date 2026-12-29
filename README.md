# Singapore Food Finder

Find Singapore's good food near you — curated from local content creators on
**Instagram and YouTube** (Get Fed / Overkill Singapore, Eatbook, SethLui.com,
DanielFoodDiary, Miss Tam Chiak, ieatishootipost and friends), with articles
as secondary credits and TikTok support stubbed for later.

Every place card credits **each creator** who featured it and links to the
original Instagram post, YouTube video or article. When several creators
feature the same stall, their mentions are **aggregated into one card**
("Featured by 3 creators") instead of duplicating the stall.

TypeScript app (Node ≥ 22) with **zero runtime dependencies** — TypeScript,
oxlint and oxfmt are dev-only. Deploys cleanly on Railway (Nixpacks runs
`npm run build`, then `node dist/server.js`).

## Features

- Warm, mobile-first landing page for Singaporeans; accessible markup.
- **No login needed to browse**: places/creators/feed APIs are public
  (rate-limited, ETag-cached). **Optional Gmail sign-in** (Google OAuth 2.0
  authorization-code flow with PKCE, server-side) only adds cross-device
  eaten sync and a named leaderboard identity. Signed, httpOnly session cookie.
- **Map + nearby discovery**: browser geolocation ("Use my location"),
  distance calculation, nearest-first sorting, radius filter + radius
  circle. Themed pins (creator-count / eaten-✓ labels), own grid
  clustering, tap-pin mini card, recenter/fit controls, all filtered
  places pinned.
  Uses the **Google Maps JavaScript API** when `GOOGLE_MAPS_API_KEY` is set;
  otherwise an OpenStreetMap/Leaflet fallback map, with Google Maps
  directions/search links on every place either way.
- Search; filters by area, creator, **platform (Instagram / YouTube /
  articles; TikTok marked "coming soon")**, craving/tag, price, halal
  (only where the source states it), favourites; sort by featured,
  **most featured by creators**, nearest, or name.
- Place detail dialog with all creator mentions; favourites in
  `localStorage`; share/copy link per place.
- **Constantly updated**: live creator feed endpoint (cached, graceful
  failure) + a daily GitHub Actions refresh that commits fresh data, which
  Railway redeploys automatically.

## How aggregation works

Data model (`data/places.json`): a **Place** (stall) is separate from its
**Mentions**. Each mention is `{ creator, platform, title, url, date, dateAdded }`
where `platform` is `instagram | youtube | tiktok | article | facebook`,
`date` is when the source was published and `dateAdded` is when the mention
entered the dataset (drives the in-app "What's new" section; places carry
their own `dateAdded` too). One place
can carry many mentions; the UI shows the distinct-creator count as a
consensus signal and lists every original post/video link.

Each place also has a `matchKey` (normalised `name|area`). The refresh
pipeline (`scripts/refresh-sources.mjs`) matches fresh feed items to places:

- **Confident match** — the item title contains the place's exact normalised
  name, and the name is distinctive (not purely generic dish words) or the
  area also matches → attached as a new mention, deduped by URL.
- **Ambiguous** — partial name overlap, generic names without an area match
  (e.g. a "Hokkien Fried Prawn Mee" in Punggol vs the one in Toa Payoh), or
  multiple candidates → written to `data/review-queue.json` for a human to
  confirm. **Never silently merged** — Singapore has many similarly-named
  stalls, and a wrong merge would miscredit creators.

## Sources: what auto-updates vs what is curated (honest version)

| Source                                                            | How it updates                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| YouTube (Eatbook, Get Fed/Overkill SG)                            | **Auto**: channel RSS for verified channel IDs; YouTube Data API v3 if `YOUTUBE_API_KEY` is set. Note: YouTube RSS intermittently returns HTTP 503 to datacenter IPs — failures are skipped gracefully, and the API key route avoids this.                                                                                                                                                                                                              |
| Articles (Eatbook, ieatishootipost, The Smart Local, Time Out SG) | **Auto**: RSS feeds verified to return XML.                                                                                                                                                                                                                                                                                                                                                                                                             |
| Instagram                                                         | **Curated**: Instagram has no public RSS and scraping violates Meta's terms, so IG mentions are added to `data/places.json` by hand with links to the original posts. Automated ingestion needs the official **Meta Graph API**: a Meta app, Instagram Creator/Business accounts connected via Facebook Login, `instagram_basic`/`instagram_manage_insights` permissions and app review — realistically only for accounts you own or that grant access. |
| TikTok                                                            | **Not live yet**: platform enum, creator `tiktok` handle field, UI filter ("coming soon") and a clearly-marked adapter stub (`fetchTikTokMentions`) are in place. Implement via TikTok's official API/embed route once access is approved; do not scrape.                                                                                                                                                                                               |
| SethLui.com / DanielFoodDiary / Miss Tam Chiak mentions           | **Curated**: their site feeds sit behind bot checks (or don't exist), so their features are credited via curated mentions.                                                                                                                                                                                                                                                                                                                              |

Seed data was researched and verified against the original videos/articles
on 2026-12-26; every mention URL is a real, checked link. Coordinates are
approximate (`"coordAccuracy": "approximate"` in the data) — good enough for
nearby sorting and map pins, and Directions always resolves via Google Maps.

## Run locally

```bash
npm install            # dev tooling only (TypeScript, oxlint, oxfmt)
cp .env.example .env   # optional; only needed for Gmail sign-in sync
npm run build          # compile server -> dist/, client -> public/*.js
npm start              # http://localhost:3000 (node dist/server.js)
npm run dev            # build, then run with --watch
npm run typecheck      # tsc --noEmit (server + client, strict)
npm run lint           # oxlint --type-aware
npm run format         # oxfmt (format:check verifies without writing)
npm run check          # typecheck + lint + format:check + build
npm run refresh        # pull creator feeds into data/latest.json (+ aggregation)
```

Without OAuth env vars the app is fully usable signed-out; sign-in is
simply unavailable (no fake login). With them set, sign-in appears as an
optional sync feature — browsing never requires it.

## Environment variables

| Variable               | Required        | Purpose                                                                                                                                                                                         |
| ---------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                 | Railway sets it | Port to listen on (default 3000).                                                                                                                                                               |
| `APP_URL`              | Yes (prod)      | Public base URL, no trailing slash, e.g. `https://your-app.up.railway.app`. Used to build the OAuth redirect URI.                                                                               |
| `GOOGLE_CLIENT_ID`     | For sign-in     | Google OAuth client ID.                                                                                                                                                                         |
| `GOOGLE_CLIENT_SECRET` | For sign-in     | Google OAuth client secret.                                                                                                                                                                     |
| `SESSION_SECRET`       | For sign-in     | Long random string signing session cookies (`openssl rand -hex 32`).                                                                                                                            |
| `GOOGLE_MAPS_API_KEY`  | Optional        | Browser key for Google Maps JS API. Without it: OpenStreetMap fallback map + Google Maps links.                                                                                                 |
| `YOUTUBE_API_KEY`      | Optional        | Server-side YouTube Data API v3 key for the refresh pipeline.                                                                                                                                   |
| `APP_DATA_PATH`        | Optional        | Durable per-user data file (leaderboard + eaten sync). On Railway attach a volume and set e.g. `/data/app-data.json`; unset = ephemeral tmpdir. `LEADERBOARD_DATA_PATH` is the legacy fallback. |

Never commit real secrets; `.env` is gitignored.

### Google OAuth (Gmail sign-in) setup

1. [Google Cloud Console](https://console.cloud.google.com/) → create/select a project.
2. **APIs & Services → OAuth consent screen**: External, app name
   "Singapore Food Finder", add your email as a test user while in Testing
   (or publish the app for public sign-in).
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**
   → Web application.
4. Authorised redirect URI: `APP_URL/auth/google/callback`
   (e.g. `https://your-app.up.railway.app/auth/google/callback`, plus
   `http://localhost:3000/auth/google/callback` for local dev).
5. Put the client ID/secret and a `SESSION_SECRET` into Railway variables
   (and `.env` locally).

### Google Maps setup (optional)

1. Google Cloud Console → enable **Maps JavaScript API**.
2. Create an API key; restrict it by **HTTP referrer** to your Railway
   domain (and `localhost` for dev). This key is sent to browsers by design.
3. Set `GOOGLE_MAPS_API_KEY` in Railway variables.

## Deploy on Railway

1. Push this repo to GitHub.
2. Railway → **New Project → Deploy from GitHub repo** → select the repo.
   Nixpacks detects Node and runs `npm run build` (TypeScript compile);
   `railway.toml` sets the build/start commands (`node dist/server.js`)
   and health check (`/healthz`). Dev dependencies are installed for the
   build; the running server has zero runtime dependencies.
3. **Variables**: set `APP_URL` (your Railway public URL — generate one
   under Settings → Networking first), `GOOGLE_CLIENT_ID`,
   `GOOGLE_CLIENT_SECRET`, `SESSION_SECRET`, and optionally
   `GOOGLE_MAPS_API_KEY` / `YOUTUBE_API_KEY`.
4. Add the matching redirect URI in Google Cloud Console (above).
5. Every push to the default branch redeploys — including the daily
   feed-refresh commits.

## Daily refresh (GitHub Actions)

.github/workflows/refresh.yml`runs daily at 01:15 UTC (09:15 SGT) and on
manual dispatch: it runs`scripts/refresh-sources.mjs`(a thin shim that
imports`src/scripts/refresh-sources.ts`directly — Node 24 strips the
erasable types natively, so CI needs no install/build step), then commits`data/latest.json`(and`data/places.json`/`data/review-queue.json`if
aggregation attached or flagged anything). Railway redeploys on that commit,
so the live site stays fresh. To use the YouTube Data API in CI, add a`YOUTUBE_API_KEY`repository secret and pass it as an env var in the
workflow. Check`data/review-queue.json`periodically and hand-merge
confirmed matches into`data/places.json`.

## Project layout

```
src/server.ts                 zero-runtime-dependency server: static files, OAuth (PKCE), APIs, live feed
src/client/{app,eaten,leaderboard,theme}.ts
                              browser client (compiled to public/*.js, same URLs)
src/shared/types.ts           shared domain/API types (Place, Mention, EatenDoc, …)
src/scripts/refresh-sources.ts feed adapters (YouTube/articles; IG curated; TikTok stub) + aggregation
scripts/refresh-sources.mjs   CI shim importing the .ts refresh module (Node type-stripping)
public/                       index.html, styles.css, icons, compiled client JS
data/places.json              places + aggregated creator mentions (curated seed)
data/creators.json            creator registry (IG/YouTube/TikTok handles, channel IDs)
data/latest.json              latest creator posts snapshot (auto-refreshed)
data/review-queue.json        ambiguous matches awaiting human confirmation
.github/workflows/refresh.yml daily refresh → commit → Railway redeploy
railway.toml                  Railway build/deploy config
tsconfig*.json / .oxlintrc.json / .oxfmtrc.json
                              strict TypeScript + oxlint (type-aware) + oxfmt
```

## Security notes

- Strict CSP (inline theme script allowed by SHA-256 hash only; Google Maps
  and the Leaflet CDN fallback allowlisted), `X-Frame-Options: DENY`,
  `Permissions-Policy` (geolocation same-origin only), COOP/CORP, HSTS on
  HTTPS, `nosniff`, strict referrer policy.
- Gmail sign-in: OAuth authorization-code flow with PKCE (S256) + state
  CSRF cookie; signed, httpOnly, SameSite=Lax session cookie (Secure on
  HTTPS); timing-safe signature/state comparisons.
- Rate limits on auth, API reads and writes; request body size caps +
  JSON content-type enforcement; static serving is traversal- and
  dotfile-proof (`data/` is never web-accessible); feed fetches are
  size-capped; creator/data URLs are http(s)-allowlisted in the client
  and every interpolated value is HTML-escaped.
- No secrets in the repo; `.env` is gitignored and `.env.example` holds
  placeholders only.

## Adding a place or mention

Add/edit entries in `data/places.json`. Only add mentions you have verified
(open the post/video/article and copy its exact URL and title). If the stall
already exists, append a mention to it rather than creating a duplicate —
that's the whole point. Set `halal: "yes"` only when the source states it;
otherwise `"unknown"`. Stamp `dateAdded` (yyyy-mm-dd, Singapore date) on
every new place and every new mention so "What's new" picks them up — the
daily refresh pipeline stamps mentions it attaches automatically; curated
and weekly additions must stamp by hand.
