'use strict';

// Worker-safe notification dispatcher coordinating desktop, email (SMTP or HTTP API),
// Telegram bot, and webhook delivery. Accepts an optional injected createSmtpSender so
// Node runtimes can send SMTP without adding Node built-ins to the Cloudflare Worker closure.

const {
  hasActiveAlertTriggers,
  normalizeNotificationConfig,
  parseRecipients,
  parseTelegramChatIds
} = require('./config');
const { createEmailApiSender } = require('./emailApi');
const {
  buildResetEvent,
  formatResetDesktopNotification,
  formatResetEmail,
  formatResetTelegramMessage,
  formatResetWebhookPayload,
  formatTestEmail,
  formatTestTelegramMessage,
  formatTestWebhookPayload
} = require('./payload');
const { createTelegramSender } = require('./telegram');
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
  appLocale = '',
  assetBaseUrl = '',
  logger = null,
  now = Date.now
} = {}) {
  let currentConfig = normalizeNotificationConfig(config);
  let currentSecrets = normalizeSecrets(secrets);
  let webhookSender = null;
  let lastWebhookSignature = '';
  let emailApiSender = null;
  let telegramSender = null;
  let smtpSender = null;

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

  rebuildSenders();

  function updateConfig(nextConfig, nextSecrets) {
    currentConfig = normalizeNotificationConfig(nextConfig);
    if (nextSecrets !== undefined) {
      currentSecrets = normalizeSecrets(nextSecrets);
    }
    rebuildSenders();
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

  async function runDesktopChannel(event) {
    try {
      const desktopPayload = formatResetDesktopNotification(event, currentFormatOptions());
      const outcome = await onDesktopNotify(desktopPayload, event);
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

  async function runEmailChannel(event) {
    if (currentConfig.recipients.length === 0) {
      return { ok: false, error: 'No notification recipients configured' };
    }
    const { subject, text, html } = formatResetEmail(event, currentFormatOptions());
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

  async function runTelegramChannel(event) {
    if (currentConfig.telegram.chatIds.length === 0) {
      return { ok: false, error: 'No Telegram chat IDs configured' };
    }
    const { text, html, parseMode, photoUrl } = formatResetTelegramMessage(event, currentFormatOptions());
    try {
      const res = await telegramSender.send({
        chatIds: currentConfig.telegram.chatIds,
        text,
        html,
        parseMode,
        photoUrl,
        disableNotification: currentConfig.telegram.disableNotification
      });
      return { ok: Boolean(res?.ok), error: res?.ok ? '' : String(res?.error || 'Telegram delivery failed') };
    } catch (error) {
      return { ok: false, error: error?.message || 'Telegram delivery failed' };
    }
  }

  async function runWebhookChannel(event) {
    if (!currentConfig.webhook.url) {
      return { ok: false, error: 'Webhook URL is not configured' };
    }
    try {
      const payload = formatResetWebhookPayload(event, currentFormatOptions());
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

    const alreadyDeliveredByCycle = options && typeof options === 'object' && options.alreadyDeliveredByCycle
      ? options.alreadyDeliveredByCycle
      : {};
    const mutedSet = new Set(currentConfig.mutedProviders);
    const deliveredSet = new Set();
    const newlyDeliveredChannelsByCycle = {};
    const results = [];

    for (const rawEvent of events) {
      const event = buildResetEvent(rawEvent);
      if (mutedSet.has(event.provider)) continue;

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
        const runner = channel === 'desktop'
          ? runDesktopChannel
          : (channel === 'email'
            ? runEmailChannel
            : (channel === 'telegram' ? runTelegramChannel : runWebhookChannel));
        tasks.push(
          runner(event).then((res) => {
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
    }

    return {
      deliveredCycleKeys: [...deliveredSet],
      newlyDeliveredChannelsByCycle,
      activeChannels,
      results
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
    dispatchEvents,
    testEmail,
    testTelegram,
    testWebhook,
    updateConfig
  };
}

module.exports = {
  createNotificationDispatcher
};
