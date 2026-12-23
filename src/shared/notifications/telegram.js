'use strict';

// Worker-safe Telegram Bot API notification sender.
// Zero Node built-ins; posts plain text via sendMessage and scrubs bot tokens
// from every error, diagnostic entry, and log line.

const {
  validateTelegramBotToken,
  validateTelegramChatId,
  validateWebhookUrl
} = require('./config');

const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org';
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_CHAT_IDS = 50;
const MAX_MESSAGE_LENGTH = 4096;
const MAX_SNIPPET_LENGTH = 256;

function redactTelegramSecret(value, botToken = '') {
  let text = String(value === null || value === undefined ? '' : value);
  if (botToken && typeof botToken === 'string') {
    const trimmed = botToken.trim();
    if (trimmed) {
      text = text.split(trimmed).join('[REDACTED]');
    }
  }
  text = text.replace(/\/bot[^/\s?#]+/gi, '/bot[REDACTED]');
  text = text.replace(/\bbot\d{5,15}:[A-Za-z0-9_-]{10,}/g, 'bot[REDACTED]');
  return text;
}

function extractTelegramConfig(config) {
  const source = config && typeof config === 'object' && config.telegram && typeof config.telegram === 'object' && config.chatIds === undefined
    ? config.telegram
    : (config && typeof config === 'object' ? config : {});
  return {
    chatIds: source.chatIds,
    disableNotification: Boolean(source.disableNotification)
  };
}

function validateStrictChatIds(chatIds) {
  const rawList = [];
  if (typeof chatIds === 'string') {
    for (const part of chatIds.split(/[,;\r\n]+/)) {
      const trimmed = part.trim();
      if (trimmed) rawList.push(trimmed);
    }
  } else if (Array.isArray(chatIds)) {
    for (const entry of chatIds) {
      if (typeof entry !== 'string') {
        return { ok: false, chatIds: [], error: 'Telegram chat ID must be a string' };
      }
      if (/[\r\n]/.test(entry)) {
        return { ok: false, chatIds: [], error: 'Telegram chat ID must not contain CR/LF' };
      }
      const trimmed = entry.trim();
      if (trimmed) rawList.push(trimmed);
    }
  } else {
    return { ok: false, chatIds: [], error: 'At least one valid Telegram chat ID is required' };
  }

  const seen = new Set();
  const valid = [];
  for (const candidate of rawList) {
    if (!validateTelegramChatId(candidate)) {
      return { ok: false, chatIds: [], error: `Invalid Telegram chat ID: ${candidate}` };
    }
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push(candidate);
    if (valid.length >= MAX_CHAT_IDS) break;
  }

  if (valid.length === 0) {
    return { ok: false, chatIds: [], error: 'At least one valid Telegram chat ID is required' };
  }
  return { ok: true, chatIds: valid, error: '' };
}

function createTimeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
  }
  if (typeof AbortController === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error('Telegram API request timed out'));
    }, timeoutMs);
    return {
      signal: controller.signal,
      cleanup: () => clearTimeout(timer)
    };
  }
  return { signal: undefined, cleanup: () => {} };
}

async function readTelegramResponse(response, botToken) {
  if (!response || typeof response.text !== 'function') {
    return { parsed: null, snippet: '' };
  }
  try {
    const raw = await response.text();
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      parsed = null;
    }
    const cleaned = redactTelegramSecret(String(raw || '').replace(/\s+/g, ' ').trim(), botToken);
    const snippet = cleaned.length > MAX_SNIPPET_LENGTH
      ? `${cleaned.slice(0, MAX_SNIPPET_LENGTH)}...`
      : cleaned;
    return { parsed, snippet };
  } catch (_) {
    return { parsed: null, snippet: '' };
  }
}

function resolveApiBaseUrl(rawBase) {
  if (typeof rawBase !== 'string' || !rawBase.trim()) {
    return { ok: true, url: DEFAULT_TELEGRAM_API_BASE };
  }
  const check = validateWebhookUrl(rawBase);
  if (!check.ok) {
    return { ok: false, url: '', error: `Invalid Telegram API base URL: ${check.error}` };
  }
  return { ok: true, url: check.url.replace(/\/+$/, '') };
}

function createTelegramSender(config, options = {}) {
  const fetchImpl = options.fetch || (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  const botToken = typeof options.botToken === 'string' ? options.botToken.trim() : '';
  const logger = options.logger || null;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.floor(options.timeoutMs)
    : DEFAULT_TIMEOUT_MS;
  const baseCheck = resolveApiBaseUrl(options.apiBaseUrl);
  const cfg = extractTelegramConfig(config);

  async function postToChat(endpoint, safeEndpoint, chatId, text, silent, diagnostics) {
    const { signal, cleanup } = createTimeoutSignal(timeoutMs);
    const body = {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
      ...(silent ? { disable_notification: true } : {})
    };
    diagnostics.push(`POST ${safeEndpoint} (chat_id=${chatId})`);
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Token-Monitor'
        },
        body: JSON.stringify(body),
        credentials: 'omit',
        redirect: 'error',
        ...(signal ? { signal } : {})
      });
      const status = Number(response?.status || 0);
      const { parsed, snippet } = await readTelegramResponse(response, botToken);
      const httpOk = Boolean(response?.ok) || (status >= 200 && status < 300);
      const apiOk = parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'ok')
        ? parsed.ok === true
        : true;
      if (httpOk && apiOk) {
        diagnostics.push(`HTTP ${status} OK (chat_id=${chatId})`);
        return { ok: true, status, error: '' };
      }
      const description = parsed && typeof parsed.description === 'string'
        ? redactTelegramSecret(parsed.description.trim(), botToken)
        : '';
      const detail = description || snippet;
      const error = `Telegram API returned HTTP ${status}${detail ? `: ${detail}` : ''}`;
      diagnostics.push(error);
      return { ok: false, status, error };
    } catch (error) {
      const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const rawMessage = isTimeout
        ? 'Telegram API request timed out'
        : (error?.message || 'Telegram API network error');
      const safeMessage = redactTelegramSecret(rawMessage, botToken);
      diagnostics.push(safeMessage);
      return { ok: false, status: 0, error: safeMessage };
    } finally {
      cleanup();
    }
  }

  async function sendMessage({ chatIds, text, disableNotification } = {}) {
    const diagnostics = [];
    if (!fetchImpl) {
      return {
        ok: false,
        partialFailure: false,
        sentCount: 0,
        failedCount: 0,
        failedChats: [],
        status: 0,
        error: 'Fetch transport is not available',
        diagnostics: ['Fetch transport is not available']
      };
    }

    if (!baseCheck.ok) {
      return {
        ok: false,
        partialFailure: false,
        sentCount: 0,
        failedCount: 0,
        failedChats: [],
        status: 0,
        error: baseCheck.error,
        diagnostics: [baseCheck.error]
      };
    }

    if (!botToken) {
      return {
        ok: false,
        partialFailure: false,
        sentCount: 0,
        failedCount: 0,
        failedChats: [],
        status: 0,
        error: 'Telegram bot token is required',
        diagnostics: ['Telegram bot token is required']
      };
    }

    if (!validateTelegramBotToken(botToken)) {
      return {
        ok: false,
        partialFailure: false,
        sentCount: 0,
        failedCount: 0,
        failedChats: [],
        status: 0,
        error: 'Invalid Telegram bot token format',
        diagnostics: ['Invalid Telegram bot token format']
      };
    }

    const chatIdsCheck = validateStrictChatIds(chatIds !== undefined ? chatIds : cfg.chatIds);
    if (!chatIdsCheck.ok) {
      return {
        ok: false,
        partialFailure: false,
        sentCount: 0,
        failedCount: 0,
        failedChats: [],
        status: 0,
        error: chatIdsCheck.error,
        diagnostics: [chatIdsCheck.error]
      };
    }

    const rawText = String(text === null || text === undefined ? '' : text).trim();
    if (!rawText) {
      return {
        ok: false,
        partialFailure: false,
        sentCount: 0,
        failedCount: 0,
        failedChats: [],
        status: 0,
        error: 'Telegram message text is required',
        diagnostics: ['Telegram message text is required']
      };
    }
    const messageText = rawText.length > MAX_MESSAGE_LENGTH
      ? `${rawText.slice(0, MAX_MESSAGE_LENGTH - 3)}...`
      : rawText;
    const silent = disableNotification !== undefined
      ? Boolean(disableNotification)
      : cfg.disableNotification;

    const endpoint = `${baseCheck.url}/bot${botToken}/sendMessage`;
    const safeEndpoint = `${baseCheck.url}/bot[REDACTED]/sendMessage`;

    let sentCount = 0;
    let failedCount = 0;
    const failedChats = [];
    let lastStatus = 0;
    let lastError = '';

    for (const chatId of chatIdsCheck.chatIds) {
      const res = await postToChat(endpoint, safeEndpoint, chatId, messageText, silent, diagnostics);
      lastStatus = res.status;
      if (res.ok) {
        sentCount += 1;
      } else {
        failedCount += 1;
        lastError = res.error;
        failedChats.push({ chatId, error: res.error });
      }
    }

    const ok = sentCount > 0;
    const partialFailure = failedCount > 0 && sentCount > 0;
    const error = sentCount === 0
      ? lastError
      : (partialFailure ? `Delivered to ${sentCount} chat(s); failed for ${failedCount}` : '');
    if ((!ok || partialFailure) && logger && typeof logger.warn === 'function') {
      logger.warn(redactTelegramSecret(
        `Telegram delivery (${sentCount} sent, ${failedCount} failed): ${error}`,
        botToken
      ));
    }

    return {
      ok,
      partialFailure,
      sentCount,
      failedCount,
      failedChats,
      status: lastStatus,
      error,
      diagnostics
    };
  }

  return {
    send: sendMessage,
    sendTest: sendMessage
  };
}

module.exports = {
  DEFAULT_TELEGRAM_API_BASE,
  DEFAULT_TIMEOUT_MS,
  createTelegramSender,
  redactTelegramSecret
};
