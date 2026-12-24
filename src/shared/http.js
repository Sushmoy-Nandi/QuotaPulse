'use strict';

const crypto = require('node:crypto');
const dns = require('node:dns');
const net = require('node:net');
const zlib = require('node:zlib');
const { acceptsEncoding } = require('./hubProtocol');
const { isBlockedWebhookHost } = require('./notifications/config');

const MAX_JSON_BODY_BYTES = 1024 * 1024;
const JSON_COMPRESSION_MIN_BYTES = 1024;

function corsHeaders(extraHeaders = {}) {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'access-control-allow-headers': 'authorization,content-type,x-token-monitor-secret,x-token-monitor-response,x-token-monitor-stream',
    ...extraHeaders
  };
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const compressed = acceptsEncoding(res.req, 'gzip') && body.byteLength >= JSON_COMPRESSION_MIN_BYTES
    ? zlib.gzipSync(body, { level: zlib.constants.Z_BEST_SPEED })
    : null;
  res.writeHead(statusCode, corsHeaders({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String((compressed || body).byteLength),
    ...(compressed ? { 'content-encoding': 'gzip', vary: 'accept-encoding' } : {}),
    ...extraHeaders
  }));
  res.end(compressed || body);
}

function sendText(res, statusCode, body, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(statusCode, corsHeaders({
    'content-type': contentType,
    'cache-control': 'no-store'
  }));
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let body = '';
    let bytes = 0;
    let tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (tooLarge) return;
      bytes += Buffer.byteLength(chunk, 'utf8');
      if (bytes > maxBytes) {
        tooLarge = true;
        body = '';
        const error = new Error('Request body too large');
        error.code = 'payload_too_large';
        reject(error);
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (tooLarge) return;
      if (!body.trim()) return resolve({});
      try { resolve(JSON.parse(body)); }
      catch (error) { reject(new Error(`Invalid JSON body: ${error.message}`)); }
    });
    req.on('error', reject);
  });
}

function requestSecret(req) {
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return String(req.headers['x-token-monitor-secret'] || '').trim();
}

// Compare SHA-256 digests rather than the raw strings: timingSafeEqual needs
// equal-length inputs, and hashing both sides first gives it that without
// leaking the secret's length through a padded compare.
function timingSafeEqualText(actual, expected) {
  const digest = (value) => crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest();
  return crypto.timingSafeEqual(digest(actual), digest(expected));
}

function isAuthorized(req, expectedSecret) {
  if (!expectedSecret) return true;
  return timingSafeEqualText(requestSecret(req), expectedSecret);
}

function createSafeDnsLookup({ allowLoopback = true, dnsLookup = dns.lookup } = {}) {
  return function safeDnsLookup(hostname, options, callback) {
    const opts = typeof options === 'function' ? {} : (options && typeof options === 'object' ? options : {});
    const cb = typeof options === 'function' ? options : callback;
    const host = String(hostname || '').trim();
    if (!host || isBlockedWebhookHost(host, { allowLoopback })) {
      const err = new Error('Host resolves to a blocked network address');
      err.code = 'ESSRF_BLOCKED_HOST';
      cb(err);
      return;
    }
    const wantAll = Boolean(opts.all);
    dnsLookup(host, { ...opts, all: true, verbatim: true }, (error, addresses) => {
      if (error) {
        cb(error);
        return;
      }
      const list = Array.isArray(addresses) ? addresses : [];
      if (list.length === 0) {
        cb(new Error(`Could not resolve host: ${host}`));
        return;
      }
      for (const entry of list) {
        const addr = String(entry?.address || '').trim();
        if (!addr || isBlockedWebhookHost(addr, { allowLoopback })) {
          const err = new Error('Host resolves to a blocked network address');
          err.code = 'ESSRF_BLOCKED_HOST';
          cb(err);
          return;
        }
      }
      if (wantAll) {
        cb(null, list);
      } else {
        cb(null, list[0].address, list[0].family);
      }
    });
  };
}

const safeDnsLookup = createSafeDnsLookup({ allowLoopback: true });

async function assertSafeResolvedHostname(hostname, { allowLoopback = true, dnsLookup = dns.promises.lookup } = {}) {
  let host = String(hostname || '').trim();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host || isBlockedWebhookHost(host, { allowLoopback })) {
    const err = new Error('Target host is not allowed');
    err.code = 'ESSRF_BLOCKED_HOST';
    throw err;
  }
  if (net.isIP(host)) return;
  const records = await dnsLookup(host, { all: true, verbatim: true });
  const list = Array.isArray(records) ? records : [];
  if (list.length === 0) {
    const err = new Error('Target host did not resolve to any address');
    err.code = 'ESSRF_BLOCKED_HOST';
    throw err;
  }
  for (const entry of list) {
    const addr = String(entry?.address || '').trim();
    if (!addr || isBlockedWebhookHost(addr, { allowLoopback })) {
      const err = new Error('Target host resolves to a blocked network address');
      err.code = 'ESSRF_BLOCKED_HOST';
      throw err;
    }
  }
}

function createSsrfGuardedFetch(baseFetch, { allowLoopback = true, dnsLookup } = {}) {
  const fetchFn = typeof baseFetch === 'function' ? baseFetch : globalThis.fetch;
  return async function ssrfGuardedFetch(url, init) {
    let parsed;
    try {
      parsed = new URL(String(url || ''));
    } catch (error) {
      throw new Error('Invalid outbound URL', { cause: error });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Outbound URL must use http: or https:');
    }
    await assertSafeResolvedHostname(parsed.hostname, {
      allowLoopback,
      ...(dnsLookup ? { dnsLookup } : {})
    });
    return fetchFn(url, init);
  };
}

module.exports = {
  MAX_JSON_BODY_BYTES,
  assertSafeResolvedHostname,
  createSafeDnsLookup,
  createSsrfGuardedFetch,
  isAuthorized,
  readJsonBody,
  safeDnsLookup,
  sendJson,
  sendText,
  timingSafeEqualText
};
