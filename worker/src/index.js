import { publicLimits } from './shared/limits/core.js';
import subscriptionDisplay from './shared/subscriptionDisplay.js';
import currency from './shared/currency.js';
import {
  aggregateDevices,
  mergeDeviceRecord,
  aggregateHistory,
  stripSessionTextFromDeviceRecord
} from './shared/usage.js';
import { DEFAULT_STALE_AFTER_MS } from './shared/syncUploadInterval.js';
import { deviceHistoryRevision, historyPreview, historyRevision } from './shared/history.js';
import hubBuildIdentity from './shared/hubBuildIdentity.js';
import hubProtocol from './shared/hubProtocol.js';
import mobileDashboard from './shared/hub/mobileDashboard.js';
import runawayGuard from './shared/runawayGuard.js';
import svgCard from './shared/svgCard.js';
import notifyConfig from './shared/notifications/config.js';
import advisors from './shared/notifications/advisors.js';
import resetDetector from './shared/notifications/resetDetector.js';
import notifyDispatcher from './shared/notifications/dispatcher.js';
import telegramSenderMod from './shared/notifications/telegram.js';
import telegramBot from './shared/notifications/telegramBot.js';

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type,x-token-monitor-secret,x-token-monitor-response,x-token-monitor-stream'
};

const PWA_SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: https://raw.githubusercontent.com; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff'
};

const MAX_TELEGRAM_WEBHOOK_BYTES = 262_144;
const MUTE_PROVIDER_RE = /^[a-z0-9._-]{1,64}$/;
const UNSAFE_MUTE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function jsonResponse(status, payload, extra = {}, request = null) {
  const body = JSON.stringify(payload);
  const shouldCompress = hubProtocol.acceptsEncoding(request, 'gzip')
    && new TextEncoder().encode(body).byteLength >= 1024;
  const responseBody = shouldCompress
    ? new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))
    : body;
  return new Response(responseBody, {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(shouldCompress ? { 'content-encoding': 'gzip', vary: 'accept-encoding' } : {}),
      ...CORS_HEADERS,
      ...extra
    },
    ...(shouldCompress ? { encodeBody: 'manual' } : {})
  });
}

function textResponse(status, body, contentType = 'text/plain; charset=utf-8') {
  return new Response(body, { status, headers: { 'content-type': contentType, ...CORS_HEADERS } });
}

function requestHeaderSecret(request) {
  const auth = request.headers.get('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) return { present: true, value: auth.slice(7).trim() };
  const rawHeader = request.headers.get('x-token-monitor-secret');
  if (rawHeader !== null) return { present: true, value: String(rawHeader).trim() };
  return { present: false, value: '' };
}

function requestAdminSecret(request) {
  const adminHeader = request.headers.get('x-token-monitor-admin-secret');
  if (adminHeader !== null) return String(adminHeader).trim();
  return requestHeaderSecret(request).value;
}

function requestQuerySecret(request) {
  // Compatibility path for read-only iOS widget runtimes that cannot set Authorization.
  // Restricted strictly to read-only GET/HEAD stats/devices/history routes.
  try {
    const url = new URL(request.url);
    return String(url.searchParams.get('secret') || '').trim();
  } catch (_) { return ''; }
}

function isReadOnlyWidgetRoute(request, pathname) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  return pathname === '/api/stats' || pathname === '/api/devices' || pathname === '/api/history';
}

// Compare SHA-256 digests rather than the raw strings, so the compare always
// runs over 32 bytes and never leaks the secret's length. Web Crypto's standard
// surface has no timing-safe compare (Cloudflare's crypto.subtle.timingSafeEqual
// is a non-standard extension the Node test runner lacks), hence the XOR loop.
async function timingSafeEqualText(actual, expected) {
  const encoder = new TextEncoder();
  const digest = async (value) => new Uint8Array(
    await crypto.subtle.digest('SHA-256', encoder.encode(String(value ?? '')))
  );
  const [left, right] = await Promise.all([digest(actual), digest(expected)]);
  let mismatch = 0;
  for (let i = 0; i < left.length; i += 1) mismatch |= left[i] ^ right[i];
  return mismatch === 0;
}

async function isAuthorized(request, expectedSecret, options = {}) {
  if (!expectedSecret) return true;
  const allowReadOnlyQuery = options.allowReadOnlyQuery === true;
  const readSecret = typeof options.readSecret === 'string' ? options.readSecret.trim() : '';
  const header = requestHeaderSecret(request);
  if (header.present) {
    if (!header.value) return false;
    if (await timingSafeEqualText(header.value, expectedSecret)) return true;
    if (allowReadOnlyQuery && readSecret) {
      return timingSafeEqualText(header.value, readSecret);
    }
    return false;
  }
  if (!allowReadOnlyQuery) return false;
  const querySecret = requestQuerySecret(request);
  if (!querySecret) return false;
  // When a dedicated read-only widget token is configured, ?secret= accepts only
  // that read-only token so the full read/write master secret is never required in URLs.
  return timingSafeEqualText(querySecret, readSecret || expectedSecret);
}

const SUBSCRIPTIONS_KEY = 'subscriptions';
const NOTIFICATIONS_CONFIG_KEY = 'notifications:config';
const NOTIFICATIONS_STATE_KEY = 'notifications:state';
const NOTIFICATIONS_HISTORY_KEY = 'notifications:history';
const NOTIFICATIONS_BUDGET_KEY = 'notifications:budget';
const NOTIFICATIONS_DIGEST_KEY = 'notifications:digest';
const NOTIFICATIONS_MUTES_KEY = 'notifications:mutes';
const NOTIFICATIONS_RUNAWAY_KEY = 'notifications:runaway';
const MAX_SSE_ANNOUNCED_CYCLES = 500;

function sseFormat(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return textResponse(204, '');
    const url = new URL(request.url);
    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/') {
      const body = request.method === 'HEAD' ? null : mobileDashboard.renderMobileDashboardHtml();
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          ...PWA_SECURITY_HEADERS,
          ...CORS_HEADERS
        }
      });
    }
    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/manifest.webmanifest') {
      const body = request.method === 'HEAD' ? null : mobileDashboard.renderWebManifestJson();
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'application/manifest+json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          ...CORS_HEADERS
        }
      });
    }
    const id = env.HUB.idFromName('hub');
    const stub = env.HUB.get(id);
    return stub.fetch(request);
  }
};

export class HubDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sseClients = new Set();
    this.heartbeatTimer = null;
    this.broadcastTimer = null;
    this.lastSseContentKey = '';
    this.encoder = new TextEncoder();
    this.pendingNotificationDeliveries = new Set();
    this.inFlightCycleKeys = new Set();
    this.sseAnnouncedCycleKeys = new Set();
    this.notificationDispatcher = null;
    this.notificationDispatcherSignature = '';
    this.notificationStateQueue = Promise.resolve();
    this.notificationConfigQueue = Promise.resolve();
    this.notificationHistoryQueue = Promise.resolve();
    this.telegramMutesCache = {};
  }

  nowMs() {
    return typeof this.now === 'function' ? this.now() : Date.now();
  }

  get secret() {
    return String(this.env.TOKEN_MONITOR_SECRET || '').trim();
  }

  get readSecret() {
    return String(this.env.TOKEN_MONITOR_READ_SECRET || '').trim();
  }

  get adminSecret() {
    return String(this.env.TOKEN_MONITOR_ADMIN_SECRET || '').trim();
  }

  async isAdminAuthorized(request) {
    if (!this.adminSecret) return true;
    const provided = requestAdminSecret(request);
    if (!provided) return false;
    return timingSafeEqualText(provided, this.adminSecret);
  }

  get staleAfterMs() {
    return Number(this.env.STALE_AFTER_MS || DEFAULT_STALE_AFTER_MS);
  }

  get publicStatsEnabled() {
    return ['1', 'true', 'yes', 'on'].includes(String(this.env.PUBLIC_STATS_ENABLED || '').trim().toLowerCase());
  }

  // Devices live under the `dev:` prefix; the shared subscription document is a
  // single key outside it, so listDevices() never picks it up.
  async getSubscriptions() {
    const stored = await this.state.storage.get(SUBSCRIPTIONS_KEY);
    return stored || subscriptionDisplay.emptySubscriptionDocument();
  }

  getEnvNotifications() {
    return notifyConfig.notificationConfigFromEnv(this.env || {});
  }

  get notificationSecrets() {
    return this.getEnvNotifications().secrets;
  }

  async deriveTelegramWebhookSecret() {
    const botToken = this.notificationSecrets.notifyTelegramBotToken;
    if (!this.secret || !botToken) return '';
    const data = this.encoder.encode(`quotapulse-tg-webhook:${this.secret}:${botToken}`);
    const digest = await crypto.subtle.digest('SHA-256', data);
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return hex.slice(0, 48);
  }

  // Notification config, alert history, budget/digest state, mutes, and
  // reset-detector state live outside the `dev:` prefix so listDevices() and
  // /api/public/stats never see or read them. Secrets stay strictly in Worker
  // env bindings and are never stored in Durable Object state.
  async getNotificationDocument() {
    const stored = await this.state.storage.get(NOTIFICATIONS_CONFIG_KEY);
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      return {
        version: 1,
        updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt.trim() : '',
        config: notifyConfig.normalizeNotificationConfig(stored.config),
        secretBindings: stored.secretBindings && typeof stored.secretBindings === 'object' && !Array.isArray(stored.secretBindings)
          ? {
              webhookOrigin: typeof stored.secretBindings.webhookOrigin === 'string' ? stored.secretBindings.webhookOrigin : '',
              emailApiOrigin: typeof stored.secretBindings.emailApiOrigin === 'string' ? stored.secretBindings.emailApiOrigin : ''
            }
          : null
      };
    }
    return { ...notifyConfig.emptyNotificationDocument(), secretBindings: null };
  }

  async getNotificationState() {
    const stored = await this.state.storage.get(NOTIFICATIONS_STATE_KEY);
    return resetDetector.normalizeResetDetectorState(stored);
  }

  async getNotificationHistory() {
    const stored = await this.state.storage.get(NOTIFICATIONS_HISTORY_KEY);
    return Array.isArray(stored) ? stored : [];
  }

  async getNotificationBudgetState() {
    const stored = await this.state.storage.get(NOTIFICATIONS_BUDGET_KEY);
    return stored && typeof stored === 'object' && !Array.isArray(stored)
      ? stored
      : { notifiedCycles: {} };
  }

  async getNotificationRunawayState() {
    const stored = await this.state.storage.get(NOTIFICATIONS_RUNAWAY_KEY);
    return runawayGuard.normalizeRunawayGuardState(stored);
  }

  async getNotificationDigestState() {
    const stored = await this.state.storage.get(NOTIFICATIONS_DIGEST_KEY);
    return {
      lastSentKey: typeof stored?.lastSentKey === 'string' ? stored.lastSentKey.trim() : ''
    };
  }

  async loadTelegramMutes() {
    const stored = await this.state.storage.get(NOTIFICATIONS_MUTES_KEY);
    const nowMs = this.nowMs();
    const clean = {};
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      for (const [provider, until] of Object.entries(stored)) {
        const key = String(provider || '').trim().toLowerCase();
        const untilMs = Number(until);
        if (key && Number.isFinite(untilMs) && untilMs > nowMs) {
          clean[key] = Math.round(untilMs);
        }
      }
    }
    this.telegramMutesCache = clean;
    if (this.notificationDispatcher) {
      this.notificationDispatcher.updateMutedUntil(clean);
    }
    return clean;
  }

  effectiveDetectorOptions(cfg, mutes) {
    const base = notifyConfig.detectorOptionsFromConfig(cfg);
    const muteMap = mutes && typeof mutes === 'object' ? mutes : (this.telegramMutesCache || {});
    const nowMs = this.nowMs();
    const activeTempMuted = Object.entries(muteMap)
      .filter(([, untilMs]) => Number.isFinite(Number(untilMs)) && Number(untilMs) > nowMs)
      .map(([provider]) => provider);
    if (activeTempMuted.length === 0) return base;
    return {
      ...base,
      mutedProviders: [...new Set([...(base.mutedProviders || []), ...activeTempMuted])]
    };
  }

  envSecretBindings() {
    const rawWebhookUrl = typeof this.env?.TOKEN_MONITOR_WEBHOOK_URL === 'string'
      ? this.env.TOKEN_MONITOR_WEBHOOK_URL.trim()
      : '';
    const rawEmailApiUrl = typeof this.env?.TOKEN_MONITOR_EMAIL_API_URL === 'string'
      ? this.env.TOKEN_MONITOR_EMAIL_API_URL.trim()
      : '';
    return {
      webhookOrigin: notifyConfig.notificationUrlOrigin(rawWebhookUrl),
      emailApiOrigin: notifyConfig.notificationUrlOrigin(rawEmailApiUrl),
      smtpHost: ''
    };
  }

  effectiveSecretBindings(storedBindings) {
    const envPinned = this.envSecretBindings();
    return {
      webhookOrigin: envPinned.webhookOrigin || String(storedBindings?.webhookOrigin || ''),
      emailApiOrigin: envPinned.emailApiOrigin || String(storedBindings?.emailApiOrigin || ''),
      smtpHost: ''
    };
  }

  async resolveNotificationRuntime() {
    const doc = await this.getNotificationDocument();
    const envNotifications = this.getEnvNotifications();
    const effectiveConfig = doc.updatedAt ? doc.config : envNotifications.config;
    const bindings = this.effectiveSecretBindings(doc.secretBindings);
    const bound = notifyConfig.bindOperatorNotificationSecrets(effectiveConfig, bindings, envNotifications.secrets);
    return {
      doc,
      effectiveConfig,
      secrets: bound.secrets,
      rawEnvSecrets: envNotifications.secrets,
      secretBindings: bindings
    };
  }

  async workerOutboundFetch(url, init) {
    if (this.fetchImpl) return this.fetchImpl(url, init);
    // Cloudflare Workers rejects `redirect: 'error'` in Durable Objects without
    // opt-in flags. Emulate identical no-redirect protection via `redirect: 'manual'`
    // and explicitly reject any 3xx response so secrets never cross origins.
    const wantsNoRedirect = init && typeof init === 'object' && init.redirect === 'error';
    const nextInit = wantsNoRedirect ? { ...init, redirect: 'manual' } : init;
    const response = await globalThis.fetch(url, nextInit);
    if (wantsNoRedirect && response && response.status >= 300 && response.status < 400) {
      throw new Error(`Unexpected redirect response (HTTP ${response.status})`);
    }
    return response;
  }

  enqueueNotificationHistoryOp(fn) {
    const run = this.notificationHistoryQueue.then(fn, fn);
    this.notificationHistoryQueue = run.catch(() => {});
    return run;
  }

  recordNotificationHistory(entry) {
    const task = this.enqueueNotificationHistoryOp(async () => {
      const current = await this.getNotificationHistory();
      const next = advisors.appendAlertHistory(current, entry);
      await this.state.storage.put(NOTIFICATIONS_HISTORY_KEY, next);
      return next;
    })
      .catch(() => {})
      .finally(() => {
        this.pendingNotificationDeliveries.delete(task);
      });
    this.pendingNotificationDeliveries.add(task);
    if (typeof this.state?.waitUntil === 'function') {
      this.state.waitUntil(task);
    }
    return task;
  }

  getNotificationDispatcher(effectiveConfig, secrets) {
    const signature = JSON.stringify({ effectiveConfig, secrets });
    if (!this.notificationDispatcher) {
      this.notificationDispatcher = notifyDispatcher.createNotificationDispatcher({
        config: effectiveConfig,
        secrets,
        fetch: (...args) => this.workerOutboundFetch(...args),
        createSmtpSender: null,
        onHistoryRecord: (entry) => this.recordNotificationHistory(entry),
        mutedUntilByProvider: () => this.telegramMutesCache || {},
        now: () => this.nowMs()
      });
      this.notificationDispatcherSignature = signature;
    } else if (this.notificationDispatcherSignature !== signature) {
      this.notificationDispatcher.updateConfig(effectiveConfig, secrets);
      this.notificationDispatcherSignature = signature;
    }
    return this.notificationDispatcher;
  }

  enqueueNotificationStateOp(fn) {
    const run = this.notificationStateQueue.then(fn, fn);
    this.notificationStateQueue = run.catch(() => {});
    return run;
  }

  enqueueNotificationConfigOp(fn) {
    const run = this.notificationConfigQueue.then(fn, fn);
    this.notificationConfigQueue = run.catch(() => {});
    return run;
  }

  rememberSseCycleKey(cycleKey) {
    if (!cycleKey) return;
    this.sseAnnouncedCycleKeys.add(cycleKey);
    if (this.sseAnnouncedCycleKeys.size > MAX_SSE_ANNOUNCED_CYCLES) {
      const oldest = this.sseAnnouncedCycleKeys.values().next().value;
      if (oldest !== undefined) this.sseAnnouncedCycleKeys.delete(oldest);
    }
  }

  broadcastNotifications(updatedAt, config) {
    if (this.sseClients.size === 0) return;
    const payload = {
      type: 'notifications',
      updatedAt,
      config,
      at: new Date().toISOString()
    };
    for (const client of this.sseClients) {
      this.writeClient(client, 'notifications', payload);
    }
  }

  enqueueNotificationDelivery(events, keys, alreadyDeliveredByCycle, effectiveConfig, secrets) {
    const dispatcher = this.getNotificationDispatcher(effectiveConfig, secrets);
    const task = Promise.resolve()
      .then(() => dispatcher.dispatchEvents(events, { alreadyDeliveredByCycle }))
      .then(async (outcome) => {
        const newlyDelivered = outcome?.newlyDeliveredChannelsByCycle || {};
        const deliveredKeys = Array.isArray(outcome?.deliveredCycleKeys)
          ? outcome.deliveredCycleKeys
          : [];
        const hasChannelUpdates = Object.keys(newlyDelivered).length > 0;
        if (hasChannelUpdates || deliveredKeys.length > 0) {
          await this.enqueueNotificationStateOp(async () => {
            const latestState = await this.getNotificationState();
            let updatedState = latestState;
            if (hasChannelUpdates) {
              updatedState = resetDetector.recordChannelDeliveries(
                updatedState,
                newlyDelivered,
                outcome?.activeChannels,
                this.nowMs()
              );
            }
            if (deliveredKeys.length > 0) {
              updatedState = resetDetector.markCyclesNotified(updatedState, deliveredKeys, this.nowMs());
            }
            await this.state.storage.put(NOTIFICATIONS_STATE_KEY, updatedState);
            for (const key of keys) this.inFlightCycleKeys.delete(key);
            await this.syncNotificationAlarm({ state: updatedState, effectiveConfig });
          });
        }
        return outcome;
      })
      .catch(() => {})
      .finally(() => {
        for (const key of keys) this.inFlightCycleKeys.delete(key);
        this.pendingNotificationDeliveries.delete(task);
      });

    this.pendingNotificationDeliveries.add(task);
    if (typeof this.state?.waitUntil === 'function') {
      this.state.waitUntil(task);
    }
    return task;
  }

  enqueueBudgetNotificationDelivery(events, effectiveConfig, secrets) {
    const dispatcher = this.getNotificationDispatcher(effectiveConfig, secrets);
    const task = Promise.resolve()
      .then(() => dispatcher.dispatchBudgetEvents(events))
      .catch(() => {})
      .finally(() => {
        this.pendingNotificationDeliveries.delete(task);
      });

    this.pendingNotificationDeliveries.add(task);
    if (typeof this.state?.waitUntil === 'function') {
      this.state.waitUntil(task);
    }
    return task;
  }

  async syncNotificationAlarm({
    limits,
    state,
    digestState,
    mutes,
    effectiveConfig,
    digestFailed = false
  } = {}) {
    const storage = this.state?.storage;
    if (!storage || (typeof storage.setAlarm !== 'function' && typeof storage.deleteAlarm !== 'function')) {
      return null;
    }
    const resolved = effectiveConfig
      ? { effectiveConfig }
      : await this.resolveNotificationRuntime();
    const cfg = resolved.effectiveConfig;
    const hasExternalChannel = Boolean(
      cfg?.emailEnabled || cfg?.telegramEnabled || cfg?.webhookEnabled
    );
    const limitAlarmsActive = cfg?.notifyOnReset !== false || cfg?.notifyOnPreReset === true;
    const digestAlarmActive = Boolean(cfg?.digest?.enabled);
    const active = Boolean(cfg?.enabled) && hasExternalChannel && (limitAlarmsActive || digestAlarmActive);

    if (!active) {
      if (typeof storage.deleteAlarm === 'function') {
        await storage.deleteAlarm().catch(() => {});
      }
      return null;
    }

    const nowMs = this.nowMs();
    const activeMutes = mutes || await this.loadTelegramMutes();
    let nextAtMs = null;

    if (limitAlarmsActive) {
      const currentLimits = limits || aggregateDevices(await this.listDevices(), this.staleAfterMs, nowMs).limits;
      const currentState = state || await this.getNotificationState();
      const resetAtMs = resetDetector.nextScheduledAlertTimeMs(currentLimits, currentState, {
        ...this.effectiveDetectorOptions(cfg, activeMutes),
        nowMs
      });
      if (resetAtMs !== null && Number.isFinite(resetAtMs)) {
        nextAtMs = resetAtMs;
      }
    }

    if (digestAlarmActive) {
      const currentDigestState = digestState || await this.getNotificationDigestState();
      const rawDigestAtMs = advisors.nextDigestTimeMs(
        cfg.digest,
        currentDigestState.lastSentKey,
        nowMs,
        cfg.timeZone
      );
      if (rawDigestAtMs !== null && Number.isFinite(rawDigestAtMs)) {
        const digestCandidateMs = digestFailed
          ? nowMs + resetDetector.DEFAULT_ALARM_RETRY_DELAY_MS
          : (rawDigestAtMs <= nowMs ? nowMs + 1_000 : rawDigestAtMs);
        if (nextAtMs === null || digestCandidateMs < nextAtMs) {
          nextAtMs = digestCandidateMs;
        }
      }
    }

    if (nextAtMs !== null && typeof storage.setAlarm === 'function') {
      await storage.setAlarm(nextAtMs);
      return nextAtMs;
    }
    if (typeof storage.deleteAlarm === 'function') {
      await storage.deleteAlarm().catch(() => {});
    }
    return null;
  }

  async alarm() {
    let dispatchJob = null;
    let digestJob = null;
    let savedLimits = null;
    let savedState = null;
    let savedDigestState = null;
    let savedMutes = null;
    let savedConfig = null;
    let digestFailed = false;

    await this.enqueueNotificationStateOp(async () => {
      const { effectiveConfig, secrets } = await this.resolveNotificationRuntime();
      savedConfig = effectiveConfig;
      const nowMs = this.nowMs();
      const currentState = await this.getNotificationState();
      savedMutes = await this.loadTelegramMutes();
      const devices = await this.listDevices();
      const stats = aggregateDevices(devices, this.staleAfterMs, nowMs);
      savedLimits = stats.limits;
      const notificationsActive = notifyConfig.hasActiveAlertTriggers(effectiveConfig);
      const hasExternalChannel = Boolean(
        effectiveConfig.emailEnabled || effectiveConfig.telegramEnabled || effectiveConfig.webhookEnabled
      );

      if (!notificationsActive || !hasExternalChannel) {
        savedState = currentState;
        return;
      }

      const { events, nextState, pendingDeliveredChannels } = resetDetector.detectScheduledLimitAlerts(
        savedLimits,
        currentState,
        {
          ...this.effectiveDetectorOptions(effectiveConfig, savedMutes),
          nowMs
        }
      );

      let stateToSave = nextState;

      if (events.length > 0) {
        const newEvents = events.filter((event) => !this.inFlightCycleKeys.has(event.cycleKey));
        if (newEvents.length > 0) {
          const at = new Date(nowMs).toISOString();
          for (const event of newEvents) {
            if (!this.sseAnnouncedCycleKeys.has(event.cycleKey)) {
              this.rememberSseCycleKey(event.cycleKey);
              for (const client of this.sseClients) {
                this.writeClient(client, 'limitReset', { type: 'limitReset', event, at });
              }
            }
          }
          const keys = newEvents.map((event) => event.cycleKey).filter(Boolean);
          for (const key of keys) this.inFlightCycleKeys.add(key);
          dispatchJob = {
            events: newEvents,
            keys,
            pendingDeliveredChannels,
            effectiveConfig,
            secrets
          };
        }
      }

      if (effectiveConfig.enabled && effectiveConfig.digest?.enabled) {
        const digestState = await this.getNotificationDigestState();
        savedDigestState = digestState;
        const dueAtMs = advisors.nextDigestTimeMs(
          effectiveConfig.digest,
          digestState.lastSentKey,
          nowMs,
          effectiveConfig.timeZone
        );
        if (dueAtMs !== null && dueAtMs <= nowMs) {
          digestJob = {
            stats,
            limits: savedLimits,
            effectiveConfig,
            secrets,
            nowMs
          };
        }
      }

      try {
        await this.state.storage.put(NOTIFICATIONS_STATE_KEY, stateToSave);
        savedState = stateToSave;
      } catch (error) {
        if (dispatchJob) {
          for (const key of dispatchJob.keys) this.inFlightCycleKeys.delete(key);
          dispatchJob = null;
        }
        throw error;
      }
    });

    if (dispatchJob) {
      await this.enqueueNotificationDelivery(
        dispatchJob.events,
        dispatchJob.keys,
        dispatchJob.pendingDeliveredChannels,
        dispatchJob.effectiveConfig,
        dispatchJob.secrets
      );
      savedState = await this.getNotificationState();
    }

    if (digestJob) {
      const dispatcher = this.getNotificationDispatcher(digestJob.effectiveConfig, digestJob.secrets);
      const report = advisors.buildDigestReport(digestJob.stats, digestJob.limits, {
        frequency: digestJob.effectiveConfig.digest?.frequency || 'daily',
        nowMs: digestJob.nowMs,
        timeZone: digestJob.effectiveConfig.timeZone
      });
      const digestRes = await dispatcher.sendDigest(report);
      if (digestRes?.ok) {
        const lastSentKey = advisors.currentDigestKey(
          digestJob.effectiveConfig.digest,
          digestJob.nowMs,
          digestJob.effectiveConfig.timeZone
        );
        savedDigestState = { lastSentKey };
        await this.enqueueNotificationStateOp(async () => {
          await this.state.storage.put(NOTIFICATIONS_DIGEST_KEY, savedDigestState);
        });
      } else {
        digestFailed = true;
      }
    }

    await this.notificationHistoryQueue;

    await this.syncNotificationAlarm({
      limits: savedLimits,
      state: savedState,
      digestState: savedDigestState,
      mutes: savedMutes,
      effectiveConfig: savedConfig,
      digestFailed
    });
  }

  async handleLimitResets(prevLimits) {
    let dispatchJob = null;
    let budgetJob = null;
    let runawayJob = null;
    let savedLimits = null;
    let savedState = null;
    let savedMutes = null;
    let savedConfig = null;

    await this.enqueueNotificationStateOp(async () => {
      const { effectiveConfig, secrets } = await this.resolveNotificationRuntime();
      savedConfig = effectiveConfig;
      const nowMs = this.nowMs();
      const currentState = await this.getNotificationState();
      savedMutes = await this.loadTelegramMutes();
      const nextDevices = await this.listDevices();
      const nextStats = aggregateDevices(nextDevices, this.staleAfterMs, nowMs);
      const nextLimits = nextStats.limits;
      savedLimits = nextLimits;
      const { events, nextState, pendingDeliveredChannels } = resetDetector.detectLimitResets(
        prevLimits,
        nextLimits,
        currentState,
        {
          ...this.effectiveDetectorOptions(effectiveConfig, savedMutes),
          nowMs
        }
      );
      const notificationsActive = notifyConfig.hasActiveAlertTriggers(effectiveConfig);
      if (!notificationsActive) {
        nextState.pendingEvents = {};
      }

      const hasExternalChannel = Boolean(
        effectiveConfig.emailEnabled || effectiveConfig.telegramEnabled || effectiveConfig.webhookEnabled
      );

      let stateToSave = nextState;

      if (notificationsActive && events.length > 0) {
        const newEvents = events.filter((event) => !this.inFlightCycleKeys.has(event.cycleKey));
        if (newEvents.length > 0) {
          const at = new Date(nowMs).toISOString();
          for (const event of newEvents) {
            if (!this.sseAnnouncedCycleKeys.has(event.cycleKey)) {
              this.rememberSseCycleKey(event.cycleKey);
              for (const client of this.sseClients) {
                this.writeClient(client, 'limitReset', { type: 'limitReset', event, at });
              }
            }
          }
          if (hasExternalChannel) {
            const keys = newEvents.map((event) => event.cycleKey).filter(Boolean);
            // Claim in-flight cycle keys synchronously BEFORE awaiting storage.put
            // so concurrent ingests queued behind this op never launch duplicates.
            for (const key of keys) this.inFlightCycleKeys.add(key);
            dispatchJob = {
              events: newEvents,
              keys,
              pendingDeliveredChannels,
              effectiveConfig,
              secrets
            };
          } else {
            // No external channel (email, Telegram, or webhook) is enabled: mark cycles
            // notified immediately after SSE broadcast so pendingEvents do not linger
            // and re-emit after DO eviction.
            stateToSave = resetDetector.markCyclesNotified(
              nextState,
              newEvents.map((event) => event.cycleKey),
              nowMs
            );
          }
        }
      }

      let nextBudgetStateToSave = null;
      if (effectiveConfig.enabled && effectiveConfig.budget?.enabled && hasExternalChannel) {
        const budgetState = await this.getNotificationBudgetState();
        const { events: budgetEvents, nextBudgetState } = advisors.evaluateBudgetAlerts(
          nextStats,
          effectiveConfig.budget,
          budgetState,
          { nowMs, timeZone: effectiveConfig.timeZone }
        );
        if (budgetEvents.length > 0) {
          nextBudgetStateToSave = nextBudgetState;
          budgetJob = {
            events: budgetEvents,
            effectiveConfig,
            secrets
          };
        }
      }

      let nextRunawayStateToSave = null;
      if (effectiveConfig.enabled && effectiveConfig.notifyOnRunaway && hasExternalChannel) {
        const runawayState = await this.getNotificationRunawayState();
        const runawayEvaluated = runawayGuard.evaluateRunawayBurn({
          limits: nextLimits,
          stats: nextStats,
          state: runawayState,
          options: {
            nowMs,
            mutedProviders: this.effectiveDetectorOptions(effectiveConfig, savedMutes).mutedProviders
          }
        });
        nextRunawayStateToSave = runawayEvaluated.nextState;
        if (runawayEvaluated.events.length > 0) {
          runawayJob = {
            events: runawayEvaluated.events,
            effectiveConfig,
            secrets
          };
        }
      }

      try {
        await this.state.storage.put(NOTIFICATIONS_STATE_KEY, stateToSave);
        savedState = stateToSave;
        if (nextBudgetStateToSave) {
          await this.state.storage.put(NOTIFICATIONS_BUDGET_KEY, nextBudgetStateToSave);
        }
        if (nextRunawayStateToSave) {
          await this.state.storage.put(NOTIFICATIONS_RUNAWAY_KEY, nextRunawayStateToSave);
        }
      } catch (error) {
        if (dispatchJob) {
          for (const key of dispatchJob.keys) this.inFlightCycleKeys.delete(key);
          dispatchJob = null;
        }
        budgetJob = null;
        runawayJob = null;
        throw error;
      }
    });

    if (dispatchJob) {
      this.enqueueNotificationDelivery(
        dispatchJob.events,
        dispatchJob.keys,
        dispatchJob.pendingDeliveredChannels,
        dispatchJob.effectiveConfig,
        dispatchJob.secrets
      );
    }

    if (budgetJob) {
      this.enqueueBudgetNotificationDelivery(
        budgetJob.events,
        budgetJob.effectiveConfig,
        budgetJob.secrets
      );
    }

    if (runawayJob) {
      const dispatcher = this.getNotificationDispatcher(runawayJob.effectiveConfig, runawayJob.secrets);
      const task = Promise.resolve()
        .then(() => dispatcher.dispatchEvents(runawayJob.events))
        .catch(() => {})
        .finally(() => {
          this.pendingNotificationDeliveries.delete(task);
        });
      this.pendingNotificationDeliveries.add(task);
      if (typeof this.state?.waitUntil === 'function') {
        this.state.waitUntil(task);
      }
    }

    await this.syncNotificationAlarm({
      limits: savedLimits,
      state: savedState,
      mutes: savedMutes,
      effectiveConfig: savedConfig
    });
  }

  async flushNotifications() {
    while (this.pendingNotificationDeliveries.size > 0) {
      await Promise.allSettled([...this.pendingNotificationDeliveries]);
    }
  }

  async listDevices() {
    const entries = await this.state.storage.list({ prefix: 'dev:' });
    return Array.from(entries.values());
  }

  async getStats() {
    const devices = await this.listDevices();
    const stats = aggregateDevices(devices, this.staleAfterMs, this.nowMs());
    stats.staleAfterMs = this.staleAfterMs;
    const history = aggregateHistory(devices);
    stats.historyPreview = historyPreview(history);
    stats.historyRevision = historyRevision(history);
    stats.deviceHistoryRevision = deviceHistoryRevision(devices);
    return stats;
  }

  // The version of the shared subscription list, never the list itself. A device
  // compares it against the copy it holds and re-reads only when it has been
  // overtaken, so learning about another device's edit costs nothing in the
  // steady state and does not put what the user pays into every frame.
  //
  // Deliberately not folded into getStats(): /api/public/stats is the one
  // unauthenticated route, it is built by spreading whatever getStats() returns,
  // and the money document is the last thing that should be reached for on that
  // path. Adding it here means the public route neither reads it nor has to
  // remember to drop it back out — every caller below is behind the secret.
  async statsWithSubscriptionVersion() {
    const stats = await this.getStats();
    stats.subscriptionsUpdatedAt = (await this.getSubscriptions())?.updatedAt || '';
    return stats;
  }

  ensureHeartbeat() {
    if (this.heartbeatTimer || this.sseClients.size === 0) return;
    this.heartbeatTimer = setInterval(() => {
      const chunk = this.encoder.encode(': hb\n\n');
      for (const client of this.sseClients) {
        client.writer.write(chunk).catch(() => this.dropClient(client));
      }
      if (this.sseClients.size === 0 && this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
    }, 30000);
  }

  dropClient(client) {
    this.sseClients.delete(client);
    try { client.writer.close(); } catch (_) {}
    if (this.sseClients.size === 0 && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.sseClients.size === 0) {
      this.lastSseContentKey = '';
      if (this.broadcastTimer) clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
  }

  writeClient(client, event, data) {
    client.writer.write(this.encoder.encode(sseFormat(event, data))).catch(() => this.dropClient(client));
  }

  async broadcast(reason = 'update') {
    if (this.broadcastTimer) clearTimeout(this.broadcastTimer);
    this.broadcastTimer = null;
    if (this.sseClients.size === 0) return;
    const stats = await this.statsWithSubscriptionVersion();
    this.lastSseContentKey = hubProtocol.hubStatsContentKey(stats);
    const at = new Date().toISOString();
    for (const client of this.sseClients) {
      this.writeClient(client, 'stats', { type: 'stats', reason, stats, at });
    }
  }

  async flushBroadcast() {
    this.broadcastTimer = null;
    if (this.sseClients.size === 0) return;
    const stats = await this.statsWithSubscriptionVersion();
    const nextContentKey = hubProtocol.hubStatsContentKey(stats);
    const at = new Date().toISOString();
    if (!this.lastSseContentKey || nextContentKey !== this.lastSseContentKey) {
      this.lastSseContentKey = nextContentKey;
      for (const client of this.sseClients) {
        this.writeClient(client, 'stats', { type: 'stats', reason: 'ingest', stats, at });
      }
      return;
    }
    const event = hubProtocol.freshnessEvent(stats, 'ingest', at);
    for (const client of this.sseClients) {
      if (client.freshnessEvents) {
        this.writeClient(client, 'freshness', event);
      } else {
        this.writeClient(client, 'stats', { type: 'stats', reason: 'ingest', stats, at });
      }
    }
  }

  queueBroadcast() {
    if (this.sseClients.size === 0 || this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      void this.flushBroadcast().catch(() => {});
    }, 100);
  }

  async fetch(request) {
    const url = new URL(request.url);

    // Static Mobile Web Dashboard & PWA manifest — ZERO secrets or private data embedded.
    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/') {
      const body = request.method === 'HEAD' ? null : mobileDashboard.renderMobileDashboardHtml();
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          ...PWA_SECURITY_HEADERS,
          ...CORS_HEADERS
        }
      });
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/manifest.webmanifest') {
      const body = request.method === 'HEAD' ? null : mobileDashboard.renderWebManifestJson();
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'application/manifest+json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          ...CORS_HEADERS
        }
      });
    }

    if (url.pathname === '/api/health') {
      const devices = await this.listDevices();
      return jsonResponse(200, {
        ok: true,
        role: 'hub',
        runtime: 'cloudflare-worker',
        version: 1,
        hubBuild: hubBuildIdentity.currentHubBuild('cloudflare-worker'),
        deviceCount: devices.length,
        secretRequired: Boolean(this.secret),
        now: new Date().toISOString()
      }, {}, request);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/public/stats') {
      if (!this.publicStatsEnabled) return jsonResponse(404, { error: 'not_found' });
      const stats = await this.getStats();
      const { devices, limits, periods, ...rest } = stats;
      delete rest.deviceHistoryRevision;
      return jsonResponse(200, {
        ok: true,
        source: 'cloudflare-worker',
        deviceCount: devices.length,
        limits: publicLimits(limits),
        periods: publicPeriods(periods),
        ...rest
      }, { 'cache-control': 'public, max-age=15, s-maxage=15' }, request);
    }

    if (
      (request.method === 'GET' || request.method === 'HEAD')
      && (url.pathname === '/card.svg' || url.pathname === '/badge.svg' || url.pathname === '/api/public/card.svg' || url.pathname === '/api/public/badge.svg')
    ) {
      if (!this.publicStatsEnabled) return textResponse(404, 'Not found');
      const devices = await this.listDevices();
      const rawStats = aggregateDevices(devices, this.staleAfterMs, this.nowMs());
      const publicSafeStats = {
        deviceCount: devices.length,
        periods: publicPeriods(rawStats.periods),
        limits: publicLimits(rawStats.limits)
      };
      const rawHistory = aggregateHistory(devices, { days: 30, nowMs: this.nowMs() });
      const publicHistory = {
        daily: (Array.isArray(rawHistory?.daily) ? rawHistory.daily : []).map((d) => ({
          date: d.date,
          tokens: d.tokens,
          cost: d.cost
        })),
        summary: {
          currentStreak: rawHistory?.summary?.currentStreak || 0
        }
      };
      const theme = url.searchParams.get('theme') || 'dark';
      const mode = url.searchParams.get('mode') || 'pulse';
      const isBadge = url.pathname.endsWith('/badge.svg');
      const svg = isBadge
        ? svgCard.renderPublicBadgeSvg(publicSafeStats, publicHistory, { label: url.searchParams.get('label') || 'QuotaPulse' })
        : (mode === 'wrapped'
            ? svgCard.renderWrappedCardSvg(publicSafeStats, publicHistory, { theme })
            : svgCard.renderPulseCardSvg(publicSafeStats, publicHistory, { theme }));
      return new Response(request.method === 'HEAD' ? null : svg, {
        status: 200,
        headers: {
          'content-type': 'image/svg+xml; charset=utf-8',
          'cache-control': 'public, max-age=60, s-maxage=60',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
          ...CORS_HEADERS
        }
      });
    }

    // Interactive Telegram Bot webhook authenticates via Telegram's
    // X-Telegram-Bot-Api-Secret-Token header (constant-time SHA-256 compare)
    // rather than Bearer TOKEN_MONITOR_SECRET, and handleTelegramWebhookUpdate
    // strictly allowlists chat.id against config.telegram.chatIds.
    if (request.method === 'POST' && url.pathname === '/api/telegram/webhook') {
      const expectedSecret = await this.deriveTelegramWebhookSecret();
      const providedSecret = String(request.headers.get('x-telegram-bot-api-secret-token') || '').trim();
      if (!expectedSecret || !providedSecret || !(await timingSafeEqualText(providedSecret, expectedSecret))) {
        return jsonResponse(401, { error: 'unauthorized' });
      }
      const declaredLength = Number(request.headers.get('content-length') || 0);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_TELEGRAM_WEBHOOK_BYTES) {
        return jsonResponse(413, { error: 'payload_too_large' });
      }
      let update;
      try {
        const rawBody = await request.text();
        if (this.encoder.encode(rawBody).byteLength > MAX_TELEGRAM_WEBHOOK_BYTES) {
          return jsonResponse(413, { error: 'payload_too_large' });
        }
        update = JSON.parse(rawBody);
      } catch (error) {
        return jsonResponse(400, { error: 'bad_request', message: error.message });
      }

      const { effectiveConfig, secrets } = await this.resolveNotificationRuntime();
      if (!effectiveConfig.telegram?.commandsEnabled || !secrets.notifyTelegramBotToken) {
        return jsonResponse(200, { ok: true, ignored: true });
      }

      const stats = await this.getStats();
      let mutesChanged = false;
      const result = await this.enqueueNotificationStateOp(async () => {
        const mutes = await this.loadTelegramMutes();
        const handledResult = telegramBot.handleTelegramWebhookUpdate(update, {
          stats,
          limits: stats.limits,
          config: effectiveConfig,
          muteUntilByProvider: mutes,
          nowMs: this.nowMs()
        });
        if (handledResult.handled && handledResult.nextMuteUntilByProvider) {
          const nextMutes = handledResult.nextMuteUntilByProvider;
          if (JSON.stringify(nextMutes) !== JSON.stringify(mutes)) {
            mutesChanged = true;
            this.telegramMutesCache = nextMutes;
            await this.state.storage.put(NOTIFICATIONS_MUTES_KEY, nextMutes);
            if (this.notificationDispatcher) {
              this.notificationDispatcher.updateMutedUntil(nextMutes);
            }
          }
        }
        return handledResult;
      });

      if (mutesChanged) {
        await this.syncNotificationAlarm({
          limits: stats.limits,
          mutes: this.telegramMutesCache,
          effectiveConfig
        });
      }

      if (result.handled) {
        if (result.callbackQueryId) {
          await telegramBot.answerTelegramCallbackQuery({
            fetch: (...args) => this.workerOutboundFetch(...args),
            botToken: secrets.notifyTelegramBotToken,
            callbackQueryId: result.callbackQueryId,
            text: result.callbackToast || ''
          });
        }
        const replySender = telegramSenderMod.createTelegramSender(
          { chatIds: [String(result.chatId)] },
          {
            fetch: (...args) => this.workerOutboundFetch(...args),
            botToken: secrets.notifyTelegramBotToken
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

      return jsonResponse(200, { ok: true, handled: Boolean(result.handled) });
    }

    // A Worker is an internet-facing URL with no trusted-LAN fallback, so it must
    // never serve data unauthenticated. Without a secret every data route is refused
    // (health and the opt-in, already-scrubbed /api/public/stats are handled above).
    if (!this.secret) {
      return jsonResponse(503, { error: 'secret_required', message: 'TOKEN_MONITOR_SECRET must be set on the worker; unauthenticated access is refused.' });
    }
    const readOnlyWidgetRoute = isReadOnlyWidgetRoute(request, url.pathname);
    if (!(await isAuthorized(request, this.secret, {
      allowReadOnlyQuery: readOnlyWidgetRoute,
      readSecret: this.readSecret
    }))) return jsonResponse(401, { error: 'unauthorized' });

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/stats') {
      return jsonResponse(200, await this.statsWithSubscriptionVersion(), {}, request);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/devices') {
      const devices = await this.listDevices();
      return jsonResponse(200, { devices }, {}, request);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/history') {
      const devices = await this.listDevices();
      return jsonResponse(200, aggregateHistory(devices), {}, request);
    }

    if (request.method === 'GET' && url.pathname === '/api/stats/stream') {
      const stats = await this.statsWithSubscriptionVersion();
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      writer.write(this.encoder.encode(sseFormat('snapshot', {
        type: 'stats', reason: 'snapshot', stats, at: new Date().toISOString()
      }))).catch(() => {});
      const client = { writer, freshnessEvents: hubProtocol.wantsFreshnessEvents(request) };
      if (this.sseClients.size === 0) this.lastSseContentKey = hubProtocol.hubStatsContentKey(stats);
      this.sseClients.add(client);
      this.ensureHeartbeat();
      request.signal.addEventListener('abort', () => this.dropClient(client));
      return new Response(readable, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache, no-transform',
          'connection': 'keep-alive',
          'x-accel-buffering': 'no',
          ...CORS_HEADERS
        }
      });
    }

    if (request.method === 'POST' && url.pathname === '/api/ingest') {
      let payload;
      try { payload = await request.json(); }
      catch (error) { return jsonResponse(400, { error: 'bad_request', message: error.message }); }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return jsonResponse(400, { error: 'bad_request', message: 'payload must be a JSON object' });
      }
      if (!payload.deviceId && !payload.id) return jsonResponse(400, { error: 'deviceId_required' });
      const deviceId = String(payload.deviceId || payload.id);
      const prevDevices = await this.listDevices();
      const prevLimits = aggregateDevices(prevDevices, this.staleAfterMs, this.nowMs()).limits;
      const existing = stripSessionTextFromDeviceRecord(await this.state.storage.get(`dev:${deviceId}`));
      const incoming = stripSessionTextFromDeviceRecord(payload);
      const record = mergeDeviceRecord(existing, { ...incoming, receivedAt: new Date(this.nowMs()).toISOString() });
      await this.state.storage.put(`dev:${record.deviceId}`, record);
      await this.handleLimitResets(prevLimits);
      this.queueBroadcast();
      const response = { ok: true, deviceId: record.deviceId };
      return jsonResponse(
        200,
        hubProtocol.wantsMinimalResponse(request)
          ? response
          : { ...response, stats: await this.statsWithSubscriptionVersion() },
        {},
        request
      );
    }

    // Shared by every device on this hub rather than owned by one of them, and
    // behind the same secret gate as every other data route: this is the one
    // place the user records money. It is never part of /api/public/stats, which
    // is built from device records alone.
    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/subscriptions') {
      return jsonResponse(200, { ok: true, ...(await this.getSubscriptions()) });
    }

    if (request.method === 'PUT' && url.pathname === '/api/subscriptions') {
      let payload;
      try { payload = await request.json(); }
      catch (error) { return jsonResponse(400, { error: 'bad_request', message: error.message }); }
      // A non-array would normalize to an empty list and store as a perfectly
      // successful replacement, wiping records that exist nowhere else. An
      // intentional clear still sends [].
      if (!Array.isArray(payload?.subscriptions)) {
        return jsonResponse(400, { error: 'bad_request', message: 'subscriptions must be an array' });
      }
      const stored = await this.getSubscriptions();
      // Staleness first, matching the Node hub: a stale write is exactly the case
      // where the client needs the stored document back to re-base, and answering
      // 400 for a request that is both stale and malformed would withhold it.
      if (subscriptionDisplay.isStaleSubscriptionWrite(stored, payload?.baseUpdatedAt)) {
        return jsonResponse(409, { error: 'stale_write', ...stored });
      }
      // A currency with no exchange rate would be coerced to USD and reported as
      // an amount the user never entered.
      const unsupported = payload.subscriptions.find(
        (entry) => entry?.currency && !currency.CURRENCY_CODES.includes(String(entry.currency).trim().toUpperCase())
      );
      if (unsupported) {
        return jsonResponse(400, {
          error: 'bad_request',
          message: `unsupported currency: ${String(unsupported.currency).trim().toUpperCase()}`
        });
      }
      const next = subscriptionDisplay.subscriptionDocument(payload.subscriptions, {
        previousUpdatedAt: stored?.updatedAt,
        currencyApi: { normalizeCurrency: currency.normalizeCurrency }
      });
      await this.state.storage.put(SUBSCRIPTIONS_KEY, next);
      // Same reason ingest broadcasts: the other devices are holding a copy that
      // has just been overtaken, and without this they only find out on their
      // next poll — which is five minutes apart while the stream is up.
      this.broadcast('subscriptions').catch(() => {});
      return jsonResponse(200, { ok: true, ...next });
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/notifications') {
      const { doc, effectiveConfig, secrets } = await this.resolveNotificationRuntime();
      const nextScheduledAlertMs = await this.syncNotificationAlarm({ effectiveConfig });
      return jsonResponse(200, {
        ok: true,
        version: doc.version || 1,
        updatedAt: doc.updatedAt || '',
        ...(nextScheduledAlertMs !== null ? { nextScheduledAlertAt: new Date(nextScheduledAlertMs).toISOString() } : {}),
        config: notifyConfig.redactNotificationConfig(effectiveConfig, secrets)
      }, {}, request);
    }

    if (request.method === 'PUT' && url.pathname === '/api/notifications') {
      if (!(await this.isAdminAuthorized(request))) {
        return jsonResponse(403, { error: 'forbidden', message: 'Admin secret is required to update notification configuration.' });
      }
      let payload;
      try { payload = await request.json(); }
      catch (error) { return jsonResponse(400, { error: 'bad_request', message: error.message }); }
      if (!payload?.config || typeof payload.config !== 'object' || Array.isArray(payload.config)) {
        return jsonResponse(400, { error: 'bad_request', message: 'config must be an object' });
      }
      const adminVerified = Boolean(this.adminSecret);
      const result = await this.enqueueNotificationConfigOp(async () => {
        const { doc, effectiveConfig, secrets, rawEnvSecrets } = await this.resolveNotificationRuntime();
        if (notifyConfig.isStaleNotificationWrite(doc, payload?.baseUpdatedAt)) {
          return {
            status: 409,
            body: {
              error: 'stale_write',
              version: doc.version || 1,
              updatedAt: doc.updatedAt || '',
              config: notifyConfig.redactNotificationConfig(effectiveConfig, secrets)
            }
          };
        }
        const validation = notifyConfig.validateNotificationConfigInput(payload.config, { allowLoopback: false });
        if (!validation.ok) {
          return {
            status: 400,
            body: {
              error: 'bad_request',
              message: validation.errors.map((e) => e.message).join('; ') || 'Invalid notification configuration',
              errors: validation.errors
            }
          };
        }
        const envPinned = this.envSecretBindings();
        const prevStored = doc.secretBindings || {};
        const nextOrigins = notifyConfig.notificationSecretBindingsFromConfig(validation.config);
        const nextStoredBindings = {
          webhookOrigin: envPinned.webhookOrigin
            || (adminVerified ? nextOrigins.webhookOrigin : (prevStored.webhookOrigin || (rawEnvSecrets.notifyWebhookBearerToken ? nextOrigins.webhookOrigin : ''))),
          emailApiOrigin: envPinned.emailApiOrigin
            || (adminVerified ? nextOrigins.emailApiOrigin : (prevStored.emailApiOrigin || (rawEnvSecrets.notifyEmailApiKey ? nextOrigins.emailApiOrigin : '')))
        };
        const next = {
          ...notifyConfig.notificationDocument(validation.config, {
            previousUpdatedAt: doc.updatedAt
          }),
          secretBindings: nextStoredBindings
        };
        await this.state.storage.put(NOTIFICATIONS_CONFIG_KEY, next);
        const boundAfterSave = notifyConfig.bindOperatorNotificationSecrets(
          next.config,
          this.effectiveSecretBindings(nextStoredBindings),
          rawEnvSecrets
        );
        this.getNotificationDispatcher(next.config, boundAfterSave.secrets);
        const nextScheduledAlertMs = await this.syncNotificationAlarm({ effectiveConfig: next.config });
        const redactedConfig = notifyConfig.redactNotificationConfig(next.config, boundAfterSave.secrets);
        this.broadcastNotifications(next.updatedAt, redactedConfig);
        return {
          status: 200,
          body: {
            ok: true,
            version: next.version,
            updatedAt: next.updatedAt,
            ...(nextScheduledAlertMs !== null ? { nextScheduledAlertAt: new Date(nextScheduledAlertMs).toISOString() } : {}),
            config: redactedConfig
          }
        };
      });
      return jsonResponse(result.status, result.body);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/notifications/history') {
      await this.notificationHistoryQueue;
      const items = await this.getNotificationHistory();
      return jsonResponse(200, { ok: true, items }, {}, request);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/notifications/mutes') {
      const mutes = await this.loadTelegramMutes();
      const nowMs = this.nowMs();
      const active = {};
      for (const [key, untilMs] of Object.entries(mutes || {})) {
        if (Number.isFinite(Number(untilMs)) && Number(untilMs) > nowMs) {
          active[key] = Math.round(Number(untilMs));
        }
      }
      return jsonResponse(200, { ok: true, mutes: active }, {}, request);
    }

    if (request.method === 'POST' && url.pathname === '/api/notifications/mutes') {
      let payload;
      try { payload = await request.json(); }
      catch (error) { return jsonResponse(400, { error: 'bad_request', message: error.message }); }
      const action = String(payload?.action || '').trim().toLowerCase();
      const provider = String(payload?.provider || '').trim().toLowerCase();
      if (action !== 'mute' && action !== 'unmute') {
        return jsonResponse(400, { error: 'bad_request', message: 'action must be "mute" or "unmute"' });
      }
      if (!provider || UNSAFE_MUTE_KEYS.has(provider) || (provider !== 'all' && !MUTE_PROVIDER_RE.test(provider))) {
        return jsonResponse(400, { error: 'bad_request', message: 'Invalid provider identifier' });
      }
      if (action === 'mute' && provider === 'all') {
        return jsonResponse(400, { error: 'bad_request', message: 'Specify a provider id to mute' });
      }
      const rawMinutes = Number(payload?.durationMinutes);
      const durationMinutes = Number.isFinite(rawMinutes)
        ? Math.max(5, Math.min(7 * 24 * 60, Math.round(rawMinutes)))
        : 120;
      const nowMs = this.nowMs();
      const nextMutes = await this.enqueueNotificationStateOp(async () => {
        const current = await this.loadTelegramMutes();
        const updated = {};
        for (const [k, v] of Object.entries(current || {})) {
          if (Number.isFinite(Number(v)) && Number(v) > nowMs) updated[k] = Math.round(Number(v));
        }
        if (action === 'mute') {
          updated[provider] = nowMs + durationMinutes * 60_000;
        } else if (provider === 'all') {
          for (const k of Object.keys(updated)) delete updated[k];
        } else {
          delete updated[provider];
        }
        this.telegramMutesCache = updated;
        await this.state.storage.put(NOTIFICATIONS_MUTES_KEY, updated);
        if (this.notificationDispatcher) {
          this.notificationDispatcher.updateMutedUntil(updated);
        }
        return updated;
      });
      await this.syncNotificationAlarm({ mutes: nextMutes });
      return jsonResponse(200, { ok: true, mutes: nextMutes });
    }

    if (request.method === 'POST' && url.pathname === '/api/notifications/digest') {
      let payload = {};
      try {
        const raw = await request.text();
        if (raw && raw.trim()) payload = JSON.parse(raw);
      } catch (error) {
        return jsonResponse(400, { error: 'bad_request', message: error.message });
      }
      const { effectiveConfig, secrets } = await this.resolveNotificationRuntime();
      const dispatcher = this.getNotificationDispatcher(effectiveConfig, secrets);
      const stats = await this.getStats();
      const nowMs = this.nowMs();
      const frequency = payload?.frequency === 'weekly'
        ? 'weekly'
        : (payload?.frequency === 'daily' ? 'daily' : (effectiveConfig.digest?.frequency || 'daily'));
      const report = advisors.buildDigestReport(stats, stats.limits, {
        frequency,
        nowMs,
        timeZone: effectiveConfig.timeZone
      });
      const result = await dispatcher.sendDigest(report);
      await this.notificationHistoryQueue;
      return jsonResponse(200, { ...result, report });
    }

    if (request.method === 'POST' && url.pathname === '/api/telegram/setup-webhook') {
      if (!(await this.isAdminAuthorized(request))) {
        return jsonResponse(403, { error: 'forbidden', message: 'Admin secret is required to register Telegram webhook.' });
      }
      const botToken = this.notificationSecrets.notifyTelegramBotToken;
      if (!this.secret || !botToken) {
        return jsonResponse(400, {
          ok: false,
          error: !botToken
            ? 'TOKEN_MONITOR_TELEGRAM_BOT_TOKEN must be configured on the worker'
            : 'TOKEN_MONITOR_SECRET must be configured on the worker'
        });
      }
      const webhookUrl = `${url.origin}/api/telegram/webhook`;
      const secretToken = await this.deriveTelegramWebhookSecret();
      const res = await telegramBot.registerTelegramBotWebhook({
        fetch: (...args) => this.workerOutboundFetch(...args),
        botToken,
        webhookUrl,
        secretToken
      });
      return jsonResponse(200, {
        ok: Boolean(res.ok),
        webhookUrl,
        webhookOk: Boolean(res.webhookOk),
        commandsOk: Boolean(res.commandsOk),
        diagnostics: Array.isArray(res.diagnostics) ? res.diagnostics : [],
        error: res.error || ''
      });
    }

    if (request.method === 'POST' && url.pathname === '/api/notifications/test') {
      if (!(await this.isAdminAuthorized(request))) {
        return jsonResponse(403, { error: 'forbidden', message: 'Admin secret is required to trigger notification tests.' });
      }
      let payload;
      try { payload = await request.json(); }
      catch (error) { return jsonResponse(400, { error: 'bad_request', message: error.message }); }
      const channel = String(payload?.channel || '').trim().toLowerCase();
      if (channel !== 'email' && channel !== 'telegram' && channel !== 'webhook') {
        return jsonResponse(400, {
          error: 'bad_request',
          message: `Unsupported notification test channel: ${channel || '(empty)'}`
        });
      }
      const { effectiveConfig, secrets } = await this.resolveNotificationRuntime();
      const dispatcher = this.getNotificationDispatcher(effectiveConfig, secrets);
      const result = channel === 'email'
        ? await dispatcher.testEmail({
          recipients: payload?.recipients,
          runtimeLabel: 'QuotaPulse Worker Hub'
        })
        : (channel === 'telegram'
          ? await dispatcher.testTelegram({
            chatIds: payload?.chatIds,
            runtimeLabel: 'QuotaPulse Worker Hub'
          })
          : await dispatcher.testWebhook({
            runtimeLabel: 'QuotaPulse Worker Hub'
          }));
      return jsonResponse(200, result);
    }

    if (request.method === 'DELETE' && url.pathname.startsWith('/api/devices/')) {
      let deviceId;
      try {
        deviceId = decodeURIComponent(url.pathname.slice('/api/devices/'.length));
      } catch (_) {
        return jsonResponse(400, { error: 'bad_request', message: 'Invalid device ID encoding' });
      }
      await this.state.storage.delete(`dev:${deviceId}`);
      await this.syncNotificationAlarm();
      this.broadcast('delete').catch(() => {});
      return jsonResponse(200, { ok: true, deviceId });
    }

    return jsonResponse(404, { error: 'not_found' });
  }
}

function publicPeriods(periods) {
  return Object.fromEntries(Object.entries(periods || {}).map(([name, period]) => {
    const safePeriod = { ...(period || {}) };
    delete safePeriod.projects;
    return [name, {
      ...safePeriod,
      sessions: Object.fromEntries(Object.entries(period?.sessions || {}).map(([key, session]) => {
      const {
        projectId, projectLabel, projectPath,
        title, sessionTitle, session_title, name, preview, firstUserMessage, first_user_message,
        ...safe
      } = session;
      return [key, safe];
      }))
    }];
  }));
}

export { publicPeriods };
