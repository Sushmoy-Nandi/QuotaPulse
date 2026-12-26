'use strict';

// Appearance theme data: interface palette presets and vendor-colour helpers.
// Pure data + functions so it can be unit-tested under node:test and shared by
// the widget and dashboard renderers. No DOM / Node built-ins here.
(function exposeThemePresets(root, factory) {
  const node = typeof module === 'object' && module.exports;
  const api = factory(node ? require('../../shared/vendorPresentation') : root?.TokenMonitorVendorPresentation);
  if (node) module.exports = api;
  if (root) root.TokenMonitorThemePresets = api;
})(typeof window !== 'undefined' ? window : null, function createThemePresetsApi(vendorPresentation) {
  // The customisable interface colours, in display order. Each maps to a CSS
  // custom property on :root (see styles.css). `bg` drives the glass tint
  // (--glass-rgb, an "r, g, b" triplet); `text` also drives --number (the big
  // TOTAL figure) so it reads as plain text. Semantic status colours
  // (--success/--blue/--orange/--purple/--yellow/--red) are intentionally NOT
  // exposed: their meaning must remain stable when the accent changes.
  const INTERFACE_COLOR_KEYS = ['accent', 'bg', 'text', 'muted'];
  const THEME_CODE_VERSION = 'TM1';

  const THEME_VAR_MAP = {
    accent: '--accent',
    bg: '--glass-rgb',
    text: '--text',
    muted: '--muted'
  };

  // Built-in defaults — must mirror the :root values in styles.css.
  // Studio Graphite: neutral graphite chassis (#141415 == rgb(20, 20, 21)),
  // QuotaPulse terracotta ember accent (#e07a5f), crisp off-white ink (#ededed),
  // muted graphite (#8a8a90, >= 4.5:1 across chassis, cards, and raised surfaces).
  const DEFAULT_THEME = {
    accent: '#e07a5f',
    bg: '#141415',
    text: '#ededed',
    muted: '#8a8a90'
  };

  // Curated one-click themes. Each is a full palette — accent + background tint
  // + text + muted swap together, so picking one changes the whole mood, not
  // just the accent.
  // Three themes: Studio Graphite default (reset point), Deep Obsidian
  // monochrome ("Carbon"), and Alabaster Light ("Porcelain") which triggers the
  // light-mode flip in themeCssVarEntries() with AA-verified ink and semantics.
  const THEME_PRESETS = [
    { id: 'default', colors: { ...DEFAULT_THEME } },
    { id: 'obsidian', colors: { accent: '#ededed', bg: '#0f0f10', text: '#ededed', muted: '#8a8a90' } },
    { id: 'porcelain', colors: { accent: '#b53e23', bg: '#f8f8f7', text: '#171717', muted: '#66666b' } }
  ];

  // Surface RGBs and semantic ink tones used when the background is light.
  // Every semantic ink is calibrated to >= 4.5:1 WCAG AA contrast on both
  // Porcelain page (#f8f8f7) and elevated paper cards (#ffffff).
  const LIGHT_OVERLAY_RGB = '23, 23, 23';
  const LIGHT_LINE_RGB = '23, 23, 23';
  const LIGHT_PANEL_RGB = '255, 255, 255';
  const LIGHT_RAISED_RGB = '242, 242, 240';
  const LIGHT_SUNKEN_RGB = '237, 237, 236';
  const LIGHT_TEXT_SECONDARY = '#525252';
  const LIGHT_SUCCESS = '#15803d';
  const LIGHT_SUCCESS_RGB = '21, 128, 61';
  const LIGHT_BLUE = '#1d6fa5';
  const LIGHT_BLUE_RGB = '29, 111, 165';
  const LIGHT_ORANGE = '#b45309';
  const LIGHT_ORANGE_RGB = '180, 83, 9';
  const LIGHT_YELLOW = '#9a6700';
  const LIGHT_YELLOW_RGB = '154, 103, 0';
  const LIGHT_RED = '#dc2626';
  const LIGHT_RED_RGB = '220, 38, 38';
  const LIGHT_PURPLE = '#6d48b8';
  const LIGHT_PURPLE_RGB = '109, 72, 184';
  const LIGHT_ELEV_CARD = 'inset 0 1px 0 rgba(255, 255, 255, 0.92), 0 8px 20px -12px rgba(15, 23, 42, 0.18), 0 2px 6px rgba(15, 23, 42, 0.06)';
  const LIGHT_ELEV_CARD_HOVER = 'inset 0 1px 0 rgba(255, 255, 255, 0.96), 0 12px 26px -12px rgba(15, 23, 42, 0.24), 0 4px 10px rgba(15, 23, 42, 0.08)';
  const LIGHT_ELEV_WELL = 'inset 0 2px 5px rgba(15, 23, 42, 0.08), inset 0 0 0 1px rgba(15, 23, 42, 0.05)';
  const LIGHT_ELEV_BUTTON = 'inset 0 1px 0 rgba(255, 255, 255, 0.85), 0 2px 6px -2px rgba(15, 23, 42, 0.12)';
  const LIGHT_ELEV_BAR = 'inset 0 1px 2px rgba(15, 23, 42, 0.12)';
  const LIGHT_SURFACE_SHEEN = 'linear-gradient(180deg, rgba(255, 255, 255, 0.55) 0%, transparent 45%, rgba(15, 23, 42, 0.025) 100%)';

  // Vendors shown in the vendor-colour list and their labels, from the vendor
  // presentation table (tracked clients first). Vendors not listed here but
  // present in clientColors are appended after these, then the synthetic
  // "default" fallback is shown last.
  const { VENDOR_IDS: VENDOR_ORDER, VENDOR_LABELS } = vendorPresentation;

  const HEX_RE = /^#[0-9a-fA-F]{6}$/;

  function isValidHex(value) {
    return typeof value === 'string' && HEX_RE.test(value.trim());
  }

  function normalizeHex(value) {
    return isValidHex(value) ? value.trim().toLowerCase() : null;
  }

  // Keep only valid hex entries from a stored overrides object, restricted to a
  // set of allowed keys. Returns a fresh object — safe to store as-is.
  function normalizeOverrides(overrides, allowedKeys) {
    const allowed = allowedKeys ? new Set(allowedKeys) : null;
    const out = {};
    if (!overrides || typeof overrides !== 'object') return out;
    for (const [key, value] of Object.entries(overrides)) {
      if (allowed && !allowed.has(key)) continue;
      const hex = normalizeHex(value);
      if (hex) out[key] = hex;
    }
    return out;
  }

  // Resolve the full interface palette: defaults with valid overrides applied.
  function mergeThemeColors(overrides) {
    const clean = normalizeOverrides(overrides, INTERFACE_COLOR_KEYS);
    return { ...DEFAULT_THEME, ...clean };
  }

  // Portable, offline theme code. The fixed field order is part of the TM1
  // format, so future schemas can add fields under a new version without
  // silently changing how an older shared code is interpreted.
  function encodeThemeCode(overrides) {
    const colors = mergeThemeColors(overrides);
    const fields = INTERFACE_COLOR_KEYS.map((key) => colors[key].slice(1).toUpperCase());
    return `${THEME_CODE_VERSION}-${fields.join('-')}`;
  }

  function decodeThemeCode(value) {
    const code = typeof value === 'string' ? value.trim() : '';
    const version = /^TM(\d+)(?:-|$)/i.exec(code);
    if (version && version[1] !== '1') return { ok: false, reason: 'unsupportedVersion' };

    const match = /^TM1-([0-9a-f]{6})-([0-9a-f]{6})-([0-9a-f]{6})-([0-9a-f]{6})$/i.exec(code);
    if (!match) return { ok: false, reason: 'invalid' };

    const colors = Object.fromEntries(
      INTERFACE_COLOR_KEYS.map((key, index) => [key, `#${match[index + 1].toLowerCase()}`])
    );
    return { ok: true, colors, code: encodeThemeCode(colors) };
  }

  function hexToRgbTriplet(hex) {
    const v = String(hex).replace('#', '');
    return `${parseInt(v.slice(0, 2), 16)}, ${parseInt(v.slice(2, 4), 16)}, ${parseInt(v.slice(4, 6), 16)}`;
  }

  // Perceived brightness (0–1). Used to decide whether a background needs the
  // light-mode overlay flip — true for white/pale backgrounds.
  function isLightHex(hex) {
    if (!isValidHex(hex)) return false;
    const v = hex.replace('#', '');
    const r = parseInt(v.slice(0, 2), 16), g = parseInt(v.slice(2, 4), 16), b = parseInt(v.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6;
  }

  // The list of CSS custom properties to set for a given override set. A null
  // value means "remove the property" so it falls back to the stylesheet
  // default. Handles the two special cases: `bg` becomes an --glass-rgb triplet,
  // and `text` is mirrored onto --number (the big TOTAL figure). Both renderers
  // consume this so the mapping lives in exactly one place.
  function themeCssVarEntries(overrides) {
    const clean = normalizeOverrides(overrides, INTERFACE_COLOR_KEYS);
    const entries = [];
    for (const key of INTERFACE_COLOR_KEYS) {
      const value = clean[key] || null;
      if (key === 'bg') {
        entries.push({ name: '--glass-rgb', value: value ? hexToRgbTriplet(value) : null });
        continue;
      }
      entries.push({ name: THEME_VAR_MAP[key], value });
      if (key === 'text') entries.push({ name: '--number', value });
      // Accent also drives --accent-rgb so the tinted borders / glows / active
      // states flip with it, not just the accent text colour.
      if (key === 'accent') entries.push({ name: '--accent-rgb', value: value ? hexToRgbTriplet(value) : null });
    }
    // Flip the overlay/border system + native control scheme when the resolved
    // background is light, so a white theme (or any light custom bg) doesn't
    // render with invisible borders and washed-out panels. Null falls back to
    // the dark :root defaults.
    const light = isLightHex(clean.bg);
    entries.push({ name: '--overlay-rgb', value: light ? LIGHT_OVERLAY_RGB : null });
    entries.push({ name: '--line-rgb', value: light ? LIGHT_LINE_RGB : null });
    entries.push({ name: '--panel-rgb', value: light ? LIGHT_PANEL_RGB : null });
    entries.push({ name: '--raised-rgb', value: light ? LIGHT_RAISED_RGB : null });
    entries.push({ name: '--sunken-rgb', value: light ? LIGHT_SUNKEN_RGB : null });
    entries.push({ name: '--text-secondary', value: light ? LIGHT_TEXT_SECONDARY : null });
    // Semantic status tokens stay independent of the custom accent. On light
    // themes every token flips to an AA-verified ink so badges, links,
    // warnings, errors, and status indicators stay >= 4.5:1 on white cards.
    entries.push({ name: '--success', value: light ? LIGHT_SUCCESS : null });
    entries.push({ name: '--success-rgb', value: light ? LIGHT_SUCCESS_RGB : null });
    entries.push({ name: '--blue', value: light ? LIGHT_BLUE : null });
    entries.push({ name: '--blue-rgb', value: light ? LIGHT_BLUE_RGB : null });
    entries.push({ name: '--orange', value: light ? LIGHT_ORANGE : null });
    entries.push({ name: '--orange-rgb', value: light ? LIGHT_ORANGE_RGB : null });
    entries.push({ name: '--yellow', value: light ? LIGHT_YELLOW : null });
    entries.push({ name: '--yellow-rgb', value: light ? LIGHT_YELLOW_RGB : null });
    entries.push({ name: '--red', value: light ? LIGHT_RED : null });
    entries.push({ name: '--red-rgb', value: light ? LIGHT_RED_RGB : null });
    entries.push({ name: '--purple', value: light ? LIGHT_PURPLE : null });
    entries.push({ name: '--purple-rgb', value: light ? LIGHT_PURPLE_RGB : null });
    entries.push({ name: '--elev-card', value: light ? LIGHT_ELEV_CARD : null });
    entries.push({ name: '--elev-card-hover', value: light ? LIGHT_ELEV_CARD_HOVER : null });
    entries.push({ name: '--elev-well', value: light ? LIGHT_ELEV_WELL : null });
    entries.push({ name: '--elev-button', value: light ? LIGHT_ELEV_BUTTON : null });
    entries.push({ name: '--elev-bar', value: light ? LIGHT_ELEV_BAR : null });
    entries.push({ name: '--surface-sheen', value: light ? LIGHT_SURFACE_SHEEN : null });
    entries.push({ name: 'color-scheme', value: light ? 'light' : null });
    return entries;
  }

  // Resolve the effective vendor colours: brand defaults with valid overrides
  // applied. `brand` is the canonical clientColors map (incl. "default").
  function mergeVendorColors(brand, overrides) {
    const clean = normalizeOverrides(overrides, Object.keys(brand || {}));
    return { ...(brand || {}), ...clean };
  }

  // Ordered list of vendor ids to render in the picker, given the live brand
  // map. Known order first, then any extra brand keys, then "default" last.
  function orderedVendorIds(brand) {
    const keys = Object.keys(brand || {}).filter((k) => k !== 'default');
    const seen = new Set();
    const ordered = [];
    for (const id of VENDOR_ORDER) {
      if (keys.includes(id)) { ordered.push(id); seen.add(id); }
    }
    for (const id of keys) {
      if (!seen.has(id)) ordered.push(id);
    }
    if (Object.prototype.hasOwnProperty.call(brand || {}, 'default')) ordered.push('default');
    return ordered;
  }

  function vendorLabel(id) {
    return VENDOR_LABELS[id] || (id ? id.charAt(0).toUpperCase() + id.slice(1) : id);
  }

  return {
    INTERFACE_COLOR_KEYS,
    THEME_CODE_VERSION,
    THEME_VAR_MAP,
    DEFAULT_THEME,
    THEME_PRESETS,
    VENDOR_ORDER,
    VENDOR_LABELS,
    isValidHex,
    normalizeHex,
    normalizeOverrides,
    mergeThemeColors,
    encodeThemeCode,
    decodeThemeCode,
    hexToRgbTriplet,
    isLightHex,
    themeCssVarEntries,
    mergeVendorColors,
    orderedVendorIds,
    vendorLabel
  };
});
