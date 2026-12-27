"use strict";
/* Singapore Food Finder — public leaderboard.
 *
 * Opt-in ranking of who has eaten at the most creator-featured places.
 * Others see only a chosen display name and counts — never an email.
 *
 * Integration:
 * - Eaten check-offs are read from the exact localStorage document
 *   eaten.ts maintains: key "sff_eaten_v1:guest" when signed out,
 *   "sff_eaten_v1:u:<fnv1a(email)>" when signed in, value
 *   { version: 1, entries: { [placeId]: { date, rating, note, updatedAt,
 *   deletedAt? } } } — entries with deletedAt are tombstones (unchecked)
 *   and never count. eaten.ts dispatches a bubbling `sff:eaten-changed`
 *   CustomEvent on every change; we listen for it (plus cross-tab
 *   "storage" events) and debounce-sync. No polling.
 * - Server API: GET /api/leaderboard (public), POST /api/leaderboard/sync,
 *   POST /api/leaderboard/opt-out, POST /api/leaderboard/me.
 * - Identity: signed-in users are keyed server-side from the session;
 *   guests send a random token kept in localStorage (labelled "guest").
 * - Opt-in prefs are namespaced per person, mirroring eaten.ts, so people
 *   sharing a browser don't inherit each other's display name.
 */
(() => {
    const EATEN_PREFIX = 'sff_eaten_v1:';
    const PREFS_PREFIX = 'sff_leaderboard_v1:';
    const ANON_NAME = 'Anonymous foodie';
    function isRecord(value) {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    /* ---------- pure helpers (unit-testable in Node) ---------- */
    // Must match hashString/namespaceFor in eaten.ts exactly.
    function hashString(value) {
        let hash = 0x811c9dc5;
        for (let i = 0; i < value.length; i += 1) {
            hash ^= value.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193) >>> 0;
        }
        return hash.toString(36);
    }
    function eatenKeyFor(user) {
        if (user?.email)
            return `${EATEN_PREFIX}u:${hashString(user.email.trim().toLowerCase())}`;
        return `${EATEN_PREFIX}guest`;
    }
    function prefsKeyFor(user) {
        return PREFS_PREFIX + eatenKeyFor(user).slice(EATEN_PREFIX.length);
    }
    // { eatenPlaceIds, lastActiveAt } from an eaten.ts entries map.
    function summariseEntries(entries) {
        const ids = [];
        let last = null;
        if (isRecord(entries)) {
            for (const [id, entry] of Object.entries(entries)) {
                if (!isRecord(entry) || entry.deletedAt)
                    continue; // Tombstone: doesn't count.
                ids.push(id);
                const when = (typeof entry.date === 'string' && entry.date) ||
                    (typeof entry.updatedAt === 'string' && entry.updatedAt.slice(0, 10)) ||
                    null;
                if (when && (!last || when > last))
                    last = when;
            }
        }
        // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lib target
        ids.sort();
        return { eatenPlaceIds: ids, lastActiveAt: last };
    }
    function firstName(user) {
        if (!user?.name)
            return '';
        return (user.name.trim().split(/\s+/)[0] ?? '').slice(0, 40);
    }
    const api = {
        eatenKeyFor,
        prefsKeyFor,
        summariseEntries,
        firstName,
        ANON_NAME,
    };
    if (typeof module !== 'undefined' && module.exports)
        module.exports = api;
    if (typeof document === 'undefined')
        return;
    /* ---------- browser UI ---------- */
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
    function fmtDate(iso) {
        if (!iso)
            return '';
        const parts = iso.slice(0, 10).split('-').map(Number);
        const [year, month, day] = parts;
        if (parts.length !== 3 ||
            year === undefined ||
            month === undefined ||
            day === undefined ||
            parts.some((part) => Number.isNaN(part)) ||
            month < 1 ||
            month > 12) {
            return '';
        }
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        return `${day} ${months[month - 1]} ${year}`;
    }
    function randomToken() {
        const bytes = new Uint8Array(24);
        if (typeof window.crypto?.getRandomValues === 'function') {
            window.crypto.getRandomValues(bytes);
        }
        else {
            bytes.forEach((_, index) => {
                bytes[index] = Math.floor(Math.random() * 256);
            });
        }
        return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    }
    /* ---------- untrusted JSON narrowing ---------- */
    function asFiniteNumber(value) {
        return typeof value === 'number' && Number.isFinite(value) ? value : null;
    }
    function parseBoardEntry(value) {
        if (!isRecord(value))
            return null;
        const rank = asFiniteNumber(value.rank);
        const eatenCount = asFiniteNumber(value.eatenCount);
        const totalPlaces = asFiniteNumber(value.totalPlaces);
        const pct = asFiniteNumber(value.pct);
        if (rank === null || eatenCount === null || totalPlaces === null || pct === null)
            return null;
        if (typeof value.displayName !== 'string')
            return null;
        return {
            rank,
            displayName: value.displayName,
            guest: value.guest === true,
            eatenCount,
            totalPlaces,
            pct,
            lastActiveAt: typeof value.lastActiveAt === 'string' ? value.lastActiveAt : null,
        };
    }
    function parseBoardRecent(value) {
        if (!isRecord(value) || typeof value.displayName !== 'string')
            return null;
        const eatenCount = asFiniteNumber(value.eatenCount);
        if (eatenCount === null)
            return null;
        return {
            displayName: value.displayName,
            guest: value.guest === true,
            eatenCount,
            lastActiveAt: typeof value.lastActiveAt === 'string' ? value.lastActiveAt : null,
        };
    }
    function parseBoard(value) {
        if (!isRecord(value))
            return null;
        const totalPlaces = asFiniteNumber(value.totalPlaces);
        if (totalPlaces === null)
            return null;
        return {
            totalPlaces,
            entries: Array.isArray(value.entries)
                ? value.entries
                    .map(parseBoardEntry)
                    .filter((entry) => entry !== null)
                : [],
            recent: Array.isArray(value.recent)
                ? value.recent
                    .map(parseBoardRecent)
                    .filter((entry) => entry !== null)
                : [],
            updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
        };
    }
    function parseUser(value) {
        if (!isRecord(value) || !isRecord(value.user))
            return null;
        const email = typeof value.user.email === 'string' ? value.user.email : '';
        const name = typeof value.user.name === 'string' ? value.user.name : '';
        if (!email && !name)
            return null;
        return {
            name,
            email,
            picture: typeof value.user.picture === 'string' ? value.user.picture : '',
        };
    }
    let user = null;
    let prefs = {
        optedIn: false,
        displayName: '',
        anonymous: false,
        guestToken: '',
    };
    let syncTimer;
    const els = { join: null, list: null, recent: null, total: null, status: null };
    function loadPrefs() {
        let parsed = null;
        try {
            parsed = JSON.parse(window.localStorage.getItem(prefsKeyFor(user)) || 'null');
        }
        catch {
            parsed = null;
        }
        // Validate every field: a corrupted/hostile prefs value must not be
        // able to opt someone in, inject a display name, or break boot.
        if (isRecord(parsed)) {
            prefs = {
                optedIn: parsed.optedIn === true,
                displayName: typeof parsed.displayName === 'string' ? parsed.displayName.slice(0, 40) : firstName(user),
                anonymous: parsed.anonymous === true,
                guestToken: typeof parsed.guestToken === 'string' && parsed.guestToken ? parsed.guestToken : randomToken(),
            };
        }
        else {
            prefs = {
                optedIn: false,
                displayName: firstName(user),
                anonymous: false,
                guestToken: randomToken(),
            };
        }
        return prefs;
    }
    function savePrefs() {
        try {
            window.localStorage.setItem(prefsKeyFor(user), JSON.stringify(prefs));
        }
        catch {
            /* Private mode. */
        }
    }
    function readEatenRaw() {
        try {
            return window.localStorage.getItem(eatenKeyFor(user)) || '';
        }
        catch {
            return '';
        }
    }
    function readEatenSummary() {
        try {
            const doc = JSON.parse(readEatenRaw() || 'null');
            return summariseEntries(isRecord(doc) ? doc.entries : null);
        }
        catch {
            return summariseEntries(null); // Corrupted doc: treat as no check-offs.
        }
    }
    function effectiveName() {
        return prefs.anonymous ? ANON_NAME : prefs.displayName.trim().slice(0, 40);
    }
    async function postJson(path, payload) {
        const response = await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            const message = isRecord(data)
                ? (typeof data.message === 'string' && data.message) ||
                    (typeof data.error === 'string' && data.error) ||
                    `HTTP ${response.status}`
                : `HTTP ${response.status}`;
            throw new Error(message);
        }
        return data;
    }
    async function syncNow() {
        if (!prefs.optedIn)
            return;
        const summary = readEatenSummary();
        const name = effectiveName();
        if (!name)
            return;
        try {
            const data = await postJson('/api/leaderboard/sync', {
                displayName: name,
                eatenPlaceIds: summary.eatenPlaceIds,
                lastActiveAt: summary.lastActiveAt,
                guestToken: user ? undefined : prefs.guestToken,
            });
            if (!isRecord(data) || !isRecord(data.entry))
                throw new Error('Unexpected sync response');
            const eatenCount = asFiniteNumber(data.entry.eatenCount);
            const totalPlaces = asFiniteNumber(data.entry.totalPlaces);
            if (eatenCount === null || totalPlaces === null)
                throw new Error('Unexpected sync response');
            setStatus(`You’re on the board — ${eatenCount} of ${totalPlaces} eaten. Updates sync automatically as you check places off.`);
            const board = parseBoard(data.leaderboard);
            if (board)
                renderBoard(board);
        }
        catch {
            setStatus('Couldn’t sync just now — your check-offs are safe on this device and will retry.');
        }
    }
    function scheduleSync() {
        window.clearTimeout(syncTimer);
        syncTimer = window.setTimeout(() => {
            void syncNow();
        }, 800);
    }
    async function fetchBoard() {
        try {
            const response = await fetch('/api/leaderboard');
            if (!response.ok)
                return;
            const board = parseBoard((await response.json()));
            if (board)
                renderBoard(board);
        }
        catch {
            /* Keep whatever is on screen. */
        }
    }
    function setStatus(text) {
        if (els.status)
            els.status.textContent = text || '';
    }
    function medal(rank) {
        return rank === 1 ? '🥇' : rank === 2 ? '🥈' : rank === 3 ? '🥉' : `#${esc(rank)}`;
    }
    function renderBoard(board) {
        if (!els.list)
            return;
        const entries = board.entries;
        const mine = prefs.optedIn
            ? { name: effectiveName(), count: readEatenSummary().eatenPlaceIds.length, guest: !user }
            : null;
        let markedYou = false;
        if (!entries.length) {
            els.list.innerHTML =
                '<li class="lb-empty">Nobody’s on the board yet — be the first to claim the crown. 👑</li>';
        }
        else {
            els.list.innerHTML = entries
                .map((entry) => {
                const isYou = Boolean(mine &&
                    !markedYou &&
                    entry.displayName === mine.name &&
                    entry.eatenCount === mine.count &&
                    entry.guest === mine.guest);
                if (isYou)
                    markedYou = true;
                const width = Math.max(0, Math.min(100, entry.pct));
                return (`<li class="lb-row${entry.rank <= 3 ? ` lb-top lb-top-${esc(entry.rank)}` : ''}${isYou ? ' lb-you' : ''}">` +
                    `<span class="lb-rank" aria-label="Rank ${esc(entry.rank)}">${medal(entry.rank)}</span>` +
                    `<span class="lb-who"><span class="lb-name">${esc(entry.displayName)}</span>` +
                    (entry.guest ? '<span class="lb-tag">guest</span>' : '') +
                    (isYou ? '<span class="lb-tag lb-tag-you">you</span>' : '') +
                    (entry.lastActiveAt
                        ? `<span class="lb-last">last check-off ${esc(fmtDate(entry.lastActiveAt))}</span>`
                        : '') +
                    '</span>' +
                    `<span class="lb-score"><strong>${esc(entry.eatenCount)}</strong> / ${esc(entry.totalPlaces)}` +
                    `<span class="lb-pct">${esc(entry.pct)}%</span></span>` +
                    `<span class="lb-bar" aria-hidden="true"><span style="width:${esc(width)}%"></span></span>` +
                    '</li>');
            })
                .join('');
        }
        const recent = board.recent;
        if (els.recent) {
            els.recent.innerHTML = recent.length
                ? '<h3>Recently active</h3><ul>' +
                    recent
                        .map((entry) => `<li><strong>${esc(entry.displayName)}</strong>${entry.guest ? ' (guest)' : ''}` +
                        ` — ${esc(entry.eatenCount)} eaten` +
                        (entry.lastActiveAt ? `, last check-off ${esc(fmtDate(entry.lastActiveAt))}` : '') +
                        '</li>')
                        .join('') +
                    '</ul>'
                : '';
        }
        if (els.total) {
            els.total.textContent = entries.length
                ? `${entries.length} ${entries.length === 1 ? 'foodie' : 'foodies'} on the board · ${board.totalPlaces} places to conquer`
                : `${board.totalPlaces} places to conquer`;
        }
    }
    function renderJoinCard() {
        if (!els.join)
            return;
        const name = effectiveName();
        els.join.innerHTML =
            `<p class="lb-join-title">${prefs.optedIn ? 'You’re on the leaderboard' : 'Join the leaderboard'}</p>` +
                '<p class="lb-privacy">Others will see your display name and how many places you’ve eaten — never your email. ' +
                (user
                    ? 'Your entry is tied to your signed-in account.'
                    : 'You’re browsing as a guest, so your entry is labelled “guest”. ' +
                        '<a href="/auth/google">Sign in</a> to join with your name and sync check-offs.') +
                ' You can leave any time and your entry is deleted.</p>' +
                '<div class="lb-join-row">' +
                '<label class="lb-name-label">Display name ' +
                '<input type="text" id="lb-display-name" maxlength="40" autocomplete="nickname" ' +
                `placeholder="e.g. ${esc(firstName(user) || 'Ah Boy')}" value="${esc(prefs.anonymous ? '' : prefs.displayName || '')}"` +
                (prefs.anonymous ? ' disabled' : '') +
                '>' +
                '</label>' +
                `<label class="lb-anon"><input type="checkbox" id="lb-anonymous"${prefs.anonymous ? ' checked' : ''}> Stay anonymous</label>` +
                '</div>' +
                '<div class="lb-join-actions">' +
                '<button type="button" class="btn btn-primary" id="lb-join-btn">' +
                (prefs.optedIn ? 'Update my entry' : 'Put me on the board') +
                '</button>' +
                (prefs.optedIn
                    ? '<button type="button" class="btn btn-ghost" id="lb-leave-btn">Leave the leaderboard</button>'
                    : '') +
                '</div>' +
                '<p class="lb-status" role="status" aria-live="polite"></p>';
        els.status = els.join.querySelector('.lb-status');
        const nameInput = els.join.querySelector('#lb-display-name');
        const anonInput = els.join.querySelector('#lb-anonymous');
        const joinBtn = els.join.querySelector('#lb-join-btn');
        if (!nameInput || !anonInput || !joinBtn)
            return;
        anonInput.addEventListener('change', () => {
            prefs.anonymous = anonInput.checked;
            nameInput.disabled = anonInput.checked;
            savePrefs();
        });
        nameInput.addEventListener('input', () => {
            prefs.displayName = nameInput.value.slice(0, 40);
            savePrefs();
        });
        joinBtn.addEventListener('click', () => {
            prefs.displayName = nameInput.value.trim().slice(0, 40);
            if (!effectiveName()) {
                setStatus('Pick a display name first — or tick “Stay anonymous”.');
                nameInput.focus();
                return;
            }
            prefs.optedIn = true;
            savePrefs();
            renderJoinCard();
            void syncNow();
        });
        els.join.querySelector('#lb-leave-btn')?.addEventListener('click', () => {
            void (async () => {
                try {
                    const data = await postJson('/api/leaderboard/opt-out', {
                        guestToken: user ? undefined : prefs.guestToken,
                    });
                    prefs.optedIn = false;
                    savePrefs();
                    renderJoinCard();
                    setStatus('You’ve left the leaderboard and your entry was deleted. Your check-offs stay on this device.');
                    const board = isRecord(data) ? parseBoard(data.leaderboard) : null;
                    if (board)
                        renderBoard(board);
                }
                catch {
                    setStatus('Couldn’t remove your entry just now — please try again.');
                }
            })();
        });
        if (prefs.optedIn && name) {
            const count = readEatenSummary().eatenPlaceIds.length;
            setStatus(`On the board as “${name}” with ${count} eaten. Check-offs sync automatically.`);
        }
    }
    function buildSection() {
        let root = document.getElementById('leaderboard-root');
        if (!root) {
            // Fallback if the HTML hook is missing: build before the creators.
            const section = document.createElement('section');
            section.id = 'leaderboard';
            section.className = 'leaderboard-section';
            section.setAttribute('aria-label', 'Leaderboard');
            section.innerHTML =
                '<div class="section-head"><h2>🏆 The shiok leaderboard</h2>' +
                    '<p>Who has eaten their way through the most creator-featured spots? Check places off as you go and climb the board.</p></div>' +
                    '<div id="leaderboard-root"></div>';
            const creators = document.getElementById('creators');
            if (creators?.parentNode)
                creators.parentNode.insertBefore(section, creators);
            else
                document.querySelector('main')?.appendChild(section);
            root = document.getElementById('leaderboard-root');
        }
        if (!root)
            return;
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
        // Same-tab changes (incl. server-sync merges applied by eaten.ts).
        window.addEventListener('sff:eaten-changed', () => {
            if (prefs.optedIn)
                scheduleSync();
            else
                void fetchBoard(); // Keep "you" highlight/counts fresh either way.
        });
        // Cross-tab changes for the same person.
        window.addEventListener('storage', (event) => {
            if (event.key === eatenKeyFor(user)) {
                if (prefs.optedIn)
                    scheduleSync();
            }
        });
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden)
                void fetchBoard();
        });
        window.setInterval(() => {
            void fetchBoard();
        }, 60000);
    }
    async function init() {
        let me = null;
        try {
            const response = await fetch('/api/me');
            me = response.ok ? (await response.json()) : null;
        }
        catch {
            me = null;
        }
        user = parseUser(me);
        loadPrefs();
        buildSection();
        renderJoinCard();
        // Reconcile with the server (e.g. joined on another device).
        try {
            const state = await postJson('/api/leaderboard/me', {
                guestToken: user ? undefined : prefs.guestToken,
            });
            if (isRecord(state) && state.optedIn === true && !prefs.optedIn) {
                prefs.optedIn = true;
                if (typeof state.displayName === 'string' && state.displayName !== ANON_NAME) {
                    prefs.displayName = state.displayName.slice(0, 40);
                }
                if (state.displayName === ANON_NAME)
                    prefs.anonymous = true;
                savePrefs();
                renderJoinCard();
            }
        }
        catch {
            /* Board still renders below. */
        }
        watchEatenChanges();
        if (prefs.optedIn)
            void syncNow();
        else
            void fetchBoard();
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            void init();
        });
    }
    else {
        void init();
    }
})();
