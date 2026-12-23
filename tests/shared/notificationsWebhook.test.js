'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { formatResetWebhookPayload } = require('../../src/shared/notifications/payload');
const {
  BREAKER_COOLDOWN_MS,
  createWebhookSender
} = require('../../src/shared/notifications/webhook');

function mockResponse(status, body = '') {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return body;
    }
  };
}

test('webhook strips transport-owned headers, sets credentials omit, and attaches Bearer token', async () => {
  const calls = [];
  const sender = createWebhookSender({
    url: 'https://hooks.example.com/notify',
    headers: {
      Host: 'evil.example.com',
      'Content-Type': 'text/plain',
      'Content-Length': '999',
      Authorization: 'Basic old',
      'X-Custom': 'team-alerts'
    },
    timeoutSeconds: 5,
    retries: 0
  }, {
    bearerToken: 'secret-webhook-token',
    fetch: async (url, init) => {
      calls.push({ url, init });
      return mockResponse(200, 'ok');
    }
  });

  const payload = formatResetWebhookPayload({
    provider: 'claude',
    accountLabel: 'Work',
    windowKind: 'session',
    windowLabel: '5-Hour',
    previousUsedPercent: 95,
    currentUsedPercent: 0,
    resetsAt: '2026-04-01T20:00:00.000Z',
    // Attempt to sneak secret keys through raw input — formatter must drop them
    apiKey: 'leaked-api-key',
    cookie: 'sessionKey=leaked-cookie',
    password: 'leaked-password'
  });

  const result = await sender.send(payload);
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(calls.length, 1);

  const { url, init } = calls[0];
  assert.equal(url, 'https://hooks.example.com/notify');
  assert.equal(init.method, 'POST');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.equal(init.headers['User-Agent'], 'Token-Monitor');
  assert.equal(init.headers.Authorization, 'Bearer secret-webhook-token');
  assert.equal(init.headers['X-Custom'], 'team-alerts');
  assert.equal(init.headers.Host, undefined);
  assert.equal(init.headers['Content-Length'], undefined);

  // Verify payload has zero leaked credentials
  assert.doesNotMatch(init.body, /leaked-api-key|leaked-cookie|leaked-password|secret-webhook-token/);
  const parsedBody = JSON.parse(init.body);
  assert.equal(parsedBody.event, 'reset');
  assert.equal(parsedBody.provider, 'claude');
  assert.equal(parsedBody.providerLabel, 'Claude');
});

test('retries 429 and 5xx with backoff within a single timeout budget and fails fast on 400/401', async () => {
  let nowMs = 1_000_000;
  const sleeps = [];
  const statuses = [429, 503, 204];
  let fetchCalls = 0;

  const sender = createWebhookSender({
    url: 'https://hooks.example.com/retry',
    timeoutSeconds: 5,
    retries: 2
  }, {
    now: () => nowMs,
    sleep: async (ms) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    fetch: async () => {
      const status = statuses[fetchCalls++];
      nowMs += 50;
      return mockResponse(status, status === 204 ? '' : 'retry later');
    }
  });

  const okRes = await sender.send({ event: 'reset' });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 204);
  assert.equal(fetchCalls, 3);
  assert.deepEqual(sleeps, [250, 750]);

  // 400/401 must fail fast with zero retries
  for (const status of [400, 401]) {
    let attempts = 0;
    const fastFailSender = createWebhookSender({
      url: 'https://hooks.example.com/fail-fast',
      timeoutSeconds: 5,
      retries: 3
    }, {
      fetch: async () => {
        attempts += 1;
        return mockResponse(status, 'client error');
      }
    });
    const res = await fastFailSender.send({ event: 'reset' });
    assert.equal(res.ok, false);
    assert.equal(res.status, status);
    assert.equal(attempts, 1);
  }
});

test('enforces single shared timeout budget across retries', async () => {
  let nowMs = 10_000;
  let attempts = 0;
  const sender = createWebhookSender({
    url: 'https://hooks.example.com/slow',
    timeoutSeconds: 1, // 1000ms total budget
    retries: 4
  }, {
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
    fetch: async () => {
      attempts += 1;
      nowMs += 600;
      return mockResponse(500, 'server error');
    }
  });

  const res = await sender.send({ event: 'reset' });
  assert.equal(res.ok, false);
  assert.equal(attempts, 2);
});

test('circuit breaker opens after 3 failures, resumes after cooldown, and sendTest bypasses and resets it', async () => {
  let nowMs = 500_000;
  let fetchCalls = 0;
  let nextStatus = 500;

  const sender = createWebhookSender({
    url: 'https://hooks.example.com/breaker',
    timeoutSeconds: 5,
    retries: 0
  }, {
    now: () => nowMs,
    sleep: async (ms) => { nowMs += ms; },
    fetch: async () => {
      fetchCalls += 1;
      return mockResponse(nextStatus, nextStatus === 200 ? 'ok' : 'down');
    }
  });

  // 3 consecutive failures open the breaker
  assert.equal((await sender.send({ event: 'reset' })).ok, false);
  assert.equal((await sender.send({ event: 'reset' })).ok, false);
  assert.equal((await sender.send({ event: 'reset' })).ok, false);
  assert.equal(fetchCalls, 3);

  // 4th send while paused returns paused: true without calling fetch
  const pausedRes = await sender.send({ event: 'reset' });
  assert.equal(pausedRes.ok, false);
  assert.equal(pausedRes.paused, true);
  assert.equal(fetchCalls, 3);

  // sendTest bypasses breaker and does not trip/extend breaker on failure
  const failedTest = await sender.sendTest({ event: 'test' });
  assert.equal(failedTest.ok, false);
  assert.equal(failedTest.status, 500);
  assert.equal(fetchCalls, 4);

  // Still paused for regular send
  assert.equal((await sender.send({ event: 'reset' })).paused, true);
  assert.equal(fetchCalls, 4);

  // Successful sendTest resets the breaker immediately
  nextStatus = 200;
  const okTest = await sender.sendTest({ event: 'test' });
  assert.equal(okTest.ok, true);
  assert.equal(okTest.status, 200);
  assert.equal(fetchCalls, 5);

  const resumedByTest = await sender.send({ event: 'reset' });
  assert.equal(resumedByTest.ok, true);
  assert.equal(fetchCalls, 6);

  // Trip breaker again and verify automatic resume after BREAKER_COOLDOWN_MS
  nextStatus = 502;
  await sender.send({ event: 'reset' });
  await sender.send({ event: 'reset' });
  await sender.send({ event: 'reset' });
  assert.equal((await sender.send({ event: 'reset' })).paused, true);

  nowMs += BREAKER_COOLDOWN_MS + 1;
  nextStatus = 200;
  const afterCooldown = await sender.send({ event: 'reset' });
  assert.equal(afterCooldown.ok, true);
});

test('rejects invalid, non-http, userinfo, and SSRF metadata/link-local/unspecified webhook URLs while allowing localhost', async () => {
  const blockedUrls = [
    'file:///etc/passwd',
    'https://user:pass@hooks.example.com/notify',
    'https://secret@hooks.example.com/notify',
    'http://0.0.0.0/hook',
    'http://[::]/hook',
    'http://[0:0:0:0:0:0:0:0]/hook',
    'http://169.254.169.254/latest/meta-data/',
    'http://2852039166/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'http://[fe80::1]/hook',
    'http://[febf::1]/hook',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.google.internal./computeMetadata/v1/',
    'http://metadata.goog/computeMetadata/v1/',
    'http://metadata.azure.internal/metadata/instance',
    'http://instance-data/latest/meta-data/'
  ];

  for (const url of blockedUrls) {
    const sender = createWebhookSender({ url, timeoutSeconds: 5, retries: 0 }, {
      fetch: async () => {
        throw new Error(`fetch should not be called for blocked URL ${url}`);
      }
    });
    const res = await sender.send({ event: 'reset' });
    assert.equal(res.ok, false, `expected ${url} to be blocked`);
  }

  for (const allowedUrl of ['http://localhost:8080/hook', 'http://127.0.0.1:8080/hook', 'http://[::1]:8080/hook']) {
    let called = false;
    const sender = createWebhookSender({ url: allowedUrl, timeoutSeconds: 5, retries: 0 }, {
      fetch: async (_url, init) => {
        called = true;
        assert.equal(init.redirect, 'error');
        return mockResponse(200, 'ok');
      }
    });
    const res = await sender.send({ event: 'reset' });
    assert.equal(res.ok, true, `expected ${allowedUrl} to be allowed: ${res.error}`);
    assert.equal(called, true);
  }
});
