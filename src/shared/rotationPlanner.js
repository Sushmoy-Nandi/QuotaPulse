'use strict';

// Pure, zero-dependency Zero-Downtime Rotation Planner (Shift Map).
// Works identically in Node, Cloudflare Workers, Electron renderers, and Mobile PWA.
// Zero Node built-ins, zero external requires.

function createRotationPlannerApi() {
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
    '#5b93f5',
    '#e07a5f',
    '#4da6a9',
    '#4cc38a',
    '#9b8afb',
    '#f59e0b',
    '#38bdf8',
    '#f472b6'
  ]);

  const MIN_USABLE_REMAINING_PCT = 5;
  const CONTINUE_THRESHOLD_PCT = 15;
  const URGENT_EXPIRY_WINDOW_MS = 3.5 * 3_600_000;
  const MAX_SIMULATION_STEPS = 72;

  function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function cleanText(value) {
    return String(value === null || value === undefined ? '' : value).trim();
  }

  function round2(value) {
    return Math.round(value * 100) / 100;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function normalizePercent(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return round2(clamp(n, 0, 100));
  }

  function resolveProviderLabel(provider) {
    const id = cleanText(provider).toLowerCase();
    if (!id) return 'Provider';
    return PROVIDER_LABELS[id] || (id.charAt(0).toUpperCase() + id.slice(1));
  }

  function resolveShortPrefix(provider) {
    const id = cleanText(provider).toLowerCase();
    if (!id) return 'AI';
    return PROVIDER_SHORT_PREFIX[id] || resolveProviderLabel(id);
  }

  function resolveAccountDisplay(row) {
    const email = cleanText(row?.accountEmail);
    if (email) return email;
    const name = cleanText(row?.accountName);
    if (name) return name;
    const label = cleanText(row?.accountLabel);
    if (label) return label;
    return 'Default';
  }

  function extractWindowUsedPct(win) {
    const explicit = normalizePercent(win?.usedPercent);
    if (explicit !== null) return explicit;
    const remExplicit = normalizePercent(win?.remainingPercent);
    if (remExplicit !== null) return round2(100 - remExplicit);
    const used = Number(win?.used);
    const limit = Number(win?.limit);
    if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
      return round2(clamp((used / limit) * 100, 0, 100));
    }
    return null;
  }

  function inferCycleMs(win) {
    const label = cleanText(win?.label || win?.name || '').toLowerCase();
    const kind = cleanText(win?.kind || '').toLowerCase();
    const hourMatch = /(\d{1,3})\s*[- ]?(?:hour|hr|h)\b/i.exec(label);
    if (hourMatch) {
      const h = Number(hourMatch[1]);
      if (Number.isFinite(h) && h > 0 && h <= 720) return h * 3_600_000;
    }
    const dayMatch = /(\d{1,2})\s*[- ]?(?:day|d)\b/i.exec(label);
    if (dayMatch) {
      const d = Number(dayMatch[1]);
      if (Number.isFinite(d) && d > 0 && d <= 31) return d * 86_400_000;
    }
    if (kind === 'daily' || label.includes('daily')) return 24 * 3_600_000;
    if (kind === 'weekly' || label.includes('weekly')) return 7 * 24 * 3_600_000;
    if (kind === 'billing' || label.includes('month')) return 30 * 24 * 3_600_000;
    return 5 * 3_600_000;
  }

  function parseResetsAtMs(value) {
    if (!value) return null;
    const ms = Date.parse(String(value));
    return Number.isFinite(ms) ? ms : null;
  }

  function resolveIntensity(rawIntensity, customDrainRate) {
    const explicitRate = Number(customDrainRate);
    if (Number.isFinite(explicitRate) && explicitRate >= 5 && explicitRate <= 200) {
      return {
        id: cleanText(rawIntensity).toLowerCase() || 'custom',
        drainRatePerHour: explicitRate,
        fullSessionHours: round2(100 / explicitRate)
      };
    }
    const key = cleanText(rawIntensity).toLowerCase();
    if (key === 'light') return ROTATION_INTENSITIES.light;
    if (key === 'heavy') return ROTATION_INTENSITIES.heavy;
    return ROTATION_INTENSITIES.balanced;
  }

  function extractAccounts(limits, nowMs) {
    const rows = Array.isArray(limits?.providers) ? limits.providers : [];
    const rawAccounts = [];
    const providerCounts = {};

    for (let idx = 0; idx < rows.length; idx += 1) {
      const row = rows[idx];
      if (!isPlainObject(row) || cleanText(row.status).toLowerCase() !== 'ok') continue;
      const provider = cleanText(row.provider).toLowerCase();
      if (!provider) continue;

      const windows = (Array.isArray(row.windows) ? row.windows : [])
        .filter((w) => isPlainObject(w) && w.boundaryKind !== 'expiry' && w.metric !== 'credits');
      if (windows.length === 0) continue;

      const parsed = [];
      for (const w of windows) {
        const usedPct = extractWindowUsedPct(w);
        if (usedPct === null) continue;
        const remainingPct = round2(clamp(100 - usedPct, 0, 100));
        const kind = cleanText(w.kind).toLowerCase() || 'session';
        const label = cleanText(w.label) || (kind.charAt(0).toUpperCase() + kind.slice(1));
        const resetsAtMs = parseResetsAtMs(w.resetsAt);
        parsed.push({
          kind,
          label,
          usedPct,
          remainingPct,
          resetsAtMs: resetsAtMs && resetsAtMs > nowMs ? resetsAtMs : null,
          cycleMs: inferCycleMs(w)
        });
      }
      if (parsed.length === 0) continue;

      // Check if an account is blocked by an exhausted weekly/billing parent cap.
      const longWindows = parsed.filter((w) => w.kind === 'weekly' || w.kind === 'billing');
      const shortWindows = parsed.filter((w) => w.kind === 'session' || w.kind === 'daily');

      let weeklyBlockedUntilMs = null;
      if (longWindows.length > 0 && shortWindows.length > 0) {
        const usableLong = longWindows.some((w) => w.remainingPct >= MIN_USABLE_REMAINING_PCT);
        if (!usableLong) {
          const resetTimes = longWindows.map((w) => w.resetsAtMs).filter((t) => t !== null);
          weeklyBlockedUntilMs = resetTimes.length > 0 ? Math.min(...resetTimes) : (nowMs + 7 * 86_400_000);
        }
      }

      // Pick governing window: prefer short-cycle window with most remaining quota
      // (or soonest reset if all are exhausted); fall back to longest window if no session window exists.
      const pool = shortWindows.length > 0 ? shortWindows : parsed;
      const usablePool = pool.filter((w) => w.remainingPct >= MIN_USABLE_REMAINING_PCT);
      let governing;
      if (usablePool.length > 0) {
        usablePool.sort((a, b) => (
          b.remainingPct !== a.remainingPct
            ? b.remainingPct - a.remainingPct
            : (a.cycleMs !== b.cycleMs ? a.cycleMs - b.cycleMs : (a.resetsAtMs || Infinity) - (b.resetsAtMs || Infinity))
        ));
        governing = usablePool[0];
      } else {
        const sortedPool = pool.slice().sort((a, b) => (a.resetsAtMs || Infinity) - (b.resetsAtMs || Infinity));
        governing = sortedPool[0];
      }

      const accountDisplay = resolveAccountDisplay(row);
      const accountKey = cleanText(row.accountKey) || `${provider}:${accountDisplay.toLowerCase()}:${idx}`;
      providerCounts[provider] = (providerCounts[provider] || 0) + 1;

      rawAccounts.push({
        order: rawAccounts.length,
        accountId: `${provider}:${accountKey}`,
        accountKey,
        provider,
        providerLabel: resolveProviderLabel(provider),
        shortPrefix: resolveShortPrefix(provider),
        accountDisplay,
        windowKind: governing.kind,
        windowLabel: governing.label,
        initialRemainingPct: governing.remainingPct,
        remainingPct: governing.remainingPct,
        nextResetMs: governing.resetsAtMs,
        cycleMs: governing.cycleMs,
        weeklyBlockedUntilMs,
        usedShifts: 0
      });
    }

    // Assign human-readable shift tags (AG #1, AG #2, Codex, Claude) and distinct colors.
    const providerSeen = {};
    for (let i = 0; i < rawAccounts.length; i += 1) {
      const acct = rawAccounts[i];
      providerSeen[acct.provider] = (providerSeen[acct.provider] || 0) + 1;
      const num = providerSeen[acct.provider];
      const hasMultiple = providerCounts[acct.provider] > 1;
      acct.shortLabel = hasMultiple ? `${acct.shortPrefix} #${num}` : acct.shortPrefix;
      acct.displayLabel = hasMultiple ? `${acct.providerLabel} #${num}` : acct.providerLabel;
      const baseColor = PROVIDER_COLORS[acct.provider] || PROVIDER_COLORS.default;
      acct.color = hasMultiple && num > 1
        ? FALLBACK_ACCOUNT_COLORS[(i + 2) % FALLBACK_ACCOUNT_COLORS.length]
        : baseColor;
    }

    return rawAccounts;
  }

  function resolveTimeZoneLabel(epochMs, timeZone = '') {
    const date = new Date(Number.isFinite(epochMs) ? epochMs : Date.now());
    const candidate = cleanText(timeZone);
    let resolvedTz = '';
    if (candidate && candidate.toLowerCase() !== 'auto') {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: candidate });
        resolvedTz = candidate;
      } catch (_) {}
    }
    if (!resolvedTz) {
      try {
        resolvedTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      } catch (_) {
        resolvedTz = 'UTC';
      }
    }
    if (resolvedTz.toUpperCase() === 'UTC' || resolvedTz.toUpperCase() === 'ETC/UTC') {
      return 'UTC';
    }
    try {
      let formatter;
      try {
        formatter = new Intl.DateTimeFormat('en-US', { timeZone: resolvedTz, hour: 'numeric', timeZoneName: 'shortOffset' });
      } catch (_) {
        formatter = new Intl.DateTimeFormat('en-US', { timeZone: resolvedTz, hour: 'numeric', timeZoneName: 'short' });
      }
      const part = formatter.formatToParts(date).find((p) => p.type === 'timeZoneName');
      const tzName = cleanText(part && part.value);
      if (tzName === 'GMT+0' || tzName === 'GMT-0' || tzName === 'GMT') return 'UTC';
      if (tzName) return tzName;
    } catch (_) {}
    return resolvedTz;
  }

  function formatDurationShort(totalMinutes) {
    const mins = Math.max(1, Math.round(Number(totalMinutes) || 0));
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem === 0 ? `${hours}h` : `${hours}h ${rem}m`;
  }

  function formatClockTime(epochMs, timeZone = '') {
    if (!Number.isFinite(epochMs)) return '';
    const date = new Date(epochMs);
    const tz = cleanText(timeZone);
    try {
      const opts = { hour: 'numeric', minute: '2-digit', hour12: true };
      if (tz && tz.toLowerCase() !== 'auto') opts.timeZone = tz;
      const formatted = new Intl.DateTimeFormat('en-US', opts).format(date);
      return formatted.replace(/[\u202f\u00a0]+/g, ' ').trim();
    } catch (_) {
      const rawH = date.getHours();
      const hh = (rawH % 12) || 12;
      const mm = String(date.getMinutes()).padStart(2, '0');
      const period = rawH >= 12 ? 'PM' : 'AM';
      return `${hh}:${mm} ${period}`;
    }
  }

  function formatShiftRange(startMs, endMs, timeZone = '') {
    return `${formatClockTime(startMs, timeZone)}–${formatClockTime(endMs, timeZone)}`;
  }

  function buildRotationPlan(limits, options = {}) {
    const nowMs = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
    const horizonHours = Number.isFinite(Number(options?.horizonHours)) && Number(options.horizonHours) > 0
      ? clamp(Math.round(Number(options.horizonHours)), 2, 24)
      : 12;
    const horizonMs = horizonHours * 3_600_000;
    const endMs = nowMs + horizonMs;
    const timeZone = typeof options?.timeZone === 'string' ? options.timeZone : '';
    const timeZoneLabel = resolveTimeZoneLabel(nowMs, timeZone);
    const intensity = resolveIntensity(options?.intensity, options?.drainRatePerHour);
    const drainRatePerHour = intensity.drainRatePerHour;

    const accounts = extractAccounts(limits, nowMs);
    if (accounts.length === 0) {
      return {
        horizonHours,
        intensity: intensity.id,
        drainRatePerHour: round2(drainRatePerHour),
        timeZoneLabel,
        startMs: nowMs,
        endMs,
        accountCount: 0,
        zeroDowntime: false,
        coveragePercent: 0,
        totalActiveMinutes: 0,
        totalGapMinutes: 0,
        switchCount: 0,
        nowAccount: null,
        nextSwitch: null,
        accounts: [],
        segments: []
      };
    }

    const segments = [];
    let cursorMs = nowMs;
    let activeAccountId = '';
    let steps = 0;

    while (cursorMs < endMs && steps < MAX_SIMULATION_STEPS) {
      steps += 1;

      // 1. Apply any resets or weekly-block expiries reached at cursorMs.
      for (const acct of accounts) {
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

      // 2. Collect usable accounts right now.
      const usable = accounts.filter((a) => (
        a.remainingPct >= MIN_USABLE_REMAINING_PCT
        && (a.weeklyBlockedUntilMs === null || a.weeklyBlockedUntilMs <= cursorMs)
      ));

      // 3. Downtime gap if every account is currently exhausted/blocked.
      if (usable.length === 0) {
        let earliestWakeMs = endMs;
        for (const acct of accounts) {
          const wake = acct.weeklyBlockedUntilMs !== null
            ? acct.weeklyBlockedUntilMs
            : acct.nextResetMs;
          if (wake !== null && wake > cursorMs && wake < earliestWakeMs) {
            earliestWakeMs = wake;
          }
        }
        const gapEndMs = Math.min(endMs, Math.max(cursorMs + 60_000, earliestWakeMs));
        const prev = segments[segments.length - 1];
        if (prev && prev.kind === 'gap') {
          prev.endMs = gapEndMs;
        } else {
          segments.push({
            kind: 'gap',
            startMs: cursorMs,
            endMs: gapEndMs,
            shortLabel: 'Cooldown',
            displayLabel: 'Cooldown gap',
            accountDisplay: '',
            provider: '',
            providerLabel: '',
            accountId: '',
            color: ''
          });
        }
        activeAccountId = '';
        if (gapEndMs >= endMs) break;
        cursorMs = gapEndMs;
        continue;
      }

      // 4. Pick the optimal account for the current shift to maximize zero-downtime coverage.
      const currentAcct = usable.find((a) => a.accountId === activeAccountId) || null;
      const urgentExpiring = usable
        .filter((a) => (
          a.remainingPct >= CONTINUE_THRESHOLD_PCT
          && a.nextResetMs !== null
          && a.nextResetMs > cursorMs
          && (a.nextResetMs - cursorMs) <= URGENT_EXPIRY_WINDOW_MS
        ))
        .sort((a, b) => a.nextResetMs - b.nextResetMs || b.remainingPct - a.remainingPct);

      let chosen;
      if (currentAcct && currentAcct.remainingPct >= CONTINUE_THRESHOLD_PCT) {
        // Stay on active account unless another account has substantial quota about to expire unused.
        const urgentOther = urgentExpiring.find((a) => a.accountId !== currentAcct.accountId);
        if (urgentOther && (urgentOther.nextResetMs - cursorMs) < 90 * 60_000 && currentAcct.nextResetMs === null) {
          chosen = urgentOther;
        } else {
          chosen = currentAcct;
        }
      } else if (urgentExpiring.length > 0) {
        // Burn expiring quota first so it resets back to 100% while we work on the next account.
        chosen = urgentExpiring[0];
      } else {
        usable.sort((a, b) => (
          b.remainingPct !== a.remainingPct
            ? b.remainingPct - a.remainingPct
            : (a.usedShifts !== b.usedShifts
                ? a.usedShifts - b.usedShifts
                : ((a.nextResetMs || Infinity) - (b.nextResetMs || Infinity)) || (a.order - b.order))
        ));
        chosen = usable[0];
      }

      // Arm rolling reset timer when an account begins its first active shift.
      if (chosen.nextResetMs === null) {
        chosen.nextResetMs = cursorMs + chosen.cycleMs;
      }

      const startRem = chosen.remainingPct;
      const drainMs = (chosen.remainingPct / drainRatePerHour) * 3_600_000;
      const rawStepEnd = Math.min(endMs, cursorMs + drainMs, chosen.nextResetMs);
      const stepEndMs = rawStepEnd <= cursorMs
        ? Math.min(endMs, cursorMs + 60_000)
        : rawStepEnd;
      const elapsedHours = (stepEndMs - cursorMs) / 3_600_000;
      const drainedPct = Math.min(chosen.remainingPct, elapsedHours * drainRatePerHour);
      chosen.remainingPct = Math.max(0, round2(chosen.remainingPct - drainedPct));
      if (chosen.remainingPct < MIN_USABLE_REMAINING_PCT) {
        chosen.remainingPct = 0;
      }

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
          accountKey: chosen.accountKey,
          accountDisplay: chosen.accountDisplay,
          shortLabel: chosen.shortLabel,
          displayLabel: chosen.displayLabel,
          windowLabel: chosen.windowLabel,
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

    // Finalize geometry, formatted clock ranges, and summary KPIs.
    let totalActiveMs = 0;
    let totalGapMs = 0;
    const finalizedSegments = segments.map((seg) => {
      const durMs = Math.max(0, seg.endMs - seg.startMs);
      if (seg.kind === 'gap') totalGapMs += durMs;
      else totalActiveMs += durMs;
      const startPercent = round2(clamp(((seg.startMs - nowMs) / horizonMs) * 100, 0, 100));
      const widthPercent = round2(clamp((durMs / horizonMs) * 100, 0, 100));
      const durationMinutes = Math.max(1, Math.round(durMs / 60_000));
      const midShiftReset = seg.resetAtMs && seg.resetAtMs > seg.startMs && seg.resetAtMs < seg.endMs;
      return {
        ...seg,
        durationMinutes,
        durationLabel: formatDurationShort(durationMinutes),
        resetClock: midShiftReset ? formatClockTime(seg.resetAtMs, timeZone) : '',
        startPercent,
        widthPercent,
        timeRange: formatShiftRange(seg.startMs, seg.endMs, timeZone),
        startClock: formatClockTime(seg.startMs, timeZone),
        endClock: formatClockTime(seg.endMs, timeZone)
      };
    });

    const shiftSegments = finalizedSegments.filter((s) => s.kind === 'shift');
    const totalActiveMinutes = Math.round(totalActiveMs / 60_000);
    const totalGapMinutes = Math.round(totalGapMs / 60_000);
    const coveragePercent = horizonMs > 0
      ? round2(clamp((totalActiveMs / horizonMs) * 100, 0, 100))
      : 0;
    const zeroDowntime = shiftSegments.length > 0 && totalGapMinutes === 0;

    let switchCount = 0;
    for (let i = 1; i < shiftSegments.length; i += 1) {
      if (shiftSegments[i].accountId !== shiftSegments[i - 1].accountId) {
        switchCount += 1;
      }
    }

    const firstSegment = finalizedSegments[0] || null;
    const nowAccount = firstSegment && firstSegment.kind === 'shift'
      ? {
          accountId: firstSegment.accountId,
          provider: firstSegment.provider,
          providerLabel: firstSegment.providerLabel,
          shortLabel: firstSegment.shortLabel,
          displayLabel: firstSegment.displayLabel,
          accountDisplay: firstSegment.accountDisplay,
          color: firstSegment.color,
          remainingPct: firstSegment.startRemainingPct,
          untilMs: firstSegment.endMs,
          untilClock: firstSegment.endClock
        }
      : null;

    let nextSwitch = null;
    if (nowAccount) {
      const nextDiffShift = finalizedSegments.find(
        (s, idx) => idx > 0 && s.kind === 'shift' && s.accountId !== nowAccount.accountId
      );
      if (nextDiffShift) {
        nextSwitch = {
          atMs: nextDiffShift.startMs,
          atClock: nextDiffShift.startClock,
          inMinutes: Math.max(1, Math.round((nextDiffShift.startMs - nowMs) / 60_000)),
          toShortLabel: nextDiffShift.shortLabel,
          toDisplayLabel: nextDiffShift.displayLabel,
          toAccountDisplay: nextDiffShift.accountDisplay,
          toProvider: nextDiffShift.provider,
          toColor: nextDiffShift.color
        };
      }
    } else if (shiftSegments[0]) {
      nextSwitch = {
        atMs: shiftSegments[0].startMs,
        atClock: shiftSegments[0].startClock,
        inMinutes: Math.max(1, Math.round((shiftSegments[0].startMs - nowMs) / 60_000)),
        toShortLabel: shiftSegments[0].shortLabel,
        toDisplayLabel: shiftSegments[0].displayLabel,
        toAccountDisplay: shiftSegments[0].accountDisplay,
        toProvider: shiftSegments[0].provider,
        toColor: shiftSegments[0].color
      };
    }

    return {
      horizonHours,
      intensity: intensity.id,
      drainRatePerHour: round2(drainRatePerHour),
      timeZoneLabel,
      startMs: nowMs,
      endMs,
      accountCount: accounts.length,
      zeroDowntime,
      coveragePercent,
      totalActiveMinutes,
      totalGapMinutes,
      switchCount,
      nowAccount,
      nextSwitch,
      accounts: accounts.map((a) => ({
        accountId: a.accountId,
        provider: a.provider,
        providerLabel: a.providerLabel,
        shortLabel: a.shortLabel,
        displayLabel: a.displayLabel,
        accountDisplay: a.accountDisplay,
        windowLabel: a.windowLabel,
        initialRemainingPct: a.initialRemainingPct,
        color: a.color
      })),
      segments: finalizedSegments
    };
  }

  return {
    ROTATION_INTENSITIES,
    buildRotationPlan,
    createRotationPlannerApi,
    formatClockTime,
    formatDurationShort,
    formatShiftRange,
    resolveTimeZoneLabel
  };
}

(function exposeRotationPlanner(root) {
  const api = createRotationPlannerApi();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.QuotaPulseRotationPlanner = api;
})(typeof window !== 'undefined' ? window : null);
