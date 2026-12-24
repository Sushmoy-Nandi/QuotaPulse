'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  buildResetTimeline,
  buildWeeklyCodingInsights
} = require('../../src/shared/notifications/advisors');
const { validateWebhookUrl } = require('../../src/shared/notifications/config');
const { createTelegramSender } = require('../../src/shared/notifications/telegram');
const {
  answerTelegramCallbackQuery,
  buildAlertInlineKeyboard,
  buildReplyInlineKeyboard,
  handleTelegramWebhookUpdate,
  registerTelegramBotWebhook
} = require('../../src/shared/notifications/telegramBot');
const { renderMobileDashboardHtml } = require('../../src/shared/hub/mobileDashboard');
const { runCli } = require('../../bin/quotapulse');

const ROOT = path.resolve(__dirname, '..', '..');

test('Telegram inline alert keyboard highlights Best Available backup account and mute action', () => {
  const kbEn = buildAlertInlineKeyboard({
    provider: 'antigravity',
    bestAlternate: { accountDisplay: 'backup@gmail.com', remainingPercent: 85 }
  }, { locale: 'en' });
  assert.equal(kbEn.inline_keyboard.length, 2);
  assert.match(kbEn.inline_keyboard[0][0].text, /Best: backup@gmail\.com \(85% left\)/);
  assert.equal(kbEn.inline_keyboard[0][0].callback_data, 'cmd:status');
  assert.deepEqual(
    kbEn.inline_keyboard[1].map((b) => b.callback_data),
    ['cmd:status', 'cmd:next', 'mute:antigravity:2h']
  );

  const kbBn = buildAlertInlineKeyboard({
    provider: 'codex',
    bestAlternate: { accountDisplay: 'alt@gmail.com', remainingPercent: 90 }
  }, { locale: 'bn' });
  assert.match(kbBn.inline_keyboard[0][0].text, /সেরা: alt@gmail\.com \(90% বাকি\)/);
  assert.equal(kbBn.inline_keyboard[1][2].callback_data, 'mute:codex:2h');
});

test('Telegram webhook handles authorized callback_query buttons and rejects unauthorized chats', () => {
  const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
  const config = {
    telegram: { chatIds: ['2083285237'], commandsEnabled: true },
    language: 'en',
    timeZone: 'Asia/Dhaka'
  };
  const limits = {
    providers: [{
      provider: 'claude',
      status: 'ok',
      accountEmail: 'me@example.com',
      windows: [{ kind: 'session', label: '5-hour', usedPercent: 100, resetsAt: '2026-12-24T15:00:00.000Z' }]
    }]
  };

  const muteRes = handleTelegramWebhookUpdate({
    callback_query: {
      id: 'cbq-123',
      from: { id: 2083285237 },
      data: 'mute:claude:2h',
      message: { chat: { id: 2083285237, type: 'private' } }
    }
  }, { limits, config, muteUntilByProvider: {}, nowMs });

  assert.equal(muteRes.handled, true);
  assert.equal(muteRes.authorized, true);
  assert.equal(muteRes.callbackQueryId, 'cbq-123');
  assert.equal(muteRes.nextMuteUntilByProvider.claude, nowMs + 2 * 3_600_000);
  assert.ok(Array.isArray(muteRes.replyMarkup?.inline_keyboard));
  assert.ok(muteRes.replyMarkup.inline_keyboard.some((row) => row.some((b) => b.callback_data === 'unmute:all')));

  const unauthRes = handleTelegramWebhookUpdate({
    callback_query: {
      id: 'cbq-evil',
      from: { id: 999999999 },
      data: 'cmd:status',
      message: { chat: { id: 999999999, type: 'private' } }
    }
  }, { limits, config, muteUntilByProvider: {}, nowMs });

  assert.equal(unauthRes.handled, false);
  assert.equal(unauthRes.authorized, false);

  const unauthActorInGroup = handleTelegramWebhookUpdate({
    callback_query: {
      id: 'cbq-group-stranger',
      from: { id: 999999999 },
      data: 'mute:claude:2h',
      message: { chat: { id: -100123456, type: 'supergroup' } }
    }
  }, {
    limits,
    config: { ...config, telegram: { chatIds: ['2083285237', '-100123456'], commandsEnabled: true } },
    muteUntilByProvider: {},
    nowMs
  });
  assert.equal(unauthActorInGroup.handled, false);
  assert.equal(unauthActorInGroup.authorized, false);
});

test('Telegram sender forwards reply_markup and webhook setup subscribes to callback_query', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };

  const token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456';
  const sender = createTelegramSender({ chatIds: ['2083285237'] }, { fetch: mockFetch, botToken: token });
  const replyMarkup = buildReplyInlineKeyboard('status', 'en');
  const sendRes = await sender.send({ text: 'Quota', html: '<b>Quota</b>', replyMarkup });
  assert.equal(sendRes.ok, true);
  assert.deepEqual(calls[0].body.reply_markup, replyMarkup);

  const regRes = await registerTelegramBotWebhook({
    fetch: mockFetch,
    botToken: token,
    webhookUrl: 'https://example.workers.dev/api/telegram/webhook',
    secretToken: 'abcdef1234567890'
  });
  assert.equal(regRes.ok, true);
  assert.deepEqual(calls[1].body.allowed_updates, ['message', 'callback_query']);

  const cbRes = await answerTelegramCallbackQuery({
    fetch: mockFetch,
    botToken: token,
    callbackQueryId: 'cbq-99',
    text: 'Muted!'
  });
  assert.equal(cbRes.ok, true);
  assert.equal(calls[3].body.callback_query_id, 'cbq-99');
  assert.equal(calls[3].body.text, 'Muted!');
});

test('buildResetTimeline sorts next-24h windows and excludes expired/distant/credit windows', () => {
  const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
  const timeline = buildResetTimeline({
    providers: [
      {
        provider: 'antigravity',
        status: 'ok',
        accountEmail: 'a@gmail.com',
        windows: [
          { kind: 'session', label: 'Gemini 5h', usedPercent: 100, resetsAt: '2026-12-24T14:00:00.000Z' },
          { kind: 'weekly', label: 'Weekly', usedPercent: 20, resetsAt: '2026-12-28T12:00:00.000Z' }
        ]
      },
      {
        provider: 'codex',
        status: 'ok',
        accountEmail: 'b@gmail.com',
        windows: [
          { kind: 'session', label: '5-hour', usedPercent: 85, resetsAt: '2026-12-24T13:00:00.000Z' },
          { kind: 'billing', label: 'Credits', metric: 'credits', usedPercent: 10, resetsAt: '2026-12-24T15:00:00.000Z' }
        ]
      }
    ]
  }, { nowMs, horizonHours: 24 });

  assert.equal(timeline.length, 2);
  assert.equal(timeline[0].provider, 'codex');
  assert.equal(timeline[0].status, 'warning');
  assert.equal(timeline[0].resetsInMinutes, 60);
  assert.equal(timeline[1].provider, 'antigravity');
  assert.equal(timeline[1].status, 'exhausted');
  assert.equal(timeline[1].resetsInMinutes, 120);
});

test('buildWeeklyCodingInsights computes 7-day totals, cache savings, top tool/model, and peak hours', () => {
  const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
  const stats = {
    periods: {
      week: {
        totalTokens: 5_000_000,
        input: 1_000_000,
        cacheRead: 3_000_000,
        costUsd: 12.5,
        sessions: {
          s1: { lastActivityAt: '2026-12-23T21:15:00.000Z', totalTokens: 800_000 },
          s2: { lastActivityAt: '2026-12-23T22:30:00.000Z', totalTokens: 900_000 }
        }
      }
    }
  };
  const history = {
    daily: [
      { date: '2026-12-23', tokens: 2_000_000, cost: 5.0, perClient: { claude: { tokens: 1_500_000, cost: 4 } }, perModel: { 'claude-sonnet-4': { tokens: 1_500_000, cost: 4 } } },
      { date: '2026-12-24', tokens: 3_000_000, cost: 7.5, perClient: { claude: { tokens: 2_500_000, cost: 6 } }, perModel: { 'claude-sonnet-4': { tokens: 2_500_000, cost: 6 } } }
    ]
  };
  const insights = buildWeeklyCodingInsights(stats, history, { nowMs, timeZone: 'UTC' });
  assert.equal(insights.weekTokens, 5_000_000);
  assert.equal(insights.weekCostUsd, 12.5);
  assert.equal(insights.activeDays, 2);
  assert.equal(insights.topTool.id, 'claude');
  assert.equal(insights.topModel.model, 'claude-sonnet-4');
  assert.equal(insights.cacheHitRatePercent, 75);
  assert.ok(insights.estimatedCacheSavingsUsd > 0);
  assert.equal(insights.peakHoursLabel, '8 PM – 11 PM');
});

test('quotapulse CLI renders status, compact, json, next, and today from Hub stats', async () => {
  const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
  const mockStats = {
    periods: {
      today: { totalTokens: 1_250_000, costUsd: 4.5, clients: { claude: 1_000_000 }, clientCosts: { claude: 4.0 }, models: { 'claude-sonnet-4': 1_000_000 } },
      month: { totalTokens: 25_000_000, costUsd: 88.2 }
    },
    limits: {
      providers: [{
        provider: 'antigravity',
        status: 'ok',
        accountEmail: 'dev@gmail.com',
        windows: [{ kind: 'session', label: 'Gemini 5h', usedPercent: 30, resetsAt: '2026-12-24T15:00:00.000Z' }]
      }]
    }
  };
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => mockStats });
  const env = { TOKEN_MONITOR_HUB_URL: 'https://hub.example.workers.dev', TOKEN_MONITOR_SECRET: 'secret' };

  const statusRes = await runCli(['status'], { env, fetchImpl, color: false, nowMs });
  assert.equal(statusRes.code, 0);
  assert.match(statusRes.output, /QuotaPulse/);
  assert.match(statusRes.output, /Antigravity/);
  assert.match(statusRes.output, /70% left/);

  const compactRes = await runCli(['status', '--compact'], { env, fetchImpl, color: false, nowMs });
  assert.equal(compactRes.code, 0);
  assert.match(compactRes.output, /^QP 1\.25M \(\$4\.50\) \| Antigravity 70%/);

  const nextRes = await runCli(['next'], { env, fetchImpl, color: false, nowMs });
  assert.equal(nextRes.code, 0);
  assert.match(nextRes.output, /Next 24h Reset Timeline/);
  assert.match(nextRes.output, /3h/);

  const jsonRes = await runCli(['today', '--json'], { env, fetchImpl, color: false, nowMs });
  assert.equal(jsonRes.code, 0);
  const parsed = JSON.parse(jsonRes.output);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.report.today.totalTokens, 1_250_000);
});

test('Security audit hardening: PWA v2 controls, CSP headers, SSRF metadata blocks, updater fix, and release workflow safety', () => {
  const html = renderMobileDashboardHtml();
  assert.match(html, /id="lang-toggle-btn"/);
  assert.match(html, /id="timeline-list"/);
  assert.match(html, /id="weekly-chart"/);
  assert.match(html, /id="remote-quiet-btn"/);
  assert.match(html, /id="remote-digest-btn"/);
  assert.match(html, /id="remote-mute-chips"/);
  assert.doesNotMatch(html, /\.innerHTML\s*=/);

  const workerSrc = fs.readFileSync(path.join(ROOT, 'worker/src/index.js'), 'utf8');
  assert.match(workerSrc, /content-security-policy/);
  assert.match(workerSrc, /x-frame-options/);
  assert.match(workerSrc, /MAX_TELEGRAM_WEBHOOK_BYTES/);
  assert.match(workerSrc, /\/api\/notifications\/mutes/);

  const hubSrc = fs.readFileSync(path.join(ROOT, 'src/hub/server.js'), 'utf8');
  assert.match(hubSrc, /content-security-policy/);
  assert.match(hubSrc, /\/api\/notifications\/mutes/);

  assert.equal(validateWebhookUrl('https://metadata.tencentyun.com/latest').ok, false);
  assert.equal(validateWebhookUrl('https://metadata.digitalocean.com/metadata/v1').ok, false);

  const releaseYml = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
  assert.match(releaseYml, /INPUT_TAG:\s*\$\{\{\s*inputs\.tag\s*\}\}/);
  assert.doesNotMatch(releaseYml, /TAG="\$\{\{\s*inputs\.tag\s*\}\}"/);

  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/electron/main.js'), 'utf8');
  assert.match(mainSrc, /NATIVE_CHECK_TIMEOUT_MS/);
  assert.match(mainSrc, /if \(appUpdateCheckPromise === checkTask\) appUpdateCheckPromise = null;\s*sendAppUpdatePush\(\);/);
});
