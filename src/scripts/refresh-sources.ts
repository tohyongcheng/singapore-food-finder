#!/usr/bin/env node
/*
 * Refresh pipeline — pulls the latest creator content and aggregates it.
 *
 * Sources (primary: YouTube + Instagram; articles secondary; TikTok later):
 *  - YouTube: channel RSS for verified channel IDs (no key needed). If
 *    YOUTUBE_API_KEY is set, the YouTube Data API v3 is used instead for
 *    richer metadata. NOTE: YouTube RSS sometimes returns HTTP 503 to
 *    datacenter IPs — failures are non-fatal and simply skipped.
 *  - Articles: RSS feeds verified to return XML. (SethLui / DanielFoodDiary /
 *    Ladyironchef feeds sit behind bot checks; Miss Tam Chiak has no feed —
 *    those creators are credited via curated mentions in data/places.json.)
 *  - Instagram: NO scraping (against Meta's terms). IG mentions are curated
 *    in data/places.json with links to the original posts. Automated IG
 *    ingestion requires the official Meta Graph API with creator/business
 *    accounts connected — see README.
 *  - TikTok: adapter stub only (fetchTikTokMentions below). Not live. Use
 *    TikTok's official API / embed route when access is approved.
 *
 * Aggregation / matching:
 *  Places and mentions are separate: one place (stall) can carry many
 *  mentions (creator + platform + title + URL). Each place has a matchKey
 *  of normalised "name|area". When a fresh feed item's title contains a
 *  place's exact normalised name, it is attached to that place as a new
 *  mention (deduped by URL) instead of creating a duplicate place.
 *  Weaker signals (partial name overlap) are written to
 *  data/review-queue.json for a human to confirm — never silently merged,
 *  because Singapore has many similarly-named stalls.
 *
 * Outputs: data/latest.json (feed snapshot), data/places.json (only when a
 * confident new mention was attached), data/review-queue.json.
 * Run daily by GitHub Actions; Railway redeploys on commit.
 *   npm run refresh
 *
 * Execution note: the GitHub workflow runs `node scripts/refresh-sources.mjs`
 * with no install step, so that file is a thin shim importing this module
 * directly — Node ≥ 23.6 strips the (erasable-only) types natively. The
 * compiled copy in dist/scripts/ is what `npm run build` type-checks.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { FeedItem, Place, PlacesFile, Platform } from '../shared/types.js';

// src/scripts/ and dist/scripts/ are both two levels below the repo root.
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data');
const UA = 'Mozilla/5.0 (compatible; SingaporeFoodFinder/1.0; +creator-credit aggregator)';
const MAX_FEED_BYTES = 2 * 1024 * 1024;

// Verified YouTube channel IDs (from the channels' own pages / site embeds).
const YOUTUBE_CHANNELS: ReadonlyArray<{ creator: string; channelId: string }> = [
  { creator: 'Eatbook', channelId: 'UC9YZFtyku73zkyXx1a8Ez-g' },
  { creator: 'Get Fed', channelId: 'UCN4KjsqbovLvPiAnyp64mIQ' }, // Overkill Singapore
];
const ARTICLE_FEEDS: ReadonlyArray<{ creator: string; url: string }> = [
  { creator: 'Eatbook', url: 'https://eatbook.sg/feed/' },
  { creator: 'ieatishootipost', url: 'https://ieatishootipost.sg/feed/' },
  { creator: 'The Smart Local', url: 'https://thesmartlocal.com/feed/' },
  { creator: 'Time Out Singapore', url: 'https://www.timeout.com/singapore/feed' },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeEntities(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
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

function normalise(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Only http(s) links may enter the dataset — never javascript:/data:. */
function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function parseFeed(xml: string, creator: string, platform: Platform): FeedItem[] {
  const items: FeedItem[] = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/g) ?? xml.match(/<entry[\s>][\s\S]*?<\/entry>/g) ?? [];
  for (const block of blocks.slice(0, 12)) {
    const pick = (tag: string): string => {
      const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
      return m?.[1] ? decodeEntities(m[1]) : '';
    };
    let link = pick('link');
    if (!link) {
      const m =
        block.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/i) ??
        block.match(/<link[^>]*href="([^"]+)"/i);
      if (m?.[1]) link = m[1];
    }
    const title = pick('title');
    if (!title || !isSafeHttpUrl(link)) continue;
    const dateRaw = pick('pubDate') || pick('published') || pick('updated') || pick('dc:date');
    const date = dateRaw && !Number.isNaN(Date.parse(dateRaw)) ? new Date(dateRaw).toISOString() : null;
    items.push({
      creator,
      platform,
      title,
      url: link,
      date,
      summary: pick('description').slice(0, 220),
    });
  }
  return items;
}

/** Fetch text with a hard size cap so a hostile/broken feed can't OOM CI. */
async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const body = await res.arrayBuffer();
  if (body.byteLength > MAX_FEED_BYTES) throw new Error(`Feed too large for ${url}`);
  return new TextDecoder().decode(body);
}

/* ---- YouTube adapter: Data API if key provided, else channel RSS ---- */
async function fetchYouTube(channel: { creator: string; channelId: string }): Promise<FeedItem[]> {
  const { creator, channelId } = channel;
  const key = process.env.YOUTUBE_API_KEY;
  if (key) {
    const params = new URLSearchParams({
      key,
      channelId,
      part: 'snippet',
      order: 'date',
      maxResults: '12',
      type: 'video',
    });
    const res = await fetch(`https://www.googleapis.com/youtube/v3/search?${params.toString()}`, {
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`YouTube API HTTP ${res.status} for ${creator}`);
    const data: unknown = await res.json();
    const rawItems = isRecord(data) && Array.isArray(data.items) ? data.items : [];
    const items: FeedItem[] = [];
    for (const raw of rawItems) {
      if (!isRecord(raw)) continue;
      const id = isRecord(raw.id) ? raw.id : {};
      const snippet = isRecord(raw.snippet) ? raw.snippet : {};
      const videoId = typeof id.videoId === 'string' ? id.videoId : '';
      const title = decodeEntities(typeof snippet.title === 'string' ? snippet.title : '');
      if (!videoId || !title) continue;
      items.push({
        creator,
        platform: 'youtube',
        title,
        url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
        date: typeof snippet.publishedAt === 'string' ? snippet.publishedAt : null,
        summary: decodeEntities(typeof snippet.description === 'string' ? snippet.description : '').slice(
          0,
          220,
        ),
      });
    }
    return items;
  }
  const xml = await fetchText(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`);
  if (!/<feed[\s>]/.test(xml)) throw new Error(`YouTube RSS for ${creator} was not a feed`);
  return parseFeed(xml, creator, 'youtube');
}

/* ---- TikTok adapter (STUB — not live) ----
 * TODO(tiktok): when TikTok API access is approved, implement using the
 * official TikTok API / embed endpoints with creator handles from
 * data/creators.json (tiktok field). Do not scrape TikTok — it violates
 * their Terms of Service. Return items in the same shape as other adapters:
 * { creator, platform: 'tiktok', title, url, date, summary }.
 */
async function fetchTikTokMentions(): Promise<FeedItem[]> {
  return [];
}

/* ---- Aggregation: attach feed items to places as mentions ---- */
// Words that describe a dish rather than identify a stall. A place whose
// name is entirely generic (e.g. "Hokkien Fried Prawn Mee") needs an area
// match too, otherwise a same-named stall elsewhere would be merged wrongly.
const GENERIC_WORDS = new Set(
  (
    'hokkien fried prawn mee noodle noodles chicken rice laksa satay rojak prata ' +
    'wanton mee bak chor kway chap nasi lemak curry fish soup ban mian mee hoon kueh pancake pancakes ' +
    'claypot vegetarian bbq roasted steamed braised pork beef mutton seafood western economic'
  ).split(' '),
);

function isDistinctiveName(nameNorm: string): boolean {
  return nameNorm.split(' ').some((w) => w.length > 2 && !GENERIC_WORDS.has(w));
}

interface ReviewCandidate {
  item: FeedItem;
  candidatePlaceIds: string[];
  reason: string;
}

/** Today in Singapore (yyyy-mm-dd) — stamps mention dateAdded for What's new. */
function todaySg(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore' }).format(new Date());
}

function aggregate(items: FeedItem[], places: Place[]): { attached: number; reviewQueue: ReviewCandidate[] } {
  const reviewQueue: ReviewCandidate[] = [];
  let attached = 0;
  // A feed item already credited on any place needs no re-review, and the
  // same URL can arrive from two feeds — queue each URL at most once.
  const knownUrls = new Set(places.flatMap((p) => p.mentions.map((m) => m.url)));
  const seenUrls = new Set<string>();
  for (const item of items) {
    if (knownUrls.has(item.url) || seenUrls.has(item.url)) continue;
    seenUrls.add(item.url);
    const titleNorm = ` ${normalise(item.title)} `;
    const contextNorm = ` ${normalise(`${item.title} ${item.summary}`)} `;
    let matched: Place | null = null;
    const ambiguous: Place[] = [];
    for (const place of places) {
      const nameNorm = normalise(place.name);
      const areaHit = normalise(place.area)
        .split(' ')
        .filter((w) => w.length > 3)
        .some((w) => contextNorm.includes(` ${w} `));
      if (
        nameNorm.length >= 5 &&
        titleNorm.includes(` ${nameNorm} `) &&
        (isDistinctiveName(nameNorm) || areaHit)
      ) {
        if (matched) ambiguous.push(place);
        else matched = place;
      } else if (nameNorm.length >= 5 && titleNorm.includes(` ${nameNorm} `)) {
        ambiguous.push(place); // generic name, no area confirmation
      } else {
        // Partial signal: most significant words of the stall name appear.
        const words = nameNorm.split(' ').filter((w) => w.length > 3);
        const hits = words.filter((w) => titleNorm.includes(` ${w} `)).length;
        if (words.length >= 2 && hits >= Math.ceil(words.length * 0.75)) ambiguous.push(place);
      }
    }
    if (matched && ambiguous.length === 0) {
      if (!matched.mentions.some((m) => m.url === item.url)) {
        matched.mentions.push({
          creator: item.creator,
          platform: item.platform,
          title: item.title,
          url: item.url,
          date: item.date ? item.date.slice(0, 10) : null,
          dateAdded: todaySg(),
        });
        attached += 1;
        console.log(`Attached ${item.platform} mention by ${item.creator} to ${matched.name}`);
      }
    } else if (matched || ambiguous.length > 0) {
      reviewQueue.push({
        item,
        candidatePlaceIds: [matched, ...ambiguous].filter((p): p is Place => p !== null).map((p) => p.id),
        reason: matched ? 'multiple candidate places' : 'partial name match — confirm before merging',
      });
    }
  }
  return { attached, reviewQueue };
}

function parsePlacesFile(raw: unknown): PlacesFile {
  if (!isRecord(raw) || !Array.isArray(raw.places)) return { places: [] };
  const places = raw.places.filter(
    (p): p is Record<string, unknown> =>
      isRecord(p) && typeof p.id === 'string' && typeof p.name === 'string' && Array.isArray(p.mentions),
  );
  // The dataset is curated and validated in-repo; the guard above checks the
  // fields the aggregator relies on, the rest is preserved verbatim on write.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return { places: places as unknown as Place[] };
}

async function main(): Promise<void> {
  const jobs: Array<Promise<FeedItem[]>> = [
    ...YOUTUBE_CHANNELS.map((c) => fetchYouTube(c)),
    ...ARTICLE_FEEDS.map(async (feed) => {
      const xml = await fetchText(feed.url);
      if (!/<(rss|feed)[\s>]/.test(xml)) throw new Error(`${feed.creator}: response was not a feed`);
      return parseFeed(xml, feed.creator, 'article');
    }),
    fetchTikTokMentions(),
  ];
  const results = await Promise.allSettled(jobs);
  for (const r of results) {
    if (r.status === 'rejected') {
      const reason: unknown = r.reason;
      console.warn('Source failed (skipping):', reason instanceof Error ? reason.message : String(reason));
    }
  }
  const items = results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  items.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
  console.log(
    `Fetched ${items.length} items from ${results.filter((r) => r.status === 'fulfilled').length}/${results.length} sources`,
  );

  if (items.length > 0) {
    await writeFile(
      path.join(DATA, 'latest.json'),
      JSON.stringify({ generatedAt: new Date().toISOString(), items: items.slice(0, 40) }, null, 2) + '\n',
    );
    console.log('Wrote data/latest.json');
  } else {
    console.warn('All sources failed — keeping existing data/latest.json untouched.');
  }

  // Aggregate into places (confident matches only; rest go to review queue).
  try {
    const placesData = parsePlacesFile(
      JSON.parse(await readFile(path.join(DATA, 'places.json'), 'utf8')) as unknown,
    );
    const { attached, reviewQueue } = aggregate(items, placesData.places);
    if (attached > 0) {
      await writeFile(path.join(DATA, 'places.json'), JSON.stringify(placesData, null, 2) + '\n');
      console.log(`Attached ${attached} new mention(s) to existing places`);
    }
    await writeFile(
      path.join(DATA, 'review-queue.json'),
      JSON.stringify({ generatedAt: new Date().toISOString(), candidates: reviewQueue }, null, 2) + '\n',
    );
    if (reviewQueue.length > 0) {
      console.log(
        `${reviewQueue.length} possible match(es) flagged in data/review-queue.json for human review`,
      );
    }
  } catch (err) {
    console.warn('Aggregation skipped:', err instanceof Error ? err.message : String(err));
  }
}

main().catch((err: unknown) => {
  console.error('Refresh failed:', err instanceof Error ? err.message : String(err));
  process.exitCode = 0; // never break CI/deploy over a feed hiccup
});
