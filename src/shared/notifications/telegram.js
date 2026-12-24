'use strict';

// Worker-safe Telegram Bot API notification sender.
// Zero Node built-ins; posts formatted HTML alerts with optional branded
// provider header photos (sendPhoto -> sendMessage automatic fallback) and
// scrubs bot tokens from every error, diagnostic entry, and log line.

const {
  validateTelegramBotToken,
  validateTelegramChatId,
  validateWebhookUrl
} = require('./config');

const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org';
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_CHAT_IDS = 50;
const MAX_MESSAGE_LENGTH = 4096;
const MAX_PHOTO_CAPTION_LENGTH = 1024;
const MAX_SNIPPET_LENGTH = 256;
const ALLOWED_PARSE_MODES = new Set(['HTML', 'Markdown', 'MarkdownV2']);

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

function resolvePhotoUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  const check = validateWebhookUrl(rawUrl);
  return check.ok ? check.url : '';
}

function normalizeParseMode(rawMode) {
  if (typeof rawMode !== 'string') return '';
  const trimmed = rawMode.trim();
  return ALLOWED_PARSE_MODES.has(trimmed) ? trimmed : '';
}

function clampText(raw, maxLength) {
  const text = String(raw === null || raw === undefined ? '' : raw).trim();
  if (!text) return '';
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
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

  async function postJson(endpoint, safeEndpoint, chatId, body, diagnostics) {
    const { signal, cleanup } = createTimeoutSignal(timeoutMs);
    diagnostics.push(`POST ${safeEndpoint} (chat_id=${chatId})`);
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'QuotaPulse'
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

  async function sendToSingleChat({
    chatId,
    plainText,
    formattedText,
    parseMode,
    photoUrl,
    replyMarkup,
    silent,
    diagnostics
  }) {
    const sendPhotoEndpoint = `${baseCheck.url}/bot${botToken}/sendPhoto`;
    const safeSendPhotoEndpoint = `${baseCheck.url}/bot[REDACTED]/sendPhoto`;
    const sendMessageEndpoint = `${baseCheck.url}/bot${botToken}/sendMessage`;
    const safeSendMessageEndpoint = `${baseCheck.url}/bot[REDACTED]/sendMessage`;
    const validReplyMarkup = replyMarkup && typeof replyMarkup === 'object' && !Array.isArray(replyMarkup)
      ? replyMarkup
      : null;

    const canSendPhoto = Boolean(photoUrl) && formattedText.length <= MAX_PHOTO_CAPTION_LENGTH;
    if (canSendPhoto) {
      const photoBody = {
        chat_id: chatId,
        photo: photoUrl,
        caption: formattedText,
        ...(parseMode ? { parse_mode: parseMode } : {}),
        ...(validReplyMarkup ? { reply_markup: validReplyMarkup } : {}),
        ...(silent ? { disable_notification: true } : {})
      };
      const photoRes = await postJson(sendPhotoEndpoint, safeSendPhotoEndpoint, chatId, photoBody, diagnostics);
      if (photoRes.ok) {
        return photoRes;
      }
      // Fall back to sendMessage only for photo/caption-specific client errors
      // (e.g., Telegram unable to fetch the banner URL or caption rejected);
      // fail fast on auth (401/403), rate-limit (429), 5xx, or network errors
      // so Hub/Worker retry backoff runs cleanly without doubling traffic.
      const photoSpecificFailure = photoRes.status === 400
        || photoRes.status === 404
        || photoRes.status === 413
        || photoRes.status === 415;
      if (!photoSpecificFailure) {
        return photoRes;
      }
      diagnostics.push(`Falling back to sendMessage for chat_id=${chatId}`);
    }

    const messageText = clampText(formattedText, MAX_MESSAGE_LENGTH);
    const msgBody = {
      chat_id: chatId,
      text: messageText,
      disable_web_page_preview: true,
      ...(parseMode ? { parse_mode: parseMode } : {}),
      ...(validReplyMarkup ? { reply_markup: validReplyMarkup } : {}),
      ...(silent ? { disable_notification: true } : {})
    };
    const msgRes = await postJson(sendMessageEndpoint, safeSendMessageEndpoint, chatId, msgBody, diagnostics);
    if (msgRes.ok || !parseMode || !plainText || plainText === formattedText) {
      return msgRes;
    }

    // Last-resort plain-text fallback if Telegram rejected HTML entity markup.
    if (msgRes.status === 400 && /parse entities/i.test(msgRes.error)) {
      diagnostics.push(`Retrying plain-text sendMessage for chat_id=${chatId}`);
      const fallbackBody = {
        chat_id: chatId,
        text: clampText(plainText, MAX_MESSAGE_LENGTH),
        disable_web_page_preview: true,
        ...(validReplyMarkup ? { reply_markup: validReplyMarkup } : {}),
        ...(silent ? { disable_notification: true } : {})
      };
      return postJson(sendMessageEndpoint, safeSendMessageEndpoint, chatId, fallbackBody, diagnostics);
    }

    return msgRes;
  }

  async function sendMessage({
    chatIds,
    text,
    html,
    parseMode,
    photoUrl,
    replyMarkup,
    disableNotification
  } = {}) {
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

    const plainText = String(text === null || text === undefined ? '' : text).trim();
    const htmlText = typeof html === 'string' ? html.trim() : '';
    const resolvedParseMode = htmlText
      ? (normalizeParseMode(parseMode) || 'HTML')
      : normalizeParseMode(parseMode);
    const formattedText = htmlText || plainText;

    if (!formattedText) {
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

    const validPhotoUrl = resolvePhotoUrl(photoUrl);
    const silent = disableNotification !== undefined
      ? Boolean(disableNotification)
      : cfg.disableNotification;

    let sentCount = 0;
    let failedCount = 0;
    const failedChats = [];
    let lastStatus = 0;
    let lastError = '';

    for (const chatId of chatIdsCheck.chatIds) {
      const res = await sendToSingleChat({
        chatId,
        plainText: plainText || formattedText,
        formattedText,
        parseMode: resolvedParseMode,
        photoUrl: validPhotoUrl,
        replyMarkup,
        silent,
        diagnostics
      });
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
  MAX_MESSAGE_LENGTH,
  MAX_PHOTO_CAPTION_LENGTH,
  createTelegramSender,
  redactTelegramSecret
};
