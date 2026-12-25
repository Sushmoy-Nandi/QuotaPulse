'use strict';

// Pure cycle-aware quota alert detector (reset, usage threshold, pre-reset
// reminder, and burn-rate pace warning). Worker-safe (zero Node built-ins)
// and strictly non-mutating.

const {
  DEFAULT_BURN_RATE_LEAD_MINUTES,
  DEFAULT_PRE_RESET_MIN_REMAINING_PERCENT,
  DEFAULT_PRE_RESET_MINUTES,
  DEFAULT_USAGE_THRESHOLDS,
  parseUsageThresholds
} = require('./config');
const { findBestAlternateAccount } = require('./advisors');
const { buildResetEvent } = require('./payload');

const DETECTOR_STATE_VERSION = 1;
const DEFAULT_JITTER_TOLERANCE_MS = 60_000;
const DEFAULT_MAX_NOTIFIED_CYCLES = 500;
const DEFAULT_PENDING_TTL_MS = 15 * 60 * 1000;
const DEFAULT_WINDOW_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_SCHEDULED_RESET_BUFFER_MS = 5_000;
const DEFAULT_ALARM_RETRY_DELAY_MS = 60_000;
const MIN_BURN_SAMPLE_MS = 10_000;
const BURN_RELEASE_WEIGHT = 0.3;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value === null || value === undefined ? '' : value).trim();
}

function safeKey(value) {
  const key = cleanText(value);
  return key && !UNSAFE_KEYS.has(key) ? key : '';
}

function finiteNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function parseTimestampMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function toIsoOrNull(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function extractUsedPercent(window) {
  const explicit = finiteNumberOrNull(window?.usedPercent);
  if (explicit !== null) return Math.max(0, Math.min(100, explicit));
  const used = finiteNumberOrNull(window?.used);
  const limit = finiteNumberOrNull(window?.limit);
  if (used !== null && limit !== null && limit > 0) {
    return Math.max(0, Math.min(100, (used / limit) * 100));
  }
  return null;
}

function emptyResetDetectorState() {
  return {
    version: DETECTOR_STATE_VERSION,
    windows: {},
    notifiedCycles: {},
    pendingEvents: {}
  };
}

function cloneWindowBaseline(entry) {
  if (!isPlainObject(entry)) return null;
  const resetsAtMs = parseTimestampMs(entry.resetsAt);
  const staleResetsAtMs = parseTimestampMs(entry.staleResetsAtMs);
  const usedPercent = finiteNumberOrNull(entry.usedPercent);
  const lastSeenAtMs = finiteNumberOrNull(entry.lastSeenAtMs);
  const sampleAtMs = finiteNumberOrNull(entry.sampleAtMs);
  const burnRateRaw = finiteNumberOrNull(entry.burnRatePerMs);
  const burnRatePerMs = burnRateRaw !== null && burnRateRaw >= 0 ? burnRateRaw : null;
  return {
    resetsAt: toIsoOrNull(resetsAtMs),
    usedPercent,
    awaitingFreshReset: Boolean(entry.awaitingFreshReset),
    staleResetsAtMs: entry.awaitingFreshReset ? staleResetsAtMs : null,
    lastSeenAtMs,
    providerUpdatedAt: cleanText(entry.providerUpdatedAt),
    sampleAtMs,
    burnRatePerMs
  };
}

function normalizeDeliveredChannels(input) {
  const out = {};
  if (!isPlainObject(input)) return out;
  for (const [rawKey, value] of Object.entries(input)) {
    const key = safeKey(rawKey);
    if (key && value === true) out[key] = true;
  }
  return out;
}

function normalizeResetDetectorState(state) {
  const normalized = emptyResetDetectorState();
  if (!isPlainObject(state)) return normalized;

  if (isPlainObject(state.windows)) {
    for (const [rawKey, value] of Object.entries(state.windows)) {
      const key = safeKey(rawKey);
      if (!key) continue;
      const cloned = cloneWindowBaseline(value);
      if (cloned) normalized.windows[key] = cloned;
    }
  }

  if (isPlainObject(state.notifiedCycles)) {
    for (const [rawKey, value] of Object.entries(state.notifiedCycles)) {
      const key = safeKey(rawKey);
      if (!key) continue;
      const ms = parseTimestampMs(value);
      if (ms !== null) normalized.notifiedCycles[key] = new Date(ms).toISOString();
    }
  }

  if (isPlainObject(state.pendingEvents)) {
    for (const [rawKey, value] of Object.entries(state.pendingEvents)) {
      const key = safeKey(rawKey);
      if (!key || !isPlainObject(value) || !isPlainObject(value.event)) continue;
      const firstSeenAtMs = finiteNumberOrNull(value.firstSeenAtMs);
      if (firstSeenAtMs === null) continue;
      normalized.pendingEvents[key] = {
        event: buildResetEvent({ ...value.event, cycleKey: value.event.cycleKey || key }),
        firstSeenAtMs,
        deliveredChannels: normalizeDeliveredChannels(value.deliveredChannels)
      };
    }
  }

  return normalized;
}

function pruneNotifiedCyclesMap(notifiedCycles, maxNotifiedCycles) {
  const cap = Number.isFinite(maxNotifiedCycles)
    ? Math.max(0, Math.floor(maxNotifiedCycles))
    : DEFAULT_MAX_NOTIFIED_CYCLES;
  const entries = Object.entries(notifiedCycles);
  if (entries.length <= cap) return notifiedCycles;

  const sorted = entries
    .map(([key, iso], index) => ({
      key,
      iso,
      ms: parseTimestampMs(iso) ?? 0,
      index
    }))
    .sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.index - b.index));

  const kept = sorted.slice(sorted.length - cap);
  const pruned = {};
  for (const item of kept) {
    pruned[item.key] = item.iso;
  }
  return pruned;
}

function resolveAccountIdentity(providerRow) {
  const provider = cleanText(providerRow?.provider).toLowerCase();
  const key = cleanText(providerRow?.accountKey);
  const email = cleanText(providerRow?.accountEmail || providerRow?.email).toLowerCase();
  const name = cleanText(providerRow?.accountName);
  const label = cleanText(providerRow?.accountLabel);
  const base = key || email || name || label || 'default';

  if (provider === 'alibaba') {
    const region = cleanText(providerRow?.region).toLowerCase();
    return region ? `${base}:${region}` : base;
  }
  if (provider === 'antigravity' && !email) {
    const deviceId = cleanText(providerRow?.sourceDeviceId);
    return deviceId ? `${base}:device:${deviceId}` : base;
  }
  return base;
}

function buildWindowKey(providerRow, window) {
  const provider = cleanText(providerRow?.provider).toLowerCase();
  const accountIdentity = resolveAccountIdentity(providerRow);
  const kind = cleanText(window?.kind).toLowerCase();
  const discriminator = cleanText(window?.limitId || window?.label).toLowerCase();
  return [provider, accountIdentity, kind, discriminator].join(':');
}

function extractEligibleWindows(limits, { includeExpiry, includeCredits }) {
  const out = [];
  const providers = Array.isArray(limits?.providers) ? limits.providers : [];
  for (const providerRow of providers) {
    if (!isPlainObject(providerRow)) continue;
    if (cleanText(providerRow.status) !== 'ok') continue;
    const provider = cleanText(providerRow.provider).toLowerCase();
    if (!provider) continue;
    const windows = Array.isArray(providerRow.windows) ? providerRow.windows : [];
    for (const window of windows) {
      if (!isPlainObject(window)) continue;
      const kind = cleanText(window.kind).toLowerCase();
      if (!kind) continue;
      if (!includeExpiry && cleanText(window.boundaryKind).toLowerCase() === 'expiry') continue;
      if (!includeCredits && cleanText(window.metric).toLowerCase() === 'credits') continue;
      const windowKey = buildWindowKey(providerRow, window);
      if (!windowKey || UNSAFE_KEYS.has(windowKey)) continue;
      out.push({
        windowKey,
        provider,
        providerRow,
        providerUpdatedAt: cleanText(providerRow.updatedAt),
        window,
        resetsAtMs: parseTimestampMs(window.resetsAt),
        usedPercent: extractUsedPercent(window)
      });
    }
  }
  return out;
}

function createEventForWindow({
  event = 'reset',
  cycleKey,
  provider,
  providerRow,
  window,
  prevUsed,
  nextUsed,
  remainingPercent,
  thresholdPercent,
  minutesUntilReset,
  projectedMinutesToExhaustion,
  burnRatePercentPerHour,
  previousResetsAt,
  resetsAt,
  nowMs,
  limits = null
}) {
  const baseEvent = buildResetEvent({
    event,
    cycleKey,
    provider,
    accountKey: cleanText(providerRow.accountKey) || resolveAccountIdentity(providerRow),
    accountEmail: cleanText(providerRow.accountEmail || providerRow.email),
    accountName: cleanText(providerRow.accountName),
    planLabel: cleanText(providerRow.planLabel),
    accountLabel: cleanText(providerRow.accountLabel || providerRow.accountName),
    windowKind: cleanText(window.kind).toLowerCase(),
    windowLabel: cleanText(window.label),
    limitId: cleanText(window.limitId),
    previousUsedPercent: prevUsed,
    currentUsedPercent: nextUsed,
    ...(remainingPercent !== undefined ? { remainingPercent } : {}),
    ...(thresholdPercent !== undefined ? { thresholdPercent } : {}),
    ...(minutesUntilReset !== undefined ? { minutesUntilReset } : {}),
    ...(projectedMinutesToExhaustion !== undefined ? { projectedMinutesToExhaustion } : {}),
    ...(burnRatePercentPerHour !== undefined ? { burnRatePercentPerHour } : {}),
    previousResetsAt,
    resetsAt,
    occurredAt: new Date(nowMs).toISOString()
  });

  if (
    limits
    && (baseEvent.event === 'threshold' || baseEvent.event === 'burn_rate' || baseEvent.event === 'pre_reset')
  ) {
    const suggestedAlternate = findBestAlternateAccount(limits, baseEvent);
    if (suggestedAlternate) {
      return buildResetEvent({ ...baseEvent, suggestedAlternate });
    }
  }
  return baseEvent;
}

function clampInt(value, min, max, fallback) {
  const num = finiteNumberOrNull(value);
  if (num === null) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function detectLimitResets(previousLimits, nextLimits, state, options = {}) {
  const nowMs = finiteNumberOrNull(options.nowMs) ?? Date.now();
  const jitterToleranceMs = finiteNumberOrNull(options.jitterToleranceMs) ?? DEFAULT_JITTER_TOLERANCE_MS;
  const includeExpiry = options.includeExpiry === true;
  const includeCredits = options.includeCredits === true;
  const maxNotifiedCycles = finiteNumberOrNull(options.maxNotifiedCycles) ?? DEFAULT_MAX_NOTIFIED_CYCLES;
  const pendingTtlMs = finiteNumberOrNull(options.pendingTtlMs) ?? DEFAULT_PENDING_TTL_MS;
  const windowTtlMs = finiteNumberOrNull(options.windowTtlMs) ?? DEFAULT_WINDOW_TTL_MS;
  const notifyOnReset = options.notifyOnReset !== false;
  const notifyOnThreshold = options.notifyOnThreshold === true;
  const usageThresholds = parseUsageThresholds(options.usageThresholds, DEFAULT_USAGE_THRESHOLDS);
  const notifyOnPreReset = options.notifyOnPreReset === true;
  const preResetMinutes = clampInt(options.preResetMinutes, 5, 120, DEFAULT_PRE_RESET_MINUTES);
  const preResetMinRemainingPercent = clampInt(
    options.preResetMinRemainingPercent,
    0,
    100,
    DEFAULT_PRE_RESET_MIN_REMAINING_PERCENT
  );
  const notifyOnBurnRate = options.notifyOnBurnRate === true;
  const burnRateLeadMinutes = clampInt(options.burnRateLeadMinutes, 5, 720, DEFAULT_BURN_RATE_LEAD_MINUTES);
  const mutedSet = new Set(
    (Array.isArray(options.mutedProviders) ? options.mutedProviders : [])
      .map((id) => cleanText(id).toLowerCase())
      .filter(Boolean)
  );

  function isTriggerEnabled(eventType) {
    if (eventType === 'threshold') return notifyOnThreshold;
    if (eventType === 'pre_reset') return notifyOnPreReset;
    if (eventType === 'burn_rate') return notifyOnBurnRate;
    return notifyOnReset;
  }

  function enqueuePendingEvent(cycleKey, eventPayload) {
    if (
      Object.hasOwn(nextState.notifiedCycles, cycleKey)
      || Object.hasOwn(nextState.pendingEvents, cycleKey)
    ) {
      return;
    }
    nextState.pendingEvents[cycleKey] = {
      event: eventPayload,
      firstSeenAtMs: nowMs,
      deliveredChannels: {}
    };
  }

  const nextState = normalizeResetDetectorState(state);

  // Drop expired, already-notified, or disabled-trigger entries from the pending-retry queue.
  for (const [cycleKey, pending] of Object.entries(nextState.pendingEvents)) {
    const expired = (nowMs - pending.firstSeenAtMs) > pendingTtlMs;
    const eventType = cleanText(pending.event?.event).toLowerCase() || 'reset';
    if (expired || Object.hasOwn(nextState.notifiedCycles, cycleKey) || !isTriggerEnabled(eventType)) {
      delete nextState.pendingEvents[cycleKey];
    }
  }

  // Seed missing baselines from previousLimits before diffing nextLimits.
  const prevLimitsUpdatedMs = parseTimestampMs(previousLimits?.updatedAt);
  const prevEntries = extractEligibleWindows(previousLimits, { includeExpiry, includeCredits });
  for (const entry of prevEntries) {
    if (Object.hasOwn(nextState.windows, entry.windowKey)) continue;
    const seedSampleAtMs = parseTimestampMs(entry.providerUpdatedAt) ?? prevLimitsUpdatedMs ?? nowMs;
    nextState.windows[entry.windowKey] = {
      resetsAt: toIsoOrNull(entry.resetsAtMs),
      usedPercent: entry.usedPercent,
      awaitingFreshReset: false,
      staleResetsAtMs: null,
      lastSeenAtMs: nowMs,
      providerUpdatedAt: entry.providerUpdatedAt,
      sampleAtMs: seedSampleAtMs,
      burnRatePerMs: 0
    };
  }

  // Freeze pre-pass baselines so colliding rows in nextLimits cannot compare against
  // a mutation written earlier in the same pass.
  const prevWindows = { ...nextState.windows };
  const seenNextWindowKeys = new Set();

  const nextEntries = extractEligibleWindows(nextLimits, { includeExpiry, includeCredits });
  for (const entry of nextEntries) {
    const {
      windowKey,
      provider,
      providerRow,
      providerUpdatedAt,
      window,
      resetsAtMs: nextResetsAtMs,
      usedPercent: nextUsed
    } = entry;
    if (seenNextWindowKeys.has(windowKey)) continue;
    seenNextWindowKeys.add(windowKey);

    const nextResetsAtIso = toIsoOrNull(nextResetsAtMs);
    const isMuted = mutedSet.has(provider);

    if (!Object.hasOwn(prevWindows, windowKey)) {
      // Cold-start suppression: record baseline without emitting any alerts.
      nextState.windows[windowKey] = {
        resetsAt: nextResetsAtIso,
        usedPercent: nextUsed,
        awaitingFreshReset: false,
        staleResetsAtMs: null,
        lastSeenAtMs: nowMs,
        providerUpdatedAt,
        sampleAtMs: nowMs,
        burnRatePerMs: 0
      };
      continue;
    }

    const prev = prevWindows[windowKey];
    const prevResetsAtMs = parseTimestampMs(prev.resetsAt);
    const prevUsed = finiteNumberOrNull(prev.usedPercent);
    const effectiveNextUsed = nextUsed !== null ? nextUsed : prevUsed;

    let didResetThisPoll = false;
    let awaitingFreshReset = false;
    let effectiveResetsAtIso = nextResetsAtIso;
    let effectiveResetsAtMs = nextResetsAtMs;
    let deltaUsedForBurn = 0;
    let nextBurnRatePerMs = 0;

    // Case 1: Previously emitted via stale-reset lag; wait for API to catch up to fresh resetsAt.
    if (prev.awaitingFreshReset) {
      const staleAnchorMs = finiteNumberOrNull(prev.staleResetsAtMs) ?? prevResetsAtMs;
      const caughtUp = nextResetsAtMs !== null
        && staleAnchorMs !== null
        && (nextResetsAtMs - staleAnchorMs) > jitterToleranceMs;
      if (caughtUp) {
        nextState.windows[windowKey] = {
          resetsAt: nextResetsAtIso,
          usedPercent: effectiveNextUsed,
          awaitingFreshReset: false,
          staleResetsAtMs: null,
          lastSeenAtMs: nowMs,
          providerUpdatedAt,
          sampleAtMs: nowMs,
          burnRatePerMs: 0
        };
      } else {
        awaitingFreshReset = true;
        effectiveResetsAtIso = prev.resetsAt || nextResetsAtIso;
        effectiveResetsAtMs = parseTimestampMs(effectiveResetsAtIso);
        nextState.windows[windowKey] = {
          resetsAt: effectiveResetsAtIso,
          usedPercent: effectiveNextUsed,
          awaitingFreshReset: true,
          staleResetsAtMs: staleAnchorMs,
          lastSeenAtMs: nowMs,
          providerUpdatedAt,
          sampleAtMs: nowMs,
          burnRatePerMs: 0
        };
      }
    } else if (prevResetsAtMs !== null && nextResetsAtMs !== null && (nextResetsAtMs - prevResetsAtMs) > jitterToleranceMs) {
      // Case 2: Primary reset signal — resetsAt advanced beyond jitter tolerance.
      didResetThisPoll = true;
      const cycleKey = `${windowKey}@${nextResetsAtIso}`;
      nextState.windows[windowKey] = {
        resetsAt: nextResetsAtIso,
        usedPercent: effectiveNextUsed,
        awaitingFreshReset: false,
        staleResetsAtMs: null,
        lastSeenAtMs: nowMs,
        providerUpdatedAt,
        sampleAtMs: nowMs,
        burnRatePerMs: 0
      };
      if (notifyOnReset && !isMuted) {
        enqueuePendingEvent(cycleKey, createEventForWindow({
          event: 'reset',
          cycleKey,
          provider,
          providerRow,
          window,
          prevUsed,
          nextUsed,
          previousResetsAt: prev.resetsAt,
          resetsAt: nextResetsAtIso,
          nowMs
        }));
      }
    } else if (prevResetsAtMs === null && nextResetsAtMs !== null) {
      // Case 3: Mid-window hydration guard — resetsAt was previously missing and now appears.
      const genuineDrop = prevUsed !== null
        && nextUsed !== null
        && prevUsed >= 5
        && nextUsed < (prevUsed - 5)
        && nextUsed <= 20;
      didResetThisPoll = genuineDrop;
      nextState.windows[windowKey] = {
        resetsAt: nextResetsAtIso,
        usedPercent: effectiveNextUsed,
        awaitingFreshReset: false,
        staleResetsAtMs: null,
        lastSeenAtMs: nowMs,
        providerUpdatedAt,
        sampleAtMs: nowMs,
        burnRatePerMs: 0
      };
      if (genuineDrop && notifyOnReset && !isMuted) {
        const cycleKey = `${windowKey}@${nextResetsAtIso}`;
        enqueuePendingEvent(cycleKey, createEventForWindow({
          event: 'reset',
          cycleKey,
          provider,
          providerRow,
          window,
          prevUsed,
          nextUsed,
          previousResetsAt: null,
          resetsAt: nextResetsAtIso,
          nowMs
        }));
      }
    } else {
      // Case 4: Stale-reset lag — at/near or past prevResetsAt (allowing clock skew), API hasn't
      // rolled resetsAt yet, and usage dropped sharply.
      const resetsAtStillStale = nextResetsAtMs === null || nextResetsAtMs <= (prevResetsAtMs + jitterToleranceMs);
      const sharpDrop = prevResetsAtMs !== null
        && nowMs >= (prevResetsAtMs - jitterToleranceMs)
        && resetsAtStillStale
        && prevUsed !== null
        && nextUsed !== null
        && prevUsed >= 5
        && (nextUsed <= 2 || nextUsed <= (prevUsed - 15));

      if (sharpDrop) {
        didResetThisPoll = true;
        awaitingFreshReset = true;
        effectiveResetsAtIso = prev.resetsAt;
        effectiveResetsAtMs = prevResetsAtMs;
        const staleIso = new Date(prevResetsAtMs).toISOString();
        const cycleKey = `${windowKey}@${staleIso}`;
        nextState.windows[windowKey] = {
          resetsAt: prev.resetsAt,
          usedPercent: effectiveNextUsed,
          awaitingFreshReset: true,
          staleResetsAtMs: prevResetsAtMs,
          lastSeenAtMs: nowMs,
          providerUpdatedAt,
          sampleAtMs: nowMs,
          burnRatePerMs: 0
        };
        if (notifyOnReset && !isMuted) {
          enqueuePendingEvent(cycleKey, createEventForWindow({
            event: 'reset',
            cycleKey,
            provider,
            providerRow,
            window,
            prevUsed,
            nextUsed,
            previousResetsAt: prev.resetsAt,
            resetsAt: nextResetsAtIso,
            nowMs
          }));
        }
      } else {
        // Case 5: Normal update within the same window.
        // Never rewind resetsAt backwards unless usage dropped substantially (prevents multi-device clock-skew oscillation).
        let preservedResetsAt = prev.resetsAt;
        if (nextResetsAtMs !== null) {
          if (prevResetsAtMs === null) {
            preservedResetsAt = nextResetsAtIso;
          } else if (
            (prevResetsAtMs - nextResetsAtMs) > jitterToleranceMs
            && prevUsed !== null
            && nextUsed !== null
            && nextUsed <= (prevUsed - 15)
          ) {
            preservedResetsAt = nextResetsAtIso;
          }
        }
        effectiveResetsAtIso = preservedResetsAt;
        effectiveResetsAtMs = parseTimestampMs(preservedResetsAt);

        const prevRate = finiteNumberOrNull(prev.burnRatePerMs) ?? 0;
        const prevSampleAtMs = finiteNumberOrNull(prev.sampleAtMs) ?? finiteNumberOrNull(prev.lastSeenAtMs);
        const hasDistinctProviderUpdate = Boolean(
          providerUpdatedAt && prev.providerUpdatedAt && providerUpdatedAt !== prev.providerUpdatedAt
        );
        const hasMissingProviderUpdate = !providerUpdatedAt || !prev.providerUpdatedAt;
        const isNewSample = hasDistinctProviderUpdate
          || (hasMissingProviderUpdate && (nextUsed !== prevUsed || (prevSampleAtMs !== null && nowMs > prevSampleAtMs)));

        let nextSampleAtMs = prevSampleAtMs ?? nowMs;
        let nextProviderUpdatedAt = prev.providerUpdatedAt || providerUpdatedAt;
        nextBurnRatePerMs = prevRate;

        if (isNewSample && prevUsed !== null && nextUsed !== null && prevSampleAtMs !== null) {
          const elapsedMs = nowMs - prevSampleAtMs;
          if (elapsedMs >= MIN_BURN_SAMPLE_MS) {
            const delta = nextUsed - prevUsed;
            deltaUsedForBurn = delta;
            if (delta > 0) {
              const instant = delta / elapsedMs;
              nextBurnRatePerMs = instant >= prevRate
                ? instant
                : (BURN_RELEASE_WEIGHT * instant) + ((1 - BURN_RELEASE_WEIGHT) * prevRate);
            } else if (delta === 0) {
              const decayed = (1 - BURN_RELEASE_WEIGHT) * prevRate;
              nextBurnRatePerMs = decayed < 1e-12 ? 0 : decayed;
            } else {
              nextBurnRatePerMs = 0;
            }
            nextSampleAtMs = nowMs;
            nextProviderUpdatedAt = providerUpdatedAt || prev.providerUpdatedAt;
          }
        }

        nextState.windows[windowKey] = {
          resetsAt: preservedResetsAt,
          usedPercent: effectiveNextUsed,
          awaitingFreshReset: false,
          staleResetsAtMs: null,
          lastSeenAtMs: nowMs,
          providerUpdatedAt: nextProviderUpdatedAt,
          sampleAtMs: nextSampleAtMs,
          burnRatePerMs: nextBurnRatePerMs
        };
      }
    }

    if (isMuted || awaitingFreshReset) continue;

    // Secondary Alert 1: Usage Threshold crossing (e.g. 80%, 100% exhausted).
    // If a single poll jumps past multiple thresholds, emit only the highest one to prevent bursts.
    if (notifyOnThreshold && usageThresholds.length > 0 && nextUsed !== null) {
      const baselineUsed = didResetThisPoll ? 0 : prevUsed;
      if (baselineUsed !== null) {
        let highestCrossed = null;
        for (const threshold of usageThresholds) {
          if (baselineUsed < threshold && nextUsed >= threshold) {
            highestCrossed = threshold;
          }
        }
        if (highestCrossed !== null) {
          const cycleAnchor = effectiveResetsAtIso || new Date(nowMs).toISOString().slice(0, 10);
          const cycleKey = `threshold:${highestCrossed}:${windowKey}@${cycleAnchor}`;
          enqueuePendingEvent(cycleKey, createEventForWindow({
            event: 'threshold',
            cycleKey,
            provider,
            providerRow,
            window,
            prevUsed: baselineUsed,
            nextUsed,
            remainingPercent: Math.max(0, 100 - nextUsed),
            thresholdPercent: highestCrossed,
            previousResetsAt: prev.resetsAt,
            resetsAt: effectiveResetsAtIso,
            nowMs,
            limits: nextLimits
          }));
        }
      }
    }

    // Secondary Alert 2: Pre-Reset Reminder (fires once per cycle within preResetMinutes of resetsAt
    // for actively used windows that meet the minimum remaining-quota floor).
    if (
      notifyOnPreReset
      && !didResetThisPoll
      && effectiveResetsAtMs !== null
      && nextUsed !== null
      && nextUsed > 0
    ) {
      const msUntilReset = effectiveResetsAtMs - nowMs;
      const remainingPercent = Math.max(0, Math.min(100, 100 - nextUsed));
      if (
        msUntilReset > 0
        && msUntilReset <= (preResetMinutes * 60_000)
        && remainingPercent >= preResetMinRemainingPercent
      ) {
        const cycleKey = `pre_reset:${preResetMinutes}m:${windowKey}@${effectiveResetsAtIso}`;
        enqueuePendingEvent(cycleKey, createEventForWindow({
          event: 'pre_reset',
          cycleKey,
          provider,
          providerRow,
          window,
          prevUsed,
          nextUsed,
          remainingPercent,
          minutesUntilReset: Math.max(1, Math.round(msUntilReset / 60_000)),
          previousResetsAt: prev.resetsAt,
          resetsAt: effectiveResetsAtIso,
          nowMs,
          limits: nextLimits
        }));
      }
    }

    // Secondary Alert 3: Burn-Rate / Pace Warning (actively burning and projected to exhaust
    // within burnRateLeadMinutes AND before the next reset boundary).
    if (
      notifyOnBurnRate
      && !didResetThisPoll
      && nextUsed !== null
      && nextUsed > 0
      && nextUsed < 100
      && deltaUsedForBurn > 0
      && nextBurnRatePerMs > 0
    ) {
      const remainingPercent = 100 - nextUsed;
      const projectedMs = remainingPercent / nextBurnRatePerMs;
      const leadMs = burnRateLeadMinutes * 60_000;
      const msUntilReset = effectiveResetsAtMs !== null ? (effectiveResetsAtMs - nowMs) : null;
      const runsOutBeforeReset = msUntilReset === null || (msUntilReset > 0 && projectedMs < msUntilReset);
      if (projectedMs > 0 && projectedMs <= leadMs && runsOutBeforeReset) {
        const cycleAnchor = effectiveResetsAtIso || new Date(nowMs).toISOString().slice(0, 10);
        const cycleKey = `burn_rate:${windowKey}@${cycleAnchor}`;
        enqueuePendingEvent(cycleKey, createEventForWindow({
          event: 'burn_rate',
          cycleKey,
          provider,
          providerRow,
          window,
          prevUsed,
          nextUsed,
          remainingPercent,
          projectedMinutesToExhaustion: Math.max(1, Math.round(projectedMs / 60_000)),
          ...(msUntilReset !== null ? { minutesUntilReset: Math.max(1, Math.round(msUntilReset / 60_000)) } : {}),
          burnRatePercentPerHour: Math.round(nextBurnRatePerMs * 3_600_000 * 10) / 10,
          previousResetsAt: prev.resetsAt,
          resetsAt: effectiveResetsAtIso,
          nowMs,
          limits: nextLimits
        }));
      }
    }
  }

  // Prune stale window baselines not seen within windowTtlMs to keep persisted state bounded.
  for (const [windowKey, baseline] of Object.entries(nextState.windows)) {
    if (baseline.lastSeenAtMs !== null && (nowMs - baseline.lastSeenAtMs) > windowTtlMs) {
      delete nextState.windows[windowKey];
    }
  }

  nextState.notifiedCycles = pruneNotifiedCyclesMap(nextState.notifiedCycles, maxNotifiedCycles);

  const pendingEntries = Object.entries(nextState.pendingEvents)
    .filter(([cycleKey, pending]) => (
      !Object.hasOwn(nextState.notifiedCycles, cycleKey)
      && !mutedSet.has(cleanText(pending.event?.provider).toLowerCase())
    ))
    .sort((a, b) => (
      a[1].firstSeenAtMs !== b[1].firstSeenAtMs
        ? a[1].firstSeenAtMs - b[1].firstSeenAtMs
        : a[0].localeCompare(b[0])
    ));

  const events = [];
  const pendingDeliveredChannels = {};
  for (const [cycleKey, pending] of pendingEntries) {
    events.push(buildResetEvent(pending.event));
    pendingDeliveredChannels[cycleKey] = { ...pending.deliveredChannels };
  }

  return { events, nextState, pendingDeliveredChannels };
}

function recordChannelDeliveries(
  state,
  newlyDeliveredByCycle,
  requiredChannels,
  nowMs = Date.now(),
  maxNotifiedCycles = DEFAULT_MAX_NOTIFIED_CYCLES
) {
  const nextState = normalizeResetDetectorState(state);
  const stampIso = new Date(finiteNumberOrNull(nowMs) ?? Date.now()).toISOString();
  const required = (Array.isArray(requiredChannels) ? requiredChannels : [])
    .map((ch) => safeKey(ch))
    .filter(Boolean);

  if (isPlainObject(newlyDeliveredByCycle)) {
    for (const [rawCycleKey, channelsObj] of Object.entries(newlyDeliveredByCycle)) {
      const cycleKey = safeKey(rawCycleKey);
      if (!cycleKey) continue;
      const hasPending = Object.hasOwn(nextState.pendingEvents, cycleKey);
      const merged = hasPending ? { ...nextState.pendingEvents[cycleKey].deliveredChannels } : {};
      if (isPlainObject(channelsObj)) {
        for (const [rawCh, ok] of Object.entries(channelsObj)) {
          const ch = safeKey(rawCh);
          if (ch && ok === true) merged[ch] = true;
        }
      }
      const allSatisfied = required.length === 0
        ? hasPending
        : required.every((ch) => merged[ch] === true);
      if (allSatisfied) {
        delete nextState.pendingEvents[cycleKey];
        nextState.notifiedCycles[cycleKey] = stampIso;
      } else if (hasPending) {
        nextState.pendingEvents[cycleKey].deliveredChannels = merged;
      }
    }
  }

  nextState.notifiedCycles = pruneNotifiedCyclesMap(nextState.notifiedCycles, maxNotifiedCycles);
  return nextState;
}

function markCyclesNotified(state, cycleKeys, nowMs = Date.now(), maxNotifiedCycles = DEFAULT_MAX_NOTIFIED_CYCLES) {
  const nextState = normalizeResetDetectorState(state);
  const stampIso = new Date(finiteNumberOrNull(nowMs) ?? Date.now()).toISOString();
  const keys = cycleKeys && typeof cycleKeys[Symbol.iterator] === 'function' && typeof cycleKeys !== 'string'
    ? cycleKeys
    : (typeof cycleKeys === 'string' ? [cycleKeys] : []);

  for (const rawKey of keys) {
    const key = safeKey(rawKey);
    if (!key) continue;
    delete nextState.pendingEvents[key];
    nextState.notifiedCycles[key] = stampIso;
  }

  nextState.notifiedCycles = pruneNotifiedCyclesMap(nextState.notifiedCycles, maxNotifiedCycles);
  return nextState;
}

function buildScheduledOptions(options = {}) {
  return {
    nowMs: finiteNumberOrNull(options.nowMs) ?? Date.now(),
    includeExpiry: options.includeExpiry === true,
    includeCredits: options.includeCredits === true,
    maxNotifiedCycles: finiteNumberOrNull(options.maxNotifiedCycles) ?? DEFAULT_MAX_NOTIFIED_CYCLES,
    pendingTtlMs: finiteNumberOrNull(options.pendingTtlMs) ?? DEFAULT_PENDING_TTL_MS,
    scheduledResetBufferMs: finiteNumberOrNull(options.scheduledResetBufferMs) ?? DEFAULT_SCHEDULED_RESET_BUFFER_MS,
    retryDelayMs: finiteNumberOrNull(options.retryDelayMs) ?? DEFAULT_ALARM_RETRY_DELAY_MS,
    notifyOnReset: options.notifyOnReset !== false,
    notifyOnPreReset: options.notifyOnPreReset === true,
    preResetMinutes: clampInt(options.preResetMinutes, 5, 120, DEFAULT_PRE_RESET_MINUTES),
    preResetMinRemainingPercent: clampInt(
      options.preResetMinRemainingPercent,
      0,
      100,
      DEFAULT_PRE_RESET_MIN_REMAINING_PERCENT
    ),
    mutedSet: new Set(
      (Array.isArray(options.mutedProviders) ? options.mutedProviders : [])
        .map((id) => cleanText(id).toLowerCase())
        .filter(Boolean)
    )
  };
}

function resolveScheduledWindowSnapshot(entry, baseline) {
  if (baseline?.awaitingFreshReset) return null;
  const effectiveResetsAtMs = parseTimestampMs(baseline?.resetsAt) ?? entry.resetsAtMs;
  if (effectiveResetsAtMs === null) return null;
  const effectiveResetsAtIso = toIsoOrNull(effectiveResetsAtMs);
  const usedPercent = entry.usedPercent !== null
    ? entry.usedPercent
    : finiteNumberOrNull(baseline?.usedPercent);
  return {
    resetsAtMs: effectiveResetsAtMs,
    resetsAtIso: effectiveResetsAtIso,
    usedPercent
  };
}

// Compute the earliest epoch millisecond at which an offline Hub (e.g. Cloudflare
// Durable Object alarm) should wake up to emit a pre-reset reminder, a scheduled
// quota reset alert, or retry an undelivered pending event. Pure and non-mutating.
function nextScheduledAlertTimeMs(limits, state, options = {}) {
  const cfg = buildScheduledOptions(options);
  const normalized = normalizeResetDetectorState(state);
  let earliestMs = null;
  const consider = (candidateMs) => {
    if (!Number.isFinite(candidateMs)) return;
    if (earliestMs === null || candidateMs < earliestMs) earliestMs = candidateMs;
  };

  for (const [cycleKey, pending] of Object.entries(normalized.pendingEvents)) {
    const expired = (cfg.nowMs - pending.firstSeenAtMs) > cfg.pendingTtlMs;
    const provider = cleanText(pending.event?.provider).toLowerCase();
    if (expired || Object.hasOwn(normalized.notifiedCycles, cycleKey) || cfg.mutedSet.has(provider)) {
      continue;
    }
    consider(cfg.nowMs + Math.max(1_000, cfg.retryDelayMs));
  }

  if (!cfg.notifyOnReset && !cfg.notifyOnPreReset) {
    return earliestMs;
  }

  const seenKeys = new Set();
  const entries = extractEligibleWindows(limits, {
    includeExpiry: cfg.includeExpiry,
    includeCredits: cfg.includeCredits
  });

  for (const entry of entries) {
    if (seenKeys.has(entry.windowKey)) continue;
    seenKeys.add(entry.windowKey);
    if (cfg.mutedSet.has(entry.provider)) continue;

    const baseline = normalized.windows[entry.windowKey];
    const snap = resolveScheduledWindowSnapshot(entry, baseline);
    if (!snap) continue;

    if (
      cfg.notifyOnPreReset
      && snap.usedPercent !== null
      && snap.usedPercent > 0
      && cfg.nowMs < snap.resetsAtMs
    ) {
      const remainingPercent = Math.max(0, Math.min(100, 100 - snap.usedPercent));
      const preResetCycleKey = `pre_reset:${cfg.preResetMinutes}m:${entry.windowKey}@${snap.resetsAtIso}`;
      if (
        remainingPercent >= cfg.preResetMinRemainingPercent
        && !Object.hasOwn(normalized.notifiedCycles, preResetCycleKey)
        && !Object.hasOwn(normalized.pendingEvents, preResetCycleKey)
      ) {
        const triggerAtMs = snap.resetsAtMs - (cfg.preResetMinutes * 60_000);
        consider(Math.max(cfg.nowMs + 1_000, triggerAtMs));
      }
    }

    if (cfg.notifyOnReset && (snap.usedPercent === null || snap.usedPercent > 0)) {
      // Prefix scheduled offline resets separately from online Case-2 reset keys,
      // because an online reset from T1 -> T2 records `${windowKey}@${T2}` in
      // notifiedCycles; sharing that key would suppress the offline alarm at T2.
      const resetCycleKey = `scheduled_reset:${entry.windowKey}@${snap.resetsAtIso}`;
      const resetDueAtMs = snap.resetsAtMs + Math.max(0, cfg.scheduledResetBufferMs);
      const tooOld = (cfg.nowMs - snap.resetsAtMs) > cfg.pendingTtlMs;
      if (
        !tooOld
        && !Object.hasOwn(normalized.notifiedCycles, resetCycleKey)
        && !Object.hasOwn(normalized.pendingEvents, resetCycleKey)
      ) {
        consider(Math.max(cfg.nowMs + 1_000, resetDueAtMs));
      }
    }
  }

  return earliestMs;
}

// Evaluate due time-based alerts (pre-reset reminders and scheduled quota resets)
// when no client device is actively ingesting. Marks reset windows with
// `awaitingFreshReset: true` so waking devices do not emit duplicate reset alerts.
function detectScheduledLimitAlerts(limits, state, options = {}) {
  const cfg = buildScheduledOptions(options);
  const nextState = normalizeResetDetectorState(state);

  const isTriggerEnabled = (eventType) => {
    if (eventType === 'pre_reset') return cfg.notifyOnPreReset;
    if (eventType === 'reset') return cfg.notifyOnReset;
    if (eventType === 'threshold') return options.notifyOnThreshold === true;
    if (eventType === 'burn_rate') return options.notifyOnBurnRate === true;
    return false;
  };

  for (const [cycleKey, pending] of Object.entries(nextState.pendingEvents)) {
    const expired = (cfg.nowMs - pending.firstSeenAtMs) > cfg.pendingTtlMs;
    const eventType = cleanText(pending.event?.event).toLowerCase() || 'reset';
    if (expired || Object.hasOwn(nextState.notifiedCycles, cycleKey) || !isTriggerEnabled(eventType)) {
      delete nextState.pendingEvents[cycleKey];
    }
  }

  function enqueuePendingEvent(cycleKey, eventPayload) {
    if (
      Object.hasOwn(nextState.notifiedCycles, cycleKey)
      || Object.hasOwn(nextState.pendingEvents, cycleKey)
    ) {
      return;
    }
    nextState.pendingEvents[cycleKey] = {
      event: eventPayload,
      firstSeenAtMs: cfg.nowMs,
      deliveredChannels: {}
    };
  }

  if (cfg.notifyOnReset || cfg.notifyOnPreReset) {
    const seenKeys = new Set();
    const entries = extractEligibleWindows(limits, {
      includeExpiry: cfg.includeExpiry,
      includeCredits: cfg.includeCredits
    });

    for (const entry of entries) {
      if (seenKeys.has(entry.windowKey)) continue;
      seenKeys.add(entry.windowKey);
      if (cfg.mutedSet.has(entry.provider)) continue;

      const baseline = nextState.windows[entry.windowKey];
      const snap = resolveScheduledWindowSnapshot(entry, baseline);
      if (!snap) continue;

      // 1. Scheduled quota reset — due once nowMs reaches resetsAt (+ small buffer)
      // and still within pendingTtlMs so ancient snapshots never fire late ghosts.
      const resetDueAtMs = snap.resetsAtMs + Math.max(0, cfg.scheduledResetBufferMs);
      const resetDue = cfg.notifyOnReset
        && (snap.usedPercent === null || snap.usedPercent > 0)
        && cfg.nowMs >= resetDueAtMs
        && (cfg.nowMs - snap.resetsAtMs) <= cfg.pendingTtlMs;

      if (resetDue) {
        const cycleKey = `scheduled_reset:${entry.windowKey}@${snap.resetsAtIso}`;
        nextState.windows[entry.windowKey] = {
          resetsAt: snap.resetsAtIso,
          usedPercent: 0,
          awaitingFreshReset: true,
          staleResetsAtMs: snap.resetsAtMs,
          lastSeenAtMs: cfg.nowMs,
          providerUpdatedAt: entry.providerUpdatedAt,
          sampleAtMs: cfg.nowMs,
          burnRatePerMs: 0
        };
        enqueuePendingEvent(cycleKey, createEventForWindow({
          event: 'reset',
          cycleKey,
          provider: entry.provider,
          providerRow: entry.providerRow,
          window: entry.window,
          prevUsed: snap.usedPercent,
          nextUsed: 0,
          previousResetsAt: snap.resetsAtIso,
          resetsAt: null,
          nowMs: cfg.nowMs
        }));
        continue;
      }

      // 2. Pre-reset reminder — due inside [resetsAt - preResetMinutes, resetsAt).
      if (
        cfg.notifyOnPreReset
        && snap.usedPercent !== null
        && snap.usedPercent > 0
      ) {
        const msUntilReset = snap.resetsAtMs - cfg.nowMs;
        const remainingPercent = Math.max(0, Math.min(100, 100 - snap.usedPercent));
        if (
          msUntilReset > 0
          && msUntilReset <= (cfg.preResetMinutes * 60_000)
          && remainingPercent >= cfg.preResetMinRemainingPercent
        ) {
          const cycleKey = `pre_reset:${cfg.preResetMinutes}m:${entry.windowKey}@${snap.resetsAtIso}`;
          enqueuePendingEvent(cycleKey, createEventForWindow({
            event: 'pre_reset',
            cycleKey,
            provider: entry.provider,
            providerRow: entry.providerRow,
            window: entry.window,
            prevUsed: snap.usedPercent,
            nextUsed: snap.usedPercent,
            remainingPercent,
            minutesUntilReset: Math.max(1, Math.round(msUntilReset / 60_000)),
            previousResetsAt: snap.resetsAtIso,
            resetsAt: snap.resetsAtIso,
            nowMs: cfg.nowMs,
            limits
          }));
        }
      }
    }
  }

  nextState.notifiedCycles = pruneNotifiedCyclesMap(nextState.notifiedCycles, cfg.maxNotifiedCycles);

  const pendingEntries = Object.entries(nextState.pendingEvents)
    .filter(([cycleKey, pending]) => (
      !Object.hasOwn(nextState.notifiedCycles, cycleKey)
      && !cfg.mutedSet.has(cleanText(pending.event?.provider).toLowerCase())
    ))
    .sort((a, b) => (
      a[1].firstSeenAtMs !== b[1].firstSeenAtMs
        ? a[1].firstSeenAtMs - b[1].firstSeenAtMs
        : a[0].localeCompare(b[0])
    ));

  const events = [];
  const pendingDeliveredChannels = {};
  for (const [cycleKey, pending] of pendingEntries) {
    events.push(buildResetEvent(pending.event));
    pendingDeliveredChannels[cycleKey] = { ...pending.deliveredChannels };
  }

  return { events, nextState, pendingDeliveredChannels };
}

module.exports = {
  DEFAULT_ALARM_RETRY_DELAY_MS,
  DEFAULT_JITTER_TOLERANCE_MS,
  DEFAULT_MAX_NOTIFIED_CYCLES,
  DEFAULT_PENDING_TTL_MS,
  DEFAULT_SCHEDULED_RESET_BUFFER_MS,
  DEFAULT_WINDOW_TTL_MS,
  detectLimitResets,
  detectScheduledLimitAlerts,
  emptyResetDetectorState,
  markCyclesNotified,
  nextScheduledAlertTimeMs,
  normalizeResetDetectorState,
  recordChannelDeliveries
};
