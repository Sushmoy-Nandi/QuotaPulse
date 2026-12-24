'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createHub } = require('../../src/hub/server');

function tempDataFile() {
  return path.join(os.tmpdir(), `tm-hub-notify-test-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
}

function waitFor(predicate, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline) return reject(new Error('timed out waiting for condition'));
      setTimeout(check, 10);
    };
    check();
  });
}

function openSse(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { headers }, (response) => {
      const events = [];
      let buffer = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (frame.startsWith(':')) continue;
          const event = frame.match(/^event:\s*(.+)$/m)?.[1];
          const data = frame.match(/^data:\s*(.+)$/m)?.[1];
          if (event && data) events.push({ event, data: JSON.parse(data) });
        }
      });
      resolve({ events, close: () => request.destroy() });
    });
    request.on('error', reject);
  });
}

function limitsSnapshot({ updatedAt, resetsAt, usedPercent, accountKey = 'sha256:shared-claude' }) {
  return {
    updatedAt,
    providers: [
      {
        provider: 'claude',
        accountKey,
        accountLabel: 'Pro',
        status: 'ok',
        source: 'oauth',
        updatedAt,
        windows: [
          {
            kind: 'session',
            label: 'Session',
            usedPercent,
            remainingPercent: 100 - usedPercent,
            resetsAt
          }
        ]
      }
    ]
  };
}

test('multi-device ingest for the same account triggers one external fan-out and broadcasts SSE limitReset to all clients', async () => {
  const dataFile = tempDataFile();
  const outboundCalls = [];
  const fetchImpl = async (url, init = {}) => {
    outboundCalls.push({
      url: String(url),
      method: init.method,
      headers: init.headers || {},
      body: JSON.parse(init.body)
    });
    // Slight async delay so Device B ingests while Device A's delivery is in flight.
    await new Promise((resolve) => setTimeout(resolve, 25));
    return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
  };

  const resetCallbacks = [];
  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    logger: { error() {}, warn() {} },
    fetchImpl,
    notificationConfig: {
      enabled: true,
      notifyOnReset: true,
      desktopEnabled: true,
      emailEnabled: true,
      webhookEnabled: true,
      emailTransport: 'api',
      recipients: ['alice@example.com', 'bob@example.com'],
      emailApi: {
        provider: 'resend',
        url: 'https://email-api.example/emails',
        fromAddr: 'alerts@example.com',
        fromName: 'Token Monitor',
        deliveryMode: 'bcc'
      },
      webhook: {
        url: 'https://hooks.example/reset',
        timeoutSeconds: 5,
        retries: 0
      }
    },
    notificationSecrets: {
      notifyEmailApiKey: 're_secret_api_key',
      notifyWebhookBearerToken: 'wh_secret_bearer'
    },
    onLimitReset(event) {
      resetCallbacks.push(event);
      // Verify a throwing callback never breaks ingest or SSE delivery.
      throw new Error('listener boom');
    }
  });

  await hub.start();
  let sseA;
  let sseB;
  try {
    const { port } = hub.server.address();
    const streamUrl = `http://127.0.0.1:${port}/api/stats/stream`;
    sseA = await openSse(streamUrl, { authorization: 'Bearer shh' });
    sseB = await openSse(streamUrl, { authorization: 'Bearer shh' });
    await waitFor(() => sseA.events.length === 1 && sseB.events.length === 1);

    const t0 = new Date(Date.now() - 60_000).toISOString();
    const t1 = new Date(Date.now() - 10_000).toISOString();
    const t2 = new Date().toISOString();
    const oldReset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const newReset = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();

    // Baseline ingest from both devices (cold start should emit zero resets).
    hub.ingest({
      deviceId: 'laptop-a',
      updatedAt: t0,
      limits: limitsSnapshot({ updatedAt: t0, resetsAt: oldReset, usedPercent: 85 })
    });
    hub.ingest({
      deviceId: 'desktop-b',
      updatedAt: t0,
      limits: limitsSnapshot({ updatedAt: t0, resetsAt: oldReset, usedPercent: 85 })
    });
    await hub.flushNotifications();
    assert.equal(outboundCalls.length, 0);
    assert.equal(resetCallbacks.length, 0);

    // Back-to-back post-reset ingests from both devices for the same shared account.
    hub.ingest({
      deviceId: 'laptop-a',
      updatedAt: t1,
      limits: limitsSnapshot({ updatedAt: t1, resetsAt: newReset, usedPercent: 0 })
    });
    hub.ingest({
      deviceId: 'desktop-b',
      updatedAt: t2,
      limits: limitsSnapshot({ updatedAt: t2, resetsAt: newReset, usedPercent: 2 })
    });

    await hub.flushNotifications();
    await waitFor(() => (
      sseA.events.some((entry) => entry.event === 'limitReset')
      && sseB.events.some((entry) => entry.event === 'limitReset')
    ));

    // A third ingest after completion must also not duplicate anything.
    hub.ingest({
      deviceId: 'desktop-b',
      updatedAt: new Date(Date.now() + 1000).toISOString(),
      limits: limitsSnapshot({ updatedAt: new Date(Date.now() + 1000).toISOString(), resetsAt: newReset, usedPercent: 4 })
    });
    await hub.flushNotifications();

    const webhookCalls = outboundCalls.filter((call) => call.url === 'https://hooks.example/reset');
    const emailCalls = outboundCalls.filter((call) => call.url === 'https://email-api.example/emails');
    assert.equal(webhookCalls.length, 1, 'webhook must fire exactly once across devices');
    assert.equal(emailCalls.length, 1, 'email must fire exactly once across devices');
    assert.equal(webhookCalls[0].headers.Authorization, 'Bearer wh_secret_bearer');
    assert.equal(webhookCalls[0].body.provider, 'claude');
    assert.equal(webhookCalls[0].body.event, 'reset');
    assert.doesNotMatch(JSON.stringify(webhookCalls[0].body), /wh_secret_bearer|re_secret_api_key/);

    assert.equal(emailCalls[0].headers.Authorization, 'Bearer re_secret_api_key');
    assert.deepEqual(emailCalls[0].body.to, ['alerts@example.com']);
    assert.deepEqual(emailCalls[0].body.bcc, ['alice@example.com', 'bob@example.com']);

    const resetsA = sseA.events.filter((entry) => entry.event === 'limitReset');
    const resetsB = sseB.events.filter((entry) => entry.event === 'limitReset');
    assert.equal(resetsA.length, 1);
    assert.equal(resetsB.length, 1);
    assert.equal(resetsA[0].data.type, 'limitReset');
    assert.equal(resetsA[0].data.event.provider, 'claude');
    assert.equal(resetsA[0].data.event.resetsAt, newReset);
    assert.equal(resetCallbacks.length, 1);
  } finally {
    sseA?.close();
    sseB?.close();
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('failed webhook delivery does not mark cycle notified and retries on subsequent ingest', async () => {
  const dataFile = tempDataFile();
  let shouldFail = true;
  let webhookAttempts = 0;

  const fetchImpl = async () => {
    webhookAttempts += 1;
    if (shouldFail) {
      return new Response('upstream error', { status: 502 });
    }
    return new Response('ok', { status: 200 });
  };

  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    logger: { error() {}, warn() {} },
    fetchImpl,
    notificationConfig: {
      enabled: true,
      notifyOnReset: true,
      desktopEnabled: false,
      emailEnabled: false,
      webhookEnabled: true,
      webhook: {
        url: 'https://hooks.example/retry-test',
        timeoutSeconds: 5,
        retries: 0
      }
    }
  });

  try {
    const t0 = new Date(Date.now() - 60_000).toISOString();
    const t1 = new Date(Date.now() - 20_000).toISOString();
    const t2 = new Date(Date.now() - 10_000).toISOString();
    const t3 = new Date().toISOString();
    const oldReset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const newReset = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();

    hub.ingest({
      deviceId: 'dev-a',
      updatedAt: t0,
      limits: limitsSnapshot({ updatedAt: t0, resetsAt: oldReset, usedPercent: 90 })
    });

    // Reset arrives while webhook fails.
    hub.ingest({
      deviceId: 'dev-a',
      updatedAt: t1,
      limits: limitsSnapshot({ updatedAt: t1, resetsAt: newReset, usedPercent: 0 })
    });
    await hub.flushNotifications();

    assert.equal(webhookAttempts, 1);
    const persistedAfterFailure = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    assert.deepEqual(persistedAfterFailure.notifications.state.notifiedCycles, {});
    assert.equal(Object.keys(persistedAfterFailure.notifications.state.pendingEvents).length, 1);

    // Webhook recovers; next ingest retries the pending reset and marks it notified.
    shouldFail = false;
    hub.ingest({
      deviceId: 'dev-a',
      updatedAt: t2,
      limits: limitsSnapshot({ updatedAt: t2, resetsAt: newReset, usedPercent: 5 })
    });
    await hub.flushNotifications();

    assert.equal(webhookAttempts, 2);
    const persistedAfterSuccess = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    assert.equal(Object.keys(persistedAfterSuccess.notifications.state.notifiedCycles).length, 1);
    assert.deepEqual(persistedAfterSuccess.notifications.state.pendingEvents, {});

    // Further ingests must not re-deliver.
    hub.ingest({
      deviceId: 'dev-a',
      updatedAt: t3,
      limits: limitsSnapshot({ updatedAt: t3, resetsAt: newReset, usedPercent: 10 })
    });
    await hub.flushNotifications();
    assert.equal(webhookAttempts, 2);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('desktop-only mode marks cycles notified after SSE/onLimitReset so resets do not re-emit', async () => {
  const dataFile = tempDataFile();
  const seen = [];
  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    logger: { error() {}, warn() {} },
    notificationConfig: {
      enabled: true,
      notifyOnReset: true,
      desktopEnabled: true,
      emailEnabled: false,
      webhookEnabled: false
    },
    onLimitReset(event) {
      seen.push(event);
    }
  });

  try {
    const t0 = new Date(Date.now() - 30_000).toISOString();
    const t1 = new Date(Date.now() - 10_000).toISOString();
    const t2 = new Date().toISOString();
    const oldReset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const newReset = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();

    hub.ingest({ deviceId: 'dev-a', updatedAt: t0, limits: limitsSnapshot({ updatedAt: t0, resetsAt: oldReset, usedPercent: 70 }) });
    hub.ingest({ deviceId: 'dev-a', updatedAt: t1, limits: limitsSnapshot({ updatedAt: t1, resetsAt: newReset, usedPercent: 0 }) });
    hub.ingest({ deviceId: 'dev-a', updatedAt: t2, limits: limitsSnapshot({ updatedAt: t2, resetsAt: newReset, usedPercent: 5 }) });

    assert.equal(seen.length, 1);
    const persisted = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    assert.equal(Object.keys(persisted.notifications.state.notifiedCycles).length, 1);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('GET/PUT /api/notifications enforces auth, redacts secrets, handles 409 stale_write, and never writes secrets to devices.json', async () => {
  const dataFile = tempDataFile();
  // Seed an older devices.json with no notifications section to verify graceful migration.
  fs.writeFileSync(dataFile, JSON.stringify({ version: 1, devices: {} }), 'utf8');

  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    logger: { error() {}, warn() {} },
    notificationSecrets: {
      notifySmtpPassword: 'super-secret-smtp-pass',
      notifyEmailApiKey: 'super-secret-email-key',
      notifyTelegramBotToken: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw',
      notifyWebhookBearerToken: 'super-secret-webhook-tok'
    }
  });

  await hub.start();
  try {
    const { port } = hub.server.address();
    const origin = `http://127.0.0.1:${port}`;
    const authHeaders = { 'content-type': 'application/json', authorization: 'Bearer shh' };

    // Auth gate on all notification endpoints.
    assert.equal((await fetch(`${origin}/api/notifications`)).status, 401);
    assert.equal((await fetch(`${origin}/api/notifications`, { method: 'PUT', body: '{}' })).status, 401);
    assert.equal((await fetch(`${origin}/api/notifications/test`, { method: 'POST', body: '{}' })).status, 401);

    // Initial GET shows empty updatedAt and redacted secret flags (never raw secret values).
    const initialRes = await fetch(`${origin}/api/notifications`, { headers: { authorization: 'Bearer shh' } });
    assert.equal(initialRes.status, 200);
    const initialBody = await initialRes.json();
    assert.equal(initialBody.ok, true);
    assert.equal(initialBody.version, 1);
    assert.equal(initialBody.updatedAt, '');
    assert.deepEqual(initialBody.config.secretsConfigured, {
      smtpPassword: true,
      emailApiKey: true,
      telegramBotToken: true,
      webhookBearerToken: true
    });
    assert.doesNotMatch(JSON.stringify(initialBody), /super-secret-|123456789:AAH/);

    // Invalid payloads return 400.
    for (const badConfig of [undefined, null, 'nope', 42, []]) {
      const badRes = await fetch(`${origin}/api/notifications`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ config: badConfig, baseUpdatedAt: '' })
      });
      assert.equal(badRes.status, 400);
    }

    // First write succeeds; even if caller attempts to pass secret fields, they are dropped.
    const firstRes = await fetch(`${origin}/api/notifications`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        baseUpdatedAt: '',
        config: {
          enabled: true,
          notifyOnReset: true,
          emailEnabled: true,
          webhookEnabled: true,
          recipients: ['alice@example.com'],
          smtp: {
            host: 'smtp.example.com',
            port: 587,
            username: 'alerts@example.com',
            password: 'injected-body-password',
            fromAddr: 'alerts@example.com'
          },
          webhook: {
            url: 'https://hooks.example/alerts',
            bearerToken: 'injected-body-token'
          }
        }
      })
    });
    assert.equal(firstRes.status, 200);
    const first = await firstRes.json();
    assert.notEqual(first.updatedAt, '');
    assert.deepEqual(first.config.recipients, ['alice@example.com']);
    assert.equal(first.config.webhook.url, 'https://hooks.example/alerts');

    // Stale write with outdated baseUpdatedAt returns 409 stale_write with redacted current doc.
    const staleRes = await fetch(`${origin}/api/notifications`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        baseUpdatedAt: '',
        config: { enabled: false }
      })
    });
    assert.equal(staleRes.status, 409);
    const staleBody = await staleRes.json();
    assert.equal(staleBody.error, 'stale_write');
    assert.equal(staleBody.updatedAt, first.updatedAt);
    assert.equal(staleBody.config.secretsConfigured.smtpPassword, true);
    assert.doesNotMatch(JSON.stringify(staleBody), /super-secret-/);

    // Second write with current token succeeds and advances updatedAt strictly.
    const secondRes = await fetch(`${origin}/api/notifications`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        baseUpdatedAt: first.updatedAt,
        config: { ...first.config, recipients: ['alice@example.com', 'bob@example.com'] }
      })
    });
    assert.equal(secondRes.status, 200);
    const second = await secondRes.json();
    assert.ok(second.updatedAt > first.updatedAt);
    assert.deepEqual(second.config.recipients, ['alice@example.com', 'bob@example.com']);

    // Persisted devices.json must NEVER contain any secret strings.
    const rawDisk = fs.readFileSync(dataFile, 'utf8');
    assert.doesNotMatch(rawDisk, /super-secret-|injected-body-password|injected-body-token/);

    // updateNotificationSecrets updates in-memory redaction without touching disk secrets.
    hub.updateNotificationSecrets({
      notifySmtpPassword: '',
      notifyEmailApiKey: '',
      notifyTelegramBotToken: '',
      notifyWebhookBearerToken: 'new-tok'
    });
    assert.deepEqual(hub.getNotifications().config.secretsConfigured, {
      smtpPassword: false,
      emailApiKey: false,
      telegramBotToken: false,
      webhookBearerToken: true
    });
    assert.doesNotMatch(fs.readFileSync(dataFile, 'utf8'), /new-tok/);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('setNotifications rolls back in memory when atomic persist fails', () => {
  const dataFile = tempDataFile();
  const hub = createHub({ port: 0, host: '127.0.0.1', secret: 'shh', dataFile, logger: { error() {}, warn() {} } });
  try {
    const first = hub.setNotifications({ enabled: true, recipients: ['alice@example.com'] }, '');
    fs.mkdirSync(`${dataFile}.tmp`, { recursive: true });
    try {
      assert.throws(() => hub.setNotifications({ enabled: false, recipients: [] }, first.updatedAt));
    } finally {
      fs.rmSync(`${dataFile}.tmp`, { recursive: true, force: true });
    }
    assert.equal(hub.getNotifications().updatedAt, first.updatedAt);
    assert.deepEqual(hub.getNotifications().config.recipients, ['alice@example.com']);
  } finally {
    fs.rmSync(dataFile, { force: true });
  }
});

test('POST /api/notifications/test exercises webhook, email, and telegram channels and rejects bad channels', async () => {
  const dataFile = tempDataFile();
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers || {}, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    logger: { error() {}, warn() {} },
    fetchImpl,
    notificationConfig: {
      enabled: true,
      emailEnabled: true,
      telegramEnabled: true,
      webhookEnabled: true,
      emailTransport: 'api',
      recipients: ['default@example.com'],
      emailApi: {
        provider: 'resend',
        url: 'https://email-api.example/send',
        fromAddr: 'alerts@example.com'
      },
      telegram: {
        chatIds: ['123456789']
      },
      webhook: {
        url: 'https://hooks.example/test'
      }
    },
    notificationSecrets: {
      notifyEmailApiKey: 'test-api-key',
      notifyTelegramBotToken: botToken,
      notifyWebhookBearerToken: 'test-webhook-token'
    }
  });

  await hub.start();
  try {
    const { port } = hub.server.address();
    const postTest = (body) => fetch(`http://127.0.0.1:${port}/api/notifications/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer shh' },
      body: JSON.stringify(body)
    });

    const bad = await postTest({ channel: 'sms' });
    assert.equal(bad.status, 400);

    const whRes = await postTest({ channel: 'webhook' });
    assert.equal(whRes.status, 200);
    const whBody = await whRes.json();
    assert.equal(whBody.ok, true);
    assert.equal(whBody.status, 200);

    const emailRes = await postTest({ channel: 'email', recipients: ['override@example.com'] });
    assert.equal(emailRes.status, 200);
    const emailBody = await emailRes.json();
    assert.equal(emailBody.ok, true);
    assert.equal(emailBody.sentCount, 1);

    const tgRes = await postTest({ channel: 'telegram', chatIds: ['-1001234567890'] });
    assert.equal(tgRes.status, 200);
    const tgBody = await tgRes.json();
    assert.equal(tgBody.ok, true);
    assert.equal(tgBody.sentCount, 1);
    assert.doesNotMatch(JSON.stringify(tgBody), /123456789:AAH/);

    assert.equal(calls.length, 3);
    assert.equal(calls[0].url, 'https://hooks.example/test');
    assert.equal(calls[0].body.event, 'test');
    assert.equal(calls[1].url, 'https://email-api.example/send');
    assert.deepEqual(calls[1].body.bcc, ['override@example.com']);
    assert.equal(calls[2].url, `https://api.telegram.org/bot${botToken}/sendPhoto`);
    assert.equal(calls[2].body.chat_id, '-1001234567890');
    assert.match(calls[2].body.photo, /notification-banners\/quotapulse-green\.jpg$/);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('getStats() never leaks notification config, recipients, or reset state', async () => {
  const dataFile = tempDataFile();
  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    logger: { error() {}, warn() {} },
    fetchImpl: async () => new Response('ok', { status: 200 }),
    notificationSecrets: {
      notifySmtpPassword: 'smtp-secret-value',
      notifyWebhookBearerToken: 'webhook-secret-value'
    }
  });

  await hub.start();
  try {
    hub.setNotifications({
      enabled: true,
      notifyOnReset: true,
      emailEnabled: false,
      webhookEnabled: true,
      recipients: ['private-recipient@example.com'],
      smtp: { host: 'smtp.internal.example', username: 'mailer', fromAddr: 'alerts@internal.example' },
      webhook: { url: 'https://hooks.internal.example/secret-path' }
    }, '');

    const t0 = new Date(Date.now() - 30_000).toISOString();
    const t1 = new Date().toISOString();
    hub.ingest({
      deviceId: 'dev-a',
      updatedAt: t0,
      limits: limitsSnapshot({ updatedAt: t0, resetsAt: new Date(Date.now() + 3600_000).toISOString(), usedPercent: 50 })
    });
    hub.ingest({
      deviceId: 'dev-a',
      updatedAt: t1,
      limits: limitsSnapshot({ updatedAt: t1, resetsAt: new Date(Date.now() + 21600_000).toISOString(), usedPercent: 0 })
    });
    await hub.flushNotifications();

    const stats = hub.getStats();
    assert.equal('notifications' in stats, false);
    const statsJson = JSON.stringify(stats);
    assert.doesNotMatch(
      statsJson,
      /private-recipient@example\.com|smtp\.internal\.example|hooks\.internal\.example|smtp-secret-value|webhook-secret-value|notifiedCycles/
    );

    const { port } = hub.server.address();
    const httpStats = await (await fetch(`http://127.0.0.1:${port}/api/stats`, {
      headers: { authorization: 'Bearer shh' }
    })).json();
    assert.equal('notifications' in httpStats, false);
    assert.doesNotMatch(
      JSON.stringify(httpStats),
      /private-recipient@example\.com|hooks\.internal\.example|notifiedCycles/
    );
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('partial multi-channel failure retries only the failed channel without duplicating email', async () => {
  const dataFile = tempDataFile();
  let webhookShouldFail = true;
  let emailCalls = 0;
  let webhookCalls = 0;

  const fetchImpl = async (url) => {
    if (String(url).includes('/emails')) {
      emailCalls += 1;
      return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
    }
    webhookCalls += 1;
    if (webhookShouldFail) {
      return new Response('upstream error', { status: 502 });
    }
    return new Response('ok', { status: 200 });
  };

  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    logger: { error() {}, warn() {} },
    fetchImpl,
    notificationConfig: {
      enabled: true,
      notifyOnReset: true,
      desktopEnabled: false,
      emailEnabled: true,
      webhookEnabled: true,
      emailTransport: 'api',
      recipients: ['alice@example.com'],
      emailApi: {
        provider: 'resend',
        url: 'https://email-api.example/emails',
        fromAddr: 'alerts@example.com'
      },
      webhook: {
        url: 'https://hooks.example/reset',
        timeoutSeconds: 5,
        retries: 0
      }
    },
    notificationSecrets: {
      notifyEmailApiKey: 're_partial_key'
    }
  });

  try {
    const t0 = new Date(Date.now() - 60_000).toISOString();
    const t1 = new Date(Date.now() - 20_000).toISOString();
    const t2 = new Date(Date.now() - 10_000).toISOString();
    const t3 = new Date().toISOString();
    const oldReset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const newReset = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();

    hub.ingest({ deviceId: 'dev-a', updatedAt: t0, limits: limitsSnapshot({ updatedAt: t0, resetsAt: oldReset, usedPercent: 80 }) });

    // Poll 1: email succeeds, webhook fails transiently.
    hub.ingest({ deviceId: 'dev-a', updatedAt: t1, limits: limitsSnapshot({ updatedAt: t1, resetsAt: newReset, usedPercent: 0 }) });
    await hub.flushNotifications();

    assert.equal(emailCalls, 1);
    assert.equal(webhookCalls, 1);
    const afterPartial = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    assert.deepEqual(afterPartial.notifications.state.notifiedCycles, {});
    const pendingValues = Object.values(afterPartial.notifications.state.pendingEvents);
    assert.equal(pendingValues.length, 1);
    assert.deepEqual(pendingValues[0].deliveredChannels, { email: true });

    // Poll 2: webhook recovers; only webhook retries and email is NOT duplicated.
    webhookShouldFail = false;
    hub.ingest({ deviceId: 'dev-a', updatedAt: t2, limits: limitsSnapshot({ updatedAt: t2, resetsAt: newReset, usedPercent: 2 }) });
    await hub.flushNotifications();

    assert.equal(emailCalls, 1, 'email must not be re-sent after succeeding on poll 1');
    assert.equal(webhookCalls, 2, 'webhook must retry on poll 2');
    const afterComplete = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    assert.equal(Object.keys(afterComplete.notifications.state.notifiedCycles).length, 1);
    assert.deepEqual(afterComplete.notifications.state.pendingEvents, {});

    // Poll 3: nothing fires again.
    hub.ingest({ deviceId: 'dev-a', updatedAt: t3, limits: limitsSnapshot({ updatedAt: t3, resetsAt: newReset, usedPercent: 5 }) });
    await hub.flushNotifications();
    assert.equal(emailCalls, 1);
    assert.equal(webhookCalls, 2);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('PUT /api/notifications validates malformed URLs/emails with 400 and broadcasts authenticated SSE notifications event', async () => {
  const dataFile = tempDataFile();
  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    logger: { error() {}, warn() {} },
    notificationSecrets: {
      notifyWebhookBearerToken: 'super-secret-bearer'
    }
  });

  await hub.start();
  let sse;
  try {
    const { port } = hub.server.address();
    const origin = `http://127.0.0.1:${port}`;
    sse = await openSse(`${origin}/api/stats/stream`, { authorization: 'Bearer shh' });
    await waitFor(() => sse.events.length === 1);
    sse.events.length = 0;

    const put = (body) => fetch(`${origin}/api/notifications`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer shh' },
      body: JSON.stringify(body)
    });

    // Malformed webhook URL, SSRF metadata host, and invalid recipient must fail with 400 + errors.
    const badUrlRes = await put({
      baseUpdatedAt: '',
      config: { enabled: true, webhookEnabled: true, webhook: { url: 'ftp://hooks.example/bad' } }
    });
    assert.equal(badUrlRes.status, 400);
    const badUrlBody = await badUrlRes.json();
    assert.equal(badUrlBody.error, 'bad_request');
    assert.ok(Array.isArray(badUrlBody.errors) && badUrlBody.errors.length >= 1);

    const badMetaRes = await put({
      baseUpdatedAt: '',
      config: { enabled: true, webhookEnabled: true, webhook: { url: 'http://169.254.169.254/latest' } }
    });
    assert.equal(badMetaRes.status, 400);

    const badEmailRes = await put({
      baseUpdatedAt: '',
      config: { enabled: true, recipients: ['alice@example.com', 'not-an-email'] }
    });
    assert.equal(badEmailRes.status, 400);
    const badEmailBody = await badEmailRes.json();
    assert.equal(badEmailBody.error, 'bad_request');
    assert.ok(badEmailBody.errors.some((entry) => entry.field === 'recipients'));

    // Rejected writes must not persist or broadcast SSE notifications events.
    assert.equal(hub.getNotifications().updatedAt, '');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(sse.events.filter((entry) => entry.event === 'notifications').length, 0);

    // Valid write persists and broadcasts authenticated SSE `event: notifications` with redacted secrets.
    const okRes = await put({
      baseUpdatedAt: '',
      config: {
        enabled: true,
        notifyOnReset: true,
        webhookEnabled: true,
        recipients: ['alice@example.com'],
        webhook: { url: 'https://hooks.example/valid' }
      }
    });
    assert.equal(okRes.status, 200);
    const saved = await okRes.json();

    await waitFor(() => sse.events.some((entry) => entry.event === 'notifications'));
    const notifyFrames = sse.events.filter((entry) => entry.event === 'notifications');
    assert.equal(notifyFrames.length, 1);
    assert.equal(notifyFrames[0].data.type, 'notifications');
    assert.equal(notifyFrames[0].data.updatedAt, saved.updatedAt);
    assert.equal(notifyFrames[0].data.config.webhook.url, 'https://hooks.example/valid');
    assert.equal(notifyFrames[0].data.config.secretsConfigured.webhookBearerToken, true);
    assert.ok(typeof notifyFrames[0].data.at === 'string' && notifyFrames[0].data.at.length > 0);
    assert.doesNotMatch(JSON.stringify(notifyFrames[0].data), /super-secret-bearer/);

    // getStats() remains untouched.
    assert.equal('notifications' in hub.getStats(), false);
  } finally {
    sse?.close();
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('all-channels-off configuration marks cycles notified immediately so restarts do not re-emit SSE', async () => {
  const dataFile = tempDataFile();
  const oldReset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const newReset = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
  const t0 = new Date(Date.now() - 40_000).toISOString();
  const t1 = new Date(Date.now() - 20_000).toISOString();
  const t2 = new Date().toISOString();

  const firstSeen = [];
  const hub1 = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    logger: { error() {}, warn() {} },
    notificationConfig: {
      enabled: true,
      notifyOnReset: true,
      desktopEnabled: false,
      emailEnabled: false,
      webhookEnabled: false
    },
    onLimitReset(event) {
      firstSeen.push(event);
    }
  });
  try {
    hub1.ingest({ deviceId: 'dev-a', updatedAt: t0, limits: limitsSnapshot({ updatedAt: t0, resetsAt: oldReset, usedPercent: 75 }) });
    hub1.ingest({ deviceId: 'dev-a', updatedAt: t1, limits: limitsSnapshot({ updatedAt: t1, resetsAt: newReset, usedPercent: 0 }) });
    assert.equal(firstSeen.length, 1);

    const disk = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    assert.equal(Object.keys(disk.notifications.state.notifiedCycles).length, 1);
    assert.deepEqual(disk.notifications.state.pendingEvents, {});
  } finally {
    await hub1.stop();
  }

  // Restart a fresh hub against the same dataFile and ingest again -> zero re-emits.
  const secondSeen = [];
  const hub2 = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    logger: { error() {}, warn() {} },
    notificationConfig: {
      enabled: true,
      notifyOnReset: true,
      desktopEnabled: false,
      emailEnabled: false,
      webhookEnabled: false
    },
    onLimitReset(event) {
      secondSeen.push(event);
    }
  });
  await hub2.start();
  let sse;
  try {
    const { port } = hub2.server.address();
    sse = await openSse(`http://127.0.0.1:${port}/api/stats/stream`, { authorization: 'Bearer shh' });
    await waitFor(() => sse.events.length === 1);
    sse.events.length = 0;

    hub2.ingest({ deviceId: 'dev-a', updatedAt: t2, limits: limitsSnapshot({ updatedAt: t2, resetsAt: newReset, usedPercent: 3 }) });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(secondSeen.length, 0);
    assert.equal(sse.events.filter((entry) => entry.event === 'limitReset').length, 0);
  } finally {
    sse?.close();
    await hub2.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('Telegram-only Hub configuration dispatches quota resets to Telegram and keeps token off disk', async () => {
  const dataFile = tempDataFile();
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const calls = [];
  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    logger: { error() {}, warn() {} },
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    },
    notificationConfig: {
      enabled: true,
      notifyOnReset: true,
      desktopEnabled: false,
      emailEnabled: false,
      telegramEnabled: true,
      webhookEnabled: false,
      telegram: {
        chatIds: ['123456789'],
        disableNotification: false
      }
    },
    notificationSecrets: {
      notifyTelegramBotToken: botToken
    }
  });

  try {
    const t0 = new Date(Date.now() - 40_000).toISOString();
    const t1 = new Date().toISOString();
    const oldReset = new Date(Date.now() + 3600_000).toISOString();
    const newReset = new Date(Date.now() + 21600_000).toISOString();

    hub.ingest({ deviceId: 'dev-a', updatedAt: t0, limits: limitsSnapshot({ updatedAt: t0, resetsAt: oldReset, usedPercent: 80 }) });
    hub.ingest({ deviceId: 'dev-a', updatedAt: t1, limits: limitsSnapshot({ updatedAt: t1, resetsAt: newReset, usedPercent: 0 }) });
    await hub.flushNotifications();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `https://api.telegram.org/bot${botToken}/sendPhoto`);
    assert.equal(calls[0].body.chat_id, '123456789');
    assert.match(calls[0].body.photo, /notification-banners\/claude-green\.jpg$/);
    assert.match(calls[0].body.caption, /Claude/);

    const disk = fs.readFileSync(dataFile, 'utf8');
    assert.doesNotMatch(disk, /123456789:AAH/);
    assert.equal(Object.keys(JSON.parse(disk).notifications.state.notifiedCycles).length, 1);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('Hub dispatches usage threshold alerts to Telegram even when notifyOnReset is disabled', async () => {
  const dataFile = tempDataFile();
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const calls = [];
  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    logger: { error() {}, warn() {} },
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 2 } }), { status: 200 });
    },
    notificationConfig: {
      enabled: true,
      notifyOnReset: false,
      notifyOnThreshold: true,
      usageThresholds: [80, 100],
      desktopEnabled: false,
      emailEnabled: false,
      telegramEnabled: true,
      webhookEnabled: false,
      telegram: { chatIds: ['123456789'] }
    },
    notificationSecrets: { notifyTelegramBotToken: botToken }
  });

  try {
    const t0 = new Date(Date.now() - 120_000).toISOString();
    const t1 = new Date().toISOString();
    const resetsAt = new Date(Date.now() + 3 * 3600_000).toISOString();

    hub.ingest({ deviceId: 'dev-a', updatedAt: t0, limits: limitsSnapshot({ updatedAt: t0, resetsAt, usedPercent: 60 }) });
    hub.ingest({ deviceId: 'dev-a', updatedAt: t1, limits: limitsSnapshot({ updatedAt: t1, resetsAt, usedPercent: 85 }) });
    await hub.flushNotifications();

    assert.equal(calls.length, 1);
    assert.match(calls[0].body.photo, /notification-banners\/claude-yellow\.jpg$/);
    assert.match(calls[0].body.caption, /reached 80%/);
    assert.match(calls[0].body.caption, /85% used \(15% left\)/);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('Node Hub serves GET / and GET /manifest.webmanifest as static PWA shell with zero secrets or private data', async () => {
  const dataFile = tempDataFile();
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'hub-secret-key',
    dataFile,
    logger: { error() {}, warn() {} },
    notificationConfig: {
      enabled: true,
      recipients: ['private-user@example.com'],
      telegram: { chatIds: ['987654321'] }
    },
    notificationSecrets: {
      notifyTelegramBotToken: botToken,
      notifyWebhookBearerToken: 'wh-secret-bearer'
    }
  });

  await hub.start();
  try {
    hub.ingest({
      deviceId: 'private-dev-id',
      updatedAt: new Date().toISOString(),
      today: { totalTokens: 99_000, costUsd: 2.5 },
      limits: limitsSnapshot({
        updatedAt: new Date().toISOString(),
        resetsAt: new Date(Date.now() + 3600_000).toISOString(),
        usedPercent: 30
      })
    });

    const { port } = hub.server.address();
    const origin = `http://127.0.0.1:${port}`;

    const rootRes = await fetch(`${origin}/`);
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(rootRes.headers.get('cache-control'), 'no-store');
    const html = await rootRes.text();
    assert.match(html, /<!DOCTYPE html>/i);
    assert.match(html, /manifest\.webmanifest/);
    assert.doesNotMatch(
      html,
      /hub-secret-key|123456789:AAH|wh-secret-bearer|private-user@example\.com|987654321|private-dev-id/
    );

    const manifestRes = await fetch(`${origin}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    assert.equal(manifestRes.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
    const manifestRaw = await manifestRes.text();
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.start_url, '/');
    assert.equal(manifest.display, 'standalone');
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 1);
    assert.doesNotMatch(
      manifestRaw,
      /hub-secret-key|123456789:AAH|wh-secret-bearer|private-user@example\.com|private-dev-id/
    );
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('Node Hub GET /api/notifications/history and getNotificationHistory() persist alert deliveries, enforce auth, cap at 50, and stay out of getStats()', async () => {
  const dataFile = tempDataFile();
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    logger: { error() {}, warn() {} },
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    notificationConfig: {
      enabled: true,
      notifyOnReset: true,
      desktopEnabled: false,
      telegramEnabled: true,
      webhookEnabled: true,
      telegram: { chatIds: ['123456789'] },
      webhook: { url: 'https://hooks.example/history', retries: 0 }
    },
    notificationSecrets: {
      notifyTelegramBotToken: botToken,
      notifyWebhookBearerToken: 'super-secret-wh'
    }
  });

  await hub.start();
  try {
    const { port } = hub.server.address();
    const origin = `http://127.0.0.1:${port}`;

    assert.equal((await fetch(`${origin}/api/notifications/history`)).status, 401);
    assert.deepEqual(hub.getNotificationHistory(), { ok: true, items: [] });

    const t0 = new Date(Date.now() - 40_000).toISOString();
    const t1 = new Date().toISOString();
    hub.ingest({
      deviceId: 'dev-a',
      updatedAt: t0,
      limits: limitsSnapshot({ updatedAt: t0, resetsAt: new Date(Date.now() + 3600_000).toISOString(), usedPercent: 75 })
    });
    hub.ingest({
      deviceId: 'dev-a',
      updatedAt: t1,
      limits: limitsSnapshot({ updatedAt: t1, resetsAt: new Date(Date.now() + 21600_000).toISOString(), usedPercent: 0 })
    });
    await hub.flushNotifications();

    const httpRes = await fetch(`${origin}/api/notifications/history`, {
      headers: { authorization: 'Bearer shh' }
    });
    assert.equal(httpRes.status, 200);
    const body = await httpRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0].event, 'reset');
    assert.equal(body.items[0].provider, 'claude');
    assert.equal(body.items[0].ok, true);
    assert.deepEqual(hub.getNotificationHistory(), body);
    assert.doesNotMatch(JSON.stringify(body), /123456789:AAH|super-secret-wh/);

    // Persisted in dataFile without secrets and excluded from getStats() & /api/health.
    const rawDisk = fs.readFileSync(dataFile, 'utf8');
    assert.doesNotMatch(rawDisk, /123456789:AAH|super-secret-wh/);
    assert.equal(JSON.parse(rawDisk).notifications.history.length, 1);
    assert.equal('notifications' in hub.getStats(), false);
    assert.doesNotMatch(JSON.stringify(hub.getStats()), /hooks\.example|super-secret-wh/);
    const health = await (await fetch(`${origin}/api/health`)).json();
    assert.doesNotMatch(JSON.stringify(health), /notifications|hooks\.example|super-secret-wh/i);
  } finally {
    await hub.stop();
  }

  // Persisted history survives restart and caps at 50 entries on load.
  const seeded = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  seeded.notifications.history = Array.from({ length: 60 }, (_, idx) => ({
    id: `hist-${idx}`,
    event: 'reset',
    title: `Alert ${idx}`,
    botToken: 'MUST_BE_STRIPPED'
  }));
  fs.writeFileSync(dataFile, JSON.stringify(seeded), 'utf8');

  const restarted = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    logger: { error() {}, warn() {} }
  });
  try {
    const hist = restarted.getNotificationHistory();
    assert.equal(hist.items.length, 50);
    assert.equal(hist.items[0].id, 'hist-0');
    assert.doesNotMatch(JSON.stringify(hist), /MUST_BE_STRIPPED/);
  } finally {
    await restarted.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('Node Hub triggers and deduplicates budget alerts on ingest and persists budget state', async () => {
  const dataFile = tempDataFile();
  let currentMs = Date.parse('2026-12-24T12:00:00.000Z');
  const calls = [];
  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    now: () => currentMs,
    logger: { error() {}, warn() {} },
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    notificationConfig: {
      enabled: true,
      timeZone: 'UTC',
      notifyOnReset: false,
      webhookEnabled: true,
      budget: {
        enabled: true,
        dailyUsd: 10,
        monthlyUsd: 100,
        warningPercent: 80
      },
      webhook: { url: 'https://hooks.example/hub-budget', retries: 0 }
    }
  });

  try {
    hub.ingest({
      deviceId: 'dev-a',
      updatedAt: new Date(currentMs).toISOString(),
      today: { totalTokens: 100_000, costUsd: 8.5 },
      month: { totalTokens: 500_000, costUsd: 25.0 }
    });
    await hub.flushNotifications();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.event, 'budget');
    assert.equal(calls[0].body.severity, 'warning');

    // Second ingest still in warning zone -> deduplicated.
    currentMs += 60_000;
    hub.ingest({
      deviceId: 'dev-a',
      updatedAt: new Date(currentMs).toISOString(),
      today: { totalTokens: 110_000, costUsd: 9.1 },
      month: { totalTokens: 510_000, costUsd: 25.6 }
    });
    await hub.flushNotifications();
    assert.equal(calls.length, 1);

    // Crossing 100% triggers exhausted once.
    currentMs += 60_000;
    hub.ingest({
      deviceId: 'dev-a',
      updatedAt: new Date(currentMs).toISOString(),
      today: { totalTokens: 140_000, costUsd: 11.2 },
      month: { totalTokens: 540_000, costUsd: 27.7 }
    });
    await hub.flushNotifications();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.severity, 'exhausted');

    const persisted = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    assert.ok(Object.keys(persisted.notifications.budget.notifiedCycles).length >= 2);
    assert.equal(hub.getNotificationHistory().items.length, 2);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('Node Hub POST /api/notifications/digest, sendNotificationDigest(), and periodic digest timer work and clean up on stop', async () => {
  const dataFile = tempDataFile();
  let currentMs = Date.parse('2026-12-24T22:55:00.000Z');
  const calls = [];
  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    now: () => currentMs,
    digestCheckIntervalMs: 20,
    logger: { error() {}, warn() {} },
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    notificationConfig: {
      enabled: true,
      timeZone: 'UTC',
      notifyOnReset: false,
      webhookEnabled: true,
      digest: { enabled: true, frequency: 'daily', hour: 23 },
      webhook: { url: 'https://hooks.example/hub-digest', retries: 0 }
    }
  });

  await hub.start();
  try {
    const { port } = hub.server.address();
    const origin = `http://127.0.0.1:${port}`;

    assert.equal((await fetch(`${origin}/api/notifications/digest`, { method: 'POST' })).status, 401);

    hub.ingest({
      deviceId: 'dev-a',
      updatedAt: new Date(currentMs).toISOString(),
      today: { totalTokens: 300_000, costUsd: 4.2 },
      month: { totalTokens: 1_500_000, costUsd: 21.0 }
    });

    // 1. HTTP POST /api/notifications/digest
    const httpRes = await fetch(`${origin}/api/notifications/digest`, {
      method: 'POST',
      headers: { authorization: 'Bearer shh' }
    });
    assert.equal(httpRes.status, 200);
    const httpBody = await httpRes.json();
    assert.equal(httpBody.ok, true);
    assert.equal(httpBody.report.today.totalTokens, 300_000);
    assert.equal(calls.length, 1);

    // 2. Direct Electron Host-mode method hub.sendNotificationDigest()
    const directRes = await hub.sendNotificationDigest({ frequency: 'weekly' });
    assert.equal(directRes.ok, true);
    assert.equal(directRes.report.frequency, 'weekly');
    assert.equal(calls.length, 2);

    // 3. Periodic timer fires once clock crosses 23:00 UTC and deduplicates thereafter.
    currentMs = Date.parse('2026-12-24T23:00:05.000Z');
    await waitFor(() => calls.length >= 3, 1500);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(calls.length, 3);
    const persisted = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    assert.equal(persisted.notifications.digest.lastSentKey, 'daily:2026-12-24');
    assert.equal(hub.getNotificationHistory().items.length, 3);
  } finally {
    await hub.stop();
  }

  // Verify timer is stopped after hub.stop(): advancing to next day produces zero calls.
  currentMs = Date.parse('2026-12-25T23:00:05.000Z');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(calls.length, 3);
  fs.rmSync(dataFile, { force: true });
});

test('Node Hub POST /api/telegram/setup-webhook and POST /api/telegram/webhook enforce secret token, chat allowlist, and commands', async () => {
  const dataFile = tempDataFile();
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  let currentMs = Date.parse('2026-12-24T12:00:00.000Z');
  const calls = [];

  const hub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: 'shh',
    dataFile,
    now: () => currentMs,
    logger: { error() {}, warn() {} },
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200 });
    },
    notificationConfig: {
      enabled: true,
      timeZone: 'UTC',
      notifyOnReset: true,
      telegramEnabled: true,
      telegram: { chatIds: ['123456789'], commandsEnabled: true }
    },
    notificationSecrets: {
      notifyTelegramBotToken: botToken
    }
  });

  await hub.start();
  try {
    const { port } = hub.server.address();
    const origin = `http://127.0.0.1:${port}`;

    assert.equal((await fetch(`${origin}/api/telegram/setup-webhook`, { method: 'POST' })).status, 401);

    const setupRes = await fetch(`${origin}/api/telegram/setup-webhook`, {
      method: 'POST',
      headers: { authorization: 'Bearer shh', 'x-forwarded-proto': 'https' }
    });
    assert.equal(setupRes.status, 200);
    const setupBody = await setupRes.json();
    assert.equal(setupBody.ok, true);
    assert.equal(calls.length, 2);
    const secretToken = calls[0].body.secret_token;
    assert.match(secretToken, /^[0-9a-f]{48}$/);
    assert.doesNotMatch(JSON.stringify(setupBody), new RegExp(`${secretToken}|123456789:AAH`));

    calls.length = 0;

    // Missing/wrong secret header rejected with 401.
    assert.equal((await fetch(`${origin}/api/telegram/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'bad' },
      body: '{}'
    })).status, 401);

    hub.ingest({
      deviceId: 'dev-a',
      updatedAt: new Date(currentMs).toISOString(),
      today: { totalTokens: 250_000, costUsd: 3.1 },
      limits: limitsSnapshot({
        updatedAt: new Date(currentMs).toISOString(),
        resetsAt: '2026-12-24T14:00:00.000Z',
        usedPercent: 70
      })
    });
    await hub.flushNotifications();

    const postWebhook = (update) => fetch(`${origin}/api/telegram/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secretToken },
      body: JSON.stringify(update)
    });

    // Unauthorized chat rejected.
    const unauth = await postWebhook({ message: { from: { id: 55555555 }, chat: { id: 55555555, type: 'private' }, text: '/status' } });
    assert.equal(unauth.status, 200);
    assert.deepEqual(await unauth.json(), { ok: true, handled: false });
    assert.equal(calls.length, 0);

    // /status + /today + /mute claude 2h
    assert.equal((await postWebhook({ message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: '/status' } })).status, 200);
    assert.equal((await postWebhook({ message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: '/today' } })).status, 200);
    assert.equal((await postWebhook({ message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: '/mute claude 2h' } })).status, 200);
    assert.equal(calls.length, 3);
    assert.match(calls[0].body.text, /Claude/);
    assert.match(calls[1].body.text, /250K/);

    // Claude reset is suppressed during the 2h mute window.
    currentMs += 60_000;
    hub.ingest({
      deviceId: 'dev-a',
      updatedAt: new Date(currentMs).toISOString(),
      limits: limitsSnapshot({
        updatedAt: new Date(currentMs).toISOString(),
        resetsAt: '2026-12-24T19:00:00.000Z',
        usedPercent: 0
      })
    });
    await hub.flushNotifications();
    assert.equal(calls.length, 3);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});
