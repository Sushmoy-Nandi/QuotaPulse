'use strict';

const charts = window.TokenMonitorUsageCharts;
const themePresetsApi = window.TokenMonitorThemePresets;
const i18n = window.TokenMonitorI18n;
const currencyApi = window.TokenMonitorCurrency;
const compactMoneyApi = window.TokenMonitorCompactMoney;
const compactTokenApi = window.TokenMonitorCompactTokens;
const motionPreferenceApi = window.TokenMonitorMotionPreference;
const fontSettingsApi = window.TokenMonitorFontSettings;
const statsRenderSchedulerApi = window.TokenMonitorStatsRenderScheduler;
const reducedMotionMedia = window.matchMedia?.('(prefers-reduced-motion: reduce)');
const glassRenderingApi = window.TokenMonitorGlassRendering;
const rotationPlannerApi = window.QuotaPulseRotationPlanner;

// Canonical brand colours, captured before any override (clientColors is shared
// by reference and mutated in place to apply vendor overrides).
const BRAND_VENDOR_COLORS = { ...charts.clientColors };

const els = {
  body: document.body,
  colorModeToggle: document.getElementById('colorModeToggle'),
  themeToggle: document.getElementById('themeToggle'),
  refreshBtn: document.getElementById('refreshBtn'),
  minBtn: document.getElementById('minBtn'),
  maxBtn: document.getElementById('maxBtn'),
  closeBtn: document.getElementById('closeBtn'),
  tabs: Array.from(document.querySelectorAll('.dash-tab')),
  trendsPane: document.getElementById('trendsPane'),
  activityPane: document.getElementById('activityPane'),
  rangeSelect: document.getElementById('rangeSelect'),
  chart: document.getElementById('dashChart'),
  legend: document.getElementById('dashLegend'),
  heatmap: document.getElementById('dashHeatmap'),
  cards: document.getElementById('dashCards'),
  empty: document.getElementById('dashEmpty'),
  tooltip: document.getElementById('dashTooltip'),
  stackBtns: Array.from(document.querySelectorAll('[data-control="stack"] .seg-btn')),
  modeBtns: Array.from(document.querySelectorAll('[data-control="mode"] .seg-btn')),
  heatmapMetricBtns: Array.from(document.querySelectorAll('[data-control="heatmapMetric"] .seg-btn')),
  rotationHoursBtns: Array.from(document.querySelectorAll('[data-control="rotationHours"] .seg-btn')),
  rotationIntensityBtns: Array.from(document.querySelectorAll('[data-control="rotationIntensity"] .seg-btn'))
};

const RANGES = ['7', '30', '90', '365', 'all'];
const state = {
  tab: 'activity', range: '30', stackBy: 'client', mode: 'bars', flat: false, isLight: false,
  locale: 'en', currency: 'USD', compactTokenUnits: 'western', history: null, stats: null, chartModel: null,
  chartKind: 'bars', motion: 'none', reduceMotion: 'system',
  heatmapMetric: 'cost', rotationHours: 12, rotationIntensity: 'balanced'
};
let nativeMaterialState = glassRenderingApi?.normalizeNativeMaterialState?.() || { type: 'transparent', reducedTransparency: false, highContrast: false };
let nativeMaterialRevision = 0;

const DATA_MOTION_MS = 800;
const KLINE_MOTION_MS = 560;
const HEATMAP_MOTION_MS = 720;
const HEAT_CELL_MOTION_MS = 280;
let heatmapMotionGeneration = 0;
let dashboardReady = false;
let dashboardRefreshFrame = 0;

function prefersReducedMotion() {
  return motionPreferenceApi.shouldReduceMotion(state.reduceMotion, reducedMotionMedia?.matches);
}

function applyReduceMotionPreference(value) {
  state.reduceMotion = motionPreferenceApi.normalize(value);
  document.documentElement.dataset.reduceMotion = state.reduceMotion;
  if (!prefersReducedMotion()) return;
  heatmapMotionGeneration += 1;
  state.motion = 'none';
  for (const animation of document.getAnimations?.() || []) {
    try { animation.finish(); } catch (_) { animation.cancel(); }
  }
}

function captureGeometry(root, selector = '[data-motion-key]') {
  const geometry = new Map();
  for (const el of root?.querySelectorAll(selector) || []) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) geometry.set(el.dataset.motionKey, rect);
  }
  return geometry;
}

function animateChartGeometry(previous, { fromZero = false } = {}) {
  if (state.motion === 'none' || prefersReducedMotion()) return;
  if (state.chartKind === 'candle') {
    animateCandles();
    return;
  }
  const shapes = Array.from(els.chart.querySelectorAll('.bar-stack[data-motion-key]'));
  shapes.forEach((shape, index) => {
    const target = shape.getBoundingClientRect();
    const old = !fromZero && previous.get(shape.dataset.motionKey);
    let first;
    if (old && target.width > 0 && target.height > 0) {
      const sx = old.width / target.width;
      const sy = old.height / target.height;
      const dx = old.left - target.left;
      const dy = old.top - target.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) return;
      first = { transformOrigin: '0 0', transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` };
    } else {
      first = { transformOrigin: 'center bottom', transform: 'scaleY(0)' };
    }
    shape.animate([first, { transformOrigin: first.transformOrigin, transform: 'none' }], {
      duration: DATA_MOTION_MS,
      delay: old ? 0 : Math.min(index, 18) * 12,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      fill: 'backwards'
    });
  });
}

function animateCandles() {
  const candles = Array.from(els.chart.querySelectorAll('.candle-stack'));
  candles.forEach((candle, index) => {
    const delay = Math.min(index, 18) * 10;
    const body = candle.querySelector('.candle-body');
    body?.animate([
      { transform: 'scaleY(0)', transformOrigin: 'center center' },
      { transform: 'scaleY(1)', transformOrigin: 'center center' }
    ], {
      duration: KLINE_MOTION_MS,
      delay,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      fill: 'backwards'
    });
    for (const wick of candle.querySelectorAll('.candle-wick')) {
      const length = wick.getTotalLength?.() || 0;
      if (length <= 0) continue;
      wick.animate([
        { strokeDasharray: `${length} ${length}`, strokeDashoffset: length },
        { strokeDasharray: `${length} ${length}`, strokeDashoffset: 0 }
      ], {
        duration: KLINE_MOTION_MS,
        delay,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'backwards'
      });
    }
  });
}

function animateHeatmapEntry() {
  if (prefersReducedMotion()) {
    els.heatmap.classList.remove('is-motion-pending');
    return;
  }
  // A focus event can trigger a second render while the cold entry animation
  // is pending. Restart against that new SVG instead of exposing it or letting
  // an obsolete schedule animate detached cells.
  const continuingEntry = els.heatmap.classList.contains('is-motion-pending');
  if (state.motion !== 'entry' && !continuingEntry) return;
  els.heatmap.classList.add('is-motion-pending');
  const generation = ++heatmapMotionGeneration;
  const startWhenVisible = () => {
    if (generation !== heatmapMotionGeneration) return;
    if (state.tab !== 'activity') {
      els.heatmap.classList.remove('is-motion-pending');
      return;
    }
    if (!document.hasFocus()) {
      window.addEventListener('focus', startWhenVisible, { once: true });
      return;
    }
    if (refreshRunning) {
      setTimeout(startWhenVisible, 16);
      return;
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (generation !== heatmapMotionGeneration || state.tab !== 'activity') return;
      const cells = Array.from(els.heatmap.querySelectorAll('.heat-base-layer .heat'));
      if (!cells.length) {
        els.heatmap.classList.remove('is-motion-pending');
        return;
      }
      const columns = cells.map((cell) => Number(cell.getAttribute('x') || 0));
      const first = Math.min(...columns);
      const last = Math.max(...columns);
      const delaySpan = HEATMAP_MOTION_MS - HEAT_CELL_MOTION_MS;
      cells.forEach((cell, index) => {
        const position = last > first ? (columns[index] - first) / (last - first) : 0;
        const animation = cell.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: HEAT_CELL_MOTION_MS,
          delay: position * delaySpan,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'both'
        });
        animation.finished.then(() => {
          if (!cell.isConnected) return;
          cell.removeAttribute('data-motion-hidden');
          cell.removeAttribute('opacity');
          animation.cancel();
        }).catch(() => {});
      });
      // On a cold BrowserWindow the animation effect is not composited until
      // the next paint. Keep the pre-paint guard for one more frame so there is
      // never a gap where the fully-rendered heatmap can flash through.
      requestAnimationFrame(() => {
        if (generation === heatmapMotionGeneration && state.tab === 'activity') {
          els.heatmap.classList.remove('is-motion-pending');
        }
      });
    }));
  };
  startWhenVisible();
}

function t(key, params) { return i18n.translate(state.locale, key, params); }

function effectiveCompactTokenUnits() {
  return compactTokenApi.effectiveCompactTokenUnits(state.compactTokenUnits, state.locale);
}

function applyTranslations() {
  document.querySelectorAll('[data-i18n]').forEach((node) => { node.textContent = t(node.getAttribute('data-i18n')); });
  document.documentElement.lang = state.locale;
  applyFontSettings(state.settings);
}

function applyAppearance(settings) {
  state.settings = settings;
  glassRenderingApi?.applyNativeMaterialClasses?.(nativeMaterialState);
  const opacity = glassRenderingApi?.usesNativeMaterial?.(nativeMaterialState)
    ? 0.68
    : Math.min(100, Math.max(0, settings?.glassOpacity ?? 68)) / 100;
  const depth = (glassRenderingApi?.usesNativeMaterial?.(nativeMaterialState) ? 32 : Math.min(100, Math.max(0, settings?.glassBlur ?? 32))) / 100;
  const isWindows = navigator.userAgent.toLowerCase().includes('windows');
  const isMac = navigator.userAgent.toLowerCase().includes('macintosh');
  const root = document.documentElement.style;
  root.setProperty('--glass-alpha', opacity.toFixed(2));
  root.setProperty('--line-alpha', (0.065 + depth * 0.0625).toFixed(3));
  root.setProperty('--line-strong-alpha', (0.128 + depth * 0.1).toFixed(3));
  document.documentElement.classList.toggle('is-windows', isWindows);
  document.body.classList.toggle('is-windows', isWindows);
  document.documentElement.classList.toggle('is-mac', isMac);
  document.body.classList.toggle('is-mac', isMac);
  applyReduceMotionPreference(settings?.reduceMotion);
  applyFontSettings(settings);
  applyThemeColors(settings?.themeColors);
  applyVendorColorOverrides(settings?.vendorColors);
  els.body.classList.toggle('flat', state.flat);
}

function applyFontSettings(settings) {
  const root = document.documentElement.style;
  const { interfaceFont, displayFont } = fontSettingsApi.resolveEffectiveFontSettings(settings, {
    interfaceDefault: fontSettingsApi.DEFAULT_DASHBOARD_INTERFACE_FONT
  });
  root.setProperty('--ui-font', interfaceFont);
  root.setProperty('--display-font', displayFont);
}

function applyThemeColors(overrides) {
  const root = document.documentElement.style;
  for (const { name, value } of themePresetsApi.themeCssVarEntries(overrides)) {
    if (value) root.setProperty(name, value);
    else root.removeProperty(name);
  }
  const resolved = themePresetsApi.mergeThemeColors(overrides);
  state.isLight = themePresetsApi.isLightHex(resolved.bg);
  document.documentElement.dataset.theme = state.isLight ? 'light' : 'dark';
}

function applyVendorColorOverrides(overrides) {
  const merged = themePresetsApi.mergeVendorColors(BRAND_VENDOR_COLORS, overrides);
  for (const key of Object.keys(BRAND_VENDOR_COLORS)) charts.clientColors[key] = merged[key];
}

function formatCompact(value) {
  return compactTokenApi.formatCompactTokens(value, effectiveCompactTokenUnits(), state.locale);
}
function formatDurationCompact(ms) {
  const totalMinutes = Math.max(0, Math.round(Number(ms || 0) / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return '0m';
}
function formatCost(usd) { return currencyApi.formatCurrencyFromUsd(usd, currencyApi.normalizeCurrency(state.currency)); }
function formatCostCompact(usd) {
  return compactMoneyApi.formatCompactCurrencyFromUsd(
    usd,
    state.currency,
    effectiveCompactTokenUnits(),
    state.locale
  );
}
function shortDate(key) { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(key)); return m ? `${Number(m[2])}/${Number(m[3])}` : String(key); }
function axisEvery(list) { return Math.max(1, Math.ceil(list.length / 9)); }
// Local, not UTC: the heatmap's day cells are local-day scoped, so a UTC "today"
// shifted the whole rolling year by a day for non-UTC users (#177).
function todayKey() { return charts.localDayKey(); }
function daysBetween(a, b) {
  return Math.round((Date.parse(`${String(b).slice(0, 10)}T00:00:00Z`) - Date.parse(`${String(a).slice(0, 10)}T00:00:00Z`)) / 86400000);
}
function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function monthLabel(ym) {
  const mo = Number(String(ym).slice(5));
  if (state.locale.startsWith('zh') || state.locale === 'ja') return `${mo}月`;
  if (state.locale === 'ko') return `${mo}월`;
  return new Date(Date.UTC(2000, mo - 1, 1)).toLocaleString('en-US', { month: 'short' });
}
function longDate(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(key));
  if (!m) return String(key);
  const mo = Number(m[2]), d = Number(m[3]);
  if (state.locale.startsWith('zh') || state.locale === 'ja') return `${mo}月${d}日`;
  if (state.locale === 'ko') return `${mo}월 ${d}일`;
  return new Date(Date.UTC(2000, mo - 1, d)).toLocaleString('en-US', { month: 'short', day: 'numeric' });
}
function chartSize() {
  return { w: Math.max(320, els.chart.clientWidth || 800), h: Math.max(200, els.chart.clientHeight || 360) };
}

function populateRangeSelect() {
  els.rangeSelect.innerHTML = RANGES.map((r) => {
    const active = r === state.range;
    return `<button type="button" class="range-btn${active ? ' active' : ''}" data-val="${r}" aria-pressed="${active}">${escapeHtml(t(`dashboard.range.${r}`))}</button>`;
  }).join('');
  els.rangeSelect.querySelectorAll('.range-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      if (state.range === e.target.dataset.val) return;
      state.range = e.target.dataset.val;
      state.motion = 'update';
      els.rangeSelect.querySelectorAll('.range-btn').forEach(b => {
        const active = b === e.target;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
      });
      render();
    });
  });
}

function displayColor(hex) {
  const raw = String(hex || '').trim();
  const shortMatch = /^#([0-9a-fA-F]{3})$/.exec(raw);
  const fullHex = shortMatch
    ? `#${shortMatch[1][0]}${shortMatch[1][0]}${shortMatch[1][1]}${shortMatch[1][1]}${shortMatch[1][2]}${shortMatch[1][2]}`
    : raw;
  const m = /^#([0-9a-fA-F]{6})$/.exec(fullHex);
  if (!m) return raw || (state.isLight ? '#457eb0' : '#6ab4f0');
  const r = parseInt(m[1].slice(0, 2), 16), g = parseInt(m[1].slice(2, 4), 16), b = parseInt(m[1].slice(4, 6), 16);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  if (state.isLight) {
    // Soften pure black brand inks into Studio Graphite charcoal so they harmonize
    // with the alabaster palette, and deepen very pale hues proportionally so
    // bars and swatches hold contrast against white cards.
    if (lum < 24) {
      const soften = (c) => Math.round(c + (44 - c) * 0.72);
      return `rgb(${soften(r)}, ${soften(g)}, ${soften(b)})`;
    }
    if (lum <= 165) return fullHex;
    const scale = 132 / lum;
    return `rgb(${Math.round(r * scale)}, ${Math.round(g * scale)}, ${Math.round(b * scale)})`;
  }
  // Brand colors like cursor/opencode/pi are pure black (#000000) and vanish on
  // the dark dashboard — lift very dark colors to a visible grey for swatches, bars and dots.
  if (lum >= 42) return fullHex;
  const lift = (c) => Math.round(c + (205 - c) * 0.62);
  return `rgb(${lift(r)}, ${lift(g)}, ${lift(b)})`;
}
function colorFor(key) {
  const base = state.stackBy === 'model' ? charts.modelColor(key) : (charts.clientColors[key] || charts.clientColors.default);
  return displayColor(base);
}

// The app's CSP (style-src 'self') blocks inline style="" attributes, so swatch/dot
// colors are carried in data-c and applied via the CSSOM (.style, which CSP allows).
function applySwatchColors(root) {
  root.querySelectorAll('[data-c]').forEach((el) => { el.style.background = el.getAttribute('data-c'); });
  root.querySelectorAll('[data-w]').forEach((el) => { el.style.setProperty('--bar-scale', el.getAttribute('data-w')); });
}

function renderLegend(model) {
  const totals = {};
  for (const bar of model.bars) for (const s of bar.segments) totals[s.key] = (totals[s.key] || 0) + s.value;
  const grand = Object.values(totals).reduce((a, b) => a + b, 0);
  const rows = (model.keys || []).map((k) => ({ key: k, value: totals[k] || 0 }))
    .filter((r) => r.value > 0)
    .sort((a, b) => b.value - a.value);
  if (!rows.length) {
    els.legend.innerHTML = '';
    return;
  }
  const titleKey = state.stackBy === 'model' ? 'dashboard.stack.model' : 'dashboard.stack.client';
  const denom = grand || 1;
  const header = `<div class="dash-legend-head">`
    + `<span class="dash-legend-title">${escapeHtml(t(titleKey))}</span>`
    + `<span class="dash-legend-total">${escapeHtml(formatCompact(grand))}</span>`
    + `</div>`;
  els.legend.innerHTML = header + rows.map((r) => {
    const label = escapeHtml(r.key);
    return `<div class="dash-legend-row">`
      + `<span class="dash-legend-name" title="${label}"><span class="dash-legend-swatch" data-c="${escapeHtml(colorFor(r.key))}"></span>${label}</span>`
      + `<span class="dash-legend-val">${escapeHtml(formatCompact(r.value))}</span>`
      + `<span class="dash-legend-pct">${(r.value / denom * 100).toFixed(1)}%</span>`
      + `</div>`;
  }).join('');
  applySwatchColors(els.legend);
}

function renderTrends() {
  const previousKind = state.chartKind;
  const previousGeometry = captureGeometry(els.chart, '.bar-stack[data-motion-key]');
  const daily = charts.clampDaily(state.history?.daily || [], state.range === 'all' ? 0 : Number(state.range));
  if (daily.length === 0) { els.chart.innerHTML = ''; els.legend.innerHTML = ''; state.chartModel = null; return; }
  const pad = { padTop: 12, padRight: 16, padBottom: 26, padLeft: 56 };
  
  if (state.mode === 'kline') {
    els.legend.innerHTML = ''; // Clear legend first to let chart expand
    const { w, h } = chartSize(); // Now measure correct expanded size
    const span = daysBetween(daily[0].date, daily[daily.length - 1].date) + 1;
    const target = Math.max(8, Math.round((w - pad.padLeft - pad.padRight) / 24));
    const bucketDays = span <= 10 ? 2 : Math.max(3, Math.round(span / target));
    const model = charts.candleChart(daily, { width: w, height: h, gap: 0.4, metric: 'tokens', bucketDays, ...pad });
    state.chartModel = model; state.chartKind = 'candle';
    const every = axisEvery(model.candles);
    els.chart.innerHTML = charts.candleChartSvg(model, { yTicks: 4, formatTick: formatCompact, axisLabel: (c, i) => (i % every === 0 ? shortDate(c.key) : '') });
    animateChartGeometry(previousGeometry, { fromZero: state.motion === 'entry' || previousKind !== 'candle' });
    return;
  }
  
  // For bars, the legend occupies vertical space which shrinks the chart.
  // Generate a dummy model to render the legend first and force a layout reflow.
  const tempModel = charts.dailyBarsChart(daily, { width: 100, height: 100, gap: 0.3, stackBy: state.stackBy, metric: 'tokens', ...pad });
  renderLegend(tempModel);
  
  // Now that the legend is in the DOM, measuring chartSize() forces a synchronous 
  // reflow and returns the correct squished height for the chart wrapper.
  const { w, h } = chartSize();
  const model = charts.dailyBarsChart(daily, { width: w, height: h, gap: 0.3, stackBy: state.stackBy, metric: 'tokens', ...pad });
  state.chartModel = model; state.chartKind = 'bars';
  const every = axisEvery(model.bars);
  els.chart.innerHTML = charts.barsChartSvg(model, { colorFor, yTicks: 4, formatTick: formatCompact, axisLabel: (bar, i) => (i % every === 0 ? shortDate(bar.label) : '') });
  animateChartGeometry(previousGeometry, { fromZero: state.motion === 'entry' || state.motion === 'series' || previousKind !== 'bars' });
}

function renderBreakdown() {
  const elsBreakdown = document.getElementById('dashBreakdown');
  if (!elsBreakdown) return;
  const previousBars = captureGeometry(elsBreakdown, '.dash-bd-bar-fill[data-motion-key]');
  const daily = state.history?.daily || [];
  if (daily.length === 0) { elsBreakdown.innerHTML = ''; return; }
  
  const clientTotals = {};
  const modelTotals = {};
  let grandTotal = 0;
  
  for (const d of daily) {
    if (d.perClient) {
      Object.entries(d.perClient).forEach(([k, v]) => {
        const client = k === 'antigravity-cli' ? 'antigravity' : k;
        clientTotals[client] = (clientTotals[client] || 0) + Number(v.tokens || 0);
      });
    }
    if (d.perModel) Object.entries(d.perModel).forEach(([k, v]) => modelTotals[k] = (modelTotals[k] || 0) + Number(v.tokens || 0));
    grandTotal += Number(d.tokens || 0);
  }
  
  const buildCol = (titleKey, map, colorFn) => {
    const rows = Object.entries(map).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 5);
    if (rows.length === 0) return '';
    const maxVal = Math.max(...rows.map(x => x[1]));
    const html = rows.map(([key, val]) => {
      const pctGrand = grandTotal > 0 ? (val / grandTotal * 100).toFixed(1) : '0.0';
      const pctMax = maxVal > 0 ? (val / maxVal * 100).toFixed(1) : '0.0';
      const color = escapeHtml(displayColor(colorFn(key)));
      const motionKey = `${titleKey}:${encodeURIComponent(key)}`;
      const label = escapeHtml(key);
      return `<div class="dash-bd-row">
        <span class="dash-bd-name" title="${label}"><span class="dash-bd-swatch" data-c="${color}"></span>${label}</span>
        <div class="dash-bd-bar-bg"><div class="dash-bd-bar-fill" data-motion-key="${motionKey}" data-w="${Number(pctMax) / 100}" data-c="${color}"></div></div>
        <span class="dash-bd-val">${escapeHtml(formatCompact(val))}</span>
        <span class="dash-bd-pct">${pctGrand}%</span>
      </div>`;
    }).join('');
    return `<div class="dash-breakdown-col"><div class="dash-breakdown-title" data-i18n="${titleKey}">${escapeHtml(t(titleKey))}</div>${html}</div>`;
  };
  
  const colModel = buildCol('dashboard.stack.model', modelTotals, charts.modelColor);
  const colClient = buildCol('dashboard.stack.client', clientTotals, (k) => charts.clientColors[k] || charts.clientColors.default);
  
  elsBreakdown.innerHTML = colModel + colClient;
  applySwatchColors(elsBreakdown);
  if (state.motion !== 'none' && !prefersReducedMotion()) {
    for (const fill of elsBreakdown.querySelectorAll('.dash-bd-bar-fill[data-motion-key]')) {
      const trackWidth = fill.parentElement?.getBoundingClientRect().width || 0;
      const old = state.motion === 'entry' ? null : previousBars.get(fill.dataset.motionKey);
      const fromScale = old && trackWidth > 0 ? old.width / trackWidth : 0;
      fill.animate([{ transform: `scaleX(${fromScale})` }, { transform: `scaleX(${fill.dataset.w})` }], {
        duration: DATA_MOTION_MS,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'backwards'
      });
    }
  }
}

function balanceStatCards() {
  const cards = Array.from(els.cards.querySelectorAll('.dash-card'));
  if (!cards.length) return;
  els.cards.style.setProperty('--stat-count', String(cards.length));
  // 4x2 desktop KPI grid breathes cleanly without squeezing 8 metrics into
  // slivers; clear any stale inline columns so CSS responsive grid owns layout.
  els.cards.style.removeProperty('grid-template-columns');
}

function renderActivity() {
  const daily = charts.computeHeatmapIntensities(state.history?.daily || []);
  const end = todayKey();
  // Start at the 1st of the month 11 months back → exactly 12 distinct months (Jul→Jun),
  // like GitHub/codex, so there's no duplicate leading month label.
  const now = new Date(`${end}T00:00:00Z`);
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1)).toISOString().slice(0, 10);
  const intensityKey = state.heatmapMetric === 'cost' ? 'costIntensity' : 'tokenIntensity';
  const avail = Math.max(0, (els.heatmap.clientWidth || 0) - 32);
  const gap = avail > 0 && avail < 560 ? 2 : avail > 0 && avail < 680 ? 3 : 4;
  let heat = charts.contribHeatmap(daily, { cell: 14, gap, startDate: start, endDate: end, intensityKey });
  if (heat.weeks > 0 && avail > 0) {
    // Size cells to the inner plot width (excluding recessed well padding) so
    // the 12-month grid fits edge-to-edge without triggering a horizontal bar.
    const minCell = avail < 680 ? 7 : 9;
    const cell = Math.max(minCell, Math.min(22, Math.floor(((avail - Math.max(0, heat.weeks - 1) * gap) / heat.weeks) * 100) / 100));
    heat = charts.contribHeatmap(daily, { cell, gap, startDate: start, endDate: end, intensityKey });
  }
  const hideHeatmapForEntry = !prefersReducedMotion()
    && (state.motion === 'entry' || els.heatmap.classList.contains('is-motion-pending'));
  els.heatmap.innerHTML = heat.cells.length
    ? charts.heatmapSvg(heat, { monthLabel: (m) => monthLabel(m.label), initialHidden: hideHeatmapForEntry })
    : '';
  animateHeatmapEntry();
  state.dayMap = new Map((state.history?.daily || []).map((d) => [String(d.date).slice(0, 10), { tokens: Number(d.tokens || 0), cost: Number(d.cost || 0) }]));
  const cards = charts.statsCards(state.history?.summary || {});
  const LABELS = {
    totalTokens: 'dashboard.stat.totalTokens', totalCost: 'dashboard.stat.totalCost',
    activeDays: 'trends.activeDays', currentStreak: 'trends.currentStreak',
    activeTimeMs: 'trends.activeTime', peakDayTokens: 'trends.peakDay',
    favoriteModel: 'dashboard.stat.favoriteModel', messages: 'dashboard.stat.messages'
  };
  els.cards.innerHTML = charts.statsCardsHtml(cards, {
    label: (k) => t(LABELS[k] || k),
    format: (c) => (c.kind === 'cost' ? formatCostCompact(c.value)
      : c.kind === 'duration' ? formatDurationCompact(c.value)
        : c.kind === 'model' ? (c.value || '—') : formatCompact(c.value))
  });
  balanceStatCards();
  renderBreakdown();
  renderRotationPlanner();
  renderResetTimeline();
  renderWeeklyInsights();
  void renderClockOptimizer();
  void renderGitProfiler();
}

function renderRotationPlanner() {
  const body = document.getElementById('dashRotationBody');
  const statusEl = document.getElementById('dashRotationStatus');
  if (!body || !rotationPlannerApi) return;

  const tz = state.settings?.notifications?.timeZone || '';
  const plan = rotationPlannerApi.buildRotationPlan(state.stats?.limits, {
    nowMs: Date.now(),
    horizonHours: state.rotationHours,
    intensity: state.rotationIntensity,
    timeZone: tz
  });

  if (statusEl) {
    statusEl.className = 'dash-rot-badge';
    if (plan.accountCount === 0 || plan.segments.length === 0) {
      statusEl.textContent = '';
    } else if (plan.zeroDowntime) {
      statusEl.classList.add('is-zero');
      statusEl.textContent = `${t('dashboard.rotation.zeroDowntime')} · 100%`;
    } else {
      statusEl.classList.add('is-gap');
      statusEl.textContent = t('dashboard.rotation.coverage', { pct: Math.round(plan.coveragePercent) });
    }
  }

  if (plan.accountCount === 0 || plan.segments.length === 0) {
    body.innerHTML = `<div class="dash-insight-empty">${escapeHtml(t('dashboard.rotation.empty'))}</div>`;
    return;
  }

  const barHtml = plan.segments.map((seg) => {
    const isGap = seg.kind === 'gap';
    const label = isGap ? t('dashboard.rotation.gap') : seg.shortLabel;
    const tip = isGap
      ? `${seg.timeRange} · ${t('dashboard.rotation.gap')} (${formatTimelineEta(seg.durationMinutes * 60_000)})`
      : `${seg.timeRange} · ${seg.displayLabel}${seg.accountDisplay && seg.accountDisplay !== 'Default' ? ` (${seg.accountDisplay})` : ''} · ${Math.round(seg.startRemainingPct)}% → ${Math.round(seg.endRemainingPct)}%`;
    const style = isGap
      ? `flex-basis:${seg.widthPercent}%;flex-grow:${Math.max(1, seg.durationMinutes)};`
      : `flex-basis:${seg.widthPercent}%;flex-grow:${Math.max(1, seg.durationMinutes)};background:${escapeHtml(seg.color)};`;
    const showLabel = seg.widthPercent >= 11;
    return `<div class="dash-rot-seg${isGap ? ' is-gap' : ''}" style="${style}" title="${escapeHtml(tip)}">${showLabel ? escapeHtml(label) : ''}</div>`;
  }).join('');

  const tickCount = 4;
  const ticks = [];
  for (let i = 0; i <= tickCount; i += 1) {
    const ts = plan.startMs + ((plan.endMs - plan.startMs) * (i / tickCount));
    ticks.push(`<span>${escapeHtml(rotationPlannerApi.formatClockTime(ts, tz))}</span>`);
  }

  const flowHtml = plan.segments.slice(0, 8).map((seg, idx) => {
    const isGap = seg.kind === 'gap';
    const isNow = idx === 0 && !isGap;
    const acctText = !isGap && seg.accountDisplay && seg.accountDisplay !== 'Default'
      ? `<span class="dash-rot-acct" title="${escapeHtml(seg.accountDisplay)}">${escapeHtml(seg.accountDisplay)}</span>`
      : '';
    const dotStyle = isGap ? 'background:var(--muted);opacity:0.45;' : `background:${escapeHtml(seg.color)};`;
    const chip = `<div class="dash-rot-chip${isNow ? ' is-now' : ''}${isGap ? ' is-gap' : ''}">
      <span class="dash-rot-dot" style="${dotStyle}"></span>
      <span class="dash-rot-time">${escapeHtml(seg.timeRange)}</span>
      <span class="dash-rot-label">${escapeHtml(isGap ? t('dashboard.rotation.gap') : seg.shortLabel)}</span>
      ${acctText}
    </div>`;
    return idx > 0 ? `<span class="dash-rot-arrow" aria-hidden="true">→</span>${chip}` : chip;
  }).join('');

  const leftSummary = plan.nowAccount
    ? `${t('dashboard.rotation.now')}: ${plan.nowAccount.displayLabel}${plan.nowAccount.accountDisplay && plan.nowAccount.accountDisplay !== 'Default' ? ` (${plan.nowAccount.accountDisplay})` : ''}`
    : t('dashboard.rotation.gap');
  const rightSummary = plan.nextSwitch
    ? `${t('dashboard.rotation.nextSwitch')}: ${plan.nextSwitch.toShortLabel} · ${plan.nextSwitch.atClock} (${formatTimelineEta(plan.nextSwitch.inMinutes * 60_000)})`
    : `${plan.accountCount} ${plan.accountCount === 1 ? 'account' : 'accounts'}`;

  body.innerHTML = `<div class="dash-rot-bar" role="img" aria-label="${escapeHtml(t('dashboard.rotation.title'))}">${barHtml}</div>
    <div class="dash-rot-axis">${ticks.join('')}</div>
    <div class="dash-rot-flow">${flowHtml}</div>
    <div class="dash-rot-summary"><span>${escapeHtml(leftSummary)}</span><span>${escapeHtml(rightSummary)}</span></div>`;
}

function formatTimelineEta(msDiff) {
  const mins = Math.max(1, Math.round(msDiff / 60_000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

function formatHourShort(h) {
  const n = ((h % 24) + 24) % 24;
  if (n === 0) return '12 AM';
  if (n < 12) return `${n} AM`;
  if (n === 12) return '12 PM';
  return `${n - 12} PM`;
}

function renderResetTimeline() {
  const container = document.getElementById('dashResetTimeline');
  const countEl = document.getElementById('dashTimelineCount');
  if (!container) return;
  const nowMs = Date.now();
  const horizonMs = 24 * 3_600_000;
  const providers = Array.isArray(state.stats?.limits?.providers) ? state.stats.limits.providers : [];
  const rows = [];

  for (const p of providers) {
    if (!p || p.status !== 'ok') continue;
    const windows = Array.isArray(p.windows) ? p.windows : [];
    const label = p.providerLabel || p.provider || 'Provider';
    const acct = p.accountEmail || p.accountName || p.accountLabel || '';
    for (const w of windows) {
      if (!w || !w.resetsAt || w.boundaryKind === 'expiry' || w.metric === 'credits') continue;
      const ts = Date.parse(String(w.resetsAt));
      if (!Number.isFinite(ts) || ts <= nowMs || ts > nowMs + horizonMs) continue;
      const usedPct = Number.isFinite(Number(w.usedPercent)) ? Math.max(0, Math.min(100, Number(w.usedPercent))) : null;
      const remPct = usedPct !== null ? Math.max(0, Math.round((100 - usedPct) * 10) / 10) : null;
      const offsetPct = Math.max(3, Math.min(97, ((ts - nowMs) / horizonMs) * 100));
      const cls = usedPct !== null && usedPct >= 100 ? 'exhausted' : (usedPct !== null && usedPct >= 80 ? 'warning' : 'ok');
      rows.push({ ts, iso: String(w.resetsAt), label, acct, winLabel: w.label || w.kind || 'Quota', remPct, offsetPct, cls });
    }
  }

  rows.sort((a, b) => a.ts - b.ts);
  if (countEl) countEl.textContent = rows.length > 0 ? String(rows.length) : '';
  if (rows.length === 0) {
    container.innerHTML = `<div class="dash-insight-empty">${escapeHtml(t('dashboard.timeline.empty'))}</div>`;
    return;
  }

  const tz = state.settings?.notifications?.timeZone || undefined;
  container.innerHTML = rows.slice(0, 8).map((r) => {
    let timeStr;
    try {
      timeStr = new Intl.DateTimeFormat(state.locale || 'en', {
        hour: 'numeric',
        minute: '2-digit',
        ...(tz && tz !== 'auto' ? { timeZone: tz } : {})
      }).format(new Date(r.ts));
    } catch (_) {
      timeStr = new Date(r.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    }
    const name = `${r.label}${r.acct ? ` (${r.acct})` : ''} — ${r.winLabel}`;
    const remNote = r.remPct !== null ? `${r.remPct}%` : '';
    return `<div class="dash-tl-row">
      <div class="dash-tl-top"><span class="dash-tl-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span><span class="dash-tl-eta">${escapeHtml(formatTimelineEta(r.ts - nowMs))}</span></div>
      <div class="dash-tl-track"><div class="dash-tl-marker ${escapeHtml(r.cls)}" style="left:${r.offsetPct.toFixed(1)}%"></div></div>
      <div class="dash-tl-sub"><span>${escapeHtml(timeStr)}</span><span>${escapeHtml(remNote)}</span></div>
    </div>`;
  }).join('');
}

function renderWeeklyInsights() {
  const container = document.getElementById('dashWeeklyInsights');
  if (!container) return;
  const daily = (state.history?.daily || []).slice(-7);
  let weekTokens = 0;
  let weekCost = 0;
  let activeDays = 0;
  const clientMap = {};
  const modelMap = {};
  for (const d of daily) {
    const tok = Number(d?.tokens || 0);
    const cost = Number(d?.cost || 0);
    if (tok > 0) { weekTokens += tok; activeDays += 1; }
    if (cost > 0) weekCost += cost;
    if (d?.perClient) {
      for (const [k, v] of Object.entries(d.perClient)) {
        const id = k === 'antigravity-cli' ? 'antigravity' : k;
        clientMap[id] = (clientMap[id] || 0) + Number(v?.tokens ?? v ?? 0);
      }
    }
    if (d?.perModel) {
      for (const [k, v] of Object.entries(d.perModel)) {
        modelMap[k] = (modelMap[k] || 0) + Number(v?.tokens ?? v ?? 0);
      }
    }
  }

  const topTool = Object.entries(clientMap).sort((a, b) => b[1] - a[1])[0] || null;
  const topModel = Object.entries(modelMap).sort((a, b) => b[1] - a[1])[0] || null;

  const cacheSrc = state.stats?.periods?.week || state.stats?.periods?.month || state.stats?.periods?.today || {};
  const cacheRead = Math.max(0, Number(cacheSrc.cacheRead || cacheSrc.cacheReadTokens || 0) || 0);
  const inputTok = Math.max(0, Number(cacheSrc.input || cacheSrc.inputTokens || 0) || 0);
  const hitRate = (inputTok + cacheRead) > 0 ? Math.round((cacheRead / (inputTok + cacheRead)) * 1000) / 10 : 0;
  const srcCost = Number(cacheSrc.costUsd || cacheSrc.cost || 0) || 0;
  const srcTotal = Number(cacheSrc.totalTokens || 0) || 0;
  const uncached = Math.max(1, srcTotal - cacheRead * 0.9);
  const blendedRate = srcCost > 0 ? Math.max(0.5e-6, Math.min(6e-6, srcCost / uncached)) : 2.5e-6;
  const cacheSavingsUsd = cacheRead > 0 ? cacheRead * blendedRate * 0.9 : 0;

  const hourly = new Array(24).fill(0);
  const nowMs = Date.now();
  const sevenDaysAgo = nowMs - 7 * 86_400_000;
  const seen = new Set();
  for (const map of [state.stats?.periods?.week?.sessions, state.stats?.periods?.month?.sessions, state.stats?.periods?.today?.sessions]) {
    if (!map || typeof map !== 'object') continue;
    for (const [key, s] of Object.entries(map)) {
      if (!s || seen.has(key)) continue;
      const rawTs = s.lastActivityAt || s.updatedAt || s.startedAt;
      const ts = typeof rawTs === 'number' ? rawTs : Date.parse(String(rawTs || ''));
      if (!Number.isFinite(ts) || ts < sevenDaysAgo) continue;
      seen.add(key);
      const h = new Date(ts).getHours();
      hourly[h] += Math.max(1, Number(s.totalTokens || s.tokens || 1) || 1);
    }
  }

  let peakStart = -1;
  let peakSum = 0;
  for (let h = 0; h < 24; h += 1) {
    const s = hourly[h] + hourly[(h + 1) % 24] + hourly[(h + 2) % 24];
    if (s > peakSum) { peakSum = s; peakStart = h; }
  }
  const peakLabel = peakStart >= 0 ? `${formatHourShort(peakStart)} – ${formatHourShort(peakStart + 3)}` : '—';
  const maxHour = Math.max(1, ...hourly);
  const peakSet = new Set(peakStart >= 0 ? [peakStart, (peakStart + 1) % 24, (peakStart + 2) % 24] : []);

  if (weekTokens === 0 && cacheRead === 0 && peakStart < 0) {
    container.innerHTML = `<div class="dash-insight-empty">${escapeHtml(t('dashboard.insights.empty'))}</div>`;
    return;
  }

  const sparkHtml = peakStart >= 0
    ? `<div class="dash-peak-bars" title="${escapeHtml(t('dashboard.insights.peakHours'))}">${hourly.map((v, h) => {
      const pct = Math.max(6, Math.round((v / maxHour) * 100));
      return `<div class="dash-peak-bar${peakSet.has(h) ? ' peak' : ''}" style="height:${pct}%"></div>`;
    }).join('')}</div>`
    : '';

  container.innerHTML = `<div class="dash-insight-cards">
    <div class="dash-insight-stat">
      <div class="dash-insight-k">${escapeHtml(t('dashboard.insights.cacheSavings'))}</div>
      <div class="dash-insight-v savings">${escapeHtml(formatCostCompact(cacheSavingsUsd))}</div>
      <div class="dash-insight-s">${escapeHtml(hitRate > 0 ? `${hitRate}% hit · ${formatCompact(cacheRead)}` : '—')}</div>
    </div>
    <div class="dash-insight-stat">
      <div class="dash-insight-k">${escapeHtml(t('dashboard.insights.peakHours'))}</div>
      <div class="dash-insight-v">${escapeHtml(peakLabel)}</div>
      <div class="dash-insight-s">${escapeHtml(`${activeDays}/7d · ${formatCompact(weekTokens)}`)}</div>
    </div>
    <div class="dash-insight-stat">
      <div class="dash-insight-k">${escapeHtml(t('dashboard.insights.topTool'))}</div>
      <div class="dash-insight-v">${escapeHtml(topTool ? topTool[0] : '—')}</div>
      <div class="dash-insight-s">${escapeHtml(topTool ? formatCompact(topTool[1]) : '—')}</div>
    </div>
    <div class="dash-insight-stat">
      <div class="dash-insight-k">${escapeHtml(t('dashboard.insights.topModel'))}</div>
      <div class="dash-insight-v">${escapeHtml(topModel ? topModel[0] : '—')}</div>
      <div class="dash-insight-s">${escapeHtml(weekCost > 0 ? formatCostCompact(weekCost) : '—')}</div>
    </div>
  </div>${sparkHtml}`;
}

function renderNow() {
  hideTooltip();
  const hasData = (state.history?.daily || []).length > 0 || (state.history?.monthly || []).length > 0;
  els.empty.classList.toggle('hidden', hasData);
  els.trendsPane.classList.toggle('hidden', state.tab !== 'trends');
  els.activityPane.classList.toggle('hidden', state.tab !== 'activity');
  els.tabs.forEach((tab) => {
    const active = tab.dataset.tab === state.tab;
    tab.classList.toggle('active', active);
    if (active) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  });
  els.modeBtns.forEach((b) => { const active = b.dataset.mode === state.mode; b.classList.toggle('active', active); b.setAttribute('aria-pressed', String(active)); });
  els.stackBtns.forEach((b) => { const active = b.dataset.stack === state.stackBy; b.classList.toggle('active', active); b.setAttribute('aria-pressed', String(active)); });
  els.heatmapMetricBtns.forEach((b) => { const active = b.dataset.val === state.heatmapMetric; b.classList.toggle('active', active); b.setAttribute('aria-pressed', String(active)); });
  document.querySelector('[data-control="stack"]').style.display = state.mode === 'kline' ? 'none' : '';
  if (state.tab === 'trends') {
    heatmapMotionGeneration += 1;
    els.heatmap.classList.remove('is-motion-pending');
    renderTrends();
  } else {
    renderActivity();
  }
  state.motion = 'none';
}

const dashboardRenderScheduler = statsRenderSchedulerApi.createStatsRenderScheduler({
  isHidden: () => dashboardReady && document.hidden,
  render: renderNow
});

function render() {
  dashboardRenderScheduler.request();
}

function scheduleDashboardRefresh() {
  if (dashboardRefreshFrame) cancelAnimationFrame(dashboardRefreshFrame);
  dashboardRefreshFrame = requestAnimationFrame(() => {
    dashboardRefreshFrame = 0;
    if (document.hidden || refreshRunning) return;
    refreshQueued = false;
    void refresh();
  });
}

function handleDashboardVisibilityChange() {
  if (!dashboardRenderScheduler.visibilityChanged()) return;
  if (!document.hidden) {
    scheduleDashboardRefresh();
    return;
  }
  if (dashboardRefreshFrame) cancelAnimationFrame(dashboardRefreshFrame);
  dashboardRefreshFrame = 0;
}

document.addEventListener('visibilitychange', handleDashboardVisibilityChange);

function hideTooltip() { els.tooltip.classList.add('hidden'); }

function positionTooltip(ev) {
  els.tooltip.classList.remove('hidden');
  const rect = els.tooltip.getBoundingClientRect();
  const pad = 14;
  let x = ev.clientX + pad;
  let y = ev.clientY + pad;
  if (x + rect.width > window.innerWidth - 8) x = ev.clientX - rect.width - pad;
  if (y + rect.height > window.innerHeight - 8) y = ev.clientY - rect.height - pad;
  els.tooltip.style.left = `${Math.max(8, x)}px`;
  els.tooltip.style.top = `${Math.max(8, y)}px`;
}

function showBarTooltip(bar, ev) {
  const segs = (bar.segments || []).filter((s) => s.value > 0).sort((a, b) => b.value - a.value);
  const rows = segs.map((s) =>
    `<div class="tt-row"><span class="tt-dot" data-c="${colorFor(s.key)}"></span><span class="tt-name">${escapeHtml(s.key)}</span><span class="tt-val">${escapeHtml(formatCompact(s.value))}</span></div>`
  ).join('');
  els.tooltip.innerHTML = `<div class="tt-head">${escapeHtml(shortDate(bar.label))} · ${escapeHtml(formatCompact(bar.total))}</div>${rows}`;
  applySwatchColors(els.tooltip);
  positionTooltip(ev);
}

function showCandleTooltip(c, ev) {
  // Each candle spans a bucket of days: O = first day, C = last day, H/L = busiest/quietest.
  const head = c.endKey && c.endKey !== c.key ? `${longDate(c.key)} – ${longDate(c.endKey)}` : longDate(c.key);
  const ohlc = [['O', c.open], ['H', c.high], ['L', c.low], ['C', c.close]];
  els.tooltip.innerHTML = `<div class="tt-head">${escapeHtml(head)}</div>`
    + ohlc.map(([k, v]) => `<div class="tt-row"><span class="tt-name">${k}</span><span class="tt-val">${escapeHtml(formatCompact(v))}</span></div>`).join('');
  positionTooltip(ev);
}

function showHeatTooltip(date, day, ev) {
  const tokens = day ? day.tokens : 0;
  const cost = day ? day.cost : 0;
  const tokLabel = t('dashboard.heatmap.tokens');
  const costLabel = t('dashboard.heatmap.cost');
  let html = `<div class="tt-head">${escapeHtml(longDate(date))}</div>`;
  html += `<div class="tt-row"><span class="tt-name">${escapeHtml(tokLabel)}</span><span class="tt-val">${escapeHtml(formatCompact(tokens))}</span></div>`;
  if (cost > 0) html += `<div class="tt-row"><span class="tt-name">${escapeHtml(costLabel)}</span><span class="tt-val">${escapeHtml(formatCost(cost))}</span></div>`;
  els.tooltip.innerHTML = html;
  positionTooltip(ev);
}

let refreshRunning = false;
let refreshQueued = false;

async function refresh() {
  if (refreshRunning) {
    refreshQueued = true;
    return;
  }
  refreshRunning = true;
  try {
    state.motion = state.history ? 'update' : 'entry';
    const [history, stats] = await Promise.all([
      window.tokenMonitor.getDashboardHistory(),
      typeof window.tokenMonitor.getStats === 'function'
        ? window.tokenMonitor.getStats().catch(() => state.stats)
        : Promise.resolve(state.stats)
    ]);
    state.history = history;
    if (stats) state.stats = stats;
    render();
  } catch (error) {
    state.motion = 'none';
    console.log(`[dashboard] history failed: ${error.message}`);
  } finally {
    refreshRunning = false;
    if (refreshQueued && !document.hidden) {
      refreshQueued = false;
      void refresh();
    }
  }
}

async function boot() {
  const materialPush = window.tokenMonitor.onNativeMaterialState;
  if (typeof materialPush === 'function') {
    materialPush((next) => {
      nativeMaterialRevision += 1;
      nativeMaterialState = glassRenderingApi.normalizeNativeMaterialState(next);
      glassRenderingApi.applyNativeMaterialClasses(nativeMaterialState);
      applyAppearance(state.settings || {});
    });
  }
  const materialQueryRevision = nativeMaterialRevision;
  try {
    const initialMaterial = await window.tokenMonitor.getNativeMaterialState?.();
    if (materialQueryRevision === nativeMaterialRevision && initialMaterial) {
      nativeMaterialState = glassRenderingApi.normalizeNativeMaterialState(initialMaterial);
      glassRenderingApi.applyNativeMaterialClasses(nativeMaterialState);
    }
  } catch (_) {}
  let settings = {};
  try { settings = await window.tokenMonitor.getSettings(); } catch (_) {}
  state.locale = i18n.resolveLocale(settings.locale || settings.language, navigator.languages);
  state.settings = settings;
  state.currency = settings.currency || 'USD';
  state.compactTokenUnits = compactTokenApi.normalizeCompactTokenUnits(settings.compactTokenUnits);
  if (settings.currencyRatesEffective && window.TokenMonitorCurrency?.configureRates) {
    window.TokenMonitorCurrency.configureRates(settings.currencyRatesEffective);
  }
  state.flat = settings.dashboardFlat === true;
  state.heatmapMetric = settings.heatmapMetric || 'cost';
  applyAppearance(settings);
  applyTranslations();
  populateRangeSelect();
  render();
  await refresh();
  dashboardReady = true;
  window.tokenMonitor.dashboard.ready();
}

// Effective rates can change after boot (auto refresh / manual override). The
// dashboard shares the main window's preload, so it receives the same push.
window.tokenMonitor.onSettingsPush?.((next) => {
  if (!next) return;
  state.settings = { ...(state.settings || {}), ...next };
  if ('dashboardFlat' in next) {
    state.flat = next.dashboardFlat === true;
    els.body.classList.toggle('flat', state.flat);
  }
  const previousIsLight = state.isLight;
  // applyAppearance applies the motion preference itself; remember the old one
  // so a changed preference still repaints below.
  const previousReduceMotion = state.reduceMotion;
  applyAppearance(state.settings);
  applyFontSettings(next);
  let needsRender = state.isLight !== previousIsLight || 'vendorColors' in next;
  const nextLocale = i18n.resolveLocale(next.locale || next.language, navigator.languages);
  if (state.locale !== nextLocale) {
    state.locale = nextLocale;
    applyTranslations();
    populateRangeSelect();
    needsRender = true;
  }
  const nextCompactTokenUnits = compactTokenApi.normalizeCompactTokenUnits(next.compactTokenUnits);
  if (state.compactTokenUnits !== nextCompactTokenUnits) {
    state.compactTokenUnits = nextCompactTokenUnits;
    needsRender = true;
  }
  if (next.currencyRatesEffective && window.TokenMonitorCurrency?.configureRates) {
    window.TokenMonitorCurrency.configureRates(next.currencyRatesEffective);
    // A rate-only change (auto refresh / same-currency manual override) keeps
    // the currency code identical, so the code-change branch below won't fire —
    // repaint explicitly or the already-rendered costs stay stale.
    needsRender = true;
  }
  if (next.currency && state.currency !== next.currency) {
    state.currency = next.currency;
    needsRender = true;
  }
  if (state.reduceMotion !== previousReduceMotion) needsRender = true;
  const nextMetric = next.heatmapMetric || 'cost';
  if (state.heatmapMetric !== nextMetric) {
    state.heatmapMetric = nextMetric;
    needsRender = true;
  }
  if (needsRender) render();
});

reducedMotionMedia?.addEventListener?.('change', () => {
  if (state.reduceMotion !== 'system') return;
  applyReduceMotionPreference('system');
  render();
});

function handleDashboardHistoryChanged() {
  if (document.hidden) {
    refreshQueued = true;
    return;
  }
  void refresh();
}

window.tokenMonitor.onDashboardHistoryChanged?.(handleDashboardHistoryChanged);
window.tokenMonitor.onStatsPush?.((nextStats) => {
  if (!nextStats) return;
  state.stats = nextStats;
  if (!document.hidden && state.tab === 'activity') {
    renderRotationPlanner();
    renderResetTimeline();
    renderWeeklyInsights();
  }
});

els.rotationHoursBtns.forEach((b) => b.addEventListener('click', () => {
  const next = Number(b.dataset.val);
  if (!Number.isFinite(next) || state.rotationHours === next) return;
  state.rotationHours = next;
  els.rotationHoursBtns.forEach((x) => {
    const active = x === b;
    x.classList.toggle('active', active);
    x.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  renderRotationPlanner();
}));

els.rotationIntensityBtns.forEach((b) => b.addEventListener('click', () => {
  const next = String(b.dataset.val || 'balanced');
  if (state.rotationIntensity === next) return;
  state.rotationIntensity = next;
  els.rotationIntensityBtns.forEach((x) => {
    const active = x === b;
    x.classList.toggle('active', active);
    x.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  renderRotationPlanner();
}));

els.tabs.forEach((tab) => tab.addEventListener('click', () => {
  if (state.tab === tab.dataset.tab) return;
  state.tab = tab.dataset.tab;
  state.motion = 'entry';
  els.tabs.forEach((x) => x.classList.toggle('active', x === tab));
  render();
}));
els.stackBtns.forEach((b) => b.addEventListener('click', () => {
  if (state.stackBy === b.dataset.stack) return;
  state.stackBy = b.dataset.stack;
  state.motion = 'series';
  render();
}));
els.modeBtns.forEach((b) => b.addEventListener('click', () => {
  if (state.mode === b.dataset.mode) return;
  state.mode = b.dataset.mode;
  state.motion = 'update';
  render();
}));
els.heatmapMetricBtns.forEach((b) => b.addEventListener('click', () => {
  if (state.heatmapMetric === b.dataset.val) return;
  state.heatmapMetric = b.dataset.val;
  state.motion = 'none';
  render();
  window.tokenMonitor.updateSettings({ heatmapMetric: state.heatmapMetric });
}));
els.colorModeToggle?.addEventListener('click', () => {
  const presets = themePresetsApi?.THEME_PRESETS || [];
  const nextId = state.isLight ? 'default' : 'porcelain';
  const preset = presets.find((entry) => entry.id === nextId);
  if (!preset) return;
  const themeColors = { ...preset.colors };
  applyThemeColors(themeColors);
  window.tokenMonitor.updateSettings({ themeColors });
});
els.themeToggle.addEventListener('click', () => { state.flat = !state.flat; els.body.classList.toggle('flat', state.flat); window.tokenMonitor.updateSettings({ dashboardFlat: state.flat }); });
els.refreshBtn.addEventListener('click', refresh);
function syncMaximizeButton(maximized) {
  if (!els.maxBtn) return;
  const active = Boolean(maximized);
  els.maxBtn.classList.toggle('is-maximized', active);
  const label = active ? 'Restore' : 'Maximize';
  els.maxBtn.title = label;
  els.maxBtn.setAttribute('aria-label', label);
}
els.minBtn.addEventListener('click', () => window.tokenMonitor.dashboard.minimize());
els.maxBtn?.addEventListener('click', () => window.tokenMonitor.dashboard.toggleMaximize?.());
window.tokenMonitor.dashboard.isMaximized?.().then(syncMaximizeButton).catch(() => {});
window.tokenMonitor.dashboard.onMaximizedChange?.(syncMaximizeButton);
els.closeBtn.addEventListener('click', () => window.tokenMonitor.dashboard.close());

els.chart.addEventListener('mousemove', (ev) => {
  const hit = ev.target.closest('.bar-hover');
  if (!hit || !state.chartModel) { hideTooltip(); return; }
  const i = Number(hit.getAttribute('data-i'));
  if (state.chartKind === 'candle') {
    const c = state.chartModel.candles[i];
    if (c) showCandleTooltip(c, ev); else hideTooltip();
  } else {
    const bar = state.chartModel.bars[i];
    if (bar) showBarTooltip(bar, ev); else hideTooltip();
  }
});
els.chart.addEventListener('mouseleave', hideTooltip);

els.heatmap.addEventListener('mousemove', (ev) => {
  const hit = ev.target.closest('.heat');
  if (!hit) { hideTooltip(); return; }
  const date = hit.getAttribute('data-d');
  showHeatTooltip(date, state.dayMap && state.dayMap.get(date), ev);
});
els.heatmap.addEventListener('mouseleave', hideTooltip);

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { state.motion = 'none'; render(); }, 120); // both the chart and the heatmap are sized to the window
});
function handleDashboardFocus() {
  if (!document.hidden) scheduleDashboardRefresh();
}

window.addEventListener('focus', handleDashboardFocus);

function setPowerStatus(text, isError = false) {
  const el = document.getElementById('dashPowerStatus');
  if (!el) return;
  el.textContent = text;
  el.style.color = isError ? '#f87171' : 'var(--accent)';
}

async function renderClockOptimizer() {
  const body = document.getElementById('dashClockBody');
  if (!body || !window.tokenMonitor?.tools?.getClockStrategy) return;
  const startSel = document.getElementById('dashClockStart');
  const endSel = document.getElementById('dashClockEnd');
  try {
    const strat = await window.tokenMonitor.tools.getClockStrategy({
      workStartHour: Number(startSel?.value || 10),
      workEndHour: Number(endSel?.value || 24)
    });
    if (!strat || !Array.isArray(strat.schedule) || strat.schedule.length === 0) {
      body.innerHTML = '<div class="dash-insight-empty">No rolling quota accounts found.</div>';
      return;
    }
    const header = `<div class="dash-clock-gain"><strong>${escapeHtml(String(strat.capacityMultiplier))}× capacity</strong> · ${strat.optimalTotalCycles} cycles (${strat.extraCyclesUnlocked > 0 ? `+${strat.extraCyclesUnlocked} unlocked` : `every ${strat.resetCadenceHours}h`})</div>`;
    const rows = strat.schedule.slice(0, 4).map((r) => `
      <div class="dash-power-row">
        <div><strong>${escapeHtml(r.shortLabel)}</strong> <span class="dash-insight-meta">${escapeHtml(r.accountDisplay || '')}</span></div>
        <div class="dash-mono">Prime ${escapeHtml(r.primeLabel)} · ↺ ${escapeHtml(r.firstResetLabel)}</div>
      </div>`).join('');
    body.innerHTML = header + rows;
  } catch (_) {
    body.innerHTML = '<div class="dash-insight-empty">Clock optimizer unavailable.</div>';
  }
}

async function renderGitProfiler(pickDir = false) {
  const body = document.getElementById('dashGitBody');
  if (!body || !window.tokenMonitor?.tools?.profileGitCommits) return;
  try {
    const rep = await window.tokenMonitor.tools.profileGitCommits({ pickDir, limit: 8 });
    if (rep?.canceled) return;
    if (!rep?.isGitRepo) {
      body.innerHTML = '<div class="dash-insight-empty">Pick a Git repository to correlate commits with token cost.</div>';
      return;
    }
    const head = `<div class="dash-clock-gain"><strong>${escapeHtml(rep.workspace)}</strong> (${escapeHtml(rep.branch)}) · ${rep.summary.commitCount} commits · ${escapeHtml(formatCompact(rep.summary.attributedTokens))} tok</div>`;
    const rows = rep.commits.slice(0, 4).map((c) => `
      <div class="dash-power-row">
        <div class="dash-git-subj"><span class="dash-mono">${escapeHtml(c.shortHash)}</span> ${escapeHtml(c.subject)}</div>
        <div class="dash-mono">${c.tokens > 0 ? escapeHtml(formatCompact(c.tokens)) : '—'} · +${c.insertions}/-${c.deletions}</div>
      </div>`).join('');
    const hot = rep.hotspots.length > 0
      ? `<div class="dash-insight-meta" style="margin-top:6px;">Hotspot: ${escapeHtml(rep.hotspots[0].path)} (${rep.hotspots[0].touches}×)</div>`
      : '';
    body.innerHTML = head + rows + hot;
  } catch (_) {
    body.innerHTML = '<div class="dash-insight-empty">Could not read Git history.</div>';
  }
}

document.getElementById('dashHandoffBtn')?.addEventListener('click', async () => {
  if (!window.tokenMonitor?.tools?.copyHandoffCapsule) return;
  const res = await window.tokenMonitor.tools.copyHandoffCapsule({ copy: true });
  if (res?.ok) {
    setPowerStatus(`Copied Handoff Capsule for ${res.workspace} (${res.changedFileCount} files)`);
  } else {
    setPowerStatus('Could not build Handoff Capsule', true);
  }
});

document.getElementById('dashMcpBtn')?.addEventListener('click', async () => {
  if (!window.tokenMonitor?.tools?.getMcpConfig) return;
  const res = await window.tokenMonitor.tools.getMcpConfig({ copy: true });
  if (res?.ok) setPowerStatus('Copied MCP JSON config — paste into Cursor / Claude / Antigravity');
});

document.getElementById('dashWrappedBtn')?.addEventListener('click', async () => {
  if (!window.tokenMonitor?.tools?.generateWrappedSvg) return;
  const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  const res = await window.tokenMonitor.tools.generateWrappedSvg({ theme, save: true });
  if (res?.ok && res.filePath) setPowerStatus(`Saved Monthly Wrapped SVG`);
});

document.getElementById('dashClockStart')?.addEventListener('change', () => { void renderClockOptimizer(); });
document.getElementById('dashClockEnd')?.addEventListener('change', () => { void renderClockOptimizer(); });
document.getElementById('dashGitPickBtn')?.addEventListener('click', () => { void renderGitProfiler(true); });

boot();
