'use strict';
/* Singapore Food Finder frontend — vanilla JS, no build step. */
const $ = (sel) => document.querySelector(sel);
const state = {
  config: null,
  places: [],
  creators: [],
  userPos: null,
  userPosSource: null, // 'live' | 'cached'
  locState: 'unknown', // unknown|prompt|locating|live|cached|denied|unavailable
  visibleLimit: 10,
  lastFilterSig: '',
  selectedId: null,
  favourites: new Set(JSON.parse(localStorage.getItem('sff_favourites') || '[]')),
  map: null,          // { kind: 'google'|'leaflet', ... }
  markers: new Map(), // placeId -> marker
};

const GOOGLE_G = '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C36.9 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z"/></svg>';
const HEART = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-7.5-4.7-10-9.3C.4 8.6 2.4 5 5.7 5c2 0 3.4 1.1 4.3 2.4h4C15 6.1 16.4 5 18.3 5c3.3 0 5.3 3.6 3.7 6.7C19.5 16.3 12 21 12 21z" fill="currentColor" transform="scale(.92) translate(1,0)"/></svg>';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function haversineKm(a, b) {
  const R = 6371, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function fmtDist(km) {
  if (km == null) return '';
  // Coordinates are approximate, so distances are too — say so with "~".
  return km < 1 ? `~${Math.round(km * 1000)} m away` : `~${km.toFixed(1)} km away`;
}
function mapsSearchUrl(p) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${p.name} ${p.address}`)}`;
}
function mapsDirectionsUrl(p) {
  // Name + address query, NOT raw lat/lng: our coordinates are approximate,
  // so let Google resolve the actual stall instead of pinning a wrong block.
  const dest = encodeURIComponent([p.name, p.address || p.area, 'Singapore'].filter(Boolean).join(', '));
  return `https://www.google.com/maps/dir/?api=1&destination=${dest}`;
}
const PLATFORM_LABEL = { instagram: 'Instagram', youtube: 'YouTube', tiktok: 'TikTok', article: 'Article', facebook: 'Facebook' };
function creatorNames(p) { return [...new Set((p.mentions || []).map((m) => m.creator))]; }
function mentionVerb(m) {
  return m.platform === 'youtube' ? 'watch' : m.platform === 'instagram' || m.platform === 'tiktok' ? 'view post' : 'read';
}
function mentionsHtml(p, limit = Infinity) {
  const names = creatorNames(p);
  const head = names.length > 1
    ? `Featured by <strong>${names.length} creators</strong> (${esc(names.join(', '))}):`
    : `Featured by <strong>${esc(names[0] || '')}</strong>:`;
  const all = p.mentions || [];
  const items = all.slice(0, limit).map((m) => `<li>
      <span class="platform-tag platform-${esc(m.platform)}">${esc(PLATFORM_LABEL[m.platform] || m.platform)}</span>
      <strong>${esc(m.creator)}</strong> — <a href="${esc(m.url)}" target="_blank" rel="noopener noreferrer">${mentionVerb(m)}: “${esc(m.title)}”</a>${m.date ? ` <span class="meta">(${esc(m.date)})</span>` : ''}
    </li>`).join('');
  const more = all.length > limit
    ? `<p class="more-mentions">+ ${all.length - limit} more creator ${all.length - limit === 1 ? 'mention' : 'mentions'} in details</p>`
    : '';
  return `${head}<ul class="mentions">${items}</ul>${more}`;
}

/* ---------- auth UI ---------- */
function renderAuth() {
  const { authEnabled, previewMode, user } = state.config;
  const area = $('#auth-area'), hero = $('#hero-auth'), note = $('#auth-note');
  const params = new URLSearchParams(location.search);
  if (user) {
    area.innerHTML = `<span class="user-chip">${user.picture ? `<img src="${esc(user.picture)}" alt="">` : ''}${esc(user.name || user.email)}</span>
      <a class="btn btn-ghost" href="/auth/logout">Sign out</a>`;
    hero.innerHTML = '<a class="btn btn-primary" href="#app">See good food near me</a>';
    note.textContent = `Welcome back${user.name ? `, ${user.name.split(' ')[0]}` : ''}! Your nearby shiok spots are up top.`;
  } else if (authEnabled) {
    const btn = `<a class="btn btn-google" href="/auth/google">${GOOGLE_G} Sign in with Gmail</a>`;
    area.innerHTML = btn;
    hero.innerHTML = btn;
    note.textContent = params.get('auth') === 'error'
      ? 'Sign-in didn’t go through — please try again.'
      : 'Sign in with your Gmail to unlock the full food map. No password to remember, promise.';
  } else if (previewMode) {
    area.innerHTML = '<span class="badge">Preview</span>';
    hero.innerHTML = '<a class="btn btn-primary" href="#app">Explore the food map</a>';
    note.textContent = 'Gmail sign-in is being set up — in the meantime, enjoy the preview below. Once it’s ready, signing in will keep your favourites and picks just for you.';
  }
  const gated = authEnabled && !user;
  $('#gate').hidden = !gated;
  $('#app-body').hidden = gated;
  if (gated) {
    $('#nearby-panel').hidden = true;
    $('#gate').innerHTML = `<div class="gate-preview" aria-hidden="true">
        <p class="gate-preview-title">📍 Good food near you</p>
        <div class="gate-preview-card"><span>🍜 Creator-featured stall</span><span class="badge dist">~450 m away</span></div>
        <div class="gate-preview-card"><span>🍳 Featured by 3 creators</span><span class="badge dist">~1.2 km away</span></div>
        <div class="gate-preview-card"><span>🍚 Check off what you've eaten ✓</span><span class="badge featured">Leaderboard</span></div>
      </div>
      <h3>Sign in to see what's shiok around you</h3>
      <p>One Gmail sign-in unlocks nearby sorting by your location, creator credits for 222 places, eaten check-offs and the leaderboard.</p>
      <p><a class="btn btn-google gate-signin" href="/auth/google">${GOOGLE_G} Sign in with Gmail</a></p>`;
  }
  return !gated;
}

/* ---------- data ---------- */
async function loadData() {
  const [placesRes, creatorsRes] = await Promise.all([fetch('/api/places'), fetch('/api/creators')]);
  if (!placesRes.ok) throw new Error(`places HTTP ${placesRes.status}`);
  const placesData = await placesRes.json();
  state.places = placesData.places || [];
  state.creators = creatorsRes.ok ? (await creatorsRes.json()).creators || [] : [];
}
async function loadFeed() {
  const list = $('#feed-list');
  try {
    const res = await fetch('/api/feed');
    if (!res.ok) throw new Error(`feed HTTP ${res.status}`);
    const { items } = await res.json();
    if (!items.length) { list.innerHTML = '<p class="loading">No fresh posts right now — check back soon, the creators never stop eating.</p>'; return; }
    list.innerHTML = items.map((item) => {
      const when = item.date ? new Date(item.date).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
      return `<article class="feed-item">
        <a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">${esc(item.title)}</a>
        <span class="feed-meta"><span class="feed-creator">${esc(item.creator)}</span>${when ? `<br>${esc(when)}` : ''}</span>
      </article>`;
    }).join('');
  } catch {
    list.innerHTML = '<p class="loading">Couldn’t load the latest posts just now — the food map above still works fine.</p>';
  }
}

/* ---------- filters ---------- */
function fillFilters() {
  const regions = [...new Set(state.places.map((p) => p.region).filter(Boolean))].sort();
  const creators = [...new Set(state.places.flatMap((p) => creatorNames(p)))].sort();
  const tags = [...new Set(state.places.flatMap((p) => p.tags || []))].sort();
  $('#filter-region').innerHTML = '<option value="">All Singapore</option>' + regions.map((r) => `<option>${esc(r)}</option>`).join('');
  $('#filter-creator').innerHTML = '<option value="">All creators</option>' + creators.map((c) => `<option>${esc(c)}</option>`).join('');
  $('#filter-tag').innerHTML = '<option value="">Anything shiok</option>' + tags.map((t) => `<option>${esc(t)}</option>`).join('');
  const halalCount = $('#halal-count');
  if (halalCount) halalCount.textContent = `(${state.places.filter((x) => x.halal === 'yes').length})`;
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
const SEARCH_STOPWORDS = new Set(['shiok', 'best', 'good', 'food', 'near', 'nearby', 'me', 'the', 'in', 'at', 'singapore', 'sg', 'place', 'places', 'eat', 'what']);
function normSearch(text) {
  return ` ${String(text || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim()} `;
}
function queryGroups(q) {
  let rest = normSearch(q);
  const groups = [];
  // Longest synonym phrases first so "hokkien prawn mee" beats "hokkien mee".
  const phrases = SYNONYM_GROUPS.flatMap((g) => g.map((phrase) => [phrase, g]))
    .sort((a, b) => b[0].length - a[0].length);
  for (const [phrase, group] of phrases) {
    if (rest.includes(` ${phrase} `)) {
      groups.push(group);
      rest = rest.replace(` ${phrase} `, ' ');
    }
  }
  for (const token of rest.trim().split(' ').filter(Boolean)) {
    if (!SEARCH_STOPWORDS.has(token)) groups.push([token]);
  }
  return groups;
}
function editDistance1(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}
const hayCache = new Map();
function placeHaystack(p) {
  if (!hayCache.has(p.id)) {
    const hay = normSearch(`${p.name} ${p.dish} ${p.area} ${p.region || ''} ${p.address} ${creatorNames(p).join(' ')} ${(p.mentions || []).map((m) => m.title).join(' ')} ${(p.tags || []).join(' ')}`);
    hayCache.set(p.id, { hay, tokens: new Set(hay.trim().split(' ').filter(Boolean)) });
  }
  return hayCache.get(p.id);
}
function tokenMatches(token, hayTokens) {
  if (hayTokens.has(token)) return true;
  if (token.length < 4) return false;
  for (const t of hayTokens) {
    if (t.startsWith(token) || (token.length >= 5 && editDistance1(token, t))) return true;
  }
  return false;
}
function matchesSearch(p, q) {
  const groups = queryGroups(q);
  if (!groups.length) return true; // e.g. just "shiok" — show everything
  const { hay, tokens } = placeHaystack(p);
  return groups.every((group) => group.some((alt) =>
    alt.includes(' ') ? hay.includes(` ${alt} `) : tokenMatches(alt, tokens)));
}

function visiblePlaces() {
  const f = currentFilters();
  let list = state.places.map((p) => ({
    ...p,
    distanceKm: state.userPos && p.lat != null ? haversineKm(state.userPos, p) : null,
  }));
  list = list.filter((p) => {
    if (f.region && p.region !== f.region) return false;
    if (f.creator && !creatorNames(p).includes(f.creator)) return false;
    if (f.platform && !(p.mentions || []).some((m) => m.platform === f.platform)) return false;
    if (f.tag && !(p.tags || []).includes(f.tag)) return false;
    if (f.price && p.priceBand !== f.price) return false;
    if (f.halal && p.halal !== 'yes') return false;
    if (f.favs && !state.favourites.has(p.id)) return false;
    if (window.SFFEaten && !window.SFFEaten.matches(p.id)) return false; /* SFF-EATEN hook: All/Eaten/Not-yet filter (public/eaten.js) */
    if (f.radius && (p.distanceKm == null || p.distanceKm > f.radius)) return false;
    if (f.q && !matchesSearch(p, f.q)) return false;
    return true;
  });
  if (f.sort === 'nearest' || (f.sort === 'featured' && state.userPos)) {
    list.sort((a, b) => (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9));
  } else if (f.sort === 'name') {
    list.sort((a, b) => a.name.localeCompare(b.name));
  } else if (f.sort === 'most-featured') {
    list.sort((a, b) => creatorNames(b).length - creatorNames(a).length || (b.mentions || []).length - (a.mentions || []).length);
  } else {
    const latest = (p) => Math.max(0, ...(p.mentions || []).map((m) => Date.parse(m.date || '') || 0));
    list.sort((a, b) => latest(b) - latest(a));
  }
  return list;
}

/* ---------- list rendering ---------- */
function badges(p) {
  const bits = [];
  if (p.distanceKm != null) bits.push(`<span class="badge dist">${esc(fmtDist(p.distanceKm))}</span>`);
  if (p.priceBand && p.priceBand !== 'unknown') bits.push(`<span class="badge">${esc(p.priceBand)}</span>`);
  if (p.halal === 'yes') bits.push('<span class="badge halal">Halal</span>');
  const nCreators = creatorNames(p).length;
  if (nCreators > 1) bits.push(`<span class="badge featured">Featured by ${nCreators} creators</span>`);
  for (const t of (p.tags || []).slice(0, 3)) bits.push(`<span class="badge">${esc(t)}</span>`);
  return bits.join('');
}
function cardHtml(p) {
  const fav = state.favourites.has(p.id);
  return `<article class="card${p.id === state.selectedId ? ' selected' : ''}" data-id="${esc(p.id)}">
    <div class="card-top">
      <h3>${esc(p.name)}</h3>
      <button class="fav-btn" type="button" data-fav="${esc(p.id)}" aria-pressed="${fav}" aria-label="${fav ? 'Remove' : 'Save'} ${esc(p.name)} ${fav ? 'from' : 'to'} favourites">${HEART}</button>
    </div>
    <p class="dish">${esc(p.dish)}</p>
    <p class="meta">${esc(p.area)} · ${esc(p.address)}</p>
    <div class="badges">${badges(p)}</div>
    <div class="credit">${mentionsHtml(p, 3)}</div>
    <div class="card-actions">
      <a class="btn btn-primary" href="${esc(mapsDirectionsUrl(p))}" target="_blank" rel="noopener noreferrer" aria-label="Directions to ${esc(p.name)}">Directions</a>
      <button class="btn btn-ghost" type="button" data-detail="${esc(p.id)}">Details</button>
      <button class="btn btn-ghost" type="button" data-share="${esc(p.id)}" aria-label="Share ${esc(p.name)}">Share</button>
    </div>
  </article>`;
}
function activeFilterCount() {
  const f = currentFilters();
  return [f.region, f.creator, f.platform, f.tag, f.price, f.radius, f.halal, f.favs]
    .filter(Boolean).length;
}
function renderList() {
  const list = visiblePlaces();
  const sig = JSON.stringify(currentFilters());
  if (sig !== state.lastFilterSig) { state.lastFilterSig = sig; state.visibleLimit = 10; }
  const shown = list.slice(0, state.visibleLimit);
  const placesEl = $('#places');
  placesEl.innerHTML = shown.map(cardHtml).join('');
  placesEl.setAttribute('aria-busy', 'false');
  $('#places-empty').hidden = list.length > 0;
  const moreBtn = $('#show-more');
  moreBtn.hidden = list.length <= shown.length;
  moreBtn.textContent = `Show more places (${list.length - shown.length} more)`;
  $('#result-count').textContent = list.length === 1
    ? '1 shiok spot found'
    : `${state.userPos ? 'Nearest first · ' : ''}Showing ${shown.length} of ${list.length} shiok spots`;
  const n = activeFilterCount();
  const badge = $('#filters-count');
  badge.hidden = n === 0;
  badge.textContent = n ? String(n) : '';
  syncMarkers(shown);
}
/* Mobile: one pane at a time. Desktop shows both regardless of data-view. */
function switchView(view) {
  $('#app-grid').dataset.view = view;
  $('#view-list').setAttribute('aria-pressed', String(view === 'list'));
  $('#view-map').setAttribute('aria-pressed', String(view === 'map'));
  if (view === 'map') ensureMap(); // lazy: first Map tap loads the engine
  if (view === 'map' && state.map) {
    // Map was display:none; nudge both engines to recompute their size.
    requestAnimationFrame(() => {
      if (state.map.kind === 'leaflet') state.map.map.invalidateSize();
      else if (window.google?.maps) google.maps.event.trigger(state.map.map, 'resize');
      if (state.userPos) showUserOnMap();
    });
  }
}
function creatorHandleLinks(c) {
  const links = [];
  if (c.instagram) links.push(`<a href="https://www.instagram.com/${esc(c.instagram)}/" target="_blank" rel="noopener noreferrer"><span class="platform-tag platform-instagram">Instagram</span>@${esc(c.instagram)}</a>`);
  if (c.youtube) links.push(`<a href="${esc(c.youtube)}" target="_blank" rel="noopener noreferrer"><span class="platform-tag platform-youtube">YouTube</span>${esc(c.youtubeHandle || 'channel')}</a>`);
  if (c.tiktok) links.push(`<a href="https://www.tiktok.com/@${esc(c.tiktok)}" target="_blank" rel="noopener noreferrer"><span class="platform-tag platform-tiktok">TikTok</span>@${esc(c.tiktok)}</a>`);
  return links.join('');
}
function renderCreators() {
  const counts = {};
  for (const p of state.places) for (const name of creatorNames(p)) counts[name] = (counts[name] || 0) + 1;
  $('#creator-grid').innerHTML = state.creators.map((c) => `<article class="creator-card">
    <h3>${esc(c.name)}</h3>
    <p>${esc(c.blurb)}</p>
    <p><span class="count">${counts[c.name] || 0} spots</span> featured here</p>
    <div class="creator-handles">${creatorHandleLinks(c)}</div>
    <a class="btn btn-ghost" href="${esc(c.url)}" target="_blank" rel="noopener noreferrer">Visit ${esc(c.name)}</a>
  </article>`).join('') || '<p class="loading">Creator list loading…</p>';
}

/* ---------- detail dialog ---------- */
function openDetail(id) {
  const p = state.places.find((x) => x.id === id);
  if (!p) return;
  state.selectedId = id;
  const distanceKm = state.userPos && p.lat != null ? haversineKm(state.userPos, p) : null;
  const fav = state.favourites.has(p.id);
  $('#detail-body').innerHTML = `
    <h2 id="detail-title">${esc(p.name)}</h2>
    <p class="dish">${esc(p.dish)}</p>
    <p class="meta">${esc(p.area)}${p.region ? ` · ${esc(p.region)}` : ''}<br>${esc(p.address)}</p>
    <div class="badges">${badges({ ...p, distanceKm })}</div>
    ${p.halal === 'yes' ? '<p class="meta">Halal status as stated by the source — double-check MUIS for the latest.</p>' : ''}
    <div class="credit">${mentionsHtml(p)}</div>
    <div class="card-actions">
      <a class="btn btn-primary" href="${esc(mapsDirectionsUrl(p))}" target="_blank" rel="noopener noreferrer">Get directions</a>
      <a class="btn btn-ghost" href="${esc(mapsSearchUrl(p))}" target="_blank" rel="noopener noreferrer">Google Maps</a>
      <button class="btn btn-ghost" type="button" data-fav="${esc(p.id)}" aria-pressed="${fav}">${fav ? 'Saved to favourites' : 'Save to favourites'}</button>
      <button class="btn btn-ghost" type="button" data-share="${esc(p.id)}">Share</button>
    </div>`;
  $('#detail-body').dataset.placeId = p.id; /* SFF-EATEN hook: lets public/eaten.js decorate the detail view */
  const dialog = $('#detail');
  if (!dialog.open) dialog.showModal();
  renderList();
  focusMarker(p);
}
window.SFFOpenDetail = openDetail; /* SFF-EATEN hook: "surprise me" pick in public/eaten.js */

/* ---------- map ---------- */
const SG_CENTER = { lat: 1.3521, lng: 103.8198 };
let mapInitPromise = null;
/* Lazy + idempotent: the list and location never wait on a maps library.
   Leaflet assets load only when there is no Google Maps key (or Google
   fails) — with a key live, unpkg is never touched. */
function ensureMap() {
  if (state.map) return Promise.resolve(state.map);
  if (!mapInitPromise) {
    mapInitPromise = initMap().then(() => {
      if (state.map) {
        syncMarkers(visiblePlaces().slice(0, state.visibleLimit));
        if (state.userPos) showUserOnMap();
        if ($('#app-grid').dataset.view === 'map') switchView('map');
      }
      return state.map;
    });
  }
  return mapInitPromise;
}
async function loadLeaflet() {
  if (window.L) return true;
  try {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
    css.integrity = 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=';
    css.crossOrigin = '';
    document.head.appendChild(css);
    await loadScript('https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
      'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=');
    return !!window.L;
  } catch { return false; }
}
async function initMap() {
  const note = $('#map-note');
  if (state.config.mapsApiKey) {
    try {
      await loadScript(`https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(state.config.mapsApiKey)}`);
      const map = new google.maps.Map($('#map'), { center: SG_CENTER, zoom: 11, mapTypeControl: false, streetViewControl: false });
      state.map = { kind: 'google', map, info: new google.maps.InfoWindow(), userMarker: null };
      note.textContent = 'Google Maps — tap a pin to see who featured it.';
      return;
    } catch { /* fall through to Leaflet */ }
  }
  if (await loadLeaflet()) {
    const map = L.map('map').setView([SG_CENTER.lat, SG_CENTER.lng], 11);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      maxZoom: 19,
    }).addTo(map);
    state.map = { kind: 'leaflet', map, userMarker: null };
    note.textContent = 'Map by OpenStreetMap — add a Google Maps API key to switch to Google Maps. Directions always open in Google Maps.';
  } else {
    note.textContent = 'Map couldn’t load — use the Directions buttons, they open in Google Maps.';
  }
}
function loadScript(src, integrity) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.async = true; s.onload = resolve; s.onerror = reject;
    if (integrity) { s.integrity = integrity; s.crossOrigin = ''; }
    document.head.appendChild(s);
  });
}
function syncMarkers(list) {
  if (!state.map) return;
  const keep = new Set(list.filter((p) => p.lat != null).map((p) => p.id));
  for (const [id, marker] of state.markers) {
    if (!keep.has(id)) {
      if (state.map.kind === 'google') marker.setMap(null); else marker.remove();
      state.markers.delete(id);
    }
  }
  for (const p of list) {
    if (p.lat == null || state.markers.has(p.id)) continue;
    let marker;
    if (state.map.kind === 'google') {
      marker = new google.maps.Marker({ position: { lat: p.lat, lng: p.lng }, map: state.map.map, title: p.name });
      marker.addListener('click', () => openDetail(p.id));
    } else {
      marker = L.marker([p.lat, p.lng]).addTo(state.map.map)
        .bindTooltip(`${p.name} — featured by ${creatorNames(p).join(', ')}`);
      marker.on('click', () => openDetail(p.id));
    }
    state.markers.set(p.id, marker);
  }
}
function focusMarker(p) {
  if (!state.map || p.lat == null) return;
  if (state.map.kind === 'google') {
    state.map.map.panTo({ lat: p.lat, lng: p.lng });
    state.map.map.setZoom(Math.max(state.map.map.getZoom(), 14));
  } else {
    state.map.map.setView([p.lat, p.lng], Math.max(state.map.map.getZoom(), 14));
  }
}
function showUserOnMap() {
  if (!state.map || !state.userPos) return;
  const { lat, lng } = state.userPos;
  if (state.map.kind === 'google') {
    if (state.map.userMarker) state.map.userMarker.setPosition({ lat, lng });
    else state.map.userMarker = new google.maps.Marker({
      position: { lat, lng }, map: state.map.map, title: 'You are here',
      icon: { path: google.maps.SymbolPath.CIRCLE, scale: 9, fillColor: (getComputedStyle(document.documentElement).getPropertyValue('--teal').trim() || '#0b6e5d'), fillOpacity: 1, strokeColor: '#fff', strokeWeight: 2 },
    });
    state.map.map.panTo({ lat, lng }); state.map.map.setZoom(13);
  } else {
    if (state.map.userMarker) state.map.userMarker.setLatLng([lat, lng]);
    else state.map.userMarker = L.circleMarker([lat, lng], { radius: 9, color: '#fff', weight: 2, fillColor: (getComputedStyle(document.documentElement).getPropertyValue('--teal').trim() || '#0b6e5d'), fillOpacity: 1 })
      .addTo(state.map.map).bindTooltip('You are here');
    state.map.map.setView([lat, lng], 13);
  }
}

/* ---------- location: nearby-first flow ---------- */
const LOC_KEY = 'sff_last_location_v1';
function readCachedPos() {
  try {
    const c = JSON.parse(localStorage.getItem(LOC_KEY) || 'null');
    if (c && Number.isFinite(c.lat) && Number.isFinite(c.lng)) return { lat: c.lat, lng: c.lng };
  } catch { /* ignore */ }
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
  } catch { /* ignore */ }
}
function setNearbyPanel(kind) {
  state.locState = kind;
  const panel = $('#nearby-panel'); if (!panel) return;
  const heading = $('#nearby-heading'), note = $('#nearby-note'), btn = $('#nearby-locate');
  const title = $('#nearby-title'), subtitle = $('#app-subtitle');
  panel.dataset.state = kind;
  const conf = {
    prompt: ['📍 Hungry? See what\'s shiok around you',
      `One tap and we'll sort ${state.places.length || 222} creator-featured places by distance from you. Meanwhile, here are featured spots island-wide.`,
      '📍 Show food near me', 'Good food near you', 'Creator-featured spots — tap above and the nearest come first.'],
    locating: ['📍 Finding you…', 'Sorting the shiok spots nearest to you.',
      'Finding you…', 'Good food near you', 'One moment — finding your nearest creator-featured spots.'],
    live: ['📍 You\'re here — nearest first', 'Sorted by distance from your current location.',
      'Update my location', 'Good food near you', 'Nearest creator-featured spots first. Tap Map to see them around you.'],
    cached: ['📍 Near your last spot — nearest first', 'Distances are approximate from your last visit while we refresh your location.',
      '📍 Update my location', 'Good food near you', 'Approximate distances from last time — updating now.'],
    denied: ['Featured shiok spots', 'Location is off, so here are creator favourites island-wide. Enable location in your browser settings, then tap retry.',
      'Retry location', 'Featured good food', 'Location is off — showing featured spots. Turn it on for nearest-first.'],
    unavailable: ['Featured shiok spots', 'Location isn\'t available here, so here are creator favourites island-wide. Browsing by area works great too.',
      'Try location again', 'Featured good food', 'Showing featured creator spots across Singapore.'],
  }[kind] || [];
  if (!conf.length) return;
  [heading.textContent, note.textContent, btn.textContent, title.textContent, subtitle.textContent] = conf;
  btn.disabled = kind === 'locating';
  btn.setAttribute('aria-busy', String(kind === 'locating'));
  btn.classList.toggle('nearby-locate-small', kind === 'live');
  const chipsOn = !!state.userPos;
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
  $('#location-status').textContent = source === 'live'
    ? 'Got it! Showing the good food nearest to you first.'
    : 'Showing places near your last location (approximate) while we refresh.';
  showUserOnMap();
  renderList();
}
function locate() {
  if (!navigator.geolocation) { setNearbyPanel('unavailable'); return; }
  const hadPos = !!state.userPos;
  setNearbyPanel(hadPos ? state.locState : 'locating');
  const btn = $('#locate');
  btn.disabled = true; btn.setAttribute('aria-busy', 'true');
  const done = () => { btn.disabled = false; btn.removeAttribute('aria-busy'); };
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      done();
      const p = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      saveCachedPos(p);
      applyPos(p, 'live');
    },
    (err) => {
      done();
      if (state.userPos) {
        // Keep the cached nearby list — never a dead end.
        setNearbyPanel('cached');
        $('#location-status').textContent = 'Couldn\'t refresh your location — still showing places near your last spot.';
        renderList();
        return;
      }
      $('#sort').value = 'most-featured';
      setNearbyPanel(err.code === err.PERMISSION_DENIED ? 'denied' : 'unavailable');
      $('#location-status').textContent = 'Showing featured spots island-wide instead.';
      renderList();
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
  );
}
/* Permission-aware start:
   granted -> auto-locate, no tap needed
   prompt  -> never cold-prompt; cached list if we have one, else one-tap button
   denied  -> featured fallback with retry */
async function initLocation() {
  const cached = readCachedPos();
  if (cached) applyPos(cached, 'cached');
  if (!navigator.geolocation) { if (!cached) setNearbyPanel('unavailable'); return; }
  let perm = null;
  try { perm = await navigator.permissions?.query({ name: 'geolocation' }); } catch { perm = null; }
  if (!perm) { if (!cached) setNearbyPanel('prompt'); return; }
  const react = () => {
    if (perm.state === 'granted') locate();
    else if (perm.state === 'denied' && !state.userPos) { $('#sort').value = 'most-featured'; setNearbyPanel('denied'); renderList(); }
    else if (perm.state === 'prompt' && !cached) setNearbyPanel('prompt');
  };
  perm.onchange = react;
  react();
}

/* ---------- events ---------- */
function toggleFavourite(id) {
  if (state.favourites.has(id)) state.favourites.delete(id); else state.favourites.add(id);
  localStorage.setItem('sff_favourites', JSON.stringify([...state.favourites]));
  renderList();
  if ($('#detail').open) openDetail(id);
}
async function sharePlace(id, btn) {
  const p = state.places.find((x) => x.id === id);
  const url = `${location.origin}${location.pathname}#place=${encodeURIComponent(id)}`;
  const text = p ? `${p.name} (${p.area}) — featured by ${creatorNames(p).join(', ')}` : url;
  try {
    if (navigator.share) { await navigator.share({ title: 'Singapore Food Finder', text, url }); return; }
    await navigator.clipboard.writeText(`${text}\n${url}`);
    if (btn) { const old = btn.textContent; btn.textContent = 'Copied!'; setTimeout(() => { btn.textContent = old; }, 1600); }
  } catch { /* user cancelled */ }
}
function bindEvents() {
  for (const id of ['search', 'filter-region', 'filter-creator', 'filter-platform', 'filter-tag', 'filter-price', 'filter-radius', 'filter-halal', 'filter-favs', 'sort']) {
    document.getElementById(id).addEventListener('input', renderList);
    document.getElementById(id).addEventListener('change', renderList);
  }
  $('#locate').addEventListener('click', locate);
  $('#nearby-locate').addEventListener('click', locate);
  document.querySelectorAll('.radius-chips button').forEach((chip) => {
    chip.addEventListener('click', () => {
      $('#filter-radius').value = chip.dataset.radius;
      setNearbyPanel(state.locState);
      renderList();
    });
  });
  $('#filter-radius').addEventListener('change', () => setNearbyPanel(state.locState));
  $('#show-more').addEventListener('click', () => { state.visibleLimit += 20; renderList(); });
  $('#filters-toggle').addEventListener('click', () => {
    const panel = $('#filters-panel');
    const open = panel.classList.toggle('open');
    $('#filters-toggle').setAttribute('aria-expanded', String(open));
  });
  $('#view-list').addEventListener('click', () => switchView('list'));
  $('#view-map').addEventListener('click', () => switchView('map'));
  $('#clear-filters').addEventListener('click', () => {
    $('#search').value = '';
    for (const id of ['filter-region', 'filter-creator', 'filter-platform', 'filter-tag', 'filter-price', 'filter-radius']) document.getElementById(id).value = '';
    $('#filter-halal').checked = false; $('#filter-favs').checked = false;
    renderList();
  });
  $('#retry').addEventListener('click', () => location.reload());
  document.addEventListener('click', (e) => {
    const favBtn = e.target.closest('[data-fav]');
    if (favBtn) { e.stopPropagation(); toggleFavourite(favBtn.dataset.fav); return; }
    const shareBtn = e.target.closest('[data-share]');
    if (shareBtn) { e.stopPropagation(); sharePlace(shareBtn.dataset.share, shareBtn); return; }
    const detailBtn = e.target.closest('[data-detail]');
    if (detailBtn) { e.stopPropagation(); openDetail(detailBtn.dataset.detail); return; }
    if (e.target.closest('a')) return;
    const card = e.target.closest('.card:not(.skeleton)');
    if (card) openDetail(card.dataset.id);
  });
  $('#detail-close').addEventListener('click', () => $('#detail').close());
  $('#detail').addEventListener('click', (e) => { if (e.target === $('#detail')) $('#detail').close(); });
}

/* ---------- boot ---------- */
(async function boot() {
  bindEvents();
  try {
    state.config = await (await fetch('/api/config')).json();
  } catch {
    state.config = { authEnabled: false, previewMode: true, user: null, mapsApiKey: null };
  }
  const canSeeApp = renderAuth();
  if (!canSeeApp) {
    $('#creator-grid').innerHTML = '<p class="loading">Sign in to meet the creators and see their featured spots.</p>';
    $('#feed-list').innerHTML = '<p class="loading">Sign in to see the latest creator posts.</p>';
    return;
  }
  try {
    await loadData();
  } catch {
    $('#places').innerHTML = '';
    $('#places').setAttribute('aria-busy', 'false');
    $('#places-error').hidden = false;
    $('#result-count').textContent = '';
    return;
  }
  fillFilters();
  renderCreators();
  // Usable first: list + location immediately, map lazily. On desktop the
  // map pane is visible, so warm it up at idle; on mobile it loads on the
  // first Map toggle (see switchView).
  renderList();
  initLocation();
  loadFeed();
  if (window.matchMedia('(min-width: 901px)').matches) {
    if (window.requestIdleCallback) requestIdleCallback(() => ensureMap(), { timeout: 3000 });
    else setTimeout(ensureMap, 1200);
  }
  const m = location.hash.match(/place=([^&]+)/);
  if (m) openDetail(decodeURIComponent(m[1]));
})();
