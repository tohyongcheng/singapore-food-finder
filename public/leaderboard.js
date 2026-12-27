'use strict';
/* Singapore Food Finder — public leaderboard (public/leaderboard.js).
 *
 * Opt-in ranking of who has eaten at the most creator-featured places.
 * Others see only a chosen display name and counts — never an email.
 *
 * Integration:
 * - Eaten check-offs are read from the exact localStorage document
 *   public/eaten.js maintains: key "sff_eaten_v1:guest" when signed out,
 *   "sff_eaten_v1:u:<fnv1a(email)>" when signed in, value
 *   { version: 1, entries: { [placeId]: { date, rating, note, updatedAt,
 *   deletedAt? } } } — entries with deletedAt are tombstones (unchecked)
 *   and never count. eaten.js dispatches a bubbling `sff:eaten-changed`
 *   CustomEvent on every change; we listen for it (plus cross-tab
 *   "storage" events) and debounce-sync. No polling.
 * - Server API: GET /api/leaderboard (public), POST /api/leaderboard/sync,
 *   POST /api/leaderboard/opt-out, POST /api/leaderboard/me.
 * - Identity: signed-in users are keyed server-side from the session;
 *   guests send a random token kept in localStorage (labelled "guest").
 * - Opt-in prefs are namespaced per person, mirroring eaten.js, so people
 *   sharing a browser don't inherit each other's display name.
 */
(function () {
  var EATEN_PREFIX = 'sff_eaten_v1:';
  var PREFS_PREFIX = 'sff_leaderboard_v1:';
  var ANON_NAME = 'Anonymous foodie';

  /* ---------- pure helpers (unit-testable in Node) ---------- */
  // Must match hashString/namespaceFor in public/eaten.js exactly.
  function hashString(s) {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36);
  }
  function eatenKeyFor(user) {
    if (user && user.email) return EATEN_PREFIX + 'u:' + hashString(String(user.email).trim().toLowerCase());
    return EATEN_PREFIX + 'guest';
  }
  function prefsKeyFor(user) {
    return PREFS_PREFIX + eatenKeyFor(user).slice(EATEN_PREFIX.length);
  }
  // { eatenPlaceIds, lastActiveAt } from an eaten.js entries map.
  function summariseEntries(entries) {
    var ids = [];
    var last = null;
    Object.keys(entries || {}).forEach(function (id) {
      var e = entries[id] || {};
      if (e.deletedAt) return; // tombstone: unchecked, doesn't count
      ids.push(id);
      var when = (typeof e.date === 'string' && e.date) || (typeof e.updatedAt === 'string' && e.updatedAt.slice(0, 10)) || null;
      if (when && (!last || when > last)) last = when;
    });
    ids.sort();
    return { eatenPlaceIds: ids, lastActiveAt: last };
  }
  function firstName(user) {
    if (!user || !user.name) return '';
    return String(user.name).trim().split(/\s+/)[0].slice(0, 40);
  }

  var api = {
    eatenKeyFor: eatenKeyFor,
    prefsKeyFor: prefsKeyFor,
    summariseEntries: summariseEntries,
    firstName: firstName,
    ANON_NAME: ANON_NAME,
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
    var parts = String(iso).slice(0, 10).split('-').map(Number);
    if (parts.length !== 3 || parts.some(isNaN)) return '';
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return parts[2] + ' ' + months[parts[1] - 1] + ' ' + parts[0];
  }
  function randomToken() {
    var bytes = new Uint8Array(24);
    (window.crypto || {}).getRandomValues ? window.crypto.getRandomValues(bytes)
      : bytes.forEach(function (_, i) { bytes[i] = Math.floor(Math.random() * 256); });
    return Array.from(bytes, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }

  var user = null;
  var prefs = null; // { optedIn, displayName, anonymous, guestToken }
  var lastEatenRaw = null;
  var syncTimer = null;
  var els = {};

  function loadPrefs() {
    try { prefs = JSON.parse(window.localStorage.getItem(prefsKeyFor(user)) || 'null'); } catch (e) { prefs = null; }
    if (!prefs || typeof prefs !== 'object') {
      prefs = { optedIn: false, displayName: firstName(user), anonymous: false, guestToken: randomToken() };
    }
    if (!prefs.guestToken) prefs.guestToken = randomToken();
    return prefs;
  }
  function savePrefs() {
    try { window.localStorage.setItem(prefsKeyFor(user), JSON.stringify(prefs)); } catch (e) { /* private mode */ }
  }
  function readEatenRaw() {
    try { return window.localStorage.getItem(eatenKeyFor(user)) || ''; } catch (e) { return ''; }
  }
  function readEatenSummary() {
    var entries = {};
    try {
      var doc = JSON.parse(readEatenRaw() || 'null');
      if (doc && doc.entries && typeof doc.entries === 'object') entries = doc.entries;
    } catch (e) { /* corrupted doc: treat as no check-offs */ }
    return summariseEntries(entries);
  }
  function effectiveName() {
    return prefs.anonymous ? ANON_NAME : String(prefs.displayName || '').trim().slice(0, 40);
  }

  function postJson(path, payload) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) throw new Error(data.message || data.error || ('HTTP ' + r.status));
        return data;
      });
    });
  }

  function syncNow() {
    if (!prefs.optedIn) return Promise.resolve();
    var summary = readEatenSummary();
    var name = effectiveName();
    if (!name) return Promise.resolve();
    return postJson('/api/leaderboard/sync', {
      displayName: name,
      eatenPlaceIds: summary.eatenPlaceIds,
      lastActiveAt: summary.lastActiveAt,
      guestToken: user ? undefined : prefs.guestToken,
    }).then(function (data) {
      setStatus('You’re on the board — ' + data.entry.eatenCount + ' of ' + data.entry.totalPlaces + ' eaten. Updates sync automatically as you check places off.');
      renderBoard(data.leaderboard);
    }).catch(function () {
      setStatus('Couldn’t sync just now — your check-offs are safe on this device and will retry.');
    });
  }
  function scheduleSync() {
    window.clearTimeout(syncTimer);
    syncTimer = window.setTimeout(syncNow, 800);
  }

  function fetchBoard() {
    return fetch('/api/leaderboard')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) { if (data) renderBoard(data); })
      .catch(function () { /* keep whatever is on screen */ });
  }

  function setStatus(text) {
    if (els.status) els.status.textContent = text || '';
  }

  function medal(rank) {
    return rank === 1 ? '🥇' : rank === 2 ? '🥈' : rank === 3 ? '🥉' : '#' + rank;
  }

  function renderBoard(board) {
    if (!els.list || !board) return;
    var entries = Array.isArray(board.entries) ? board.entries : [];
    var mine = prefs.optedIn ? { name: effectiveName(), count: readEatenSummary().eatenPlaceIds.length, guest: !user } : null;
    var markedYou = false;
    if (!entries.length) {
      els.list.innerHTML = '<li class="lb-empty">Nobody’s on the board yet — be the first to claim the crown. 👑</li>';
    } else {
      els.list.innerHTML = entries.map(function (e) {
        var isYou = Boolean(mine && !markedYou && e.displayName === mine.name
          && e.eatenCount === mine.count && Boolean(e.guest) === mine.guest);
        if (isYou) markedYou = true;
        return '<li class="lb-row' + (e.rank <= 3 ? ' lb-top lb-top-' + e.rank : '') + (isYou ? ' lb-you' : '') + '">' +
          '<span class="lb-rank" aria-label="Rank ' + e.rank + '">' + medal(e.rank) + '</span>' +
          '<span class="lb-who"><span class="lb-name">' + esc(e.displayName) + '</span>' +
            (e.guest ? '<span class="lb-tag">guest</span>' : '') +
            (isYou ? '<span class="lb-tag lb-tag-you">you</span>' : '') +
            (e.lastActiveAt ? '<span class="lb-last">last check-off ' + esc(fmtDate(e.lastActiveAt)) + '</span>' : '') +
          '</span>' +
          '<span class="lb-score"><strong>' + e.eatenCount + '</strong> / ' + e.totalPlaces +
            '<span class="lb-pct">' + e.pct + '%</span></span>' +
          '<span class="lb-bar" aria-hidden="true"><span style="width:' + Math.min(100, e.pct) + '%"></span></span>' +
        '</li>';
      }).join('');
    }
    var recent = Array.isArray(board.recent) ? board.recent : [];
    if (els.recent) {
      els.recent.innerHTML = recent.length
        ? '<h3>Recently active</h3><ul>' + recent.map(function (e) {
            return '<li><strong>' + esc(e.displayName) + '</strong>' + (e.guest ? ' (guest)' : '') +
              ' — ' + e.eatenCount + ' eaten' +
              (e.lastActiveAt ? ', last check-off ' + esc(fmtDate(e.lastActiveAt)) : '') + '</li>';
          }).join('') + '</ul>'
        : '';
    }
    if (els.total) {
      els.total.textContent = entries.length
        ? entries.length + (entries.length === 1 ? ' foodie' : ' foodies') + ' on the board · ' + board.totalPlaces + ' places to conquer'
        : board.totalPlaces + ' places to conquer';
    }
  }

  function renderJoinCard() {
    if (!els.join) return;
    var name = effectiveName();
    els.join.innerHTML =
      '<p class="lb-join-title">' + (prefs.optedIn ? 'You’re on the leaderboard' : 'Join the leaderboard') + '</p>' +
      '<p class="lb-privacy">Others will see your display name and how many places you’ve eaten — never your email. ' +
        (user ? 'Your entry is tied to your signed-in account.' : 'You’re browsing as a guest, so your entry is labelled “guest”.') +
        ' You can leave any time and your entry is deleted.</p>' +
      '<div class="lb-join-row">' +
        '<label class="lb-name-label">Display name ' +
          '<input type="text" id="lb-display-name" maxlength="40" autocomplete="nickname" ' +
            'placeholder="e.g. ' + esc(firstName(user) || 'Ah Boy') + '" value="' + esc(prefs.anonymous ? '' : prefs.displayName || '') + '"' +
            (prefs.anonymous ? ' disabled' : '') + '>' +
        '</label>' +
        '<label class="lb-anon"><input type="checkbox" id="lb-anonymous"' + (prefs.anonymous ? ' checked' : '') + '> Stay anonymous</label>' +
      '</div>' +
      '<div class="lb-join-actions">' +
        '<button type="button" class="btn btn-primary" id="lb-join-btn">' +
          (prefs.optedIn ? 'Update my entry' : 'Put me on the board') + '</button>' +
        (prefs.optedIn ? '<button type="button" class="btn btn-ghost" id="lb-leave-btn">Leave the leaderboard</button>' : '') +
      '</div>' +
      '<p class="lb-status" role="status" aria-live="polite"></p>';
    els.status = els.join.querySelector('.lb-status');
    var nameInput = els.join.querySelector('#lb-display-name');
    var anonInput = els.join.querySelector('#lb-anonymous');
    anonInput.addEventListener('change', function () {
      prefs.anonymous = anonInput.checked;
      nameInput.disabled = anonInput.checked;
      savePrefs();
    });
    nameInput.addEventListener('input', function () {
      prefs.displayName = nameInput.value.slice(0, 40);
      savePrefs();
    });
    els.join.querySelector('#lb-join-btn').addEventListener('click', function () {
      prefs.displayName = nameInput.value.trim().slice(0, 40);
      if (!effectiveName()) {
        setStatus('Pick a display name first — or tick “Stay anonymous”.');
        nameInput.focus();
        return;
      }
      prefs.optedIn = true;
      savePrefs();
      renderJoinCard();
      syncNow();
    });
    var leaveBtn = els.join.querySelector('#lb-leave-btn');
    if (leaveBtn) leaveBtn.addEventListener('click', function () {
      postJson('/api/leaderboard/opt-out', { guestToken: user ? undefined : prefs.guestToken })
        .then(function (data) {
          prefs.optedIn = false;
          savePrefs();
          renderJoinCard();
          setStatus('You’ve left the leaderboard and your entry was deleted. Your check-offs stay on this device.');
          renderBoard(data.leaderboard);
        })
        .catch(function () { setStatus('Couldn’t remove your entry just now — please try again.'); });
    });
    if (prefs.optedIn && name) {
      var count = readEatenSummary().eatenPlaceIds.length;
      setStatus('On the board as “' + name + '” with ' + count + ' eaten. Check-offs sync automatically.');
    }
  }

  function buildSection() {
    var root = document.getElementById('leaderboard-root');
    if (!root) {
      // Fallback if the HTML hook is missing: build before the creators.
      var section = document.createElement('section');
      section.id = 'leaderboard';
      section.className = 'leaderboard-section';
      section.setAttribute('aria-label', 'Leaderboard');
      section.innerHTML = '<div class="section-head"><h2>🏆 The shiok leaderboard</h2>' +
        '<p>Who has eaten their way through the most creator-featured spots? Check places off as you go and climb the board.</p></div>' +
        '<div id="leaderboard-root"></div>';
      var creators = document.getElementById('creators');
      if (creators && creators.parentNode) creators.parentNode.insertBefore(section, creators);
      else document.querySelector('main').appendChild(section);
      root = document.getElementById('leaderboard-root');
    }
    root.innerHTML =
      '<div class="lb-card lb-join"></div>' +
      '<div class="lb-card">' +
        '<p class="lb-total"></p>' +
        '<ol class="lb-list"><li class="lb-empty">Loading the leaderboard…</li></ol>' +
        '<div class="lb-recent"></div>' +
      '</div>';
    els.join = root.querySelector('.lb-join');
    els.list = root.querySelector('.lb-list');
    els.recent = root.querySelector('.lb-recent');
    els.total = root.querySelector('.lb-total');
  }

  function watchEatenChanges() {
    lastEatenRaw = readEatenRaw();
    // Same-tab changes (incl. server-sync merges applied by eaten.js).
    window.addEventListener('sff:eaten-changed', function () {
      lastEatenRaw = readEatenRaw();
      if (prefs.optedIn) scheduleSync();
      else fetchBoard(); // keep "you" highlight/counts fresh either way
    });
    // Cross-tab changes for the same person.
    window.addEventListener('storage', function (e) {
      if (e.key === eatenKeyFor(user)) {
        lastEatenRaw = readEatenRaw();
        if (prefs.optedIn) scheduleSync();
      }
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) fetchBoard();
    });
    window.setInterval(fetchBoard, 60000);
  }

  function init() {
    fetch('/api/me')
      .then(function (r) { return r.ok ? r.json() : { user: null }; })
      .catch(function () { return { user: null }; })
      .then(function (me) {
        user = (me && me.user) || null;
        loadPrefs();
        buildSection();
        renderJoinCard();
        // Reconcile with the server (e.g. joined on another device).
        return postJson('/api/leaderboard/me', { guestToken: user ? undefined : prefs.guestToken })
          .then(function (state) {
            if (state.optedIn && !prefs.optedIn) {
              prefs.optedIn = true;
              if (state.displayName && state.displayName !== ANON_NAME) prefs.displayName = state.displayName;
              if (state.displayName === ANON_NAME) prefs.anonymous = true;
              savePrefs();
              renderJoinCard();
            }
          })
          .catch(function () { /* board still renders below */ });
      })
      .then(function () {
        watchEatenChanges();
        if (prefs.optedIn) syncNow(); else fetchBoard();
      });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
