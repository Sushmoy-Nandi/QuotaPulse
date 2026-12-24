'use strict';

// Canonical quota-reset event builders and channel payload formatters.
// Worker-safe (zero Node built-ins) and guaranteed never to copy secret fields.

const { LIMIT_PROVIDER_LABELS } = require('../limits/providers');
const {
  getNotificationMessages,
  interpolateMessage,
  resolveNotificationLanguage
} = require('./messages');
const {
  escapeHtml,
  renderUsageBar,
  resolveEventVisuals
} = require('./visuals');

const ALERT_EVENT_TYPES = Object.freeze(['reset', 'threshold', 'pre_reset', 'burn_rate']);

const DEFAULT_WINDOW_LABELS = Object.freeze({
  session: 'Session',
  daily: 'Daily',
  weekly: 'Weekly',
  billing: 'Billing'
});

function sanitizeHeaderValue(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
}

function normalizePercent(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  const clamped = Math.max(0, Math.min(100, num));
  return Math.round(clamped * 100) / 100;
}

function normalizeIso(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = typeof value === 'number' && Number.isFinite(value)
    ? new Date(value)
    : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function defaultWindowLabel(windowKind) {
  const key = String(windowKind || '').trim().toLowerCase();
  if (DEFAULT_WINDOW_LABELS[key]) return DEFAULT_WINDOW_LABELS[key];
  if (!key) return 'Quota';
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function formatPercentText(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a';
  return Number.isInteger(value) ? `${value}%` : `${Number(value.toFixed(1))}%`;
}

function normalizePositiveNumber(value, decimals = 0) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  if (decimals <= 0) return Math.round(num);
  const scale = 10 ** decimals;
  return Math.round(num * scale) / scale;
}

function formatDurationMinutes(minutes) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0) return 'n/a';
  const rounded = Math.max(1, Math.round(minutes));
  if (rounded < 60) return `${rounded}m`;
  const hours = Math.floor(rounded / 60);
  const rem = rounded % 60;
  return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
}

function resolveDisplayTimeZone(rawTimeZone) {
  const candidate = typeof rawTimeZone === 'string' ? rawTimeZone.trim() : '';
  if (candidate && candidate.toLowerCase() !== 'auto') {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: candidate });
      return candidate;
    } catch (_) {
      // Fall through to system time zone.
    }
  }
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved) return resolved;
  } catch (_) {}
  return 'UTC';
}

function formatHumanTimestamp(isoValue, timeZone = '') {
  const iso = normalizeIso(isoValue);
  if (!iso) return '';
  const date = new Date(iso);
  const resolvedTz = resolveDisplayTimeZone(timeZone);
  const baseOptions = {
    timeZone: resolvedTz,
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  };
  try {
    let formatter;
    try {
      formatter = new Intl.DateTimeFormat('en-US', { ...baseOptions, timeZoneName: 'shortOffset' });
    } catch (_) {
      formatter = new Intl.DateTimeFormat('en-US', { ...baseOptions, timeZoneName: 'short' });
    }
    const parts = formatter.formatToParts(date);
    const byType = {};
    for (const part of parts) {
      if (part.type !== 'literal') byType[part.type] = part.value;
    }
    const month = byType.month || '';
    const day = byType.day || '';
    const hour = byType.hour || '';
    const minute = byType.minute || '';
    const period = byType.dayPeriod ? ` ${byType.dayPeriod}` : '';
    let tzName = byType.timeZoneName || resolvedTz;
    if (resolvedTz.toUpperCase() === 'UTC' || tzName === 'GMT+0' || tzName === 'GMT-0' || tzName === 'GMT') {
      tzName = 'UTC';
    }
    if (month && day && hour && minute) {
      return `${month} ${day}, ${hour}:${minute}${period} (${tzName})`;
    }
  } catch (_) {}
  return iso;
}

function buildResetEvent(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const rawEventType = sanitizeHeaderValue(src.event).toLowerCase();
  const eventType = ALERT_EVENT_TYPES.includes(rawEventType) ? rawEventType : 'reset';
  const provider = sanitizeHeaderValue(src.provider).toLowerCase();
  const providerLabel = sanitizeHeaderValue(src.providerLabel)
    || LIMIT_PROVIDER_LABELS[provider]
    || provider
    || 'Unknown';
  const accountKey = sanitizeHeaderValue(src.accountKey);
  const accountEmail = sanitizeHeaderValue(src.accountEmail || src.email);
  const accountName = sanitizeHeaderValue(src.accountName);
  const planLabel = sanitizeHeaderValue(src.planLabel);
  const accountLabel = sanitizeHeaderValue(src.accountLabel);
  const windowKind = sanitizeHeaderValue(src.windowKind).toLowerCase();
  const windowLabel = sanitizeHeaderValue(src.windowLabel) || defaultWindowLabel(windowKind);
  const limitId = sanitizeHeaderValue(src.limitId);
  const previousUsedPercent = normalizePercent(src.previousUsedPercent);
  const currentUsedPercent = normalizePercent(src.currentUsedPercent);
  const explicitRemaining = normalizePercent(src.remainingPercent);
  const remainingPercent = explicitRemaining !== null
    ? explicitRemaining
    : (currentUsedPercent !== null ? normalizePercent(100 - currentUsedPercent) : null);
  const previousResetsAt = normalizeIso(src.previousResetsAt);
  const resetsAt = normalizeIso(src.resetsAt);
  const occurredAt = normalizeIso(src.occurredAt) || new Date().toISOString();
  const thresholdPercent = normalizePercent(src.thresholdPercent);
  const minutesUntilReset = normalizePositiveNumber(src.minutesUntilReset, 0);
  const projectedMinutesToExhaustion = normalizePositiveNumber(src.projectedMinutesToExhaustion, 0);
  const burnRatePercentPerHour = normalizePositiveNumber(src.burnRatePercentPerHour, 1);

  const fallbackCycleKey = [
    ...(eventType !== 'reset' ? [eventType] : []),
    provider || 'unknown',
    accountKey || 'default',
    windowKind || 'quota',
    (limitId || windowLabel).toLowerCase()
  ].join(':') + `@${resetsAt || previousResetsAt || occurredAt}`;
  const cycleKey = sanitizeHeaderValue(src.cycleKey) || fallbackCycleKey;
  const id = sanitizeHeaderValue(src.id) || `${eventType}:${cycleKey}`;

  return {
    id,
    cycleKey,
    event: eventType,
    provider,
    providerLabel,
    accountKey,
    ...(accountEmail ? { accountEmail } : {}),
    ...(accountName ? { accountName } : {}),
    ...(planLabel ? { planLabel } : {}),
    accountLabel,
    windowKind,
    windowLabel,
    limitId,
    previousUsedPercent,
    currentUsedPercent,
    ...(remainingPercent !== null && eventType !== 'reset' ? { remainingPercent } : {}),
    ...(thresholdPercent !== null ? { thresholdPercent } : {}),
    ...(minutesUntilReset !== null ? { minutesUntilReset } : {}),
    ...(projectedMinutesToExhaustion !== null ? { projectedMinutesToExhaustion } : {}),
    ...(burnRatePercentPerHour !== null ? { burnRatePercentPerHour } : {}),
    previousResetsAt,
    resetsAt,
    occurredAt
  };
}

function accountPrimaryText(event) {
  return event.accountEmail || event.accountName || event.accountLabel || '';
}

function accountDetailLine(event) {
  const primary = accountPrimaryText(event);
  if (!primary) return '';
  let text = primary;
  if (
    event.accountEmail
    && event.accountName
    && event.accountName.toLowerCase() !== event.accountEmail.toLowerCase()
  ) {
    text = `${text} — ${event.accountName}`;
  }
  const plan = event.planLabel || event.accountLabel || '';
  if (
    plan
    && plan.toLowerCase() !== primary.toLowerCase()
    && (!event.accountName || plan.toLowerCase() !== event.accountName.toLowerCase())
  ) {
    text = `${text} (${plan})`;
  }
  return text;
}

function providerDisplayName(event) {
  const primary = accountPrimaryText(event);
  return primary
    ? `${event.providerLabel} (${primary})`
    : event.providerLabel;
}

function usageSummaryText(event, msg) {
  const prev = formatPercentText(event.previousUsedPercent);
  const curr = formatPercentText(event.currentUsedPercent);
  if (event.previousUsedPercent !== null && event.currentUsedPercent !== null) {
    return `${prev} -> ${curr} ${msg.wordUsed}`;
  }
  if (event.currentUsedPercent !== null) {
    return `${curr} ${msg.wordUsed}`;
  }
  return msg.wordRefreshed;
}

function currentUsageWithRemaining(event, msg) {
  const used = formatPercentText(event.currentUsedPercent);
  const rem = event.remainingPercent !== undefined && event.remainingPercent !== null
    ? formatPercentText(event.remainingPercent)
    : (event.currentUsedPercent !== null ? formatPercentText(Math.max(0, 100 - event.currentUsedPercent)) : null);
  if (event.currentUsedPercent !== null && rem !== null) {
    return `${used} ${msg.wordUsed} (${rem} ${msg.wordLeft})`;
  }
  return used;
}

function isExhaustedEvent(event) {
  return event.event === 'threshold' && (
    (event.thresholdPercent !== null && event.thresholdPercent >= 100)
    || (event.currentUsedPercent !== null && event.currentUsedPercent >= 100)
  );
}

function resolveEventCopy(event, options = {}) {
  const locale = resolveNotificationLanguage(options?.language, options?.appLocale);
  const msg = getNotificationMessages(locale);
  const visuals = resolveEventVisuals(event, options);
  const timeZone = options?.timeZone || '';
  const target = providerDisplayName(event);
  const resetsAtDisplay = event.resetsAt ? formatHumanTimestamp(event.resetsAt, timeZone) : '';
  const occurredAtDisplay = formatHumanTimestamp(event.occurredAt, timeZone);
  const accountDetail = accountDetailLine(event);
  const windowText = `${event.windowLabel}${event.windowKind ? ` (${event.windowKind})` : ''}`;
  const usedBar = renderUsageBar(event.currentUsedPercent, 10);

  let badge;
  let headline;
  let lead;
  let emailSubjectRaw;
  let desktopTitleRaw;
  let desktopBody;
  let usageLine = usageSummaryText(event, msg);
  let resetLabel = msg.labelNextReset;
  const rows = [];

  if (event.event === 'threshold') {
    const exhausted = isExhaustedEvent(event);
    const thresholdText = formatPercentText(event.thresholdPercent ?? 100);
    const usedText = formatPercentText(event.currentUsedPercent ?? event.thresholdPercent);
    usageLine = currentUsageWithRemaining(event, msg);
    resetLabel = msg.labelResetsAt;
    if (exhausted) {
      badge = msg.badgeExhausted;
      headline = interpolateMessage(msg.headlineExhausted, { target, window: event.windowLabel });
      lead = msg.leadExhausted;
      emailSubjectRaw = interpolateMessage(msg.emailSubjectExhausted, { target, window: event.windowLabel });
      desktopTitleRaw = interpolateMessage(msg.desktopExhaustedTitle, { target });
      desktopBody = interpolateMessage(msg.desktopExhaustedBody, { window: event.windowLabel });
    } else {
      badge = msg.badgeWarning;
      headline = interpolateMessage(msg.headlineThreshold, {
        target,
        window: event.windowLabel,
        threshold: thresholdText
      });
      lead = interpolateMessage(msg.leadThreshold, { threshold: thresholdText });
      emailSubjectRaw = interpolateMessage(msg.emailSubjectThreshold, {
        target,
        window: event.windowLabel,
        threshold: thresholdText
      });
      desktopTitleRaw = interpolateMessage(msg.desktopThresholdTitle, { target, used: usedText });
      desktopBody = interpolateMessage(msg.desktopThresholdBody, {
        window: event.windowLabel,
        threshold: thresholdText,
        usage: usageLine
      });
    }
    if (resetsAtDisplay) desktopBody = `${desktopBody} ${resetLabel}: ${resetsAtDisplay}`;
  } else if (event.event === 'pre_reset') {
    const minsText = formatDurationMinutes(event.minutesUntilReset);
    const rem = event.remainingPercent ?? (event.currentUsedPercent !== null ? Math.max(0, 100 - event.currentUsedPercent) : null);
    const remainingNote = rem !== null
      ? (rem > 0
        ? interpolateMessage(msg.remainingStillLeft, { remaining: formatPercentText(rem) })
        : msg.remainingExhausted)
      : '';
    usageLine = currentUsageWithRemaining(event, msg);
    resetLabel = msg.labelResetsAt;
    badge = msg.badgePreReset;
    headline = interpolateMessage(msg.headlinePreReset, { target, window: event.windowLabel, mins: minsText });
    lead = interpolateMessage(msg.leadPreReset, { window: event.windowLabel, mins: minsText });
    emailSubjectRaw = interpolateMessage(msg.emailSubjectPreReset, {
      target,
      window: event.windowLabel,
      mins: minsText
    });
    desktopTitleRaw = interpolateMessage(msg.desktopPreResetTitle, { target, mins: minsText });
    desktopBody = interpolateMessage(msg.desktopPreResetBody, {
      window: event.windowLabel,
      mins: minsText,
      remainingNote
    }).trim();
    if (resetsAtDisplay) desktopBody = `${desktopBody} ${resetLabel}: ${resetsAtDisplay}`;
  } else if (event.event === 'burn_rate') {
    const etaText = formatDurationMinutes(event.projectedMinutesToExhaustion);
    const ratePart = event.burnRatePercentPerHour !== undefined && event.burnRatePercentPerHour !== null
      ? ` (~${event.burnRatePercentPerHour}%/hr)`
      : '';
    const resetPart = event.minutesUntilReset !== undefined && event.minutesUntilReset !== null
      ? `, ${msg.labelResetsIn.toLowerCase()} ${formatDurationMinutes(event.minutesUntilReset)}`
      : '';
    usageLine = currentUsageWithRemaining(event, msg);
    resetLabel = msg.labelNextReset;
    badge = msg.badgeBurnRate;
    headline = interpolateMessage(msg.headlineBurnRate, { target, window: event.windowLabel, eta: etaText });
    lead = interpolateMessage(msg.leadBurnRate, { eta: etaText });
    emailSubjectRaw = interpolateMessage(msg.emailSubjectBurnRate, {
      target,
      window: event.windowLabel,
      eta: etaText
    });
    desktopTitleRaw = interpolateMessage(msg.desktopBurnRateTitle, { target });
    desktopBody = interpolateMessage(msg.desktopBurnRateBody, {
      window: event.windowLabel,
      eta: etaText,
      ratePart,
      usage: usageLine,
      resetPart
    });
  } else {
    badge = msg.badgeReset;
    headline = interpolateMessage(msg.headlineReset, { target, window: event.windowLabel });
    lead = msg.leadReset;
    emailSubjectRaw = interpolateMessage(msg.emailSubjectReset, { target, window: event.windowLabel });
    desktopTitleRaw = interpolateMessage(msg.desktopResetTitle, { target });
    desktopBody = interpolateMessage(msg.desktopResetBody, { window: event.windowLabel, usage: usageLine });
    if (resetsAtDisplay) desktopBody = `${desktopBody} ${resetLabel}: ${resetsAtDisplay}`;
  }

  rows.push({ icon: '🧩', label: msg.labelProvider, value: event.providerLabel });
  if (accountDetail) {
    rows.push({ icon: '👤', label: msg.labelAccount, value: accountDetail });
  }
  rows.push({ icon: '🪟', label: msg.labelWindow, value: windowText });
  if (event.event === 'threshold' && event.thresholdPercent !== null && event.thresholdPercent !== undefined) {
    rows.push({ icon: '🎯', label: msg.labelThreshold, value: formatPercentText(event.thresholdPercent) });
  }
  rows.push({ icon: '📊', label: msg.labelUsage, value: usageLine });
  if (event.event === 'burn_rate') {
    if (event.burnRatePercentPerHour !== undefined && event.burnRatePercentPerHour !== null) {
      rows.push({ icon: '🔥', label: msg.labelBurnRate, value: `~${event.burnRatePercentPerHour}%/hr` });
    }
    rows.push({
      icon: '⏳',
      label: msg.labelProjectedExhaustion,
      value: `~${formatDurationMinutes(event.projectedMinutesToExhaustion)}`
    });
    if (event.minutesUntilReset !== undefined && event.minutesUntilReset !== null) {
      rows.push({ icon: '⏱️', label: msg.labelResetsIn, value: formatDurationMinutes(event.minutesUntilReset) });
    }
  }
  if (resetsAtDisplay) {
    rows.push({ icon: '🕒', label: resetLabel, value: resetsAtDisplay });
  }
  rows.push({ icon: '📅', label: msg.labelDetectedAt, value: occurredAtDisplay });

  return {
    locale,
    msg,
    visuals,
    target,
    badge,
    headline,
    lead,
    emailSubject: sanitizeHeaderValue(`${visuals.emoji} ${emailSubjectRaw}`),
    desktopTitle: sanitizeHeaderValue(`${visuals.emoji} ${desktopTitleRaw}`),
    desktopBody: sanitizeHeaderValue(desktopBody),
    usedBar,
    rows,
    resetsAtDisplay,
    occurredAtDisplay
  };
}

function buildHtmlEmailCard({
  visuals,
  providerLabel,
  badge,
  headline,
  lead,
  usedPercent,
  rows,
  footerNote
}) {
  const safeProvider = escapeHtml(providerLabel || 'QuotaPulse');
  const safeBadge = escapeHtml(badge);
  const safeHeadline = escapeHtml(headline);
  const safeLead = escapeHtml(lead);
  const safeFooter = escapeHtml(footerNote);
  const clampedUsed = typeof usedPercent === 'number' && Number.isFinite(usedPercent)
    ? Math.max(0, Math.min(100, usedPercent))
    : null;

  const logoCell = visuals.iconUrl
    ? `<td style="width:44px;padding-right:12px;vertical-align:middle;"><img src="${escapeHtml(visuals.iconUrl)}" alt="${safeProvider}" width="40" height="40" style="display:block;width:40px;height:40px;border-radius:10px;border:1px solid rgba(255,255,255,0.14);" /></td>`
    : '';

  const progressBlock = clampedUsed !== null
    ? `<div style="margin:14px 0 18px 0;">
        <div style="background:#e5e7eb;border-radius:999px;height:10px;overflow:hidden;">
          <div style="background:${escapeHtml(visuals.hex)};width:${clampedUsed}%;height:10px;border-radius:999px;"></div>
        </div>
      </div>`
    : '';

  const rowsHtml = rows.map((row) => (
    `<tr>
      <td style="padding:7px 12px 7px 0;color:#64748b;font-size:13px;white-space:nowrap;vertical-align:top;">${escapeHtml(row.label)}</td>
      <td style="padding:7px 0;color:#0f172a;font-size:13px;font-weight:600;word-break:break-word;">${escapeHtml(row.value)}</td>
    </tr>`
  )).join('');

  return [
    '<!doctype html>',
    '<html><head><meta charset="utf-8" /></head>',
    '<body style="margin:0;padding:20px;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;">',
    '<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e4e4e7;">',
    `<tr><td style="height:5px;background:${escapeHtml(visuals.hex)};font-size:0;line-height:0;">&nbsp;</td></tr>`,
    '<tr><td style="background:#14161b;padding:16px 22px;">',
    '<table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>',
    logoCell,
    `<td style="vertical-align:middle;"><div style="color:#f8fafc;font-size:16px;font-weight:700;line-height:1.25;">${safeProvider}</div><div style="color:#94a3b8;font-size:12px;margin-top:2px;">QuotaPulse</div></td>`,
    `<td style="text-align:right;vertical-align:middle;"><span style="display:inline-block;padding:4px 10px;border-radius:999px;background:${escapeHtml(visuals.bgHex)};border:1px solid ${escapeHtml(visuals.hex)};color:#f8fafc;font-size:12px;font-weight:600;">${escapeHtml(visuals.emoji)} ${safeBadge}</span></td>`,
    '</tr></table></td></tr>',
    '<tr><td style="padding:20px 22px 16px 22px;">',
    `<div style="font-size:17px;font-weight:700;color:#0f172a;line-height:1.35;">${safeHeadline}</div>`,
    `<div style="font-size:13px;color:#475569;margin-top:6px;line-height:1.45;">${safeLead}</div>`,
    progressBlock,
    `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-top:1px solid #e2e8f0;margin-top:14px;padding-top:8px;">${rowsHtml}</table>`,
    '</td></tr>',
    `<tr><td style="padding:12px 22px;background:#f8fafc;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px;">${safeFooter}</td></tr>`,
    '</table></body></html>'
  ].join('');
}

function buildTelegramBody({ visuals, headline, lead, usedBar, rows }) {
  const textLines = [
    `${visuals.emoji} ${headline}`,
    lead,
    '━━━━━━━━━━━━━━━━━━',
    ...(usedBar ? [usedBar] : []),
    ...rows.map((row) => `${row.label}: ${row.value}`)
  ];

  const htmlLines = [
    `${visuals.emoji} <b>${escapeHtml(headline)}</b>`,
    `<i>${escapeHtml(lead)}</i>`,
    '━━━━━━━━━━━━━━━━━━',
    ...(usedBar ? [`<code>${escapeHtml(usedBar)}</code>`] : []),
    ...rows.map((row) => `${row.icon} <b>${escapeHtml(row.label)}:</b> ${escapeHtml(row.value)}`)
  ];

  return {
    text: textLines.join('\n'),
    html: htmlLines.join('\n')
  };
}

function formatResetDesktopNotification(input, options = {}) {
  const event = buildResetEvent(input);
  const copy = resolveEventCopy(event, options);
  return {
    title: copy.desktopTitle,
    body: copy.desktopBody,
    provider: event.provider,
    providerSlug: copy.visuals.providerSlug,
    localIconRelPath: copy.visuals.localIconRelPath,
    includeLogo: copy.visuals.includeLogo,
    severity: copy.visuals.severity,
    colorKey: copy.visuals.colorKey,
    accentColor: copy.visuals.hex,
    language: copy.locale
  };
}

function formatResetEmail(input, options = {}) {
  const event = buildResetEvent(input);
  const copy = resolveEventCopy(event, options);
  const textLines = [
    `${copy.visuals.emoji} ${copy.headline}`,
    copy.lead,
    '',
    ...(copy.usedBar ? [copy.usedBar, ''] : []),
    ...copy.rows.map((row) => `${row.label}: ${row.value}`)
  ];
  const html = buildHtmlEmailCard({
    visuals: copy.visuals,
    providerLabel: event.providerLabel,
    badge: copy.badge,
    headline: copy.headline,
    lead: copy.lead,
    usedPercent: event.currentUsedPercent,
    rows: copy.rows,
    footerNote: copy.msg.footerNote
  });
  return {
    subject: copy.emailSubject,
    text: textLines.join('\n'),
    html,
    severity: copy.visuals.severity,
    colorKey: copy.visuals.colorKey,
    accentColor: copy.visuals.hex,
    language: copy.locale
  };
}

function formatResetWebhookPayload(input, options = {}) {
  const event = buildResetEvent(input);
  const copy = resolveEventCopy(event, options);
  return {
    event: event.event,
    id: event.id,
    cycleKey: event.cycleKey,
    provider: event.provider,
    providerLabel: event.providerLabel,
    ...(event.accountEmail ? { accountEmail: event.accountEmail } : {}),
    ...(event.accountName ? { accountName: event.accountName } : {}),
    ...(event.planLabel ? { planLabel: event.planLabel } : {}),
    accountLabel: event.accountLabel,
    windowKind: event.windowKind,
    windowLabel: event.windowLabel,
    previousUsedPercent: event.previousUsedPercent,
    currentUsedPercent: event.currentUsedPercent,
    ...(event.remainingPercent !== undefined ? { remainingPercent: event.remainingPercent } : {}),
    ...(event.thresholdPercent !== undefined ? { thresholdPercent: event.thresholdPercent } : {}),
    ...(event.minutesUntilReset !== undefined ? { minutesUntilReset: event.minutesUntilReset } : {}),
    ...(event.projectedMinutesToExhaustion !== undefined ? { projectedMinutesToExhaustion: event.projectedMinutesToExhaustion } : {}),
    ...(event.burnRatePercentPerHour !== undefined ? { burnRatePercentPerHour: event.burnRatePercentPerHour } : {}),
    resetsAt: event.resetsAt,
    severity: copy.visuals.severity,
    statusColor: copy.visuals.colorKey,
    accentColor: copy.visuals.hex,
    accentColorInt: copy.visuals.colorInt,
    statusEmoji: copy.visuals.emoji,
    language: copy.locale,
    ...(copy.visuals.iconUrl ? { providerIconUrl: copy.visuals.iconUrl } : {}),
    ...(copy.visuals.bannerUrl ? { providerBannerUrl: copy.visuals.bannerUrl } : {}),
    title: copy.desktopTitle,
    message: copy.desktopBody,
    timestamp: event.occurredAt
  };
}

function formatResetTelegramMessage(input, options = {}) {
  const event = buildResetEvent(input);
  const copy = resolveEventCopy(event, options);
  const body = buildTelegramBody({
    visuals: copy.visuals,
    headline: copy.headline,
    lead: copy.lead,
    usedBar: copy.usedBar,
    rows: copy.rows
  });
  return {
    text: body.text,
    html: body.html,
    parseMode: 'HTML',
    photoUrl: copy.visuals.bannerUrl,
    severity: copy.visuals.severity,
    colorKey: copy.visuals.colorKey,
    accentColor: copy.visuals.hex,
    language: copy.locale
  };
}

function formatTestDesktopNotification(runtimeLabel = 'QuotaPulse', options = {}) {
  const label = sanitizeHeaderValue(runtimeLabel) || 'QuotaPulse';
  const locale = resolveNotificationLanguage(options?.language, options?.appLocale);
  const msg = getNotificationMessages(locale);
  const visuals = resolveEventVisuals({ event: 'reset', provider: 'quotapulse' }, options);
  return {
    title: sanitizeHeaderValue(`${visuals.emoji} ${interpolateMessage(msg.desktopTestTitle, { label })}`),
    body: msg.leadTest,
    provider: 'quotapulse',
    providerSlug: visuals.providerSlug,
    localIconRelPath: visuals.localIconRelPath,
    includeLogo: visuals.includeLogo,
    severity: visuals.severity,
    colorKey: visuals.colorKey,
    accentColor: visuals.hex,
    language: locale
  };
}

function formatTestEmail(runtimeLabel = 'QuotaPulse', options = {}) {
  const label = sanitizeHeaderValue(runtimeLabel) || 'QuotaPulse';
  const locale = resolveNotificationLanguage(options?.language, options?.appLocale);
  const msg = getNotificationMessages(locale);
  const visuals = resolveEventVisuals({ event: 'reset', provider: 'quotapulse' }, options);
  const timestamp = formatHumanTimestamp(new Date().toISOString(), options?.timeZone || '');
  const headline = interpolateMessage(msg.headlineTest, { label });
  const rows = [
    { icon: '🧩', label: msg.labelProvider, value: label },
    { icon: '📅', label: msg.labelSentAt, value: timestamp }
  ];
  const html = buildHtmlEmailCard({
    visuals,
    providerLabel: label,
    badge: msg.badgeTest,
    headline,
    lead: msg.leadTest,
    usedPercent: null,
    rows,
    footerNote: msg.footerNote
  });
  return {
    subject: sanitizeHeaderValue(`${visuals.emoji} ${interpolateMessage(msg.emailSubjectTest, { label })}`),
    text: [
      `${visuals.emoji} ${headline}`,
      msg.leadTest,
      '',
      `${msg.labelSentAt}: ${timestamp}`
    ].join('\n'),
    html,
    severity: visuals.severity,
    colorKey: visuals.colorKey,
    accentColor: visuals.hex,
    language: locale
  };
}

function formatTestTelegramMessage(runtimeLabel = 'QuotaPulse', options = {}) {
  const label = sanitizeHeaderValue(runtimeLabel) || 'QuotaPulse';
  const locale = resolveNotificationLanguage(options?.language, options?.appLocale);
  const msg = getNotificationMessages(locale);
  const visuals = resolveEventVisuals({ event: 'reset', provider: 'quotapulse' }, options);
  const timestamp = formatHumanTimestamp(new Date().toISOString(), options?.timeZone || '');
  const headline = interpolateMessage(msg.headlineTest, { label });
  const rows = [
    { icon: '🧩', label: msg.labelProvider, value: label },
    { icon: '📅', label: msg.labelSentAt, value: timestamp }
  ];
  const body = buildTelegramBody({
    visuals,
    headline,
    lead: msg.leadTest,
    usedBar: '',
    rows
  });
  return {
    text: body.text,
    html: body.html,
    parseMode: 'HTML',
    photoUrl: visuals.bannerUrl,
    severity: visuals.severity,
    colorKey: visuals.colorKey,
    accentColor: visuals.hex,
    language: locale
  };
}

function formatTestWebhookPayload(runtimeLabel = 'QuotaPulse', options = {}) {
  const label = sanitizeHeaderValue(runtimeLabel) || 'QuotaPulse';
  const locale = resolveNotificationLanguage(options?.language, options?.appLocale);
  const msg = getNotificationMessages(locale);
  const visuals = resolveEventVisuals({ event: 'reset', provider: 'quotapulse' }, options);
  return {
    event: 'test',
    provider: 'token-monitor',
    severity: visuals.severity,
    statusColor: visuals.colorKey,
    accentColor: visuals.hex,
    accentColorInt: visuals.colorInt,
    statusEmoji: visuals.emoji,
    language: locale,
    ...(visuals.iconUrl ? { providerIconUrl: visuals.iconUrl } : {}),
    ...(visuals.bannerUrl ? { providerBannerUrl: visuals.bannerUrl } : {}),
    title: `${visuals.emoji} ${interpolateMessage(msg.desktopTestTitle, { label })}`,
    message: msg.leadTest,
    timestamp: new Date().toISOString()
  };
}

module.exports = {
  ALERT_EVENT_TYPES,
  buildNotificationEvent: buildResetEvent,
  buildResetEvent,
  formatHumanTimestamp,
  formatResetDesktopNotification,
  formatResetEmail,
  formatResetTelegramMessage,
  formatResetWebhookPayload,
  formatTestDesktopNotification,
  formatTestEmail,
  formatTestTelegramMessage,
  formatTestWebhookPayload,
  resolveDisplayTimeZone,
  sanitizeHeaderValue
};
