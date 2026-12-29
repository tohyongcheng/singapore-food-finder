"use strict";
/* Singapore Food Finder frontend — vanilla TS, compiled to a classic script
   with no import/export statements in the emitted app.js. */
/* ---------- DOM helpers ---------- */
// Required element: index.html is ours, so a missing hook is a bug — fail loud
// in one place instead of sprinkling non-null assertions through the file.
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- callers name the element type
function $(selector) {
    const element = document.querySelector(selector);
    if (!element)
        throw new Error(`Missing element: ${selector}`);
    return element;
}
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- callers name the element type
function $maybe(selector) {
    return document.querySelector(selector);
}
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- callers name the element type
function byId(id) {
    const element = document.querySelector(`#${CSS.escape(id)}`);
    if (!element)
        throw new Error(`Missing element: #${id}`);
    return element;
}
/* ---------- untrusted JSON narrowing ----------
   Fetch/localStorage payloads are `unknown` until shape-checked here; the
   rest of the file only ever sees the shared types. Malformed entries are
   dropped (or defaulted) rather than trusted via a cast. */
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function asString(value, fallback = '') {
    return typeof value === 'string' ? value : fallback;
}
function asNullableString(value) {
    return typeof value === 'string' && value ? value : null;
}
function asStringArray(value) {
    return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}
function parsePlatform(value) {
    switch (value) {
        case 'instagram':
        case 'youtube':
        case 'tiktok':
        case 'article':
        case 'facebook':
            return value;
        default:
            return 'article';
    }
}
function parseMention(value) {
    if (!isRecord(value))
        return null;
    const creator = asString(value.creator);
    const url = asString(value.url);
    if (!creator || !url)
        return null;
    return {
        creator,
        platform: parsePlatform(value.platform),
        title: asString(value.title),
        url,
        date: asNullableString(value.date),
        dateAdded: asNullableString(value.dateAdded),
    };
}
function parseRegion(value) {
    switch (value) {
        case 'Central':
        case 'East':
        case 'West':
        case 'North':
        case 'North-East':
            return value;
        default:
            return null;
    }
}
function parsePriceBand(value) {
    return value === '$' || value === '$$' || value === '$$$' ? value : 'unknown';
}
function parseHalal(value) {
    return value === 'yes' ? 'yes' : 'unknown';
}
function parsePlace(value) {
    if (!isRecord(value))
        return null;
    const id = asString(value.id);
    const name = asString(value.name);
    const lat = value.lat;
    const lng = value.lng;
    if (!id || !name || typeof lat !== 'number' || !Number.isFinite(lat))
        return null;
    if (typeof lng !== 'number' || !Number.isFinite(lng))
        return null;
    const region = parseRegion(value.region);
    if (!region)
        return null;
    const mentions = Array.isArray(value.mentions)
        ? value.mentions.map(parseMention).filter((mention) => mention !== null)
        : [];
    return {
        id,
        name,
        dish: asString(value.dish),
        area: asString(value.area),
        region,
        address: asString(value.address),
        lat,
        lng,
        priceBand: parsePriceBand(value.priceBand),
        tags: asStringArray(value.tags),
        halal: parseHalal(value.halal),
        dateAdded: asString(value.dateAdded),
        coordAccuracy: asString(value.coordAccuracy),
        mentions,
        matchKey: asString(value.matchKey),
    };
}
function parseCreator(value) {
    if (!isRecord(value))
        return null;
    const name = asString(value.name);
    if (!name)
        return null;
    return {
        name,
        blurb: asString(value.blurb),
        url: asString(value.url),
        instagram: asNullableString(value.instagram),
        youtube: asNullableString(value.youtube),
        youtubeChannelId: asNullableString(value.youtubeChannelId),
        youtubeHandle: asNullableString(value.youtubeHandle),
        tiktok: asNullableString(value.tiktok),
    };
}
function parseFeedItem(value) {
    if (!isRecord(value))
        return null;
    const title = asString(value.title);
    const url = asString(value.url);
    if (!title || !url)
        return null;
    return {
        creator: asString(value.creator),
        platform: parsePlatform(value.platform),
        title,
        url,
        date: asNullableString(value.date),
        summary: asString(value.summary),
    };
}
function parseUser(value) {
    if (!isRecord(value))
        return null;
    const email = asString(value.email);
    const name = asString(value.name);
    if (!email && !name)
        return null;
    return { name, email, picture: asString(value.picture) };
}
function parseConfig(value) {
    if (!isRecord(value))
        return null;
    if (typeof value.authEnabled !== 'boolean' || typeof value.previewMode !== 'boolean')
        return null;
    return {
        authEnabled: value.authEnabled,
        previewMode: value.previewMode,
        mapsApiKey: asNullableString(value.mapsApiKey),
        user: parseUser(value.user),
    };
}
function parseList(value, key, parse) {
    if (!isRecord(value) || !Array.isArray(value[key]))
        return [];
    return value[key].map(parse).filter((item) => item !== null);
}
function loadFavourites() {
    try {
        const parsed = JSON.parse(localStorage.getItem('sff_favourites') || '[]');
        // Validate: a corrupted/hostile value must not break boot or smuggle
        // non-string ids into dataset comparisons.
        return new Set(asStringArray(parsed));
    }
    catch {
        return new Set();
    }
}
/* ---------- content cache (instant repeat visits) ----------
   Last successful places+creators payload in localStorage, rendered
   immediately on load while fresh data fetches in the background
   (stale-while-revalidate). Content is public (no login to browse), so
   the cache is used signed-out too and survives sign-out. Versioned key:
   a schema change bumps _v1 and old
   entries are simply ignored. */
const CONTENT_CACHE_KEY = 'sff_content_v1';
const CONTENT_CACHE_MAX_BYTES = 1_500_000;
const CONTENT_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
function contentHash(places, creators) {
    const text = JSON.stringify({ places, creators });
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16);
}
function readContentCache() {
    try {
        const raw = localStorage.getItem(CONTENT_CACHE_KEY);
        if (!raw || raw.length > CONTENT_CACHE_MAX_BYTES)
            return null;
        const parsed = JSON.parse(raw);
        if (!isRecord(parsed) || parsed.v !== 1)
            return null;
        if (typeof parsed.savedAt !== 'number' || Date.now() - parsed.savedAt > CONTENT_CACHE_MAX_AGE_MS) {
            return null;
        }
        const places = parseList(parsed, 'places', parsePlace);
        if (!places.length)
            return null;
        return {
            hash: asString(parsed.hash),
            places,
            creators: parseList(parsed, 'creators', parseCreator),
        };
    }
    catch {
        return null;
    }
}
function writeContentCache(places, creators) {
    const hash = contentHash(places, creators);
    try {
        const text = JSON.stringify({ v: 1, savedAt: Date.now(), hash, places, creators });
        if (text.length <= CONTENT_CACHE_MAX_BYTES)
            localStorage.setItem(CONTENT_CACHE_KEY, text);
    }
    catch {
        // Quota/private-mode: instant render is a nicety, never break boot.
        try {
            localStorage.removeItem(CONTENT_CACHE_KEY);
        }
        catch {
            /* storage unavailable entirely */
        }
    }
    return hash;
}
const state = {
    config: null,
    configLoadFailed: false,
    places: [],
    creators: [],
    userPos: null,
    userPosSource: null,
    locState: 'unknown',
    visibleLimit: 10,
    lastFilterSig: '',
    selectedId: null,
    favourites: loadFavourites(),
    map: null,
    markers: [],
    mapPlaces: [],
    mapZoom: 11,
    lastFitSig: '',
    wnPlacesExpanded: false,
    wnMentionsExpanded: false,
    wnFeedExpanded: false,
    feedItems: [],
};
const GOOGLE_G = '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C36.9 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z"/></svg>';
const SHARE_ICON = '<svg class="share-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v13M7.5 7.5L12 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 13v7a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
const HEART = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-7.5-4.7-10-9.3C.4 8.6 2.4 5 5.7 5c2 0 3.4 1.1 4.3 2.4h4C15 6.1 16.4 5 18.3 5c3.3 0 5.3 3.6 3.7 6.7C19.5 16.3 12 21 12 21z" fill="currentColor" transform="scale(.92) translate(1,0)"/></svg>';
/* ---------- escaping + URL allowlisting ----------
   Every interpolation of place/creator/feed/user data into HTML goes
   through esc(); every href/src built from data additionally goes through
   safeUrl() so javascript:/data: URLs in data can never become live. */
const ESC_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};
function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ESC_MAP[char] ?? char);
}
function safeUrl(value) {
    if (!value)
        return '#';
    try {
        const url = new URL(value.trim());
        return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '#';
    }
    catch {
        return '#';
    }
}
function safeUrlOrNull(value) {
    const url = safeUrl(value);
    return url === '#' ? null : url;
}
/* Social handles become a single URL path segment: validate the charset
   Instagram/TikTok actually allow, then encode. Anything else is omitted
   rather than linked. */
function handleUrl(base, handle) {
    if (!/^[A-Za-z0-9._]{1,64}$/.test(handle))
        return null;
    return `${base}${encodeURIComponent(handle)}`;
}
function degreesToRad(degrees) {
    return (degrees * Math.PI) / 180;
}
function haversineKm(a, b) {
    const radiusKm = 6371;
    const rad = degreesToRad;
    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * radiusKm * Math.asin(Math.sqrt(h));
}
function fmtDist(km) {
    if (km == null)
        return '';
    // Coordinates are approximate, so distances are too — say so with "~".
    return km < 1 ? `~${Math.round(km * 1000)} m away` : `~${km.toFixed(1)} km away`;
}
function mapsSearchUrl(place) {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${place.name} ${place.address}`)}`;
}
function mapsDirectionsUrl(place) {
    // Name + address query, NOT raw lat/lng: our coordinates are approximate,
    // so let Google resolve the actual stall instead of pinning a wrong block.
    const dest = encodeURIComponent([place.name, place.address || place.area, 'Singapore'].filter(Boolean).join(', '));
    return `https://www.google.com/maps/dir/?api=1&destination=${dest}`;
}
const PLATFORM_LABEL = {
    instagram: 'Instagram',
    youtube: 'YouTube',
    tiktok: 'TikTok',
    article: 'Article',
    facebook: 'Facebook',
};
function creatorNames(place) {
    return [...new Set(place.mentions.map((mention) => mention.creator))];
}
function mentionVerb(mention) {
    return mention.platform === 'youtube'
        ? 'watch'
        : mention.platform === 'instagram' || mention.platform === 'tiktok'
            ? 'view post'
            : 'read';
}
function mentionsHtml(place, limit = Number.POSITIVE_INFINITY) {
    const names = creatorNames(place);
    const head = names.length > 1
        ? `Featured by <strong>${names.length} creators</strong> (${esc(names.join(', '))}):`
        : `Featured by <strong>${esc(names[0] ?? '')}</strong>:`;
    const all = place.mentions;
    const items = all
        .slice(0, limit)
        .map((mention) => `<li>
      <span class="platform-tag platform-${esc(mention.platform)}">${esc(PLATFORM_LABEL[mention.platform])}</span>
      <strong>${esc(mention.creator)}</strong> — <a href="${esc(safeUrl(mention.url))}" target="_blank" rel="noopener noreferrer">${mentionVerb(mention)}: “${esc(mention.title)}”</a>${mention.date ? ` <span class="meta">(${esc(mention.date)})</span>` : ''}
    </li>`)
        .join('');
    const more = all.length > limit
        ? `<p class="more-mentions">+ ${all.length - limit} more creator ${all.length - limit === 1 ? 'mention' : 'mentions'} in details</p>`
        : '';
    return `${head}<ul class="mentions">${items}</ul>${more}`;
}
/* Mobile card credit: one line, each creator name links to their original.
   Full mention list stays on desktop cards + detail sheet. */
function creditSummaryHtml(place) {
    const seen = new Set();
    const links = [];
    for (const mention of place.mentions) {
        if (seen.has(mention.creator))
            continue;
        seen.add(mention.creator);
        links.push(`<a href="${esc(safeUrl(mention.url))}" target="_blank" rel="noopener noreferrer" aria-label="${esc(mention.creator)} — ${esc(mentionVerb(mention))} the original">${esc(mention.creator)}</a>`);
    }
    const extra = place.mentions.length - links.length;
    return `<span class="credit-by">by</span> ${links.join('<span class="credit-dot" aria-hidden="true">·</span>')}${extra > 0 ? `<span class="credit-more">+${extra} more</span>` : ''}<span class="credit-chevron" aria-hidden="true">›</span>`;
}
/* ---------- what's new ----------
   Additions to the dataset in the last 7 days, by real dateAdded stamps:
   places by Place.dateAdded, mentions by Mention.dateAdded (when the
   mention entered the dataset — not the source publish date). The launch
   catalogue (earliest dateAdded in the dataset) is excluded: it is the
   starting map, not news. If nothing landed this week, the most recent
   additions are shown instead, labelled with their actual dates. */
const WN_WINDOW_DAYS = 7;
const WN_CAP = 6;
const WN_FEED_CAP = 8;
function parseDateOnly(value) {
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value))
        return null;
    const [y = 0, m = 0, d = 0] = value.split('-').map(Number);
    const ms = new Date(y, m - 1, d).getTime();
    return Number.isNaN(ms) ? null : ms;
}
function daysAgo(dateOnly) {
    const ms = parseDateOnly(dateOnly);
    if (ms === null)
        return null;
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    return Math.round((today - ms) / 86_400_000);
}
function exactDate(dateOnly) {
    const ms = parseDateOnly(dateOnly);
    if (ms === null)
        return dateOnly;
    return new Date(ms).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', year: 'numeric' });
}
function relativeDate(dateOnly) {
    const diff = daysAgo(dateOnly);
    if (diff === null)
        return exactDate(dateOnly);
    if (diff <= 0)
        return 'today';
    if (diff === 1)
        return 'yesterday';
    if (diff < 7)
        return `${diff} days ago`;
    if (diff < 14)
        return '1 week ago';
    if (diff < 30)
        return `${Math.floor(diff / 7)} weeks ago`;
    return exactDate(dateOnly);
}
function addedBadge(dateOnly) {
    return `<span class="badge wn-badge" title="Added ${esc(exactDate(dateOnly))}">Added ${esc(relativeDate(dateOnly))}</span>`;
}
function wnInWindow(dateOnly) {
    const diff = daysAgo(dateOnly);
    return diff !== null && diff >= 0 && diff <= WN_WINDOW_DAYS;
}
function whatsNewData() {
    const seedDate = state.places
        .map((place) => place.dateAdded)
        .filter((date) => parseDateOnly(date) !== null)
        .reduce((min, date) => (min === undefined || date < min ? date : min), undefined);
    // oxlint-disable unicorn/no-array-sort -- ES2022 lib target; toSorted needs ES2023
    const newPlaces = state.places
        .filter((place) => place.dateAdded !== seedDate && wnInWindow(place.dateAdded))
        .sort((a, b) => b.dateAdded.localeCompare(a.dateAdded) || a.name.localeCompare(b.name));
    const newMentions = [];
    for (const place of state.places) {
        for (const mention of place.mentions) {
            // Known spot = the place was already on the map before this mention
            // arrived; mentions that arrived with a new place ride along above.
            if (mention.dateAdded &&
                mention.dateAdded !== seedDate &&
                place.dateAdded < mention.dateAdded &&
                wnInWindow(mention.dateAdded)) {
                newMentions.push({ place, mention });
            }
        }
    }
    newMentions.sort((a, b) => (b.mention.dateAdded ?? '').localeCompare(a.mention.dateAdded ?? '') ||
        a.place.name.localeCompare(b.place.name));
    const recentPlaces = [...state.places]
        .filter((place) => parseDateOnly(place.dateAdded) !== null)
        .sort((a, b) => b.dateAdded.localeCompare(a.dateAdded) || a.name.localeCompare(b.name))
        .slice(0, WN_CAP);
    // oxlint-enable unicorn/no-array-sort
    return { newPlaces, newMentions, recentPlaces };
}
function wnEatenBtn(place) {
    const eaten = Boolean(window.SFFEaten?.isEaten(place.id));
    return `<button class="btn btn-ghost wn-eaten${eaten ? ' is-eaten' : ''}" type="button" data-wn-eaten="${esc(place.id)}" aria-pressed="${eaten}" aria-label="${eaten ? `Eaten at ${esc(place.name)}. Tap to uncheck.` : `Mark ${esc(place.name)} as eaten`}">${eaten ? '✓ Eaten' : 'Mark eaten'}</button>`;
}
function wnPlaceRow(place) {
    return `<article class="wn-row" data-wn-open="${esc(place.id)}">
    <div class="wn-row-main">
      <h4>${esc(place.name)}</h4>
      <p class="wn-meta">${esc(place.dish)} · ${esc(place.area)}</p>
      <p class="wn-credit">${creditSummaryHtml(place)}</p>
    </div>
    <div class="wn-row-side">
      ${addedBadge(place.dateAdded)}
      ${wnEatenBtn(place)}
    </div>
  </article>`;
}
function wnMentionRow({ place, mention }) {
    const sourceDate = mention.date && mention.date !== mention.dateAdded
        ? ` · ${esc(PLATFORM_LABEL[mention.platform])} ${esc(exactDate(mention.date))}`
        : ` · ${esc(PLATFORM_LABEL[mention.platform])}`;
    return `<article class="wn-row" data-wn-open="${esc(place.id)}">
    <div class="wn-row-main">
      <h4>${esc(place.name)}</h4>
      <p class="wn-meta">${esc(place.dish)} · ${esc(place.area)}</p>
      <p class="wn-credit"><strong>${esc(mention.creator)}</strong> — <a href="${esc(safeUrl(mention.url))}" target="_blank" rel="noopener noreferrer">${mentionVerb(mention)}: “${esc(mention.title)}”</a>${sourceDate}</p>
    </div>
    <div class="wn-row-side">
      ${mention.dateAdded ? addedBadge(mention.dateAdded) : ''}
      ${wnEatenBtn(place)}
    </div>
  </article>`;
}
function wnMoreBtn(id, total, expanded, noun) {
    const btn = $maybe(id);
    if (!btn)
        return;
    btn.hidden = total <= WN_CAP;
    btn.textContent = expanded ? 'Show less' : `Show all ${total} ${noun}`;
    btn.setAttribute('aria-expanded', String(expanded));
}
function renderWhatsNew() {
    const placesEl = $maybe('#wn-new-places');
    const mentionsEl = $maybe('#wn-new-mentions');
    if (!placesEl || !mentionsEl)
        return;
    const { newPlaces, newMentions, recentPlaces } = whatsNewData();
    const total = newPlaces.length + newMentions.length;
    const stripText = $maybe('#wn-strip-text');
    const stripCount = $maybe('#wn-strip-count');
    if (stripText) {
        stripText.textContent =
            total > 0
                ? `${total} update${total === 1 ? '' : 's'} this week — ${newPlaces.length} new place${newPlaces.length === 1 ? '' : 's'}`
                : 'See the latest additions & creator posts';
    }
    if (stripCount) {
        stripCount.hidden = total === 0;
        stripCount.textContent = total ? String(total) : '';
    }
    const heading = $maybe('#wn-places-heading');
    if (newPlaces.length) {
        if (heading)
            heading.textContent = 'New places this week';
        const shown = state.wnPlacesExpanded ? newPlaces : newPlaces.slice(0, WN_CAP);
        placesEl.innerHTML = shown.map(wnPlaceRow).join('');
        wnMoreBtn('#wn-places-more', newPlaces.length, state.wnPlacesExpanded, 'new places');
    }
    else if (total === 0 && recentPlaces.length) {
        // Quiet week: honest empty state, then the most recent additions with
        // their real dates so the section is still useful.
        if (heading)
            heading.textContent = 'Most recent additions';
        placesEl.innerHTML =
            '<p class="wn-empty">Nothing new this week — check back Monday for the next drop. Meanwhile, the latest spots to join the map:</p>' +
                recentPlaces.map(wnPlaceRow).join('');
        wnMoreBtn('#wn-places-more', 0, false, 'new places');
    }
    else {
        if (heading)
            heading.textContent = 'New places this week';
        placesEl.innerHTML =
            '<p class="wn-empty">No new places this week — check back Monday for the next drop.</p>';
        wnMoreBtn('#wn-places-more', 0, false, 'new places');
    }
    if (newMentions.length) {
        const shown = state.wnMentionsExpanded ? newMentions : newMentions.slice(0, WN_CAP);
        mentionsEl.innerHTML = shown.map(wnMentionRow).join('');
        wnMoreBtn('#wn-mentions-more', newMentions.length, state.wnMentionsExpanded, 'new mentions');
    }
    else {
        mentionsEl.innerHTML =
            '<p class="wn-empty">No fresh mentions of known spots this week — creators are probably out eating right now.</p>';
        wnMoreBtn('#wn-mentions-more', 0, false, 'new mentions');
    }
}
/* ---------- optional sign-in UI ----------
   Browsing needs no login. Sign-in only adds cross-device eaten sync and
   a named leaderboard identity, so it is positioned as sync, never a gate. */
function renderAuth() {
    const config = state.config ?? {
        authEnabled: false,
        previewMode: true,
        mapsApiKey: null,
        user: null,
    };
    const { authEnabled, user } = config;
    const area = $('#auth-area');
    const hero = $('#hero-auth');
    const note = $('#auth-note');
    const params = new URLSearchParams(location.search);
    if (user) {
        const picture = safeUrlOrNull(user.picture);
        const displayName = user.name || user.email;
        const initial = esc((displayName.trim()[0] ?? '?').toUpperCase());
        area.innerHTML = `<span class="user-chip" title="${esc(displayName)}">${picture
            ? `<img src="${esc(picture)}" alt="">`
            : `<span class="user-initial" aria-hidden="true">${initial}</span>`}<span class="user-name">${esc(displayName)}</span></span>
      <a class="btn btn-ghost signout-btn" href="/auth/logout">Sign out</a>`;
        hero.innerHTML = '<a class="btn btn-primary" href="#app">See good food near me</a>';
        note.textContent = `Welcome back${user.name ? `, ${user.name.split(' ')[0]}` : ''}! Your check-offs sync across devices.`;
    }
    else if (authEnabled) {
        area.innerHTML = `<a class="btn btn-google" href="/auth/google" title="Optional — syncs your check-offs across devices">${GOOGLE_G} <span class="signin-long">Sign in to sync</span><span class="signin-short">Sign in</span></a>`;
        hero.innerHTML =
            '<a class="btn btn-primary" href="#app">See good food near me</a> ' +
                `<a class="btn btn-ghost" href="/auth/google">${GOOGLE_G} Sign in to sync</a>`;
        note.textContent = state.configLoadFailed
            ? 'No login needed to browse — sign-in status just couldn’t be checked right now.'
            : params.get('auth') === 'error'
                ? 'Sign-in didn’t go through — no worries, everything still works without it. Try again to sync check-offs.'
                : 'No login needed — browse, search and check off freely. Sign in only to sync your check-offs across devices.';
    }
    else {
        area.innerHTML = '';
        hero.innerHTML = '<a class="btn btn-primary" href="#app">Explore the food map</a>';
        note.textContent = 'No login needed — browse, search and check off freely on this device.';
    }
}
/* ---------- data ---------- */
async function fetchData() {
    const [placesRes, creatorsRes] = await Promise.all([fetch('/api/places'), fetch('/api/creators')]);
    if (!placesRes.ok)
        throw new Error(`places HTTP ${placesRes.status}`);
    const placesData = await placesRes.json();
    return {
        places: parseList(placesData, 'places', parsePlace),
        creators: creatorsRes.ok
            ? parseList((await creatorsRes.json()), 'creators', parseCreator)
            : [],
    };
}
/* Background revalidation after a cached instant render: swap in fresh
   data only if it actually changed, preserving the user's filter picks. */
async function refreshDataInBackground(cachedHash) {
    try {
        const fresh = await fetchData();
        const hash = writeContentCache(fresh.places, fresh.creators);
        if (hash === cachedHash)
            return;
        const picked = ['filter-region', 'filter-creator', 'filter-tag'].map((id) => byId(id).value);
        state.places = fresh.places;
        state.creators = fresh.creators;
        fillFilters();
        ['filter-region', 'filter-creator', 'filter-tag'].forEach((id, i) => {
            byId(id).value = picked[i] ?? '';
        });
        renderCreators();
        renderList();
        renderWhatsNew();
    }
    catch {
        /* Offline mid-visit: keep showing the cached render. */
    }
}
function renderFeedList() {
    const list = $('#feed-list');
    const items = state.feedItems;
    if (!items.length) {
        list.innerHTML =
            '<p class="loading">No fresh posts right now — check back soon, the creators never stop eating.</p>';
        return;
    }
    const shown = state.wnFeedExpanded ? items : items.slice(0, WN_FEED_CAP);
    list.innerHTML = shown
        .map((item) => {
        const dateOnly = item.date ? item.date.slice(0, 10) : null;
        const when = dateOnly ? relativeDate(dateOnly) : '';
        const exact = dateOnly ? exactDate(dateOnly) : '';
        return `<article class="feed-item">
        <a href="${esc(safeUrl(item.url))}" target="_blank" rel="noopener noreferrer">${esc(item.title)}</a>
        <span class="feed-meta"><span class="feed-creator">${esc(item.creator)}</span>${when ? `<br><span title="${esc(exact)}">${esc(when)}</span>` : ''}</span>
      </article>`;
    })
        .join('');
    const btn = $maybe('#wn-feed-more');
    if (btn) {
        btn.hidden = items.length <= WN_FEED_CAP;
        btn.textContent = state.wnFeedExpanded ? 'Show less' : `Show all ${items.length} posts`;
        btn.setAttribute('aria-expanded', String(state.wnFeedExpanded));
    }
}
async function loadFeed() {
    const list = $('#feed-list');
    try {
        const res = await fetch('/api/feed');
        if (!res.ok)
            throw new Error(`feed HTTP ${res.status}`);
        state.feedItems = parseList((await res.json()), 'items', parseFeedItem);
        renderFeedList();
    }
    catch {
        list.innerHTML =
            '<p class="loading">Couldn’t load the latest posts just now — the food map above still works fine.</p>';
    }
}
/* ---------- filters ---------- */
function fillFilters() {
    // oxlint-disable unicorn/no-array-sort -- ES2022 lib target; toSorted needs ES2023
    const regions = [...new Set(state.places.map((place) => place.region).filter(Boolean))].sort();
    const creators = [...new Set(state.places.flatMap((place) => creatorNames(place)))].sort();
    const tags = [...new Set(state.places.flatMap((place) => place.tags))].sort();
    // oxlint-enable unicorn/no-array-sort
    $('#filter-region').innerHTML =
        '<option value="">All Singapore</option>' +
            regions.map((region) => `<option>${esc(region)}</option>`).join('');
    $('#filter-creator').innerHTML =
        '<option value="">All creators</option>' +
            creators.map((creator) => `<option>${esc(creator)}</option>`).join('');
    $('#filter-tag').innerHTML =
        '<option value="">Anything shiok</option>' + tags.map((tag) => `<option>${esc(tag)}</option>`).join('');
    const halalCount = $maybe('#halal-count');
    if (halalCount) {
        halalCount.textContent = `(${state.places.filter((place) => place.halal === 'yes').length})`;
    }
}
function currentFilters() {
    return {
        q: $('#search').value.trim().toLowerCase(),
        region: $('#filter-region').value,
        creator: $('#filter-creator').value,
        platform: $('#filter-platform').value,
        tag: $('#filter-tag').value,
        price: $('#filter-price').value,
        radius: Number($('#filter-radius').value) || null,
        halal: $('#filter-halal').checked,
        favs: $('#filter-favs').checked,
        sort: $('#sort').value,
    };
}
/* Search: token-AND matching with Singapore food synonyms, so "bcm",
   "cai png" and "getfed" find what a local means. Each query term becomes a
   group of alternatives; a place matches when every group has an alternative
   whose tokens all appear in the place's searchable text. */
const SYNONYM_GROUPS = [
    ['bcm', 'bak chor mee', 'minced meat noodle', 'minced meat noodles'],
    ['ckt', 'char kway teow', 'fried kway teow', 'char kuey teow', 'kway teow'],
    ['cai png', 'economy rice', 'mixed rice', 'chap chye png'],
    ['getfed', 'get fed'],
    ['prata', 'roti prata'],
    ['hkm', 'hokkien mee', 'hokkien prawn mee', 'fried hokkien mee'],
    ['bkt', 'bak kut teh'],
    ['ccf', 'chee cheong fun'],
    ['ytf', 'yong tau foo', 'yong tofu', 'yong tau fu'],
    ['sethlui', 'seth lui'],
    ['misstamchiak', 'miss tam chiak'],
    ['danielfooddiary', 'daniel food diary'],
    ['wanton mee', 'wonton mee', 'wantan mee'],
    ['char siew', 'char siu', 'charsiew'],
    ['kway chap', 'kueh chap'],
    ['mee pok', 'mee pok tah'],
    ['nasi lemak', 'nasi lemaks'],
    ['chicken rice', 'hainanese chicken rice'],
    ['fishball', 'fish ball', 'fishballs'],
    ['carrot cake', 'chai tow kway', 'chai tao kway'],
    ['oyster omelette', 'orh luak', 'or luak', 'orh lua'],
    ['prawn mee', 'hae mee', 'prawn noodle', 'prawn noodles'],
    ['laksa', 'katong laksa'],
    ['satay', 'sate'],
    ['rojak', 'indian rojak'],
    ['kopi', 'coffee'],
    ['teh', 'tea'],
    ['dessert', 'desserts', 'sweet soup', 'cheng tng'],
    ['bbq', 'barbecue', 'barbeque'],
    ['cafe', 'café'],
];
const SEARCH_STOPWORDS = new Set([
    'shiok',
    'best',
    'good',
    'food',
    'near',
    'nearby',
    'me',
    'the',
    'in',
    'at',
    'singapore',
    'sg',
    'place',
    'places',
    'eat',
    'what',
]);
function normSearch(text) {
    return ` ${text
        .toLowerCase()
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()} `;
}
function queryGroups(query) {
    let rest = normSearch(query);
    const groups = [];
    // Longest synonym phrases first so "hokkien prawn mee" beats "hokkien mee".
    // oxlint-disable unicorn/no-array-sort -- ES2022 lib target; toSorted needs ES2023
    const phrases = SYNONYM_GROUPS.flatMap((group) => group.map((phrase) => [phrase, group])).sort((a, b) => b[0].length - a[0].length);
    // oxlint-enable unicorn/no-array-sort
    for (const [phrase, group] of phrases) {
        if (rest.includes(` ${phrase} `)) {
            groups.push(group);
            rest = rest.replace(` ${phrase} `, ' ');
        }
    }
    for (const token of rest.trim().split(' ').filter(Boolean)) {
        if (!SEARCH_STOPWORDS.has(token))
            groups.push([token]);
    }
    return groups;
}
function editDistance1(a, b) {
    if (Math.abs(a.length - b.length) > 1)
        return false;
    let i = 0;
    let j = 0;
    let edits = 0;
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) {
            i += 1;
            j += 1;
            continue;
        }
        edits += 1;
        if (edits > 1)
            return false;
        if (a.length > b.length)
            i += 1;
        else if (b.length > a.length)
            j += 1;
        else {
            i += 1;
            j += 1;
        }
    }
    return edits + (a.length - i) + (b.length - j) <= 1;
}
const hayCache = new Map();
function placeHaystack(place) {
    const cached = hayCache.get(place.id);
    if (cached)
        return cached;
    const hay = normSearch(`${place.name} ${place.dish} ${place.area} ${place.region} ${place.address} ${creatorNames(place).join(' ')} ${place.mentions.map((mention) => mention.title).join(' ')} ${place.tags.join(' ')}`);
    const entry = { hay, tokens: new Set(hay.trim().split(' ').filter(Boolean)) };
    hayCache.set(place.id, entry);
    return entry;
}
function tokenMatches(token, hayTokens) {
    if (hayTokens.has(token))
        return true;
    if (token.length < 4)
        return false;
    for (const candidate of hayTokens) {
        if (candidate.startsWith(token) || (token.length >= 5 && editDistance1(token, candidate))) {
            return true;
        }
    }
    return false;
}
function matchesSearch(place, query) {
    const groups = queryGroups(query);
    if (!groups.length)
        return true; // E.g. just "shiok" — show everything.
    const { hay, tokens } = placeHaystack(place);
    return groups.every((group) => group.some((alt) => (alt.includes(' ') ? hay.includes(` ${alt} `) : tokenMatches(alt, tokens))));
}
function latestMentionTime(place) {
    return Math.max(0, ...place.mentions.map((mention) => Date.parse(mention.date ?? '') || 0));
}
function visiblePlaces() {
    const filters = currentFilters();
    let list = state.places.map((place) => ({
        ...place,
        distanceKm: state.userPos ? haversineKm(state.userPos, place) : null,
    }));
    list = list.filter((place) => {
        if (filters.region && place.region !== filters.region)
            return false;
        if (filters.creator && !creatorNames(place).includes(filters.creator))
            return false;
        if (filters.platform && !place.mentions.some((mention) => mention.platform === filters.platform)) {
            return false;
        }
        if (filters.tag && !place.tags.includes(filters.tag))
            return false;
        if (filters.price && place.priceBand !== filters.price)
            return false;
        if (filters.halal && place.halal !== 'yes')
            return false;
        if (filters.favs && !state.favourites.has(place.id))
            return false;
        // SFF-EATEN hook: All/Eaten/Not-yet filter (eaten.ts).
        if (window.SFFEaten && !window.SFFEaten.matches(place.id))
            return false;
        if (filters.radius && (place.distanceKm == null || place.distanceKm > filters.radius))
            return false;
        if (filters.q && !matchesSearch(place, filters.q))
            return false;
        return true;
    });
    // oxlint-disable unicorn/no-array-sort -- ES2022 lib target; toSorted needs ES2023
    if (filters.sort === 'nearest' || (filters.sort === 'featured' && state.userPos)) {
        list.sort((a, b) => (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9));
    }
    else if (filters.sort === 'name') {
        list.sort((a, b) => a.name.localeCompare(b.name));
    }
    else if (filters.sort === 'most-featured') {
        list.sort((a, b) => creatorNames(b).length - creatorNames(a).length || b.mentions.length - a.mentions.length);
    }
    else {
        list.sort((a, b) => latestMentionTime(b) - latestMentionTime(a));
    }
    // oxlint-enable unicorn/no-array-sort
    return list;
}
/* ---------- list rendering ---------- */
function badges(place) {
    const bits = [];
    if (place.distanceKm != null) {
        bits.push(`<span class="badge dist">${esc(fmtDist(place.distanceKm))}</span>`);
    }
    if (place.priceBand && place.priceBand !== 'unknown') {
        bits.push(`<span class="badge badge-price">${esc(place.priceBand)}</span>`);
    }
    if (place.halal === 'yes')
        bits.push('<span class="badge halal">Halal</span>');
    const nCreators = creatorNames(place).length;
    if (nCreators > 1)
        bits.push(`<span class="badge featured">Featured by ${nCreators} creators</span>`);
    for (const tag of place.tags.slice(0, 3))
        bits.push(`<span class="badge badge-tag">${esc(tag)}</span>`);
    return bits.join('');
}
function cardHtml(place) {
    const fav = state.favourites.has(place.id);
    return `<article class="card${place.id === state.selectedId ? ' selected' : ''}" data-id="${esc(place.id)}">
    <div class="card-top">
      <h3>${esc(place.name)}</h3>
      <span class="card-chevron" aria-hidden="true">›</span>
      <button class="fav-btn" type="button" data-fav="${esc(place.id)}" aria-pressed="${fav}" aria-label="${fav ? 'Remove' : 'Save'} ${esc(place.name)} ${fav ? 'from' : 'to'} favourites">${HEART}</button>
    </div>
    <p class="dish">${esc(place.dish)}</p>
    <p class="meta">${esc(place.area)} · ${esc(place.address)}</p>
    <div class="badges">${badges(place)}</div>
    <div class="credit credit-full">${mentionsHtml(place, 3)}</div>
    <div class="credit credit-summary">${creditSummaryHtml(place)}</div>
    <div class="card-actions">
      <a class="btn btn-primary" href="${esc(mapsDirectionsUrl(place))}" target="_blank" rel="noopener noreferrer" aria-label="Directions to ${esc(place.name)}">Directions</a>
      <button class="btn btn-ghost btn-details" type="button" data-detail="${esc(place.id)}">Details</button>
      <button class="btn btn-ghost btn-share" type="button" data-share="${esc(place.id)}" aria-label="Share ${esc(place.name)}">${SHARE_ICON}<span class="share-label">Share</span></button>
    </div>
  </article>`;
}
function activeFilterCount() {
    const filters = currentFilters();
    return [
        filters.region,
        filters.creator,
        filters.platform,
        filters.tag,
        filters.price,
        filters.radius,
        filters.halal,
        filters.favs,
    ].filter(Boolean).length;
}
function renderList() {
    const list = visiblePlaces();
    const sig = JSON.stringify(currentFilters());
    if (sig !== state.lastFilterSig) {
        state.lastFilterSig = sig;
        state.visibleLimit = 10;
    }
    const shown = list.slice(0, state.visibleLimit);
    const placesEl = $('#places');
    placesEl.innerHTML = shown.map(cardHtml).join('');
    placesEl.setAttribute('aria-busy', 'false');
    $('#places-empty').hidden = list.length > 0;
    const moreBtn = $('#show-more');
    moreBtn.hidden = list.length <= shown.length;
    moreBtn.textContent = `Show more places (${list.length - shown.length} more)`;
    $('#result-count').textContent =
        list.length === 1
            ? '1 shiok spot found'
            : `${state.userPos ? 'Nearest first · ' : ''}Showing ${shown.length} of ${list.length} shiok spots`;
    const filtersClose = $maybe('#filters-close');
    if (filtersClose) {
        filtersClose.textContent = list.length === 1 ? 'Show 1 place' : `Show ${list.length} places`;
    }
    const count = activeFilterCount();
    const badge = $('#filters-count');
    badge.hidden = count === 0;
    badge.textContent = count ? String(count) : '';
    syncMarkers(list); // All filtered places pinned, not just the shown page.
    maybeFitMap(list);
}
/* Mobile: one pane at a time. Desktop shows both regardless of data-view. */
function switchView(view) {
    $('#app-grid').dataset.view = view;
    $('#view-list').setAttribute('aria-pressed', String(view === 'list'));
    $('#view-map').setAttribute('aria-pressed', String(view === 'map'));
    if (view === 'map') {
        void ensureMap(); // Lazy: first Map tap loads the engine.
        // Switching from a scrolled list leaves the map below a blank band:
        // the list pane (and its height) vanishes but scroll offset remains.
        // Bring the app back under the sticky header so the map fills the
        // screen right under the toolbar. Mobile only; desktop shows both.
        if (window.matchMedia('(max-width: 640px)').matches) {
            const app = document.getElementById('app');
            if (app && window.scrollY > app.offsetTop) {
                window.scrollTo({ top: Math.max(0, app.offsetTop - 58), behavior: 'instant' });
            }
        }
    }
    if (view === 'map' && state.map) {
        // Map was display:none; nudge both engines to recompute their size.
        requestAnimationFrame(() => {
            if (!state.map)
                return;
            if (state.map.kind === 'leaflet')
                state.map.map.invalidateSize();
            else if (window.google?.maps)
                google.maps.event.trigger(state.map.map, 'resize');
            if (state.userPos)
                showUserOnMap();
        });
    }
}
function creatorHandleLinks(creator) {
    const links = [];
    if (creator.instagram) {
        const url = handleUrl('https://www.instagram.com/', creator.instagram);
        if (url) {
            links.push(`<a href="${esc(url)}/" target="_blank" rel="noopener noreferrer"><span class="platform-tag platform-instagram">Instagram</span>@${esc(creator.instagram)}</a>`);
        }
    }
    if (creator.youtube) {
        links.push(`<a href="${esc(safeUrl(creator.youtube))}" target="_blank" rel="noopener noreferrer"><span class="platform-tag platform-youtube">YouTube</span>${esc(creator.youtubeHandle || 'channel')}</a>`);
    }
    if (creator.tiktok) {
        const url = handleUrl('https://www.tiktok.com/@', creator.tiktok);
        if (url) {
            links.push(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer"><span class="platform-tag platform-tiktok">TikTok</span>@${esc(creator.tiktok)}</a>`);
        }
    }
    return links.join('');
}
function renderCreators() {
    const counts = new Map();
    for (const place of state.places) {
        for (const name of creatorNames(place))
            counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    $('#creator-grid').innerHTML =
        state.creators
            .map((creator) => `<article class="creator-card">
    <h3>${esc(creator.name)}</h3>
    <p>${esc(creator.blurb)}</p>
    <p><span class="count">${counts.get(creator.name) ?? 0} spots</span> featured here</p>
    <div class="creator-handles">${creatorHandleLinks(creator)}</div>
    <a class="btn btn-ghost" href="${esc(safeUrl(creator.url))}" target="_blank" rel="noopener noreferrer">Visit ${esc(creator.name)}</a>
  </article>`)
            .join('') || '<p class="loading">Creator list loading…</p>';
}
/* ---------- detail dialog ---------- */
function openDetail(id) {
    const place = state.places.find((candidate) => candidate.id === id);
    if (!place)
        return;
    state.selectedId = id;
    const distanceKm = state.userPos ? haversineKm(state.userPos, place) : null;
    const fav = state.favourites.has(place.id);
    $('#detail-body').innerHTML = `
    <h2 id="detail-title">${esc(place.name)}</h2>
    <p class="dish">${esc(place.dish)}</p>
    <p class="meta">${esc(place.area)}${place.region ? ` · ${esc(place.region)}` : ''}<br>${esc(place.address)}</p>
    <div class="badges">${badges({ ...place, distanceKm })}</div>
    ${place.halal === 'yes' ? '<p class="meta">Halal status as stated by the source — double-check MUIS for the latest.</p>' : ''}
    <div class="credit">${mentionsHtml(place)}</div>
    <div class="card-actions">
      <a class="btn btn-primary" href="${esc(mapsDirectionsUrl(place))}" target="_blank" rel="noopener noreferrer">Get directions</a>
      <a class="btn btn-ghost" href="${esc(mapsSearchUrl(place))}" target="_blank" rel="noopener noreferrer">Google Maps</a>
      <button class="btn btn-ghost" type="button" data-fav="${esc(place.id)}" aria-pressed="${fav}">${fav ? 'Saved to favourites' : 'Save to favourites'}</button>
      <button class="btn btn-ghost" type="button" data-share="${esc(place.id)}">Share</button>
    </div>`;
    // SFF-EATEN hook: lets eaten.ts decorate the detail view.
    $('#detail-body').dataset.placeId = place.id;
    const dialog = $('#detail');
    if (!dialog.open)
        dialog.showModal();
    renderList();
    showMapCard(place);
    focusMarker(place);
}
window.SFFOpenDetail = openDetail; // SFF-EATEN hook: "surprise me" pick in eaten.ts.
/* ---------- map ----------
   Nicer map: themed teardrop pins (creator-count / eaten-✓ labels,
   selected enlarged), our own grid clustering (no extra CDN dependency,
   CSP stays tight), tap-pin mini card, radius circle, recenter + fit
   controls, all filtered places pinned. Google Maps when a key is
   configured, Leaflet/OSM fallback with equivalent pins/clusters. */
const SG_CENTER = { lat: 1.3521, lng: 103.8198 };
let mapInitPromise = null;
/* Pure clustering helpers (unit-testable logic, no map engine needed):
   grid-cell grouping whose cell shrinks as you zoom in; at street zoom
   every place gets its own pin. */
function clusterCellDeg(zoom) {
    if (zoom >= 16)
        return 0;
    if (zoom >= 15)
        return 0.0025;
    if (zoom >= 14)
        return 0.005;
    if (zoom >= 13)
        return 0.01;
    if (zoom >= 12)
        return 0.02;
    return 0.04;
}
function clusterPlaces(places, zoom) {
    const cell = clusterCellDeg(zoom);
    if (!cell) {
        return places.map((place) => ({ key: place.id, lat: place.lat, lng: place.lng, places: [place] }));
    }
    const groups = new Map();
    for (const place of places) {
        const key = `${Math.floor(place.lat / cell)}:${Math.floor(place.lng / cell)}`;
        const group = groups.get(key);
        if (group)
            group.push(place);
        else
            groups.set(key, [place]);
    }
    return [...groups.entries()].map(([key, group]) => ({
        key,
        lat: group.reduce((sum, place) => sum + place.lat, 0) / group.length,
        lng: group.reduce((sum, place) => sum + place.lng, 0) / group.length,
        places: group,
    }));
}
function placesBounds(places) {
    if (!places.length)
        return null;
    let minLat = 90;
    let maxLat = -90;
    let minLng = 180;
    let maxLng = -180;
    for (const place of places) {
        minLat = Math.min(minLat, place.lat);
        maxLat = Math.max(maxLat, place.lat);
        minLng = Math.min(minLng, place.lng);
        maxLng = Math.max(maxLng, place.lng);
    }
    return { minLat, maxLat, minLng, maxLng };
}
function themeColor(name, fallback) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}
function pinLabel(place) {
    if (window.SFFEaten?.isEaten(place.id))
        return '✓';
    const n = creatorNames(place).length;
    return n > 1 ? String(n) : '';
}
function pinColor(place) {
    if (place.id === state.selectedId)
        return themeColor('--amber', '#e9a13b');
    if (window.SFFEaten?.isEaten(place.id))
        return themeColor('--teal', '#0b6e5d');
    return themeColor('--red', '#d63d7c');
}
function pinSvg(color) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="46" viewBox="0 0 36 46">` +
        `<path d="M18 45C10 34 3 26 3 16a15 15 0 1 1 30 0c0 10-7 18-15 29z" fill="${color}" stroke="#ffffff" stroke-width="2.5"/>` +
        `<circle cx="18" cy="16" r="8.5" fill="#ffffff" fill-opacity="0.92"/></svg>`;
    return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
}
function clusterSvg(color) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">` +
        `<circle cx="24" cy="24" r="21" fill="${color}" fill-opacity="0.88" stroke="#ffffff" stroke-width="3"/>` +
        `<circle cx="24" cy="24" r="15" fill="none" stroke="#ffffff" stroke-opacity="0.55" stroke-width="2"/></svg>`;
    return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
}
/* Lazy + idempotent: the list and location never wait on a maps library.
   Leaflet assets load only when there is no Google Maps key (or Google
   fails) — with a key live, unpkg is never touched. */
function ensureMap() {
    if (state.map)
        return Promise.resolve(state.map);
    if (!mapInitPromise) {
        mapInitPromise = initMap().then(() => {
            if (state.map) {
                syncMarkers(visiblePlaces());
                if (state.userPos)
                    showUserOnMap();
                if ($('#app-grid').dataset.view === 'map')
                    switchView('map');
            }
            return state.map;
        });
    }
    return mapInitPromise;
}
function loadScript(src, integrity) {
    return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.async = true;
        script.addEventListener('load', () => resolve());
        script.addEventListener('error', () => reject(new Error(`Failed to load ${src}`)));
        if (integrity) {
            script.integrity = integrity;
            script.crossOrigin = '';
        }
        document.head.appendChild(script);
    });
}
async function loadLeaflet() {
    if (window.L)
        return true;
    try {
        const css = document.createElement('link');
        css.rel = 'stylesheet';
        css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
        css.integrity = 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=';
        css.crossOrigin = '';
        document.head.appendChild(css);
        await loadScript('https://unpkg.com/leaflet@1.9.4/dist/leaflet.js', 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=');
        return Boolean(window.L);
    }
    catch {
        return false;
    }
}
/* Light, low-clutter Google style: POI/transit labels off (our pins are
   the point), softened roads, theme-ish water/land tints. */
const GOOGLE_MAP_STYLES = [
    { featureType: 'poi', stylers: [{ visibility: 'off' }] },
    { featureType: 'transit', stylers: [{ visibility: 'off' }] },
    { featureType: 'road', elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
    { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#cfe8ef' }] },
    { featureType: 'landscape', elementType: 'geometry', stylers: [{ color: '#f7f3e4' }] },
    { featureType: 'road.highway', elementType: 'geometry', stylers: [{ color: '#ffe3b3' }] },
    { featureType: 'administrative', elementType: 'labels.text.fill', stylers: [{ color: '#5f7268' }] },
];
async function initMap() {
    const note = $('#map-note');
    if (state.config?.mapsApiKey) {
        try {
            await loadScript(`https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(state.config.mapsApiKey)}`);
            const map = new google.maps.Map($('#map'), {
                center: state.userPos ?? SG_CENTER,
                zoom: state.userPos ? 13 : 11,
                mapTypeControl: false,
                streetViewControl: false,
                fullscreenControl: false,
                gestureHandling: 'greedy',
                clickableIcons: false,
                styles: GOOGLE_MAP_STYLES,
            });
            state.map = { kind: 'google', map, userMarker: null, radiusCircle: null };
            state.mapZoom = map.getZoom();
            map.addListener('idle', () => {
                const zoom = map.getZoom();
                if (zoom !== state.mapZoom) {
                    state.mapZoom = zoom;
                    refreshMarkers();
                }
            });
            map.addListener('click', hideMapCard);
            note.textContent =
                'Tap a pin — number = creators who featured it, ✓ = eaten. Tap a cluster to zoom in.';
            return;
        }
        catch {
            /* Fall through to Leaflet. */
        }
    }
    if (await loadLeaflet()) {
        const map = L.map('map').setView(state.userPos ? [state.userPos.lat, state.userPos.lng] : [SG_CENTER.lat, SG_CENTER.lng], state.userPos ? 13 : 11);
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
            maxZoom: 19,
        }).addTo(map);
        state.map = { kind: 'leaflet', map, userMarker: null, radiusCircle: null };
        state.mapZoom = map.getZoom();
        map.on('zoomend', () => {
            state.mapZoom = map.getZoom();
            refreshMarkers();
        });
        map.on('click', hideMapCard);
        note.textContent = 'Tap a pin — number = creators who featured it, ✓ = eaten. Tap a cluster to zoom in.';
    }
    else {
        note.textContent = 'Map couldn’t load — use the Directions buttons, they open in Google Maps.';
    }
}
function clearMarkers() {
    for (const entry of state.markers) {
        if (entry.kind === 'google')
            entry.marker.setMap(null);
        else
            entry.marker.remove();
    }
    state.markers = [];
}
function syncMarkers(list) {
    state.mapPlaces = list;
    refreshMarkers();
    updateRadiusCircle();
}
function refreshMarkers() {
    if (!state.map)
        return;
    clearMarkers();
    const clusters = clusterPlaces(state.mapPlaces, state.mapZoom);
    for (const cluster of clusters) {
        if (cluster.places.length === 1 && cluster.places[0])
            addPin(cluster.places[0]);
        else
            addCluster(cluster);
    }
}
function addPin(place) {
    if (!state.map)
        return;
    const selected = place.id === state.selectedId;
    const label = pinLabel(place);
    const title = `${place.name} — featured by ${creatorNames(place).join(', ')}`;
    if (state.map.kind === 'google') {
        const width = selected ? 44 : 34;
        const height = selected ? 56 : 44;
        const marker = new google.maps.Marker({
            position: { lat: place.lat, lng: place.lng },
            map: state.map.map,
            title,
            zIndex: selected ? 999 : label ? 10 : 1,
            icon: {
                url: pinSvg(pinColor(place)),
                scaledSize: new google.maps.Size(width, height),
                anchor: new google.maps.Point(width / 2, height),
                labelOrigin: new google.maps.Point(width / 2, height * 0.36),
            },
            ...(label
                ? {
                    label: {
                        text: label,
                        color: pinColor(place),
                        fontSize: selected ? '15px' : '13px',
                        fontWeight: '800',
                    },
                }
                : {}),
        });
        marker.addListener('click', () => selectPlace(place.id, false));
        state.markers.push({ kind: 'google', marker });
    }
    else {
        const size = selected ? 44 : 34;
        const marker = L.marker([place.lat, place.lng], {
            title,
            zIndexOffset: selected ? 999 : 0,
            icon: L.divIcon({
                className: 'sff-pin-wrap',
                html: `<span class="sff-pin${selected ? ' selected' : ''}" style="background:${pinColor(place)}"><span>${esc(label || '●')}</span></span>`,
                iconSize: [size, size + 10],
                iconAnchor: [size / 2, size + 10],
            }),
        })
            .addTo(state.map.map)
            .bindTooltip(esc(title));
        marker.on('click', () => selectPlace(place.id, false));
        state.markers.push({ kind: 'leaflet', marker });
    }
}
function addCluster(cluster) {
    if (!state.map)
        return;
    const count = cluster.places.length;
    const title = `${count} places — tap to zoom in`;
    const onTap = () => {
        fitMapTo(cluster.places, true);
    };
    if (state.map.kind === 'google') {
        const size = count >= 30 ? 58 : count >= 10 ? 50 : 42;
        const marker = new google.maps.Marker({
            position: { lat: cluster.lat, lng: cluster.lng },
            map: state.map.map,
            title,
            zIndex: 5,
            icon: {
                url: clusterSvg(themeColor('--teal', '#0b6e5d')),
                scaledSize: new google.maps.Size(size, size),
                anchor: new google.maps.Point(size / 2, size / 2),
                labelOrigin: new google.maps.Point(size / 2, size / 2),
            },
            label: { text: String(count), color: '#ffffff', fontSize: '14px', fontWeight: '800' },
        });
        marker.addListener('click', onTap);
        state.markers.push({ kind: 'google', marker });
    }
    else {
        const size = count >= 30 ? 58 : count >= 10 ? 50 : 42;
        const marker = L.marker([cluster.lat, cluster.lng], {
            title,
            icon: L.divIcon({
                className: 'sff-cluster-wrap',
                html: `<span class="sff-cluster" style="background:${themeColor('--teal', '#0b6e5d')}">${count}</span>`,
                iconSize: [size, size],
                iconAnchor: [size / 2, size / 2],
            }),
        })
            .addTo(state.map.map)
            .bindTooltip(esc(title));
        marker.on('click', onTap);
        state.markers.push({ kind: 'leaflet', marker });
    }
}
/* Select from pin or list: highlight both, mini card on the map. */
function selectPlace(id, pan) {
    const place = state.places.find((candidate) => candidate.id === id);
    if (!place)
        return;
    state.selectedId = id;
    document.querySelectorAll('#places .card[data-id]').forEach((card) => {
        card.classList.toggle('selected', card.dataset.id === id);
    });
    refreshMarkers();
    showMapCard(place);
    if (pan)
        focusMarker(place);
}
function hideMapCard() {
    const card = $maybe('#map-card');
    if (card)
        card.hidden = true;
}
function showMapCard(place) {
    const card = $maybe('#map-card');
    if (!card)
        return;
    const distanceKm = state.userPos ? haversineKm(state.userPos, place) : null;
    const eaten = Boolean(window.SFFEaten?.isEaten(place.id));
    card.innerHTML = `
    <button class="map-card-close" type="button" aria-label="Close">×</button>
    <h3>${esc(place.name)}</h3>
    <p class="map-card-meta">${esc(place.dish)} · ${esc(place.area)}${distanceKm != null ? ` · ${esc(fmtDist(distanceKm))}` : ''}</p>
    <p class="map-card-credits">by ${esc(creatorNames(place).join(' · '))}</p>
    <div class="map-card-actions">
      <a class="btn btn-primary" href="${esc(mapsDirectionsUrl(place))}" target="_blank" rel="noopener noreferrer">Directions</a>
      <button class="btn btn-ghost" type="button" data-detail="${esc(place.id)}">Details</button>
      <button class="btn ${eaten ? 'eaten-btn is-eaten' : 'btn-ghost'}" type="button" data-map-eaten="${esc(place.id)}" aria-pressed="${eaten}">${eaten ? '✓ Eaten' : 'Mark eaten'}</button>
    </div>`;
    card.hidden = false;
    card.querySelector('.map-card-close')?.addEventListener('click', hideMapCard);
    card.querySelector('[data-map-eaten]')?.addEventListener('click', () => {
        window.SFFEaten?.toggle(place.id);
    });
}
function fitMapTo(places, zoomIn) {
    if (!state.map || !places.length)
        return;
    const bounds = placesBounds(places);
    if (!bounds)
        return;
    const single = places.length === 1 ? places[0] : null;
    if (single) {
        focusMarker(single);
        return;
    }
    if (state.map.kind === 'google') {
        const googleBounds = new google.maps.LatLngBounds();
        googleBounds.extend({ lat: bounds.minLat, lng: bounds.minLng });
        googleBounds.extend({ lat: bounds.maxLat, lng: bounds.maxLng });
        if (state.userPos && currentFilters().radius)
            googleBounds.extend(state.userPos);
        state.map.map.fitBounds(googleBounds, 48);
        // Clamp: identical-coordinate clusters would otherwise zoom to street
        // level; cluster taps also guarantee progress if bounds were tight.
        const target = zoomIn ? Math.min(16, state.mapZoom + 2) : 0;
        window.setTimeout(() => {
            if (state.map?.kind !== 'google')
                return;
            const zoom = state.map.map.getZoom();
            if (zoom > 16)
                state.map.map.setZoom(16);
            else if (target && zoom < target)
                state.map.map.setZoom(target);
        }, 350);
    }
    else {
        const corners = [
            [bounds.minLat, bounds.minLng],
            [bounds.maxLat, bounds.maxLng],
        ];
        if (state.userPos && currentFilters().radius)
            corners.push([state.userPos.lat, state.userPos.lng]);
        state.map.map.fitBounds(corners, { padding: [40, 40], maxZoom: 15 });
    }
}
/* Fit when search/filters change (not on sort/location churn), and only
   when the map is actually visible — desktop pane or mobile Map view. */
function maybeFitMap(list) {
    if (!state.map)
        return;
    const filters = currentFilters();
    const sig = JSON.stringify([
        filters.q,
        filters.region,
        filters.creator,
        filters.platform,
        filters.tag,
        filters.price,
        filters.halal,
        filters.favs,
        filters.radius,
    ]);
    if (sig === state.lastFitSig)
        return;
    const first = state.lastFitSig === '';
    state.lastFitSig = sig;
    if (first)
        return; // Initial view: user-centred or island-wide, don't yank.
    const mapVisible = window.matchMedia('(min-width: 901px)').matches || $('#app-grid').dataset.view === 'map';
    if (mapVisible && list.length)
        fitMapTo(list, false);
}
function updateRadiusCircle() {
    if (!state.map)
        return;
    const radiusKm = currentFilters().radius;
    const show = Boolean(state.userPos && radiusKm);
    if (state.map.kind === 'google') {
        if (!show || !state.userPos || !radiusKm) {
            state.map.radiusCircle?.setMap(null);
            state.map.radiusCircle = null;
            return;
        }
        if (!state.map.radiusCircle) {
            state.map.radiusCircle = new google.maps.Circle({
                map: state.map.map,
                center: state.userPos,
                radius: radiusKm * 1000,
                strokeColor: themeColor('--teal', '#0b6e5d'),
                strokeOpacity: 0.7,
                strokeWeight: 2,
                fillColor: themeColor('--teal', '#0b6e5d'),
                fillOpacity: 0.08,
                clickable: false,
            });
        }
        else {
            state.map.radiusCircle.setCenter(state.userPos);
            state.map.radiusCircle.setRadius(radiusKm * 1000);
        }
    }
    else {
        if (!show || !state.userPos || !radiusKm) {
            state.map.radiusCircle?.remove();
            state.map.radiusCircle = null;
            return;
        }
        if (!state.map.radiusCircle) {
            state.map.radiusCircle = L.circle([state.userPos.lat, state.userPos.lng], {
                radius: radiusKm * 1000,
                color: themeColor('--teal', '#0b6e5d'),
                weight: 2,
                fillColor: themeColor('--teal', '#0b6e5d'),
                fillOpacity: 0.08,
                interactive: false,
            }).addTo(state.map.map);
        }
        else {
            state.map.radiusCircle.setLatLng([state.userPos.lat, state.userPos.lng]);
            state.map.radiusCircle.setRadius(radiusKm * 1000);
        }
    }
}
function focusMarker(place) {
    if (!state.map)
        return;
    if (state.map.kind === 'google') {
        state.map.map.panTo({ lat: place.lat, lng: place.lng });
        state.map.map.setZoom(Math.max(state.map.map.getZoom(), 14));
    }
    else {
        state.map.map.setView([place.lat, place.lng], Math.max(state.map.map.getZoom(), 14));
    }
}
function showUserOnMap() {
    if (!state.map || !state.userPos)
        return;
    const { lat, lng } = state.userPos;
    const fillColor = themeColor('--teal', '#0b6e5d');
    if (state.map.kind === 'google') {
        if (state.map.userMarker)
            state.map.userMarker.setPosition({ lat, lng });
        else {
            state.map.userMarker = new google.maps.Marker({
                position: { lat, lng },
                map: state.map.map,
                title: 'You are here',
                zIndex: 1000,
                icon: {
                    path: google.maps.SymbolPath.CIRCLE,
                    scale: 9,
                    fillColor,
                    fillOpacity: 1,
                    strokeColor: '#fff',
                    strokeWeight: 2,
                },
            });
        }
        state.map.map.panTo({ lat, lng });
        state.map.map.setZoom(13);
    }
    else {
        if (state.map.userMarker)
            state.map.userMarker.setLatLng([lat, lng]);
        else {
            state.map.userMarker = L.circleMarker([lat, lng], {
                radius: 9,
                color: '#fff',
                weight: 2,
                fillColor,
                fillOpacity: 1,
            })
                .addTo(state.map.map)
                .bindTooltip('You are here');
        }
        state.map.map.setView([lat, lng], 13);
    }
    updateRadiusCircle();
}
/* ---------- location: nearby-first flow ---------- */
const LOC_KEY = 'sff_last_location_v1';
function readCachedPos() {
    try {
        const parsed = JSON.parse(localStorage.getItem(LOC_KEY) || 'null');
        if (isRecord(parsed) &&
            typeof parsed.lat === 'number' &&
            Number.isFinite(parsed.lat) &&
            Math.abs(parsed.lat) <= 90 &&
            typeof parsed.lng === 'number' &&
            Number.isFinite(parsed.lng) &&
            Math.abs(parsed.lng) <= 180) {
            return { lat: parsed.lat, lng: parsed.lng };
        }
    }
    catch {
        /* Ignore a corrupted cached location. */
    }
    return null;
}
function saveCachedPos(pos) {
    try {
        // Coarse (~100 m) — enough for "nearby", not a precise trail.
        localStorage.setItem(LOC_KEY, JSON.stringify({
            lat: Math.round(pos.lat * 1000) / 1000,
            lng: Math.round(pos.lng * 1000) / 1000,
            ts: Date.now(),
        }));
    }
    catch {
        /* Ignore private-mode/quota failures. */
    }
}
function setNearbyPanel(kind) {
    state.locState = kind;
    const panel = $maybe('#nearby-panel');
    if (!panel)
        return;
    const heading = $('#nearby-heading');
    const note = $('#nearby-note');
    const btn = $('#nearby-locate');
    const title = $('#nearby-title');
    const subtitle = $('#app-subtitle');
    panel.dataset.state = kind;
    const conf = {
        prompt: [
            '📍 Good food near you',
            `One tap and we'll sort ${state.places.length || 230} creator-featured places by distance from you. Meanwhile, here are featured spots island-wide.`,
            '📍 Show near me',
            'Good food near you',
            'Creator-featured spots — tap above and the nearest come first.',
        ],
        locating: [
            '📍 Finding you…',
            'Sorting the shiok spots nearest to you.',
            'Finding you…',
            'Good food near you',
            'One moment — finding your nearest creator-featured spots.',
        ],
        live: [
            '📍 Nearest first',
            'Sorted by distance from your current location.',
            'Update',
            'Good food near you',
            'Nearest creator-featured spots first. Tap Map to see them around you.',
        ],
        cached: [
            '📍 Near your last spot',
            'Distances are approximate from your last visit while we refresh your location.',
            'Update',
            'Good food near you',
            'Approximate distances from last time — updating now.',
        ],
        denied: [
            'Featured shiok spots',
            'Location is off, so here are creator favourites island-wide. Enable location in your browser settings, then tap retry.',
            'Retry location',
            'Featured good food',
            'Location is off — showing featured spots. Turn it on for nearest-first.',
        ],
        unavailable: [
            'Featured shiok spots',
            'Location isn’t available here, so here are creator favourites island-wide. Browsing by area works great too.',
            'Try location again',
            'Featured good food',
            'Showing featured creator spots across Singapore.',
        ],
    };
    const entry = conf[kind];
    if (!entry)
        return;
    [heading.textContent, note.textContent, btn.textContent, title.textContent, subtitle.textContent] = entry;
    btn.disabled = kind === 'locating';
    btn.setAttribute('aria-busy', String(kind === 'locating'));
    btn.classList.toggle('nearby-locate-small', kind === 'live');
    const chipsOn = Boolean(state.userPos);
    document.querySelectorAll('.radius-chips button').forEach((chip) => {
        chip.disabled = !chipsOn;
        chip.setAttribute('aria-pressed', String(chip.dataset.radius === $('#filter-radius').value));
    });
}
function applyPos(pos, source) {
    state.userPos = pos;
    state.userPosSource = source;
    $('#filter-radius').disabled = false;
    $('#sort').value = 'nearest';
    setNearbyPanel(source === 'live' ? 'live' : 'cached');
    $('#location-status').textContent =
        source === 'live'
            ? 'Got it! Showing the good food nearest to you first.'
            : 'Showing places near your last location (approximate) while we refresh.';
    showUserOnMap();
    renderList();
}
function locate() {
    if (!navigator.geolocation) {
        setNearbyPanel('unavailable');
        return;
    }
    const hadPos = Boolean(state.userPos);
    setNearbyPanel(hadPos ? state.locState : 'locating');
    const btn = $('#nearby-locate');
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    const done = () => {
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
    };
    navigator.geolocation.getCurrentPosition((pos) => {
        done();
        const point = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        saveCachedPos(point);
        applyPos(point, 'live');
    }, (err) => {
        done();
        if (state.userPos) {
            // Keep the cached nearby list — never a dead end.
            setNearbyPanel('cached');
            $('#location-status').textContent =
                'Couldn’t refresh your location — still showing places near your last spot.';
            renderList();
            return;
        }
        $('#sort').value = 'most-featured';
        setNearbyPanel(err.code === err.PERMISSION_DENIED ? 'denied' : 'unavailable');
        $('#location-status').textContent = 'Showing featured spots island-wide instead.';
        renderList();
    }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
}
/* Permission-aware start:
   granted -> auto-locate, no tap needed
   prompt  -> never cold-prompt; cached list if we have one, else one-tap button
   denied  -> featured fallback with retry */
async function initLocation() {
    const cached = readCachedPos();
    if (cached)
        applyPos(cached, 'cached');
    if (!navigator.geolocation) {
        if (!cached)
            setNearbyPanel('unavailable');
        return;
    }
    let perm = null;
    try {
        perm = (await navigator.permissions?.query({ name: 'geolocation' })) ?? null;
    }
    catch {
        perm = null;
    }
    if (!perm) {
        if (!cached)
            setNearbyPanel('prompt');
        return;
    }
    const react = () => {
        if (!perm)
            return;
        if (perm.state === 'granted')
            locate();
        else if (perm.state === 'denied' && !state.userPos) {
            $('#sort').value = 'most-featured';
            setNearbyPanel('denied');
            renderList();
        }
        else if (perm.state === 'prompt' && !cached)
            setNearbyPanel('prompt');
    };
    perm.addEventListener('change', react);
    react();
}
/* ---------- events ---------- */
function toggleFavourite(id) {
    if (state.favourites.has(id))
        state.favourites.delete(id);
    else
        state.favourites.add(id);
    try {
        localStorage.setItem('sff_favourites', JSON.stringify([...state.favourites]));
    }
    catch {
        /* Private mode: favourites still work for this page. */
    }
    renderList();
    if ($('#detail').open)
        openDetail(id);
}
async function sharePlace(id, btn) {
    const place = state.places.find((candidate) => candidate.id === id);
    const url = `${location.origin}${location.pathname}#place=${encodeURIComponent(id)}`;
    const text = place ? `${place.name} (${place.area}) — featured by ${creatorNames(place).join(', ')}` : url;
    try {
        if (navigator.share) {
            await navigator.share({ title: 'Singapore Food Finder', text, url });
            return;
        }
        await navigator.clipboard.writeText(`${text}\n${url}`);
        if (btn) {
            const label = btn.querySelector('.share-label');
            const old = label?.textContent ?? btn.textContent;
            if (label)
                label.textContent = 'Copied!';
            else
                btn.textContent = 'Copied!';
            setTimeout(() => {
                if (label)
                    label.textContent = old;
                else
                    btn.textContent = old;
            }, 1600);
        }
    }
    catch {
        /* User cancelled. */
    }
}
function bindEvents() {
    for (const id of [
        'search',
        'filter-region',
        'filter-creator',
        'filter-platform',
        'filter-tag',
        'filter-price',
        'filter-radius',
        'filter-halal',
        'filter-favs',
        'sort',
    ]) {
        byId(id).addEventListener('input', renderList);
        byId(id).addEventListener('change', renderList);
    }
    $('#nearby-locate').addEventListener('click', locate);
    document.querySelectorAll('.radius-chips button').forEach((chip) => {
        chip.addEventListener('click', () => {
            $('#filter-radius').value = chip.dataset.radius ?? '';
            setNearbyPanel(state.locState);
            renderList();
        });
    });
    $('#filter-radius').addEventListener('change', () => setNearbyPanel(state.locState));
    $('#show-more').addEventListener('click', () => {
        state.visibleLimit += 20;
        renderList();
    });
    const setFiltersOpen = (open) => {
        $('#filters-panel').classList.toggle('open', open);
        $('#filters-scrim').hidden = !open;
        document.body.classList.toggle('filters-open', open);
        $('#filters-toggle').setAttribute('aria-expanded', String(open));
        if (open)
            $('#filters-close').focus();
    };
    $('#filters-toggle').addEventListener('click', () => {
        setFiltersOpen(!$('#filters-panel').classList.contains('open'));
    });
    $('#filters-close').addEventListener('click', () => setFiltersOpen(false));
    $('#filters-scrim').addEventListener('click', () => setFiltersOpen(false));
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && $('#filters-panel').classList.contains('open')) {
            setFiltersOpen(false);
        }
    });
    $('#wn-places-more').addEventListener('click', () => {
        state.wnPlacesExpanded = !state.wnPlacesExpanded;
        renderWhatsNew();
    });
    $('#wn-mentions-more').addEventListener('click', () => {
        state.wnMentionsExpanded = !state.wnMentionsExpanded;
        renderWhatsNew();
    });
    $('#wn-feed-more').addEventListener('click', () => {
        state.wnFeedExpanded = !state.wnFeedExpanded;
        renderFeedList();
    });
    $('#view-list').addEventListener('click', () => switchView('list'));
    $('#view-map').addEventListener('click', () => switchView('map'));
    $('#map-recenter').addEventListener('click', () => {
        if (state.userPos) {
            void ensureMap().then(() => showUserOnMap());
        }
        else {
            locate();
            void ensureMap();
        }
    });
    $('#map-fit').addEventListener('click', () => {
        void ensureMap().then(() => fitMapTo(state.mapPlaces, false));
    });
    // Eaten toggles + theme switches recolour pins / refresh the mini card.
    document.addEventListener('sff:eaten-changed', () => {
        renderWhatsNew(); // Mark-eaten buttons in What's new stay in sync.
        refreshMarkers();
        const selected = state.places.find((place) => place.id === state.selectedId);
        if (selected && !$maybe('#map-card')?.hidden)
            showMapCard(selected);
    });
    document.addEventListener('click', (event) => {
        if (event.target instanceof Element && event.target.closest('[data-theme-choice]')) {
            window.setTimeout(refreshMarkers, 50);
        }
    });
    // Desktop: hovering a list card highlights its pin (no list re-render).
    document.addEventListener('mouseover', (event) => {
        if (!(event.target instanceof Element))
            return;
        if (!window.matchMedia('(min-width: 901px)').matches || !state.map)
            return;
        const card = event.target.closest('#places .card[data-id]');
        if (card?.dataset.id && card.dataset.id !== state.selectedId) {
            state.selectedId = card.dataset.id;
            document.querySelectorAll('#places .card[data-id]').forEach((other) => {
                other.classList.toggle('selected', other.dataset.id === state.selectedId);
            });
            refreshMarkers();
        }
    });
    $('#clear-filters').addEventListener('click', () => {
        $('#search').value = '';
        for (const id of [
            'filter-region',
            'filter-creator',
            'filter-platform',
            'filter-tag',
            'filter-price',
            'filter-radius',
        ]) {
            byId(id).value = '';
        }
        $('#filter-halal').checked = false;
        $('#filter-favs').checked = false;
        setNearbyPanel(state.locState);
        renderList();
    });
    $('#retry').addEventListener('click', () => location.reload());
    document.addEventListener('click', (event) => {
        if (!(event.target instanceof Element))
            return;
        const favBtn = event.target.closest('[data-fav]');
        if (favBtn?.dataset.fav) {
            event.stopPropagation();
            toggleFavourite(favBtn.dataset.fav);
            return;
        }
        const shareBtn = event.target.closest('[data-share]');
        if (shareBtn?.dataset.share) {
            event.stopPropagation();
            void sharePlace(shareBtn.dataset.share, shareBtn);
            return;
        }
        const detailBtn = event.target.closest('[data-detail]');
        if (detailBtn?.dataset.detail) {
            event.stopPropagation();
            openDetail(detailBtn.dataset.detail);
            return;
        }
        const wnEaten = event.target.closest('[data-wn-eaten]');
        if (wnEaten?.dataset.wnEaten) {
            event.stopPropagation();
            window.SFFEaten?.toggle(wnEaten.dataset.wnEaten);
            return;
        }
        if (event.target.closest('a'))
            return;
        const wnRow = event.target.closest('[data-wn-open]');
        if (wnRow?.dataset.wnOpen) {
            openDetail(wnRow.dataset.wnOpen);
            return;
        }
        const card = event.target.closest('.card:not(.skeleton)');
        if (card?.dataset.id)
            openDetail(card.dataset.id);
    });
    $('#detail-close').addEventListener('click', () => $('#detail').close());
    $('#detail').addEventListener('click', (event) => {
        if (event.target === $('#detail'))
            $('#detail').close();
    });
}
function scheduleIdle(fn) {
    if (window.requestIdleCallback)
        window.requestIdleCallback(fn, { timeout: 2000 });
    else
        setTimeout(fn, 300);
}
/* ---------- boot ---------- */
void (async function boot() {
    bindEvents();
    try {
        const res = await fetch('/api/config');
        if (!res.ok)
            throw new Error(`config HTTP ${res.status}`);
        const config = parseConfig((await res.json()));
        if (!config)
            throw new Error('config response had an unexpected shape');
        state.config = config;
    }
    catch {
        /* Content is public, so a config failure only costs us the maps key
           and sign-in button — browsing carries on regardless. */
        state.configLoadFailed = true;
        state.config = { authEnabled: false, previewMode: true, user: null, mapsApiKey: null };
    }
    renderAuth();
    const cached = readContentCache();
    if (cached) {
        // Instant render from the last visit; fresh data revalidates behind it.
        state.places = cached.places;
        state.creators = cached.creators;
        void refreshDataInBackground(cached.hash);
    }
    else {
        try {
            const fresh = await fetchData();
            state.places = fresh.places;
            state.creators = fresh.creators;
            writeContentCache(fresh.places, fresh.creators);
        }
        catch {
            $('#places').innerHTML = '';
            $('#places').setAttribute('aria-busy', 'false');
            $('#places-error').hidden = false;
            $('#result-count').textContent = '';
            return;
        }
    }
    fillFilters();
    // Usable first: list + location immediately, map lazily. On desktop the
    // map pane is visible, so warm it up at idle; on mobile it loads on the
    // first Map toggle (see switchView). Creators/latest are below the fold
    // and never block the list: render/fetch them at idle.
    renderList();
    renderWhatsNew();
    void initLocation();
    scheduleIdle(() => {
        renderCreators();
        void loadFeed();
    });
    if (window.matchMedia('(min-width: 901px)').matches) {
        if (window.requestIdleCallback) {
            window.requestIdleCallback(() => {
                void ensureMap();
            }, { timeout: 3000 });
        }
        else {
            setTimeout(() => {
                void ensureMap();
            }, 1200);
        }
    }
    const match = location.hash.match(/place=([^&]+)/);
    if (match?.[1]) {
        try {
            openDetail(decodeURIComponent(match[1]));
        }
        catch {
            /* Malformed share hash: ignore rather than break boot. */
        }
    }
})();
