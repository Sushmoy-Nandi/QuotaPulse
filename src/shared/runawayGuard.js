'use strict';

// Runaway Loop / AFK Burn Guardrail — detects sudden anomalous quota drops or
// token-burn velocity spikes (especially while the user is AFK/idle) so stuck
// coding agents can be stopped before exhausting 5-hour or weekly quotas.
// Pure, deterministic, Worker-safe (zero Node built-ins).

const { buildResetEvent } = require('./notifications/payload');

const RUNAWAY_STATE_VERSION = 1;
const DEFAULT_RUNAWAY_WINDOW_MINUTES = 10;
const DEFAULT_RUNAWAY_DROP_PERCENT = 20;
const DEFAULT_RUNAWAY_AFK_DROP_PERCENT = 15;
const DEFAULT_RUNAWAY_IDLE_SECONDS = 180;
const DEFAULT_RUNAWAY_TOKEN_SPIKE_MULTIPLIER = 3;
const DEFAULT_RUNAWAY_MIN_TOKENS = 250_000;
const DEFAULT_RUNAWAY_AFK_MIN_TOKENS = 150_000;
const DEFAULT_RUNAWAY_COOLDOWN_MINUTES = 30;
const MAX_SAMPLES_PER_KEY = 24;
const MAX_COOLDOWN_KEYS = 200;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function cleanText(v) {
  return String(v === null || v === undefined ? '' : v).trim();
}

function finiteNumber(v, fallback = null) {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function emptyRunawayGuardState() {
  return {
    version: RUNAWAY_STATE_VERSION,
    quotaSamples: {},
    tokenSamples: [],
    baselineTokensPerMin: 0,
    lastAlertByKey: {}
  };
}

function normalizeRunawayGuardState(raw) {
  const out = emptyRunawayGuardState();
  if (!isPlainObject(raw)) return out;

  if (isPlainObject(raw.quotaSamples)) {
    for (const [key, list] of Object.entries(raw.quotaSamples)) {
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (!Array.isArray(list)) continue;
      const clean = list
        .filter((s) => s && Number.isFinite(Number(s.ts)) && Number.isFinite(Number(s.usedPercent)))
        .slice(-MAX_SAMPLES_PER_KEY)
        .map((s) => ({ ts: Number(s.ts), usedPercent: Number(s.usedPercent) }));
      if (clean.length > 0) out.quotaSamples[key] = clean;
    }
  }

  if (Array.isArray(raw.tokenSamples)) {
    out.tokenSamples = raw.tokenSamples
      .filter((s) => s && Number.isFinite(Number(s.ts)) && Number.isFinite(Number(s.totalTokens)))
      .slice(-MAX_SAMPLES_PER_KEY)
      .map((s) => ({
        ts: Number(s.ts),
        totalTokens: Number(s.totalTokens),
        dayKey: cleanText(s.dayKey)
      }));
  }

  const base = finiteNumber(raw.baselineTokensPerMin, 0);
  out.baselineTokensPerMin = base >= 0 ? base : 0;

  if (isPlainObject(raw.lastAlertByKey)) {
    const entries = Object.entries(raw.lastAlertByKey)
      .filter(([k, ts]) => k && k !== '__proto__' && Number.isFinite(Number(ts)))
      .sort((a, b) => Number(a[1]) - Number(b[1]))
      .slice(-MAX_COOLDOWN_KEYS);
    for (const [k, ts] of entries) out.lastAlertByKey[k] = Number(ts);
  }

  return out;
}

function windowKeyFor(providerRow, win) {
  const provider = cleanText(providerRow?.provider).toLowerCase();
  const account = cleanText(providerRow?.accountKey || providerRow?.accountEmail || 'default').toLowerCase();
  const kind = cleanText(win?.kind).toLowerCase();
  const disc = cleanText(win?.limitId || win?.label).toLowerCase();
  return [provider, account, kind, disc].join(':');
}

function extractUsedPercent(win) {
  const explicit = finiteNumber(win?.usedPercent);
  if (explicit !== null) return Math.max(0, Math.min(100, explicit));
  const used = finiteNumber(win?.used);
  const limit = finiteNumber(win?.limit);
  if (used !== null && limit !== null && limit > 0) {
    return Math.max(0, Math.min(100, (used / limit) * 100));
  }
  return null;
}

function evaluateRunawayBurn({ limits, stats, state, options = {} } = {}) {
  const nowMs = finiteNumber(options.nowMs, Date.now());
  const windowMinutes = Math.max(2, Math.min(60, finiteNumber(options.windowMinutes, DEFAULT_RUNAWAY_WINDOW_MINUTES)));
  const windowMs = windowMinutes * 60_000;
  const idleSeconds = Math.max(0, finiteNumber(options.idleSeconds, 0));
  const idleThresholdSeconds = Math.max(30, finiteNumber(options.idleThresholdSeconds, DEFAULT_RUNAWAY_IDLE_SECONDS));
  const isAfk = idleSeconds >= idleThresholdSeconds;

  const dropThreshold = isAfk
    ? Math.max(5, Math.min(80, finiteNumber(options.afkDropPercent, DEFAULT_RUNAWAY_AFK_DROP_PERCENT)))
    : Math.max(5, Math.min(80, finiteNumber(options.dropPercent, DEFAULT_RUNAWAY_DROP_PERCENT)));
  const spikeMultiplier = Math.max(1.5, Math.min(20, finiteNumber(options.spikeMultiplier, DEFAULT_RUNAWAY_TOKEN_SPIKE_MULTIPLIER)));
  const minTokenBurst = isAfk
    ? Math.max(25_000, finiteNumber(options.afkMinTokens, DEFAULT_RUNAWAY_AFK_MIN_TOKENS))
    : Math.max(50_000, finiteNumber(options.minTokens, DEFAULT_RUNAWAY_MIN_TOKENS));
  const cooldownMs = Math.max(5, finiteNumber(options.cooldownMinutes, DEFAULT_RUNAWAY_COOLDOWN_MINUTES)) * 60_000;
  const mutedSet = new Set(
    (Array.isArray(options.mutedProviders) ? options.mutedProviders : [])
      .map((id) => cleanText(id).toLowerCase())
      .filter(Boolean)
  );

  const nextState = normalizeRunawayGuardState(state);
  const events = [];

  // 1. Per-window rapid quota-drop detection (works across all subscription providers)
  const providers = Array.isArray(limits?.providers) ? limits.providers : [];
  for (const row of providers) {
    if (!isPlainObject(row) || cleanText(row.status) !== 'ok') continue;
    const provider = cleanText(row.provider).toLowerCase();
    if (!provider || mutedSet.has(provider)) continue;
    for (const win of Array.isArray(row.windows) ? row.windows : []) {
      if (!isPlainObject(win) || win.boundaryKind === 'expiry' || win.metric === 'credits') continue;
      const used = extractUsedPercent(win);
      if (used === null) continue;
      const key = windowKeyFor(row, win);
      const history = (nextState.quotaSamples[key] || []).filter((s) => (nowMs - s.ts) <= (windowMs * 2));
      const last = history.at(-1);
      if (!last || last.ts < nowMs) {
        history.push({ ts: nowMs, usedPercent: used });
      } else {
        history[history.length - 1] = { ts: nowMs, usedPercent: used };
      }
      nextState.quotaSamples[key] = history.slice(-MAX_SAMPLES_PER_KEY);

      // Find lowest usage sample inside the recent sliding window [now - windowMs, now)
      let baselineSample = null;
      for (const sample of history) {
        const ageMs = nowMs - sample.ts;
        if (ageMs <= 0 || ageMs > windowMs) continue;
        if (!baselineSample || sample.usedPercent < baselineSample.usedPercent) {
          baselineSample = sample;
        }
      }
      if (!baselineSample) continue;

      const deltaUsed = Math.round((used - baselineSample.usedPercent) * 10) / 10;
      const elapsedMinutes = Math.max(1, Math.round((nowMs - baselineSample.ts) / 60_000));
      if (deltaUsed >= dropThreshold) {
        const cooldownKey = `quota:${key}`;
        const lastAlertTs = finiteNumber(nextState.lastAlertByKey[cooldownKey], 0);
        if ((nowMs - lastAlertTs) >= cooldownMs) {
          nextState.lastAlertByKey[cooldownKey] = nowMs;
          const cycleBucket = Math.floor(nowMs / cooldownMs);
          const remaining = Math.max(0, Math.round((100 - used) * 10) / 10);
          const ratePerHour = Math.round(((deltaUsed / Math.max(0.5, (nowMs - baselineSample.ts) / 60_000)) * 60) * 10) / 10;
          events.push(buildResetEvent({
            event: 'runaway_burn',
            cycleKey: `runaway:${key}@${cycleBucket}`,
            provider,
            accountKey: cleanText(row.accountKey || row.accountEmail || 'default'),
            accountEmail: cleanText(row.accountEmail || row.email),
            accountName: cleanText(row.accountName),
            accountLabel: cleanText(row.accountLabel || row.accountName),
            planLabel: cleanText(row.planLabel),
            windowKind: cleanText(win.kind).toLowerCase() || 'session',
            windowLabel: `${cleanText(win.label) || 'Quota'}${isAfk ? ' (AFK)' : ''}`,
            previousUsedPercent: baselineSample.usedPercent,
            currentUsedPercent: used,
            remainingPercent: remaining,
            burnRatePercentPerHour: ratePerHour,
            minutesUntilReset: win.resetsAt && Date.parse(win.resetsAt) > nowMs
              ? Math.max(1, Math.round((Date.parse(win.resetsAt) - nowMs) / 60_000))
              : undefined,
            resetsAt: win.resetsAt || null,
            occurredAt: new Date(nowMs).toISOString(),
            runawayDeltaPercent: deltaUsed,
            runawayElapsedMinutes: elapsedMinutes,
            runawayAfkSeconds: isAfk ? Math.round(idleSeconds) : 0
          }));
        }
      }
    }
  }

  // 2. Local token-velocity spike detection (catches stuck API/CLI loops even between quota polls)
  const todayTokens = finiteNumber(stats?.periods?.today?.totalTokens);
  const dayKey = new Date(nowMs).toISOString().slice(0, 10);
  if (todayTokens !== null && todayTokens >= 0) {
    const samples = nextState.tokenSamples.filter((s) => s.dayKey === dayKey && (nowMs - s.ts) <= (windowMs * 3));
    const prevSample = samples.at(-1);
    if (!prevSample || prevSample.ts < nowMs) {
      samples.push({ ts: nowMs, totalTokens: todayTokens, dayKey });
    } else {
      samples[samples.length - 1] = { ts: nowMs, totalTokens: todayTokens, dayKey };
    }
    nextState.tokenSamples = samples.slice(-MAX_SAMPLES_PER_KEY);

    // Find oldest sample inside [now - windowMs, now)
    let anchor = null;
    for (const s of samples) {
      const ageMs = nowMs - s.ts;
      if (ageMs >= 60_000 && ageMs <= windowMs) {
        anchor = s;
        break;
      }
    }
    if (anchor && todayTokens > anchor.totalTokens) {
      const deltaTokens = todayTokens - anchor.totalTokens;
      const elapsedMin = Math.max(1, (nowMs - anchor.ts) / 60_000);
      const currentRate = deltaTokens / elapsedMin;
      const prevBaseline = nextState.baselineTokensPerMin;

      const isVelocitySpike = prevBaseline > 0
        ? (currentRate >= (prevBaseline * spikeMultiplier) && deltaTokens >= minTokenBurst)
        : (deltaTokens >= (minTokenBurst * 2));

      // Smoothly update EWMA baseline on normal samples (don't pollute baseline with spikes)
      if (!isVelocitySpike) {
        nextState.baselineTokensPerMin = prevBaseline > 0
          ? Math.round(((prevBaseline * 0.8) + (currentRate * 0.2)) * 10) / 10
          : Math.round(currentRate * 10) / 10;
      }

      if (isVelocitySpike && events.length === 0) {
        const cooldownKey = 'tokens:today';
        const lastAlertTs = finiteNumber(nextState.lastAlertByKey[cooldownKey], 0);
        if ((nowMs - lastAlertTs) >= cooldownMs) {
          nextState.lastAlertByKey[cooldownKey] = nowMs;
          const cycleBucket = Math.floor(nowMs / cooldownMs);
          const clients = Array.isArray(stats?.periods?.today?.byClient) ? stats.periods.today.byClient : [];
          const topClient = [...clients].sort((a, b) => Number(b?.totalTokens || 0) - Number(a?.totalTokens || 0))[0];
          const topProvider = cleanText(topClient?.client || 'local').toLowerCase();
          if (!mutedSet.has(topProvider)) {
            events.push(buildResetEvent({
              event: 'runaway_burn',
              cycleKey: `runaway:tokens:${topProvider}@${cycleBucket}`,
              provider: topProvider,
              accountKey: 'token-velocity',
              accountLabel: isAfk ? 'AFK Token Spike' : 'Token Velocity Spike',
              windowKind: 'session',
              windowLabel: `+${Math.round(deltaTokens / 1000)}K tokens in ${Math.round(elapsedMin)}m${isAfk ? ' (AFK)' : ''}`,
              previousUsedPercent: null,
              currentUsedPercent: null,
              occurredAt: new Date(nowMs).toISOString(),
              runawayDeltaTokens: deltaTokens,
              runawayElapsedMinutes: Math.round(elapsedMin),
              runawayAfkSeconds: isAfk ? Math.round(idleSeconds) : 0
            }));
          }
        }
      }
    }
  }

  return { events, nextState };
}

module.exports = {
  DEFAULT_RUNAWAY_AFK_DROP_PERCENT,
  DEFAULT_RUNAWAY_AFK_MIN_TOKENS,
  DEFAULT_RUNAWAY_COOLDOWN_MINUTES,
  DEFAULT_RUNAWAY_DROP_PERCENT,
  DEFAULT_RUNAWAY_IDLE_SECONDS,
  DEFAULT_RUNAWAY_MIN_TOKENS,
  DEFAULT_RUNAWAY_TOKEN_SPIKE_MULTIPLIER,
  DEFAULT_RUNAWAY_WINDOW_MINUTES,
  emptyRunawayGuardState,
  evaluateRunawayBurn,
  normalizeRunawayGuardState
};
