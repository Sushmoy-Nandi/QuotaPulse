'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { URL } = require('node:url');
const {
  aggregateDevices,
  mergeDeviceRecord,
  aggregateHistory,
  stripSessionTextFromDeviceRecord
} = require('../shared/usage');
const { DEFAULT_STALE_AFTER_MS } = require('../shared/syncUploadInterval');
const { deviceHistoryRevision, historyPreview, historyRevision } = require('../shared/history');
const {
  emptySubscriptionDocument,
  isStaleSubscriptionWrite,
  subscriptionDocument
} = require('../shared/subscriptionDisplay');
const { CURRENCY_CODES, normalizeCurrency } = require('../shared/currency');
const { currentHubBuild } = require('../shared/hubBuildIdentity');
const {
  freshnessEvent,
  hubStatsContentKey,
  wantsFreshnessEvents,
  wantsMinimalResponse
} = require('../shared/hubProtocol');
const {
  createSsrfGuardedFetch,
  isAuthorized,
  readJsonBody,
  sendJson,
  sendText,
  timingSafeEqualText
} = require('../shared/http');
const { loadDotEnv, parseArgs, projectRoot, readJson, writeJsonAtomic } = require('../shared/config');
const { renderMobileDashboardHtml, renderWebManifestJson } = require('../shared/hub/mobileDashboard');
const { emptyRunawayGuardState, evaluateRunawayBurn } = require('../shared/runawayGuard');
const { renderPublicBadgeSvg, renderPulseCardSvg, renderWrappedCardSvg } = require('../shared/svgCard');
const {
  appendAlertHistory,
  buildDigestReport,
  currentDigestKey,
  evaluateBudgetAlerts,
  nextDigestTimeMs
} = require('../shared/notifications/advisors');
const {
  bindOperatorNotificationSecrets,
  detectorOptionsFromConfig,
  emptyNotificationDocument,
  hasActiveAlertTriggers,
  isStaleNotificationWrite,
  normalizeNotificationConfig,
  notificationConfigFromEnv,
  notificationDocument,
  notificationSecretBindingsFromConfig,
  redactNotificationConfig,
  validateNotificationConfigInput
} = require('../shared/notifications/config');
const { createNotificationDispatcher } = require('../shared/notifications/dispatcher');
const {
  detectLimitResets,
  emptyResetDetectorState,
  markCyclesNotified,
  normalizeResetDetectorState,
  recordChannelDeliveries
} = require('../shared/notifications/resetDetector');
const { createSmtpSender } = require('../shared/notifications/smtp');
const { createTelegramSender } = require('../shared/notifications/telegram');
const {
  answerTelegramCallbackQuery,
  handleTelegramWebhookUpdate,
  registerTelegramBotWebhook
} = require('../shared/notifications/telegramBot');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_SSE_ANNOUNCED_CYCLES = 500;
const MUTE_PROVIDER_RE = /^[a-z0-9._-]{1,64}$/;
const UNSAFE_MUTE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const PWA_SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: https://raw.githubusercontent.com; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff'
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeNotificationSecrets(input) {
  const src = isPlainObject(input) ? input : {};
  return {
    notifySmtpPassword: typeof src.notifySmtpPassword === 'string'
      ? src.notifySmtpPassword
      : (typeof src.smtpPassword === 'string' ? src.smtpPassword : ''),
    notifyEmailApiKey: typeof src.notifyEmailApiKey === 'string'
      ? src.notifyEmailApiKey.trim()
      : (typeof src.emailApiKey === 'string' ? src.emailApiKey.trim() : ''),
    notifyTelegramBotToken: typeof src.notifyTelegramBotToken === 'string'
      ? src.notifyTelegramBotToken.trim()
      : (typeof src.telegramBotToken === 'string' ? src.telegramBotToken.trim() : ''),
    notifyWebhookBearerToken: typeof src.notifyWebhookBearerToken === 'string'
      ? src.notifyWebhookBearerToken.trim()
      : (typeof src.webhookBearerToken === 'string' ? src.webhookBearerToken.trim() : '')
  };
}

function normalizeStoredMutes(rawMutes, nowMs = Date.now()) {
  const out = {};
  if (!isPlainObject(rawMutes)) return out;
  for (const [rawKey, rawUntil] of Object.entries(rawMutes)) {
    const key = String(rawKey || '').trim().toLowerCase();
    const untilMs = Number(rawUntil);
    if (key && Number.isFinite(untilMs) && untilMs > nowMs) {
      out[key] = Math.round(untilMs);
    }
  }
  return out;
}

function normalizeStoredBudget(rawBudget) {
  const notifiedCycles = {};
  if (isPlainObject(rawBudget) && isPlainObject(rawBudget.notifiedCycles)) {
    for (const [key, val] of Object.entries(rawBudget.notifiedCycles)) {
      if (typeof key === 'string' && key.trim() && typeof val === 'string' && val.trim()) {
        notifiedCycles[key.trim()] = val.trim();
      }
    }
  }
  return { notifiedCycles };
}

function normalizeStoredDigest(rawDigest) {
  return {
    lastSentKey: typeof rawDigest?.lastSentKey === 'string' ? rawDigest.lastSentKey.trim() : ''
  };
}

function normalizeStoredSecretBindings(raw) {
  if (!isPlainObject(raw)) return { webhookOrigin: '', emailApiOrigin: '', smtpHost: '' };
  return {
    webhookOrigin: typeof raw.webhookOrigin === 'string' ? raw.webhookOrigin.trim().toLowerCase() : '',
    emailApiOrigin: typeof raw.emailApiOrigin === 'string' ? raw.emailApiOrigin.trim().toLowerCase() : '',
    smtpHost: typeof raw.smtpHost === 'string' ? raw.smtpHost.trim().toLowerCase() : ''
  };
}

function normalizeStoredNotifications(raw, nowMs = Date.now()) {
  const src = isPlainObject(raw) ? raw : {};
  const rawDoc = isPlainObject(src.document) ? src.document : null;
  const document = rawDoc
    ? {
        version: 1,
        updatedAt: typeof rawDoc.updatedAt === 'string' ? rawDoc.updatedAt.trim() : '',
        config: normalizeNotificationConfig(rawDoc.config)
      }
    : emptyNotificationDocument();
  return {
    document,
    secretBindings: normalizeStoredSecretBindings(src.secretBindings),
    state: isPlainObject(src.state) ? normalizeResetDetectorState(src.state) : emptyResetDetectorState(),
    history: appendAlertHistory(Array.isArray(src.history) ? src.history : [], null),
    budget: normalizeStoredBudget(src.budget),
    digest: normalizeStoredDigest(src.digest),
    mutes: normalizeStoredMutes(src.mutes, nowMs)
  };
}

// Without a secret the hub cannot tell its own widget from any other caller, so it
// must not expose account identity (email/plan/key) to the network. Binding to
// loopback keeps an unauthenticated hub usable locally while refusing LAN/remote
// reach; set a secret to bind a non-loopback address and accept other devices.
function resolveBindHost(host, secret) {
  const requested = String(host || '').trim() || '0.0.0.0';
  if (secret) return requested;
  return LOOPBACK_HOSTS.has(requested.toLowerCase()) ? requested : '127.0.0.1';
}

function createHub({
  port = 17321,
  host = '0.0.0.0',
  secret = '',
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
  broadcastDelayMs = 100,
  dataFile = path.join(projectRoot(), 'data', 'devices.json'),
  logger = console,
  notificationConfig = null,
  notificationSecrets = null,
  fetchImpl = null,
  guardNotificationFetch = false,
  onLimitReset = null,
  now = Date.now,
  digestCheckIntervalMs = 60_000
} = {}) {
  function nowMs() {
    return typeof now === 'function' ? now() : Date.now();
  }

  const store = readJson(dataFile, { version: 1, devices: {} }) || { version: 1, devices: {} };
  let nodeRunawayState = emptyRunawayGuardState();
  if (!store.devices || typeof store.devices !== 'object') store.devices = {};
  // Subscriptions are shared by every device on this hub rather than owned by one
  // of them, so they sit beside the device map rather than inside it.
  if (!store.subscriptions || typeof store.subscriptions !== 'object') {
    store.subscriptions = emptySubscriptionDocument();
  }
  // Notification config, alert history, budget/digest state, mutes, and
  // reset-detector state sit beside devices and subscriptions. Secrets stay
  // strictly in memory and are never persisted here.
  store.notifications = normalizeStoredNotifications(store.notifications, nowMs());
  const fallbackNotificationConfig = isPlainObject(notificationConfig)
    ? normalizeNotificationConfig(notificationConfig)
    : null;
  const rawStartupConfig = isPlainObject(notificationConfig) ? notificationConfig : null;
  let activeNotificationSecrets = normalizeNotificationSecrets(notificationSecrets);
  const startupBindings = {
    webhookOrigin: rawStartupConfig?.webhook?.url
      ? notificationSecretBindingsFromConfig(fallbackNotificationConfig).webhookOrigin
      : '',
    emailApiOrigin: rawStartupConfig?.emailApi?.url
      ? notificationSecretBindingsFromConfig(fallbackNotificationConfig).emailApiOrigin
      : '',
    smtpHost: rawStartupConfig?.smtp?.host
      ? notificationSecretBindingsFromConfig(fallbackNotificationConfig).smtpHost
      : ''
  };
  let operatorSecretBindings = {
    webhookOrigin: startupBindings.webhookOrigin || store.notifications.secretBindings.webhookOrigin || '',
    emailApiOrigin: startupBindings.emailApiOrigin || store.notifications.secretBindings.emailApiOrigin || '',
    smtpHost: startupBindings.smtpHost || store.notifications.secretBindings.smtpHost || ''
  };

  function resolveEffectiveNotificationConfig() {
    if (store.notifications.document.updatedAt) {
      return store.notifications.document.config;
    }
    return fallbackNotificationConfig || store.notifications.document.config;
  }

  function resolveBoundNotificationSecrets(cfg = resolveEffectiveNotificationConfig()) {
    return bindOperatorNotificationSecrets(cfg, operatorSecretBindings, activeNotificationSecrets).secrets;
  }

  function effectiveDetectorOptions(cfg) {
    const base = detectorOptionsFromConfig(cfg);
    const currentMs = nowMs();
    const activeMutes = normalizeStoredMutes(store.notifications.mutes, currentMs);
    store.notifications.mutes = activeMutes;
    const tempMuted = Object.keys(activeMutes);
    if (tempMuted.length === 0) return base;
    return {
      ...base,
      mutedProviders: [...new Set([...(base.mutedProviders || []), ...tempMuted])]
    };
  }

  function deriveTelegramWebhookSecret() {
    const botToken = activeNotificationSecrets.notifyTelegramBotToken;
    if (!secret || !botToken) return '';
    return crypto
      .createHash('sha256')
      .update(`quotapulse-tg-webhook:${secret}:${botToken}`, 'utf8')
      .digest('hex')
      .slice(0, 48);
  }

  function recordNotificationHistory(entry) {
    store.notifications.history = appendAlertHistory(store.notifications.history, entry);
    try {
      persist();
    } catch (error) {
      (logger.warn || logger.error || console.warn)(`Failed to persist alert history: ${error.message}`);
    }
  }

  const rawFetchImpl = fetchImpl || globalThis.fetch;
  const guardedNetworkFetch = (!fetchImpl || guardNotificationFetch)
    ? createSsrfGuardedFetch(rawFetchImpl, { allowLoopback: true })
    : rawFetchImpl;
  const initialNotifConfig = resolveEffectiveNotificationConfig();
  const notificationDispatcher = createNotificationDispatcher({
    config: initialNotifConfig,
    secrets: resolveBoundNotificationSecrets(initialNotifConfig),
    fetch: (...args) => guardedNetworkFetch(...args),
    createSmtpSender,
    onHistoryRecord: recordNotificationHistory,
    mutedUntilByProvider: () => store.notifications.mutes || {},
    now: nowMs,
    logger
  });
  const pendingNotificationDeliveries = new Set();
  const inFlightCycleKeys = new Set();
  const sseAnnouncedCycleKeys = new Set();
  let digestTimer = null;
  let digestInFlight = false;

  function rememberSseCycleKey(cycleKey) {
    if (!cycleKey) return;
    sseAnnouncedCycleKeys.add(cycleKey);
    if (sseAnnouncedCycleKeys.size > MAX_SSE_ANNOUNCED_CYCLES) {
      const oldest = sseAnnouncedCycleKeys.values().next().value;
      if (oldest !== undefined) sseAnnouncedCycleKeys.delete(oldest);
    }
  }

  const bindHost = resolveBindHost(host, secret);

  function persist() {
    store.version = 1;
    store.savedAt = new Date().toISOString();
    writeJsonAtomic(dataFile, store);
  }

  function getStats() {
    const stats = aggregateDevices(Object.values(store.devices), staleAfterMs, nowMs());
    stats.staleAfterMs = staleAfterMs;
    const history = aggregateHistory(Object.values(store.devices));
    stats.historyPreview = historyPreview(history);
    stats.historyRevision = historyRevision(history);
    stats.deviceHistoryRevision = deviceHistoryRevision(Object.values(store.devices));
    // The version of the shared subscription list, never the list itself. A
    // device compares it against the copy it holds and re-reads only when it has
    // been overtaken, so learning about another device's edit costs nothing in
    // the steady state and does not put what the user pays into every frame.
    stats.subscriptionsUpdatedAt = store.subscriptions?.updatedAt || '';
    return stats;
  }

  function getHistory() {
    return aggregateHistory(Object.values(store.devices));
  }

  function getDevices() {
    return Object.values(store.devices);
  }

  const sseClients = new Set();
  const statsListeners = new Set();
  let broadcastTimer = null;
  let lastSseContentKey = '';

  function sseFormat(event, data) {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  function writeSse(client, event, data) {
    try {
      client.res.write(sseFormat(event, data));
      return true;
    } catch (_) {
      sseClients.delete(client);
      return false;
    }
  }

  function notifyStatsListeners(reason, stats = getStats(), at = new Date().toISOString()) {
    for (const listener of statsListeners) {
      try { listener(stats, reason, at); } catch (_) { /* listener errors must not break ingest */ }
    }
  }

  function broadcastStats(reason = 'update') {
    if (broadcastTimer) {
      clearTimeout(broadcastTimer);
      broadcastTimer = null;
    }
    if (sseClients.size === 0 && statsListeners.size === 0) return;
    const stats = getStats();
    const at = new Date().toISOString();
    if (sseClients.size > 0) {
      lastSseContentKey = hubStatsContentKey(stats);
      for (const client of sseClients) writeSse(client, 'stats', { type: 'stats', reason, stats, at });
    }
    notifyStatsListeners(reason, stats, at);
  }

  function flushQueuedStatsBroadcast() {
    broadcastTimer = null;
    if (sseClients.size === 0) return;
    const stats = getStats();
    const nextContentKey = hubStatsContentKey(stats);
    const at = new Date().toISOString();
    if (!lastSseContentKey || nextContentKey !== lastSseContentKey) {
      lastSseContentKey = nextContentKey;
      for (const client of sseClients) writeSse(client, 'stats', { type: 'stats', reason: 'ingest', stats, at });
      return;
    }
    const event = freshnessEvent(stats, 'ingest', at);
    for (const client of sseClients) {
      if (client.freshnessEvents) {
        writeSse(client, 'freshness', event);
      } else {
        writeSse(client, 'stats', { type: 'stats', reason: 'ingest', stats, at });
      }
    }
  }

  function queueStatsBroadcast() {
    if (sseClients.size === 0 || broadcastTimer) return;
    broadcastTimer = setTimeout(flushQueuedStatsBroadcast, Math.max(0, Number(broadcastDelayMs) || 0));
  }

  function broadcastNotifications(updatedAt, config) {
    if (sseClients.size === 0) return;
    const payload = {
      type: 'notifications',
      updatedAt,
      config,
      at: new Date().toISOString()
    };
    for (const client of sseClients) {
      writeSse(client, 'notifications', payload);
    }
  }

  function enqueueNotificationDelivery(events, alreadyDeliveredByCycle) {
    const keys = events.map((event) => event.cycleKey).filter(Boolean);
    for (const key of keys) inFlightCycleKeys.add(key);

    const task = Promise.resolve()
      .then(() => notificationDispatcher.dispatchEvents(events, { alreadyDeliveredByCycle }))
      .then((outcome) => {
        const newlyDelivered = outcome?.newlyDeliveredChannelsByCycle || {};
        const deliveredKeys = Array.isArray(outcome?.deliveredCycleKeys)
          ? outcome.deliveredCycleKeys
          : [];
        const hasChannelUpdates = Object.keys(newlyDelivered).length > 0;
        if (hasChannelUpdates || deliveredKeys.length > 0) {
          let updatedState = store.notifications.state;
          if (hasChannelUpdates) {
            updatedState = recordChannelDeliveries(
              updatedState,
              newlyDelivered,
              outcome?.activeChannels
            );
          }
          if (deliveredKeys.length > 0) {
            updatedState = markCyclesNotified(updatedState, deliveredKeys);
          }
          store.notifications.state = updatedState;
          try {
            persist();
          } catch (error) {
            (logger.warn || logger.error || console.warn)(`Failed to persist notified reset cycles: ${error.message}`);
          }
        }
        return outcome;
      })
      .catch((error) => {
        (logger.warn || logger.error || console.warn)(`Notification dispatch failed: ${error.message}`);
      })
      .finally(() => {
        for (const key of keys) inFlightCycleKeys.delete(key);
        pendingNotificationDeliveries.delete(task);
      });

    pendingNotificationDeliveries.add(task);
    return task;
  }

  function enqueueBudgetNotificationDelivery(events) {
    const task = Promise.resolve()
      .then(() => notificationDispatcher.dispatchBudgetEvents(events))
      .catch((error) => {
        (logger.warn || logger.error || console.warn)(`Budget notification dispatch failed: ${error.message}`);
      })
      .finally(() => {
        pendingNotificationDeliveries.delete(task);
      });

    pendingNotificationDeliveries.add(task);
    return task;
  }

  async function maybeSendScheduledDigest() {
    if (digestInFlight) return false;
    const effectiveConfig = resolveEffectiveNotificationConfig();
    const hasExternalChannel = Boolean(
      effectiveConfig.emailEnabled || effectiveConfig.telegramEnabled || effectiveConfig.webhookEnabled
    );
    if (!effectiveConfig.enabled || !effectiveConfig.digest?.enabled || !hasExternalChannel) {
      return false;
    }
    const currentMs = nowMs();
    const dueAtMs = nextDigestTimeMs(
      effectiveConfig.digest,
      store.notifications.digest?.lastSentKey || '',
      currentMs,
      effectiveConfig.timeZone
    );
    if (dueAtMs === null || dueAtMs > currentMs) {
      return false;
    }
    digestInFlight = true;
    const task = (async () => {
      try {
        const stats = getStats();
        const report = buildDigestReport(stats, stats.limits, {
          frequency: effectiveConfig.digest.frequency || 'daily',
          nowMs: currentMs,
          timeZone: effectiveConfig.timeZone
        });
        const res = await notificationDispatcher.sendDigest(report);
        if (res?.ok) {
          store.notifications.digest = {
            lastSentKey: currentDigestKey(effectiveConfig.digest, currentMs, effectiveConfig.timeZone)
          };
          try {
            persist();
          } catch (error) {
            (logger.warn || logger.error || console.warn)(`Failed to persist digest state: ${error.message}`);
          }
          return true;
        }
        return false;
      } catch (error) {
        (logger.warn || logger.error || console.warn)(`Scheduled digest failed: ${error.message}`);
        return false;
      } finally {
        digestInFlight = false;
        pendingNotificationDeliveries.delete(task);
      }
    })();
    pendingNotificationDeliveries.add(task);
    return task;
  }

  async function flushNotifications() {
    while (pendingNotificationDeliveries.size > 0) {
      await Promise.allSettled([...pendingNotificationDeliveries]);
    }
  }

  // Transport-agnostic core: both the HTTP POST handler and the same-process
  // widget call these, so a host-mode widget never has to loopback to itself.
  function ingest(payload) {
    if (!payload || (!payload.deviceId && !payload.id)) {
      throw new Error('deviceId_required');
    }
    const currentMs = nowMs();
    const deviceId = String(payload.deviceId || payload.id);
    const prevLimits = aggregateDevices(Object.values(store.devices), staleAfterMs, currentMs).limits;
    const existing = stripSessionTextFromDeviceRecord(store.devices[deviceId]);
    const incoming = stripSessionTextFromDeviceRecord(payload);
    const record = mergeDeviceRecord(existing, { ...incoming, receivedAt: new Date(currentMs).toISOString() });
    store.devices[record.deviceId] = record;

    const effectiveConfig = resolveEffectiveNotificationConfig();
    const nextStats = aggregateDevices(Object.values(store.devices), staleAfterMs, currentMs);
    const nextLimits = nextStats.limits;
    const { events, nextState, pendingDeliveredChannels } = detectLimitResets(
      prevLimits,
      nextLimits,
      store.notifications.state,
      { ...effectiveDetectorOptions(effectiveConfig), nowMs: currentMs }
    );
    const notificationsActive = hasActiveAlertTriggers(effectiveConfig);
    if (!notificationsActive) {
      nextState.pendingEvents = {};
    }
    store.notifications.state = nextState;

    const hasExternalChannel = Boolean(
      effectiveConfig.emailEnabled || effectiveConfig.telegramEnabled || effectiveConfig.webhookEnabled
    );

    let eventsToDispatch = [];
    if (notificationsActive && events.length > 0) {
      const newEvents = events.filter((event) => !inFlightCycleKeys.has(event.cycleKey));
      if (newEvents.length > 0) {
        const at = new Date(currentMs).toISOString();
        for (const event of newEvents) {
          if (!sseAnnouncedCycleKeys.has(event.cycleKey)) {
            rememberSseCycleKey(event.cycleKey);
            for (const client of sseClients) {
              writeSse(client, 'limitReset', { type: 'limitReset', event, at });
            }
            if (typeof onLimitReset === 'function') {
              try { onLimitReset(event); } catch (_) { /* listener errors must not break ingest */ }
            }
          }
        }
        if (hasExternalChannel) {
          eventsToDispatch = newEvents;
        } else {
          // No external channel (email, Telegram, or webhook) is enabled: mark cycles
          // notified immediately after SSE broadcast so pendingEvents do not linger
          // and re-emit after restart.
          store.notifications.state = markCyclesNotified(
            store.notifications.state,
            newEvents.map((event) => event.cycleKey),
            currentMs
          );
        }
      }
    }

    let budgetEventsToDispatch = [];
    if (effectiveConfig.enabled && effectiveConfig.budget?.enabled && hasExternalChannel) {
      const { events: budgetEvents, nextBudgetState } = evaluateBudgetAlerts(
        nextStats,
        effectiveConfig.budget,
        store.notifications.budget,
        { nowMs: currentMs, timeZone: effectiveConfig.timeZone }
      );
      store.notifications.budget = nextBudgetState;
      if (budgetEvents.length > 0) {
        budgetEventsToDispatch = budgetEvents;
      }
    }

    persist();
    if (eventsToDispatch.length > 0) {
      enqueueNotificationDelivery(eventsToDispatch, pendingDeliveredChannels);
    }
    if (budgetEventsToDispatch.length > 0) {
      enqueueBudgetNotificationDelivery(budgetEventsToDispatch);
    }
    if (statsListeners.size > 0) notifyStatsListeners('ingest');
    queueStatsBroadcast();
    return record;
  }

  function deleteDevice(deviceId) {
    delete store.devices[deviceId];
    persist();
    broadcastStats('delete');
  }

  function getSubscriptions() {
    return store.subscriptions;
  }

  // Transport-agnostic like ingest(), so a host-mode widget writes its own hub
  // in-process instead of looping back over HTTP to itself.
  function setSubscriptions(subscriptions, baseUpdatedAt) {
    // A non-array would normalize to an empty list and be stored as a perfectly
    // successful replacement, wiping records that exist nowhere else. An
    // intentional clear still sends [].
    if (!Array.isArray(subscriptions)) {
      const error = new Error('subscriptions must be an array');
      error.code = 'bad_subscriptions';
      throw error;
    }
    if (isStaleSubscriptionWrite(store.subscriptions, baseUpdatedAt)) {
      const error = new Error('stale_write');
      error.code = 'stale_write';
      error.current = store.subscriptions;
      throw error;
    }
    // A currency with no exchange rate would be coerced to USD and reported as
    // an amount the user never entered. The endpoint says it validates, so it
    // refuses rather than quietly rewriting what somebody pays.
    const unsupported = subscriptions.find(
      (entry) => entry?.currency && !CURRENCY_CODES.includes(String(entry.currency).trim().toUpperCase())
    );
    if (unsupported) {
      const error = new Error(`unsupported currency: ${String(unsupported.currency).trim().toUpperCase()}`);
      error.code = 'bad_subscriptions';
      throw error;
    }
    const next = subscriptionDocument(subscriptions, {
      previousUpdatedAt: store.subscriptions?.updatedAt,
      currencyApi: { normalizeCurrency }
    });
    // Persist before the in-memory list moves. Otherwise a failed write leaves
    // this process serving records the file does not have, and a restart quietly
    // reverts to the old ones — the worst shape for data that exists nowhere else.
    const previous = store.subscriptions;
    const previousSavedAt = store.savedAt;
    store.subscriptions = next;
    try {
      persist();
    } catch (error) {
      store.subscriptions = previous;
      store.savedAt = previousSavedAt;
      throw error;
    }
    // Same reason ingest() broadcasts: the other devices are holding a copy that
    // has just been overtaken, and without this they only find out on their next
    // poll — which is five minutes apart while the stream is up.
    broadcastStats('subscriptions');
    return store.subscriptions;
  }

  function getNotifications() {
    const doc = store.notifications.document;
    const effectiveConfig = resolveEffectiveNotificationConfig();
    return {
      ok: true,
      version: doc.version || 1,
      updatedAt: doc.updatedAt || '',
      config: redactNotificationConfig(effectiveConfig, resolveBoundNotificationSecrets(effectiveConfig))
    };
  }

  function setNotifications(nextConfig, baseUpdatedAt) {
    if (!isPlainObject(nextConfig)) {
      const error = new Error('config must be an object');
      error.code = 'bad_notifications';
      throw error;
    }
    const currentDoc = store.notifications.document;
    if (isStaleNotificationWrite(currentDoc, baseUpdatedAt)) {
      const error = new Error('stale_write');
      error.code = 'stale_write';
      const effCfg = resolveEffectiveNotificationConfig();
      error.current = {
        version: currentDoc.version || 1,
        updatedAt: currentDoc.updatedAt || '',
        config: redactNotificationConfig(effCfg, resolveBoundNotificationSecrets(effCfg))
      };
      throw error;
    }
    const validation = validateNotificationConfigInput(nextConfig);
    if (!validation.ok) {
      const error = new Error(validation.errors.map((e) => e.message).join('; ') || 'Invalid notification configuration');
      error.code = 'bad_notifications';
      error.errors = validation.errors;
      throw error;
    }
    const nextDoc = notificationDocument(validation.config, {
      previousUpdatedAt: currentDoc.updatedAt
    });
    const nextOrigins = notificationSecretBindingsFromConfig(nextDoc.config);
    const nextBindings = {
      webhookOrigin: operatorSecretBindings.webhookOrigin
        || (activeNotificationSecrets.notifyWebhookBearerToken ? nextOrigins.webhookOrigin : ''),
      emailApiOrigin: operatorSecretBindings.emailApiOrigin
        || (activeNotificationSecrets.notifyEmailApiKey ? nextOrigins.emailApiOrigin : ''),
      smtpHost: operatorSecretBindings.smtpHost
        || (activeNotificationSecrets.notifySmtpPassword ? nextOrigins.smtpHost : '')
    };
    const previousDoc = store.notifications.document;
    const previousBindings = store.notifications.secretBindings;
    const previousSavedAt = store.savedAt;
    store.notifications.document = nextDoc;
    store.notifications.secretBindings = nextBindings;
    try {
      persist();
    } catch (error) {
      store.notifications.document = previousDoc;
      store.notifications.secretBindings = previousBindings;
      store.savedAt = previousSavedAt;
      throw error;
    }
    operatorSecretBindings = nextBindings;
    const boundSecrets = resolveBoundNotificationSecrets(nextDoc.config);
    notificationDispatcher.updateConfig(nextDoc.config, boundSecrets);
    const redactedConfig = redactNotificationConfig(nextDoc.config, boundSecrets);
    broadcastNotifications(nextDoc.updatedAt, redactedConfig);
    return {
      ok: true,
      version: nextDoc.version,
      updatedAt: nextDoc.updatedAt,
      config: redactedConfig
    };
  }

  function updateNotificationSecrets(nextSecrets) {
    activeNotificationSecrets = normalizeNotificationSecrets(nextSecrets);
    const effectiveConfig = resolveEffectiveNotificationConfig();
    const currentOrigins = notificationSecretBindingsFromConfig(effectiveConfig);
    // When the operator updates secrets in-process (e.g. Electron host mode
    // notifications:saveConfig), bind active secrets to the current config destinations.
    operatorSecretBindings = {
      webhookOrigin: activeNotificationSecrets.notifyWebhookBearerToken ? currentOrigins.webhookOrigin : '',
      emailApiOrigin: activeNotificationSecrets.notifyEmailApiKey ? currentOrigins.emailApiOrigin : '',
      smtpHost: activeNotificationSecrets.notifySmtpPassword ? currentOrigins.smtpHost : ''
    };
    store.notifications.secretBindings = operatorSecretBindings;
    try { persist(); } catch (_) {}
    notificationDispatcher.updateConfig(effectiveConfig, resolveBoundNotificationSecrets(effectiveConfig));
  }

  function getNotificationHistory() {
    return {
      ok: true,
      items: Array.isArray(store.notifications.history) ? [...store.notifications.history] : []
    };
  }

  async function sendNotificationDigest({ frequency } = {}) {
    const effectiveConfig = resolveEffectiveNotificationConfig();
    const stats = getStats();
    const resolvedFrequency = frequency === 'weekly'
      ? 'weekly'
      : (frequency === 'daily' ? 'daily' : (effectiveConfig.digest?.frequency || 'daily'));
    const report = buildDigestReport(stats, stats.limits, {
      frequency: resolvedFrequency,
      nowMs: nowMs(),
      timeZone: effectiveConfig.timeZone
    });
    const result = await notificationDispatcher.sendDigest(report);
    return { ...result, report };
  }

  async function testNotification(channel, { recipients, chatIds, runtimeLabel = 'QuotaPulse Hub' } = {}) {
    const normalizedChannel = String(channel || '').trim().toLowerCase();
    if (normalizedChannel === 'email') {
      return notificationDispatcher.testEmail({ recipients, runtimeLabel });
    }
    if (normalizedChannel === 'telegram') {
      return notificationDispatcher.testTelegram({ chatIds, runtimeLabel });
    }
    if (normalizedChannel === 'webhook') {
      return notificationDispatcher.testWebhook({ runtimeLabel });
    }
    const error = new Error(`Unsupported notification test channel: ${normalizedChannel || '(empty)'}`);
    error.code = 'bad_channel';
    throw error;
  }

  function onStats(listener) {
    statsListeners.add(listener);
    return () => statsListeners.delete(listener);
  }

  async function handleRequest(req, res) {
    if (req.method === 'OPTIONS') return sendText(res, 204, '');
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    // Static Mobile Web Dashboard & PWA manifest — ZERO secrets or private data embedded.
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/') {
      const body = req.method === 'HEAD' ? '' : renderMobileDashboardHtml();
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        ...PWA_SECURITY_HEADERS
      });
      res.end(body);
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/manifest.webmanifest') {
      return sendText(
        res,
        200,
        req.method === 'HEAD' ? '' : renderWebManifestJson(),
        'application/manifest+json; charset=utf-8'
      );
    }

    if (url.pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        role: 'hub',
        runtime: 'node-hub',
        version: store.version || 1,
        hubBuild: currentHubBuild('node-hub'),
        deviceCount: Object.keys(store.devices).length,
        secretRequired: Boolean(secret),
        now: new Date().toISOString()
      });
    }

    // Interactive Telegram Bot webhook verifies Telegram's
    // X-Telegram-Bot-Api-Secret-Token header with constant-time comparison,
    // and handleTelegramWebhookUpdate strictly allowlists chat.id.
    if (req.method === 'POST' && url.pathname === '/api/telegram/webhook') {
      const expectedSecret = deriveTelegramWebhookSecret();
      const providedSecret = String(req.headers['x-telegram-bot-api-secret-token'] || '').trim();
      if (!expectedSecret || !providedSecret || !timingSafeEqualText(providedSecret, expectedSecret)) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      let update;
      try {
        update = await readJsonBody(req);
      } catch (error) {
        if (error.code === 'payload_too_large') {
          res.shouldKeepAlive = false;
          return sendJson(res, 413, { error: 'payload_too_large', message: error.message }, { connection: 'close' });
        }
        return sendJson(res, 400, { error: 'bad_request', message: error.message });
      }
      const effectiveConfig = resolveEffectiveNotificationConfig();
      const botToken = activeNotificationSecrets.notifyTelegramBotToken;
      if (!effectiveConfig.telegram?.commandsEnabled || !botToken) {
        return sendJson(res, 200, { ok: true, ignored: true });
      }
      const currentMs = nowMs();
      const stats = getStats();
      const currentMutes = normalizeStoredMutes(store.notifications.mutes, currentMs);
      const result = handleTelegramWebhookUpdate(update, {
        stats,
        limits: stats.limits,
        config: effectiveConfig,
        muteUntilByProvider: currentMutes,
        nowMs: currentMs
      });
      if (result.handled) {
        const nextMutes = result.nextMuteUntilByProvider || {};
        if (JSON.stringify(nextMutes) !== JSON.stringify(currentMutes)) {
          store.notifications.mutes = nextMutes;
          notificationDispatcher.updateMutedUntil(nextMutes);
          try {
            persist();
          } catch (error) {
            (logger.warn || logger.error || console.warn)(`Failed to persist Telegram mutes: ${error.message}`);
          }
        }
        if (result.callbackQueryId) {
          await answerTelegramCallbackQuery({
            fetch: (...args) => (fetchImpl || globalThis.fetch)(...args),
            botToken,
            callbackQueryId: result.callbackQueryId,
            text: result.callbackToast || ''
          });
        }
        const replySender = createTelegramSender(
          { chatIds: [String(result.chatId)] },
          {
            fetch: (...args) => (fetchImpl || globalThis.fetch)(...args),
            botToken,
            logger
          }
        );
        await replySender.send({
          chatIds: [String(result.chatId)],
          text: result.replyText,
          html: result.replyHtml,
          parseMode: result.parseMode || 'HTML',
          ...(result.replyMarkup ? { replyMarkup: result.replyMarkup } : {})
        });
      }
      return sendJson(res, 200, { ok: true, handled: Boolean(result.handled) });
    }

    if (!isAuthorized(req, secret)) return sendJson(res, 401, { error: 'unauthorized' });

    if (req.method === 'GET' && url.pathname === '/api/stats') return sendJson(res, 200, getStats());
    if (req.method === 'GET' && url.pathname === '/api/devices') return sendJson(res, 200, { devices: getDevices() });
    if (req.method === 'GET' && url.pathname === '/api/history') return sendJson(res, 200, getHistory());
    if (req.method === 'GET' && (url.pathname === '/card.svg' || url.pathname === '/badge.svg')) {
      const stats = getStats();
      const history = getHistory({ days: 30 });
      const theme = url.searchParams.get('theme') || 'dark';
      const mode = url.searchParams.get('mode') || 'pulse';
      const svg = url.pathname === '/badge.svg'
        ? renderPublicBadgeSvg(stats, history, { label: url.searchParams.get('label') || 'QuotaPulse' })
        : (mode === 'wrapped'
            ? renderWrappedCardSvg(stats, history, { theme })
            : renderPulseCardSvg(stats, history, { theme }));
      res.writeHead(200, {
        'content-type': 'image/svg+xml; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'"
      });
      res.end(svg);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/stats/stream') {
      const stats = getStats();
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no'
      });
      res.write(sseFormat('snapshot', { type: 'stats', reason: 'snapshot', stats, at: new Date().toISOString() }));
      const client = { res, freshnessEvents: wantsFreshnessEvents(req) };
      if (sseClients.size === 0) lastSseContentKey = hubStatsContentKey(stats);
      sseClients.add(client);
      const heartbeat = setInterval(() => { try { res.write(': hb\n\n'); } catch (_) {} }, 30000);
      const cleanup = () => {
        clearInterval(heartbeat);
        sseClients.delete(client);
        if (sseClients.size === 0) {
          lastSseContentKey = '';
          if (broadcastTimer) clearTimeout(broadcastTimer);
          broadcastTimer = null;
        }
      };
      req.on('close', cleanup);
      req.on('error', cleanup);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/ingest') {
      try {
        const payload = await readJsonBody(req);
        const record = ingest(payload);
        if (typeof evaluateRunawayBurn === 'function' && record?.limits) {
          const cfg = resolveEffectiveNotificationConfig();
          if (cfg?.enabled && cfg?.notifyOnRunaway) {
            const evalRes = evaluateRunawayBurn({
              limits: getStats().limits,
              stats: getStats(),
              state: nodeRunawayState,
              options: { mutedProviders: cfg.mutedProviders }
            });
            nodeRunawayState = evalRes.nextState;
            if (evalRes.events.length > 0 && notificationDispatcher) {
              void notificationDispatcher.dispatchEvents(evalRes.events).catch(() => {});
            }
          }
        }
        const response = { ok: true, deviceId: record.deviceId };
        return sendJson(res, 200, wantsMinimalResponse(req) ? response : { ...response, stats: getStats() });
      } catch (error) {
        if (error.message === 'deviceId_required') return sendJson(res, 400, { error: 'deviceId_required' });
        if (error.code === 'payload_too_large') {
          res.shouldKeepAlive = false;
          return sendJson(res, 413, { error: 'payload_too_large', message: error.message }, { connection: 'close' });
        }
        return sendJson(res, 400, { error: 'bad_request', message: error.message });
      }
    }

    // Shared, and deliberately behind the same secret gate as every other data
    // route: this is the one place the user records money.
    if (req.method === 'GET' && url.pathname === '/api/subscriptions') {
      return sendJson(res, 200, { ok: true, ...getSubscriptions() });
    }

    if (req.method === 'PUT' && url.pathname === '/api/subscriptions') {
      try {
        const payload = await readJsonBody(req);
        const stored = setSubscriptions(payload?.subscriptions, payload?.baseUpdatedAt);
        return sendJson(res, 200, { ok: true, ...stored });
      } catch (error) {
        if (error.code === 'stale_write') {
          return sendJson(res, 409, { error: 'stale_write', ...error.current });
        }
        if (error.code === 'bad_subscriptions') {
          return sendJson(res, 400, { error: 'bad_request', message: error.message });
        }
        if (error.code === 'payload_too_large') {
          res.shouldKeepAlive = false;
          return sendJson(res, 413, { error: 'payload_too_large', message: error.message }, { connection: 'close' });
        }
        return sendJson(res, 400, { error: 'bad_request', message: error.message });
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/notifications') {
      return sendJson(res, 200, getNotifications());
    }

    if (req.method === 'PUT' && url.pathname === '/api/notifications') {
      try {
        const payload = await readJsonBody(req);
        const stored = setNotifications(payload?.config, payload?.baseUpdatedAt);
        return sendJson(res, 200, stored);
      } catch (error) {
        if (error.code === 'stale_write') {
          return sendJson(res, 409, { error: 'stale_write', ...error.current });
        }
        if (error.code === 'bad_notifications') {
          return sendJson(res, 400, {
            error: 'bad_request',
            message: error.message,
            ...(Array.isArray(error.errors) ? { errors: error.errors } : {})
          });
        }
        if (error.code === 'payload_too_large') {
          res.shouldKeepAlive = false;
          return sendJson(res, 413, { error: 'payload_too_large', message: error.message }, { connection: 'close' });
        }
        return sendJson(res, 400, { error: 'bad_request', message: error.message });
      }
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/notifications/history') {
      return sendJson(res, 200, getNotificationHistory());
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/notifications/mutes') {
      const active = normalizeStoredMutes(store.notifications.mutes, nowMs());
      return sendJson(res, 200, { ok: true, mutes: active });
    }

    if (req.method === 'POST' && url.pathname === '/api/notifications/mutes') {
      let payload;
      try {
        payload = await readJsonBody(req);
      } catch (error) {
        if (error.code === 'payload_too_large') {
          res.shouldKeepAlive = false;
          return sendJson(res, 413, { error: 'payload_too_large', message: error.message }, { connection: 'close' });
        }
        return sendJson(res, 400, { error: 'bad_request', message: error.message });
      }
      const action = String(payload?.action || '').trim().toLowerCase();
      const provider = String(payload?.provider || '').trim().toLowerCase();
      if (action !== 'mute' && action !== 'unmute') {
        return sendJson(res, 400, { error: 'bad_request', message: 'action must be "mute" or "unmute"' });
      }
      if (!provider || UNSAFE_MUTE_KEYS.has(provider) || (provider !== 'all' && !MUTE_PROVIDER_RE.test(provider))) {
        return sendJson(res, 400, { error: 'bad_request', message: 'Invalid provider identifier' });
      }
      if (action === 'mute' && provider === 'all') {
        return sendJson(res, 400, { error: 'bad_request', message: 'Specify a provider id to mute' });
      }
      const rawMinutes = Number(payload?.durationMinutes);
      const durationMinutes = Number.isFinite(rawMinutes)
        ? Math.max(5, Math.min(7 * 24 * 60, Math.round(rawMinutes)))
        : 120;
      const currentMs = nowMs();
      const updated = normalizeStoredMutes(store.notifications.mutes, currentMs);
      if (action === 'mute') {
        updated[provider] = currentMs + durationMinutes * 60_000;
      } else if (provider === 'all') {
        for (const k of Object.keys(updated)) delete updated[k];
      } else {
        delete updated[provider];
      }
      store.notifications.mutes = updated;
      notificationDispatcher.updateMutedUntil(updated);
      try { persist(); } catch (_) {}
      return sendJson(res, 200, { ok: true, mutes: updated });
    }

    if (req.method === 'POST' && url.pathname === '/api/notifications/digest') {
      try {
        const payload = await readJsonBody(req);
        const result = await sendNotificationDigest({ frequency: payload?.frequency });
        return sendJson(res, 200, result);
      } catch (error) {
        if (error.code === 'payload_too_large') {
          res.shouldKeepAlive = false;
          return sendJson(res, 413, { error: 'payload_too_large', message: error.message }, { connection: 'close' });
        }
        return sendJson(res, 400, { error: 'bad_request', message: error.message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/telegram/setup-webhook') {
      const botToken = activeNotificationSecrets.notifyTelegramBotToken;
      if (!secret || !botToken) {
        return sendJson(res, 400, {
          ok: false,
          error: !botToken
            ? 'Telegram bot token must be configured on the hub'
            : 'Hub shared secret must be configured to register Telegram webhook'
        });
      }
      const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
      const protocol = forwardedProto === 'https' ? 'https:' : url.protocol;
      const webhookUrl = `${protocol}//${url.host}/api/telegram/webhook`;
      const secretToken = deriveTelegramWebhookSecret();
      const result = await registerTelegramBotWebhook({
        fetch: (...args) => (fetchImpl || globalThis.fetch)(...args),
        botToken,
        webhookUrl,
        secretToken
      });
      return sendJson(res, 200, {
        ok: Boolean(result.ok),
        webhookUrl,
        webhookOk: Boolean(result.webhookOk),
        commandsOk: Boolean(result.commandsOk),
        diagnostics: Array.isArray(result.diagnostics) ? result.diagnostics : [],
        error: result.error || ''
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/notifications/test') {
      try {
        const payload = await readJsonBody(req);
        const result = await testNotification(payload?.channel, {
          recipients: payload?.recipients,
          chatIds: payload?.chatIds,
          runtimeLabel: 'QuotaPulse Hub'
        });
        return sendJson(res, 200, result);
      } catch (error) {
        if (error.code === 'bad_channel') {
          return sendJson(res, 400, { error: 'bad_request', message: error.message });
        }
        if (error.code === 'payload_too_large') {
          res.shouldKeepAlive = false;
          return sendJson(res, 413, { error: 'payload_too_large', message: error.message }, { connection: 'close' });
        }
        return sendJson(res, 400, { error: 'bad_request', message: error.message });
      }
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/api/devices/')) {
      const deviceId = decodeURIComponent(url.pathname.slice('/api/devices/'.length));
      deleteDevice(deviceId);
      return sendJson(res, 200, { ok: true, deviceId });
    }

    return sendJson(res, 404, { error: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      (logger.error || console.error)(error);
      sendJson(res, 500, { error: 'internal_error', message: error.message });
    });
  });

  function start() {
    return new Promise((resolve, reject) => {
      const onError = (err) => { server.off('listening', onListening); reject(err); };
      const onListening = () => {
        server.off('error', onError);
        if (digestTimer) clearInterval(digestTimer);
        const intervalMs = Math.max(10, Number(digestCheckIntervalMs) || 60_000);
        digestTimer = setInterval(() => {
          void maybeSendScheduledDigest();
        }, intervalMs);
        if (typeof digestTimer.unref === 'function') digestTimer.unref();
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, bindHost);
    });
  }

  async function stop() {
    if (digestTimer) clearInterval(digestTimer);
    digestTimer = null;
    if (broadcastTimer) clearTimeout(broadcastTimer);
    broadcastTimer = null;
    for (const client of sseClients) { try { client.res.end(); } catch (_) {} }
    sseClients.clear();
    await new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    });
    await flushNotifications();
  }

  return {
    start, stop, server, getStats, getHistory, getDevices, ingest, deleteDevice, onStats, bindHost,
    getSubscriptions, setSubscriptions,
    getNotifications, setNotifications, updateNotificationSecrets, testNotification,
    getNotificationHistory, sendNotificationDigest, flushNotifications
  };
}

if (require.main === module) {
  loadDotEnv();
  const args = parseArgs(process.argv.slice(2));
  const port = Number(args.port || process.env.TOKEN_MONITOR_PORT || 17321);
  const host = String(args.host || process.env.TOKEN_MONITOR_HOST || '0.0.0.0');
  const secret = String(args.secret || process.env.TOKEN_MONITOR_SECRET || '').trim();
  const staleAfterMs = Number(args.staleAfterMs || process.env.TOKEN_MONITOR_STALE_AFTER_MS || DEFAULT_STALE_AFTER_MS);
  const dataFile = String(args.dataFile || process.env.TOKEN_MONITOR_DATA_FILE || path.join(projectRoot(), 'data', 'devices.json'));
  const envNotifications = notificationConfigFromEnv(process.env);

  const hub = createHub({
    port,
    host,
    secret,
    staleAfterMs,
    dataFile,
    notificationConfig: envNotifications.config,
    notificationSecrets: envNotifications.secrets
  });
  hub.start().then(() => {
    console.log(`Token Monitor hub listening on http://${hub.bindHost}:${port}`);
    console.log(`Data file: ${dataFile}`);
    if (!secret) {
      console.warn(`Warning: TOKEN_MONITOR_SECRET is not set, so the hub is bound to ${hub.bindHost} (localhost only) to keep account identity off the network. Set a secret to accept connections from other devices.`);
    }
  }).catch((err) => {
    console.error(`Hub failed to start: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { createHub, resolveBindHost };
