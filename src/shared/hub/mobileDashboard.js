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
  --border: rgba(255, 255, 255, 0.08);
  --border-strong: rgba(255, 255, 255, 0.14);
  --text: #f1f2f5;
  --text-secondary: #a1a5b0;
  --text-muted: #767b87;
  --accent: #e07a5f;
  --accent-soft: rgba(224, 122, 95, 0.14);
  --accent-border: rgba(224, 122, 95, 0.34);
  --green: #22c55e;
  --green-soft: rgba(34, 197, 94, 0.14);
  --green-text: #4ade80;
  --yellow: #eab308;
  --yellow-soft: rgba(234, 179, 8, 0.14);
  --yellow-text: #facc15;
  --red: #ef4444;
  --red-soft: rgba(239, 68, 68, 0.14);
  --red-text: #f87171;
  --radius-sm: 8px;
  --radius-md: 12px;
  --radius-lg: 16px;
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
  -webkit-font-smoothing: antialiased;
  -webkit-text-size-adjust: 100%;
}

body {
  padding-bottom: env(safe-area-inset-bottom, 0px);
}

.hidden { display: none !important; }
.tnum { font-variant-numeric: tabular-nums; }

button, input {
  font: inherit;
  color: inherit;
}

/* Boot screen */
.center-stage {
  min-height: 100dvh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: max(20px, env(safe-area-inset-top, 20px)) 16px max(24px, env(safe-area-inset-bottom, 24px));
}

.boot-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  text-align: center;
}

.boot-logo {
  width: 44px;
  height: 44px;
  border-radius: 12px;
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
  padding: 28px 24px 24px;
  box-shadow: 0 20px 48px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.04);
}

.signin-head {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
  margin-bottom: 20px;
}

.signin-emblem {
  width: 42px;
  height: 42px;
  border-radius: 11px;
  background: var(--surface-sunken);
  border: 1px solid var(--border-strong);
  display: grid;
  place-items: center;
}

.signin-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.02em;
}

.signin-subtitle {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.alert-banner {
  border-radius: var(--radius-sm);
  padding: 10px 12px;
  font-size: 13px;
  line-height: 1.45;
  margin-bottom: 16px;
  border: 1px solid rgba(239, 68, 68, 0.35);
  background: var(--red-soft);
  color: #fecaca;
}

.alert-banner.warn {
  border-color: rgba(234, 179, 8, 0.35);
  background: var(--yellow-soft);
  color: #fef08a;
}

.field-label {
  display: block;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-secondary);
  margin-bottom: 7px;
}

.secret-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
  margin-bottom: 14px;
}

.secret-input {
  width: 100%;
  height: 46px;
  padding: 0 46px 0 14px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-strong);
  background: var(--surface-sunken);
  color: var(--text);
  font-size: 16px;
  outline: none;
  transition: border-color 150ms var(--ease), box-shadow 150ms var(--ease);
}

.secret-input::placeholder { color: var(--text-muted); }

.secret-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}

.secret-toggle {
  position: absolute;
  right: 6px;
  width: 36px;
  height: 36px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  border-radius: 6px;
  cursor: pointer;
  display: grid;
  place-items: center;
}

.secret-toggle:hover { color: var(--text); background: rgba(255, 255, 255, 0.05); }

.primary-btn {
  width: 100%;
  height: 46px;
  border: 1px solid rgba(224, 122, 95, 0.45);
  border-radius: var(--radius-sm);
  background: var(--accent);
  color: #111215;
  font-size: 14.5px;
  font-weight: 600;
  cursor: pointer;
  transition: filter 150ms var(--ease), transform 120ms var(--ease), opacity 150ms var(--ease);
}

.primary-btn:hover { filter: brightness(1.06); }
.primary-btn:active { transform: scale(0.99); }
.primary-btn:disabled { opacity: 0.6; cursor: default; }

.signin-footnote {
  margin: 14px 0 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-muted);
}

/* Sticky Topbar */
.topbar {
  position: sticky;
  top: 0;
  z-index: 30;
  background: rgba(14, 15, 18, 0.88);
  -webkit-backdrop-filter: blur(14px);
  backdrop-filter: blur(14px);
  border-bottom: 1px solid var(--border);
  padding-top: env(safe-area-inset-top, 0px);
}

.topbar-inner {
  max-width: 1040px;
  margin: 0 auto;
  min-height: 56px;
  padding: 8px max(14px, env(safe-area-inset-right, 14px)) 8px max(14px, env(safe-area-inset-left, 14px));
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.brand-group {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.brand-mark {
  width: 24px;
  height: 24px;
  flex: none;
}

.brand-title {
  font-size: 15.5px;
  font-weight: 600;
  letter-spacing: -0.015em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  background: var(--surface);
  border: 1px solid var(--border);
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-secondary);
  white-space: nowrap;
  flex: none;
}

.status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-muted);
  flex: none;
}

.status-dot.live { background: var(--green); box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.2); }
.status-dot.stale { background: var(--yellow); box-shadow: 0 0 0 3px rgba(234, 179, 8, 0.2); }
.status-dot.offline { background: var(--red); box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.2); }

.topbar-actions {
  display: flex;
  align-items: center;
  gap: 7px;
  flex: none;
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 36px;
  min-width: 36px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 140ms var(--ease), border-color 140ms var(--ease), transform 110ms var(--ease);
}

.icon-btn:hover { background: var(--surface-raised); border-color: var(--border-strong); }
.icon-btn:active { transform: scale(0.97); }
.icon-btn:disabled { opacity: 0.6; cursor: default; }

.icon-btn.ghost {
  background: transparent;
  color: var(--text-secondary);
}

.icon-btn.ghost:hover { color: var(--text); background: var(--surface); }

.btn-text-sm { display: none; }

@keyframes spin {
  to { transform: rotate(360deg); }
}

.spinning { animation: spin 0.8s linear infinite; }

/* Main container */
.container {
  max-width: 1040px;
  margin: 0 auto;
  padding: 14px max(14px, env(safe-area-inset-right, 14px)) 28px max(14px, env(safe-area-inset-left, 14px));
  display: flex;
  flex-direction: column;
  gap: 18px;
}

/* KPI Grid: 2x2 mobile, 4-col desktop */
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.kpi-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 14px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.03);
}

.kpi-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-secondary);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.kpi-accent-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  flex: none;
}

.kpi-value {
  font-size: 22px;
  font-weight: 650;
  letter-spacing: -0.025em;
  line-height: 1.15;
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

/* Sections */
.section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 2px;
}

.section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--text);
}

.section-meta {
  font-size: 12px;
  color: var(--text-muted);
}

.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 14px;
  min-width: 0;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.03);
}

/* Live AI Quotas */
.quotas-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
}

.provider-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 14px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.03);
}

.provider-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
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
  border-radius: 8px;
  background: var(--surface-sunken);
  border: 1px solid var(--border);
  display: grid;
  place-items: center;
  overflow: hidden;
  flex: none;
}

.provider-icon {
  width: 22px;
  height: 22px;
  object-fit: contain;
  display: block;
}

.provider-monogram {
  font-size: 11px;
  font-weight: 700;
  color: var(--accent);
  letter-spacing: 0.02em;
}

.provider-name {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  border: 1px solid var(--border);
  background: var(--surface-sunken);
  color: var(--text-secondary);
  white-space: nowrap;
}

.pill.accent {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: #f4b29f;
}

.pill.best {
  background: var(--green-soft);
  border-color: rgba(34, 197, 94, 0.35);
  color: var(--green-text);
  font-weight: 600;
}

.pill.warn {
  background: var(--yellow-soft);
  border-color: rgba(234, 179, 8, 0.35);
  color: var(--yellow-text);
}

.pill.danger {
  background: var(--red-soft);
  border-color: rgba(239, 68, 68, 0.35);
  color: var(--red-text);
}

.pill.ok {
  background: var(--green-soft);
  border-color: rgba(34, 197, 94, 0.3);
  color: var(--green-text);
}

.accounts-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.account-box {
  background: var(--surface-sunken);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 11px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.account-box.is-best {
  border-color: rgba(34, 197, 94, 0.32);
  background: linear-gradient(180deg, rgba(34, 197, 94, 0.06), rgba(18, 20, 26, 0.96));
}

.account-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.account-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.account-badges {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.window-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.window-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.window-name {
  font-size: 12.5px;
  color: var(--text-secondary);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.window-stat {
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  flex: none;
}

.window-stat.green { color: var(--green-text); }
.window-stat.yellow { color: var(--yellow-text); }
.window-stat.red { color: var(--red-text); }

.bar-track {
  width: 100%;
  height: 7px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  overflow: hidden;
}

.bar-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 240ms var(--ease);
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
  font-size: 11.5px;
  color: var(--text-muted);
  flex-wrap: wrap;
}

/* Split grid: Devices & Top Models */
.split-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
}

.list-stack {
  display: flex;
  flex-direction: column;
}

.list-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 0;
  border-bottom: 1px solid var(--border);
  min-width: 0;
}

.list-row:first-child { padding-top: 2px; }
.list-row:last-child { border-bottom: none; padding-bottom: 2px; }

.list-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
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
  font-size: 11.5px;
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
  gap: 2px;
  flex: none;
}

.list-metric {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
}

.sub-heading {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
  margin: 12px 0 6px;
}

.sub-heading:first-child { margin-top: 0; }

.usage-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 0;
  border-bottom: 1px solid var(--border);
}

.usage-row:last-child { border-bottom: none; padding-bottom: 2px; }

.usage-row-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}

.usage-name {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.usage-vals {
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
  gap: 11px;
  padding: 11px 0;
  border-bottom: 1px solid var(--border);
}

.alert-item:first-child { padding-top: 2px; }
.alert-item:last-child { border-bottom: none; padding-bottom: 2px; }

.alert-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  margin-top: 5px;
  flex: none;
}

.alert-dot.green { background: var(--green); box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.18); }
.alert-dot.yellow { background: var(--yellow); box-shadow: 0 0 0 3px rgba(234, 179, 8, 0.18); }
.alert-dot.red { background: var(--red); box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.18); }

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
  gap: 8px;
}

.alert-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  line-height: 1.35;
}

.alert-time {
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
  flex: none;
}

.alert-summary {
  font-size: 12.5px;
  color: var(--text-secondary);
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.alert-channels {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  margin-top: 2px;
}

.empty-state {
  padding: 18px 10px;
  text-align: center;
  font-size: 13px;
  color: var(--text-muted);
  line-height: 1.5;
}

.footer {
  text-align: center;
  font-size: 11.5px;
  color: var(--text-muted);
  padding: 6px 0 12px;
}

@media (min-width: 480px) {
  .btn-text-sm { display: inline; }
}

@media (min-width: 720px) {
  .container { padding: 20px 24px 36px; gap: 22px; }
  .topbar-inner { padding: 8px 24px; }
  .kpi-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
  .kpi-value { font-size: 24px; }
  .quotas-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .split-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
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
  const REFRESH_INTERVAL_MS = 30000;
  const RESUME_REFRESH_MIN_GAP_MS = 15000;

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
    health: null,
    stats: null,
    alerts: [],
    alertsUnsupported: false,
    isRefreshing: false,
    lastSuccessAt: 0,
    refreshTimer: null
  };

  const el = {
    viewBoot: document.getElementById('view-boot'),
    bootText: document.getElementById('boot-text'),
    viewSignin: document.getElementById('view-signin'),
    signinError: document.getElementById('signin-error'),
    signinForm: document.getElementById('signin-form'),
    secretInput: document.getElementById('secret-input'),
    toggleSecretBtn: document.getElementById('toggle-secret-btn'),
    signinSubmit: document.getElementById('signin-submit'),
    viewDashboard: document.getElementById('view-dashboard'),
    dashboardBanner: document.getElementById('dashboard-banner'),
    statusDot: document.getElementById('status-dot'),
    statusLabel: document.getElementById('status-label'),
    refreshBtn: document.getElementById('refresh-btn'),
    refreshIcon: document.getElementById('refresh-icon'),
    signoutBtn: document.getElementById('signout-btn'),
    kpiTodayValue: document.getElementById('kpi-today-value'),
    kpiTodaySub: document.getElementById('kpi-today-sub'),
    kpiMonthValue: document.getElementById('kpi-month-value'),
    kpiMonthSub: document.getElementById('kpi-month-sub'),
    kpiDevicesValue: document.getElementById('kpi-devices-value'),
    kpiDevicesSub: document.getElementById('kpi-devices-sub'),
    kpiResetValue: document.getElementById('kpi-reset-value'),
    kpiResetSub: document.getElementById('kpi-reset-sub'),
    quotasCount: document.getElementById('quotas-count'),
    quotasGrid: document.getElementById('quotas-grid'),
    devicesCount: document.getElementById('devices-count'),
    devicesList: document.getElementById('devices-list'),
    usageBreakdown: document.getElementById('usage-breakdown'),
    alertsCount: document.getElementById('alerts-count'),
    alertsList: document.getElementById('alerts-list'),
    footerMeta: document.getElementById('footer-meta')
  };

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
      const card = node('article', 'provider-card');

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
        if (isBest) badges.appendChild(node('span', 'pill best', 'Best available'));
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
    if (topClients.length > 0) fragment.appendChild(renderUsageRows('Top Tools Today', topClients));
    if (topModels.length > 0) fragment.appendChild(renderUsageRows('Top Models Today', topModels));
    el.usageBreakdown.replaceChildren(fragment);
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

    if (allStale || limitsStale) {
      setStatus('stale', 'Stale');
    } else {
      setStatus('live', 'Live');
    }

    renderKpis(stats, nowMs);
    renderQuotas(stats, nowMs);
    renderDevices(stats, nowMs);
    renderTopUsage(stats);
    renderAlerts(state.alerts, nowMs);

    const updated = state.lastSuccessAt ? formatLocalTime(new Date(state.lastSuccessAt).toISOString(), nowMs) : '';
    el.footerMeta.textContent = 'QuotaPulse Mobile · Auto-refreshes every 30s' + (updated ? ' · Updated ' + updated : '');
  }

  function clearDashboardDom() {
    state.stats = null;
    state.alerts = [];
    state.lastSuccessAt = 0;
    el.quotasGrid.replaceChildren();
    el.devicesList.replaceChildren();
    el.usageBreakdown.replaceChildren();
    el.alertsList.replaceChildren();
  }

  function authHeaders() {
    const headers = { Accept: 'application/json' };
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
    if (state.isRefreshing) return false;
    state.isRefreshing = true;
    el.refreshBtn.disabled = true;
    el.refreshIcon.classList.add('spinning');

    try {
      const headers = authHeaders();
      const responses = await Promise.all([
        window.fetch('/api/stats', { method: 'GET', headers, cache: 'no-store' }),
        window.fetch('/api/notifications/history', { method: 'GET', headers, cache: 'no-store' }).catch(function () { return null; })
      ]);

      const statsRes = responses[0];
      const historyRes = responses[1];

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
      if (!state.lastSuccessAt || Date.now() - state.lastSuccessAt >= RESUME_REFRESH_MIN_GAP_MS) {
        void refreshData({ silent: true });
      }
    }
  });

  void boot();
})();`;

const BRAND_MARK_SVG = '<svg class="brand-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
  + '<path d="M18.6 6.8A8.5 8.5 0 1 0 18.6 17.2" stroke="#ededed" stroke-width="2.2" stroke-linecap="round"/>'
  + '<path d="M6.2 12h2.6l2-5.2 2.4 10 1.9-4.8h5.3" stroke="#e07a5f" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'
  + '</svg>';

const REFRESH_ICON_SVG = '<svg id="refresh-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>'
  + '</svg>';

const SIGNOUT_ICON_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>'
  + '</svg>';

const EYE_ICON_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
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
        <p class="signin-subtitle">Enter your Hub Shared Secret to monitor live AI quotas, connected devices, and recent alerts.</p>
      </div>
      <div id="signin-error" class="alert-banner hidden" role="alert"></div>
      <form id="signin-form" novalidate>
        <label class="field-label" for="secret-input">Hub Shared Secret</label>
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
          <button id="refresh-btn" class="icon-btn" type="button" aria-label="Refresh">
            ${REFRESH_ICON_SVG}
            <span class="btn-text-sm">Refresh</span>
          </button>
          <button id="signout-btn" class="icon-btn ghost hidden" type="button" aria-label="Sign out">
            ${SIGNOUT_ICON_SVG}
            <span>Sign out</span>
          </button>
        </div>
      </div>
    </header>

    <main class="container">
      <div id="dashboard-banner" class="alert-banner hidden" role="status"></div>

      <section class="kpi-grid" aria-label="Usage Summary">
        <div class="kpi-card">
          <div class="kpi-label"><span>Today</span><span class="kpi-accent-dot" aria-hidden="true"></span></div>
          <div id="kpi-today-value" class="kpi-value tnum">—</div>
          <div id="kpi-today-sub" class="kpi-sub tnum">—</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>This Month</span></div>
          <div id="kpi-month-value" class="kpi-value tnum">—</div>
          <div id="kpi-month-sub" class="kpi-sub tnum">—</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Active Devices</span></div>
          <div id="kpi-devices-value" class="kpi-value tnum">—</div>
          <div id="kpi-devices-sub" class="kpi-sub tnum">—</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Next Reset</span></div>
          <div id="kpi-reset-value" class="kpi-value tnum">—</div>
          <div id="kpi-reset-sub" class="kpi-sub tnum">—</div>
        </div>
      </section>

      <section class="section" aria-label="Live AI Quotas">
        <div class="section-head">
          <h2 class="section-title">Live AI Quotas</h2>
          <span id="quotas-count" class="section-meta tnum"></span>
        </div>
        <div id="quotas-grid" class="quotas-grid"></div>
      </section>

      <section class="split-grid" aria-label="Devices and Top Models">
        <div class="section">
          <div class="section-head">
            <h2 class="section-title">Connected Devices</h2>
            <span id="devices-count" class="section-meta tnum"></span>
          </div>
          <div id="devices-list" class="card list-stack"></div>
        </div>
        <div class="section">
          <div class="section-head">
            <h2 class="section-title">Top Tools &amp; Models</h2>
            <span class="section-meta">Today</span>
          </div>
          <div id="usage-breakdown" class="card"></div>
        </div>
      </section>

      <section class="section" aria-label="Recent Alerts">
        <div class="section-head">
          <h2 class="section-title">Recent Alerts</h2>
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
