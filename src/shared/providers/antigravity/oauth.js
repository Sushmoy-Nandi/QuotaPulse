'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const API_BASE_URL = 'https://cloudcode-pa.googleapis.com';
const API_DAILY_BASE_URL = 'https://daily-cloudcode-pa.googleapis.com';
const API_DAILY_SANDBOX_BASE_URL = 'https://daily-cloudcode-pa.sandbox.googleapis.com';
const API_AICODE_BASE_URL = 'https://aicode.googleapis.com';
// Follow Antigravity Hub's current client identity so Cloud Code's
// retrieveUserQuotaSummary does not gate out newer Gemini model groups
// (clients below 2.35.0 can omit Gemini Models / weekly buckets).
const ANTIGRAVITY_CLIENT_VERSION = '2.41.3';
const ANTIGRAVITY_CLIENT_CHANGELIST = '1047239238';
const ANTIGRAVITY_USER_AGENT = `antigravity/hub/${ANTIGRAVITY_CLIENT_VERSION} (aidev_client; os_type=darwin; arch=arm64; cl=${ANTIGRAVITY_CLIENT_CHANGELIST})`;
const ANTIGRAVITY_ONBOARD_USER_AGENT = `${ANTIGRAVITY_USER_AGENT} google-api-nodejs-client/10.3.0`;
const ANTIGRAVITY_GOOG_API_CLIENT = 'gl-node/22.21.1';
const SCOPES = Object.freeze([
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/aicode',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs'
]);
const REFRESH_SAFETY_MS = 60_000;
const OAUTH_CLIENT_ID_PATTERN = /(?<![A-Za-z0-9_-])[0-9]+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com(?![A-Za-z0-9._-])/g;
const OAUTH_CLIENT_SECRET_PATTERN = /(?<![A-Za-z0-9_-])GOCSPX-[A-Za-z0-9_-]{28}(?![A-Za-z0-9_-])/g;
const ANTIGRAVITY_METADATA = Object.freeze({ ideType: 'ANTIGRAVITY' });
const ANTIGRAVITY_CONTROL_PLANE_METADATA = Object.freeze({
  ide_type: 'ANTIGRAVITY',
  ide_version: ANTIGRAVITY_CLIENT_VERSION,
  ide_name: 'antigravity'
});

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function normalizeEmail(value) {
  return trimmed(value).toLowerCase();
}

function accountKey(email) {
  const normalized = normalizeEmail(email);
  if (!normalized) return '';
  const hash = crypto.createHash('sha256');
  hash.update('antigravity').update('\0').update(normalized).update('\0');
  return `sha256:${hash.digest('hex')}`;
}

function normalizeManagedAccounts(value, options = {}) {
  if (!Array.isArray(value)) return [];
  const seenIds = new Set();
  const seenAccounts = new Set();
  return value.flatMap((entry) => {
    const id = trimmed(entry?.id);
    const accountEmail = normalizeEmail(entry?.accountEmail || entry?.email);
    const identity = accountKey(accountEmail);
    if (!id || !accountEmail || seenIds.has(id) || seenAccounts.has(identity)) return [];
    seenIds.add(id);
    seenAccounts.add(identity);
    const normalized = {
      id,
      accountKey: trimmed(entry?.accountKey) || identity,
      accountEmail,
      accountLabel: trimmed(entry?.accountLabel),
      enabled: entry?.enabled !== false,
      addedAt: trimmed(entry?.addedAt),
      updatedAt: trimmed(entry?.updatedAt)
    };
    if (options.includeCredentials === true && entry?.credentials && typeof entry.credentials === 'object') {
      normalized.credentials = { ...entry.credentials };
    }
    return [normalized];
  });
}

function managedAccountsForCollector(value, readCredential) {
  if (typeof readCredential !== 'function') throw new TypeError('readCredential is required');
  return normalizeManagedAccounts(value).map((account) => ({
    ...account,
    credentials: readCredential(account.id)
  }));
}

function parseClientFromText(content) {
  const text = String(content || '');
  const marker = 'vs/platform/cloudCode/common/oauthClient.js';
  const markerIndex = text.indexOf(marker);
  const focused = markerIndex >= 0 ? text.slice(markerIndex, markerIndex + 4000) : text;
  const ids = unique(focused.match(OAUTH_CLIENT_ID_PATTERN) || []);
  const secrets = unique(focused.match(OAUTH_CLIENT_SECRET_PATTERN) || []);
  if (ids.length === 0 || secrets.length === 0) return null;
  if (secrets.length === 1 && ids.length > 1) {
    return { clientId: ids.at(-1), clientSecret: secrets[0] };
  }
  return { clientId: ids[0], clientSecret: secrets[0] };
}

function candidateOAuthArtifacts(options = {}) {
  const home = options.home || os.homedir();
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  if (options.applicationRoots) {
    const relative = [
      'Contents/Resources/app/out/main.js',
      'Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm',
      'Contents/Resources/app/extensions/antigravity/bin/language_server_macos_x64',
      'Contents/Resources/app/extensions/antigravity/bin/language_server_macos',
      'Contents/Resources/bin/language_server',
      'Contents/Resources/bin/language_server_macos',
      'Contents/MacOS/Gemini',
      'resources/app/out/main.js',
      'resources/app/extensions/antigravity/bin/language_server_windows_x64.exe',
      'resources/bin/language_server.exe',
      'resources/app/extensions/antigravity/bin/language_server_linux_x64',
      'resources/bin/language_server'
    ];
    return options.applicationRoots.flatMap((root) => relative.map((entry) => path.join(root, entry)));
  }
  if (platform === 'win32') {
    const localAppData = trimmed(env.LOCALAPPDATA) || path.join(home, 'AppData', 'Local');
    const programFiles = trimmed(env.ProgramFiles) || 'C:\\Program Files';
    const roots = [
      path.join(localAppData, 'Programs', 'Antigravity IDE'),
      path.join(localAppData, 'Programs', 'Antigravity'),
      path.join(localAppData, 'Antigravity IDE'),
      path.join(localAppData, 'Antigravity'),
      path.join(programFiles, 'Antigravity IDE'),
      path.join(programFiles, 'Antigravity')
    ];
    const relative = [
      'resources\\app\\out\\main.js',
      'resources\\app.asar',
      'resources\\app\\extensions\\antigravity\\bin\\language_server_windows_x64.exe',
      'resources\\app\\extensions\\antigravity\\bin\\language_server_windows_arm64.exe',
      'resources\\bin\\language_server.exe'
    ];
    return roots.flatMap((root) => relative.map((entry) => path.join(root, entry)));
  }
  if (platform === 'linux') {
    const roots = [
      '/usr/share/antigravity-ide',
      '/usr/share/antigravity',
      '/opt/Antigravity IDE',
      '/opt/Antigravity',
      path.join(home, '.local', 'share', 'antigravity-ide'),
      path.join(home, '.local', 'share', 'antigravity')
    ];
    const relative = [
      'resources/app/out/main.js',
      'resources/app/extensions/antigravity/bin/language_server_linux_x64',
      'resources/app/extensions/antigravity/bin/language_server_linux_arm64',
      'resources/bin/language_server'
    ];
    return roots.flatMap((root) => relative.map((entry) => path.join(root, entry)));
  }
  const roots = [
    '/Applications/Antigravity IDE.app',
    path.join(home, 'Applications', 'Antigravity IDE.app'),
    '/Applications/Antigravity.app',
    path.join(home, 'Applications', 'Antigravity.app'),
    '/Applications/Gemini.app',
    path.join(home, 'Applications', 'Gemini.app')
  ];
  const relative = [
    // Prefer the small JavaScript artifact so normal sign-in never decodes a
    // large language-server binary on the Electron main thread.
    'Contents/Resources/app/out/main.js',
    'Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm',
    'Contents/Resources/app/extensions/antigravity/bin/language_server_macos_x64',
    'Contents/Resources/app/extensions/antigravity/bin/language_server_macos',
    'Contents/Resources/bin/language_server',
    'Contents/Resources/bin/language_server_macos',
    'Contents/MacOS/Gemini'
  ];
  return roots.flatMap((root) => relative.map((entry) => path.join(root, entry)));
}

function discoverOAuthClient(options = {}) {
  const env = options.env || process.env;
  const configuredId = trimmed(env.ANTIGRAVITY_OAUTH_CLIENT_ID);
  const configuredSecret = trimmed(env.ANTIGRAVITY_OAUTH_CLIENT_SECRET);
  if (configuredId && configuredSecret) return { clientId: configuredId, clientSecret: configuredSecret };
  const fsApi = options.fs || fs;
  for (const filePath of candidateOAuthArtifacts(options)) {
    try {
      const stat = fsApi.statSync(filePath);
      if (!stat.isFile() || stat.size > 256 * 1024 * 1024) continue;
      const client = parseClientFromText(fsApi.readFileSync(filePath).toString('latin1'));
      if (client) return client;
    } catch (error) {
      if (error?.code !== 'ENOENT') options.logger?.(`Could not inspect ${filePath}: ${error.message}`);
    }
  }
  return null;
}

function generatePkce() {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

function authorizationUrl({ clientId, redirectUri, state, codeChallenge }) {
  const challenge = trimmed(codeChallenge);
  if (!challenge) throw new TypeError('codeChallenge is required');
  const url = new URL(AUTH_URL);
  url.searchParams.set('client_id', trimmed(clientId));
  url.searchParams.set('redirect_uri', trimmed(redirectUri));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', SCOPES.join(' '));
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'select_account consent');
  url.searchParams.set('state', trimmed(state));
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

function formBody(values) {
  return new URLSearchParams(Object.entries(values).filter(([, value]) => trimmed(value))).toString();
}

function errorWithStatus(status, message, httpStatus = null) {
  const error = new Error(message);
  error.status = status;
  if (Number.isInteger(httpStatus)) error.httpStatus = httpStatus;
  return error;
}

function googleVerificationRequired(status, body) {
  if (status !== 403) return false;
  const detail = trimmed(body?.error?.message || body?.message || body?.error_description || body?.error);
  if (!/\bverify (?:your )?account\b/i.test(detail)) return false;
  const urls = detail.match(/https?:\/\/[^\s"'<>]+/gi) || [];
  return urls.some((value) => {
    try { return new URL(value).hostname === 'accounts.google.com'; } catch (_) { return false; }
  });
}

async function responseJson(response, action) {
  let body = null;
  try { body = await response.json(); } catch (_) {}
  if (response?.ok) return body || {};
  const status = Number(response?.status);
  const detail = trimmed(body?.error_description || body?.error?.message || body?.error) || `HTTP ${status || 0}`;
  if (status === 400 || status === 401) throw errorWithStatus('unauthorized', `${action}: ${detail}`, status);
  if (googleVerificationRequired(status, body)) {
    throw errorWithStatus(
      'verificationRequired',
      'Google requires account verification. Open Antigravity and complete verification, then refresh.',
      status
    );
  }
  if (status === 403) throw errorWithStatus('permissionDenied', `${action}: ${detail}`, status);
  if (status === 429) throw errorWithStatus('rateLimited', `${action}: ${detail}`, status);
  throw errorWithStatus('unavailable', `${action}: ${detail}`, status);
}

async function exchangeAuthorizationCode({ code, client, redirectUri, codeVerifier }, deps = {}) {
  const verifier = trimmed(codeVerifier);
  if (!verifier) throw new TypeError('codeVerifier is required');
  const fetchFn = deps.fetch || fetch;
  const response = await fetchFn(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: formBody({
      client_id: client?.clientId,
      client_secret: client?.clientSecret,
      code,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri
    }),
    signal: deps.signal
  });
  const payload = await responseJson(response, 'Google OAuth exchange failed');
  if (!trimmed(payload.access_token)) throw errorWithStatus('unauthorized', 'Google OAuth exchange returned no access token');
  const nowMs = (deps.now || Date.now)();
  const scope = trimmed(payload.scope);
  return {
    accessToken: trimmed(payload.access_token),
    refreshToken: trimmed(payload.refresh_token),
    expiresAt: nowMs + Math.max(0, Number(payload.expires_in) || 0) * 1000,
    idToken: trimmed(payload.id_token),
    clientId: trimmed(client?.clientId),
    clientSecret: trimmed(client?.clientSecret),
    projectId: '',
    ...(scope ? { scope } : {})
  };
}

async function fetchGoogleIdentity(credential, deps = {}) {
  const response = await (deps.fetch || fetch)(USERINFO_URL, {
    headers: { authorization: `Bearer ${trimmed(credential?.accessToken)}` },
    signal: deps.signal
  });
  const payload = await responseJson(response, 'Google account lookup failed');
  const email = normalizeEmail(payload.email);
  if (!email) throw errorWithStatus('unavailable', 'Google account lookup returned no email');
  return { email, name: trimmed(payload.name), picture: trimmed(payload.picture) };
}

async function refreshCredential(credential, deps = {}) {
  const expiresAt = Number(credential?.expiresAt);
  const nowMs = (deps.now || Date.now)();
  if (trimmed(credential?.accessToken) && (!Number.isFinite(expiresAt) || expiresAt - nowMs > REFRESH_SAFETY_MS)) {
    return { ...credential };
  }
  const refreshToken = trimmed(credential?.refreshToken);
  const clientId = trimmed(credential?.clientId);
  const clientSecret = trimmed(credential?.clientSecret);
  if (!refreshToken || !clientId || !clientSecret) throw errorWithStatus('unauthorized', 'Antigravity Google account needs to be added again');
  const response = await (deps.fetch || fetch)(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: formBody({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
    signal: deps.signal
  });
  const payload = await responseJson(response, 'Google OAuth refresh failed');
  const scope = trimmed(payload.scope) || trimmed(credential?.scope);
  const updated = {
    ...credential,
    accessToken: trimmed(payload.access_token),
    refreshToken: trimmed(payload.refresh_token) || refreshToken,
    expiresAt: nowMs + Math.max(0, Number(payload.expires_in) || 0) * 1000,
    idToken: trimmed(payload.id_token) || trimmed(credential?.idToken),
    ...(scope ? { scope } : {})
  };
  if (!updated.accessToken) throw errorWithStatus('unauthorized', 'Google OAuth refresh returned no access token');
  await deps.onCredentialRenewed?.(updated, credential);
  return updated;
}

async function cloudCodeRequest(endpoint, accessToken, body, deps = {}, options = {}) {
  const baseUrl = trimmed(options.baseUrl) || API_BASE_URL;
  const response = await (deps.fetch || fetch)(`${baseUrl}${endpoint}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: '*/*',
      'content-type': 'application/json',
      'user-agent': trimmed(options.userAgent) || ANTIGRAVITY_USER_AGENT,
      ...(options.headers || {})
    },
    body: JSON.stringify(body || {}),
    signal: deps.signal
  });
  return responseJson(response, `Antigravity API ${endpoint} failed`);
}

async function aicodeRequest(endpoint, accessToken, deps = {}, options = {}) {
  const baseUrl = trimmed(options.baseUrl) || API_AICODE_BASE_URL;
  const response = await (deps.fetch || fetch)(`${baseUrl}${endpoint}`, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json',
      'user-agent': trimmed(options.userAgent) || ANTIGRAVITY_USER_AGENT,
      'x-aicode-account-track': 'consumer',
      ...(options.headers || {})
    },
    signal: deps.signal
  });
  return responseJson(response, `Antigravity AICode ${endpoint} failed`);
}

async function fetchAicodeSummaryWindows(accessToken, quotaSummaryWindows, deps = {}) {
  if (typeof quotaSummaryWindows !== 'function') return [];
  try {
    const status = await aicodeRequest('/v1alpha:fetchQuotaStatus', accessToken, deps);
    return quotaSummaryWindows(status);
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    deps.logger?.(`Antigravity AICode quota status unavailable: ${error.message}`);
    return [];
  }
}

function projectIdFrom(value) {
  for (const container of [value, value?.response]) {
    for (const key of ['cloudaicompanionProject', 'projectId', 'project']) {
      const project = container?.[key];
      const id = trimmed(typeof project === 'string' ? project : project?.value || project?.id || project?.projectId);
      if (id) return id;
    }
  }
  return '';
}

function planFromLoadResponse(response, credential) {
  const direct = trimmed(response?.planInfo?.planType);
  if (direct) return direct;
  const paidTierId = trimmed(response?.paidTier?.id).toLowerCase();
  if (paidTierId === 'g1-pro-tier') return 'Pro';
  const paidTierName = trimmed(response?.paidTier?.name);
  if (paidTierName) return paidTierName;
  const tierId = trimmed(response?.currentTier?.id);
  if (tierId === 'standard-tier') return 'Paid';
  if (tierId === 'legacy-tier') return 'Legacy';
  if (tierId === 'free-tier') return hostedDomainFromIdToken(credential?.idToken) ? 'Workspace' : 'Free';
  return trimmed(response?.currentTier?.name);
}

function hostedDomainFromIdToken(idToken) {
  try {
    const payload = String(idToken || '').split('.')[1];
    if (!payload) return '';
    return trimmed(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))?.hd);
  } catch (_) {
    return '';
  }
}

function onboardTier(response) {
  const allowed = Array.isArray(response?.allowedTiers) ? response.allowedTiers : [];
  return trimmed(allowed.find((tier) => tier?.isDefault === true)?.id)
    || trimmed(allowed.find((tier) => tier?.id)?.id)
    || trimmed(response?.paidTier?.id)
    || trimmed(response?.currentTier?.id)
    || 'free-tier';
}

function delay(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason || errorWithStatus('unavailable', 'Operation cancelled'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason || errorWithStatus('unavailable', 'Operation cancelled'));
    };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

async function resolveProjectId(loadResponse, credential, deps = {}) {
  const stored = trimmed(credential?.projectId);
  if (stored) return stored;
  const loaded = projectIdFrom(loadResponse);
  if (loaded) return loaded;
  const tierId = onboardTier(loadResponse);
  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const onboarded = await cloudCodeRequest('/v1internal:onboardUser', credential.accessToken, {
        tier_id: tierId,
        metadata: ANTIGRAVITY_CONTROL_PLANE_METADATA
      }, deps, {
        baseUrl: API_DAILY_BASE_URL,
        userAgent: ANTIGRAVITY_ONBOARD_USER_AGENT,
        headers: { 'x-goog-api-client': ANTIGRAVITY_GOOG_API_CLIENT }
      });
      const projectId = projectIdFrom(onboarded);
      if (projectId) return projectId;
      if (attempt < 4) await (deps.delay || delay)(2000, deps.signal);
    }
  } catch (error) {
    deps.logger?.(`Antigravity onboarding failed: ${error.message}`);
  }
  return '';
}

async function fetchAvailableModels(accessToken, projectBody, deps = {}) {
  const baseUrls = Array.isArray(deps.antigravityModelBaseUrls) && deps.antigravityModelBaseUrls.length > 0
    ? deps.antigravityModelBaseUrls
    : [API_BASE_URL, API_DAILY_BASE_URL, API_DAILY_SANDBOX_BASE_URL];
  let lastError = null;
  for (const baseUrl of baseUrls) {
    try {
      return await cloudCodeRequest('/v1internal:fetchAvailableModels', accessToken, projectBody, deps, { baseUrl });
    } catch (error) {
      lastError = error;
      if (error?.status === 'unauthorized' || error?.status === 'verificationRequired' || error?.status === 'rateLimited') throw error;
    }
  }
  throw lastError || errorWithStatus('unavailable', 'Antigravity model endpoints returned no response');
}

function clampFraction(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(1, number)) : null;
}

function modelsFromAvailable(response) {
  const models = response?.models && typeof response.models === 'object' ? response.models : {};
  return Object.entries(models).flatMap(([modelId, value]) => {
    if (!value?.quotaInfo) return [];
    return [{
      modelId,
      label: trimmed(value.displayName || value.label) || modelId,
      remainingFraction: clampFraction(value.quotaInfo.remainingFraction),
      resetTime: trimmed(value.quotaInfo.resetTime) || null
    }];
  });
}

function modelsFromBuckets(response) {
  const byModel = new Map();
  for (const bucket of Array.isArray(response?.buckets) ? response.buckets : []) {
    const modelId = trimmed(bucket?.modelId);
    if (!modelId) continue;
    const next = {
      modelId,
      label: modelId,
      remainingFraction: clampFraction(bucket?.remainingFraction),
      resetTime: trimmed(bucket?.resetTime) || null
    };
    const current = byModel.get(modelId);
    if (!current || (next.remainingFraction ?? Infinity) < (current.remainingFraction ?? Infinity)) byModel.set(modelId, next);
  }
  return [...byModel.values()];
}

function mergeVerifiedModels(available, verified) {
  const byId = new Map(verified.map((model) => [normalizeEmail(model.modelId), model]));
  const merged = [];
  for (const model of available) {
    const match = byId.get(normalizeEmail(model.modelId));
    if (!match) continue;
    byId.delete(normalizeEmail(model.modelId));
    merged.push({
      ...model,
      remainingFraction: match.remainingFraction ?? model.remainingFraction,
      resetTime: match.resetTime || model.resetTime
    });
  }
  for (const model of byId.values()) if (model.remainingFraction !== null) merged.push(model);
  return merged;
}

function parseResetTime(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = typeof value === 'number'
    ? new Date(value > 20_000_000_000 ? value : value * 1000)
    : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function hasSummaryWindow(windows, groupPrefix, kind) {
  return (Array.isArray(windows) ? windows : []).some((window) => (
    String(window?.name || '').startsWith(groupPrefix)
    && (!kind || window?.kind === kind)
    && window?.remainingFraction !== null
  ));
}

function isGeminiQuotaModel(model) {
  const modelId = trimmed(model?.modelId).toLowerCase();
  const label = trimmed(model?.label).toLowerCase();
  if (!modelId && !label) return false;
  if (modelId.startsWith('tab_')) return false;
  return modelId.includes('gemini') || label.includes('gemini');
}

function geminiWindowFromModels(models) {
  let best = null;
  for (const model of Array.isArray(models) ? models : []) {
    if (!isGeminiQuotaModel(model)) continue;
    if (typeof model?.remainingFraction !== 'number' || !Number.isFinite(model.remainingFraction)) continue;
    const resetTime = parseResetTime(model.resetTime);
    if (!best) {
      best = { remainingFraction: model.remainingFraction, resetTime };
      continue;
    }
    if (model.remainingFraction < best.remainingFraction) {
      best = { remainingFraction: model.remainingFraction, resetTime };
    } else if (model.remainingFraction === best.remainingFraction) {
      if (resetTime && (!best.resetTime || resetTime < best.resetTime)) {
        best = { remainingFraction: model.remainingFraction, resetTime };
      }
    }
  }
  if (!best) return null;
  return {
    kind: 'session',
    name: 'Gemini 5-hour',
    remainingFraction: best.remainingFraction,
    resetTime: best.resetTime,
    resetDescription: '',
    showMeter: true
  };
}

function sortSummaryWindows(windows) {
  const groupRank = (name) => (
    String(name || '').startsWith('Gemini ') ? 0 : String(name || '').startsWith('Claude/GPT ') ? 1 : 2
  );
  const kindRank = (kind) => (kind === 'session' ? 0 : 1);
  return [...(Array.isArray(windows) ? windows : [])]
    .sort((a, b) => groupRank(a.name) - groupRank(b.name) || kindRank(a.kind) - kindRank(b.kind));
}

function mergeSummaryWindows(primaryWindows, extraWindows) {
  const primary = Array.isArray(primaryWindows) ? primaryWindows : [];
  const extras = Array.isArray(extraWindows) ? extraWindows : (extraWindows ? [extraWindows] : []);
  const existingKeys = new Set(
    primary
      .filter((window) => window && window.remainingFraction !== null)
      .map((window) => `${String(window.kind || '').toLowerCase()}:${String(window.name || '').trim().toLowerCase()}`)
  );
  const merged = [...primary];
  for (const extra of extras) {
    if (!extra || extra.remainingFraction === null) continue;
    const key = `${String(extra.kind || '').toLowerCase()}:${String(extra.name || '').trim().toLowerCase()}`;
    if (existingKeys.has(key)) continue;
    // Drop any disabled/null placeholder for the same window before inserting a live reading.
    const placeholderIndex = merged.findIndex(
      (window) => `${String(window?.kind || '').toLowerCase()}:${String(window?.name || '').trim().toLowerCase()}` === key
    );
    if (placeholderIndex >= 0) merged.splice(placeholderIndex, 1, extra);
    else merged.push(extra);
    existingKeys.add(key);
  }
  return sortSummaryWindows(merged);
}

async function fetchGeminiBackfillWindow(accessToken, projectBody, baseUrl, deps = {}) {
  try {
    const quota = await cloudCodeRequest('/v1internal:retrieveUserQuota', accessToken, projectBody, deps, { baseUrl });
    const window = geminiWindowFromModels(modelsFromBuckets(quota));
    if (window) return window;
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    deps.logger?.(`Antigravity Gemini quota backfill via retrieveUserQuota unavailable: ${error.message}`);
  }
  try {
    const available = await cloudCodeRequest('/v1internal:fetchAvailableModels', accessToken, projectBody, deps, { baseUrl });
    return geminiWindowFromModels(modelsFromAvailable(available));
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    deps.logger?.(`Antigravity Gemini quota backfill via fetchAvailableModels unavailable: ${error.message}`);
    return null;
  }
}

async function fetchRemoteSnapshot(account, deps = {}) {
  let credential = await refreshCredential(account?.credential || account?.credentials, {
    ...deps,
    onCredentialRenewed: async (updated, previous) => deps.onCredentialRenewed?.(account, updated, previous)
  });
  const loadResponse = await cloudCodeRequest('/v1internal:loadCodeAssist', credential.accessToken, {
    metadata: ANTIGRAVITY_METADATA
  }, deps);
  const projectId = await resolveProjectId(loadResponse, credential, deps);
  if (projectId && projectId !== trimmed(credential.projectId)) {
    const previous = credential;
    credential = { ...credential, projectId };
    await deps.onCredentialRenewed?.(account, credential, previous);
  }
  const projectBody = projectId ? { project: projectId } : {};
  const quotaSummaryWindows = deps.quotaSummaryWindows;
  if (typeof quotaSummaryWindows === 'function') {
    // The CLI consumes the daily service's quota. Production can return a
    // different Gemini window for the same credential and project, including
    // an unused 100% window, so a successful production response is not a
    // reason to skip daily. Retain production for older endpoint deployments.
    for (const baseUrl of [API_DAILY_BASE_URL, API_BASE_URL]) {
      try {
        const summary = await cloudCodeRequest(
          '/v1internal:retrieveUserQuotaSummary',
          credential.accessToken,
          projectBody,
          deps,
          { baseUrl }
        );
        const windows = quotaSummaryWindows(summary);
        if (windows.some((window) => window.remainingFraction !== null)) {
          let mergedWindows = windows;
          const hasAnyWeekly = () => mergedWindows.some((window) => window?.kind === 'weekly' && window.remainingFraction !== null);
          const missingGeminiSession = () => !hasSummaryWindow(mergedWindows, 'Gemini ', 'session');
          const missingGeminiWeekly = () => hasAnyWeekly() && !hasSummaryWindow(mergedWindows, 'Gemini ', 'weekly');
          if (missingGeminiSession() || missingGeminiWeekly()) {
            const aicodeWindows = (await fetchAicodeSummaryWindows(credential.accessToken, quotaSummaryWindows, deps))
              .filter((window) => String(window?.name || '').startsWith('Gemini ') && window.remainingFraction !== null);
            if (aicodeWindows.length > 0) {
              mergedWindows = mergeSummaryWindows(mergedWindows, aicodeWindows);
            }
          }
          if (baseUrl === API_DAILY_BASE_URL && (missingGeminiSession() || missingGeminiWeekly())) {
            try {
              const prodSummary = await cloudCodeRequest(
                '/v1internal:retrieveUserQuotaSummary',
                credential.accessToken,
                projectBody,
                deps,
                { baseUrl: API_BASE_URL }
              );
              const prodWindows = quotaSummaryWindows(prodSummary).filter((window) => (
                String(window?.name || '').startsWith('Gemini ') && window.remainingFraction !== null
              ));
              if (prodWindows.length > 0) {
                mergedWindows = mergeSummaryWindows(mergedWindows, prodWindows);
              }
            } catch (error) {
              if (deps.signal?.aborted) throw error;
              deps.logger?.(`Antigravity production Gemini summary backfill unavailable: ${error.message}`);
            }
          }
          if (missingGeminiSession()) {
            const geminiWindow = await fetchGeminiBackfillWindow(credential.accessToken, projectBody, baseUrl, deps);
            if (geminiWindow) mergedWindows = mergeSummaryWindows(mergedWindows, geminiWindow);
          }
          return {
            accountEmail: normalizeEmail(account?.accountEmail),
            accountPlan: planFromLoadResponse(loadResponse, credential),
            windows: mergedWindows,
            sourceDetail: 'oauth'
          };
        }
      } catch (error) {
        if (error?.status === 'unauthorized' || error?.status === 'verificationRequired' || error?.status === 'rateLimited') throw error;
        deps.logger?.(`Antigravity quota summary unavailable: ${error.message}`);
      }
    }
    const aicodeFallback = await fetchAicodeSummaryWindows(credential.accessToken, quotaSummaryWindows, deps);
    if (aicodeFallback.some((window) => window.remainingFraction !== null)) {
      return {
        accountEmail: normalizeEmail(account?.accountEmail),
        accountPlan: planFromLoadResponse(loadResponse, credential),
        windows: aicodeFallback,
        sourceDetail: 'oauth'
      };
    }
  }
  let models;
  try {
    const availableResponse = await fetchAvailableModels(credential.accessToken, projectBody, deps);
    models = modelsFromAvailable(availableResponse);
    if (models.length > 0 && models.every((model) => model.remainingFraction !== null && model.remainingFraction >= 0.999)) {
      try {
        const verified = modelsFromBuckets(await cloudCodeRequest('/v1internal:retrieveUserQuota', credential.accessToken, projectBody, deps));
        models = verified.some((model) => model.remainingFraction !== null) ? mergeVerifiedModels(models, verified) : [];
      } catch (error) {
        if (error?.status !== 'permissionDenied') throw error;
        models = [];
      }
    }
  } catch (error) {
    if (error?.status !== 'permissionDenied') throw error;
    try {
      models = modelsFromBuckets(await cloudCodeRequest('/v1internal:retrieveUserQuota', credential.accessToken, projectBody, deps));
    } catch (quotaError) {
      if (quotaError?.status !== 'permissionDenied') throw quotaError;
      models = [];
    }
  }
  const collapsePools = deps.collapsePools;
  if (typeof collapsePools !== 'function') throw new TypeError('collapsePools dependency is required');
  return {
    accountEmail: normalizeEmail(account?.accountEmail),
    accountPlan: planFromLoadResponse(loadResponse, credential),
    pools: collapsePools(models),
    sourceDetail: 'oauth'
  };
}

module.exports = {
  AUTH_URL,
  TOKEN_URL,
  USERINFO_URL,
  SCOPES,
  accountKey,
  authorizationUrl,
  candidateOAuthArtifacts,
  discoverOAuthClient,
  exchangeAuthorizationCode,
  fetchGoogleIdentity,
  fetchRemoteSnapshot,
  generatePkce,
  modelsFromAvailable,
  modelsFromBuckets,
  managedAccountsForCollector,
  normalizeManagedAccounts,
  parseClientFromText,
  refreshCredential,
  _mergeVerifiedModels: mergeVerifiedModels,
  _planFromLoadResponse: planFromLoadResponse
};
