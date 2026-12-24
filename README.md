<div align="center">
  <img src=".github/assets/quotapulse-logo.png" alt="QuotaPulse logo" width="112" />
  <h1>QuotaPulse</h1>
  <p><strong>Live AI token, cost &amp; quota monitor with real-time Telegram, Email, Webhook &amp; Desktop alerts.</strong></p>

  <p>
    <a href="https://github.com/Sushmoy-Nandi/QuotaPulse/releases/tag/v0.65.0"><img src="https://img.shields.io/github/v/release/Sushmoy-Nandi/QuotaPulse?style=flat-square&color=e07a5f" alt="Latest release" /></a>
    <a href="https://github.com/Sushmoy-Nandi/QuotaPulse/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Sushmoy-Nandi/QuotaPulse/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" /></a>
    <a href="https://github.com/Sushmoy-Nandi/QuotaPulse/releases"><img src="https://img.shields.io/github/downloads/Sushmoy-Nandi/QuotaPulse/total?style=flat-square&color=15803d" alt="Downloads" /></a>
    <img src="https://img.shields.io/badge/Windows-10%2B-1d6fa5?style=flat-square" alt="Windows 10+" />
    <img src="https://img.shields.io/badge/macOS-12%2B_(Apple_Silicon_%26_Intel)-171717?style=flat-square" alt="macOS 12+" />
    <img src="https://img.shields.io/badge/Linux-AppImage_(x64)-525252?style=flat-square" alt="Linux x64" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-6d48b8?style=flat-square" alt="License: MIT" /></a>
  </p>
</div>

---

## Overview

**QuotaPulse** is a lightweight, local-first desktop instrument and multi-device usage hub built for developers who work across multiple AI coding assistants. It monitors live token burn, cost, session history, and provider rate limits across **40+ AI tools** — including **Claude Code**, **Codex**, **Antigravity (Gemini + Claude/GPT)**, **Cursor**, **GitHub Copilot**, **OpenCode**, **OpenRouter**, **DeepSeek**, **Kimi**, **Zed**, and more — and delivers instant alerts the moment a quota resets, approaches exhaustion, or burns faster than your reset window.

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

### Real-Time Quota Alert Pack
- **Multi-channel delivery:** **Telegram** (`@BotFather` Bot API, supports user/group/`@channel` IDs and silent delivery), **Email** (SMTP with TLS/STARTTLS or HTTP Email API / Resend with BCC or individual privacy), **Webhook** (JSON POST with bearer auth & retries), and **Native Desktop Alerts**.
- **Four trigger modes:**
  - **Quota Reset Alerts** — notified immediately when a 5-hour, daily, or weekly window refills.
  - **Usage Threshold Alerts** — fires once per cycle when usage crosses custom thresholds (e.g., `50%`, `80%`, `100%`).
  - **Pre-Reset Reminders** — heads-up `N` minutes before an active window resets.
  - **Burn-Rate Warnings** — alerts when your current usage pace will hit `0%` before the window resets.
- **Clear Account & Time Context:** Every alert includes the exact **account email/label** and formats reset timestamps in your chosen **IANA Time Zone** (configured right inside Notifications Settings).

### Live Token, Cost & AI Tool Limits
- **40+ AI tools tracked automatically:** Claude Code, Codex, Antigravity (both **Gemini** and **Claude/GPT** pools), Cursor IDE/CLI, GitHub Copilot, OpenCode, Hermes Agent, OpenClaw, Cline, Factory Droid, Kimi, Qwen, Grok Build, Zed, Kilo, MiMo, DeepSeek Harness, Cherry Studio, LM Studio, Unsloth Studio, Devin, OpenRouter, MiniMax, Volcengine, Ollama, Alibaba Cloud, and custom OpenAI/New API balance endpoints.
- **Multi-account limits:** Track multiple accounts side by side per provider, switch active Codex accounts in one click, and inspect session/weekly/credits windows.
- **Live token speed & breakdowns:** Optional live `tok/s` or `TPM` readout, per-session prompt breakdown, cache hit-rate analytics, and USD/TWD/HKD/CNY currency conversion.
- **Edge Dock & Floating Bubble:** Slim auto-hiding screen-edge quota rail or collapsible desktop bubble with customizable items.
- **Multi-device Sync (Hub & Cloudflare Worker):** Sync usage, limits, subscriptions, and notifications across laptops and servers via the self-hosted Node Hub (`npm run hub`), headless CLI agent (`npm run agent`), or Cloudflare Worker (`worker/`).
- **Local-first & private:** Credentials stay in the main-process credential store; raw transcripts never leave your machine.

---

## Download & Install

Pre-built installers for **Windows**, **macOS**, and **Linux** are available on **[QuotaPulse v0.65.0](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/tag/v0.65.0)** (see all builds on the [Releases page](https://github.com/Sushmoy-Nandi/QuotaPulse/releases)):

| Platform | Direct Download (`v0.65.0`) | Notes |
|---|---|---|
| **Windows Installer (x64)** | [QuotaPulse-Setup-0.65.0.exe](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/download/v0.65.0/QuotaPulse-Setup-0.65.0.exe) | NSIS Installer (supports **Start at login**) |
| **Windows Portable (x64)** | [QuotaPulse-0.65.0.exe](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/download/v0.65.0/QuotaPulse-0.65.0.exe) | Zero-install single executable |
| **macOS Apple Silicon (`arm64`)** | [QuotaPulse-0.65.0-arm64.dmg](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/download/v0.65.0/QuotaPulse-0.65.0-arm64.dmg) · [ZIP](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/download/v0.65.0/QuotaPulse-0.65.0-arm64.zip) | macOS 12+ (`arm64`) |
| **macOS Intel (`x64`)** | [QuotaPulse-0.65.0-x64.dmg](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/download/v0.65.0/QuotaPulse-0.65.0-x64.dmg) · [ZIP](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/download/v0.65.0/QuotaPulse-0.65.0-x64.zip) | macOS 12+ (`x64`) |
| **Linux (`x64`)** | [QuotaPulse-0.65.0.AppImage](https://github.com/Sushmoy-Nandi/QuotaPulse/releases/download/v0.65.0/QuotaPulse-0.65.0.AppImage) | `chmod +x QuotaPulse-0.65.0.AppImage` to run |

> **Note on unsigned community builds:**
> - **Windows:** If Windows SmartScreen appears, click **More info → Run anyway**.
> - **macOS:** If Gatekeeper blocks first launch, run `xattr -cr /Applications/QuotaPulse.app` or right-click → **Open**.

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

### Other Commands

```bash
npm run hub         # Start the self-hosted Node sync Hub (port 17321)
npm run agent       # Start headless collector -> Hub agent
npm run agent:once  # One-shot collect + push (for cron/Task Scheduler)
npm run lint        # Run ESLint
npm test            # Run the Node test suite
npm run verify      # Run lint + tests
```

---

## Automated Cross-Platform Releases

Pushing a version tag automatically builds **Windows (`.exe` Setup & Portable)**, **macOS (`arm64` & `x64` `.dmg`/`.zip`)**, and **Linux (`.AppImage`)** via GitHub Actions (`.github/workflows/release.yml`) and publishes all binaries to GitHub Releases:

```bash
git tag v0.65.0
git push origin v0.65.0
```

You can also trigger a release anytime from **Actions → Release → Run workflow**.

---

## License

MIT — see [LICENSE](LICENSE).
