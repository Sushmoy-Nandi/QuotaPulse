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
