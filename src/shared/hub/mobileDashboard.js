'use strict';

// Worker-safe Mobile Web Dashboard + PWA renderer for QuotaPulse Hub.
// Zero Node built-ins and zero external dependencies so Cloudflare Workers
// (via scripts/sync-worker-shared.js) and the Node Hub can serve the exact
// same mobile-first interface.
//
// Security invariant: NEVER embed secrets, tokens, or private user data in the
// generated HTML or manifest. Live data is fetched exclusively client-side from
// authenticated Hub endpoints using a user-supplied Shared Secret (or directly
// when GET /api/health reports secretRequired: false), and all dynamic values
// are inserted via DOM nodes + textContent (zero innerHTML).

const DEFAULT_TITLE = 'QuotaPulse';
const DEFAULT_ASSET_BASE_URL = 'https://raw.githubusercontent.com/Sushmoy-Nandi/QuotaPulse/main/assets';
const DEFAULT_ICON_URL = `${DEFAULT_ASSET_BASE_URL}/notification-icons/quotapulse.png`;

const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none">'
  + '<rect width="32" height="32" rx="8" fill="#0e0f12"/>'
  + '<path d="M23.5 9.8A10 10 0 1 0 23.5 22.2" stroke="#ededed" stroke-width="2.6" stroke-linecap="round"/>'
  + '<path d="M8.5 16h3.2l2.3-6 2.8 11.6 2.2-5.6h6.4" stroke="#e07a5f" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>'
  + '</svg>';

const FAVICON_DATA_URI = `data:image/svg+xml,${encodeURIComponent(FAVICON_SVG)}`;

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeLabel(value, fallback) {
  const cleaned = String(value === null || value === undefined ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  return cleaned || fallback;
}

function normalizeSafeUrl(value, fallback, { stripTrailingSlash = false } = {}) {
  const candidate = String(value === null || value === undefined ? '' : value).trim();
  if (!candidate) return fallback;
  const isSafe = /^https?:\/\//i.test(candidate)
    || (candidate.startsWith('/') && !candidate.startsWith('//'));
  if (!isSafe) return fallback;
  return stripTrailingSlash ? candidate.replace(/\/+$/, '') || fallback : candidate;
}

function renderWebManifestJson({
  name = DEFAULT_TITLE,
  shortName = DEFAULT_TITLE,
  iconUrl = DEFAULT_ICON_URL
} = {}) {
  const safeName = normalizeLabel(name, DEFAULT_TITLE);
  const safeShortName = normalizeLabel(shortName, safeName);
  const safeIconUrl = normalizeSafeUrl(iconUrl, DEFAULT_ICON_URL);

  return JSON.stringify({
    name: safeName,
    short_name: safeShortName,
    start_url: '/',
    display: 'standalone',
    background_color: '#0e0f12',
    theme_color: '#0e0f12',
    icons: [
      {
        src: safeIconUrl,
        sizes: '128x128',
        type: 'image/png',
        purpose: 'any maskable'
      }
    ]
  }, null, 2);
}

const DASHBOARD_CSS = `
*, *::before, *::after { box-sizing: border-box; }
:root {
  color-scheme: dark;
  --bg: #0e0f12;
  --surface: #17191f;
  --surface-sunken: #12141a;
  --surface-raised: #1e212a;
  --border: rgba(255, 255, 255, 0.13);
  --border-strong: rgba(255, 255, 255, 0.24);
  --text: #ededed;
  --text-secondary: #a1a5b0;
  --text-muted: #7c818e;
  --accent: #e07a5f;
  --accent-soft: rgba(224, 122, 95, 0.15);
  --accent-border: rgba(224, 122, 95, 0.36);
  --blue: #6aa9d9;
  --purple: #b59be0;
  --orange: #e69254;
  --green: #22c55e;
  --green-soft: rgba(34, 197, 94, 0.12);
  --green-text: #4ade80;
  --yellow: #eab308;
  --yellow-soft: rgba(234, 179, 8, 0.12);
  --yellow-text: #facc15;
  --red: #ef4444;
  --red-soft: rgba(239, 68, 68, 0.12);
  --red-text: #f87171;
  --radius-xs: 6px;
  --radius-sm: 10px;
  --radius-md: 16px;
  --radius-lg: 20px;
  --elev-card: inset 0 1px 0 rgba(255, 255, 255, 0.08), inset 0 -1px 0 rgba(0, 0, 0, 0.24), 0 10px 24px -12px rgba(0, 0, 0, 0.56), 0 3px 8px -2px rgba(0, 0, 0, 0.3);
  --surface-sheen: linear-gradient(180deg, rgba(255, 255, 255, 0.045) 0%, transparent 46%, rgba(0, 0, 0, 0.1) 100%);
  --ease: cubic-bezier(0.22, 1, 0.36, 1);
  --font-sans: "Instrument Sans", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
  --font-mono: "JetBrains Mono", "Cascadia Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

html, body {
  margin: 0;
  padding: 0;
  min-height: 100%;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
  -webkit-text-size-adjust: 100%;
}

body {
  padding-bottom: env(safe-area-inset-bottom, 0px);
}

.hidden { display: none !important; }
.tnum { font-variant-numeric: tabular-nums; }
.mono { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }

button, input, select {
  font: inherit;
  color: inherit;
}

button:focus-visible,
select:focus-visible,
input:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

/* Boot screen */
.center-stage {
  min-height: 100dvh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: max(24px, env(safe-area-inset-top, 24px)) 16px max(24px, env(safe-area-inset-bottom, 24px));
}

.boot-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  text-align: center;
}

.boot-logo {
  width: 44px;
  height: 44px;
  border-radius: var(--radius-md);
  background: var(--surface);
  border: 1px solid var(--border);
  display: grid;
  place-items: center;
  color: var(--accent);
}

.boot-label {
  font-size: 14px;
  color: var(--text-secondary);
}

/* Sign-in card */
.signin-card {
  width: 100%;
  max-width: 400px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 24px;
}

.signin-head {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 20px;
}

.signin-emblem {
  width: 40px;
  height: 40px;
  border-radius: var(--radius-sm);
  background: var(--surface-sunken);
  border: 1px solid var(--border-strong);
  display: grid;
  place-items: center;
}

.signin-title {
  margin: 0;
  font-size: 20px;
  font-weight: 500;
  letter-spacing: -0.01em;
}

.signin-subtitle {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.alert-banner {
  border-radius: var(--radius-sm);
  padding: 12px;
  font-size: 13px;
  line-height: 1.45;
  margin-bottom: 16px;
  border: 1px solid rgba(239, 68, 68, 0.3);
  background: var(--red-soft);
  color: #fecaca;
}

.alert-banner.warn {
  border-color: rgba(234, 179, 8, 0.3);
  background: var(--yellow-soft);
  color: #fef08a;
}

.field-label {
  display: block;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-secondary);
  margin-bottom: 8px;
}

.secret-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
  margin-bottom: 16px;
}

.secret-input {
  width: 100%;
  height: 44px;
  padding: 0 44px 0 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-strong);
  background: var(--surface-sunken);
  color: var(--text);
  font-size: 15px;
  transition: border-color 140ms var(--ease);
}

.secret-input::placeholder { color: var(--text-muted); }
.secret-input:focus { border-color: var(--accent); }

.secret-toggle {
  position: absolute;
  right: 4px;
  width: 36px;
  height: 36px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  border-radius: var(--radius-xs);
  cursor: pointer;
  display: grid;
  place-items: center;
  transition: color 140ms var(--ease), background-color 140ms var(--ease);
}

.secret-toggle:hover { color: var(--text); background: rgba(255, 255, 255, 0.06); }

.primary-btn {
  width: 100%;
  height: 44px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: var(--radius-sm);
  background: var(--text);
  color: #0e0f12;
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
  transition: opacity 140ms var(--ease), transform 120ms var(--ease);
}

.primary-btn:hover { opacity: 0.92; }
.primary-btn:active { transform: scale(0.98); }
.primary-btn:disabled { opacity: 0.55; cursor: default; }

.signin-footnote {
  margin: 16px 0 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-muted);
}

/* Sticky Topbar */
.topbar {
  position: sticky;
  top: 0;
  z-index: 30;
  background: rgba(14, 15, 18, 0.92);
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
  border-bottom: 1px solid var(--border);
  padding-top: env(safe-area-inset-top, 0px);
}

.topbar-inner {
  max-width: 1120px;
  margin: 0 auto;
  height: 56px;
  padding: 0 max(16px, env(safe-area-inset-right, 16px)) 0 max(16px, env(safe-area-inset-left, 16px));
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.brand-group {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.brand-mark {
  width: 24px;
  height: 24px;
  flex: none;
}

.brand-title {
  font-size: 16px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 10px;
  border-radius: 999px;
  background: var(--surface);
  border: 1px solid var(--border);
  font-size: 12px;
  font-weight: 400;
  color: var(--text-secondary);
  white-space: nowrap;
  flex: none;
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-muted);
  flex: none;
}

.status-dot.live { background: var(--green); box-shadow: 0 0 0 2px rgba(34, 197, 94, 0.22); }
.status-dot.stale { background: var(--yellow); }
.status-dot.offline { background: var(--red); }

.topbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 36px;
  min-width: 36px;
  padding: 0 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 140ms var(--ease), border-color 140ms var(--ease), color 140ms var(--ease), transform 120ms var(--ease);
}

.icon-btn:hover { background: var(--surface-raised); border-color: var(--border-strong); }
.icon-btn:active { transform: scale(0.98); }
.icon-btn:disabled { opacity: 0.55; cursor: default; }

.icon-btn.ghost {
  background: transparent;
  border-color: transparent;
  color: var(--text-secondary);
}

.icon-btn.ghost:hover { color: var(--text); background: var(--surface); border-color: var(--border); }

.btn-text-sm { display: none; }

@keyframes spin {
  to { transform: rotate(360deg); }
}

.spinning { animation: spin 0.8s linear infinite; }

/* Main container */
.container {
  max-width: 1120px;
  margin: 0 auto;
  padding: 20px max(16px, env(safe-area-inset-right, 16px)) 36px max(16px, env(safe-area-inset-left, 16px));
  display: flex;
  flex-direction: column;
  gap: 24px;
}

/* KPI Grid: 2x2 mobile, 4-col desktop — identical height cards */
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  align-items: stretch;
}

.kpi-card {
  --card-tint-rgb: 224, 122, 95;
  background: radial-gradient(ellipse 80% 70% at 92% 0%, rgba(var(--card-tint-rgb), 0.12), transparent 68%), var(--surface-sheen), var(--surface);
  border: 1px solid rgba(255, 255, 255, 0.11);
  border-radius: var(--radius-md);
  box-shadow: inset 0 1px 0 rgba(var(--card-tint-rgb), 0.3), var(--elev-card);
  padding: 16px;
  min-width: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 8px;
}
.kpi-card:nth-child(2) { --card-tint-rgb: 230, 146, 84; }
.kpi-card:nth-child(3) { --card-tint-rgb: 106, 169, 217; }
.kpi-card:nth-child(4) { --card-tint-rgb: 34, 197, 94; }

.kpi-label {
  font-size: 12px;
  font-weight: 400;
  color: var(--text-secondary);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.kpi-accent-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  flex: none;
}

.kpi-value {
  font-size: 24px;
  font-weight: 500;
  letter-spacing: -0.02em;
  line-height: 1.1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.kpi-sub {
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Sections & synchronized headers */
.section {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 32px;
  padding: 0 2px;
}

.section-head-lead {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 500;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.section-meta {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
  flex: none;
}

.card {
  background: radial-gradient(ellipse 75% 55% at 92% 0%, rgba(106, 169, 217, 0.1), transparent 68%), var(--surface-sheen), var(--surface);
  border: 1px solid rgba(255, 255, 255, 0.11);
  border-radius: var(--radius-md);
  box-shadow: inset 0 1px 0 rgba(106, 169, 217, 0.24), var(--elev-card);
  padding: 16px;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

/* Live AI Quotas — full-width horizontal multi-account cards + paired equal-height single-account cards */
.quotas-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  align-items: stretch;
}

.provider-card {
  background: var(--surface-sheen), var(--surface);
  border: 1px solid rgba(255, 255, 255, 0.11);
  border-radius: var(--radius-md);
  box-shadow: var(--elev-card);
  padding: 16px;
  min-width: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.provider-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 28px;
}

.provider-ident {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.provider-icon-wrap {
  width: 28px;
  height: 28px;
  border-radius: var(--radius-sm);
  background: var(--surface-sunken);
  border: 1px solid var(--border);
  display: grid;
  place-items: center;
  overflow: hidden;
  flex: none;
}

.provider-icon {
  width: 20px;
  height: 20px;
  object-fit: contain;
  display: block;
}

.provider-monogram {
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--accent);
}

.provider-name {
  font-size: 15px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 8px;
  border-radius: var(--radius-xs);
  font-size: 12px;
  font-weight: 400;
  border: 1px solid var(--border);
  background: var(--surface-sunken);
  color: var(--text-secondary);
  white-space: nowrap;
  flex: none;
}

.pill.accent {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: #f4b29f;
}

.pill.best {
  background: var(--green-soft);
  border-color: rgba(34, 197, 94, 0.3);
  color: var(--green-text);
  font-weight: 500;
}

.pill.warn {
  background: var(--yellow-soft);
  border-color: rgba(234, 179, 8, 0.3);
  color: var(--yellow-text);
}

.pill.danger {
  background: var(--red-soft);
  border-color: rgba(239, 68, 68, 0.3);
  color: var(--red-text);
}

.pill.ok {
  background: var(--green-soft);
  border-color: rgba(34, 197, 94, 0.28);
  color: var(--green-text);
}

.accounts-stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
  flex: 1;
}

.account-box {
  background: var(--surface-sunken);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  flex: 1;
}

.account-box.is-best {
  border-color: rgba(34, 197, 94, 0.3);
}

.account-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 24px;
}

.account-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.account-badges {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

.window-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.window-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.window-name {
  font-size: 13px;
  color: var(--text-secondary);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.window-stat {
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  flex: none;
}

.window-stat.green { color: var(--green-text); }
.window-stat.yellow { color: var(--yellow-text); }
.window-stat.red { color: var(--red-text); }

.bar-track {
  width: 100%;
  height: 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.07);
  overflow: hidden;
}

.bar-fill {
  height: 100%;
  border-radius: 999px;
}

.bar-fill.green { background: var(--green); }
.bar-fill.yellow { background: var(--yellow); }
.bar-fill.red { background: var(--red); }
.bar-fill.accent { background: var(--accent); }

.window-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-muted);
  flex-wrap: wrap;
}

/* Split grid — equal-height aligned pairs */
.split-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 20px;
  align-items: stretch;
}

.split-grid > .section {
  height: 100%;
}

.split-grid > .section > .card {
  flex: 1;
}

.list-stack {
  display: flex;
  flex-direction: column;
}

.list-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 0;
  border-bottom: 1px solid var(--border);
  min-width: 0;
}

.list-row:first-child { padding-top: 0; }
.list-row:last-child { border-bottom: none; padding-bottom: 0; }

.list-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.list-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.list-sub {
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.list-right {
  text-align: right;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  flex: none;
}

.list-metric {
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
  white-space: nowrap;
}

.sub-heading {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-muted);
  margin: 16px 0 8px;
}

.sub-heading:first-child { margin-top: 0; }

.usage-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 0;
  border-bottom: 1px solid var(--border);
}

.usage-row:last-child { border-bottom: none; padding-bottom: 0; }

.usage-row-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}

.usage-name {
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.usage-vals {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
  flex: none;
}

.mini-bar-track {
  height: 4px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.07);
  overflow: hidden;
}

.mini-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--accent);
}

/* Recent Alerts */
.alert-item {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 12px 0;
  border-bottom: 1px solid var(--border);
}

.alert-item:first-child { padding-top: 0; }
.alert-item:last-child { border-bottom: none; padding-bottom: 0; }

.alert-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  margin-top: 6px;
  flex: none;
}

.alert-dot.green { background: var(--green); }
.alert-dot.yellow { background: var(--yellow); }
.alert-dot.red { background: var(--red); }

.alert-content {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.alert-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}

.alert-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
  line-height: 1.4;
}

.alert-time {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
  flex: none;
}

.alert-summary {
  font-size: 13px;
  color: var(--text-secondary);
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.alert-channels {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 4px;
}

.empty-state {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px 12px;
  text-align: center;
  font-size: 13px;
  color: var(--text-muted);
  line-height: 1.5;
}

.footer {
  text-align: center;
  font-size: 12px;
  color: var(--text-muted);
  padding: 8px 0 12px;
}

/* Segmented controls */
.chart-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.seg-mini {
  display: inline-flex;
  align-items: center;
  height: 32px;
  background: var(--surface-sunken);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 3px;
  gap: 2px;
}

.seg-mini-btn {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  height: 24px;
  padding: 0 10px;
  border-radius: 5px;
  cursor: pointer;
  transition: background-color 140ms var(--ease), color 140ms var(--ease);
}

.seg-mini-btn:hover { color: var(--text); }

.seg-mini-btn.active {
  background: var(--surface-raised);
  color: var(--text);
}

/* 7-Day Usage Chart — neutral steps + one coral accent highlight bar */
.week-chart {
  flex: 1;
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 8px;
  align-items: end;
  min-height: 168px;
  padding: 8px 4px 4px;
}

.week-col {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.week-val {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

.week-bar-slot {
  position: relative;
  width: 100%;
  max-width: 36px;
  height: 108px;
  border-radius: var(--radius-xs);
  background: rgba(255, 255, 255, 0.04);
  display: flex;
  align-items: flex-end;
  overflow: hidden;
}

.week-bar-slot::before {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  top: 50%;
  border-top: 1px dashed rgba(255, 255, 255, 0.06);
  pointer-events: none;
}

.week-bar-fill {
  position: relative;
  z-index: 1;
  width: 100%;
  border-radius: 5px 5px 2px 2px;
  background: rgba(255, 255, 255, 0.22);
  min-height: 3px;
}

.week-bar-fill.is-accent {
  background: var(--accent);
}

.week-day {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}

.week-summary-strip {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px;
  margin-top: auto;
  padding-top: 12px;
  border-top: 1px solid var(--border);
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-secondary);
}

/* 24h Reset Timeline */
.timeline-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 0;
  border-bottom: 1px solid var(--border);
}

.timeline-row:first-child { padding-top: 0; }
.timeline-row:last-child { border-bottom: none; padding-bottom: 0; }

.timeline-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}

.timeline-name {
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.timeline-eta {
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 500;
  color: var(--accent);
  white-space: nowrap;
  flex: none;
}

.timeline-track {
  position: relative;
  height: 4px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.07);
  overflow: hidden;
}

.timeline-marker {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 14px;
  border-radius: 999px;
  transform: translateX(-50%);
}

.timeline-marker.green { background: var(--green); }
.timeline-marker.yellow { background: var(--yellow); }
.timeline-marker.red { background: var(--red); }

.timeline-sub {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-muted);
}

/* Zero-Downtime Shift Map */
.rot-bar {
  display: flex;
  align-items: stretch;
  width: 100%;
  height: 32px;
  border-radius: var(--radius-sm);
  overflow: hidden;
  border: 1px solid var(--border);
  background: var(--surface-sunken);
  gap: 2px;
  padding: 2px;
}

.rot-seg {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  padding: 0 8px;
  border-radius: var(--radius-xs);
  color: #0e0f12;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rot-seg.gap {
  background: repeating-linear-gradient(
    -45deg,
    rgba(255, 255, 255, 0.05),
    rgba(255, 255, 255, 0.05) 5px,
    transparent 5px,
    transparent 10px
  );
  color: var(--text-muted);
  font-weight: 500;
}

.rot-axis {
  display: flex;
  justify-content: space-between;
  margin-top: 8px;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-muted);
}

.rot-flow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
}

.rot-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border);
  background: var(--surface-sunken);
  font-size: 12px;
  color: var(--text);
}

.rot-chip.now { border-color: var(--accent-border); }
.rot-chip.gap { border-style: dashed; color: var(--text-muted); }

.rot-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
}

.rot-time {
  font-family: var(--font-mono);
  color: var(--text-muted);
  font-size: 12px;
}
.rot-name { font-weight: 500; }
.rot-arrow { color: var(--text-muted); font-size: 12px; }

.rot-summary {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
  font-size: 12px;
  color: var(--text-secondary);
}

.rot-status-pill {
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 8px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border);
  background: var(--surface);
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
  flex: none;
}
.rot-status-pill:empty { display: none; }
.rot-status-pill.ok { color: var(--green-text); border-color: rgba(34, 197, 94, 0.3); background: var(--green-soft); }
.rot-status-pill.warn { color: var(--yellow-text); border-color: rgba(234, 179, 8, 0.3); background: var(--yellow-soft); }

/* Remote Controls */
.remote-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.action-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  height: 36px;
  padding: 0 14px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-strong);
  background: var(--surface-sunken);
  color: var(--text);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 140ms var(--ease), border-color 140ms var(--ease), color 140ms var(--ease), transform 120ms var(--ease);
}

.action-chip:hover { background: var(--surface-raised); border-color: rgba(255, 255, 255, 0.2); }
.action-chip:active { transform: scale(0.98); }
.action-chip:disabled { opacity: 0.5; cursor: default; }

.action-chip.primary {
  background: var(--text);
  border-color: var(--text);
  color: #0e0f12;
}

.action-chip.primary:hover {
  background: #ffffff;
  border-color: #ffffff;
}

.action-chip.active {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--text);
}

.action-chip.muted {
  border-color: rgba(234, 179, 8, 0.36);
  background: var(--yellow-soft);
  color: var(--yellow-text);
}

.chip-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}

.remote-status {
  margin-top: 12px;
  font-size: 12px;
  color: var(--green-text);
}

.remote-status.error { color: var(--red-text); }

.mute-chips-wrap {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}

/* Clock Optimizer & Monthly AI Wrapped */
.clock-select {
  appearance: none;
  height: 32px;
  background-color: var(--surface-sunken);
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23a1a5b0' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 8px center;
  color: var(--text);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  font-size: 12px;
  font-weight: 500;
  padding: 0 28px 0 10px;
  cursor: pointer;
  flex: none;
  transition: border-color 140ms var(--ease), background-color 140ms var(--ease);
}

.clock-select:hover {
  background-color: var(--surface-raised);
  border-color: rgba(255, 255, 255, 0.2);
}

.clock-summary {
  font-size: 12px;
  color: var(--text-secondary);
  padding-bottom: 12px;
  margin-bottom: 4px;
  border-bottom: 1px solid var(--border);
  line-height: 1.45;
}

.clock-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 0;
  border-bottom: 1px solid var(--border);
}

.clock-row:last-child { border-bottom: none; padding-bottom: 0; }

.clock-row-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}

.clock-acct {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
}

.clock-acct-sub {
  font-size: 12px;
  font-weight: 400;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 160px;
}

.clock-times {
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 500;
  color: var(--accent);
  white-space: nowrap;
  flex: none;
}

.clock-action {
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.45;
  padding-left: 15px;
}

.wrapped-body {
  flex: 1;
  display: flex;
  flex-direction: column;
}

.wrapped-grid {
  flex: 1;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  align-content: stretch;
}

.wrapped-tile {
  background: var(--surface-sunken);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.wrapped-label {
  font-size: 12px;
  font-weight: 400;
  color: var(--text-muted);
}

.wrapped-val {
  font-size: 20px;
  font-weight: 500;
  letter-spacing: -0.015em;
  line-height: 1.15;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.wrapped-val.green { color: var(--green-text); }
.wrapped-val.accent { color: var(--accent); }
.wrapped-val.sm { font-size: 15px; }

.wrapped-sub {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.wrapped-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: auto;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}

@media (min-width: 480px) {
  .btn-text-sm { display: inline; }
}

@media (min-width: 768px) {
  .topbar-inner { padding: 0 24px; }
  .container { padding: 24px 24px 44px; gap: 28px; }
  .card, .provider-card, .kpi-card { padding: 20px; }
  .kpi-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; }
  .kpi-value { font-size: 28px; }
  .quotas-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-auto-flow: dense;
    gap: 16px;
  }
  .provider-card--wide,
  .provider-card:only-child {
    grid-column: 1 / -1;
  }
  .provider-card--wide .accounts-stack {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
    align-items: stretch;
  }
  .split-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
  }
}
`;

const DASHBOARD_CLIENT_JS = `(function () {
  'use strict';

  const SECRET_STORAGE_KEY = 'quotapulse_hub_secret';
  const LANG_STORAGE_KEY = 'quotapulse_pwa_lang';
  const REFRESH_INTERVAL_MS = 30000;
  const RESUME_REFRESH_MIN_GAP_MS = 15000;
  const RotationPlanner = (function () {
    const ROTATION_INTENSITIES = Object.freeze({
      light: Object.freeze({ id: 'light', drainRatePerHour: 20, fullSessionHours: 5 }),
      balanced: Object.freeze({ id: 'balanced', drainRatePerHour: 100 / 3, fullSessionHours: 3 }),
      heavy: Object.freeze({ id: 'heavy', drainRatePerHour: 50, fullSessionHours: 2 })
    });
    const PROVIDER_LABELS = Object.freeze({
      claude: 'Claude',
      codex: 'Codex',
      opencode: 'OpenCode',
      cursor: 'Cursor',
      antigravity: 'Antigravity',
      factory: 'Factory Droid',
      kimi: 'Kimi',
      grok: 'Grok',
      copilot: 'GitHub Copilot',
      zed: 'Zed',
      commandcode: 'Command Code',
      mimo: 'Xiaomi MiMo',
      zai: 'GLM',
      zaiteam: 'GLM Team',
      kiro: 'Kiro',
      workbuddy: 'WorkBuddy',
      qoder: 'Qoder',
      deepseek: 'DeepSeek',
      openrouter: 'OpenRouter',
      minimax: 'MiniMax',
      volcengine: 'Volcengine Ark',
      ollama: 'Ollama',
      trae: 'Trae CN',
      alibaba: 'Alibaba',
      thirdparty: 'API'
    });
    const PROVIDER_SHORT_PREFIX = Object.freeze({
      claude: 'Claude',
      codex: 'Codex',
      opencode: 'OpenCode',
      cursor: 'Cursor',
      antigravity: 'AG',
      factory: 'Droid',
      kimi: 'Kimi',
      grok: 'Grok',
      copilot: 'Copilot',
      zed: 'Zed',
      commandcode: 'CmdCode',
      mimo: 'MiMo',
      zai: 'GLM',
      zaiteam: 'GLM Team',
      kiro: 'Kiro',
      workbuddy: 'WorkBuddy',
      qoder: 'Qoder',
      deepseek: 'DeepSeek',
      openrouter: 'OpenRouter',
      minimax: 'MiniMax',
      volcengine: 'Ark',
      ollama: 'Ollama',
      trae: 'Trae',
      alibaba: 'Alibaba',
      thirdparty: 'API'
    });
    const PROVIDER_COLORS = Object.freeze({
      antigravity: '#5b93f5',
      claude: '#e07a5f',
      codex: '#4da6a9',
      cursor: '#9b8afb',
      copilot: '#38bdf8',
      opencode: '#4cc38a',
      deepseek: '#60a5fa',
      kimi: '#f59e0b',
      zai: '#34d399',
      zaiteam: '#10b981',
      zed: '#f472b6',
      openrouter: '#a78bfa',
      minimax: '#fb923c',
      grok: '#cbd5e1',
      factory: '#facc15',
      default: '#e07a5f'
    });
    const FALLBACK_ACCOUNT_COLORS = Object.freeze([
      '#5b93f5', '#e07a5f', '#4da6a9', '#4cc38a', '#9b8afb', '#f59e0b', '#38bdf8', '#f472b6'
    ]);
    const MIN_USABLE_REMAINING_PCT = 5;
    const CONTINUE_THRESHOLD_PCT = 15;
    const URGENT_EXPIRY_WINDOW_MS = 3.5 * 3600000;
    const MAX_SIMULATION_STEPS = 72;

    function isObj(value) {
      return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    }
    function clean(value) {
      return String(value === null || value === undefined ? '' : value).trim();
    }
    function round2(value) {
      return Math.round(value * 100) / 100;
    }
    function clamp(value, min, max) {
      return Math.max(min, Math.min(max, value));
    }
    function normPct(value) {
      if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
      const n = Number(value);
      return Number.isFinite(n) ? round2(clamp(n, 0, 100)) : null;
    }
    function providerLabel(provider) {
      const id = clean(provider).toLowerCase();
      if (!id) return 'Provider';
      return PROVIDER_LABELS[id] || (id.charAt(0).toUpperCase() + id.slice(1));
    }
    function shortPrefix(provider) {
      const id = clean(provider).toLowerCase();
      if (!id) return 'AI';
      return PROVIDER_SHORT_PREFIX[id] || providerLabel(id);
    }
    function accountDisplay(row) {
      return clean(row && row.accountEmail) || clean(row && row.accountName) || clean(row && row.accountLabel) || 'Default';
    }
    function windowUsedPct(win) {
      const explicit = normPct(win && win.usedPercent);
      if (explicit !== null) return explicit;
      const remExplicit = normPct(win && win.remainingPercent);
      if (remExplicit !== null) return round2(100 - remExplicit);
      const used = Number(win && win.used);
      const limit = Number(win && win.limit);
      if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
        return round2(clamp((used / limit) * 100, 0, 100));
      }
      return null;
    }
    function inferCycleMs(win) {
      const label = clean((win && (win.label || win.name)) || '').toLowerCase();
      const kind = clean(win && win.kind).toLowerCase();
      const hourMatch = /(\\d{1,3})\\s*[- ]?(?:hour|hr|h)\\b/i.exec(label);
      if (hourMatch) {
        const h = Number(hourMatch[1]);
        if (Number.isFinite(h) && h > 0 && h <= 720) return h * 3600000;
      }
      const dayMatch = /(\\d{1,2})\\s*[- ]?(?:day|d)\\b/i.exec(label);
      if (dayMatch) {
        const d = Number(dayMatch[1]);
        if (Number.isFinite(d) && d > 0 && d <= 31) return d * 86400000;
      }
      if (kind === 'daily' || label.indexOf('daily') !== -1) return 24 * 3600000;
      if (kind === 'weekly' || label.indexOf('weekly') !== -1) return 7 * 24 * 3600000;
      if (kind === 'billing' || label.indexOf('month') !== -1) return 30 * 24 * 3600000;
      return 5 * 3600000;
    }
    function parseResetMs(value) {
      if (!value) return null;
      const ms = Date.parse(String(value));
      return Number.isFinite(ms) ? ms : null;
    }
    function resolveIntensity(rawIntensity) {
      const key = clean(rawIntensity).toLowerCase();
      if (key === 'light') return ROTATION_INTENSITIES.light;
      if (key === 'heavy') return ROTATION_INTENSITIES.heavy;
      return ROTATION_INTENSITIES.balanced;
    }
    function formatDurationShort(totalMinutes) {
      const mins = Math.max(1, Math.round(Number(totalMinutes) || 0));
      if (mins < 60) return mins + 'm';
      const hours = Math.floor(mins / 60);
      const rem = mins % 60;
      return rem === 0 ? (hours + 'h') : (hours + 'h ' + rem + 'm');
    }
    function formatClockTime(epochMs, timeZone) {
      if (!Number.isFinite(epochMs)) return '';
      const date = new Date(epochMs);
      const tz = clean(timeZone);
      try {
        const opts = { hour: 'numeric', minute: '2-digit', hour12: true };
        if (tz && tz.toLowerCase() !== 'auto') opts.timeZone = tz;
        return new Intl.DateTimeFormat('en-US', opts).format(date).replace(/[\\u202f\\u00a0]+/g, ' ').trim();
      } catch (_) {
        const rawH = date.getHours();
        const hh = (rawH % 12) || 12;
        const mm = String(date.getMinutes()).padStart(2, '0');
        return hh + ':' + mm + (rawH >= 12 ? ' PM' : ' AM');
      }
    }
    function formatShiftRange(startMs, endMs, timeZone) {
      return formatClockTime(startMs, timeZone) + '\u2013' + formatClockTime(endMs, timeZone);
    }
    function extractAccounts(limits, nowMs) {
      const rows = limits && Array.isArray(limits.providers) ? limits.providers : [];
      const rawAccounts = [];
      const providerCounts = {};
      for (let idx = 0; idx < rows.length; idx += 1) {
        const row = rows[idx];
        if (!isObj(row) || clean(row.status).toLowerCase() !== 'ok') continue;
        const provider = clean(row.provider).toLowerCase();
        if (!provider) continue;
        const windows = (Array.isArray(row.windows) ? row.windows : [])
          .filter(function (w) { return isObj(w) && w.boundaryKind !== 'expiry' && w.metric !== 'credits'; });
        if (windows.length === 0) continue;
        const parsed = [];
        for (let wi = 0; wi < windows.length; wi += 1) {
          const w = windows[wi];
          const usedPct = windowUsedPct(w);
          if (usedPct === null) continue;
          const remainingPct = round2(clamp(100 - usedPct, 0, 100));
          const kind = clean(w.kind).toLowerCase() || 'session';
          const label = clean(w.label) || (kind.charAt(0).toUpperCase() + kind.slice(1));
          const resetsAtMs = parseResetMs(w.resetsAt);
          parsed.push({
            kind: kind,
            label: label,
            usedPct: usedPct,
            remainingPct: remainingPct,
            resetsAtMs: resetsAtMs && resetsAtMs > nowMs ? resetsAtMs : null,
            cycleMs: inferCycleMs(w)
          });
        }
        if (parsed.length === 0) continue;
        const longWindows = parsed.filter(function (w) { return w.kind === 'weekly' || w.kind === 'billing'; });
        const shortWindows = parsed.filter(function (w) { return w.kind === 'session' || w.kind === 'daily'; });
        let weeklyBlockedUntilMs = null;
        if (longWindows.length > 0 && shortWindows.length > 0) {
          const usableLong = longWindows.some(function (w) { return w.remainingPct >= MIN_USABLE_REMAINING_PCT; });
          if (!usableLong) {
            const resetTimes = longWindows.map(function (w) { return w.resetsAtMs; }).filter(function (t) { return t !== null; });
            weeklyBlockedUntilMs = resetTimes.length > 0 ? Math.min.apply(null, resetTimes) : (nowMs + 7 * 86400000);
          }
        }
        const pool = shortWindows.length > 0 ? shortWindows : parsed;
        const usablePool = pool.filter(function (w) { return w.remainingPct >= MIN_USABLE_REMAINING_PCT; });
        let governing;
        if (usablePool.length > 0) {
          usablePool.sort(function (a, b) {
            if (b.remainingPct !== a.remainingPct) return b.remainingPct - a.remainingPct;
            if (a.cycleMs !== b.cycleMs) return a.cycleMs - b.cycleMs;
            return (a.resetsAtMs || Infinity) - (b.resetsAtMs || Infinity);
          });
          governing = usablePool[0];
        } else {
          const sortedPool = pool.slice().sort(function (a, b) {
            return (a.resetsAtMs || Infinity) - (b.resetsAtMs || Infinity);
          });
          governing = sortedPool[0];
        }
        const acctDisp = accountDisplay(row);
        const acctKey = clean(row.accountKey) || (provider + ':' + acctDisp.toLowerCase() + ':' + idx);
        providerCounts[provider] = (providerCounts[provider] || 0) + 1;
        rawAccounts.push({
          order: rawAccounts.length,
          accountId: provider + ':' + acctKey,
          accountKey: acctKey,
          provider: provider,
          providerLabel: providerLabel(provider),
          shortPrefix: shortPrefix(provider),
          accountDisplay: acctDisp,
          windowKind: governing.kind,
          windowLabel: governing.label,
          initialRemainingPct: governing.remainingPct,
          remainingPct: governing.remainingPct,
          nextResetMs: governing.resetsAtMs,
          cycleMs: governing.cycleMs,
          weeklyBlockedUntilMs: weeklyBlockedUntilMs,
          usedShifts: 0
        });
      }
      const providerSeen = {};
      for (let i = 0; i < rawAccounts.length; i += 1) {
        const acct = rawAccounts[i];
        providerSeen[acct.provider] = (providerSeen[acct.provider] || 0) + 1;
        const num = providerSeen[acct.provider];
        const hasMultiple = providerCounts[acct.provider] > 1;
        acct.shortLabel = hasMultiple ? (acct.shortPrefix + ' #' + num) : acct.shortPrefix;
        acct.displayLabel = hasMultiple ? (acct.providerLabel + ' #' + num) : acct.providerLabel;
        const baseColor = PROVIDER_COLORS[acct.provider] || PROVIDER_COLORS.default;
        acct.color = hasMultiple && num > 1
          ? FALLBACK_ACCOUNT_COLORS[(i + 2) % FALLBACK_ACCOUNT_COLORS.length]
          : baseColor;
      }
      return rawAccounts;
    }
    function buildRotationPlan(limits, options) {
      const opts = isObj(options) ? options : {};
      const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
      const horizonHours = Number.isFinite(Number(opts.horizonHours)) && Number(opts.horizonHours) > 0
        ? clamp(Math.round(Number(opts.horizonHours)), 2, 24)
        : 12;
      const horizonMs = horizonHours * 3600000;
      const endMs = nowMs + horizonMs;
      const timeZone = typeof opts.timeZone === 'string' ? opts.timeZone : '';
      const intensity = resolveIntensity(opts.intensity);
      const drainRatePerHour = intensity.drainRatePerHour;
      const accounts = extractAccounts(limits, nowMs);
      if (accounts.length === 0) {
        return {
          horizonHours: horizonHours,
          intensity: intensity.id,
          startMs: nowMs,
          endMs: endMs,
          accountCount: 0,
          zeroDowntime: false,
          coveragePercent: 0,
          totalActiveMinutes: 0,
          totalGapMinutes: 0,
          nowAccount: null,
          nextSwitch: null,
          segments: []
        };
      }
      const segments = [];
      let cursorMs = nowMs;
      let activeAccountId = '';
      let steps = 0;
      while (cursorMs < endMs && steps < MAX_SIMULATION_STEPS) {
        steps += 1;
        for (let ai = 0; ai < accounts.length; ai += 1) {
          const acct = accounts[ai];
          if (acct.weeklyBlockedUntilMs !== null && acct.weeklyBlockedUntilMs <= cursorMs) {
            acct.weeklyBlockedUntilMs = null;
            acct.remainingPct = 100;
            acct.nextResetMs = null;
          }
          if (acct.nextResetMs !== null && acct.nextResetMs <= cursorMs) {
            acct.remainingPct = 100;
            acct.nextResetMs = null;
          }
        }
        const usable = accounts.filter(function (a) {
          return a.remainingPct >= MIN_USABLE_REMAINING_PCT
            && (a.weeklyBlockedUntilMs === null || a.weeklyBlockedUntilMs <= cursorMs);
        });
        if (usable.length === 0) {
          let earliestWakeMs = endMs;
          for (let ai = 0; ai < accounts.length; ai += 1) {
            const acct = accounts[ai];
            const wake = acct.weeklyBlockedUntilMs !== null ? acct.weeklyBlockedUntilMs : acct.nextResetMs;
            if (wake !== null && wake > cursorMs && wake < earliestWakeMs) earliestWakeMs = wake;
          }
          const gapEndMs = Math.min(endMs, Math.max(cursorMs + 60000, earliestWakeMs));
          const prevGap = segments[segments.length - 1];
          if (prevGap && prevGap.kind === 'gap') {
            prevGap.endMs = gapEndMs;
          } else {
            segments.push({
              kind: 'gap',
              startMs: cursorMs,
              endMs: gapEndMs,
              shortLabel: 'Cooldown',
              displayLabel: 'Cooldown gap',
              accountDisplay: '',
              provider: '',
              accountId: '',
              color: ''
            });
          }
          activeAccountId = '';
          if (gapEndMs >= endMs) break;
          cursorMs = gapEndMs;
          continue;
        }
        const currentAcct = usable.find(function (a) { return a.accountId === activeAccountId; }) || null;
        const urgentExpiring = usable
          .filter(function (a) {
            return a.remainingPct >= CONTINUE_THRESHOLD_PCT
              && a.nextResetMs !== null
              && a.nextResetMs > cursorMs
              && (a.nextResetMs - cursorMs) <= URGENT_EXPIRY_WINDOW_MS;
          })
          .sort(function (a, b) {
            return (a.nextResetMs - b.nextResetMs) || (b.remainingPct - a.remainingPct);
          });
        let chosen;
        if (currentAcct && currentAcct.remainingPct >= CONTINUE_THRESHOLD_PCT) {
          const urgentOther = urgentExpiring.find(function (a) { return a.accountId !== currentAcct.accountId; });
          if (urgentOther && (urgentOther.nextResetMs - cursorMs) < 90 * 60000 && currentAcct.nextResetMs === null) {
            chosen = urgentOther;
          } else {
            chosen = currentAcct;
          }
        } else if (urgentExpiring.length > 0) {
          chosen = urgentExpiring[0];
        } else {
          usable.sort(function (a, b) {
            if (b.remainingPct !== a.remainingPct) return b.remainingPct - a.remainingPct;
            if (a.usedShifts !== b.usedShifts) return a.usedShifts - b.usedShifts;
            return ((a.nextResetMs || Infinity) - (b.nextResetMs || Infinity)) || (a.order - b.order);
          });
          chosen = usable[0];
        }
        if (chosen.nextResetMs === null) chosen.nextResetMs = cursorMs + chosen.cycleMs;
        const startRem = chosen.remainingPct;
        const drainMs = (chosen.remainingPct / drainRatePerHour) * 3600000;
        const rawStepEnd = Math.min(endMs, cursorMs + drainMs, chosen.nextResetMs);
        const stepEndMs = rawStepEnd <= cursorMs ? Math.min(endMs, cursorMs + 60000) : rawStepEnd;
        const elapsedHours = (stepEndMs - cursorMs) / 3600000;
        const drainedPct = Math.min(chosen.remainingPct, elapsedHours * drainRatePerHour);
        chosen.remainingPct = Math.max(0, round2(chosen.remainingPct - drainedPct));
        if (chosen.remainingPct < MIN_USABLE_REMAINING_PCT) chosen.remainingPct = 0;
        const hitReset = chosen.nextResetMs !== null && stepEndMs >= chosen.nextResetMs;
        const prev = segments[segments.length - 1];
        if (prev && prev.kind === 'shift' && prev.accountId === chosen.accountId) {
          prev.endMs = stepEndMs;
          prev.endRemainingPct = chosen.remainingPct;
          if (hitReset) {
            prev.resetDuringShift = true;
            if (!prev.resetAtMs) prev.resetAtMs = stepEndMs;
          }
        } else {
          chosen.usedShifts += 1;
          segments.push({
            kind: 'shift',
            startMs: cursorMs,
            endMs: stepEndMs,
            provider: chosen.provider,
            providerLabel: chosen.providerLabel,
            accountId: chosen.accountId,
            accountDisplay: chosen.accountDisplay,
            shortLabel: chosen.shortLabel,
            displayLabel: chosen.displayLabel,
            color: chosen.color,
            startRemainingPct: startRem,
            endRemainingPct: chosen.remainingPct,
            resetDuringShift: hitReset,
            resetAtMs: hitReset ? stepEndMs : null
          });
        }
        activeAccountId = chosen.accountId;
        cursorMs = stepEndMs;
      }
      let totalActiveMs = 0;
      let totalGapMs = 0;
      const finalizedSegments = segments.map(function (seg) {
        const durMs = Math.max(0, seg.endMs - seg.startMs);
        if (seg.kind === 'gap') totalGapMs += durMs;
        else totalActiveMs += durMs;
        const durationMinutes = Math.max(1, Math.round(durMs / 60000));
        const midReset = seg.resetAtMs && seg.resetAtMs > seg.startMs && seg.resetAtMs < seg.endMs;
        return Object.assign({}, seg, {
          durationMinutes: durationMinutes,
          durationLabel: formatDurationShort(durationMinutes),
          resetClock: midReset ? formatClockTime(seg.resetAtMs, timeZone) : '',
          startPercent: round2(clamp(((seg.startMs - nowMs) / horizonMs) * 100, 0, 100)),
          widthPercent: round2(clamp((durMs / horizonMs) * 100, 0, 100)),
          timeRange: formatShiftRange(seg.startMs, seg.endMs, timeZone),
          startClock: formatClockTime(seg.startMs, timeZone),
          endClock: formatClockTime(seg.endMs, timeZone)
        });
      });
      const shiftSegments = finalizedSegments.filter(function (s) { return s.kind === 'shift'; });
      const totalGapMinutes = Math.round(totalGapMs / 60000);
      const coveragePercent = horizonMs > 0 ? round2(clamp((totalActiveMs / horizonMs) * 100, 0, 100)) : 0;
      const zeroDowntime = shiftSegments.length > 0 && totalGapMinutes === 0;
      const firstSeg = finalizedSegments[0] || null;
      const nowAccount = firstSeg && firstSeg.kind === 'shift'
        ? {
            accountId: firstSeg.accountId,
            shortLabel: firstSeg.shortLabel,
            displayLabel: firstSeg.displayLabel,
            accountDisplay: firstSeg.accountDisplay,
            untilClock: firstSeg.endClock
          }
        : null;
      let nextSwitch = null;
      if (nowAccount) {
        const nextDiff = finalizedSegments.find(function (s, idx) {
          return idx > 0 && s.kind === 'shift' && s.accountId !== nowAccount.accountId;
        });
        if (nextDiff) {
          nextSwitch = {
            atClock: nextDiff.startClock,
            toShortLabel: nextDiff.shortLabel
          };
        }
      } else if (shiftSegments[0]) {
        nextSwitch = {
          atClock: shiftSegments[0].startClock,
          toShortLabel: shiftSegments[0].shortLabel
        };
      }
      return {
        horizonHours: horizonHours,
        intensity: intensity.id,
        startMs: nowMs,
        endMs: endMs,
        accountCount: accounts.length,
        zeroDowntime: zeroDowntime,
        coveragePercent: coveragePercent,
        totalActiveMinutes: Math.round(totalActiveMs / 60000),
        totalGapMinutes: totalGapMinutes,
        nowAccount: nowAccount,
        nextSwitch: nextSwitch,
        segments: finalizedSegments
      };
    }
    return {
      buildRotationPlan: buildRotationPlan,
      extractAccounts: extractAccounts,
      formatClockTime: formatClockTime,
      formatShiftRange: formatShiftRange
    };
  })();

  const I18N = {
    en: {
      langBtn: 'বাংলা',
      live: 'Live',
      stale: 'Stale',
      offline: 'Offline',
      unavailable: 'Unavailable',
      connecting: 'Connecting',
      refresh: 'Refresh',
      signout: 'Sign out',
      kpiToday: 'Today',
      kpiMonth: 'This Month',
      kpiDevices: 'Active Devices',
      kpiReset: 'Next Reset',
      estCost: 'est. cost',
      noDevicesSynced: 'No devices synced',
      noUpcomingResets: 'No upcoming resets',
      liveQuotas: 'Live AI Quotas',
      rotationTitle: 'Zero-Downtime Shift Map',
      rotationZero: 'Zero downtime',
      rotationCovered: '% covered',
      rotationEmpty: 'Connect active AI quota accounts to generate a shift map.',
      rotationNow: 'Now',
      rotationNext: 'Next switch',
      rotationGap: 'Cooldown gap',
      clockTitle: '5-Hour Clock Optimizer',
      clockCycles: 'cycles',
      clockPrime: 'Prime',
      clockReset: 'Reset',
      clockStaggerPrefix: 'Stagger every ',
      clockExtraSuffix: ' extra cycles unlocked vs starting together',
      clockHoldZeroGap: 'Optimal staggered prime schedule · zero dead-zones',
      clockRunning: 'Clock running — resets at ',
      clockReadyPrime: 'Ready — send 1 prompt at ',
      clockReadyPrimeEnd: ' to unlock early reset',
      clockHoldFresh: 'Hold fresh until ',
      clockEmpty: 'Connect active AI quota accounts to compute your optimal staggered prime times.',
      wrappedTitle: 'AI Coding Wrapped & README',
      wrappedTokens: '30d Tokens',
      wrappedValue: 'API Value',
      wrappedTopModel: 'Top Model & Tool',
      wrappedStreak: 'Streak & Peak Day',
      wrappedDays: 'days',
      wrappedPeak: 'Peak ',
      wrappedSaved: ' saved',
      wrappedCacheHit: '% cache',
      wrappedDownloadSvg: 'Download Wrapped SVG',
      wrappedCopyReadme: 'Copy README Card',
      wrappedDownloaded: 'Wrapped SVG downloaded',
      wrappedCopied: 'README Markdown copied',
      wrappedCopyFallback: 'Copy Markdown: ',
      wrappedNoData: 'Sync usage data to generate your Monthly AI Coding Wrapped card.',
      resetTimeline: 'Next 24h Reset Timeline',
      weeklyChart: '7-Day Usage & Cost',
      chartCost: 'Cost',
      chartTokens: 'Tokens',
      remoteControls: 'Remote Controls',
      connectedDevices: 'Connected Devices',
      topToolsModels: 'Top Tools & Models',
      recentAlerts: 'Recent Alerts',
      bestAvailable: 'Best available',
      noQuotas: 'No active AI quota windows reported yet.',
      noTimeline: 'No quota resets scheduled within the next 24 hours.',
      noHistory: 'No 7-day usage history synced yet.',
      noDevices: 'No devices have synced yet.',
      noUsageToday: 'No tool or model usage recorded today yet.',
      noAlerts: 'No recent alerts yet. Quota resets, warnings, and burn-rate alerts will appear here.',
      alertsUnsupported: 'Alert history is not enabled on this Hub version.',
      topToolsToday: 'Top Tools Today',
      topModelsToday: 'Top Models Today',
      quietHoursOn: 'Quiet Hours: ON',
      quietHoursOff: 'Quiet Hours: OFF',
      sendSummary: 'Send Summary Now',
      sendingSummary: 'Sending…',
      summarySent: 'Summary digest sent',
      summaryFailed: 'Could not send summary',
      quietUpdated: 'Quiet Hours updated',
      offlineAlarmPrefix: 'Offline alarm: ',
      offlineAlarmNone: 'No offline alarm queued',
      mute2h: 'Mute 2h',
      mutedUntil: 'Muted',
      unmute: 'Unmute',
      unmuteAll: 'Unmute All',
      mutedDone: 'Provider muted for 2h',
      unmutedDone: 'Provider unmuted',
      weekTotal: '7-day total',
      footerPrefix: 'QuotaPulse Mobile · Auto-refreshes every 30s',
      updatedPrefix: ' · Updated ',
      signinSub: 'Enter your Hub Shared Secret to monitor live AI quotas, connected devices, and recent alerts.',
      secretLabel: 'Hub Shared Secret',
      signinBtn: 'Save & Connect'
    },
    bn: {
      langBtn: 'EN',
      live: 'লাইভ',
      stale: 'পুরনো ডেটা',
      offline: 'অফলাইন',
      unavailable: 'পাওয়া যাচ্ছে না',
      connecting: 'সংযোগ হচ্ছে',
      refresh: 'রিফ্রেশ',
      signout: 'সাইন আউট',
      kpiToday: 'আজ',
      kpiMonth: 'এই মাস',
      kpiDevices: 'সক্রিয় ডিভাইস',
      kpiReset: 'পরবর্তী রিসেট',
      estCost: 'আনুমানিক খরচ',
      noDevicesSynced: 'কোনো ডিভাইস সিঙ্ক হয়নি',
      noUpcomingResets: 'আসন্ন কোনো রিসেট নেই',
      liveQuotas: 'লাইভ AI কোটা',
      rotationTitle: 'জিরো-ডাউনটাইম শিফট ম্যাপ',
      rotationZero: 'বিরতিহীন শিফট',
      rotationCovered: '% কভার্ড',
      rotationEmpty: 'শিফট ম্যাপ দেখতে সক্রিয় AI কোটা অ্যাকাউন্ট সংযুক্ত করুন।',
      rotationNow: 'এখন',
      rotationNext: 'পরবর্তী সুইচ',
      rotationGap: 'কুলডাউন বিরতি',
      clockTitle: '৫ ঘণ্টার ক্লক অপ্টিমাইজার',
      clockCycles: 'সাইকেল',
      clockPrime: 'প্রাইম',
      clockReset: 'রিসেট',
      clockStaggerPrefix: 'প্রতি ',
      clockExtraSuffix: 'টি অতিরিক্ত সাইকেল আনলক হবে (একসাথে শুরুর চেয়ে)',
      clockHoldZeroGap: 'অপ্টিমাল স্ট্যাগার্ড শিডিউল · বিরতিহীন রিসেট',
      clockRunning: 'ক্লক চলছে — রিসেট ',
      clockReadyPrime: 'রেডি — ',
      clockReadyPrimeEnd: '-এ ১টি প্রম্পট দিয়ে আগে রিসেট আনলক করুন',
      clockHoldFresh: 'ফ্রেশ রাখুন ',
      clockEmpty: 'স্ট্যাগার্ড প্রাইম শিডিউল দেখতে সক্রিয় AI কোটা অ্যাকাউন্ট সংযুক্ত করুন।',
      wrappedTitle: 'AI কোডিং র‍্যাপড ও README কার্ড',
      wrappedTokens: '৩০ দিনের টোকেন',
      wrappedValue: 'API ভ্যালু',
      wrappedTopModel: 'শীর্ষ মডেল ও টুল',
      wrappedStreak: 'স্ট্রিক ও পিক ডে',
      wrappedDays: 'দিন',
      wrappedPeak: 'পিক ',
      wrappedSaved: ' সাশ্রয়',
      wrappedCacheHit: '% ক্যাশ',
      wrappedDownloadSvg: 'Wrapped SVG ডাউনলোড',
      wrappedCopyReadme: 'README কার্ড কপি',
      wrappedDownloaded: 'Wrapped SVG ডাউনলোড হয়েছে',
      wrappedCopied: 'README মার্কডাউন কপি হয়েছে',
      wrappedCopyFallback: 'মার্কডাউন কপি করুন: ',
      wrappedNoData: 'মাসিক AI র‍্যাপড কার্ড দেখতে ইউজেজ ডেটা সিঙ্ক করুন।',
      resetTimeline: 'আগামী ২৪ ঘণ্টার রিসেট টাইমলাইন',
      weeklyChart: '৭ দিনের ব্যবহার ও খরচ',
      chartCost: 'খরচ',
      chartTokens: 'টোকেন',
      remoteControls: 'রিমোট কন্ট্রোল',
      connectedDevices: 'সংযুক্ত ডিভাইস',
      topToolsModels: 'শীর্ষ টুল ও মডেল',
      recentAlerts: 'সাম্প্রতিক অ্যালার্ট',
      bestAvailable: 'সেরা অ্যাকাউন্ট',
      noQuotas: 'এখনো কোনো সক্রিয় AI কোটা পাওয়া যায়নি।',
      noTimeline: 'আগামী ২৪ ঘণ্টায় কোনো কোটা রিসেট নির্ধারিত নেই।',
      noHistory: 'এখনো ৭ দিনের হিস্ট্রি সিঙ্ক হয়নি।',
      noDevices: 'এখনো কোনো ডিভাইস সিঙ্ক হয়নি।',
      noUsageToday: 'আজ এখনো কোনো টুল বা মডেল ব্যবহার রেকর্ড হয়নি।',
      noAlerts: 'এখনো কোনো অ্যালার্ট আসেনি। কোটা রিসেট, সতর্কতা ও বাজেট অ্যালার্ট এখানে দেখা যাবে।',
      alertsUnsupported: 'এই Hub ভার্সনে অ্যালার্ট হিস্ট্রি চালু নেই।',
      topToolsToday: 'আজকের শীর্ষ টুলস',
      topModelsToday: 'আজকের শীর্ষ মডেল',
      quietHoursOn: 'কোয়ায়েট আওয়ার্স: চালু',
      quietHoursOff: 'কোয়ায়েট আওয়ার্স: বন্ধ',
      sendSummary: 'এখনই সারসংক্ষেপ পাঠান',
      sendingSummary: 'পাঠানো হচ্ছে…',
      summarySent: 'সারসংক্ষেপ পাঠানো হয়েছে',
      summaryFailed: 'সারসংক্ষেপ পাঠানো যায়নি',
      quietUpdated: 'কোয়ায়েট আওয়ার্স আপডেট হয়েছে',
      offlineAlarmPrefix: 'অফলাইন অ্যালার্ম: ',
      offlineAlarmNone: 'কোনো অফলাইন অ্যালার্ম নেই',
      mute2h: '২ ঘঃ মিউট',
      mutedUntil: 'মিউট',
      unmute: 'আনমিউট',
      unmuteAll: 'সব আনমিউট',
      mutedDone: '২ ঘণ্টার জন্য মিউট করা হয়েছে।',
      unmutedDone: 'মিউট বাতিল করা হয়েছে।',
      weekTotal: '৭ দিনের মোট',
      footerPrefix: 'QuotaPulse মোবাইল · প্রতি ৩০ সেকেন্ডে অটো-রিফ্রেশ',
      updatedPrefix: ' · আপডেট ',
      signinSub: 'লাইভ AI কোটা, ডিভাইস এবং অ্যালার্ট দেখতে আপনার Hub Shared Secret দিন।',
      secretLabel: 'Hub Shared Secret',
      signinBtn: 'সেভ ও কানেক্ট করুন'
    }
  };

  function readSavedLang() {
    try {
      const saved = String(window.localStorage.getItem(LANG_STORAGE_KEY) || '').trim().toLowerCase();
      return saved === 'bn' ? 'bn' : 'en';
    } catch (_err) {
      return 'en';
    }
  }

  function saveLang(lang) {
    try {
      window.localStorage.setItem(LANG_STORAGE_KEY, lang === 'bn' ? 'bn' : 'en');
    } catch (_err) {}
  }

  function tr(key) {
    const dict = I18N[state.lang] || I18N.en;
    return dict[key] || I18N.en[key] || key;
  }

  const ASSET_BASE_URL = (function () {
    const meta = document.querySelector('meta[name="quotapulse-asset-base"]');
    const raw = meta ? String(meta.getAttribute('content') || '').trim() : '';
    if (/^https?:\\/\\//i.test(raw) || (raw.startsWith('/') && !raw.startsWith('//'))) {
      return raw.replace(/\\/+$/, '');
    }
    return 'https://raw.githubusercontent.com/Sushmoy-Nandi/QuotaPulse/main/assets';
  })();

  const PROVIDER_LABELS = {
    claude: 'Claude',
    codex: 'Codex',
    opencode: 'OpenCode',
    cursor: 'Cursor',
    antigravity: 'Antigravity',
    cline: 'Cline',
    factory: 'Factory Droid',
    kimi: 'Kimi',
    grok: 'Grok',
    copilot: 'GitHub Copilot',
    zed: 'Zed',
    commandcode: 'Command Code',
    mimo: 'Xiaomi MiMo',
    zai: 'Z.ai / GLM',
    zaiteam: 'GLM Team',
    kiro: 'Kiro',
    workbuddy: 'WorkBuddy',
    qoder: 'Qoder',
    deepseek: 'DeepSeek',
    devin: 'Devin',
    typesafe: 'TypeSafe',
    openrouter: 'OpenRouter',
    minimax: 'Minimax',
    volcengine: 'Volcengine',
    ollama: 'Ollama',
    trae: 'Trae CN',
    alibaba: 'Alibaba Cloud',
    thirdparty: 'Third-party APIs',
    gemini: 'Gemini'
  };

  const PROVIDER_ICON_SLUGS = {
    alibaba: 'alibaba',
    antigravity: 'antigravity',
    claude: 'claude',
    'claude-code': 'claude',
    cline: 'cline',
    codex: 'codex',
    chatgpt: 'codex',
    openai: 'codex',
    commandcode: 'commandcode',
    copilot: 'copilot',
    'github-copilot': 'copilot',
    cursor: 'cursor',
    deepseek: 'deepseek',
    dsh: 'deepseek',
    devin: 'devin',
    factory: 'factory',
    droid: 'factory',
    gemini: 'gemini',
    grok: 'grok',
    xai: 'grok',
    kimi: 'kimi',
    kiro: 'kiro',
    mimo: 'mimo',
    xiaomi: 'mimo',
    minimax: 'minimax',
    ollama: 'ollama',
    opencode: 'opencode',
    openrouter: 'openrouter',
    qoder: 'qoder',
    qodercn: 'qoder',
    thirdparty: 'thirdparty',
    trae: 'trae',
    typesafe: 'typesafe',
    volcengine: 'volcengine',
    workbuddy: 'workbuddy',
    zai: 'zai',
    zaiteam: 'zai',
    zcode: 'zai',
    glm: 'zai',
    zed: 'zed'
  };

  const STATUS_LABELS = {
    unauthorized: 'Auth needed',
    rateLimited: 'Rate limited',
    sourceRateLimited: 'Rate limited',
    unavailable: 'Unavailable',
    error: 'Error'
  };

  const CHANNEL_LABELS = {
    desktop: 'Desktop',
    email: 'Email',
    telegram: 'Telegram',
    webhook: 'Webhook'
  };

  const CURRENCY_SYMBOLS = { USD: '$', CNY: '¥' };

  const state = {
    secretRequired: true,
    secret: '',
    lang: readSavedLang(),
    chartMetric: 'cost',
    health: null,
    stats: null,
    history: null,
    notifDoc: null,
    mutes: {},
    alerts: [],
    alertsUnsupported: false,
    rotationHours: 12,
    clockWorkday: '10-24',
    remoteBusy: false,
    isRefreshing: false,
    lastSuccessAt: 0,
    refreshTimer: null
  };

  const el = {
    viewBoot: document.getElementById('view-boot'),
    bootText: document.getElementById('boot-text'),
    viewSignin: document.getElementById('view-signin'),
    signinSubtitle: document.getElementById('signin-subtitle'),
    secretLabel: document.getElementById('secret-label'),
    signinError: document.getElementById('signin-error'),
    signinForm: document.getElementById('signin-form'),
    secretInput: document.getElementById('secret-input'),
    toggleSecretBtn: document.getElementById('toggle-secret-btn'),
    signinSubmit: document.getElementById('signin-submit'),
    viewDashboard: document.getElementById('view-dashboard'),
    dashboardBanner: document.getElementById('dashboard-banner'),
    statusDot: document.getElementById('status-dot'),
    statusLabel: document.getElementById('status-label'),
    langToggleBtn: document.getElementById('lang-toggle-btn'),
    refreshBtn: document.getElementById('refresh-btn'),
    refreshBtnLabel: document.getElementById('refresh-btn-label'),
    refreshIcon: document.getElementById('refresh-icon'),
    signoutBtn: document.getElementById('signout-btn'),
    signoutBtnLabel: document.getElementById('signout-btn-label'),
    kpiTodayLabel: document.getElementById('kpi-today-label'),
    kpiMonthLabel: document.getElementById('kpi-month-label'),
    kpiDevicesLabel: document.getElementById('kpi-devices-label'),
    kpiResetLabel: document.getElementById('kpi-reset-label'),
    kpiTodayValue: document.getElementById('kpi-today-value'),
    kpiTodaySub: document.getElementById('kpi-today-sub'),
    kpiMonthValue: document.getElementById('kpi-month-value'),
    kpiMonthSub: document.getElementById('kpi-month-sub'),
    kpiDevicesValue: document.getElementById('kpi-devices-value'),
    kpiDevicesSub: document.getElementById('kpi-devices-sub'),
    kpiResetValue: document.getElementById('kpi-reset-value'),
    kpiResetSub: document.getElementById('kpi-reset-sub'),
    quotasTitle: document.getElementById('quotas-title'),
    quotasCount: document.getElementById('quotas-count'),
    quotasGrid: document.getElementById('quotas-grid'),
    rotationTitle: document.getElementById('rotation-title'),
    rotationStatus: document.getElementById('rotation-status'),
    rotation8Btn: document.getElementById('rotation-8-btn'),
    rotation12Btn: document.getElementById('rotation-12-btn'),
    rotation24Btn: document.getElementById('rotation-24-btn'),
    rotationBody: document.getElementById('rotation-body'),
    clockTitle: document.getElementById('clock-title'),
    clockBadge: document.getElementById('clock-badge'),
    clockWorkdaySelect: document.getElementById('clock-workday-select'),
    clockBody: document.getElementById('clock-body'),
    wrappedTitle: document.getElementById('wrapped-title'),
    wrappedArchetype: document.getElementById('wrapped-archetype'),
    wrappedBody: document.getElementById('wrapped-body'),
    wrappedDownloadBtn: document.getElementById('wrapped-download-btn'),
    wrappedCopyBtn: document.getElementById('wrapped-copy-readme-btn'),
    wrappedStatus: document.getElementById('wrapped-status'),
    timelineTitle: document.getElementById('timeline-title'),
    timelineCount: document.getElementById('timeline-count'),
    timelineList: document.getElementById('timeline-list'),
    weeklyTitle: document.getElementById('weekly-title'),
    chartCostBtn: document.getElementById('chart-cost-btn'),
    chartTokensBtn: document.getElementById('chart-tokens-btn'),
    weeklyChart: document.getElementById('weekly-chart'),
    weeklySummary: document.getElementById('weekly-summary'),
    remoteTitle: document.getElementById('remote-title'),
    remoteAlarmMeta: document.getElementById('remote-alarm-meta'),
    remoteQuietBtn: document.getElementById('remote-quiet-btn'),
    remoteDigestBtn: document.getElementById('remote-digest-btn'),
    remoteMuteChips: document.getElementById('remote-mute-chips'),
    remoteStatus: document.getElementById('remote-status'),
    devicesTitle: document.getElementById('devices-title'),
    devicesCount: document.getElementById('devices-count'),
    devicesList: document.getElementById('devices-list'),
    usageTitle: document.getElementById('usage-title'),
    usageBreakdown: document.getElementById('usage-breakdown'),
    alertsTitle: document.getElementById('alerts-title'),
    alertsCount: document.getElementById('alerts-count'),
    alertsList: document.getElementById('alerts-list'),
    footerMeta: document.getElementById('footer-meta')
  };

  function applyStaticLabels() {
    if (el.langToggleBtn) el.langToggleBtn.textContent = tr('langBtn');
    if (el.refreshBtnLabel) el.refreshBtnLabel.textContent = tr('refresh');
    if (el.signoutBtnLabel) el.signoutBtnLabel.textContent = tr('signout');
    if (el.signinSubtitle) el.signinSubtitle.textContent = tr('signinSub');
    if (el.secretLabel) el.secretLabel.textContent = tr('secretLabel');
    if (el.signinSubmit) el.signinSubmit.textContent = tr('signinBtn');
    if (el.kpiTodayLabel) el.kpiTodayLabel.textContent = tr('kpiToday');
    if (el.kpiMonthLabel) el.kpiMonthLabel.textContent = tr('kpiMonth');
    if (el.kpiDevicesLabel) el.kpiDevicesLabel.textContent = tr('kpiDevices');
    if (el.kpiResetLabel) el.kpiResetLabel.textContent = tr('kpiReset');
    if (el.quotasTitle) el.quotasTitle.textContent = tr('liveQuotas');
    if (el.rotationTitle) el.rotationTitle.textContent = tr('rotationTitle');
    if (el.clockTitle) el.clockTitle.textContent = tr('clockTitle');
    if (el.wrappedTitle) el.wrappedTitle.textContent = tr('wrappedTitle');
    if (el.wrappedDownloadBtn) el.wrappedDownloadBtn.textContent = tr('wrappedDownloadSvg');
    if (el.wrappedCopyBtn) el.wrappedCopyBtn.textContent = tr('wrappedCopyReadme');
    if (el.timelineTitle) el.timelineTitle.textContent = tr('resetTimeline');
    if (el.weeklyTitle) el.weeklyTitle.textContent = tr('weeklyChart');
    if (el.chartCostBtn) el.chartCostBtn.textContent = tr('chartCost');
    if (el.chartTokensBtn) el.chartTokensBtn.textContent = tr('chartTokens');
    if (el.remoteTitle) el.remoteTitle.textContent = tr('remoteControls');
    if (el.devicesTitle) el.devicesTitle.textContent = tr('connectedDevices');
    if (el.usageTitle) el.usageTitle.textContent = tr('topToolsModels');
    if (el.alertsTitle) el.alertsTitle.textContent = tr('recentAlerts');
  }

  function node(tag, className, text) {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined && text !== null) item.textContent = String(text);
    return item;
  }

  function finiteNum(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function readSavedSecret() {
    try {
      return String(window.localStorage.getItem(SECRET_STORAGE_KEY) || '').trim();
    } catch (_err) {
      return state.secret || '';
    }
  }

  function writeSavedSecret(secret) {
    state.secret = String(secret || '').trim();
    try {
      if (state.secret) {
        window.localStorage.setItem(SECRET_STORAGE_KEY, state.secret);
      } else {
        window.localStorage.removeItem(SECRET_STORAGE_KEY);
      }
    } catch (_err) {}
  }

  function clearSavedSecret() {
    writeSavedSecret('');
  }

  function showView(viewName) {
    el.viewBoot.classList.toggle('hidden', viewName !== 'boot');
    el.viewSignin.classList.toggle('hidden', viewName !== 'signin');
    el.viewDashboard.classList.toggle('hidden', viewName !== 'dashboard');
  }

  function setSigninError(message) {
    if (!message) {
      el.signinError.textContent = '';
      el.signinError.classList.add('hidden');
      return;
    }
    el.signinError.textContent = String(message);
    el.signinError.classList.remove('hidden');
  }

  function setDashboardBanner(message, isWarning) {
    if (!message) {
      el.dashboardBanner.textContent = '';
      el.dashboardBanner.className = 'alert-banner hidden';
      return;
    }
    el.dashboardBanner.textContent = String(message);
    el.dashboardBanner.className = isWarning ? 'alert-banner warn' : 'alert-banner';
  }

  function setStatus(kind, label) {
    el.statusDot.className = 'status-dot' + (kind ? ' ' + kind : '');
    el.statusLabel.textContent = label;
  }

  function updateSignoutVisibility() {
    const canSignOut = Boolean(state.secretRequired || state.secret);
    el.signoutBtn.classList.toggle('hidden', !canSignOut);
  }

  function formatCompactTokens(value) {
    const n = Math.max(0, finiteNum(value) || 0);
    if (n >= 1e9) return (n / 1e9).toFixed(2).replace(/\\.?0+$/, '') + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e8 ? 1 : 2).replace(/\\.?0+$/, '') + 'M';
    if (n >= 1e4) return (n / 1e3).toFixed(1).replace(/\\.0$/, '') + 'K';
    if (n >= 1e3) return (n / 1e3).toFixed(2).replace(/\\.?0+$/, '') + 'K';
    return Math.round(n).toLocaleString();
  }

  function formatUsd(value) {
    const n = Math.max(0, finiteNum(value) || 0);
    if (n >= 1000) return '$' + n.toLocaleString(undefined, { maximumFractionDigits: 2 });
    if (n >= 100) return '$' + n.toFixed(1);
    return '$' + n.toFixed(2);
  }

  function formatMoney(value, currency) {
    const n = finiteNum(value);
    if (n === null) return '';
    const code = String(currency || 'USD').trim().toUpperCase();
    if (code === 'CREDITS') return n.toFixed(2);
    const sym = CURRENCY_SYMBOLS[code];
    return sym ? sym + n.toFixed(2) : code + ' ' + n.toFixed(2);
  }

  function formatPercent(value) {
    const n = finiteNum(value);
    if (n === null) return '—';
    const rounded = Math.round(n * 10) / 10;
    return (Math.abs(rounded - Math.round(rounded)) < 0.05 ? Math.round(rounded) : rounded) + '%';
  }

  function formatCountdown(isoOrMs, nowMs) {
    const targetMs = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs || ''));
    if (!Number.isFinite(targetMs)) return '';
    const diffMs = targetMs - nowMs;
    if (diffMs <= 0) return 'now';
    if (diffMs < 60000) return 'in < 1m';
    const totalMins = Math.round(diffMs / 60000);
    const days = Math.floor(totalMins / 1440);
    const hours = Math.floor((totalMins % 1440) / 60);
    const mins = totalMins % 60;
    if (days > 0) return 'in ' + days + 'd' + (hours > 0 ? ' ' + hours + 'h' : '');
    if (hours > 0) return 'in ' + hours + 'h' + (mins > 0 ? ' ' + mins + 'm' : '');
    return 'in ' + mins + 'm';
  }

  function formatLocalTime(iso, nowMs) {
    const targetMs = Date.parse(String(iso || ''));
    if (!Number.isFinite(targetMs)) return '';
    const target = new Date(targetMs);
    const now = new Date(nowMs);
    const sameDay = target.getFullYear() === now.getFullYear()
      && target.getMonth() === now.getMonth()
      && target.getDate() === now.getDate();
    try {
      if (sameDay) {
        return target.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      }
      return target.toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit'
      });
    } catch (_err) {
      return target.toISOString().slice(0, 16).replace('T', ' ');
    }
  }

  function formatRelativeAge(isoOrAgeMs, nowMs, isDurationMs) {
    let ageMs;
    if (isDurationMs) {
      ageMs = finiteNum(isoOrAgeMs);
    } else {
      const ts = Date.parse(String(isoOrAgeMs || ''));
      ageMs = Number.isFinite(ts) ? (nowMs - ts) : null;
    }
    if (ageMs === null || !Number.isFinite(ageMs)) return 'Unknown';
    if (ageMs < 45000) return 'Just now';
    const mins = Math.floor(ageMs / 60000);
    if (mins < 60) return mins + 'm ago';
    const hours = Math.floor(mins / 60);
    if (hours < 24) {
      const remM = mins % 60;
      return hours + 'h' + (remM > 0 && hours < 6 ? ' ' + remM + 'm' : '') + ' ago';
    }
    const days = Math.floor(hours / 24);
    return days + 'd ago';
  }

  function providerTitle(providerId) {
    const key = String(providerId || '').trim().toLowerCase();
    if (PROVIDER_LABELS[key]) return PROVIDER_LABELS[key];
    return key ? key.charAt(0).toUpperCase() + key.slice(1) : 'Provider';
  }

  function providerIconUrl(providerId) {
    const key = String(providerId || '').trim().toLowerCase();
    const slug = PROVIDER_ICON_SLUGS[key] || 'quotapulse';
    return ASSET_BASE_URL + '/notification-icons/' + encodeURIComponent(slug) + '.png';
  }

  function defaultWindowLabel(kind) {
    const key = String(kind || '').trim().toLowerCase();
    if (key === 'session') return 'Session';
    if (key === 'daily') return 'Daily';
    if (key === 'weekly') return 'Weekly';
    if (key === 'billing') return 'Billing';
    return key ? key.charAt(0).toUpperCase() + key.slice(1) : 'Quota';
  }

  function usageColorClass(usedPercent) {
    if (usedPercent === null || !Number.isFinite(usedPercent)) return 'green';
    if (usedPercent >= 95) return 'red';
    if (usedPercent >= 70) return 'yellow';
    return 'green';
  }

  function resolveWindowMetrics(acct, win) {
    const isCredits = win && win.metric === 'credits';
    const isSpend = win && win.metric === 'spend';
    let usedPct = finiteNum(win && win.usedPercent);
    let remPct = finiteNum(win && win.remainingPercent);

    if (isCredits) {
      const amount = finiteNum(win.remaining) !== null
        ? finiteNum(win.remaining)
        : finiteNum(acct && acct.balance && acct.balance.amount);
      const currency = (win && win.currency) || (acct && acct.balance && acct.balance.currency) || 'USD';
      if (win.showMeter === false) {
        usedPct = null;
        remPct = null;
      } else if (usedPct !== null) {
        usedPct = clamp(usedPct, 0, 100);
        remPct = clamp(100 - usedPct, 0, 100);
      } else if (remPct !== null) {
        remPct = clamp(remPct, 0, 100);
        usedPct = clamp(100 - remPct, 0, 100);
      } else if (amount !== null) {
        const funds = Math.max(0, amount);
        const spend = Math.max(0, finiteNum(acct && acct.balance && acct.balance.monthSpend) || 0);
        remPct = funds === 0 ? 0 : clamp((funds / (funds + spend)) * 100, 0, 100);
        usedPct = clamp(100 - remPct, 0, 100);
      }
      return {
        isCredits: true,
        isSpend: false,
        usedPct,
        remPct,
        headline: amount !== null ? formatMoney(amount, currency) : formatPercent(remPct),
        currency
      };
    }

    if (isSpend) {
      const usedAmt = finiteNum(win.used);
      const limitAmt = finiteNum(win.limit);
      const currency = (win && win.currency) || 'USD';
      if (usedPct === null && usedAmt !== null && limitAmt !== null && limitAmt > 0) {
        usedPct = clamp((usedAmt / limitAmt) * 100, 0, 100);
      }
      if (usedPct !== null) {
        usedPct = clamp(usedPct, 0, 100);
        remPct = clamp(100 - usedPct, 0, 100);
      }
      const headline = usedAmt !== null
        ? (limitAmt !== null ? formatMoney(usedAmt, currency) + ' / ' + formatMoney(limitAmt, currency) : formatMoney(usedAmt, currency))
        : (remPct !== null ? formatPercent(remPct) + ' left' : '—');
      return { isCredits: false, isSpend: true, usedPct, remPct, headline, currency };
    }

    if (usedPct === null && remPct !== null) {
      remPct = clamp(remPct, 0, 100);
      usedPct = clamp(100 - remPct, 0, 100);
    } else if (usedPct !== null) {
      usedPct = clamp(usedPct, 0, 100);
      remPct = remPct !== null ? clamp(remPct, 0, 100) : clamp(100 - usedPct, 0, 100);
    } else {
      const u = finiteNum(win && win.used);
      const l = finiteNum(win && win.limit);
      if (u !== null && l !== null && l > 0) {
        usedPct = clamp((u / l) * 100, 0, 100);
        remPct = clamp(100 - usedPct, 0, 100);
      }
    }

    return {
      isCredits: false,
      isSpend: false,
      usedPct,
      remPct,
      headline: remPct !== null ? formatPercent(remPct) + ' left' : '—',
      currency: ''
    };
  }

  function scoreAccountAvailability(acct) {
    if (!acct || acct.status !== 'ok') return null;
    const windows = Array.isArray(acct.windows) ? acct.windows : [];
    const primary = windows.filter(function (w) { return w && !w.additional && w.metric !== 'spend'; });
    const candidates = primary.length > 0 ? primary : windows;
    const remainings = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const m = resolveWindowMetrics(acct, candidates[i]);
      if (m.remPct !== null) remainings.push(m.remPct);
    }
    if (remainings.length === 0) return null;
    const minRem = Math.min.apply(null, remainings);
    const avgRem = remainings.reduce(function (a, b) { return a + b; }, 0) / remainings.length;
    return { minRem, avgRem, fresh: !acct.stale };
  }

  function findBestAccountIndex(accounts) {
    if (!Array.isArray(accounts) || accounts.length < 2) return -1;
    let bestIdx = -1;
    let bestScore = null;
    for (let i = 0; i < accounts.length; i += 1) {
      const score = scoreAccountAvailability(accounts[i]);
      if (!score || score.minRem <= 0) continue;
      const betterMin = !bestScore || score.minRem > bestScore.minRem + 0.05;
      const tiedMin = bestScore && Math.abs(score.minRem - bestScore.minRem) <= 0.05;
      const betterAvg = tiedMin && score.avgRem > bestScore.avgRem + 0.05;
      const tiedAvg = tiedMin && Math.abs(score.avgRem - bestScore.avgRem) <= 0.05;
      const fresher = tiedAvg && score.fresh && !bestScore.fresh;
      if (betterMin || betterAvg || fresher) {
        bestScore = score;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function accountDisplayName(acct) {
    if (!acct) return 'Default account';
    if (acct.accountEmail) return acct.accountEmail;
    if (acct.accountName) return acct.accountName;
    if (acct.accountLabel && acct.planLabel && acct.accountLabel.toLowerCase() !== acct.planLabel.toLowerCase()) {
      return acct.accountLabel;
    }
    if (acct.workspaceKind === 'personal') return 'Personal';
    return acct.accountLabel || 'Default account';
  }

  function accountPlanLabel(acct, displayName) {
    const plan = String(acct && (acct.planLabel || acct.accountLabel) || '').trim();
    if (!plan) return '';
    if (plan.toLowerCase() === String(displayName || '').trim().toLowerCase()) return '';
    return plan;
  }

  function findNextReset(providers, nowMs) {
    let earliest = null;
    const list = Array.isArray(providers) ? providers : [];
    for (let i = 0; i < list.length; i += 1) {
      const p = list[i];
      if (!p || p.status === 'disabled' || p.status === 'notConfigured') continue;
      const windows = Array.isArray(p.windows) ? p.windows : [];
      for (let j = 0; j < windows.length; j += 1) {
        const w = windows[j];
        if (!w || !w.resetsAt) continue;
        const ts = Date.parse(String(w.resetsAt));
        if (!Number.isFinite(ts) || ts <= nowMs) continue;
        if (!earliest || ts < earliest.ts) {
          earliest = {
            ts,
            iso: String(w.resetsAt),
            provider: providerTitle(p.provider),
            windowLabel: w.label || defaultWindowLabel(w.kind)
          };
        }
      }
    }
    return earliest;
  }

  function renderKpis(stats, nowMs) {
    const today = (stats && stats.periods && stats.periods.today) || {};
    const month = (stats && stats.periods && stats.periods.month) || {};
    const devices = Array.isArray(stats && stats.devices) ? stats.devices : [];
    const totalDevices = devices.length || finiteNum(stats && stats.deviceCount) || finiteNum(state.health && state.health.deviceCount) || 0;
    const onlineDevices = devices.length > 0
      ? devices.filter(function (d) { return !d.stale; }).length
      : totalDevices;
    const staleDevices = Math.max(0, totalDevices - onlineDevices);

    el.kpiTodayValue.textContent = formatCompactTokens(today.totalTokens);
    el.kpiTodaySub.textContent = formatUsd(today.costUsd) + ' est. cost';

    el.kpiMonthValue.textContent = formatCompactTokens(month.totalTokens);
    el.kpiMonthSub.textContent = formatUsd(month.costUsd) + ' est. cost';

    el.kpiDevicesValue.textContent = totalDevices > 0 && staleDevices > 0
      ? onlineDevices + ' / ' + totalDevices
      : String(totalDevices);
    if (totalDevices === 0) {
      el.kpiDevicesSub.textContent = 'No devices synced';
    } else if (staleDevices === 0) {
      el.kpiDevicesSub.textContent = onlineDevices === 1 ? '1 online' : 'All ' + onlineDevices + ' online';
    } else {
      el.kpiDevicesSub.textContent = onlineDevices + ' online · ' + staleDevices + ' stale';
    }

    const nextReset = findNextReset(stats && stats.limits && stats.limits.providers, nowMs);
    if (nextReset) {
      el.kpiResetValue.textContent = formatCountdown(nextReset.ts, nowMs);
      el.kpiResetSub.textContent = nextReset.provider + ' · ' + nextReset.windowLabel + ' · ' + formatLocalTime(nextReset.iso, nowMs);
    } else {
      el.kpiResetValue.textContent = '—';
      el.kpiResetSub.textContent = 'No upcoming resets';
    }
  }

  function buildProviderIcon(providerId, label) {
    const wrap = node('div', 'provider-icon-wrap');
    const img = document.createElement('img');
    img.className = 'provider-icon';
    img.alt = '';
    img.width = 22;
    img.height = 22;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = providerIconUrl(providerId);

    const initials = String(label || providerId || 'QP')
      .replace(/[^a-zA-Z0-9 ]/g, ' ')
      .trim()
      .split(/\\s+/)
      .slice(0, 2)
      .map(function (part) { return part.charAt(0).toUpperCase(); })
      .join('') || 'QP';

    img.addEventListener('error', function () {
      wrap.replaceChildren(node('span', 'provider-monogram', initials));
    });

    wrap.appendChild(img);
    return wrap;
  }

  function renderQuotas(stats, nowMs) {
    const rawProviders = Array.isArray(stats && stats.limits && stats.limits.providers)
      ? stats.limits.providers
      : [];
    const active = rawProviders.filter(function (p) {
      return p && p.provider && p.status !== 'disabled' && p.status !== 'notConfigured';
    });

    const groups = [];
    const byProvider = new Map();
    for (let i = 0; i < active.length; i += 1) {
      const entry = active[i];
      const key = String(entry.provider).trim().toLowerCase();
      if (!byProvider.has(key)) {
        const group = { provider: key, accounts: [] };
        byProvider.set(key, group);
        groups.push(group);
      }
      byProvider.get(key).accounts.push(entry);
    }

    el.quotasCount.textContent = groups.length > 0
      ? groups.length + (groups.length === 1 ? ' provider' : ' providers')
      : '';

    if (groups.length === 0) {
      const empty = node('div', 'card empty-state', 'No active AI quota windows reported yet.');
      el.quotasGrid.replaceChildren(empty);
      return;
    }

    const fragment = document.createDocumentFragment();
    for (let g = 0; g < groups.length; g += 1) {
      const group = groups[g];
      const label = providerTitle(group.provider);
      const isWide = group.accounts.length >= 2;
      const card = node('article', 'provider-card' + (isWide ? ' provider-card--wide' : ''));

      const head = node('div', 'provider-head');
      const ident = node('div', 'provider-ident');
      ident.appendChild(buildProviderIcon(group.provider, label));
      ident.appendChild(node('div', 'provider-name', label));
      head.appendChild(ident);
      if (group.accounts.length > 1) {
        head.appendChild(node('span', 'pill tnum', group.accounts.length + ' accounts'));
      }
      card.appendChild(head);

      const bestIdx = findBestAccountIndex(group.accounts);
      const stack = node('div', 'accounts-stack');

      for (let a = 0; a < group.accounts.length; a += 1) {
        const acct = group.accounts[a];
        const isBest = a === bestIdx;
        const box = node('div', 'account-box' + (isBest ? ' is-best' : ''));

        const acctHead = node('div', 'account-head');
        const displayName = accountDisplayName(acct);
        const plan = accountPlanLabel(acct, displayName);
        acctHead.appendChild(node('div', 'account-label', displayName));

        const badges = node('div', 'account-badges');
        if (isBest) badges.appendChild(node('span', 'pill best', tr('bestAvailable')));
        if (plan) badges.appendChild(node('span', 'pill accent', plan));
        if (acct.stale) badges.appendChild(node('span', 'pill warn', 'Stale'));
        if (acct.status && acct.status !== 'ok') {
          const stText = STATUS_LABELS[acct.status] || acct.status;
          const stCls = acct.status === 'rateLimited' || acct.status === 'sourceRateLimited' ? 'pill warn' : 'pill danger';
          badges.appendChild(node('span', stCls, stText));
        }
        if (badges.childNodes.length > 0) acctHead.appendChild(badges);
        box.appendChild(acctHead);

        const windows = Array.isArray(acct.windows) ? acct.windows : [];
        if (windows.length === 0) {
          box.appendChild(node('div', 'list-sub', acct.status === 'ok' ? 'No quota windows reported' : 'Waiting for fresh quota data'));
        } else {
          for (let wIdx = 0; wIdx < windows.length; wIdx += 1) {
            const win = windows[wIdx];
            if (!win) continue;
            const metrics = resolveWindowMetrics(acct, win);
            const row = node('div', 'window-row');
            const winLabel = win.label || defaultWindowLabel(win.kind);
            const colorCls = usageColorClass(metrics.usedPct);

            const top = node('div', 'window-top');
            top.appendChild(node('span', 'window-name', winLabel));
            const statEl = node('span', 'window-stat tnum ' + colorCls, metrics.headline);
            top.appendChild(statEl);
            row.appendChild(top);

            if (metrics.usedPct !== null) {
              const track = node('div', 'bar-track');
              track.setAttribute('role', 'progressbar');
              track.setAttribute('aria-label', label + ' ' + winLabel + ' usage');
              track.setAttribute('aria-valuemin', '0');
              track.setAttribute('aria-valuemax', '100');
              track.setAttribute('aria-valuenow', String(Math.round(metrics.usedPct)));
              const fill = node('div', 'bar-fill ' + colorCls);
              fill.style.width = clamp(metrics.usedPct, 0, 100) + '%';
              track.appendChild(fill);
              row.appendChild(track);
            }

            const foot = node('div', 'window-foot tnum');
            if (win.resetsAt) {
              const verb = win.boundaryKind === 'expiry'
                ? 'Expires'
                : (win.boundaryKind === 'mixed' ? 'Resets / expires' : 'Resets');
              const cd = formatCountdown(win.resetsAt, nowMs);
              const local = formatLocalTime(win.resetsAt, nowMs);
              const resetText = verb + ' ' + cd + (local ? ' · ' + local : '');
              foot.appendChild(node('span', '', resetText));
            } else if (win.detail) {
              foot.appendChild(node('span', '', win.detail));
            } else {
              foot.appendChild(node('span', '', ''));
            }

            if (metrics.usedPct !== null) {
              const rightNote = metrics.isCredits && metrics.remPct !== null
                ? formatPercent(metrics.remPct) + ' left'
                : formatPercent(metrics.usedPct) + ' used';
              foot.appendChild(node('span', '', rightNote));
            }
            if (foot.textContent) row.appendChild(foot);
            box.appendChild(row);
          }
        }
        stack.appendChild(box);
      }

      card.appendChild(stack);
      fragment.appendChild(card);
    }

    el.quotasGrid.replaceChildren(fragment);
  }

  function renderDevices(stats, nowMs) {
    const devices = Array.isArray(stats && stats.devices) ? stats.devices : [];
    el.devicesCount.textContent = devices.length > 0 ? String(devices.length) : '';

    if (devices.length === 0) {
      el.devicesList.replaceChildren(node('div', 'empty-state', 'No devices have synced yet.'));
      return;
    }

    const fragment = document.createDocumentFragment();
    for (let i = 0; i < devices.length; i += 1) {
      const dev = devices[i];
      if (!dev) continue;
      const row = node('div', 'list-row');

      const main = node('div', 'list-main');
      const titleRow = node('div', 'list-title', dev.deviceId || dev.hostname || 'Device');
      const osParts = [dev.osName, dev.osVersion].filter(Boolean).join(' ');
      const subParts = [];
      if (osParts) subParts.push(osParts);
      else if (dev.platform) subParts.push(dev.platform);
      const todayTok = finiteNum(dev.periods && dev.periods.today && dev.periods.today.totalTokens);
      if (todayTok !== null && todayTok > 0) subParts.push(formatCompactTokens(todayTok) + ' today');
      main.appendChild(titleRow);
      main.appendChild(node('div', 'list-sub tnum', subParts.join(' · ') || 'Connected agent'));

      const right = node('div', 'list-right');
      right.appendChild(node('span', dev.stale ? 'pill warn' : 'pill ok', dev.stale ? 'Stale' : 'Online'));
      const seenAge = dev.receivedAt || dev.updatedAt
        ? formatRelativeAge(dev.receivedAt || dev.updatedAt, nowMs, false)
        : formatRelativeAge(dev.ageMs, nowMs, true);
      right.appendChild(node('span', 'list-sub tnum', seenAge));

      row.appendChild(main);
      row.appendChild(right);
      fragment.appendChild(row);
    }
    el.devicesList.replaceChildren(fragment);
  }

  function sortedEntries(tokenMap, costMap, limit) {
    const tokens = tokenMap && typeof tokenMap === 'object' ? tokenMap : {};
    const costs = costMap && typeof costMap === 'object' ? costMap : {};
    return Object.keys(tokens)
      .map(function (key) {
        return {
          name: key,
          tokens: finiteNum(tokens[key]) || 0,
          costUsd: finiteNum(costs[key]) || 0
        };
      })
      .filter(function (entry) { return entry.tokens > 0 || entry.costUsd > 0; })
      .sort(function (a, b) { return b.tokens - a.tokens || b.costUsd - a.costUsd; })
      .slice(0, limit);
  }

  function renderUsageRows(title, items) {
    const frag = document.createDocumentFragment();
    frag.appendChild(node('div', 'sub-heading', title));
    const maxTokens = items.reduce(function (m, it) { return Math.max(m, it.tokens); }, 0) || 1;
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      const row = node('div', 'usage-row');
      const top = node('div', 'usage-row-top');
      top.appendChild(node('span', 'usage-name', it.name));
      const valText = formatCompactTokens(it.tokens) + (it.costUsd > 0 ? ' · ' + formatUsd(it.costUsd) : '');
      top.appendChild(node('span', 'usage-vals tnum', valText));
      row.appendChild(top);

      const track = node('div', 'mini-bar-track');
      const fill = node('div', 'mini-bar-fill');
      fill.style.width = clamp((it.tokens / maxTokens) * 100, 3, 100) + '%';
      track.appendChild(fill);
      row.appendChild(track);
      frag.appendChild(row);
    }
    return frag;
  }

  function renderTopUsage(stats) {
    const today = (stats && stats.periods && stats.periods.today) || {};
    const topClients = sortedEntries(today.clients, today.clientCosts, 4).map(function (entry) {
      return { name: providerTitle(entry.name), tokens: entry.tokens, costUsd: entry.costUsd };
    });
    const topModels = sortedEntries(today.models, today.modelCosts, 5);

    if (topClients.length === 0 && topModels.length === 0) {
      el.usageBreakdown.replaceChildren(node('div', 'empty-state', 'No tool or model usage recorded today yet.'));
      return;
    }

    const fragment = document.createDocumentFragment();
    if (topClients.length > 0) fragment.appendChild(renderUsageRows(tr('topToolsToday'), topClients));
    if (topModels.length > 0) fragment.appendChild(renderUsageRows(tr('topModelsToday'), topModels));
    el.usageBreakdown.replaceChildren(fragment);
  }

  function renderRotation(stats, nowMs) {
    if (!el.rotationBody || !RotationPlanner) return;
    if (el.rotation8Btn) el.rotation8Btn.classList.toggle('active', state.rotationHours === 8);
    if (el.rotation12Btn) el.rotation12Btn.classList.toggle('active', state.rotationHours === 12);
    if (el.rotation24Btn) el.rotation24Btn.classList.toggle('active', state.rotationHours === 24);
    const tz = state.notifDoc && state.notifDoc.config && state.notifDoc.config.timeZone
      ? String(state.notifDoc.config.timeZone)
      : '';
    const plan = RotationPlanner.buildRotationPlan(stats && stats.limits, {
      nowMs,
      horizonHours: state.rotationHours,
      intensity: 'balanced',
      timeZone: tz
    });
    if (el.rotationStatus) {
      el.rotationStatus.className = 'rot-status-pill tnum';
      if (!plan || plan.accountCount === 0 || plan.segments.length === 0) {
        el.rotationStatus.textContent = '';
      } else if (plan.zeroDowntime) {
        el.rotationStatus.classList.add('ok');
        el.rotationStatus.textContent = tr('rotationZero') + ' · 100%';
      } else {
        el.rotationStatus.classList.add('warn');
        el.rotationStatus.textContent = String(Math.round(plan.coveragePercent)) + tr('rotationCovered');
      }
    }
    if (!plan || plan.accountCount === 0 || plan.segments.length === 0) {
      el.rotationBody.replaceChildren(node('div', 'empty-state', tr('rotationEmpty')));
      return;
    }

    const frag = document.createDocumentFragment();
    const bar = node('div', 'rot-bar');
    for (let i = 0; i < plan.segments.length; i += 1) {
      const seg = plan.segments[i];
      const isGap = seg.kind === 'gap';
      const segEl = node('div', isGap ? 'rot-seg gap' : 'rot-seg', seg.widthPercent >= 14 ? (isGap ? tr('rotationGap') : seg.shortLabel) : '');
      segEl.style.flexBasis = seg.widthPercent + '%';
      segEl.style.flexGrow = String(Math.max(1, seg.durationMinutes));
      if (!isGap) segEl.style.background = seg.color;
      segEl.title = seg.timeRange + ' · ' + (isGap ? tr('rotationGap') : (seg.displayLabel + (seg.accountDisplay && seg.accountDisplay !== 'Default' ? ' (' + seg.accountDisplay + ')' : '')));
      bar.appendChild(segEl);
    }
    frag.appendChild(bar);

    const axis = node('div', 'rot-axis tnum');
    for (let t = 0; t <= 4; t += 1) {
      const ts = plan.startMs + ((plan.endMs - plan.startMs) * (t / 4));
      axis.appendChild(node('span', '', RotationPlanner.formatClockTime(ts, tz)));
    }
    frag.appendChild(axis);

    const flow = node('div', 'rot-flow tnum');
    for (let i = 0; i < Math.min(plan.segments.length, 6); i += 1) {
      const seg = plan.segments[i];
      const isGap = seg.kind === 'gap';
      if (i > 0) flow.appendChild(node('span', 'rot-arrow', '→'));
      const chip = node('span', 'rot-chip' + (i === 0 && !isGap ? ' now' : '') + (isGap ? ' gap' : ''));
      const dot = node('span', 'rot-dot');
      dot.style.background = isGap ? 'var(--text-muted)' : seg.color;
      chip.appendChild(dot);
      chip.appendChild(node('span', 'rot-time', seg.timeRange));
      chip.appendChild(node('span', 'rot-name', isGap ? tr('rotationGap') : seg.shortLabel));
      flow.appendChild(chip);
    }
    frag.appendChild(flow);

    const summary = node('div', 'rot-summary tnum');
    const leftText = plan.nowAccount
      ? tr('rotationNow') + ': ' + plan.nowAccount.displayLabel + (plan.nowAccount.accountDisplay && plan.nowAccount.accountDisplay !== 'Default' ? ' (' + plan.nowAccount.accountDisplay + ')' : '')
      : tr('rotationGap');
    const rightText = plan.nextSwitch
      ? tr('rotationNext') + ': ' + plan.nextSwitch.toShortLabel + ' · ' + plan.nextSwitch.atClock
      : '';
    summary.appendChild(node('span', '', leftText));
    if (rightText) summary.appendChild(node('span', '', rightText));
    frag.appendChild(summary);

    el.rotationBody.replaceChildren(frag);
  }

  function formatHourAmPm(hour24) {
    const normalized = ((Number(hour24) % 24) + 24) % 24;
    const totalMinutes = Math.round(normalized * 60);
    const h24 = Math.floor(totalMinutes / 60) % 24;
    const mins = totalMinutes % 60;
    const suffix = h24 >= 12 ? 'PM' : 'AM';
    const h12 = (h24 % 12) || 12;
    return h12 + ':' + String(mins).padStart(2, '0') + ' ' + suffix;
  }

  function parseWorkdayPreset(preset) {
    const parts = String(preset || '10-24').split('-');
    const start = finiteNum(parts[0]);
    const end = finiteNum(parts[1]);
    const s = start !== null ? clamp(start, 0, 24) : 10;
    let e = end !== null ? clamp(end, 0, 24) : 24;
    if (e === s) e = ((s + 12) % 24) || 24;
    const duration = e > s ? (e - s) : ((24 - s) + e);
    return { startHour: s, endHour: e, durationHours: clamp(duration, 2, 24) };
  }

  function renderClockOptimizer(stats, nowMs) {
    if (!el.clockBody || !RotationPlanner) return;
    if (el.clockWorkdaySelect && el.clockWorkdaySelect.value !== state.clockWorkday) {
      el.clockWorkdaySelect.value = state.clockWorkday;
    }
    const tz = state.notifDoc && state.notifDoc.config && state.notifDoc.config.timeZone
      ? String(state.notifDoc.config.timeZone)
      : '';
    const accounts = typeof RotationPlanner.extractAccounts === 'function'
      ? RotationPlanner.extractAccounts(stats && stats.limits, nowMs)
      : [];
    if (!accounts || accounts.length === 0) {
      if (el.clockBadge) {
        el.clockBadge.className = 'rot-status-pill tnum';
        el.clockBadge.textContent = '';
      }
      el.clockBody.replaceChildren(node('div', 'empty-state', tr('clockEmpty')));
      return;
    }

    const workday = parseWorkdayPreset(state.clockWorkday);
    const windowHours = 5;
    const prePrimeHours = 2;
    const n = accounts.length;
    const naiveTotalCycles = Math.max(1, Math.ceil(workday.durationHours / windowHours)) * n;
    let optimalTotalCycles = 0;
    const rows = [];

    for (let i = 0; i < n; i += 1) {
      const acct = accounts[i];
      const acctWinHours = Math.max(1, Math.round(((acct.cycleMs || (windowHours * 3600000)) / 3600000)));
      const offsetFromStart = i === 0
        ? -Math.min(prePrimeHours, Math.max(1, acctWinHours - 2))
        : Math.round(((i * acctWinHours) / n) * 2) / 2;
      const primeHour = (((workday.startHour + offsetFromStart) % 24) + 24) % 24;
      let cycles = 0;
      let cursor = offsetFromStart;
      while (cursor < workday.durationHours) {
        const winEnd = cursor + acctWinHours;
        const activeStart = Math.max(0, cursor);
        const activeEnd = Math.min(workday.durationHours, winEnd);
        if (activeEnd - activeStart >= 0.5) cycles += 1;
        cursor = winEnd;
      }
      optimalTotalCycles += cycles;

      const primeLabel = formatHourAmPm(primeHour);
      const firstResetLabel = formatHourAmPm(primeHour + acctWinHours);
      const hasActiveClock = acct.nextResetMs !== null && acct.nextResetMs > nowMs;
      let actionText;
      if (hasActiveClock) {
        actionText = tr('clockRunning') + RotationPlanner.formatClockTime(acct.nextResetMs, tz) + ' (' + Math.round(acct.initialRemainingPct) + '% left)';
      } else if (i === 0) {
        actionText = tr('clockReadyPrime') + primeLabel + tr('clockReadyPrimeEnd');
      } else {
        actionText = tr('clockHoldFresh') + primeLabel + ' (+' + offsetFromStart + 'h)';
      }

      rows.push({
        shortLabel: acct.shortLabel,
        accountDisplay: acct.accountDisplay,
        color: acct.color,
        primeLabel: primeLabel,
        firstResetLabel: firstResetLabel,
        actionText: actionText
      });
    }

    const staggerBonus = n >= 2 ? 0.15 : 0;
    const rawGain = naiveTotalCycles > 0 ? (optimalTotalCycles / naiveTotalCycles) : 1;
    const multiplier = Math.round(Math.max(1, rawGain + staggerBonus) * 100) / 100;
    const extraCycles = Math.max(0, optimalTotalCycles - naiveTotalCycles);
    const cadenceHours = Math.round((windowHours / Math.max(1, n)) * 10) / 10;

    if (el.clockBadge) {
      el.clockBadge.className = 'rot-status-pill ok tnum';
      el.clockBadge.textContent = multiplier.toFixed(2) + '× · ' + optimalTotalCycles + ' ' + tr('clockCycles');
    }

    const frag = document.createDocumentFragment();
    const summaryText = extraCycles > 0
      ? tr('clockStaggerPrefix') + cadenceHours + 'h · +' + extraCycles + tr('clockExtraSuffix')
      : tr('clockStaggerPrefix') + cadenceHours + 'h · ' + tr('clockHoldZeroGap');
    frag.appendChild(node('div', 'clock-summary tnum', summaryText));

    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      const rowEl = node('div', 'clock-row');
      const top = node('div', 'clock-row-top');
      const acctWrap = node('span', 'clock-acct');
      const dot = node('span', 'rot-dot');
      dot.style.background = r.color;
      acctWrap.appendChild(dot);
      acctWrap.appendChild(node('span', '', r.shortLabel));
      if (r.accountDisplay && r.accountDisplay !== 'Default') {
        acctWrap.appendChild(node('span', 'clock-acct-sub', r.accountDisplay));
      }
      top.appendChild(acctWrap);
      top.appendChild(node('span', 'clock-times tnum', tr('clockPrime') + ' ' + r.primeLabel + ' → ' + r.firstResetLabel));
      rowEl.appendChild(top);
      rowEl.appendChild(node('div', 'clock-action tnum', r.actionText));
      frag.appendChild(rowEl);
    }
    el.clockBody.replaceChildren(frag);
  }

  function escapeXml(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function truncateStr(value, maxLen) {
    const s = String(value || '').trim();
    if (s.length <= maxLen) return s;
    return s.slice(0, Math.max(1, maxLen - 1)) + '…';
  }

  function extractWrappedMetrics(stats, history) {
    const month = (stats && stats.periods && stats.periods.month) || {};
    const today = (stats && stats.periods && stats.periods.today) || {};
    const allTime = (stats && stats.periods && stats.periods.allTime) || {};
    const primary = (finiteNum(month.totalTokens) || 0) > 0
      ? month
      : ((finiteNum(allTime.totalTokens) || 0) > 0 ? allTime : today);

    const totalTokens = finiteNum(primary.totalTokens) || 0;
    const costUsd = finiteNum(primary.costUsd) || 0;
    const todayTokens = finiteNum(today.totalTokens) || 0;
    const todayCost = finiteNum(today.costUsd) || 0;
    const cacheRead = finiteNum(primary.cacheRead) || finiteNum(primary.cachedTokens) || finiteNum(primary.cacheReadTokens) || 0;
    const explicitInput = finiteNum(primary.input) || finiteNum(primary.inputTokens) || 0;
    const outputTokens = finiteNum(primary.output) || finiteNum(primary.outputTokens) || 0;
    const inputTotal = explicitInput > 0
      ? (explicitInput + cacheRead)
      : Math.max(cacheRead, Math.max(0, totalTokens - outputTokens));
    const cacheHitPct = inputTotal > 0 ? Math.min(99, Math.round((cacheRead / inputTotal) * 100)) : 0;
    const cacheSavedUsd = cacheRead > 0 ? Math.round((cacheRead / 1000000) * 2.2 * 100) / 100 : 0;

    let topModel = 'Multi-Model';
    if (Array.isArray(primary.byModel) && primary.byModel.length > 0) {
      const sortedM = primary.byModel.slice().sort(function (a, b) {
        return (finiteNum(b && b.totalTokens) || 0) - (finiteNum(a && a.totalTokens) || 0);
      });
      if (sortedM[0] && (sortedM[0].model || sortedM[0].name)) {
        topModel = truncateStr(sortedM[0].model || sortedM[0].name, 22);
      }
    } else {
      const mEntries = sortedEntries(primary.models || today.models, primary.modelCosts || today.modelCosts, 1);
      if (mEntries.length > 0) topModel = truncateStr(mEntries[0].name, 22);
    }

    let topTool = 'AI Agents';
    let clientCount = 0;
    if (Array.isArray(primary.byClient) && primary.byClient.length > 0) {
      const activeC = primary.byClient.filter(function (c) { return c && (finiteNum(c.totalTokens) || 0) > 0; });
      clientCount = activeC.length;
      activeC.sort(function (a, b) { return (finiteNum(b.totalTokens) || 0) - (finiteNum(a.totalTokens) || 0); });
      if (activeC[0] && activeC[0].client) topTool = truncateStr(providerTitle(activeC[0].client), 18);
    } else {
      const cEntries = sortedEntries(primary.clients || today.clients, primary.clientCosts || today.clientCosts, 6);
      clientCount = cEntries.length;
      if (cEntries.length > 0) topTool = truncateStr(providerTitle(cEntries[0].name), 18);
    }

    const daily = Array.isArray(history && history.daily) ? history.daily : [];
    const seenDates = {};
    const activeDates = [];
    let peakDayTokens = todayTokens;
    for (let i = 0; i < daily.length; i += 1) {
      const d = daily[i];
      const dTok = finiteNum(d && (d.tokens !== undefined ? d.tokens : d.totalTokens)) || 0;
      if (dTok > peakDayTokens) peakDayTokens = dTok;
      const dStr = d && d.date ? String(d.date).slice(0, 10) : '';
      if (dTok > 0 && dStr && !seenDates[dStr]) {
        seenDates[dStr] = true;
        activeDates.push(dStr);
      }
    }
    activeDates.sort();
    let streakDays = finiteNum(history && history.summary && history.summary.currentStreak) || 0;
    if (!streakDays && activeDates.length > 0) {
      streakDays = 1;
      for (let i = activeDates.length - 1; i > 0; i -= 1) {
        const curr = Date.parse(activeDates[i] + 'T00:00:00Z');
        const prev = Date.parse(activeDates[i - 1] + 'T00:00:00Z');
        if (Number.isFinite(curr) && Number.isFinite(prev) && Math.round((curr - prev) / 86400000) === 1) {
          streakDays += 1;
        } else {
          break;
        }
      }
    }
    if (!streakDays && todayTokens > 0) streakDays = 1;

    let archetype = 'Steady Builder';
    if (cacheHitPct >= 70) archetype = 'Cache Grandmaster';
    else if (totalTokens >= 100000000) archetype = 'Token Titan';
    else if (streakDays >= 14) archetype = 'Relentless Shipper';
    else if (clientCount >= 3) archetype = 'Multi-Agent Conductor';

    return {
      totalTokens: totalTokens,
      costUsd: costUsd,
      todayTokens: todayTokens,
      todayCost: todayCost,
      cacheHitPct: cacheHitPct,
      cacheSavedUsd: cacheSavedUsd,
      topModel: topModel,
      topTool: topTool,
      peakDayTokens: peakDayTokens,
      streakDays: streakDays,
      archetype: archetype
    };
  }

  function buildWrappedSvg(m) {
    const now = new Date();
    let monthLabel = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
    try {
      monthLabel = now.toLocaleString('en-US', { month: 'long', year: 'numeric' });
    } catch (_err) {}
    return [
      '<svg xmlns="http://www.w3.org/2000/svg" width="540" height="300" viewBox="0 0 540 300" role="img" aria-label="QuotaPulse AI Coding Wrapped">',
      '<title>' + escapeXml('QuotaPulse Wrapped · ' + monthLabel) + '</title>',
      '<defs><linearGradient id="qpGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#e07a5f" stop-opacity="0.22"/><stop offset="100%" stop-color="#38bdf8" stop-opacity="0.06"/></linearGradient></defs>',
      '<rect x="0.5" y="0.5" width="539" height="299" rx="16" fill="#0c0d10" stroke="#252831"/>',
      '<rect x="1" y="1" width="538" height="92" rx="15" fill="url(#qpGrad)"/>',
      '<g font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif">',
      '<text x="28" y="34" fill="#e07a5f" font-size="11" font-weight="700" letter-spacing="1.2">QUOTAPULSE · AI CODING WRAPPED</text>',
      '<text x="28" y="64" fill="#f3f4f6" font-size="24" font-weight="800">' + escapeXml(monthLabel) + '</text>',
      '<rect x="358" y="34" width="154" height="28" rx="14" fill="#14161b" stroke="#e07a5f"/>',
      '<text x="435" y="52" fill="#e07a5f" font-size="11.5" font-weight="700" text-anchor="middle">' + escapeXml(m.archetype) + '</text>',
      '<rect x="28" y="110" width="234" height="72" rx="10" fill="#14161b" stroke="#252831"/>',
      '<text x="44" y="132" fill="#9ca3af" font-size="10.5" font-weight="600">TOTAL TOKENS SHIPPED</text>',
      '<text x="44" y="164" fill="#f3f4f6" font-size="26" font-weight="800">' + escapeXml(formatCompactTokens(m.totalTokens)) + '</text>',
      '<rect x="278" y="110" width="234" height="72" rx="10" fill="#14161b" stroke="#252831"/>',
      '<text x="294" y="132" fill="#9ca3af" font-size="10.5" font-weight="600">API VALUE · CACHE SAVED</text>',
      '<text x="294" y="164" fill="#34d399" font-size="24" font-weight="800">' + escapeXml(formatUsd(m.costUsd)) + '</text>',
      '<text x="498" y="162" fill="#9ca3af" font-size="11.5" text-anchor="end">' + escapeXml('+' + formatUsd(m.cacheSavedUsd) + ' saved') + '</text>',
      '<rect x="28" y="196" width="234" height="66" rx="10" fill="#14161b" stroke="#252831"/>',
      '<text x="44" y="217" fill="#9ca3af" font-size="10.5" font-weight="600">TOP MODEL &amp; TOOL</text>',
      '<text x="44" y="244" fill="#f3f4f6" font-size="15" font-weight="700">' + escapeXml(m.topModel) + '</text>',
      '<text x="248" y="244" fill="#9ca3af" font-size="11" text-anchor="end">' + escapeXml(m.topTool) + '</text>',
      '<rect x="278" y="196" width="234" height="66" rx="10" fill="#14161b" stroke="#252831"/>',
      '<text x="294" y="217" fill="#9ca3af" font-size="10.5" font-weight="600">STREAK · PEAK DAY</text>',
      '<text x="294" y="244" fill="#e07a5f" font-size="16" font-weight="700">' + escapeXml(m.streakDays + ' days') + '</text>',
      '<text x="498" y="244" fill="#9ca3af" font-size="11.5" text-anchor="end">' + escapeXml('Peak ' + formatCompactTokens(m.peakDayTokens)) + '</text>',
      '<text x="28" y="285" fill="#9ca3af" font-size="10.5">Privacy-first · Zero prompts or credentials · github.com/Sushmoy-Nandi/QuotaPulse</text>',
      '</g>',
      '</svg>'
    ].join('');
  }

  function setWrappedStatus(message, isError) {
    if (!el.wrappedStatus) return;
    el.wrappedStatus.textContent = message || '';
    el.wrappedStatus.className = 'remote-status' + (isError ? ' error' : '') + (message ? '' : ' hidden');
  }

  function renderWrappedCard(stats, history) {
    if (!el.wrappedBody) return;
    const m = extractWrappedMetrics(stats, history);
    if (el.wrappedArchetype) {
      el.wrappedArchetype.className = 'rot-status-pill ok';
      el.wrappedArchetype.textContent = m.totalTokens > 0 ? m.archetype : '';
    }
    if (m.totalTokens <= 0 && m.todayTokens <= 0) {
      el.wrappedBody.replaceChildren(node('div', 'empty-state', tr('wrappedNoData')));
      return;
    }

    const grid = node('div', 'wrapped-grid');
    function makeTile(label, val, valClass, sub) {
      const tile = node('div', 'wrapped-tile');
      tile.appendChild(node('div', 'wrapped-label', label));
      tile.appendChild(node('div', 'wrapped-val tnum' + (valClass ? ' ' + valClass : ''), val));
      tile.appendChild(node('div', 'wrapped-sub tnum', sub));
      return tile;
    }

    grid.appendChild(makeTile(
      tr('wrappedTokens'),
      formatCompactTokens(m.totalTokens),
      '',
      tr('kpiToday') + ': ' + formatCompactTokens(m.todayTokens)
    ));
    const valueSub = m.cacheHitPct > 0
      ? m.cacheHitPct + tr('wrappedCacheHit') + ' · +' + formatUsd(m.cacheSavedUsd) + tr('wrappedSaved')
      : tr('kpiToday') + ': ' + formatUsd(m.todayCost);
    grid.appendChild(makeTile(
      tr('wrappedValue'),
      formatUsd(m.costUsd),
      'green',
      valueSub
    ));
    grid.appendChild(makeTile(
      tr('wrappedTopModel'),
      m.topModel,
      'sm',
      m.topTool
    ));
    grid.appendChild(makeTile(
      tr('wrappedStreak'),
      m.streakDays + ' ' + tr('wrappedDays'),
      'accent',
      tr('wrappedPeak') + formatCompactTokens(m.peakDayTokens)
    ));

    el.wrappedBody.replaceChildren(grid);
  }

  function downloadWrappedSvg() {
    if (!state.stats) return;
    const m = extractWrappedMetrics(state.stats, state.history);
    const svg = buildWrappedSvg(m);
    const now = new Date();
    const filename = 'quotapulse-wrapped-' + now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '.svg';
    try {
      const BlobCtor = typeof window.Blob === 'function' ? window.Blob : (typeof Blob === 'function' ? Blob : null);
      const UrlApi = window.URL || (typeof URL !== 'undefined' ? URL : null);
      if (BlobCtor && UrlApi && typeof UrlApi.createObjectURL === 'function') {
        const blob = new BlobCtor([svg], { type: 'image/svg+xml;charset=utf-8' });
        const url = UrlApi.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        if (document.body && typeof document.body.appendChild === 'function') {
          document.body.appendChild(link);
        }
        if (typeof link.click === 'function') link.click();
        if (link.parentNode && typeof link.parentNode.removeChild === 'function') {
          link.parentNode.removeChild(link);
        }
        if (typeof UrlApi.revokeObjectURL === 'function') {
          UrlApi.revokeObjectURL(url);
        }
        setWrappedStatus(tr('wrappedDownloaded'), false);
        return;
      }
    } catch (_err) {}
    setWrappedStatus(filename, false);
  }

  function copyReadmeMarkdown() {
    const origin = window.location && window.location.origin && window.location.origin !== 'null'
      ? String(window.location.origin).replace(/\\/+$/, '')
      : 'https://your-hub.workers.dev';
    const md = '![QuotaPulse](' + origin + '/card.svg?theme=dark)';
    const nav = window.navigator;
    if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
      void nav.clipboard.writeText(md).then(function () {
        setWrappedStatus(tr('wrappedCopied'), false);
      }).catch(function () {
        setWrappedStatus(tr('wrappedCopyFallback') + md, false);
      });
      return;
    }
    setWrappedStatus(tr('wrappedCopyFallback') + md, false);
  }

  function renderTimeline(stats, nowMs) {
    if (!el.timelineList) return;
    const providers = Array.isArray(stats && stats.limits && stats.limits.providers)
      ? stats.limits.providers
      : [];
    const horizonMs = 24 * 3600 * 1000;
    const entries = [];
    for (let i = 0; i < providers.length; i += 1) {
      const p = providers[i];
      if (!p || p.status !== 'ok') continue;
      const windows = Array.isArray(p.windows) ? p.windows : [];
      for (let j = 0; j < windows.length; j += 1) {
        const w = windows[j];
        if (!w || !w.resetsAt || w.boundaryKind === 'expiry' || w.metric === 'credits') continue;
        const ts = Date.parse(String(w.resetsAt));
        if (!Number.isFinite(ts) || ts <= nowMs || ts > nowMs + horizonMs) continue;
        const metrics = resolveWindowMetrics(p, w);
        entries.push({
          ts,
          iso: String(w.resetsAt),
          providerLabel: providerTitle(p.provider),
          acct: accountDisplayName(p),
          winLabel: w.label || defaultWindowLabel(w.kind),
          usedPct: metrics.usedPct,
          remPct: metrics.remPct
        });
      }
    }
    entries.sort(function (a, b) { return a.ts - b.ts; });
    if (el.timelineCount) el.timelineCount.textContent = entries.length > 0 ? String(entries.length) : '';
    if (entries.length === 0) {
      el.timelineList.replaceChildren(node('div', 'empty-state', tr('noTimeline')));
      return;
    }
    const frag = document.createDocumentFragment();
    for (let i = 0; i < Math.min(entries.length, 10); i += 1) {
      const item = entries[i];
      const row = node('div', 'timeline-row');
      const top = node('div', 'timeline-top');
      top.appendChild(node('span', 'timeline-name', item.providerLabel + ' (' + item.acct + ') — ' + item.winLabel));
      top.appendChild(node('span', 'timeline-eta tnum', formatCountdown(item.ts, nowMs)));
      row.appendChild(top);

      const track = node('div', 'timeline-track');
      const offsetPct = clamp(((item.ts - nowMs) / horizonMs) * 100, 3, 97);
      const marker = node('div', 'timeline-marker ' + usageColorClass(item.usedPct));
      marker.style.left = offsetPct.toFixed(1) + '%';
      track.appendChild(marker);
      row.appendChild(track);

      const sub = node('div', 'timeline-sub tnum');
      sub.appendChild(node('span', '', formatLocalTime(item.iso, nowMs)));
      sub.appendChild(node('span', '', item.remPct !== null ? formatPercent(item.remPct) + ' left' : ''));
      row.appendChild(sub);
      frag.appendChild(row);
    }
    el.timelineList.replaceChildren(frag);
  }

  function renderWeeklyChart(history) {
    if (!el.weeklyChart) return;
    if (el.chartCostBtn) el.chartCostBtn.classList.toggle('active', state.chartMetric === 'cost');
    if (el.chartTokensBtn) el.chartTokensBtn.classList.toggle('active', state.chartMetric === 'tokens');
    const daily = Array.isArray(history && history.daily) ? history.daily : [];
    const last7 = daily.slice(-7);
    if (last7.length === 0) {
      el.weeklyChart.replaceChildren(node('div', 'empty-state', tr('noHistory')));
      if (el.weeklySummary) el.weeklySummary.textContent = '';
      return;
    }
    const isCost = state.chartMetric === 'cost';
    const values = last7.map(function (d) {
      return isCost ? (finiteNum(d && d.cost) || 0) : (finiteNum(d && d.tokens) || 0);
    });
    const maxVal = Math.max.apply(null, values.concat([0.0001]));
    let highlightIdx = last7.length - 1;
    if ((values[highlightIdx] || 0) <= 0) {
      let bestVal = 0;
      for (let b = 0; b < values.length; b += 1) {
        if (values[b] > bestVal) {
          bestVal = values[b];
          highlightIdx = b;
        }
      }
    }
    let sumTok = 0;
    let sumCost = 0;
    const frag = document.createDocumentFragment();
    for (let i = 0; i < last7.length; i += 1) {
      const d = last7[i] || {};
      const tok = finiteNum(d.tokens) || 0;
      const cost = finiteNum(d.cost) || 0;
      sumTok += tok;
      sumCost += cost;
      const val = isCost ? cost : tok;
      const pct = maxVal > 0 ? clamp((val / maxVal) * 100, val > 0 ? 6 : 2, 100) : 2;
      const col = node('div', 'week-col');
      col.appendChild(node('div', 'week-val tnum', isCost ? formatUsd(cost) : formatCompactTokens(tok)));
      const slot = node('div', 'week-bar-slot');
      const fill = node('div', 'week-bar-fill' + (i === highlightIdx && val > 0 ? ' is-accent' : ''));
      fill.style.height = pct.toFixed(1) + '%';
      slot.appendChild(fill);
      col.appendChild(slot);
      const rawDate = String(d.date || '');
      const dayLabel = rawDate.length >= 10 ? rawDate.slice(5, 10) : rawDate;
      col.appendChild(node('div', 'week-day tnum', dayLabel));
      frag.appendChild(col);
    }
    el.weeklyChart.replaceChildren(frag);
    if (el.weeklySummary) {
      el.weeklySummary.textContent = tr('weekTotal') + ': ' + formatCompactTokens(sumTok) + ' · ' + formatUsd(sumCost);
    }
  }

  function setRemoteStatus(message, isError) {
    if (!el.remoteStatus) return;
    el.remoteStatus.textContent = message || '';
    el.remoteStatus.className = 'remote-status' + (isError ? ' error' : '') + (message ? '' : ' hidden');
  }

  function renderRemoteControls(stats, nowMs) {
    if (!el.remoteQuietBtn || !el.remoteDigestBtn || !el.remoteMuteChips) return;
    if (el.remoteAlarmMeta) {
      const nextIso = state.notifDoc && state.notifDoc.nextScheduledAlertAt
        ? String(state.notifDoc.nextScheduledAlertAt)
        : '';
      const nextMs = nextIso ? Date.parse(nextIso) : NaN;
      const tz = state.notifDoc && state.notifDoc.config && state.notifDoc.config.timeZone
        ? String(state.notifDoc.config.timeZone)
        : '';
      if (Number.isFinite(nextMs)) {
        el.remoteAlarmMeta.textContent = tr('offlineAlarmPrefix') + RotationPlanner.formatClockTime(nextMs, tz);
      } else if (state.notifDoc) {
        el.remoteAlarmMeta.textContent = tr('offlineAlarmNone');
      } else {
        el.remoteAlarmMeta.textContent = '';
      }
    }
    const qh = state.notifDoc && state.notifDoc.config && state.notifDoc.config.quietHours;
    const qhEnabled = Boolean(qh && qh.enabled);
    const qhWindow = qh && qh.start && qh.end ? ' (' + qh.start + '–' + qh.end + ')' : '';
    el.remoteQuietBtn.textContent = (qhEnabled ? tr('quietHoursOn') : tr('quietHoursOff')) + (qhEnabled ? qhWindow : '');
    el.remoteQuietBtn.classList.toggle('active', qhEnabled);
    el.remoteQuietBtn.disabled = state.remoteBusy || !state.notifDoc;
    el.remoteDigestBtn.textContent = state.remoteBusy ? tr('sendingSummary') : tr('sendSummary');
    el.remoteDigestBtn.disabled = state.remoteBusy;

    const providerSet = new Set();
    const rawProviders = Array.isArray(stats && stats.limits && stats.limits.providers)
      ? stats.limits.providers
      : [];
    for (let i = 0; i < rawProviders.length; i += 1) {
      const p = rawProviders[i];
      if (p && p.provider && p.status !== 'disabled' && p.status !== 'notConfigured') {
        providerSet.add(String(p.provider).trim().toLowerCase());
      }
    }
    const activeMutes = {};
    const mutesObj = state.mutes && typeof state.mutes === 'object' ? state.mutes : {};
    const muteKeys = Object.keys(mutesObj);
    for (let i = 0; i < muteKeys.length; i += 1) {
      const k = muteKeys[i];
      const untilMs = finiteNum(mutesObj[k]);
      if (untilMs !== null && untilMs > nowMs) {
        activeMutes[k] = untilMs;
        providerSet.add(k);
      }
    }

    const frag = document.createDocumentFragment();
    const sortedProviders = Array.from(providerSet).sort();
    for (let i = 0; i < sortedProviders.length; i += 1) {
      const pid = sortedProviders[i];
      const isMuted = Boolean(activeMutes[pid]);
      const chip = node('button', 'action-chip' + (isMuted ? ' muted' : ''));
      chip.type = 'button';
      chip.disabled = state.remoteBusy;
      if (isMuted) chip.appendChild(node('span', 'chip-dot'));
      chip.appendChild(node('span', '', isMuted
        ? providerTitle(pid) + ' · ' + tr('unmute')
        : providerTitle(pid) + ' · ' + tr('mute2h')));
      chip.addEventListener('click', function () {
        void toggleProviderMute(pid, !isMuted);
      });
      frag.appendChild(chip);
    }
    if (Object.keys(activeMutes).length > 1) {
      const clearBtn = node('button', 'action-chip', tr('unmuteAll'));
      clearBtn.type = 'button';
      clearBtn.disabled = state.remoteBusy;
      clearBtn.addEventListener('click', function () {
        void toggleProviderMute('all', false);
      });
      frag.appendChild(clearBtn);
    }
    el.remoteMuteChips.replaceChildren(frag);
  }

  function revokeLocalSessionToSignin() {
    stopAutoRefresh();
    state.secret = '';
    clearDashboardDom();
    setDashboardBanner('');
    setSigninError('');
    el.secretInput.value = '';
    updateSignoutVisibility();
    showView('signin');
  }

  function ensureActiveSession() {
    if (!state.secretRequired) return true;
    const stored = readSavedSecret();
    if (!stored) {
      if (state.secret) revokeLocalSessionToSignin();
      return false;
    }
    if (stored !== state.secret) {
      state.secret = stored;
    }
    return true;
  }

  async function toggleProviderMute(providerId, shouldMute) {
    if (!ensureActiveSession()) return;
    if (state.remoteBusy) return;
    state.remoteBusy = true;
    renderRemoteControls(state.stats || {}, Date.now());
    try {
      const headers = authHeaders();
      headers['Content-Type'] = 'application/json';
      const res = await window.fetch('/api/notifications/mutes', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          provider: providerId,
          action: shouldMute ? 'mute' : 'unmute',
          durationMinutes: 120
        })
      });
      if (res.status === 401) { handleUnauthorized(); return; }
      const body = await res.json().catch(function () { return {}; });
      if (!res.ok || !body.ok) {
        setRemoteStatus(body.message || 'Failed to update mute', true);
      } else {
        state.mutes = body.mutes || {};
        setRemoteStatus(shouldMute ? tr('mutedDone') : tr('unmutedDone'), false);
      }
    } catch (err) {
      setRemoteStatus(err && err.message ? err.message : 'Network error', true);
    } finally {
      state.remoteBusy = false;
      renderRemoteControls(state.stats || {}, Date.now());
    }
  }

  async function toggleQuietHoursRemote() {
    if (!ensureActiveSession()) return;
    if (state.remoteBusy || !state.notifDoc || !state.notifDoc.config) return;
    state.remoteBusy = true;
    renderRemoteControls(state.stats || {}, Date.now());
    try {
      const cfg = Object.assign({}, state.notifDoc.config);
      const qh = Object.assign({ enabled: false, start: '01:00', end: '07:00', mode: 'silent' }, cfg.quietHours || {});
      qh.enabled = !qh.enabled;
      cfg.quietHours = qh;
      const headers = authHeaders();
      headers['Content-Type'] = 'application/json';
      const res = await window.fetch('/api/notifications', {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          config: cfg,
          baseUpdatedAt: state.notifDoc.updatedAt || ''
        })
      });
      if (res.status === 401) { handleUnauthorized(); return; }
      const body = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        setRemoteStatus(body.message || 'Could not update Quiet Hours', true);
      } else {
        state.notifDoc = { updatedAt: body.updatedAt || '', config: body.config || cfg };
        setRemoteStatus(tr('quietUpdated'), false);
      }
    } catch (err) {
      setRemoteStatus(err && err.message ? err.message : 'Network error', true);
    } finally {
      state.remoteBusy = false;
      renderRemoteControls(state.stats || {}, Date.now());
    }
  }

  async function sendDigestNowRemote() {
    if (!ensureActiveSession()) return;
    if (state.remoteBusy) return;
    state.remoteBusy = true;
    renderRemoteControls(state.stats || {}, Date.now());
    try {
      const headers = authHeaders();
      headers['Content-Type'] = 'application/json';
      const res = await window.fetch('/api/notifications/digest', {
        method: 'POST',
        headers,
        body: JSON.stringify({})
      });
      if (res.status === 401) { handleUnauthorized(); return; }
      const body = await res.json().catch(function () { return {}; });
      if (!res.ok || body.ok === false) {
        setRemoteStatus((body && body.error) || tr('summaryFailed'), true);
      } else {
        setRemoteStatus(tr('summarySent'), false);
      }
    } catch (err) {
      setRemoteStatus(err && err.message ? err.message : tr('summaryFailed'), true);
    } finally {
      state.remoteBusy = false;
      renderRemoteControls(state.stats || {}, Date.now());
    }
  }

  function resolveAlertColorClass(item) {
    const color = String((item && (item.colorKey || item.statusColor)) || '').trim().toLowerCase();
    if (color === 'red') return 'red';
    if (color === 'yellow' || color === 'orange') return 'yellow';
    if (color === 'green') return 'green';

    const sev = String((item && item.severity) || '').trim().toLowerCase();
    if (sev === 'exhausted' || sev === 'critical' || sev === 'error') return 'red';
    if (sev === 'warning' || sev === 'warn') return 'yellow';
    if (sev === 'reset' || sev === 'ok') return 'green';

    const ev = String((item && (item.event || item.type)) || '').trim().toLowerCase();
    if (ev === 'threshold') {
      const th = finiteNum(item && item.thresholdPercent);
      const used = finiteNum(item && item.currentUsedPercent);
      return (th !== null && th >= 100) || (used !== null && used >= 100) ? 'red' : 'yellow';
    }
    if (ev === 'pre_reset' || ev === 'burn_rate') return 'yellow';
    return 'green';
  }

  function extractAlertChannels(item) {
    if (!item || typeof item !== 'object') return [];
    const raw = item.channels || item.deliveredChannels || item.deliveries;
    const out = [];
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i += 1) {
        const entry = raw[i];
        if (typeof entry === 'string' && entry.trim()) {
          out.push({ name: entry.trim().toLowerCase(), ok: true });
        } else if (entry && typeof entry === 'object') {
          const chName = String(entry.channel || entry.name || '').trim().toLowerCase();
          if (chName) out.push({ name: chName, ok: entry.ok !== false });
        }
      }
    } else if (raw && typeof raw === 'object') {
      const keys = Object.keys(raw);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        const v = raw[k];
        if (v === true) out.push({ name: k.toLowerCase(), ok: true });
        else if (v && typeof v === 'object') out.push({ name: k.toLowerCase(), ok: v.ok !== false });
      }
    }
    return out;
  }

  function renderAlerts(alerts, nowMs) {
    const list = Array.isArray(alerts) ? alerts : [];
    el.alertsCount.textContent = list.length > 0 ? String(list.length) : '';

    if (state.alertsUnsupported) {
      el.alertsList.replaceChildren(node('div', 'empty-state', 'Alert history is not enabled on this Hub version.'));
      return;
    }

    if (list.length === 0) {
      el.alertsList.replaceChildren(node('div', 'empty-state', 'No recent alerts yet. Quota resets, warnings, and burn-rate alerts will appear here.'));
      return;
    }

    const fragment = document.createDocumentFragment();
    const visible = list.slice(0, 20);
    for (let i = 0; i < visible.length; i += 1) {
      const item = visible[i];
      if (!item || typeof item !== 'object') continue;
      const row = node('div', 'alert-item');
      const dotCls = resolveAlertColorClass(item);
      row.appendChild(node('span', 'alert-dot ' + dotCls));

      const content = node('div', 'alert-content');
      const top = node('div', 'alert-top');

      const fallbackTitle = [
        item.providerLabel || (item.provider ? providerTitle(item.provider) : ''),
        item.windowLabel || defaultWindowLabel(item.windowKind),
        item.event || 'alert'
      ].filter(Boolean).join(' · ');
      const titleText = String(item.title || item.headline || item.subject || fallbackTitle || 'Quota alert');
      top.appendChild(node('div', 'alert-title', titleText));

      const ts = item.occurredAt || item.timestamp || item.sentAt || item.createdAt || item.at;
      const timeEl = node('span', 'alert-time tnum', ts ? formatRelativeAge(ts, nowMs, false) : '');
      if (ts) timeEl.title = formatLocalTime(ts, nowMs);
      top.appendChild(timeEl);
      content.appendChild(top);

      const summary = String(item.summary || item.message || item.body || item.lead || item.detail || '').trim();
      if (summary) content.appendChild(node('div', 'alert-summary', summary));

      const channels = extractAlertChannels(item);
      if (channels.length > 0) {
        const chWrap = node('div', 'alert-channels');
        for (let c = 0; c < channels.length; c += 1) {
          const ch = channels[c];
          const chLabel = CHANNEL_LABELS[ch.name] || ch.name;
          chWrap.appendChild(node('span', ch.ok ? 'pill' : 'pill danger', chLabel));
        }
        content.appendChild(chWrap);
      }

      row.appendChild(content);
      fragment.appendChild(row);
    }

    el.alertsList.replaceChildren(fragment);
  }

  function renderDashboard() {
    const nowMs = Date.now();
    const stats = state.stats || {};
    const devices = Array.isArray(stats.devices) ? stats.devices : [];
    const allStale = devices.length > 0 && devices.every(function (d) { return Boolean(d && d.stale); });
    const limitsStale = Boolean(stats.limits && stats.limits.stale);

    applyStaticLabels();

    if (allStale || limitsStale) {
      setStatus('stale', tr('stale'));
    } else {
      setStatus('live', tr('live'));
    }

    renderKpis(stats, nowMs);
    renderQuotas(stats, nowMs);
    renderRotation(stats, nowMs);
    renderClockOptimizer(stats, nowMs);
    renderWrappedCard(stats, state.history);
    renderTimeline(stats, nowMs);
    renderWeeklyChart(state.history);
    renderRemoteControls(stats, nowMs);
    renderDevices(stats, nowMs);
    renderTopUsage(stats);
    renderAlerts(state.alerts, nowMs);

    const updated = state.lastSuccessAt ? formatLocalTime(new Date(state.lastSuccessAt).toISOString(), nowMs) : '';
    el.footerMeta.textContent = tr('footerPrefix') + (updated ? tr('updatedPrefix') + updated : '');
  }

  function clearDashboardDom() {
    state.stats = null;
    state.history = null;
    state.notifDoc = null;
    state.mutes = {};
    state.alerts = [];
    state.lastSuccessAt = 0;
    el.quotasGrid.replaceChildren();
    if (el.rotationBody) el.rotationBody.replaceChildren();
    if (el.clockBody) el.clockBody.replaceChildren();
    if (el.wrappedBody) el.wrappedBody.replaceChildren();
    if (el.timelineList) el.timelineList.replaceChildren();
    if (el.weeklyChart) el.weeklyChart.replaceChildren();
    if (el.remoteMuteChips) el.remoteMuteChips.replaceChildren();
    el.devicesList.replaceChildren();
    el.usageBreakdown.replaceChildren();
    el.alertsList.replaceChildren();
  }

  function authHeaders() {
    const headers = { Accept: 'application/json' };
    if (state.secretRequired) {
      const stored = readSavedSecret();
      if (!stored) {
        state.secret = '';
        return headers;
      }
      state.secret = stored;
    }
    if (state.secret) {
      headers.Authorization = 'Bearer ' + state.secret;
    }
    return headers;
  }

  function parseAlertHistory(payload) {
    if (Array.isArray(payload)) return payload;
    if (!payload || typeof payload !== 'object') return [];
    if (Array.isArray(payload.items)) return payload.items;
    if (Array.isArray(payload.history)) return payload.history;
    if (Array.isArray(payload.events)) return payload.events;
    if (Array.isArray(payload.entries)) return payload.entries;
    if (Array.isArray(payload.alerts)) return payload.alerts;
    if (Array.isArray(payload.notifications)) return payload.notifications;
    return [];
  }

  function stopAutoRefresh() {
    if (state.refreshTimer) {
      window.clearInterval(state.refreshTimer);
      state.refreshTimer = null;
    }
  }

  function startAutoRefresh() {
    stopAutoRefresh();
    state.refreshTimer = window.setInterval(function () {
      if (document.visibilityState === 'visible' && !el.viewDashboard.classList.contains('hidden')) {
        void refreshData({ silent: true });
      }
    }, REFRESH_INTERVAL_MS);
  }

  function handleUnauthorized(message) {
    state.secretRequired = true;
    stopAutoRefresh();
    clearSavedSecret();
    clearDashboardDom();
    updateSignoutVisibility();
    setDashboardBanner('');
    setSigninError(message || 'Invalid Hub Shared Secret. Please check your secret and try again.');
    el.secretInput.value = '';
    showView('signin');
    el.secretInput.focus();
  }

  async function refreshData(options) {
    const opts = options || {};
    if (!opts.fromSignin && !ensureActiveSession()) return false;
    if (state.isRefreshing) return false;
    state.isRefreshing = true;
    el.refreshBtn.disabled = true;
    el.refreshIcon.classList.add('spinning');

    try {
      const headers = authHeaders();
      const responses = await Promise.all([
        window.fetch('/api/stats', { method: 'GET', headers, cache: 'no-store' }),
        window.fetch('/api/notifications/history', { method: 'GET', headers, cache: 'no-store' }).catch(function () { return null; }),
        window.fetch('/api/history', { method: 'GET', headers, cache: 'no-store' }).catch(function () { return null; }),
        window.fetch('/api/notifications', { method: 'GET', headers, cache: 'no-store' }).catch(function () { return null; }),
        window.fetch('/api/notifications/mutes', { method: 'GET', headers, cache: 'no-store' }).catch(function () { return null; })
      ]);

      const statsRes = responses[0];
      const historyRes = responses[1];
      const usageHistoryRes = responses[2];
      const notifConfigRes = responses[3];
      const mutesRes = responses[4];

      if (statsRes.status === 401 || (historyRes && historyRes.status === 401)) {
        handleUnauthorized('Authentication failed (401). Please enter a valid Hub Shared Secret.');
        return false;
      }

      if (statsRes.status === 503) {
        const errBody = await statsRes.json().catch(function () { return {}; });
        setStatus('offline', 'Unavailable');
        setDashboardBanner(errBody.message || 'Hub is not configured with a shared secret (HTTP 503).', false);
        showView('dashboard');
        return false;
      }

      if (!statsRes.ok) {
        throw new Error('Hub returned HTTP ' + statsRes.status);
      }

      const statsJson = await statsRes.json();
      state.stats = statsJson;
      state.lastSuccessAt = Date.now();

      if (historyRes && historyRes.ok) {
        state.alertsUnsupported = false;
        const historyJson = await historyRes.json().catch(function () { return []; });
        state.alerts = parseAlertHistory(historyJson);
      } else if (historyRes && historyRes.status === 404) {
        state.alertsUnsupported = true;
        state.alerts = [];
      }

      if (usageHistoryRes && usageHistoryRes.ok) {
        state.history = await usageHistoryRes.json().catch(function () { return null; });
      }
      if (notifConfigRes && notifConfigRes.ok) {
        state.notifDoc = await notifConfigRes.json().catch(function () { return null; });
      }
      if (mutesRes && mutesRes.ok) {
        const mutesJson = await mutesRes.json().catch(function () { return {}; });
        state.mutes = (mutesJson && mutesJson.mutes) || {};
      }

      setDashboardBanner('');
      updateSignoutVisibility();
      renderDashboard();
      showView('dashboard');
      startAutoRefresh();
      return true;
    } catch (error) {
      if (!opts.fromSignin && state.stats) {
        setStatus('offline', 'Offline');
        setDashboardBanner('Could not refresh from Hub (' + (error && error.message ? error.message : 'network error') + '). Showing last synced snapshot.', true);
      } else if (opts.fromSignin) {
        setSigninError('Could not connect to Hub (' + (error && error.message ? error.message : 'network error') + ').');
      } else {
        setStatus('offline', 'Offline');
        setDashboardBanner('Could not reach Hub (' + (error && error.message ? error.message : 'network error') + '). Tap Refresh to retry.', false);
        showView('dashboard');
      }
      return false;
    } finally {
      state.isRefreshing = false;
      el.refreshBtn.disabled = false;
      el.refreshIcon.classList.remove('spinning');
    }
  }

  async function boot() {
    showView('boot');
    el.bootText.textContent = 'Checking Hub status…';
    try {
      const res = await window.fetch('/api/health', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store'
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const health = await res.json();
      state.health = health;
      state.secretRequired = health && health.secretRequired !== false;
    } catch (error) {
      state.secretRequired = true;
      setSigninError('Unable to reach /api/health (' + (error && error.message ? error.message : 'network error') + ').');
      showView('signin');
      return;
    }

    const saved = readSavedSecret();
    state.secret = saved;
    updateSignoutVisibility();

    if (state.secretRequired && !saved) {
      setSigninError('');
      showView('signin');
      return;
    }

    await refreshData({ silent: false });
  }

  el.signinForm.addEventListener('submit', function (event) {
    event.preventDefault();
    const entered = String(el.secretInput.value || '').trim();
    if (!entered) {
      setSigninError('Please enter your Hub Shared Secret.');
      el.secretInput.focus();
      return;
    }
    setSigninError('');
    el.signinSubmit.disabled = true;
    writeSavedSecret(entered);
    void refreshData({ fromSignin: true }).finally(function () {
      el.signinSubmit.disabled = false;
    });
  });

  el.toggleSecretBtn.addEventListener('click', function () {
    const isPassword = el.secretInput.type === 'password';
    el.secretInput.type = isPassword ? 'text' : 'password';
    el.toggleSecretBtn.setAttribute('aria-label', isPassword ? 'Hide secret' : 'Show secret');
    el.toggleSecretBtn.setAttribute('aria-pressed', isPassword ? 'true' : 'false');
  });

  if (el.langToggleBtn) {
    el.langToggleBtn.addEventListener('click', function () {
      state.lang = state.lang === 'bn' ? 'en' : 'bn';
      saveLang(state.lang);
      applyStaticLabels();
      if (state.stats) renderDashboard();
    });
  }

  if (el.rotation8Btn) {
    el.rotation8Btn.addEventListener('click', function () {
      state.rotationHours = 8;
      if (state.stats) renderRotation(state.stats, Date.now());
    });
  }

  if (el.rotation12Btn) {
    el.rotation12Btn.addEventListener('click', function () {
      state.rotationHours = 12;
      if (state.stats) renderRotation(state.stats, Date.now());
    });
  }

  if (el.rotation24Btn) {
    el.rotation24Btn.addEventListener('click', function () {
      state.rotationHours = 24;
      if (state.stats) renderRotation(state.stats, Date.now());
    });
  }

  if (el.clockWorkdaySelect) {
    el.clockWorkdaySelect.addEventListener('change', function () {
      state.clockWorkday = String(el.clockWorkdaySelect.value || '10-24');
      if (state.stats) renderClockOptimizer(state.stats, Date.now());
    });
  }

  if (el.wrappedDownloadBtn) {
    el.wrappedDownloadBtn.addEventListener('click', function () {
      downloadWrappedSvg();
    });
  }

  if (el.wrappedCopyBtn) {
    el.wrappedCopyBtn.addEventListener('click', function () {
      copyReadmeMarkdown();
    });
  }

  if (el.chartCostBtn) {
    el.chartCostBtn.addEventListener('click', function () {
      state.chartMetric = 'cost';
      renderWeeklyChart(state.history);
    });
  }

  if (el.chartTokensBtn) {
    el.chartTokensBtn.addEventListener('click', function () {
      state.chartMetric = 'tokens';
      renderWeeklyChart(state.history);
    });
  }

  if (el.remoteQuietBtn) {
    el.remoteQuietBtn.addEventListener('click', function () {
      void toggleQuietHoursRemote();
    });
  }

  if (el.remoteDigestBtn) {
    el.remoteDigestBtn.addEventListener('click', function () {
      void sendDigestNowRemote();
    });
  }

  el.refreshBtn.addEventListener('click', function () {
    void refreshData({ silent: false });
  });

  el.signoutBtn.addEventListener('click', function () {
    stopAutoRefresh();
    clearSavedSecret();
    clearDashboardDom();
    setDashboardBanner('');
    setSigninError('');
    el.secretInput.value = '';
    updateSignoutVisibility();
    showView('signin');
    el.secretInput.focus();
  });

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && !el.viewDashboard.classList.contains('hidden')) {
      if (!ensureActiveSession()) return;
      if (!state.lastSuccessAt || Date.now() - state.lastSuccessAt >= RESUME_REFRESH_MIN_GAP_MS) {
        void refreshData({ silent: true });
      }
    }
  });

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('storage', function (event) {
      if (!event || event.key === null || event.key === SECRET_STORAGE_KEY) {
        const nextSecret = readSavedSecret();
        if (!nextSecret) {
          if (state.secretRequired) revokeLocalSessionToSignin();
        } else if (nextSecret !== state.secret) {
          state.secret = nextSecret;
          updateSignoutVisibility();
          void refreshData({ silent: true });
        }
      }
    });
  }

  applyStaticLabels();
  void boot();
})();`;

const BRAND_MARK_SVG = '<svg class="brand-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
  + '<path d="M18.6 6.8A8.5 8.5 0 1 0 18.6 17.2" stroke="#ededed" stroke-width="2.2" stroke-linecap="round"/>'
  + '<path d="M6.2 12h2.6l2-5.2 2.4 10 1.9-4.8h5.3" stroke="#e07a5f" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'
  + '</svg>';

const REFRESH_ICON_SVG = '<svg id="refresh-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>'
  + '</svg>';

const SIGNOUT_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>'
  + '</svg>';

const EYE_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>'
  + '</svg>';

function renderMobileDashboardHtml({
  title = DEFAULT_TITLE,
  assetBaseUrl = DEFAULT_ASSET_BASE_URL
} = {}) {
  const safeTitle = escapeHtml(normalizeLabel(title, DEFAULT_TITLE));
  const safeAssetBase = normalizeSafeUrl(assetBaseUrl, DEFAULT_ASSET_BASE_URL, { stripTrailingSlash: true });
  const escapedAssetBase = escapeHtml(safeAssetBase);
  const appleTouchIconUrl = escapeHtml(`${safeAssetBase}/notification-icons/quotapulse.png`);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content="#0e0f12">
  <meta name="color-scheme" content="dark">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <meta name="apple-mobile-web-app-title" content="${safeTitle}">
  <meta name="quotapulse-asset-base" content="${escapedAssetBase}">
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="icon" type="image/svg+xml" href="${FAVICON_DATA_URI}">
  <link rel="apple-touch-icon" href="${appleTouchIconUrl}">
  <title>${safeTitle}</title>
  <style>${DASHBOARD_CSS}</style>
</head>
<body>
  <section id="view-boot" class="center-stage" aria-live="polite">
    <div class="boot-box">
      <div class="boot-logo">${BRAND_MARK_SVG}</div>
      <div id="boot-text" class="boot-label">Connecting to Hub…</div>
    </div>
  </section>

  <section id="view-signin" class="center-stage hidden" aria-label="Hub Sign In">
    <div class="signin-card">
      <div class="signin-head">
        <div class="signin-emblem">${BRAND_MARK_SVG}</div>
        <h1 class="signin-title">${safeTitle}</h1>
        <p id="signin-subtitle" class="signin-subtitle">Enter your Hub Shared Secret to monitor live AI quotas, connected devices, and recent alerts.</p>
      </div>
      <div id="signin-error" class="alert-banner hidden" role="alert"></div>
      <form id="signin-form" novalidate>
        <label id="secret-label" class="field-label" for="secret-input">Hub Shared Secret</label>
        <div class="secret-input-wrap">
          <input id="secret-input" class="secret-input" type="password" autocomplete="current-password" spellcheck="false" autocapitalize="off" placeholder="Enter shared secret" required>
          <button id="toggle-secret-btn" class="secret-toggle" type="button" aria-label="Show secret" aria-pressed="false">${EYE_ICON_SVG}</button>
        </div>
        <button id="signin-submit" class="primary-btn" type="submit">Save &amp; Connect</button>
      </form>
      <p class="signin-footnote">Saved only in this browser&rsquo;s local storage and sent via the Authorization Bearer header.</p>
    </div>
  </section>

  <div id="view-dashboard" class="hidden">
    <header class="topbar">
      <div class="topbar-inner">
        <div class="brand-group">
          ${BRAND_MARK_SVG}
          <span class="brand-title">${safeTitle}</span>
          <span class="status-pill" aria-live="polite">
            <span id="status-dot" class="status-dot"></span>
            <span id="status-label">Connecting</span>
          </span>
        </div>
        <div class="topbar-actions">
          <button id="lang-toggle-btn" class="icon-btn" type="button" aria-label="Switch language">বাংলা</button>
          <button id="refresh-btn" class="icon-btn" type="button" aria-label="Refresh">
            ${REFRESH_ICON_SVG}
            <span id="refresh-btn-label" class="btn-text-sm">Refresh</span>
          </button>
          <button id="signout-btn" class="icon-btn ghost hidden" type="button" aria-label="Sign out">
            ${SIGNOUT_ICON_SVG}
            <span id="signout-btn-label">Sign out</span>
          </button>
        </div>
      </div>
    </header>

    <main class="container">
      <div id="dashboard-banner" class="alert-banner hidden" role="status"></div>

      <section class="kpi-grid" aria-label="Usage Summary">
        <div class="kpi-card">
          <div class="kpi-label"><span id="kpi-today-label">Today</span><span class="kpi-accent-dot" aria-hidden="true"></span></div>
          <div id="kpi-today-value" class="kpi-value tnum">—</div>
          <div id="kpi-today-sub" class="kpi-sub tnum">—</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span id="kpi-month-label">This Month</span></div>
          <div id="kpi-month-value" class="kpi-value tnum">—</div>
          <div id="kpi-month-sub" class="kpi-sub tnum">—</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span id="kpi-devices-label">Active Devices</span></div>
          <div id="kpi-devices-value" class="kpi-value tnum">—</div>
          <div id="kpi-devices-sub" class="kpi-sub tnum">—</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span id="kpi-reset-label">Next Reset</span></div>
          <div id="kpi-reset-value" class="kpi-value tnum">—</div>
          <div id="kpi-reset-sub" class="kpi-sub tnum">—</div>
        </div>
      </section>

      <section class="section" aria-label="Live AI Quotas">
        <div class="section-head">
          <h2 id="quotas-title" class="section-title">Live AI Quotas</h2>
          <span id="quotas-count" class="section-meta tnum"></span>
        </div>
        <div id="quotas-grid" class="quotas-grid"></div>
      </section>

      <section class="section" aria-label="Zero-Downtime Rotation Planner">
        <div class="section-head">
          <div class="section-head-lead">
            <h2 id="rotation-title" class="section-title">Zero-Downtime Shift Map</h2>
            <span id="rotation-status" class="rot-status-pill tnum"></span>
          </div>
          <div class="chart-head-actions">
            <div class="seg-mini">
              <button id="rotation-8-btn" class="seg-mini-btn" type="button">8h</button>
              <button id="rotation-12-btn" class="seg-mini-btn active" type="button">12h</button>
              <button id="rotation-24-btn" class="seg-mini-btn" type="button">24h</button>
            </div>
          </div>
        </div>
        <div id="rotation-body" class="card"></div>
      </section>

      <section class="split-grid" aria-label="Clock Optimizer and AI Wrapped">
        <div class="section">
          <div class="section-head">
            <div class="section-head-lead">
              <h2 id="clock-title" class="section-title">5-Hour Clock Optimizer</h2>
              <span id="clock-badge" class="rot-status-pill tnum"></span>
            </div>
            <select id="clock-workday-select" class="clock-select" aria-label="Workday hours">
              <option value="10-24" selected>10 AM – 12 AM</option>
              <option value="8-22">8 AM – 10 PM</option>
              <option value="10-2">10 AM – 2 AM</option>
              <option value="9-21">9 AM – 9 PM</option>
            </select>
          </div>
          <div id="clock-body" class="card"></div>
        </div>
        <div class="section">
          <div class="section-head">
            <div class="section-head-lead">
              <h2 id="wrapped-title" class="section-title">AI Coding Wrapped &amp; README</h2>
            </div>
            <span id="wrapped-archetype" class="rot-status-pill"></span>
          </div>
          <div class="card">
            <div id="wrapped-body" class="wrapped-body"></div>
            <div class="wrapped-actions">
              <button id="wrapped-download-btn" class="action-chip primary" type="button">Download Wrapped SVG</button>
              <button id="wrapped-copy-readme-btn" class="action-chip" type="button">Copy README Card</button>
            </div>
            <div id="wrapped-status" class="remote-status hidden" role="status" aria-live="polite"></div>
          </div>
        </div>
      </section>

      <section class="split-grid" aria-label="Timeline and 7-Day Usage">
        <div class="section">
          <div class="section-head">
            <h2 id="timeline-title" class="section-title">Next 24h Reset Timeline</h2>
            <span id="timeline-count" class="section-meta tnum"></span>
          </div>
          <div id="timeline-list" class="card list-stack"></div>
        </div>
        <div class="section">
          <div class="section-head">
            <h2 id="weekly-title" class="section-title">7-Day Usage &amp; Cost</h2>
            <div class="chart-head-actions">
              <div class="seg-mini">
                <button id="chart-cost-btn" class="seg-mini-btn active" type="button">Cost</button>
                <button id="chart-tokens-btn" class="seg-mini-btn" type="button">Tokens</button>
              </div>
            </div>
          </div>
          <div class="card">
            <div id="weekly-chart" class="week-chart"></div>
            <div id="weekly-summary" class="week-summary-strip tnum"></div>
          </div>
        </div>
      </section>

      <section class="section" aria-label="Remote Controls">
        <div class="section-head">
          <h2 id="remote-title" class="section-title">Remote Controls</h2>
          <span id="remote-alarm-meta" class="section-meta tnum"></span>
        </div>
        <div class="card">
          <div class="remote-bar">
            <button id="remote-quiet-btn" class="action-chip" type="button">Quiet Hours: OFF</button>
            <button id="remote-digest-btn" class="action-chip" type="button">Send Summary Now</button>
          </div>
          <div id="remote-mute-chips" class="mute-chips-wrap"></div>
          <div id="remote-status" class="remote-status hidden" role="status" aria-live="polite"></div>
        </div>
      </section>

      <section class="split-grid" aria-label="Devices and Top Models">
        <div class="section">
          <div class="section-head">
            <h2 id="devices-title" class="section-title">Connected Devices</h2>
            <span id="devices-count" class="section-meta tnum"></span>
          </div>
          <div id="devices-list" class="card list-stack"></div>
        </div>
        <div class="section">
          <div class="section-head">
            <h2 id="usage-title" class="section-title">Top Tools &amp; Models</h2>
            <span class="section-meta">Today</span>
          </div>
          <div id="usage-breakdown" class="card"></div>
        </div>
      </section>

      <section class="section" aria-label="Recent Alerts">
        <div class="section-head">
          <h2 id="alerts-title" class="section-title">Recent Alerts</h2>
          <span id="alerts-count" class="section-meta tnum"></span>
        </div>
        <div id="alerts-list" class="card list-stack"></div>
      </section>

      <footer id="footer-meta" class="footer">QuotaPulse Mobile · Auto-refreshes every 30s</footer>
    </main>
  </div>

  <script>${DASHBOARD_CLIENT_JS}</script>
</body>
</html>
`;
}

module.exports = {
  DEFAULT_ASSET_BASE_URL,
  DEFAULT_ICON_URL,
  DEFAULT_TITLE,
  renderMobileDashboardHtml,
  renderWebManifestJson
};
