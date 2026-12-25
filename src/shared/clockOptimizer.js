'use strict';

// 5-Hour Rolling Clock Optimizer — computes optimal staggered window start times
// across multiple AI accounts to maximize usable rolling cycles inside a developer's
// workday without hacks. Pure, deterministic, Worker-safe (zero Node built-ins).

const {
  buildRotationPlan,
  formatClockTime
} = require('./rotationPlanner');

function resolveTimeZone(rawTimeZone) {
  const candidate = typeof rawTimeZone === 'string' ? rawTimeZone.trim() : '';
  if (candidate && candidate.toLowerCase() !== 'auto') {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: candidate });
      return candidate;
    } catch (_) {}
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch (_) {
    return 'UTC';
  }
}

const DEFAULT_WORK_START_HOUR = 10;
const DEFAULT_WORK_END_HOUR = 24;
const DEFAULT_WINDOW_HOURS = 5;
const DEFAULT_PRE_PRIME_HOURS = 2;

function clampHour(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(24, Math.round(num * 2) / 2));
}

function normalizeWorkday(startHour, endHour) {
  const start = clampHour(startHour, DEFAULT_WORK_START_HOUR);
  let end = clampHour(endHour, DEFAULT_WORK_END_HOUR);
  if (end === start) end = (start + 12) % 24 || 24;
  const durationHours = end > start ? (end - start) : ((24 - start) + end);
  return {
    startHour: start,
    endHour: end,
    durationHours: Math.max(2, Math.min(24, durationHours)),
    wrapsMidnight: end < start
  };
}

function formatHourAmPm(hour24) {
  const normalized = ((Number(hour24) % 24) + 24) % 24;
  const totalMinutes = Math.round(normalized * 60);
  const h24 = Math.floor(totalMinutes / 60) % 24;
  const mins = totalMinutes % 60;
  const suffix = h24 >= 12 ? 'PM' : 'AM';
  const h12 = (h24 % 12) || 12;
  return `${h12}:${String(mins).padStart(2, '0')} ${suffix}`;
}

function extractRollingAccounts(limits, nowMs = Date.now()) {
  const plan = buildRotationPlan(limits, { nowMs, horizonHours: 12 });
  if (Array.isArray(plan.accounts) && plan.accounts.length > 0) {
    return plan.accounts.map((acct) => ({
      id: acct.id,
      provider: acct.provider,
      shortLabel: acct.shortLabel,
      displayLabel: acct.displayLabel,
      accountDisplay: acct.accountDisplay,
      remainingPct: acct.remainingPct,
      resetsAtMs: acct.resetsAtMs,
      windowMinutes: acct.windowMinutes || (DEFAULT_WINDOW_HOURS * 60),
      color: acct.color
    }));
  }
  return [];
}

function buildClockStrategy(limits, options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const timeZone = resolveTimeZone(options.timeZone);
  const workday = normalizeWorkday(options.workStartHour, options.workEndHour);
  const windowHours = Math.max(1, Math.min(24, Number(options.windowHours) || DEFAULT_WINDOW_HOURS));
  const prePrimeHours = Math.max(0.5, Math.min(windowHours - 1, Number(options.prePrimeHours) || DEFAULT_PRE_PRIME_HOURS));

  const liveAccounts = extractRollingAccounts(limits, nowMs);
  const explicitCount = Number(options.accountCount);
  const accounts = liveAccounts.length > 0
    ? liveAccounts
    : Array.from({ length: Math.max(1, Math.min(8, Number.isFinite(explicitCount) && explicitCount >= 1 ? Math.floor(explicitCount) : 2)) }, (_, idx) => ({
        id: `slot-${idx + 1}`,
        provider: 'account',
        shortLabel: `Account #${idx + 1}`,
        displayLabel: `Account #${idx + 1}`,
        accountDisplay: '',
        remainingPct: 100,
        resetsAtMs: null,
        windowMinutes: windowHours * 60,
        color: '#34d399'
      }));

  const n = accounts.length;
  const staggerHours = Math.round((windowHours / Math.max(1, n)) * 2) / 2;

  // Naive baseline: all accounts triggered together at workday start -> each account
  // completes floor(durationHours / windowHours) + 1 partial cycle, all expiring at once.
  const naiveFullCyclesPerAccount = Math.max(1, Math.ceil(workday.durationHours / windowHours));
  const naiveTotalCycles = naiveFullCyclesPerAccount * n;

  // Optimal staggered & pre-primed schedule:
  // Account 0 primes `prePrimeHours` before workday start so its first window resets
  // early into the session (unlocking an extra usable window inside the workday).
  // Remaining accounts stagger by `windowHours / N` so a fresh 100% reset lands evenly.
  const schedule = [];
  let optimalTotalCycles = 0;

  for (let i = 0; i < n; i += 1) {
    const acct = accounts[i];
    const acctWinHours = Math.max(1, Math.round((acct.windowMinutes || (windowHours * 60)) / 60));
    const offsetFromWorkStart = i === 0
      ? -Math.min(prePrimeHours, Math.max(1, acctWinHours - 2))
      : Math.round(((i * acctWinHours) / n) * 2) / 2;
    const primeHour = ((workday.startHour + offsetFromWorkStart) % 24 + 24) % 24;

    // Count how many distinct rolling windows overlap the active workday [start, start + duration].
    const windows = [];
    let cursorOffset = offsetFromWorkStart;
    while (cursorOffset < workday.durationHours) {
      const winEndOffset = cursorOffset + acctWinHours;
      const activeStart = Math.max(0, cursorOffset);
      const activeEnd = Math.min(workday.durationHours, winEndOffset);
      if (activeEnd - activeStart >= 0.5) {
        const resetHour = ((workday.startHour + winEndOffset) % 24 + 24) % 24;
        windows.push({
          cycleIndex: windows.length + 1,
          startHour: ((workday.startHour + cursorOffset) % 24 + 24) % 24,
          resetHour,
          startLabel: formatHourAmPm(workday.startHour + cursorOffset),
          resetLabel: formatHourAmPm(workday.startHour + winEndOffset),
          usableHours: Math.round((activeEnd - activeStart) * 10) / 10
        });
      }
      cursorOffset = winEndOffset;
    }

    optimalTotalCycles += windows.length;
    const isFreshNow = acct.remainingPct >= 99.5 && !acct.resetsAtMs;
    const activeResetLabel = acct.resetsAtMs && acct.resetsAtMs > nowMs
      ? formatClockTime(acct.resetsAtMs, timeZone)
      : '';

    let liveAction;
    if (acct.resetsAtMs && acct.resetsAtMs > nowMs) {
      liveAction = `Clock running — resets at ${activeResetLabel} (${Math.round(acct.remainingPct)}% left)`;
    } else if (isFreshNow) {
      liveAction = i === 0
        ? `Ready — prime with 1 prompt at ${formatHourAmPm(primeHour)} to unlock early reset`
        : `Hold fresh until ${formatHourAmPm(primeHour)} (stagger +${offsetFromWorkStart}h)`;
    } else {
      liveAction = `Prime at ${formatHourAmPm(primeHour)} (${acctWinHours}h cycle)`;
    }

    schedule.push({
      id: acct.id,
      provider: acct.provider,
      shortLabel: acct.shortLabel,
      displayLabel: acct.displayLabel,
      accountDisplay: acct.accountDisplay,
      color: acct.color,
      windowHours: acctWinHours,
      primeHour,
      primeLabel: formatHourAmPm(primeHour),
      firstResetLabel: formatHourAmPm(primeHour + acctWinHours),
      cyclesInWorkday: windows.length,
      windows,
      liveAction,
      remainingPct: acct.remainingPct
    });
  }

  // Also credit uninterrupted stagger efficiency (zero simultaneous cooldown dead-zones).
  const staggerBonus = n >= 2 ? 0.15 : 0;
  const rawGain = naiveTotalCycles > 0 ? (optimalTotalCycles / naiveTotalCycles) : 1;
  const capacityMultiplier = Math.round(Math.max(1, rawGain + staggerBonus) * 100) / 100;
  const resetCadenceHours = Math.round((windowHours / Math.max(1, n)) * 10) / 10;

  return {
    generatedAt: new Date(nowMs).toISOString(),
    timeZone,
    workday: {
      startHour: workday.startHour,
      endHour: workday.endHour,
      startLabel: formatHourAmPm(workday.startHour),
      endLabel: formatHourAmPm(workday.endHour),
      durationHours: workday.durationHours,
      wrapsMidnight: workday.wrapsMidnight
    },
    windowHours,
    accountCount: n,
    staggerHours,
    resetCadenceHours,
    naiveTotalCycles,
    optimalTotalCycles,
    extraCyclesUnlocked: Math.max(0, optimalTotalCycles - naiveTotalCycles),
    capacityMultiplier,
    schedule
  };
}

module.exports = {
  DEFAULT_PRE_PRIME_HOURS,
  DEFAULT_WINDOW_HOURS,
  DEFAULT_WORK_END_HOUR,
  DEFAULT_WORK_START_HOUR,
  buildClockStrategy,
  formatHourAmPm,
  normalizeWorkday
};
