'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  defaultDeviceId, loadDotEnv, parseArgs, pidFilePath, projectRoot, readJson, writeJsonAtomic
} = require('../shared/config');
const {
  detectorOptionsFromConfig,
  hasActiveAlertTriggers,
  notificationConfigFromEnv
} = require('../shared/notifications/config');
const { createNotificationDispatcher } = require('../shared/notifications/dispatcher');
const {
  detectLimitResets,
  emptyResetDetectorState,
  markCyclesNotified,
  normalizeResetDetectorState,
  recordChannelDeliveries
} = require('../shared/notifications/resetDetector');
const { createSmtpSender } = require('../shared/notifications/smtp');
const { appVersion } = require('../shared/appVersion');
const { clientsCsvForSetting } = require('../shared/clientTracking');
const { seedAgentClients } = require('./seedClients');
const { normalizeHistoryIntervalMs } = require('../shared/collector');
const {
  normalizeLimitsRefreshMode,
  normalizeLimitsRefreshMs,
  parseBoolean,
  parseLimitProviders
} = require('../shared/limits/collector');
const { postSyncPayload } = require('../shared/syncPayload');
const { HUB_RESPONSE_HEADER, HUB_RESPONSE_MINIMAL } = require('../shared/hubProtocol');
const { applyProjectRollups } = require('../shared/usage');
const { runAgent, runAgentOnce } = require('./runtime');
const {
  applySessionUsageArchive,
  sessionUsageArchiveDate,
  updateSessionUsageArchive
} = require('../shared/sessionUsageArchive');
const {
  createSessionUsageArchiveStore,
  readSessionUsageArchiveSnapshot
} = require('../shared/sessionUsageArchiveStore');
const { createCursorUsageEventIndex } = require('../shared/providers/cursor/usageEvents');

loadDotEnv();
const args = parseArgs(process.argv.slice(2));

const hubUrl = String(args.hub || args.hubUrl || process.env.TOKEN_MONITOR_HUB_URL || 'http://127.0.0.1:17321').replace(/\/$/, '');
const secret = String(args.secret || process.env.TOKEN_MONITOR_SECRET || '').trim();
const deviceId = String(args.device || args.deviceId || process.env.TOKEN_MONITOR_DEVICE_ID || defaultDeviceId());
const intervalMs = Number(args.interval || args.intervalMs || process.env.TOKEN_MONITOR_INTERVAL_MS || 5 * 60 * 1000);
const watchEnabled = String(args.watch ?? process.env.TOKEN_MONITOR_WATCH ?? '1') !== '0';
const watchDebounceMs = Number(args.watchDebounceMs || process.env.TOKEN_MONITOR_WATCH_DEBOUNCE_MS || 1500);
// A headless deployment has no settings.json, so the enabled-client CSV is a
// fresh declaration on every launch. That makes the identity-split migration a
// different problem from the widget's: there is no persisted user choice to
// leave alone, but there is still a pre-split meaning to carry forward, because
// a CSV written before the split listed the merged id and counted both products.
// The marker therefore lives beside the collector anchor, and it is what stops
// the seed from re-adding a client the operator deliberately removed afterwards.
const clients = seedAgentClients(clientsCsvForSetting(args.clients ?? process.env.TOKEN_MONITOR_CLIENTS), {
  persist: !(args['dry-run'] || args.dryRun)
});
const allTimeSince = String(args.since || args.allTimeSince || process.env.TOKEN_MONITOR_ALL_TIME_SINCE || '2024-01-01');
const commandTimeoutMs = Number(args.timeoutMs || process.env.TOKEN_MONITOR_TOKSCALE_TIMEOUT_MS || 120 * 1000);
const limitsEnabled = parseBoolean(args.limits ?? args.limitsEnabled ?? process.env.TOKEN_MONITOR_LIMITS_ENABLED, true);
const limitProviders = parseLimitProviders(args.limitProviders ?? process.env.TOKEN_MONITOR_LIMIT_PROVIDERS).join(',');
const limitsRefreshMs = normalizeLimitsRefreshMs(args.limitsRefreshMs || process.env.TOKEN_MONITOR_LIMITS_REFRESH_MS);
const limitsRefreshMode = normalizeLimitsRefreshMode(args.limitsRefreshMode || process.env.TOKEN_MONITOR_LIMITS_REFRESH_MODE);
const historyEnabled = parseBoolean(args.history ?? args.historyEnabled ?? process.env.TOKEN_MONITOR_HISTORY_ENABLED, true);
const projectsEnabled = parseBoolean(args.projects ?? args.projectsEnabled ?? process.env.TOKEN_MONITOR_PROJECTS_ENABLED, true);
const sessionUsageArchiveEnabled = parseBoolean(args.sessionArchive ?? args.sessionUsageArchiveEnabled ?? process.env.TOKEN_MONITOR_SESSION_USAGE_ARCHIVE_ENABLED, true);
const wslScanEnabled = parseBoolean(args.wslScan ?? args.wslScanEnabled ?? process.env.TOKEN_MONITOR_WSL_SCAN, true);
const opencodeLocalLimitsEnabled = parseBoolean(
  args['opencode-local-limits']
    ?? args.opencodeLocalLimits
    ?? args.opencodeLocalLimitsEnabled
    ?? process.env.TOKEN_MONITOR_OPENCODE_LOCAL_LIMITS,
  false
);
// The key OpenCode stores for itself needs no configuration, so an unattended
// agent reports it by default. Switched off for a machine signed in to an
// account whose quota should not leave it. The widget resolves the same setting
// through settings.json; here it is env or flag, like every other agent option.
const opencodeAmbientEnabled = parseBoolean(
  args['opencode-ambient']
    ?? args.opencodeAmbient
    ?? args.opencodeAmbientEnabled
    ?? process.env.TOKEN_MONITOR_OPENCODE_AMBIENT,
  true
);
const opencodeCookie = String(process.env.TOKEN_MONITOR_OPENCODE_COOKIE || '').trim();
const once = Boolean(args.once);
const dryRun = Boolean(args['dry-run'] || args.dryRun);
const notifyLocalEnabled = parseBoolean(
  args['notify-local'] ?? args.notifyLocal ?? process.env.TOKEN_MONITOR_NOTIFY_LOCAL,
  false
);
const { config: notifyConfig, secrets: notifySecrets } = notificationConfigFromEnv(process.env);
const notifyStateFile = String(
  args['notify-state-file']
    || args.notifyStateFile
    || process.env.TOKEN_MONITOR_NOTIFY_STATE_FILE
    || path.join(projectRoot(), 'data', 'notification-state.json')
);
const localNotificationsActive = Boolean(
  notifyLocalEnabled
  && !dryRun
  && hasActiveAlertTriggers(notifyConfig)
  && (notifyConfig.emailEnabled || notifyConfig.telegramEnabled || notifyConfig.webhookEnabled)
);

const usageOptions = {
  clients,
  allTimeSince,
  commandTimeoutMs,
  deviceId,
  agentVersion: appVersion(),
  agentRuntime: 'headless-agent',
  projectsEnabled,
  historyEnabled,
  historyIntervalMs: normalizeHistoryIntervalMs(process.env.TOKEN_MONITOR_HISTORY_INTERVAL_MS),
  dailyHistoryArchiveEnabled: sessionUsageArchiveEnabled,
  dailyHistoryArchiveWriteEnabled: !dryRun,
  anchorPersistenceEnabled: !once && !dryRun,
  intervalMs,
  watchEnabled,
  watchDebounceMs,
  wslScanEnabled,
  onError: (error, reason) => console.error(`[${new Date().toISOString()}] (${reason}) ${error.message}`),
  logger: (message) => (dryRun ? console.error(message) : console.log(message))
};
const limitsOptions = {
  limitsEnabled,
  limitProviders,
  limitsRefreshMode,
  limitsRefreshMs,
  claudeWebCookie: '',
  opencodeLocalLimitsEnabled,
  opencodeAmbientEnabled,
  opencodeCookie
};
let sessionUsageArchive;
const cursorUsageEvents = createCursorUsageEventIndex();
const sessionUsageArchiveStore = dryRun ? null : createSessionUsageArchiveStore({ cursorUsageEvents });

function summaryWithSessionUsageArchive(summary, now = new Date()) {
  let visibleSummary = summary;
  if (sessionUsageArchiveEnabled) {
    const archiveDate = sessionUsageArchiveDate(summary, now);
    if (dryRun) {
      sessionUsageArchive = updateSessionUsageArchive(
        sessionUsageArchive || readSessionUsageArchiveSnapshot(),
        summary,
        archiveDate,
        { cursorUsageEvents }
      ).archive;
    } else {
      const result = sessionUsageArchiveStore.capture(summary, archiveDate);
      sessionUsageArchive = result.archive;
      if (result.error) console.error(`[session-archive] update failed: ${result.error.message}`);
    }
    visibleSummary = applySessionUsageArchive(summary, sessionUsageArchive, {
      now: archiveDate,
      canonical: !dryRun
    });
  }
  return projectsEnabled ? applyProjectRollups(visibleSummary) : visibleSummary;
}

async function postUsage(summary) {
  const { response } = await postSyncPayload(fetch, `${hubUrl}/api/ingest`, {
    headers: {
      'content-type': 'application/json',
      [HUB_RESPONSE_HEADER]: HUB_RESPONSE_MINIMAL,
      ...(secret ? { authorization: `Bearer ${secret}` } : {})
    },
    summary,
    logger: (message) => console.warn(`[sync] ${message}`)
  });
  if (!response.ok) throw new Error(`Hub responded ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return response.json();
}

async function deliver(summary) {
  if (dryRun) { console.log(JSON.stringify(summary, null, 2)); return; }
  await postUsage(summary);
  console.log(`[${new Date().toISOString()}] posted ${summary.deviceId}: today=${summary.today.totalTokens} month=${summary.month.totalTokens} allTime=${summary.allTime.totalTokens}`);
}

function registerPidFile(stopRuntime) {
  const pidPath = pidFilePath();
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  fs.writeFileSync(pidPath, String(process.pid), 'utf8');
  const cleanup = () => { try { fs.unlinkSync(pidPath); } catch (_) {} };
  process.on('exit', cleanup);
  let shuttingDown = false;
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      Promise.resolve()
        .then(() => stopRuntime?.())
        .catch(() => {})
        .finally(() => {
          cleanup();
          process.exit(0);
        });
    });
  }
}

function createLocalNotificationHandler() {
  if (!localNotificationsActive) return null;
  let detectorState = normalizeResetDetectorState(readJson(notifyStateFile, emptyResetDetectorState()));
  let previousLimits = null;
  const inFlightCycleKeys = new Set();
  const pendingDeliveries = new Set();
  const dispatcher = createNotificationDispatcher({
    config: notifyConfig,
    secrets: notifySecrets,
    fetch: globalThis.fetch,
    createSmtpSender,
    logger: console
  });

  function persistState() {
    try {
      writeJsonAtomic(notifyStateFile, detectorState);
    } catch (error) {
      console.warn(`[notifications] failed to persist state: ${error.message}`);
    }
  }

  function onLimits(nextLimits) {
    if (!nextLimits || !Array.isArray(nextLimits.providers)) return;
    const { events, nextState, pendingDeliveredChannels } = detectLimitResets(
      previousLimits,
      nextLimits,
      detectorState,
      detectorOptionsFromConfig(notifyConfig)
    );
    previousLimits = nextLimits;
    detectorState = nextState;
    persistState();

    if (events.length === 0) return;
    const newEvents = events.filter((event) => !inFlightCycleKeys.has(event.cycleKey));
    if (newEvents.length === 0) return;

    const keys = newEvents.map((event) => event.cycleKey).filter(Boolean);
    for (const key of keys) inFlightCycleKeys.add(key);

    const task = Promise.resolve()
      .then(() => dispatcher.dispatchEvents(newEvents, {
        alreadyDeliveredByCycle: pendingDeliveredChannels
      }))
      .then((outcome) => {
        const newlyDelivered = outcome?.newlyDeliveredChannelsByCycle || {};
        const deliveredKeys = Array.isArray(outcome?.deliveredCycleKeys)
          ? outcome.deliveredCycleKeys
          : [];
        const hasChannelUpdates = Object.keys(newlyDelivered).length > 0;
        if (hasChannelUpdates || deliveredKeys.length > 0) {
          let updatedState = detectorState;
          if (hasChannelUpdates) {
            updatedState = recordChannelDeliveries(
              updatedState,
              newlyDelivered,
              outcome?.activeChannels
            );
          }
          if (deliveredKeys.length > 0) {
            updatedState = markCyclesNotified(updatedState, deliveredKeys);
          }
          detectorState = updatedState;
          persistState();
        }
      })
      .catch((error) => {
        console.warn(`[notifications] dispatch failed: ${error.message}`);
      })
      .finally(() => {
        for (const key of keys) inFlightCycleKeys.delete(key);
        pendingDeliveries.delete(task);
      });

    pendingDeliveries.add(task);
  }

  async function flush() {
    while (pendingDeliveries.size > 0) {
      await Promise.allSettled([...pendingDeliveries]);
    }
  }

  return { onLimits, flush };
}

async function main() {
  const startupMessage = `Token Monitor agent device=${deviceId} hub=${hubUrl} intervalMs=${intervalMs} watch=${watchEnabled} projects=${projectsEnabled ? 'on' : 'off'} history=${historyEnabled ? 'on' : 'off'} sessionArchive=${sessionUsageArchiveEnabled ? 'on' : 'off'} limits=${limitsEnabled ? `${limitProviders || 'none'}:${limitsRefreshMode === 'adaptive' ? 'adaptive' : `${limitsRefreshMs}ms`}` : 'off'} notifyLocal=${localNotificationsActive ? 'on' : 'off'}`;
  if (dryRun) console.error(startupMessage);
  else console.log(startupMessage);
  if (!secret) console.warn('Warning: TOKEN_MONITOR_SECRET is not set. Posting without authorization header.');
  // Claim archive ownership before either a one-shot or long-running scan so
  // Electron can yield before its history read-modify-write reaches disk.
  let runtimeHandle = null;
  const localNotifier = createLocalNotificationHandler();
  if (!dryRun) registerPidFile(async () => {
    try { runtimeHandle?.stop(); } catch (_) {}
    if (localNotifier) {
      let timer = null;
      try {
        await Promise.race([
          localNotifier.flush(),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 5000);
            if (typeof timer.unref === 'function') timer.unref();
          })
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }
    try { sessionUsageArchiveStore.close(); } catch (_) {}
  });
  const runtimeOptions = {
    envelope: { deviceId, agentVersion: appVersion(), agentRuntime: 'headless-agent' },
    usageOptions,
    limitsOptions,
    transformUsage: summaryWithSessionUsageArchive,
    deliver,
    dryRun,
    onRecord: localNotifier
      ? (record) => {
          if (record?.limits) localNotifier.onLimits(record.limits);
        }
      : undefined,
    onRuntime: (runtime) => { runtimeHandle = runtime; },
    onError: (error, reason) => console.error(`[${new Date().toISOString()}] (${reason}) ${error.message}`)
  };
  if (once) {
    try {
      await runAgentOnce(runtimeOptions);
    } finally {
      await localNotifier?.flush();
      sessionUsageArchiveStore?.close();
    }
    return;
  }
  runtimeHandle = runAgent(runtimeOptions);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
