<div align="center">
  <img src=".github/assets/quotapulse-logo.png" alt="QuotaPulse logo" width="112" />
  <h1>QuotaPulse</h1>
  <p><strong>Live AI token, cost &amp; quota monitor with rich Telegram, Discord, Slack, Email &amp; Desktop alerts, interactive bot commands, and a 24/7 Mobile PWA.</strong></p>

  <p>
    <a href="https://github.com/Sushmoy-Nandi/QuotaPulse/releases/tag/v0.69.0"><img src="https://img.shields.io/github/v/release/Sushmoy-Nandi/QuotaPulse?style=flat-square&color=e07a5f" alt="Latest release" /></a>
    <a href="https://github.com/Sushmoy-Nandi/QuotaPulse/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Sushmoy-Nandi/QuotaPulse/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" /></a>
    <a href="https://github.com/Sushmoy-Nandi/QuotaPulse/releases"><img src="https://img.shields.io/github/downloads/Sushmoy-Nandi/QuotaPulse/total?style=flat-square&color=15803d" alt="Downloads" /></a>
    <img src="https://img.shields.io/badge/Windows-10%2B-1d6fa5?style=flat-square" alt="Windows 10+" />
    <img src="https://img.shields.io/badge/macOS-12%2B_(Apple_Silicon_%26_Intel)-171717?style=flat-square" alt="macOS 12+" />
    <img src="https://img.shields.io/badge/Linux-AppImage_(x64)-525252?style=flat-square" alt="Linux x64" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-6d48b8?style=flat-square" alt="License: MIT" /></a>
  </p>

  <p>
    <a href="https://sushmoy-nandi.github.io/QuotaPulse/">Website</a> &middot;
    <a href="https://sushmoy-nandi.github.io/QuotaPulse/presentation.html">Slides</a> &middot;
    <a href="#setup-with-your-ai-coding-agent">Setup with AI Agent</a> &middot;
    <a href="#download--install">Download</a> &middot;
    <a href="#quick-setup-guide">Quick Setup</a> &middot;
    <a href="#deploy-a-free-247-cloudflare-worker-hub-optional">24/7 Cloud Hub &amp; Bot</a> &middot;
    <a href="#key-features">Features</a> &middot;
    <a href="#run-from-source">CLI &amp; Source</a>
  </p>

  <br />

  <p>
    <a href="https://sushmoy-nandi.github.io/QuotaPulse/presentation.html">
      <img src="docs/assets/presentation-deck.gif" alt="QuotaPulse v0.69.0 12-slide presentation preview" width="880" />
    </a>
    <br />
    <sub><strong>Live 12-slide product walkthrough</strong> &mdash; click the preview to open the <a href="https://sushmoy-nandi.github.io/QuotaPulse/presentation.html">interactive presentation</a> (Shift Map, 24h Clock Optimizer, Speaker Notes &amp; PDF export) or <a href="https://sushmoy-nandi.github.io/QuotaPulse/presentation.html?autoplay=1">start in Auto-Play mode</a>.</sub>
  </p>
</div>

---

## Overview

**QuotaPulse** is a lightweight, local-first desktop instrument and multi-device usage hub built for developers who work across multiple AI coding assistants. It tracks live token burn, spend, session history, and provider rate limits across **40+ AI tools** — including **Claude Code**, **Codex**, **Antigravity (Gemini + Claude/GPT)**, **Cursor**, **GitHub Copilot**, **OpenCode**, **OpenRouter**, **DeepSeek**, **Kimi**, **Zed**, and more — and alerts you the moment a quota resets, nears exhaustion, crosses your daily/monthly budget, or burns faster than its reset window.

---

## Setup with Your AI Coding Agent

Use **Cursor**, **OpenAI Codex**, **Claude Code**, **Antigravity**, **Windsurf**, **GitHub Copilot**, or any coding agent to set up QuotaPulse automatically — no manual reading required.

**Copy and paste this prompt into your AI coding agent:**

```text
Help me set up QuotaPulse (https://github.com/Sushmoy-Nandi/QuotaPulse) on my machine.

First, ask me one quick question to pick my setup mode:
1. Desktop App only (fastest — download installer or run locally)
2. Desktop App + Alerts (Telegram, Discord, Slack, Email, or Desktop notifications)
3. Full 24/7 Cloud Setup (Desktop App + free Cloudflare Worker Hub + 24/7 alerts when PC is off + interactive Telegram bot /status /plan /clock /today /next /mute + Mobile Web Dashboard PWA + optional live GitHub README SVG cards /card.svg & /badge.svg)

Then execute my chosen mode step by step:
- Detect my OS (Windows/macOS/Linux) and check whether I want the pre-built release from https://github.com/Sushmoy-Nandi/QuotaPulse/releases/latest or to clone and run from source (requires Node.js >= 22.15.0: `git clone https://github.com/Sushmoy-Nandi/QuotaPulse.git && cd QuotaPulse && npm install && npm start`).
- If I want alerts, guide me through choosing channels (Telegram via @BotFather + Chat ID, Discord/Slack webhook URL, or Email SMTP/Resend), language (English, Bangla, Traditional/Simplified Chinese, Japanese, Korean), time zone, custom status colors, quiet hours, and daily/monthly budget caps.
- If I choose Full 24/7 Cloud Setup:
  1. In `worker/`, install dependencies and run `npx wrangler login` and `npx wrangler deploy`.
  2. Generate a strong random shared secret (32-byte hex) and store it securely via `npx wrangler secret put TOKEN_MONITOR_SECRET`.
  3. Store only the notification secrets I opt into via `npx wrangler secret put` (`TOKEN_MONITOR_TELEGRAM_BOT_TOKEN`, `TOKEN_MONITOR_EMAIL_API_KEY`, or `TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN`). Never write or commit secrets to tracked files.
  4. Verify `GET <worker-url>/health` returns HTTP 200 and show me my Mobile PWA URL (`<worker-url>/`).
  5. Give me exact values to paste into QuotaPulse → Settings → Multi-device Sync (Hub URL + Shared Secret), then guide me to enable interactive Telegram bot commands and click "Activate bot commands on Hub" in Settings → Notifications → Telegram.
- Finally, walk me through sending a test notification and testing `/status` and `/today` in Telegram (if enabled) so we verify everything end-to-end.
```

> **Security note:** Your AI agent will never need to store or commit secrets in the repo — Desktop credentials live in QuotaPulse's encrypted OS credential store, and Worker secrets live strictly in Cloudflare Wrangler Secrets.

---

## Download & Install

Pre-built installers for **Windows**, **macOS**, and **Linux** are available on **[QuotaPulse v0.69.0](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/tag/v0.69.0)** (see all builds on the [Releases page](https://github.com/Sushmoy-Nandi/QuotaPulse/releases)):

| Platform | Direct Download (`v0.69.0`) | Notes |
|---|---|---|
| **Windows Installer (x64)** | [QuotaPulse-Setup-0.69.0.exe](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/download/v0.69.0/QuotaPulse-Setup-0.69.0.exe) | NSIS Installer (supports **Start at login** & **in-app auto-updates**) |
| **Windows Portable (x64)** | [QuotaPulse-0.69.0.exe](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/download/v0.69.0/QuotaPulse-0.69.0.exe) | Zero-install single executable |
| **macOS Apple Silicon (`arm64`)** | [QuotaPulse-0.69.0-arm64.dmg](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/download/v0.69.0/QuotaPulse-0.69.0-arm64.dmg) &middot; [ZIP](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/download/v0.69.0/QuotaPulse-0.69.0-arm64.zip) | macOS 12+ (`arm64`) with in-app updates |
| **macOS Intel (`x64`)** | [QuotaPulse-0.69.0-x64.dmg](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/download/v0.69.0/QuotaPulse-0.69.0-x64.dmg) &middot; [ZIP](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/download/v0.69.0/QuotaPulse-0.69.0-x64.zip) | macOS 12+ (`x64`) with in-app updates |
| **Linux (`x64`)** | [QuotaPulse-0.69.0.AppImage](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/download/v0.69.0/QuotaPulse-0.69.0.AppImage) | `chmod +x QuotaPulse-0.69.0.AppImage` to run |

- **Direct In-App Updates:** Once installed (Windows Setup, macOS, or Linux AppImage), future releases can be checked, downloaded, and installed directly from **Settings → General → App Updates** or the footer update pill.
- **Unsigned community builds:**
  - **Windows:** If Windows SmartScreen appears, click **More info → Run anyway**.
  - **macOS:** If Gatekeeper blocks first launch, run `xattr -cr /Applications/QuotaPulse.app` or right-click → **Open**.

---

## Quick Setup Guide

### 1. Launch & Track Your AI Tools (1 min)

1. Open **QuotaPulse** — local tools (Claude Code, Codex, Antigravity, Cursor, OpenCode, Zed, Cline, etc.) are detected automatically.
2. Open **Settings → AI Tool Limits** to enable additional providers or link multiple accounts per provider (e.g., multiple Antigravity Google accounts or Codex accounts).
3. *(Optional)* Switch the entire app interface language in **Settings → General → Interface language** (`English`, `বাংলা`, `繁體中文`, `简体中文`, `한국어`, `日本語`).

### 2. Set Up Telegram, Discord, Slack, Email or Desktop Alerts (2 min)

Open **Settings → Notifications** and turn on **Enable notifications**:

- **Telegram (Recommended):**
  1. Message [@BotFather](https://t.me/BotFather) on Telegram, run `/newbot`, and copy the **Bot Token**.
  2. Start a chat with your new bot, then get your numeric **Chat ID** (e.g., via [@userinfobot](https://t.me/userinfobot)).
  3. Enable **Telegram**, paste your **Bot Token** and **Chat ID**, click **Save**, and click **Send test Telegram**.
- **Discord / Slack (Rich Embeds):**
  - Enable **Webhook**, paste a Discord or Slack Incoming Webhook URL — QuotaPulse automatically detects Discord/Slack and sends color-coded rich embeds with progress bars, account labels, and reset timestamps.
- **Email:**
  - Choose **SMTP** (STARTTLS/TLS) on desktop, or **HTTP Email API (Resend)** for both desktop and Cloudflare Worker Hub.
- **Customize Look & Rules:**
  - Pick your **Alert Language**, **Time Zone** (e.g., `Asia/Dhaka`, `America/New_York`), **Status Colors** (Reset / Warning / Exhausted), and toggle **Provider Logo** with a **Live Preview** card right inside Settings.
  - Configure **Usage Thresholds** (`80%`, `100%`), **Pre-Reset Reminders**, **Burn-Rate Warnings**, **Quiet Hours (DND)**, **Daily/Weekly Summary Digest**, and **Daily/Monthly USD Budget Alerts**.

---

## Deploy a Free 24/7 Cloudflare Worker Hub (Optional)

Deploying the included `worker/` to **Cloudflare Workers (Free Tier)** unlocks:
- **Multi-Device Sync:** Combine token usage, spend, heatmaps, and quotas across multiple laptops/desktops/servers.
- **24/7 Cloud Alerts:** Receive reset, digest, and budget alerts even when your PC is turned off.
- **Interactive Telegram Bot Commands:** Query live status or mute providers straight from Telegram.
- **Mobile Web Dashboard (PWA):** Check all quotas and today's spend from your phone browser or Home Screen.

### Deploy in 5 Commands

```bash
cd worker
npm install
npx wrangler login
npx wrangler deploy
```

Set your required shared secret and optional Telegram bot token (never committed to git):

```bash
# 1. Generate a random shared secret and set it on your Worker
npx wrangler secret put TOKEN_MONITOR_SECRET

# 2. (Optional) Set your Telegram bot token for Worker alerts & interactive commands
npx wrangler secret put TOKEN_MONITOR_TELEGRAM_BOT_TOKEN

# Optional for Worker Email API or Webhook Bearer auth:
# npx wrangler secret put TOKEN_MONITOR_EMAIL_API_KEY
# npx wrangler secret put TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN
```

### Connect QuotaPulse & Activate Telegram Bot Commands

1. In QuotaPulse, open **Settings → Multi-device Sync**, select **Client (Sync to Hub)**, enter your Worker URL (`https://<your-worker>.workers.dev`) and your `TOKEN_MONITOR_SECRET`, and save.
2. Open **Settings → Notifications → Telegram**, toggle **Enable interactive bot commands** ON, and click **Activate bot commands on Hub**.
   - This registers your Worker's secure webhook (`X-Telegram-Bot-Api-Secret-Token`) and Telegram `/` menu in one click. Only Chat IDs listed in your **Chat IDs** allowlist can run commands.

| Telegram Command | What It Does |
|---|---|
| `/status` | Live quota bars, remaining %, reset times & ⭐ Best Available account per provider |
| `/plan` | Zero-downtime multi-account Shift Map across your active providers & reset windows |
| `/clock [10-24]` | Optimal 5-hour rolling window prime & stagger schedule for your workday |
| `/today` | Today's & this month's token usage, USD cost, top tools & top models |
| `/next` | Sorted countdown list of upcoming quota resets in your time zone |
| `/mute <provider> [2h]` | Temporarily silence alerts for a provider (e.g., `/mute claude 2h`, `/mute codex 30m`) |
| `/unmute <provider\|all>` | Re-enable alerts for a specific provider or all providers |
| `/help` | List all available commands |

### Open the Mobile Web Dashboard (PWA) & Live GitHub README SVG Cards

1. Open your Worker URL directly in Safari (iOS), Chrome (Android), or any desktop browser: `https://<your-worker>.workers.dev/`
2. Enter your **Shared Secret** once to sign in (stored locally in your browser; zero secrets are embedded in HTML).
3. Tap **Share → Add to Home Screen** (iOS) or **Install app** (Android) for a standalone dashboard featuring 30-second auto-refresh, side-by-side multi-account quota cards, **Zero-Downtime Shift Map**, **5-Hour Clock Optimizer**, **Monthly AI Coding Wrapped & README Card** (one-click SVG download + Markdown copy), **24h Reset Timeline**, **7-Day Usage Chart**, **Remote Controls** (Mute / Quiet Hours / Send Summary Now / Offline Alarm status), and **English / বাংলা** switching.
4. *(Optional)* To embed live, privacy-scrubbed SVG cards in your GitHub profile README (zero emails, hostnames, or secrets), set `PUBLIC_STATS_ENABLED = "1"` under `[vars]` in `worker/wrangler.toml`, run `npx wrangler deploy`, and paste:

```markdown
![QuotaPulse](https://<your-worker>.workers.dev/card.svg?theme=dark)
<!-- Also available: /card.svg?mode=wrapped&theme=dark and /badge.svg -->
```

---

## Interface — Studio Graphite & Porcelain Light

QuotaPulse ships with a quiet **Studio Graphite** dark theme, a monochrome **Obsidian** preset, and a WCAG AA-calibrated **Porcelain** light theme across the desktop widget, Settings studio, Edge Dock, and full Usage Dashboard.

### Desktop Widget (Dark & Light)

<table>
  <tr>
    <td align="center" width="25%">
      <img src="docs/screenshots/widget-home-dark.png" alt="QuotaPulse Home Dark" width="220" /><br />
      <sub><strong>Home (Studio Graphite)</strong><br />Live totals, quotas, tools &amp; activity heatmap</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/screenshots/widget-home-light.png" alt="QuotaPulse Home Light" width="220" /><br />
      <sub><strong>Home (Porcelain Light)</strong><br />Alabaster surface with AA-calibrated contrast</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/screenshots/widget-limits-dark.png" alt="QuotaPulse AI Tool Limits" width="220" /><br />
      <sub><strong>AI Tool Limits</strong><br />Precision quartile tracks across accounts</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/screenshots/widget-settings-notif-dark.png" alt="QuotaPulse Notifications Studio" width="220" /><br />
      <sub><strong>Notifications Studio</strong><br />Alert triggers, time zone &amp; channel setup</sub>
    </td>
  </tr>
</table>

### Usage Dashboard

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/dashboard-overview-dark.png" alt="Usage Dashboard Overview Dark" width="460" /><br />
      <sub><strong>Overview (Dark)</strong> — 4&times;2 KPI metrics, yearly heatmap &amp; ranked breakdowns</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/dashboard-overview-light.png" alt="Usage Dashboard Overview Light" width="460" /><br />
      <sub><strong>Overview (Light)</strong> — Theme-adaptive terracotta scale &amp; paper elevation</sub>
    </td>
  </tr>
  <tr>
    <td align="center" colspan="2">
      <img src="docs/screenshots/dashboard-trends-dark.png" alt="Usage Dashboard Trends Dark" width="680" /><br />
      <sub><strong>Trends</strong> — Stacked per-tool / per-model daily bars &amp; K-line candlesticks</sub>
    </td>
  </tr>
</table>

---

## Key Features

### Rich Multi-Channel Alert Suite
- **Color-coded, branded & localized alerts:** Custom status colors for **Reset**, **Warning**, and **Exhausted** events, optional **provider logo banners/icons**, progress bars, exact account email/label, IANA time zone formatting, and **6 alert languages** (`English`, `বাংলা`, `繁體中文`, `简体中文`, `日本語`, `한국어`) with a live Settings preview.
- **Smart "Next Best Account" Advisor:** When one account runs low or hits `100%`, QuotaPulse automatically recommends the alternate account with the highest remaining quota in alerts and marks it with a **`Best available`** badge in the desktop UI and Mobile PWA.
- **Four quota triggers + Budget & Digest:**
  - **Quota Reset**, **Custom Thresholds** (`50%`, `80%`, `100%`), **Pre-Reset Reminders**, and **Burn-Rate Warnings**.
  - **Quiet Hours (DND):** Suppress or deliver alerts silently during your sleep window.
  - **Daily / Weekly Digest:** Scheduled usage & cost summary plus one-click **Send summary now**.
  - **Budget Alerts:** Daily and monthly USD caps with configurable warning percentages.
- **Channels:** **Telegram** (with interactive `/status`, `/plan`, `/clock`, `/today`, `/next`, `/mute`, `/unmute` bot commands + inline **`⏰ Clock`** / **`🗓 Shift Plan`** buttons), **Discord & Slack** (auto-detected rich embeds), **Email** (SMTP or Resend/HTTP Email API), **Custom Webhooks**, and **Native Desktop Alerts**.
- **Alert History Log:** Inspect the last 50 delivered alerts right inside Settings.

### Live Token, Cost & AI Tool Limits
- **40+ AI tools tracked automatically:** Claude Code, Codex, Antigravity (both **Gemini** and **Claude/GPT** pools), Cursor IDE/CLI, GitHub Copilot, OpenCode, Hermes Agent, OpenClaw, Cline, Factory Droid, Kimi, Qwen, Grok Build, Zed, Kilo, MiMo, DeepSeek Harness, Cherry Studio, LM Studio, Unsloth Studio, Devin, OpenRouter, MiniMax, Volcengine, Ollama, Alibaba Cloud, and custom OpenAI/New API balance endpoints.
- **Multi-account limits:** Track multiple accounts side by side per provider, switch active Codex accounts in one click, and inspect session, weekly, and credits windows.
- **Export & Share:** One-click **CSV usage export** and a **1200&times;630 Shareable PNG Usage Card** (copy to clipboard or save as PNG).
- **Live token speed & breakdowns:** Optional live `tok/s` or `TPM` readout, per-session prompt breakdown, cache hit-rate analytics, and USD/TWD/HKD/CNY currency conversion.
- **Edge Dock & Floating Bubble:** Slim auto-hiding screen-edge quota rail or collapsible desktop bubble with customizable items.
- **Full Bangla (`বাংলা`) & 6-Language UI:** Switch seamlessly between English, Bangla, Traditional Chinese, Simplified Chinese, Korean, and Japanese.
- **Terminal CLI & Global Hotkeys:** Press **`Ctrl+Shift+Q`** from any IDE to pop QuotaPulse open/closed, **`Ctrl+Shift+H`** to copy a sanitized **Switch Handoff Capsule**, or run `quotapulse status`, `quotapulse plan`, `quotapulse clock`, `quotapulse handoff`, `quotapulse git-cost`, `quotapulse mcp`, or `quotapulse wrapped` in your terminal / tmux / status bar.
- **Copilot Power Tools & In-Widget Dashboard (`v0.68.x`):**
  - **Native In-Widget Dashboard View:** Switch straight to **Dashboard** (`ড্যাশবোর্ড`) from the bottom-left view switcher dropdown — opens right inside the same desktop widget alongside `Home`, `Tools`, `Limits`, and `Trends` (with an optional **Open dashboard ↗** link for the wide full-window Heatmap & Trends view).
  - **Local Read-Only MCP Server (`quotapulse mcp`):** Lets AI coding agents (Antigravity, Claude Code, Codex, Cursor) check live quota, rotation plans, clock strategy, and budget safety before launching heavy tasks (`quotapulse mcp --print-config`).
  - **Runaway Loop / AFK Burn Guardrail:** Detects sudden rapid quota drops or token-burn spikes (with tighter AFK idle detection) and alerts before a stuck agent drains your session or weekly limit.
  - **1-Click Switch Handoff Capsule (`Ctrl+Shift+H`):** Packages active Git branch, recent commits, changed files, bounded diff, and the highest-remaining backup account across all providers into a sanitized continuation prompt (auto-excluding `.env`/`.pem`/`.key` files and redacting secret patterns).
  - **Git Commit × Token Cost Profiler:** Correlates local Git commits with session and daily token archives and flags File Churn Hotspots (`quotapulse git-cost` or in-widget **Dashboard**).
  - **5-Hour Rolling Clock Optimizer:** Computes staggered window prime times across multiple accounts to unlock extra usable rolling cycles inside your workday (Telegram `/clock`, `quotapulse clock`, in-widget **Dashboard**, and Mobile PWA).
  - **Live GitHub README SVG Cards & Monthly AI Wrapped:** Privacy-safe `/card.svg` (`?mode=pulse|wrapped&theme=dark|light`) and `/badge.svg` endpoints on your Worker Hub (gated by `PUBLIC_STATS_ENABLED=1`) plus one-click SVG export in Desktop, Mobile PWA, and CLI (`quotapulse wrapped`).
- **Zero-Downtime Rotation Planner (Shift Map):** Plans an optimal multi-account rotation (`8h` / `12h` / `24h` horizon, `Light` / `Balanced` / `Heavy` intensity) across Desktop Dashboard, Compact Widget Limits tab, Mobile PWA, Telegram `/plan`, and CLI `quotapulse plan`.
- **Next 24h Reset Timeline & Weekly Insights:** Visual 24-hour reset schedule, estimated USD saved via prompt caching, top 7-day tools/models, and a 24-hour Peak Coding Hours sparkline inside both Desktop Dashboard and Mobile PWA v2 (with English / বাংলা toggle and remote Mute / Quiet Hours / Digest controls).
- **Local-first & private:** Credentials stay in the main-process OS credential store; raw conversation transcripts never leave your machine.

---

## Run from Source

**Requirements:** Node.js `>= 22.15.0`

```bash
git clone https://github.com/Sushmoy-Nandi/QuotaPulse.git
cd QuotaPulse
npm install
npm start
```

### Build Installers Locally

```bash
# Windows (NSIS Setup + Portable .exe)
npm run dist:win

# macOS (Apple Silicon / Intel)
npm run dist:mac
npm run dist:mac:x64

# Linux (AppImage)
npm run dist:linux
```

### Self-Hosted Node Hub, Headless Agent & Verification

```bash
npm run status      # Terminal CLI status bars (or `npx quotapulse status --compact`)
npm run hub         # Start the self-hosted Node sync Hub + Mobile PWA (port 17321)
npm run agent       # Start headless collector -> Hub agent (Linux/macOS/Windows servers)
npm run agent:once  # One-shot collect + push (for cron / launchd / Task Scheduler)
npm run lint        # Run ESLint
npm test            # Run the Node test suite
npm run verify      # Run lint + tests
```

---

## Automated Cross-Platform Releases

Pushing a version tag automatically builds **Windows (`.exe` Setup & Portable)**, **macOS (`arm64` & `x64` `.dmg`/`.zip`)**, and **Linux (`.AppImage`)** along with `latest.yml`, `latest-mac.yml`, and `latest-linux.yml` auto-update metadata via GitHub Actions (`.github/workflows/release.yml`):

```bash
git tag v0.69.0
git push origin v0.69.0
```

You can also trigger a release anytime from **Actions → Release → Run workflow**.

---

## License

MIT — see [LICENSE](LICENSE).
