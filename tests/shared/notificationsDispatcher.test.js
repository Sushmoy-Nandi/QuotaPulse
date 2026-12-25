'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  DEFAULT_NOTIFICATION_CONFIG,
  detectorOptionsFromConfig,
  emptyNotificationDocument,
  hasActiveAlertTriggers,
  isStaleNotificationWrite,
  normalizeNotificationConfig,
  notificationConfigFromEnv,
  notificationDocument,
  parseRecipients,
  parseUsageThresholds,
  redactNotificationConfig,
  validateEmailAddress,
  validateNotificationConfigInput,
  validateWebhookUrl
} = require('../../src/shared/notifications/config');
const { createNotificationDispatcher } = require('../../src/shared/notifications/dispatcher');
const { createEmailApiSender } = require('../../src/shared/notifications/emailApi');
const {
  detectLimitResets,
  emptyResetDetectorState,
  recordChannelDeliveries
} = require('../../src/shared/notifications/resetDetector');
const {
  ALERT_EVENT_TYPES,
  buildResetEvent,
  formatHumanTimestamp,
  formatResetDesktopNotification,
  formatResetEmail,
  formatResetTelegramMessage,
  formatResetWebhookPayload,
  formatTestEmail,
  formatTestTelegramMessage,
  formatTestWebhookPayload,
  sanitizeHeaderValue
} = require('../../src/shared/notifications/payload');

test('config validation, normalization, redaction, optimistic locking, and env parsing', () => {
  assert.equal(validateEmailAddress('alice@example.com'), true);
  assert.equal(validateEmailAddress('root@localhost'), true);
  assert.equal(validateEmailAddress('alice+alerts@sub.example.co.uk'), true);
  assert.equal(validateEmailAddress('alice@example.com\r\nBcc:evil@example.com'), false);
  assert.equal(validateEmailAddress('alice smith@example.com'), false);
  assert.equal(validateEmailAddress('missing-tld@example'), false);

  assert.deepEqual(
    parseRecipients('alice@example.com, ALICE@example.com;\nbob@example.com\ninvalid-email'),
    ['alice@example.com', 'bob@example.com']
  );
  // Array entries containing CR/LF are rejected instead of split into extra addresses
  assert.deepEqual(
    parseRecipients(['alice@example.com', 'bob@example.com\r\nevil@example.com']),
    ['alice@example.com']
  );

  // Cap recipients at 100
  const many = Array.from({ length: 120 }, (_, i) => `user${i}@example.com`);
  assert.equal(parseRecipients(many).length, 100);

  assert.equal(validateWebhookUrl('https://ntfy.sh/my-topic').ok, true);
  assert.equal(validateWebhookUrl('http://127.0.0.1:8080/hook').ok, true);
  assert.equal(validateWebhookUrl('ftp://example.com/hook').ok, false);
  assert.equal(validateWebhookUrl('https://example.com\r\n/hook').ok, false);

  // normalizeNotificationConfig never keeps raw secrets and clamps bounds
  const normalized = normalizeNotificationConfig({
    enabled: true,
    emailEnabled: true,
    emailTransport: 'api',
    mutedProviders: ['Claude', 'claude', 'codex'],
    recipients: 'a@example.com, b@example.com',
    smtp: {
      host: 'smtp.example.com',
      port: 99999,
      protocol: 'tls',
      password: 'should-be-stripped',
      fromAddr: 'alerts@example.com'
    },
    emailApi: {
      provider: 'resend',
      apiKey: 're_secret_stripped',
      fromAddr: 'alerts@example.com'
    },
    webhook: {
      url: 'https://hooks.example.com/reset',
      bearerToken: 'token-stripped',
      timeoutSeconds: 99,
      retries: 99
    }
  });
  assert.equal(normalized.smtp.password, undefined);
  assert.equal(normalized.smtp.port, 65535);
  assert.equal(normalized.emailApi.apiKey, undefined);
  assert.equal(normalized.emailApi.url, DEFAULT_NOTIFICATION_CONFIG.emailApi.url);
  assert.equal(normalized.webhook.bearerToken, undefined);
  assert.equal(normalized.webhook.timeoutSeconds, 15);
  assert.equal(normalized.webhook.retries, 5);
  assert.deepEqual(normalized.mutedProviders, ['claude', 'codex']);

  const redacted = redactNotificationConfig(normalized, {
    notifySmtpPassword: 'secret-smtp',
    notifyWebhookBearerToken: 'secret-wh'
  });
  assert.deepEqual(redacted.secretsConfigured, {
    smtpPassword: true,
    emailApiKey: false,
    telegramBotToken: false,
    webhookBearerToken: true
  });

  // Optimistic locking document helpers
  const emptyDoc = emptyNotificationDocument();
  assert.equal(emptyDoc.version, 1);
  assert.equal(emptyDoc.updatedAt, '');
  assert.equal(isStaleNotificationWrite(emptyDoc, ''), false);

  const doc1 = notificationDocument(normalized, { now: '2026-04-01T10:00:00.000Z' });
  assert.equal(doc1.updatedAt, '2026-04-01T10:00:00.000Z');
  assert.equal(isStaleNotificationWrite(doc1, ''), true);
  assert.equal(isStaleNotificationWrite(doc1, doc1.updatedAt), false);

  // Monotonic bump when same millisecond timestamp arrives
  const doc2 = notificationDocument(normalized, {
    previousUpdatedAt: doc1.updatedAt,
    now: '2026-04-01T10:00:00.000Z'
  });
  assert.equal(doc2.updatedAt, '2026-04-01T10:00:00.001Z');

  // Env var parsing keeps secrets separate from config
  const fromEnv = notificationConfigFromEnv({
    TOKEN_MONITOR_NOTIFY_ENABLED: 'true',
    TOKEN_MONITOR_NOTIFY_ON_RESET: '1',
    TOKEN_MONITOR_NOTIFY_DESKTOP: 'false',
    TOKEN_MONITOR_NOTIFY_EMAIL: 'yes',
    TOKEN_MONITOR_NOTIFY_TELEGRAM: '1',
    TOKEN_MONITOR_NOTIFY_WEBHOOK: 'on',
    TOKEN_MONITOR_NOTIFY_EMAIL_TRANSPORT: 'api',
    TOKEN_MONITOR_NOTIFY_MUTED_PROVIDERS: 'codex,cursor',
    TOKEN_MONITOR_NOTIFY_RECIPIENTS: 'u1@example.com, u2@example.com',
    TOKEN_MONITOR_SMTP_HOST: 'smtp.example.com',
    TOKEN_MONITOR_SMTP_PORT: '465',
    TOKEN_MONITOR_SMTP_PROTOCOL: 'tls',
    TOKEN_MONITOR_SMTP_USERNAME: 'mailer',
    TOKEN_MONITOR_SMTP_PASSWORD: 'smtp-env-password',
    TOKEN_MONITOR_SMTP_FROM_ADDR: 'noreply@example.com',
    TOKEN_MONITOR_SMTP_FROM_NAME: 'TM Alerts',
    TOKEN_MONITOR_SMTP_DELIVERY_MODE: 'individual',
    TOKEN_MONITOR_EMAIL_API_PROVIDER: 'custom',
    TOKEN_MONITOR_EMAIL_API_URL: 'https://mail.example.com/send',
    TOKEN_MONITOR_EMAIL_API_KEY: 'api-env-key',
    TOKEN_MONITOR_EMAIL_API_FROM_ADDR: 'noreply@example.com',
    TOKEN_MONITOR_EMAIL_API_FROM_NAME: 'TM Cloud',
    TOKEN_MONITOR_EMAIL_API_DELIVERY_MODE: 'bcc',
    TOKEN_MONITOR_TELEGRAM_BOT_TOKEN: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw',
    TOKEN_MONITOR_TELEGRAM_CHAT_IDS: '123456789, -1001234567890',
    TOKEN_MONITOR_TELEGRAM_SILENT: 'true',
    TOKEN_MONITOR_WEBHOOK_URL: 'https://hooks.example.com/tm',
    TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN: 'wh-env-token',
    TOKEN_MONITOR_WEBHOOK_TIMEOUT_SECONDS: '10',
    TOKEN_MONITOR_WEBHOOK_RETRIES: '3'
  });
  assert.equal(fromEnv.config.enabled, true);
  assert.equal(fromEnv.config.desktopEnabled, false);
  assert.equal(fromEnv.config.emailEnabled, true);
  assert.equal(fromEnv.config.telegramEnabled, true);
  assert.equal(fromEnv.config.webhookEnabled, true);
  assert.equal(fromEnv.config.emailTransport, 'api');
  assert.deepEqual(fromEnv.config.mutedProviders, ['codex', 'cursor']);
  assert.deepEqual(fromEnv.config.recipients, ['u1@example.com', 'u2@example.com']);
  assert.equal(fromEnv.config.smtp.port, 465);
  assert.equal(fromEnv.config.smtp.deliveryMode, 'individual');
  assert.equal(fromEnv.config.emailApi.provider, 'custom');
  assert.equal(fromEnv.config.emailApi.url, 'https://mail.example.com/send');
  assert.deepEqual(fromEnv.config.telegram.chatIds, ['123456789', '-1001234567890']);
  assert.equal(fromEnv.config.telegram.disableNotification, true);
  assert.equal(fromEnv.config.webhook.timeoutSeconds, 10);
  assert.equal(fromEnv.config.webhook.retries, 3);
  assert.equal(fromEnv.secrets.notifySmtpPassword, 'smtp-env-password');
  assert.equal(fromEnv.secrets.notifyEmailApiKey, 'api-env-key');
  assert.equal(fromEnv.secrets.notifyTelegramBotToken, '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw');
  assert.equal(fromEnv.secrets.notifyWebhookBearerToken, 'wh-env-token');
  assert.doesNotMatch(JSON.stringify(fromEnv.config), /smtp-env-password|api-env-key|wh-env-token|123456789:AAH/);
});

test('payload formatters resolve provider labels and sanitize CR/LF', () => {
  assert.equal(sanitizeHeaderValue('Hello\r\nWorld\nNext\rEnd'), 'Hello World Next End');

  const event = buildResetEvent({
    provider: 'zai',
    accountLabel: 'Team\r\nInjected',
    windowKind: 'session',
    windowLabel: '5-Hour',
    previousUsedPercent: 92,
    currentUsedPercent: 0,
    resetsAt: '2026-04-01T20:00:00.000Z'
  });
  assert.equal(event.providerLabel, 'GLM');
  assert.equal(event.accountLabel, 'Team Injected');

  const desktop = formatResetDesktopNotification(event);
  assert.match(desktop.title, /GLM/);
  assert.match(desktop.body, /92% -> 0% used/);

  const email = formatResetEmail(event);
  assert.doesNotMatch(email.subject, /[\r\n]/);
  assert.match(email.text, /Provider: GLM/);

  const telegram = formatResetTelegramMessage(event);
  assert.match(telegram.text, /GLM \(Team Injected\)/);
  assert.match(telegram.text, /92% -> 0% used/);

  const testEmail = formatTestEmail('Node Hub');
  assert.match(testEmail.subject, /Node Hub/);
  const testTelegram = formatTestTelegramMessage('Worker Hub');
  assert.match(testTelegram.text, /Worker Hub/);
  const testWebhook = formatTestWebhookPayload('Cloudflare Worker');
  assert.equal(testWebhook.event, 'test');
  assert.equal(testWebhook.provider, 'token-monitor');
});

test('emailApi sender supports Resend Bcc mode, individual mode, and never leaks API key', async () => {
  const requests = [];
  const fetchMock = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      async text() { return '{"id":"email_123"}'; }
    };
  };

  const bccSender = createEmailApiSender({
    provider: 'resend',
    fromAddr: 'alerts@example.com',
    fromName: 'Token Monitor',
    deliveryMode: 'bcc'
  }, {
    fetch: fetchMock,
    apiKey: 're_super_secret'
  });

  const bccRes = await bccSender.send({
    to: ['alice@example.com', 'bob@example.com'],
    subject: 'Quota reset\r\nBcc: evil@example.com',
    text: 'Reset complete.'
  });
  assert.equal(bccRes.ok, true);
  assert.equal(bccRes.sentCount, 2);
  assert.equal(bccRes.failedCount, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.resend.com/emails');
  assert.equal(requests[0].init.credentials, 'omit');
  assert.equal(requests[0].init.redirect, 'error');
  assert.equal(requests[0].init.headers.Host, undefined);
  assert.equal(requests[0].init.headers.Authorization, 'Bearer re_super_secret');
  assert.deepEqual(requests[0].body.to, ['alerts@example.com']);
  assert.deepEqual(requests[0].body.bcc, ['alice@example.com', 'bob@example.com']);
  assert.doesNotMatch(requests[0].body.subject, /[\r\n]/);
  assert.doesNotMatch(bccRes.diagnostics.join('\n'), /re_super_secret/);

  // Individual mode posts once per recipient
  requests.length = 0;
  const indRes = await bccSender.send({
    to: ['alice@example.com', 'bob@example.com'],
    subject: 'Quota reset',
    text: 'Reset complete.',
    deliveryMode: 'individual'
  });
  assert.equal(indRes.ok, true);
  assert.equal(indRes.sentCount, 2);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].body.to, ['alice@example.com']);
  assert.equal(requests[0].body.bcc, undefined);
  assert.deepEqual(requests[1].body.to, ['bob@example.com']);

  // Reject CR/LF in recipient list
  const badRes = await bccSender.send({
    to: ['alice@example.com\r\nbad@example.com'],
    subject: 'Hi',
    text: 'Test'
  });
  assert.equal(badRes.ok, false);

  // Partial recipient resilience in individual mode
  const partialApiSender = createEmailApiSender({
    provider: 'resend',
    fromAddr: 'alerts@example.com',
    deliveryMode: 'individual'
  }, {
    apiKey: 're_super_secret',
    fetch: async (_url, init) => {
      const payload = JSON.parse(init.body);
      const fail = payload.to[0] === 'bad@example.com';
      return {
        ok: !fail,
        status: fail ? 422 : 200,
        async text() { return fail ? 'invalid recipient' : '{"id":"ok"}'; }
      };
    }
  });
  const partialApiRes = await partialApiSender.send({
    to: ['alice@example.com', 'bad@example.com', 'carol@example.com'],
    subject: 'Quota reset',
    text: 'Body'
  });
  assert.equal(partialApiRes.ok, true);
  assert.equal(partialApiRes.partialFailure, true);
  assert.equal(partialApiRes.sentCount, 2);
  assert.equal(partialApiRes.failedCount, 1);
  assert.equal(partialApiRes.failedRecipients.length, 1);
  assert.equal(partialApiRes.failedRecipients[0].address, 'bad@example.com');
});

test('dispatcher tracks partial multi-channel delivery, skips prior channels on retry, and supports updateConfig/tests', async () => {
  const desktopCalls = [];
  const smtpCalls = [];
  const webhookCalls = [];
  let smtpShouldSucceed = false;
  let webhookShouldSucceed = false;

  const event = buildResetEvent({
    cycleKey: 'claude:acct-1:session:5-hour@2026-04-01T20:00:00.000Z',
    provider: 'claude',
    windowKind: 'session',
    windowLabel: '5-Hour',
    previousUsedPercent: 90,
    currentUsedPercent: 0,
    resetsAt: '2026-04-01T20:00:00.000Z'
  });

  const dispatcher = createNotificationDispatcher({
    config: {
      enabled: true,
      notifyOnReset: true,
      desktopEnabled: false,
      emailEnabled: true,
      webhookEnabled: true,
      emailTransport: 'smtp',
      recipients: ['alice@example.com'],
      smtp: { host: 'smtp.example.com', port: 587, fromAddr: 'alerts@example.com' },
      webhook: { url: 'https://hooks.example.com/reset', retries: 0 }
    },
    secrets: {
      notifySmtpPassword: 'smtp-password',
      notifyWebhookBearerToken: 'wh-token'
    },
    fetch: async (url, init) => {
      webhookCalls.push({ url, init });
      return {
        ok: webhookShouldSucceed,
        status: webhookShouldSucceed ? 200 : 500,
        async text() { return webhookShouldSucceed ? 'ok' : 'fail'; }
      };
    },
    createSmtpSender: (smtpCfg, opts) => ({
      async send(msg) {
        smtpCalls.push({ smtpCfg, opts, msg });
        return {
          ok: smtpShouldSucceed,
          recipientsSent: smtpShouldSucceed ? msg.to.length : 0,
          diagnostics: ['mock smtp'],
          error: smtpShouldSucceed ? '' : 'SMTP down'
        };
      },
      async sendWithDiagnostics(msg) {
        smtpCalls.push({ smtpCfg, opts, msg, diag: true });
        return {
          ok: true,
          recipientsSent: msg.to.length,
          diagnostics: ['EHLO ok', '250 queued'],
          error: ''
        };
      }
    }),
    onDesktopNotify: async (payload) => {
      desktopCalls.push(payload);
      return { ok: true };
    }
  });

  // Both enabled channels fail -> deliveredCycleKeys and newlyDeliveredChannelsByCycle MUST stay empty
  const allFail = await dispatcher.dispatchEvents([event]);
  assert.deepEqual(allFail.deliveredCycleKeys, []);
  assert.deepEqual(allFail.newlyDeliveredChannelsByCycle, {});
  assert.deepEqual(allFail.activeChannels, ['email', 'webhook']);
  assert.equal(allFail.results.length, 1);
  assert.equal(allFail.results[0].delivered, false);
  assert.equal(allFail.results[0].channels.email.ok, false);
  assert.equal(allFail.results[0].channels.webhook.ok, false);
  assert.equal(desktopCalls.length, 0);

  // One enabled channel succeeds -> webhook recorded in newlyDeliveredChannelsByCycle, NOT fully delivered yet
  webhookShouldSucceed = true;
  const partialSuccess = await dispatcher.dispatchEvents([event]);
  assert.deepEqual(partialSuccess.deliveredCycleKeys, []);
  assert.deepEqual(partialSuccess.newlyDeliveredChannelsByCycle, {
    [event.cycleKey]: { webhook: true }
  });
  assert.equal(partialSuccess.results[0].delivered, false);
  assert.equal(partialSuccess.results[0].channels.email.ok, false);
  assert.equal(partialSuccess.results[0].channels.webhook.ok, true);

  // Retry with alreadyDeliveredByCycle skips webhook (no duplicate webhook call!) and retries only email
  const webhookCountBeforeRetry = webhookCalls.length;
  smtpShouldSucceed = true;
  const retrySuccess = await dispatcher.dispatchEvents([event], {
    alreadyDeliveredByCycle: partialSuccess.newlyDeliveredChannelsByCycle
  });
  assert.equal(webhookCalls.length, webhookCountBeforeRetry);
  assert.equal(retrySuccess.results[0].channels.webhook.skipped, true);
  assert.equal(retrySuccess.results[0].channels.email.ok, true);
  assert.deepEqual(retrySuccess.newlyDeliveredChannelsByCycle, {
    [event.cycleKey]: { email: true }
  });
  assert.deepEqual(retrySuccess.deliveredCycleKeys, [event.cycleKey]);

  // testEmail uses sendWithDiagnostics for SMTP
  const smtpTest = await dispatcher.testEmail({ runtimeLabel: 'Node Hub' });
  assert.equal(smtpTest.ok, true);
  assert.deepEqual(smtpTest.diagnostics, ['EHLO ok', '250 queued']);

  // testWebhook sends test payload
  const whTest = await dispatcher.testWebhook({ runtimeLabel: 'Node Hub' });
  assert.equal(whTest.ok, true);
  assert.equal(whTest.status, 200);

  // updateConfig enables desktop and switches email transport to API
  dispatcher.updateConfig({
    enabled: true,
    notifyOnReset: true,
    desktopEnabled: true,
    emailEnabled: true,
    webhookEnabled: false,
    emailTransport: 'api',
    recipients: ['bob@example.com'],
    emailApi: {
      provider: 'resend',
      fromAddr: 'alerts@example.com'
    }
  }, {
    notifyEmailApiKey: 're_test_key'
  });

  // Re-dispatch with desktop enabled (fetch mock returns 200 for Resend too)
  const afterUpdate = await dispatcher.dispatchEvents([event]);
  assert.deepEqual(afterUpdate.deliveredCycleKeys, [event.cycleKey]);
  assert.equal(desktopCalls.length, 1);
  assert.equal(afterUpdate.results[0].channels.desktop.ok, true);
  assert.equal(afterUpdate.results[0].channels.email.ok, true);
  const apiPosted = webhookCalls.some((call) => call.url === 'https://api.resend.com/emails');
  assert.equal(apiPosted, true);

  // Worker-like dispatcher without createSmtpSender fails gracefully on SMTP testEmail
  const workerDispatcher = createNotificationDispatcher({
    config: {
      enabled: true,
      emailEnabled: true,
      emailTransport: 'smtp',
      recipients: ['alice@example.com']
    },
    fetch: async () => ({ ok: true, status: 200, async text() { return 'ok'; } })
  });
  const noSmtpRes = await workerDispatcher.testEmail();
  assert.equal(noSmtpRes.ok, false);
  assert.match(noSmtpRes.error, /unavailable/i);
});

test('validateNotificationConfigInput reports explicit field errors without silently dropping invalid entries', () => {
  const invalid = validateNotificationConfigInput({
    enabled: true,
    emailEnabled: true,
    webhookEnabled: true,
    emailTransport: 'api',
    recipients: 'good@example.com, not-an-email, bad@nodot',
    smtp: { fromAddr: 'invalid-from' },
    emailApi: { provider: 'custom', url: 'http://169.254.169.254/send', fromAddr: 'bad@from\r\n' },
    webhook: { url: 'https://user:pass@hooks.example.com/notify' }
  });
  assert.equal(invalid.ok, false);
  const fields = invalid.errors.map((e) => e.field);
  assert.ok(fields.includes('webhook.url'));
  assert.ok(fields.includes('emailApi.url'));
  assert.ok(fields.includes('smtp.fromAddr'));
  assert.ok(fields.includes('emailApi.fromAddr'));
  const rcptErr = invalid.errors.find((e) => e.field === 'recipients');
  assert.ok(rcptErr);
  assert.deepEqual(rcptErr.invalid, ['not-an-email', 'bad@nodot']);
  assert.deepEqual(invalid.config.recipients, ['good@example.com']);

  const valid = validateNotificationConfigInput({
    enabled: true,
    emailEnabled: true,
    webhookEnabled: true,
    emailTransport: 'api',
    recipients: ['alice@example.com', 'bob@example.com'],
    emailApi: { provider: 'resend', fromAddr: 'alerts@example.com' },
    webhook: { url: 'https://hooks.example.com/notify' }
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.errors, []);
});

test('dispatcher preserves webhook circuit breaker across unrelated updateConfig calls and integrates with resetDetector', async () => {
  let nowMs = 1_000_000;
  let webhookAttempts = 0;
  const dispatcher = createNotificationDispatcher({
    config: {
      enabled: true,
      notifyOnReset: true,
      desktopEnabled: false,
      emailEnabled: false,
      webhookEnabled: true,
      webhook: { url: 'https://hooks.example.com/fail', retries: 0 }
    },
    secrets: { notifyWebhookBearerToken: 'token-1' },
    now: () => nowMs,
    fetch: async () => {
      webhookAttempts += 1;
      return { ok: false, status: 500, async text() { return 'down'; } };
    }
  });

  const sampleEvent = buildResetEvent({
    cycleKey: 'claude:acct-1:session:5-hour@2026-04-01T20:00:00.000Z',
    provider: 'claude',
    windowKind: 'session',
    windowLabel: '5-Hour',
    resetsAt: '2026-04-01T20:00:00.000Z'
  });

  // Trip circuit breaker with 3 failures
  await dispatcher.dispatchEvents([sampleEvent]);
  await dispatcher.dispatchEvents([sampleEvent]);
  await dispatcher.dispatchEvents([sampleEvent]);
  assert.equal(webhookAttempts, 3);

  // Unrelated config update (e.g. mutedProviders / recipients) must NOT reset the open circuit breaker
  dispatcher.updateConfig({
    enabled: true,
    notifyOnReset: true,
    desktopEnabled: false,
    emailEnabled: false,
    webhookEnabled: true,
    mutedProviders: ['codex'],
    recipients: ['alice@example.com'],
    webhook: { url: 'https://hooks.example.com/fail', retries: 0 }
  });
  const pausedDispatch = await dispatcher.dispatchEvents([sampleEvent]);
  assert.equal(pausedDispatch.results[0].channels.webhook.paused, true);
  assert.equal(webhookAttempts, 3);

  // Changing webhook URL DOES recreate the webhook sender (clearing old breaker)
  dispatcher.updateConfig({
    enabled: true,
    notifyOnReset: true,
    desktopEnabled: false,
    emailEnabled: false,
    webhookEnabled: true,
    webhook: { url: 'https://hooks.example.com/new-endpoint', retries: 0 }
  });
  await dispatcher.dispatchEvents([sampleEvent]);
  assert.equal(webhookAttempts, 4);

  // End-to-end partial multi-channel loop with detectLimitResets + recordChannelDeliveries
  const prev = {
    updatedAt: '2026-04-01T14:55:00.000Z',
    providers: [{
      provider: 'claude',
      status: 'ok',
      accountKey: 'acct-1',
      windows: [{ kind: 'session', label: '5-Hour', usedPercent: 80, resetsAt: '2026-04-01T15:00:00.000Z' }]
    }]
  };
  const next = {
    updatedAt: '2026-04-01T15:01:00.000Z',
    providers: [{
      provider: 'claude',
      status: 'ok',
      accountKey: 'acct-1',
      windows: [{ kind: 'session', label: '5-Hour', usedPercent: 0, resetsAt: '2026-04-01T20:00:00.000Z' }]
    }]
  };
  let desktopSent = 0;
  let whSent = 0;
  let whOk = false;
  const comboDispatcher = createNotificationDispatcher({
    config: {
      enabled: true,
      notifyOnReset: true,
      desktopEnabled: true,
      emailEnabled: false,
      webhookEnabled: true,
      webhook: { url: 'https://hooks.example.com/combo', retries: 0 }
    },
    onDesktopNotify: async () => { desktopSent += 1; return { ok: true }; },
    fetch: async () => {
      whSent += 1;
      return { ok: whOk, status: whOk ? 200 : 500, async text() { return ''; } };
    }
  });

  // Poll 1: desktop succeeds, webhook fails
  const d1 = detectLimitResets(prev, next, emptyResetDetectorState(), { nowMs: Date.parse('2026-04-01T15:01:00.000Z') });
  const r1 = await comboDispatcher.dispatchEvents(d1.events, { alreadyDeliveredByCycle: d1.pendingDeliveredChannels });
  const s1 = recordChannelDeliveries(d1.nextState, r1.newlyDeliveredChannelsByCycle, r1.activeChannels, nowMs);
  assert.equal(desktopSent, 1);
  assert.equal(whSent, 1);
  assert.equal(r1.deliveredCycleKeys.length, 0);

  // Poll 2: webhook recovers -> desktop is NOT duplicated, webhook succeeds, cycle finalized
  whOk = true;
  const d2 = detectLimitResets(next, next, s1, { nowMs: Date.parse('2026-04-01T15:02:00.000Z') });
  const r2 = await comboDispatcher.dispatchEvents(d2.events, { alreadyDeliveredByCycle: d2.pendingDeliveredChannels });
  const s2 = recordChannelDeliveries(d2.nextState, r2.newlyDeliveredChannelsByCycle, r2.activeChannels, nowMs + 60_000);
  assert.equal(desktopSent, 1);
  assert.equal(whSent, 2);
  assert.equal(r2.deliveredCycleKeys.length, 1);
  assert.deepEqual(s2.pendingEvents, {});
  assert.equal(Object.keys(s2.notifiedCycles).length, 1);
});

test('dispatcher routes Telegram reset alerts, supports testTelegram, and validates telegram.chatIds', async () => {
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const requests = [];
  const dispatcher = createNotificationDispatcher({
    config: {
      enabled: true,
      notifyOnReset: true,
      desktopEnabled: false,
      emailEnabled: false,
      telegramEnabled: true,
      webhookEnabled: false,
      telegram: {
        chatIds: ['123456789', '-1001234567890'],
        disableNotification: true
      }
    },
    secrets: {
      notifyTelegramBotToken: botToken
    },
    fetch: async (url, init) => {
      requests.push({ url: String(url), init, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        async text() { return '{"ok":true,"result":{"message_id":9}}'; }
      };
    }
  });

  const event = buildResetEvent({
    cycleKey: 'antigravity:acct-1:session:gemini@2026-04-01T20:00:00.000Z',
    provider: 'antigravity',
    windowKind: 'session',
    windowLabel: 'Gemini 5-hour',
    previousUsedPercent: 95,
    currentUsedPercent: 0,
    resetsAt: '2026-04-01T20:00:00.000Z'
  });

  const res = await dispatcher.dispatchEvents([event]);
  assert.deepEqual(res.activeChannels, ['telegram']);
  assert.deepEqual(res.deliveredCycleKeys, [event.cycleKey]);
  assert.equal(res.results[0].channels.telegram.ok, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, `https://api.telegram.org/bot${botToken}/sendPhoto`);
  assert.equal(requests[0].body.chat_id, '123456789');
  assert.equal(requests[0].body.disable_notification, true);
  assert.equal(requests[0].body.parse_mode, 'HTML');
  assert.match(requests[0].body.photo, /notification-banners\/antigravity-green\.jpg$/);
  assert.match(requests[0].body.caption, /Gemini 5-hour/);

  const testRes = await dispatcher.testTelegram({ chatIds: '@alerts_chan', runtimeLabel: 'Token Monitor' });
  assert.equal(testRes.ok, true);
  assert.equal(testRes.sentCount, 1);
  assert.equal(requests[2].body.chat_id, '@alerts_chan');

  const invalid = validateNotificationConfigInput({
    enabled: true,
    telegramEnabled: true,
    telegram: { chatIds: '123456789, bad-chat, 12' }
  });
  assert.equal(invalid.ok, false);
  const chatErr = invalid.errors.find((entry) => entry.field === 'telegram.chatIds');
  assert.ok(chatErr);
  assert.deepEqual(chatErr.invalid, ['bad-chat', '12']);
});

test('quota alert pack config, env parsing, multi-event formatters, and dispatcher support threshold/pre_reset/burn_rate with notifyOnReset off', async () => {
  assert.deepEqual(parseUsageThresholds('100, 50%, 80, 80'), [50, 80, 100]);
  assert.equal(hasActiveAlertTriggers({ enabled: true, notifyOnReset: false, notifyOnThreshold: true }), true);
  assert.equal(hasActiveAlertTriggers({ enabled: true, notifyOnReset: false, notifyOnThreshold: false }), false);

  const envParsed = notificationConfigFromEnv({
    TOKEN_MONITOR_NOTIFY_ENABLED: '1',
    TOKEN_MONITOR_NOTIFY_ON_RESET: '0',
    TOKEN_MONITOR_NOTIFY_ON_THRESHOLD: '1',
    TOKEN_MONITOR_NOTIFY_THRESHOLDS: '50, 80, 100',
    TOKEN_MONITOR_NOTIFY_ON_PRE_RESET: '1',
    TOKEN_MONITOR_NOTIFY_PRE_RESET_MINUTES: '20',
    TOKEN_MONITOR_NOTIFY_PRE_RESET_MIN_REMAINING: '15',
    TOKEN_MONITOR_NOTIFY_ON_BURN_RATE: '1',
    TOKEN_MONITOR_NOTIFY_BURN_RATE_LEAD_MINUTES: '45'
  });
  assert.equal(envParsed.config.notifyOnReset, false);
  assert.equal(envParsed.config.notifyOnThreshold, true);
  assert.deepEqual(envParsed.config.usageThresholds, [50, 80, 100]);
  assert.equal(envParsed.config.notifyOnPreReset, true);
  assert.equal(envParsed.config.preResetMinutes, 20);
  assert.equal(envParsed.config.preResetMinRemainingPercent, 15);
  assert.equal(envParsed.config.notifyOnBurnRate, true);
  assert.equal(envParsed.config.burnRateLeadMinutes, 45);
  assert.deepEqual(detectorOptionsFromConfig(envParsed.config).usageThresholds, [50, 80, 100]);

  const badThresh = validateNotificationConfigInput({
    enabled: true,
    notifyOnThreshold: true,
    usageThresholds: '80, 150, nope'
  });
  assert.equal(badThresh.ok, false);
  assert.ok(badThresh.errors.some((entry) => entry.field === 'usageThresholds'));

  const thresholdEvent = buildResetEvent({
    event: 'threshold',
    provider: 'codex',
    accountLabel: 'Plus',
    windowKind: 'session',
    windowLabel: 'Session',
    currentUsedPercent: 82,
    thresholdPercent: 80,
    resetsAt: '2026-04-01T20:00:00.000Z'
  });
  assert.match(formatResetDesktopNotification(thresholdEvent).title, /82% used/);
  assert.match(formatResetTelegramMessage(thresholdEvent).text, /reached 80%/);
  assert.equal(formatResetWebhookPayload(thresholdEvent).event, 'threshold');

  const exhaustedEvent = buildResetEvent({
    event: 'threshold',
    provider: 'codex',
    windowKind: 'session',
    windowLabel: 'Session',
    currentUsedPercent: 100,
    thresholdPercent: 100
  });
  assert.match(formatResetDesktopNotification(exhaustedEvent).title, /quota exhausted/i);
  assert.match(formatResetEmail(exhaustedEvent).subject, /quota exhausted/i);

  const preResetEvent = buildResetEvent({
    event: 'pre_reset',
    provider: 'antigravity',
    windowKind: 'session',
    windowLabel: 'Gemini 5-hour',
    currentUsedPercent: 60,
    minutesUntilReset: 15,
    resetsAt: '2026-04-01T20:00:00.000Z'
  });
  assert.match(formatResetDesktopNotification(preResetEvent).title, /resets in 15m/);
  assert.match(formatResetTelegramMessage(preResetEvent).text, /40% left/);
  assert.equal(formatResetWebhookPayload(preResetEvent).minutesUntilReset, 15);

  const burnEvent = buildResetEvent({
    event: 'burn_rate',
    provider: 'claude',
    windowKind: 'session',
    windowLabel: '5-Hour',
    currentUsedPercent: 55,
    projectedMinutesToExhaustion: 32,
    minutesUntilReset: 180,
    burnRatePercentPerHour: 84.5
  });
  assert.match(formatResetDesktopNotification(burnEvent).title, /burning quota fast/i);
  assert.match(formatResetTelegramMessage(burnEvent).text, /~84\.5%\/hr/);
  assert.equal(formatResetWebhookPayload(burnEvent).projectedMinutesToExhaustion, 32);

  // Dispatcher delivers threshold/pre_reset/burn_rate even when notifyOnReset is false
  const sent = [];
  const dispatcher = createNotificationDispatcher({
    config: {
      enabled: true,
      notifyOnReset: false,
      notifyOnThreshold: true,
      notifyOnPreReset: true,
      notifyOnBurnRate: true,
      desktopEnabled: false,
      telegramEnabled: true,
      telegram: { chatIds: ['123456789'] }
    },
    secrets: { notifyTelegramBotToken: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw' },
    fetch: async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, status: 200, async text() { return '{"ok":true}'; } };
    }
  });
  const outcome = await dispatcher.dispatchEvents([thresholdEvent, preResetEvent, burnEvent]);
  assert.equal(outcome.deliveredCycleKeys.length, 3);
  assert.equal(sent.length, 3);
});

test('timeZone config validates IANA zones and formats human-readable timestamps in Telegram, Email, and Desktop alerts', async () => {
  assert.equal(ALERT_EVENT_TYPES.length, 5);
  assert.ok(ALERT_EVENT_TYPES.includes('runaway_burn'));
  assert.equal(formatHumanTimestamp('2026-12-23T21:17:00.000Z', 'Asia/Dhaka'), 'Dec 24, 3:17 AM (GMT+6)');
  assert.equal(formatHumanTimestamp('2026-12-23T21:17:00.000Z', 'UTC'), 'Dec 23, 9:17 PM (UTC)');
  assert.equal(formatHumanTimestamp('2026-12-23T21:17:00.000Z', 'Asia/Kathmandu'), 'Dec 24, 3:02 AM (GMT+5:45)');

  const envTz = notificationConfigFromEnv({
    TOKEN_MONITOR_NOTIFY_TIMEZONE: 'Asia/Dhaka'
  });
  assert.equal(envTz.config.timeZone, 'Asia/Dhaka');

  const badTz = validateNotificationConfigInput({
    enabled: true,
    timeZone: 'Mars/Olympus_Mons'
  });
  assert.equal(badTz.ok, false);
  assert.ok(badTz.errors.some((entry) => entry.field === 'timeZone'));

  const okTz = validateNotificationConfigInput({
    enabled: true,
    timeZone: 'Asia/Dhaka'
  });
  assert.equal(okTz.ok, true);
  assert.equal(okTz.config.timeZone, 'Asia/Dhaka');

  const event = buildResetEvent({
    event: 'burn_rate',
    provider: 'antigravity',
    accountEmail: 'sushmoynandiagy@gmail.com',
    accountLabel: 'Pro',
    windowKind: 'session',
    windowLabel: 'Gemini 5-hour',
    currentUsedPercent: 74.9,
    projectedMinutesToExhaustion: 39,
    minutesUntilReset: 196,
    burnRatePercentPerHour: 38.3,
    resetsAt: '2026-12-23T21:17:00.000Z',
    occurredAt: '2026-12-23T18:00:42.047Z'
  });

  const tg = formatResetTelegramMessage(event, { timeZone: 'Asia/Dhaka' });
  assert.match(tg.text, /Antigravity \(sushmoynandiagy@gmail\.com\)/);
  assert.match(tg.text, /Account: sushmoynandiagy@gmail\.com \(Pro\)/);
  assert.match(tg.text, /Next reset: Dec 24, 3:17 AM \(GMT\+6\)/);
  assert.match(tg.text, /Detected at: Dec 24, 12:00 AM \(GMT\+6\)/);
  assert.doesNotMatch(tg.text, /2026-12-23T21:17:00\.000Z/);

  const email = formatResetEmail(event, { timeZone: 'Asia/Dhaka' });
  assert.match(email.subject, /Antigravity \(sushmoynandiagy@gmail\.com\)/);
  assert.match(email.text, /Account: sushmoynandiagy@gmail\.com \(Pro\)/);
  assert.match(email.text, /Next reset: Dec 24, 3:17 AM \(GMT\+6\)/);

  // Webhook keeps machine-readable ISO resetsAt/timestamp while message uses human time and accountEmail
  const wh = formatResetWebhookPayload(event, { timeZone: 'Asia/Dhaka' });
  assert.equal(wh.accountEmail, 'sushmoynandiagy@gmail.com');
  assert.equal(wh.resetsAt, '2026-12-23T21:17:00.000Z');
  assert.equal(wh.timestamp, '2026-12-23T18:00:42.047Z');

  // Dispatcher forwards config.timeZone to Telegram/Email/Desktop formatters
  const sent = [];
  const dispatcher = createNotificationDispatcher({
    config: {
      enabled: true,
      timeZone: 'Asia/Dhaka',
      notifyOnBurnRate: true,
      desktopEnabled: false,
      telegramEnabled: true,
      telegram: { chatIds: ['123456789'] }
    },
    secrets: { notifyTelegramBotToken: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw' },
    fetch: async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, status: 200, async text() { return '{"ok":true}'; } };
    }
  });
  await dispatcher.dispatchEvents([event]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].caption, /<b>Next reset:<\/b> Dec 24, 3:17 AM \(GMT\+6\)/);
  assert.match(sent[0].photo, /notification-banners\/antigravity-yellow\.jpg$/);
});

test('rich notifications support Bangla/multi-language copy, customizable status colors, HTML escaping, logo toggle, Telegram photo fallback, and HTML email/SMTP MIME', async () => {
  const { createSmtpSender } = require('../../src/shared/notifications/smtp');

  const envRich = notificationConfigFromEnv({
    TOKEN_MONITOR_NOTIFY_LANGUAGE: 'bn',
    TOKEN_MONITOR_NOTIFY_INCLUDE_LOGO: '0',
    TOKEN_MONITOR_NOTIFY_COLOR_RESET: 'blue',
    TOKEN_MONITOR_NOTIFY_COLOR_WARNING: 'orange',
    TOKEN_MONITOR_NOTIFY_COLOR_EXHAUSTED: 'purple'
  });
  assert.equal(envRich.config.language, 'bn');
  assert.equal(envRich.config.includeLogo, false);
  assert.deepEqual(envRich.config.statusColors, {
    reset: 'blue',
    warning: 'orange',
    exhausted: 'purple'
  });

  const badValidation = validateNotificationConfigInput({
    enabled: true,
    language: 'klingon',
    statusColors: { reset: 'neon', warning: 'yellow', exhausted: 'red' }
  });
  assert.equal(badValidation.ok, false);
  assert.ok(badValidation.errors.some((entry) => entry.field === 'language'));
  assert.ok(badValidation.errors.some((entry) => entry.field === 'statusColors.reset'));

  const resetEvent = buildResetEvent({
    event: 'reset',
    provider: 'codex',
    accountEmail: 'dev@example.com',
    accountName: 'Team <Alpha> & Co',
    accountLabel: 'Plus',
    windowKind: 'session',
    windowLabel: 'Session',
    previousUsedPercent: 90,
    currentUsedPercent: 0,
    resetsAt: '2026-12-24T12:00:00.000Z'
  });

  const bnTg = formatResetTelegramMessage(resetEvent, {
    timeZone: 'Asia/Dhaka',
    language: 'bn',
    includeLogo: true,
    statusColors: { reset: 'green', warning: 'yellow', exhausted: 'red' }
  });
  assert.equal(bnTg.language, 'bn');
  assert.equal(bnTg.severity, 'reset');
  assert.equal(bnTg.colorKey, 'green');
  assert.match(bnTg.photoUrl, /notification-banners\/codex-green\.jpg$/);
  assert.match(bnTg.html, /🟢 <b>Codex \(dev@example\.com\) — Session কোটা রিসেট হয়েছে!<\/b>/);
  assert.match(bnTg.html, /Team &lt;Alpha&gt; &amp; Co/);
  assert.match(bnTg.html, /<code>░░░░░░░░░░ 0%<\/code>/);

  const warningEvent = buildResetEvent({
    event: 'threshold',
    provider: 'antigravity',
    accountEmail: 'user@gmail.com',
    windowKind: 'session',
    windowLabel: 'Gemini 5-hour',
    currentUsedPercent: 82,
    thresholdPercent: 80
  });
  const warnTg = formatResetTelegramMessage(warningEvent, {
    language: 'bn',
    statusColors: { reset: 'green', warning: 'yellow', exhausted: 'red' }
  });
  assert.equal(warnTg.severity, 'warning');
  assert.match(warnTg.photoUrl, /notification-banners\/antigravity-yellow\.jpg$/);
  assert.match(warnTg.html, /🟡/);
  assert.match(warnTg.html, /<code>████████░░ 82%<\/code>/);

  const exhaustedEvent = buildResetEvent({
    event: 'threshold',
    provider: 'codex',
    windowKind: 'session',
    windowLabel: 'Session',
    currentUsedPercent: 100,
    thresholdPercent: 100
  });
  const redEmail = formatResetEmail(exhaustedEvent, {
    language: 'bn',
    includeLogo: true,
    statusColors: { reset: 'green', warning: 'yellow', exhausted: 'red' }
  });
  assert.match(redEmail.subject, /🔴/);
  assert.match(redEmail.subject, /কোটা শেষ হয়ে গেছে/);
  assert.match(redEmail.html, /#ef4444/);
  assert.match(redEmail.html, /notification-icons\/codex\.png/);
  assert.match(redEmail.html, /width:100%/);

  const wh = formatResetWebhookPayload(exhaustedEvent, {
    language: 'bn',
    statusColors: { reset: 'green', warning: 'yellow', exhausted: 'red' }
  });
  assert.equal(wh.severity, 'exhausted');
  assert.equal(wh.statusColor, 'red');
  assert.equal(wh.accentColor, '#ef4444');
  assert.equal(wh.accentColorInt, 0xef4444);
  assert.equal(wh.statusEmoji, '🔴');
  assert.equal(wh.language, 'bn');
  assert.match(wh.providerIconUrl, /notification-icons\/codex\.png$/);

  // includeLogo: false skips sendPhoto and posts straight to sendMessage
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const noLogoCalls = [];
  const noLogoDispatcher = createNotificationDispatcher({
    config: {
      enabled: true,
      includeLogo: false,
      language: 'bn',
      desktopEnabled: false,
      telegramEnabled: true,
      telegram: { chatIds: ['123456789'] }
    },
    secrets: { notifyTelegramBotToken: botToken },
    fetch: async (url, init) => {
      noLogoCalls.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: true, status: 200, async text() { return '{"ok":true}'; } };
    }
  });
  await noLogoDispatcher.dispatchEvents([resetEvent]);
  assert.equal(noLogoCalls.length, 1);
  assert.equal(noLogoCalls[0].url, `https://api.telegram.org/bot${botToken}/sendMessage`);
  assert.equal(noLogoCalls[0].body.parse_mode, 'HTML');

  // sendPhoto 400 rejection automatically falls back to sendMessage
  const fallbackCalls = [];
  const fallbackDispatcher = createNotificationDispatcher({
    config: {
      enabled: true,
      includeLogo: true,
      desktopEnabled: false,
      telegramEnabled: true,
      telegram: { chatIds: ['123456789'] }
    },
    secrets: { notifyTelegramBotToken: botToken },
    fetch: async (url, init) => {
      fallbackCalls.push({ url: String(url), body: JSON.parse(init.body) });
      if (String(url).endsWith('/sendPhoto')) {
        return {
          ok: false,
          status: 400,
          async text() { return '{"ok":false,"description":"Bad Request: failed to get HTTP URL content"}'; }
        };
      }
      return { ok: true, status: 200, async text() { return '{"ok":true}'; } };
    }
  });
  const fbRes = await fallbackDispatcher.dispatchEvents([resetEvent]);
  assert.equal(fbRes.deliveredCycleKeys.length, 1);
  assert.equal(fallbackCalls.length, 2);
  assert.ok(fallbackCalls[0].url.endsWith('/sendPhoto'));
  assert.ok(fallbackCalls[1].url.endsWith('/sendMessage'));

  // Resend HTTP email payload includes both text and html
  const emailPayloads = [];
  const emailDispatcher = createNotificationDispatcher({
    config: {
      enabled: true,
      language: 'bn',
      desktopEnabled: false,
      emailEnabled: true,
      emailTransport: 'api',
      recipients: ['dev@example.com'],
      emailApi: { provider: 'resend', fromAddr: 'alerts@example.com' }
    },
    secrets: { notifyEmailApiKey: 're_test_key' },
    fetch: async (_url, init) => {
      emailPayloads.push(JSON.parse(init.body));
      return { ok: true, status: 200, async text() { return '{"id":"email_1"}'; } };
    }
  });
  await emailDispatcher.dispatchEvents([resetEvent]);
  assert.equal(emailPayloads.length, 1);
  assert.equal(typeof emailPayloads[0].html, 'string');
  assert.match(emailPayloads[0].html, /notification-icons\/codex\.png/);
  assert.match(emailPayloads[0].text, /কোটা রিসেট হয়েছে/);

  // SMTP builds RFC 2046 multipart/alternative when html is supplied
  const net = require('node:net');
  const receivedData = [];
  const smtpServer = net.createServer((socket) => {
    let inData = false;
    let buf = '';
    socket.write('220 mock.smtp ESMTP\r\n');
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (!inData) {
        while (buf.includes('\r\n')) {
          const idx = buf.indexOf('\r\n');
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (line.startsWith('EHLO')) socket.write('250-mock.smtp\r\n250 OK\r\n');
          else if (line.startsWith('MAIL FROM') || line.startsWith('RCPT TO')) socket.write('250 OK\r\n');
          else if (line === 'DATA') { inData = true; socket.write('354 End data with <CR><LF>.<CR><LF>\r\n'); break; }
          else if (line === 'QUIT') { socket.write('221 Bye\r\n'); socket.end(); }
        }
      }
      if (inData && buf.includes('\r\n.\r\n')) {
        const endIdx = buf.indexOf('\r\n.\r\n');
        receivedData.push(buf.slice(0, endIdx));
        buf = buf.slice(endIdx + 5);
        inData = false;
        socket.write('250 Queued\r\n');
      }
    });
  });
  await new Promise((resolve) => smtpServer.listen(0, '127.0.0.1', resolve));
  try {
    const port = smtpServer.address().port;
    const smtp = createSmtpSender({
      host: '127.0.0.1',
      port,
      protocol: 'none',
      fromAddr: 'alerts@example.com'
    });
    const smtpRes = await smtp.send({
      to: ['dev@example.com'],
      subject: redEmail.subject,
      text: redEmail.text,
      html: redEmail.html
    });
    assert.equal(smtpRes.ok, true);
    assert.equal(receivedData.length, 1);
    assert.match(receivedData[0], /Content-Type: multipart\/alternative; boundary="----QuotaPulse_/);
    assert.match(receivedData[0], /Content-Type: text\/plain; charset=UTF-8/);
    assert.match(receivedData[0], /Content-Type: text\/html; charset=UTF-8/);
  } finally {
    await new Promise((resolve) => smtpServer.close(resolve));
  }
});
