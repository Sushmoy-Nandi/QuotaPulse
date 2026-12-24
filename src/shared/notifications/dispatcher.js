'use strict';

// Worker-safe notification dispatcher coordinating desktop, email (SMTP or HTTP API),
// Telegram bot, and webhook delivery. Accepts an optional injected createSmtpSender so
// Node runtimes can send SMTP without adding Node built-ins to the Cloudflare Worker closure.

const { isWithinQuietHours } = require('./advisors');
const {
  hasActiveAlertTriggers,
  normalizeNotificationConfig,
  parseRecipients,
  parseTelegramChatIds
} = require('./config');
const { createEmailApiSender } = require('./emailApi');
const {
  buildBudgetEvent,
  buildResetEvent,
  formatBudgetAlertDesktop,
  formatBudgetAlertEmail,
  formatBudgetAlertTelegram,
  formatBudgetAlertWebhook,
  formatDigestEmail,
  formatDigestTelegramMessage,
  formatDigestWebhookPayload,
  formatResetDesktopNotification,
  formatResetEmail,
  formatResetTelegramMessage,
  formatResetWebhookPayload,
  formatTestEmail,
  formatTestTelegramMessage,
  formatTestWebhookPayload
} = require('./payload');
const { createTelegramSender } = require('./telegram');
const { buildAlertInlineKeyboard, buildReplyInlineKeyboard } = require('./telegramBot');
const { createWebhookSender } = require('./webhook');

function normalizeSecrets(secrets) {
  const src = secrets && typeof secrets === 'object' ? secrets : {};
  return {
    notifySmtpPassword: typeof src.notifySmtpPassword === 'string'
      ? src.notifySmtpPassword
      : (typeof src.smtpPassword === 'string' ? src.smtpPassword : ''),
    notifyEmailApiKey: typeof src.notifyEmailApiKey === 'string'
      ? src.notifyEmailApiKey
      : (typeof src.emailApiKey === 'string' ? src.emailApiKey : ''),
    notifyTelegramBotToken: typeof src.notifyTelegramBotToken === 'string'
      ? src.notifyTelegramBotToken
      : (typeof src.telegramBotToken === 'string' ? src.telegramBotToken : ''),
    notifyWebhookBearerToken: typeof src.notifyWebhookBearerToken === 'string'
      ? src.notifyWebhookBearerToken
      : (typeof src.webhookBearerToken === 'string' ? src.webhookBearerToken : '')
  };
}

function createNotificationDispatcher({
  config,
  secrets = {},
  fetch,
  createSmtpSender = null,
  onDesktopNotify = null,
  onHistoryRecord = null,
  mutedUntilByProvider = null,
  appLocale = '',
  assetBaseUrl = '',
  logger = null,
  now = Date.now
} = {}) {
  let currentConfig = normalizeNotificationConfig(config);
  let currentSecrets = normalizeSecrets(secrets);
  let currentMutedUntil = mutedUntilByProvider;
  let webhookSender = null;
  let lastWebhookSignature = '';
  let emailApiSender = null;
  let telegramSender = null;
  let smtpSender = null;

  function resolveNowMs() {
    const val = typeof now === 'function' ? now() : Date.now();
    return typeof val === 'number' && Number.isFinite(val) ? val : Date.now();
  }

  function resolveMutedUntilMap(overrideMap) {
    const base = typeof currentMutedUntil === 'function'
      ? currentMutedUntil()
      : currentMutedUntil;
    const merged = {};
    for (const source of [base, overrideMap]) {
      if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
      for (const [rawKey, rawUntil] of Object.entries(source)) {
        const key = String(rawKey || '').trim().toLowerCase();
        const untilMs = Number(rawUntil);
        if (key && Number.isFinite(untilMs)) {
          merged[key] = Math.max(merged[key] || 0, untilMs);
        }
      }
    }
    return merged;
  }

  function isTemporarilyMuted(provider, nowMs, overrideMap) {
    const key = String(provider || '').trim().toLowerCase();
    if (!key) return false;
    const map = resolveMutedUntilMap(overrideMap);
    return typeof map[key] === 'number' && map[key] > nowMs;
  }

  function sanitizeHistoryChannels(channels) {
    const out = {};
    if (!channels || typeof channels !== 'object') return out;
    for (const [ch, res] of Object.entries(channels)) {
      if (!res || typeof res !== 'object') continue;
      out[ch] = {
        ok: Boolean(res.ok),
        ...(res.skipped ? { skipped: true } : {}),
        ...(res.suppressed ? { suppressed: true } : {}),
        ...(res.paused ? { paused: true } : {}),
        ...(res.error ? { error: String(res.error) } : {})
      };
    }
    return out;
  }

  function emitHistoryRecord(record) {
    if (typeof onHistoryRecord !== 'function') return;
    try {
      onHistoryRecord(record);
    } catch (_) {
      // Never let a history callback break notification delivery.
    }
  }

  function webhookSignature() {
    return JSON.stringify({
      webhook: currentConfig.webhook,
      token: currentSecrets.notifyWebhookBearerToken
    });
  }

  function rebuildSenders() {
    const nextWebhookSignature = webhookSignature();
    if (!webhookSender || nextWebhookSignature !== lastWebhookSignature) {
      webhookSender = createWebhookSender(currentConfig.webhook, {
        fetch,
        bearerToken: currentSecrets.notifyWebhookBearerToken,
        now,
        logger
      });
      lastWebhookSignature = nextWebhookSignature;
    }
    emailApiSender = createEmailApiSender(currentConfig.emailApi, {
      fetch,
      apiKey: currentSecrets.notifyEmailApiKey,
      logger
    });
    telegramSender = createTelegramSender(currentConfig.telegram, {
      fetch,
      botToken: currentSecrets.notifyTelegramBotToken,
      logger
    });
    smtpSender = typeof createSmtpSender === 'function'
      ? createSmtpSender(currentConfig.smtp, {
        password: currentSecrets.notifySmtpPassword,
        logger
      })
      : null;
  }

  function getActiveChannels() {
    if (!hasActiveAlertTriggers(currentConfig)) return [];
    const active = [];
    if (currentConfig.desktopEnabled && typeof onDesktopNotify === 'function') active.push('desktop');
    if (currentConfig.emailEnabled) active.push('email');
    if (currentConfig.telegramEnabled) active.push('telegram');
    if (currentConfig.webhookEnabled) active.push('webhook');
    return active;
  }

  function getExternalDigestChannels() {
    const active = [];
    if (currentConfig.emailEnabled) active.push('email');
    if (currentConfig.telegramEnabled) active.push('telegram');
    if (currentConfig.webhookEnabled) active.push('webhook');
    return active;
  }

  rebuildSenders();

  function updateConfig(nextConfig, nextSecrets) {
    currentConfig = normalizeNotificationConfig(nextConfig);
    if (nextSecrets !== undefined) {
      currentSecrets = normalizeSecrets(nextSecrets);
    }
    rebuildSenders();
  }

  function updateMutedUntil(nextMutedUntil) {
    currentMutedUntil = nextMutedUntil;
  }

  function currentFormatOptions() {
    const resolvedAppLocale = typeof appLocale === 'function' ? appLocale() : appLocale;
    return {
      timeZone: currentConfig.timeZone,
      language: currentConfig.language,
      statusColors: currentConfig.statusColors,
      includeLogo: currentConfig.includeLogo,
      ...(resolvedAppLocale ? { appLocale: resolvedAppLocale } : {}),
      ...(assetBaseUrl ? { assetBaseUrl } : {})
    };
  }

  async function sendFormattedDesktop(desktopPayload, event, silentMode = false) {
    try {
      const payload = silentMode ? { ...desktopPayload, silent: true } : desktopPayload;
      const outcome = await onDesktopNotify(payload, event);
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

  async function sendFormattedEmail({ subject, text, html }) {
    if (currentConfig.recipients.length === 0) {
      return { ok: false, error: 'No notification recipients configured' };
    }
    try {
      if (currentConfig.emailTransport === 'api') {
        const res = await emailApiSender.send({
          to: currentConfig.recipients,
          subject,
          text,
          html,
          deliveryMode: currentConfig.emailApi.deliveryMode
        });
        return { ok: Boolean(res?.ok), error: res?.ok ? '' : String(res?.error || 'Email API delivery failed') };
      }
      if (!smtpSender || typeof smtpSender.send !== 'function') {
        return { ok: false, error: 'SMTP transport is unavailable in this runtime' };
      }
      const res = await smtpSender.send({
        to: currentConfig.recipients,
        subject,
        text,
        html,
        deliveryMode: currentConfig.smtp.deliveryMode
      });
      return { ok: Boolean(res?.ok), error: res?.ok ? '' : String(res?.error || 'SMTP delivery failed') };
    } catch (error) {
      return { ok: false, error: error?.message || 'Email delivery failed' };
    }
  }

  async function sendFormattedTelegram({ text, html, parseMode, photoUrl, replyMarkup }, silentMode = false) {
    if (currentConfig.telegram.chatIds.length === 0) {
      return { ok: false, error: 'No Telegram chat IDs configured' };
    }
    try {
      const res = await telegramSender.send({
        chatIds: currentConfig.telegram.chatIds,
        text,
        html,
        parseMode,
        photoUrl,
        ...(replyMarkup ? { replyMarkup } : {}),
        disableNotification: Boolean(currentConfig.telegram.disableNotification || silentMode)
      });
      return { ok: Boolean(res?.ok), error: res?.ok ? '' : String(res?.error || 'Telegram delivery failed') };
    } catch (error) {
      return { ok: false, error: error?.message || 'Telegram delivery failed' };
    }
  }

  async function sendFormattedWebhook(payload) {
    if (!currentConfig.webhook.url) {
      return { ok: false, error: 'Webhook URL is not configured' };
    }
    try {
      const res = await webhookSender.send(payload);
      return {
        ok: Boolean(res?.ok),
        ...(res?.paused ? { paused: true } : {}),
        error: res?.ok ? '' : String(res?.error || 'Webhook delivery failed')
      };
    } catch (error) {
      return { ok: false, error: error?.message || 'Webhook delivery failed' };
    }
  }

  async function runDesktopChannel(event, silentMode = false) {
    const desktopPayload = formatResetDesktopNotification(event, currentFormatOptions());
    return sendFormattedDesktop(desktopPayload, event, silentMode);
  }

  async function runEmailChannel(event) {
    return sendFormattedEmail(formatResetEmail(event, currentFormatOptions()));
  }

  async function runTelegramChannel(event, silentMode = false) {
    const opts = currentFormatOptions();
    const formatted = formatResetTelegramMessage(event, opts);
    const replyMarkup = currentConfig.telegram.commandsEnabled
      ? buildAlertInlineKeyboard(event, { locale: opts.language === 'auto' ? opts.appLocale : opts.language })
      : null;
    return sendFormattedTelegram(replyMarkup ? { ...formatted, replyMarkup } : formatted, silentMode);
  }

  async function runWebhookChannel(event) {
    return sendFormattedWebhook(formatResetWebhookPayload(event, currentFormatOptions()));
  }

  async function dispatchEvents(events, options = {}) {
    const activeChannels = getActiveChannels();
    if (!Array.isArray(events) || events.length === 0) {
      return {
        deliveredCycleKeys: [],
        newlyDeliveredChannelsByCycle: {},
        activeChannels,
        results: []
      };
    }
    if (!hasActiveAlertTriggers(currentConfig)) {
      return {
        deliveredCycleKeys: [],
        newlyDeliveredChannelsByCycle: {},
        activeChannels: [],
        results: []
      };
    }

    const nowMs = resolveNowMs();
    const quiet = isWithinQuietHours(currentConfig.quietHours, nowMs, currentConfig.timeZone);
    const silentMode = quiet.active && quiet.mode === 'silent';
    const suppressMode = quiet.active && quiet.mode === 'suppress';
    const alreadyDeliveredByCycle = options && typeof options === 'object' && options.alreadyDeliveredByCycle
      ? options.alreadyDeliveredByCycle
      : {};
    const extraMutedUntil = options && typeof options === 'object' ? options.mutedUntilByProvider : null;
    const mutedSet = new Set(currentConfig.mutedProviders);
    const deliveredSet = new Set();
    const newlyDeliveredChannelsByCycle = {};
    const results = [];

    for (const rawEvent of events) {
      const event = buildResetEvent(rawEvent);
      if (mutedSet.has(event.provider) || isTemporarilyMuted(event.provider, nowMs, extraMutedUntil)) {
        continue;
      }

      if (suppressMode) {
        const channels = {};
        const suppressedMap = {};
        for (const channel of activeChannels) {
          channels[channel] = { ok: true, skipped: true, suppressed: true, error: '' };
          suppressedMap[channel] = true;
        }
        if (event.cycleKey) {
          deliveredSet.add(event.cycleKey);
          if (activeChannels.length > 0) {
            newlyDeliveredChannelsByCycle[event.cycleKey] = suppressedMap;
          }
        }
        results.push({
          cycleKey: event.cycleKey,
          event,
          delivered: true,
          suppressed: true,
          channels
        });
        continue;
      }

      const rawPrior = event.cycleKey && alreadyDeliveredByCycle && typeof alreadyDeliveredByCycle === 'object'
        ? alreadyDeliveredByCycle[event.cycleKey]
        : null;
      const prior = rawPrior && typeof rawPrior === 'object' && !Array.isArray(rawPrior)
        ? rawPrior
        : {};

      const tasks = [];
      const channels = {};
      const newlyDelivered = {};

      for (const channel of activeChannels) {
        if (prior[channel] === true) {
          channels[channel] = { ok: true, skipped: true, error: '' };
          continue;
        }
        const taskPromise = channel === 'desktop'
          ? runDesktopChannel(event, silentMode)
          : (channel === 'email'
            ? runEmailChannel(event)
            : (channel === 'telegram' ? runTelegramChannel(event, silentMode) : runWebhookChannel(event)));
        tasks.push(
          taskPromise.then((res) => {
            channels[channel] = res;
            if (res?.ok === true) {
              newlyDelivered[channel] = true;
            }
          })
        );
      }

      if (tasks.length > 0) {
        await Promise.all(tasks);
      }

      if (event.cycleKey && Object.keys(newlyDelivered).length > 0) {
        newlyDeliveredChannelsByCycle[event.cycleKey] = newlyDelivered;
      }

      const combined = { ...prior, ...newlyDelivered };
      const allDelivered = activeChannels.length > 0
        && activeChannels.every((channel) => combined[channel] === true);
      if (allDelivered && event.cycleKey) {
        deliveredSet.add(event.cycleKey);
      }
      results.push({
        cycleKey: event.cycleKey,
        event,
        delivered: allDelivered,
        channels
      });

      if (activeChannels.length > 0) {
        const preview = formatResetDesktopNotification(event, currentFormatOptions());
        emitHistoryRecord({
          id: event.id || event.cycleKey || `${event.event}:${nowMs}`,
          timestamp: event.occurredAt || new Date(nowMs).toISOString(),
          event: event.event,
          provider: event.provider,
          providerLabel: event.providerLabel,
          accountDisplay: event.accountEmail || event.accountName || event.accountLabel || '',
          windowLabel: event.windowLabel || '',
          severity: preview.severity,
          colorKey: preview.colorKey,
          title: preview.title,
          summary: preview.body,
          channels: sanitizeHistoryChannels(channels),
          ok: allDelivered
        });
      }
    }

    return {
      deliveredCycleKeys: [...deliveredSet],
      newlyDeliveredChannelsByCycle,
      activeChannels,
      results,
      ...(suppressMode ? { suppressedByQuietHours: true } : {})
    };
  }

  async function dispatchBudgetEvents(events, options = {}) {
    const activeChannels = getActiveChannels();
    if (!Array.isArray(events) || events.length === 0) {
      return {
        deliveredCycleKeys: [],
        newlyDeliveredChannelsByCycle: {},
        activeChannels,
        results: []
      };
    }
    if (!hasActiveAlertTriggers(currentConfig)) {
      return {
        deliveredCycleKeys: [],
        newlyDeliveredChannelsByCycle: {},
        activeChannels: [],
        results: []
      };
    }

    const nowMs = resolveNowMs();
    const quiet = isWithinQuietHours(currentConfig.quietHours, nowMs, currentConfig.timeZone);
    const silentMode = quiet.active && quiet.mode === 'silent';
    const suppressMode = quiet.active && quiet.mode === 'suppress';
    const alreadyDeliveredByCycle = options && typeof options === 'object' && options.alreadyDeliveredByCycle
      ? options.alreadyDeliveredByCycle
      : {};
    const deliveredSet = new Set();
    const newlyDeliveredChannelsByCycle = {};
    const results = [];
    const fmtOpts = currentFormatOptions();

    for (const rawEvent of events) {
      const event = buildBudgetEvent(rawEvent);
      if (suppressMode) {
        const channels = {};
        const suppressedMap = {};
        for (const channel of activeChannels) {
          channels[channel] = { ok: true, skipped: true, suppressed: true, error: '' };
          suppressedMap[channel] = true;
        }
        if (event.cycleKey) {
          deliveredSet.add(event.cycleKey);
          if (activeChannels.length > 0) {
            newlyDeliveredChannelsByCycle[event.cycleKey] = suppressedMap;
          }
        }
        results.push({
          cycleKey: event.cycleKey,
          event,
          delivered: true,
          suppressed: true,
          channels
        });
        continue;
      }

      const rawPrior = event.cycleKey && alreadyDeliveredByCycle && typeof alreadyDeliveredByCycle === 'object'
        ? alreadyDeliveredByCycle[event.cycleKey]
        : null;
      const prior = rawPrior && typeof rawPrior === 'object' && !Array.isArray(rawPrior)
        ? rawPrior
        : {};

      const tasks = [];
      const channels = {};
      const newlyDelivered = {};

      for (const channel of activeChannels) {
        if (prior[channel] === true) {
          channels[channel] = { ok: true, skipped: true, error: '' };
          continue;
        }
        const taskPromise = channel === 'desktop'
          ? sendFormattedDesktop(formatBudgetAlertDesktop(event, fmtOpts), event, silentMode)
          : (channel === 'email'
            ? sendFormattedEmail(formatBudgetAlertEmail(event, fmtOpts))
            : (channel === 'telegram'
              ? sendFormattedTelegram(formatBudgetAlertTelegram(event, fmtOpts), silentMode)
              : sendFormattedWebhook(formatBudgetAlertWebhook(event, fmtOpts))));
        tasks.push(
          taskPromise.then((res) => {
            channels[channel] = res;
            if (res?.ok === true) {
              newlyDelivered[channel] = true;
            }
          })
        );
      }

      if (tasks.length > 0) {
        await Promise.all(tasks);
      }

      if (event.cycleKey && Object.keys(newlyDelivered).length > 0) {
        newlyDeliveredChannelsByCycle[event.cycleKey] = newlyDelivered;
      }

      const combined = { ...prior, ...newlyDelivered };
      const allDelivered = activeChannels.length > 0
        && activeChannels.every((channel) => combined[channel] === true);
      if (allDelivered && event.cycleKey) {
        deliveredSet.add(event.cycleKey);
      }

      results.push({
        cycleKey: event.cycleKey,
        event,
        delivered: allDelivered,
        channels
      });

      if (activeChannels.length > 0) {
        const preview = formatBudgetAlertDesktop(event, fmtOpts);
        emitHistoryRecord({
          id: event.id || event.cycleKey || `budget:${nowMs}`,
          timestamp: event.occurredAt || new Date(nowMs).toISOString(),
          event: 'budget',
          provider: 'quotapulse',
          providerLabel: 'QuotaPulse',
          accountDisplay: '',
          windowLabel: event.period === 'monthly' ? 'Monthly' : 'Daily',
          severity: preview.severity,
          colorKey: preview.colorKey,
          title: preview.title,
          summary: preview.body,
          channels: sanitizeHistoryChannels(channels),
          ok: allDelivered
        });
      }
    }

    return {
      deliveredCycleKeys: [...deliveredSet],
      newlyDeliveredChannelsByCycle,
      activeChannels,
      results,
      ...(suppressMode ? { suppressedByQuietHours: true } : {})
    };
  }

  async function sendDigest(report) {
    const activeChannels = getExternalDigestChannels();
    const periodKey = typeof report?.periodKey === 'string' ? report.periodKey : '';
    if (activeChannels.length === 0) {
      return {
        ok: false,
        periodKey,
        activeChannels: [],
        channels: {},
        error: 'No external notification channels enabled for digest'
      };
    }

    const nowMs = resolveNowMs();
    const quiet = isWithinQuietHours(currentConfig.quietHours, nowMs, currentConfig.timeZone);
    const silentMode = quiet.active && quiet.mode === 'silent';
    const fmtOpts = currentFormatOptions();
    const channels = {};
    const tasks = [];

    for (const channel of activeChannels) {
      const taskPromise = channel === 'email'
        ? sendFormattedEmail(formatDigestEmail(report, fmtOpts))
        : (channel === 'telegram'
          ? sendFormattedTelegram(
            currentConfig.telegram.commandsEnabled
              ? {
                ...formatDigestTelegramMessage(report, fmtOpts),
                replyMarkup: buildReplyInlineKeyboard('today', fmtOpts.language === 'auto' ? fmtOpts.appLocale : fmtOpts.language)
              }
              : formatDigestTelegramMessage(report, fmtOpts),
            silentMode
          )
          : sendFormattedWebhook(formatDigestWebhookPayload(report, fmtOpts)));
      tasks.push(
        taskPromise.then((res) => {
          channels[channel] = res;
        })
      );
    }

    await Promise.all(tasks);
    const allDelivered = activeChannels.every((channel) => channels[channel]?.ok === true);
    const webhookPreview = formatDigestWebhookPayload(report, fmtOpts);

    emitHistoryRecord({
      id: periodKey ? `digest:${periodKey}` : `digest:${nowMs}`,
      timestamp: webhookPreview.timestamp || new Date(nowMs).toISOString(),
      event: 'digest',
      provider: 'quotapulse',
      providerLabel: 'QuotaPulse',
      accountDisplay: '',
      windowLabel: webhookPreview.frequency === 'weekly' ? 'Weekly' : 'Daily',
      severity: webhookPreview.severity,
      colorKey: webhookPreview.statusColor,
      title: webhookPreview.title,
      summary: webhookPreview.message,
      channels: sanitizeHistoryChannels(channels),
      ok: allDelivered
    });

    return {
      ok: allDelivered,
      periodKey,
      activeChannels,
      channels
    };
  }

  async function testEmail({ recipients, runtimeLabel } = {}) {
    const targetRecipients = recipients !== undefined
      ? parseRecipients(recipients)
      : currentConfig.recipients;
    if (targetRecipients.length === 0) {
      return {
        ok: false,
        sentCount: 0,
        recipientsSent: 0,
        error: 'At least one valid recipient email is required',
        diagnostics: ['At least one valid recipient email is required']
      };
    }

    const { subject, text, html } = formatTestEmail(runtimeLabel, currentFormatOptions());
    if (currentConfig.emailTransport === 'api') {
      return emailApiSender.sendTest({
        to: targetRecipients,
        subject,
        text,
        html,
        deliveryMode: currentConfig.emailApi.deliveryMode
      });
    }

    if (!smtpSender) {
      return {
        ok: false,
        recipientsSent: 0,
        diagnostics: ['SMTP transport is unavailable in this runtime'],
        error: 'SMTP transport is unavailable in this runtime'
      };
    }
    const method = typeof smtpSender.sendWithDiagnostics === 'function'
      ? smtpSender.sendWithDiagnostics
      : smtpSender.send;
    return method({
      to: targetRecipients,
      subject,
      text,
      html,
      deliveryMode: currentConfig.smtp.deliveryMode
    });
  }

  async function testTelegram({ chatIds, runtimeLabel } = {}) {
    const targetChatIds = chatIds !== undefined
      ? parseTelegramChatIds(chatIds)
      : currentConfig.telegram.chatIds;
    if (targetChatIds.length === 0) {
      return {
        ok: false,
        partialFailure: false,
        sentCount: 0,
        failedCount: 0,
        failedChats: [],
        status: 0,
        error: 'At least one valid Telegram chat ID is required',
        diagnostics: ['At least one valid Telegram chat ID is required']
      };
    }
    const { text, html, parseMode, photoUrl } = formatTestTelegramMessage(runtimeLabel, currentFormatOptions());
    return telegramSender.sendTest({
      chatIds: targetChatIds,
      text,
      html,
      parseMode,
      photoUrl,
      disableNotification: currentConfig.telegram.disableNotification
    });
  }

  async function testWebhook({ runtimeLabel } = {}) {
    if (!currentConfig.webhook.url) {
      return {
        ok: false,
        status: 0,
        snippet: '',
        error: 'Webhook URL is not configured'
      };
    }
    const payload = formatTestWebhookPayload(runtimeLabel, currentFormatOptions());
    return webhookSender.sendTest(payload);
  }

  return {
    dispatchBudgetEvents,
    dispatchEvents,
    sendDigest,
    testEmail,
    testTelegram,
    testWebhook,
    updateConfig,
    updateMutedUntil
  };
}

module.exports = {
  createNotificationDispatcher
};
