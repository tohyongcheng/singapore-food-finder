/* Selectable visual themes: A Porcelain Peranakan, B Pastel Batik, C Sky & Tile.
   Choice persists in localStorage; an inline script in index.html applies it
   before first paint. Default is A. */
(function () {
  'use strict';
  var KEY = 'sff_theme_v1';
  var THEMES = {
    a: { label: 'Porcelain', themeColor: '#fdf6e9' },
    b: { label: 'Pastel', themeColor: '#fdf2f5' },
    c: { label: 'Sky', themeColor: '#eef7fb' }
  };

  function stored() {
    try {
      var t = localStorage.getItem(KEY);
      return THEMES[t] ? t : null;
    } catch (e) { return null; }
  }

  function apply(theme, save) {
    if (!THEMES[theme]) theme = 'a';
    document.documentElement.setAttribute('data-theme', theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEMES[theme].themeColor);
    var buttons = document.querySelectorAll('[data-theme-choice]');
    buttons.forEach(function (btn) {
      btn.setAttribute('aria-pressed', btn.getAttribute('data-theme-choice') === theme ? 'true' : 'false');
    });
    if (save) {
      try { localStorage.setItem(KEY, theme); } catch (e) { /* private mode */ }
    }
    return theme;
  }

  function init() {
    apply(stored() || document.documentElement.getAttribute('data-theme') || 'a', false);
    document.querySelectorAll('[data-theme-choice]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        apply(btn.getAttribute('data-theme-choice'), true);
      });
    });
    /* keep other tabs in sync */
    window.addEventListener('storage', function (e) {
      if (e.key === KEY && THEMES[e.newValue]) apply(e.newValue, false);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.SFFTheme = { apply: apply, current: function () { return document.documentElement.getAttribute('data-theme'); } };
})();
