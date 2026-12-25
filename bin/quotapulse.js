#!/usr/bin/env node
'use strict';

// QuotaPulse Terminal CLI — instant status, reset timeline, and status-bar readouts.
// Zero external dependencies; reads live Hub stats (Cloudflare Worker or local Node Hub)
// or falls back to locally synced QuotaPulse data files.

const fs = require('node:fs');
const path = require('node:path');
const { loadDotEnv, parseArgs, readJson, sharedDataDir } = require('../src/shared/config');
const { appVersion } = require('../src/shared/appVersion');
const { buildClockStrategy } = require('../src/shared/clockOptimizer');
const { profileGitCommits } = require('../src/shared/gitCommitProfiler');
const { buildHandoffCapsule } = require('../src/shared/handoffCapsule');
const { LIMIT_PROVIDER_LABELS } = require('../src/shared/limits/providers');
const { mcpClientConfigSnippet, startStdioMcpServer } = require('../src/shared/mcpServer');
const {
  buildDigestReport,
  buildResetTimeline,
  buildRotationPlan,
  findBestAccountPerProvider
} = require('../src/shared/notifications/advisors');
const {
  formatCompactTokens,
  formatDurationMinutes,
  formatHumanTimestamp,
  formatUsdAmount
} = require('../src/shared/notifications/payload');
const { renderUsageBar } = require('../src/shared/notifications/visuals');
const { renderWrappedCardSvg } = require('../src/shared/svgCard');
const { aggregateDevices } = require('../src/shared/usage');

function useColor(env = process.env, isTTY = Boolean(process.stdout && process.stdout.isTTY)) {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR && env.FORCE_COLOR !== '0') return true;
  return isTTY;
}

function makeStyler(enabled) {
  const wrap = (code) => (text) => (enabled ? `\x1b[${code}m${text}\x1b[0m` : String(text));
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    green: wrap('32'),
    yellow: wrap('33'),
    red: wrap('31'),
    cyan: wrap('36'),
    accent: wrap('38;5;173')
  };
}

function providerLabel(id) {
  const key = String(id || '').trim().toLowerCase();
  return LIMIT_PROVIDER_LABELS[key] || (key ? key.charAt(0).toUpperCase() + key.slice(1) : 'Provider');
}

function extractUsedPercent(win) {
  const explicit = Number(win?.usedPercent);
  if (win?.usedPercent !== null && win?.usedPercent !== undefined && win?.usedPercent !== '' && Number.isFinite(explicit)) {
    return Math.max(0, Math.min(100, Math.round(explicit * 10) / 10));
  }
  const used = Number(win?.used);
  const limit = Number(win?.limit);
  if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
    return Math.max(0, Math.min(100, Math.round((used / limit) * 1000) / 10));
  }
  return null;
}

function primaryWindowOf(row) {
  const windows = (Array.isArray(row?.windows) ? row.windows : [])
    .filter((w) => w && typeof w === 'object' && w.boundaryKind !== 'expiry' && w.metric !== 'credits');
  if (windows.length === 0) return null;
  let worst = windows[0];
  let worstUsed = extractUsedPercent(worst) ?? -1;
  for (const w of windows) {
    const u = extractUsedPercent(w);
    if (u !== null && u > worstUsed) {
      worst = w;
      worstUsed = u;
    }
  }
  return { window: worst, usedPercent: worstUsed >= 0 ? worstUsed : null };
}

async function fetchHubJson(hubUrl, routePath, secret, fetchImpl = globalThis.fetch) {
  if (!hubUrl || typeof fetchImpl !== 'function') return null;
  const cleanUrl = String(hubUrl).trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(cleanUrl)) return null;
  const headers = { Accept: 'application/json' };
  if (secret) headers.Authorization = `Bearer ${String(secret).trim()}`;
  try {
    const res = await fetchImpl(`${cleanUrl}${routePath}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(6000)
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === 'object' ? data : null;
  } catch (_) {
    return null;
  }
}

async function fetchHubStats(hubUrl, secret, fetchImpl = globalThis.fetch) {
  return fetchHubJson(hubUrl, '/api/stats', secret, fetchImpl);
}

async function fetchHubHistory(hubUrl, secret, fetchImpl = globalThis.fetch) {
  return fetchHubJson(hubUrl, '/api/history?days=90', secret, fetchImpl);
}

function loadLocalFallbackHistory(dataDir = sharedDataDir()) {
  const archive = readJson(path.join(dataDir, 'daily-history-archive.json'), null);
  if (!archive || typeof archive !== 'object') return null;
  const byDate = new Map();
  for (const bucket of [archive.days, archive.liveDays]) {
    if (!bucket || typeof bucket !== 'object') continue;
    for (const [dateKey, entry] of Object.entries(bucket)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !entry || typeof entry !== 'object') continue;
      let tokens = 0;
      let cost = 0;
      for (const obs of Object.values(entry.observations || {})) {
        if (!obs || typeof obs !== 'object') continue;
        tokens += Number(obs.tokens || 0);
        cost += Number(obs.cost || 0);
      }
      if (tokens > 0 || cost > 0) {
        const prev = byDate.get(dateKey);
        if (!prev || tokens >= prev.tokens) {
          byDate.set(dateKey, { date: dateKey, tokens: Math.round(tokens), cost: Math.round(cost * 10000) / 10000 });
        }
      }
    }
  }
  if (byDate.size === 0) return null;
  const daily = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  return { daily };
}

function loadLocalFallbackStats(dataDir = sharedDataDir()) {
  const hubDevices = readJson(path.join(dataDir, 'hub-devices.json'), null);
  if (hubDevices && typeof hubDevices === 'object') {
    const devicesMap = hubDevices.devices && typeof hubDevices.devices === 'object'
      ? hubDevices.devices
      : hubDevices;
    const records = Array.isArray(devicesMap) ? devicesMap : Object.values(devicesMap);
    const valid = records.filter((d) => d && typeof d === 'object' && (d.periods || d.limits));
    if (valid.length > 0) {
      return aggregateDevices(valid);
    }
  }
  const anchor = readJson(path.join(dataDir, 'collector-anchor.json'), null);
  if (anchor && typeof anchor === 'object' && (anchor.periods || anchor.today)) {
    return {
      periods: anchor.periods || {
        today: anchor.today || {},
        month: anchor.month || {},
        allTime: anchor.allTime || {}
      },
      limits: anchor.limits || { providers: [] }
    };
  }
  return null;
}

async function resolveStats({ args = {}, env = process.env, dataDir = sharedDataDir(), fetchImpl = globalThis.fetch } = {}) {
  const settings = readJson(path.join(dataDir, 'settings.json'), {}) || {};
  const timeZone = String(args.timezone || settings?.notifications?.timeZone || '').trim();
  const explicitHub = String(args.hub || env.TOKEN_MONITOR_HUB_URL || '').trim();
  const explicitSecret = String(args.secret || env.TOKEN_MONITOR_SECRET || '').trim();

  if (explicitHub) {
    const remote = await fetchHubStats(explicitHub, explicitSecret, fetchImpl);
    if (remote) {
      const history = remote.history || await fetchHubHistory(explicitHub, explicitSecret, fetchImpl) || loadLocalFallbackHistory(dataDir);
      return { stats: history ? { ...remote, history } : remote, source: explicitHub, timeZone };
    }
  }

  const localHubUrl = `http://127.0.0.1:${settings.hubPort || env.TOKEN_MONITOR_HUB_PORT || 17321}`;
  const localSecret = explicitSecret || settings.hubSecret || '';
  const localHub = await fetchHubStats(localHubUrl, localSecret, fetchImpl);
  if (localHub) {
    const history = localHub.history || await fetchHubHistory(localHubUrl, localSecret, fetchImpl) || loadLocalFallbackHistory(dataDir);
    return { stats: history ? { ...localHub, history } : localHub, source: localHubUrl, timeZone };
  }

  if (settings.hubUrl && explicitSecret) {
    const configuredRemote = await fetchHubStats(settings.hubUrl, explicitSecret, fetchImpl);
    if (configuredRemote) {
      const history = configuredRemote.history || await fetchHubHistory(settings.hubUrl, explicitSecret, fetchImpl) || loadLocalFallbackHistory(dataDir);
      return { stats: history ? { ...configuredRemote, history } : configuredRemote, source: settings.hubUrl, timeZone };
    }
  }

  const fallback = loadLocalFallbackStats(dataDir);
  const localHistory = loadLocalFallbackHistory(dataDir);
  const stats = fallback && localHistory && !fallback.history ? { ...fallback, history: localHistory } : fallback;
  return { stats, source: stats ? 'local-cache' : 'none', timeZone };
}

function formatCompactLine(stats, nowMs = Date.now()) {
  const today = stats?.periods?.today || {};
  const tok = formatCompactTokens(today.totalTokens || 0);
  const cost = formatUsdAmount(today.costUsd || 0);
  const providers = Array.isArray(stats?.limits?.providers)
    ? stats.limits.providers.filter((p) => p && p.status === 'ok')
    : [];
  const parts = [`QP ${tok} (${cost})`];
  const seen = new Set();
  for (const row of providers) {
    const pid = String(row.provider || '').toLowerCase();
    if (!pid || seen.has(pid)) continue;
    const primary = primaryWindowOf(row);
    if (!primary || primary.usedPercent === null) continue;
    seen.add(pid);
    const rem = Math.max(0, Math.round(100 - primary.usedPercent));
    parts.push(`${providerLabel(pid)} ${rem}%`);
    if (parts.length >= 5) break;
  }
  const next = buildResetTimeline(stats?.limits, { nowMs, horizonHours: 24 })[0];
  if (next) {
    parts.push(`reset ${formatDurationMinutes(next.resetsInMinutes)}`);
  }
  return parts.join(' | ');
}

function formatStatusOutput(stats, { source = '', color = true, nowMs = Date.now() } = {}) {
  const c = makeStyler(color);
  const today = stats?.periods?.today || {};
  const month = stats?.periods?.month || {};
  const lines = [
    `${c.accent(c.bold('QuotaPulse'))} ${c.dim(`v${appVersion()}`)}${source ? ` ${c.dim(`(${source})`)}` : ''}`,
    `${c.bold('Today:')} ${c.cyan(formatCompactTokens(today.totalTokens || 0))} · ${c.green(formatUsdAmount(today.costUsd || 0))}    ${c.bold('Month:')} ${c.cyan(formatCompactTokens(month.totalTokens || 0))} · ${c.green(formatUsdAmount(month.costUsd || 0))}`,
    ''
  ];

  const providers = Array.isArray(stats?.limits?.providers)
    ? stats.limits.providers.filter((p) => p && p.status === 'ok')
    : [];
  const bestByProvider = findBestAccountPerProvider(stats?.limits);

  if (providers.length === 0) {
    lines.push(c.dim('No active AI quota snapshots available yet.'));
    lines.push(c.dim('Tip: Set TOKEN_MONITOR_HUB_URL & TOKEN_MONITOR_SECRET to query your Worker Hub.'));
    return lines.join('\n');
  }

  lines.push(c.bold('Live AI Quotas'));
  for (const row of providers) {
    const pid = String(row.provider || '').toLowerCase();
    const primary = primaryWindowOf(row);
    if (!primary || primary.usedPercent === null) continue;
    const used = primary.usedPercent;
    const rem = Math.max(0, Math.round((100 - used) * 10) / 10);
    const bar = renderUsageBar(used, 10);
    const colorBar = used >= 100 ? c.red(bar) : (used >= 80 ? c.yellow(bar) : c.green(bar));
    const acct = row.accountEmail || row.accountName || row.accountLabel || '';
    const isBest = Boolean(
      bestByProvider[pid]
      && ((row.accountKey && bestByProvider[pid].accountKey === row.accountKey)
        || (acct && bestByProvider[pid].accountDisplay === acct))
    );
    const resetEta = primary.window.resetsAt
      ? (() => {
        const diffMin = (Date.parse(primary.window.resetsAt) - nowMs) / 60_000;
        return Number.isFinite(diffMin) && diffMin > 0
          ? `resets in ${formatDurationMinutes(diffMin)}`
          : '';
      })()
      : '';
    const nameStr = `${providerLabel(pid)}${acct ? ` (${acct})` : ''} — ${primary.window.label || primary.window.kind || 'Quota'}`;
    lines.push(`  ${colorBar} ${c.dim('used')} (${c.bold(`${rem}% left`)})  ${nameStr}${isBest ? ` ${c.green('★ Best')}` : ''}${resetEta ? ` ${c.dim(`· ${resetEta}`)}` : ''}`);
  }
  return lines.join('\n');
}

function formatNextOutput(stats, { timeZone = '', color = true, nowMs = Date.now() } = {}) {
  const c = makeStyler(color);
  const timeline = buildResetTimeline(stats?.limits, { nowMs, horizonHours: 24, timeZone });
  const lines = [c.accent(c.bold('QuotaPulse — Next 24h Reset Timeline')), ''];
  if (timeline.length === 0) {
    lines.push(c.dim('No quota resets scheduled within the next 24 hours.'));
    return lines.join('\n');
  }
  for (const item of timeline) {
    const eta = formatDurationMinutes(item.resetsInMinutes).padEnd(8);
    const local = formatHumanTimestamp(item.resetsAt, timeZone);
    const pctColor = item.status === 'exhausted' ? c.red : (item.status === 'warning' ? c.yellow : c.green);
    lines.push(`  ${c.bold(eta)} ${item.providerLabel} (${item.accountDisplay}) — ${item.windowLabel} · ${pctColor(`${item.remainingPercent}% left`)} ${c.dim(`· ${local}`)}`);
  }
  return lines.join('\n');
}

function formatTodayOutput(stats, { timeZone = '', color = true, nowMs = Date.now() } = {}) {
  const c = makeStyler(color);
  const report = buildDigestReport(stats, stats?.limits, { frequency: 'daily', nowMs, timeZone });
  const lines = [
    c.accent(c.bold('QuotaPulse — Today Summary')),
    `  ${c.bold('Today:')}      ${formatCompactTokens(report.today.totalTokens)} · ${c.green(formatUsdAmount(report.today.costUsd))}`,
    `  ${c.bold('This Month:')} ${formatCompactTokens(report.month.totalTokens)} · ${c.green(formatUsdAmount(report.month.costUsd))}`
  ];
  if (report.topTools.length > 0) {
    lines.push('', c.bold('Top Tools'));
    for (const t of report.topTools) {
      lines.push(`  • ${t.label}: ${formatCompactTokens(t.tokens)} (${formatUsdAmount(t.costUsd)})`);
    }
  }
  if (report.topModels.length > 0) {
    lines.push('', c.bold('Top Models'));
    for (const m of report.topModels) {
      lines.push(`  • ${m.model}: ${formatCompactTokens(m.tokens)}`);
    }
  }
  return lines.join('\n');
}

function formatPlanOutput(stats, { timeZone = '', color = true, nowMs = Date.now(), horizonHours = 12, intensity = 'balanced' } = {}) {
  const c = makeStyler(color);
  const plan = buildRotationPlan(stats?.limits, { nowMs, horizonHours, intensity, timeZone });
  const badge = plan.zeroDowntime
    ? c.green('Zero downtime · 100% covered')
    : c.yellow(`${Math.round(plan.coveragePercent)}% covered (${formatDurationMinutes(plan.totalGapMinutes)} gap)`);
  const tzPart = plan.timeZoneLabel ? `, ${plan.timeZoneLabel}` : '';
  const lines = [
    `${c.accent(c.bold(`QuotaPulse — Zero-Downtime Rotation Planner (${plan.horizonHours}h, ${plan.intensity}${tzPart})`))}`,
    ''
  ];
  if (plan.accountCount === 0 || plan.segments.length === 0) {
    lines.push(c.dim('No active AI quota accounts available to build a shift map.'));
    return lines.join('\n');
  }
  lines.push(`  Status: ${badge}`);
  const chain = plan.segments
    .map((s) => `${s.timeRange} ${s.kind === 'gap' ? 'Cooldown' : s.shortLabel}`)
    .join('  →  ');
  lines.push(`  Shifts: ${c.bold(chain)}`, '');
  for (const seg of plan.segments) {
    const dur = seg.durationLabel || formatDurationMinutes(seg.durationMinutes);
    if (seg.kind === 'gap') {
      lines.push(`  ${c.dim(seg.timeRange)}  ${c.yellow('Cooldown gap')} ${c.dim(`(${dur})`)}`);
    } else {
      const acct = seg.accountDisplay && seg.accountDisplay !== 'Default' ? ` (${seg.accountDisplay})` : '';
      const durMeta = seg.resetClock ? `${dur} · ↺ ${seg.resetClock}` : dur;
      const rem = `${Math.round(seg.startRemainingPct)}% → ${Math.round(seg.endRemainingPct)}%`;
      lines.push(`  ${c.cyan(seg.timeRange)} ${c.dim(`(${durMeta})`)}  ${c.bold(seg.shortLabel)}${c.dim(acct)} · ${c.dim(rem)}`);
    }
  }
  return lines.join('\n');
}

function formatClockOutput(stats, { timeZone = '', color = true, nowMs = Date.now(), workStartHour = 10, workEndHour = 24, windowHours = 5, accountCount } = {}) {
  const c = makeStyler(color);
  const strat = buildClockStrategy(stats?.limits, {
    nowMs,
    workStartHour,
    workEndHour,
    windowHours,
    accountCount,
    timeZone
  });
  const lines = [
    c.accent(c.bold(`QuotaPulse — 5-Hour Clock Optimizer (${strat.workday.startLabel} – ${strat.workday.endLabel})`)),
    `  ${c.bold('Gain:')} ${c.green(`${strat.capacityMultiplier}× effective capacity`)} · ${strat.optimalTotalCycles} cycles (${strat.extraCyclesUnlocked > 0 ? `+${strat.extraCyclesUnlocked} unlocked` : `stagger every ${strat.resetCadenceHours}h`})`,
    ''
  ];
  for (const row of strat.schedule) {
    const acct = row.accountDisplay ? ` (${row.accountDisplay})` : '';
    lines.push(`  ${c.bold(row.shortLabel)}${c.dim(acct)}  Prime ${c.cyan(row.primeLabel)} → 1st reset ${c.green(row.firstResetLabel)} (${row.cyclesInWorkday} cycles)`);
    lines.push(`    ${c.dim(row.liveAction)}`);
  }
  return lines.join('\n');
}

function formatGitCostOutput(report, { color = true } = {}) {
  const c = makeStyler(color);
  if (!report?.isGitRepo) {
    return c.yellow(`Not a git repository: ${report?.workspace || process.cwd()}`);
  }
  const lines = [
    c.accent(c.bold(`QuotaPulse — Git Commit × Token Profiler (${report.workspace} @ ${report.branch})`)),
    `  ${c.bold('Commits:')} ${report.summary.commitCount} · ${c.bold('Attributed:')} ${c.cyan(formatCompactTokens(report.summary.attributedTokens))} (${c.green(formatUsdAmount(report.summary.attributedCostUsd))}) · Avg ${formatCompactTokens(report.summary.avgTokensPerCommit)}/commit`,
    ''
  ];
  if (report.commits.length === 0) {
    lines.push(c.dim('No commits found.'));
  } else {
    lines.push(c.bold('Recent Commits'));
    for (const item of report.commits.slice(0, 15)) {
      const tok = item.tokens > 0 ? c.cyan(formatCompactTokens(item.tokens).padStart(7)) : c.dim('    n/a');
      const cost = item.costUsd > 0 ? c.green(formatUsdAmount(item.costUsd).padStart(6)) : c.dim('   n/a');
      lines.push(`  ${c.yellow(item.shortHash)} ${tok} ${cost}  ${item.subject} ${c.dim(`(+${item.insertions}/-${item.deletions})`)}`);
    }
  }
  if (report.hotspots.length > 0) {
    lines.push('', c.bold('File Churn Hotspots'));
    for (const h of report.hotspots.slice(0, 6)) {
      lines.push(`  • ${h.path} ${c.dim(`(${h.touches} touches · ${h.linesChanged} lines · ${formatCompactTokens(h.tokens)})`)}`);
    }
  }
  return lines.join('\n');
}

function helpText() {
  return [
    `QuotaPulse CLI v${appVersion()}`,
    '',
    'Usage:',
    '  quotapulse [status|today|next|plan|clock|handoff|git-cost|mcp|wrapped] [options]',
    '',
    'Commands:',
    '  status          Live token spend and AI quota bars (default)',
    '  today           Today & monthly spend with top tools and models',
    '  next            Next 24h quota reset countdown timeline',
    '  plan            Zero-downtime multi-account shift map',
    '  clock           5-hour rolling window prime & stagger optimizer',
    '  handoff         Generate a sanitized Account-Switch Handoff Capsule prompt',
    '  git-cost        Correlate Git commits and file churn with token usage',
    '  mcp             Start local read-only MCP stdio server for AI agents',
    '  wrapped         Generate a Monthly AI Coding Wrapped SVG card',
    '',
    'Options:',
    '  --compact       Single-line status-bar output (for tmux / shell prompts)',
    '  --json          Output structured JSON',
    '  --hours <n>     Shift map horizon in hours for `plan` (default: 12)',
    '  --intensity <k> Usage pace for `plan`: light, balanced, heavy',
    '  --start <h>     Workday start hour (0-24) for `clock` (default: 10)',
    '  --end <h>       Workday end hour (0-24) for `clock` (default: 24)',
    '  --cwd <path>    Repository path for `handoff` or `git-cost`',
    '  --note <text>   Optional task goal note for `handoff`',
    '  --print-config  Print MCP client JSON snippet for `mcp`',
    '  --out <file>    Write SVG file output for `wrapped`',
    '  --theme <mode>  Card theme for `wrapped`: dark or light',
    '  --hub <url>     Hub URL (or set TOKEN_MONITOR_HUB_URL)',
    '  --secret <key>  Hub Shared Secret (or set TOKEN_MONITOR_SECRET)',
    '  --timezone <tz> Override IANA time zone (e.g. Asia/Dhaka)',
    '  -v, --version   Show version',
    '  -h, --help      Show help'
  ].join('\n');
}

async function runCli(argv = process.argv.slice(2), deps = {}) {
  loadDotEnv();
  const positional = argv.filter((arg) => !arg.startsWith('-'));
  const args = parseArgs(argv);
  const cmd = (positional[0] || 'status').toLowerCase();

  if (argv.includes('-h') || argv.includes('--help') || cmd === 'help') {
    return { code: 0, output: helpText() };
  }
  if (argv.includes('-v') || argv.includes('--version') || cmd === 'version') {
    return { code: 0, output: `v${appVersion()}` };
  }

  const resolveCurrent = () => resolveStats({
    args,
    env: deps.env || process.env,
    dataDir: deps.dataDir || sharedDataDir(),
    fetchImpl: deps.fetchImpl || globalThis.fetch
  });

  if (cmd === 'mcp') {
    if (args['print-config'] || args.printConfig) {
      return { code: 0, output: mcpClientConfigSnippet('quotapulse') };
    }
    if (deps.startMcp !== false) {
      startStdioMcpServer({
        resolveStats: resolveCurrent,
        stdin: deps.stdin || process.stdin,
        stdout: deps.stdout || process.stdout,
        now: typeof deps.nowMs === 'number' ? () => deps.nowMs : Date.now
      });
      return { code: 0, output: '', keepAlive: true };
    }
    return { code: 0, output: mcpClientConfigSnippet('quotapulse') };
  }

  const { stats, source, timeZone } = await resolveCurrent();
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const color = deps.color !== undefined ? Boolean(deps.color) : useColor();

  if (cmd === 'handoff') {
    const capsule = buildHandoffCapsule({
      cwd: args.cwd || process.cwd(),
      limits: stats?.limits || null,
      taskNote: args.note || '',
      includeDiff: !args['no-diff'],
      execFn: deps.execFn,
      nowMs
    });
    return {
      code: 0,
      output: args.json ? JSON.stringify(capsule, null, 2) : capsule.prompt
    };
  }

  if (cmd === 'git-cost' || cmd === 'gitcost') {
    const report = profileGitCommits({
      cwd: args.cwd || process.cwd(),
      stats,
      history: stats?.history || null,
      limit: Number(args.limit) || 20,
      execFn: deps.execFn
    });
    return {
      code: report.isGitRepo ? 0 : 1,
      output: args.json ? JSON.stringify(report, null, 2) : formatGitCostOutput(report, { color })
    };
  }

  if (cmd === 'clock') {
    const workStartHour = args.start !== undefined ? Number(args.start) : 10;
    const workEndHour = args.end !== undefined ? Number(args.end) : 24;
    const windowHours = args.window !== undefined ? Number(args.window) : 5;
    const accountCount = args.accounts !== undefined ? Number(args.accounts) : undefined;
    if (args.json) {
      const strategy = buildClockStrategy(stats?.limits, { nowMs, workStartHour, workEndHour, windowHours, accountCount, timeZone });
      return { code: 0, output: JSON.stringify({ ok: true, source, strategy }, null, 2) };
    }
    return {
      code: 0,
      output: formatClockOutput(stats, { timeZone, color, nowMs, workStartHour, workEndHour, windowHours, accountCount })
    };
  }

  if (!stats) {
    if (args.json) {
      return { code: 1, output: JSON.stringify({ ok: false, error: 'No QuotaPulse stats found' }) };
    }
    return {
      code: 1,
      output: 'No QuotaPulse data found locally. Launch QuotaPulse or set TOKEN_MONITOR_HUB_URL + TOKEN_MONITOR_SECRET.'
    };
  }

  if (cmd === 'wrapped') {
    const svg = renderWrappedCardSvg(stats, stats?.history || null, { theme: args.theme || 'dark' });
    if (args.out && typeof args.out === 'string') {
      fs.writeFileSync(path.resolve(args.out), svg, 'utf8');
      return { code: 0, output: `Saved Wrapped SVG card -> ${path.resolve(args.out)}` };
    }
    return { code: 0, output: svg };
  }

  const planHours = Number.isFinite(Number(args.hours)) && Number(args.hours) > 0 ? Number(args.hours) : 12;
  const planIntensity = typeof args.intensity === 'string' && args.intensity.trim() ? args.intensity.trim() : 'balanced';

  if (args.json) {
    const payload = cmd === 'plan' || cmd === 'shift'
      ? { ok: true, source, plan: buildRotationPlan(stats.limits, { nowMs, horizonHours: planHours, intensity: planIntensity, timeZone }) }
      : (cmd === 'next'
        ? { ok: true, source, timeline: buildResetTimeline(stats.limits, { nowMs, horizonHours: 24, timeZone }) }
        : (cmd === 'today'
          ? { ok: true, source, report: buildDigestReport(stats, stats.limits, { frequency: 'daily', nowMs, timeZone }) }
          : { ok: true, source, today: stats.periods?.today || {}, month: stats.periods?.month || {}, limits: stats.limits || {} }));
    return { code: 0, output: JSON.stringify(payload, null, 2) };
  }

  if (args.compact) {
    return { code: 0, output: formatCompactLine(stats, nowMs) };
  }

  if (cmd === 'plan' || cmd === 'shift') {
    return { code: 0, output: formatPlanOutput(stats, { timeZone, color, nowMs, horizonHours: planHours, intensity: planIntensity }) };
  }
  if (cmd === 'next') {
    return { code: 0, output: formatNextOutput(stats, { timeZone, color, nowMs }) };
  }
  if (cmd === 'today') {
    return { code: 0, output: formatTodayOutput(stats, { timeZone, color, nowMs }) };
  }
  return { code: 0, output: formatStatusOutput(stats, { source, timeZone, color, nowMs }) };
}

if (require.main === module) {
  runCli().then(({ code, output, keepAlive }) => {
    if (output) process.stdout.write(`${output}\n`);
    if (!keepAlive) process.exit(code);
  }).catch((error) => {
    process.stderr.write(`QuotaPulse CLI error: ${error?.message || error}\n`);
    process.exit(1);
  });
}

module.exports = {
  formatClockOutput,
  formatCompactLine,
  formatGitCostOutput,
  formatNextOutput,
  formatPlanOutput,
  formatStatusOutput,
  formatTodayOutput,
  helpText,
  resolveStats,
  runCli
};
