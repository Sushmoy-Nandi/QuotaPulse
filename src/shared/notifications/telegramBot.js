'use strict';

// Worker-safe interactive Telegram Bot command handler & webhook registrar.
// Zero Node built-ins; enforces strict chat-ID allowlisting against
// config.telegram.chatIds and redacts bot tokens from all errors/diagnostics.

const { LIMIT_PROVIDER_LABELS } = require('../limits/providers');
const { buildClockStrategy } = require('../clockOptimizer');
const {
  buildDigestReport,
  buildRotationPlan,
  findBestAccountPerProvider
} = require('./advisors');
const {
  normalizeNotificationConfig,
  validateTelegramBotToken,
  validateWebhookUrl
} = require('./config');
const {
  getNotificationMessages,
  interpolateMessage,
  resolveNotificationLanguage
} = require('./messages');
const {
  formatCompactTokens,
  formatDurationMinutes,
  formatHumanTimestamp,
  formatUsdAmount
} = require('./payload');
const {
  DEFAULT_TELEGRAM_API_BASE,
  DEFAULT_TIMEOUT_MS,
  redactTelegramSecret
} = require('./telegram');
const {
  PROVIDER_ASSET_ALIASES,
  escapeHtml,
  renderUsageBar
} = require('./visuals');

const TELEGRAM_BOT_COMMANDS = Object.freeze([
  Object.freeze({ command: 'status', description: 'Live AI quota status across providers' }),
  Object.freeze({ command: 'today', description: "Today's token usage and spend" }),
  Object.freeze({ command: 'next', description: 'Upcoming quota reset countdowns' }),
  Object.freeze({ command: 'plan', description: 'Zero-downtime account rotation shift map' }),
  Object.freeze({ command: 'clock', description: 'Optimal 5-hour rolling window prime schedule' }),
  Object.freeze({ command: 'mute', description: 'Temporarily mute a provider (e.g. /mute claude 2h)' }),
  Object.freeze({ command: 'unmute', description: 'Unmute a provider or all providers' }),
  Object.freeze({ command: 'help', description: 'Show available QuotaPulse commands' })
]);

const MIN_MUTE_MS = 5 * 60 * 1000;
const MAX_MUTE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MUTE_DURATION_MS = 2 * 60 * 60 * 1000;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const PROVIDER_TOKEN_RE = /^[a-z0-9._-]{1,64}$/;
const SECRET_TOKEN_RE = /^[A-Za-z0-9_-]{1,256}$/;
const COMMAND_RE = /^\/([a-zA-Z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/;

const BOT_BUTTON_LABELS = Object.freeze({
  en: Object.freeze({
    status: '📊 Status',
    today: '🪙 Today',
    next: '⏳ Next Resets',
    plan: '🗓 Shift Plan',
    clock: '⏰ Clock',
    refresh: '🔄 Refresh',
    mute2h: '🔇 Mute 2h',
    unmuteAll: '🔔 Unmute All',
    bestPrefix: '⭐ Best',
    left: 'left'
  }),
  bn: Object.freeze({
    status: '📊 স্ট্যাটাস',
    today: '🪙 আজকের খরচ',
    next: '⏳ পরবর্তী রিসেট',
    plan: '🗓 শিফট ম্যাপ',
    clock: '⏰ ক্লক',
    refresh: '🔄 রিফ্রেশ',
    mute2h: '🔇 ২ ঘণ্টা মিউট',
    unmuteAll: '🔔 সব আনমিউট',
    bestPrefix: '⭐ সেরা',
    left: 'বাকি'
  }),
  'zh-TW': Object.freeze({
    status: '📊 額度狀態',
    today: '🪙 今日用量',
    next: '⏳ 重置倒數',
    plan: '🗓 輪換排程',
    clock: '⏰ 時鐘優化',
    refresh: '🔄 重新整理',
    mute2h: '🔇 靜音 2h',
    unmuteAll: '🔔 取消全部靜音',
    bestPrefix: '⭐ 推薦',
    left: '剩餘'
  }),
  'zh-CN': Object.freeze({
    status: '📊 额度状态',
    today: '🪙 今日用量',
    next: '⏳ 重置倒计时',
    plan: '🗓 轮换排程',
    clock: '⏰ 时钟优化',
    refresh: '🔄 刷新',
    mute2h: '🔇 静音 2h',
    unmuteAll: '🔔 取消全部静音',
    bestPrefix: '⭐ 推荐',
    left: '剩余'
  }),
  ja: Object.freeze({
    status: '📊 ステータス',
    today: '🪙 本日の利用',
    next: '⏳ 次回リセット',
    plan: '🗓 シフト表',
    clock: '⏰ クロック',
    refresh: '🔄 更新',
    mute2h: '🔇 2時間ミュート',
    unmuteAll: '🔔 ミュート解除',
    bestPrefix: '⭐ おすすめ',
    left: '残り'
  }),
  ko: Object.freeze({
    status: '📊 상태',
    today: '🪙 오늘 사용량',
    next: '⏳ 다음 초기화',
    plan: '🗓 시프트 맵',
    clock: '⏰ 클럭',
    refresh: '🔄 새로고침',
    mute2h: '🔇 2시간 음소거',
    unmuteAll: '🔔 모두 해제',
    bestPrefix: '⭐ 추천',
    left: '남음'
  })
});

function buttonLabelsFor(locale) {
  const resolved = resolveNotificationLanguage(locale);
  return BOT_BUTTON_LABELS[resolved] || BOT_BUTTON_LABELS.en;
}

function clampButtonText(text, maxLen = 48) {
  const s = cleanText(text);
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function buildAlertInlineKeyboard(event, { locale = 'en' } = {}) {
  const labels = buttonLabelsFor(locale);
  const rows = [];
  const bestAlt = isPlainObject(event?.bestAlternate) ? event.bestAlternate : null;
  if (bestAlt && cleanText(bestAlt.accountDisplay)) {
    const remStr = Number.isFinite(Number(bestAlt.remainingPercent))
      ? ` (${formatPercent(Number(bestAlt.remainingPercent))} ${labels.left})`
      : '';
    rows.push([
      {
        text: clampButtonText(`${labels.bestPrefix}: ${cleanText(bestAlt.accountDisplay)}${remStr}`, 56),
        callback_data: 'cmd:status'
      }
    ]);
  }

  const providerId = resolveProviderId(event?.provider);
  const actionRow = [
    { text: labels.status, callback_data: 'cmd:status' },
    { text: labels.next, callback_data: 'cmd:next' }
  ];
  if (providerId && providerId !== 'quotapulse') {
    actionRow.push({
      text: labels.mute2h,
      callback_data: `mute:${providerId}:2h`.slice(0, 64)
    });
  } else {
    actionRow.push({ text: labels.today, callback_data: 'cmd:today' });
  }
  rows.push(actionRow);
  return { inline_keyboard: rows };
}

function buildReplyInlineKeyboard(command, locale = 'en', { hasMutes = false } = {}) {
  const labels = buttonLabelsFor(locale);
  const refreshCmd = (command === 'today' || command === 'next' || command === 'status' || command === 'plan' || command === 'clock')
    ? command
    : 'status';
  const rows = [
    [
      { text: labels.refresh, callback_data: `cmd:${refreshCmd}` },
      { text: labels.status, callback_data: 'cmd:status' },
      { text: labels.clock, callback_data: 'cmd:clock' }
    ],
    [
      { text: labels.today, callback_data: 'cmd:today' },
      { text: labels.next, callback_data: 'cmd:next' },
      { text: labels.plan, callback_data: 'cmd:plan' }
    ]
  ];
  if (hasMutes) {
    rows.push([{ text: labels.unmuteAll, callback_data: 'unmute:all' }]);
  }
  return { inline_keyboard: rows };
}

function commandTextFromCallbackData(rawData) {
  const data = cleanText(rawData);
  if (!data || data.length > 64) return '';
  if (data === 'cmd:status') return '/status';
  if (data === 'cmd:today') return '/today';
  if (data === 'cmd:next') return '/next';
  if (data === 'cmd:plan') return '/plan';
  if (data === 'cmd:clock') return '/clock';
  if (data === 'cmd:help') return '/help';
  if (data === 'unmute:all') return '/unmute all';
  const muteMatch = /^mute:([a-z0-9._-]{1,40})(?::(\d{1,3}[mhd]))?$/i.exec(data);
  if (muteMatch) {
    return `/mute ${muteMatch[1]} ${muteMatch[2] || '2h'}`;
  }
  const unmuteMatch = /^unmute:([a-z0-9._-]{1,40})$/i.exec(data);
  if (unmuteMatch) {
    return `/unmute ${unmuteMatch[1]}`;
  }
  return '';
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value === null || value === undefined ? '' : value).trim();
}

const NUMERIC_CHAT_ID_RE = /^-?[1-9]\d{3,19}$/;
const POSITIVE_USER_ID_RE = /^[1-9]\d{3,19}$/;

function extractAuthorizedNumericChatIds(allowedChatIds) {
  const out = new Set();
  if (!Array.isArray(allowedChatIds)) return out;
  for (const allowed of allowedChatIds) {
    if (typeof allowed !== 'string') continue;
    const trimmed = allowed.trim();
    if (NUMERIC_CHAT_ID_RE.test(trimmed)) out.add(trimmed);
  }
  return out;
}

function extractAuthorizedOperatorUserIds(allowedChatIds) {
  const out = new Set();
  if (!Array.isArray(allowedChatIds)) return out;
  for (const allowed of allowedChatIds) {
    if (typeof allowed !== 'string') continue;
    const trimmed = allowed.trim();
    // Telegram user IDs are always positive integers; groups/channels are negative
    // and @username handles are mutable, so only positive numeric IDs authorize
    // interactive control-plane actors.
    if (POSITIVE_USER_ID_RE.test(trimmed)) out.add(trimmed);
  }
  return out;
}

function isAuthorizedChat(chat, allowedChatIds) {
  if (!isPlainObject(chat) || !Array.isArray(allowedChatIds) || allowedChatIds.length === 0) {
    return false;
  }
  const rawId = chat.id !== undefined && chat.id !== null ? String(chat.id).trim() : '';
  if (!rawId || !NUMERIC_CHAT_ID_RE.test(rawId)) return false;
  return extractAuthorizedNumericChatIds(allowedChatIds).has(rawId);
}

function isAuthorizedActor(actor, chat, allowedChatIds) {
  if (!isPlainObject(actor) || !isPlainObject(chat)) return false;
  if (actor.is_bot === true) return false;
  const actorId = actor.id !== undefined && actor.id !== null ? String(actor.id).trim() : '';
  if (!actorId || !POSITIVE_USER_ID_RE.test(actorId)) return false;
  const chatId = chat.id !== undefined && chat.id !== null ? String(chat.id).trim() : '';
  if (!chatId || !NUMERIC_CHAT_ID_RE.test(chatId)) return false;

  const allowedChats = extractAuthorizedNumericChatIds(allowedChatIds);
  const allowedOperators = extractAuthorizedOperatorUserIds(allowedChatIds);
  if (!allowedChats.has(chatId) || !allowedOperators.has(actorId)) {
    return false;
  }
  const chatType = typeof chat.type === 'string' ? chat.type.trim().toLowerCase() : '';
  // In private 1:1 chats (or positive numeric chat IDs), the chat ID must equal the acting user ID.
  if (chatType === 'private' || POSITIVE_USER_ID_RE.test(chatId)) {
    return chatId === actorId;
  }
  return true;
}

function sanitizeMuteMap(rawMap, nowMs) {
  const out = {};
  if (!isPlainObject(rawMap)) return out;
  for (const [rawKey, rawUntil] of Object.entries(rawMap)) {
    const key = cleanText(rawKey).toLowerCase();
    if (!key || UNSAFE_KEYS.has(key) || !PROVIDER_TOKEN_RE.test(key)) continue;
    const untilMs = Number(rawUntil);
    if (Number.isFinite(untilMs) && untilMs > nowMs) {
      out[key] = Math.round(untilMs);
    }
  }
  return out;
}

function resolveProviderId(rawArg) {
  const normalized = cleanText(rawArg).toLowerCase();
  if (!normalized || UNSAFE_KEYS.has(normalized) || !PROVIDER_TOKEN_RE.test(normalized)) {
    return '';
  }
  if (Object.hasOwn(PROVIDER_ASSET_ALIASES, normalized)) {
    const mapped = PROVIDER_ASSET_ALIASES[normalized];
    if (mapped && mapped !== 'quotapulse') return mapped;
  }
  return normalized;
}

function providerLabelFor(providerId) {
  const id = cleanText(providerId).toLowerCase();
  return LIMIT_PROVIDER_LABELS[id] || (id ? id.charAt(0).toUpperCase() + id.slice(1) : 'Unknown');
}

function parseMuteDuration(rawToken) {
  const token = cleanText(rawToken).toLowerCase();
  if (!token) {
    return { ok: true, durationMs: DEFAULT_MUTE_DURATION_MS, label: '2h' };
  }
  const match = /^(\d{1,4})(m|h|d)$/.exec(token);
  if (!match) return { ok: false, durationMs: 0, label: '' };
  const amount = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, durationMs: 0, label: '' };
  const unitMs = unit === 'm' ? 60_000 : (unit === 'h' ? 3_600_000 : 86_400_000);
  const rawMs = amount * unitMs;
  const clampedMs = Math.max(MIN_MUTE_MS, Math.min(MAX_MUTE_MS, rawMs));
  const label = formatDurationMinutes(clampedMs / 60_000);
  return { ok: true, durationMs: clampedMs, label };
}

function formatPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a';
  return Number.isInteger(value) ? `${value}%` : `${Number(value.toFixed(1))}%`;
}

function accountDisplayOf(row) {
  return cleanText(row?.accountEmail || row?.email)
    || cleanText(row?.accountName)
    || cleanText(row?.accountLabel)
    || cleanText(row?.accountKey);
}

function extractPercent(win) {
  const explicit = Number(win?.usedPercent);
  if (win?.usedPercent !== null && win?.usedPercent !== undefined && win?.usedPercent !== '' && Number.isFinite(explicit)) {
    return Math.max(0, Math.min(100, Math.round(explicit * 100) / 100));
  }
  const used = Number(win?.used);
  const limit = Number(win?.limit);
  if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
    return Math.max(0, Math.min(100, Math.round(((used / limit) * 100) * 100) / 100));
  }
  return null;
}

function formatStatusReply(limits, config, muteMap, msg, nowMs) {
  const providers = Array.isArray(limits?.providers)
    ? limits.providers.filter((row) => isPlainObject(row) && cleanText(row.status).toLowerCase() === 'ok')
    : [];
  const mutedConfigSet = new Set(config.mutedProviders || []);
  const bestByProvider = findBestAccountPerProvider(limits);

  if (providers.length === 0) {
    return {
      html: `📊 <b>${escapeHtml(msg.botStatusTitle)}</b>\n<i>${escapeHtml(msg.botStatusEmpty)}</i>`,
      text: `${msg.botStatusTitle}\n${msg.botStatusEmpty}`
    };
  }

  const htmlLines = [`📊 <b>${escapeHtml(msg.botStatusTitle)}</b>`, '━━━━━━━━━━━━━━━━━━'];
  const textLines = [msg.botStatusTitle, '━━━━━━━━━━━━━━━━━━'];

  for (const row of providers.slice(0, 15)) {
    const provider = cleanText(row.provider).toLowerCase();
    const label = providerLabelFor(provider);
    const acct = accountDisplayOf(row);
    const isMuted = mutedConfigSet.has(provider) || (muteMap[provider] && muteMap[provider] > nowMs);
    const isBest = Boolean(
      bestByProvider[provider]
      && (
        (row.accountKey && bestByProvider[provider].accountKey === cleanText(row.accountKey))
        || (acct && bestByProvider[provider].accountDisplay === acct)
      )
    );

    const windows = (Array.isArray(row.windows) ? row.windows : [])
      .filter((w) => isPlainObject(w) && cleanText(w.boundaryKind).toLowerCase() !== 'expiry' && cleanText(w.metric).toLowerCase() !== 'credits');
    if (windows.length === 0) continue;

    let primary = windows[0];
    let primaryUsed = extractPercent(primary) ?? 0;
    for (const w of windows) {
      const u = extractPercent(w);
      if (u !== null && u > primaryUsed) {
        primary = w;
        primaryUsed = u;
      }
    }

    const rem = Math.max(0, Math.round((100 - primaryUsed) * 100) / 100);
    const dot = primaryUsed >= 100 ? '🔴' : (primaryUsed >= 80 ? '🟡' : '🟢');
    const bar = renderUsageBar(primaryUsed, 8);
    const winLabel = cleanText(primary.label) || cleanText(primary.kind) || 'Quota';
    const resetText = primary.resetsAt ? formatHumanTimestamp(primary.resetsAt, config.timeZone) : '';
    const badges = [];
    if (isBest) badges.push(`⭐ ${msg.botBestAccountTag}`);
    if (isMuted) badges.push(`🔇 ${msg.botMutedTag}`);
    const badgeSuffix = badges.length > 0 ? ` [${badges.join(' · ')}]` : '';

    const headerPlain = `${dot} ${label}${acct ? ` (${acct})` : ''} — ${winLabel}${badgeSuffix}`;
    const headerHtml = `${dot} <b>${escapeHtml(label)}</b>${acct ? ` (${escapeHtml(acct)})` : ''} — ${escapeHtml(winLabel)}${badgeSuffix ? ` <i>${escapeHtml(badgeSuffix.trim())}</i>` : ''}`;
    const detailPlain = `${bar} · ${formatPercent(rem)} ${msg.wordLeft}${resetText ? ` · 🕒 ${resetText}` : ''}`;
    const detailHtml = `<code>${escapeHtml(bar)}</code> · ${escapeHtml(formatPercent(rem))} ${escapeHtml(msg.wordLeft)}${resetText ? ` · 🕒 ${escapeHtml(resetText)}` : ''}`;

    htmlLines.push(headerHtml, detailHtml);
    textLines.push(headerPlain, detailPlain);
  }

  if (htmlLines.length <= 2) {
    return {
      html: `📊 <b>${escapeHtml(msg.botStatusTitle)}</b>\n<i>${escapeHtml(msg.botStatusEmpty)}</i>`,
      text: `${msg.botStatusTitle}\n${msg.botStatusEmpty}`
    };
  }

  return {
    html: htmlLines.join('\n'),
    text: textLines.join('\n')
  };
}

function formatTodayReply(stats, limits, config, msg, nowMs) {
  const report = buildDigestReport(stats, limits, {
    frequency: 'daily',
    nowMs,
    timeZone: config.timeZone
  });
  const hasToday = report.today.totalTokens > 0 || report.today.costUsd > 0;
  const hasMonth = report.month.totalTokens > 0 || report.month.costUsd > 0;

  if (!hasToday && !hasMonth) {
    return {
      html: `🪙 <b>${escapeHtml(msg.botTodayTitle)}</b>\n<i>${escapeHtml(msg.botTodayEmpty)}</i>`,
      text: `${msg.botTodayTitle}\n${msg.botTodayEmpty}`
    };
  }

  const htmlLines = [
    `🪙 <b>${escapeHtml(msg.botTodayTitle)}</b>`,
    '━━━━━━━━━━━━━━━━━━',
    `📅 <b>${escapeHtml(msg.labelTodayUsage)}:</b> ${escapeHtml(formatCompactTokens(report.today.totalTokens))} · ${escapeHtml(formatUsdAmount(report.today.costUsd))}`,
    `📆 <b>${escapeHtml(msg.labelMonthUsage)}:</b> ${escapeHtml(formatCompactTokens(report.month.totalTokens))} · ${escapeHtml(formatUsdAmount(report.month.costUsd))}`
  ];
  const textLines = [
    msg.botTodayTitle,
    '━━━━━━━━━━━━━━━━━━',
    `${msg.labelTodayUsage}: ${formatCompactTokens(report.today.totalTokens)} · ${formatUsdAmount(report.today.costUsd)}`,
    `${msg.labelMonthUsage}: ${formatCompactTokens(report.month.totalTokens)} · ${formatUsdAmount(report.month.costUsd)}`
  ];

  if (report.topTools.length > 0) {
    const toolsText = report.topTools
      .map((t) => `${t.label} (${formatCompactTokens(t.tokens)}, ${formatUsdAmount(t.costUsd)})`)
      .join(', ');
    htmlLines.push(`🧩 <b>${escapeHtml(msg.labelTopTools)}:</b> ${escapeHtml(toolsText)}`);
    textLines.push(`${msg.labelTopTools}: ${toolsText}`);
  }

  if (report.topModels.length > 0) {
    const modelsText = report.topModels
      .map((m) => `${m.model} (${formatCompactTokens(m.tokens)})`)
      .join(', ');
    htmlLines.push(`🤖 <b>${escapeHtml(msg.labelTopModels)}:</b> ${escapeHtml(modelsText)}`);
    textLines.push(`${msg.labelTopModels}: ${modelsText}`);
  }

  return {
    html: htmlLines.join('\n'),
    text: textLines.join('\n')
  };
}

function formatNextReply(limits, config, msg, nowMs) {
  const upcoming = [];
  const providers = Array.isArray(limits?.providers) ? limits.providers : [];
  for (const row of providers) {
    if (!isPlainObject(row) || cleanText(row.status).toLowerCase() !== 'ok') continue;
    const provider = cleanText(row.provider).toLowerCase();
    const label = providerLabelFor(provider);
    const acct = accountDisplayOf(row);
    const windows = Array.isArray(row.windows) ? row.windows : [];
    for (const win of windows) {
      if (!isPlainObject(win)) continue;
      if (cleanText(win.boundaryKind).toLowerCase() === 'expiry' || cleanText(win.metric).toLowerCase() === 'credits') {
        continue;
      }
      const resetsAtMs = win.resetsAt ? Date.parse(String(win.resetsAt)) : NaN;
      if (!Number.isFinite(resetsAtMs) || resetsAtMs <= nowMs) continue;
      const used = extractPercent(win);
      const rem = used !== null ? Math.max(0, Math.round((100 - used) * 100) / 100) : null;
      upcoming.push({
        label,
        acct,
        winLabel: cleanText(win.label) || cleanText(win.kind) || 'Quota',
        resetsAtMs,
        resetsAtIso: new Date(resetsAtMs).toISOString(),
        rem
      });
    }
  }

  upcoming.sort((a, b) => (
    a.resetsAtMs !== b.resetsAtMs
      ? a.resetsAtMs - b.resetsAtMs
      : a.label.localeCompare(b.label)
  ));

  if (upcoming.length === 0) {
    return {
      html: `⏳ <b>${escapeHtml(msg.botNextTitle)}</b>\n<i>${escapeHtml(msg.botNextEmpty)}</i>`,
      text: `${msg.botNextTitle}\n${msg.botNextEmpty}`
    };
  }

  const htmlLines = [`⏳ <b>${escapeHtml(msg.botNextTitle)}</b>`, '━━━━━━━━━━━━━━━━━━'];
  const textLines = [msg.botNextTitle, '━━━━━━━━━━━━━━━━━━'];

  for (const item of upcoming.slice(0, 12)) {
    const countdown = formatDurationMinutes((item.resetsAtMs - nowMs) / 60_000);
    const localTime = formatHumanTimestamp(item.resetsAtIso, config.timeZone);
    const remPart = item.rem !== null ? ` · ${formatPercent(item.rem)} ${msg.wordLeft}` : '';
    const namePart = `${item.label}${item.acct ? ` (${item.acct})` : ''} — ${item.winLabel}`;
    htmlLines.push(
      `🕒 <b>${escapeHtml(countdown)}</b> · ${escapeHtml(namePart)}${escapeHtml(remPart)}\n    <i>${escapeHtml(localTime)}</i>`
    );
    textLines.push(`${countdown} · ${namePart}${remPart} (${localTime})`);
  }

  return {
    html: htmlLines.join('\n'),
    text: textLines.join('\n')
  };
}

function formatPlanReply(limits, config, msg, nowMs, args = []) {
  let horizonHours = 12;
  let intensity = 'balanced';
  for (const rawArg of args) {
    const token = cleanText(rawArg).toLowerCase();
    const hMatch = /^(\d{1,2})h?$/.exec(token);
    if (hMatch) {
      const h = Number(hMatch[1]);
      if (h >= 2 && h <= 24) horizonHours = h;
      continue;
    }
    if (token === 'light' || token === 'balanced' || token === 'heavy') {
      intensity = token;
    }
  }

  const plan = buildRotationPlan(limits, {
    nowMs,
    horizonHours,
    intensity,
    timeZone: config.timeZone
  });

  if (plan.accountCount === 0 || plan.segments.length === 0) {
    return {
      html: `🗓 <b>${escapeHtml(msg.botPlanTitle)}</b>\n<i>${escapeHtml(msg.botPlanEmpty)}</i>`,
      text: `${msg.botPlanTitle}\n${msg.botPlanEmpty}`
    };
  }

  const statusLine = plan.zeroDowntime
    ? `🟢 ${msg.botPlanZeroDowntime}`
    : `🟡 ${Math.round(plan.coveragePercent)}% covered (${formatDurationMinutes(plan.totalGapMinutes)} gap)`;
  const headerMeta = plan.timeZoneLabel
    ? `${horizonHours}h · ${plan.timeZoneLabel}`
    : `${horizonHours}h`;

  const htmlLines = [
    `🗓 <b>${escapeHtml(msg.botPlanTitle)} (${escapeHtml(headerMeta)})</b>`,
    escapeHtml(statusLine),
    '━━━━━━━━━━━━━━━━━━'
  ];
  const textLines = [
    `${msg.botPlanTitle} (${headerMeta})`,
    statusLine,
    '━━━━━━━━━━━━━━━━━━'
  ];

  const flowParts = [];
  for (const seg of plan.segments.slice(0, 10)) {
    const dur = seg.durationLabel || formatDurationMinutes(seg.durationMinutes);
    if (seg.kind === 'gap') {
      htmlLines.push(`⏸ <code>${escapeHtml(seg.timeRange)}</code> (${escapeHtml(dur)}) → <i>${escapeHtml(msg.botPlanGap)}</i>`);
      textLines.push(`${seg.timeRange} (${dur}) -> ${msg.botPlanGap}`);
      flowParts.push(`${seg.timeRange} ${msg.botPlanGap}`);
    } else {
      const acctSuffix = seg.accountDisplay && seg.accountDisplay !== 'Default'
        ? ` (${seg.accountDisplay})`
        : '';
      const durMeta = seg.resetClock ? `${dur} · ↺ ${seg.resetClock}` : dur;
      htmlLines.push(
        `▸ <code>${escapeHtml(seg.timeRange)}</code> (${escapeHtml(durMeta)}) → <b>${escapeHtml(seg.shortLabel)}</b>${escapeHtml(acctSuffix)}`
      );
      textLines.push(`${seg.timeRange} (${durMeta}) -> ${seg.shortLabel}${acctSuffix}`);
      flowParts.push(`${seg.timeRange} ${seg.shortLabel}`);
    }
  }

  return {
    html: htmlLines.join('\n'),
    text: textLines.join('\n')
  };
}

function formatClockReply(limits, config, msg, nowMs, args = []) {
  let workStartHour = 10;
  let workEndHour = 24;
  for (const rawArg of args) {
    const m = /^(\d{1,2})\s*[-–:]\s*(\d{1,2})$/.exec(cleanText(rawArg));
    if (m) {
      workStartHour = Number(m[1]);
      workEndHour = Number(m[2]);
    }
  }
  const strat = buildClockStrategy(limits, {
    nowMs,
    workStartHour,
    workEndHour,
    timeZone: config.timeZone
  });
  const title = msg.botClockTitle || '5-Hour Clock Strategy';
  const htmlLines = [
    `⏰ <b>${escapeHtml(title)} (${escapeHtml(strat.workday.startLabel)} – ${escapeHtml(strat.workday.endLabel)})</b>`,
    `⚡ <b>${strat.capacityMultiplier}×</b> capacity · ${strat.optimalTotalCycles} cycles (${strat.extraCyclesUnlocked > 0 ? `+${strat.extraCyclesUnlocked} unlocked` : `every ${strat.resetCadenceHours}h`})`,
    '━━━━━━━━━━━━━━━━━━'
  ];
  const textLines = [
    `${title} (${strat.workday.startLabel} - ${strat.workday.endLabel})`,
    `${strat.capacityMultiplier}x capacity · ${strat.optimalTotalCycles} cycles`,
    '━━━━━━━━━━━━━━━━━━'
  ];
  for (const row of strat.schedule) {
    const acct = row.accountDisplay ? ` (${row.accountDisplay})` : '';
    htmlLines.push(
      `▸ <b>${escapeHtml(row.shortLabel)}</b>${escapeHtml(acct)} → Prime <code>${escapeHtml(row.primeLabel)}</code> · 1st reset <code>${escapeHtml(row.firstResetLabel)}</code>\n    <i>${escapeHtml(row.liveAction)}</i>`
    );
    textLines.push(`${row.shortLabel}${acct}: Prime ${row.primeLabel} (1st reset ${row.firstResetLabel}) — ${row.liveAction}`);
  }
  return {
    html: htmlLines.join('\n'),
    text: textLines.join('\n')
  };
}

function handleTelegramWebhookUpdate(update, {
  stats = null,
  limits = null,
  config = {},
  muteUntilByProvider = {},
  nowMs = Date.now()
} = {}) {
  const callbackQuery = isPlainObject(update?.callback_query) ? update.callback_query : null;
  const callbackQueryId = cleanText(callbackQuery?.id);
  // Only accept interactive `callback_query` and user `message` updates;
  // ignore `channel_post` because channel posts lack an authenticated user sender.
  const message = callbackQuery && isPlainObject(callbackQuery.message)
    ? callbackQuery.message
    : (isPlainObject(update?.message) ? update.message : null);
  const chat = isPlainObject(message?.chat) ? message.chat : null;
  const actor = callbackQuery
    ? (isPlainObject(callbackQuery.from) ? callbackQuery.from : null)
    : (isPlainObject(message?.from) ? message.from : null);
  const text = callbackQuery
    ? commandTextFromCallbackData(callbackQuery.data)
    : (typeof message?.text === 'string' ? message.text.trim() : '');

  if (!message || !chat || !actor || !text || !text.startsWith('/')) {
    return { handled: false, authorized: false };
  }

  const normalizedConfig = normalizeNotificationConfig(config);
  if (!isAuthorizedActor(actor, chat, normalizedConfig.telegram.chatIds)) {
    return { handled: false, authorized: false };
  }

  const parsedCmd = COMMAND_RE.exec(text);
  if (!parsedCmd) {
    return { handled: false, authorized: false };
  }

  const command = parsedCmd[1].toLowerCase();
  const rawArgs = cleanText(parsedCmd[2]);
  const args = rawArgs ? rawArgs.split(/\s+/) : [];
  const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const chatId = String(chat.id);
  const locale = resolveNotificationLanguage(normalizedConfig.language);
  const msg = getNotificationMessages(locale);
  const effectiveLimits = isPlainObject(limits) ? limits : (isPlainObject(stats?.limits) ? stats.limits : null);
  const nextMuteUntilByProvider = sanitizeMuteMap(muteUntilByProvider, safeNowMs);

  let replyHtml;
  let replyText;
  let callbackToast = '';

  if (command === 'start' || command === 'help') {
    replyHtml = `🤖 <b>${escapeHtml(msg.botHelpTitle)}</b>\n━━━━━━━━━━━━━━━━━━\n${escapeHtml(msg.botHelpBody)}`;
    replyText = `${msg.botHelpTitle}\n${msg.botHelpBody}`;
  } else if (command === 'status') {
    const out = formatStatusReply(effectiveLimits, normalizedConfig, nextMuteUntilByProvider, msg, safeNowMs);
    replyHtml = out.html;
    replyText = out.text;
    callbackToast = msg.botStatusTitle;
  } else if (command === 'today') {
    const out = formatTodayReply(stats, effectiveLimits, normalizedConfig, msg, safeNowMs);
    replyHtml = out.html;
    replyText = out.text;
    callbackToast = msg.botTodayTitle;
  } else if (command === 'next') {
    const out = formatNextReply(effectiveLimits, normalizedConfig, msg, safeNowMs);
    replyHtml = out.html;
    replyText = out.text;
    callbackToast = msg.botNextTitle;
  } else if (command === 'plan' || command === 'shift') {
    const out = formatPlanReply(effectiveLimits, normalizedConfig, msg, safeNowMs, args);
    replyHtml = out.html;
    replyText = out.text;
    callbackToast = msg.botPlanTitle;
  } else if (command === 'clock') {
    const out = formatClockReply(effectiveLimits, normalizedConfig, msg, safeNowMs, args);
    replyHtml = out.html;
    replyText = out.text;
    callbackToast = msg.botClockTitle || '5-Hour Clock Strategy';
  } else if (command === 'mute') {
    const providerId = resolveProviderId(args[0]);
    const duration = parseMuteDuration(args[1]);
    if (!providerId || !duration.ok) {
      replyHtml = `⚠️ ${escapeHtml(msg.botMuteInvalid)}`;
      replyText = msg.botMuteInvalid;
    } else {
      nextMuteUntilByProvider[providerId] = safeNowMs + duration.durationMs;
      const line = interpolateMessage(msg.botMuteSuccess, {
        provider: providerLabelFor(providerId),
        duration: duration.label
      });
      replyHtml = `🔇 ${escapeHtml(line)}`;
      replyText = line;
      callbackToast = line;
    }
  } else if (command === 'unmute') {
    const rawTarget = cleanText(args[0]).toLowerCase();
    if (!rawTarget) {
      replyHtml = `⚠️ ${escapeHtml(msg.botUnmuteInvalid)}`;
      replyText = msg.botUnmuteInvalid;
    } else if (rawTarget === 'all') {
      for (const key of Object.keys(nextMuteUntilByProvider)) {
        delete nextMuteUntilByProvider[key];
      }
      replyHtml = `🔔 ${escapeHtml(msg.botUnmuteAllSuccess)}`;
      replyText = msg.botUnmuteAllSuccess;
      callbackToast = msg.botUnmuteAllSuccess;
    } else {
      const providerId = resolveProviderId(rawTarget);
      if (!providerId) {
        replyHtml = `⚠️ ${escapeHtml(msg.botUnmuteInvalid)}`;
        replyText = msg.botUnmuteInvalid;
      } else {
        delete nextMuteUntilByProvider[providerId];
        const line = interpolateMessage(msg.botUnmuteSuccess, {
          provider: providerLabelFor(providerId)
        });
        replyHtml = `🔔 ${escapeHtml(line)}`;
        replyText = line;
        callbackToast = line;
      }
    }
  } else {
    const line = interpolateMessage(msg.botUnknownCommand, { command: `/${command}` });
    replyHtml = `❓ ${escapeHtml(line)}`;
    replyText = line;
  }

  const hasMutes = Object.keys(nextMuteUntilByProvider).length > 0;
  const replyMarkup = buildReplyInlineKeyboard(command, locale, { hasMutes });

  return {
    handled: true,
    authorized: true,
    chatId,
    command,
    replyHtml,
    replyText,
    parseMode: 'HTML',
    replyMarkup,
    ...(callbackQueryId ? { callbackQueryId, callbackToast: callbackToast.slice(0, 180) } : {}),
    nextMuteUntilByProvider
  };
}

function createTimeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
  }
  if (typeof AbortController === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error('Telegram API request timed out'));
    }, timeoutMs);
    return {
      signal: controller.signal,
      cleanup: () => clearTimeout(timer)
    };
  }
  return { signal: undefined, cleanup: () => {} };
}

function redactSecrets(text, botToken, secretToken) {
  let cleaned = redactTelegramSecret(text, botToken);
  if (secretToken && typeof secretToken === 'string' && secretToken.trim()) {
    cleaned = cleaned.split(secretToken.trim()).join('[REDACTED]');
  }
  return cleaned;
}

async function registerTelegramBotWebhook({
  fetch: fetchOpt,
  botToken = '',
  webhookUrl = '',
  secretToken = '',
  apiBaseUrl = '',
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  const fetchImpl = fetchOpt || (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  const token = cleanText(botToken);
  const cleanSecret = cleanText(secretToken);
  const diagnostics = [];

  if (!fetchImpl) {
    return {
      ok: false,
      webhookOk: false,
      commandsOk: false,
      status: 0,
      error: 'Fetch transport is not available',
      diagnostics: ['Fetch transport is not available']
    };
  }
  if (!token) {
    return {
      ok: false,
      webhookOk: false,
      commandsOk: false,
      status: 0,
      error: 'Telegram bot token is required',
      diagnostics: ['Telegram bot token is required']
    };
  }
  if (!validateTelegramBotToken(token)) {
    return {
      ok: false,
      webhookOk: false,
      commandsOk: false,
      status: 0,
      error: 'Invalid Telegram bot token format',
      diagnostics: ['Invalid Telegram bot token format']
    };
  }

  const webhookCheck = validateWebhookUrl(webhookUrl);
  if (!webhookCheck.ok) {
    return {
      ok: false,
      webhookOk: false,
      commandsOk: false,
      status: 0,
      error: `Invalid Telegram webhook URL: ${webhookCheck.error}`,
      diagnostics: [`Invalid Telegram webhook URL: ${webhookCheck.error}`]
    };
  }

  if (cleanSecret && !SECRET_TOKEN_RE.test(cleanSecret)) {
    return {
      ok: false,
      webhookOk: false,
      commandsOk: false,
      status: 0,
      error: 'Invalid Telegram webhook secret token format',
      diagnostics: ['Invalid Telegram webhook secret token format']
    };
  }

  let base = DEFAULT_TELEGRAM_API_BASE;
  if (typeof apiBaseUrl === 'string' && apiBaseUrl.trim()) {
    const baseCheck = validateWebhookUrl(apiBaseUrl);
    if (!baseCheck.ok) {
      return {
        ok: false,
        webhookOk: false,
        commandsOk: false,
        status: 0,
        error: `Invalid Telegram API base URL: ${baseCheck.error}`,
        diagnostics: [`Invalid Telegram API base URL: ${baseCheck.error}`]
      };
    }
    base = baseCheck.url.replace(/\/+$/, '');
  }

  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.floor(timeoutMs)
    : DEFAULT_TIMEOUT_MS;

  async function callTelegramMethod(method, body) {
    const endpoint = `${base}/bot${token}/${method}`;
    const safeEndpoint = `${base}/bot[REDACTED]/${method}`;
    diagnostics.push(`POST ${safeEndpoint}`);
    const { signal, cleanup } = createTimeoutSignal(effectiveTimeoutMs);
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'QuotaPulse'
        },
        body: JSON.stringify(body),
        credentials: 'omit',
        redirect: 'error',
        ...(signal ? { signal } : {})
      });
      const status = Number(response?.status || 0);
      let rawText = '';
      if (response && typeof response.text === 'function') {
        try {
          rawText = await response.text();
        } catch (_) {
          rawText = '';
        }
      }
      let parsed = null;
      try {
        parsed = JSON.parse(rawText);
      } catch (_) {
        parsed = null;
      }
      const httpOk = Boolean(response?.ok) || (status >= 200 && status < 300);
      const apiOk = parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'ok')
        ? parsed.ok === true
        : true;
      if (httpOk && apiOk) {
        diagnostics.push(`HTTP ${status} OK (${method})`);
        return { ok: true, status, error: '' };
      }
      const detail = parsed && typeof parsed.description === 'string'
        ? redactSecrets(parsed.description.trim(), token, cleanSecret)
        : redactSecrets(rawText.replace(/\s+/g, ' ').trim().slice(0, 256), token, cleanSecret);
      const error = `Telegram ${method} returned HTTP ${status}${detail ? `: ${detail}` : ''}`;
      diagnostics.push(error);
      return { ok: false, status, error };
    } catch (error) {
      const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const rawMessage = isTimeout
        ? `Telegram ${method} request timed out`
        : (error?.message || `Telegram ${method} network error`);
      const safeMessage = redactSecrets(rawMessage, token, cleanSecret);
      diagnostics.push(safeMessage);
      return { ok: false, status: 0, error: safeMessage };
    } finally {
      cleanup();
    }
  }

  const webhookRes = await callTelegramMethod('setWebhook', {
    url: webhookCheck.url,
    ...(cleanSecret ? { secret_token: cleanSecret } : {}),
    allowed_updates: ['message', 'callback_query']
  });

  if (!webhookRes.ok) {
    return {
      ok: false,
      webhookOk: false,
      commandsOk: false,
      status: webhookRes.status,
      error: webhookRes.error,
      diagnostics
    };
  }

  const commandsRes = await callTelegramMethod('setMyCommands', {
    commands: TELEGRAM_BOT_COMMANDS
  });

  return {
    ok: webhookRes.ok && commandsRes.ok,
    webhookOk: webhookRes.ok,
    commandsOk: commandsRes.ok,
    status: commandsRes.status,
    error: commandsRes.ok ? '' : commandsRes.error,
    diagnostics
  };
}

async function answerTelegramCallbackQuery({
  fetch: fetchOpt,
  botToken = '',
  callbackQueryId = '',
  text = '',
  apiBaseUrl = '',
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  const fetchImpl = fetchOpt || (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  const token = cleanText(botToken);
  const queryId = cleanText(callbackQueryId);
  if (!fetchImpl || !token || !queryId || !validateTelegramBotToken(token)) {
    return { ok: false, status: 0 };
  }
  let base = DEFAULT_TELEGRAM_API_BASE;
  if (typeof apiBaseUrl === 'string' && apiBaseUrl.trim()) {
    const baseCheck = validateWebhookUrl(apiBaseUrl);
    if (!baseCheck.ok) return { ok: false, status: 0 };
    base = baseCheck.url.replace(/\/+$/, '');
  }
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.floor(timeoutMs)
    : DEFAULT_TIMEOUT_MS;
  const { signal, cleanup } = createTimeoutSignal(effectiveTimeoutMs);
  try {
    const response = await fetchImpl(`${base}/bot${token}/answerCallbackQuery`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'QuotaPulse'
      },
      body: JSON.stringify({
        callback_query_id: queryId,
        ...(cleanText(text) ? { text: cleanText(text).slice(0, 180) } : {})
      }),
      credentials: 'omit',
      redirect: 'error',
      ...(signal ? { signal } : {})
    });
    const status = Number(response?.status || 0);
    return { ok: Boolean(response?.ok) || (status >= 200 && status < 300), status };
  } catch (_) {
    return { ok: false, status: 0 };
  } finally {
    cleanup();
  }
}

module.exports = {
  TELEGRAM_BOT_COMMANDS,
  answerTelegramCallbackQuery,
  buildAlertInlineKeyboard,
  buildReplyInlineKeyboard,
  extractAuthorizedNumericChatIds,
  extractAuthorizedOperatorUserIds,
  handleTelegramWebhookUpdate,
  isAuthorizedActor,
  isAuthorizedChat,
  registerTelegramBotWebhook
};
