/* IISM Academic Manager - per-device colour theme.
   Loaded as a classic script in <head> so the chosen colour is applied before the page paints.
   The choice is stored in this browser only (localStorage), so each person keeps their own favourite colour. */
(function () {
  'use strict';
  var KEY = 'iism.theme';
  var DEFAULT_HEX = '#0f5f5a';
  var PRESETS = [
    { name: 'Teal (default)', hex: '#0f5f5a' },
    { name: 'Navy', hex: '#1d3f7a' },
    { name: 'Indigo', hex: '#3f3fa3' },
    { name: 'Purple', hex: '#6b3fa0' },
    { name: 'Rose', hex: '#b03a6b' },
    { name: 'Crimson', hex: '#a82a2a' },
    { name: 'Orange', hex: '#b5560f' },
    { name: 'Olive', hex: '#5d6b1f' },
    { name: 'Green', hex: '#1f7a3d' },
    { name: 'Slate', hex: '#3d4f5c' },
    { name: 'Brown', hex: '#6b4a2f' }
  ];

  function validHex(h) { return typeof h === 'string' && /^#[0-9a-fA-F]{6}$/.test(h); }

  function hexToHsl(hex) {
    var r = parseInt(hex.slice(1, 3), 16) / 255, g = parseInt(hex.slice(3, 5), 16) / 255, b = parseInt(hex.slice(5, 7), 16) / 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, h = 0, s = 0, d = max - min;
    if (d) {
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = ((g - b) / d + (g < b ? 6 : 0));
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
    }
    return { h: h, s: s * 100, l: l * 100 };
  }

  function hsl(h, s, l) { return 'hsl(' + Math.round(h) + ', ' + Math.round(s) + '%, ' + Math.round(l) + '%)'; }

  function apply(hex) {
    if (!validHex(hex)) hex = DEFAULT_HEX;
    var c = hexToHsl(hex);
    var s = Math.max(22, Math.min(c.s, 80));
    var l700 = Math.min(c.l, 36);          // keeps white text readable on the main colour
    l700 = Math.max(l700, 20);
    var root = document.documentElement.style;
    var dark = hsl(c.h, s, Math.max(l700 - 12, 8));
    if (hex.toLowerCase() === DEFAULT_HEX) {
      ['--teal-900', '--teal-700', '--teal-600', '--teal-100', '--teal-50'].forEach(function (k) { root.removeProperty(k); });
      dark = '#0b3d3a';
    } else {
      root.setProperty('--teal-900', dark);
      root.setProperty('--teal-700', hsl(c.h, s, l700));
      root.setProperty('--teal-600', hsl(c.h, s, Math.min(l700 + 8, 46)));
      root.setProperty('--teal-100', hsl(c.h, Math.min(s, 55), 90));
      root.setProperty('--teal-50', hsl(c.h, Math.min(s, 45), 96));
    }
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark.charAt(0) === '#' ? dark : hex);
  }

  function get() {
    try { var v = localStorage.getItem(KEY); return validHex(v) ? v : DEFAULT_HEX; } catch (e) { return DEFAULT_HEX; }
  }
  function set(hex) {
    if (!validHex(hex)) hex = DEFAULT_HEX;
    try { if (hex.toLowerCase() === DEFAULT_HEX) localStorage.removeItem(KEY); else localStorage.setItem(KEY, hex); } catch (e) { /* storage blocked */ }
    apply(hex);
  }

  window.IISMTheme = { PRESETS: PRESETS, DEFAULT: DEFAULT_HEX, get: get, set: set, apply: apply, validHex: validHex };
  apply(get());
})();
