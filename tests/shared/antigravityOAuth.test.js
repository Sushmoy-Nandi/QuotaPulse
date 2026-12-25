'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const antigravityOAuth = require('../../src/shared/providers/antigravity/oauth');
const antigravityProbe = require('../../src/shared/providers/antigravity/probe');

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}

function fixtureOAuthClient(id, marker) {
  return {
    clientId: `${id}-${marker.repeat(4)}` + '.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-' + marker.repeat(28)
  };
}

async function quotaEndpointSnapshot(fetchQuota) {
  return antigravityOAuth.fetchRemoteSnapshot({
    accountEmail: 'user@example.com',
    credentials: { accessToken: 'fixture-access', expiresAt: Date.now() + 3600_000, projectId: 'fixture-project' }
  }, {
    quotaSummaryWindows: antigravityProbe._quotaSummaryWindows,
    collapsePools: antigravityProbe._collapsePools,
    fetch: async (url, init) => {
      if (url.endsWith(':loadCodeAssist')) return response(200, {});
      assert.ok(url.endsWith(':retrieveUserQuotaSummary'));
      assert.deepEqual(JSON.parse(init.body), { project: 'fixture-project' });
      return fetchQuota(url);
    }
  });
}

function quotaEndpointFixture(remainingFraction) {
  return { groups: [{ displayName: 'Gemini Models', buckets: [{
    window: '5h', remainingFraction, resetTime: '2026-09-16T15:00:00Z'
  }] }] };
}

test('daily quota wins over a successful but different production Gemini quota', async () => {
  const urls = [];
  const snapshot = await quotaEndpointSnapshot(async (url) => {
    urls.push(url);
    return response(200, quotaEndpointFixture(url.includes('daily-cloudcode') ? 0.81 : 1));
  });
  assert.equal(snapshot.windows[0].remainingFraction, 0.81);
  assert.equal(snapshot.windows[0].resetTime, '2026-09-16T15:00:00.000Z');
  assert.deepEqual(urls, ['https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary']);
});

for (const [name, status, payload] of [
  ['missing endpoint', 404, {}],
  ['permission denied', 403, {}],
  ['empty summary', 200, { groups: [] }]
]) {
  test(`daily quota falls back to production on ${name}`, async () => {
    const urls = [];
    const snapshot = await quotaEndpointSnapshot(async (url) => {
      urls.push(url);
      return url.includes('daily-cloudcode') ? response(status, payload) : response(200, quotaEndpointFixture(0.6));
    });
    assert.equal(snapshot.windows[0].remainingFraction, 0.6);
    assert.deepEqual(urls, [
      'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
      'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary'
    ]);
  });
}

for (const [status, expected] of [[401, 'unauthorized'], [429, 'rateLimited']]) {
  test(`daily quota does not hide ${expected} with a production fallback`, async () => {
    const urls = [];
    await assert.rejects(quotaEndpointSnapshot(async (url) => {
      urls.push(url);
      return response(status, {});
    }), (error) => error.status === expected);
    assert.deepEqual(urls, ['https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary']);
  });
}

test('generatePkce creates an RFC 7636 S256 verifier and challenge', () => {
  const { codeVerifier, codeChallenge } = antigravityOAuth.generatePkce();
  assert.match(codeVerifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(
    codeChallenge,
    crypto.createHash('sha256').update(codeVerifier).digest('base64url')
  );
});

test('authorizationUrl requests offline Google access with state, PKCE, and Antigravity scopes', () => {
  const url = new URL(antigravityOAuth.authorizationUrl({
    clientId: 'client.apps.googleusercontent.com',
    redirectUri: 'http://127.0.0.1:1234/oauth-callback',
    state: 'random-state',
    codeChallenge: 'pkce-challenge'
  }));
  assert.equal(url.origin + url.pathname, antigravityOAuth.AUTH_URL);
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'select_account consent');
  assert.equal(url.searchParams.get('state'), 'random-state');
  assert.equal(url.searchParams.get('code_challenge'), 'pkce-challenge');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.deepEqual(url.searchParams.get('scope').split(' '), [
    'https://www.googleapis.com/auth/cloud-platform',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/aicode',
    'https://www.googleapis.com/auth/cclog',
    'https://www.googleapis.com/auth/experimentsandconfigs'
  ]);
});

test('parseClientFromText selects the OAuth client next to the Antigravity module marker', () => {
  const oldClient = fixtureOAuthClient('111', 'a');
  const liveClient = fixtureOAuthClient('222', 'b');
  const client = antigravityOAuth.parseClientFromText(`
    ${oldClient.clientId} ${oldClient.clientSecret}
    vs/platform/cloudCode/common/oauthClient.js
    ${liveClient.clientId} ${liveClient.clientSecret}
  `);
  assert.deepEqual(client, liveClient);
});

test('parseClientFromText pairs distinct client IDs and secrets cleanly', () => {
  const firstClient = fixtureOAuthClient('111', 'a');
  const secondClient = fixtureOAuthClient('222', 'b');
  const client = antigravityOAuth.parseClientFromText(`
    ${firstClient.clientId} ${firstClient.clientSecret}
    ${secondClient.clientId} ${secondClient.clientSecret}
  `);
  assert.deepEqual(client, {
    clientId: firstClient.clientId,
    clientSecret: firstClient.clientSecret
  });
});

test('parseClientFromText requires complete OAuth credential tokens', () => {
  const sample = fixtureOAuthClient('333', 'c');
  const client = antigravityOAuth.parseClientFromText(`
    ${sample.clientId}.example.test
    ${sample.clientSecret}suffix
  `);
  assert.equal(client, null);
});

test('discoverOAuthClient returns null when no env vars or installed Antigravity app exist', () => {
  const client = antigravityOAuth.discoverOAuthClient({
    env: {},
    applicationRoots: []
  });
  assert.equal(client, null);
});

test('candidateOAuthArtifacts includes Windows, Linux, and macOS Antigravity install paths', () => {
  const norm = (value) => String(value).replace(/\\/g, '/');
  const winPaths = antigravityOAuth.candidateOAuthArtifacts({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' } }).map(norm);
  assert.ok(winPaths.some((p) => p.includes('Antigravity') && p.endsWith('language_server.exe')));
  const linuxPaths = antigravityOAuth.candidateOAuthArtifacts({ platform: 'linux', home: '/home/dev' }).map(norm);
  assert.ok(linuxPaths.some((p) => p.includes('/usr/share/antigravity')));
  const macPaths = antigravityOAuth.candidateOAuthArtifacts({ platform: 'darwin', home: '/Users/dev' }).map(norm);
  assert.ok(macPaths.some((p) => p.includes('/Applications/Antigravity.app')));
});

test('discoverOAuthClient keeps an explicit OAuth client override ahead of local artifacts', () => {
  const client = antigravityOAuth.discoverOAuthClient({
    env: {
      ANTIGRAVITY_OAUTH_CLIENT_ID: 'custom.apps.googleusercontent.com',
      ANTIGRAVITY_OAUTH_CLIENT_SECRET: 'custom-secret'
    },
    applicationRoots: []
  });
  assert.deepEqual(client, {
    clientId: 'custom.apps.googleusercontent.com',
    clientSecret: 'custom-secret'
  });
});

test('exchangeAuthorizationCode and refreshCredential preserve the refresh token', async () => {
  const requests = [];
  const exchanged = await antigravityOAuth.exchangeAuthorizationCode({
    code: 'code',
    client: { clientId: 'client', clientSecret: 'secret' },
    redirectUri: 'http://127.0.0.1/callback',
    codeVerifier: 'pkce-verifier'
  }, {
    now: () => 1000,
    fetch: async (url, init) => {
      requests.push([url, init]);
      return response(200, { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 1 });
    }
  });
  let renewed = null;
  const refreshed = await antigravityOAuth.refreshCredential(exchanged, {
    now: () => 3000,
    onCredentialRenewed: async (next) => { renewed = next; },
    fetch: async (url, init) => {
      requests.push([url, init]);
      return response(200, { access_token: 'access-2', expires_in: 3600 });
    }
  });
  assert.equal(refreshed.accessToken, 'access-2');
  assert.equal(refreshed.refreshToken, 'refresh-1');
  assert.deepEqual(renewed, refreshed);
  assert.match(requests[0][1].body, /grant_type=authorization_code/);
  assert.equal(new URLSearchParams(requests[0][1].body).get('code_verifier'), 'pkce-verifier');
  assert.match(requests[1][1].body, /grant_type=refresh_token/);
});

test('fetchRemoteSnapshot follows the Antigravity Hub daily onboarding protocol', async () => {
  const requests = [];
  const waits = [];
  let renewed = null;
  let onboardAttempts = 0;
  const snapshot = await antigravityOAuth.fetchRemoteSnapshot({
    id: 'account-1',
    accountEmail: 'user@example.com',
    credentials: {
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresAt: Date.now() + 3600_000,
      clientId: 'client',
      clientSecret: 'secret'
    }
  }, {
    collapsePools: antigravityProbe._collapsePools,
    quotaSummaryWindows: antigravityProbe._quotaSummaryWindows,
    delay: async (ms) => { waits.push(ms); },
    onCredentialRenewed: async (_account, credential) => { renewed = credential; },
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url, headers: init.headers, body });
      if (url === 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist') {
        return response(200, { allowedTiers: [{ id: 'free-tier', isDefault: true }] });
      }
      if (url === 'https://daily-cloudcode-pa.googleapis.com/v1internal:onboardUser') {
        onboardAttempts += 1;
        if (onboardAttempts === 1) return response(200, { done: false });
        return response(200, {
          done: true,
          response: { cloudaicompanionProject: { value: 'project-1' } }
        });
      }
      if (url === 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary') {
        return response(200, {
          groups: [{
            displayName: 'Gemini Models',
            buckets: [
              { displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.8 },
              { displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.6 }
            ]
          }]
        });
      }
      if (url === 'https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels') {
        return response(200, {
          models: {
            'gemini-3-pro': {
              displayName: 'Gemini Pro',
              quotaInfo: { remainingFraction: 0.6, resetTime: '2026-09-01T00:00:00Z' }
            }
          }
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  const loadRequest = requests[0];
  assert.deepEqual(loadRequest.body, { metadata: { ideType: 'ANTIGRAVITY' } });
  assert.match(loadRequest.headers['user-agent'], /^antigravity\/hub\/2\.41\.3 \(aidev_client; .*cl=1047239238\)$/);
  assert.equal(loadRequest.headers.accept, '*/*');
  const onboardRequest = requests[1];
  assert.deepEqual(onboardRequest.body, {
    tier_id: 'free-tier',
    metadata: {
      ide_type: 'ANTIGRAVITY',
      ide_version: '2.41.3',
      ide_name: 'antigravity'
    }
  });
  assert.match(onboardRequest.headers['user-agent'], /google-api-nodejs-client\/10\.3\.0$/);
  assert.equal(onboardRequest.headers['x-goog-api-client'], 'gl-node/22.21.1');
  const summaryRequest = requests[3];
  assert.equal(summaryRequest.url, 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary');
  assert.match(summaryRequest.headers['user-agent'], /^antigravity\/hub\/2\.41\.3 \(aidev_client; .*cl=1047239238\)$/);
  assert.deepEqual(waits, [2000]);
  assert.equal(renewed.projectId, 'project-1');
  assert.equal(snapshot.accountPlan, '');
  assert.deepEqual(snapshot.windows.map((window) => [window.name, window.kind, window.remainingFraction]), [
    ['Gemini 5-hour', 'session', 0.6],
    ['Gemini weekly', 'weekly', 0.8]
  ]);
});

test('fetchRemoteSnapshot prefers the paid Antigravity tier over the base free tier', async () => {
  const snapshot = await antigravityOAuth.fetchRemoteSnapshot({
    id: 'account-1',
    accountEmail: 'user@example.com',
    credentials: {
      accessToken: 'access',
      expiresAt: Date.now() + 3600_000,
      clientId: 'client',
      clientSecret: 'secret',
      projectId: 'project-1'
    }
  }, {
    collapsePools: antigravityProbe._collapsePools,
    quotaSummaryWindows: antigravityProbe._quotaSummaryWindows,
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) {
        return response(200, { currentTier: { id: 'free-tier' }, paidTier: { id: 'g1-pro-tier' } });
      }
      if (url.endsWith(':retrieveUserQuotaSummary')) {
        return response(200, {
          groups: [{
            displayName: 'Claude and GPT models',
            buckets: [{ displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.75 }]
          }]
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.equal(snapshot.accountPlan, 'Pro');
  assert.equal(snapshot.windows[0].name, 'Claude/GPT weekly');
});

test('fetchRemoteSnapshot backfills missing Gemini quota from retrieveUserQuota when summary returns only Claude/GPT', async () => {
  const urls = [];
  const snapshot = await antigravityOAuth.fetchRemoteSnapshot({
    id: 'account-1',
    accountEmail: 'user@example.com',
    credentials: {
      accessToken: 'access',
      expiresAt: Date.now() + 3600_000,
      clientId: 'client',
      clientSecret: 'secret',
      projectId: 'project-1'
    }
  }, {
    collapsePools: antigravityProbe._collapsePools,
    quotaSummaryWindows: antigravityProbe._quotaSummaryWindows,
    fetch: async (url) => {
      urls.push(url);
      if (url.endsWith(':loadCodeAssist')) {
        return response(200, { paidTier: { id: 'g1-pro-tier' } });
      }
      if (url === 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary') {
        return response(200, {
          groups: [{
            displayName: 'Claude and GPT models',
            buckets: [
              { bucketId: '3p-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1 },
              { bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 1 }
            ]
          }]
        });
      }
      if (url === 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota') {
        return response(200, {
          buckets: [
            { modelId: 'tab_flash_lite_preview', remainingFraction: 1 },
            { modelId: 'claude-sonnet-5-5-high', remainingFraction: 1, resetTime: '2026-12-23T21:48:48Z' },
            { modelId: 'gemini-3-flash', remainingFraction: 0.56, resetTime: '2026-12-23T21:17:00Z' },
            { modelId: 'gemini-2.5-flash', remainingFraction: 0.72, resetTime: '2026-12-23T22:00:00Z' }
          ]
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.equal(snapshot.accountPlan, 'Pro');
  assert.deepEqual(
    snapshot.windows.map((window) => [window.name, window.kind, window.remainingFraction, window.resetTime]),
    [
      ['Gemini 5-hour', 'session', 0.56, '2026-12-23T21:17:00.000Z'],
      ['Claude/GPT 5-hour', 'session', 1, null],
      ['Claude/GPT weekly', 'weekly', 1, null]
    ]
  );
  assert.ok(urls.includes('https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota'));
});

test('fetchRemoteSnapshot backfills missing Gemini weekly from production summary while keeping daily 5-hour reading', async () => {
  const snapshot = await antigravityOAuth.fetchRemoteSnapshot({
    id: 'account-1',
    accountEmail: 'user@example.com',
    credentials: {
      accessToken: 'access',
      expiresAt: Date.now() + 3600_000,
      clientId: 'client',
      clientSecret: 'secret',
      projectId: 'project-1'
    }
  }, {
    collapsePools: antigravityProbe._collapsePools,
    quotaSummaryWindows: antigravityProbe._quotaSummaryWindows,
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) {
        return response(200, { paidTier: { id: 'g1-pro-tier' } });
      }
      if (url === 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary') {
        return response(200, {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.922, resetTime: '2026-12-25T17:52:00Z' }
              ]
            },
            {
              displayName: 'Claude and GPT models',
              buckets: [
                { bucketId: '3p-5h', window: '5h', remainingFraction: 1 },
                { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.5, resetTime: '2026-12-30T21:03:00Z' }
              ]
            }
          ]
        });
      }
      if (url === 'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary') {
        return response(200, {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1 },
                { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.78, resetTime: '2026-12-31T00:00:00Z' }
              ]
            }
          ]
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.deepEqual(
    snapshot.windows.map((window) => [window.name, window.kind, window.remainingFraction, window.resetTime]),
    [
      ['Gemini 5-hour', 'session', 0.922, '2026-12-25T17:52:00.000Z'],
      ['Gemini weekly', 'weekly', 0.78, '2026-12-31T00:00:00.000Z'],
      ['Claude/GPT 5-hour', 'session', 1, null],
      ['Claude/GPT weekly', 'weekly', 0.5, '2026-12-30T21:03:00.000Z']
    ]
  );
});

test('fetchRemoteSnapshot falls back to fetchAvailableModels for Gemini backfill when retrieveUserQuota fails', async () => {
  const snapshot = await antigravityOAuth.fetchRemoteSnapshot({
    id: 'account-1',
    accountEmail: 'user@example.com',
    credentials: {
      accessToken: 'access',
      expiresAt: Date.now() + 3600_000,
      clientId: 'client',
      clientSecret: 'secret',
      projectId: 'project-1'
    }
  }, {
    collapsePools: antigravityProbe._collapsePools,
    quotaSummaryWindows: antigravityProbe._quotaSummaryWindows,
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) return response(200, { paidTier: { id: 'g1-pro-tier' } });
      if (url === 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary') {
        return response(200, {
          groups: [{
            displayName: 'Claude and GPT models',
            buckets: [{ window: '5h', remainingFraction: 0.9 }]
          }]
        });
      }
      if (url === 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota') {
        return response(404, { error: 'Not Found' });
      }
      if (url === 'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels') {
        return response(200, {
          models: {
            'gemini-3-flash': {
              displayName: 'Gemini 3 Flash',
              quotaInfo: { remainingFraction: 0.43, resetTime: '2026-12-23T18:43:30Z' }
            }
          }
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.deepEqual(
    snapshot.windows.map((window) => [window.name, window.kind, window.remainingFraction, window.resetTime]),
    [
      ['Gemini 5-hour', 'session', 0.43, '2026-12-23T18:43:30.000Z'],
      ['Claude/GPT 5-hour', 'session', 0.9, null]
    ]
  );
});

test('fetchRemoteSnapshot falls back to the daily model endpoint', async () => {
  const modelUrls = [];
  const snapshot = await antigravityOAuth.fetchRemoteSnapshot({
    id: 'account-1',
    accountEmail: 'user@example.com',
    credentials: {
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresAt: Date.now() + 3600_000,
      clientId: 'client',
      clientSecret: 'secret',
      projectId: 'project-1'
    }
  }, {
    collapsePools: antigravityProbe._collapsePools,
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) return response(200, { currentTier: { id: 'free-tier' } });
      if (url.endsWith(':fetchAvailableModels')) {
        modelUrls.push(url);
        if (url.startsWith('https://cloudcode-pa.googleapis.com/')) {
          return response(403, { error: { message: 'The caller does not have permission' } });
        }
        return response(200, {
          models: {
            'gemini-3-pro': {
              displayName: 'Gemini Pro',
              quotaInfo: { remainingFraction: 0.5, resetTime: '2026-09-01T00:00:00Z' }
            }
          }
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.deepEqual(modelUrls, [
    'https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
    'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels'
  ]);
  assert.equal(snapshot.pools[0].remainingFraction, 0.5);
});

test('fetchRemoteSnapshot verifies suspicious full quotas and collapses model pools', async () => {
  const calls = [];
  const snapshot = await antigravityOAuth.fetchRemoteSnapshot({
    id: 'account-1',
    accountEmail: 'User@Example.com',
    credentials: {
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresAt: Date.now() + 3600_000,
      clientId: 'client',
      clientSecret: 'secret',
      projectId: 'project-1'
    }
  }, {
    collapsePools: antigravityProbe._collapsePools,
    fetch: async (url) => {
      calls.push(url);
      if (url.endsWith(':loadCodeAssist')) {
        return response(200, { currentTier: { id: 'standard-tier' } });
      }
      if (url.endsWith(':fetchAvailableModels')) {
        return response(200, {
          models: {
            'gemini-2.5-pro': { displayName: 'Gemini Pro', quotaInfo: { remainingFraction: 1, resetTime: '2026-09-01T00:00:00Z' } },
            'claude-sonnet': { displayName: 'Claude Sonnet', quotaInfo: { remainingFraction: 1, resetTime: '2026-09-01T01:00:00Z' } }
          }
        });
      }
      if (url.endsWith(':retrieveUserQuota')) {
        return response(200, {
          buckets: [
            { modelId: 'gemini-2.5-pro', remainingFraction: 0.4, resetTime: '2026-09-01T02:00:00Z' },
            { modelId: 'claude-sonnet', remainingFraction: 0.7, resetTime: '2026-09-01T03:00:00Z' }
          ]
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });
  assert.equal(snapshot.accountEmail, 'user@example.com');
  assert.equal(snapshot.accountPlan, 'Paid');
  assert.equal(snapshot.sourceDetail, 'oauth');
  assert.deepEqual(snapshot.pools.map((pool) => [pool.name, pool.remainingFraction]), [
    ['Gemini Pro', 0.4],
    ['Claude', 0.7]
  ]);
  assert.equal(calls.some((url) => url.endsWith(':retrieveUserQuota')), true);
});

test('fetchRemoteSnapshot preserves the account plan when both quota endpoints deny access', async () => {
  const snapshot = await antigravityOAuth.fetchRemoteSnapshot({
    id: 'account-1',
    accountEmail: 'User@Example.com',
    credentials: {
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresAt: Date.now() + 3600_000,
      clientId: 'client',
      clientSecret: 'secret',
      projectId: 'project-1'
    }
  }, {
    collapsePools: antigravityProbe._collapsePools,
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) {
        return response(200, { currentTier: { id: 'standard-tier' } });
      }
      if (url.endsWith(':fetchAvailableModels') || url.endsWith(':retrieveUserQuota')) {
        return response(403, { error: { message: 'The caller does not have permission' } });
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.equal(snapshot.accountEmail, 'user@example.com');
  assert.equal(snapshot.accountPlan, 'Paid');
  assert.deepEqual(snapshot.pools, []);
});

test('normalizeManagedAccounts does not expose credentials unless explicitly requested', () => {
  const value = [{
    id: 'one',
    accountEmail: 'USER@example.com',
    credentials: { accessToken: 'secret' }
  }];
  assert.equal(antigravityOAuth.normalizeManagedAccounts(value)[0].credentials, undefined);
  assert.equal(
    antigravityOAuth.normalizeManagedAccounts(value, { includeCredentials: true })[0].credentials.accessToken,
    'secret'
  );
});

test('managedAccountsForCollector preserves account metadata when its credential is missing', () => {
  const accounts = antigravityOAuth.managedAccountsForCollector([{
    id: 'one',
    accountEmail: 'USER@example.com',
    enabled: true
  }], () => null);

  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].accountEmail, 'user@example.com');
  assert.equal(accounts[0].credentials, null);
});

test('fetchRemoteSnapshot backfills missing Gemini 5-hour and weekly from AICode fetchQuotaStatus', async () => {
  const requests = [];
  const snapshot = await antigravityOAuth.fetchRemoteSnapshot({
    id: 'account-1',
    accountEmail: 'user@example.com',
    credentials: {
      accessToken: 'access',
      expiresAt: Date.now() + 3600_000,
      clientId: 'client',
      clientSecret: 'secret',
      projectId: 'project-1'
    }
  }, {
    collapsePools: antigravityProbe._collapsePools,
    quotaSummaryWindows: antigravityProbe._quotaSummaryWindows,
    fetch: async (url, init) => {
      requests.push({ url, method: init?.method, headers: init?.headers });
      if (url.endsWith(':loadCodeAssist')) {
        return response(200, { paidTier: { id: 'g1-pro-tier' } });
      }
      if (url === 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary') {
        return response(200, {
          groups: [{
            displayName: 'Claude and GPT models',
            buckets: [
              { bucketId: '3p-5h', window: '5h', remainingFraction: 1 },
              { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.5, resetTime: '2026-12-30T21:03:00Z' }
            ]
          }]
        });
      }
      if (url === 'https://aicode.googleapis.com/v1alpha:fetchQuotaStatus') {
        return response(200, {
          quotaSummary: {
            groups: [
              {
                displayName: 'Gemini Models',
                buckets: [
                  { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', refreshWindowLabel: 'weekly', remainingFraction: 0.92, resetTime: '2026-12-30T13:09:58Z' },
                  { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', refreshWindowLabel: '5h', remainingFraction: 0.69, resetTime: '2026-12-25T17:52:59Z' }
                ]
              },
              {
                displayName: 'Claude and GPT models',
                buckets: [
                  { bucketId: '3p-weekly', refreshWindowLabel: 'weekly', remainingFraction: 0.99 }
                ]
              }
            ]
          }
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  const aicodeReq = requests.find((req) => req.url === 'https://aicode.googleapis.com/v1alpha:fetchQuotaStatus');
  assert.ok(aicodeReq);
  assert.equal(aicodeReq.method, 'GET');
  assert.equal(aicodeReq.headers['x-aicode-account-track'], 'consumer');
  assert.deepEqual(
    snapshot.windows.map((window) => [window.name, window.kind, window.remainingFraction, window.resetTime]),
    [
      ['Gemini 5-hour', 'session', 0.69, '2026-12-25T17:52:59.000Z'],
      ['Gemini weekly', 'weekly', 0.92, '2026-12-30T13:09:58.000Z'],
      ['Claude/GPT 5-hour', 'session', 1, null],
      ['Claude/GPT weekly', 'weekly', 0.5, '2026-12-30T21:03:00.000Z']
    ]
  );
  // Once AICode fills both missing Gemini windows, production summary backfill is skipped.
  assert.equal(
    requests.some((req) => req.url === 'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary'),
    false
  );
});

test('fetchRemoteSnapshot uses AICode fetchQuotaStatus when Cloud Code summaries are empty', async () => {
  const snapshot = await antigravityOAuth.fetchRemoteSnapshot({
    id: 'account-1',
    accountEmail: 'user@example.com',
    credentials: {
      accessToken: 'access',
      expiresAt: Date.now() + 3600_000,
      clientId: 'client',
      clientSecret: 'secret',
      projectId: 'project-1'
    }
  }, {
    collapsePools: antigravityProbe._collapsePools,
    quotaSummaryWindows: antigravityProbe._quotaSummaryWindows,
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) return response(200, { paidTier: { id: 'g1-pro-tier' } });
      if (url.endsWith(':retrieveUserQuotaSummary')) return response(200, { groups: [] });
      if (url === 'https://aicode.googleapis.com/v1alpha:fetchQuotaStatus') {
        return response(200, {
          quotaSummary: {
            groups: [
              {
                displayName: 'Gemini Models',
                buckets: [
                  { bucketId: 'gemini-weekly', refreshWindowLabel: 'weekly', remainingFraction: 0.95, resetTime: '2026-12-30T13:09:58Z' },
                  { bucketId: 'gemini-5h', refreshWindowLabel: '5h', resetTime: '2026-12-25T17:52:59Z' }
                ]
              }
            ]
          }
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.deepEqual(
    snapshot.windows.map((window) => [window.name, window.kind, window.remainingFraction]),
    [
      ['Gemini 5-hour', 'session', 0],
      ['Gemini weekly', 'weekly', 0.95]
    ]
  );
});

test('fetchRemoteSnapshot surfaces Google account verification without swallowing it as a quota fallback', async () => {
  await assert.rejects(antigravityOAuth.fetchRemoteSnapshot({
    id: 'account-1',
    accountEmail: 'user@example.com',
    credentials: {
      accessToken: 'access',
      expiresAt: Date.now() + 3600_000,
      clientId: 'client',
      clientSecret: 'secret',
      projectId: 'project-1'
    }
  }, {
    collapsePools: antigravityProbe._collapsePools,
    quotaSummaryWindows: antigravityProbe._quotaSummaryWindows,
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) return response(200, { currentTier: { id: 'standard-tier' } });
      if (url.endsWith(':retrieveUserQuotaSummary')) {
        return response(403, {
          code: 403,
          status: 'PERMISSION_DENIED',
          message: 'To continue, verify your account at https://accounts.google.com/signin/continue?token=private'
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  }), (error) => {
    assert.equal(error.status, 'verificationRequired');
    assert.equal(error.httpStatus, 403);
    assert.doesNotMatch(error.message, /token=private/);
    return true;
  });
});
