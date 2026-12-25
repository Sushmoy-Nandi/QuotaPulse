'use strict';

// Worker-safe visual tokens, status color presets, progress bars, HTML escaping,
// and provider logo asset registry for QuotaPulse notifications.
// Zero Node built-ins so Cloudflare Workers, Node Hub, Electron, and browser
// previews can all import this module directly.

const DEFAULT_NOTIFICATION_ASSET_BASE_URL = 'https://raw.githubusercontent.com/Sushmoy-Nandi/QuotaPulse/main/assets';

const STATUS_COLOR_KEYS = Object.freeze([
  'green',
  'yellow',
  'orange',
  'red',
  'blue',
  'purple'
]);

const STATUS_COLOR_PRESETS = Object.freeze({
  green: Object.freeze({
    key: 'green',
    emoji: '🟢',
    hex: '#22c55e',
    darkHex: '#15803d',
    bgHex: '#052e16',
    softBgHex: '#dcfce7',
    textHex: '#166534',
    colorInt: 0x22c55e
  }),
  yellow: Object.freeze({
    key: 'yellow',
    emoji: '🟡',
    hex: '#eab308',
    darkHex: '#a16207',
    bgHex: '#422006',
    softBgHex: '#fef9c3',
    textHex: '#854d0e',
    colorInt: 0xeab308
  }),
  orange: Object.freeze({
    key: 'orange',
    emoji: '🟠',
    hex: '#f97316',
    darkHex: '#c2410c',
    bgHex: '#431407',
    softBgHex: '#ffedd5',
    textHex: '#9a3412',
    colorInt: 0xf97316
  }),
  red: Object.freeze({
    key: 'red',
    emoji: '🔴',
    hex: '#ef4444',
    darkHex: '#b91c1c',
    bgHex: '#450a0a',
    softBgHex: '#fee2e2',
    textHex: '#991b1b',
    colorInt: 0xef4444
  }),
  blue: Object.freeze({
    key: 'blue',
    emoji: '🔵',
    hex: '#3b82f6',
    darkHex: '#1d4ed8',
    bgHex: '#172554',
    softBgHex: '#dbeafe',
    textHex: '#1e40af',
    colorInt: 0x3b82f6
  }),
  purple: Object.freeze({
    key: 'purple',
    emoji: '🟣',
    hex: '#a855f7',
    darkHex: '#7e22ce',
    bgHex: '#3b0764',
    softBgHex: '#f3e8ff',
    textHex: '#6b21a8',
    colorInt: 0xa855f7
  })
});

const DEFAULT_STATUS_COLORS = Object.freeze({
  reset: 'green',
  warning: 'yellow',
  exhausted: 'red'
});

const PROVIDER_ASSET_CATALOG = Object.freeze({
  antigravity: Object.freeze({ slug: 'antigravity', title: 'Antigravity', iconSource: 'antigravity.svg' }),
  codex: Object.freeze({ slug: 'codex', title: 'ChatGPT / Codex', iconSource: 'codex.svg' }),
  claude: Object.freeze({ slug: 'claude', title: 'Claude', iconSource: 'claude.svg' }),
  cursor: Object.freeze({ slug: 'cursor', title: 'Cursor', iconSource: 'cursor.svg' }),
  copilot: Object.freeze({ slug: 'copilot', title: 'GitHub Copilot', iconSource: 'copilot.svg' }),
  opencode: Object.freeze({ slug: 'opencode', title: 'OpenCode', iconSource: 'opencode.svg' }),
  cline: Object.freeze({ slug: 'cline', title: 'Cline', iconSource: 'cline.svg' }),
  factory: Object.freeze({ slug: 'factory', title: 'Factory Droid', iconSource: 'droid.svg' }),
  kimi: Object.freeze({ slug: 'kimi', title: 'Kimi', iconSource: 'kimi.svg' }),
  grok: Object.freeze({ slug: 'grok', title: 'Grok', iconSource: 'grok.svg' }),
  zed: Object.freeze({ slug: 'zed', title: 'Zed', iconSource: 'zed.svg' }),
  commandcode: Object.freeze({ slug: 'commandcode', title: 'Command Code', iconSource: 'commandcode.svg' }),
  mimo: Object.freeze({ slug: 'mimo', title: 'Xiaomi MiMo', iconSource: 'xiaomi.svg' }),
  zai: Object.freeze({ slug: 'zai', title: 'Z.ai / GLM', iconSource: 'zai.svg' }),
  kiro: Object.freeze({ slug: 'kiro', title: 'Kiro', iconSource: 'kiro.svg' }),
  workbuddy: Object.freeze({ slug: 'workbuddy', title: 'WorkBuddy', iconSource: 'workbuddy.svg' }),
  qoder: Object.freeze({ slug: 'qoder', title: 'Qoder', iconSource: 'qoder.svg' }),
  deepseek: Object.freeze({ slug: 'deepseek', title: 'DeepSeek', iconSource: 'deepseek.svg' }),
  devin: Object.freeze({ slug: 'devin', title: 'Devin', iconSource: 'devin.svg' }),
  typesafe: Object.freeze({ slug: 'typesafe', title: 'TypeSafe', iconSource: 'typesafe.svg' }),
  openrouter: Object.freeze({ slug: 'openrouter', title: 'OpenRouter', iconSource: 'openrouter.svg' }),
  minimax: Object.freeze({ slug: 'minimax', title: 'Minimax', iconSource: 'minimax.svg' }),
  volcengine: Object.freeze({ slug: 'volcengine', title: 'Volcengine', iconSource: 'volcengine.svg' }),
  ollama: Object.freeze({ slug: 'ollama', title: 'Ollama', iconSource: 'ollama.svg' }),
  trae: Object.freeze({ slug: 'trae', title: 'Trae CN', iconSource: 'trae.svg' }),
  alibaba: Object.freeze({ slug: 'alibaba', title: 'Alibaba Cloud', iconSource: 'alibaba.svg' }),
  thirdparty: Object.freeze({ slug: 'thirdparty', title: 'Third-party APIs', iconSource: 'thirdparty.svg' }),
  gemini: Object.freeze({ slug: 'gemini', title: 'Gemini', iconSource: 'gemini.svg' }),
  quotapulse: Object.freeze({ slug: 'quotapulse', title: 'QuotaPulse', iconSource: 'token-monitor.svg' })
});

const PROVIDER_ASSET_ALIASES = Object.freeze({
  chatgpt: 'codex',
  openai: 'codex',
  'claude-code': 'claude',
  droid: 'factory',
  zcode: 'zai',
  zaiteam: 'zai',
  glm: 'zai',
  qodercn: 'qoder',
  dsh: 'deepseek',
  'github-copilot': 'copilot',
  'token-monitor': 'quotapulse',
  xiaomi: 'mimo',
  xai: 'grok'
});

function normalizeStatusColorKey(value, fallback = 'green') {
  const key = String(value === null || value === undefined ? '' : value).trim().toLowerCase();
  return STATUS_COLOR_KEYS.includes(key) ? key : fallback;
}

function normalizeStatusColors(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  return {
    reset: normalizeStatusColorKey(src.reset, DEFAULT_STATUS_COLORS.reset),
    warning: normalizeStatusColorKey(src.warning, DEFAULT_STATUS_COLORS.warning),
    exhausted: normalizeStatusColorKey(src.exhausted, DEFAULT_STATUS_COLORS.exhausted)
  };
}

function resolveStatusColorPreset(colorKey, fallback = 'green') {
  const key = normalizeStatusColorKey(colorKey, fallback);
  return STATUS_COLOR_PRESETS[key] || STATUS_COLOR_PRESETS[fallback] || STATUS_COLOR_PRESETS.green;
}

function resolveEventSeverity(event) {
  const src = event && typeof event === 'object' ? event : {};
  const eventType = String(src.event || 'reset').trim().toLowerCase();
  if (eventType === 'threshold') {
    const threshold = typeof src.thresholdPercent === 'number' && Number.isFinite(src.thresholdPercent)
      ? src.thresholdPercent
      : null;
    const used = typeof src.currentUsedPercent === 'number' && Number.isFinite(src.currentUsedPercent)
      ? src.currentUsedPercent
      : null;
    if ((threshold !== null && threshold >= 100) || (used !== null && used >= 100)) {
      return 'exhausted';
    }
    return 'warning';
  }
  if (eventType === 'budget') {
    const explicitSeverity = String(src.severity || '').trim().toLowerCase();
    if (explicitSeverity === 'exhausted') return 'exhausted';
    const threshold = typeof src.thresholdPercent === 'number' && Number.isFinite(src.thresholdPercent)
      ? src.thresholdPercent
      : null;
    const used = typeof src.usedPercent === 'number' && Number.isFinite(src.usedPercent)
      ? src.usedPercent
      : null;
    if ((threshold !== null && threshold >= 100) || (used !== null && used >= 100)) {
      return 'exhausted';
    }
    return 'warning';
  }
  if (eventType === 'runaway_burn') {
    return 'exhausted';
  }
  if (eventType === 'pre_reset' || eventType === 'burn_rate') {
    return 'warning';
  }
  return 'reset';
}

function resolveProviderAssetSlug(provider) {
  const raw = String(provider || '').trim().toLowerCase();
  if (!raw) return 'quotapulse';
  if (Object.hasOwn(PROVIDER_ASSET_CATALOG, raw)) return raw;
  if (Object.hasOwn(PROVIDER_ASSET_ALIASES, raw)) return PROVIDER_ASSET_ALIASES[raw];
  return 'quotapulse';
}

function normalizeAssetBaseUrl(rawBaseUrl) {
  const candidate = typeof rawBaseUrl === 'string' && rawBaseUrl.trim()
    ? rawBaseUrl.trim()
    : DEFAULT_NOTIFICATION_ASSET_BASE_URL;
  return candidate.replace(/\/+$/, '');
}

function resolveProviderAssets(provider, colorKey = 'green', options = {}) {
  const slug = resolveProviderAssetSlug(provider);
  const normalizedColor = normalizeStatusColorKey(colorKey, 'green');
  const baseUrl = normalizeAssetBaseUrl(options?.assetBaseUrl);
  return {
    slug,
    iconFileName: `${slug}.png`,
    bannerFileName: `${slug}-${normalizedColor}.jpg`,
    localIconRelPath: `assets/notification-icons/${slug}.png`,
    iconUrl: `${baseUrl}/notification-icons/${slug}.png`,
    bannerUrl: `${baseUrl}/notification-banners/${slug}-${normalizedColor}.jpg`
  };
}

function resolveEventVisuals(event, options = {}) {
  const severity = resolveEventSeverity(event);
  const colors = normalizeStatusColors(options?.statusColors);
  const colorKey = colors[severity] || DEFAULT_STATUS_COLORS[severity] || 'green';
  const preset = resolveStatusColorPreset(colorKey, DEFAULT_STATUS_COLORS[severity] || 'green');
  const includeLogo = options?.includeLogo !== false;
  const assets = resolveProviderAssets(event?.provider, preset.key, options);
  return {
    severity,
    colorKey: preset.key,
    emoji: preset.emoji,
    hex: preset.hex,
    darkHex: preset.darkHex,
    bgHex: preset.bgHex,
    softBgHex: preset.softBgHex,
    textHex: preset.textHex,
    colorInt: preset.colorInt,
    includeLogo,
    providerSlug: assets.slug,
    localIconRelPath: assets.localIconRelPath,
    iconUrl: includeLogo ? assets.iconUrl : '',
    bannerUrl: includeLogo ? assets.bannerUrl : ''
  };
}

function renderUsageBar(usedPercent, width = 10) {
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) return '';
  const clamped = Math.max(0, Math.min(100, usedPercent));
  const safeWidth = Number.isInteger(width) && width >= 4 && width <= 20 ? width : 10;
  const filled = Math.round((clamped / 100) * safeWidth);
  const empty = Math.max(0, safeWidth - filled);
  const pctLabel = Number.isInteger(clamped) ? `${clamped}%` : `${Number(clamped.toFixed(1))}%`;
  return `${'█'.repeat(filled)}${'░'.repeat(empty)} ${pctLabel}`;
}

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

module.exports = {
  DEFAULT_NOTIFICATION_ASSET_BASE_URL,
  DEFAULT_STATUS_COLORS,
  PROVIDER_ASSET_ALIASES,
  PROVIDER_ASSET_CATALOG,
  STATUS_COLOR_KEYS,
  STATUS_COLOR_PRESETS,
  escapeHtml,
  normalizeStatusColorKey,
  normalizeStatusColors,
  renderUsageBar,
  resolveEventSeverity,
  resolveEventVisuals,
  resolveProviderAssetSlug,
  resolveProviderAssets,
  resolveStatusColorPreset
};
