'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');

function fakeState() {
  const map = new Map();
  const waitUntilPromises = [];
  let alarmMs = null;
  return {
    storage: {
      async get(key) { return map.get(key); },
      async put(key, value) { map.set(key, JSON.parse(JSON.stringify(value))); },
      async delete(key) { map.delete(key); },
      async getAlarm() { return alarmMs; },
      async setAlarm(ms) { alarmMs = typeof ms === 'number' ? ms : Date.parse(ms); },
      async deleteAlarm() { alarmMs = null; },
      async list({ prefix } = {}) {
        const out = new Map();
        for (const [key, value] of map) {
          if (!prefix || key.startsWith(prefix)) out.set(key, value);
        }
        return out;
      }
    },
    waitUntil(promise) {
      waitUntilPromises.push(promise);
    },
    get alarmMs() { return alarmMs; },
    map,
    waitUntilPromises
  };
}

async function createWorkerHub(env = { TOKEN_MONITOR_SECRET: 'shh' }, state = fakeState()) {
  const worker = await import(pathToFileURL(path.resolve(__dirname, '../../worker/src/index.js')).href);
  return { hub: new worker.HubDO(state, env), state };
}

function waitFor(predicate, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline) return reject(new Error('timed out waiting for Worker SSE event'));
      setTimeout(check, 10);
    };
    check();
  });
}

function collectSse(response, events) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  return (async () => {
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (frame.startsWith(':')) continue;
        const event = frame.match(/^event:\s*(.+)$/m)?.[1];
        const data = frame.match(/^data:\s*(.+)$/m)?.[1];
        if (event && data) events.push({ event, data: JSON.parse(data) });
      }
    }
  })();
}

function limitsSnapshot({ updatedAt, resetsAt, usedPercent, accountKey = 'sha256:shared-codex' }) {
  return {
    updatedAt,
    providers: [
      {
        provider: 'codex',
        accountKey,
        accountLabel: 'Plus',
        status: 'ok',
        source: 'rpc',
        updatedAt,
        windows: [
          {
            kind: 'session',
            label: '5-hour',
            usedPercent,
            remainingPercent: 100 - usedPercent,
            resetsAt
          }
        ]
      }
    ]
  };
}

function authedRequest(pathname, { method = 'GET', body, secret = 'shh', headers = {} } = {}) {
  return new Request(`https://hub.example${pathname}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(secret ? { authorization: `Bearer ${secret}` } : {}),
      ...headers
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
}

test('Worker /api/notifications enforces 503/401 auth, 409 stale_write, redacts secrets, and keeps keys outside dev:', async () => {
  // Missing TOKEN_MONITOR_SECRET refuses every notification endpoint with 503.
  const { hub: unconfiguredHub } = await createWorkerHub({ TOKEN_MONITOR_SECRET: '' });
  assert.equal((await unconfiguredHub.fetch(new Request('https://hub.example/api/notifications'))).status, 503);
  assert.equal((await unconfiguredHub.fetch(new Request('https://hub.example/api/notifications', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ config: {} })
  }))).status, 503);
  assert.equal((await unconfiguredHub.fetch(new Request('https://hub.example/api/notifications/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'webhook' })
  }))).status, 503);

  const { hub, state } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    TOKEN_MONITOR_EMAIL_API_KEY: 'worker-secret-email-key',
    TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN: 'worker-secret-webhook-tok',
    TOKEN_MONITOR_NOTIFY_ENABLED: '1',
    TOKEN_MONITOR_NOTIFY_WEBHOOK: '1',
    TOKEN_MONITOR_WEBHOOK_URL: 'https://hooks.env.example/reset'
  });

  // Unauthenticated and wrong-secret requests receive 401.
  assert.equal((await hub.fetch(new Request('https://hub.example/api/notifications'))).status, 401);
  assert.equal((await hub.fetch(authedRequest('/api/notifications', { secret: 'wrong' }))).status, 401);
  assert.equal((await hub.fetch(authedRequest('/api/notifications/test', {
    method: 'POST',
    secret: 'wrong',
    body: { channel: 'webhook' }
  }))).status, 401);

  // Initial GET reflects env fallback with secrets redacted.
  const initialRes = await hub.fetch(authedRequest('/api/notifications'));
  assert.equal(initialRes.status, 200);
  const initial = await initialRes.json();
  assert.equal(initial.ok, true);
  assert.equal(initial.updatedAt, '');
  assert.equal(initial.config.enabled, true);
  assert.equal(initial.config.webhook.url, 'https://hooks.env.example/reset');
  assert.deepEqual(initial.config.secretsConfigured, {
    smtpPassword: false,
    emailApiKey: true,
    telegramBotToken: false,
    webhookBearerToken: true
  });
  assert.doesNotMatch(JSON.stringify(initial), /worker-secret-/);

  // Invalid config payloads return 400.
  for (const badConfig of [undefined, null, 'bad', 123, []]) {
    const res = await hub.fetch(authedRequest('/api/notifications', {
      method: 'PUT',
      body: { config: badConfig, baseUpdatedAt: '' }
    }));
    assert.equal(res.status, 400);
  }

  // Valid PUT persists under notifications:config outside dev:.
  const firstRes = await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        notifyOnReset: true,
        emailEnabled: true,
        webhookEnabled: true,
        emailTransport: 'api',
        recipients: ['user1@example.com'],
        emailApi: {
          provider: 'resend',
          url: 'https://api.resend.com/emails',
          fromAddr: 'alerts@example.com'
        },
        webhook: {
          url: 'https://hooks.saved.example/reset'
        }
      }
    }
  }));
  assert.equal(firstRes.status, 200);
  const first = await firstRes.json();
  assert.notEqual(first.updatedAt, '');
  assert.equal(first.config.webhook.url, 'https://hooks.saved.example/reset');
  assert.deepEqual([...state.map.keys()], ['notifications:config']);
  assert.deepEqual(await hub.listDevices(), []);
  assert.doesNotMatch(JSON.stringify(state.map.get('notifications:config')), /worker-secret-/);

  // Stale PUT returns 409 stale_write with redacted current doc.
  const staleRes = await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: { baseUpdatedAt: '', config: { enabled: false } }
  }));
  assert.equal(staleRes.status, 409);
  const stale = await staleRes.json();
  assert.equal(stale.error, 'stale_write');
  assert.equal(stale.updatedAt, first.updatedAt);
  assert.equal(stale.config.secretsConfigured.emailApiKey, true);
  assert.doesNotMatch(JSON.stringify(stale), /worker-secret-/);

  // Updated PUT advances updatedAt strictly.
  const secondRes = await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: first.updatedAt,
      config: { ...first.config, recipients: ['user1@example.com', 'user2@example.com'] }
    }
  }));
  assert.equal(secondRes.status, 200);
  const second = await secondRes.json();
  assert.ok(second.updatedAt > first.updatedAt);
  assert.deepEqual(second.config.recipients, ['user1@example.com', 'user2@example.com']);
});

test('Worker POST /api/notifications/test exercises webhook, HTTP email API, and Telegram and refuses SMTP/invalid channels', async () => {
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const { hub } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    TOKEN_MONITOR_EMAIL_API_KEY: 're_worker_key',
    TOKEN_MONITOR_TELEGRAM_BOT_TOKEN: botToken,
    TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN: 'wh_worker_tok'
  });

  const calls = [];
  hub.fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers || {}, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, id: 'msg_1' }), { status: 200 });
  };

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        emailEnabled: true,
        telegramEnabled: true,
        webhookEnabled: true,
        emailTransport: 'api',
        recipients: ['team@example.com'],
        emailApi: {
          provider: 'resend',
          url: 'https://email-api.example/v1/emails',
          fromAddr: 'alerts@example.com'
        },
        telegram: {
          chatIds: ['123456789']
        },
        webhook: {
          url: 'https://hooks.example/worker-test'
        }
      }
    }
  }));

  const badChannel = await hub.fetch(authedRequest('/api/notifications/test', {
    method: 'POST',
    body: { channel: 'pager' }
  }));
  assert.equal(badChannel.status, 400);

  const whRes = await hub.fetch(authedRequest('/api/notifications/test', {
    method: 'POST',
    body: { channel: 'webhook' }
  }));
  assert.equal(whRes.status, 200);
  assert.equal((await whRes.json()).ok, true);

  const emailRes = await hub.fetch(authedRequest('/api/notifications/test', {
    method: 'POST',
    body: { channel: 'email' }
  }));
  assert.equal(emailRes.status, 200);
  assert.equal((await emailRes.json()).ok, true);

  const tgRes = await hub.fetch(authedRequest('/api/notifications/test', {
    method: 'POST',
    body: { channel: 'telegram', chatIds: ['-1001234567890'] }
  }));
  assert.equal(tgRes.status, 200);
  const tgBody = await tgRes.json();
  assert.equal(tgBody.ok, true);
  assert.equal(tgBody.sentCount, 1);
  assert.doesNotMatch(JSON.stringify(tgBody), /123456789:AAH/);

  assert.equal(calls.length, 3);
  assert.equal(calls[0].headers.Authorization, 'Bearer wh_worker_tok');
  assert.equal(calls[1].headers.Authorization, 'Bearer re_worker_key');
  assert.deepEqual(calls[1].body.bcc, ['team@example.com']);
  assert.equal(calls[2].url, `https://api.telegram.org/bot${botToken}/sendPhoto`);
  assert.equal(calls[2].body.chat_id, '-1001234567890');
  assert.match(calls[2].body.photo, /notification-banners\/quotapulse-green\.jpg$/);

  // Switching transport to SMTP on Worker reports cleanly that SMTP is unavailable.
  const current = await (await hub.fetch(authedRequest('/api/notifications'))).json();
  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: current.updatedAt,
      config: { ...current.config, emailTransport: 'smtp' }
    }
  }));
  const smtpRes = await hub.fetch(authedRequest('/api/notifications/test', {
    method: 'POST',
    body: { channel: 'email' }
  }));
  assert.equal(smtpRes.status, 200);
  const smtpBody = await smtpRes.json();
  assert.equal(smtpBody.ok, false);
  assert.match(smtpBody.error, /SMTP transport is unavailable/);
});

test('Worker POST /api/ingest triggers single reset delivery via fetch + waitUntil, broadcasts SSE limitReset, and retries on failure', async () => {
  const { hub, state } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    TOKEN_MONITOR_EMAIL_API_KEY: 're_live_key',
    TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN: 'wh_live_tok'
  });

  let shouldFail = false;
  const outbound = [];
  hub.fetchImpl = async (url, init = {}) => {
    outbound.push({ url: String(url), headers: init.headers || {}, body: JSON.parse(init.body) });
    if (shouldFail) {
      return new Response('temporary failure', { status: 503 });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        notifyOnReset: true,
        desktopEnabled: true,
        emailEnabled: true,
        webhookEnabled: true,
        emailTransport: 'api',
        recipients: ['alice@example.com', 'bob@example.com'],
        emailApi: {
          provider: 'resend',
          url: 'https://email.example/send',
          fromAddr: 'alerts@example.com',
          deliveryMode: 'bcc'
        },
        webhook: {
          url: 'https://hooks.example/reset',
          timeoutSeconds: 5,
          retries: 0
        }
      }
    }
  }));

  const abortA = new AbortController();
  const abortB = new AbortController();
  const sseResA = await hub.fetch(new Request('https://hub.example/api/stats/stream', {
    headers: { authorization: 'Bearer shh' },
    signal: abortA.signal
  }));
  const sseResB = await hub.fetch(new Request('https://hub.example/api/stats/stream', {
    headers: { authorization: 'Bearer shh' },
    signal: abortB.signal
  }));
  const eventsA = [];
  const eventsB = [];
  const pumpA = collectSse(sseResA, eventsA);
  const pumpB = collectSse(sseResB, eventsB);

  try {
    await waitFor(() => eventsA.length === 1 && eventsB.length === 1);

    const t0 = new Date(Date.now() - 60_000).toISOString();
    const t1 = new Date(Date.now() - 20_000).toISOString();
    const t2 = new Date(Date.now() - 10_000).toISOString();
    const t3 = new Date().toISOString();
    const reset1 = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const reset2 = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
    const reset3 = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();

    const ingest = (deviceId, updatedAt, resetsAt, usedPercent) => hub.fetch(authedRequest('/api/ingest', {
      method: 'POST',
      headers: { 'x-token-monitor-response': 'minimal' },
      body: {
        deviceId,
        updatedAt,
        limits: limitsSnapshot({ updatedAt, resetsAt, usedPercent })
      }
    }));

    // Baseline ingest from two devices.
    assert.equal((await ingest('macbook', t0, reset1, 80)).status, 200);
    assert.equal((await ingest('workstation', t0, reset1, 80)).status, 200);
    await hub.flushNotifications();
    assert.equal(outbound.length, 0);

    // Simultaneous post-reset ingests from both devices for the same shared account.
    const [rA, rB] = await Promise.all([
      ingest('macbook', t1, reset2, 0),
      ingest('workstation', t1, reset2, 1)
    ]);
    assert.equal(rA.status, 200);
    assert.equal(rB.status, 200);
    assert.ok(state.waitUntilPromises.length >= 1, 'HubDO must hand async dispatch promise to state.waitUntil');
    await hub.flushNotifications();

    await waitFor(() => (
      eventsA.some((entry) => entry.event === 'limitReset')
      && eventsB.some((entry) => entry.event === 'limitReset')
    ));

    const whCalls = outbound.filter((call) => call.url === 'https://hooks.example/reset');
    const emailCalls = outbound.filter((call) => call.url === 'https://email.example/send');
    assert.equal(whCalls.length, 1);
    assert.equal(emailCalls.length, 1);
    assert.deepEqual(emailCalls[0].body.to, ['alerts@example.com']);
    assert.deepEqual(emailCalls[0].body.bcc, ['alice@example.com', 'bob@example.com']);
    assert.equal(eventsA.filter((entry) => entry.event === 'limitReset').length, 1);
    assert.equal(eventsB.filter((entry) => entry.event === 'limitReset').length, 1);
    assert.equal(state.map.has('notifications:state'), true);
    assert.equal(Object.keys(state.map.get('notifications:state').notifiedCycles).length, 1);

    // Next reset fails initially -> stays unnotified -> retries on subsequent ingest.
    shouldFail = true;
    await ingest('macbook', t2, reset3, 0);
    await hub.flushNotifications();
    assert.equal(Object.keys(state.map.get('notifications:state').notifiedCycles).length, 1);

    shouldFail = false;
    await ingest('macbook', t3, reset3, 3);
    await hub.flushNotifications();
    assert.equal(Object.keys(state.map.get('notifications:state').notifiedCycles).length, 2);
  } finally {
    abortA.abort();
    abortB.abort();
    await Promise.all([pumpA, pumpB]);
  }
});

test('Worker /api/public/stats never reads notifications:* storage keys and never exposes recipients or reset metadata', async () => {
  const baseState = fakeState();
  let publicRequestInFlight = false;
  const guardedState = {
    storage: {
      async get(key) {
        if (publicRequestInFlight) {
          throw new Error(`/api/public/stats must never read storage key: ${key}`);
        }
        return baseState.storage.get(key);
      },
      async put(key, value) { return baseState.storage.put(key, value); },
      async delete(key) { return baseState.storage.delete(key); },
      async list(opts) { return baseState.storage.list(opts); }
    },
    waitUntil(p) { return baseState.waitUntil(p); }
  };

  const { hub } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    PUBLIC_STATS_ENABLED: '1',
    TOKEN_MONITOR_EMAIL_API_KEY: 'secret-email-key',
    TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN: 'secret-webhook-tok'
  }, guardedState);

  hub.fetchImpl = async () => new Response('ok', { status: 200 });

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        notifyOnReset: true,
        emailEnabled: true,
        webhookEnabled: true,
        emailTransport: 'api',
        recipients: ['top-secret-user@example.com'],
        emailApi: {
          provider: 'resend',
          url: 'https://api.resend.com/emails',
          fromAddr: 'alerts@private.example'
        },
        webhook: {
          url: 'https://hooks.private.example/secret'
        }
      }
    }
  }));

  const t0 = new Date(Date.now() - 30_000).toISOString();
  const t1 = new Date().toISOString();
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'macbook',
      updatedAt: t0,
      limits: limitsSnapshot({ updatedAt: t0, resetsAt: new Date(Date.now() + 3600_000).toISOString(), usedPercent: 60 })
    }
  }));
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'macbook',
      updatedAt: t1,
      limits: limitsSnapshot({ updatedAt: t1, resetsAt: new Date(Date.now() + 21600_000).toISOString(), usedPercent: 0 })
    }
  }));
  await hub.flushNotifications();

  assert.equal(baseState.map.has('notifications:config'), true);
  assert.equal(baseState.map.has('notifications:state'), true);

  publicRequestInFlight = true;
  const publicRes = await hub.fetch(new Request('https://hub.example/api/public/stats'));
  publicRequestInFlight = false;
  assert.equal(publicRes.status, 200);
  const publicPayload = await publicRes.json();
  const publicJson = JSON.stringify(publicPayload);
  assert.doesNotMatch(
    publicJson,
    /top-secret-user@example\.com|hooks\.private\.example|alerts@private\.example|secret-email-key|secret-webhook-tok|notifiedCycles|pendingEvents|notifications/i
  );
});

function delayedFakeState(delayMs = 15) {
  const base = fakeState();
  const pause = () => new Promise((resolve) => setTimeout(resolve, delayMs));
  return {
    storage: {
      async get(key) {
        await pause();
        return base.storage.get(key);
      },
      async put(key, value) {
        await pause();
        return base.storage.put(key, value);
      },
      async delete(key) {
        await pause();
        return base.storage.delete(key);
      },
      async list(opts) {
        await pause();
        return base.storage.list(opts);
      }
    },
    waitUntil(promise) { return base.waitUntil(promise); },
    map: base.map,
    waitUntilPromises: base.waitUntilPromises
  };
}

test('Worker concurrent POST /api/ingest serializes detector state with zero duplicate fan-out and zero state clobber', async () => {
  const state = delayedFakeState(15);
  const { hub } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    TOKEN_MONITOR_EMAIL_API_KEY: 're_conc_key',
    TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN: 'wh_conc_tok'
  }, state);

  const outbound = [];
  hub.fetchImpl = async (url, init = {}) => {
    outbound.push({ url: String(url), body: JSON.parse(init.body) });
    await new Promise((resolve) => setTimeout(resolve, 25));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        notifyOnReset: true,
        desktopEnabled: true,
        emailEnabled: true,
        webhookEnabled: true,
        emailTransport: 'api',
        recipients: ['ops@example.com'],
        emailApi: {
          provider: 'resend',
          url: 'https://email.example/send',
          fromAddr: 'alerts@example.com'
        },
        webhook: {
          url: 'https://hooks.example/reset',
          timeoutSeconds: 5,
          retries: 0
        }
      }
    }
  }));

  const t0 = new Date(Date.now() - 60_000).toISOString();
  const t1 = new Date(Date.now() - 20_000).toISOString();
  const t2 = new Date().toISOString();
  const reset1 = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const reset2 = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
  const reset3 = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();

  const claudeSnapshot = (updatedAt, resetsAt, usedPercent) => ({
    updatedAt,
    providers: [{
      provider: 'claude',
      accountKey: 'sha256:shared-claude',
      accountLabel: 'Pro',
      status: 'ok',
      source: 'oauth',
      updatedAt,
      windows: [{ kind: 'session', label: '5-hour', usedPercent, remainingPercent: 100 - usedPercent, resetsAt }]
    }]
  });

  const postIngest = (deviceId, updatedAt, limits) => hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: { deviceId, updatedAt, limits }
  }));

  // Seed baselines for both codex and claude.
  await postIngest('macbook', t0, limitsSnapshot({ updatedAt: t0, resetsAt: reset1, usedPercent: 80 }));
  await postIngest('workstation', t0, claudeSnapshot(t0, reset1, 75));
  await hub.flushNotifications();
  assert.equal(outbound.length, 0);

  // Part A: Two devices concurrently ingest the exact same codex account reset under async storage latency.
  const [res1, res2] = await Promise.all([
    postIngest('macbook', t1, limitsSnapshot({ updatedAt: t1, resetsAt: reset2, usedPercent: 0 })),
    postIngest('laptop-2', t1, limitsSnapshot({ updatedAt: t1, resetsAt: reset2, usedPercent: 1 }))
  ]);
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  await hub.flushNotifications();

  assert.equal(outbound.filter((c) => c.url === 'https://hooks.example/reset').length, 1);
  assert.equal(outbound.filter((c) => c.url === 'https://email.example/send').length, 1);

  // Part B: Two devices concurrently ingest resets for TWO DIFFERENT providers (codex + claude).
  outbound.length = 0;
  const [resCodex, resClaude] = await Promise.all([
    postIngest('macbook', t2, limitsSnapshot({ updatedAt: t2, resetsAt: reset3, usedPercent: 0 })),
    postIngest('workstation', t2, claudeSnapshot(t2, reset3, 0))
  ]);
  assert.equal(resCodex.status, 200);
  assert.equal(resClaude.status, 200);
  await hub.flushNotifications();

  const webhookProviders = outbound
    .filter((c) => c.url === 'https://hooks.example/reset')
    .map((c) => c.body.provider)
    .sort();
  assert.deepEqual(webhookProviders, ['claude', 'codex']);
  assert.equal(outbound.filter((c) => c.url === 'https://email.example/send').length, 2);

  const finalState = state.map.get('notifications:state');
  assert.equal(Object.keys(finalState.notifiedCycles).length, 3);
  assert.deepEqual(finalState.pendingEvents, {});
  assert.equal(Object.keys(finalState.windows).length, 2);
});

test('Worker concurrent PUT /api/notifications with the same baseUpdatedAt strictly yields one 200 and one 409 stale_write', async () => {
  const state = delayedFakeState(15);
  const { hub } = await createWorkerHub({ TOKEN_MONITOR_SECRET: 'shh' }, state);

  const put = (baseUpdatedAt, recipients) => hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt,
      config: { enabled: true, recipients }
    }
  }));

  // First pair racing on initial empty document.
  const [firstA, firstB] = await Promise.all([
    put('', ['a@example.com']),
    put('', ['b@example.com'])
  ]);
  const initialStatuses = [firstA.status, firstB.status].sort((a, b) => a - b);
  assert.deepEqual(initialStatuses, [200, 409]);

  const winnerBody = firstA.status === 200 ? await firstA.json() : await firstB.json();
  const loserBody = firstA.status === 409 ? await firstA.json() : await firstB.json();
  assert.equal(loserBody.error, 'stale_write');
  assert.equal(loserBody.updatedAt, winnerBody.updatedAt);

  // Second pair racing on the same non-empty baseUpdatedAt.
  const [secondA, secondB] = await Promise.all([
    put(winnerBody.updatedAt, ['c@example.com']),
    put(winnerBody.updatedAt, ['d@example.com'])
  ]);
  const secondStatuses = [secondA.status, secondB.status].sort((a, b) => a - b);
  assert.deepEqual(secondStatuses, [200, 409]);
});

test('Worker partial multi-channel failure retries only the failed channel on subsequent ingest without duplicating email', async () => {
  const { hub, state } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    TOKEN_MONITOR_EMAIL_API_KEY: 're_partial_worker_key'
  });

  let webhookShouldFail = true;
  let emailCalls = 0;
  let webhookCalls = 0;
  hub.fetchImpl = async (url) => {
    if (String(url).includes('/emails')) {
      emailCalls += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    webhookCalls += 1;
    if (webhookShouldFail) {
      return new Response('upstream error', { status: 503 });
    }
    return new Response('ok', { status: 200 });
  };

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        notifyOnReset: true,
        desktopEnabled: false,
        emailEnabled: true,
        webhookEnabled: true,
        emailTransport: 'api',
        recipients: ['alice@example.com'],
        emailApi: {
          provider: 'resend',
          url: 'https://email.example/emails',
          fromAddr: 'alerts@example.com'
        },
        webhook: {
          url: 'https://hooks.example/reset',
          timeoutSeconds: 5,
          retries: 0
        }
      }
    }
  }));

  const t0 = new Date(Date.now() - 60_000).toISOString();
  const t1 = new Date(Date.now() - 20_000).toISOString();
  const t2 = new Date(Date.now() - 10_000).toISOString();
  const t3 = new Date().toISOString();
  const reset1 = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const reset2 = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();

  const ingest = (updatedAt, resetsAt, usedPercent) => hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: { deviceId: 'macbook', updatedAt, limits: limitsSnapshot({ updatedAt, resetsAt, usedPercent }) }
  }));

  await ingest(t0, reset1, 80);

  // Poll 1: email succeeds, webhook fails.
  await ingest(t1, reset2, 0);
  await hub.flushNotifications();

  assert.equal(emailCalls, 1);
  assert.equal(webhookCalls, 1);
  const partialState = state.map.get('notifications:state');
  assert.deepEqual(partialState.notifiedCycles, {});
  const pendingList = Object.values(partialState.pendingEvents);
  assert.equal(pendingList.length, 1);
  assert.deepEqual(pendingList[0].deliveredChannels, { email: true });

  // Poll 2: webhook recovers; only webhook retries, email is NOT re-sent.
  webhookShouldFail = false;
  await ingest(t2, reset2, 2);
  await hub.flushNotifications();

  assert.equal(emailCalls, 1, 'email must not duplicate on retry');
  assert.equal(webhookCalls, 2, 'webhook must retry on poll 2');
  const completeState = state.map.get('notifications:state');
  assert.equal(Object.keys(completeState.notifiedCycles).length, 1);
  assert.deepEqual(completeState.pendingEvents, {});

  // Poll 3: nothing fires again.
  await ingest(t3, reset2, 5);
  await hub.flushNotifications();
  assert.equal(emailCalls, 1);
  assert.equal(webhookCalls, 2);
});

test('Worker PUT /api/notifications validates malformed URLs/emails with 400 and broadcasts SSE notifications while public stats stay clean', async () => {
  const { hub } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    PUBLIC_STATS_ENABLED: '1',
    TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN: 'worker-super-secret'
  });

  const abort = new AbortController();
  const sseRes = await hub.fetch(new Request('https://hub.example/api/stats/stream', {
    headers: { authorization: 'Bearer shh' },
    signal: abort.signal
  }));
  const sseEvents = [];
  const pump = collectSse(sseRes, sseEvents);

  try {
    await waitFor(() => sseEvents.length === 1);
    sseEvents.length = 0;

    // Malformed webhook URL, metadata host, and invalid recipient must return 400 with errors.
    const badUrl = await hub.fetch(authedRequest('/api/notifications', {
      method: 'PUT',
      body: {
        baseUpdatedAt: '',
        config: { enabled: true, webhookEnabled: true, webhook: { url: 'javascript:alert(1)' } }
      }
    }));
    assert.equal(badUrl.status, 400);
    const badUrlBody = await badUrl.json();
    assert.equal(badUrlBody.error, 'bad_request');
    assert.ok(Array.isArray(badUrlBody.errors) && badUrlBody.errors.length >= 1);

    const badMeta = await hub.fetch(authedRequest('/api/notifications', {
      method: 'PUT',
      body: {
        baseUpdatedAt: '',
        config: { enabled: true, webhookEnabled: true, webhook: { url: 'http://169.254.169.254/latest' } }
      }
    }));
    assert.equal(badMeta.status, 400);

    const badEmail = await hub.fetch(authedRequest('/api/notifications', {
      method: 'PUT',
      body: {
        baseUpdatedAt: '',
        config: { enabled: true, recipients: ['not-valid-email'] }
      }
    }));
    assert.equal(badEmail.status, 400);
    const badEmailBody = await badEmail.json();
    assert.ok(badEmailBody.errors.some((entry) => entry.field === 'recipients'));

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(sseEvents.filter((entry) => entry.event === 'notifications').length, 0);

    // Valid write broadcasts authenticated SSE `event: notifications` with redacted secrets.
    const okRes = await hub.fetch(authedRequest('/api/notifications', {
      method: 'PUT',
      body: {
        baseUpdatedAt: '',
        config: {
          enabled: true,
          notifyOnReset: true,
          webhookEnabled: true,
          recipients: ['alice@example.com'],
          webhook: { url: 'https://hooks.example/worker-valid' }
        }
      }
    }));
    assert.equal(okRes.status, 200);
    const saved = await okRes.json();

    await waitFor(() => sseEvents.some((entry) => entry.event === 'notifications'));
    const notifyFrames = sseEvents.filter((entry) => entry.event === 'notifications');
    assert.equal(notifyFrames.length, 1);
    assert.equal(notifyFrames[0].data.type, 'notifications');
    assert.equal(notifyFrames[0].data.updatedAt, saved.updatedAt);
    assert.equal(notifyFrames[0].data.config.webhook.url, 'https://hooks.example/worker-valid');
    assert.equal(notifyFrames[0].data.config.secretsConfigured.webhookBearerToken, true);
    assert.doesNotMatch(JSON.stringify(notifyFrames[0].data), /worker-super-secret/);

    // /api/public/stats remains completely unaffected.
    const publicRes = await hub.fetch(new Request('https://hub.example/api/public/stats'));
    assert.equal(publicRes.status, 200);
    const publicJson = JSON.stringify(await publicRes.json());
    assert.doesNotMatch(publicJson, /alice@example\.com|hooks\.example|worker-super-secret|notifications/i);
  } finally {
    abort.abort();
    await pump;
  }
});

test('Worker all-channels-off marks cycles notified immediately so DO restart does not re-emit SSE', async () => {
  const sharedState = fakeState();
  const env = { TOKEN_MONITOR_SECRET: 'shh' };
  const { hub: hub1 } = await createWorkerHub(env, sharedState);

  await hub1.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        notifyOnReset: true,
        desktopEnabled: false,
        emailEnabled: false,
        webhookEnabled: false
      }
    }
  }));

  const t0 = new Date(Date.now() - 40_000).toISOString();
  const t1 = new Date(Date.now() - 20_000).toISOString();
  const t2 = new Date().toISOString();
  const reset1 = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const reset2 = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();

  await hub1.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: { deviceId: 'macbook', updatedAt: t0, limits: limitsSnapshot({ updatedAt: t0, resetsAt: reset1, usedPercent: 70 }) }
  }));
  await hub1.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: { deviceId: 'macbook', updatedAt: t1, limits: limitsSnapshot({ updatedAt: t1, resetsAt: reset2, usedPercent: 0 }) }
  }));

  const savedState = sharedState.map.get('notifications:state');
  assert.equal(Object.keys(savedState.notifiedCycles).length, 1);
  assert.deepEqual(savedState.pendingEvents, {});

  // Simulate Durable Object eviction/restart with a fresh HubDO instance on the same storage.
  const { hub: hub2 } = await createWorkerHub(env, sharedState);
  const abort = new AbortController();
  const sseRes = await hub2.fetch(new Request('https://hub.example/api/stats/stream', {
    headers: { authorization: 'Bearer shh' },
    signal: abort.signal
  }));
  const sseEvents = [];
  const pump = collectSse(sseRes, sseEvents);

  try {
    await waitFor(() => sseEvents.length === 1);
    sseEvents.length = 0;

    await hub2.fetch(authedRequest('/api/ingest', {
      method: 'POST',
      headers: { 'x-token-monitor-response': 'minimal' },
      body: { deviceId: 'macbook', updatedAt: t2, limits: limitsSnapshot({ updatedAt: t2, resetsAt: reset2, usedPercent: 4 }) }
    }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(sseEvents.filter((entry) => entry.event === 'limitReset').length, 0);
  } finally {
    abort.abort();
    await pump;
  }
});

test('Worker Telegram-only configuration dispatches reset alerts via fetch + waitUntil and keeps token out of DO storage and public stats', async () => {
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const { hub, state } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    PUBLIC_STATS_ENABLED: '1',
    TOKEN_MONITOR_TELEGRAM_BOT_TOKEN: botToken
  });

  const outbound = [];
  hub.fetchImpl = async (url, init = {}) => {
    outbound.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { status: 200 });
  };

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        notifyOnReset: true,
        desktopEnabled: false,
        emailEnabled: false,
        telegramEnabled: true,
        webhookEnabled: false,
        telegram: {
          chatIds: ['-1001234567890'],
          disableNotification: true
        }
      }
    }
  }));

  const t0 = new Date(Date.now() - 30_000).toISOString();
  const t1 = new Date().toISOString();
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: { deviceId: 'macbook', updatedAt: t0, limits: limitsSnapshot({ updatedAt: t0, resetsAt: new Date(Date.now() + 3600_000).toISOString(), usedPercent: 70 }) }
  }));
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: { deviceId: 'macbook', updatedAt: t1, limits: limitsSnapshot({ updatedAt: t1, resetsAt: new Date(Date.now() + 21600_000).toISOString(), usedPercent: 0 }) }
  }));
  assert.ok(state.waitUntilPromises.length >= 1);
  await hub.flushNotifications();

  assert.equal(outbound.length, 1);
  assert.equal(outbound[0].url, `https://api.telegram.org/bot${botToken}/sendPhoto`);
  assert.equal(outbound[0].body.chat_id, '-1001234567890');
  assert.equal(outbound[0].body.disable_notification, true);
  assert.match(outbound[0].body.photo, /notification-banners\/codex-green\.jpg$/);

  assert.doesNotMatch(JSON.stringify([...state.map.entries()]), /123456789:AAH/);
  const publicRes = await hub.fetch(new Request('https://hub.example/api/public/stats'));
  assert.equal(publicRes.status, 200);
  assert.doesNotMatch(JSON.stringify(await publicRes.json()), /123456789:AAH|-1001234567890|telegram/i);
});

test('Worker dispatches threshold and pre-reset alerts via Telegram when configured', async () => {
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const { hub } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    TOKEN_MONITOR_TELEGRAM_BOT_TOKEN: botToken
  });

  const outbound = [];
  hub.fetchImpl = async (url, init = {}) => {
    outbound.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 8 } }), { status: 200 });
  };

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        notifyOnReset: false,
        notifyOnThreshold: true,
        usageThresholds: [80, 100],
        notifyOnPreReset: true,
        preResetMinutes: 15,
        preResetMinRemainingPercent: 0,
        desktopEnabled: false,
        emailEnabled: false,
        telegramEnabled: true,
        webhookEnabled: false,
        telegram: { chatIds: ['-1001234567890'] }
      }
    }
  }));

  const t0 = new Date(Date.now() - 60_000).toISOString();
  const t1 = new Date().toISOString();
  const resetsSoon = new Date(Date.now() + 10 * 60_000).toISOString();

  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: { deviceId: 'macbook', updatedAt: t0, limits: limitsSnapshot({ updatedAt: t0, resetsAt: resetsSoon, usedPercent: 50 }) }
  }));
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: { deviceId: 'macbook', updatedAt: t1, limits: limitsSnapshot({ updatedAt: t1, resetsAt: resetsSoon, usedPercent: 85 }) }
  }));
  await hub.flushNotifications();

  assert.equal(outbound.length, 2);
  const captions = outbound.map((entry) => entry.body.caption);
  assert.ok(captions.some((caption) => /reached 80%/.test(caption)));
  assert.ok(captions.some((caption) => /resets in \d+m/.test(caption)));
});

test('Worker Durable Object alarm dispatches offline pre-reset and reset Telegram alerts without duplicating when the PC wakes up', async () => {
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const { hub, state } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    TOKEN_MONITOR_TELEGRAM_BOT_TOKEN: botToken
  });

  let currentMs = Date.parse('2026-12-24T10:00:00.000Z');
  hub.now = () => currentMs;

  const outbound = [];
  hub.fetchImpl = async (url, init = {}) => {
    outbound.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: { message_id: outbound.length } }), { status: 200 });
  };

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        timeZone: 'Asia/Dhaka',
        notifyOnReset: true,
        notifyOnPreReset: true,
        preResetMinutes: 15,
        preResetMinRemainingPercent: 10,
        desktopEnabled: false,
        emailEnabled: false,
        telegramEnabled: true,
        webhookEnabled: false,
        telegram: { chatIds: ['2083285237'] }
      }
    }
  }));

  const resetsAt = '2026-12-24T12:00:00.000Z';
  const resetsAtMs = Date.parse(resetsAt);
  const unusedResetsAt = '2026-12-24T11:00:00.000Z';

  // PC ingests active Codex window (84% used, 16% left) + untouched Claude window (0% used), then turns off.
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'laptop',
      updatedAt: new Date(currentMs).toISOString(),
      limits: {
        updatedAt: new Date(currentMs).toISOString(),
        providers: [
          {
            provider: 'codex',
            accountKey: 'sha256:sushmoy-codex',
            accountEmail: 'sushmoy@example.com',
            accountLabel: 'Plus',
            status: 'ok',
            updatedAt: new Date(currentMs).toISOString(),
            windows: [
              { kind: 'session', label: '5-hour', usedPercent: 84, remainingPercent: 16, resetsAt }
            ]
          },
          {
            provider: 'claude',
            accountKey: 'sha256:sushmoy-claude',
            accountLabel: 'Pro',
            status: 'ok',
            updatedAt: new Date(currentMs).toISOString(),
            windows: [
              { kind: 'session', label: '5-hour', usedPercent: 0, remainingPercent: 100, resetsAt: unusedResetsAt }
            ]
          }
        ]
      }
    }
  }));

  // Alarm should ignore untouched 0% Claude window and schedule at Codex pre-reset (11:45:00Z).
  assert.equal(state.alarmMs, resetsAtMs - 15 * 60_000);
  assert.equal(outbound.length, 0);

  // 1. PC is OFF — Cloudflare wakes HubDO at 11:45:00Z for pre-reset reminder.
  currentMs = state.alarmMs;
  await hub.alarm();
  assert.equal(outbound.length, 1);
  assert.match(outbound[0].body.photo, /notification-banners\/codex-yellow\.jpg$/);
  assert.match(outbound[0].body.caption, /sushmoy@example\.com/);
  assert.match(outbound[0].body.caption, /resets in 15m/);
  assert.match(outbound[0].body.caption, /GMT\+6/);
  // Next alarm automatically advances to scheduled reset (12:00:05Z).
  assert.equal(state.alarmMs, resetsAtMs + 5_000);

  // 2. PC is STILL OFF — Cloudflare wakes HubDO at 12:00:05Z for scheduled quota reset.
  currentMs = state.alarmMs;
  await hub.alarm();
  assert.equal(outbound.length, 2);
  assert.match(outbound[1].body.photo, /notification-banners\/codex-green\.jpg$/);
  assert.match(outbound[1].body.caption, /sushmoy@example\.com/);
  assert.match(outbound[1].body.caption, /quota reset/i);
  assert.match(outbound[1].body.caption, /84% -&gt; 0% used/);
  // No more future windows -> alarm cleared.
  assert.equal(state.alarmMs, null);

  // 3. PC turns back ON 20 minutes later and ingests the new rolled window (17:00:00Z, 0% used).
  currentMs = resetsAtMs + 20 * 60_000;
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'laptop',
      updatedAt: new Date(currentMs).toISOString(),
      limits: {
        updatedAt: new Date(currentMs).toISOString(),
        providers: [
          {
            provider: 'codex',
            accountKey: 'sha256:sushmoy-codex',
            accountEmail: 'sushmoy@example.com',
            accountLabel: 'Plus',
            status: 'ok',
            updatedAt: new Date(currentMs).toISOString(),
            windows: [
              { kind: 'session', label: '5-hour', usedPercent: 0, remainingPercent: 100, resetsAt: '2026-12-24T17:00:00.000Z' }
            ]
          }
        ]
      }
    }
  }));
  await hub.flushNotifications();

  // Zero duplicate reset alerts!
  assert.equal(outbound.length, 2);
});

test('Worker Durable Object offline alarm still schedules and fires after a prior online reset on the same window', async () => {
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const { hub, state } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    TOKEN_MONITOR_TELEGRAM_BOT_TOKEN: botToken
  });

  let currentMs = Date.parse('2026-12-24T10:00:00.000Z');
  hub.now = () => currentMs;

  const outbound = [];
  hub.fetchImpl = async (url, init = {}) => {
    outbound.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: { message_id: outbound.length } }), { status: 200 });
  };

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        timeZone: 'Asia/Dhaka',
        notifyOnReset: true,
        notifyOnPreReset: false,
        desktopEnabled: false,
        emailEnabled: false,
        telegramEnabled: true,
        webhookEnabled: false,
        telegram: { chatIds: ['2083285237'] }
      }
    }
  }));

  const t1 = '2026-12-24T11:47:00.000Z';
  const t2 = '2026-12-24T16:47:00.000Z';
  const t3 = '2026-12-24T21:47:00.000Z';
  const t2Ms = Date.parse(t2);

  const postCodex = async (usedPercent, resetsAt) => {
    await hub.fetch(authedRequest('/api/ingest', {
      method: 'POST',
      headers: { 'x-token-monitor-response': 'minimal' },
      body: {
        deviceId: 'pc',
        updatedAt: new Date(currentMs).toISOString(),
        limits: {
          updatedAt: new Date(currentMs).toISOString(),
          providers: [
            {
              provider: 'codex',
              accountKey: 'sha256:codex-1',
              accountEmail: 'user@example.com',
              accountLabel: 'Plus',
              status: 'ok',
              updatedAt: new Date(currentMs).toISOString(),
              windows: [
                { kind: 'session', label: '5-hour', usedPercent, remainingPercent: 100 - usedPercent, resetsAt }
              ]
            }
          ]
        }
      }
    }));
    await hub.flushNotifications();
  };

  // 1. PC is ON and uses Codex before T1.
  await postCodex(60, t1);
  assert.equal(outbound.length, 0);

  // 2. T1 arrives while PC is ON -> Case-2 online reset fires and records `...@T2` in notifiedCycles.
  currentMs = Date.parse('2026-12-24T11:47:30.000Z');
  await postCodex(0, t2);
  assert.equal(outbound.length, 1);

  // 3. User works during T2 cycle (35% used) and turns PC OFF before T2.
  currentMs = Date.parse('2026-12-24T14:30:00.000Z');
  await postCodex(35, t2);
  assert.equal(outbound.length, 1);
  // Regression check: alarm MUST be armed for T2 + 5s (not suppressed by Case-2's `@T2` key!).
  assert.equal(state.alarmMs, t2Ms + 5_000);

  // 4. PC is OFF at T2 + 5s -> Cloudflare DO alarm fires offline reset alert!
  currentMs = state.alarmMs;
  await hub.alarm();
  assert.equal(outbound.length, 2);
  assert.match(outbound[1].body.caption, /35% -&gt; 0% used/);
  assert.equal(state.alarmMs, null);

  // 5. PC wakes up later with rolled T3 window -> zero duplicate alert!
  currentMs = Date.parse('2026-12-24T18:00:00.000Z');
  await postCodex(0, t3);
  assert.equal(outbound.length, 2);
});

test('Worker dispatches independent alerts and offline DO alarms for both Antigravity 5-hour and weekly windows', async () => {
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const { hub, state } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    TOKEN_MONITOR_TELEGRAM_BOT_TOKEN: botToken
  });

  let currentMs = Date.parse('2026-12-25T13:00:00.000Z');
  hub.now = () => currentMs;

  const outbound = [];
  hub.fetchImpl = async (url, init = {}) => {
    outbound.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: { message_id: outbound.length } }), { status: 200 });
  };

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        timeZone: 'Asia/Dhaka',
        notifyOnReset: true,
        notifyOnThreshold: true,
        usageThresholds: [80, 100],
        desktopEnabled: false,
        emailEnabled: false,
        telegramEnabled: true,
        webhookEnabled: false,
        telegram: { chatIds: ['2083285237'] }
      }
    }
  }));

  const fiveHourReset = '2026-12-25T17:52:00.000Z';
  const weeklyReset = '2026-12-30T21:03:00.000Z';
  const fiveHourResetMs = Date.parse(fiveHourReset);
  const weeklyResetMs = Date.parse(weeklyReset);

  const postAg = async (gemini5hUsed, geminiWeeklyUsed, claudeWeeklyUsed) => {
    await hub.fetch(authedRequest('/api/ingest', {
      method: 'POST',
      headers: { 'x-token-monitor-response': 'minimal' },
      body: {
        deviceId: 'pc',
        updatedAt: new Date(currentMs).toISOString(),
        limits: {
          updatedAt: new Date(currentMs).toISOString(),
          providers: [
            {
              provider: 'antigravity',
              accountKey: 'sha256:ag-1',
              accountEmail: 'ag1@example.com',
              accountLabel: 'Pro',
              status: 'ok',
              updatedAt: new Date(currentMs).toISOString(),
              windows: [
                { kind: 'session', label: 'Gemini 5-hour', usedPercent: gemini5hUsed, remainingPercent: 100 - gemini5hUsed, resetsAt: fiveHourReset },
                { kind: 'weekly', label: 'Gemini weekly', usedPercent: geminiWeeklyUsed, remainingPercent: 100 - geminiWeeklyUsed, resetsAt: weeklyReset },
                { kind: 'weekly', label: 'Claude/GPT weekly', usedPercent: claudeWeeklyUsed, remainingPercent: 100 - claudeWeeklyUsed, resetsAt: weeklyReset }
              ]
            }
          ]
        }
      }
    }));
    await hub.flushNotifications();
  };

  // Seed baseline -> next offline alarm schedules at the earlier 5-hour reset.
  await postAg(20, 40, 50);
  assert.equal(outbound.length, 0);
  assert.equal(state.alarmMs, fiveHourResetMs + 5_000);

  // Crossing 80% on Gemini weekly fires a weekly threshold alert independently of 5-hour.
  currentMs += 60_000;
  await postAg(30, 82, 50);
  assert.equal(outbound.length, 1);
  assert.match(outbound[0].body.caption, /Gemini weekly/);
  assert.match(outbound[0].body.caption, /80%/);

  // PC goes OFF -> 5-hour offline alarm fires first, then advances alarm to weekly reset 5 days later.
  currentMs = state.alarmMs;
  await hub.alarm();
  assert.equal(outbound.length, 2);
  assert.match(outbound[1].body.caption, /Gemini 5-hour/);
  assert.equal(state.alarmMs, weeklyResetMs + 5_000);

  // PC stays OFF until weekly reset -> weekly offline alarms fire for both Gemini weekly & Claude/GPT weekly!
  currentMs = state.alarmMs;
  await hub.alarm();
  assert.equal(outbound.length, 4);
  const weeklyCaptions = outbound.slice(2).map((item) => item.body.caption).join('\n');
  assert.match(weeklyCaptions, /Gemini weekly/);
  assert.match(weeklyCaptions, /Claude\/GPT weekly/);
  assert.equal(state.alarmMs, null);
});

test('Worker Durable Object alarm retries failed offline Telegram delivery on the next alarm tick', async () => {
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const { hub, state } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    TOKEN_MONITOR_TELEGRAM_BOT_TOKEN: botToken
  });

  let currentMs = Date.parse('2026-12-24T10:00:00.000Z');
  hub.now = () => currentMs;

  let attempts = 0;
  hub.fetchImpl = async () => {
    attempts += 1;
    if (attempts === 1) return new Response('bad gateway', { status: 502 });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
  };

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        notifyOnReset: true,
        notifyOnPreReset: false,
        desktopEnabled: false,
        emailEnabled: false,
        telegramEnabled: true,
        webhookEnabled: false,
        telegram: { chatIds: ['2083285237'] }
      }
    }
  }));

  const resetsAt = '2026-12-24T11:00:00.000Z';
  const resetsAtMs = Date.parse(resetsAt);
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'laptop',
      updatedAt: new Date(currentMs).toISOString(),
      limits: limitsSnapshot({ updatedAt: new Date(currentMs).toISOString(), resetsAt, usedPercent: 90 })
    }
  }));

  assert.equal(state.alarmMs, resetsAtMs + 5_000);

  // First alarm fires -> Telegram 502 -> retry alarm scheduled 60s later.
  currentMs = state.alarmMs;
  await hub.alarm();
  assert.equal(attempts, 1);
  assert.equal(state.alarmMs, currentMs + 60_000);

  // Second alarm fires -> retry succeeds -> alarm cleared.
  currentMs = state.alarmMs;
  await hub.alarm();
  assert.equal(attempts, 2);
  assert.equal(state.alarmMs, null);
});

test('Worker persists Bangla language, custom status colors, and logo toggle and uses them in offline alarm alerts', async () => {
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const { hub, state } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    TOKEN_MONITOR_TELEGRAM_BOT_TOKEN: botToken
  });

  let currentMs = Date.parse('2026-12-24T10:00:00.000Z');
  hub.now = () => currentMs;

  const outbound = [];
  hub.fetchImpl = async (url, init = {}) => {
    outbound.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: { message_id: outbound.length } }), { status: 200 });
  };

  const putRes = await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        timeZone: 'Asia/Dhaka',
        language: 'bn',
        includeLogo: true,
        statusColors: { reset: 'blue', warning: 'orange', exhausted: 'red' },
        notifyOnReset: true,
        notifyOnPreReset: false,
        desktopEnabled: false,
        emailEnabled: false,
        telegramEnabled: true,
        webhookEnabled: false,
        telegram: { chatIds: ['2083285237'] }
      }
    }
  }));
  assert.equal(putRes.status, 200);
  const saved = await putRes.json();
  assert.equal(saved.config.language, 'bn');
  assert.equal(saved.config.includeLogo, true);
  assert.deepEqual(saved.config.statusColors, { reset: 'blue', warning: 'orange', exhausted: 'red' });

  const resetsAt = '2026-12-24T11:00:00.000Z';
  const resetsAtMs = Date.parse(resetsAt);
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'laptop',
      updatedAt: new Date(currentMs).toISOString(),
      limits: {
        updatedAt: new Date(currentMs).toISOString(),
        providers: [
          {
            provider: 'antigravity',
            accountKey: 'sha256:sushmoy-ag',
            accountEmail: 'sushmoynandiagy@gmail.com',
            accountLabel: 'Pro',
            status: 'ok',
            updatedAt: new Date(currentMs).toISOString(),
            windows: [
              { kind: 'session', label: 'Gemini 5-hour', usedPercent: 100, remainingPercent: 0, resetsAt }
            ]
          }
        ]
      }
    }
  }));

  assert.equal(state.alarmMs, resetsAtMs + 5_000);
  currentMs = state.alarmMs;
  await hub.alarm();
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0].url, `https://api.telegram.org/bot${botToken}/sendPhoto`);
  assert.match(outbound[0].body.photo, /notification-banners\/antigravity-blue\.jpg$/);
  assert.match(outbound[0].body.caption, /🔵/);
  assert.match(outbound[0].body.caption, /কোটা রিসেট হয়েছে!/);
  assert.match(outbound[0].body.caption, /sushmoynandiagy@gmail\.com/);
});

test('Worker GET /, HEAD /, and GET /manifest.webmanifest serve static PWA shell with zero secrets or private data', async () => {
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const { hub } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'super-secret-hub-key',
    TOKEN_MONITOR_TELEGRAM_BOT_TOKEN: botToken,
    TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN: 'super-secret-wh-bearer',
    PUBLIC_STATS_ENABLED: '1'
  });

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    secret: 'super-secret-hub-key',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        recipients: ['private-person@example.com'],
        telegram: { chatIds: ['987654321'] }
      }
    }
  }));
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    secret: 'super-secret-hub-key',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'secret-laptop-id',
      updatedAt: new Date().toISOString(),
      today: { totalTokens: 123456, costUsd: 9.87 },
      limits: {
        updatedAt: new Date().toISOString(),
        providers: [{
          provider: 'claude',
          accountEmail: 'hidden-account@example.com',
          status: 'ok',
          windows: [{ kind: 'session', label: '5-hour', usedPercent: 40, remainingPercent: 60 }]
        }]
      }
    }
  }));

  const rootRes = await hub.fetch(new Request('https://hub.example/'));
  assert.equal(rootRes.status, 200);
  assert.equal(rootRes.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(rootRes.headers.get('cache-control'), 'no-store');
  const html = await rootRes.text();
  assert.match(html, /<!DOCTYPE html>/i);
  assert.match(html, /manifest\.webmanifest/);
  assert.doesNotMatch(
    html,
    /super-secret-hub-key|123456789:AAH|super-secret-wh-bearer|private-person@example\.com|987654321|secret-laptop-id|hidden-account@example\.com/
  );

  const headRes = await hub.fetch(new Request('https://hub.example/', { method: 'HEAD' }));
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(await headRes.text(), '');

  const manifestRes = await hub.fetch(new Request('https://hub.example/manifest.webmanifest'));
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
  const manifestRaw = await manifestRes.text();
  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 1);
  assert.doesNotMatch(
    manifestRaw,
    /super-secret-hub-key|123456789:AAH|super-secret-wh-bearer|private-person@example\.com|secret-laptop-id/
  );

  // Even when TOKEN_MONITOR_SECRET is unset, static shell remains accessible while data endpoints return 503.
  const { hub: unconfiguredHub } = await createWorkerHub({ TOKEN_MONITOR_SECRET: '' });
  assert.equal((await unconfiguredHub.fetch(new Request('https://hub.example/'))).status, 200);
  assert.equal((await unconfiguredHub.fetch(new Request('https://hub.example/manifest.webmanifest'))).status, 200);
  assert.equal((await unconfiguredHub.fetch(new Request('https://hub.example/api/notifications/history'))).status, 503);
  assert.equal((await unconfiguredHub.fetch(new Request('https://hub.example/api/notifications/digest', { method: 'POST' }))).status, 503);
  assert.equal((await unconfiguredHub.fetch(new Request('https://hub.example/api/telegram/setup-webhook', { method: 'POST' }))).status, 503);
});

test('Worker GET /api/notifications/history records deliveries newest-first while /api/public/stats and /api/health stay isolated', async () => {
  const baseState = fakeState();
  let publicReadGuard = false;
  const guardedState = {
    storage: {
      async get(key) {
        if (publicReadGuard) {
          throw new Error(`Public/health route must not read storage key: ${key}`);
        }
        return baseState.storage.get(key);
      },
      async put(key, value) { return baseState.storage.put(key, value); },
      async delete(key) { return baseState.storage.delete(key); },
      async getAlarm() { return baseState.storage.getAlarm(); },
      async setAlarm(ms) { return baseState.storage.setAlarm(ms); },
      async deleteAlarm() { return baseState.storage.deleteAlarm(); },
      async list(opts) { return baseState.storage.list(opts); }
    },
    waitUntil(p) { return baseState.waitUntil(p); }
  };

  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const { hub } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    PUBLIC_STATS_ENABLED: '1',
    TOKEN_MONITOR_TELEGRAM_BOT_TOKEN: botToken,
    TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN: 'wh_hist_secret'
  }, guardedState);

  hub.fetchImpl = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });

  // Auth gate on history endpoint.
  assert.equal((await hub.fetch(new Request('https://hub.example/api/notifications/history'))).status, 401);
  const emptyRes = await hub.fetch(authedRequest('/api/notifications/history'));
  assert.equal(emptyRes.status, 200);
  assert.deepEqual(await emptyRes.json(), { ok: true, items: [] });

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        notifyOnReset: true,
        telegramEnabled: true,
        webhookEnabled: true,
        telegram: { chatIds: ['123456789'] },
        webhook: { url: 'https://hooks.example/hist', retries: 0 }
      }
    }
  }));

  const t0 = new Date(Date.now() - 30_000).toISOString();
  const t1 = new Date().toISOString();
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'macbook',
      updatedAt: t0,
      limits: limitsSnapshot({ updatedAt: t0, resetsAt: new Date(Date.now() + 3600_000).toISOString(), usedPercent: 75 })
    }
  }));
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'macbook',
      updatedAt: t1,
      limits: limitsSnapshot({ updatedAt: t1, resetsAt: new Date(Date.now() + 21600_000).toISOString(), usedPercent: 0 })
    }
  }));
  await hub.flushNotifications();

  const histRes = await hub.fetch(authedRequest('/api/notifications/history'));
  assert.equal(histRes.status, 200);
  const hist = await histRes.json();
  assert.equal(hist.ok, true);
  assert.equal(hist.items.length, 1);
  assert.equal(hist.items[0].event, 'reset');
  assert.equal(hist.items[0].provider, 'codex');
  assert.equal(hist.items[0].ok, true);
  assert.equal(hist.items[0].channels.telegram.ok, true);
  assert.equal(hist.items[0].channels.webhook.ok, true);
  assert.doesNotMatch(JSON.stringify(hist), /123456789:AAH|wh_hist_secret/);

  // Neither /api/public/stats nor /api/health may read notifications:* storage keys or leak history.
  publicReadGuard = true;
  const publicRes = await hub.fetch(new Request('https://hub.example/api/public/stats'));
  const healthRes = await hub.fetch(new Request('https://hub.example/api/health'));
  publicReadGuard = false;

  assert.equal(publicRes.status, 200);
  assert.equal(healthRes.status, 200);
  assert.doesNotMatch(JSON.stringify(await publicRes.json()), /notifications|wh_hist_secret|123456789:AAH|hooks\.example/i);
  assert.doesNotMatch(JSON.stringify(await healthRes.json()), /notifications|wh_hist_secret|123456789:AAH|hooks\.example/i);
});

test('Worker POST /api/ingest triggers and deduplicates daily/monthly budget alerts across ingests and resets on new day', async () => {
  const { hub, state } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    TOKEN_MONITOR_WEBHOOK_BEARER_TOKEN: 'wh_budget_tok'
  });

  let currentMs = Date.parse('2026-12-24T12:00:00.000Z');
  hub.now = () => currentMs;

  const outbound = [];
  hub.fetchImpl = async (url, init = {}) => {
    outbound.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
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
        webhook: { url: 'https://hooks.example/budget', retries: 0 }
      }
    }
  }));

  const ingestSpend = (todayCost, monthCost) => hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'laptop',
      updatedAt: new Date(currentMs).toISOString(),
      today: { totalTokens: 100_000, costUsd: todayCost },
      month: { totalTokens: 1_000_000, costUsd: monthCost }
    }
  }));

  // Below threshold -> no alert.
  await ingestSpend(5.0, 40.0);
  await hub.flushNotifications();
  assert.equal(outbound.length, 0);

  // Crosses 80% daily warning ($8.50 / $10.00) -> fires once.
  await ingestSpend(8.5, 43.5);
  await hub.flushNotifications();
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0].body.event, 'budget');
  assert.equal(outbound[0].body.period, 'daily');
  assert.equal(outbound[0].body.severity, 'warning');
  assert.equal(state.map.has('notifications:budget'), true);

  // Another ingest still in warning zone ($9.20) -> deduplicated.
  currentMs += 60_000;
  await ingestSpend(9.2, 44.2);
  await hub.flushNotifications();
  assert.equal(outbound.length, 1);

  // Crosses 100% daily cap ($10.80) -> fires exhausted once.
  currentMs += 60_000;
  await ingestSpend(10.8, 45.8);
  await hub.flushNotifications();
  assert.equal(outbound.length, 2);
  assert.equal(outbound[1].body.severity, 'exhausted');

  // Further spend same day ($12.00) -> deduplicated.
  currentMs += 60_000;
  await ingestSpend(12.0, 47.0);
  await hub.flushNotifications();
  assert.equal(outbound.length, 2);

  // Next calendar day -> daily cycle resets and triggers fresh warning.
  currentMs = Date.parse('2026-12-25T10:00:00.000Z');
  await ingestSpend(8.2, 55.2);
  await hub.flushNotifications();
  assert.equal(outbound.length, 3);
  assert.equal(outbound[2].body.period, 'daily');
  assert.equal(outbound[2].body.severity, 'warning');

  const hist = await (await hub.fetch(authedRequest('/api/notifications/history'))).json();
  assert.equal(hist.items.length, 3);
  assert.equal(hist.items[0].event, 'budget');
});

test('Worker POST /api/notifications/digest and DO alarm() schedule, deliver, retry, and deduplicate digests', async () => {
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const { hub, state } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    TOKEN_MONITOR_TELEGRAM_BOT_TOKEN: botToken
  });

  let currentMs = Date.parse('2026-12-24T10:00:00.000Z');
  hub.now = () => currentMs;

  let failNext = false;
  const outbound = [];
  hub.fetchImpl = async (url, init = {}) => {
    outbound.push({ url: String(url), body: JSON.parse(init.body) });
    if (failNext) {
      failNext = false;
      return new Response('temporary failure', { status: 502 });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: outbound.length } }), { status: 200 });
  };

  // Auth gate on digest endpoint.
  assert.equal((await hub.fetch(new Request('https://hub.example/api/notifications/digest', { method: 'POST' }))).status, 401);

  // Enabling digest via PUT immediately schedules DO alarm for 23:00 UTC today.
  const putRes = await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        timeZone: 'UTC',
        notifyOnReset: false,
        notifyOnPreReset: false,
        telegramEnabled: true,
        telegram: { chatIds: ['123456789'] },
        digest: { enabled: true, frequency: 'daily', hour: 23 }
      }
    }
  }));
  assert.equal(putRes.status, 200);
  const expectedFirstDigestMs = Date.parse('2026-12-24T23:00:00.000Z');
  assert.equal(state.alarmMs, expectedFirstDigestMs);

  // Ingest some usage for the digest report.
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'laptop',
      updatedAt: new Date(currentMs).toISOString(),
      today: { totalTokens: 500_000, costUsd: 6.4, clients: { claude: 500_000 }, clientCosts: { claude: 6.4 } },
      month: { totalTokens: 2_500_000, costUsd: 32.0 }
    }
  }));

  // 1. Manual POST /api/notifications/digest delivers immediately and records history without consuming scheduled slot.
  const manualRes = await hub.fetch(authedRequest('/api/notifications/digest', { method: 'POST' }));
  assert.equal(manualRes.status, 200);
  const manualBody = await manualRes.json();
  assert.equal(manualBody.ok, true);
  assert.deepEqual(manualBody.activeChannels, ['telegram']);
  assert.equal(manualBody.report.today.totalTokens, 500_000);
  assert.equal(outbound.length, 1);

  // 2. Scheduled alarm fires at 23:00 UTC -> fails transiently -> schedules 60s retry and leaves lastSentKey empty.
  currentMs = expectedFirstDigestMs;
  failNext = true;
  await hub.alarm();
  assert.equal(outbound.length, 2);
  assert.equal(state.map.get('notifications:digest'), undefined);
  assert.equal(state.alarmMs, currentMs + 60_000);

  // 3. Retry alarm fires 60s later -> succeeds -> persists lastSentKey and advances alarm to tomorrow 23:00 UTC.
  currentMs = state.alarmMs;
  await hub.alarm();
  assert.equal(outbound.length, 3);
  assert.deepEqual(state.map.get('notifications:digest'), { lastSentKey: 'daily:2026-12-24' });
  assert.equal(state.alarmMs, Date.parse('2026-12-25T23:00:00.000Z'));

  // 4. Spurious extra alarm before tomorrow does NOT duplicate today's digest.
  currentMs += 120_000;
  await hub.alarm();
  assert.equal(outbound.length, 3);

  const hist = await (await hub.fetch(authedRequest('/api/notifications/history'))).json();
  assert.ok(hist.items.length >= 2);
  assert.equal(hist.items[0].event, 'digest');
});

test('Worker POST /api/telegram/setup-webhook and POST /api/telegram/webhook enforce secret token, chat allowlist, and /status, /today, /mute, /unmute', async () => {
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

  // Missing bot token returns 400 on setup-webhook and 401 on webhook.
  const { hub: noTokenHub } = await createWorkerHub({ TOKEN_MONITOR_SECRET: 'shh' });
  const missingTokRes = await noTokenHub.fetch(authedRequest('/api/telegram/setup-webhook', { method: 'POST' }));
  assert.equal(missingTokRes.status, 400);
  assert.equal((await missingTokRes.json()).ok, false);
  const unconfiguredWhRes = await noTokenHub.fetch(new Request('https://hub.example/api/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'anything' },
    body: JSON.stringify({ message: { chat: { id: 123456789 }, text: '/status' } })
  }));
  assert.equal(unconfiguredWhRes.status, 401);

  const { hub, state } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    TOKEN_MONITOR_TELEGRAM_BOT_TOKEN: botToken
  });

  let currentMs = Date.parse('2026-12-24T12:00:00.000Z');
  hub.now = () => currentMs;

  const outbound = [];
  hub.fetchImpl = async (url, init = {}) => {
    outbound.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: { message_id: outbound.length } }), { status: 200 });
  };

  // Auth gate on setup-webhook.
  assert.equal((await hub.fetch(new Request('https://hub.example/api/telegram/setup-webhook', { method: 'POST' }))).status, 401);

  // 1. One-click setup-webhook registers webhook + commands and never leaks secrets.
  const setupRes = await hub.fetch(authedRequest('/api/telegram/setup-webhook', { method: 'POST' }));
  assert.equal(setupRes.status, 200);
  const setupBody = await setupRes.json();
  assert.equal(setupBody.ok, true);
  assert.equal(setupBody.webhookUrl, 'https://hub.example/api/telegram/webhook');
  assert.equal(setupBody.webhookOk, true);
  assert.equal(setupBody.commandsOk, true);
  assert.equal(outbound.length, 2);
  assert.equal(outbound[0].url, `https://api.telegram.org/bot${botToken}/setWebhook`);
  assert.equal(outbound[0].body.url, 'https://hub.example/api/telegram/webhook');
  const registeredSecretToken = outbound[0].body.secret_token;
  assert.match(registeredSecretToken, /^[0-9a-f]{48}$/);
  assert.equal(outbound[1].url, `https://api.telegram.org/bot${botToken}/setMyCommands`);
  assert.doesNotMatch(JSON.stringify(setupBody), new RegExp(`${registeredSecretToken}|123456789:AAH`));

  // Configure notifications with commandsEnabled: false first to verify ignored behavior.
  const cfgPut1 = await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        timeZone: 'UTC',
        notifyOnReset: true,
        telegramEnabled: true,
        telegram: { chatIds: ['123456789'], commandsEnabled: false }
      }
    }
  }));
  const cfgDoc1 = await cfgPut1.json();

  // 2. Webhook strictly rejects missing/wrong secret token with 401 BEFORE reading/acting.
  outbound.length = 0;
  for (const badToken of [null, '', 'wrong-secret', `${registeredSecretToken}x`]) {
    const res = await hub.fetch(new Request('https://hub.example/api/telegram/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(badToken !== null ? { 'x-telegram-bot-api-secret-token': badToken } : {})
      },
      body: 'not-even-valid-json'
    }));
    assert.equal(res.status, 401);
  }

  // Valid secret token + invalid JSON returns 400.
  const badJsonRes = await hub.fetch(new Request('https://hub.example/api/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': registeredSecretToken },
    body: '{invalid'
  }));
  assert.equal(badJsonRes.status, 400);

  // Valid secret token + commandsEnabled: false returns 200 { ok: true, ignored: true }.
  const ignoredRes = await hub.fetch(new Request('https://hub.example/api/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': registeredSecretToken },
    body: JSON.stringify({ message: { chat: { id: 123456789 }, text: '/status' } })
  }));
  assert.equal(ignoredRes.status, 200);
  assert.deepEqual(await ignoredRes.json(), { ok: true, ignored: true });
  assert.equal(outbound.length, 0);

  // Enable commands and ingest live stats + quota snapshot.
  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: cfgDoc1.updatedAt,
      config: {
        ...cfgDoc1.config,
        telegram: { chatIds: ['123456789'], commandsEnabled: true }
      }
    }
  }));

  const reset1 = '2026-12-24T14:00:00.000Z';
  const reset2 = '2026-12-24T19:00:00.000Z';
  const reset3 = '2026-12-25T00:00:00.000Z';
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'laptop',
      updatedAt: new Date(currentMs).toISOString(),
      today: { totalTokens: 420_000, costUsd: 5.25, clients: { codex: 420_000 }, clientCosts: { codex: 5.25 } },
      month: { totalTokens: 1_200_000, costUsd: 15.0 },
      limits: limitsSnapshot({ updatedAt: new Date(currentMs).toISOString(), resetsAt: reset1, usedPercent: 60 })
    }
  }));
  await hub.flushNotifications();

  const postWebhook = (update) => hub.fetch(new Request('https://hub.example/api/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': registeredSecretToken },
    body: JSON.stringify(update)
  }));

  // 3. Unauthorized chat ID and unauthorized sender are rejected with zero outbound calls and zero mute changes.
  const unauthChatRes = await postWebhook({ message: { from: { id: 999999999 }, chat: { id: 999999999, type: 'private' }, text: '/mute codex 2h' } });
  assert.equal(unauthChatRes.status, 200);
  assert.deepEqual(await unauthChatRes.json(), { ok: true, handled: false });
  assert.equal(outbound.length, 0);
  assert.equal(state.map.get('notifications:mutes'), undefined);

  const missingActorRes = await postWebhook({ message: { chat: { id: 123456789, type: 'private' }, text: '/status' } });
  assert.equal(missingActorRes.status, 200);
  assert.deepEqual(await missingActorRes.json(), { ok: true, handled: false });
  assert.equal(outbound.length, 0);

  // 4. /status replies with live Codex quota status.
  const statusRes = await postWebhook({ message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: '/status' } });
  assert.equal(statusRes.status, 200);
  assert.deepEqual(await statusRes.json(), { ok: true, handled: true });
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0].url, `https://api.telegram.org/bot${botToken}/sendMessage`);
  assert.equal(outbound[0].body.chat_id, '123456789');
  assert.equal(outbound[0].body.parse_mode, 'HTML');
  assert.match(outbound[0].body.text, /Codex/);

  // 5. /today replies with today's usage and spend.
  const todayRes = await postWebhook({ message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: '/today' } });
  assert.equal(todayRes.status, 200);
  assert.equal(outbound.length, 2);
  assert.match(outbound[1].body.text, /420K/);
  assert.match(outbound[1].body.text, /\$5\.25/);

  // 6. /mute codex 2h persists notifications:mutes and suppresses a codex reset during the mute window.
  const muteRes = await postWebhook({ message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: '/mute codex 2h' } });
  assert.equal(muteRes.status, 200);
  assert.equal(outbound.length, 3);
  assert.equal(state.map.get('notifications:mutes')?.codex, currentMs + 2 * 3_600_000);

  currentMs += 60_000;
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'laptop',
      updatedAt: new Date(currentMs).toISOString(),
      limits: limitsSnapshot({ updatedAt: new Date(currentMs).toISOString(), resetsAt: reset2, usedPercent: 0 })
    }
  }));
  await hub.flushNotifications();
  // Codex reset was suppressed while muted!
  assert.equal(outbound.length, 3);

  // 7. /unmute codex clears mute and allows subsequent codex reset alerts to fire.
  const unmuteRes = await postWebhook({ message: { from: { id: 123456789 }, chat: { id: 123456789, type: 'private' }, text: '/unmute codex' } });
  assert.equal(unmuteRes.status, 200);
  assert.equal(outbound.length, 4);
  assert.deepEqual(state.map.get('notifications:mutes'), {});

  currentMs += 60_000;
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'laptop',
      updatedAt: new Date(currentMs).toISOString(),
      limits: limitsSnapshot({ updatedAt: new Date(currentMs).toISOString(), resetsAt: reset3, usedPercent: 0 })
    }
  }));
  await hub.flushNotifications();
  assert.equal(outbound.length, 5);
  assert.match(outbound[4].url, /sendPhoto$/);
});

test('Worker /card.svg and /badge.svg gate on PUBLIC_STATS_ENABLED, scrub emails, and dispatch runaway burn alerts', async () => {
  const botToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

  // 1. Disabled public stats -> 404 for both SVG routes
  const { hub: privateHub } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    PUBLIC_STATS_ENABLED: '0'
  });
  assert.equal((await privateHub.fetch(new Request('https://hub.example/card.svg'))).status, 404);
  assert.equal((await privateHub.fetch(new Request('https://hub.example/badge.svg'))).status, 404);

  // 2. Enabled public stats -> 200 image/svg+xml with zero email leakage + runaway alert on sudden drop
  let currentMs = Date.parse('2026-12-25T15:00:00.000Z');
  const { hub } = await createWorkerHub({
    TOKEN_MONITOR_SECRET: 'shh',
    PUBLIC_STATS_ENABLED: '1',
    TOKEN_MONITOR_TELEGRAM_BOT_TOKEN: botToken
  });
  hub.now = () => currentMs;

  const outbound = [];
  hub.fetchImpl = async (url, init = {}) => {
    outbound.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
  };

  await hub.fetch(authedRequest('/api/notifications', {
    method: 'PUT',
    body: {
      baseUpdatedAt: '',
      config: {
        enabled: true,
        notifyOnReset: true,
        notifyOnRunaway: true,
        desktopEnabled: false,
        telegramEnabled: true,
        telegram: { chatIds: ['123456789'] }
      }
    }
  }));

  const resetsAt = '2026-12-25T19:00:00.000Z';
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'laptop',
      hostname: 'secret-host',
      updatedAt: new Date(currentMs).toISOString(),
      periods: {
        today: { totalTokens: 1_500_000, costUsd: 2.5, byModel: [{ model: 'gemini-4-neon', totalTokens: 1_500_000, costUsd: 2.5 }] },
        month: { totalTokens: 25_000_000, costUsd: 34.0, byModel: [{ model: 'gemini-4-neon', totalTokens: 25_000_000, costUsd: 34.0 }] }
      },
      limits: {
        updatedAt: new Date(currentMs).toISOString(),
        providers: [{
          provider: 'antigravity',
          accountKey: 'ag-1',
          accountEmail: 'private-user@example.com',
          status: 'ok',
          windows: [{ kind: 'session', label: 'Gemini 5-hour', usedPercent: 10, resetsAt, windowMinutes: 300 }]
        }]
      }
    }
  }));

  const cardRes = await hub.fetch(new Request('https://hub.example/card.svg?theme=dark'));
  assert.equal(cardRes.status, 200);
  assert.match(cardRes.headers.get('content-type'), /image\/svg\+xml/);
  const cardSvg = await cardRes.text();
  assert.ok(cardSvg.startsWith('<svg '));
  assert.match(cardSvg, /25M/);
  assert.doesNotMatch(cardSvg, /private-user@example\.com/);
  assert.doesNotMatch(cardSvg, /secret-host/);

  const wrappedRes = await hub.fetch(new Request('https://hub.example/card.svg?mode=wrapped&theme=light'));
  assert.equal(wrappedRes.status, 200);
  assert.match(await wrappedRes.text(), /AI CODING WRAPPED/);

  const badgeRes = await hub.fetch(new Request('https://hub.example/badge.svg'));
  assert.equal(badgeRes.status, 200);
  assert.match(await badgeRes.text(), /25M tok/);

  // 3. Sudden +28% jump in 5 minutes triggers runaway_burn Telegram alert
  currentMs += 5 * 60_000;
  await hub.fetch(authedRequest('/api/ingest', {
    method: 'POST',
    headers: { 'x-token-monitor-response': 'minimal' },
    body: {
      deviceId: 'laptop',
      updatedAt: new Date(currentMs).toISOString(),
      limits: {
        updatedAt: new Date(currentMs).toISOString(),
        providers: [{
          provider: 'antigravity',
          accountKey: 'ag-1',
          accountEmail: 'private-user@example.com',
          status: 'ok',
          windows: [{ kind: 'session', label: 'Gemini 5-hour', usedPercent: 38, resetsAt, windowMinutes: 300 }]
        }]
      }
    }
  }));
  await hub.flushNotifications();
  assert.equal(outbound.length, 1);
  assert.match(outbound[0].body.caption || outbound[0].body.text || '', /Runaway/i);
});
