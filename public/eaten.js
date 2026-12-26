'use strict';
/* Singapore Food Finder — "eaten" check-off.
 *
 * Each person checks off places they have eaten at, with the date, an
 * optional 1–5 rating and a short note. Progress ("12 of 75 eaten"),
 * All / Eaten / Not-yet filters and a "surprise me" pick sit above the list.
 *
 * Per-person storage: entries live in localStorage under a namespace derived
 * from the signed-in user's email (from /api/me), so different people on the
 * same browser keep separate checklists. In preview/guest mode a guest
 * namespace is used; on first sign-in the guest check-offs are merged into
 * that user's list and the guest copy is cleared.
 *
 * Storage layer: everything goes through EatenStore (load/save/toggle/…),
 * backed today by a localStorage adapter. To add server sync later (Railway's
 * filesystem is ephemeral, so it needs a real DB), swap the adapter for one
 * that GETs/PUTs the same { version, entries } document to e.g. /api/eaten —
 * no UI code changes needed.
 *
 * Integration with app.js is deliberately tiny (see hooks marked SFF-EATEN):
 *   - visiblePlaces() consults window.SFFEaten.matches(id) for the filter
 *   - openDetail() stamps data-place-id on #detail-body and is exposed as
 *     window.SFFOpenDetail for the "surprise me" pick
 * Everything else (card buttons, detail panel, progress bar) is injected
 * here via MutationObserver, so this file survives app.js re-renders.
 */
(function () {
  /* ---------- pure helpers (unit-testable in Node) ---------- */
  var STORAGE_PREFIX = 'sff_eaten_v1:';
  var GUEST_NAMESPACE = STORAGE_PREFIX + 'guest';

  // FNV-1a hash so the storage key doesn't carry a plaintext email.
  function hashString(s) {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36);
  }
  function namespaceFor(user) {
    if (user && user.email) return STORAGE_PREFIX + 'u:' + hashString(String(user.email).trim().toLowerCase());
    return GUEST_NAMESPACE;
  }
  function emptyDoc() { return { version: 1, entries: {} }; }
  function normaliseDoc(raw) {
    var doc = emptyDoc();
    if (!raw || typeof raw !== 'object' || !raw.entries || typeof raw.entries !== 'object') return doc;
    Object.keys(raw.entries).forEach(function (id) {
      var e = raw.entries[id];
      if (!e || typeof e !== 'object') return;
      doc.entries[id] = {
        date: typeof e.date === 'string' ? e.date : null,
        rating: [1, 2, 3, 4, 5].indexOf(e.rating) >= 0 ? e.rating : null,
        note: typeof e.note === 'string' ? e.note.slice(0, 280) : '',
        updatedAt: typeof e.updatedAt === 'string' ? e.updatedAt : null,
      };
    });
    return doc;
  }
  // Merge guest entries into a user's doc. Existing user entries win;
  // a guest entry only fills gaps (rating/note) the user entry lacks.
  function mergeDocs(base, extra) {
    var out = normaliseDoc(base);
    var src = normaliseDoc(extra);
    Object.keys(src.entries).forEach(function (id) {
      var g = src.entries[id];
      var u = out.entries[id];
      if (!u) { out.entries[id] = g; return; }
      if (u.rating == null && g.rating != null) u.rating = g.rating;
      if (!u.note && g.note) u.note = g.note;
      if (!u.date && g.date) u.date = g.date;
    });
    return out;
  }
  function matchesFilter(entries, id, filter) {
    if (filter === 'eaten') return Boolean(entries[id]);
    if (filter === 'not-yet') return !entries[id];
    return true;
  }
  function progressStats(places, entries) {
    var byRegion = {};
    var eaten = 0;
    (places || []).forEach(function (p) {
      var region = p.region || 'Elsewhere';
      if (!byRegion[region]) byRegion[region] = { eaten: 0, total: 0 };
      byRegion[region].total += 1;
      if (entries[p.id]) { eaten += 1; byRegion[region].eaten += 1; }
    });
    var total = (places || []).length;
    return {
      eaten: eaten,
      total: total,
      pct: total ? Math.round((eaten / total) * 100) : 0,
      byRegion: byRegion,
    };
  }
  function todayStr(now) {
    var d = now || new Date();
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  /* ---------- storage layer ---------- */
  // Adapter interface: read(namespace) -> doc, write(namespace, doc), clear(namespace).
  // Swap this for a server-backed adapter to sync across devices.
  function localStorageAdapter(storage) {
    return {
      read: function (ns) {
        try { return normaliseDoc(JSON.parse(storage.getItem(ns) || 'null')); }
        catch (e) { return emptyDoc(); }
      },
      write: function (ns, doc) {
        try { storage.setItem(ns, JSON.stringify(doc)); } catch (e) { /* private mode / quota: keep in-memory */ }
      },
      clear: function (ns) {
        try { storage.removeItem(ns); } catch (e) { /* ignore */ }
      },
    };
  }

  function createStore(adapter, namespace) {
    var doc = adapter.read(namespace);
    function save() { adapter.write(namespace, doc); }
    return {
      namespace: namespace,
      entries: function () { return doc.entries; },
      get: function (id) { return doc.entries[id] || null; },
      count: function () { return Object.keys(doc.entries).length; },
      // Returns the new entry, or null when unchecked.
      toggle: function (id, dateStr) {
        if (doc.entries[id]) {
          delete doc.entries[id];
          save();
          return null;
        }
        doc.entries[id] = { date: dateStr || todayStr(), rating: null, note: '', updatedAt: new Date().toISOString() };
        save();
        return doc.entries[id];
      },
      setMeta: function (id, patch) {
        var e = doc.entries[id];
        if (!e) return null;
        if (patch.date !== undefined) e.date = patch.date || null;
        if (patch.rating !== undefined) e.rating = [1, 2, 3, 4, 5].indexOf(patch.rating) >= 0 ? patch.rating : null;
        if (patch.note !== undefined) e.note = String(patch.note || '').slice(0, 280);
        e.updatedAt = new Date().toISOString();
        save();
        return e;
      },
      replace: function (next) { doc = normaliseDoc(next); save(); },
      reload: function () { doc = adapter.read(namespace); },
    };
  }

  // Resolve identity, migrate guest check-offs into the signed-in user once.
  function openStoreForUser(adapter, user) {
    var ns = namespaceFor(user);
    var store = createStore(adapter, ns);
    if (user && user.email) {
      var guest = adapter.read(GUEST_NAMESPACE);
      if (Object.keys(guest.entries).length) {
        store.replace(mergeDocs(store.entries() ? { version: 1, entries: store.entries() } : emptyDoc(), guest));
        adapter.clear(GUEST_NAMESPACE);
      }
    }
    return store;
  }

  var api = {
    STORAGE_PREFIX: STORAGE_PREFIX,
    GUEST_NAMESPACE: GUEST_NAMESPACE,
    namespaceFor: namespaceFor,
    normaliseDoc: normaliseDoc,
    mergeDocs: mergeDocs,
    matchesFilter: matchesFilter,
    progressStats: progressStats,
    todayStr: todayStr,
    localStorageAdapter: localStorageAdapter,
    createStore: createStore,
    openStoreForUser: openStoreForUser,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document === 'undefined') return;

  /* ---------- browser UI ---------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtDate(iso) {
    if (!iso) return '';
    var parts = iso.split('-').map(Number);
    if (parts.length !== 3 || parts.some(isNaN)) return iso;
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return parts[2] + ' ' + months[parts[1] - 1] + ' ' + parts[0];
  }
  var MILESTONES = { 1: 'First one checked off — shiok start!', 10: '10 down. Proper foodie already.', 25: '25 eaten — a quarter of the island conquered.', 50: '50! Hawker legend status.', 75: 'Every single spot. Respect.' };

  var store = null;
  var placesById = new Map();
  var allPlaces = [];
  var filter = 'all'; // 'all' | 'eaten' | 'not-yet'
  var els = {};

  // Public surface for the app.js hooks.
  window.SFFEaten = {
    matches: function (id) { return !store || matchesFilter(store.entries(), id, filter); },
    refresh: function () { refreshAll(); },
  };

  function requestListRender() {
    // app.js re-renders the list on filter input; nudge it without changing values.
    var search = document.getElementById('search');
    if (search) search.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function buildProgressBar() {
    var wrap = document.createElement('section');
    wrap.className = 'eaten-progress';
    wrap.setAttribute('aria-label', 'Your eaten check-off progress');
    wrap.innerHTML =
      '<div class="eaten-progress-top">' +
        '<p class="eaten-progress-text" role="status"></p>' +
        '<button type="button" class="btn btn-ghost eaten-surprise">Surprise me — one I haven’t tried</button>' +
      '</div>' +
      '<div class="eaten-bar" role="progressbar" aria-label="Places eaten" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">' +
        '<span class="eaten-bar-fill"></span>' +
      '</div>' +
      '<div class="eaten-controls">' +
        '<div class="eaten-filter" role="group" aria-label="Filter by eaten status">' +
          '<button type="button" data-eaten-filter="all" aria-pressed="true">All</button>' +
          '<button type="button" data-eaten-filter="eaten" aria-pressed="false">Eaten ✓</button>' +
          '<button type="button" data-eaten-filter="not-yet" aria-pressed="false">Not yet eaten</button>' +
        '</div>' +
        '<p class="eaten-regions"></p>' +
      '</div>' +
      '<p class="eaten-toast" role="status" aria-live="polite"></p>';
    var listWrap = document.querySelector('.list-wrap');
    var count = document.getElementById('result-count');
    if (listWrap && count) listWrap.insertBefore(wrap, count);
    else if (listWrap) listWrap.prepend(wrap);
    else return false;
    els.progress = wrap;
    els.progressText = wrap.querySelector('.eaten-progress-text');
    els.bar = wrap.querySelector('.eaten-bar');
    els.barFill = wrap.querySelector('.eaten-bar-fill');
    els.regions = wrap.querySelector('.eaten-regions');
    els.toast = wrap.querySelector('.eaten-toast');
    wrap.querySelectorAll('[data-eaten-filter]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        filter = btn.dataset.eatenFilter;
        wrap.querySelectorAll('[data-eaten-filter]').forEach(function (b) {
          b.setAttribute('aria-pressed', String(b === btn));
        });
        requestListRender();
      });
    });
    wrap.querySelector('.eaten-surprise').addEventListener('click', surpriseMe);
    return true;
  }

  function surpriseMe() {
    var untried = allPlaces.filter(function (p) { return !store.get(p.id); });
    if (!untried.length) {
      els.toast.textContent = 'You’ve eaten everywhere on the list. Time for seconds?';
      return;
    }
    var pick = untried[Math.floor(Math.random() * untried.length)];
    els.toast.textContent = 'How about ' + pick.name + ' in ' + pick.area + '?';
    if (typeof window.SFFOpenDetail === 'function') window.SFFOpenDetail(pick.id);
    else {
      var card = document.querySelector('.card[data-id="' + CSS.escape(pick.id) + '"]');
      if (card) { card.scrollIntoView({ behavior: 'smooth', block: 'center' }); card.click(); }
    }
  }

  function renderProgress() {
    if (!els.progress) return;
    var stats = progressStats(allPlaces, store.entries());
    els.progressText.innerHTML = stats.eaten === 0
      ? 'No check-offs yet — tap <strong>Mark eaten</strong> on a spot you’ve tried.'
      : '<strong>' + stats.eaten + ' of ' + stats.total + ' eaten</strong> (' + stats.pct + '%)' +
        (stats.eaten === stats.total ? ' — full house!' : ' — keep going, ' + (stats.total - stats.eaten) + ' to go.');
    els.barFill.style.width = stats.pct + '%';
    els.bar.setAttribute('aria-valuenow', String(stats.pct));
    els.regions.textContent = Object.keys(stats.byRegion).sort().map(function (r) {
      var s = stats.byRegion[r];
      return r + ' ' + s.eaten + '/' + s.total;
    }).join(' · ');
  }

  function eatenButtonHtml(id, name) {
    var entry = store.get(id);
    var label = entry ? '✓ Eaten' + (entry.date ? ' · ' + fmtDate(entry.date) : '') : 'Mark eaten';
    var aria = entry
      ? 'Eaten at ' + name + (entry.date ? ' on ' + fmtDate(entry.date) : '') + '. Tap to uncheck.'
      : 'Mark ' + name + ' as eaten';
    return '<button type="button" class="btn eaten-btn' + (entry ? ' is-eaten' : '') + '" data-eaten-btn="' + esc(id) +
      '" aria-pressed="' + Boolean(entry) + '" aria-label="' + esc(aria) + '">' + esc(label) + '</button>';
  }

  function decorateCard(card) {
    var id = card.dataset.id;
    if (!id) return;
    var place = placesById.get(id);
    var name = place ? place.name : ((card.querySelector('h3') || {}).textContent || 'this place');
    var entry = store.get(id);
    card.classList.toggle('card-eaten', Boolean(entry));
    var actions = card.querySelector('.card-actions') || card;
    var btn = actions.querySelector('[data-eaten-btn]');
    if (!btn) {
      actions.insertAdjacentHTML('afterbegin', eatenButtonHtml(id, name));
      btn = actions.querySelector('[data-eaten-btn]');
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        onToggle(id);
      });
    } else {
      var fresh = document.createElement('div');
      fresh.innerHTML = eatenButtonHtml(id, name);
      btn.replaceWith(fresh.firstChild);
      btn = actions.querySelector('[data-eaten-btn]');
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        onToggle(id);
      });
    }
    // Small badge with rating, next to the other badges.
    var badges = card.querySelector('.badges');
    if (badges) {
      var badge = badges.querySelector('.badge-eaten');
      if (entry) {
        var text = '✓ Eaten' + (entry.rating ? ' · ★' + entry.rating : '');
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'badge badge-eaten';
          badges.prepend(badge);
        }
        badge.textContent = text;
      } else if (badge) badge.remove();
    }
  }

  function decorateCards() {
    document.querySelectorAll('#places .card[data-id]').forEach(decorateCard);
  }

  function detailPanelHtml(id) {
    var place = placesById.get(id);
    var name = place ? place.name : 'this place';
    var entry = store.get(id);
    if (!entry) {
      return '<div class="eaten-panel">' +
        '<p class="eaten-panel-title">Been here?</p>' +
        eatenButtonHtml(id, name) +
        '</div>';
    }
    var stars = [1, 2, 3, 4, 5].map(function (n) {
      return '<button type="button" class="eaten-star' + (entry.rating >= n ? ' is-on' : '') +
        '" data-eaten-rating="' + n + '" aria-pressed="' + (entry.rating === n) +
        '" aria-label="Rate ' + n + ' out of 5">★</button>';
    }).join('');
    return '<div class="eaten-panel is-eaten">' +
      '<p class="eaten-panel-title">✓ You ate here' + (entry.date ? ' on ' + esc(fmtDate(entry.date)) : '') + '</p>' +
      '<div class="eaten-panel-row">' + eatenButtonHtml(id, name) +
        '<label class="eaten-date">Date eaten ' +
          '<input type="date" data-eaten-date value="' + esc(entry.date || todayStr()) + '" max="' + todayStr() + '">' +
        '</label>' +
      '</div>' +
      '<div class="eaten-panel-row"><span class="eaten-rating-label" id="eaten-rating-label">Your rating</span>' +
        '<span class="eaten-stars" role="group" aria-labelledby="eaten-rating-label">' + stars + '</span></div>' +
      '<label class="eaten-note">Your note ' +
        '<input type="text" data-eaten-note maxlength="280" placeholder="e.g. Queue worth it, order the dry version" value="' + esc(entry.note || '') + '">' +
      '</label>' +
    '</div>';
  }

  function decorateDetail() {
    var body = document.getElementById('detail-body');
    if (!body || !body.dataset.placeId) return;
    var id = body.dataset.placeId;
    var existing = body.querySelector('.eaten-panel');
    var holder = document.createElement('div');
    holder.innerHTML = detailPanelHtml(id);
    var panel = holder.firstChild;
    if (existing) existing.replaceWith(panel);
    else {
      var actions = body.querySelector('.card-actions');
      if (actions) body.insertBefore(panel, actions);
      else body.appendChild(panel);
    }
    var btn = panel.querySelector('[data-eaten-btn]');
    if (btn) btn.addEventListener('click', function () { onToggle(id); });
    var dateInput = panel.querySelector('[data-eaten-date]');
    if (dateInput) dateInput.addEventListener('change', function () {
      store.setMeta(id, { date: dateInput.value || todayStr() });
      refreshAll(false);
    });
    panel.querySelectorAll('[data-eaten-rating]').forEach(function (star) {
      star.addEventListener('click', function () {
        var n = Number(star.dataset.eatenRating);
        var current = store.get(id);
        store.setMeta(id, { rating: current && current.rating === n ? null : n });
        refreshAll(false);
      });
    });
    var noteInput = panel.querySelector('[data-eaten-note]');
    if (noteInput) noteInput.addEventListener('change', function () {
      store.setMeta(id, { note: noteInput.value.trim() });
      decorateCards();
    });
  }

  function onToggle(id) {
    var entry = store.toggle(id, todayStr());
    var place = placesById.get(id);
    if (entry && els.toast) {
      var count = store.count();
      els.toast.textContent = MILESTONES[count] ||
        ('Checked off ' + (place ? place.name : 'that spot') + ' — ' + count + ' eaten so far. Shiok!');
    } else if (els.toast) {
      els.toast.textContent = 'Unchecked ' + (place ? place.name : 'that spot') + '. No judgement — seconds are always an option.';
    }
    refreshAll(true);
  }

  function refreshAll(rerenderList) {
    renderProgress();
    if (rerenderList && filter !== 'all') requestListRender();
    else decorateCards();
    decorateDetail();
  }

  function observe() {
    var placesEl = document.getElementById('places');
    if (placesEl) {
      var cardObserver = new MutationObserver(function () {
        cardObserver.disconnect();
        decorateCards();
        cardObserver.observe(placesEl, { childList: true });
      });
      cardObserver.observe(placesEl, { childList: true });
    }
    var detailBody = document.getElementById('detail-body');
    if (detailBody) {
      var detailObserver = new MutationObserver(function () {
        if (!detailBody.querySelector('.eaten-panel')) {
          detailObserver.disconnect();
          decorateDetail();
          detailObserver.observe(detailBody, { childList: true });
        }
      });
      detailObserver.observe(detailBody, { childList: true });
    }
    // Cross-tab sync for the same person.
    window.addEventListener('storage', function (e) {
      if (store && e.key === store.namespace) {
        store.reload();
        refreshAll(true);
      }
    });
  }

  function init() {
    Promise.all([
      fetch('/api/me').then(function (r) { return r.ok ? r.json() : { user: null }; }).catch(function () { return { user: null }; }),
      fetch('/api/places').then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }),
    ]).then(function (results) {
      var me = results[0];
      var placesData = results[1];
      if (!placesData || !Array.isArray(placesData.places)) return; // gated or offline: stay invisible
      allPlaces = placesData.places;
      placesById = new Map(allPlaces.map(function (p) { return [p.id, p]; }));
      store = openStoreForUser(localStorageAdapter(window.localStorage), me && me.user);
      if (!buildProgressBar()) return;
      observe();
      renderProgress();
      decorateCards();
      decorateDetail();
      if (filter !== 'all') requestListRender();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
