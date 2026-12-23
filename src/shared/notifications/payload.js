'use strict';

// Canonical quota-reset event builders and channel payload formatters.
// Worker-safe (zero Node built-ins) and guaranteed never to copy secret fields.

const { LIMIT_PROVIDER_LABELS } = require('../limits/providers');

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

function usageSummaryText(event) {
  const prev = formatPercentText(event.previousUsedPercent);
  const curr = formatPercentText(event.currentUsedPercent);
  if (event.previousUsedPercent !== null && event.currentUsedPercent !== null) {
    return `${prev} -> ${curr} used`;
  }
  if (event.currentUsedPercent !== null) {
    return `${curr} used`;
  }
  return 'Quota refreshed';
}

function currentUsageWithRemaining(event) {
  const used = formatPercentText(event.currentUsedPercent);
  const rem = event.remainingPercent !== undefined && event.remainingPercent !== null
    ? formatPercentText(event.remainingPercent)
    : (event.currentUsedPercent !== null ? formatPercentText(Math.max(0, 100 - event.currentUsedPercent)) : null);
  if (event.currentUsedPercent !== null && rem !== null) {
    return `${used} used (${rem} left)`;
  }
  return used;
}

function formatResetDesktopNotification(input, options = {}) {
  const event = buildResetEvent(input);
  const target = providerDisplayName(event);
  const timeZone = options?.timeZone || '';
  const resetsAtDisplay = event.resetsAt ? formatHumanTimestamp(event.resetsAt, timeZone) : '';

  if (event.event === 'threshold') {
    const exhausted = (event.thresholdPercent !== null && event.thresholdPercent >= 100)
      || (event.currentUsedPercent !== null && event.currentUsedPercent >= 100);
    const title = sanitizeHeaderValue(
      exhausted
        ? `${target} quota exhausted`
        : `${target} quota at ${formatPercentText(event.currentUsedPercent ?? event.thresholdPercent)} used`
    );
    const parts = [
      exhausted
        ? `${event.windowLabel} window reached 100% used (0% left).`
        : `${event.windowLabel} window crossed ${formatPercentText(event.thresholdPercent)} threshold (${currentUsageWithRemaining(event)}).`
    ];
    if (resetsAtDisplay) parts.push(`Resets at: ${resetsAtDisplay}`);
    return { title, body: parts.join(' ') };
  }

  if (event.event === 'pre_reset') {
    const minsText = formatDurationMinutes(event.minutesUntilReset);
    const title = sanitizeHeaderValue(`${target} resets in ${minsText}`);
    const rem = event.remainingPercent ?? (event.currentUsedPercent !== null ? Math.max(0, 100 - event.currentUsedPercent) : null);
    const remDetail = rem !== null
      ? (rem > 0 ? `${formatPercentText(rem)} quota still left.` : 'Currently exhausted (0% left).')
      : '';
    const parts = [`${event.windowLabel} window resets in ${minsText}.${remDetail ? ` ${remDetail}` : ''}`];
    if (resetsAtDisplay) parts.push(`Resets at: ${resetsAtDisplay}`);
    return { title, body: parts.join(' ') };
  }

  if (event.event === 'burn_rate') {
    const etaText = formatDurationMinutes(event.projectedMinutesToExhaustion);
    const title = sanitizeHeaderValue(`${target} burning quota fast`);
    const ratePart = event.burnRatePercentPerHour !== undefined && event.burnRatePercentPerHour !== null
      ? ` (~${event.burnRatePercentPerHour}%/hr)`
      : '';
    const resetPart = event.minutesUntilReset !== undefined && event.minutesUntilReset !== null
      ? `, resets in ${formatDurationMinutes(event.minutesUntilReset)}`
      : '';
    const body = `${event.windowLabel} projected to run out in ~${etaText}${ratePart} (${currentUsageWithRemaining(event)}${resetPart}).`;
    return { title, body };
  }

  const title = sanitizeHeaderValue(`${target} quota reset`);
  const parts = [`${event.windowLabel} window reset (${usageSummaryText(event)}).`];
  if (resetsAtDisplay) {
    parts.push(`Next reset: ${resetsAtDisplay}`);
  }
  return {
    title,
    body: parts.join(' ')
  };
}

function formatResetEmail(input, options = {}) {
  const event = buildResetEvent(input);
  const target = providerDisplayName(event);
  const timeZone = options?.timeZone || '';
  const resetsAtDisplay = event.resetsAt ? formatHumanTimestamp(event.resetsAt, timeZone) : '';
  const occurredAtDisplay = formatHumanTimestamp(event.occurredAt, timeZone);

  if (event.event === 'threshold') {
    const exhausted = (event.thresholdPercent !== null && event.thresholdPercent >= 100)
      || (event.currentUsedPercent !== null && event.currentUsedPercent >= 100);
    const subject = sanitizeHeaderValue(
      exhausted
        ? `[QuotaPulse] ${target} ${event.windowLabel} quota exhausted`
        : `[QuotaPulse] ${target} ${event.windowLabel} quota reached ${formatPercentText(event.thresholdPercent)}`
    );
    const lines = [
      exhausted
        ? `${target} ${event.windowLabel} quota is exhausted (0% left).`
        : `${target} ${event.windowLabel} quota crossed the ${formatPercentText(event.thresholdPercent)} alert threshold.`,
      '',
      `Provider: ${event.providerLabel}`,
      ...(accountDetailLine(event) ? [`Account: ${accountDetailLine(event)}`] : []),
      `Window: ${event.windowLabel}${event.windowKind ? ` (${event.windowKind})` : ''}`,
      ...(event.thresholdPercent !== null && event.thresholdPercent !== undefined ? [`Threshold: ${formatPercentText(event.thresholdPercent)}`] : []),
      `Usage: ${currentUsageWithRemaining(event)}`,
      ...(resetsAtDisplay ? [`Resets at: ${resetsAtDisplay}`] : []),
      `Detected at: ${occurredAtDisplay}`
    ];
    return { subject, text: lines.join('\n') };
  }

  if (event.event === 'pre_reset') {
    const minsText = formatDurationMinutes(event.minutesUntilReset);
    const subject = sanitizeHeaderValue(`[QuotaPulse] ${target} ${event.windowLabel} resets in ${minsText}`);
    const lines = [
      `${target} ${event.windowLabel} quota resets in ${minsText}.`,
      '',
      `Provider: ${event.providerLabel}`,
      ...(accountDetailLine(event) ? [`Account: ${accountDetailLine(event)}`] : []),
      `Window: ${event.windowLabel}${event.windowKind ? ` (${event.windowKind})` : ''}`,
      `Usage: ${currentUsageWithRemaining(event)}`,
      ...(resetsAtDisplay ? [`Resets at: ${resetsAtDisplay}`] : []),
      `Detected at: ${occurredAtDisplay}`
    ];
    return { subject, text: lines.join('\n') };
  }

  if (event.event === 'burn_rate') {
    const etaText = formatDurationMinutes(event.projectedMinutesToExhaustion);
    const subject = sanitizeHeaderValue(`[QuotaPulse] ${target} ${event.windowLabel} burn-rate warning (~${etaText} left)`);
    const lines = [
      `${target} ${event.windowLabel} quota is projected to run out in ~${etaText} before its next reset.`,
      '',
      `Provider: ${event.providerLabel}`,
      ...(accountDetailLine(event) ? [`Account: ${accountDetailLine(event)}`] : []),
      `Window: ${event.windowLabel}${event.windowKind ? ` (${event.windowKind})` : ''}`,
      `Usage: ${currentUsageWithRemaining(event)}`,
      ...(event.burnRatePercentPerHour !== undefined && event.burnRatePercentPerHour !== null
        ? [`Burn rate: ~${event.burnRatePercentPerHour}%/hr`]
        : []),
      `Projected exhaustion: ~${etaText}`,
      ...(event.minutesUntilReset !== undefined && event.minutesUntilReset !== null
        ? [`Resets in: ${formatDurationMinutes(event.minutesUntilReset)}`]
        : []),
      ...(resetsAtDisplay ? [`Next reset: ${resetsAtDisplay}`] : []),
      `Detected at: ${occurredAtDisplay}`
    ];
    return { subject, text: lines.join('\n') };
  }

  const subject = sanitizeHeaderValue(`[QuotaPulse] ${target} ${event.windowLabel} quota reset`);
  const lines = [
    `${target} ${event.windowLabel} quota has reset.`,
    '',
    `Provider: ${event.providerLabel}`,
    ...(accountDetailLine(event) ? [`Account: ${accountDetailLine(event)}`] : []),
    `Window: ${event.windowLabel}${event.windowKind ? ` (${event.windowKind})` : ''}`,
    `Usage: ${usageSummaryText(event)}`,
    ...(resetsAtDisplay ? [`Next reset: ${resetsAtDisplay}`] : []),
    `Detected at: ${occurredAtDisplay}`
  ];
  return {
    subject,
    text: lines.join('\n')
  };
}

function formatResetWebhookPayload(input, options = {}) {
  const event = buildResetEvent(input);
  const desktop = formatResetDesktopNotification(event, options);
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
    title: desktop.title,
    message: desktop.body,
    timestamp: event.occurredAt
  };
}

function formatResetTelegramMessage(input, options = {}) {
  const event = buildResetEvent(input);
  const target = providerDisplayName(event);
  const timeZone = options?.timeZone || '';
  const resetsAtDisplay = event.resetsAt ? formatHumanTimestamp(event.resetsAt, timeZone) : '';
  const occurredAtDisplay = formatHumanTimestamp(event.occurredAt, timeZone);

  if (event.event === 'threshold') {
    const exhausted = (event.thresholdPercent !== null && event.thresholdPercent >= 100)
      || (event.currentUsedPercent !== null && event.currentUsedPercent >= 100);
    const headline = exhausted
      ? `[QuotaPulse] ${target} — ${event.windowLabel} quota exhausted`
      : `[QuotaPulse] ${target} — ${event.windowLabel} reached ${formatPercentText(event.thresholdPercent)}`;
    const lines = [
      headline,
      '',
      `Provider: ${event.providerLabel}`,
      ...(accountDetailLine(event) ? [`Account: ${accountDetailLine(event)}`] : []),
      `Window: ${event.windowLabel}${event.windowKind ? ` (${event.windowKind})` : ''}`,
      ...(event.thresholdPercent !== null && event.thresholdPercent !== undefined ? [`Threshold: ${formatPercentText(event.thresholdPercent)}`] : []),
      `Usage: ${currentUsageWithRemaining(event)}`,
      ...(resetsAtDisplay ? [`Resets at: ${resetsAtDisplay}`] : []),
      `Detected at: ${occurredAtDisplay}`
    ];
    return { text: lines.join('\n') };
  }

  if (event.event === 'pre_reset') {
    const minsText = formatDurationMinutes(event.minutesUntilReset);
    const lines = [
      `[QuotaPulse] ${target} — ${event.windowLabel} resets in ${minsText}`,
      '',
      `Provider: ${event.providerLabel}`,
      ...(accountDetailLine(event) ? [`Account: ${accountDetailLine(event)}`] : []),
      `Window: ${event.windowLabel}${event.windowKind ? ` (${event.windowKind})` : ''}`,
      `Usage: ${currentUsageWithRemaining(event)}`,
      ...(resetsAtDisplay ? [`Resets at: ${resetsAtDisplay}`] : []),
      `Detected at: ${occurredAtDisplay}`
    ];
    return { text: lines.join('\n') };
  }

  if (event.event === 'burn_rate') {
    const etaText = formatDurationMinutes(event.projectedMinutesToExhaustion);
    const lines = [
      `[QuotaPulse] ${target} — ${event.windowLabel} burn-rate warning (~${etaText} left)`,
      '',
      `Provider: ${event.providerLabel}`,
      ...(accountDetailLine(event) ? [`Account: ${accountDetailLine(event)}`] : []),
      `Window: ${event.windowLabel}${event.windowKind ? ` (${event.windowKind})` : ''}`,
      `Usage: ${currentUsageWithRemaining(event)}`,
      ...(event.burnRatePercentPerHour !== undefined && event.burnRatePercentPerHour !== null
        ? [`Burn rate: ~${event.burnRatePercentPerHour}%/hr`]
        : []),
      `Projected exhaustion: ~${etaText}`,
      ...(event.minutesUntilReset !== undefined && event.minutesUntilReset !== null
        ? [`Resets in: ${formatDurationMinutes(event.minutesUntilReset)}`]
        : []),
      ...(resetsAtDisplay ? [`Next reset: ${resetsAtDisplay}`] : []),
      `Detected at: ${occurredAtDisplay}`
    ];
    return { text: lines.join('\n') };
  }

  const lines = [
    `[QuotaPulse] ${target} — ${event.windowLabel} quota reset`,
    '',
    `Provider: ${event.providerLabel}`,
    ...(accountDetailLine(event) ? [`Account: ${accountDetailLine(event)}`] : []),
    `Window: ${event.windowLabel}${event.windowKind ? ` (${event.windowKind})` : ''}`,
    `Usage: ${usageSummaryText(event)}`,
    ...(resetsAtDisplay ? [`Next reset: ${resetsAtDisplay}`] : []),
    `Detected at: ${occurredAtDisplay}`
  ];
  return {
    text: lines.join('\n')
  };
}

function formatTestEmail(runtimeLabel = 'QuotaPulse', options = {}) {
  const label = sanitizeHeaderValue(runtimeLabel) || 'QuotaPulse';
  const timestamp = formatHumanTimestamp(new Date().toISOString(), options?.timeZone || '');
  return {
    subject: sanitizeHeaderValue(`[${label}] Test quota-reset notification`),
    text: [
      `This is a test quota-reset notification email sent by ${label}.`,
      '',
      'If you received this message, email delivery is configured correctly.',
      `Sent at: ${timestamp}`
    ].join('\n')
  };
}

function formatTestTelegramMessage(runtimeLabel = 'QuotaPulse', options = {}) {
  const label = sanitizeHeaderValue(runtimeLabel) || 'QuotaPulse';
  const timestamp = formatHumanTimestamp(new Date().toISOString(), options?.timeZone || '');
  return {
    text: [
      `[${label}] Test quota-reset notification`,
      '',
      `This is a test quota-reset Telegram message sent by ${label}.`,
      'If you received this message, Telegram bot delivery is configured correctly.',
      `Sent at: ${timestamp}`
    ].join('\n')
  };
}

function formatTestWebhookPayload(runtimeLabel = 'QuotaPulse') {
  const label = sanitizeHeaderValue(runtimeLabel) || 'QuotaPulse';
  return {
    event: 'test',
    provider: 'token-monitor',
    title: `${label} test notification`,
    message: `This is a test quota-reset webhook notification from ${label}.`,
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
  formatTestEmail,
  formatTestTelegramMessage,
  formatTestWebhookPayload,
  resolveDisplayTimeZone,
  sanitizeHeaderValue
};
