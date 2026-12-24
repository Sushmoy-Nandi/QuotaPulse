#!/usr/bin/env node
'use strict';

// QuotaPulse Terminal CLI — instant status, reset timeline, and status-bar readouts.
// Zero external dependencies; reads live Hub stats (Cloudflare Worker or local Node Hub)
// or falls back to locally synced QuotaPulse data files.

const path = require('node:path');
const { loadDotEnv, parseArgs, readJson, sharedDataDir } = require('../src/shared/config');
const { appVersion } = require('../src/shared/appVersion');
const { LIMIT_PROVIDER_LABELS } = require('../src/shared/limits/providers');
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

async function fetchHubStats(hubUrl, secret, fetchImpl = globalThis.fetch) {
  if (!hubUrl || typeof fetchImpl !== 'function') return null;
  const cleanUrl = String(hubUrl).trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(cleanUrl)) return null;
  const headers = { Accept: 'application/json' };
  if (secret) headers.Authorization = `Bearer ${String(secret).trim()}`;
  try {
    const res = await fetchImpl(`${cleanUrl}/api/stats`, {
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
    if (remote) return { stats: remote, source: explicitHub, timeZone };
  }

  const localHubUrl = `http://127.0.0.1:${settings.hubPort || env.TOKEN_MONITOR_HUB_PORT || 17321}`;
  const localHub = await fetchHubStats(localHubUrl, explicitSecret || settings.hubSecret || '', fetchImpl);
  if (localHub) return { stats: localHub, source: localHubUrl, timeZone };

  if (settings.hubUrl && explicitSecret) {
    const configuredRemote = await fetchHubStats(settings.hubUrl, explicitSecret, fetchImpl);
    if (configuredRemote) return { stats: configuredRemote, source: settings.hubUrl, timeZone };
  }

  const fallback = loadLocalFallbackStats(dataDir);
  return { stats: fallback, source: fallback ? 'local-cache' : 'none', timeZone };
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

function helpText() {
  return [
    `QuotaPulse CLI v${appVersion()}`,
    '',
    'Usage:',
    '  quotapulse [status|today|next|plan] [options]',
    '',
    'Commands:',
    '  status          Live token spend and AI quota bars (default)',
    '  today           Today & monthly spend with top tools and models',
    '  next            Next 24h quota reset countdown timeline',
    '  plan            Zero-downtime multi-account shift map',
    '',
    'Options:',
    '  --compact       Single-line status-bar output (for tmux / shell prompts)',
    '  --json          Output structured JSON',
    '  --hours <n>     Shift map horizon in hours for `plan` (default: 12)',
    '  --intensity <k> Usage pace for `plan`: light, balanced, heavy',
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

  const { stats, source, timeZone } = await resolveStats({
    args,
    env: deps.env || process.env,
    dataDir: deps.dataDir || sharedDataDir(),
    fetchImpl: deps.fetchImpl || globalThis.fetch
  });

  if (!stats) {
    if (args.json) {
      return { code: 1, output: JSON.stringify({ ok: false, error: 'No QuotaPulse stats found' }) };
    }
    return {
      code: 1,
      output: 'No QuotaPulse data found locally. Launch QuotaPulse or set TOKEN_MONITOR_HUB_URL + TOKEN_MONITOR_SECRET.'
    };
  }

  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const color = deps.color !== undefined ? Boolean(deps.color) : useColor();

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
  runCli().then(({ code, output }) => {
    if (output) process.stdout.write(`${output}\n`);
    process.exit(code);
  }).catch((error) => {
    process.stderr.write(`QuotaPulse CLI error: ${error?.message || error}\n`);
    process.exit(1);
  });
}

module.exports = {
  formatCompactLine,
  formatNextOutput,
  formatPlanOutput,
  formatStatusOutput,
  formatTodayOutput,
  helpText,
  resolveStats,
  runCli
};
