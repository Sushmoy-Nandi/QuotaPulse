'use strict';

// Live GitHub README SVG Badge, Pulse Card, and Monthly AI Coding Wrapped Card.
// Pure, zero-dependency, Worker-safe XML generator that consumes ONLY public,
// privacy-scrubbed usage/history aggregates (zero emails, hostnames, prompts, or secrets).

const {
  formatCompactTokens,
  formatUsdAmount
} = require('./notifications/payload');
const { LIMIT_PROVIDER_LABELS } = require('./limits/providers');

function formatClientName(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (!key) return 'AI Agents';
  return LIMIT_PROVIDER_LABELS[key] || (key.charAt(0).toUpperCase() + key.slice(1));
}

function escapeXml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateText(value, maxLen = 28) {
  const text = String(value || '').trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1))}…`;
}

function themePalette(themeName) {
  const light = String(themeName || '').trim().toLowerCase() === 'light';
  if (light) {
    return {
      bg: '#faf8f5',
      surface: '#ffffff',
      border: '#e5e0d8',
      text: '#1c1917',
      muted: '#78716c',
      accent: '#d96548',
      accentSoft: 'rgba(217, 101, 72, 0.14)',
      green: '#16a34a',
      barTrack: '#ede9e2',
      barFill: '#d96548',
      barFillAlt: '#0d9488'
    };
  }
  return {
    bg: '#0c0d10',
    surface: '#14161b',
    border: '#252831',
    text: '#f3f4f6',
    muted: '#9ca3af',
    accent: '#e07a5f',
    accentSoft: 'rgba(224, 122, 95, 0.16)',
    green: '#34d399',
    barTrack: '#1f232c',
    barFill: '#e07a5f',
    barFillAlt: '#38bdf8'
  };
}

function computeStreakDays(dailyRows) {
  const activeDates = new Set(
    (Array.isArray(dailyRows) ? dailyRows : [])
      .filter((d) => Number(d?.tokens || d?.totalTokens || 0) > 0 && d?.date)
      .map((d) => String(d.date).slice(0, 10))
  );
  if (activeDates.size === 0) return 0;
  const sorted = [...activeDates].sort();
  let streak = 1;
  for (let i = sorted.length - 1; i > 0; i -= 1) {
    const curr = Date.parse(`${sorted[i]}T00:00:00Z`);
    const prev = Date.parse(`${sorted[i - 1]}T00:00:00Z`);
    if (Number.isFinite(curr) && Number.isFinite(prev) && Math.round((curr - prev) / 86_400_000) === 1) {
      streak += 1;
    } else {
      break;
    }
  }
  return streak;
}

function extractCardMetrics(stats, history = null) {
  const month = stats?.periods?.month || {};
  const today = stats?.periods?.today || {};
  const allTime = stats?.periods?.allTime || {};
  const primary = Number(month.totalTokens || 0) > 0 ? month : (Number(allTime.totalTokens || 0) > 0 ? allTime : today);

  const totalTokens = Number(primary.totalTokens || 0);
  const costUsd = Number(primary.costUsd || 0);
  const todayTokens = Number(today.totalTokens || 0);
  const todayCost = Number(today.costUsd || 0);

  const cacheRead = Number(primary.cacheRead || primary.cachedTokens || primary.cacheReadTokens || 0);
  const explicitInput = Number(primary.input || primary.inputTokens || 0);
  const outputTokens = Number(primary.output || primary.outputTokens || 0);
  const inputTotal = explicitInput > 0
    ? (explicitInput + cacheRead)
    : Math.max(cacheRead, Math.max(0, totalTokens - outputTokens));
  const cacheHitPct = inputTotal > 0 ? Math.min(99, Math.round((cacheRead / inputTotal) * 100)) : 0;
  // Rough cache savings estimate (~$2.20/M saved vs full input on frontier models)
  const cacheSavedUsd = cacheRead > 0 ? Math.round((cacheRead / 1_000_000) * 2.2 * 100) / 100 : 0;

  let rawModels;
  if (Array.isArray(primary.byModel) && primary.byModel.length > 0) {
    rawModels = primary.byModel.map((m) => ({
      name: m?.model || m?.name || 'Model',
      tokens: Number(m?.totalTokens || m?.tokens || 0)
    }));
  } else {
    const modelMap = (primary.models && typeof primary.models === 'object' && Object.keys(primary.models).length > 0)
      ? primary.models
      : (today.models && typeof today.models === 'object' ? today.models : {});
    rawModels = Object.entries(modelMap).map(([name, tokens]) => ({
      name,
      tokens: Number(tokens || 0)
    }));
  }
  const models = rawModels
    .filter((m) => m && m.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 3)
    .map((m) => ({
      name: truncateText(m.name, 24),
      tokens: m.tokens,
      pct: totalTokens > 0 ? Math.max(1, Math.round((m.tokens / totalTokens) * 100)) : 0
    }));

  let rawClients;
  if (Array.isArray(primary.byClient) && primary.byClient.length > 0) {
    rawClients = primary.byClient.map((c) => ({
      client: c?.client || c?.name || '',
      tokens: Number(c?.totalTokens || c?.tokens || 0)
    }));
  } else {
    const clientMap = (primary.clients && typeof primary.clients === 'object' && Object.keys(primary.clients).length > 0)
      ? primary.clients
      : (today.clients && typeof today.clients === 'object' ? today.clients : {});
    rawClients = Object.entries(clientMap).map(([client, tokens]) => ({
      client,
      tokens: Number(tokens || 0)
    }));
  }
  const clients = rawClients
    .filter((c) => c && c.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);
  const topTool = clients[0]?.client ? truncateText(formatClientName(clients[0].client), 18) : 'AI Agents';

  const daily = Array.isArray(history?.daily) ? history.daily : [];
  const last7 = daily.slice(-7).map((d) => ({
    date: String(d?.date || '').slice(5, 10),
    tokens: Number(d?.tokens || d?.totalTokens || 0)
  }));
  const peakDay = daily.reduce((best, d) => (
    Number(d?.tokens || d?.totalTokens || 0) > Number(best?.tokens || best?.totalTokens || 0) ? d : best
  ), null);
  const streakDays = Number(history?.summary?.currentStreak) || computeStreakDays(daily) || (todayTokens > 0 ? 1 : 0);

  let archetype = 'Steady Builder';
  if (cacheHitPct >= 70) archetype = 'Cache Grandmaster';
  else if (totalTokens >= 100_000_000) archetype = 'Token Titan';
  else if (streakDays >= 14) archetype = 'Relentless Shipper';
  else if (clients.length >= 3) archetype = 'Multi-Agent Conductor';

  return {
    totalTokens,
    costUsd,
    todayTokens,
    todayCost,
    cacheHitPct,
    cacheSavedUsd,
    models,
    topTool,
    last7,
    peakDayTokens: Number(peakDay?.tokens || peakDay?.totalTokens || todayTokens || 0),
    peakDayDate: String(peakDay?.date || '').slice(0, 10),
    streakDays,
    archetype,
    deviceCount: Number(stats?.deviceCount || (Array.isArray(stats?.devices) ? stats.devices.length : 1)) || 1
  };
}

function renderPublicBadgeSvg(stats, history = null, options = {}) {
  const m = extractCardMetrics(stats, history);
  const label = truncateText(options.label || 'QuotaPulse', 18);
  const rightText = `${formatCompactTokens(m.totalTokens)} tok · ${m.streakDays}d streak`;
  const leftW = Math.max(76, (label.length * 7) + 18);
  const rightW = Math.max(120, (rightText.length * 6.6) + 18);
  const totalW = Math.round(leftW + rightW);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="24" role="img" aria-label="${escapeXml(`${label}: ${rightText}`)}">`,
    `<title>${escapeXml(`${label}: ${rightText}`)}</title>`,
    `<clipPath id="r"><rect width="${totalW}" height="24" rx="5" fill="#fff"/></clipPath>`,
    `<g clip-path="url(#r)">`,
    `<rect width="${leftW}" height="24" fill="#181b22"/>`,
    `<rect x="${leftW}" width="${rightW}" height="24" fill="#e07a5f"/>`,
    `</g>`,
    `<g font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="11" font-weight="600" text-anchor="middle">`,
    `<text x="${Math.round(leftW / 2)}" y="16" fill="#f3f4f6">${escapeXml(label)}</text>`,
    `<text x="${Math.round(leftW + (rightW / 2))}" y="16" fill="#0c0d10">${escapeXml(rightText)}</text>`,
    `</g>`,
    `</svg>`
  ].join('');
}

function renderPulseCardSvg(stats, history = null, options = {}) {
  const m = extractCardMetrics(stats, history);
  const p = themePalette(options.theme);
  const title = truncateText(options.title || 'QuotaPulse · Live AI Coding Pulse', 42);
  const width = 495;
  const height = 228;

  const sparkBars = (() => {
    const pts = m.last7.length > 0
      ? m.last7
      : [{ date: 'Today', tokens: m.todayTokens }];
    const maxTok = Math.max(1, ...pts.map((d) => d.tokens));
    const slotW = 14;
    const gap = 5;
    const baseX = width - 24 - (pts.length * (slotW + gap));
    return pts.map((d, i) => {
      const h = Math.max(4, Math.round((d.tokens / maxTok) * 34));
      const x = baseX + (i * (slotW + gap));
      const y = 104 - h;
      const fill = i === pts.length - 1 ? p.accent : p.barFillAlt;
      return `<rect x="${x}" y="${y}" width="${slotW}" height="${h}" rx="3" fill="${fill}" opacity="${i === pts.length - 1 ? '1' : '0.68'}"/>`;
    }).join('');
  })();

  const modelRows = (m.models.length > 0 ? m.models : [{ name: 'No model usage yet', tokens: 0, pct: 0 }])
    .map((mod, idx) => {
      const y = 148 + (idx * 22);
      const barW = Math.max(4, Math.round((mod.pct / 100) * 165));
      return [
        `<text x="24" y="${y}" fill="${p.text}" font-size="11.5" font-weight="500">${escapeXml(mod.name)}</text>`,
        `<rect x="235" y="${y - 9}" width="165" height="8" rx="4" fill="${p.barTrack}"/>`,
        `<rect x="235" y="${y - 9}" width="${barW}" height="8" rx="4" fill="${idx === 0 ? p.accent : p.barFillAlt}"/>`,
        `<text x="471" y="${y}" fill="${p.muted}" font-size="11" text-anchor="end">${escapeXml(formatCompactTokens(mod.tokens))}</text>`
      ].join('');
    }).join('');

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(title)}">`,
    `<title>${escapeXml(title)}</title>`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="${p.bg}" stroke="${p.border}"/>`,
    `<g font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif">`,
    `<circle cx="28" cy="28" r="5" fill="${p.green}"/>`,
    `<text x="42" y="32" fill="${p.text}" font-size="13.5" font-weight="700">${escapeXml(title)}</text>`,
    `<rect x="366" y="16" width="105" height="22" rx="11" fill="${p.accentSoft}"/>`,
    `<text x="418" y="31" fill="${p.accent}" font-size="11" font-weight="600" text-anchor="middle">${escapeXml(`${m.streakDays}d Streak`)}</text>`,
    `<line x1="24" y1="48" x2="${width - 24}" y2="48" stroke="${p.border}"/>`,
    // Metric Row
    `<text x="24" y="70" fill="${p.muted}" font-size="10.5" font-weight="600">30D TOKENS</text>`,
    `<text x="24" y="95" fill="${p.text}" font-size="22" font-weight="700">${escapeXml(formatCompactTokens(m.totalTokens))}</text>`,
    `<text x="145" y="70" fill="${p.muted}" font-size="10.5" font-weight="600">API VALUE</text>`,
    `<text x="145" y="95" fill="${p.accent}" font-size="22" font-weight="700">${escapeXml(formatUsdAmount(m.costUsd))}</text>`,
    `<text x="258" y="70" fill="${p.muted}" font-size="10.5" font-weight="600">CACHE HIT</text>`,
    `<text x="258" y="95" fill="${p.green}" font-size="22" font-weight="700">${escapeXml(`${m.cacheHitPct}%`)}</text>`,
    sparkBars,
    `<line x1="24" y1="118" x2="${width - 24}" y2="118" stroke="${p.border}"/>`,
    `<text x="24" y="132" fill="${p.muted}" font-size="10" font-weight="600">TOP MODELS</text>`,
    `<text x="471" y="132" fill="${p.muted}" font-size="10" text-anchor="end">${escapeXml(`Today: ${formatCompactTokens(m.todayTokens)} (${formatUsdAmount(m.todayCost)})`)}</text>`,
    modelRows,
    `</g>`,
    `</svg>`
  ].join('');
}

function renderWrappedCardSvg(stats, history = null, options = {}) {
  const m = extractCardMetrics(stats, history);
  const p = themePalette(options.theme);
  const monthLabel = truncateText(options.periodLabel || new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' }), 24);
  const width = 540;
  const height = 300;
  const topModelName = m.models[0]?.name || 'Multi-Model';

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="QuotaPulse AI Coding Wrapped">`,
    `<title>${escapeXml(`QuotaPulse Wrapped · ${monthLabel}`)}</title>`,
    `<defs><linearGradient id="qpGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${p.accent}" stop-opacity="0.22"/><stop offset="100%" stop-color="${p.barFillAlt}" stop-opacity="0.06"/></linearGradient></defs>`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="16" fill="${p.bg}" stroke="${p.border}"/>`,
    `<rect x="1" y="1" width="${width - 2}" height="92" rx="15" fill="url(#qpGrad)"/>`,
    `<g font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif">`,
    `<text x="28" y="34" fill="${p.accent}" font-size="11" font-weight="700" letter-spacing="1.2">QUOTAPULSE · AI CODING WRAPPED</text>`,
    `<text x="28" y="64" fill="${p.text}" font-size="24" font-weight="800">${escapeXml(monthLabel)}</text>`,
    `<rect x="358" y="34" width="154" height="28" rx="14" fill="${p.surface}" stroke="${p.accent}"/>`,
    `<text x="435" y="52" fill="${p.accent}" font-size="11.5" font-weight="700" text-anchor="middle">${escapeXml(m.archetype)}</text>`,
    // 2x2 Stat Tiles
    `<rect x="28" y="110" width="234" height="72" rx="10" fill="${p.surface}" stroke="${p.border}"/>`,
    `<text x="44" y="132" fill="${p.muted}" font-size="10.5" font-weight="600">TOTAL TOKENS SHIPPED</text>`,
    `<text x="44" y="164" fill="${p.text}" font-size="26" font-weight="800">${escapeXml(formatCompactTokens(m.totalTokens))}</text>`,

    `<rect x="278" y="110" width="234" height="72" rx="10" fill="${p.surface}" stroke="${p.border}"/>`,
    `<text x="294" y="132" fill="${p.muted}" font-size="10.5" font-weight="600">API VALUE · CACHE SAVED</text>`,
    `<text x="294" y="164" fill="${p.green}" font-size="24" font-weight="800">${escapeXml(formatUsdAmount(m.costUsd))}</text>`,
    `<text x="498" y="162" fill="${p.muted}" font-size="11.5" text-anchor="end">${escapeXml(`+${formatUsdAmount(m.cacheSavedUsd)} saved`)}</text>`,

    `<rect x="28" y="196" width="234" height="66" rx="10" fill="${p.surface}" stroke="${p.border}"/>`,
    `<text x="44" y="217" fill="${p.muted}" font-size="10.5" font-weight="600">TOP MODEL &amp; TOOL</text>`,
    `<text x="44" y="244" fill="${p.text}" font-size="15" font-weight="700">${escapeXml(topModelName)}</text>`,
    `<text x="248" y="244" fill="${p.muted}" font-size="11" text-anchor="end">${escapeXml(m.topTool)}</text>`,

    `<rect x="278" y="196" width="234" height="66" rx="10" fill="${p.surface}" stroke="${p.border}"/>`,
    `<text x="294" y="217" fill="${p.muted}" font-size="10.5" font-weight="600">STREAK · PEAK DAY</text>`,
    `<text x="294" y="244" fill="${p.accent}" font-size="16" font-weight="700">${escapeXml(`${m.streakDays} days`)}</text>`,
    `<text x="498" y="244" fill="${p.muted}" font-size="11.5" text-anchor="end">${escapeXml(`Peak ${formatCompactTokens(m.peakDayTokens)}`)}</text>`,

    `<text x="28" y="285" fill="${p.muted}" font-size="10.5">Privacy-first · Zero prompts or credentials · github.com/Sushmoy-Nandi/QuotaPulse</text>`,
    `</g>`,
    `</svg>`
  ].join('');
}

module.exports = {
  escapeXml,
  extractCardMetrics,
  renderPublicBadgeSvg,
  renderPulseCardSvg,
  renderWrappedCardSvg
};
