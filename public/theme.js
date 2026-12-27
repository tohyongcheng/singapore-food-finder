"use strict";
/* Selectable visual themes: A Porcelain Peranakan, B Pastel Batik, C Sky & Tile.
   Choice persists in localStorage; an inline script in index.html applies it
   before first paint. Default is A. */
(() => {
    const KEY = 'sff_theme_v1';
    const THEMES = {
        a: { label: 'Porcelain', themeColor: '#fdf6e9' },
        b: { label: 'Pastel', themeColor: '#fdf2f5' },
        c: { label: 'Sky', themeColor: '#eef7fb' },
    };
    function isThemeId(value) {
        return value === 'a' || value === 'b' || value === 'c';
    }
    function stored() {
        try {
            const theme = localStorage.getItem(KEY);
            return isThemeId(theme) ? theme : null;
        }
        catch {
            return null;
        }
    }
    function apply(theme, save) {
        const next = isThemeId(theme) ? theme : 'a';
        document.documentElement.setAttribute('data-theme', next);
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta)
            meta.setAttribute('content', THEMES[next].themeColor);
        const buttons = document.querySelectorAll('[data-theme-choice]');
        buttons.forEach((btn) => {
            btn.setAttribute('aria-pressed', btn.getAttribute('data-theme-choice') === next ? 'true' : 'false');
        });
        if (save) {
            try {
                localStorage.setItem(KEY, next);
            }
            catch {
                /* Private mode: theme still applies for this page. */
            }
        }
        return next;
    }
    function init() {
        apply(stored() || document.documentElement.getAttribute('data-theme') || 'a', false);
        document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
            btn.addEventListener('click', () => {
                apply(btn.getAttribute('data-theme-choice'), true);
            });
        });
        /* Keep other tabs in sync. */
        window.addEventListener('storage', (event) => {
            if (event.key === KEY && isThemeId(event.newValue))
                apply(event.newValue, false);
        });
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    }
    else {
        init();
    }
    window.SFFTheme = {
        apply,
        current: () => document.documentElement.getAttribute('data-theme'),
    };
})();
