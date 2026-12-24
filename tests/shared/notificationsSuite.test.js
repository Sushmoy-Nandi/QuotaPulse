'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  appendAlertHistory,
  buildDigestReport,
  currentDigestKey,
  evaluateBudgetAlerts,
  findBestAccountPerProvider,
  findBestAlternateAccount,
  isWithinQuietHours,
  nextDigestTimeMs
} = require('../../src/shared/notifications/advisors');
const {
  DEFAULT_NOTIFICATION_CONFIG,
  hasActiveAlertTriggers,
  normalizeNotificationConfig,
  notificationConfigFromEnv,
  validateNotificationConfigInput,
  validateQuietHoursTime
} = require('../../src/shared/notifications/config');
const { createNotificationDispatcher } = require('../../src/shared/notifications/dispatcher');
const {
  MESSAGE_CATALOG,
  SUPPORTED_MESSAGE_LOCALES
} = require('../../src/shared/notifications/messages');
const {
  buildResetEvent,
  formatBudgetAlertDesktop,
  formatBudgetAlertEmail,
  formatBudgetAlertTelegram,
  formatBudgetAlertWebhook,
  formatDigestEmail,
  formatDigestTelegramMessage,
  formatDigestWebhookPayload,
  formatDiscordWebhookPayload,
  formatResetDesktopNotification,
  formatResetEmail,
  formatResetTelegramMessage,
  formatResetWebhookPayload,
  formatSlackWebhookPayload
} = require('../../src/shared/notifications/payload');
const {
  detectLimitResets,
  emptyResetDetectorState
} = require('../../src/shared/notifications/resetDetector');
const {
  TELEGRAM_BOT_COMMANDS,
  handleTelegramWebhookUpdate,
  registerTelegramBotWebhook
} = require('../../src/shared/notifications/telegramBot');
const {
  createWebhookSender,
  detectWebhookPlatform
} = require('../../src/shared/notifications/webhook');

const VALID_BOT_TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

test('all Worker-safe notification modules remain free of Node built-ins and config.js stays require-free', () => {
  const dir = path.resolve(__dirname, '../../src/shared/notifications');
  const entries = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && f !== 'smtp.js');
  assert.ok(entries.includes('advisors.js'));
  assert.ok(entries.includes('telegramBot.js'));

  for (const file of entries) {
    const content = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.doesNotMatch(content, /require\(\s*['"]node:/, `${file} must not require node:* built-ins`);
    assert.doesNotMatch(content, /\bBuffer\b/, `${file} must not reference Buffer`);
    assert.doesNotMatch(content, /\bprocess\b/, `${file} must not reference process`);
  }

  const configSource = fs.readFileSync(path.join(dir, 'config.js'), 'utf8');
  assert.doesNotMatch(configSource, /\brequire\s*\(/, 'config.js must remain require-free');
});

test('all message keys are present and non-empty across all 6 supported notification locales', () => {
  const enKeys = Object.keys(MESSAGE_CATALOG.en).sort();
  assert.deepEqual([...SUPPORTED_MESSAGE_LOCALES], ['en', 'bn', 'zh-TW', 'zh-CN', 'ja', 'ko']);
  for (const locale of SUPPORTED_MESSAGE_LOCALES) {
    const dict = MESSAGE_CATALOG[locale];
    assert.ok(dict, `missing locale ${locale}`);
    for (const key of enKeys) {
      assert.equal(typeof dict[key], 'string', `${locale} missing key ${key}`);
      assert.ok(dict[key].trim().length > 0, `${locale} has empty key ${key}`);
    }
  }
});

test('config schema supports quietHours, digest, budget, telegram.commandsEnabled, validation, env parsing, and hasActiveAlertTriggers', () => {
  assert.deepEqual(DEFAULT_NOTIFICATION_CONFIG.quietHours, {
    enabled: false,
    start: '01:00',
    end: '07:00',
    mode: 'silent'
  });
  assert.deepEqual(DEFAULT_NOTIFICATION_CONFIG.digest, {
    enabled: false,
    frequency: 'daily',
    hour: 23,
    dayOfWeek: 5
  });
  assert.deepEqual(DEFAULT_NOTIFICATION_CONFIG.budget, {
    enabled: false,
    dailyUsd: 0,
    monthlyUsd: 0,
    warningPercent: 80
  });
  assert.equal(DEFAULT_NOTIFICATION_CONFIG.telegram.commandsEnabled, false);

  assert.equal(validateQuietHoursTime('00:00'), true);
  assert.equal(validateQuietHoursTime('23:59'), true);
  assert.equal(validateQuietHoursTime('24:00'), false);
  assert.equal(validateQuietHoursTime('1:00'), false);
  assert.equal(validateQuietHoursTime('12:60'), false);

  // Normalization rounds budget amounts to 2 decimals and clamps bounds
  const normalized = normalizeNotificationConfig({
    enabled: true,
    quietHours: { enabled: true, start: '23:30', end: '06:45', mode: 'suppress' },
    digest: { enabled: true, frequency: 'weekly', hour: 99, dayOfWeek: 9 },
    budget: { enabled: true, dailyUsd: 12.346, monthlyUsd: 2_000_000, warningPercent: 150 },
    telegram: { chatIds: ['123456789'], commandsEnabled: true }
  });
  assert.deepEqual(normalized.quietHours, { enabled: true, start: '23:30', end: '06:45', mode: 'suppress' });
  assert.deepEqual(normalized.digest, { enabled: true, frequency: 'weekly', hour: 23, dayOfWeek: 6 });
  assert.deepEqual(normalized.budget, { enabled: true, dailyUsd: 12.35, monthlyUsd: 1_000_000, warningPercent: 100 });
  assert.equal(normalized.telegram.commandsEnabled, true);

  // Validation catches invalid quietHours, digest, and budget fields explicitly
  const bad = validateNotificationConfigInput({
    enabled: true,
    quietHours: { enabled: true, start: '25:00', end: 'bad', mode: 'drop' },
    digest: { enabled: true, frequency: 'hourly', hour: 24, dayOfWeek: 7 },
    budget: { enabled: true, dailyUsd: -5, monthlyUsd: 2_500_000, warningPercent: 0 }
  });
  assert.equal(bad.ok, false);
  const fields = bad.errors.map((e) => e.field);
  for (const expectedField of [
    'quietHours.start',
    'quietHours.end',
    'quietHours.mode',
    'digest.frequency',
    'digest.hour',
    'digest.dayOfWeek',
    'budget.dailyUsd',
    'budget.monthlyUsd',
    'budget.warningPercent'
  ]) {
    assert.ok(fields.includes(expectedField), `expected validation error for ${expectedField}`);
  }

  // Env var parsing
  const { config: envCfg } = notificationConfigFromEnv({
    TOKEN_MONITOR_NOTIFY_ENABLED: '1',
    TOKEN_MONITOR_NOTIFY_QUIET_HOURS: 'true',
    TOKEN_MONITOR_NOTIFY_QUIET_START: '22:30',
    TOKEN_MONITOR_NOTIFY_QUIET_END: '07:15',
    TOKEN_MONITOR_NOTIFY_QUIET_MODE: 'suppress',
    TOKEN_MONITOR_NOTIFY_DIGEST: 'yes',
    TOKEN_MONITOR_NOTIFY_DIGEST_FREQUENCY: 'weekly',
    TOKEN_MONITOR_NOTIFY_DIGEST_HOUR: '21',
    TOKEN_MONITOR_NOTIFY_DIGEST_DAY: '0',
    TOKEN_MONITOR_NOTIFY_BUDGET: 'on',
    TOKEN_MONITOR_NOTIFY_BUDGET_DAILY_USD: '15.555',
    TOKEN_MONITOR_NOTIFY_BUDGET_MONTHLY_USD: '250.4',
    TOKEN_MONITOR_NOTIFY_BUDGET_WARNING_PERCENT: '75',
    TOKEN_MONITOR_TELEGRAM_COMMANDS: '1'
  });
  assert.deepEqual(envCfg.quietHours, { enabled: true, start: '22:30', end: '07:15', mode: 'suppress' });
  assert.deepEqual(envCfg.digest, { enabled: true, frequency: 'weekly', hour: 21, dayOfWeek: 0 });
  assert.deepEqual(envCfg.budget, { enabled: true, dailyUsd: 15.56, monthlyUsd: 250.4, warningPercent: 75 });
  assert.equal(envCfg.telegram.commandsEnabled, true);

  // hasActiveAlertTriggers counts budget.enabled and digest.enabled when enabled: true
  assert.equal(hasActiveAlertTriggers({ enabled: true, notifyOnReset: false, budget: { enabled: true } }), true);
  assert.equal(hasActiveAlertTriggers({ enabled: true, notifyOnReset: false, digest: { enabled: true } }), true);
  assert.equal(hasActiveAlertTriggers({ enabled: false, notifyOnReset: false, budget: { enabled: true }, digest: { enabled: true } }), false);
});

test('isWithinQuietHours handles overnight and same-day windows accurately across IANA time zones', () => {
  const overnight = { enabled: true, start: '23:00', end: '07:00', mode: 'silent' };
  // Asia/Dhaka is UTC+6
  assert.deepEqual(
    isWithinQuietHours(overnight, Date.parse('2026-12-24T17:30:00.000Z'), 'Asia/Dhaka'), // 23:30 local
    { active: true, mode: 'silent' }
  );
  assert.deepEqual(
    isWithinQuietHours(overnight, Date.parse('2026-12-24T20:15:00.000Z'), 'Asia/Dhaka'), // 02:15 local
    { active: true, mode: 'silent' }
  );
  assert.deepEqual(
    isWithinQuietHours(overnight, Date.parse('2026-12-25T01:00:00.000Z'), 'Asia/Dhaka'), // 07:00 local (end exclusive)
    { active: false, mode: 'silent' }
  );
  assert.deepEqual(
    isWithinQuietHours(overnight, Date.parse('2026-12-24T16:59:00.000Z'), 'Asia/Dhaka'), // 22:59 local
    { active: false, mode: 'silent' }
  );

  const daytime = { enabled: true, start: '13:00', end: '15:00', mode: 'suppress' };
  assert.deepEqual(
    isWithinQuietHours(daytime, Date.parse('2026-12-24T13:00:00.000Z'), 'UTC'),
    { active: true, mode: 'suppress' }
  );
  assert.deepEqual(
    isWithinQuietHours(daytime, Date.parse('2026-12-24T14:59:00.000Z'), 'UTC'),
    { active: true, mode: 'suppress' }
  );
  assert.deepEqual(
    isWithinQuietHours(daytime, Date.parse('2026-12-24T15:00:00.000Z'), 'UTC'),
    { active: false, mode: 'suppress' }
  );
  assert.deepEqual(
    isWithinQuietHours(daytime, Date.parse('2026-12-24T12:59:00.000Z'), 'UTC'),
    { active: false, mode: 'suppress' }
  );

  // Disabled or zero-length window
  assert.equal(isWithinQuietHours({ enabled: false, start: '00:00', end: '23:59', mode: 'suppress' }, Date.now(), 'UTC').active, false);
  assert.equal(isWithinQuietHours({ enabled: true, start: '09:00', end: '09:00', mode: 'silent' }, Date.parse('2026-12-24T09:00:00.000Z'), 'UTC').active, false);
});

test('alternate account advisor, multi-account best picker, resetDetector enrichment, and localized payload rendering', () => {
  const limits = {
    updatedAt: '2026-12-24T10:10:00.000Z',
    providers: [
      {
        provider: 'antigravity',
        status: 'ok',
        accountKey: 'acct-1',
        accountEmail: 'primary@gmail.com',
        accountLabel: 'Pro',
        windows: [
          { kind: 'session', label: 'Gemini 5-hour', usedPercent: 95, resetsAt: '2026-12-24T15:00:00.000Z' }
        ]
      },
      {
        provider: 'antigravity',
        status: 'ok',
        accountKey: 'acct-2',
        accountEmail: 'backup@gmail.com',
        accountLabel: 'Pro',
        windows: [
          { kind: 'session', label: 'Gemini 5-hour', usedPercent: 0, resetsAt: '2026-12-24T15:00:00.000Z' }
        ]
      },
      {
        provider: 'antigravity',
        status: 'ok',
        accountKey: 'acct-3',
        accountEmail: 'partial@gmail.com',
        accountLabel: 'Free',
        windows: [
          { kind: 'session', label: 'Gemini 5-hour', usedPercent: 40, resetsAt: '2026-12-24T15:00:00.000Z' }
        ]
      },
      {
        provider: 'antigravity',
        status: 'error',
        accountKey: 'acct-err',
        accountEmail: 'broken@gmail.com',
        windows: [
          { kind: 'session', label: 'Gemini 5-hour', usedPercent: 0, resetsAt: '2026-12-24T15:00:00.000Z' }
        ]
      },
      {
        provider: 'claude',
        status: 'ok',
        accountKey: 'claude-solo',
        accountEmail: 'solo@example.com',
        windows: [
          { kind: 'session', label: '5-Hour', usedPercent: 20, resetsAt: '2026-12-24T15:00:00.000Z' }
        ]
      }
    ]
  };

  const bestAlt = findBestAlternateAccount(limits, {
    provider: 'antigravity',
    accountKey: 'acct-1',
    accountEmail: 'primary@gmail.com',
    windowKind: 'session',
    windowLabel: 'Gemini 5-hour',
    currentUsedPercent: 95,
    remainingPercent: 5
  });
  assert.ok(bestAlt);
  assert.equal(bestAlt.accountEmail, 'backup@gmail.com');
  assert.equal(bestAlt.accountDisplay, 'backup@gmail.com');
  assert.equal(bestAlt.remainingPercent, 100);
  assert.equal(bestAlt.usedPercent, 0);

  // When event is ALREADY on the 100%-left backup account, no strictly better alternate exists
  const noneBetter = findBestAlternateAccount(limits, {
    provider: 'antigravity',
    accountKey: 'acct-2',
    accountEmail: 'backup@gmail.com',
    windowKind: 'session',
    currentUsedPercent: 0,
    remainingPercent: 100
  });
  assert.equal(noneBetter, null);

  // findBestAccountPerProvider includes multi-account providers only
  const bestPerProvider = findBestAccountPerProvider(limits);
  assert.equal(Object.hasOwn(bestPerProvider, 'claude'), false);
  assert.deepEqual(bestPerProvider.antigravity, {
    accountKey: 'acct-2',
    accountDisplay: 'backup@gmail.com',
    remainingPercent: 100,
    worstUsedPercent: 0,
    accountCount: 3
  });

  // resetDetector automatically enriches threshold, burn_rate, and pre_reset events with suggestedAlternate
  const prevLimits = {
    updatedAt: '2026-12-24T10:00:00.000Z',
    providers: [
      { ...limits.providers[0], updatedAt: '2026-12-24T10:00:00.000Z', windows: [{ kind: 'session', label: 'Gemini 5-hour', usedPercent: 50, resetsAt: '2026-12-24T15:00:00.000Z' }] },
      limits.providers[1]
    ]
  };
  const nextLimits = {
    updatedAt: '2026-12-24T10:10:00.000Z',
    providers: [
      { ...limits.providers[0], updatedAt: '2026-12-24T10:10:00.000Z', windows: [{ kind: 'session', label: 'Gemini 5-hour', usedPercent: 85, resetsAt: '2026-12-24T15:00:00.000Z' }] },
      limits.providers[1]
    ]
  };
  const seed = detectLimitResets(null, prevLimits, emptyResetDetectorState(), {
    nowMs: Date.parse('2026-12-24T10:00:00.000Z'),
    notifyOnReset: false,
    notifyOnThreshold: true,
    usageThresholds: [80, 100],
    notifyOnBurnRate: true,
    burnRateLeadMinutes: 60
  });
  const detected = detectLimitResets(prevLimits, nextLimits, seed.nextState, {
    nowMs: Date.parse('2026-12-24T10:10:00.000Z'),
    notifyOnReset: false,
    notifyOnThreshold: true,
    usageThresholds: [80, 100],
    notifyOnBurnRate: true,
    burnRateLeadMinutes: 60
  });
  assert.equal(detected.events.length, 2);
  for (const ev of detected.events) {
    assert.ok(ev.suggestedAlternate, `expected suggestedAlternate on ${ev.event}`);
    assert.equal(ev.suggestedAlternate.accountDisplay, 'backup@gmail.com');
    assert.equal(ev.suggestedAlternate.remainingPercent, 100);
  }

  // Payload formatters render backup account in Desktop, Telegram, Email, and Webhook (EN & BN)
  const thresholdEvent = detected.events.find((e) => e.event === 'threshold');
  const enDesktop = formatResetDesktopNotification(thresholdEvent, { language: 'en' });
  assert.match(enDesktop.body, /Backup account: backup@gmail\.com \(100% left\)/);

  const bnTg = formatResetTelegramMessage(thresholdEvent, { language: 'bn' });
  assert.match(bnTg.html, /💡 <b>ব্যাকআপ অ্যাকাউন্ট:<\/b> backup@gmail\.com \(100% বাকি\)/);
  assert.match(bnTg.text, /ব্যাকআপ অ্যাকাউন্ট: backup@gmail\.com \(100% বাকি\)/);

  const enEmail = formatResetEmail(thresholdEvent, { language: 'en' });
  assert.match(enEmail.html, /Backup account/);
  assert.match(enEmail.html, /backup@gmail\.com \(100% left\)/);

  const wh = formatResetWebhookPayload(thresholdEvent, { language: 'en' });
  assert.equal(wh.suggestedAlternate.accountDisplay, 'backup@gmail.com');
  assert.equal(wh.suggestedAlternate.remainingPercent, 100);
});

test('evaluateBudgetAlerts handles daily/monthly warning & exceeded caps, dedup, next-day re-arm, pruning, and formatters', () => {
  const budgetCfg = { enabled: true, dailyUsd: 10, monthlyUsd: 100, warningPercent: 80 };
  const opts = { nowMs: Date.parse('2026-12-24T12:00:00.000Z'), timeZone: 'Asia/Dhaka' };
  const initialState = {};

  // Below warning -> 0 events
  const below = evaluateBudgetAlerts(
    { periods: { today: { totalCost: 7.5 }, month: { totalCost: 50 } } },
    budgetCfg,
    initialState,
    opts
  );
  assert.equal(below.events.length, 0);

  // Daily crosses 80%, monthly crosses 80% (using real usage.js costUsd field too!)
  const warn = evaluateBudgetAlerts(
    { periods: { today: { totalCost: 8.2 }, month: { costUsd: 82.5 } } },
    budgetCfg,
    below.nextBudgetState,
    opts
  );
  assert.equal(warn.events.length, 2);
  assert.equal(warn.events[0].cycleKey, 'budget:daily:2026-12-24:80');
  assert.equal(warn.events[0].severity, 'warning');
  assert.equal(warn.events[1].cycleKey, 'budget:monthly:2026-12:80');
  assert.equal(warn.events[1].severity, 'warning');

  // Repeat at 85% -> deduplicated!
  const dup = evaluateBudgetAlerts(
    { periods: { today: { totalCost: 8.5 }, month: { costUsd: 85 } } },
    budgetCfg,
    warn.nextBudgetState,
    opts
  );
  assert.equal(dup.events.length, 0);

  // Crosses 100% daily -> emits exhausted alert
  const exceeded = evaluateBudgetAlerts(
    { periods: { today: { totalCost: 10.4 }, month: { costUsd: 90 } } },
    budgetCfg,
    dup.nextBudgetState,
    opts
  );
  assert.equal(exceeded.events.length, 1);
  assert.equal(exceeded.events[0].cycleKey, 'budget:daily:2026-12-24:100');
  assert.equal(exceeded.events[0].severity, 'exhausted');

  // Next day (Dec 25 in Dhaka): daily re-arms, monthly stays deduped
  const nextDay = evaluateBudgetAlerts(
    { periods: { today: { totalCost: 9.0 }, month: { costUsd: 99 } } },
    budgetCfg,
    exceeded.nextBudgetState,
    { nowMs: Date.parse('2026-12-25T12:00:00.000Z'), timeZone: 'Asia/Dhaka' }
  );
  assert.equal(nextDay.events.length, 1);
  assert.equal(nextDay.events[0].cycleKey, 'budget:daily:2026-12-25:80');

  // Prunes notifiedCycles to last 60 entries without mutating input
  const hugeCycles = {};
  for (let i = 0; i < 75; i += 1) {
    hugeCycles[`budget:daily:2026-01-${String(i).padStart(2, '0')}:80`] = new Date(1_700_000_000_000 + (i * 1000)).toISOString();
  }
  const snapshotBefore = JSON.stringify(hugeCycles);
  const pruned = evaluateBudgetAlerts(
    { periods: { today: { totalCost: 1 }, month: { totalCost: 1 } } },
    budgetCfg,
    { notifiedCycles: hugeCycles },
    opts
  );
  assert.equal(Object.keys(pruned.nextBudgetState.notifiedCycles).length, 60);
  assert.equal(JSON.stringify(hugeCycles), snapshotBefore);

  // Budget formatters use QuotaPulse branded warning/exhausted banners & colors
  const warnTg = formatBudgetAlertTelegram(warn.events[0], { language: 'en' });
  assert.equal(warnTg.severity, 'warning');
  assert.match(warnTg.photoUrl, /notification-banners\/quotapulse-yellow\.jpg$/);
  assert.match(warnTg.html, /\$8\.20/);

  const exEmail = formatBudgetAlertEmail(exceeded.events[0], { language: 'bn' });
  assert.equal(exEmail.severity, 'exhausted');
  assert.match(exEmail.html, /#ef4444/);
  assert.match(exEmail.subject, /বাজেট/);

  const exDesk = formatBudgetAlertDesktop(exceeded.events[0], { language: 'en' });
  assert.equal(exDesk.severity, 'exhausted');
  assert.match(exDesk.body, /\$10\.40/);

  const exWh = formatBudgetAlertWebhook(exceeded.events[0], { language: 'en' });
  assert.equal(exWh.event, 'budget');
  assert.equal(exWh.period, 'daily');
  assert.equal(exWh.severity, 'exhausted');
  assert.equal(exWh.accentColorInt, 0xef4444);
});

test('digest scheduling (daily & weekly), buildDigestReport, and digest formatters work across time zones and languages', () => {
  // Disabled returns null
  assert.equal(nextDigestTimeMs({ enabled: false, frequency: 'daily', hour: 23 }, '', Date.now(), 'UTC'), null);

  // Daily in Asia/Dhaka (UTC+6): 2026-12-24 10:00 Dhaka = 2026-12-24T04:00:00Z
  const morningDhaka = Date.parse('2026-12-24T04:00:00.000Z');
  const keyToday = currentDigestKey({ frequency: 'daily' }, morningDhaka, 'Asia/Dhaka');
  assert.equal(keyToday, 'daily:2026-12-24');

  const dueToday = nextDigestTimeMs({ enabled: true, frequency: 'daily', hour: 23 }, '', morningDhaka, 'Asia/Dhaka');
  assert.equal(new Date(dueToday).toISOString(), '2026-12-24T17:00:00.000Z'); // 23:00 Dhaka

  // Once sent for today, next fires tomorrow at 23:00 Dhaka
  const dueTomorrow = nextDigestTimeMs({ enabled: true, frequency: 'daily', hour: 23 }, keyToday, morningDhaka, 'Asia/Dhaka');
  assert.equal(new Date(dueTomorrow).toISOString(), '2026-12-25T17:00:00.000Z');

  // Weekly: 2026-12-24 is Thursday (ISO week 2026-W52); target Friday (5) 23:00 UTC
  const thuUtc = Date.parse('2026-12-24T12:00:00.000Z');
  const weekKey = currentDigestKey({ frequency: 'weekly' }, thuUtc, 'UTC');
  assert.equal(weekKey, 'weekly:2026-W52');

  const dueThisFri = nextDigestTimeMs({ enabled: true, frequency: 'weekly', hour: 23, dayOfWeek: 5 }, '', thuUtc, 'UTC');
  assert.equal(new Date(dueThisFri).toISOString(), '2026-12-25T23:00:00.000Z');

  const dueNextFri = nextDigestTimeMs({ enabled: true, frequency: 'weekly', hour: 23, dayOfWeek: 5 }, weekKey, thuUtc, 'UTC');
  assert.equal(new Date(dueNextFri).toISOString(), '2027-01-01T23:00:00.000Z');

  // buildDigestReport aggregates top 4 tools, top 4 models, and quota snapshot
  const stats = {
    periods: {
      today: {
        totalTokens: 1_250_000,
        costUsd: 14.25,
        clients: { claude: 700_000, codex: 300_000, cursor: 120_000, antigravity: 80_000, opencode: 50_000 },
        clientCosts: { claude: 8.5, codex: 3.2, cursor: 1.5, antigravity: 0.75, opencode: 0.3 },
        models: {
          'claude-opus-4-6': 500_000,
          'gpt-5.4': 300_000,
          'gemini-2.5-pro': 200_000,
          'claude-sonnet-4-6': 150_000,
          'deepseek-r1': 100_000
        },
        modelCosts: {
          'claude-opus-4-6': 6.0,
          'gpt-5.4': 3.2,
          'gemini-2.5-pro': 2.0,
          'claude-sonnet-4-6': 2.0,
          'deepseek-r1': 1.05
        }
      },
      month: { totalTokens: 25_000_000, costUsd: 198.4 }
    }
  };
  const limits = {
    providers: [
      {
        provider: 'claude',
        status: 'ok',
        accountEmail: 'dev@example.com',
        windows: [{ kind: 'session', label: '5-Hour', usedPercent: 60, resetsAt: '2026-12-24T20:00:00.000Z' }]
      }
    ]
  };
  const report = buildDigestReport(stats, limits, {
    frequency: 'daily',
    nowMs: thuUtc,
    timeZone: 'Asia/Dhaka'
  });
  assert.equal(report.periodKey, 'daily:2026-12-24');
  assert.equal(report.today.totalTokens, 1_250_000);
  assert.equal(report.today.costUsd, 14.25);
  assert.equal(report.month.costUsd, 198.4);
  assert.equal(report.topTools.length, 4);
  assert.equal(report.topTools[0].id, 'claude');
  assert.equal(report.topModels.length, 4);
  assert.equal(report.topModels[0].model, 'claude-opus-4-6');
  assert.equal(report.quotaSnapshot.length, 1);
  assert.equal(report.quotaSnapshot[0].remainingPercent, 40);

  const email = formatDigestEmail(report, { language: 'en', timeZone: 'Asia/Dhaka' });
  assert.match(email.subject, /Daily AI usage digest \(\$14\.25\)/);
  assert.match(email.html, /1\.25M/);
  assert.match(email.html, /Claude/);

  const tgBn = formatDigestTelegramMessage(report, { language: 'bn', timeZone: 'Asia/Dhaka' });
  assert.match(tgBn.html, /দৈনিক AI ব্যবহারের সারসংক্ষেপ/);
  assert.match(tgBn.photoUrl, /notification-banners\/quotapulse-green\.jpg$/);

  const wh = formatDigestWebhookPayload(report, { language: 'en' });
  assert.equal(wh.event, 'digest');
  assert.equal(wh.topTools.length, 4);
});

test('Discord & Slack webhook platform detection and automatic rich payload transformation leave generic webhooks untouched', async () => {
  assert.equal(detectWebhookPlatform('https://discord.com/api/webhooks/123456/abcdef'), 'discord');
  assert.equal(detectWebhookPlatform('https://discordapp.com/api/webhooks/123456/abcdef'), 'discord');
  assert.equal(detectWebhookPlatform('https://hooks.slack.com/services/T000/B000/XXXX'), 'slack');
  assert.equal(detectWebhookPlatform('https://hooks.example.com/custom'), 'generic');
  assert.equal(detectWebhookPlatform('not-a-url'), 'generic');

  const canonical = formatResetWebhookPayload(buildResetEvent({
    event: 'threshold',
    provider: 'codex',
    accountEmail: 'user@example.com',
    windowKind: 'session',
    windowLabel: 'Session',
    currentUsedPercent: 85,
    thresholdPercent: 80,
    resetsAt: '2026-12-24T20:00:00.000Z',
    suggestedAlternate: {
      provider: 'codex',
      accountDisplay: 'backup@example.com',
      remainingPercent: 100
    }
  }));

  // Direct formatter checks
  const discordObj = formatDiscordWebhookPayload(canonical);
  assert.equal(discordObj.embeds.length, 1);
  assert.equal(discordObj.embeds[0].color, canonical.accentColorInt);
  assert.equal(discordObj.embeds[0].thumbnail.url, canonical.providerIconUrl);
  assert.ok(discordObj.embeds[0].fields.some((f) => f.name === 'Backup Account' && /backup@example\.com/.test(f.value)));
  assert.equal(discordObj.embeds[0].footer.text, 'QuotaPulse');

  const slackObj = formatSlackWebhookPayload(canonical);
  assert.equal(slackObj.attachments.length, 1);
  assert.equal(slackObj.attachments[0].color, canonical.accentColor);
  assert.ok(Array.isArray(slackObj.attachments[0].blocks));
  assert.ok(slackObj.attachments[0].fields.some((f) => f.title === 'Provider' && f.value === 'Codex'));
  assert.equal(slackObj.attachments[0].footer, 'QuotaPulse');
  assert.equal(typeof slackObj.attachments[0].ts, 'number');

  // Auto-transform inside createWebhookSender
  const sentBodies = [];
  const mockFetch = async (url, init) => {
    sentBodies.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 204, async text() { return ''; } };
  };

  const discordSender = createWebhookSender({ url: 'https://discord.com/api/webhooks/111/tok', retries: 0 }, { fetch: mockFetch });
  await discordSender.send(canonical);
  assert.equal(sentBodies[0].headers['User-Agent'], 'QuotaPulse');
  assert.ok(Array.isArray(sentBodies[0].body.embeds));
  assert.equal(sentBodies[0].body.embeds[0].color, canonical.accentColorInt);

  // Pre-formatted Discord payload with embeds is NOT double-wrapped
  const preformattedDiscord = { event: 'custom', title: 'Raw', embeds: [{ title: 'Already embed' }] };
  await discordSender.send(preformattedDiscord);
  assert.deepEqual(sentBodies[1].body, preformattedDiscord);

  const slackSender = createWebhookSender({ url: 'https://hooks.slack.com/services/T1/B2/SECRET', retries: 0 }, { fetch: mockFetch });
  await slackSender.send(canonical);
  assert.ok(Array.isArray(sentBodies[2].body.attachments));
  assert.equal(sentBodies[2].body.attachments[0].color, canonical.accentColor);

  const genericSender = createWebhookSender({ url: 'https://hooks.example.com/raw', retries: 0 }, { fetch: mockFetch });
  await genericSender.send(canonical);
  assert.deepEqual(sentBodies[3].body, canonical);
});

test('Telegram Bot enforces strict chat allowlist, handles /status /today /next /mute /unmute /help in EN & BN, and registers webhook safely', async () => {
  assert.ok(TELEGRAM_BOT_COMMANDS.some((c) => c.command === 'status'));
  assert.ok(TELEGRAM_BOT_COMMANDS.some((c) => c.command === 'mute'));

  const nowMs = Date.parse('2026-12-24T10:00:00.000Z');
  const limits = {
    providers: [
      {
        provider: 'claude',
        status: 'ok',
        accountKey: 'c1',
        accountEmail: 'c1@example.com',
        windows: [{ kind: 'session', label: '5-Hour', usedPercent: 80, resetsAt: '2026-12-24T12:30:00.000Z' }]
      },
      {
        provider: 'claude',
        status: 'ok',
        accountKey: 'c2',
        accountEmail: 'c2@example.com',
        windows: [{ kind: 'session', label: '5-Hour', usedPercent: 10, resetsAt: '2026-12-24T11:00:00.000Z' }]
      }
    ]
  };
  const stats = {
    periods: {
      today: { totalTokens: 500_000, costUsd: 6.4, clients: { claude: 500_000 }, clientCosts: { claude: 6.4 }, models: { 'claude-sonnet-4-6': 500_000 } },
      month: { totalTokens: 4_000_000, costUsd: 52.0 }
    }
  };
  const baseConfig = {
    enabled: true,
    language: 'en',
    timeZone: 'Asia/Dhaka',
    telegram: { chatIds: ['123456789', '-100999', '@Team_Alerts'], commandsEnabled: true }
  };

  // Unauthorized chat ID is rejected
  const unauth = handleTelegramWebhookUpdate(
    { message: { from: { id: 999999999 }, chat: { id: 999999999, type: 'private' }, text: '/status' } },
    { stats, limits, config: baseConfig, nowMs }
  );
  assert.deepEqual(unauth, { handled: false, authorized: false });

  // Non-command plain text is ignored
  const nonCmd = handleTelegramWebhookUpdate(
    { message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: 'hello bot' } },
    { stats, limits, config: baseConfig, nowMs }
  );
  assert.deepEqual(nonCmd, { handled: false, authorized: false });

  // Mutable @username handles, channel_post updates, bots, and non-allowlisted group senders are rejected
  assert.deepEqual(handleTelegramWebhookUpdate(
    { message: { from: { id: 123456789 }, chat: { id: -100777, type: 'supergroup', username: 'team_alerts' }, text: '/help' } },
    { stats, limits, config: baseConfig, nowMs }
  ), { handled: false, authorized: false });
  assert.deepEqual(handleTelegramWebhookUpdate(
    { channel_post: { chat: { id: -100999, type: 'channel' }, text: '/status' } },
    { stats, limits, config: baseConfig, nowMs }
  ), { handled: false, authorized: false });
  assert.deepEqual(handleTelegramWebhookUpdate(
    { message: { from: { id: 777777 }, chat: { id: -100999, type: 'supergroup' }, text: '/mute claude 2h' } },
    { stats, limits, config: baseConfig, nowMs }
  ), { handled: false, authorized: false });
  assert.deepEqual(handleTelegramWebhookUpdate(
    { message: { from: { id: 123456789, is_bot: true }, chat: { id: -100999, type: 'supergroup' }, text: '/status' } },
    { stats, limits, config: baseConfig, nowMs }
  ), { handled: false, authorized: false });

  // Group commands succeed when BOTH numeric chat ID and sender from.id are allowlisted
  const groupHelp = handleTelegramWebhookUpdate(
    { message: { from: { id: 123456789 }, chat: { id: -100999, type: 'supergroup' }, text: '/help' } },
    { stats, limits, config: baseConfig, nowMs }
  );
  assert.equal(groupHelp.handled, true);
  assert.equal(groupHelp.authorized, true);
  assert.match(groupHelp.replyHtml, /QuotaPulse Bot Commands/);

  // /status in English highlights best account & handles @BotName suffix
  const statusEn = handleTelegramWebhookUpdate(
    { message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: '/status@QuotaPulseBot' } },
    { stats, limits, config: baseConfig, nowMs }
  );
  assert.equal(statusEn.handled, true);
  assert.equal(statusEn.parseMode, 'HTML');
  assert.match(statusEn.replyHtml, /Live Quota Status/);
  assert.match(statusEn.replyHtml, /c2@example\.com/);
  assert.match(statusEn.replyHtml, /Best account/);

  // /today in Bangla
  const bnConfig = { ...baseConfig, language: 'bn' };
  const todayBn = handleTelegramWebhookUpdate(
    { message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: '/today' } },
    { stats, limits, config: bnConfig, nowMs }
  );
  assert.equal(todayBn.handled, true);
  assert.match(todayBn.replyHtml, /আজকের AI ব্যবহার/);
  assert.match(todayBn.replyHtml, /500K/);
  assert.match(todayBn.replyHtml, /\$6\.40/);

  // /next lists soonest reset first (11:00 before 12:30) in Asia/Dhaka
  const nextBn = handleTelegramWebhookUpdate(
    { message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: '/next' } },
    { stats, limits, config: bnConfig, nowMs }
  );
  assert.equal(nextBn.handled, true);
  assert.match(nextBn.replyHtml, /আসন্ন কোটা রিসেট/);
  const idx1 = nextBn.replyText.indexOf('c2@example.com');
  const idx2 = nextBn.replyText.indexOf('c1@example.com');
  assert.ok(idx1 >= 0 && idx2 > idx1, 'soonest reset should appear first');

  // /mute & /unmute mutate returned nextMuteUntilByProvider cleanly without mutating input
  const initialMute = {};
  const muted = handleTelegramWebhookUpdate(
    { message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: '/mute claude 30m' } },
    { stats, limits, config: bnConfig, muteUntilByProvider: initialMute, nowMs }
  );
  assert.equal(Object.keys(initialMute).length, 0);
  assert.equal(muted.nextMuteUntilByProvider.claude, nowMs + (30 * 60_000));
  assert.match(muted.replyHtml, /মিউট করা হয়েছে/);

  const muted2 = handleTelegramWebhookUpdate(
    { message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: '/mute codex 2h' } },
    { stats, limits, config: baseConfig, muteUntilByProvider: muted.nextMuteUntilByProvider, nowMs }
  );
  assert.equal(muted2.nextMuteUntilByProvider.codex, nowMs + (2 * 3_600_000));

  const unmutedOne = handleTelegramWebhookUpdate(
    { message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: '/unmute claude' } },
    { stats, limits, config: baseConfig, muteUntilByProvider: muted2.nextMuteUntilByProvider, nowMs }
  );
  assert.equal(unmutedOne.nextMuteUntilByProvider.claude, undefined);
  assert.ok(unmutedOne.nextMuteUntilByProvider.codex > nowMs);

  const unmutedAll = handleTelegramWebhookUpdate(
    { message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: '/unmute all' } },
    { stats, limits, config: baseConfig, muteUntilByProvider: unmutedOne.nextMuteUntilByProvider, nowMs }
  );
  assert.deepEqual(unmutedAll.nextMuteUntilByProvider, {});

  // registerTelegramBotWebhook calls setWebhook + setMyCommands and redacts secrets
  const regCalls = [];
  const regOk = await registerTelegramBotWebhook({
    botToken: VALID_BOT_TOKEN,
    webhookUrl: 'https://hub.example.com/api/telegram/webhook',
    secretToken: 'my_super_secret_header_token',
    fetch: async (url, init) => {
      regCalls.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: true, status: 200, async text() { return '{"ok":true}'; } };
    }
  });
  assert.equal(regOk.ok, true);
  assert.equal(regOk.webhookOk, true);
  assert.equal(regOk.commandsOk, true);
  assert.equal(regCalls.length, 2);
  assert.equal(regCalls[0].body.secret_token, 'my_super_secret_header_token');
  assert.deepEqual(regCalls[0].body.allowed_updates, ['message', 'callback_query']);
  assert.deepEqual(regCalls[1].body.commands, TELEGRAM_BOT_COMMANDS);
  assert.doesNotMatch(regOk.diagnostics.join('\n'), /AAHdqTcv|my_super_secret_header_token/);

  // Failed webhook registration scrubs bot token from thrown error
  const regFail = await registerTelegramBotWebhook({
    botToken: VALID_BOT_TOKEN,
    webhookUrl: 'https://hub.example.com/api/telegram/webhook',
    secretToken: 'secret_xyz_99',
    fetch: async (url) => {
      throw new Error(`network fail at ${url} with secret_xyz_99`);
    }
  });
  assert.equal(regFail.ok, false);
  assert.doesNotMatch(`${regFail.error}\n${regFail.diagnostics.join('\n')}`, /AAHdqTcv|secret_xyz_99/);
});

test('dispatcher enforces quietHours (silent & suppress), mutedUntilByProvider, budget/digest delivery, and secret-free alert history ring buffer', async () => {
  const history = [];
  let currentMs = Date.parse('2026-12-24T02:00:00.000Z'); // 02:00 UTC
  const desktopCalls = [];
  const fetchCalls = [];
  let tempMutes = {};

  const dispatcher = createNotificationDispatcher({
    config: {
      enabled: true,
      timeZone: 'UTC',
      language: 'en',
      notifyOnReset: true,
      budget: { enabled: true, dailyUsd: 10, warningPercent: 80 },
      digest: { enabled: true, frequency: 'daily', hour: 23 },
      quietHours: { enabled: true, start: '01:00', end: '07:00', mode: 'silent' },
      desktopEnabled: true,
      telegramEnabled: true,
      webhookEnabled: true,
      telegram: { chatIds: ['123456789'], disableNotification: false },
      webhook: { url: 'https://hooks.example.com/alerts', retries: 0 }
    },
    secrets: {
      notifyTelegramBotToken: VALID_BOT_TOKEN,
      notifyWebhookBearerToken: 'super-secret-wh-bearer'
    },
    now: () => currentMs,
    mutedUntilByProvider: () => tempMutes,
    onDesktopNotify: async (payload) => {
      desktopCalls.push(payload);
      return { ok: true };
    },
    onHistoryRecord: (entry) => {
      history.push(entry);
    },
    fetch: async (url, init) => {
      fetchCalls.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: true, status: 200, async text() { return '{"ok":true}'; } };
    }
  });

  const resetEvent = buildResetEvent({
    cycleKey: 'claude:acct-1:session:5-hour@2026-12-24T07:00:00.000Z',
    provider: 'claude',
    accountEmail: 'dev@example.com',
    windowKind: 'session',
    windowLabel: '5-Hour',
    previousUsedPercent: 90,
    currentUsedPercent: 0,
    resetsAt: '2026-12-24T07:00:00.000Z'
  });

  // 1. Quiet hours 'silent' forces silent: true on desktop and disable_notification: true on Telegram
  const silentRes = await dispatcher.dispatchEvents([resetEvent]);
  assert.deepEqual(silentRes.deliveredCycleKeys, [resetEvent.cycleKey]);
  assert.equal(desktopCalls.length, 1);
  assert.equal(desktopCalls[0].silent, true);
  const tgCall = fetchCalls.find((c) => c.url.includes('api.telegram.org'));
  assert.equal(tgCall.body.disable_notification, true);
  assert.equal(history.length, 1);
  assert.equal(history[0].event, 'reset');
  assert.equal(history[0].ok, true);
  assert.doesNotMatch(JSON.stringify(history[0]), /super-secret-wh-bearer|AAHdqTcv/);

  // 2. Quiet hours 'suppress' skips live alerts cleanly without failing delivery
  dispatcher.updateConfig({
    enabled: true,
    timeZone: 'UTC',
    notifyOnReset: true,
    budget: { enabled: true, dailyUsd: 10, warningPercent: 80 },
    quietHours: { enabled: true, start: '01:00', end: '07:00', mode: 'suppress' },
    desktopEnabled: true,
    telegramEnabled: true,
    webhookEnabled: true,
    telegram: { chatIds: ['123456789'] },
    webhook: { url: 'https://hooks.example.com/alerts', retries: 0 }
  });
  const countBeforeSuppress = fetchCalls.length;
  const suppressRes = await dispatcher.dispatchEvents([resetEvent]);
  assert.equal(suppressRes.suppressedByQuietHours, true);
  assert.deepEqual(suppressRes.deliveredCycleKeys, [resetEvent.cycleKey]);
  assert.equal(suppressRes.results[0].suppressed, true);
  assert.equal(suppressRes.results[0].delivered, true);
  assert.equal(fetchCalls.length, countBeforeSuppress);

  // 3. Outside quiet hours (12:00 UTC) + mutedUntilByProvider suppresses claude while active
  currentMs = Date.parse('2026-12-24T12:00:00.000Z');
  tempMutes = { claude: currentMs + 60_000 };
  const mutedRes = await dispatcher.dispatchEvents([resetEvent]);
  assert.equal(mutedRes.results.length, 0);
  assert.equal(fetchCalls.length, countBeforeSuppress);

  // After mute expires, claude delivers normally without silent flag
  currentMs += 120_000;
  const afterMute = await dispatcher.dispatchEvents([resetEvent]);
  assert.equal(afterMute.deliveredCycleKeys.length, 1);
  assert.equal(desktopCalls[desktopCalls.length - 1].silent, undefined);

  // 4. dispatchBudgetEvents delivers budget warning & records history
  const { events: budgetEvents } = evaluateBudgetAlerts(
    { periods: { today: { totalCost: 8.5 } } },
    { enabled: true, dailyUsd: 10, warningPercent: 80 },
    {},
    { nowMs: currentMs, timeZone: 'UTC' }
  );
  const budgetRes = await dispatcher.dispatchBudgetEvents(budgetEvents);
  assert.equal(budgetRes.deliveredCycleKeys.length, 1);
  assert.equal(history[history.length - 1].event, 'budget');
  assert.equal(history[history.length - 1].severity, 'warning');

  // 5. sendDigest delivers to external channels and records history
  const report = buildDigestReport(
    { periods: { today: { totalTokens: 100_000, costUsd: 1.25 }, month: { totalTokens: 500_000, costUsd: 6.5 } } },
    { providers: [] },
    { frequency: 'daily', nowMs: currentMs, timeZone: 'UTC' }
  );
  const digestRes = await dispatcher.sendDigest(report);
  assert.equal(digestRes.ok, true);
  assert.deepEqual(digestRes.activeChannels, ['telegram', 'webhook']);
  assert.equal(history[history.length - 1].event, 'digest');

  // 6. appendAlertHistory ring buffer keeps newest first, caps at maxEntries, and strips secrets defensively
  let ring = [];
  for (let i = 1; i <= 55; i += 1) {
    ring = appendAlertHistory(ring, {
      id: `evt-${i}`,
      title: `Alert ${i}`,
      botToken: 'SECRET_BOT_TOKEN',
      smtpPassword: 'SECRET_PASSWORD',
      nested: { apiKey: 'SECRET_KEY', ok: true }
    });
  }
  assert.equal(ring.length, 50);
  assert.equal(ring[0].id, 'evt-55');
  assert.equal(ring[49].id, 'evt-6');
  assert.doesNotMatch(JSON.stringify(ring), /SECRET_BOT_TOKEN|SECRET_PASSWORD|SECRET_KEY/);
  assert.equal(ring[0].nested.ok, true);
});
