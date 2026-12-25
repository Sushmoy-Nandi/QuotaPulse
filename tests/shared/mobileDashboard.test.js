'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  DEFAULT_ASSET_BASE_URL,
  DEFAULT_ICON_URL,
  renderMobileDashboardHtml,
  renderWebManifestJson
} = require('../../src/shared/hub/mobileDashboard');

const MODULE_PATH = path.resolve(__dirname, '../../src/shared/hub/mobileDashboard.js');

function extractInlineScript(html) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'expected an inline <script> tag');
  return match[1];
}

function createMockElement(tagName, id = '') {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set();
  const node = {
    tagName: String(tagName || 'div').toUpperCase(),
    id,
    type: '',
    value: '',
    disabled: false,
    title: '',
    alt: '',
    src: '',
    width: 0,
    height: 0,
    loading: '',
    decoding: '',
    style: {},
    childNodes: [],
    _textContent: '',
    get textContent() {
      if (this.childNodes.length === 0) return this._textContent;
      return this.childNodes.map((child) => child.textContent).join('');
    },
    set textContent(val) {
      this._textContent = String(val === null || val === undefined ? '' : val);
      this.childNodes = [];
    },
    get className() {
      return [...classes].join(' ');
    },
    set className(val) {
      classes.clear();
      for (const token of String(val || '').trim().split(/\s+/).filter(Boolean)) {
        classes.add(token);
      }
    },
    classList: {
      add(...tokens) {
        for (const t of tokens) if (t) classes.add(t);
      },
      remove(...tokens) {
        for (const t of tokens) classes.delete(t);
      },
      contains(token) {
        return classes.has(token);
      },
      toggle(token, force) {
        if (force === undefined) {
          if (classes.has(token)) { classes.delete(token); return false; }
          classes.add(token);
          return true;
        }
        if (force) classes.add(token);
        else classes.delete(token);
        return Boolean(force);
      }
    },
    setAttribute(name, val) {
      attrs.set(String(name), String(val));
    },
    getAttribute(name) {
      return attrs.has(String(name)) ? attrs.get(String(name)) : null;
    },
    appendChild(child) {
      if (!child) return child;
      if (child.tagName === '#FRAGMENT') {
        for (const grand of child.childNodes) this.childNodes.push(grand);
        child.childNodes = [];
      } else {
        this.childNodes.push(child);
      }
      return child;
    },
    replaceChildren(...items) {
      this.childNodes = [];
      this._textContent = '';
      for (const item of items) this.appendChild(item);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(type, eventObj = {}) {
      const list = listeners.get(type) || [];
      for (const fn of list) fn(eventObj);
    },
    focus() {}
  };
  return node;
}

function collectNodes(root, predicate, out = []) {
  if (!root) return out;
  if (predicate(root)) out.push(root);
  for (const child of root.childNodes || []) collectNodes(child, predicate, out);
  return out;
}

function createMockBrowser({ fetchImpl, initialStorage = {} }) {
  const storageMap = new Map(Object.entries(initialStorage));
  const ids = [
    'view-boot', 'boot-text', 'view-signin', 'signin-error', 'signin-form',
    'secret-input', 'toggle-secret-btn', 'signin-submit', 'view-dashboard',
    'dashboard-banner', 'status-dot', 'status-label', 'refresh-btn',
    'refresh-icon', 'signout-btn', 'kpi-today-value', 'kpi-today-sub',
    'kpi-month-value', 'kpi-month-sub', 'kpi-devices-value', 'kpi-devices-sub',
    'kpi-reset-value', 'kpi-reset-sub', 'quotas-count', 'quotas-grid',
    'devices-count', 'devices-list', 'usage-breakdown', 'alerts-count',
    'alerts-list', 'footer-meta'
  ];
  const elements = new Map(ids.map((id) => [id, createMockElement('div', id)]));
  elements.get('secret-input').type = 'password';
  elements.get('view-signin').classList.add('hidden');
  elements.get('view-dashboard').classList.add('hidden');
  elements.get('signout-btn').classList.add('hidden');

  const metaAsset = createMockElement('meta');
  metaAsset.setAttribute('content', DEFAULT_ASSET_BASE_URL);

  const docListeners = new Map();
  const document = {
    visibilityState: 'visible',
    getElementById(id) {
      return elements.get(id) || null;
    },
    querySelector(selector) {
      if (selector === 'meta[name="quotapulse-asset-base"]') return metaAsset;
      return null;
    },
    createElement(tag) {
      return createMockElement(tag);
    },
    createDocumentFragment() {
      return createMockElement('#FRAGMENT');
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    }
  };

  let intervalId = 0;
  const activeIntervals = new Map();
  const windowObj = {
    fetch: fetchImpl,
    localStorage: {
      getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
      setItem(k, v) { storageMap.set(String(k), String(v)); },
      removeItem(k) { storageMap.delete(String(k)); }
    },
    setInterval(fn, ms) {
      intervalId += 1;
      activeIntervals.set(intervalId, { fn, ms });
      return intervalId;
    },
    clearInterval(id) {
      activeIntervals.delete(id);
    }
  };

  const sandbox = {
    window: windowObj,
    document,
    Date,
    Math,
    Number,
    String,
    Object,
    Array,
    Map,
    Boolean,
    Promise,
    Error,
    encodeURIComponent,
    console
  };

  return { sandbox, elements, storageMap, activeIntervals };
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('renderWebManifestJson produces valid standalone PWA manifest with Studio Graphite defaults', () => {
  const raw = renderWebManifestJson();
  const parsed = JSON.parse(raw);

  assert.equal(parsed.name, 'QuotaPulse');
  assert.equal(parsed.short_name, 'QuotaPulse');
  assert.equal(parsed.start_url, '/');
  assert.equal(parsed.display, 'standalone');
  assert.equal(parsed.background_color, '#0e0f12');
  assert.equal(parsed.theme_color, '#0e0f12');
  assert.ok(Array.isArray(parsed.icons));
  assert.equal(parsed.icons.length, 1);
  assert.deepEqual(parsed.icons[0], {
    src: DEFAULT_ICON_URL,
    sizes: '128x128',
    type: 'image/png',
    purpose: 'any maskable'
  });
});

test('renderWebManifestJson accepts custom safe fields and rejects unsafe iconUrl schemes', () => {
  const custom = JSON.parse(renderWebManifestJson({
    name: 'QuotaPulse Team',
    shortName: 'QP Team',
    iconUrl: 'https://cdn.example.com/qp.png'
  }));
  assert.equal(custom.name, 'QuotaPulse Team');
  assert.equal(custom.short_name, 'QP Team');
  assert.equal(custom.icons[0].src, 'https://cdn.example.com/qp.png');

  const sanitized = JSON.parse(renderWebManifestJson({
    iconUrl: 'javascript:alert(1)'
  }));
  assert.equal(sanitized.icons[0].src, DEFAULT_ICON_URL);
});

test('renderMobileDashboardHtml returns PWA-ready Studio Graphite HTML with required endpoints and zero XSS sinks', () => {
  const html = renderMobileDashboardHtml();

  assert.match(html, /^<!DOCTYPE html>/i);
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/);
  assert.match(html, /name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(html, /name="theme-color" content="#0e0f12"/);
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,/);

  // API routes & auth wiring
  assert.ok(html.includes('/api/health'));
  assert.ok(html.includes('/api/stats'));
  assert.ok(html.includes('/api/notifications/history'));
  assert.ok(html.includes('quotapulse_hub_secret'));
  assert.ok(html.includes("'Bearer ' + state.secret"));
  assert.ok(html.includes("document.visibilityState === 'visible'"));
  assert.ok(html.includes('30000'));

  // Studio Graphite & semantic colors
  assert.ok(html.includes('#0e0f12'));
  assert.ok(html.includes('#17191f'));
  assert.ok(html.includes('#e07a5f'));
  assert.ok(html.includes('#22c55e'));
  assert.ok(html.includes('#eab308'));
  assert.ok(html.includes('#ef4444'));

  // Security invariants: zero unsafe HTML sinks and zero embedded secrets
  assert.doesNotMatch(html, /\binnerHTML\b/i);
  assert.doesNotMatch(html, /\bouterHTML\b/i);
  assert.doesNotMatch(html, /\binsertAdjacentHTML\b/i);
  assert.doesNotMatch(html, /\bdocument\.write\b/i);
  assert.doesNotMatch(html, /TOKEN_MONITOR_SECRET|sk-[a-zA-Z0-9]{12,}/);

  // Embedded client JS must parse with zero syntax errors and contain zero bundler helper leaks
  const scriptBody = extractInlineScript(html);
  assert.doesNotThrow(() => new vm.Script(scriptBody));
  assert.doesNotMatch(scriptBody, /\b(?:__name|__defProp|__spreadValues|__spreadProps)\s*\(/);
});

test('renderMobileDashboardHtml escapes title and sanitizes unsafe assetBaseUrl', () => {
  const html = renderMobileDashboardHtml({
    title: '<script>alert("xss")</script>',
    assetBaseUrl: 'javascript:alert(1)'
  });

  assert.doesNotMatch(html, /<title><script>/);
  assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
  assert.ok(html.includes(`content="${DEFAULT_ASSET_BASE_URL}"`));
  assert.doesNotMatch(html, /javascript:alert/);
});

test('mobileDashboard.js source is Worker-safe with zero Node built-ins', () => {
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.doesNotMatch(source, /\brequire\s*\(/);
  assert.doesNotMatch(source, /\bnode:[a-z]+/);
  assert.doesNotMatch(source, /\bprocess\.env\b|\bBuffer\b/);
});

test('client script enforces sign-in when secretRequired=true, sends Bearer auth, renders quotas with Best available, and handles 401', async () => {
  const scriptBody = extractInlineScript(renderMobileDashboardHtml());
  const requests = [];
  let acceptSecret = 'my-hub-secret';

  const futureResetIso = new Date(Date.now() + 2 * 60 * 60 * 1000 + 15 * 60 * 1000).toISOString();
  const sampleStats = {
    deviceCount: 2,
    periods: {
      today: {
        totalTokens: 1250000,
        costUsd: 4.5,
        clients: { codex: 900000, claude: 350000 },
        clientCosts: { codex: 3.1, claude: 1.4 },
        models: { 'gpt-5': 900000, 'claude-sonnet-4': 350000 },
        modelCosts: { 'gpt-5': 3.1, 'claude-sonnet-4': 1.4 }
      },
      month: { totalTokens: 18400000, costUsd: 62.25 }
    },
    devices: [
      {
        deviceId: 'macbook<script>evil</script>',
        osName: 'macOS',
        osVersion: '15.4',
        stale: false,
        receivedAt: new Date(Date.now() - 20000).toISOString(),
        periods: { today: { totalTokens: 1250000 } }
      },
      {
        deviceId: 'workstation',
        platform: 'win32',
        stale: true,
        receivedAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
        periods: { today: { totalTokens: 0 } }
      }
    ],
    limits: {
      providers: [
        {
          provider: 'codex',
          status: 'ok',
          accountEmail: 'low@example.com',
          planLabel: 'Plus',
          windows: [{ kind: 'session', label: '5-Hour', usedPercent: 96, remainingPercent: 4, resetsAt: futureResetIso }]
        },
        {
          provider: 'codex',
          status: 'ok',
          accountEmail: 'fresh@example.com',
          planLabel: 'Pro',
          windows: [{ kind: 'session', label: '5-Hour', usedPercent: 25, remainingPercent: 75, resetsAt: futureResetIso }]
        },
        {
          provider: 'claude',
          status: 'ok',
          accountEmail: 'team@example.com',
          windows: [{ kind: 'weekly', label: 'Weekly', usedPercent: 78, remainingPercent: 22, resetsAt: futureResetIso }]
        }
      ]
    }
  };

  const sampleAlerts = {
    ok: true,
    items: [
      {
        event: 'threshold',
        severity: 'exhausted',
        title: 'Codex quota exhausted',
        summary: '<img src=x onerror=alert(1)> reached 100%',
        channels: ['telegram', 'email'],
        occurredAt: new Date(Date.now() - 5 * 60 * 1000).toISOString()
      }
    ]
  };

  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, headers: init.headers || {} });
    if (url === '/api/health') {
      return { ok: true, status: 200, async json() { return { ok: true, secretRequired: true, deviceCount: 2 }; } };
    }
    const auth = init.headers && init.headers.Authorization;
    if (auth !== `Bearer ${acceptSecret}`) {
      return { ok: false, status: 401, async json() { return { error: 'unauthorized' }; } };
    }
    if (url === '/api/stats') {
      return { ok: true, status: 200, async json() { return sampleStats; } };
    }
    if (url === '/api/notifications/history') {
      return { ok: true, status: 200, async json() { return sampleAlerts; } };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };

  const { sandbox, elements, storageMap, activeIntervals } = createMockBrowser({ fetchImpl });
  vm.runInNewContext(scriptBody, sandbox);
  await flushMicrotasks();

  // First boot with no secret -> sign-in screen shown, only /api/health fetched
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/health');
  assert.equal(elements.get('view-signin').classList.contains('hidden'), false);
  assert.equal(elements.get('view-dashboard').classList.contains('hidden'), true);

  // Submit valid secret -> fetches /api/stats and /api/notifications/history with Bearer header
  elements.get('secret-input').value = 'my-hub-secret';
  elements.get('signin-form').dispatchEvent('submit', { preventDefault() {} });
  await flushMicrotasks();
  await flushMicrotasks();

  assert.equal(storageMap.get('quotapulse_hub_secret'), 'my-hub-secret');
  assert.equal(elements.get('view-dashboard').classList.contains('hidden'), false);
  assert.equal(elements.get('signout-btn').classList.contains('hidden'), false);

  const statsReq = requests.find((r) => r.url === '/api/stats');
  const histReq = requests.find((r) => r.url === '/api/notifications/history');
  assert.equal(statsReq.headers.Authorization, 'Bearer my-hub-secret');
  assert.equal(histReq.headers.Authorization, 'Bearer my-hub-secret');

  // KPI strip populated
  assert.equal(elements.get('kpi-today-value').textContent, '1.25M');
  assert.equal(elements.get('kpi-month-value').textContent, '18.4M');
  assert.equal(elements.get('kpi-devices-value').textContent, '1 / 2');
  assert.match(elements.get('kpi-reset-value').textContent, /^in 2h 1[45]m$/);

  // Best available badge highlighted on higher-remaining codex account + semantic bar colors
  const bestBadges = collectNodes(elements.get('quotas-grid'), (n) => n.classList.contains('best'));
  assert.equal(bestBadges.length, 1);
  assert.equal(bestBadges[0].textContent, 'Best available');

  const redBars = collectNodes(elements.get('quotas-grid'), (n) => n.classList.contains('bar-fill') && n.classList.contains('red'));
  const yellowBars = collectNodes(elements.get('quotas-grid'), (n) => n.classList.contains('bar-fill') && n.classList.contains('yellow'));
  const greenBars = collectNodes(elements.get('quotas-grid'), (n) => n.classList.contains('bar-fill') && n.classList.contains('green'));
  assert.equal(redBars.length, 1);
  assert.equal(yellowBars.length, 1);
  assert.equal(greenBars.length, 1);

  // Alerts & devices rendered safely as textContent (zero HTML parsing)
  const alertSummaryNodes = collectNodes(elements.get('alerts-list'), (n) => n.classList.contains('alert-summary'));
  assert.equal(alertSummaryNodes.length, 1);
  assert.equal(alertSummaryNodes[0].textContent, '<img src=x onerror=alert(1)> reached 100%');
  assert.equal(alertSummaryNodes[0].childNodes.length, 0);

  // Auto-refresh 30s interval armed
  assert.equal(activeIntervals.size, 1);
  assert.equal([...activeIntervals.values()][0].ms, 30000);

  // Rotating secret on server causes 401 -> clears stored secret & returns to sign-in with error
  acceptSecret = 'rotated-secret';
  elements.get('refresh-btn').dispatchEvent('click');
  await flushMicrotasks();
  await flushMicrotasks();

  assert.equal(storageMap.has('quotapulse_hub_secret'), false);
  assert.equal(elements.get('view-signin').classList.contains('hidden'), false);
  assert.equal(elements.get('signin-error').classList.contains('hidden'), false);
  assert.match(elements.get('signin-error').textContent, /401/);

  // Sign back in with rotated secret, then test Sign out button + icon error fallback
  elements.get('secret-input').value = 'rotated-secret';
  elements.get('signin-form').dispatchEvent('submit', { preventDefault() {} });
  await flushMicrotasks();
  await flushMicrotasks();

  assert.equal(storageMap.get('quotapulse_hub_secret'), 'rotated-secret');
  assert.equal(elements.get('view-dashboard').classList.contains('hidden'), false);

  const iconImgs = collectNodes(elements.get('quotas-grid'), (n) => n.tagName === 'IMG');
  assert.ok(iconImgs.length >= 2);
  iconImgs[0].dispatchEvent('error');
  const monograms = collectNodes(elements.get('quotas-grid'), (n) => n.classList.contains('provider-monogram'));
  assert.equal(monograms.length, 1);

  elements.get('signout-btn').dispatchEvent('click');
  assert.equal(storageMap.has('quotapulse_hub_secret'), false);
  assert.equal(activeIntervals.size, 0);
  assert.equal(elements.get('view-signin').classList.contains('hidden'), false);
  assert.equal(elements.get('quotas-grid').childNodes.length, 0);
});

test('client script connects directly when /api/health reports secretRequired=false', async () => {
  const scriptBody = extractInlineScript(renderMobileDashboardHtml());
  const requests = [];

  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, headers: init.headers || {} });
    if (url === '/api/health') {
      return { ok: true, status: 200, async json() { return { ok: true, secretRequired: false, deviceCount: 0 }; } };
    }
    if (url === '/api/stats') {
      return { ok: true, status: 200, async json() { return { periods: { today: {}, month: {} }, devices: [], limits: { providers: [] } }; } };
    }
    if (url === '/api/notifications/history') {
      return { ok: true, status: 200, async json() { return { ok: true, items: [] }; } };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };

  const { sandbox, elements } = createMockBrowser({ fetchImpl });
  vm.runInNewContext(scriptBody, sandbox);
  await flushMicrotasks();
  await flushMicrotasks();

  assert.equal(elements.get('view-dashboard').classList.contains('hidden'), false);
  assert.equal(elements.get('view-signin').classList.contains('hidden'), true);
  assert.equal(elements.get('signout-btn').classList.contains('hidden'), true);
  const statsReq = requests.find((r) => r.url === '/api/stats');
  assert.ok(statsReq);
  assert.equal(statsReq.headers.Authorization, undefined);
});

test('client script renders 5-Hour Clock Optimizer and Monthly AI Wrapped with SVG export and README copy', async () => {
  const html = renderMobileDashboardHtml();
  assert.ok(html.includes('id="clock-workday-select"'));
  assert.ok(html.includes('id="clock-body"'));
  assert.ok(html.includes('id="wrapped-body"'));
  assert.ok(html.includes('id="wrapped-download-btn"'));
  assert.ok(html.includes('id="wrapped-copy-readme-btn"'));

  const scriptBody = extractInlineScript(html);
  const futureResetIso = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
  const sampleStats = {
    deviceCount: 1,
    periods: {
      today: { totalTokens: 2_500_000, costUsd: 6.2, models: { 'claude-opus-4': 2_500_000 }, clients: { antigravity: 2_500_000 } },
      month: {
        totalTokens: 120_000_000,
        costUsd: 240.5,
        input: 30_000_000,
        cacheRead: 90_000_000,
        models: { 'gemini-3-pro': 80_000_000, 'claude-opus-4': 40_000_000 },
        clients: { antigravity: 95_000_000, codex: 25_000_000 }
      }
    },
    devices: [],
    limits: {
      providers: [
        {
          provider: 'antigravity',
          status: 'ok',
          accountEmail: 'acct1@example.com',
          windows: [{ kind: 'session', label: 'Gemini 5-hour', usedPercent: 20, remainingPercent: 80, resetsAt: futureResetIso }]
        },
        {
          provider: 'codex',
          status: 'ok',
          accountEmail: 'acct2@example.com',
          windows: [{ kind: 'session', label: '5-Hour', usedPercent: 0, remainingPercent: 100, resetsAt: null }]
        }
      ]
    }
  };
  const sampleHistory = {
    daily: [
      { date: '2026-12-23', tokens: 4_000_000, cost: 8.5 },
      { date: '2026-12-24', tokens: 9_500_000, cost: 19.2 },
      { date: '2026-12-25', tokens: 2_500_000, cost: 6.2 }
    ]
  };

  const fetchImpl = async (url) => {
    if (url === '/api/health') return { ok: true, status: 200, async json() { return { ok: true, secretRequired: false }; } };
    if (url === '/api/stats') return { ok: true, status: 200, async json() { return sampleStats; } };
    if (url === '/api/history') return { ok: true, status: 200, async json() { return sampleHistory; } };
    if (url === '/api/notifications/history') return { ok: true, status: 200, async json() { return { ok: true, items: [] }; } };
    return { ok: false, status: 404, async json() { return {}; } };
  };

  const { sandbox, elements } = createMockBrowser({ fetchImpl });
  const extraIds = [
    'lang-toggle-btn', 'clock-title', 'clock-badge', 'clock-workday-select', 'clock-body',
    'wrapped-title', 'wrapped-archetype', 'wrapped-body', 'wrapped-download-btn',
    'wrapped-copy-readme-btn', 'wrapped-status'
  ];
  for (const id of extraIds) {
    elements.set(id, createMockElement(id === 'clock-workday-select' ? 'select' : 'div', id));
  }
  elements.get('clock-workday-select').value = '10-24';

  const copiedTexts = [];
  const createdBlobs = [];
  sandbox.window.location = { origin: 'https://quotapulse-hub.example.workers.dev' };
  sandbox.window.navigator = {
    clipboard: {
      async writeText(text) { copiedTexts.push(text); }
    }
  };
  sandbox.window.Blob = function MockBlob(parts, opts) {
    createdBlobs.push({ content: parts.join(''), type: opts && opts.type });
  };
  sandbox.window.URL = {
    createObjectURL() { return 'blob:wrapped'; },
    revokeObjectURL() {}
  };

  vm.runInNewContext(scriptBody, sandbox);
  await flushMicrotasks();
  await flushMicrotasks();

  // Clock Optimizer populated with multiplier badge & schedule rows
  assert.match(elements.get('clock-badge').textContent, /\d\.\d\d× · \d+ cycles/);
  const clockRows = collectNodes(elements.get('clock-body'), (n) => n.classList.contains('clock-row'));
  assert.equal(clockRows.length, 2);
  assert.match(elements.get('clock-body').textContent, /Prime 8:00 AM/);

  // Changing workday preset recalculates prime time (8 AM start -> 6:00 AM pre-prime)
  elements.get('clock-workday-select').value = '8-22';
  elements.get('clock-workday-select').dispatchEvent('change');
  assert.match(elements.get('clock-body').textContent, /Prime 6:00 AM/);

  // Wrapped Card renders archetype, 4 tiles, SVG export, and README copy
  assert.equal(elements.get('wrapped-archetype').textContent, 'Cache Grandmaster');
  const wrappedTiles = collectNodes(elements.get('wrapped-body'), (n) => n.classList.contains('wrapped-tile'));
  assert.equal(wrappedTiles.length, 4);
  assert.match(elements.get('wrapped-body').textContent, /120M/);
  assert.match(elements.get('wrapped-body').textContent, /gemini-3-pro/);

  elements.get('wrapped-download-btn').dispatchEvent('click');
  assert.equal(createdBlobs.length, 1);
  assert.equal(createdBlobs[0].type, 'image/svg+xml;charset=utf-8');
  assert.ok(createdBlobs[0].content.includes('QUOTAPULSE · AI CODING WRAPPED'));
  assert.ok(createdBlobs[0].content.includes('Cache Grandmaster'));
  assert.doesNotMatch(createdBlobs[0].content, /acct1@example\.com|acct2@example\.com/);

  elements.get('wrapped-copy-readme-btn').dispatchEvent('click');
  await flushMicrotasks();
  assert.equal(copiedTexts.length, 1);
  assert.equal(copiedTexts[0], '![QuotaPulse](https://quotapulse-hub.example.workers.dev/card.svg?theme=dark)');

  // Bangla toggle translates both new card titles
  elements.get('lang-toggle-btn').dispatchEvent('click');
  assert.equal(elements.get('clock-title').textContent, '৫ ঘণ্টার ক্লক অপ্টিমাইজার');
  assert.equal(elements.get('wrapped-title').textContent, 'AI কোডিং র‍্যাপড ও README কার্ড');
});
