'use strict';

// Node-only zero-dependency RFC 5321 / RFC 3207 / RFC 4954 SMTP client.
// Deliberately excluded from WORKER_SHARED_MODULES.

const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');

const { DEFAULT_NOTIFICATION_CONFIG, isBlockedWebhookHost, validateEmailAddress } = require('./config');
const { safeDnsLookup } = require('../http');
const { sanitizeHeaderValue } = require('./payload');

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_CREDENTIAL_BYTES = 2048;
const MAX_RECIPIENTS = 100;
const MAX_PENDING_BUFFER_BYTES = 65536;
const MAX_LINE_QUEUE = 512;
const VALID_PROTOCOLS = new Set(['auto', 'tls', 'starttls', 'none']);

function isLoopbackHost(host) {
  const lower = String(host || '').trim().toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

function extractSmtpConfig(config) {
  const source = config && typeof config === 'object' && config.smtp && typeof config.smtp === 'object' && !config.host
    ? config.smtp
    : (config && typeof config === 'object' ? config : {});
  const protocolRaw = String(source.protocol || DEFAULT_NOTIFICATION_CONFIG.smtp.protocol).trim().toLowerCase();
  const protocol = VALID_PROTOCOLS.has(protocolRaw) ? protocolRaw : 'auto';
  const portParsed = Number(source.port);
  const port = Number.isInteger(portParsed) && portParsed >= 1 && portParsed <= 65535
    ? portParsed
    : (source.port === undefined || source.port === '' ? DEFAULT_NOTIFICATION_CONFIG.smtp.port : NaN);
  const deliveryRaw = String(source.deliveryMode || DEFAULT_NOTIFICATION_CONFIG.smtp.deliveryMode).trim().toLowerCase();
  const deliveryMode = deliveryRaw === 'individual' ? 'individual' : 'bcc';
  return {
    host: typeof source.host === 'string' ? source.host : '',
    port,
    protocol,
    username: typeof source.username === 'string' ? source.username : '',
    fromAddr: typeof source.fromAddr === 'string' ? source.fromAddr : '',
    fromName: typeof source.fromName === 'string' ? source.fromName : DEFAULT_NOTIFICATION_CONFIG.smtp.fromName,
    deliveryMode
  };
}

function validateStrictRecipients(to) {
  const rawList = [];
  if (typeof to === 'string') {
    if (/[\r\n]/.test(to)) {
      return { ok: false, recipients: [], error: 'Recipient address must not contain CR/LF' };
    }
    for (const part of to.split(/[,;]+/)) {
      const trimmed = part.trim();
      if (trimmed) rawList.push(trimmed);
    }
  } else if (Array.isArray(to)) {
    for (const entry of to) {
      if (typeof entry !== 'string') {
        return { ok: false, recipients: [], error: 'Recipient address must be a string' };
      }
      if (/[\r\n\0]/.test(entry)) {
        return { ok: false, recipients: [], error: 'Recipient address must not contain CR/LF' };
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

function encodeHeaderText(value) {
  const safe = sanitizeHeaderValue(value);
  if (!safe) return '';
  if (/^[\x20-\x7e]*$/.test(safe)) return safe;
  // RFC 2047 §2: each encoded-word must be <= 75 octets.
  // "=?UTF-8?B?" (10) + base64(<= 45 UTF-8 bytes -> <= 60 chars) + "?=" (2) = <= 72 octets.
  const maxRawBytes = 45;
  const words = [];
  let chunkBuffers = [];
  let chunkLen = 0;
  for (const char of safe) {
    const charBuf = Buffer.from(char, 'utf8');
    if (chunkLen > 0 && (chunkLen + charBuf.length) > maxRawBytes) {
      words.push(`=?UTF-8?B?${Buffer.concat(chunkBuffers).toString('base64')}?=`);
      chunkBuffers = [charBuf];
      chunkLen = charBuf.length;
    } else {
      chunkBuffers.push(charBuf);
      chunkLen += charBuf.length;
    }
  }
  if (chunkLen > 0) {
    words.push(`=?UTF-8?B?${Buffer.concat(chunkBuffers).toString('base64')}?=`);
  }
  return words.join('\r\n ');
}

function formatFromHeader(fromName, fromAddr) {
  const safeName = sanitizeHeaderValue(fromName);
  if (!safeName) return `<${fromAddr}>`;
  if (!/^[\x20-\x7e]*$/.test(safeName)) {
    return `${encodeHeaderText(safeName)} <${fromAddr}>`;
  }
  if (/["\\(),:;<>@[\]]/.test(safeName)) {
    const escaped = safeName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${escaped}" <${fromAddr}>`;
  }
  return `${safeName} <${fromAddr}>`;
}

function ehloDomainFromAddress(fromAddr) {
  const atIndex = fromAddr.lastIndexOf('@');
  const domain = atIndex >= 0 ? fromAddr.slice(atIndex + 1).trim() : '';
  if (/^[A-Za-z0-9.-]{1,253}$/.test(domain) && !domain.startsWith('.') && !domain.endsWith('.')) {
    return domain;
  }
  return 'token-monitor.local';
}

function dotStuffBody(message) {
  const lines = String(message || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line));
  return `${lines.join('\r\n')}\r\n.\r\n`;
}

function wrapBase64(utf8Text) {
  const b64 = Buffer.from(String(utf8Text || ''), 'utf8').toString('base64');
  const lines = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join('\r\n');
}

function buildRfc2822Message({ fromName, fromAddr, toHeader, subject, text, html, ehloDomain }) {
  const safeSubject = encodeHeaderText(subject) || 'QuotaPulse Notification';
  const messageId = `<${crypto.randomBytes(12).toString('hex')}@${ehloDomain}>`;
  const bodyText = String(text === null || text === undefined ? '' : text);
  const bodyHtml = typeof html === 'string' && html.trim() ? html : '';

  if (bodyHtml) {
    const boundary = `----QuotaPulse_${crypto.randomBytes(12).toString('hex')}`;
    const headers = [
      `From: ${formatFromHeader(fromName, fromAddr)}`,
      `To: ${toHeader}`,
      `Subject: ${safeSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${messageId}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`
    ].join('\r\n');
    const parts = [
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(bodyText),
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(bodyHtml),
      `--${boundary}--`
    ].join('\r\n');
    return `${headers}\r\n\r\n${parts}`;
  }

  const headers = [
    `From: ${formatFromHeader(fromName, fromAddr)}`,
    `To: ${toHeader}`,
    `Subject: ${safeSubject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit'
  ].join('\r\n');
  return `${headers}\r\n\r\n${bodyText}`;
}

function parseEhloCapabilities(lines) {
  let supportsStartTls = false;
  const authMechanisms = new Set();
  for (const rawLine of (lines || []).slice(1)) {
    const line = String(rawLine || '').trim().toUpperCase();
    if (line === 'STARTTLS' || line.startsWith('STARTTLS ')) {
      supportsStartTls = true;
    } else if (line.startsWith('AUTH ') || line.startsWith('AUTH=')) {
      const rest = line.slice(5).trim();
      for (const token of rest.split(/\s+/)) {
        if (token) authMechanisms.add(token);
      }
    }
  }
  return { supportsStartTls, authMechanisms };
}

function isWrongTlsVersionError(error) {
  const msg = String(error?.message || '').toLowerCase();
  const code = String(error?.code || '').toUpperCase();
  return code === 'ERR_SSL_WRONG_VERSION_NUMBER'
    || msg.includes('wrong version number')
    || msg.includes('packet length too long');
}

class SmtpSession {
  constructor({ host, port, tlsOptions, deadline, diagnostics, lookup = safeDnsLookup }) {
    this.host = host;
    this.port = port;
    this.tlsOptions = tlsOptions && typeof tlsOptions === 'object' ? tlsOptions : {};
    this.deadline = deadline;
    this.diagnostics = diagnostics;
    this.lookup = typeof lookup === 'function' ? lookup : safeDnsLookup;
    this.socket = null;
    this.encrypted = false;
    this.pendingBuffer = '';
    this.lineQueue = [];
    this.waiter = null;
    this.protocolError = null;
    this.closedError = null;
    this.timerId = null;

    this._onData = this._handleData.bind(this);
    this._onError = this._handleError.bind(this);
    this._onClose = this._handleClose.bind(this);

    const remainingMs = Math.max(1, this.deadline - Date.now());
    this.timerId = setTimeout(() => {
      const timeoutError = new Error('SMTP session timed out');
      this._fail(timeoutError);
      if (this.socket && !this.socket.destroyed) {
        this.socket.destroy(timeoutError);
      }
    }, remainingMs);
  }

  remainingMs() {
    return this.deadline - Date.now();
  }

  _checkDeadline() {
    if (this.closedError) throw this.closedError;
    if (this.remainingMs() <= 0) {
      const err = new Error('SMTP session timed out');
      this._fail(err);
      throw err;
    }
  }

  _fail(error) {
    if (!this.closedError) {
      this.closedError = error;
    }
    if (this.waiter) {
      const { reject } = this.waiter;
      this.waiter = null;
      reject(this.closedError);
    }
  }

  _handleData(chunk) {
    if (this.closedError || this.protocolError) return;
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if ((Buffer.byteLength(this.pendingBuffer, 'utf8') + Buffer.byteLength(text, 'utf8')) > MAX_PENDING_BUFFER_BYTES) {
      const err = new Error('SMTP response exceeded 64 KiB buffer limit');
      this.protocolError = err;
      this._fail(err);
      if (this.socket && !this.socket.destroyed) this.socket.destroy(err);
      return;
    }
    this.pendingBuffer += text;
    let newlineIndex = this.pendingBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      let line = this.pendingBuffer.slice(0, newlineIndex);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.pendingBuffer = this.pendingBuffer.slice(newlineIndex + 1);
      if (this.waiter) {
        const { resolve } = this.waiter;
        this.waiter = null;
        resolve(line);
      } else {
        if (this.lineQueue.length >= MAX_LINE_QUEUE) {
          const err = new Error('SMTP response exceeded 512 queued lines limit');
          this.protocolError = err;
          this._fail(err);
          if (this.socket && !this.socket.destroyed) this.socket.destroy(err);
          return;
        }
        this.lineQueue.push(line);
      }
      newlineIndex = this.pendingBuffer.indexOf('\n');
    }
  }

  _handleError(error) {
    this._fail(error || new Error('SMTP socket error'));
  }

  _handleClose() {
    this._fail(new Error('SMTP connection closed unexpectedly'));
  }

  _attachSocket(socket) {
    this.socket = socket;
    socket.on('data', this._onData);
    socket.on('error', this._onError);
    socket.on('close', this._onClose);
  }

  _detachSocket(socket) {
    if (!socket) return;
    socket.off('data', this._onData);
    socket.off('error', this._onError);
    socket.off('close', this._onClose);
  }

  connectPlain() {
    this._checkDeadline();
    this.diagnostics.push(`Connecting TCP ${this.host}:${this.port}`);
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: this.host, port: this.port, lookup: this.lookup });
      this.socket = socket;
      const cleanup = () => {
        socket.off('connect', onConnect);
        socket.off('error', onError);
        socket.off('close', onClose);
      };
      const onConnect = () => {
        cleanup();
        this.encrypted = false;
        this._attachSocket(socket);
        this.diagnostics.push('TCP connected');
        resolve();
      };
      const onError = (err) => {
        cleanup();
        reject(err || new Error('SMTP TCP connection failed'));
      };
      const onClose = () => {
        cleanup();
        reject(this.closedError || new Error('SMTP connection closed before connect'));
      };
      socket.once('connect', onConnect);
      socket.once('error', onError);
      socket.once('close', onClose);
    });
  }

  connectImplicitTls() {
    this._checkDeadline();
    this.diagnostics.push(`Connecting TLS ${this.host}:${this.port}`);
    return new Promise((resolve, reject) => {
      const opts = {
        host: this.host,
        port: this.port,
        lookup: this.lookup,
        rejectUnauthorized: true,
        ...(net.isIP(this.host) ? {} : { servername: this.host }),
        ...this.tlsOptions
      };
      const tlsSocket = tls.connect(opts);
      this.socket = tlsSocket;
      const cleanup = () => {
        tlsSocket.off('secureConnect', onSecure);
        tlsSocket.off('error', onError);
        tlsSocket.off('close', onClose);
      };
      const onSecure = () => {
        cleanup();
        this.encrypted = true;
        this._attachSocket(tlsSocket);
        this.diagnostics.push('Implicit TLS handshake complete');
        resolve();
      };
      const onError = (err) => {
        cleanup();
        reject(err || new Error('SMTP TLS connection failed'));
      };
      const onClose = () => {
        cleanup();
        reject(this.closedError || new Error('SMTP TLS connection closed during handshake'));
      };
      tlsSocket.once('secureConnect', onSecure);
      tlsSocket.once('error', onError);
      tlsSocket.once('close', onClose);
    });
  }

  upgradeStartTls() {
    this._checkDeadline();
    // Guard against pre-STARTTLS plaintext response injection (RFC 3207 / CVE-2011-0411).
    if (this.pendingBuffer.length > 0 || this.lineQueue.length > 0) {
      throw new Error('Unexpected pipelined plaintext data before STARTTLS upgrade');
    }
    const plainSocket = this.socket;
    this._detachSocket(plainSocket);

    return new Promise((resolve, reject) => {
      const opts = {
        socket: plainSocket,
        rejectUnauthorized: true,
        ...(net.isIP(this.host) ? {} : { servername: this.host }),
        ...this.tlsOptions
      };
      const tlsSocket = tls.connect(opts);
      this.socket = tlsSocket;
      const cleanup = () => {
        tlsSocket.off('secureConnect', onSecure);
        tlsSocket.off('error', onError);
        tlsSocket.off('close', onClose);
      };
      const onSecure = () => {
        cleanup();
        this.encrypted = true;
        this._attachSocket(tlsSocket);
        this.diagnostics.push('STARTTLS upgrade complete');
        resolve();
      };
      const onError = (err) => {
        cleanup();
        reject(err || new Error('STARTTLS handshake failed'));
      };
      const onClose = () => {
        cleanup();
        reject(this.closedError || new Error('Connection closed during STARTTLS handshake'));
      };
      tlsSocket.once('secureConnect', onSecure);
      tlsSocket.once('error', onError);
      tlsSocket.once('close', onClose);
    });
  }

  readLine() {
    if (this.protocolError) {
      return Promise.reject(this.protocolError);
    }
    if (this.lineQueue.length > 0) {
      return Promise.resolve(this.lineQueue.shift());
    }
    this._checkDeadline();
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  async readResponse() {
    const lines = [];
    let expectedCode = null;
    for (let guard = 0; guard < 128; guard += 1) {
      const line = await this.readLine();
      const match = /^(\d{3})([- ]?)(.*)$/.exec(line);
      if (!match) {
        throw new Error('Malformed SMTP response: peer did not return a valid SMTP reply');
      }
      const code = Number(match[1]);
      if (expectedCode === null) {
        expectedCode = code;
      } else if (code !== expectedCode) {
        throw new Error(`Mismatched multiline SMTP reply code: expected ${expectedCode}, got ${code}`);
      }
      lines.push(match[3]);
      if (match[2] !== '-') {
        return { code, lines, text: lines.join('\n') };
      }
    }
    throw new Error('SMTP response exceeded maximum line count');
  }

  writeRaw(data) {
    this._checkDeadline();
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        reject(this.closedError || new Error('SMTP socket is closed'));
        return;
      }
      this.socket.write(data, 'utf8', (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async sendCommand(cmd, expectedCodes, diagnosticLabel = cmd) {
    this.diagnostics.push(`> ${diagnosticLabel}`);
    await this.writeRaw(`${cmd}\r\n`);
    const response = await this.readResponse();
    this.diagnostics.push(`< ${response.code} ${response.lines[0] || ''}`.trim());
    if (!expectedCodes.includes(response.code)) {
      throw new Error(`SMTP command failed (${response.code}): ${response.lines.join(' ').trim()}`);
    }
    return response;
  }

  close() {
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
    if (this.socket) {
      this._detachSocket(this.socket);
      if (!this.socket.destroyed) {
        this.socket.destroy();
      }
      this.socket = null;
    }
  }
}

function createSmtpSender(config, options = {}) {
  const password = typeof options.password === 'string' ? options.password : '';
  const tlsOptions = options.tlsOptions || null;
  const lookup = typeof options.lookup === 'function' ? options.lookup : safeDnsLookup;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.floor(options.timeoutMs)
    : DEFAULT_TIMEOUT_MS;
  const logger = options.logger || null;
  const cfg = extractSmtpConfig(config);

  async function sendWithDiagnostics({ to, subject, text, html, deliveryMode }) {
    const diagnostics = [];
    const host = cfg.host.trim();
    if (!host || /[\r\n\u0000-\u001f\u007f\s]/.test(host)) {
      return {
        ok: false,
        recipientsSent: 0,
        diagnostics: ['Invalid or missing SMTP host'],
        error: 'A valid SMTP host is required'
      };
    }
    if (isBlockedWebhookHost(host)) {
      return {
        ok: false,
        recipientsSent: 0,
        diagnostics: ['SMTP host is not allowed'],
        error: 'SMTP host is not allowed'
      };
    }
    if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
      return {
        ok: false,
        recipientsSent: 0,
        diagnostics: ['Invalid SMTP port'],
        error: 'A valid SMTP port (1-65535) is required'
      };
    }

    if (/[\r\n\0]/.test(cfg.fromAddr) || !validateEmailAddress(cfg.fromAddr.trim())) {
      return {
        ok: false,
        recipientsSent: 0,
        diagnostics: ['Invalid or missing SMTP fromAddr'],
        error: 'A valid sender email address (fromAddr) is required'
      };
    }
    const fromAddr = cfg.fromAddr.trim();

    const recipientCheck = validateStrictRecipients(to);
    if (!recipientCheck.ok) {
      return {
        ok: false,
        recipientsSent: 0,
        diagnostics: [recipientCheck.error],
        error: recipientCheck.error
      };
    }
    const recipients = recipientCheck.recipients;

    if (/[\r\n\0]/.test(cfg.username) || /\0/.test(password)) {
      return {
        ok: false,
        recipientsSent: 0,
        diagnostics: ['SMTP credentials contain invalid characters'],
        error: 'SMTP credentials contain invalid characters'
      };
    }
    const credBytes = Buffer.byteLength(cfg.username, 'utf8') + Buffer.byteLength(password, 'utf8');
    if (credBytes > MAX_CREDENTIAL_BYTES) {
      return {
        ok: false,
        recipientsSent: 0,
        diagnostics: [`SMTP credentials exceed ${MAX_CREDENTIAL_BYTES} bytes`],
        error: `SMTP credentials exceed ${MAX_CREDENTIAL_BYTES} byte limit`
      };
    }

    const modeRaw = String(deliveryMode || cfg.deliveryMode || 'bcc').trim().toLowerCase();
    const mode = modeRaw === 'individual' ? 'individual' : 'bcc';
    const ehloDomain = ehloDomainFromAddress(fromAddr);
    const deadline = Date.now() + timeoutMs;

    let session = null;
    let recipientsSent = 0;

    try {
      const openSession = async (protocolMode) => {
        const s = new SmtpSession({ host, port: cfg.port, tlsOptions, deadline, diagnostics, lookup });
        try {
          if (protocolMode === 'tls') {
            await s.connectImplicitTls();
          } else {
            await s.connectPlain();
          }
          const greeting = await s.readResponse();
          diagnostics.push(`< ${greeting.code}`);
          if (greeting.code !== 220) {
            throw new Error(`Unexpected SMTP greeting (${greeting.code})`);
          }
          return s;
        } catch (err) {
          s.close();
          throw err;
        }
      };

      const useImplicitTls = cfg.protocol === 'tls' || (cfg.protocol === 'auto' && cfg.port === 465);
      let requireStartTls = cfg.protocol === 'starttls';
      if (useImplicitTls) {
        try {
          session = await openSession('tls');
        } catch (err) {
          if (cfg.protocol === 'auto' && cfg.port === 465 && isWrongTlsVersionError(err)) {
            diagnostics.push('Implicit TLS received non-TLS greeting on port 465; falling back to STARTTLS');
            requireStartTls = true;
            session = await openSession('starttls');
          } else {
            throw err;
          }
        }
      } else {
        session = await openSession(cfg.protocol);
      }

      let ehlo = await session.sendCommand(`EHLO ${ehloDomain}`, [250]);
      let caps = parseEhloCapabilities(ehlo.lines);

      if (!session.encrypted && (requireStartTls || (cfg.protocol === 'auto' && caps.supportsStartTls))) {
        if (!caps.supportsStartTls && requireStartTls) {
          throw new Error('SMTP server does not advertise STARTTLS');
        }
        await session.sendCommand('STARTTLS', [220]);
        await session.upgradeStartTls();
        ehlo = await session.sendCommand(`EHLO ${ehloDomain}`, [250]);
        caps = parseEhloCapabilities(ehlo.lines);
      }

      if (cfg.username) {
        if (!session.encrypted && cfg.protocol !== 'none' && !isLoopbackHost(host)) {
          throw new Error('Refusing SMTP AUTH over unencrypted connection');
        }
        const useLogin = caps.authMechanisms.size > 0
          && !caps.authMechanisms.has('PLAIN')
          && caps.authMechanisms.has('LOGIN');
        if (useLogin) {
          await session.sendCommand('AUTH LOGIN', [334], 'AUTH LOGIN');
          const userB64 = Buffer.from(cfg.username, 'utf8').toString('base64');
          const passB64 = Buffer.from(password, 'utf8').toString('base64');
          await session.sendCommand(userB64, [334], 'AUTH LOGIN <username>');
          await session.sendCommand(passB64, [235], 'AUTH LOGIN <password>');
        } else {
          const authToken = Buffer.from(`\0${cfg.username}\0${password}`, 'utf8').toString('base64');
          await session.sendCommand(`AUTH PLAIN ${authToken}`, [235], 'AUTH PLAIN ***');
        }
      }

      if (mode === 'bcc') {
        await session.sendCommand(`MAIL FROM:<${fromAddr}>`, [250]);
        for (const addr of recipients) {
          await session.sendCommand(`RCPT TO:<${addr}>`, [250, 251], 'RCPT TO:<redacted>');
        }
        await session.sendCommand('DATA', [354]);
        const rawMessage = buildRfc2822Message({
          fromName: cfg.fromName,
          fromAddr,
          toHeader: 'Undisclosed recipients:;',
          subject,
          text,
          html,
          ehloDomain
        });
        await session.writeRaw(dotStuffBody(rawMessage));
        const dataRes = await session.readResponse();
        diagnostics.push(`< ${dataRes.code} ${dataRes.lines[0] || ''}`.trim());
        if (dataRes.code !== 250) {
          throw new Error(`SMTP DATA rejected (${dataRes.code}): ${dataRes.lines.join(' ').trim()}`);
        }
        recipientsSent = recipients.length;
        try {
          await session.sendCommand('QUIT', [221]);
        } catch (_) {}
        return {
          ok: true,
          partialFailure: false,
          recipientsSent,
          failedRecipients: [],
          diagnostics,
          error: ''
        };
      }

      const failedRecipients = [];
      let needReset = false;
      for (let index = 0; index < recipients.length; index += 1) {
        const addr = recipients[index];
        try {
          if (needReset) {
            await session.sendCommand('RSET', [250]);
          }
          needReset = true;
          await session.sendCommand(`MAIL FROM:<${fromAddr}>`, [250]);
          await session.sendCommand(`RCPT TO:<${addr}>`, [250, 251], 'RCPT TO:<redacted>');
          await session.sendCommand('DATA', [354]);
          const rawMessage = buildRfc2822Message({
            fromName: cfg.fromName,
            fromAddr,
            toHeader: `<${addr}>`,
            subject,
            text,
            html,
            ehloDomain
          });
          await session.writeRaw(dotStuffBody(rawMessage));
          const dataRes = await session.readResponse();
          diagnostics.push(`< ${dataRes.code} ${dataRes.lines[0] || ''}`.trim());
          if (dataRes.code !== 250) {
            throw new Error(`SMTP DATA rejected (${dataRes.code}): ${dataRes.lines.join(' ').trim()}`);
          }
          recipientsSent += 1;
        } catch (recipientError) {
          const errMsg = recipientError?.message || 'SMTP recipient delivery failed';
          failedRecipients.push({ address: addr, error: errMsg });
          diagnostics.push(`Recipient delivery failed: ${errMsg}`);
          const socketDead = Boolean(session.closedError)
            || !session.socket
            || session.socket.destroyed
            || session.remainingMs() <= 0;
          if (socketDead) {
            for (let rest = index + 1; rest < recipients.length; rest += 1) {
              failedRecipients.push({ address: recipients[rest], error: errMsg });
            }
            break;
          }
          try {
            await session.sendCommand('RSET', [250]);
            needReset = false;
          } catch (_) {
            needReset = false;
          }
        }
      }

      try {
        if (!session.closedError && session.socket && !session.socket.destroyed) {
          await session.sendCommand('QUIT', [221]);
        }
      } catch (_) {}

      const ok = recipientsSent > 0;
      const partialFailure = failedRecipients.length > 0 && recipientsSent > 0;
      const error = recipientsSent === 0
        ? (failedRecipients[0]?.error || 'SMTP delivery failed')
        : (partialFailure ? `Delivered to ${recipientsSent} recipient(s); failed for ${failedRecipients.length}` : '');
      if ((!ok || partialFailure) && logger && typeof logger.warn === 'function') {
        logger.warn(`SMTP delivery (${recipientsSent} sent, ${failedRecipients.length} failed): ${error}`);
      }
      return {
        ok,
        partialFailure,
        recipientsSent,
        failedRecipients,
        diagnostics,
        error
      };
    } catch (error) {
      const message = error?.message || 'SMTP delivery failed';
      diagnostics.push(`ERROR: ${message}`);
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`SMTP delivery failed: ${message}`);
      }
      return {
        ok: false,
        partialFailure: false,
        recipientsSent,
        failedRecipients: recipients.map((address) => ({ address, error: message })),
        diagnostics,
        error: message
      };
    } finally {
      if (session) session.close();
    }
  }

  return {
    send: sendWithDiagnostics,
    sendWithDiagnostics
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  MAX_CREDENTIAL_BYTES,
  MAX_LINE_QUEUE,
  MAX_PENDING_BUFFER_BYTES,
  createSmtpSender,
  dotStuffBody,
  encodeHeaderText
};
