'use strict';

// Worker-safe webhook notification sender with shared timeout budget,
// retry backoff on 429/5xx/network errors, and circuit breaker.

const { normalizeNotificationConfig, validateWebhookUrl } = require('./config');
const {
  formatDiscordWebhookPayload,
  formatSlackWebhookPayload
} = require('./payload');

const BREAKER_FAILURE_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 5 * 60 * 1000;
const RETRY_BACKOFF_MS = Object.freeze([250, 750, 1500, 3000, 5000]);
const MAX_SNIPPET_LENGTH = 256;
const TRANSPORT_OWNED_HEADERS = new Set(['content-type', 'content-length', 'host', 'user-agent']);

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

function extractWebhookConfig(config) {
  if (config && typeof config === 'object' && config.webhook && typeof config.webhook === 'object' && !config.url) {
    return normalizeNotificationConfig(config).webhook;
  }
  const normalized = normalizeNotificationConfig({ webhook: config || {} }).webhook;
  return {
    ...normalized,
    rawUrl: typeof config?.url === 'string' ? config.url : normalized.url,
    rawHeaders: config?.headers && typeof config.headers === 'object' && !Array.isArray(config.headers)
      ? config.headers
      : normalized.headers
  };
}

function detectWebhookPlatform(url) {
  if (typeof url !== 'string' || !url.trim()) return 'generic';
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch (_) {
    return 'generic';
  }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  if (
    (host === 'discord.com'
      || host === 'discordapp.com'
      || host === 'canary.discord.com'
      || host === 'ptb.discord.com')
    && pathname.startsWith('/api/webhooks/')
  ) {
    return 'discord';
  }
  if (
    (host === 'hooks.slack.com' || host === 'hooks.slack-gov.com')
    && pathname.startsWith('/services/')
  ) {
    return 'slack';
  }
  return 'generic';
}

function isCanonicalQuotaPulsePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (typeof payload.event !== 'string' || !payload.event.trim()) return false;
  if (typeof payload.title !== 'string' && typeof payload.message !== 'string') return false;
  if (
    Object.hasOwn(payload, 'embeds')
    || Object.hasOwn(payload, 'attachments')
    || Object.hasOwn(payload, 'blocks')
  ) {
    return false;
  }
  return true;
}

function adaptWebhookPayload(url, payload) {
  if (!isCanonicalQuotaPulsePayload(payload)) return payload;
  const platform = detectWebhookPlatform(url);
  if (platform === 'discord') return formatDiscordWebhookPayload(payload);
  if (platform === 'slack') return formatSlackWebhookPayload(payload);
  return payload;
}

function buildRequestHeaders(rawHeaders, bearerToken) {
  const headers = {};
  const hasBearer = Boolean(bearerToken);
  if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    for (const [rawKey, rawValue] of Object.entries(rawHeaders)) {
      if (typeof rawKey !== 'string' || typeof rawValue !== 'string') continue;
      if (/[\r\n\u0000-\u001f\u007f]/.test(rawKey) || /[\r\n\u0000-\u001f\u007f]/.test(rawValue)) continue;
      const key = rawKey.trim();
      const lower = key.toLowerCase();
      if (!key || lower === '__proto__' || lower === 'constructor' || lower === 'prototype') continue;
      if (TRANSPORT_OWNED_HEADERS.has(lower)) continue;
      if (hasBearer && lower === 'authorization') continue;
      const value = rawValue.trim();
      if (value) headers[key] = value;
    }
  }
  headers['Content-Type'] = 'application/json';
  headers['User-Agent'] = 'QuotaPulse';
  if (hasBearer) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  return headers;
}

async function readResponseSnippet(response) {
  if (!response || typeof response.text !== 'function') return '';
  try {
    const text = await response.text();
    const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
    return cleaned.length > MAX_SNIPPET_LENGTH
      ? `${cleaned.slice(0, MAX_SNIPPET_LENGTH)}...`
      : cleaned;
  } catch (_) {
    return '';
  }
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function createWebhookSender(config, options = {}) {
  const fetchImpl = options.fetch || (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const sleep = typeof options.sleep === 'function' ? options.sleep : defaultSleep;
  const logger = options.logger || null;
  const rawBearer = typeof options.bearerToken === 'string' ? options.bearerToken.trim() : '';

  const cfg = extractWebhookConfig(config);
  const timeoutMs = cfg.timeoutSeconds * 1000;
  const maxRetries = cfg.retries;

  let consecutiveFailures = 0;
  let pausedUntilMs = 0;

  async function executeRequest(payload) {
    if (!fetchImpl) {
      return { ok: false, status: 0, snippet: '', error: 'Fetch transport is not available' };
    }
    if (/[\r\n\u0000-\u001f\u007f]/.test(rawBearer)) {
      return { ok: false, status: 0, snippet: '', error: 'Webhook bearer token contains invalid characters' };
    }
    const validation = validateWebhookUrl(cfg.rawUrl ?? cfg.url);
    if (!validation.ok) {
      return { ok: false, status: 0, snippet: '', error: validation.error };
    }

    const headers = buildRequestHeaders(cfg.rawHeaders ?? cfg.headers, rawBearer);
    const wirePayload = adaptWebhookPayload(validation.url, payload === undefined ? {} : payload);
    const body = JSON.stringify(wirePayload);
    const deadline = now() + timeoutMs;

    let lastStatus = 0;
    let lastSnippet = '';
    let lastError = 'Webhook delivery failed';

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const remainingMs = deadline - now();
      if (remainingMs <= 0) {
        lastError = 'Webhook request timed out';
        break;
      }

      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      let timerId = null;
      let timedOut = false;
      if (controller) {
        timerId = setTimeout(() => {
          timedOut = true;
          controller.abort(new Error('Webhook request timed out'));
        }, remainingMs);
      }

      let retryable;
      try {
        const response = await fetchImpl(validation.url, {
          method: 'POST',
          headers,
          body,
          credentials: 'omit',
          redirect: 'error',
          ...(controller ? { signal: controller.signal } : {})
        });
        const status = Number(response?.status || 0);
        const snippet = await readResponseSnippet(response);
        if (response?.ok || (status >= 200 && status < 300)) {
          return { ok: true, status, snippet, error: '' };
        }
        lastStatus = status;
        lastSnippet = snippet;
        lastError = `Webhook returned HTTP ${status}${snippet ? `: ${snippet}` : ''}`;
        retryable = isRetryableStatus(status);
      } catch (error) {
        lastStatus = 0;
        lastSnippet = '';
        const isAbort = timedOut || error?.name === 'AbortError' || error?.name === 'TimeoutError';
        lastError = isAbort
          ? 'Webhook request timed out'
          : (error?.message || 'Webhook network error');
        retryable = !timedOut;
      } finally {
        if (timerId !== null) clearTimeout(timerId);
      }

      if (!retryable || attempt >= maxRetries) {
        break;
      }

      const backoffMs = RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)];
      const remainingAfterAttempt = deadline - now();
      if (remainingAfterAttempt <= 0) {
        lastError = 'Webhook request timed out';
        break;
      }
      await sleep(Math.min(backoffMs, remainingAfterAttempt));
      if (deadline - now() <= 0) {
        lastError = 'Webhook request timed out';
        break;
      }
    }

    return {
      ok: false,
      status: lastStatus,
      snippet: lastSnippet,
      error: lastError
    };
  }

  async function send(payload) {
    const currentMs = now();
    if (pausedUntilMs > 0 && currentMs < pausedUntilMs) {
      return {
        ok: false,
        paused: true,
        status: 0,
        snippet: '',
        error: 'Webhook delivery paused after consecutive failures'
      };
    }

    const result = await executeRequest(payload);
    if (result.ok) {
      consecutiveFailures = 0;
      pausedUntilMs = 0;
      return { ...result, paused: false };
    }

    consecutiveFailures += 1;
    if (consecutiveFailures >= BREAKER_FAILURE_THRESHOLD) {
      pausedUntilMs = now() + BREAKER_COOLDOWN_MS;
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`Webhook circuit breaker opened for ${BREAKER_COOLDOWN_MS / 1000}s: ${result.error}`);
      }
    }
    return { ...result, paused: false };
  }

  async function sendTest(payload) {
    const result = await executeRequest(payload);
    if (result.ok) {
      consecutiveFailures = 0;
      pausedUntilMs = 0;
    }
    return {
      ok: result.ok,
      status: result.status,
      snippet: result.snippet,
      error: result.error
    };
  }

  return {
    send,
    sendTest
  };
}

module.exports = {
  BREAKER_COOLDOWN_MS,
  BREAKER_FAILURE_THRESHOLD,
  RETRY_BACKOFF_MS,
  createWebhookSender,
  detectWebhookPlatform
};
