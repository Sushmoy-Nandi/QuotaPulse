'use strict';

// Electron notification service: owns persisted reset-detector state,
// per-device desktop toast deduplication, local-mode dispatch, and test helpers.
// Keeps raw notification secrets strictly in main process memory / CredentialStore.

const fs = require('node:fs');
const {
  readRegularFileNoFollow,
  writePrivateJsonAtomic
} = require('../../shared/credentialStore');
const {
  DEFAULT_MAX_HISTORY_ENTRIES,
  MAX_BUDGET_NOTIFIED_CYCLES,
  appendAlertHistory,
  buildDigestReport,
  currentDigestKey,
  evaluateBudgetAlerts,
  isWithinQuietHours,
  nextDigestTimeMs
} = require('../../shared/notifications/advisors');
const {
  detectorOptionsFromConfig,
  hasActiveAlertTriggers,
  normalizeNotificationConfig,
  redactNotificationConfig
} = require('../../shared/notifications/config');
const { createNotificationDispatcher } = require('../../shared/notifications/dispatcher');
const {
  buildResetEvent,
  formatResetDesktopNotification,
  formatTestDesktopNotification
} = require('../../shared/notifications/payload');
const {
  DEFAULT_MAX_NOTIFIED_CYCLES,
  detectLimitResets,
  emptyResetDetectorState,
  normalizeResetDetectorState,
  recordChannelDeliveries
} = require('../../shared/notifications/resetDetector');
const {
  emptyRunawayGuardState,
  evaluateRunawayBurn,
  normalizeRunawayGuardState
} = require('../../shared/runawayGuard');
const { createSmtpSender: defaultCreateSmtpSender } = require('../../shared/notifications/smtp');

const STATE_VERSION = 1;
const MAX_DESKTOP_CYCLES = DEFAULT_MAX_NOTIFIED_CYCLES;
const HUB_DESKTOP_NOTIFY_WINDOW_MS = 60_000;
const HUB_DESKTOP_NOTIFY_MAX_PER_WINDOW = 8;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeKey(value) {
  const key = String(value === null || value === undefined ? '' : value).trim();
  return key && !UNSAFE_KEYS.has(key) ? key : '';
}

function extractNotificationSecrets(settings) {
  return {
    notifySmtpPassword: typeof settings?.notifySmtpPassword === 'string'
      ? settings.notifySmtpPassword
      : (typeof settings?.smtpPassword === 'string' ? settings.smtpPassword : ''),
    notifyEmailApiKey: typeof settings?.notifyEmailApiKey === 'string'
      ? settings.notifyEmailApiKey
      : (typeof settings?.emailApiKey === 'string' ? settings.emailApiKey : ''),
    notifyTelegramBotToken: typeof settings?.notifyTelegramBotToken === 'string'
      ? settings.notifyTelegramBotToken
      : (typeof settings?.telegramBotToken === 'string' ? settings.telegramBotToken : ''),
    notifyWebhookBearerToken: typeof settings?.notifyWebhookBearerToken === 'string'
      ? settings.notifyWebhookBearerToken
      : (typeof settings?.webhookBearerToken === 'string' ? settings.webhookBearerToken : '')
  };
}

function pruneCycleMap(map, maxEntries = MAX_DESKTOP_CYCLES) {
  const cap = Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : MAX_DESKTOP_CYCLES;
  const entries = Object.entries(map || {});
  if (entries.length <= cap) return { ...(map || {}) };

  const sorted = entries
    .map(([key, iso], index) => {
      const parsed = Date.parse(String(iso));
      return { key, iso, ms: Number.isFinite(parsed) ? parsed : 0, index };
    })
    .sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.index - b.index));

  const kept = sorted.slice(sorted.length - cap);
  const pruned = {};
  for (const item of kept) {
    pruned[item.key] = item.iso;
  }
  return pruned;
}

function normalizeDesktopCycles(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = safeKey(rawKey);
    if (!key) continue;
    const ms = Date.parse(String(value));
    if (Number.isFinite(ms)) {
      out[key] = new Date(ms).toISOString();
    }
  }
  return pruneCycleMap(out);
}

function normalizeBudgetState(raw) {
  const notifiedCycles = {};
  if (isPlainObject(raw) && isPlainObject(raw.notifiedCycles)) {
    for (const [rawKey, value] of Object.entries(raw.notifiedCycles)) {
      const key = safeKey(rawKey);
      if (!key) continue;
      const ms = Date.parse(String(value));
      if (Number.isFinite(ms)) {
        notifiedCycles[key] = new Date(ms).toISOString();
      }
    }
  }
  return {
    notifiedCycles: pruneCycleMap(notifiedCycles, MAX_BUDGET_NOTIFIED_CYCLES)
  };
}

function normalizeDigestState(raw) {
  const lastSentKey = typeof raw?.lastSentKey === 'string' ? raw.lastSentKey.trim() : '';
  return { lastSentKey };
}

function normalizeHistory(raw) {
  return appendAlertHistory(Array.isArray(raw) ? raw : [], null, DEFAULT_MAX_HISTORY_ENTRIES);
}

function resolveNowMs(now) {
  if (typeof now === 'function') {
    const val = now();
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return Date.now();
}

function createElectronNotificationService({
  stateFilePath = '',
  fetch = null,
  createSmtpSender = defaultCreateSmtpSender,
  showDesktopNotification = null,
  getAppLocale = null,
  logger = null,
  now = Date.now,
  fs: fsApi = fs
} = {}) {
  let detectorState = emptyResetDetectorState();
  let runawayState = emptyRunawayGuardState();
  let desktopNotifiedCycles = {};
  let history = [];
  let budgetState = { notifiedCycles: {} };
  let digestState = { lastSentKey: '' };
  let stateLoaded = false;
  let lastPersistedJson = '';

  let liveDispatcher = null;
  let liveDispatcherKey = '';
  let liveAppLocale = '';
  let localUpdateQueue = Promise.resolve();
  let lastFailedDigestAttempt = { key: '', atMs: 0 };
  let hubDesktopNotifyTimestamps = [];

  function loadStateOnce() {
    if (stateLoaded) return;
    stateLoaded = true;
    if (!stateFilePath) return;
    try {
      const rawText = readRegularFileNoFollow(stateFilePath, {
        fs: fsApi,
        description: 'Notification state',
        encoding: 'utf8',
        mode: 0o600
      });
      const parsed = JSON.parse(rawText);
      if (isPlainObject(parsed)) {
        detectorState = normalizeResetDetectorState(parsed.detectorState);
        runawayState = normalizeRunawayGuardState(parsed.runawayState);
        desktopNotifiedCycles = normalizeDesktopCycles(parsed.desktopNotifiedCycles);
        history = normalizeHistory(parsed.history);
        budgetState = normalizeBudgetState(parsed.budgetState);
        digestState = normalizeDigestState(parsed.digestState);
        lastPersistedJson = JSON.stringify({
          version: STATE_VERSION,
          detectorState,
          runawayState,
          desktopNotifiedCycles,
          history,
          budgetState,
          digestState
        });
      }
    } catch (error) {
      if (error?.code !== 'ENOENT' && logger && typeof logger.warn === 'function') {
        logger.warn(`Could not load notification state: ${error.message}`);
      }
    }
  }

  function persistState() {
    if (!stateFilePath) return;
    const payload = {
      version: STATE_VERSION,
      detectorState,
      runawayState,
      desktopNotifiedCycles,
      history,
      budgetState,
      digestState
    };
    const serialized = JSON.stringify(payload);
    if (serialized === lastPersistedJson) return;
    try {
      writePrivateJsonAtomic(stateFilePath, payload, { fs: fsApi });
      lastPersistedJson = serialized;
    } catch (error) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`Could not persist notification state: ${error.message}`);
      }
    }
  }

  function recordHistory(entry) {
    loadStateOnce();
    history = appendAlertHistory(history, entry, DEFAULT_MAX_HISTORY_ENTRIES);
    persistState();
  }

  function resolveAppLocale(settings, overrideLocale = '') {
    if (typeof overrideLocale === 'string' && overrideLocale.trim()) {
      return overrideLocale.trim();
    }
    const settingsLang = typeof settings?.language === 'string' ? settings.language.trim() : '';
    if (settingsLang && settingsLang.toLowerCase() !== 'auto') {
      return settingsLang;
    }
    if (typeof getAppLocale === 'function') {
      try {
        const resolved = getAppLocale();
        if (typeof resolved === 'string' && resolved.trim()) return resolved.trim();
      } catch (_) {}
    }
    return '';
  }

  function invokeDesktopNotification({
    title,
    body,
    provider = '',
    localIconRelPath = '',
    includeLogo = true,
    severity = '',
    colorKey = '',
    accentColor = '',
    silent = false,
    event = null,
    test = false
  }) {
    if (typeof showDesktopNotification !== 'function') {
      return { ok: false, error: 'Desktop notifications are unavailable' };
    }
    try {
      const outcome = showDesktopNotification({
        title,
        body,
        ...(provider ? { provider } : {}),
        ...(localIconRelPath ? { localIconRelPath } : {}),
        includeLogo: includeLogo !== false,
        ...(severity ? { severity } : {}),
        ...(colorKey ? { colorKey } : {}),
        ...(accentColor ? { accentColor } : {}),
        ...(silent ? { silent: true } : {}),
        event,
        test
      });
      if (outcome === false) {
        return { ok: false, error: 'Desktop notification rejected' };
      }
      if (outcome && typeof outcome === 'object' && outcome.ok === false) {
        return { ok: false, error: String(outcome.error || 'Desktop notification failed') };
      }
      return { ok: true, error: '' };
    } catch (error) {
      return { ok: false, error: error?.message || 'Desktop notification failed' };
    }
  }

  function recordDesktopNotified(cycleKey) {
    const key = safeKey(cycleKey);
    if (!key) return;
    desktopNotifiedCycles[key] = new Date(resolveNowMs(now)).toISOString();
    desktopNotifiedCycles = pruneCycleMap(desktopNotifiedCycles);
    persistState();
  }

  function dispatchDesktopForEvent(desktopPayload, event) {
    loadStateOnce();
    const cycleKey = safeKey(event?.cycleKey);
    if (cycleKey && Object.hasOwn(desktopNotifiedCycles, cycleKey)) {
      return { ok: true, skipped: true };
    }
    const result = invokeDesktopNotification({
      title: desktopPayload.title,
      body: desktopPayload.body,
      provider: desktopPayload.provider || event?.provider || '',
      localIconRelPath: desktopPayload.localIconRelPath || '',
      includeLogo: desktopPayload.includeLogo !== false,
      severity: desktopPayload.severity || '',
      colorKey: desktopPayload.colorKey || '',
      accentColor: desktopPayload.accentColor || '',
      silent: Boolean(desktopPayload?.silent),
      event
    });
    if (result.ok && cycleKey) {
      recordDesktopNotified(cycleKey);
    }
    return result;
  }

  function ensureLiveDispatcher(cfg, secrets, appLocale = '') {
    liveAppLocale = appLocale || '';
    const key = JSON.stringify({ cfg, secrets, appLocale: liveAppLocale });
    if (!liveDispatcher) {
      liveDispatcher = createNotificationDispatcher({
        config: cfg,
        secrets,
        fetch,
        createSmtpSender,
        onDesktopNotify: dispatchDesktopForEvent,
        onHistoryRecord: recordHistory,
        appLocale: () => resolveAppLocale(null, liveAppLocale),
        logger,
        now
      });
      liveDispatcherKey = key;
      return liveDispatcher;
    }
    if (key !== liveDispatcherKey) {
      liveDispatcher.updateConfig(cfg, secrets);
      liveDispatcherKey = key;
    }
    return liveDispatcher;
  }

  function getRedactedConfig(settings) {
    return redactNotificationConfig(settings?.notifications, extractNotificationSecrets(settings));
  }

  function showDesktopResetNotification(rawEvent, settings, options = {}) {
    loadStateOnce();
    const fromHub = options?.fromHub === true;
    const event = buildResetEvent(rawEvent);

    if (fromHub) {
      // Hub has already applied shared enabled/notifyOnReset/mutedProviders gating;
      // only gate locally on this device's desktopEnabled preference and dedup.
      if (settings?.notifications?.desktopEnabled === false) {
        return { ok: false, skipped: true, reason: 'disabled' };
      }
    } else {
      const cfg = normalizeNotificationConfig(settings?.notifications);
      if (!hasActiveAlertTriggers(cfg) || !cfg.desktopEnabled) {
        return { ok: false, skipped: true, reason: 'disabled' };
      }
      if (cfg.mutedProviders.includes(event.provider)) {
        return { ok: false, skipped: true, reason: 'muted' };
      }
    }

    const cycleKey = safeKey(event.cycleKey);
    if (cycleKey && Object.hasOwn(desktopNotifiedCycles, cycleKey)) {
      return { ok: false, skipped: true, reason: 'duplicate', cycleKey };
    }

    const formatCfg = normalizeNotificationConfig(
      fromHub && isPlainObject(options?.hubConfig) ? options.hubConfig : settings?.notifications
    );
    const nowMs = resolveNowMs(now);
    const quiet = isWithinQuietHours(formatCfg.quietHours, nowMs, formatCfg.timeZone);
    if (quiet.active && quiet.mode === 'suppress') {
      return { ok: false, skipped: true, reason: 'quiet_hours', cycleKey };
    }
    if (fromHub) {
      hubDesktopNotifyTimestamps = hubDesktopNotifyTimestamps.filter((ts) => (nowMs - ts) < HUB_DESKTOP_NOTIFY_WINDOW_MS);
      if (hubDesktopNotifyTimestamps.length >= HUB_DESKTOP_NOTIFY_MAX_PER_WINDOW) {
        return { ok: false, skipped: true, reason: 'rate_limited', cycleKey };
      }
    }
    const desktopPayload = formatResetDesktopNotification(event, {
      timeZone: formatCfg.timeZone,
      language: formatCfg.language,
      statusColors: formatCfg.statusColors,
      includeLogo: formatCfg.includeLogo,
      appLocale: resolveAppLocale(settings, options?.appLocale)
    });
    const result = invokeDesktopNotification({
      title: desktopPayload.title,
      body: desktopPayload.body,
      provider: desktopPayload.provider || event.provider,
      localIconRelPath: desktopPayload.localIconRelPath,
      includeLogo: desktopPayload.includeLogo,
      severity: desktopPayload.severity,
      colorKey: desktopPayload.colorKey,
      accentColor: desktopPayload.accentColor,
      silent: Boolean(rawEvent?.silent || (quiet.active && quiet.mode === 'silent')),
      event
    });
    if (!result.ok) {
      return { ok: false, skipped: false, error: result.error, cycleKey };
    }
    if (fromHub) {
      hubDesktopNotifyTimestamps.push(nowMs);
    }
    if (cycleKey) {
      recordDesktopNotified(cycleKey);
    }
    return { ok: true, skipped: false, title: desktopPayload.title, body: desktopPayload.body, cycleKey };
  }

  async function runLocalLimitsUpdate(nextLimits, { settings, hubMode } = {}) {
    const effectiveMode = hubMode ?? settings?.hubMode ?? 'local';
    // Hub owns external email/webhook fan-out in host and client modes.
    if (effectiveMode !== 'local') {
      return { skipped: true, reason: 'hub_managed', events: [], deliveredCycleKeys: [], results: [] };
    }
    if (!isPlainObject(nextLimits)) {
      return { skipped: true, reason: 'no_limits', events: [], deliveredCycleKeys: [], results: [] };
    }

    loadStateOnce();
    const cfg = normalizeNotificationConfig(settings?.notifications);
    const secrets = extractNotificationSecrets(settings);
    const nowMs = resolveNowMs(now);

    const { events, nextState, pendingDeliveredChannels } = detectLimitResets(null, nextLimits, detectorState, {
      ...detectorOptionsFromConfig(cfg),
      nowMs
    });

    if (!hasActiveAlertTriggers(cfg)) {
      // Keep window baselines fresh while disabled, without queueing stale alerts
      // that would burst if the user later enables notifications.
      nextState.pendingEvents = {};
      detectorState = nextState;
      persistState();
      return { skipped: true, reason: 'disabled', events: [], deliveredCycleKeys: [], results: [] };
    }

    detectorState = nextState;
    persistState();

    if (events.length === 0) {
      return { skipped: false, events: [], deliveredCycleKeys: [], results: [] };
    }

    const dispatcher = ensureLiveDispatcher(cfg, secrets, resolveAppLocale(settings));
    const dispatchResult = await dispatcher.dispatchEvents(events, {
      alreadyDeliveredByCycle: pendingDeliveredChannels
    });

    const deliveryUpdates = { ...(dispatchResult.newlyDeliveredChannelsByCycle || {}) };
    for (const cycleKey of dispatchResult.deliveredCycleKeys || []) {
      if (!Object.hasOwn(deliveryUpdates, cycleKey)) {
        deliveryUpdates[cycleKey] = {};
      }
    }
    if (Object.keys(deliveryUpdates).length > 0) {
      detectorState = recordChannelDeliveries(
        detectorState,
        deliveryUpdates,
        dispatchResult.activeChannels,
        resolveNowMs(now)
      );
      persistState();
    }

    return {
      skipped: false,
      events,
      deliveredCycleKeys: dispatchResult.deliveredCycleKeys,
      newlyDeliveredChannelsByCycle: dispatchResult.newlyDeliveredChannelsByCycle,
      activeChannels: dispatchResult.activeChannels,
      results: dispatchResult.results
    };
  }

  function handleLocalLimitsUpdate(nextLimits, context = {}) {
    const run = () => runLocalLimitsUpdate(nextLimits, context);
    const promise = localUpdateQueue.then(run, run);
    localUpdateQueue = promise.then(() => {}, () => {});
    return promise;
  }

  async function runLocalStatsUpdate(stats, { settings, hubMode } = {}) {
    const effectiveMode = hubMode ?? settings?.hubMode ?? 'local';
    if (effectiveMode !== 'local') {
      return { skipped: true, reason: 'hub_managed', budgetEvents: [], digestSent: false };
    }
    if (!isPlainObject(stats)) {
      return { skipped: true, reason: 'no_stats', budgetEvents: [], digestSent: false };
    }

    loadStateOnce();
    const cfg = normalizeNotificationConfig(settings?.notifications);
    if (!cfg.enabled) {
      return { skipped: true, reason: 'disabled', budgetEvents: [], digestSent: false };
    }

    const secrets = extractNotificationSecrets(settings);
    const nowMs = resolveNowMs(now);
    const appLocale = resolveAppLocale(settings);
    let budgetEvents = [];
    let budgetResult = null;
    let digestSent = false;
    let digestResult = null;

    if (cfg.budget?.enabled) {
      const evaluated = evaluateBudgetAlerts(stats, cfg.budget, budgetState, {
        nowMs,
        timeZone: cfg.timeZone
      });
      budgetEvents = evaluated.events;
      budgetState = evaluated.nextBudgetState;
      persistState();
      if (budgetEvents.length > 0) {
        const dispatcher = ensureLiveDispatcher(cfg, secrets, appLocale);
        budgetResult = await dispatcher.dispatchBudgetEvents(budgetEvents);
      }
    }

    if (cfg.digest?.enabled) {
      const dueAtMs = nextDigestTimeMs(cfg.digest, digestState.lastSentKey, nowMs, cfg.timeZone);
      if (typeof dueAtMs === 'number' && Number.isFinite(dueAtMs) && dueAtMs <= nowMs) {
        const periodKey = currentDigestKey(cfg.digest, nowMs, cfg.timeZone);
        const recentlyFailed = lastFailedDigestAttempt.key === periodKey
          && (nowMs - lastFailedDigestAttempt.atMs) < 300_000;
        if (!recentlyFailed) {
          const report = buildDigestReport(stats, stats?.limits || null, {
            frequency: cfg.digest.frequency,
            nowMs,
            timeZone: cfg.timeZone
          });
          const dispatcher = ensureLiveDispatcher(cfg, secrets, appLocale);
          digestResult = await dispatcher.sendDigest(report);
          if (digestResult?.ok) {
            digestState = { lastSentKey: report.periodKey || periodKey };
            lastFailedDigestAttempt = { key: '', atMs: 0 };
            persistState();
            digestSent = true;
          } else if (Array.isArray(digestResult?.activeChannels) && digestResult.activeChannels.length > 0) {
            lastFailedDigestAttempt = { key: periodKey, atMs: nowMs };
          }
        }
      }
    }

    return {
      skipped: false,
      budgetEvents,
      budgetResult,
      digestSent,
      digestResult
    };
  }

  function handleLocalStatsUpdate(stats, context = {}) {
    const run = () => runLocalStatsUpdate(stats, context);
    const promise = localUpdateQueue.then(run, run);
    localUpdateQueue = promise.then(() => {}, () => {});
    return promise;
  }

  async function sendDigestNow({ stats, limits, config, secrets, appLocale } = {}) {
    loadStateOnce();
    const cfg = normalizeNotificationConfig(config);
    const resolvedSecrets = extractNotificationSecrets(secrets);
    const nowMs = resolveNowMs(now);
    const report = buildDigestReport(
      isPlainObject(stats) ? stats : {},
      isPlainObject(limits) ? limits : (isPlainObject(stats?.limits) ? stats.limits : null),
      {
        frequency: cfg.digest?.frequency || 'daily',
        nowMs,
        timeZone: cfg.timeZone
      }
    );
    const dispatcher = ensureLiveDispatcher(cfg, resolvedSecrets, resolveAppLocale(null, appLocale));
    return dispatcher.sendDigest(report);
  }

  function getHistory() {
    loadStateOnce();
    return history.map((item) => ({ ...item }));
  }

  function testDesktop({ title, body, config, settings, appLocale } = {}) {
    if (title !== undefined || body !== undefined) {
      const finalTitle = String(title || 'QuotaPulse').trim() || 'QuotaPulse';
      const finalBody = String(body || 'Desktop quota-reset notifications are working.').trim();
      const cfg = normalizeNotificationConfig(config || settings?.notifications);
      return invokeDesktopNotification({
        title: finalTitle,
        body: finalBody,
        provider: 'quotapulse',
        includeLogo: cfg.includeLogo,
        test: true
      });
    }
    const cfg = normalizeNotificationConfig(config || settings?.notifications);
    const payload = formatTestDesktopNotification('QuotaPulse', {
      timeZone: cfg.timeZone,
      language: cfg.language,
      statusColors: cfg.statusColors,
      includeLogo: cfg.includeLogo,
      appLocale: resolveAppLocale(settings, appLocale)
    });
    return invokeDesktopNotification({
      title: payload.title,
      body: payload.body,
      provider: payload.provider,
      localIconRelPath: payload.localIconRelPath,
      includeLogo: payload.includeLogo,
      severity: payload.severity,
      colorKey: payload.colorKey,
      accentColor: payload.accentColor,
      test: true
    });
  }

  async function testEmail({ config, secrets, recipients, runtimeLabel, appLocale } = {}) {
    const normalized = normalizeNotificationConfig(config);
    const dispatcher = createNotificationDispatcher({
      config: normalized,
      secrets: extractNotificationSecrets(secrets),
      fetch,
      createSmtpSender,
      appLocale: resolveAppLocale(null, appLocale),
      logger,
      now
    });
    return dispatcher.testEmail({
      recipients,
      runtimeLabel: runtimeLabel || 'QuotaPulse'
    });
  }

  async function testTelegram({ config, secrets, chatIds, runtimeLabel, appLocale } = {}) {
    const normalized = normalizeNotificationConfig(config);
    const dispatcher = createNotificationDispatcher({
      config: normalized,
      secrets: extractNotificationSecrets(secrets),
      fetch,
      createSmtpSender,
      appLocale: resolveAppLocale(null, appLocale),
      logger,
      now
    });
    return dispatcher.testTelegram({
      chatIds,
      runtimeLabel: runtimeLabel || 'QuotaPulse'
    });
  }

  async function testWebhook({ config, secrets, runtimeLabel, appLocale } = {}) {
    const normalized = normalizeNotificationConfig(config);
    const resolvedSecrets = extractNotificationSecrets(secrets);
    const dispatcher = ensureLiveDispatcher(normalized, resolvedSecrets, resolveAppLocale(null, appLocale));
    return dispatcher.testWebhook({
      runtimeLabel: runtimeLabel || 'QuotaPulse'
    });
  }

  function getState() {
    loadStateOnce();
    return {
      version: STATE_VERSION,
      detectorState: normalizeResetDetectorState(detectorState),
      desktopNotifiedCycles: { ...desktopNotifiedCycles },
      history: history.map((item) => ({ ...item })),
      budgetState: normalizeBudgetState(budgetState),
      digestState: normalizeDigestState(digestState)
    };
  }

  async function checkRunawayBurn({ limits, stats, idleSeconds = 0, settings, hubMode } = {}) {
    loadStateOnce();
    const cfg = normalizeNotificationConfig(settings?.notifications);
    const nowMs = resolveNowMs(now);
    const evaluated = evaluateRunawayBurn({
      limits,
      stats,
      state: runawayState,
      options: {
        nowMs,
        idleSeconds,
        mutedProviders: cfg.mutedProviders
      }
    });
    runawayState = evaluated.nextState;
    persistState();

    if (evaluated.events.length === 0) {
      return { events: [], dispatched: false };
    }
    const effectiveMode = hubMode ?? settings?.hubMode ?? 'local';
    if (effectiveMode === 'local' && cfg.enabled) {
      const secrets = extractNotificationSecrets(settings);
      const dispatcher = ensureLiveDispatcher(cfg, secrets, resolveAppLocale(settings));
      await dispatcher.dispatchEvents(evaluated.events);
      return { events: evaluated.events, dispatched: true };
    }
    if (cfg.desktopEnabled !== false) {
      for (const evt of evaluated.events) {
        showDesktopResetNotification(evt, settings, { fromHub: true });
      }
      return { events: evaluated.events, dispatched: true };
    }
    return { events: evaluated.events, dispatched: false };
  }

  return {
    checkRunawayBurn,
    extractSecrets: extractNotificationSecrets,
    getHistory,
    getRedactedConfig,
    getState,
    handleLocalLimitsUpdate,
    handleLocalStatsUpdate,
    sendDigestNow,
    showDesktopResetNotification,
    testDesktop,
    testEmail,
    testTelegram,
    testWebhook
  };
}

module.exports = {
  createElectronNotificationService,
  extractNotificationSecrets
};
