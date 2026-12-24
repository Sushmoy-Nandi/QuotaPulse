'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  buildRotationPlan,
  formatClockTime,
  formatShiftRange
} = require('../../src/shared/rotationPlanner');
const advisors = require('../../src/shared/notifications/advisors');
const { handleTelegramWebhookUpdate } = require('../../src/shared/notifications/telegramBot');
const { renderMobileDashboardHtml } = require('../../src/shared/hub/mobileDashboard');
const { runCli } = require('../../bin/quotapulse');

const ROOT = path.resolve(__dirname, '..', '..');

test('buildRotationPlan generates zero-downtime multi-account shift map (AG #1 -> Codex -> AG #2)', () => {
  const nowMs = Date.parse('2026-12-24T10:00:00.000Z');
  const limits = {
    providers: [
      {
        provider: 'antigravity',
        status: 'ok',
        accountKey: 'ag-1',
        accountEmail: 'ag1@gmail.com',
        windows: [{ kind: 'session', label: 'Gemini 5-hour', usedPercent: 0 }]
      },
      {
        provider: 'codex',
        status: 'ok',
        accountKey: 'codex-1',
        accountEmail: 'me@codex.dev',
        windows: [{ kind: 'session', label: '5-hour', usedPercent: 0 }]
      },
      {
        provider: 'antigravity',
        status: 'ok',
        accountKey: 'ag-2',
        accountEmail: 'ag2@gmail.com',
        windows: [{ kind: 'session', label: 'Gemini 5-hour', usedPercent: 0 }]
      }
    ]
  };

  const plan = buildRotationPlan(limits, { nowMs, horizonHours: 8, intensity: 'balanced', timeZone: 'UTC' });
  assert.equal(plan.accountCount, 3);
  assert.equal(plan.zeroDowntime, true);
  assert.equal(plan.coveragePercent, 100);
  assert.equal(plan.totalGapMinutes, 0);
  assert.equal(plan.segments.length, 3);
  assert.equal(plan.segments[0].shortLabel, 'AG #1');
  assert.equal(plan.segments[0].timeRange, '10:00–13:00');
  assert.equal(plan.segments[1].shortLabel, 'Codex');
  assert.equal(plan.segments[1].timeRange, '13:00–16:00');
  assert.equal(plan.segments[2].shortLabel, 'AG #2');
  assert.equal(plan.segments[2].timeRange, '16:00–18:00');
  assert.equal(plan.nowAccount.shortLabel, 'AG #1');
  assert.equal(plan.nextSwitch.toShortLabel, 'Codex');
  assert.equal(plan.nextSwitch.atClock, '13:00');
  assert.equal(advisors.buildRotationPlan, buildRotationPlan);
});

test('buildRotationPlan prioritizes expiring quota first to refresh it while working on the backup account', () => {
  const nowMs = Date.parse('2026-12-24T10:00:00.000Z');
  const limits = {
    providers: [
      {
        provider: 'claude',
        status: 'ok',
        accountKey: 'claude-fresh',
        accountEmail: 'fresh@claude.ai',
        windows: [{ kind: 'session', label: '5-hour', usedPercent: 0 }]
      },
      {
        provider: 'codex',
        status: 'ok',
        accountKey: 'codex-expiring',
        accountEmail: 'expiring@codex.dev',
        windows: [{ kind: 'session', label: '5-hour', usedPercent: 50, resetsAt: '2026-12-24T12:00:00.000Z' }]
      }
    ]
  };

  const plan = buildRotationPlan(limits, { nowMs, horizonHours: 6, intensity: 'balanced', timeZone: 'UTC' });
  assert.equal(plan.segments[0].shortLabel, 'Codex', 'should spend soon-to-reset Codex quota before it expires');
  assert.equal(plan.segments[1].shortLabel, 'Claude');
  assert.equal(plan.zeroDowntime, true);
});

test('buildRotationPlan reports exact cooldown gaps and respects exhausted weekly caps', () => {
  const nowMs = Date.parse('2026-12-24T10:00:00.000Z');
  const singleExhausting = {
    providers: [
      {
        provider: 'claude',
        status: 'ok',
        accountKey: 'c-1',
        accountEmail: 'solo@example.com',
        windows: [{ kind: 'session', label: '5-hour', usedPercent: 50, resetsAt: '2026-12-24T14:00:00.000Z' }]
      }
    ]
  };
  const gapPlan = buildRotationPlan(singleExhausting, { nowMs, horizonHours: 6, intensity: 'balanced', timeZone: 'UTC' });
  assert.equal(gapPlan.zeroDowntime, false);
  assert.ok(gapPlan.totalGapMinutes > 0);
  assert.equal(gapPlan.segments[0].kind, 'shift');
  assert.equal(gapPlan.segments[1].kind, 'gap');
  assert.equal(gapPlan.segments[2].kind, 'shift', 'resumes cleanly after 14:00 reset');
  assert.equal(gapPlan.segments[2].startClock, '14:00');

  // Exhausted weekly window blocks short session until weekly reset
  const weeklyBlocked = {
    providers: [
      {
        provider: 'claude',
        status: 'ok',
        accountKey: 'c-blocked',
        accountEmail: 'blocked@example.com',
        windows: [
          { kind: 'session', label: '5-hour', usedPercent: 10, resetsAt: '2026-12-24T13:00:00.000Z' },
          { kind: 'weekly', label: 'Weekly', usedPercent: 100, resetsAt: '2026-12-24T16:00:00.000Z' }
        ]
      }
    ]
  };
  const blockedPlan = buildRotationPlan(weeklyBlocked, { nowMs, horizonHours: 8, intensity: 'balanced', timeZone: 'UTC' });
  assert.equal(blockedPlan.segments[0].kind, 'gap');
  assert.equal(blockedPlan.segments[0].timeRange, '10:00–16:00');
  assert.equal(blockedPlan.segments[1].kind, 'shift');
  assert.equal(blockedPlan.segments[1].startClock, '16:00');
});

test('Telegram /plan command and cmd:plan callback return localized shift maps', () => {
  const nowMs = Date.parse('2026-12-24T10:00:00.000Z');
  const limits = {
    providers: [
      {
        provider: 'antigravity',
        status: 'ok',
        accountEmail: 'ag1@gmail.com',
        windows: [{ kind: 'session', label: 'Gemini 5-hour', usedPercent: 0, resetsAt: '2026-12-24T15:00:00.000Z' }]
      },
      {
        provider: 'codex',
        status: 'ok',
        accountEmail: 'me@codex.dev',
        windows: [{ kind: 'session', label: '5-hour', usedPercent: 0, resetsAt: '2026-12-24T15:00:00.000Z' }]
      }
    ]
  };

  const enRes = handleTelegramWebhookUpdate({
    message: { from: { id: 123456 }, chat: { id: 123456, type: 'private' }, text: '/plan 8h' }
  }, {
    limits,
    config: { language: 'en', timeZone: 'UTC', telegram: { chatIds: ['123456'], commandsEnabled: true } },
    nowMs
  });
  assert.equal(enRes.handled, true);
  assert.equal(enRes.command, 'plan');
  assert.match(enRes.replyHtml, /Zero-Downtime Shift Map \(8h\)/);
  assert.match(enRes.replyHtml, /10:00–13:00/);
  assert.match(enRes.replyHtml, /ag1@gmail\.com/);

  const bnCb = handleTelegramWebhookUpdate({
    callback_query: {
      id: 'cbq-plan',
      from: { id: 123456 },
      data: 'cmd:plan',
      message: { chat: { id: 123456, type: 'private' } }
    }
  }, {
    limits,
    config: { language: 'bn', timeZone: 'Asia/Dhaka', telegram: { chatIds: ['123456'], commandsEnabled: true } },
    nowMs
  });
  assert.equal(bnCb.handled, true);
  assert.equal(bnCb.callbackQueryId, 'cbq-plan');
  assert.match(bnCb.replyHtml, /জিরো-ডাউনটাইম শিফট ম্যাপ/);
  assert.match(bnCb.replyHtml, /বিরতিহীন শিফট/);
});

test('quotapulse plan CLI outputs formatted shift map and structured JSON', async () => {
  const nowMs = Date.parse('2026-12-24T10:00:00.000Z');
  const mockStats = {
    periods: { today: { totalTokens: 100_000, costUsd: 1.2 }, month: { totalTokens: 500_000, costUsd: 5.0 } },
    limits: {
      providers: [
        {
          provider: 'antigravity',
          status: 'ok',
          accountEmail: 'ag1@gmail.com',
          windows: [{ kind: 'session', label: 'Gemini 5-hour', usedPercent: 0, resetsAt: '2026-12-24T15:00:00.000Z' }]
        },
        {
          provider: 'codex',
          status: 'ok',
          accountEmail: 'me@codex.dev',
          windows: [{ kind: 'session', label: '5-hour', usedPercent: 0 }]
        }
      ]
    }
  };
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => mockStats });
  const env = { TOKEN_MONITOR_HUB_URL: 'https://hub.example', TOKEN_MONITOR_SECRET: 'shh' };

  const textRes = await runCli(['plan', '--hours', '8', '--timezone', 'UTC'], { env, fetchImpl, color: false, nowMs });
  assert.equal(textRes.code, 0);
  assert.match(textRes.output, /Zero-Downtime Rotation Planner \(8h, balanced\)/);
  assert.match(textRes.output, /10:00–13:00 AG/);
  assert.match(textRes.output, /13:00–16:00 Codex/);
  assert.match(textRes.output, /16:00–18:00 AG/);

  const jsonRes = await runCli(['plan', '--hours', '8', '--json', '--timezone', 'UTC'], { env, fetchImpl, color: false, nowMs });
  assert.equal(jsonRes.code, 0);
  const parsed = JSON.parse(jsonRes.output);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.plan.zeroDowntime, true);
  assert.equal(formatClockTime(nowMs, 'UTC'), '10:00');
  assert.equal(formatShiftRange(nowMs, nowMs + 3 * 3_600_000, 'UTC'), '10:00–13:00');
});

test('Mobile PWA and Desktop renderers wire Zero-Downtime Rotation Planner cleanly', () => {
  const html = renderMobileDashboardHtml();
  assert.match(html, /id="rotation-body"/);
  assert.match(html, /id="rotation-12-btn"/);
  assert.match(html, /buildRotationPlan/);
  assert.doesNotMatch(html, /\.innerHTML\s*=/);

  const dashHtml = fs.readFileSync(path.join(ROOT, 'src/electron/renderer/dashboard.html'), 'utf8');
  assert.match(dashHtml, /id="dashRotationPanel"/);
  assert.match(dashHtml, /rotationPlanner\.js/);

  const widgetHtml = fs.readFileSync(path.join(ROOT, 'src/electron/renderer/index.html'), 'utf8');
  assert.match(widgetHtml, /id="rotationPlannerPanel"/);
  assert.match(widgetHtml, /rotationPlanner\.js/);
});
