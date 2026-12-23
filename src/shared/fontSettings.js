'use strict';

(function exposeFontSettings(root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorFontSettings = api;
})(typeof window !== 'undefined' ? window : null, function createFontSettingsApi(hostWindow) {
  const DEFAULT_INTERFACE_FONT = '"Instrument Sans", "Segoe UI Variable Text", -apple-system, "PingFang TC", "Microsoft JhengHei UI", "Noto Sans TC", sans-serif';
  const DEFAULT_DASHBOARD_INTERFACE_FONT = '"Instrument Sans", "Segoe UI Variable Text", -apple-system, "PingFang TC", "Microsoft JhengHei UI", "Noto Sans TC", sans-serif';
  const DEFAULT_DISPLAY_FONT = '"Instrument Sans", "Segoe UI Variable Display", -apple-system, "PingFang TC", "Microsoft JhengHei UI", "Noto Sans TC", sans-serif';
  const INTERFACE_LATIN_PREFIX = '"Instrument Sans", "Segoe UI Variable Text", -apple-system';
  const CJK_LOCALE_FALLBACKS = Object.freeze({
    'zh-cn': '"PingFang SC", "Microsoft YaHei UI", "Noto Sans SC", sans-serif',
    'zh-tw': '"PingFang TC", "Microsoft JhengHei UI", "Noto Sans TC", sans-serif',
    ja: '"Hiragino Sans", "Yu Gothic UI", "Noto Sans JP", sans-serif',
    ko: '"Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", sans-serif'
  });
  const MONO_FONT = '"JetBrains Mono", "Cascadia Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';
  const SYSTEM_UI_FONT = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const FONT_PRESETS = Object.freeze({
    app: '',
    system: SYSTEM_UI_FONT,
    mono: MONO_FONT
  });
  const MAX_FONT_FAMILY_LENGTH = 160;
  const UNSAFE_FONT_FAMILY_CHARACTERS = /[\u0000-\u001f\u007f;{}<>]/;

  // The setting stores a CSS font-family list, not a font file or executable
  // path. Reject declaration/control characters before it reaches a CSS custom
  // property, while still allowing quoted names, CJK names, and fallbacks.
  function normalizeFontFamily(value) {
    if (typeof value !== 'string') return '';
    const normalized = value.trim().replace(/\s+/g, ' ');
    if (!normalized || normalized.length > MAX_FONT_FAMILY_LENGTH) return '';
    if (UNSAFE_FONT_FAMILY_CHARACTERS.test(normalized)) return '';
    return normalized;
  }

  function localeKey(raw) {
    const value = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
    if (!value || value === 'auto') return '';
    if (value === 'zh-cn' || value === 'zh-hans' || value.startsWith('zh-hans-')) return 'zh-cn';
    if (value === 'zh-tw' || value === 'zh-hk' || value === 'zh-hant' || value.startsWith('zh-hant-')) return 'zh-tw';
    if (value === 'ja' || value.startsWith('ja-')) return 'ja';
    if (value === 'ko' || value.startsWith('ko-')) return 'ko';
    return '';
  }

  function resolveLocaleDefaultFont(source, options) {
    const docLang = hostWindow?.document?.documentElement?.lang || '';
    const key = localeKey(options.locale) || localeKey(source.locale) || localeKey(source.language) || localeKey(docLang);
    const cjk = CJK_LOCALE_FALLBACKS[key];
    return cjk ? `${INTERFACE_LATIN_PREFIX}, ${cjk}` : '';
  }

  function resolveEffectiveFontSettings(settings = {}, options = {}) {
    const source = settings && typeof settings === 'object' ? settings : {};
    const explicitDefault = normalizeFontFamily(options.interfaceDefault);
    const usesBuiltInDefault = !explicitDefault
      || explicitDefault === DEFAULT_INTERFACE_FONT
      || explicitDefault === DEFAULT_DASHBOARD_INTERFACE_FONT;
    const localeDefault = usesBuiltInDefault ? resolveLocaleDefaultFont(source, options) : '';
    const interfaceDefault = localeDefault || explicitDefault || DEFAULT_INTERFACE_FONT;
    const interfaceFont = normalizeFontFamily(source.interfaceFontFamily) || interfaceDefault;
    const displayFont = normalizeFontFamily(source.displayFontFamily) || interfaceFont;
    return { interfaceFont, displayFont };
  }

  function presetForFontFamily(value, role = 'interface') {
    const normalized = normalizeFontFamily(value);
    if (role === 'display' && normalized === DEFAULT_DISPLAY_FONT) return 'app';
    for (const [preset, family] of Object.entries(FONT_PRESETS)) {
      if (role === 'display' && preset === 'app') continue;
      if (normalized === family) return preset;
    }
    if (normalized) return 'custom';
    return role === 'display' ? 'follow' : 'app';
  }

  function fontFamilyForPreset(preset, customValue = '', role = 'interface') {
    if (preset === 'custom') return normalizeFontFamily(customValue);
    if (preset === 'follow') return '';
    if (preset === 'app' && role === 'display') return DEFAULT_DISPLAY_FONT;
    return normalizeFontFamily(FONT_PRESETS[preset]);
  }

  return {
    DEFAULT_DASHBOARD_INTERFACE_FONT,
    DEFAULT_DISPLAY_FONT,
    DEFAULT_INTERFACE_FONT,
    FONT_PRESETS,
    MAX_FONT_FAMILY_LENGTH,
    SYSTEM_UI_FONT,
    fontFamilyForPreset,
    normalizeFontFamily,
    presetForFontFamily,
    resolveEffectiveFontSettings
  };
});
