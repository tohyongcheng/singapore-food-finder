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
 */
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const UA = 'Mozilla/5.0 (compatible; SingaporeFoodFinder/1.0; +creator-credit aggregator)';

// Verified YouTube channel IDs (from the channels' own pages / site embeds).
const YOUTUBE_CHANNELS = [
  { creator: 'Eatbook', channelId: 'UC9YZFtyku73zkyXx1a8Ez-g' },
  { creator: 'Get Fed', channelId: 'UCN4KjsqbovLvPiAnyp64mIQ' }, // Overkill Singapore
];
const ARTICLE_FEEDS = [
  { creator: 'Eatbook', url: 'https://eatbook.sg/feed/' },
  { creator: 'ieatishootipost', url: 'https://ieatishootipost.sg/feed/' },
  { creator: 'The Smart Local', url: 'https://thesmartlocal.com/feed/' },
  { creator: 'Time Out Singapore', url: 'https://www.timeout.com/singapore/feed' },
];

function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}
function normalise(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function parseFeed(xml, creator, platform) {
  const items = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/g) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/g) || [];
  for (const block of blocks.slice(0, 12)) {
    const pick = (tag) => {
      const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
      return m ? decodeEntities(m[1]) : '';
    };
    let link = pick('link');
    if (!link) {
      const m = block.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/i)
        || block.match(/<link[^>]*href="([^"]+)"/i);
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
async function fetchText(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

/* ---- YouTube adapter: Data API if key provided, else channel RSS ---- */
async function fetchYouTube({ creator, channelId }) {
  const key = process.env.YOUTUBE_API_KEY;
  if (key) {
    const params = new URLSearchParams({
      key, channelId, part: 'snippet', order: 'date', maxResults: '12', type: 'video',
    });
    const res = await fetch(`https://www.googleapis.com/youtube/v3/search?${params}`, {
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`YouTube API HTTP ${res.status} for ${creator}`);
    const data = await res.json();
    return (data.items || []).map((v) => ({
      creator, platform: 'youtube',
      title: decodeEntities(v.snippet?.title || ''),
      url: `https://www.youtube.com/watch?v=${v.id.videoId}`,
      date: v.snippet?.publishedAt || null,
      summary: decodeEntities(v.snippet?.description || '').slice(0, 220),
    })).filter((i) => i.title);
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
async function fetchTikTokMentions() {
  return [];
}

/* ---- Aggregation: attach feed items to places as mentions ---- */
// Words that describe a dish rather than identify a stall. A place whose
// name is entirely generic (e.g. "Hokkien Fried Prawn Mee") needs an area
// match too, otherwise a same-named stall elsewhere would be merged wrongly.
const GENERIC_WORDS = new Set(('hokkien fried prawn mee noodle noodles chicken rice laksa satay rojak prata ' +
  'wanton mee bak chor kway chap nasi lemak curry fish soup ban mian mee hoon kueh pancake pancakes ' +
  'claypot vegetarian bbq roasted steamed braised pork beef mutton seafood western economic').split(' '));
function isDistinctiveName(nameNorm) {
  return nameNorm.split(' ').some((w) => w.length > 2 && !GENERIC_WORDS.has(w));
}
function aggregate(items, places) {
  const reviewQueue = [];
  let attached = 0;
  for (const item of items) {
    const titleNorm = ` ${normalise(item.title)} `;
    const contextNorm = ` ${normalise(`${item.title} ${item.summary || ''}`)} `;
    let matched = null;
    let ambiguous = [];
    for (const place of places) {
      const nameNorm = normalise(place.name);
      const areaHit = normalise(place.area).split(' ').filter((w) => w.length > 3)
        .some((w) => contextNorm.includes(` ${w} `));
      if (nameNorm.length >= 5 && titleNorm.includes(` ${nameNorm} `)
          && (isDistinctiveName(nameNorm) || areaHit)) {
        if (matched) ambiguous.push(place); else matched = place;
      } else if (nameNorm.length >= 5 && titleNorm.includes(` ${nameNorm} `)) {
        ambiguous.push(place); // generic name, no area confirmation
      } else {
        // Partial signal: most significant words of the stall name appear.
        const words = nameNorm.split(' ').filter((w) => w.length > 3);
        const hits = words.filter((w) => titleNorm.includes(` ${w} `)).length;
        if (words.length >= 2 && hits >= Math.ceil(words.length * 0.75)) ambiguous.push(place);
      }
    }
    if (matched && !ambiguous.length) {
      if (!matched.mentions.some((m) => m.url === item.url)) {
        matched.mentions.push({
          creator: item.creator, platform: item.platform,
          title: item.title, url: item.url,
          date: item.date ? item.date.slice(0, 10) : null,
        });
        attached += 1;
        console.log(`Attached ${item.platform} mention by ${item.creator} to ${matched.name}`);
      }
    } else if (matched || ambiguous.length) {
      reviewQueue.push({
        item,
        candidatePlaceIds: [matched, ...ambiguous].filter(Boolean).map((p) => p.id),
        reason: matched ? 'multiple candidate places' : 'partial name match — confirm before merging',
      });
    }
  }
  return { attached, reviewQueue };
}

async function main() {
  const jobs = [
    ...YOUTUBE_CHANNELS.map((c) => fetchYouTube(c)),
    ...ARTICLE_FEEDS.map(async (feed) => {
      const xml = await fetchText(feed.url);
      if (!/<(rss|feed)[\s>]/.test(xml)) throw new Error(`${feed.creator}: response was not a feed`);
      return parseFeed(xml, feed.creator, 'article');
    }),
    fetchTikTokMentions(),
  ];
  const results = await Promise.allSettled(jobs);
  for (const r of results) if (r.status === 'rejected') console.warn('Source failed (skipping):', r.reason.message);
  const items = results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  items.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  console.log(`Fetched ${items.length} items from ${results.filter((r) => r.status === 'fulfilled').length}/${results.length} sources`);

  if (items.length) {
    await writeFile(path.join(DATA, 'latest.json'),
      JSON.stringify({ generatedAt: new Date().toISOString(), items: items.slice(0, 40) }, null, 2) + '\n');
    console.log('Wrote data/latest.json');
  } else {
    console.warn('All sources failed — keeping existing data/latest.json untouched.');
  }

  // Aggregate into places (confident matches only; rest go to review queue).
  try {
    const placesData = JSON.parse(await readFile(path.join(DATA, 'places.json'), 'utf8'));
    const { attached, reviewQueue } = aggregate(items, placesData.places || []);
    if (attached) {
      await writeFile(path.join(DATA, 'places.json'), JSON.stringify(placesData, null, 2) + '\n');
      console.log(`Attached ${attached} new mention(s) to existing places`);
    }
    await writeFile(path.join(DATA, 'review-queue.json'),
      JSON.stringify({ generatedAt: new Date().toISOString(), candidates: reviewQueue }, null, 2) + '\n');
    if (reviewQueue.length) console.log(`${reviewQueue.length} possible match(es) flagged in data/review-queue.json for human review`);
  } catch (err) {
    console.warn('Aggregation skipped:', err.message);
  }
}

main().catch((err) => {
  console.error('Refresh failed:', err);
  process.exitCode = 0; // never break CI/deploy over a feed hiccup
});
