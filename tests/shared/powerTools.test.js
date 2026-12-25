'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { runCli } = require('../../bin/quotapulse');
const { buildClockStrategy, formatHourAmPm } = require('../../src/shared/clockOptimizer');
const { profileGitCommits } = require('../../src/shared/gitCommitProfiler');
const { buildHandoffCapsule, isSensitiveFilePath, scrubSecrets } = require('../../src/shared/handoffCapsule');
const {
  MCP_TOOLS,
  createMcpHandler,
  evaluateBudgetSafety,
  mcpClientConfigSnippet,
  startStdioMcpServer
} = require('../../src/shared/mcpServer');
const { formatResetDesktopNotification, formatResetTelegramMessage } = require('../../src/shared/notifications/payload');
const { handleTelegramWebhookUpdate } = require('../../src/shared/notifications/telegramBot');
const { emptyRunawayGuardState, evaluateRunawayBurn } = require('../../src/shared/runawayGuard');
const { renderPublicBadgeSvg, renderPulseCardSvg, renderWrappedCardSvg } = require('../../src/shared/svgCard');

function sampleLimits() {
  return {
    providers: [
      {
        provider: 'antigravity',
        accountKey: 'ag-1',
        accountEmail: 'ag1@example.com',
        accountLabel: 'Pro',
        status: 'ok',
        windows: [
          { kind: 'session', label: 'Gemini 5-hour', usedPercent: 85, resetsAt: '2026-12-25T18:00:00.000Z', windowMinutes: 300 },
          { kind: 'weekly', label: 'Gemini weekly', usedPercent: 10, resetsAt: '2026-12-30T12:00:00.000Z', windowMinutes: 10080 }
        ]
      },
      {
        provider: 'antigravity',
        accountKey: 'ag-2',
        accountEmail: 'ag2@example.com',
        accountLabel: 'Pro',
        status: 'ok',
        windows: [
          { kind: 'session', label: 'Gemini 5-hour', usedPercent: 0, resetsAt: null, windowMinutes: 300 },
          { kind: 'weekly', label: 'Gemini weekly', usedPercent: 5, resetsAt: '2026-12-30T12:00:00.000Z', windowMinutes: 10080 }
        ]
      }
    ]
  };
}

function sampleStats() {
  return {
    deviceCount: 2,
    periods: {
      today: {
        totalTokens: 3_500_000,
        costUsd: 4.25,
        input: 600_000,
        cacheRead: 2_400_000,
        byClient: [{ client: 'antigravity', totalTokens: 3_500_000, costUsd: 4.25 }],
        byModel: [{ model: 'gemini-4-neon', totalTokens: 3_500_000, costUsd: 4.25 }]
      },
      month: {
        totalTokens: 48_000_000,
        costUsd: 62.5,
        input: 8_000_000,
        cacheRead: 36_000_000,
        byClient: [{ client: 'antigravity', totalTokens: 30_000_000, costUsd: 40 }, { client: 'codex', totalTokens: 18_000_000, costUsd: 22.5 }],
        byModel: [
          { model: 'gemini-4-neon', totalTokens: 28_000_000, costUsd: 38 },
          { model: 'gpt-5-codex', totalTokens: 18_000_000, costUsd: 22.5 }
        ]
      }
    },
    limits: sampleLimits()
  };
}

// 1. Local Read-Only MCP Server
test('MCP server handles initialize, tools/list, and all 5 quota-aware tools', async () => {
  const nowMs = Date.parse('2026-12-25T15:00:00.000Z');
  const handler = createMcpHandler({
    resolveStats: async () => ({ stats: sampleStats(), timeZone: 'Asia/Dhaka' }),
    now: () => nowMs
  });

  const init = await handler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(init.result.serverInfo.name, 'quotapulse-mcp');

  const list = await handler.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.result.tools.length, MCP_TOOLS.length);

  const statusRes = await handler.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_quota_status', arguments: {} } });
  assert.equal(statusRes.result.structuredContent.accountCount, 2);

  const safetyRes = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'check_budget_safety', arguments: { taskSize: 'heavy', modelFamily: 'gemini' } }
  });
  assert.equal(safetyRes.result.structuredContent.verdict, 'switch_recommended');
  assert.match(safetyRes.result.structuredContent.guidance, /15% left/);

  const clockRes = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'get_clock_strategy', arguments: { workStartHour: 10, workEndHour: 24 } }
  });
  assert.equal(clockRes.result.structuredContent.accountCount, 2);
  assert.ok(clockRes.result.structuredContent.capacityMultiplier >= 1.1);

  const unknown = await handler.handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'delete_all' } });
  assert.equal(unknown.error.code, -32601);

  assert.match(mcpClientConfigSnippet(), /"quotapulse"/);
});

test('MCP stdio server responds to both NDJSON and Content-Length framing', async () => {
  const stdin = new EventEmitter();
  const written = [];
  const stdout = { write: (chunk) => written.push(String(chunk)) };
  const server = startStdioMcpServer({
    resolveStats: async () => ({ stats: sampleStats(), timeZone: 'UTC' }),
    stdin,
    stdout
  });

  stdin.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' })}\n`));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(JSON.parse(written[0]).id, 10);
  server.stop();

  const stdin2 = new EventEmitter();
  const written2 = [];
  const server2 = startStdioMcpServer({
    resolveStats: async () => ({ stats: sampleStats(), timeZone: 'UTC' }),
    stdin: stdin2,
    stdout: { write: (chunk) => written2.push(String(chunk)) }
  });
  const body = JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' });
  stdin2.emit('data', Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`));
  await new Promise((r) => setTimeout(r, 20));
  assert.match(written2[0], /^Content-Length: \d+\r\n\r\n/);
  assert.ok(written2[0].includes('"id":11'));
  server2.stop();
});

test('evaluateBudgetSafety advises throttle_or_wait when all accounts are critically low', () => {
  const tight = {
    limits: {
      providers: [{
        provider: 'antigravity',
        accountEmail: 'solo@example.com',
        status: 'ok',
        windows: [{ kind: 'session', label: 'Gemini 5-hour', usedPercent: 92, resetsAt: '2026-12-25T18:00:00.000Z' }]
      }]
    }
  };
  const res = evaluateBudgetSafety(tight, { taskSize: 'heavy' });
  assert.equal(res.verdict, 'throttle_or_wait');
});

// 2. Runaway Loop / AFK Burn Guardrail
test('runawayGuard stays silent on normal burn, triggers on AFK/rapid drop, and honors cooldown', () => {
  const t0 = Date.parse('2026-12-25T15:00:00.000Z');
  const makeLimits = (used) => ({
    providers: [{
      provider: 'antigravity',
      accountKey: 'ag-1',
      accountEmail: 'ag1@example.com',
      status: 'ok',
      windows: [{ kind: 'session', label: 'Gemini 5-hour', usedPercent: used, resetsAt: '2026-12-25T19:00:00.000Z' }]
    }]
  });

  // Seed at 20%
  let res = evaluateRunawayBurn({ limits: makeLimits(20), state: emptyRunawayGuardState(), options: { nowMs: t0 } });
  assert.equal(res.events.length, 0);

  // Small normal bump (+5% in 4m) -> quiet
  res = evaluateRunawayBurn({ limits: makeLimits(25), state: res.nextState, options: { nowMs: t0 + 4 * 60_000 } });
  assert.equal(res.events.length, 0);

  // Sudden AFK runaway jump (+18% total within 7m while idle 4m) -> triggers!
  res = evaluateRunawayBurn({
    limits: makeLimits(38),
    state: res.nextState,
    options: { nowMs: t0 + 7 * 60_000, idleSeconds: 240 }
  });
  assert.equal(res.events.length, 1);
  assert.equal(res.events[0].event, 'runaway_burn');
  assert.match(res.events[0].windowLabel, /\(AFK\)/);

  // Formatters handle runaway_burn cleanly in English and Bangla
  const tgEn = formatResetTelegramMessage(res.events[0], { language: 'en' });
  const tgBn = formatResetTelegramMessage(res.events[0], { language: 'bn' });
  const desk = formatResetDesktopNotification(res.events[0], { language: 'en' });
  assert.match(tgEn.text, /Runaway/i);
  assert.match(tgBn.text, /রানঅ্যাওয়ে|অস্বাভাবিক/);
  assert.match(desk.title, /Runaway/i);

  // Immediate repeat inside 30m cooldown -> suppressed
  const dup = evaluateRunawayBurn({
    limits: makeLimits(65),
    state: res.nextState,
    options: { nowMs: t0 + 9 * 60_000, idleSeconds: 300 }
  });
  assert.equal(dup.events.length, 0);
});

// 3 & 4. Switch Handoff Capsule + Git Commit x Token Profiler (real temp git repo)
test('handoffCapsule scrubs secrets/env files and gitCommitProfiler correlates commits with sessions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-git-test-'));
  try {
    const git = (args, extraEnv = {}) => execFileSync('git', args, {
      cwd: tmpDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test Dev',
        GIT_AUTHOR_EMAIL: 'dev@example.com',
        GIT_COMMITTER_NAME: 'Test Dev',
        GIT_COMMITTER_EMAIL: 'dev@example.com',
        ...extraEnv
      }
    });

    git(['init']);
    fs.writeFileSync(path.join(tmpDir, 'app.js'), 'const x = 1;\n', 'utf8');
    git(['add', 'app.js']);
    git(['commit', '-m', 'feat: initial commit'], {
      GIT_AUTHOR_DATE: '2026-12-25T12:00:00Z',
      GIT_COMMITTER_DATE: '2026-12-25T12:00:00Z'
    });

    fs.writeFileSync(path.join(tmpDir, 'app.js'), 'const x = 1;\nconst y = 2;\nconst token = "GOCSPX-1234567890abcdef1234567890";\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.env'), 'SECRET_KEY=super-secret-value\n', 'utf8');

    assert.equal(isSensitiveFilePath('.env'), true);
    assert.equal(isSensitiveFilePath('certs/server.pem'), true);
    assert.equal(isSensitiveFilePath('src/app.js'), false);
    assert.doesNotMatch(scrubSecrets('api_key="sk-1234567890abcdefghijklmno"'), /sk-123456/);

    const capsule = buildHandoffCapsule({
      cwd: tmpDir,
      limits: sampleLimits(),
      taskNote: 'Finish refactoring auth middleware'
    });
    assert.equal(capsule.isGitRepo, true);
    assert.equal(capsule.omittedSensitiveCount, 1);
    assert.equal(capsule.changedFileCount, 1);
    assert.match(capsule.prompt, /Finish refactoring auth middleware/);
    assert.match(capsule.prompt, /\[REDACTED\]/);
    assert.doesNotMatch(capsule.prompt, /GOCSPX-1234567890/);
    assert.doesNotMatch(capsule.prompt, /super-secret-value/);
    assert.match(capsule.prompt, /ag2@example\.com/);

    // Commit app.js change at 14:00Z and correlate with a session between 13:00Z and 13:50Z
    git(['add', 'app.js']);
    git(['commit', '-m', 'feat: add y helper'], {
      GIT_AUTHOR_DATE: '2026-12-25T14:00:00Z',
      GIT_COMMITTER_DATE: '2026-12-25T14:00:00Z'
    });

    const statsWithSessions = {
      periods: {
        allTime: {
          sessions: [{
            sessionId: 'sess-1',
            client: 'antigravity',
            startedAt: '2026-12-25T13:00:00Z',
            lastUsedAt: '2026-12-25T13:50:00Z',
            totalTokens: 1_200_000,
            costUsd: 2.4
          }]
        }
      }
    };
    const profiled = profileGitCommits({ cwd: tmpDir, stats: statsWithSessions, limit: 10 });
    assert.equal(profiled.isGitRepo, true);
    assert.equal(profiled.commits.length, 2);
    assert.equal(profiled.commits[0].subject, 'feat: add y helper');
    assert.equal(profiled.commits[0].tokens, 1_200_000);
    assert.equal(profiled.commits[0].costUsd, 2.4);
    assert.equal(profiled.hotspots[0].path, 'app.js');
    assert.equal(profiled.hotspots[0].touches, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// 5. 5-Hour Rolling Clock Optimizer + Telegram /clock
test('clockOptimizer computes staggered prime times, overnight wrap, and Telegram /clock reply', () => {
  assert.equal(formatHourAmPm(0), '12:00 AM');
  assert.equal(formatHourAmPm(14.5), '2:30 PM');

  const strat = buildClockStrategy(sampleLimits(), {
    nowMs: Date.parse('2026-12-25T08:00:00Z'),
    workStartHour: 10,
    workEndHour: 2,
    timeZone: 'Asia/Dhaka'
  });
  assert.equal(strat.workday.wrapsMidnight, true);
  assert.equal(strat.workday.durationHours, 16);
  assert.equal(strat.accountCount, 2);
  assert.ok(strat.capacityMultiplier > 1);
  assert.equal(strat.schedule[0].primeLabel, '8:00 AM');

  const tg = handleTelegramWebhookUpdate({
    update_id: 99,
    message: { from: { id: 12345 }, chat: { id: 12345, type: 'private' }, text: '/clock 10-24' }
  }, {
    limits: sampleLimits(),
    config: { enabled: true, telegramEnabled: true, telegram: { chatIds: ['12345'], commandsEnabled: true }, language: 'en', timeZone: 'Asia/Dhaka' },
    nowMs: Date.parse('2026-12-25T08:00:00Z')
  });
  assert.equal(tg.handled, true);
  assert.equal(tg.command, 'clock');
  assert.match(tg.replyHtml, /5-Hour Clock Strategy/);
  assert.match(tg.replyHtml, /Prime/);
});

// 6. Live GitHub README SVG Cards & CLI subcommands
test('svgCard renders valid XSS-safe dark/light SVG cards without leaking emails', () => {
  const hostileStats = sampleStats();
  hostileStats.periods.month.byModel[0].model = '<script>alert(1)</script>';
  const history = {
    daily: [
      { date: '2026-12-23', tokens: 2_000_000, cost: 2.5 },
      { date: '2026-12-24', tokens: 5_000_000, cost: 6.0 },
      { date: '2026-12-25', tokens: 3_500_000, cost: 4.25 }
    ],
    summary: { currentStreak: 3 }
  };

  const badge = renderPublicBadgeSvg(hostileStats, history);
  const pulseDark = renderPulseCardSvg(hostileStats, history, { theme: 'dark' });
  const pulseLight = renderPulseCardSvg(hostileStats, history, { theme: 'light' });
  const wrapped = renderWrappedCardSvg(hostileStats, history, { theme: 'dark', periodLabel: 'December 2026' });

  for (const svg of [badge, pulseDark, pulseLight, wrapped]) {
    assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'));
    assert.doesNotMatch(svg, /<script>/i);
    assert.doesNotMatch(svg, /ag1@example\.com/);
    assert.doesNotMatch(svg, /ag2@example\.com/);
  }
  assert.match(badge, /3d streak/);
  assert.match(pulseDark, /&lt;script&gt;/);
  assert.match(wrapped, /December 2026/);
  assert.match(wrapped, /Cache Grandmaster/);
});

test('CLI supports mcp --print-config, clock --json, and wrapped SVG output', async () => {
  const mcpCfg = await runCli(['mcp', '--print-config'], { color: false });
  assert.equal(mcpCfg.code, 0);
  assert.match(mcpCfg.output, /"quotapulse"/);

  const fetchMock = async () => ({ ok: true, json: async () => sampleStats() });
  const clockRes = await runCli(['clock', '--start', '10', '--end', '24', '--json', '--hub', 'http://127.0.0.1:17321'], {
    fetchImpl: fetchMock,
    color: false
  });
  assert.equal(clockRes.code, 0);
  assert.equal(JSON.parse(clockRes.output).strategy.accountCount, 2);

  const wrappedRes = await runCli(['wrapped', '--hub', 'http://127.0.0.1:17321'], {
    fetchImpl: fetchMock,
    color: false
  });
  assert.equal(wrappedRes.code, 0);
  assert.ok(wrappedRes.output.startsWith('<svg '));
});
