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

const ALERT_EVENT_TYPES = Object.freeze(['reset', 'threshold', 'pre_reset', 'burn_rate', 'runaway_burn']);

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

function formatCompactTokens(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000_000) return `${Number((num / 1_000_000_000).toFixed(2))}B`;
  if (num >= 1_000_000) return `${Number((num / 1_000_000).toFixed(2))}M`;
  if (num >= 1_000) return `${Number((num / 1_000).toFixed(1))}K`;
  return String(Math.round(num));
}

function formatUsdAmount(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return '$0.00';
  return `$${num.toFixed(2)}`;
}

function sanitizeSuggestedAlternate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const provider = sanitizeHeaderValue(raw.provider).toLowerCase();
  const accountKey = sanitizeHeaderValue(raw.accountKey);
  const accountEmail = sanitizeHeaderValue(raw.accountEmail || raw.email);
  const accountName = sanitizeHeaderValue(raw.accountName);
  const accountLabel = sanitizeHeaderValue(raw.accountLabel);
  const accountDisplay = sanitizeHeaderValue(raw.accountDisplay)
    || accountEmail
    || accountName
    || accountLabel
    || accountKey;
  const remainingPercent = normalizePercent(raw.remainingPercent);
  const usedPercent = normalizePercent(raw.usedPercent);
  if (!accountDisplay || remainingPercent === null) return null;
  return {
    provider,
    accountKey,
    accountEmail,
    accountName,
    accountLabel,
    accountDisplay,
    windowLabel: sanitizeHeaderValue(raw.windowLabel) || 'Quota',
    remainingPercent,
    usedPercent: usedPercent !== null ? usedPercent : normalizePercent(100 - remainingPercent),
    resetsAt: normalizeIso(raw.resetsAt)
  };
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
  const runawayDeltaPercent = normalizePositiveNumber(src.runawayDeltaPercent, 1);
  const runawayDeltaTokens = normalizePositiveNumber(src.runawayDeltaTokens, 0);
  const runawayElapsedMinutes = normalizePositiveNumber(src.runawayElapsedMinutes, 0);
  const runawayAfkSeconds = normalizePositiveNumber(src.runawayAfkSeconds, 0);
  const suggestedAlternate = sanitizeSuggestedAlternate(src.suggestedAlternate);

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
    ...(runawayDeltaPercent !== null ? { runawayDeltaPercent } : {}),
    ...(runawayDeltaTokens !== null ? { runawayDeltaTokens } : {}),
    ...(runawayElapsedMinutes !== null ? { runawayElapsedMinutes } : {}),
    ...(runawayAfkSeconds !== null && runawayAfkSeconds > 0 ? { runawayAfkSeconds } : {}),
    ...(suggestedAlternate ? { suggestedAlternate } : {}),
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
    } else if (event.event === 'runaway_burn') {
    const mins = event.runawayElapsedMinutes || 5;
    const summaryParts = [];
    if (event.runawayDeltaPercent !== undefined && event.runawayDeltaPercent !== null) {
      summaryParts.push(`+${formatPercentText(event.runawayDeltaPercent)} in ${mins}m`);
    }
    if (event.runawayDeltaTokens !== undefined && event.runawayDeltaTokens !== null) {
      summaryParts.push(`+${formatCompactTokens(event.runawayDeltaTokens)} tokens in ${mins}m`);
    }
    if (event.runawayAfkSeconds && event.runawayAfkSeconds > 0) {
      summaryParts.push(`AFK ${Math.round(event.runawayAfkSeconds / 60)}m`);
    }
    const summary = summaryParts.join(' · ') || `${event.windowLabel}`;
    usageLine = event.currentUsedPercent !== null ? currentUsageWithRemaining(event, msg) : summary;
    resetLabel = msg.labelResetsAt;
    badge = msg.badgeRunaway || 'Runaway Loop Alert';
    headline = interpolateMessage(msg.headlineRunaway || '{target} — Runaway burn spike on {window}', {
      target,
      window: event.windowLabel
    });
    lead = interpolateMessage(msg.leadRunaway || 'Unusual rapid burn detected ({summary}).', { summary });
    emailSubjectRaw = interpolateMessage(msg.emailSubjectRunaway || '[QuotaPulse] URGENT: {target} runaway burn ({summary})', {
      target,
      summary
    });
    desktopTitleRaw = interpolateMessage(msg.desktopRunawayTitle || 'Runaway loop alert — {target}', { target });
    desktopBody = interpolateMessage(msg.desktopRunawayBody || '{window}: {summary}', {
      window: event.windowLabel,
      summary
    });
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
  } else if (event.event === 'runaway_burn') {
    const mins = event.runawayElapsedMinutes || 5;
    const summaryParts = [];
    if (event.runawayDeltaPercent !== undefined && event.runawayDeltaPercent !== null) {
      summaryParts.push(`+${formatPercentText(event.runawayDeltaPercent)} in ${mins}m`);
    }
    if (event.runawayDeltaTokens !== undefined && event.runawayDeltaTokens !== null) {
      summaryParts.push(`+${formatCompactTokens(event.runawayDeltaTokens)} tokens in ${mins}m`);
    }
    if (event.runawayAfkSeconds && event.runawayAfkSeconds > 0) {
      summaryParts.push(`AFK ${Math.round(event.runawayAfkSeconds / 60)}m`);
    }
    const summary = summaryParts.join(' · ') || `${event.windowLabel}`;
    usageLine = event.currentUsedPercent !== null ? currentUsageWithRemaining(event, msg) : summary;
    resetLabel = msg.labelResetsAt;
    badge = msg.badgeRunaway || 'Runaway Loop Alert';
    headline = interpolateMessage(msg.headlineRunaway || '{target} — Runaway burn spike on {window}', {
      target,
      window: event.windowLabel
    });
    lead = interpolateMessage(msg.leadRunaway || 'Unusual rapid burn detected ({summary}).', { summary });
    emailSubjectRaw = interpolateMessage(msg.emailSubjectRunaway || '[QuotaPulse] URGENT: {target} runaway burn ({summary})', {
      target,
      summary
    });
    desktopTitleRaw = interpolateMessage(msg.desktopRunawayTitle || 'Runaway loop alert — {target}', { target });
    desktopBody = interpolateMessage(msg.desktopRunawayBody || '{window}: {summary}', {
      window: event.windowLabel,
      summary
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
  if (event.suggestedAlternate) {
    const altHint = interpolateMessage(msg.backupAccountHint, {
      account: event.suggestedAlternate.accountDisplay,
      remaining: formatPercentText(event.suggestedAlternate.remainingPercent)
    });
    rows.push({ icon: '💡', label: msg.labelBackupAccount, value: altHint });
    desktopBody = `${desktopBody} 💡 ${msg.labelBackupAccount}: ${altHint}`;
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
    ...(event.suggestedAlternate ? { suggestedAlternate: event.suggestedAlternate } : {}),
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

function buildBudgetEvent(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const period = sanitizeHeaderValue(src.period).toLowerCase() === 'monthly' ? 'monthly' : 'daily';
  const spendUsd = normalizePositiveNumber(src.spendUsd, 2) ?? 0;
  const budgetUsd = normalizePositiveNumber(src.budgetUsd, 2) ?? 0;
  const computedUsed = budgetUsd > 0 ? Math.round(((spendUsd / budgetUsd) * 100) * 10) / 10 : 0;
  const usedPercent = normalizePositiveNumber(src.usedPercent, 1) ?? computedUsed;
  const thresholdPercent = normalizePercent(src.thresholdPercent) ?? (usedPercent >= 100 ? 100 : 80);
  const severity = (
    sanitizeHeaderValue(src.severity).toLowerCase() === 'exhausted'
    || thresholdPercent >= 100
    || usedPercent >= 100
  )
    ? 'exhausted'
    : 'warning';
  const occurredAt = normalizeIso(src.occurredAt) || new Date().toISOString();
  const cycleKey = sanitizeHeaderValue(src.cycleKey)
    || `budget:${period}:${occurredAt.slice(0, period === 'monthly' ? 7 : 10)}:${thresholdPercent}`;
  const id = sanitizeHeaderValue(src.id) || cycleKey;
  return {
    id,
    cycleKey,
    event: 'budget',
    period,
    severity,
    thresholdPercent,
    spendUsd,
    budgetUsd,
    usedPercent,
    provider: 'quotapulse',
    providerLabel: 'QuotaPulse',
    occurredAt
  };
}

function resolveBudgetCopy(input, options = {}) {
  const event = buildBudgetEvent(input);
  const locale = resolveNotificationLanguage(options?.language, options?.appLocale);
  const msg = getNotificationMessages(locale);
  const visuals = resolveEventVisuals(event, options);
  const timeZone = options?.timeZone || '';
  const periodLabel = event.period === 'monthly' ? msg.labelPeriodMonthly : msg.labelPeriodDaily;
  const percentText = formatPercentText(event.usedPercent);
  const thresholdText = formatPercentText(event.thresholdPercent);
  const spendText = formatUsdAmount(event.spendUsd);
  const capText = formatUsdAmount(event.budgetUsd);
  const occurredAtDisplay = formatHumanTimestamp(event.occurredAt, timeZone);
  const isExceeded = event.severity === 'exhausted';
  const badge = isExceeded ? msg.badgeBudgetExceeded : msg.badgeBudgetWarning;
  const headline = interpolateMessage(
    event.period === 'monthly' ? msg.headlineBudgetMonthly : msg.headlineBudgetDaily,
    { percent: percentText }
  );
  const lead = isExceeded
    ? interpolateMessage(msg.leadBudgetExceeded, { period: periodLabel })
    : interpolateMessage(msg.leadBudgetWarning, { threshold: thresholdText, period: periodLabel });
  const emailSubjectRaw = interpolateMessage(
    event.period === 'monthly' ? msg.emailSubjectBudgetMonthly : msg.emailSubjectBudgetDaily,
    { spend: spendText, cap: capText }
  );
  const desktopTitleRaw = interpolateMessage(msg.desktopBudgetTitle, {
    period: periodLabel,
    percent: percentText
  });
  const desktopBody = interpolateMessage(msg.desktopBudgetBody, {
    period: periodLabel,
    spend: spendText,
    cap: capText
  });
  const usedBar = renderUsageBar(Math.min(100, event.usedPercent), 10);
  const rows = [
    { icon: '💰', label: msg.labelSpend, value: `${spendText} (${percentText})` },
    { icon: '🎯', label: msg.labelBudgetCap, value: `${capText} (${periodLabel})` },
    { icon: '📅', label: msg.labelDetectedAt, value: occurredAtDisplay }
  ];

  return {
    event,
    locale,
    msg,
    visuals,
    badge,
    headline,
    lead,
    emailSubject: sanitizeHeaderValue(`${visuals.emoji} ${emailSubjectRaw}`),
    desktopTitle: sanitizeHeaderValue(`${visuals.emoji} ${desktopTitleRaw}`),
    desktopBody: sanitizeHeaderValue(desktopBody),
    usedBar,
    rows,
    periodLabel
  };
}

function formatBudgetAlertDesktop(event, options = {}) {
  const copy = resolveBudgetCopy(event, options);
  return {
    title: copy.desktopTitle,
    body: copy.desktopBody,
    provider: 'quotapulse',
    providerSlug: copy.visuals.providerSlug,
    localIconRelPath: copy.visuals.localIconRelPath,
    includeLogo: copy.visuals.includeLogo,
    severity: copy.visuals.severity,
    colorKey: copy.visuals.colorKey,
    accentColor: copy.visuals.hex,
    language: copy.locale
  };
}

function formatBudgetAlertEmail(event, options = {}) {
  const copy = resolveBudgetCopy(event, options);
  const textLines = [
    `${copy.visuals.emoji} ${copy.headline}`,
    copy.lead,
    '',
    ...(copy.usedBar ? [copy.usedBar, ''] : []),
    ...copy.rows.map((row) => `${row.label}: ${row.value}`)
  ];
  const html = buildHtmlEmailCard({
    visuals: copy.visuals,
    providerLabel: 'QuotaPulse',
    badge: copy.badge,
    headline: copy.headline,
    lead: copy.lead,
    usedPercent: Math.min(100, copy.event.usedPercent),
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

function formatBudgetAlertTelegram(event, options = {}) {
  const copy = resolveBudgetCopy(event, options);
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

function formatBudgetAlertWebhook(event, options = {}) {
  const copy = resolveBudgetCopy(event, options);
  const ev = copy.event;
  return {
    event: 'budget',
    id: ev.id,
    cycleKey: ev.cycleKey,
    period: ev.period,
    provider: 'quotapulse',
    providerLabel: 'QuotaPulse',
    spendUsd: ev.spendUsd,
    budgetUsd: ev.budgetUsd,
    usedPercent: ev.usedPercent,
    thresholdPercent: ev.thresholdPercent,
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
    timestamp: ev.occurredAt
  };
}

function resolveDigestCopy(reportInput, options = {}) {
  const report = reportInput && typeof reportInput === 'object' ? reportInput : {};
  const frequency = sanitizeHeaderValue(report.frequency).toLowerCase() === 'weekly' ? 'weekly' : 'daily';
  const locale = resolveNotificationLanguage(options?.language, options?.appLocale);
  const msg = getNotificationMessages(locale);
  const visuals = resolveEventVisuals({ event: 'digest', provider: 'quotapulse' }, options);
  const timeZone = options?.timeZone || '';
  const generatedAt = normalizeIso(report.generatedAt) || new Date().toISOString();
  const generatedDisplay = formatHumanTimestamp(generatedAt, timeZone);

  const todayTokens = Number(report.today?.totalTokens) || 0;
  const todayCost = Number(report.today?.costUsd) || 0;
  const monthTokens = Number(report.month?.totalTokens) || 0;
  const monthCost = Number(report.month?.costUsd) || 0;
  const topTools = Array.isArray(report.topTools) ? report.topTools.slice(0, 4) : [];
  const topModels = Array.isArray(report.topModels) ? report.topModels.slice(0, 4) : [];
  const quotaSnapshot = Array.isArray(report.quotaSnapshot) ? report.quotaSnapshot.slice(0, 8) : [];

  const isWeekly = frequency === 'weekly';
  const primaryCost = isWeekly ? monthCost : todayCost;
  const badge = isWeekly ? msg.badgeDigestWeekly : msg.badgeDigestDaily;
  const headline = isWeekly ? msg.headlineDigestWeekly : msg.headlineDigestDaily;
  const lead = isWeekly ? msg.leadDigestWeekly : msg.leadDigestDaily;
  const emailSubjectRaw = interpolateMessage(
    isWeekly ? msg.emailSubjectDigestWeekly : msg.emailSubjectDigestDaily,
    { cost: formatUsdAmount(primaryCost) }
  );

  const hasActivity = todayTokens > 0 || todayCost > 0 || monthTokens > 0 || monthCost > 0;
  const rows = [
    {
      icon: '🪙',
      label: `${msg.labelTodayUsage} (${msg.labelTotalTokens})`,
      value: `${formatCompactTokens(todayTokens)} · ${formatUsdAmount(todayCost)}`
    },
    {
      icon: '📆',
      label: `${msg.labelMonthUsage} (${msg.labelTotalCost})`,
      value: `${formatCompactTokens(monthTokens)} · ${formatUsdAmount(monthCost)}`
    }
  ];

  if (topTools.length > 0) {
    rows.push({
      icon: '🧩',
      label: msg.labelTopTools,
      value: topTools
        .map((item) => `${sanitizeHeaderValue(item.label || item.id)} (${formatCompactTokens(item.tokens)}, ${formatUsdAmount(item.costUsd)})`)
        .join(', ')
    });
  } else if (!hasActivity) {
    rows.push({
      icon: '🧩',
      label: msg.labelTopTools,
      value: msg.noActivityYet
    });
  }

  if (topModels.length > 0) {
    rows.push({
      icon: '🤖',
      label: msg.labelTopModels,
      value: topModels
        .map((item) => `${sanitizeHeaderValue(item.model)} (${formatCompactTokens(item.tokens)})`)
        .join(', ')
    });
  }

  if (quotaSnapshot.length > 0) {
    rows.push({
      icon: '📊',
      label: msg.labelQuotaSnapshot,
      value: quotaSnapshot
        .map((item) => {
          const name = sanitizeHeaderValue(item.providerLabel || item.provider);
          const rem = formatPercentText(item.remainingPercent);
          return `${name} ${rem} ${msg.wordLeft}`;
        })
        .join(' · ')
    });
  }

  rows.push({ icon: '📅', label: msg.labelSentAt, value: generatedDisplay });

  const summaryMessage = hasActivity
    ? `${msg.labelTodayUsage}: ${formatCompactTokens(todayTokens)} (${formatUsdAmount(todayCost)}) · ${msg.labelMonthUsage}: ${formatCompactTokens(monthTokens)} (${formatUsdAmount(monthCost)})`
    : msg.noActivityYet;

  return {
    frequency,
    periodKey: sanitizeHeaderValue(report.periodKey),
    generatedAt,
    locale,
    msg,
    visuals,
    badge,
    headline,
    lead,
    emailSubject: sanitizeHeaderValue(`${visuals.emoji} ${emailSubjectRaw}`),
    summaryMessage: sanitizeHeaderValue(summaryMessage),
    rows,
    today: { totalTokens: todayTokens, costUsd: todayCost },
    month: { totalTokens: monthTokens, costUsd: monthCost },
    topTools,
    topModels,
    quotaSnapshot
  };
}

function formatDigestEmail(report, options = {}) {
  const copy = resolveDigestCopy(report, options);
  const textLines = [
    `${copy.visuals.emoji} ${copy.headline}`,
    copy.lead,
    '',
    ...copy.rows.map((row) => `${row.label}: ${row.value}`)
  ];
  const html = buildHtmlEmailCard({
    visuals: copy.visuals,
    providerLabel: 'QuotaPulse',
    badge: copy.badge,
    headline: copy.headline,
    lead: copy.lead,
    usedPercent: null,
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

function formatDigestTelegramMessage(report, options = {}) {
  const copy = resolveDigestCopy(report, options);
  const body = buildTelegramBody({
    visuals: copy.visuals,
    headline: copy.headline,
    lead: copy.lead,
    usedBar: '',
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

function formatDigestWebhookPayload(report, options = {}) {
  const copy = resolveDigestCopy(report, options);
  return {
    event: 'digest',
    frequency: copy.frequency,
    periodKey: copy.periodKey,
    provider: 'quotapulse',
    providerLabel: 'QuotaPulse',
    today: copy.today,
    month: copy.month,
    topTools: copy.topTools,
    topModels: copy.topModels,
    quotaSnapshot: copy.quotaSnapshot,
    severity: copy.visuals.severity,
    statusColor: copy.visuals.colorKey,
    accentColor: copy.visuals.hex,
    accentColorInt: copy.visuals.colorInt,
    statusEmoji: copy.visuals.emoji,
    language: copy.locale,
    ...(copy.visuals.iconUrl ? { providerIconUrl: copy.visuals.iconUrl } : {}),
    ...(copy.visuals.bannerUrl ? { providerBannerUrl: copy.visuals.bannerUrl } : {}),
    title: `${copy.visuals.emoji} ${copy.headline}`,
    message: copy.summaryMessage,
    timestamp: copy.generatedAt
  };
}

function buildRichWebhookFields(canonical) {
  const src = canonical && typeof canonical === 'object' ? canonical : {};
  const fields = [];
  const pushField = (name, value, inline = true) => {
    const cleanVal = sanitizeHeaderValue(value);
    if (cleanVal) fields.push({ name, value: cleanVal, inline });
  };

  if (src.providerLabel || src.provider) {
    pushField('Provider', src.providerLabel || src.provider, true);
  }
  const acct = src.accountEmail || src.accountName || src.accountLabel;
  if (acct) {
    pushField('Account', acct, true);
  }
  if (src.windowLabel) {
    pushField('Window', src.windowLabel, true);
  }
  if (typeof src.currentUsedPercent === 'number' && Number.isFinite(src.currentUsedPercent)) {
    const rem = typeof src.remainingPercent === 'number' && Number.isFinite(src.remainingPercent)
      ? src.remainingPercent
      : Math.max(0, Math.round((100 - src.currentUsedPercent) * 100) / 100);
    pushField('Usage', `${formatPercentText(src.currentUsedPercent)} used (${formatPercentText(rem)} left)`, true);
  }
  if (typeof src.burnRatePercentPerHour === 'number' && Number.isFinite(src.burnRatePercentPerHour)) {
    pushField('Burn Rate', `~${src.burnRatePercentPerHour}%/hr`, true);
  }
  if (typeof src.projectedMinutesToExhaustion === 'number' && Number.isFinite(src.projectedMinutesToExhaustion)) {
    pushField('Runs Out In', `~${formatDurationMinutes(src.projectedMinutesToExhaustion)}`, true);
  }
  if (src.event === 'budget') {
    if (typeof src.spendUsd === 'number' && typeof src.budgetUsd === 'number') {
      pushField('Spend', `${formatUsdAmount(src.spendUsd)} / ${formatUsdAmount(src.budgetUsd)}`, true);
    }
    if (typeof src.usedPercent === 'number') {
      pushField('Budget Used', formatPercentText(src.usedPercent), true);
    }
  }
  if (src.event === 'digest') {
    if (src.today) {
      pushField('Today', `${formatCompactTokens(src.today.totalTokens)} tokens (${formatUsdAmount(src.today.costUsd)})`, true);
    }
    if (src.month) {
      pushField('Month', `${formatCompactTokens(src.month.totalTokens)} tokens (${formatUsdAmount(src.month.costUsd)})`, true);
    }
    if (Array.isArray(src.topTools) && src.topTools.length > 0) {
      pushField(
        'Top Tools',
        src.topTools.slice(0, 4).map((t) => `${t.label || t.id} (${formatCompactTokens(t.tokens)})`).join(', '),
        false
      );
    }
  }
  if (src.suggestedAlternate && typeof src.suggestedAlternate === 'object' && src.suggestedAlternate.accountDisplay) {
    pushField(
      'Backup Account',
      `${src.suggestedAlternate.accountDisplay} (${formatPercentText(src.suggestedAlternate.remainingPercent)} left)`,
      false
    );
  }
  if (src.resetsAt) {
    pushField('Resets At', src.resetsAt, true);
  }

  return fields;
}

function formatDiscordWebhookPayload(canonicalPayload) {
  const src = canonicalPayload && typeof canonicalPayload === 'object' ? canonicalPayload : {};
  const title = sanitizeHeaderValue(src.title) || 'QuotaPulse Notification';
  const description = sanitizeHeaderValue(src.message);
  const color = typeof src.accentColorInt === 'number' && Number.isFinite(src.accentColorInt)
    ? src.accentColorInt
    : 0x22c55e;
  const timestamp = normalizeIso(src.timestamp) || new Date().toISOString();
  const fields = buildRichWebhookFields(src);
  const embed = {
    title,
    ...(description ? { description } : {}),
    color,
    ...(typeof src.providerIconUrl === 'string' && src.providerIconUrl ? { thumbnail: { url: src.providerIconUrl } } : {}),
    fields,
    footer: { text: 'QuotaPulse' },
    timestamp
  };
  return {
    username: 'QuotaPulse',
    embeds: [embed]
  };
}

function formatSlackWebhookPayload(canonicalPayload) {
  const src = canonicalPayload && typeof canonicalPayload === 'object' ? canonicalPayload : {};
  const title = sanitizeHeaderValue(src.title) || 'QuotaPulse Notification';
  const text = sanitizeHeaderValue(src.message);
  const color = typeof src.accentColor === 'string' && src.accentColor.trim()
    ? src.accentColor.trim()
    : '#22c55e';
  const isoTs = normalizeIso(src.timestamp) || new Date().toISOString();
  const ts = Math.floor(Date.parse(isoTs) / 1000);
  const richFields = buildRichWebhookFields(src);
  const fields = richFields.map((f) => ({
    title: f.name,
    value: f.value,
    short: Boolean(f.inline)
  }));
  const blocks = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: text ? `*${title}*\n${text}` : `*${title}*`
      },
      ...(typeof src.providerIconUrl === 'string' && src.providerIconUrl
        ? {
          accessory: {
            type: 'image',
            image_url: src.providerIconUrl,
            alt_text: sanitizeHeaderValue(src.providerLabel || 'QuotaPulse')
          }
        }
        : {})
    },
    ...(richFields.length > 0
      ? [{
        type: 'section',
        fields: richFields.slice(0, 10).map((f) => ({
          type: 'mrkdwn',
          text: `*${f.name}:*\n${f.value}`
        }))
      }]
      : []),
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: 'QuotaPulse' }]
    }
  ];

  return {
    attachments: [
      {
        color,
        fallback: text ? `${title} — ${text}` : title,
        title,
        ...(text ? { text } : {}),
        ...(typeof src.providerIconUrl === 'string' && src.providerIconUrl ? { thumb_url: src.providerIconUrl } : {}),
        fields,
        blocks,
        footer: 'QuotaPulse',
        ts
      }
    ]
  };
}

module.exports = {
  ALERT_EVENT_TYPES,
  buildBudgetEvent,
  buildNotificationEvent: buildResetEvent,
  buildResetEvent,
  formatBudgetAlertDesktop,
  formatBudgetAlertEmail,
  formatBudgetAlertTelegram,
  formatBudgetAlertWebhook,
  formatCompactTokens,
  formatDigestEmail,
  formatDigestTelegramMessage,
  formatDigestWebhookPayload,
  formatDiscordWebhookPayload,
  formatDurationMinutes,
  formatHumanTimestamp,
  formatResetDesktopNotification,
  formatResetEmail,
  formatResetTelegramMessage,
  formatResetWebhookPayload,
  formatSlackWebhookPayload,
  formatTestDesktopNotification,
  formatTestEmail,
  formatTestTelegramMessage,
  formatTestWebhookPayload,
  formatUsdAmount,
  resolveDisplayTimeZone,
  sanitizeHeaderValue
};
