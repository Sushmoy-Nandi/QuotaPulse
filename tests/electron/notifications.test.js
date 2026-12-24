'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  createElectronNotificationService,
  extractNotificationSecrets
} = require('../../src/electron/notifications/service');
const { validateNotificationConfigInput } = require('../../src/shared/notifications/config');
const { MESSAGES } = require('../../src/electron/renderer/i18n');

const repoRoot = path.join(__dirname, '..', '..');

function tempStatePath(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-electron-notify-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  });
  return path.join(dir, 'notification-state.json');
}

function makeLimitsSnapshot({ resetsAt, usedPercent = 80, provider = 'claude', accountKey = 'acct-1' }) {
  return {
    providers: [
      {
        provider,
        accountKey,
        accountLabel: 'Work',
        status: 'ok',
        windows: [
          {
            kind: 'session',
            label: '5-hour',
            limitId: 'five_hour',
            usedPercent,
            resetsAt
          }
        ]
      }
    ]
  };
}

function makeSettings(overrides = {}) {
  return {
    hubMode: 'local',
    notifySmtpPassword: 'super-secret-smtp-password',
    notifyEmailApiKey: 're_super_secret_api_key',
    notifyTelegramBotToken: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw',
    notifyWebhookBearerToken: 'wh_super_secret_bearer',
    notifications: {
      enabled: true,
      notifyOnReset: true,
      desktopEnabled: true,
      emailEnabled: true,
      telegramEnabled: false,
      webhookEnabled: true,
      emailTransport: 'api',
      mutedProviders: [],
      recipients: ['alice@example.com', 'bob@example.com'],
      smtp: {
        host: 'smtp.example.com',
        port: 587,
        protocol: 'starttls',
        username: 'alerts@example.com',
        fromAddr: 'alerts@example.com',
        fromName: 'Token Monitor',
        deliveryMode: 'bcc'
      },
      emailApi: {
        provider: 'resend',
        url: 'https://api.resend.com/emails',
        fromAddr: 'alerts@example.com',
        fromName: 'Token Monitor',
        deliveryMode: 'bcc'
      },
      telegram: {
        chatIds: ['123456789'],
        disableNotification: false
      },
      webhook: {
        url: 'https://hooks.example.com/reset',
        timeoutSeconds: 5,
        retries: 0
      }
    },
    ...overrides
  };
}

test('local mode detects quota reset, dispatches desktop + email + webhook, persists state, and suppresses duplicates across reload', async (t) => {
  const stateFilePath = tempStatePath(t);
  const desktopCalls = [];
  const fetchCalls = [];
  let currentMs = Date.parse('2026-08-10T10:00:00.000Z');

  const mockFetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => '{"ok":true}'
    };
  };

  const service1 = createElectronNotificationService({
    stateFilePath,
    fetch: mockFetch,
    showDesktopNotification: (payload) => {
      desktopCalls.push(payload);
      return { ok: true };
    },
    now: () => currentMs
  });

  const settings = makeSettings();

  // 1. Cold-start baseline: emits zero resets.
  const cold = await service1.handleLocalLimitsUpdate(
    makeLimitsSnapshot({ resetsAt: '2026-08-10T12:00:00.000Z', usedPercent: 75 }),
    { settings, hubMode: 'local' }
  );
  assert.equal(cold.events.length, 0);
  assert.equal(desktopCalls.length, 0);
  assert.equal(fetchCalls.length, 0);

  // 2. Quota resets (resetsAt advances to next window): emits 1 reset across all enabled channels.
  currentMs = Date.parse('2026-08-10T12:01:00.000Z');
  const reset = await service1.handleLocalLimitsUpdate(
    makeLimitsSnapshot({ resetsAt: '2026-08-10T17:00:00.000Z', usedPercent: 2 }),
    { settings, hubMode: 'local' }
  );
  assert.equal(reset.events.length, 1);
  assert.equal(reset.deliveredCycleKeys.length, 1);
  assert.equal(desktopCalls.length, 1);
  assert.match(desktopCalls[0].title, /Claude \(Work\) quota reset/i);
  assert.equal(fetchCalls.length, 2, 'should dispatch both emailApi and webhook via injected fetch');

  const emailCall = fetchCalls.find((call) => call.url === 'https://api.resend.com/emails');
  const webhookCall = fetchCalls.find((call) => call.url === 'https://hooks.example.com/reset');
  assert.ok(emailCall, 'emailApi request should be sent');
  assert.ok(webhookCall, 'webhook request should be sent');
  assert.equal(emailCall.init.credentials, 'omit');
  assert.equal(webhookCall.init.credentials, 'omit');
  assert.equal(emailCall.init.headers.Authorization, 'Bearer re_super_secret_api_key');
  assert.equal(webhookCall.init.headers.Authorization, 'Bearer wh_super_secret_bearer');
  assert.equal(Object.hasOwn(webhookCall.init.headers, 'Host'), false);

  // Verify persisted state file exists and contains no raw secrets.
  const persistedRaw = fs.readFileSync(stateFilePath, 'utf8');
  assert.doesNotMatch(persistedRaw, /super-secret/);
  assert.doesNotMatch(persistedRaw, /re_super_secret/);
  assert.doesNotMatch(persistedRaw, /wh_super_secret/);

  // 3. Re-creating the service from the same persisted file suppresses duplicates.
  const service2 = createElectronNotificationService({
    stateFilePath,
    fetch: mockFetch,
    showDesktopNotification: (payload) => {
      desktopCalls.push(payload);
      return { ok: true };
    },
    now: () => currentMs + 30_000
  });
  const repeat = await service2.handleLocalLimitsUpdate(
    makeLimitsSnapshot({ resetsAt: '2026-08-10T17:00:00.000Z', usedPercent: 3 }),
    { settings, hubMode: 'local' }
  );
  assert.equal(repeat.events.length, 0);
  assert.equal(desktopCalls.length, 1);
  assert.equal(fetchCalls.length, 2);
});

test('client and host modes skip local email/webhook fan-out', async (t) => {
  const stateFilePath = tempStatePath(t);
  let desktopCount = 0;
  let fetchCount = 0;
  let smtpCount = 0;

  const service = createElectronNotificationService({
    stateFilePath,
    fetch: async () => {
      fetchCount += 1;
      return { ok: true, status: 200, text: async () => '' };
    },
    createSmtpSender: () => ({
      send: async () => {
        smtpCount += 1;
        return { ok: true, recipientsSent: 1, diagnostics: [], error: '' };
      }
    }),
    showDesktopNotification: () => {
      desktopCount += 1;
      return { ok: true };
    }
  });

  const settings = makeSettings();
  for (const hubMode of ['client', 'host']) {
    const first = await service.handleLocalLimitsUpdate(
      makeLimitsSnapshot({ resetsAt: '2026-08-10T12:00:00.000Z', usedPercent: 80 }),
      { settings: { ...settings, hubMode }, hubMode }
    );
    const second = await service.handleLocalLimitsUpdate(
      makeLimitsSnapshot({ resetsAt: '2026-08-10T17:00:00.000Z', usedPercent: 0 }),
      { settings: { ...settings, hubMode }, hubMode }
    );
    assert.equal(first.skipped, true, `${hubMode} should skip baseline dispatch`);
    assert.equal(first.reason, 'hub_managed');
    assert.equal(second.skipped, true, `${hubMode} should skip reset dispatch`);
    assert.equal(second.reason, 'hub_managed');
  }

  assert.equal(desktopCount, 0);
  assert.equal(fetchCount, 0);
  assert.equal(smtpCount, 0);
});

test('showDesktopResetNotification respects desktopEnabled, mutedProviders, and deduplicates repeated SSE limitReset events across reload', (t) => {
  const stateFilePath = tempStatePath(t);
  const shown = [];
  const makeSvc = () => createElectronNotificationService({
    stateFilePath,
    showDesktopNotification: (payload) => {
      shown.push(payload);
      return { ok: true };
    },
    now: () => Date.parse('2026-08-10T12:05:00.000Z')
  });

  const event = {
    cycleKey: 'claude:acct-1:session:five_hour@2026-08-10T17:00:00.000Z',
    provider: 'claude',
    accountLabel: 'Work',
    windowKind: 'session',
    windowLabel: '5-hour',
    previousUsedPercent: 95,
    currentUsedPercent: 0,
    resetsAt: '2026-08-10T17:00:00.000Z',
    occurredAt: '2026-08-10T12:05:00.000Z'
  };

  const svc1 = makeSvc();

  // Disabled desktop toggle suppresses toast.
  const disabledDesktop = svc1.showDesktopResetNotification(event, makeSettings({
    notifications: { ...makeSettings().notifications, desktopEnabled: false }
  }));
  assert.equal(disabledDesktop.skipped, true);
  assert.equal(disabledDesktop.reason, 'disabled');
  assert.equal(shown.length, 0);

  // Muted provider suppresses toast.
  const muted = svc1.showDesktopResetNotification(event, makeSettings({
    notifications: { ...makeSettings().notifications, mutedProviders: ['claude'] }
  }));
  assert.equal(muted.skipped, true);
  assert.equal(muted.reason, 'muted');
  assert.equal(shown.length, 0);

  // First eligible SSE event displays toast.
  const first = svc1.showDesktopResetNotification(event, makeSettings());
  assert.equal(first.ok, true);
  assert.equal(first.skipped, false);
  assert.equal(shown.length, 1);

  // Duplicate event in-memory is suppressed.
  const dupMemory = svc1.showDesktopResetNotification(event, makeSettings());
  assert.equal(dupMemory.skipped, true);
  assert.equal(dupMemory.reason, 'duplicate');
  assert.equal(shown.length, 1);

  // Duplicate event after restart/reload from persisted state file is also suppressed.
  const svc2 = makeSvc();
  const dupReload = svc2.showDesktopResetNotification(event, makeSettings());
  assert.equal(dupReload.skipped, true);
  assert.equal(dupReload.reason, 'duplicate');
  assert.equal(shown.length, 1);
});

test('getRedactedConfig never exposes raw secrets and accurately reports secretsConfigured flags', () => {
  const service = createElectronNotificationService();
  const fullSettings = makeSettings();
  const redacted = service.getRedactedConfig(fullSettings);
  const serialized = JSON.stringify(redacted);

  assert.doesNotMatch(serialized, /super-secret-smtp-password/);
  assert.doesNotMatch(serialized, /re_super_secret_api_key/);
  assert.doesNotMatch(serialized, /123456789:AAH/);
  assert.doesNotMatch(serialized, /wh_super_secret_bearer/);
  assert.deepEqual(redacted.secretsConfigured, {
    smtpPassword: true,
    emailApiKey: true,
    telegramBotToken: true,
    webhookBearerToken: true
  });

  const partial = service.getRedactedConfig({
    notifications: fullSettings.notifications,
    notifySmtpPassword: '',
    notifyEmailApiKey: 'key-only',
    notifyTelegramBotToken: '',
    notifyWebhookBearerToken: ''
  });
  assert.deepEqual(partial.secretsConfigured, {
    smtpPassword: false,
    emailApiKey: true,
    telegramBotToken: false,
    webhookBearerToken: false
  });
  assert.deepEqual(extractNotificationSecrets({}), {
    notifySmtpPassword: '',
    notifyEmailApiKey: '',
    notifyTelegramBotToken: '',
    notifyWebhookBearerToken: ''
  });
});

test('testDesktop, testEmail, and testWebhook helpers return structured results without leaking secrets', async () => {
  const seenFetches = [];
  const service = createElectronNotificationService({
    fetch: async (url, init) => {
      seenFetches.push({ url, init });
      return { ok: true, status: 202, text: async () => 'accepted' };
    },
    showDesktopNotification: ({ title, body }) => ({ ok: Boolean(title && body) })
  });

  const desktopRes = service.testDesktop({ title: 'Token Monitor', body: 'Test body' });
  assert.equal(desktopRes.ok, true);

  const settings = makeSettings();
  const secrets = service.extractSecrets(settings);

  const emailRes = await service.testEmail({
    config: settings.notifications,
    secrets,
    recipients: 'qa@example.com',
    runtimeLabel: 'Token Monitor'
  });
  assert.equal(emailRes.ok, true);
  assert.equal(emailRes.sentCount, 1);

  const telegramRes = await service.testTelegram({
    config: settings.notifications,
    secrets,
    chatIds: '-1001234567890',
    runtimeLabel: 'Token Monitor'
  });
  assert.equal(telegramRes.ok, true);
  assert.equal(telegramRes.sentCount, 1);
  assert.doesNotMatch(JSON.stringify(telegramRes), /123456789:AAH/);

  const webhookRes = await service.testWebhook({
    config: settings.notifications,
    secrets,
    runtimeLabel: 'Token Monitor'
  });
  assert.equal(webhookRes.ok, true);
  assert.equal(webhookRes.status, 202);
  assert.equal(seenFetches.length, 3);
  assert.ok(seenFetches.every((entry) => entry.init.credentials === 'omit'));
});

test('all settings.notifications.* and notifications.* i18n keys exist and are non-empty across all 6 locales', () => {
  const notificationKeys = Object.keys(MESSAGES.en)
    .filter((key) => key.startsWith('settings.notifications.') || key.startsWith('notifications.'))
    .sort();
  assert.ok(notificationKeys.length >= 50, `expected notification i18n keys, found ${notificationKeys.length}`);

  for (const locale of ['en', 'bn', 'zh-TW', 'zh-CN', 'ko', 'ja']) {
    const dict = MESSAGES[locale];
    assert.ok(dict, `locale ${locale} should exist`);
    for (const key of notificationKeys) {
      assert.equal(typeof dict[key], 'string', `${locale} missing ${key}`);
      assert.ok(dict[key].trim().length > 0, `${locale} has empty ${key}`);
    }
  }
});

test('preload exposes notifications namespace and index.html wires the notifications settings section', () => {
  const preload = fs.readFileSync(path.join(repoRoot, 'src', 'electron', 'preload.js'), 'utf8');
  assert.match(preload, /notifications:\s*\{/);
  for (const [method, channel] of [
    ['getConfig', 'notifications:getConfig'],
    ['saveConfig', 'notifications:saveConfig'],
    ['testDesktop', 'notifications:testDesktop'],
    ['testEmail', 'notifications:testEmail'],
    ['testTelegram', 'notifications:testTelegram'],
    ['testWebhook', 'notifications:testWebhook']
  ]) {
    assert.match(
      preload,
      new RegExp(`${method}:\\s*\\([^)]*\\)\\s*=>\\s*ipcRenderer\\.invoke\\('${channel}'`),
      `preload should wire notifications.${method} -> ${channel}`
    );
  }

  const html = fs.readFileSync(path.join(repoRoot, 'src', 'electron', 'renderer', 'index.html'), 'utf8');
  assert.match(html, /data-settings-section="notifications"/);
  const expectedIds = [
    'notificationsSettingsDetails',
    'notificationsSettingsSummary',
    'notificationsHubBanner',
    'notificationsReloadButton',
    'notificationsEnabledInput',
    'notificationsTimeZoneInput',
    'notificationsNotifyOnResetInput',
    'notificationsNotifyOnThresholdInput',
    'notificationsThresholdFields',
    'notificationsUsageThresholdsInput',
    'notificationsNotifyOnPreResetInput',
    'notificationsPreResetFields',
    'notificationsPreResetMinutesInput',
    'notificationsPreResetMinRemainingInput',
    'notificationsNotifyOnBurnRateInput',
    'notificationsBurnRateFields',
    'notificationsBurnRateLeadMinutesInput',
    'notificationsDesktopEnabledInput',
    'notificationsTestDesktopButton',
    'notificationsEmailEnabledInput',
    'notificationsEmailTransportInput',
    'notificationsEmailDeliveryModeInput',
    'notificationsRecipientsInput',
    'notificationsSmtpHostInput',
    'notificationsSmtpPortInput',
    'notificationsSmtpProtocolInput',
    'notificationsSmtpPlaintextWarning',
    'notificationsSmtpUsernameInput',
    'notificationsSmtpPasswordInput',
    'notificationsSmtpPasswordClearButton',
    'notificationsSmtpFromAddrInput',
    'notificationsSmtpFromNameInput',
    'notificationsEmailApiProviderInput',
    'notificationsEmailApiUrlInput',
    'notificationsEmailApiKeyInput',
    'notificationsEmailApiKeyClearButton',
    'notificationsEmailApiFromAddrInput',
    'notificationsEmailApiFromNameInput',
    'notificationsTestEmailButton',
    'notificationsEmailDiagnostics',
    'notificationsTelegramEnabledInput',
    'notificationsTelegramFields',
    'notificationsTelegramBotTokenInput',
    'notificationsTelegramBotTokenBadge',
    'notificationsTelegramBotTokenClearButton',
    'notificationsTelegramChatIdsInput',
    'notificationsTelegramSilentInput',
    'notificationsTestTelegramButton',
    'notificationsTelegramDiagnostics',
    'notificationsWebhookEnabledInput',
    'notificationsWebhookUrlInput',
    'notificationsWebhookBearerTokenInput',
    'notificationsWebhookBearerTokenClearButton',
    'notificationsWebhookTimeoutInput',
    'notificationsWebhookRetriesInput',
    'notificationsTestWebhookButton',
    'notificationsWebhookDiagnostics',
    'notificationsMutedProvidersList',
    'notificationsSaveButton',
    'notificationsSaveStatus'
  ];
  for (const id of expectedIds) {
    assert.match(html, new RegExp(`id="${id}"`), `index.html should include #${id}`);
  }
});

test('main.js wires embedded hub seam, SSE limitReset, electronLimitsFetch, and redacted renderer settings', () => {
  const main = fs.readFileSync(path.join(repoRoot, 'src', 'electron', 'main.js'), 'utf8');
  assert.match(main, /notificationConfig:\s*normalizeNotificationConfig\(settings\.notifications\)/);
  assert.match(main, /notificationSecrets:\s*svc\.extractSecrets\(settings\)/);
  assert.match(main, /fetchImpl:\s*electronLimitsFetch\(\)/);
  assert.match(main, /onLimitReset:\s*\(event\)\s*=>/);
  assert.match(main, /parsed\.event === 'limitReset' && parsed\.data\?\.event/);
  assert.match(main, /ipcMain\.handle\('notifications:getConfig'/);
  assert.match(main, /ipcMain\.handle\('notifications:saveConfig'/);
  assert.match(main, /ipcMain\.handle\('notifications:testDesktop'/);
  assert.match(main, /ipcMain\.handle\('notifications:testEmail'/);
  assert.match(main, /ipcMain\.handle\('notifications:testTelegram'/);
  assert.match(main, /ipcMain\.handle\('notifications:testWebhook'/);
  // Raw notification secrets must never be added to credentialSettingsForRenderer expose allowlist.
  const exposeMatch = main.match(/credentialSettingsForRenderer\(settings,\s*\{\s*expose:\s*\[([^\]]+)\]/);
  assert.ok(exposeMatch, 'credentialSettingsForRenderer expose allowlist should exist');
  assert.doesNotMatch(exposeMatch[1], /notifySmtpPassword|notifyEmailApiKey|notifyTelegramBotToken|notifyWebhookBearerToken/);
});

test('partial multi-channel delivery retries only failed email without re-showing desktop toast, including across reload', async (t) => {
  const stateFilePath = tempStatePath(t);
  const desktopCalls = [];
  let emailAttempts = 0;
  let emailShouldFail = true;
  let currentMs = Date.parse('2026-08-10T10:00:00.000Z');

  const mockFetch = async (url) => {
    if (url === 'https://api.resend.com/emails') {
      emailAttempts += 1;
      if (emailShouldFail) {
        return { ok: false, status: 503, text: async () => 'temporary outage' };
      }
      return { ok: true, status: 200, text: async () => '{"id":"msg_1"}' };
    }
    return { ok: true, status: 200, text: async () => 'ok' };
  };

  const makeSvc = () => createElectronNotificationService({
    stateFilePath,
    fetch: mockFetch,
    showDesktopNotification: (payload) => {
      desktopCalls.push(payload);
      return { ok: true };
    },
    now: () => currentMs
  });

  const settings = makeSettings({
    notifications: {
      ...makeSettings().notifications,
      desktopEnabled: true,
      emailEnabled: true,
      webhookEnabled: false
    }
  });

  const svc1 = makeSvc();
  // Baseline poll
  await svc1.handleLocalLimitsUpdate(
    makeLimitsSnapshot({ resetsAt: '2026-08-10T12:00:00.000Z', usedPercent: 80 }),
    { settings, hubMode: 'local' }
  );

  // Poll 1: reset occurs; desktop succeeds, email fails transiently.
  currentMs = Date.parse('2026-08-10T12:01:00.000Z');
  const first = await svc1.handleLocalLimitsUpdate(
    makeLimitsSnapshot({ resetsAt: '2026-08-10T17:00:00.000Z', usedPercent: 0 }),
    { settings, hubMode: 'local' }
  );
  assert.equal(first.events.length, 1);
  assert.equal(first.deliveredCycleKeys.length, 0, 'cycle must remain pending until all active channels succeed');
  assert.equal(desktopCalls.length, 1);
  assert.equal(emailAttempts, 1);

  // Reload service from disk and recover email transport.
  emailShouldFail = false;
  currentMs = Date.parse('2026-08-10T12:02:00.000Z');
  const svc2 = makeSvc();
  const retry = await svc2.handleLocalLimitsUpdate(
    makeLimitsSnapshot({ resetsAt: '2026-08-10T17:00:00.000Z', usedPercent: 1 }),
    { settings, hubMode: 'local' }
  );
  assert.equal(retry.events.length, 1);
  assert.equal(retry.deliveredCycleKeys.length, 1, 'cycle should complete once retried email succeeds');
  assert.equal(desktopCalls.length, 1, 'desktop toast must NOT be re-shown on retry');
  assert.equal(emailAttempts, 2, 'only the failed email channel should be retried');

  // Poll 3: fully notified cycle is suppressed.
  currentMs = Date.parse('2026-08-10T12:03:00.000Z');
  const after = await svc2.handleLocalLimitsUpdate(
    makeLimitsSnapshot({ resetsAt: '2026-08-10T17:00:00.000Z', usedPercent: 2 }),
    { settings, hubMode: 'local' }
  );
  assert.equal(after.events.length, 0);
  assert.equal(desktopCalls.length, 1);
  assert.equal(emailAttempts, 2);
});

test('showDesktopResetNotification with fromHub: true ignores stale enabled/muted flags and gates only on local desktopEnabled + dedup', (t) => {
  const stateFilePath = tempStatePath(t);
  const shown = [];
  const svc = createElectronNotificationService({
    stateFilePath,
    showDesktopNotification: (payload) => {
      shown.push(payload);
      return { ok: true };
    },
    now: () => Date.parse('2026-08-10T12:05:00.000Z')
  });

  const event = {
    cycleKey: 'claude:acct-1:session:five_hour@2026-08-10T17:00:00.000Z',
    provider: 'claude',
    accountLabel: 'Work',
    windowKind: 'session',
    windowLabel: '5-hour',
    previousUsedPercent: 90,
    currentUsedPercent: 0,
    resetsAt: '2026-08-10T17:00:00.000Z',
    occurredAt: '2026-08-10T12:05:00.000Z'
  };

  // Stale local settings have enabled: false, notifyOnReset: false, and claude muted,
  // but local desktopEnabled is true -> Hub-approved SSE limitReset must still toast!
  const staleLocalSettings = makeSettings({
    hubMode: 'client',
    notifications: {
      ...makeSettings().notifications,
      enabled: false,
      notifyOnReset: false,
      mutedProviders: ['claude'],
      desktopEnabled: true
    }
  });

  const shownRes = svc.showDesktopResetNotification(event, staleLocalSettings, { fromHub: true });
  assert.equal(shownRes.ok, true);
  assert.equal(shownRes.skipped, false);
  assert.equal(shown.length, 1);

  // Repeating the same cycleKey with fromHub: true is still deduplicated.
  const dupRes = svc.showDesktopResetNotification(event, staleLocalSettings, { fromHub: true });
  assert.equal(dupRes.skipped, true);
  assert.equal(dupRes.reason, 'duplicate');
  assert.equal(shown.length, 1);

  // When local desktopEnabled is false, fromHub: true respects local opt-out.
  const event2 = { ...event, cycleKey: 'claude:acct-1:session:five_hour@2026-08-10T22:00:00.000Z' };
  const optedOut = svc.showDesktopResetNotification(event2, makeSettings({
    hubMode: 'client',
    notifications: {
      ...makeSettings().notifications,
      enabled: true,
      desktopEnabled: false
    }
  }), { fromHub: true });
  assert.equal(optedOut.skipped, true);
  assert.equal(optedOut.reason, 'disabled');
  assert.equal(shown.length, 1);
});

test('validation rejects invalid webhook URL, sender email, and recipients before saving', () => {
  const invalid = validateNotificationConfigInput({
    enabled: true,
    emailEnabled: true,
    webhookEnabled: true,
    recipients: 'good@example.com, not-an-email',
    smtp: { fromAddr: 'bad-sender' },
    webhook: { url: 'ftp://example.com/hook' }
  });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((err) => err.field === 'webhook.url'));
  assert.ok(invalid.errors.some((err) => err.field === 'smtp.fromAddr'));
  assert.ok(invalid.errors.some((err) => err.field === 'recipients'));

  const main = fs.readFileSync(path.join(repoRoot, 'src', 'electron', 'main.js'), 'utf8');
  assert.match(main, /const validation = validateNotificationConfigInput\(payload\?\.config\);/);
  assert.match(main, /error:\s*'invalid_config'/);
  assert.match(main, /validationErrors:\s*validation\.errors/);
});

test('main.js handles SSE notifications cache, fromHub toasts, localDesktopOnly preservation, and host bind-failure fallback', () => {
  const main = fs.readFileSync(path.join(repoRoot, 'src', 'electron', 'main.js'), 'utf8');
  // SSE live notifications cache update & fromHub desktop toasts
  assert.match(main, /if \(parsed\.event === 'notifications' && parsed\.data\?\.config\)/);
  assert.match(main, /showDesktopResetNotification\(\s*parsed\.data\.event,\s*settings,\s*\{[\s\S]*?fromHub:\s*true/);
  assert.match(main, /svc\.showDesktopResetNotification\(event,\s*settings,\s*\{[\s\S]*?fromHub:\s*true/);
  // localDesktopOnly preserves cached Hub secretsConfigured & updatedAt
  assert.match(main, /if \(payload\?\.localDesktopOnly === true\)/);
  assert.match(main, /secretsConfigured:\s*extractSecretsConfiguredFlags\(cached\.secretsConfigured\)/);
  // client PUT preserves Hub's desktopEnabled instead of overwriting it with client's local checkbox
  assert.match(main, /const hubPayloadConfig = \{\s*\.\.\.nextConfig,\s*desktopEnabled:\s*cached\?\.config\?\.desktopEnabled !== undefined/);
  // host bind-failure fallback keeps local collector eligible and reports hubUnavailable cleanly
  assert.match(main, /const localNotifyEligible = mode === 'local' && !embeddedHub && settings\?\.hubMode !== 'client';/);
  assert.match(main, /hubUnavailable:\s*true,\s*mode:\s*'host'/);
});

test('renderer wires plaintext SMTP warning, host-safe stale_write, sequenced loads, offline desktopEnabled save, and test-button double-click guard', () => {
  const app = fs.readFileSync(path.join(repoRoot, 'src', 'electron', 'renderer', 'app.js'), 'utf8');
  assert.match(app, /notificationsSmtpPlaintextWarning\?\.classList\.toggle\('hidden',\s*!smtpPlaintext\)/);
  assert.match(app, /let notificationConfigLoadSeq = 0;/);
  assert.match(app, /if \(seq !== notificationConfigLoadSeq\) return null;/);
  assert.match(app, /localDesktopOnly:\s*true/);
  assert.match(app, /settings\.notifications\.staleWriteHost/);
  assert.match(app, /res\?\.code === 'invalid_config'/);
  // Email, Telegram & webhook test buttons disable BEFORE awaiting saveNotificationSettings
  const emailBtnHandler = app.slice(
    app.indexOf("els.notificationsTestEmailButton?.addEventListener('click'"),
    app.indexOf("els.notificationsTestTelegramButton?.addEventListener('click'")
  );
  assert.ok(
    emailBtnHandler.indexOf('btn.disabled = true;') < emailBtnHandler.indexOf('await saveNotificationSettings'),
    'notificationsTestEmailButton should disable before awaiting saveNotificationSettings'
  );
  const telegramBtnHandler = app.slice(
    app.indexOf("els.notificationsTestTelegramButton?.addEventListener('click'"),
    app.indexOf("els.notificationsTestWebhookButton?.addEventListener('click'")
  );
  assert.ok(
    telegramBtnHandler.indexOf('btn.disabled = true;') < telegramBtnHandler.indexOf('await saveNotificationSettings'),
    'notificationsTestTelegramButton should disable before awaiting saveNotificationSettings'
  );
  const webhookBtnHandler = app.slice(
    app.indexOf("els.notificationsTestWebhookButton?.addEventListener('click'"),
    app.indexOf('renderNotificationMutedProviders([]);')
  );
  assert.ok(
    webhookBtnHandler.indexOf('btn.disabled = true;') < webhookBtnHandler.indexOf('await saveNotificationSettings'),
    'notificationsTestWebhookButton should disable before awaiting saveNotificationSettings'
  );

  // Verify newly added warning, conflict, and feature keys across all 6 locales
  for (const key of [
    'settings.notifications.smtpPlaintextWarning',
    'settings.notifications.staleWriteHost',
    'settings.notifications.hostUnavailable',
    'settings.notifications.reloadHost',
    'settings.notifications.timeZone',
    'settings.notifications.timeZoneAuto',
    'settings.notifications.timeZoneHint',
    'settings.notifications.triggersTitle',
    'settings.notifications.notifyOnThreshold',
    'settings.notifications.notifyOnPreReset',
    'settings.notifications.notifyOnBurnRate',
    'settings.notifications.quietHoursTitle',
    'settings.notifications.budgetTitle',
    'settings.notifications.digestTitle',
    'settings.notifications.telegramCommandsEnabled',
    'settings.notifications.historyTitle',
    'settings.notifications.webhookRichHint',
    'settings.sync.openWebDashboard',
    'limits.bestAvailable',
    'settings.export.csvButton',
    'settings.export.cardButton'
  ]) {
    for (const locale of ['en', 'bn', 'zh-TW', 'zh-CN', 'ko', 'ja']) {
      assert.equal(typeof MESSAGES[locale][key], 'string', `${locale} missing ${key}`);
      assert.ok(MESSAGES[locale][key].trim().length > 0, `${locale} empty ${key}`);
    }
  }
});

test('local Electron service dispatches threshold and burn-rate alerts when notifyOnReset is off', async (t) => {
  const stateFilePath = tempStatePath(t);
  const desktopCalls = [];
  const telegramCalls = [];
  let currentMs = Date.parse('2026-08-10T10:00:00.000Z');

  const service = createElectronNotificationService({
    stateFilePath,
    fetch: async (url, init) => {
      telegramCalls.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
    showDesktopNotification: (payload) => {
      desktopCalls.push(payload);
      return { ok: true };
    },
    now: () => currentMs
  });

  const settings = makeSettings({
    notifications: {
      ...makeSettings().notifications,
      notifyOnReset: false,
      notifyOnThreshold: true,
      usageThresholds: [80, 100],
      notifyOnBurnRate: true,
      burnRateLeadMinutes: 60,
      desktopEnabled: true,
      emailEnabled: false,
      telegramEnabled: true,
      webhookEnabled: false,
      telegram: { chatIds: ['123456789'] }
    }
  });

  // Baseline at 10:00 (50% used, resets at 15:00)
  await service.handleLocalLimitsUpdate(
    makeLimitsSnapshot({ resetsAt: '2026-08-10T15:00:00.000Z', usedPercent: 50 }),
    { settings, hubMode: 'local' }
  );

  // At 10:10 (85% used -> crosses 80% threshold AND 210%/hr burn rate -> ~4m to exhaustion!)
  currentMs = Date.parse('2026-08-10T10:10:00.000Z');
  const res = await service.handleLocalLimitsUpdate(
    makeLimitsSnapshot({ resetsAt: '2026-08-10T15:00:00.000Z', usedPercent: 85 }),
    { settings, hubMode: 'local' }
  );

  assert.equal(res.events.length, 2);
  assert.equal(res.deliveredCycleKeys.length, 2);
  assert.equal(desktopCalls.length, 2);
  assert.equal(telegramCalls.length, 2);
  assert.ok(desktopCalls.some((entry) => /85% used/i.test(entry.title)));
  assert.ok(desktopCalls.some((entry) => /burning quota fast/i.test(entry.title)));
});

test('Electron desktop notifications apply Bangla language, custom status colors, and provider icon path', () => {
  const shown = [];
  const svc = createElectronNotificationService({
    showDesktopNotification: (payload) => {
      shown.push(payload);
      return { ok: true };
    }
  });

  const event = {
    event: 'threshold',
    cycleKey: 'threshold:codex:acct-1:session:100@2026-12-24T12:00:00.000Z',
    provider: 'codex',
    accountEmail: 'sushmoy@example.com',
    windowKind: 'session',
    windowLabel: 'Session',
    currentUsedPercent: 100,
    thresholdPercent: 100,
    resetsAt: '2026-12-24T12:00:00.000Z'
  };

  const res = svc.showDesktopResetNotification(event, makeSettings({
    notifications: {
      enabled: true,
      desktopEnabled: true,
      notifyOnThreshold: true,
      language: 'bn',
      includeLogo: true,
      statusColors: { reset: 'blue', warning: 'orange', exhausted: 'red' }
    }
  }));

  assert.equal(res.ok, true);
  assert.equal(shown.length, 1);
  assert.match(shown[0].title, /🔴/);
  assert.match(shown[0].title, /কোটা শেষ হয়ে গেছে/);
  assert.equal(shown[0].provider, 'codex');
  assert.equal(shown[0].localIconRelPath, 'assets/notification-icons/codex.png');
  assert.equal(shown[0].includeLogo, true);

  const testRes = svc.testDesktop({
    config: {
      language: 'bn',
      includeLogo: false,
      statusColors: { reset: 'blue', warning: 'yellow', exhausted: 'red' }
    }
  });
  assert.equal(testRes.ok, true);
  assert.equal(shown.length, 2);
  assert.match(shown[1].title, /🔵/);
  assert.match(shown[1].title, /টেস্ট নোটিফিকেশন/);
  assert.equal(shown[1].includeLogo, false);
});

test('local alert history persists across reload and caps ring buffer at 50 entries without secrets', async (t) => {
  const stateFilePath = tempStatePath(t);
  let currentMs = Date.parse('2026-12-24T10:00:00.000Z');
  const settings = makeSettings({
    notifications: {
      ...makeSettings().notifications,
      enabled: true,
      notifyOnReset: true,
      desktopEnabled: true,
      emailEnabled: false,
      telegramEnabled: false,
      webhookEnabled: false
    }
  });

  const svc1 = createElectronNotificationService({
    stateFilePath,
    showDesktopNotification: () => ({ ok: true }),
    now: () => currentMs
  });

  // Seed baseline
  await svc1.handleLocalLimitsUpdate(
    makeLimitsSnapshot({ resetsAt: '2026-12-24T11:00:00.000Z', usedPercent: 90 }),
    { settings, hubMode: 'local' }
  );

  // Trigger 55 sequential resets to overflow the 50-entry ring buffer
  for (let i = 1; i <= 55; i += 1) {
    currentMs += 60_000;
    const nextResetIso = new Date(Date.parse('2026-12-24T11:00:00.000Z') + i * 3_600_000).toISOString();
    await svc1.handleLocalLimitsUpdate(
      makeLimitsSnapshot({ resetsAt: nextResetIso, usedPercent: 0 }),
      { settings, hubMode: 'local' }
    );
    // Bump usage back up before next reset
    currentMs += 30_000;
    await svc1.handleLocalLimitsUpdate(
      makeLimitsSnapshot({ resetsAt: nextResetIso, usedPercent: 85 }),
      { settings, hubMode: 'local' }
    );
  }

  const history1 = svc1.getHistory();
  assert.equal(history1.length, 50, 'history ring buffer should cap at 50 entries');
  assert.equal(history1[0].event, 'reset');
  assert.equal(history1[0].provider, 'claude');
  assert.equal(history1[0].channels.desktop.ok, true);

  // Reload from persisted notification-state.json
  const svc2 = createElectronNotificationService({
    stateFilePath,
    showDesktopNotification: () => ({ ok: true }),
    now: () => currentMs + 1000
  });
  const history2 = svc2.getHistory();
  assert.equal(history2.length, 50);
  assert.equal(history2[0].id, history1[0].id);

  const persistedRaw = fs.readFileSync(stateFilePath, 'utf8');
  assert.doesNotMatch(persistedRaw, /super-secret/);
});

test('Quiet Hours silent mode propagates silent: true to showDesktopNotification', async (t) => {
  const stateFilePath = tempStatePath(t);
  const desktopCalls = [];
  // 03:30 UTC falls inside 01:00-07:00 UTC quiet hours
  let currentMs = Date.parse('2026-12-24T03:00:00.000Z');

  const svc = createElectronNotificationService({
    stateFilePath,
    showDesktopNotification: (payload) => {
      desktopCalls.push(payload);
      return { ok: true };
    },
    now: () => currentMs
  });

  const settings = makeSettings({
    notifications: {
      ...makeSettings().notifications,
      enabled: true,
      timeZone: 'UTC',
      notifyOnReset: true,
      desktopEnabled: true,
      emailEnabled: false,
      telegramEnabled: false,
      webhookEnabled: false,
      quietHours: {
        enabled: true,
        start: '01:00',
        end: '07:00',
        mode: 'silent'
      }
    }
  });

  await svc.handleLocalLimitsUpdate(
    makeLimitsSnapshot({ resetsAt: '2026-12-24T03:20:00.000Z', usedPercent: 90 }),
    { settings, hubMode: 'local' }
  );

  currentMs = Date.parse('2026-12-24T03:30:00.000Z');
  const res = await svc.handleLocalLimitsUpdate(
    makeLimitsSnapshot({ resetsAt: '2026-12-24T08:20:00.000Z', usedPercent: 0 }),
    { settings, hubMode: 'local' }
  );

  assert.equal(res.events.length, 1);
  assert.equal(desktopCalls.length, 1);
  assert.equal(desktopCalls[0].silent, true, 'silent quiet hours should forward silent: true');
});

test('local handleLocalStatsUpdate triggers budget alerts, persists budgetState, and dispatches scheduled/manual digests', async (t) => {
  const stateFilePath = tempStatePath(t);
  const desktopCalls = [];
  const fetchCalls = [];
  let currentMs = Date.parse('2026-12-24T23:10:00.000Z');

  const mockFetch = async (url, init) => {
    fetchCalls.push({ url: String(url), body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => '{"ok":true}' };
  };

  const makeSvc = () => createElectronNotificationService({
    stateFilePath,
    fetch: mockFetch,
    showDesktopNotification: (payload) => {
      desktopCalls.push(payload);
      return { ok: true };
    },
    now: () => currentMs
  });

  const settings = makeSettings({
    notifications: {
      ...makeSettings().notifications,
      enabled: true,
      timeZone: 'UTC',
      desktopEnabled: true,
      emailEnabled: false,
      telegramEnabled: false,
      webhookEnabled: true,
      budget: {
        enabled: true,
        dailyUsd: 10,
        monthlyUsd: 100,
        warningPercent: 80
      },
      digest: {
        enabled: true,
        frequency: 'daily',
        hour: 23,
        dayOfWeek: 5
      }
    }
  });

  const stats = {
    periods: {
      today: { totalTokens: 500_000, costUsd: 8.5, clients: { claude: 500_000 }, clientCosts: { claude: 8.5 } },
      month: { totalTokens: 2_000_000, costUsd: 40, clients: { claude: 2_000_000 }, clientCosts: { claude: 40 } }
    },
    limits: makeLimitsSnapshot({ resetsAt: '2026-12-25T04:00:00.000Z', usedPercent: 45 })
  };

  const svc1 = makeSvc();
  const first = await svc1.handleLocalStatsUpdate(stats, { settings, hubMode: 'local' });
  assert.equal(first.budgetEvents.length, 1);
  assert.equal(first.budgetEvents[0].period, 'daily');
  assert.equal(first.budgetEvents[0].severity, 'warning');
  assert.equal(first.digestSent, true);
  assert.equal(desktopCalls.length, 1);
  assert.equal(fetchCalls.length, 2, 'should dispatch budget webhook + scheduled digest webhook');
  assert.equal(svc1.getHistory().length, 2, 'both budget and digest alerts should appear in history');

  // Reload from disk: same day budget warning and same day digest must NOT re-trigger
  currentMs += 60_000;
  const svc2 = makeSvc();
  const second = await svc2.handleLocalStatsUpdate(stats, { settings, hubMode: 'local' });
  assert.equal(second.budgetEvents.length, 0);
  assert.equal(second.digestSent, false);
  assert.equal(desktopCalls.length, 1);
  assert.equal(fetchCalls.length, 2);

  // Manual sendDigestNow works on demand
  const manual = await svc2.sendDigestNow({
    stats,
    limits: stats.limits,
    config: settings.notifications,
    secrets: svc2.extractSecrets(settings),
    appLocale: 'en'
  });
  assert.equal(manual.ok, true);
  assert.equal(fetchCalls.length, 3);
  assert.equal(svc2.getHistory().length, 3);
});

test('preload, main.js, index.html, and app.js wire all 7 new features cleanly', () => {
  const preload = fs.readFileSync(path.join(repoRoot, 'src', 'electron', 'preload.js'), 'utf8');
  for (const [pattern, desc] of [
    [/getHistory:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('notifications:getHistory'\)/, 'notifications.getHistory'],
    [/sendDigestNow:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('notifications:sendDigestNow'\)/, 'notifications.sendDigestNow'],
    [/setupTelegramWebhook:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('notifications:setupTelegramWebhook'\)/, 'notifications.setupTelegramWebhook'],
    [/exportUsageCsv:\s*\(csvText,\s*defaultFilename\)\s*=>\s*ipcRenderer\.invoke\('usage:exportCsv'/, 'exportUsageCsv'],
    [/saveUsageCardPng:\s*\(dataUrl,\s*defaultFilename\)\s*=>\s*ipcRenderer\.invoke\('usage:saveCardPng'/, 'saveUsageCardPng'],
    [/copyUsageCardPng:\s*\(dataUrl\)\s*=>\s*ipcRenderer\.invoke\('usage:copyCardPng'/, 'copyUsageCardPng']
  ]) {
    assert.match(preload, pattern, `preload should expose ${desc}`);
  }

  const main = fs.readFileSync(path.join(repoRoot, 'src', 'electron', 'main.js'), 'utf8');
  assert.match(main, /\.\.\.\(silent \? \{ silent: true \} : \{\}\)/);
  assert.match(main, /handleLocalStatsUpdate\(visibleSummary,\s*\{\s*settings,\s*hubMode:\s*'local'\s*\}\)/);
  assert.match(main, /ipcMain\.handle\('notifications:getHistory'/);
  assert.match(main, /ipcMain\.handle\('notifications:sendDigestNow'/);
  assert.match(main, /ipcMain\.handle\('notifications:setupTelegramWebhook'/);
  assert.match(main, /ipcMain\.handle\('usage:exportCsv'/);
  assert.match(main, /ipcMain\.handle\('usage:saveCardPng'/);
  assert.match(main, /ipcMain\.handle\('usage:copyCardPng'/);

  const html = fs.readFileSync(path.join(repoRoot, 'src', 'electron', 'renderer', 'index.html'), 'utf8');
  assert.match(html, /<option value="bn" data-i18n="settings\.language\.bengali">/);
  const newIds = [
    'openHubWebDashboardButton',
    'notificationsQuietHoursEnabledInput',
    'notificationsQuietHoursFields',
    'notificationsQuietHoursStartInput',
    'notificationsQuietHoursEndInput',
    'notificationsQuietHoursModeInput',
    'notificationsBudgetEnabledInput',
    'notificationsBudgetFields',
    'notificationsBudgetDailyUsdInput',
    'notificationsBudgetMonthlyUsdInput',
    'notificationsBudgetWarningPercentInput',
    'notificationsDigestEnabledInput',
    'notificationsDigestFields',
    'notificationsDigestFrequencyInput',
    'notificationsDigestHourInput',
    'notificationsDigestDayRow',
    'notificationsDigestDayInput',
    'notificationsDigestSendNowButton',
    'notificationsDigestStatus',
    'notificationsTelegramCommandsEnabledInput',
    'notificationsTelegramSetupWebhookButton',
    'notificationsTelegramWebhookStatus',
    'notificationsHistoryRefreshButton',
    'notificationsHistoryList',
    'exportUsageCsvButton',
    'shareUsageCardButton',
    'usageCardModal',
    'usageCardPreviewImage',
    'usageCardCopyButton',
    'usageCardSaveButton',
    'usageCardCloseButton'
  ];
  for (const id of newIds) {
    assert.match(html, new RegExp(`id="${id}"`), `index.html should include #${id}`);
  }
  assert.match(html, /data-i18n="settings\.notifications\.webhookRichHint"/);
  assert.match(html, /data-i18n="settings\.notifications\.telegramCommandsHint"/);
  assert.match(html, /data-i18n="settings\.sync\.openWebDashboardHint"/);

  const app = fs.readFileSync(path.join(repoRoot, 'src', 'electron', 'renderer', 'app.js'), 'utf8');
  assert.match(app, /limit-best-account-badge/);
  assert.match(app, /limits\.bestAvailable/);
  assert.match(app, /buildUsageExportCsv/);
  assert.match(app, /renderUsageCardDataUrl/);
  assert.match(app, /loadNotificationHistory/);
});
