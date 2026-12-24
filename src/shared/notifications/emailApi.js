'use strict';

// Worker-safe HTTP Email API sender (Resend and custom JSON POST endpoints).
// Zero Node built-ins; protects recipient privacy via Bcc or per-recipient mode.

const {
  DEFAULT_NOTIFICATION_CONFIG,
  validateEmailAddress,
  validateWebhookUrl
} = require('./config');
const { sanitizeHeaderValue } = require('./payload');

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RECIPIENTS = 100;
const MAX_SNIPPET_LENGTH = 256;

function extractEmailApiConfig(config) {
  const source = config && typeof config === 'object' && config.emailApi && typeof config.emailApi === 'object' && !config.fromAddr && !config.provider
    ? config.emailApi
    : (config && typeof config === 'object' ? config : {});
  const providerRaw = String(source.provider || DEFAULT_NOTIFICATION_CONFIG.emailApi.provider).trim().toLowerCase();
  const provider = providerRaw === 'custom' ? 'custom' : 'resend';
  const defaultUrl = provider === 'resend' ? DEFAULT_NOTIFICATION_CONFIG.emailApi.url : '';
  const deliveryRaw = String(source.deliveryMode || DEFAULT_NOTIFICATION_CONFIG.emailApi.deliveryMode).trim().toLowerCase();
  const deliveryMode = deliveryRaw === 'individual' ? 'individual' : 'bcc';
  return {
    provider,
    url: typeof source.url === 'string' && source.url.trim() ? source.url : defaultUrl,
    fromAddr: typeof source.fromAddr === 'string' ? source.fromAddr : '',
    fromName: sanitizeHeaderValue(source.fromName) || DEFAULT_NOTIFICATION_CONFIG.emailApi.fromName,
    deliveryMode
  };
}

function validateStrictRecipients(to) {
  const rawList = [];
  if (typeof to === 'string') {
    for (const part of to.split(/[,;\r\n]+/)) {
      const trimmed = part.trim();
      if (trimmed) rawList.push(trimmed);
    }
  } else if (Array.isArray(to)) {
    for (const entry of to) {
      if (typeof entry !== 'string') {
        return { ok: false, recipients: [], error: 'Recipient email must be a string' };
      }
      if (/[\r\n]/.test(entry)) {
        return { ok: false, recipients: [], error: 'Recipient email must not contain CR/LF' };
      }
      const trimmed = entry.trim();
      if (trimmed) rawList.push(trimmed);
    }
  } else {
    return { ok: false, recipients: [], error: 'At least one valid recipient email is required' };
  }

  const seen = new Set();
  const recipients = [];
  for (const addr of rawList) {
    if (!validateEmailAddress(addr)) {
      return { ok: false, recipients: [], error: `Invalid recipient email address: ${addr}` };
    }
    const key = addr.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    recipients.push(addr);
    if (recipients.length >= MAX_RECIPIENTS) break;
  }

  if (recipients.length === 0) {
    return { ok: false, recipients: [], error: 'At least one valid recipient email is required' };
  }
  return { ok: true, recipients, error: '' };
}

function formatFromField(fromName, fromAddr) {
  const safeName = sanitizeHeaderValue(fromName);
  if (!safeName) return fromAddr;
  if (/["\\(),:;<>@[\]]/.test(safeName)) {
    const escaped = safeName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${escaped}" <${fromAddr}>`;
  }
  return `${safeName} <${fromAddr}>`;
}

async function readSnippet(response) {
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

function createTimeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
  }
  if (typeof AbortController === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error('Email API request timed out'));
    }, timeoutMs);
    return {
      signal: controller.signal,
      cleanup: () => clearTimeout(timer)
    };
  }
  return { signal: undefined, cleanup: () => {} };
}

function createEmailApiSender(config, options = {}) {
  const fetchImpl = options.fetch || (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  const apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
  const logger = options.logger || null;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.floor(options.timeoutMs)
    : DEFAULT_TIMEOUT_MS;
  const cfg = extractEmailApiConfig(config);

  async function postEmail(url, headers, payload, diagnostics) {
    const { signal, cleanup } = createTimeoutSignal(timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        credentials: 'omit',
        redirect: 'error',
        ...(signal ? { signal } : {})
      });
      const status = Number(response?.status || 0);
      const snippet = await readSnippet(response);
      if (response?.ok || (status >= 200 && status < 300)) {
        diagnostics.push(`HTTP ${status} OK`);
        return { ok: true, status, error: '' };
      }
      const error = `Email API returned HTTP ${status}${snippet ? `: ${snippet}` : ''}`;
      diagnostics.push(error);
      return { ok: false, status, error };
    } catch (error) {
      const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const message = isTimeout
        ? 'Email API request timed out'
        : (error?.message || 'Email API network error');
      diagnostics.push(message);
      return { ok: false, status: 0, error: message };
    } finally {
      cleanup();
    }
  }

  async function sendMessage({ to, subject, text, html, deliveryMode }) {
    const diagnostics = [];
    if (!fetchImpl) {
      return {
        ok: false,
        sentCount: 0,
        failedCount: 0,
        status: 0,
        error: 'Fetch transport is not available',
        diagnostics: ['Fetch transport is not available']
      };
    }

    if (/[\r\n\u0000-\u001f\u007f]/.test(apiKey)) {
      return {
        ok: false,
        sentCount: 0,
        failedCount: 0,
        status: 0,
        error: 'Email API key contains invalid characters',
        diagnostics: ['Rejected Email API key containing control characters']
      };
    }

    if (cfg.provider === 'resend' && !apiKey) {
      return {
        ok: false,
        sentCount: 0,
        failedCount: 0,
        status: 0,
        error: 'Email API key is required for Resend',
        diagnostics: ['Missing API key for Resend provider']
      };
    }

    if (/[\r\n]/.test(cfg.fromAddr) || !validateEmailAddress(cfg.fromAddr.trim())) {
      return {
        ok: false,
        sentCount: 0,
        failedCount: 0,
        status: 0,
        error: 'A valid sender email address (fromAddr) is required',
        diagnostics: ['Invalid or missing fromAddr']
      };
    }
    const fromAddr = cfg.fromAddr.trim();

    const urlValidation = validateWebhookUrl(cfg.url);
    if (!urlValidation.ok) {
      return {
        ok: false,
        sentCount: 0,
        failedCount: 0,
        status: 0,
        error: `Invalid Email API URL: ${urlValidation.error}`,
        diagnostics: [`Invalid Email API URL: ${urlValidation.error}`]
      };
    }

    const recipientsCheck = validateStrictRecipients(to);
    if (!recipientsCheck.ok) {
      return {
        ok: false,
        sentCount: 0,
        failedCount: 0,
        status: 0,
        error: recipientsCheck.error,
        diagnostics: [recipientsCheck.error]
      };
    }

    const recipients = recipientsCheck.recipients;
    const modeRaw = String(deliveryMode || cfg.deliveryMode || 'bcc').trim().toLowerCase();
    const mode = modeRaw === 'individual' ? 'individual' : 'bcc';
    const from = formatFromField(cfg.fromName, fromAddr);
    const safeSubject = sanitizeHeaderValue(subject) || 'QuotaPulse Notification';
    const bodyText = String(text === null || text === undefined ? '' : text);
    const bodyHtml = typeof html === 'string' && html.trim() ? html : '';

    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'QuotaPulse',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
    };

    if (mode === 'bcc') {
      diagnostics.push(`POST ${urlValidation.url} (provider=${cfg.provider}, mode=bcc, recipients=${recipients.length})`);
      const res = await postEmail(
        urlValidation.url,
        headers,
        {
          from,
          to: [fromAddr],
          bcc: recipients,
          subject: safeSubject,
          text: bodyText,
          ...(bodyHtml ? { html: bodyHtml } : {})
        },
        diagnostics
      );
      if (!res.ok && logger && typeof logger.warn === 'function') {
        logger.warn(`Email API delivery failed: ${res.error}`);
      }
      return {
        ok: res.ok,
        partialFailure: false,
        sentCount: res.ok ? recipients.length : 0,
        failedCount: res.ok ? 0 : recipients.length,
        failedRecipients: res.ok ? [] : recipients.map((address) => ({ address, error: res.error })),
        status: res.status,
        error: res.error,
        diagnostics
      };
    }

    let sentCount = 0;
    let failedCount = 0;
    const failedRecipients = [];
    let lastStatus = 0;
    let lastError = '';
    for (const recipient of recipients) {
      diagnostics.push(`POST ${urlValidation.url} (provider=${cfg.provider}, mode=individual)`);
      const res = await postEmail(
        urlValidation.url,
        headers,
        {
          from,
          to: [recipient],
          subject: safeSubject,
          text: bodyText,
          ...(bodyHtml ? { html: bodyHtml } : {})
        },
        diagnostics
      );
      lastStatus = res.status;
      if (res.ok) {
        sentCount += 1;
      } else {
        failedCount += 1;
        lastError = res.error;
        failedRecipients.push({ address: recipient, error: res.error });
      }
    }

    const ok = sentCount > 0;
    const partialFailure = failedCount > 0 && sentCount > 0;
    const error = sentCount === 0
      ? lastError
      : (partialFailure ? `Delivered to ${sentCount} recipient(s); failed for ${failedCount}` : '');
    if ((!ok || partialFailure) && logger && typeof logger.warn === 'function') {
      logger.warn(`Email API delivery (${sentCount} sent, ${failedCount} failed): ${error}`);
    }
    return {
      ok,
      partialFailure,
      sentCount,
      failedCount,
      failedRecipients,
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
  DEFAULT_TIMEOUT_MS,
  createEmailApiSender
};
