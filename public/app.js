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
   (stale-while-revalidate). The payload is auth-gated server-side, so the
   cache is cleared whenever the gate shows (signed out / session expired)
   and on Sign out click — cached content must not outlive the session on
   a shared device. Versioned key: a schema change bumps _v1 and old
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
function clearContentCache() {
    try {
        localStorage.removeItem(CONTENT_CACHE_KEY);
    }
    catch {
        /* storage unavailable */
    }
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
    markers: new Map(),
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
/* ---------- auth UI ---------- */
function renderAuth() {
    const config = state.config ?? {
        authEnabled: true,
        previewMode: false,
        mapsApiKey: null,
        user: null,
    };
    const { authEnabled, previewMode, user } = config;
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
        note.textContent = `Welcome back${user.name ? `, ${user.name.split(' ')[0]}` : ''}! Your nearby shiok spots are up top.`;
    }
    else if (authEnabled) {
        const btn = `<a class="btn btn-google" href="/auth/google">${GOOGLE_G} <span class="signin-long">Sign in with Gmail</span><span class="signin-short">Sign in</span></a>`;
        area.innerHTML = btn;
        hero.innerHTML = btn;
        note.textContent = state.configLoadFailed
            ? 'We couldn’t check your sign-in just now — please sign in again, or reload the page.'
            : params.get('auth') === 'error'
                ? 'Sign-in didn’t go through — please try again.'
                : 'Sign in with your Gmail to unlock the full food map. No password to remember, promise.';
    }
    else if (previewMode) {
        area.innerHTML = '<span class="badge">Preview</span>';
        hero.innerHTML = '<a class="btn btn-primary" href="#app">Explore the food map</a>';
        note.textContent =
            'Gmail sign-in is being set up — in the meantime, enjoy the preview below. Once it’s ready, signing in will keep your favourites and picks just for you.';
    }
    const gated = authEnabled && !user;
    if (gated)
        clearContentCache();
    $('#gate').hidden = !gated;
    $('#app-body').hidden = gated;
    // Panel + app body start hidden in the HTML; only unhide once the auth
    // state is known, so signed-out never flashes the loading shell.
    $('#nearby-panel').hidden = gated;
    if (gated) {
        $('#gate').innerHTML = `<div class="gate-preview" aria-hidden="true">
        <p class="gate-preview-title">📍 Good food near you</p>
        <div class="gate-preview-card"><span>🍜 Creator-featured stall</span><span class="badge dist">~450 m away</span></div>
        <div class="gate-preview-card"><span>🍳 Featured by 3 creators</span><span class="badge dist">~1.2 km away</span></div>
        <div class="gate-preview-card"><span>🍚 Check off what you've eaten ✓</span><span class="badge featured">Leaderboard</span></div>
      </div>
      <h3>Sign in to see what's shiok around you</h3>
      ${state.configLoadFailed
            ? '<p class="gate-error" role="alert">We couldn’t check your sign-in just now. Please sign in again, or reload the page.</p>'
            : ''}
      <p>One Gmail sign-in unlocks nearby sorting by your location, creator credits for 222 places, eaten check-offs and the leaderboard.</p>
      <p><a class="btn btn-google gate-signin" href="/auth/google">${GOOGLE_G} Sign in with Gmail</a></p>`;
    }
    return !gated;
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
    }
    catch {
        /* Offline or session expired mid-visit: keep showing the cached
           render; the next load's gate check handles sign-out. */
    }
}
async function loadFeed() {
    const list = $('#feed-list');
    try {
        const res = await fetch('/api/feed');
        if (!res.ok)
            throw new Error(`feed HTTP ${res.status}`);
        const items = parseList((await res.json()), 'items', parseFeedItem);
        if (!items.length) {
            list.innerHTML =
                '<p class="loading">No fresh posts right now — check back soon, the creators never stop eating.</p>';
            return;
        }
        list.innerHTML = items
            .map((item) => {
            const when = item.date
                ? new Date(item.date).toLocaleDateString('en-SG', {
                    day: 'numeric',
                    month: 'short',
                    year: 'numeric',
                })
                : '';
            return `<article class="feed-item">
        <a href="${esc(safeUrl(item.url))}" target="_blank" rel="noopener noreferrer">${esc(item.title)}</a>
        <span class="feed-meta"><span class="feed-creator">${esc(item.creator)}</span>${when ? `<br>${esc(when)}` : ''}</span>
      </article>`;
        })
            .join('');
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
    syncMarkers(shown);
}
/* Mobile: one pane at a time. Desktop shows both regardless of data-view. */
function switchView(view) {
    $('#app-grid').dataset.view = view;
    $('#view-list').setAttribute('aria-pressed', String(view === 'list'));
    $('#view-map').setAttribute('aria-pressed', String(view === 'map'));
    if (view === 'map')
        void ensureMap(); // Lazy: first Map tap loads the engine.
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
    focusMarker(place);
}
window.SFFOpenDetail = openDetail; // SFF-EATEN hook: "surprise me" pick in eaten.ts.
/* ---------- map ---------- */
const SG_CENTER = { lat: 1.3521, lng: 103.8198 };
let mapInitPromise = null;
/* Lazy + idempotent: the list and location never wait on a maps library.
   Leaflet assets load only when there is no Google Maps key (or Google
   fails) — with a key live, unpkg is never touched. */
function ensureMap() {
    if (state.map)
        return Promise.resolve(state.map);
    if (!mapInitPromise) {
        mapInitPromise = initMap().then(() => {
            if (state.map) {
                syncMarkers(visiblePlaces().slice(0, state.visibleLimit));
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
async function initMap() {
    const note = $('#map-note');
    if (state.config?.mapsApiKey) {
        try {
            await loadScript(`https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(state.config.mapsApiKey)}`);
            const map = new google.maps.Map($('#map'), {
                center: SG_CENTER,
                zoom: 11,
                mapTypeControl: false,
                streetViewControl: false,
            });
            state.map = { kind: 'google', map, info: new google.maps.InfoWindow(), userMarker: null };
            note.textContent = 'Google Maps — tap a pin to see who featured it.';
            return;
        }
        catch {
            /* Fall through to Leaflet. */
        }
    }
    if (await loadLeaflet()) {
        const map = L.map('map').setView([SG_CENTER.lat, SG_CENTER.lng], 11);
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
            maxZoom: 19,
        }).addTo(map);
        state.map = { kind: 'leaflet', map, userMarker: null };
        note.textContent =
            'Map by OpenStreetMap — add a Google Maps API key to switch to Google Maps. Directions always open in Google Maps.';
    }
    else {
        note.textContent = 'Map couldn’t load — use the Directions buttons, they open in Google Maps.';
    }
}
function syncMarkers(list) {
    if (!state.map)
        return;
    const keep = new Set(list.map((place) => place.id));
    for (const [id, entry] of state.markers) {
        if (!keep.has(id)) {
            if (entry.kind === 'google')
                entry.marker.setMap(null);
            else
                entry.marker.remove();
            state.markers.delete(id);
        }
    }
    for (const place of list) {
        if (state.markers.has(place.id))
            continue;
        if (state.map.kind === 'google') {
            const marker = new google.maps.Marker({
                position: { lat: place.lat, lng: place.lng },
                map: state.map.map,
                title: place.name,
            });
            marker.addListener('click', () => openDetail(place.id));
            state.markers.set(place.id, { kind: 'google', marker });
        }
        else {
            // Leaflet renders tooltip strings as HTML, so escape data here too.
            const marker = L.marker([place.lat, place.lng])
                .addTo(state.map.map)
                .bindTooltip(esc(`${place.name} — featured by ${creatorNames(place).join(', ')}`));
            marker.on('click', () => openDetail(place.id));
            state.markers.set(place.id, { kind: 'leaflet', marker });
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
    const fillColor = getComputedStyle(document.documentElement).getPropertyValue('--teal').trim() || '#0b6e5d';
    if (state.map.kind === 'google') {
        if (state.map.userMarker)
            state.map.userMarker.setPosition({ lat, lng });
        else {
            state.map.userMarker = new google.maps.Marker({
                position: { lat, lng },
                map: state.map.map,
                title: 'You are here',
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
            `One tap and we'll sort ${state.places.length || 222} creator-featured places by distance from you. Meanwhile, here are featured spots island-wide.`,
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
    document.addEventListener('click', (event) => {
        const target = event.target;
        if (target instanceof Element && target.closest('a[href="/auth/logout"]'))
            clearContentCache();
    });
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
    $('#view-list').addEventListener('click', () => switchView('list'));
    $('#view-map').addEventListener('click', () => switchView('map'));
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
        if (event.target.closest('a'))
            return;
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
        /* Fail closed: a config failure must not ungate the UI shell as a
           "preview". Preview only happens when the server says previewMode.
           Data APIs still enforce auth server-side either way. */
        state.configLoadFailed = true;
        state.config = { authEnabled: true, previewMode: false, user: null, mapsApiKey: null };
    }
    const canSeeApp = renderAuth();
    if (!canSeeApp) {
        $('#creator-grid').innerHTML =
            '<p class="loading">Sign in to meet the creators and see their featured spots.</p>';
        $('#feed-list').innerHTML = '<p class="loading">Sign in to see the latest creator posts.</p>';
        return;
    }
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
