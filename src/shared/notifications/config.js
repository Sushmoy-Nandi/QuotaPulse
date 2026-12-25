'use strict';

// Notification configuration schema, validation, redaction, and env parsing.
// Require-free and free of Node built-ins so both the Cloudflare Worker and
// CredentialStore can import this module directly without cycles.

const NOTIFICATION_CREDENTIAL_PATHS = Object.freeze({
  notifySmtpPassword: Object.freeze(['notifications', 'smtpPassword']),
  notifyWebhookBearerToken: Object.freeze(['notifications', 'webhookBearerToken']),
  notifyEmailApiKey: Object.freeze(['notifications', 'emailApiKey']),
  notifyTelegramBotToken: Object.freeze(['notifications', 'telegramBotToken'])
});

const EMAIL_TRANSPORTS = Object.freeze(['smtp', 'api']);
const SMTP_PROTOCOLS = Object.freeze(['auto', 'tls', 'starttls', 'none']);
const DELIVERY_MODES = Object.freeze(['bcc', 'individual']);
const EMAIL_API_PROVIDERS = Object.freeze(['resend', 'custom']);
const NOTIFICATION_LANGUAGES = Object.freeze(['auto', 'en', 'bn', 'zh-TW', 'zh-CN', 'ja', 'ko']);
const STATUS_COLOR_KEYS = Object.freeze(['green', 'yellow', 'orange', 'red', 'blue', 'purple']);
const QUIET_HOURS_MODES = Object.freeze(['silent', 'suppress']);
const DIGEST_FREQUENCIES = Object.freeze(['daily', 'weekly']);
const DEFAULT_STATUS_COLORS = Object.freeze({
  reset: 'green',
  warning: 'yellow',
  exhausted: 'red'
});
const DEFAULT_QUIET_HOURS = Object.freeze({
  enabled: false,
  start: '01:00',
  end: '07:00',
  mode: 'silent'
});
const DEFAULT_DIGEST_CONFIG = Object.freeze({
  enabled: false,
  frequency: 'daily',
  hour: 23,
  dayOfWeek: 5
});
const DEFAULT_BUDGET_CONFIG = Object.freeze({
  enabled: false,
  dailyUsd: 0,
  monthlyUsd: 0,
  warningPercent: 80
});
const MAX_BUDGET_USD = 1_000_000;
const DEFAULT_RESEND_URL = 'https://api.resend.com/emails';
const MAX_RECIPIENTS = 100;
const MAX_TELEGRAM_CHAT_IDS = 50;
const MAX_MUTED_PROVIDERS = 100;
const MAX_WEBHOOK_HEADERS = 20;
const MAX_USAGE_THRESHOLDS = 10;
const DEFAULT_USAGE_THRESHOLDS = Object.freeze([80, 100]);
const DEFAULT_PRE_RESET_MINUTES = 15;
const DEFAULT_PRE_RESET_MIN_REMAINING_PERCENT = 0;
const DEFAULT_BURN_RATE_LEAD_MINUTES = 60;

const DEFAULT_NOTIFICATION_CONFIG = Object.freeze({
  enabled: false,
  timeZone: '',
  language: 'auto',
  includeLogo: true,
  statusColors: DEFAULT_STATUS_COLORS,
  notifyOnReset: true,
  notifyOnThreshold: false,
  usageThresholds: DEFAULT_USAGE_THRESHOLDS,
  notifyOnPreReset: false,
  preResetMinutes: DEFAULT_PRE_RESET_MINUTES,
  preResetMinRemainingPercent: DEFAULT_PRE_RESET_MIN_REMAINING_PERCENT,
  notifyOnBurnRate: false,
  burnRateLeadMinutes: DEFAULT_BURN_RATE_LEAD_MINUTES,
  notifyOnRunaway: false,
  desktopEnabled: true,
  emailEnabled: false,
  telegramEnabled: false,
  webhookEnabled: false,
  emailTransport: 'smtp',
  mutedProviders: Object.freeze([]),
  recipients: Object.freeze([]),
  smtp: Object.freeze({
    host: '',
    port: 587,
    protocol: 'auto',
    username: '',
    fromAddr: '',
    fromName: 'QuotaPulse',
    deliveryMode: 'bcc'
  }),
  emailApi: Object.freeze({
    provider: 'resend',
    url: DEFAULT_RESEND_URL,
    fromAddr: '',
    fromName: 'QuotaPulse',
    deliveryMode: 'bcc'
  }),
  telegram: Object.freeze({
    chatIds: Object.freeze([]),
    disableNotification: false,
    commandsEnabled: false
  }),
  quietHours: DEFAULT_QUIET_HOURS,
  digest: DEFAULT_DIGEST_CONFIG,
  budget: DEFAULT_BUDGET_CONFIG,
  webhook: Object.freeze({
    url: '',
    headers: Object.freeze({}),
    timeoutSeconds: 5,
    retries: 2
  })
});

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const BLOCKED_WEBHOOK_HOSTS = new Set([
  '0.0.0.0',
  '::',
  '0:0:0:0:0:0:0:0',
  '::ffff:0:0',
  '::ffff:0.0.0.0',
  '100.100.100.200',
  '::ffff:6464:64c8',
  '::ffff:100.100.100.200',
  'fd00:ec2::254',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'metadata.tencentyun.com',
  'metadata.digitalocean.com',
  'metadata.packet.net',
  'instance-data'
]);
const LOCAL_PART_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const DOMAIN_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const TLD_RE = /^(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]{2,59})$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const TELEGRAM_NUMERIC_CHAT_ID_RE = /^-?[1-9]\d{3,19}$/;
const TELEGRAM_USERNAME_CHAT_ID_RE = /^@[A-Za-z][A-Za-z0-9_]{3,31}$/;
const TELEGRAM_BOT_TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{20,128}$/;
const QUIET_HOURS_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value === null || value === undefined ? '' : value).trim();
}

function cleanSingleLine(value, maxLength = 256) {
  const cleaned = String(value === null || value === undefined ? '' : value)
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function clampInteger(value, min, max, fallback) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

function clampUsdAmount(value, fallback = 0) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  const clamped = Math.max(0, Math.min(MAX_BUDGET_USD, parsed));
  return Math.round(clamped * 100) / 100;
}

function validateQuietHoursTime(value) {
  if (typeof value !== 'string') return false;
  return QUIET_HOURS_TIME_RE.test(value.trim());
}

function normalizeQuietHoursTime(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return QUIET_HOURS_TIME_RE.test(trimmed) ? trimmed : fallback;
}

function isStrictIntegerInRange(value, min, max) {
  if (typeof value === 'boolean' || value === null || value === undefined) return false;
  if (typeof value === 'string' && !/^-?\d+$/.test(value.trim())) return false;
  const num = Number(value);
  return Number.isInteger(num) && num >= min && num <= max;
}

function isStrictFiniteNumberInRange(value, min, max) {
  if (typeof value === 'boolean' || value === null || value === undefined) return false;
  if (typeof value === 'string' && !value.trim()) return false;
  const num = Number(value);
  return Number.isFinite(num) && num >= min && num <= max;
}

function validateEmailAddress(addr) {
  if (typeof addr !== 'string') return false;
  if (!addr || addr.length > 254) return false;
  // Reject any CR, LF, ASCII control chars, or whitespace anywhere in the address.
  if (/[\u0000-\u0020\u007f\s]/.test(addr)) return false;

  const atIndex = addr.indexOf('@');
  if (atIndex <= 0 || atIndex !== addr.lastIndexOf('@')) return false;

  const local = addr.slice(0, atIndex);
  const domain = addr.slice(atIndex + 1);
  if (!local || local.length > 64 || !domain || domain.length > 253) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (!LOCAL_PART_RE.test(local)) return false;

  if (domain.toLowerCase() === 'localhost') return true;
  if (!domain.includes('.') || domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) {
    return false;
  }

  const labels = domain.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) return false;
  }
  const tld = labels[labels.length - 1];
  return TLD_RE.test(tld);
}

function parseRecipients(value) {
  const candidates = [];
  if (typeof value === 'string') {
    for (const part of value.split(/[,;\r\n]+/)) {
      const trimmed = part.trim();
      if (trimmed) candidates.push(trimmed);
    }
  } else if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry !== 'string') continue;
      // Reject embedded CR/LF inside individual array entries rather than splitting them.
      if (/[\r\n]/.test(entry)) continue;
      const trimmed = entry.trim();
      if (trimmed) candidates.push(trimmed);
    }
  }

  const seen = new Set();
  const recipients = [];
  for (const candidate of candidates) {
    if (!validateEmailAddress(candidate)) continue;
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    recipients.push(candidate);
    if (recipients.length >= MAX_RECIPIENTS) break;
  }
  return recipients;
}

function validateTelegramChatId(chatId) {
  if (typeof chatId !== 'string') return false;
  if (!chatId || chatId.length > 64) return false;
  if (/[\u0000-\u0020\u007f\s]/.test(chatId)) return false;
  return TELEGRAM_NUMERIC_CHAT_ID_RE.test(chatId) || TELEGRAM_USERNAME_CHAT_ID_RE.test(chatId);
}

function parseTelegramChatIds(value) {
  const candidates = [];
  if (typeof value === 'string') {
    for (const part of value.split(/[,;\r\n]+/)) {
      const trimmed = part.trim();
      if (trimmed) candidates.push(trimmed);
    }
  } else if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry !== 'string') continue;
      if (/[\r\n]/.test(entry)) continue;
      const trimmed = entry.trim();
      if (trimmed) candidates.push(trimmed);
    }
  }

  const seen = new Set();
  const chatIds = [];
  for (const candidate of candidates) {
    if (!validateTelegramChatId(candidate)) continue;
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    chatIds.push(candidate);
    if (chatIds.length >= MAX_TELEGRAM_CHAT_IDS) break;
  }
  return chatIds;
}

function validateTelegramBotToken(token) {
  if (typeof token !== 'string') return false;
  if (/[\u0000-\u0020\u007f\s]/.test(token)) return false;
  return TELEGRAM_BOT_TOKEN_RE.test(token);
}

function validateNotificationTimeZone(value) {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return true;
  if (trimmed.length > 64 || /[\u0000-\u0020\u007f\s]/.test(trimmed)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch (_) {
    return false;
  }
}

function normalizeNotificationTimeZone(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return '';
  return validateNotificationTimeZone(trimmed) ? trimmed : '';
}

function matchNotificationLanguage(value) {
  if (typeof value !== 'string') return '';
  const lower = value.trim().toLowerCase().replace(/_/g, '-');
  if (!lower || lower === 'auto') return 'auto';
  if (lower === 'bn' || lower.startsWith('bn-')) return 'bn';
  if (lower === 'en' || lower.startsWith('en-')) return 'en';
  if (lower === 'ja' || lower.startsWith('ja-')) return 'ja';
  if (lower === 'ko' || lower.startsWith('ko-')) return 'ko';
  if (
    lower === 'zh-tw'
    || lower === 'zh-hk'
    || lower === 'zh-mo'
    || lower.startsWith('zh-hant')
  ) {
    return 'zh-TW';
  }
  if (lower === 'zh' || lower === 'zh-cn' || lower === 'zh-sg' || lower.startsWith('zh-hans') || lower.startsWith('zh-')) {
    return 'zh-CN';
  }
  return '';
}

function validateNotificationLanguage(value) {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value !== 'string') return false;
  return Boolean(matchNotificationLanguage(value));
}

function normalizeNotificationLanguage(value) {
  if (typeof value !== 'string') return DEFAULT_NOTIFICATION_CONFIG.language;
  return matchNotificationLanguage(value) || DEFAULT_NOTIFICATION_CONFIG.language;
}

function validateStatusColorKey(value) {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value !== 'string') return false;
  return STATUS_COLOR_KEYS.includes(value.trim().toLowerCase());
}

function normalizeStatusColors(input) {
  const raw = isPlainObject(input) ? input : {};
  return {
    reset: normalizeEnum(raw.reset, STATUS_COLOR_KEYS, DEFAULT_STATUS_COLORS.reset),
    warning: normalizeEnum(raw.warning, STATUS_COLOR_KEYS, DEFAULT_STATUS_COLORS.warning),
    exhausted: normalizeEnum(raw.exhausted, STATUS_COLOR_KEYS, DEFAULT_STATUS_COLORS.exhausted)
  };
}

function parseUsageThresholds(value, fallback = DEFAULT_USAGE_THRESHOLDS) {
  if (value === undefined || value === null) {
    return [...fallback];
  }
  const tokens = [];
  if (typeof value === 'string') {
    if (!value.trim()) return [...fallback];
    for (const part of value.split(/[,;\r\n\s]+/)) {
      const cleaned = part.replace(/%$/, '').trim();
      if (cleaned) tokens.push(cleaned);
    }
  } else if (Array.isArray(value)) {
    if (value.length === 0) return [];
    for (const entry of value) {
      if (typeof entry === 'number') {
        tokens.push(String(entry));
      } else if (typeof entry === 'string') {
        const cleaned = entry.replace(/%$/, '').trim();
        if (cleaned) tokens.push(cleaned);
      }
    }
  } else {
    return [...fallback];
  }

  const seen = new Set();
  const out = [];
  for (const token of tokens) {
    if (!/^\d{1,3}$/.test(token)) continue;
    const num = Number(token);
    if (!Number.isInteger(num) || num < 1 || num > 100) continue;
    if (seen.has(num)) continue;
    seen.add(num);
    out.push(num);
    if (out.length >= MAX_USAGE_THRESHOLDS) break;
  }
  out.sort((a, b) => a - b);
  return out;
}

function hasActiveAlertTriggers(config) {
  const cfg = isPlainObject(config) ? config : {};
  if (!cfg.enabled) return false;
  const notifyOnReset = cfg.notifyOnReset !== undefined ? Boolean(cfg.notifyOnReset) : true;
  return Boolean(
    notifyOnReset
    || cfg.notifyOnThreshold
    || cfg.notifyOnPreReset
    || cfg.notifyOnBurnRate
    || cfg.budget?.enabled
    || cfg.digest?.enabled
  );
}

function detectorOptionsFromConfig(config) {
  const cfg = normalizeNotificationConfig(config);
  return {
    mutedProviders: cfg.mutedProviders,
    notifyOnReset: cfg.notifyOnReset,
    notifyOnThreshold: cfg.notifyOnThreshold,
    usageThresholds: cfg.usageThresholds,
    notifyOnPreReset: cfg.notifyOnPreReset,
    preResetMinutes: cfg.preResetMinutes,
    preResetMinRemainingPercent: cfg.preResetMinRemainingPercent,
    notifyOnBurnRate: cfg.notifyOnBurnRate,
    burnRateLeadMinutes: cfg.burnRateLeadMinutes
  };
}

function parseIpv4Part(part) {
  if (!part) return null;
  let value;
  if (/^0x[0-9a-f]+$/i.test(part)) {
    value = Number.parseInt(part.slice(2), 16);
  } else if (/^0[0-7]+$/.test(part)) {
    value = Number.parseInt(part.slice(1), 8);
  } else if (/^\d+$/.test(part)) {
    value = Number.parseInt(part, 10);
  } else {
    return null;
  }
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseIpv4Octets(host) {
  if (typeof host !== 'string' || !host || host.includes(':')) return null;
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = [];
  for (const part of parts) {
    const parsed = parseIpv4Part(part);
    if (parsed === null) return null;
    nums.push(parsed);
  }
  if (nums.length === 1) {
    const n = nums[0];
    if (n > 0xffffffff) return null;
    return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  }
  if (nums.length === 2) {
    if (nums[0] > 0xff || nums[1] > 0xffffff) return null;
    return [nums[0], (nums[1] >>> 16) & 0xff, (nums[1] >>> 8) & 0xff, nums[1] & 0xff];
  }
  if (nums.length === 3) {
    if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xffff) return null;
    return [nums[0], nums[1], (nums[2] >>> 8) & 0xff, nums[2] & 0xff];
  }
  if (nums.some((n) => n > 0xff)) return null;
  return nums;
}

function isBlockedIpv4Octets(octets, options = {}) {
  const allowLoopback = options.allowLoopback !== false;
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified / this-network
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918 private
  if (a === 100 && (b & 0xc0) === 64) return true; // 100.64.0.0/10 RFC 6598 CGNAT (incl. 100.100.100.200)
  if (a === 127) return !allowLoopback; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255
  return false;
}

function parseIpv6Groups(rawHost) {
  if (typeof rawHost !== 'string' || !rawHost.includes(':')) return null;
  let host = rawHost;
  const zoneIdx = host.indexOf('%');
  if (zoneIdx >= 0) host = host.slice(0, zoneIdx);
  if (!host) return null;

  const doubleColonParts = host.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side, allowIpv4Tail) => {
    if (!side) return [];
    const tokens = side.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!token) return null;
      if (token.includes('.')) {
        if (!allowIpv4Tail || i !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(token);
        if (!octets || token.split('.').length !== 4) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(host, true);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0], false);
  const right = parseSide(doubleColonParts[1], true);
  if (!left || !right) return null;
  const fill = 8 - (left.length + right.length);
  if (fill < 1) return null;
  return [...left, ...new Array(fill).fill(0), ...right];
}

function isBlockedIpv6Groups(groups, options = {}) {
  const allowLoopback = options.allowLoopback !== false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const allZeroPrefix6 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  // ::/128 unspecified
  if (allZeroPrefix6 && g6 === 0 && g7 === 0) return true;
  // ::1/128 loopback
  if (allZeroPrefix6 && g6 === 0 && g7 === 1) return !allowLoopback;
  // ::/96 deprecated IPv4-compatible IPv6 (e.g. ::169.254.169.254)
  if (allZeroPrefix6) {
    const embedded = [(g6 >>> 8) & 0xff, g6 & 0xff, (g7 >>> 8) & 0xff, g7 & 0xff];
    return isBlockedIpv4Octets(embedded, options) || true;
  }
  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const embedded = [(g6 >>> 8) & 0xff, g6 & 0xff, (g7 >>> 8) & 0xff, g7 & 0xff];
    return isBlockedIpv4Octets(embedded, options);
  }
  // ::ffff:0:0:0/96 SIIT IPv4-translated IPv6 (e.g. ::ffff:0:100.100.100.200)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    const embedded = [(g6 >>> 8) & 0xff, g6 & 0xff, (g7 >>> 8) & 0xff, g7 & 0xff];
    return isBlockedIpv4Octets(embedded, options);
  }
  // 64:ff9b::/96 NAT64 well-known prefix (e.g. 64:ff9b::169.254.169.254)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    const embedded = [(g6 >>> 8) & 0xff, g6 & 0xff, (g7 >>> 8) & 0xff, g7 & 0xff];
    return isBlockedIpv4Octets(embedded, options);
  }
  // 64:ff9b:1::/48 NAT64 local-use prefix
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
  // 2002::/16 6to4
  if (g0 === 0x2002) {
    const embedded = [(g1 >>> 8) & 0xff, g1 & 0xff, (g2 >>> 8) & 0xff, g2 & 0xff];
    return isBlockedIpv4Octets(embedded, options);
  }
  // 2001:0000::/32 Teredo tunneling
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  // 100::/64 discard-only
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // fc00::/7 ULA (includes fd00:ec2::254)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // fec0::/10 deprecated site-local
  if ((g0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 multicast
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}

function isBlockedWebhookHost(rawHostname, options = {}) {
  const allowLoopback = options.allowLoopback !== false;
  let host = String(rawHostname || '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  while (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  if (!host) return true;
  if (BLOCKED_WEBHOOK_HOSTS.has(host)) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return !allowLoopback;
  }
  if (
    host.endsWith('.metadata.google.internal')
    || host.endsWith('.metadata.goog')
    || host.endsWith('.metadata.azure.internal')
  ) {
    return true;
  }
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) return isBlockedIpv4Octets(ipv4, { allowLoopback });
  const ipv6 = parseIpv6Groups(host);
  if (ipv6) return isBlockedIpv6Groups(ipv6, { allowLoopback });
  return false;
}

function validateWebhookUrl(url, options = {}) {
  if (typeof url !== 'string') {
    return { ok: false, error: 'Webhook URL must be a string' };
  }
  if (/[\u0000-\u001f\u007f]/.test(url)) {
    return { ok: false, error: 'Webhook URL must not contain control characters' };
  }
  const trimmed = url.trim();
  if (!trimmed) {
    return { ok: false, error: 'Webhook URL is required' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return { ok: false, error: 'Webhook URL is not a valid URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Webhook URL must use http: or https:' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Webhook URL must not contain embedded credentials' };
  }
  if (!parsed.hostname || /\s/.test(parsed.hostname)) {
    return { ok: false, error: 'Webhook URL must include a valid hostname' };
  }
  if (isBlockedWebhookHost(parsed.hostname, options)) {
    return { ok: false, error: 'Webhook URL host is not allowed' };
  }
  return { ok: true, url: parsed.toString() };
}

function notificationUrlOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin.toLowerCase();
  } catch (_) {
    return '';
  }
}

function normalizeSmtpHostKey(rawHost) {
  let host = normalizeHost(rawHost).toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  while (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  return host;
}

function notificationSecretBindingsFromConfig(config) {
  const cfg = normalizeNotificationConfig(config);
  return {
    webhookOrigin: notificationUrlOrigin(cfg.webhook?.url),
    emailApiOrigin: notificationUrlOrigin(cfg.emailApi?.url),
    smtpHost: normalizeSmtpHostKey(cfg.smtp?.host)
  };
}

function normalizeNotificationSecrets(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    notifySmtpPassword: typeof src.notifySmtpPassword === 'string' ? src.notifySmtpPassword : '',
    notifyEmailApiKey: typeof src.notifyEmailApiKey === 'string' ? src.notifyEmailApiKey.trim() : '',
    notifyTelegramBotToken: typeof src.notifyTelegramBotToken === 'string' ? src.notifyTelegramBotToken.trim() : '',
    notifyWebhookBearerToken: typeof src.notifyWebhookBearerToken === 'string' ? src.notifyWebhookBearerToken.trim() : ''
  };
}

function bindOperatorNotificationSecrets(effectiveConfig, bindings, secrets) {
  const normalizedSecrets = normalizeNotificationSecrets(secrets);
  const effective = normalizeNotificationConfig(effectiveConfig);
  const current = notificationSecretBindingsFromConfig(effective);
  const pinned = isPlainObject(bindings) ? bindings : {};
  const pinnedWebhook = typeof pinned.webhookOrigin === 'string' ? pinned.webhookOrigin.trim().toLowerCase() : '';
  const pinnedEmailApi = typeof pinned.emailApiOrigin === 'string' ? pinned.emailApiOrigin.trim().toLowerCase() : '';
  const pinnedSmtpHost = typeof pinned.smtpHost === 'string' ? normalizeSmtpHostKey(pinned.smtpHost) : '';

  const webhookAllowed = !pinnedWebhook || (current.webhookOrigin && current.webhookOrigin === pinnedWebhook);
  const emailApiAllowed = !pinnedEmailApi || (current.emailApiOrigin && current.emailApiOrigin === pinnedEmailApi);
  const smtpAllowed = !pinnedSmtpHost || (current.smtpHost && current.smtpHost === pinnedSmtpHost);

  return {
    secrets: {
      notifySmtpPassword: smtpAllowed ? normalizedSecrets.notifySmtpPassword : '',
      notifyEmailApiKey: emailApiAllowed ? normalizedSecrets.notifyEmailApiKey : '',
      notifyTelegramBotToken: normalizedSecrets.notifyTelegramBotToken,
      notifyWebhookBearerToken: webhookAllowed ? normalizedSecrets.notifyWebhookBearerToken : ''
    },
    withheld: {
      smtpPassword: Boolean(normalizedSecrets.notifySmtpPassword && !smtpAllowed),
      emailApiKey: Boolean(normalizedSecrets.notifyEmailApiKey && !emailApiAllowed),
      webhookBearerToken: Boolean(normalizedSecrets.notifyWebhookBearerToken && !webhookAllowed)
    }
  };
}

function normalizeMutedProviders(value) {
  const items = typeof value === 'string'
    ? value.split(/[,;\r\n\s]+/)
    : (Array.isArray(value) ? value : []);
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const id = cleanText(item).toLowerCase();
    if (!id || UNSAFE_OBJECT_KEYS.has(id) || !/^[a-z0-9._-]{1,64}$/.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_MUTED_PROVIDERS) break;
  }
  return out;
}

function normalizeWebhookHeaders(input) {
  if (!isPlainObject(input)) return {};
  const headers = {};
  let count = 0;
  for (const [rawKey, rawValue] of Object.entries(input)) {
    if (count >= MAX_WEBHOOK_HEADERS) break;
    if (typeof rawKey !== 'string' || typeof rawValue !== 'string') continue;
    if (/[\r\n\u0000-\u001f\u007f]/.test(rawKey) || /[\r\n\u0000-\u001f\u007f]/.test(rawValue)) continue;
    const key = rawKey.trim();
    const lower = key.toLowerCase();
    if (!key || UNSAFE_OBJECT_KEYS.has(lower) || !HEADER_NAME_RE.test(key)) continue;
    if (lower === 'host' || lower === 'content-type' || lower === 'content-length') continue;
    const val = rawValue.trim();
    if (!val || val.length > 1024) continue;
    headers[key] = val;
    count += 1;
  }
  return headers;
}

function normalizeFromAddress(value) {
  if (typeof value !== 'string') return '';
  if (/[\r\n]/.test(value)) return '';
  const trimmed = value.trim();
  return validateEmailAddress(trimmed) ? trimmed : '';
}

function normalizeHost(value) {
  if (typeof value !== 'string') return '';
  if (/[\r\n\u0000-\u001f\u007f\s]/.test(value.trim())) return '';
  const trimmed = value.trim();
  return trimmed.length <= 253 ? trimmed : '';
}

function normalizeEnum(value, allowed, fallback) {
  const normalized = cleanText(value).toLowerCase();
  return allowed.includes(normalized) ? normalized : fallback;
}

function normalizeNotificationConfig(input) {
  const raw = isPlainObject(input) ? input : {};
  const rawSmtp = isPlainObject(raw.smtp) ? raw.smtp : {};
  const rawEmailApi = isPlainObject(raw.emailApi) ? raw.emailApi : {};
  const rawTelegram = isPlainObject(raw.telegram) ? raw.telegram : {};
  const rawQuietHours = isPlainObject(raw.quietHours) ? raw.quietHours : {};
  const rawDigest = isPlainObject(raw.digest) ? raw.digest : {};
  const rawBudget = isPlainObject(raw.budget) ? raw.budget : {};
  const rawWebhook = isPlainObject(raw.webhook) ? raw.webhook : {};

  const emailApiProvider = normalizeEnum(
    rawEmailApi.provider,
    EMAIL_API_PROVIDERS,
    DEFAULT_NOTIFICATION_CONFIG.emailApi.provider
  );
  let emailApiUrl = '';
  if (typeof rawEmailApi.url === 'string' && rawEmailApi.url.trim()) {
    const validatedApiUrl = validateWebhookUrl(rawEmailApi.url);
    if (validatedApiUrl.ok) emailApiUrl = validatedApiUrl.url;
  }
  if (!emailApiUrl && emailApiProvider === 'resend') {
    emailApiUrl = DEFAULT_RESEND_URL;
  }

  let webhookUrl = '';
  if (typeof rawWebhook.url === 'string' && rawWebhook.url.trim()) {
    const validatedWebhook = validateWebhookUrl(rawWebhook.url);
    if (validatedWebhook.ok) webhookUrl = validatedWebhook.url;
  }

  return {
    enabled: Boolean(raw.enabled),
    timeZone: normalizeNotificationTimeZone(raw.timeZone),
    language: normalizeNotificationLanguage(raw.language),
    includeLogo: raw.includeLogo !== undefined ? Boolean(raw.includeLogo) : DEFAULT_NOTIFICATION_CONFIG.includeLogo,
    statusColors: normalizeStatusColors(raw.statusColors),
    notifyOnReset: raw.notifyOnReset !== undefined ? Boolean(raw.notifyOnReset) : true,
    notifyOnThreshold: Boolean(raw.notifyOnThreshold),
    usageThresholds: parseUsageThresholds(raw.usageThresholds, DEFAULT_USAGE_THRESHOLDS),
    notifyOnPreReset: Boolean(raw.notifyOnPreReset),
    preResetMinutes: clampInteger(raw.preResetMinutes, 5, 120, DEFAULT_PRE_RESET_MINUTES),
    preResetMinRemainingPercent: clampInteger(
      raw.preResetMinRemainingPercent,
      0,
      100,
      DEFAULT_PRE_RESET_MIN_REMAINING_PERCENT
    ),
    notifyOnBurnRate: Boolean(raw.notifyOnBurnRate),
    burnRateLeadMinutes: clampInteger(raw.burnRateLeadMinutes, 5, 720, DEFAULT_BURN_RATE_LEAD_MINUTES),
    notifyOnRunaway: Boolean(raw.notifyOnRunaway),
    desktopEnabled: raw.desktopEnabled !== undefined ? Boolean(raw.desktopEnabled) : true,
    emailEnabled: Boolean(raw.emailEnabled),
    telegramEnabled: Boolean(raw.telegramEnabled),
    webhookEnabled: Boolean(raw.webhookEnabled),
    emailTransport: normalizeEnum(
      raw.emailTransport,
      EMAIL_TRANSPORTS,
      DEFAULT_NOTIFICATION_CONFIG.emailTransport
    ),
    mutedProviders: normalizeMutedProviders(raw.mutedProviders),
    recipients: parseRecipients(raw.recipients),
    smtp: {
      host: normalizeHost(rawSmtp.host),
      port: clampInteger(rawSmtp.port, 1, 65535, DEFAULT_NOTIFICATION_CONFIG.smtp.port),
      protocol: normalizeEnum(
        rawSmtp.protocol,
        SMTP_PROTOCOLS,
        DEFAULT_NOTIFICATION_CONFIG.smtp.protocol
      ),
      username: cleanSingleLine(rawSmtp.username, 256),
      fromAddr: normalizeFromAddress(rawSmtp.fromAddr),
      fromName: cleanSingleLine(rawSmtp.fromName, 128) || DEFAULT_NOTIFICATION_CONFIG.smtp.fromName,
      deliveryMode: normalizeEnum(
        rawSmtp.deliveryMode,
        DELIVERY_MODES,
        DEFAULT_NOTIFICATION_CONFIG.smtp.deliveryMode
      )
    },
    emailApi: {
      provider: emailApiProvider,
      url: emailApiUrl,
      fromAddr: normalizeFromAddress(rawEmailApi.fromAddr),
      fromName: cleanSingleLine(rawEmailApi.fromName, 128) || DEFAULT_NOTIFICATION_CONFIG.emailApi.fromName,
      deliveryMode: normalizeEnum(
        rawEmailApi.deliveryMode,
        DELIVERY_MODES,
        DEFAULT_NOTIFICATION_CONFIG.emailApi.deliveryMode
      )
    },
    telegram: {
      chatIds: parseTelegramChatIds(rawTelegram.chatIds),
      disableNotification: Boolean(rawTelegram.disableNotification),
      commandsEnabled: Boolean(rawTelegram.commandsEnabled)
    },
    quietHours: {
      enabled: Boolean(rawQuietHours.enabled),
      start: normalizeQuietHoursTime(rawQuietHours.start, DEFAULT_QUIET_HOURS.start),
      end: normalizeQuietHoursTime(rawQuietHours.end, DEFAULT_QUIET_HOURS.end),
      mode: normalizeEnum(rawQuietHours.mode, QUIET_HOURS_MODES, DEFAULT_QUIET_HOURS.mode)
    },
    digest: {
      enabled: Boolean(rawDigest.enabled),
      frequency: normalizeEnum(rawDigest.frequency, DIGEST_FREQUENCIES, DEFAULT_DIGEST_CONFIG.frequency),
      hour: clampInteger(rawDigest.hour, 0, 23, DEFAULT_DIGEST_CONFIG.hour),
      dayOfWeek: clampInteger(rawDigest.dayOfWeek, 0, 6, DEFAULT_DIGEST_CONFIG.dayOfWeek)
    },
    budget: {
      enabled: Boolean(rawBudget.enabled),
      dailyUsd: clampUsdAmount(rawBudget.dailyUsd, DEFAULT_BUDGET_CONFIG.dailyUsd),
      monthlyUsd: clampUsdAmount(rawBudget.monthlyUsd, DEFAULT_BUDGET_CONFIG.monthlyUsd),
      warningPercent: clampInteger(rawBudget.warningPercent, 1, 100, DEFAULT_BUDGET_CONFIG.warningPercent)
    },
    webhook: {
      url: webhookUrl,
      headers: normalizeWebhookHeaders(rawWebhook.headers),
      timeoutSeconds: clampInteger(
        rawWebhook.timeoutSeconds,
        1,
        15,
        DEFAULT_NOTIFICATION_CONFIG.webhook.timeoutSeconds
      ),
      retries: clampInteger(
        rawWebhook.retries,
        0,
        5,
        DEFAULT_NOTIFICATION_CONFIG.webhook.retries
      )
    }
  };
}

function validateNotificationConfigInput(input, options = {}) {
  const urlOptions = { allowLoopback: options.allowLoopback !== false };
  const raw = isPlainObject(input) ? input : {};
  const rawSmtp = isPlainObject(raw.smtp) ? raw.smtp : {};
  const rawEmailApi = isPlainObject(raw.emailApi) ? raw.emailApi : {};
  const rawTelegram = isPlainObject(raw.telegram) ? raw.telegram : {};
  const rawWebhook = isPlainObject(raw.webhook) ? raw.webhook : {};
  const errors = [];

  const emailTransport = normalizeEnum(
    raw.emailTransport,
    EMAIL_TRANSPORTS,
    DEFAULT_NOTIFICATION_CONFIG.emailTransport
  );
  const emailApiProvider = normalizeEnum(
    rawEmailApi.provider,
    EMAIL_API_PROVIDERS,
    DEFAULT_NOTIFICATION_CONFIG.emailApi.provider
  );

  const rawWebhookUrl = typeof rawWebhook.url === 'string' ? rawWebhook.url : '';
  if (raw.webhookEnabled || rawWebhookUrl.trim()) {
    const check = validateWebhookUrl(rawWebhookUrl, urlOptions);
    if (!check.ok) {
      errors.push({ field: 'webhook.url', message: check.error });
    }
  }

  const rawEmailApiUrl = typeof rawEmailApi.url === 'string' ? rawEmailApi.url : '';
  if (rawEmailApiUrl.trim()) {
    const check = validateWebhookUrl(rawEmailApiUrl, urlOptions);
    if (!check.ok) {
      errors.push({ field: 'emailApi.url', message: check.error });
    }
  } else if (raw.emailEnabled && emailTransport === 'api' && emailApiProvider === 'custom') {
    errors.push({ field: 'emailApi.url', message: 'Email API URL is required' });
  }

  const rawSmtpHost = typeof rawSmtp.host === 'string' ? rawSmtp.host.trim() : '';
  if (rawSmtpHost) {
    if (/[\r\n\u0000-\u001f\u007f\s]/.test(rawSmtpHost) || rawSmtpHost.length > 253) {
      errors.push({ field: 'smtp.host', message: 'Invalid SMTP host' });
    } else if (isBlockedWebhookHost(rawSmtpHost, urlOptions)) {
      errors.push({ field: 'smtp.host', message: 'SMTP host is not allowed' });
    }
  }

  if (typeof rawSmtp.fromAddr === 'string' && rawSmtp.fromAddr.trim()) {
    if (/[\r\n]/.test(rawSmtp.fromAddr) || !validateEmailAddress(rawSmtp.fromAddr.trim())) {
      errors.push({ field: 'smtp.fromAddr', message: 'Invalid SMTP sender email address' });
    }
  }

  if (typeof rawEmailApi.fromAddr === 'string' && rawEmailApi.fromAddr.trim()) {
    if (/[\r\n]/.test(rawEmailApi.fromAddr) || !validateEmailAddress(rawEmailApi.fromAddr.trim())) {
      errors.push({ field: 'emailApi.fromAddr', message: 'Invalid Email API sender email address' });
    }
  }

  const invalidRecipients = [];
  if (typeof raw.recipients === 'string') {
    for (const part of raw.recipients.split(/[,;\r\n]+/)) {
      const trimmed = part.trim();
      if (trimmed && !validateEmailAddress(trimmed)) {
        invalidRecipients.push(trimmed);
      }
    }
  } else if (Array.isArray(raw.recipients)) {
    for (const entry of raw.recipients) {
      if (typeof entry !== 'string') {
        invalidRecipients.push(String(entry));
        continue;
      }
      if (/[\r\n]/.test(entry)) {
        invalidRecipients.push(entry);
        continue;
      }
      const trimmed = entry.trim();
      if (trimmed && !validateEmailAddress(trimmed)) {
        invalidRecipients.push(trimmed);
      }
    }
  }
  if (invalidRecipients.length > 0) {
    errors.push({
      field: 'recipients',
      message: `Invalid recipient email address(es): ${invalidRecipients.join(', ')}`,
      invalid: invalidRecipients
    });
  }

  const invalidChatIds = [];
  if (typeof rawTelegram.chatIds === 'string') {
    for (const part of rawTelegram.chatIds.split(/[,;\r\n]+/)) {
      const trimmed = part.trim();
      if (trimmed && !validateTelegramChatId(trimmed)) {
        invalidChatIds.push(trimmed);
      }
    }
  } else if (Array.isArray(rawTelegram.chatIds)) {
    for (const entry of rawTelegram.chatIds) {
      if (typeof entry !== 'string') {
        invalidChatIds.push(String(entry));
        continue;
      }
      if (/[\r\n]/.test(entry)) {
        invalidChatIds.push(entry);
        continue;
      }
      const trimmed = entry.trim();
      if (trimmed && !validateTelegramChatId(trimmed)) {
        invalidChatIds.push(trimmed);
      }
    }
  }
  if (invalidChatIds.length > 0) {
    errors.push({
      field: 'telegram.chatIds',
      message: `Invalid Telegram chat ID(s): ${invalidChatIds.join(', ')}`,
      invalid: invalidChatIds
    });
  }

  const invalidThresholds = [];
  if (typeof raw.usageThresholds === 'string' && raw.usageThresholds.trim()) {
    for (const part of raw.usageThresholds.split(/[,;\r\n\s]+/)) {
      const cleaned = part.replace(/%$/, '').trim();
      if (!cleaned) continue;
      if (!/^\d{1,3}$/.test(cleaned) || Number(cleaned) < 1 || Number(cleaned) > 100) {
        invalidThresholds.push(part.trim());
      }
    }
  } else if (Array.isArray(raw.usageThresholds)) {
    for (const entry of raw.usageThresholds) {
      const cleaned = typeof entry === 'number'
        ? String(entry)
        : (typeof entry === 'string' ? entry.replace(/%$/, '').trim() : '');
      if (!cleaned || !/^\d{1,3}$/.test(cleaned) || Number(cleaned) < 1 || Number(cleaned) > 100) {
        invalidThresholds.push(String(entry));
      }
    }
  }
  if (invalidThresholds.length > 0) {
    errors.push({
      field: 'usageThresholds',
      message: `Invalid usage threshold(s) (must be 1-100): ${invalidThresholds.join(', ')}`,
      invalid: invalidThresholds
    });
  } else if (raw.notifyOnThreshold && parseUsageThresholds(raw.usageThresholds, DEFAULT_USAGE_THRESHOLDS).length === 0) {
    errors.push({
      field: 'usageThresholds',
      message: 'At least one usage threshold (1-100) is required when threshold alerts are enabled'
    });
  }

  if (raw.timeZone !== undefined && raw.timeZone !== null && raw.timeZone !== '') {
    if (!validateNotificationTimeZone(raw.timeZone)) {
      errors.push({
        field: 'timeZone',
        message: `Invalid IANA time zone: ${String(raw.timeZone)}`
      });
    }
  }

  if (raw.language !== undefined && raw.language !== null && raw.language !== '') {
    if (!validateNotificationLanguage(raw.language)) {
      errors.push({
        field: 'language',
        message: `Invalid notification language: ${String(raw.language)}`
      });
    }
  }

  if (isPlainObject(raw.statusColors)) {
    for (const key of ['reset', 'warning', 'exhausted']) {
      const val = raw.statusColors[key];
      if (val !== undefined && val !== null && val !== '' && !validateStatusColorKey(val)) {
        errors.push({
          field: `statusColors.${key}`,
          message: `Invalid status color for ${key}: ${String(val)}`
        });
      }
    }
  }

  if (isPlainObject(raw.quietHours)) {
    const qh = raw.quietHours;
    if (qh.start !== undefined && qh.start !== null && qh.start !== '' && !validateQuietHoursTime(qh.start)) {
      errors.push({
        field: 'quietHours.start',
        message: 'Quiet hours start must be in HH:MM format (00:00-23:59)'
      });
    }
    if (qh.end !== undefined && qh.end !== null && qh.end !== '' && !validateQuietHoursTime(qh.end)) {
      errors.push({
        field: 'quietHours.end',
        message: 'Quiet hours end must be in HH:MM format (00:00-23:59)'
      });
    }
    if (qh.mode !== undefined && qh.mode !== null && qh.mode !== '') {
      const modeVal = cleanText(qh.mode).toLowerCase();
      if (!QUIET_HOURS_MODES.includes(modeVal)) {
        errors.push({
          field: 'quietHours.mode',
          message: `Invalid quiet hours mode: ${String(qh.mode)}`
        });
      }
    }
  }

  if (isPlainObject(raw.digest)) {
    const dg = raw.digest;
    if (dg.frequency !== undefined && dg.frequency !== null && dg.frequency !== '') {
      const freqVal = cleanText(dg.frequency).toLowerCase();
      if (!DIGEST_FREQUENCIES.includes(freqVal)) {
        errors.push({
          field: 'digest.frequency',
          message: `Invalid digest frequency: ${String(dg.frequency)}`
        });
      }
    }
    if (dg.hour !== undefined && dg.hour !== null && dg.hour !== '' && !isStrictIntegerInRange(dg.hour, 0, 23)) {
      errors.push({
        field: 'digest.hour',
        message: 'Digest hour must be an integer between 0 and 23'
      });
    }
    if (dg.dayOfWeek !== undefined && dg.dayOfWeek !== null && dg.dayOfWeek !== '' && !isStrictIntegerInRange(dg.dayOfWeek, 0, 6)) {
      errors.push({
        field: 'digest.dayOfWeek',
        message: 'Digest dayOfWeek must be an integer between 0 (Sun) and 6 (Sat)'
      });
    }
  }

  if (isPlainObject(raw.budget)) {
    const bg = raw.budget;
    if (bg.dailyUsd !== undefined && bg.dailyUsd !== null && bg.dailyUsd !== '' && !isStrictFiniteNumberInRange(bg.dailyUsd, 0, MAX_BUDGET_USD)) {
      errors.push({
        field: 'budget.dailyUsd',
        message: 'Daily budget must be a finite number between 0 and 1000000'
      });
    }
    if (bg.monthlyUsd !== undefined && bg.monthlyUsd !== null && bg.monthlyUsd !== '' && !isStrictFiniteNumberInRange(bg.monthlyUsd, 0, MAX_BUDGET_USD)) {
      errors.push({
        field: 'budget.monthlyUsd',
        message: 'Monthly budget must be a finite number between 0 and 1000000'
      });
    }
    if (bg.warningPercent !== undefined && bg.warningPercent !== null && bg.warningPercent !== '' && !isStrictIntegerInRange(bg.warningPercent, 1, 100)) {
      errors.push({
        field: 'budget.warningPercent',
        message: 'Budget warning percent must be an integer between 1 and 100'
      });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    config: normalizeNotificationConfig(raw)
  };
}

function redactNotificationConfig(config, secrets = {}) {
  const normalized = normalizeNotificationConfig(config);
  return {
    ...normalized,
    secretsConfigured: {
      smtpPassword: Boolean(secrets?.notifySmtpPassword || secrets?.smtpPassword),
      emailApiKey: Boolean(secrets?.notifyEmailApiKey || secrets?.emailApiKey),
      telegramBotToken: Boolean(secrets?.notifyTelegramBotToken || secrets?.telegramBotToken),
      webhookBearerToken: Boolean(secrets?.notifyWebhookBearerToken || secrets?.webhookBearerToken)
    }
  };
}

function emptyNotificationDocument() {
  return {
    version: 1,
    updatedAt: '',
    config: normalizeNotificationConfig({})
  };
}

function resolveTimestampIso(now) {
  if (typeof now === 'function') return resolveTimestampIso(now());
  if (now instanceof Date) {
    return Number.isNaN(now.getTime()) ? new Date().toISOString() : now.toISOString();
  }
  if (typeof now === 'number' && Number.isFinite(now)) {
    return new Date(now).toISOString();
  }
  if (typeof now === 'string' && cleanText(now)) {
    const parsed = Date.parse(now);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function notificationDocument(config, { previousUpdatedAt, now, updatedAt: explicitUpdatedAt } = {}) {
  const explicit = cleanText(explicitUpdatedAt);
  const previous = cleanText(previousUpdatedAt);
  let updatedAt = explicit || resolveTimestampIso(now);
  if (!explicit && previous && updatedAt <= previous) {
    const bumped = Date.parse(previous) + 1;
    if (Number.isFinite(bumped)) updatedAt = new Date(bumped).toISOString();
  }
  return {
    version: 1,
    updatedAt,
    config: normalizeNotificationConfig(config)
  };
}

function isStaleNotificationWrite(currentDoc, baseUpdatedAt) {
  const storedAt = cleanText(currentDoc?.updatedAt);
  if (!storedAt) return false;
  return cleanText(baseUpdatedAt) !== storedAt;
}

function parseEnvBoolean(value) {
  if (value === undefined || value === null) return undefined;
  const raw = String(value).trim().toLowerCase();
  if (!raw) return undefined;
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true;
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false;
  return undefined;
}

function notificationConfigFromEnv(env = {}) {
  const source = isPlainObject(env) ? env : {};
  const enabled = parseEnvBoolean(source.TOKEN_MONITOR_NOTIFY_ENABLED);
  const notifyOnReset = parseEnvBoolean(source.TOKEN_MONITOR_NOTIFY_ON_RESET);
  const notifyOnThreshold = parseEnvBoolean(source.TOKEN_MONITOR_NOTIFY_ON_THRESHOLD);
  const notifyOnPreReset = parseEnvBoolean(source.TOKEN_MONITOR_NOTIFY_ON_PRE_RESET);
  const notifyOnBurnRate = parseEnvBoolean(source.TOKEN_MONITOR_NOTIFY_ON_BURN_RATE);
  const notifyOnRunaway = parseEnvBoolean(source.TOKEN_MONITOR_NOTIFY_ON_RUNAWAY);
  const desktopEnabled = parseEnvBoolean(source.TOKEN_MONITOR_NOTIFY_DESKTOP);
  const emailEnabled = parseEnvBoolean(source.TOKEN_MONITOR_NOTIFY_EMAIL);
  const telegramEnabled = parseEnvBoolean(source.TOKEN_MONITOR_NOTIFY_TELEGRAM);
  const webhookEnabled = parseEnvBoolean(source.TOKEN_MONITOR_NOTIFY_WEBHOOK);
  const telegramSilent = parseEnvBoolean(source.TOKEN_MONITOR_TELEGRAM_SILENT);
  const telegramCommands = parseEnvBoolean(source.TOKEN_MONITOR_TELEGRAM_COMMANDS);
  const quietHoursEnabled = parseEnvBoolean(source.TOKEN_MONITOR_NOTIFY_QUIET_HOURS);
  const digestEnabled = parseEnvBoolean(source.TOKEN_MONITOR_NOTIFY_DIGEST);
  const budgetEnabled = parseEnvBoolean(source.TOKEN_MONITOR_NOTIFY_BUDGET);
  const includeLogo = parseEnvBoolean(source.TOKEN_MONITOR_NOTIFY_INCLUDE_LOGO);

  const envStatusColors = {
    ...(source.TOKEN_MONITOR_NOTIFY_COLOR_RESET !== undefined ? { reset: source.TOKEN_MONITOR_NOTIFY_COLOR_RESET } : {}),
    ...(source.TOKEN_MONITOR_NOTIFY_COLOR_WARNING !== undefined ? { warning: source.TOKEN_MONITOR_NOTIFY_COLOR_WARNING } : {}),
    ...(source.TOKEN_MONITOR_NOTIFY_COLOR_EXHAUSTED !== undefined ? { exhausted: source.TOKEN_MONITOR_NOTIFY_COLOR_EXHAUSTED } : {})
  };

  const config = normalizeNotificationConfig({
    ...(enabled !== undefined ? { enabled } : {}),
    ...(source.TOKEN_MONITOR_NOTIFY_TIMEZONE !== undefined ? { timeZone: source.TOKEN_MONITOR_NOTIFY_TIMEZONE } : {}),
    ...(source.TOKEN_MONITOR_NOTIFY_LANGUAGE !== undefined ? { language: source.TOKEN_MONITOR_NOTIFY_LANGUAGE } : {}),
    ...(includeLogo !== undefined ? { includeLogo } : {}),
    ...(Object.keys(envStatusColors).length > 0 ? { statusColors: envStatusColors } : {}),
    ...(notifyOnReset !== undefined ? { notifyOnReset } : {}),
    ...(notifyOnThreshold !== undefined ? { notifyOnThreshold } : {}),
    ...(source.TOKEN_MONITOR_NOTIFY_THRESHOLDS !== undefined ? { usageThresholds: source.TOKEN_MONITOR_NOTIFY_THRESHOLDS } : {}),
    ...(notifyOnPreReset !== undefined ? { notifyOnPreReset } : {}),
    ...(source.TOKEN_MONITOR_NOTIFY_PRE_RESET_MINUTES !== undefined ? { preResetMinutes: source.TOKEN_MONITOR_NOTIFY_PRE_RESET_MINUTES } : {}),
    ...(source.TOKEN_MONITOR_NOTIFY_PRE_RESET_MIN_REMAINING !== undefined ? { preResetMinRemainingPercent: source.TOKEN_MONITOR_NOTIFY_PRE_RESET_MIN_REMAINING } : {}),
    ...(notifyOnBurnRate !== undefined ? { notifyOnBurnRate } : {}),
    ...(source.TOKEN_MONITOR_NOTIFY_BURN_RATE_LEAD_MINUTES !== undefined ? { burnRateLeadMinutes: source.TOKEN_MONITOR_NOTIFY_BURN_RATE_LEAD_MINUTES } : {}),
    ...(notifyOnRunaway !== undefined ? { notifyOnRunaway } : {}),
    ...(desktopEnabled !== undefined ? { desktopEnabled } : {}),
    ...(emailEnabled !== undefined ? { emailEnabled } : {}),
    ...(telegramEnabled !== undefined ? { telegramEnabled } : {}),
    ...(webhookEnabled !== undefined ? { webhookEnabled } : {}),
    emailTransport: source.TOKEN_MONITOR_NOTIFY_EMAIL_TRANSPORT,
    mutedProviders: source.TOKEN_MONITOR_NOTIFY_MUTED_PROVIDERS,
    recipients: source.TOKEN_MONITOR_NOTIFY_RECIPIENTS,
    smtp: {
      host: source.TOKEN_MONITOR_SMTP_HOST,
      port: source.TOKEN_MONITOR_SMTP_PORT,
      protocol: source.TOKEN_MONITOR_SMTP_PROTOCOL,
      username: source.TOKEN_MONITOR_SMTP_USERNAME,
      fromAddr: source.TOKEN_MONITOR_SMTP_FROM_ADDR,
      fromName: source.TOKEN_MONITOR_SMTP_FROM_NAME,
      deliveryMode: source.TOKEN_MONITOR_SMTP_DELIVERY_MODE
    },
    emailApi: {
      provider: source.TOKEN_MONITOR_EMAIL_API_PROVIDER,
      url: source.TOKEN_MONITOR_EMAIL_API_URL,
      fromAddr: source.TOKEN_MONITOR_EMAIL_API_FROM_ADDR,
      fromName: source.TOKEN_MONITOR_EMAIL_API_FROM_NAME,
      deliveryMode: source.TOKEN_MONITOR_EMAIL_API_DELIVERY_MODE
    },
    telegram: {
      chatIds: source.TOKEN_MONITOR_TELEGRAM_CHAT_IDS,
      ...(telegramSilent !== undefined ? { disableNotification: telegramSilent } : {}),
      ...(telegramCommands !== undefined ? { commandsEnabled: telegramCommands } : {})
    },
    quietHours: {
      ...(quietHoursEnabled !== undefined ? { enabled: quietHoursEnabled } : {}),
      ...(source.TOKEN_MONITOR_NOTIFY_QUIET_START !== undefined ? { start: source.TOKEN_MONITOR_NOTIFY_QUIET_START } : {}),
      ...(source.TOKEN_MONITOR_NOTIFY_QUIET_END !== undefined ? { end: source.TOKEN_MONITOR_NOTIFY_QUIET_END } : {}),
      ...(source.TOKEN_MONITOR_NOTIFY_QUIET_MODE !== undefined ? { mode: source.TOKEN_MONITOR_NOTIFY_QUIET_MODE } : {})
    },
    digest: {
      ...(digestEnabled !== undefined ? { enabled: digestEnabled } : {}),
      ...(source.TOKEN_MONITOR_NOTIFY_DIGEST_FREQUENCY !== undefined ? { frequency: source.TOKEN_MONITOR_NOTIFY_DIGEST_FREQUENCY } : {}),
      ...(source.TOKEN_MONITOR_NOTIFY_DIGEST_HOUR !== undefined ? { hour: source.TOKEN_MONITOR_NOTIFY_DIGEST_HOUR } : {}),
      ...(source.TOKEN_MONITOR_NOTIFY_DIGEST_DAY !== undefined ? { dayOfWeek: source.TOKEN_MONITOR_NOTIFY_DIGEST_DAY } : {})
    },
    budget: {
      ...(budgetEnabled !== undefined ? { enabled: budgetEnabled } : {}),
      ...(source.TOKEN_MONITOR_NOTIFY_BUDGET_DAILY_USD !== undefined ? { dailyUsd: source.TOKEN_MONITOR_NOTIFY_BUDGET_DAILY_USD } : {}),
      ...(source.TOKEN_MONITOR_NOTIFY_BUDGET_MONTHLY_USD !== undefined ? { monthlyUsd: source.TOKEN_MONITOR_NOTIFY_BUDGET_MONTHLY_USD } : {}),
      ...(source.TOKEN_MONITOR_NOTIFY_BUDGET_WARNING_PERCENT !== undefined ? { warningPercent: source.TOKEN_MONITOR_NOTIFY_BUDGET_WARNING_PERCENT } : {})
    },
    webhook: {
      url: source.TOKEN_MONITOR_WEBHOOK_URL,
      timeoutSeconds: source.TOKEN_MONITOR_WEBHOOK_TIMEOUT_SECONDS,
      retries: source.TOKEN_MONITOR_WEBHOOK_RETRIES
    }
  });

  const secrets = {
    notifySmtpPassword: typeof source.TOKEN_MONITOR_SMTP_PASSWORD === 'string'
      ? source.TOKEN_MONITOR_SMTP_PASSWORD
      : '',
    notifyEmailApiKey: typeof source.TOKEN_MONITOR_EMAIL_API_KEY === 'string'
      ? source.TOKEN_MONITOR_EMAIL_API_KEY.trim()
      : '',
    notifyTelegramBotToken: typeof source.TOKEN_MONITOR_TELEGRAM_BOT_TOKEN === 'string'
      ? source.TOKEN_MONITOR_TELEGRAM_BOT_TOKEN.trim()
      : '',
    notifyWebhookBearerToken: typeof source.TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN === 'string'
      ? source.TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN.trim()
      : ''
  };

  return { config, secrets };
}

module.exports = {
  DEFAULT_BUDGET_CONFIG,
  DEFAULT_BURN_RATE_LEAD_MINUTES,
  DEFAULT_DIGEST_CONFIG,
  DEFAULT_NOTIFICATION_CONFIG,
  DEFAULT_PRE_RESET_MIN_REMAINING_PERCENT,
  DEFAULT_PRE_RESET_MINUTES,
  DEFAULT_QUIET_HOURS,
  DEFAULT_STATUS_COLORS,
  DEFAULT_USAGE_THRESHOLDS,
  DIGEST_FREQUENCIES,
  NOTIFICATION_CREDENTIAL_PATHS,
  NOTIFICATION_LANGUAGES,
  QUIET_HOURS_MODES,
  STATUS_COLOR_KEYS,
  bindOperatorNotificationSecrets,
  detectorOptionsFromConfig,
  emptyNotificationDocument,
  hasActiveAlertTriggers,
  isBlockedWebhookHost,
  isStaleNotificationWrite,
  normalizeNotificationConfig,
  normalizeNotificationLanguage,
  normalizeNotificationSecrets,
  normalizeSmtpHostKey,
  normalizeStatusColors,
  notificationConfigFromEnv,
  notificationDocument,
  notificationSecretBindingsFromConfig,
  notificationUrlOrigin,
  parseRecipients,
  parseTelegramChatIds,
  parseUsageThresholds,
  redactNotificationConfig,
  validateEmailAddress,
  validateNotificationConfigInput,
  validateNotificationLanguage,
  validateNotificationTimeZone,
  validateQuietHoursTime,
  validateStatusColorKey,
  validateTelegramBotToken,
  validateTelegramChatId,
  validateWebhookUrl
};
