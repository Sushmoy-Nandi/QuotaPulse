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
const { createSmtpSender: defaultCreateSmtpSender } = require('../../shared/notifications/smtp');

const STATE_VERSION = 1;
const MAX_DESKTOP_CYCLES = DEFAULT_MAX_NOTIFIED_CYCLES;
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
  let desktopNotifiedCycles = {};
  let stateLoaded = false;
  let lastPersistedJson = '';

  let liveDispatcher = null;
  let liveDispatcherKey = '';
  let localUpdateQueue = Promise.resolve();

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
        desktopNotifiedCycles = normalizeDesktopCycles(parsed.desktopNotifiedCycles);
        lastPersistedJson = JSON.stringify({
          version: STATE_VERSION,
          detectorState,
          desktopNotifiedCycles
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
      desktopNotifiedCycles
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
      event
    });
    if (result.ok && cycleKey) {
      recordDesktopNotified(cycleKey);
    }
    return result;
  }

  function ensureLiveDispatcher(cfg, secrets, appLocale = '') {
    const key = JSON.stringify({ cfg, secrets, appLocale });
    if (!liveDispatcher) {
      liveDispatcher = createNotificationDispatcher({
        config: cfg,
        secrets,
        fetch,
        createSmtpSender,
        onDesktopNotify: dispatchDesktopForEvent,
        appLocale: () => resolveAppLocale(null, appLocale),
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
      event
    });
    if (!result.ok) {
      return { ok: false, skipped: false, error: result.error, cycleKey };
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
      desktopNotifiedCycles: { ...desktopNotifiedCycles }
    };
  }

  return {
    extractSecrets: extractNotificationSecrets,
    getRedactedConfig,
    getState,
    handleLocalLimitsUpdate,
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
