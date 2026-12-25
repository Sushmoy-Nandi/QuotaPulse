'use strict';

// Worker-safe notification intelligence helpers: alternate-account advisor,
// multi-account best-picker, quiet-hours evaluation, daily/monthly budget
// threshold alerting, digest scheduling & reporting, and secret-free alert
// history ring buffer. Zero Node built-ins.

const { LIMIT_PROVIDER_LABELS } = require('../limits/providers');
const {
  ROTATION_INTENSITIES,
  buildRotationPlan,
  formatClockTime,
  formatShiftRange
} = require('../rotationPlanner');
const {
  DEFAULT_BUDGET_CONFIG,
  DEFAULT_DIGEST_CONFIG,
  DEFAULT_QUIET_HOURS
} = require('./config');

const MAX_BUDGET_NOTIFIED_CYCLES = 60;
const DEFAULT_MAX_HISTORY_ENTRIES = 50;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SECRET_KEY_RE = /(?:secret|token|password|passwd|apikey|api_key|cookie|authorization|credential|bearer|privatekey|private_key)/i;
const WEEKDAY_INDEX = Object.freeze({
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6
});
const EXTRA_TOOL_LABELS = Object.freeze({
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
  gemini: 'Gemini',
  cline: 'Cline',
  droid: 'Factory Droid',
  factory: 'Factory Droid',
  copilot: 'GitHub Copilot',
  hermes: 'Hermes',
  amp: 'Amp',
  kimi: 'Kimi',
  qwen: 'Qwen',
  grok: 'Grok',
  zed: 'Zed',
  kilo: 'Kilo Code',
  commandcode: 'Command Code',
  mimo: 'Xiaomi MiMo',
  zai: 'GLM',
  zcode: 'GLM',
  deepseek: 'DeepSeek',
  dsh: 'DeepSeek',
  qoder: 'Qoder',
  qodercn: 'Qoder',
  kiro: 'Kiro',
  workbuddy: 'WorkBuddy',
  devin: 'Devin',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
  trae: 'Trae CN'
});
const DEFAULT_WINDOW_LABELS = Object.freeze({
  session: 'Session',
  daily: 'Daily',
  weekly: 'Weekly',
  billing: 'Billing'
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value === null || value === undefined ? '' : value).trim();
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function round4(value) {
  return Math.round(value * 10_000) / 10_000;
}

function normalizePercent(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return round2(Math.max(0, Math.min(100, num)));
}

function normalizeIso(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = typeof value === 'number' && Number.isFinite(value)
    ? new Date(value)
    : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function resolveTimeZone(rawTimeZone) {
  const candidate = typeof rawTimeZone === 'string' ? rawTimeZone.trim() : '';
  if (candidate && candidate.toLowerCase() !== 'auto') {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: candidate });
      return candidate;
    } catch (_) {
      // Fall through to runtime default time zone.
    }
  }
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved) return resolved;
  } catch (_) {}
  return 'UTC';
}

function getZonedDateParts(ms, timeZone = '') {
  const safeMs = typeof ms === 'number' && Number.isFinite(ms) ? ms : Date.now();
  const resolvedTz = resolveTimeZone(timeZone);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: resolvedTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const parts = formatter.formatToParts(new Date(safeMs));
  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  let hour = Number(map.hour);
  if (!Number.isFinite(hour) || hour === 24) hour = 0;
  const minute = Number.isFinite(Number(map.minute)) ? Number(map.minute) : 0;
  const second = Number.isFinite(Number(map.second)) ? Number(map.second) : 0;
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const weekday = Object.hasOwn(WEEKDAY_INDEX, map.weekday) ? WEEKDAY_INDEX[map.weekday] : 0;
  return {
    timeZone: resolvedTz,
    year,
    month,
    day,
    weekday,
    hour,
    minute,
    second
  };
}

function addCalendarDays(year, month, day, deltaDays) {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate()
  };
}

function zonedWallTimeToEpochMs(year, month, day, hour, minute, timeZone = '') {
  const resolvedTz = resolveTimeZone(timeZone);
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const p = getZonedDateParts(guess, resolvedTz);
    const actualAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const diff = targetAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

function formatDayKey(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function formatMonthKey(year, month) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

function formatIsoWeekKey(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day));
  const dayNum = d.getUTCDay() || 7; // Mon=1..Sun=7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const isoYear = d.getUTCFullYear();
  const yearStart = Date.UTC(isoYear, 0, 1);
  const weekNo = Math.ceil((((d.getTime() - yearStart) / 86_400_000) + 1) / 7);
  return `${String(isoYear).padStart(4, '0')}-W${String(weekNo).padStart(2, '0')}`;
}

function defaultWindowLabel(windowKind) {
  const key = cleanText(windowKind).toLowerCase();
  if (DEFAULT_WINDOW_LABELS[key]) return DEFAULT_WINDOW_LABELS[key];
  if (!key) return 'Quota';
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function extractWindowUsage(win) {
  if (!isPlainObject(win)) return null;
  let usedPercent = normalizePercent(win.usedPercent);
  let remainingPercent = normalizePercent(win.remainingPercent);

  if (usedPercent === null) {
    const used = Number(win.used);
    const limit = Number(win.limit);
    if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
      usedPercent = normalizePercent((used / limit) * 100);
    }
  }
  if (usedPercent === null && remainingPercent !== null) {
    usedPercent = normalizePercent(100 - remainingPercent);
  }
  if (remainingPercent === null && usedPercent !== null) {
    remainingPercent = normalizePercent(100 - usedPercent);
  }
  if (usedPercent === null || remainingPercent === null) return null;
  return {
    kind: cleanText(win.kind).toLowerCase(),
    label: cleanText(win.label) || defaultWindowLabel(win.kind),
    limitId: cleanText(win.limitId),
    usedPercent,
    remainingPercent,
    resetsAt: normalizeIso(win.resetsAt)
  };
}

function eligibleWindowsForRow(row) {
  const windows = Array.isArray(row?.windows) ? row.windows : [];
  const out = [];
  for (const win of windows) {
    if (!isPlainObject(win)) continue;
    if (cleanText(win.boundaryKind).toLowerCase() === 'expiry') continue;
    if (cleanText(win.metric).toLowerCase() === 'credits') continue;
    const usage = extractWindowUsage(win);
    if (usage) out.push(usage);
  }
  return out;
}

function resolveAccountDisplay(row) {
  const email = cleanText(row?.accountEmail || row?.email);
  const name = cleanText(row?.accountName);
  const label = cleanText(row?.accountLabel);
  const key = cleanText(row?.accountKey);
  return email || name || label || key || 'Account';
}

function resolveAccountCanonicalId(row) {
  const key = cleanText(row?.accountKey).toLowerCase();
  const email = cleanText(row?.accountEmail || row?.email).toLowerCase();
  const name = cleanText(row?.accountName).toLowerCase();
  const label = cleanText(row?.accountLabel).toLowerCase();
  const region = cleanText(row?.region).toLowerCase();
  const base = key || email || name || label || 'default';
  return region ? `${base}:${region}` : base;
}

function isSameAccountIdentity(event, row) {
  const eventKey = cleanText(event?.accountKey).toLowerCase();
  const rowKey = cleanText(row?.accountKey).toLowerCase();
  const eventEmail = cleanText(event?.accountEmail || event?.email).toLowerCase();
  const rowEmail = cleanText(row?.accountEmail || row?.email).toLowerCase();

  if (eventKey && rowKey && eventKey === rowKey) {
    const eventRegion = cleanText(event?.region).toLowerCase();
    const rowRegion = cleanText(row?.region).toLowerCase();
    if (eventRegion && rowRegion && eventRegion !== rowRegion) return false;
    return true;
  }
  if (eventEmail && rowEmail && eventEmail === rowEmail) {
    return true;
  }
  if ((eventKey && rowKey && eventKey !== rowKey) || (eventEmail && rowEmail && eventEmail !== rowEmail)) {
    return false;
  }

  const eventFallback = cleanText(event?.accountName || event?.accountLabel).toLowerCase() || 'default';
  const rowFallback = cleanText(row?.accountName || row?.accountLabel).toLowerCase() || 'default';
  return eventFallback === rowFallback;
}

function modelFamilyPrefix(label) {
  const lower = cleanText(label).toLowerCase();
  if (lower.startsWith('gemini ')) return 'gemini';
  if (lower.startsWith('claude/gpt ')) return 'claude/gpt';
  return '';
}

function selectCandidateWindow(windows, event) {
  if (!Array.isArray(windows) || windows.length === 0) return null;
  const eventKind = cleanText(event?.windowKind).toLowerCase();
  const eventLimitId = cleanText(event?.limitId).toLowerCase();
  const eventLabel = cleanText(event?.windowLabel).toLowerCase();
  const eventFamily = modelFamilyPrefix(eventLabel);

  let pool = windows;
  if (eventFamily) {
    const familyMatches = windows.filter((win) => modelFamilyPrefix(win.label) === eventFamily);
    if (familyMatches.length > 0) pool = familyMatches;
  }
  if (eventKind) {
    const matchingKind = pool.filter((win) => win.kind === eventKind);
    if (matchingKind.length > 0) {
      pool = matchingKind;
      if (eventLimitId) {
        const byLimitId = matchingKind.filter((win) => win.limitId.toLowerCase() === eventLimitId);
        if (byLimitId.length > 0) pool = byLimitId;
      } else if (eventLabel) {
        const byLabel = matchingKind.filter((win) => win.label.toLowerCase() === eventLabel);
        if (byLabel.length > 0) pool = byLabel;
      }
    }
  }

  let best = null;
  for (const win of pool) {
    if (!best || win.remainingPercent > best.remainingPercent) {
      best = win;
    }
  }
  return best;
}

function findBestAlternateAccount(limits, event) {
  if (!isPlainObject(limits) || !Array.isArray(limits.providers) || !isPlainObject(event)) {
    return null;
  }
  const eventProvider = cleanText(event.provider).toLowerCase();
  if (!eventProvider) return null;

  const explicitRem = normalizePercent(event.remainingPercent);
  const currentUsed = normalizePercent(event.currentUsedPercent);
  const eventRemaining = explicitRem !== null
    ? explicitRem
    : (currentUsed !== null ? normalizePercent(100 - currentUsed) : null);

  let best = null;
  for (const row of limits.providers) {
    if (!isPlainObject(row)) continue;
    if (cleanText(row.status).toLowerCase() !== 'ok') continue;
    const rowProvider = cleanText(row.provider).toLowerCase();
    if (rowProvider !== eventProvider) continue;
    if (isSameAccountIdentity(event, row)) continue;

    const windows = eligibleWindowsForRow(row);
    const chosen = selectCandidateWindow(windows, event);
    if (!chosen) continue;
    if (!(chosen.remainingPercent > 0)) continue;
    if (eventRemaining !== null && !(chosen.remainingPercent > eventRemaining)) continue;

    const candidate = {
      provider: rowProvider,
      accountKey: cleanText(row.accountKey),
      accountEmail: cleanText(row.accountEmail || row.email),
      accountName: cleanText(row.accountName),
      accountLabel: cleanText(row.accountLabel),
      accountDisplay: resolveAccountDisplay(row),
      windowLabel: chosen.label,
      remainingPercent: chosen.remainingPercent,
      usedPercent: chosen.usedPercent,
      resetsAt: chosen.resetsAt
    };

    if (
      !best
      || candidate.remainingPercent > best.remainingPercent
      || (
        candidate.remainingPercent === best.remainingPercent
        && candidate.accountDisplay.localeCompare(best.accountDisplay) < 0
      )
    ) {
      best = candidate;
    }
  }

  return best;
}

function findBestAccountPerProvider(limits) {
  const result = {};
  if (!isPlainObject(limits) || !Array.isArray(limits.providers)) return result;

  const grouped = new Map();
  for (const row of limits.providers) {
    if (!isPlainObject(row)) continue;
    if (cleanText(row.status).toLowerCase() !== 'ok') continue;
    const provider = cleanText(row.provider).toLowerCase();
    if (!provider || UNSAFE_KEYS.has(provider)) continue;

    if (!grouped.has(provider)) grouped.set(provider, new Map());
    const accountsMap = grouped.get(provider);
    const accountId = resolveAccountCanonicalId(row);
    if (!accountsMap.has(accountId)) {
      accountsMap.set(accountId, row);
    }
  }

  for (const [provider, accountsMap] of grouped.entries()) {
    if (accountsMap.size < 2) continue;
    const accountCount = accountsMap.size;
    let best = null;

    for (const row of accountsMap.values()) {
      const windows = eligibleWindowsForRow(row);
      if (windows.length === 0) continue;
      let worstUsed = 0;
      for (const win of windows) {
        if (win.usedPercent > worstUsed) worstUsed = win.usedPercent;
      }
      const worstUsedPercent = round2(worstUsed);
      const remainingPercent = round2(Math.max(0, 100 - worstUsedPercent));
      const candidate = {
        accountKey: cleanText(row.accountKey),
        accountDisplay: resolveAccountDisplay(row),
        remainingPercent,
        worstUsedPercent,
        accountCount
      };
      if (
        !best
        || candidate.remainingPercent > best.remainingPercent
        || (
          candidate.remainingPercent === best.remainingPercent
          && candidate.accountDisplay.localeCompare(best.accountDisplay) < 0
        )
      ) {
        best = candidate;
      }
    }

    if (best) {
      result[provider] = best;
    }
  }

  return result;
}

function parseHhMmToMinutes(value, fallbackMinutes) {
  if (typeof value !== 'string') return fallbackMinutes;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return fallbackMinutes;
  return (Number(match[1]) * 60) + Number(match[2]);
}

function isWithinQuietHours(quietHours, nowMs = Date.now(), timeZone = '') {
  const cfg = isPlainObject(quietHours) ? quietHours : DEFAULT_QUIET_HOURS;
  const mode = cleanText(cfg.mode).toLowerCase() === 'suppress' ? 'suppress' : 'silent';
  if (!cfg.enabled) {
    return { active: false, mode };
  }

  const startMin = parseHhMmToMinutes(cfg.start, 60); // 01:00
  const endMin = parseHhMmToMinutes(cfg.end, 420); // 07:00
  if (startMin === endMin) {
    return { active: false, mode };
  }

  const parts = getZonedDateParts(nowMs, timeZone);
  const currentMin = (parts.hour * 60) + parts.minute;
  const active = startMin < endMin
    ? (currentMin >= startMin && currentMin < endMin)
    : (currentMin >= startMin || currentMin < endMin);

  return { active, mode };
}

function extractPeriodCost(period) {
  if (!isPlainObject(period)) return 0;
  for (const key of ['totalCost', 'costUsd', 'cost_usd', 'cost']) {
    if (Object.hasOwn(period, key)) {
      const n = Number(period[key]);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return 0;
}

function extractPeriodTokens(period) {
  if (!isPlainObject(period)) return 0;
  for (const key of ['totalTokens', 'tokens']) {
    if (Object.hasOwn(period, key)) {
      const n = Number(period[key]);
      if (Number.isFinite(n) && n >= 0) return Math.round(n);
    }
  }
  return 0;
}

function normalizeBudgetState(state) {
  const notifiedCycles = {};
  if (isPlainObject(state) && isPlainObject(state.notifiedCycles)) {
    for (const [key, value] of Object.entries(state.notifiedCycles)) {
      const safeKey = cleanText(key);
      if (!safeKey || UNSAFE_KEYS.has(safeKey)) continue;
      const iso = normalizeIso(value);
      if (iso) notifiedCycles[safeKey] = iso;
    }
  }
  return { notifiedCycles };
}

function pruneBudgetCycles(notifiedCycles, maxEntries = MAX_BUDGET_NOTIFIED_CYCLES) {
  const entries = Object.entries(notifiedCycles);
  if (entries.length <= maxEntries) return notifiedCycles;
  const sorted = entries
    .map(([key, iso], index) => ({
      key,
      iso,
      ms: Date.parse(iso) || 0,
      index
    }))
    .sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.index - b.index));
  const kept = sorted.slice(sorted.length - maxEntries);
  const out = {};
  for (const item of kept) {
    out[item.key] = item.iso;
  }
  return out;
}

function evaluateBudgetAlerts(stats, budgetConfig, budgetState = {}, { nowMs = Date.now(), timeZone = '' } = {}) {
  const nextState = normalizeBudgetState(budgetState);
  const cfg = isPlainObject(budgetConfig) ? budgetConfig : DEFAULT_BUDGET_CONFIG;
  if (!cfg.enabled) {
    return { events: [], nextBudgetState: nextState };
  }

  const dailyCap = Number(cfg.dailyUsd);
  const monthlyCap = Number(cfg.monthlyUsd);
  const warningPercent = Number.isFinite(Number(cfg.warningPercent))
    ? Math.max(1, Math.min(100, Math.round(Number(cfg.warningPercent))))
    : DEFAULT_BUDGET_CONFIG.warningPercent;

  const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const occurredAt = new Date(safeNowMs).toISOString();
  const parts = getZonedDateParts(safeNowMs, timeZone);
  const dayKey = formatDayKey(parts.year, parts.month, parts.day);
  const monthKey = formatMonthKey(parts.year, parts.month);

  const todayPeriod = stats?.periods?.today || stats?.today || null;
  const monthPeriod = stats?.periods?.month || stats?.month || null;

  const events = [];

  function checkPeriod(period, dateKey, spendUsd, capUsd) {
    if (!Number.isFinite(capUsd) || capUsd <= 0) return;
    if (!Number.isFinite(spendUsd) || spendUsd <= 0) return;
    const rawPercent = (spendUsd / capUsd) * 100;
    const usedPercent = Math.round(rawPercent * 10) / 10;
    const exhaustedKey = `budget:${period}:${dateKey}:100`;
    const warningKey = `budget:${period}:${dateKey}:${warningPercent}`;

    if (spendUsd >= capUsd) {
      if (!Object.hasOwn(nextState.notifiedCycles, exhaustedKey)) {
        nextState.notifiedCycles[exhaustedKey] = occurredAt;
        if (warningPercent < 100 && !Object.hasOwn(nextState.notifiedCycles, warningKey)) {
          nextState.notifiedCycles[warningKey] = occurredAt;
        }
        events.push({
          id: exhaustedKey,
          cycleKey: exhaustedKey,
          event: 'budget',
          period,
          severity: 'exhausted',
          thresholdPercent: 100,
          spendUsd: round2(spendUsd),
          budgetUsd: round2(capUsd),
          usedPercent,
          provider: 'quotapulse',
          providerLabel: 'QuotaPulse',
          occurredAt
        });
      }
      return;
    }

    if (warningPercent < 100 && rawPercent >= warningPercent) {
      if (
        !Object.hasOwn(nextState.notifiedCycles, warningKey)
        && !Object.hasOwn(nextState.notifiedCycles, exhaustedKey)
      ) {
        nextState.notifiedCycles[warningKey] = occurredAt;
        events.push({
          id: warningKey,
          cycleKey: warningKey,
          event: 'budget',
          period,
          severity: 'warning',
          thresholdPercent: warningPercent,
          spendUsd: round2(spendUsd),
          budgetUsd: round2(capUsd),
          usedPercent,
          provider: 'quotapulse',
          providerLabel: 'QuotaPulse',
          occurredAt
        });
      }
    }
  }

  checkPeriod('daily', dayKey, extractPeriodCost(todayPeriod), dailyCap);
  checkPeriod('monthly', monthKey, extractPeriodCost(monthPeriod), monthlyCap);

  nextState.notifiedCycles = pruneBudgetCycles(nextState.notifiedCycles, MAX_BUDGET_NOTIFIED_CYCLES);
  return { events, nextBudgetState: nextState };
}

function currentDigestKey(digestConfig, nowMs = Date.now(), timeZone = '') {
  const cfg = isPlainObject(digestConfig) ? digestConfig : DEFAULT_DIGEST_CONFIG;
  const frequency = cleanText(cfg.frequency).toLowerCase() === 'weekly' ? 'weekly' : 'daily';
  const parts = getZonedDateParts(nowMs, timeZone);
  if (frequency === 'weekly') {
    return `weekly:${formatIsoWeekKey(parts.year, parts.month, parts.day)}`;
  }
  return `daily:${formatDayKey(parts.year, parts.month, parts.day)}`;
}

function nextDigestTimeMs(digestConfig, lastSentKey = '', nowMs = Date.now(), timeZone = '') {
  const cfg = isPlainObject(digestConfig) ? digestConfig : DEFAULT_DIGEST_CONFIG;
  if (!cfg.enabled) return null;

  const frequency = cleanText(cfg.frequency).toLowerCase() === 'weekly' ? 'weekly' : 'daily';
  const targetHour = Number.isFinite(Number(cfg.hour))
    ? Math.max(0, Math.min(23, Math.round(Number(cfg.hour))))
    : DEFAULT_DIGEST_CONFIG.hour;
  const targetDow = Number.isFinite(Number(cfg.dayOfWeek))
    ? Math.max(0, Math.min(6, Math.round(Number(cfg.dayOfWeek))))
    : DEFAULT_DIGEST_CONFIG.dayOfWeek;

  const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const parts = getZonedDateParts(safeNowMs, timeZone);
  const resolvedTz = parts.timeZone;
  const curKey = currentDigestKey({ frequency }, safeNowMs, resolvedTz);
  const alreadySent = cleanText(lastSentKey) === curKey;

  if (frequency === 'daily') {
    if (alreadySent) {
      const tomorrow = addCalendarDays(parts.year, parts.month, parts.day, 1);
      return zonedWallTimeToEpochMs(tomorrow.year, tomorrow.month, tomorrow.day, targetHour, 0, resolvedTz);
    }
    return zonedWallTimeToEpochMs(parts.year, parts.month, parts.day, targetHour, 0, resolvedTz);
  }

  // Weekly digest aligned with ISO-8601 week boundaries (Mon=1..Sun=7).
  const curIsoDow = parts.weekday === 0 ? 7 : parts.weekday;
  const targetIsoDow = targetDow === 0 ? 7 : targetDow;
  const deltaDays = targetIsoDow - curIsoDow;
  const thisWeekDate = addCalendarDays(parts.year, parts.month, parts.day, deltaDays);
  if (alreadySent) {
    const nextWeekDate = addCalendarDays(thisWeekDate.year, thisWeekDate.month, thisWeekDate.day, 7);
    return zonedWallTimeToEpochMs(nextWeekDate.year, nextWeekDate.month, nextWeekDate.day, targetHour, 0, resolvedTz);
  }
  return zonedWallTimeToEpochMs(thisWeekDate.year, thisWeekDate.month, thisWeekDate.day, targetHour, 0, resolvedTz);
}

function resolveToolLabel(id) {
  const key = cleanText(id).toLowerCase();
  if (!key) return 'Unknown';
  if (LIMIT_PROVIDER_LABELS[key]) return LIMIT_PROVIDER_LABELS[key];
  if (EXTRA_TOOL_LABELS[key]) return EXTRA_TOOL_LABELS[key];
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function aggregateTopTools(period, limit = 4) {
  if (!isPlainObject(period)) return [];
  const tokenMap = isPlainObject(period.clients) ? period.clients : {};
  const costMap = isPlainObject(period.clientCosts) ? period.clientCosts : {};
  const ids = new Set([...Object.keys(tokenMap), ...Object.keys(costMap)]);
  const list = [];

  for (const rawId of ids) {
    const id = cleanText(rawId).toLowerCase();
    if (!id || UNSAFE_KEYS.has(id)) continue;
    const rawTok = tokenMap[rawId];
    const rawCost = costMap[rawId];
    let tokens = 0;
    let costUsd = 0;
    if (isPlainObject(rawTok)) {
      tokens = extractPeriodTokens(rawTok);
      costUsd = extractPeriodCost(rawTok);
    } else {
      const parsedTok = Number(rawTok);
      if (Number.isFinite(parsedTok) && parsedTok > 0) tokens = Math.round(parsedTok);
    }
    if (rawCost !== undefined) {
      const parsedCost = Number(rawCost);
      if (Number.isFinite(parsedCost) && parsedCost >= 0) costUsd = parsedCost;
    }
    if (tokens <= 0 && costUsd <= 0) continue;
    list.push({
      id,
      label: resolveToolLabel(id),
      tokens,
      costUsd: round4(costUsd)
    });
  }

  list.sort((a, b) => (
    b.tokens !== a.tokens
      ? b.tokens - a.tokens
      : (b.costUsd !== a.costUsd ? b.costUsd - a.costUsd : a.id.localeCompare(b.id))
  ));
  return list.slice(0, limit);
}

function aggregateTopModels(period, limit = 4) {
  if (!isPlainObject(period)) return [];
  const tokenMap = isPlainObject(period.models) ? period.models : {};
  const costMap = isPlainObject(period.modelCosts) ? period.modelCosts : {};
  const names = new Set([...Object.keys(tokenMap), ...Object.keys(costMap)]);
  const list = [];

  for (const rawName of names) {
    const model = cleanText(rawName);
    if (!model || UNSAFE_KEYS.has(model)) continue;
    const rawTok = tokenMap[rawName];
    const rawCost = costMap[rawName];
    let tokens = 0;
    let costUsd = 0;
    if (isPlainObject(rawTok)) {
      tokens = extractPeriodTokens(rawTok);
      costUsd = extractPeriodCost(rawTok);
    } else {
      const parsedTok = Number(rawTok);
      if (Number.isFinite(parsedTok) && parsedTok > 0) tokens = Math.round(parsedTok);
    }
    if (rawCost !== undefined) {
      const parsedCost = Number(rawCost);
      if (Number.isFinite(parsedCost) && parsedCost >= 0) costUsd = parsedCost;
    }
    if (tokens <= 0 && costUsd <= 0) continue;
    list.push({
      model,
      tokens,
      costUsd: round4(costUsd)
    });
  }

  list.sort((a, b) => (
    b.tokens !== a.tokens
      ? b.tokens - a.tokens
      : (b.costUsd !== a.costUsd ? b.costUsd - a.costUsd : a.model.localeCompare(b.model))
  ));
  return list.slice(0, limit);
}

function buildQuotaSnapshot(limits) {
  const snapshot = [];
  if (!isPlainObject(limits) || !Array.isArray(limits.providers)) return snapshot;

  for (const row of limits.providers) {
    if (!isPlainObject(row)) continue;
    if (cleanText(row.status).toLowerCase() !== 'ok') continue;
    const provider = cleanText(row.provider).toLowerCase();
    if (!provider) continue;
    const windows = eligibleWindowsForRow(row);
    if (windows.length === 0) continue;

    let worst = windows[0];
    for (const win of windows) {
      if (win.usedPercent > worst.usedPercent) worst = win;
    }

    snapshot.push({
      provider,
      providerLabel: LIMIT_PROVIDER_LABELS[provider] || resolveToolLabel(provider),
      accountDisplay: resolveAccountDisplay(row),
      windowLabel: worst.label,
      usedPercent: worst.usedPercent,
      remainingPercent: worst.remainingPercent,
      resetsAt: worst.resetsAt
    });
  }

  snapshot.sort((a, b) => (
    b.usedPercent !== a.usedPercent
      ? b.usedPercent - a.usedPercent
      : a.providerLabel.localeCompare(b.providerLabel)
  ));
  return snapshot;
}

function buildDigestReport(stats, limits, options = {}) {
  const frequency = cleanText(options?.frequency).toLowerCase() === 'weekly' ? 'weekly' : 'daily';
  const nowMs = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
    ? options.nowMs
    : Date.now();
  const timeZone = typeof options?.timeZone === 'string' ? options.timeZone : '';
  const effectiveLimits = isPlainObject(limits) ? limits : (isPlainObject(stats?.limits) ? stats.limits : null);

  const todayPeriod = stats?.periods?.today || stats?.today || null;
  const monthPeriod = stats?.periods?.month || stats?.month || null;
  const breakdownPeriod = frequency === 'weekly'
    ? (stats?.periods?.week || monthPeriod || todayPeriod)
    : todayPeriod;

  return {
    frequency,
    periodKey: currentDigestKey({ frequency }, nowMs, timeZone),
    generatedAt: new Date(nowMs).toISOString(),
    today: {
      totalTokens: extractPeriodTokens(todayPeriod),
      costUsd: round4(extractPeriodCost(todayPeriod))
    },
    month: {
      totalTokens: extractPeriodTokens(monthPeriod),
      costUsd: round4(extractPeriodCost(monthPeriod))
    },
    topTools: aggregateTopTools(breakdownPeriod, 4),
    topModels: aggregateTopModels(breakdownPeriod, 4),
    quotaSnapshot: buildQuotaSnapshot(effectiveLimits),
    bestAccountByProvider: findBestAccountPerProvider(effectiveLimits)
  };
}

function sanitizeHistoryValue(value, depth = 0) {
  if (depth > 4) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 20)
      .map((item) => sanitizeHistoryValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [rawKey, rawVal] of Object.entries(value)) {
      const key = cleanText(rawKey);
      if (!key || UNSAFE_KEYS.has(key) || SECRET_KEY_RE.test(key)) continue;
      const sanitized = sanitizeHistoryValue(rawVal, depth + 1);
      if (sanitized !== undefined) out[key] = sanitized;
    }
    return out;
  }
  return undefined;
}

function appendAlertHistory(history, entry, maxEntries = DEFAULT_MAX_HISTORY_ENTRIES) {
  const cap = Number.isFinite(Number(maxEntries))
    ? Math.max(1, Math.floor(Number(maxEntries)))
    : DEFAULT_MAX_HISTORY_ENTRIES;
  const existing = Array.isArray(history)
    ? history
      .filter((item) => isPlainObject(item))
      .map((item) => sanitizeHistoryValue(item))
    : [];
  if (!isPlainObject(entry)) {
    return existing.slice(0, cap);
  }
  const cleanEntry = sanitizeHistoryValue(entry);
  return [cleanEntry, ...existing].slice(0, cap);
}

function buildResetTimeline(limits, options = {}) {
  const nowMs = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
    ? options.nowMs
    : Date.now();
  const horizonHours = Number.isFinite(Number(options?.horizonHours)) && Number(options.horizonHours) > 0
    ? Math.min(168, Number(options.horizonHours))
    : 24;
  const horizonMs = horizonHours * 3_600_000;
  const entries = [];
  const providers = Array.isArray(limits?.providers) ? limits.providers : [];

  for (const row of providers) {
    if (!isPlainObject(row) || cleanText(row.status).toLowerCase() !== 'ok') continue;
    const provider = cleanText(row.provider).toLowerCase();
    if (!provider) continue;
    const providerLabel = LIMIT_PROVIDER_LABELS[provider] || resolveToolLabel(provider);
    const accountDisplay = resolveAccountDisplay(row);
    const windows = eligibleWindowsForRow(row);
    for (const win of windows) {
      if (!win.resetsAt) continue;
      const resetsAtMs = Date.parse(win.resetsAt);
      if (!Number.isFinite(resetsAtMs) || resetsAtMs <= nowMs || resetsAtMs > nowMs + horizonMs) {
        continue;
      }
      const resetsInMinutes = Math.max(1, Math.round((resetsAtMs - nowMs) / 60_000));
      const offsetPercent = round2(Math.max(0, Math.min(100, ((resetsAtMs - nowMs) / horizonMs) * 100)));
      const status = win.usedPercent >= 100 ? 'exhausted' : (win.usedPercent >= 80 ? 'warning' : 'ok');
      entries.push({
        provider,
        providerLabel,
        accountDisplay,
        windowLabel: win.label,
        usedPercent: win.usedPercent,
        remainingPercent: win.remainingPercent,
        resetsAt: win.resetsAt,
        resetsAtMs,
        resetsInMinutes,
        offsetPercent,
        status
      });
    }
  }

  entries.sort((a, b) => (
    a.resetsAtMs !== b.resetsAtMs
      ? a.resetsAtMs - b.resetsAtMs
      : a.providerLabel.localeCompare(b.providerLabel)
  ));
  return entries;
}

function formatPeakHourWindow(startHour) {
  const fmt = (h) => {
    const normalized = ((h % 24) + 24) % 24;
    if (normalized === 0) return '12 AM';
    if (normalized < 12) return `${normalized} AM`;
    if (normalized === 12) return '12 PM';
    return `${normalized - 12} PM`;
  };
  return `${fmt(startHour)} – ${fmt(startHour + 3)}`;
}

function buildWeeklyCodingInsights(stats, history, options = {}) {
  const nowMs = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
    ? options.nowMs
    : Date.now();
  const timeZone = typeof options?.timeZone === 'string' ? options.timeZone : '';
  const daily = Array.isArray(history?.daily) ? history.daily : [];
  const last7 = daily.slice(-7);

  let weekTokens = 0;
  let weekCostUsd = 0;
  let activeDays = 0;
  const clientTotals = {};
  const modelTotals = {};

  for (const day of last7) {
    if (!isPlainObject(day)) continue;
    const tok = Number(day.tokens || 0);
    const cost = Number(day.cost || 0);
    if (Number.isFinite(tok) && tok > 0) {
      weekTokens += Math.round(tok);
      activeDays += 1;
    }
    if (Number.isFinite(cost) && cost > 0) {
      weekCostUsd += cost;
    }
    if (isPlainObject(day.perClient)) {
      for (const [k, v] of Object.entries(day.perClient)) {
        const id = cleanText(k).toLowerCase() === 'antigravity-cli' ? 'antigravity' : cleanText(k).toLowerCase();
        if (!id || UNSAFE_KEYS.has(id)) continue;
        const tVal = Number(isPlainObject(v) ? v.tokens : v) || 0;
        const cVal = Number(isPlainObject(v) ? v.cost : 0) || 0;
        if (!clientTotals[id]) clientTotals[id] = { id, label: resolveToolLabel(id), tokens: 0, costUsd: 0 };
        clientTotals[id].tokens += tVal;
        clientTotals[id].costUsd += cVal;
      }
    }
    if (isPlainObject(day.perModel)) {
      for (const [k, v] of Object.entries(day.perModel)) {
        const model = cleanText(k);
        if (!model || UNSAFE_KEYS.has(model)) continue;
        const tVal = Number(isPlainObject(v) ? v.tokens : v) || 0;
        const cVal = Number(isPlainObject(v) ? v.cost : 0) || 0;
        if (!modelTotals[model]) modelTotals[model] = { model, tokens: 0, costUsd: 0 };
        modelTotals[model].tokens += tVal;
        modelTotals[model].costUsd += cVal;
      }
    }
  }

  const weekPeriod = stats?.periods?.week || stats?.periods?.month || stats?.periods?.today || null;
  if (weekTokens === 0 && weekPeriod) {
    weekTokens = extractPeriodTokens(weekPeriod);
    weekCostUsd = extractPeriodCost(weekPeriod);
  }

  const topTools = Object.values(clientTotals)
    .filter((x) => x.tokens > 0 || x.costUsd > 0)
    .sort((a, b) => b.tokens - a.tokens || b.costUsd - a.costUsd);
  const topModels = Object.values(modelTotals)
    .filter((x) => x.tokens > 0 || x.costUsd > 0)
    .sort((a, b) => b.tokens - a.tokens || b.costUsd - a.costUsd);

  const topTool = topTools[0] || aggregateTopTools(weekPeriod, 1)[0] || null;
  const topModel = topModels[0] || aggregateTopModels(weekPeriod, 1)[0] || null;

  // Estimate USD saved via prompt caching from cached read tokens vs uncached input rate.
  const cacheSource = stats?.periods?.week || stats?.periods?.month || stats?.periods?.today || {};
  const cacheReadTokens = Math.max(0, Number(cacheSource?.cacheRead || cacheSource?.cacheReadTokens || 0) || 0);
  const inputTokens = Math.max(0, Number(cacheSource?.input || cacheSource?.inputTokens || 0) || 0);
  const cacheDenom = inputTokens + cacheReadTokens;
  const cacheHitRatePercent = cacheDenom > 0 ? round2((cacheReadTokens / cacheDenom) * 100) : 0;
  // Standard prompt cache reads are ~90% cheaper than full input tokens. Estimate savings
  // conservatively using a blended $/token rate bounded to realistic input pricing ($0.50–$6/1M).
  const sourceCost = extractPeriodCost(cacheSource);
  const sourceTotalTokens = extractPeriodTokens(cacheSource);
  const uncachedTokens = Math.max(1, sourceTotalTokens - cacheReadTokens * 0.9);
  const blendedPerToken = sourceCost > 0 && uncachedTokens > 0
    ? Math.max(0.5e-6, Math.min(6e-6, sourceCost / uncachedTokens))
    : 2.5e-6;
  const estimatedCacheSavingsUsd = cacheReadTokens > 0
    ? round4(cacheReadTokens * blendedPerToken * 0.9)
    : 0;

  // Compute Peak Coding Hours (3-hour sliding window across 24 local hours) from session timestamps.
  const hourlyBuckets = new Array(24).fill(0);
  const sessionSources = [
    stats?.periods?.week?.sessions,
    stats?.periods?.month?.sessions,
    stats?.periods?.today?.sessions
  ];
  const seenSessions = new Set();
  const sevenDaysAgoMs = nowMs - 7 * 86_400_000;
  for (const map of sessionSources) {
    if (!isPlainObject(map)) continue;
    for (const [key, session] of Object.entries(map)) {
      if (!isPlainObject(session) || seenSessions.has(key)) continue;
      const rawTs = session.lastActivityAt || session.updatedAt || session.startedAt || session.timestamp;
      const tsMs = typeof rawTs === 'number' ? rawTs : Date.parse(String(rawTs || ''));
      if (!Number.isFinite(tsMs) || tsMs < sevenDaysAgoMs || tsMs > nowMs + 86_400_000) continue;
      seenSessions.add(key);
      const weight = Math.max(1, Number(session.totalTokens || session.tokens || 1) || 1);
      const zoned = getZonedDateParts(tsMs, timeZone);
      if (zoned.hour >= 0 && zoned.hour < 24) {
        hourlyBuckets[zoned.hour] += weight;
      }
    }
  }

  let peakStartHour = -1;
  let peakWindowWeight = 0;
  for (let h = 0; h < 24; h += 1) {
    const windowSum = hourlyBuckets[h] + hourlyBuckets[(h + 1) % 24] + hourlyBuckets[(h + 2) % 24];
    if (windowSum > peakWindowWeight) {
      peakWindowWeight = windowSum;
      peakStartHour = h;
    }
  }

  return {
    weekTokens: Math.round(weekTokens),
    weekCostUsd: round4(weekCostUsd),
    activeDays,
    topTool,
    topModel,
    cacheReadTokens: Math.round(cacheReadTokens),
    cacheHitRatePercent,
    estimatedCacheSavingsUsd,
    peakStartHour,
    peakHoursLabel: peakStartHour >= 0 ? formatPeakHourWindow(peakStartHour) : '',
    hourlyBuckets
  };
}

module.exports = {
  DEFAULT_MAX_HISTORY_ENTRIES,
  MAX_BUDGET_NOTIFIED_CYCLES,
  ROTATION_INTENSITIES,
  appendAlertHistory,
  buildDigestReport,
  buildResetTimeline,
  buildRotationPlan,
  buildWeeklyCodingInsights,
  currentDigestKey,
  evaluateBudgetAlerts,
  findBestAccountPerProvider,
  findBestAlternateAccount,
  formatClockTime,
  formatShiftRange,
  isWithinQuietHours,
  nextDigestTimeMs
};
