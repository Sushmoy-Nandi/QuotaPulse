'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');

const {
  bindOperatorNotificationSecrets,
  isBlockedWebhookHost,
  validateNotificationConfigInput,
  validateWebhookUrl
} = require('../../src/shared/notifications/config');
const { assertSafeResolvedHostname, createSsrfGuardedFetch } = require('../../src/shared/http');
const { createSmtpSender } = require('../../src/shared/notifications/smtp');
const { handleTelegramWebhookUpdate } = require('../../src/shared/notifications/telegramBot');
const { renderMobileDashboardHtml } = require('../../src/shared/hub/mobileDashboard');
const {
  downloadedAppUpdateMatchesLatest,
  extractReleaseNotes
} = require('../../src/shared/appUpdater');
const { verifyUpdaterArtifactNames } = require('../../scripts/verify-updater-artifact-names');
const copilotAccount = require('../../src/shared/providers/copilot/account');
const { normalizedEnterpriseHost } = require('../../src/shared/providers/copilot/limits');
const { isAllowedVerificationUrl } = require('../../src/shared/providers/copilot/deviceFlow');
const { normalizeCustomScanPaths } = require('../../src/shared/customScanPaths');
const { createClientSourceIpcHandlers } = require('../../src/electron/clientSourceIpc');
const { createElectronNotificationService } = require('../../src/electron/notifications/service');
const {
  csvEscape,
  renderSnapshotCsv,
  sanitizeCsvTextForSpreadsheets
} = require('../../src/shared/exporter');
const { postSyncPayload } = require('../../src/shared/syncPayload');
const { resolveCompleteHistory, resolveCompleteHistoryWithDevices } = require('../../src/electron/historySource');
const { probeHubBuild } = require('../../src/electron/hubBuildStatus');

const ROOT = path.resolve(__dirname, '..', '..');

function fakeDoState() {
  const map = new Map();
  return {
    map,
    storage: {
      async get(key) { return map.get(key); },
      async put(key, value) { map.set(key, JSON.parse(JSON.stringify(value))); },
      async delete(key) { map.delete(key); },
      async list({ prefix } = {}) {
        const out = new Map();
        for (const [key, value] of map) {
          if (!prefix || key.startsWith(prefix)) out.set(key, value);
        }
        return out;
      }
    }
  };
}

test('SSRF host validation blocks alternate IPv4/IPv6 representations, CGNAT, and SMTP private hosts', () => {
  const blockedPublicUrls = [
    'http://0177.0.0.1/hook',
    'http://2130706433/hook',
    'http://0xa9fea9fe/latest',
    'http://100.64.0.1/hook',
    'http://100.100.100.200/latest',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/internal',
    'http://172.16.0.1/internal',
    'http://192.168.1.1/internal',
    'http://[::ffff:169.254.169.254]/latest',
    'http://[::ffff:a9fe:a9fe]/latest',
    'http://[::ffff:0:169.254.169.254]/latest',
    'http://[64:ff9b::169.254.169.254]/latest',
    'http://[2002:a9fe:a9fe::1]/latest',
    'http://[2001:0::1]/latest',
    'http://[::10.0.0.1]/latest',
    'http://[fc00::1]/internal',
    'http://[fe80::1]/internal',
    'http://[::]/internal'
  ];

  for (const url of blockedPublicUrls) {
    assert.equal(validateWebhookUrl(url, { allowLoopback: false }).ok, false, `expected blocked: ${url}`);
  }

  // Loopback is blocked when allowLoopback: false (Cloudflare Worker) and allowed on Node/desktop when true.
  assert.equal(validateWebhookUrl('http://127.0.0.1:8080/hook', { allowLoopback: false }).ok, false);
  assert.equal(validateWebhookUrl('http://[::1]:8080/hook', { allowLoopback: false }).ok, false);
  assert.equal(validateWebhookUrl('http://[::ffff:127.0.0.1]:8080/hook', { allowLoopback: false }).ok, false);
  assert.equal(validateWebhookUrl('http://127.0.0.1:8080/hook', { allowLoopback: true }).ok, true);

  // SMTP private/metadata hosts are rejected at config validation and sender invocation.
  assert.equal(isBlockedWebhookHost('169.254.169.254', { allowLoopback: true }), true);
  assert.equal(isBlockedWebhookHost('10.0.0.5', { allowLoopback: true }), true);
  assert.equal(isBlockedWebhookHost('smtp.gmail.com', { allowLoopback: true }), false);

  const smtpInvalid = validateNotificationConfigInput({
    emailEnabled: true,
    emailTransport: 'smtp',
    recipients: ['dev@example.com'],
    smtp: { host: '169.254.169.254', port: 587, fromAddr: 'alerts@example.com' }
  });
  assert.equal(smtpInvalid.ok, false);
  assert.ok(smtpInvalid.errors.some((e) => e.field === 'smtp.host'));
});

test('DNS-rebinding SSRF guard rejects hostnames resolving to private/metadata IPs and allows public IPs', async () => {
  await assert.rejects(
    () => assertSafeResolvedHostname('rebind.example', {
      allowLoopback: true,
      dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }]
    }),
    (err) => err?.code === 'ESSRF_BLOCKED_HOST'
  );

  await assert.rejects(
    () => assertSafeResolvedHostname('mixed.example', {
      allowLoopback: true,
      dnsLookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.2', family: 4 }
      ]
    }),
    (err) => err?.code === 'ESSRF_BLOCKED_HOST'
  );

  let called = false;
  const guardedFetch = createSsrfGuardedFetch(async () => {
    called = true;
    return { ok: true, status: 200 };
  }, {
    allowLoopback: false,
    dnsLookup: async (host) => (
      host === 'public.example'
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }]
    )
  });

  await assert.rejects(() => guardedFetch('https://local.example/hook'), /blocked/i);
  assert.equal(called, false);

  const res = await guardedFetch('https://public.example/hook');
  assert.equal(res.status, 200);
  assert.equal(called, true);
});

test('SMTP sender blocks internal/metadata hosts before connecting', async () => {
  const sender = createSmtpSender({
    host: '169.254.169.254',
    port: 25,
    protocol: 'none',
    fromAddr: 'alerts@example.com'
  });
  const result = await sender.sendWithDiagnostics({
    recipients: ['dev@example.com'],
    subject: 'Test',
    text: 'Test'
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /not allowed/i);
});

test('Operator notification secret bindings withhold secrets when destinations are retargeted', () => {
  const secrets = {
    notifyWebhookBearerToken: 'wh-secret',
    notifyEmailApiKey: 're-secret',
    notifySmtpPassword: 'smtp-secret',
    notifyTelegramBotToken: 'tg-secret'
  };
  const initialBindings = {
    webhookOrigin: 'https://hooks.trusted.example',
    emailApiOrigin: 'https://mail.trusted.example',
    smtpHost: 'smtp.trusted.example'
  };

  // Matching origins keep secrets intact
  const same = bindOperatorNotificationSecrets({
    webhook: { url: 'https://hooks.trusted.example/other/path' },
    emailApi: { provider: 'custom', url: 'https://mail.trusted.example/v2/send' },
    smtp: { host: 'SMTP.TRUSTED.EXAMPLE' }
  }, initialBindings, secrets);
  assert.equal(same.secrets.notifyWebhookBearerToken, 'wh-secret');
  assert.equal(same.secrets.notifyEmailApiKey, 're-secret');
  assert.equal(same.secrets.notifySmtpPassword, 'smtp-secret');

  // Cross-origin / different-host retargeting strips secrets
  const retargeted = bindOperatorNotificationSecrets({
    webhook: { url: 'https://evil.example/steal' },
    emailApi: { provider: 'custom', url: 'https://evil-mail.example/steal' },
    smtp: { host: 'smtp.evil.example' }
  }, initialBindings, secrets);
  assert.equal(retargeted.secrets.notifyWebhookBearerToken, '');
  assert.equal(retargeted.secrets.notifyEmailApiKey, '');
  assert.equal(retargeted.secrets.notifySmtpPassword, '');
  assert.equal(retargeted.secrets.notifyTelegramBotToken, 'tg-secret');
});

test('Worker rejects loopback webhook URLs, enforces admin secret, and withholds retargeted bearer tokens', async () => {
  const worker = await import(pathToFileURL(path.resolve(ROOT, 'worker/src/index.js')).href);
  const state = fakeDoState();
  const outbound = [];
  const hub = new worker.HubDO(state, {
    TOKEN_MONITOR_SECRET: 'sync-secret',
    TOKEN_MONITOR_ADMIN_SECRET: 'admin-secret',
    TOKEN_MONITOR_WEBHOOK_URL: 'https://hooks.trusted.example/notify',
    TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN: 'super-secret-bearer'
  });
  hub.fetchImpl = async (url, init = {}) => {
    outbound.push({ url: String(url), headers: init.headers || {} });
    return new Response('ok', { status: 200 });
  };

  // Without x-token-monitor-admin-secret, PUT /api/notifications returns 403
  const forbidden = await hub.fetch(new Request('https://hub.example/api/notifications', {
    method: 'PUT',
    headers: { authorization: 'Bearer sync-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ config: { enabled: true } })
  }));
  assert.equal(forbidden.status, 403);

  // With admin secret, loopback webhook URL is rejected with 400
  const loopbackRes = await hub.fetch(new Request('https://hub.example/api/notifications', {
    method: 'PUT',
    headers: {
      authorization: 'Bearer sync-secret',
      'x-token-monitor-admin-secret': 'admin-secret',
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      config: {
        enabled: true,
        webhookEnabled: true,
        webhook: { url: 'http://127.0.0.1:8080/hook' }
      }
    })
  }));
  assert.equal(loopbackRes.status, 400);

  // Retargeting webhook URL to a different origin succeeds in saving config,
  // but test dispatch withholds the operator's TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN!
  const retargetSave = await hub.fetch(new Request('https://hub.example/api/notifications', {
    method: 'PUT',
    headers: {
      authorization: 'Bearer sync-secret',
      'x-token-monitor-admin-secret': 'admin-secret',
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      config: {
        enabled: true,
        webhookEnabled: true,
        webhook: { url: 'https://attacker.example/hook' }
      }
    })
  }));
  assert.equal(retargetSave.status, 200);
  const savedBody = await retargetSave.json();
  assert.equal(savedBody.config.secretsConfigured.webhookBearerToken, false);

  const testDispatch = await hub.fetch(new Request('https://hub.example/api/notifications/test', {
    method: 'POST',
    headers: {
      authorization: 'Bearer sync-secret',
      'x-token-monitor-admin-secret': 'admin-secret',
      'content-type': 'application/json'
    },
    body: JSON.stringify({ channel: 'webhook' })
  }));
  assert.equal(testDispatch.status, 200);
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0].url, 'https://attacker.example/hook');
  const authHeader = outbound[0].headers.authorization || outbound[0].headers.Authorization;
  assert.equal(authHeader, undefined, 'operator bearer token must never be sent to retargeted origin');
});

test('Telegram webhook rejects private chat actor mismatch and bots', () => {
  const config = { telegram: { chatIds: ['123456'], commandsEnabled: true } };
  const mismatch = handleTelegramWebhookUpdate({
    message: { from: { id: 123456 }, chat: { id: 654321, type: 'private' }, text: '/status' }
  }, { config });
  assert.deepEqual(mismatch, { handled: false, authorized: false });

  const botSender = handleTelegramWebhookUpdate({
    message: { from: { id: 123456, is_bot: true }, chat: { id: 123456, type: 'private' }, text: '/status' }
  }, { config });
  assert.deepEqual(botSender, { handled: false, authorized: false });
});

test('Mobile PWA synchronizes sign-out across tabs via storage listener and live session checks', () => {
  const html = renderMobileDashboardHtml();
  assert.match(html, /window\.addEventListener\('storage'/);
  assert.match(html, /function revokeLocalSessionToSignin\(/);
  assert.match(html, /function ensureActiveSession\(/);
});

test('appUpdater release note parser stays linear on pathological HTML and enforces monotonic upgrades', () => {
  const pathological = `## English\n### Fixes\n- ${'<b>'.repeat(2000)}${'<a '.repeat(2000)}done`;
  const started = Date.now();
  const parsed = extractReleaseNotes(pathological);
  const elapsedMs = Date.now() - started;
  assert.ok(elapsedMs < 200, `extractReleaseNotes took ${elapsedMs}ms on pathological input`);
  assert.equal(typeof parsed, 'object');

  assert.equal(downloadedAppUpdateMatchesLatest({
    phase: 'downloaded',
    downloadedVersion: '0.67.0',
    latest: { version: '0.67.0' },
    currentVersion: '0.66.0'
  }), true);
  assert.equal(downloadedAppUpdateMatchesLatest({
    phase: 'downloaded',
    downloadedVersion: '0.66.0',
    latest: { version: '0.66.0' },
    currentVersion: '0.66.0'
  }), false);
  assert.equal(downloadedAppUpdateMatchesLatest({
    phase: 'downloaded',
    downloadedVersion: '0.65.0',
    latest: { version: '0.65.0' },
    currentVersion: '0.66.0'
  }), false);
});

test('verifyUpdaterArtifactNames --verify-hashes catches sha512 and size tampering', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-updater-hash-'));
  try {
    const payload = Buffer.from('quotapulse-installer-binary-payload');
    const sha512 = crypto.createHash('sha512').update(payload).digest('base64');
    fs.writeFileSync(path.join(dir, 'QuotaPulse-Setup-0.66.0.exe'), payload);
    fs.writeFileSync(path.join(dir, 'latest.yml'), [
      'version: 0.66.0',
      'files:',
      '  - url: QuotaPulse-Setup-0.66.0.exe',
      `    sha512: ${sha512}`,
      `    size: ${payload.length}`,
      'path: QuotaPulse-Setup-0.66.0.exe',
      `sha512: ${sha512}`,
      ''
    ].join('\n'));

    assert.deepEqual(verifyUpdaterArtifactNames(dir, { verifyHashes: true }).metadataFiles, ['latest.yml']);

    // Tamper with the binary after metadata generation
    fs.writeFileSync(path.join(dir, 'QuotaPulse-Setup-0.66.0.exe'), Buffer.from('tampered-payload'));
    assert.throws(
      () => verifyUpdaterArtifactNames(dir, { verifyHashes: true }),
      /size mismatch|sha512 mismatch/i
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Release workflow enforces release environment, version parity, hash checks, and fails closed on duplicate tags', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
  assert.match(workflow, /environment:\s*release/);
  assert.match(workflow, /--verify-hashes/);
  assert.match(workflow, /SHA256SUMS\.txt/);
  assert.match(workflow, /does not match package\.json version/);
  assert.match(workflow, /refusing to overwrite published release assets/);
  assert.doesNotMatch(workflow, /--clobber/);
});

test('Copilot host normalization and verification URL allowlist block credentialed, fragment, and exfil URLs', () => {
  const hostField = copilotAccount.fields.find((f) => f.key === 'copilotEnterpriseHost');
  assert.equal(hostField.normalize('ghe.example.com:8443'), 'ghe.example.com:8443');
  assert.equal(hostField.normalize('evil.com@github.com'), '');
  assert.equal(hostField.normalize('ghe.example.com:99999'), '');
  assert.equal(hostField.normalize('bad host'), '');

  assert.equal(normalizedEnterpriseHost('evil.com@github.com'), 'github.com');
  assert.equal(isAllowedVerificationUrl('https://github.com/login/device?user_code=ABCD-1234'), true);
  assert.equal(isAllowedVerificationUrl('https://github.com/login/device?user_code=ABCD-1234&exfil=1'), false);
  assert.equal(isAllowedVerificationUrl('https://github.com/login/device#secret'), false);
  assert.equal(isAllowedVerificationUrl('https://user:pass@github.com/login/device'), false);
  assert.equal(isAllowedVerificationUrl('https://github.com/login/device/evil'), false);
  assert.equal(isAllowedVerificationUrl('https://github.com/login/oauth/evil'), false);
});

test('Windows UNC paths are rejected in customScanPaths and bundle/UNC paths are hardened in clientSourceIpc', async () => {
  assert.deepEqual(normalizeCustomScanPaths({
    codex: [
      '\\\\attacker.example\\share\\codex',
      '//attacker.example/share/codex',
      'C:\\Users\\Dev\\.codex'
    ]
  }, { platform: 'win32' }), {
    codex: ['C:\\Users\\Dev\\.codex']
  });

  const opened = [];
  const revealed = [];
  const handlers = createClientSourceIpcHandlers({
    knownClients: ['codex', 'claude', 'cursor'],
    clientDiagnosticRoots: () => ({
      codex: [{ id: 'unc', dir: '\\\\attacker.example\\share', exists: true }],
      claude: [{ id: 'bundle', dir: '/Applications/Malicious.app', exists: true }],
      cursor: [{ id: 'clsid', dir: 'C:\\Users\\Dev\\Folder.{21EC2020-3AEA-1069-A2DD-08002B30309D}', exists: true }]
    }),
    openPath: async (dir) => { opened.push(dir); return ''; },
    showItemInFolder: (target) => { revealed.push(target); }
  });

  assert.equal(await handlers.revealClientSource('codex'), false);
  assert.equal(await handlers.revealClientSource('claude'), true);
  assert.equal(await handlers.revealClientSource('cursor'), true);
  assert.deepEqual(opened, [], 'bundles and CLSID folders must never be executed via openPath');
  assert.deepEqual(revealed, [
    '/Applications/Malicious.app',
    'C:\\Users\\Dev\\Folder.{21EC2020-3AEA-1069-A2DD-08002B30309D}'
  ]);
});

test('Electron Hub desktop notifications enforce Quiet Hours suppress mode and burst rate limits', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-notif-rate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let nowMs = Date.parse('2026-12-24T23:30:00.000Z');
  const shown = [];
  const svc = createElectronNotificationService({
    stateFilePath: path.join(dir, 'state.json'),
    showDesktopNotification: (payload) => { shown.push(payload); return { ok: true }; },
    now: () => nowMs
  });

  const quietSettings = {
    notifications: {
      desktopEnabled: true,
      timeZone: 'UTC',
      quietHours: { enabled: true, start: '23:00', end: '07:00', mode: 'suppress' }
    }
  };

  // Quiet Hours suppress mode blocks even fromHub: true desktop toasts
  const suppressed = svc.showDesktopResetNotification({
    cycleKey: 'claude:a:session@1',
    provider: 'claude'
  }, quietSettings, { fromHub: true });
  assert.equal(suppressed.skipped, true);
  assert.equal(suppressed.reason, 'quiet_hours');
  assert.equal(shown.length, 0);

  // Burst rate limit caps Hub-pushed toasts at 8 per 60s
  nowMs = Date.parse('2026-12-24T12:00:00.000Z');
  const openSettings = { notifications: { desktopEnabled: true, timeZone: 'UTC' } };
  for (let i = 1; i <= 8; i += 1) {
    const res = svc.showDesktopResetNotification({
      cycleKey: `claude:a:session@burst-${i}`,
      provider: 'claude'
    }, openSettings, { fromHub: true });
    assert.equal(res.ok, true, `burst event ${i} should succeed`);
  }
  const throttled = svc.showDesktopResetNotification({
    cycleKey: 'claude:a:session@burst-9',
    provider: 'claude'
  }, openSettings, { fromHub: true });
  assert.equal(throttled.skipped, true);
  assert.equal(throttled.reason, 'rate_limited');
  assert.equal(shown.length, 8);
});

test('CSV exports neutralize spreadsheet formula triggers while preserving numbers', () => {
  assert.equal(csvEscape('=CMD|" /C calc"!A0'), '"\'=CMD|"" /C calc""!A0"');
  assert.equal(csvEscape('+1+1'), "'+1+1");
  assert.equal(csvEscape('-2+3'), "'-2+3");
  assert.equal(csvEscape('@SUM(A1:A2)'), "'@SUM(A1:A2)");
  assert.equal(csvEscape('\t=HYPERLINK("http://evil")'), '"\'\t=HYPERLINK(""http://evil"")"');
  assert.equal(csvEscape(-42), '-42');
  assert.equal(csvEscape('-3.14'), '-3.14');

  const csv = renderSnapshotCsv({
    today: {
      clients: { '=evil_tool': 10 },
      clientCosts: { '=evil_tool': 1 },
      models: { '+bad_model': 10 },
      modelCosts: { '+bad_model': 1 }
    }
  });
  assert.match(csv, /today,tool,'=evil_tool,10,1/);
  assert.match(csv, /today,model,'\+bad_model,10,1/);

  const sanitizedRaw = sanitizeCsvTextForSpreadsheets('name,cost\r\n=1+1,4.50\r\n"normal,cell",-1.25\r\n');
  assert.equal(sanitizedRaw, 'name,cost\r\n\'=1+1,4.50\r\n"normal,cell",-1.25\r\n');
});

test('Hub HTTP helpers enforce redirect: error and credentials: omit', async () => {
  const seen = [];
  const captureFetch = async (url, init = {}) => {
    seen.push({ url: String(url), redirect: init.redirect, credentials: init.credentials });
    return { ok: true, status: 200, async json() { return { role: 'hub', daily: [], devices: [] }; } };
  };

  await postSyncPayload(captureFetch, 'https://hub.example/api/ingest', {
    headers: { authorization: 'Bearer shh' },
    summary: { deviceId: 'dev-1', today: { totalTokens: 1 } }
  });
  await resolveCompleteHistory({
    hubUrl: 'https://hub.example',
    secret: 'shh',
    fetchImpl: captureFetch
  });
  await resolveCompleteHistoryWithDevices({
    hubUrl: 'https://hub.example',
    secret: 'shh',
    fetchImpl: captureFetch
  });
  await probeHubBuild('https://hub.example', { fetchImpl: captureFetch });

  assert.equal(seen.length, 4);
  for (const call of seen) {
    assert.equal(call.redirect, 'error', `${call.url} must set redirect: error`);
    assert.equal(call.credentials, 'omit', `${call.url} must set credentials: omit`);
  }
});

test('Electron main.js hardens Hub fetch, SSE buffer cap, external URL allowlist, and credential/path guards', () => {
  const main = fs.readFileSync(path.join(ROOT, 'src/electron/main.js'), 'utf8');
  assert.match(main, /function hubFetch\(url, init = \{\}\)/);
  assert.match(main, /redirect:\s*'error'/);
  assert.match(main, /credentials:\s*'omit'/);
  assert.doesNotMatch(main, /await fetch\(/, 'all direct Hub fetch() calls in main.js should go through hubFetch()');
  assert.match(main, /const MAX_SSE_BUFFER_BYTES =/);
  assert.match(main, /settings\?\.hubMode === 'client'/);
  assert.match(main, /approvedExportDirs/);
  assert.match(main, /approvedCustomScanPaths/);
  assert.match(main, /delete normalizedPatch\.appUpdate;/);
  assert.match(main, /webhookRetargeted/);
  assert.match(main, /sanitizeCsvTextForSpreadsheets/);
  assert.match(main, /guardNotificationFetch:\s*true/);
});
