"use strict";
/* Singapore Food Finder — "eaten" check-off.
 *
 * Each person checks off places they have eaten at, with the date, an
 * optional 1–5 rating and a short note. Progress ("12 of 75 eaten"),
 * All / Eaten / Not-yet filters and a "surprise me" pick sit above the list.
 *
 * Per-person storage: entries live in localStorage under a namespace derived
 * from the signed-in user's email (from /api/me), so different people on the
 * same browser keep separate checklists. Signed out, a guest
 * namespace is used; on first sign-in the guest check-offs are merged into
 * that user's list and the guest copy is cleared.
 *
 * Storage layer: everything goes through EatenStore (load/save/toggle/…),
 * backed by a localStorage adapter (always the offline source of truth).
 * When signed in, the same { version, entries } document also syncs with
 * the server (GET/PUT /api/eaten, stored durably server-side keyed by a
 * hash of the account email), so check-offs follow the person across
 * devices. Guests stay local-only (browsing needs no login); guest check-offs merge into
 * the account on first sign-in and then sync up.
 *
 * Unchecking writes a tombstone ({ deletedAt }) rather than deleting the
 * entry, so a stale device syncing later cannot resurrect it. Merge rule
 * (client and server identical): per place, newer timestamp
 * (deletedAt || updatedAt) wins; ties prefer the tombstone, then fill
 * rating/note/date gaps from the losing live entry. UI helpers only ever
 * see live (non-tombstone) entries.
 *
 * Every local change dispatches a bubbling `sff:eaten-changed` CustomEvent
 * on document (leaderboard.ts listens instead of polling).
 *
 * Integration with app.ts is deliberately tiny (see hooks marked SFF-EATEN):
 *   - visiblePlaces() consults window.SFFEaten.matches(id) for the filter
 *   - openDetail() stamps data-place-id on #detail-body and is exposed as
 *     window.SFFOpenDetail for the "surprise me" pick
 * Everything else (card buttons, detail panel, progress bar) is injected
 * here via MutationObserver, so this file survives app.ts re-renders.
 */
(() => {
    /* ---------- pure helpers (unit-testable in Node) ---------- */
    const STORAGE_PREFIX = 'sff_eaten_v1:';
    const GUEST_NAMESPACE = `${STORAGE_PREFIX}guest`;
    function isRecord(value) {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    // Place ids come from data/localStorage; never let one mutate prototypes.
    function isSafeId(id) {
        return id !== '__proto__' && id !== 'constructor' && id !== 'prototype';
    }
    // FNV-1a hash so the storage key doesn't carry a plaintext email.
    function hashString(value) {
        let hash = 0x811c9dc5;
        for (let i = 0; i < value.length; i += 1) {
            hash ^= value.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193) >>> 0;
        }
        return hash.toString(36);
    }
    function namespaceFor(user) {
        if (user?.email)
            return `${STORAGE_PREFIX}u:${hashString(user.email.trim().toLowerCase())}`;
        return GUEST_NAMESPACE;
    }
    function emptyDoc() {
        return { version: 1, entries: {} };
    }
    function normaliseDoc(raw) {
        const doc = emptyDoc();
        if (!isRecord(raw) || !isRecord(raw.entries))
            return doc;
        for (const [id, entry] of Object.entries(raw.entries)) {
            if (!isSafeId(id) || !isRecord(entry))
                continue;
            const rating = entry.rating;
            const normalised = {
                date: typeof entry.date === 'string' ? entry.date : null,
                rating: rating === 1 || rating === 2 || rating === 3 || rating === 4 || rating === 5 ? rating : null,
                note: typeof entry.note === 'string' ? entry.note.slice(0, 280) : '',
                updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : null,
            };
            if (typeof entry.deletedAt === 'string' && entry.deletedAt) {
                normalised.deletedAt = entry.deletedAt;
            }
            doc.entries[id] = normalised;
        }
        return doc;
    }
    function entryTime(entry) {
        const time = Date.parse(entry?.deletedAt || entry?.updatedAt || '');
        return Number.isNaN(time) ? 0 : time;
    }
    function isLive(entry) {
        return Boolean(entry && !entry.deletedAt);
    }
    function liveEntries(entries) {
        const out = {};
        for (const [id, entry] of Object.entries(entries ?? {})) {
            if (isLive(entry))
                out[id] = entry;
        }
        return out;
    }
    // Merge two docs (guest→user migration, local↔server sync). Per place
    // the newer entry wins, so a tombstone beats an older live entry and a
    // re-check beats an older tombstone; ties prefer the tombstone, then
    // the base entry, filling rating/note/date gaps from the loser.
    function mergeDocs(base, extra) {
        const a = normaliseDoc(base);
        const b = normaliseDoc(extra);
        const out = emptyDoc();
        const ids = new Set([...Object.keys(a.entries), ...Object.keys(b.entries)]);
        for (const id of ids) {
            const ea = a.entries[id];
            const eb = b.entries[id];
            if (!ea && eb) {
                out.entries[id] = eb;
                continue;
            }
            if (!eb && ea) {
                out.entries[id] = ea;
                continue;
            }
            if (!ea || !eb)
                continue;
            let winner;
            let loser;
            if (entryTime(eb) > entryTime(ea) ||
                (entryTime(eb) === entryTime(ea) && eb.deletedAt && !ea.deletedAt)) {
                winner = eb;
                loser = ea;
            }
            else {
                winner = ea;
                loser = eb;
            }
            winner = { ...winner };
            if (isLive(winner) && isLive(loser)) {
                if (winner.rating == null && loser.rating != null)
                    winner.rating = loser.rating;
                if (!winner.note && loser.note)
                    winner.note = loser.note;
                if (!winner.date && loser.date)
                    winner.date = loser.date;
            }
            out.entries[id] = winner;
        }
        return out;
    }
    function matchesFilter(entries, id, filter) {
        if (filter === 'eaten')
            return isLive(entries[id]);
        if (filter === 'not-yet')
            return !isLive(entries[id]);
        return true;
    }
    function progressStats(places, entries) {
        const byRegion = new Map();
        let eaten = 0;
        for (const place of places ?? []) {
            const region = place.region || 'Elsewhere';
            const stats = byRegion.get(region) ?? { eaten: 0, total: 0 };
            stats.total += 1;
            if (isLive(entries[place.id])) {
                eaten += 1;
                stats.eaten += 1;
            }
            byRegion.set(region, stats);
        }
        const total = places?.length ?? 0;
        return {
            eaten,
            total,
            pct: total ? Math.round((eaten / total) * 100) : 0,
            byRegion: Object.fromEntries(byRegion),
        };
    }
    function pad2(num) {
        return String(num).padStart(2, '0');
    }
    function todayStr(now) {
        const date = now ?? new Date();
        return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
    }
    /* ---------- storage layer ---------- */
    // Adapter interface: read(namespace) -> doc, write(namespace, doc), clear(namespace).
    // Swap this for a server-backed adapter to sync across devices.
    function localStorageAdapter(storage) {
        return {
            read: (namespace) => {
                try {
                    return normaliseDoc(JSON.parse(storage.getItem(namespace) || 'null'));
                }
                catch {
                    return emptyDoc();
                }
            },
            write: (namespace, doc) => {
                try {
                    storage.setItem(namespace, JSON.stringify(doc));
                }
                catch {
                    /* Private mode / quota: keep in-memory. */
                }
            },
            clear: (namespace) => {
                try {
                    storage.removeItem(namespace);
                }
                catch {
                    /* Ignore. */
                }
            },
        };
    }
    function createStore(adapter, namespace, onChange) {
        let doc = adapter.read(namespace);
        const save = () => {
            adapter.write(namespace, doc);
            onChange?.();
        };
        return {
            namespace,
            // Live entries only — tombstones never reach the UI.
            entries: () => liveEntries(doc.entries),
            // Full document including tombstones, for sync.
            doc: () => normaliseDoc(JSON.parse(JSON.stringify(doc))),
            get: (id) => {
                const entry = doc.entries[id];
                return isLive(entry) ? entry : null;
            },
            count: () => Object.keys(liveEntries(doc.entries)).length,
            // Returns the new entry, or null when unchecked (tombstone written).
            toggle: (id, dateStr) => {
                if (isLive(doc.entries[id])) {
                    const now = new Date().toISOString();
                    doc.entries[id] = { date: null, rating: null, note: '', updatedAt: now, deletedAt: now };
                    save();
                    return null;
                }
                const entry = {
                    date: dateStr || todayStr(),
                    rating: null,
                    note: '',
                    updatedAt: new Date().toISOString(),
                };
                doc.entries[id] = entry;
                save();
                return entry;
            },
            setMeta: (id, patch) => {
                const entry = doc.entries[id];
                if (!isLive(entry))
                    return null;
                if (patch.date !== undefined)
                    entry.date = patch.date || null;
                if (patch.rating !== undefined) {
                    entry.rating =
                        patch.rating === 1 ||
                            patch.rating === 2 ||
                            patch.rating === 3 ||
                            patch.rating === 4 ||
                            patch.rating === 5
                            ? patch.rating
                            : null;
                }
                if (patch.note !== undefined)
                    entry.note = (patch.note || '').slice(0, 280);
                entry.updatedAt = new Date().toISOString();
                save();
                return entry;
            },
            replace: (next) => {
                doc = normaliseDoc(next);
                save();
            },
            reload: () => {
                doc = adapter.read(namespace);
            },
        };
    }
    // Resolve identity, migrate guest check-offs into the signed-in user once.
    function openStoreForUser(adapter, user, onChange) {
        const store = createStore(adapter, namespaceFor(user), onChange);
        if (user?.email) {
            const guest = adapter.read(GUEST_NAMESPACE);
            if (Object.keys(guest.entries).length) {
                store.replace(mergeDocs(store.doc(), guest));
                adapter.clear(GUEST_NAMESPACE);
            }
        }
        return store;
    }
    const api = {
        STORAGE_PREFIX,
        GUEST_NAMESPACE,
        namespaceFor,
        normaliseDoc,
        mergeDocs,
        isLive,
        liveEntries,
        entryTime,
        matchesFilter,
        progressStats,
        todayStr,
        localStorageAdapter,
        createStore,
        openStoreForUser,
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
        const parts = iso.split('-').map(Number);
        const [year, month, day] = parts;
        if (parts.length !== 3 ||
            year === undefined ||
            month === undefined ||
            day === undefined ||
            parts.some((part) => Number.isNaN(part)) ||
            month < 1 ||
            month > 12) {
            return iso;
        }
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        return `${day} ${months[month - 1]} ${year}`;
    }
    const MILESTONES = {
        1: 'First one checked off — shiok start!',
        10: '10 down. Proper foodie already.',
        25: '25 eaten — a quarter of the island conquered.',
        50: '50! Hawker legend status.',
        75: 'Every single spot. Respect.',
    };
    let store = null;
    let placesById = new Map();
    let allPlaces = [];
    let filter = 'all';
    const els = {
        progress: null,
        progressText: null,
        bar: null,
        barFill: null,
        regions: null,
        toast: null,
        syncHint: null,
    };
    let currentUser = null;
    let syncTimer;
    let applyingRemote = false; // Suppress echo-PUT when applying a server doc.
    function dispatchChanged() {
        document.dispatchEvent(new CustomEvent('sff:eaten-changed', { bubbles: true }));
    }
    // Called by the store on every local save (toggle, rating, note, merge).
    function onLocalChange() {
        dispatchChanged();
        if (currentUser?.email && !applyingRemote)
            scheduleSync();
    }
    function scheduleSync() {
        window.clearTimeout(syncTimer);
        syncTimer = window.setTimeout(pushSync, 800);
    }
    function applyRemoteDoc(remote) {
        if (!store || !isRecord(remote) || !isRecord(remote.entries))
            return;
        const merged = mergeDocs(store.doc(), remote);
        if (JSON.stringify(merged) === JSON.stringify(store.doc()))
            return;
        applyingRemote = true;
        try {
            store.replace(merged);
        }
        finally {
            applyingRemote = false;
        }
        refreshAll(true);
    }
    function pushSync() {
        if (!currentUser?.email || !store)
            return;
        const currentStore = store;
        fetch('/api/eaten', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(currentStore.doc()),
        })
            .then(async (response) => (response.ok ? (await response.json()) : null))
            .then((data) => {
            if (data)
                applyRemoteDoc(data);
        })
            .catch(() => {
            /* Offline: localStorage is truth; retry on next change/load/online. */
        });
    }
    // Load: pull the server doc, merge with local (incl. just-migrated guest
    // check-offs), then push the merged doc back so both sides converge.
    function initialSync() {
        if (!currentUser?.email)
            return;
        fetch('/api/eaten')
            .then(async (response) => (response.ok ? (await response.json()) : null))
            .then((remote) => {
            if (remote)
                applyRemoteDoc(remote);
            pushSync();
        })
            .catch(() => {
            /* Offline: retry on next change/load/online. */
        });
    }
    window.addEventListener('online', () => {
        scheduleSync();
    });
    // Public surface for the app.ts hooks.
    window.SFFEaten = {
        matches: (id) => !store || matchesFilter(store.entries(), id, filter),
        isEaten: (id) => Boolean(store?.get(id)),
        toggle: (id) => onToggle(id),
        refresh: () => {
            refreshAll();
        },
    };
    function requestListRender() {
        // app.ts re-renders the list on filter input; nudge it without changing values.
        const search = document.getElementById('search');
        search?.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function buildProgressBar() {
        const wrap = document.createElement('section');
        wrap.className = 'eaten-progress';
        wrap.setAttribute('aria-label', 'Your eaten check-off progress');
        wrap.innerHTML =
            '<div class="eaten-progress-top">' +
                '<p class="eaten-progress-text" role="status"></p>' +
                '<button type="button" class="eaten-expand" aria-expanded="false" aria-label="Show eaten check-off controls">' +
                '<span aria-hidden="true">▾</span></button>' +
                '</div>' +
                '<div class="eaten-bar" role="progressbar" aria-label="Places eaten" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">' +
                '<span class="eaten-bar-fill"></span>' +
                '</div>' +
                '<div class="eaten-more">' +
                '<button type="button" class="btn btn-ghost eaten-surprise">Surprise me — one I haven’t tried</button>' +
                '<div class="eaten-controls">' +
                '<div class="eaten-filter" role="group" aria-label="Filter by eaten status">' +
                '<button type="button" data-eaten-filter="all" aria-pressed="true">All</button>' +
                '<button type="button" data-eaten-filter="eaten" aria-pressed="false">Eaten ✓</button>' +
                '<button type="button" data-eaten-filter="not-yet" aria-pressed="false">Not yet eaten</button>' +
                '</div>' +
                '<p class="eaten-regions"></p>' +
                '</div>' +
                '<p class="eaten-sync-hint"></p>' +
                '<p class="eaten-toast" role="status" aria-live="polite"></p>' +
                '</div>';
        const listWrap = document.querySelector('.list-wrap');
        const count = document.getElementById('result-count');
        if (listWrap && count)
            listWrap.insertBefore(wrap, count);
        else if (listWrap)
            listWrap.prepend(wrap);
        else
            return false;
        els.progress = wrap;
        els.progressText = wrap.querySelector('.eaten-progress-text');
        els.bar = wrap.querySelector('.eaten-bar');
        els.barFill = wrap.querySelector('.eaten-bar-fill');
        els.regions = wrap.querySelector('.eaten-regions');
        els.toast = wrap.querySelector('.eaten-toast');
        els.syncHint = wrap.querySelector('.eaten-sync-hint');
        wrap.querySelectorAll('[data-eaten-filter]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const next = btn.dataset.eatenFilter;
                if (next === 'all' || next === 'eaten' || next === 'not-yet')
                    filter = next;
                wrap.querySelectorAll('[data-eaten-filter]').forEach((other) => {
                    other.setAttribute('aria-pressed', String(other === btn));
                });
                requestListRender();
            });
        });
        wrap.querySelector('.eaten-surprise')?.addEventListener('click', surpriseMe);
        const expandBtn = wrap.querySelector('.eaten-expand');
        expandBtn?.addEventListener('click', () => {
            const expanded = wrap.classList.toggle('expanded');
            expandBtn.setAttribute('aria-expanded', String(expanded));
            expandBtn.setAttribute('aria-label', expanded ? 'Hide eaten check-off controls' : 'Show eaten check-off controls');
        });
        /* Phone: the result count lives inside the expandable area so the
           slim progress line is the only block before the first card. */
        if (count && window.matchMedia('(max-width: 640px)').matches) {
            wrap.querySelector('.eaten-more')?.appendChild(count);
        }
        return true;
    }
    function surpriseMe() {
        if (!store || !els.toast)
            return;
        const currentStore = store;
        const untried = allPlaces.filter((place) => !currentStore.get(place.id));
        if (!untried.length) {
            els.toast.textContent = 'You’ve eaten everywhere on the list. Time for seconds?';
            return;
        }
        const pick = untried[Math.floor(Math.random() * untried.length)];
        if (!pick)
            return;
        els.toast.textContent = `How about ${pick.name} in ${pick.area}?`;
        if (typeof window.SFFOpenDetail === 'function')
            window.SFFOpenDetail(pick.id);
        else {
            const card = document.querySelector(`.card[data-id="${CSS.escape(pick.id)}"]`);
            if (card) {
                card.scrollIntoView({ behavior: 'smooth', block: 'center' });
                card.click();
            }
        }
    }
    function renderProgress() {
        if (!els.progress || !store || !els.progressText || !els.barFill || !els.bar || !els.regions) {
            return;
        }
        const stats = progressStats(allPlaces, store.entries());
        els.progressText.innerHTML =
            stats.eaten === 0
                ? 'No check-offs yet — tap <strong>Mark eaten</strong> on a spot you’ve tried.'
                : `<strong>${esc(stats.eaten)} of ${esc(stats.total)} eaten</strong> (${esc(stats.pct)}%)` +
                    (stats.eaten === stats.total
                        ? ' — full house!'
                        : ` — keep going, ${esc(stats.total - stats.eaten)} to go.`);
        els.barFill.style.width = `${stats.pct}%`;
        els.bar.setAttribute('aria-valuenow', String(stats.pct));
        // oxlint-disable unicorn/no-array-sort -- ES2022 lib target; toSorted needs ES2023
        els.regions.textContent = Object.keys(stats.byRegion)
            .sort()
            // oxlint-enable unicorn/no-array-sort
            .map((region) => {
            const regionStats = stats.byRegion[region];
            return regionStats ? `${region} ${regionStats.eaten}/${regionStats.total}` : region;
        })
            .join(' · ');
        if (els.syncHint) {
            els.syncHint.innerHTML = currentUser?.email
                ? '✓ Signed in — check-offs sync across your devices.'
                : 'Check-offs are saved on this device. <a href="/auth/google">Sign in to sync across devices</a> — optional, browsing never needs it.';
        }
    }
    function eatenButtonHtml(id, name) {
        const entry = store?.get(id) ?? null;
        const label = entry ? `✓ Eaten${entry.date ? ` · ${fmtDate(entry.date)}` : ''}` : 'Mark eaten';
        const aria = entry
            ? `Eaten at ${name}${entry.date ? ` on ${fmtDate(entry.date)}` : ''}. Tap to uncheck.`
            : `Mark ${name} as eaten`;
        return (`<button type="button" class="btn eaten-btn${entry ? ' is-eaten' : ''}" data-eaten-btn="${esc(id)}"` +
            ` aria-pressed="${String(Boolean(entry))}" aria-label="${esc(aria)}">${esc(label)}</button>`);
    }
    function decorateCard(card) {
        const id = card.dataset.id;
        if (!id || !store)
            return;
        const place = placesById.get(id);
        const name = place ? place.name : card.querySelector('h3')?.textContent || 'this place';
        const entry = store.get(id);
        card.classList.toggle('card-eaten', Boolean(entry));
        const actions = card.querySelector('.card-actions') ?? card;
        let btn = actions.querySelector('[data-eaten-btn]');
        if (!btn) {
            actions.insertAdjacentHTML('afterbegin', eatenButtonHtml(id, name));
            btn = actions.querySelector('[data-eaten-btn]');
        }
        else {
            const fresh = document.createElement('div');
            fresh.innerHTML = eatenButtonHtml(id, name);
            const replacement = fresh.firstElementChild;
            if (!replacement)
                return;
            btn.replaceWith(replacement);
            btn = actions.querySelector('[data-eaten-btn]');
        }
        btn?.addEventListener('click', (event) => {
            event.stopPropagation();
            onToggle(id);
        });
        // Small badge with rating, next to the other badges.
        const badges = card.querySelector('.badges');
        if (badges) {
            let badge = badges.querySelector('.badge-eaten');
            if (entry) {
                const text = `✓ Eaten${entry.rating ? ` · ★${entry.rating}` : ''}`;
                if (!badge) {
                    badge = document.createElement('span');
                    badge.className = 'badge badge-eaten';
                    badges.prepend(badge);
                }
                badge.textContent = text;
            }
            else if (badge)
                badge.remove();
        }
    }
    function decorateCards() {
        document.querySelectorAll('#places .card[data-id]').forEach(decorateCard);
    }
    function detailPanelHtml(id) {
        const place = placesById.get(id);
        const name = place ? place.name : 'this place';
        const entry = store?.get(id) ?? null;
        if (!entry) {
            return ('<div class="eaten-panel">' +
                '<p class="eaten-panel-title">Been here?</p>' +
                eatenButtonHtml(id, name) +
                '</div>');
        }
        const stars = [1, 2, 3, 4, 5]
            .map((num) => `<button type="button" class="eaten-star${(entry.rating ?? 0) >= num ? ' is-on' : ''}"` +
            ` data-eaten-rating="${esc(num)}" aria-pressed="${String(entry.rating === num)}"` +
            ` aria-label="Rate ${esc(num)} out of 5">★</button>`)
            .join('');
        return ('<div class="eaten-panel is-eaten">' +
            `<p class="eaten-panel-title">✓ You ate here${entry.date ? ` on ${esc(fmtDate(entry.date))}` : ''}</p>` +
            '<div class="eaten-panel-row">' +
            eatenButtonHtml(id, name) +
            '<label class="eaten-date">Date eaten ' +
            `<input type="date" data-eaten-date value="${esc(entry.date || todayStr())}" max="${esc(todayStr())}">` +
            '</label>' +
            '</div>' +
            '<div class="eaten-panel-row"><span class="eaten-rating-label" id="eaten-rating-label">Your rating</span>' +
            `<span class="eaten-stars" role="group" aria-labelledby="eaten-rating-label">${stars}</span></div>` +
            '<label class="eaten-note">Your note ' +
            `<input type="text" data-eaten-note maxlength="280" placeholder="e.g. Queue worth it, order the dry version" value="${esc(entry.note || '')}">` +
            '</label>' +
            '</div>');
    }
    function decorateDetail() {
        const body = document.getElementById('detail-body');
        if (!body?.dataset.placeId || !store)
            return;
        const currentStore = store;
        const id = body.dataset.placeId;
        const existing = body.querySelector('.eaten-panel');
        const holder = document.createElement('div');
        holder.innerHTML = detailPanelHtml(id);
        const panel = holder.firstElementChild;
        if (!panel)
            return;
        if (existing)
            existing.replaceWith(panel);
        else {
            const actions = body.querySelector('.card-actions');
            if (actions)
                body.insertBefore(panel, actions);
            else
                body.appendChild(panel);
        }
        panel.querySelector('[data-eaten-btn]')?.addEventListener('click', () => {
            onToggle(id);
        });
        const dateInput = panel.querySelector('[data-eaten-date]');
        dateInput?.addEventListener('change', () => {
            currentStore.setMeta(id, { date: dateInput.value || todayStr() });
            refreshAll(false);
        });
        panel.querySelectorAll('[data-eaten-rating]').forEach((star) => {
            star.addEventListener('click', () => {
                const num = Number(star.dataset.eatenRating);
                const current = currentStore.get(id);
                currentStore.setMeta(id, { rating: current?.rating === num ? null : num });
                refreshAll(false);
            });
        });
        const noteInput = panel.querySelector('[data-eaten-note]');
        noteInput?.addEventListener('change', () => {
            currentStore.setMeta(id, { note: noteInput.value.trim() });
            decorateCards();
        });
    }
    function onToggle(id) {
        if (!store)
            return;
        const entry = store.toggle(id, todayStr());
        const place = placesById.get(id);
        if (entry && els.toast) {
            const count = store.count();
            els.toast.textContent =
                MILESTONES[count] ??
                    `Checked off ${place ? place.name : 'that spot'} — ${count} eaten so far. Shiok!`;
        }
        else if (els.toast) {
            els.toast.textContent = `Unchecked ${place ? place.name : 'that spot'}. No judgement — seconds are always an option.`;
        }
        refreshAll(true);
    }
    function refreshAll(rerenderList) {
        renderProgress();
        if (rerenderList && filter !== 'all')
            requestListRender();
        else
            decorateCards();
        decorateDetail();
    }
    function observe() {
        const placesEl = document.getElementById('places');
        if (placesEl) {
            const cardObserver = new MutationObserver(() => {
                cardObserver.disconnect();
                decorateCards();
                cardObserver.observe(placesEl, { childList: true });
            });
            cardObserver.observe(placesEl, { childList: true });
        }
        const detailBody = document.getElementById('detail-body');
        if (detailBody) {
            const detailObserver = new MutationObserver(() => {
                if (!detailBody.querySelector('.eaten-panel')) {
                    detailObserver.disconnect();
                    decorateDetail();
                    detailObserver.observe(detailBody, { childList: true });
                }
            });
            detailObserver.observe(detailBody, { childList: true });
        }
        // Cross-tab sync for the same person.
        window.addEventListener('storage', (event) => {
            if (store && event.key === store.namespace) {
                store.reload();
                dispatchChanged();
                refreshAll(true);
            }
        });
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
    function parsePlaces(value) {
        if (!isRecord(value) || !Array.isArray(value.places))
            return null;
        const places = [];
        for (const item of value.places) {
            if (!isRecord(item) || typeof item.id !== 'string' || !item.id)
                continue;
            places.push({
                id: item.id,
                name: typeof item.name === 'string' ? item.name : '',
                area: typeof item.area === 'string' ? item.area : '',
                region: typeof item.region === 'string' ? item.region : undefined,
            });
        }
        return places;
    }
    async function fetchJsonOrNull(path) {
        try {
            const response = await fetch(path);
            return response.ok ? (await response.json()) : null;
        }
        catch {
            return null;
        }
    }
    /* Places for check-off decoration: normally the /api/places fetch (the
       browser HTTP cache makes the duplicate cheap). Offline/5xx falls back
       to app.js's localStorage content cache so decoration still applies to
       the instant cached render. Content is public, so the cache is fine
       signed-out too. */
    async function fetchPlacesData() {
        try {
            const response = await fetch('/api/places');
            if (response.ok)
                return (await response.json());
        }
        catch {
            /* network failure: fall through to cache */
        }
        try {
            const parsed = JSON.parse(window.localStorage.getItem('sff_content_v1') || 'null');
            return isRecord(parsed) && parsed.v === 1 ? parsed : null;
        }
        catch {
            return null;
        }
    }
    async function init() {
        const [me, placesData] = await Promise.all([fetchJsonOrNull('/api/me'), fetchPlacesData()]);
        const places = parsePlaces(placesData);
        if (!places)
            return; // Offline with no cache: stay invisible.
        allPlaces = places;
        placesById = new Map(allPlaces.map((place) => [place.id, place]));
        currentUser = parseUser(me);
        store = openStoreForUser(localStorageAdapter(window.localStorage), currentUser, onLocalChange);
        if (!buildProgressBar())
            return;
        observe();
        renderProgress();
        decorateCards();
        decorateDetail();
        if (filter !== 'all')
            requestListRender();
        initialSync();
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
