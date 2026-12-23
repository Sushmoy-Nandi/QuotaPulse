'use strict';

const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');
const test = require('node:test');

const {
  createSmtpSender,
  dotStuffBody,
  encodeHeaderText
} = require('../../src/shared/notifications/smtp');

// Minimal pure-Node ASN.1 DER self-signed certificate builder so TLS/STARTTLS
// tests run reliably on Windows, macOS, and Linux with zero external binaries.
function derLen(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...items) {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items) {
  return derTag(0x31, Buffer.concat(items));
}

function derOid(bytes) {
  return derTag(0x06, Buffer.from(bytes));
}

function derUtcTime(date) {
  const pad = (v) => String(v).padStart(2, '0');
  const yy = pad(date.getUTCFullYear() % 100);
  const str = `${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(str, 'ascii'));
}

function createSelfSignedCert() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sha256WithRsa = derSeq(
    derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]),
    Buffer.from([0x05, 0x00])
  );
  const cnAttr = derSeq(
    derOid([0x55, 0x04, 0x03]),
    derTag(0x0c, Buffer.from('localhost', 'utf8'))
  );
  const name = derSeq(derSet(cnAttr));
  const now = Date.now();
  const validity = derSeq(
    derUtcTime(new Date(now - 60_000)),
    derUtcTime(new Date(now + 24 * 60 * 60 * 1000))
  );
  const version = derTag(0xa0, derTag(0x02, Buffer.from([0x02])));
  const serial = derTag(0x02, Buffer.from([0x01]));
  const tbs = derSeq(version, serial, sha256WithRsa, name, validity, name, spki);
  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDer = derSeq(tbs, sha256WithRsa, derTag(0x03, Buffer.concat([Buffer.from([0x00]), signature])));
  const certPem = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { key: keyPem, cert: certPem };
}

const TEST_TLS_CREDS = createSelfSignedCert();

function startMockSmtpServer(t, options = {}) {
  const mode = options.mode || 'starttls'; // 'starttls' | 'tls' | 'plain' | 'hang' | 'oversized' | 'lineFlood' | 'codeMismatch'
  const rejectRecipients = new Set((options.rejectRecipients || []).map((addr) => addr.toLowerCase()));
  const authMechanisms = options.authMechanisms || ['PLAIN', 'LOGIN'];
  const expectedUser = options.expectedUser || 'alerts-user';
  const expectedPass = options.expectedPass || 'super-secret-pass';
  const record = {
    commands: [],
    authDecoded: [],
    transactions: [],
    upgradedTls: false
  };

  function attachProtocol(socket) {
    let buffer = '';
    let inData = false;
    let dataLines = [];
    let currentTx = { mailFrom: '', rcptTo: [], data: '' };
    let loginStage = 0;
    let loginUser = '';
    let tlsUpgraded = mode === 'tls';

    if (mode === 'hang') return;
    if (mode === 'oversized') {
      socket.write(`220 ${'A'.repeat(70_000)}`);
      return;
    }
    if (mode === 'lineFlood') {
      const burst = Array.from({ length: 600 }, (_, i) => `250-line-${i}\r\n`).join('');
      socket.write(burst);
      return;
    }
    if (mode === 'codeMismatch') {
      socket.write('220-mock-smtp.local\r\n250 mismatched-code\r\n');
      return;
    }

    socket.write('220 mock-smtp.local ESMTP ready\r\n');

    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        let line = buffer.slice(0, idx);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        buffer = buffer.slice(idx + 1);

        if (inData) {
          if (line === '.') {
            inData = false;
            currentTx.data = dataLines.join('\r\n');
            record.transactions.push(currentTx);
            currentTx = { mailFrom: '', rcptTo: [], data: '' };
            dataLines = [];
            socket.write('250 2.0.0 OK queued\r\n');
          } else {
            dataLines.push(line);
          }
          idx = buffer.indexOf('\n');
          continue;
        }

        record.commands.push(line);
        const upper = line.toUpperCase();

        if (loginStage === 1) {
          loginUser = Buffer.from(line, 'base64').toString('utf8');
          loginStage = 2;
          socket.write('334 UGFzc3dvcmQ6\r\n');
        } else if (loginStage === 2) {
          const pass = Buffer.from(line, 'base64').toString('utf8');
          loginStage = 0;
          record.authDecoded.push({ mechanism: 'LOGIN', user: loginUser, pass });
          if (loginUser === expectedUser && pass === expectedPass) {
            socket.write('235 2.7.0 Authentication successful\r\n');
          } else {
            socket.write('535 5.7.8 Authentication failed\r\n');
          }
        } else if (upper.startsWith('EHLO ') || upper.startsWith('HELO ')) {
          const caps = ['250-mock-smtp.local'];
          if (mode === 'starttls' && !tlsUpgraded) {
            caps.push('250-STARTTLS');
          }
          if (authMechanisms.length > 0) {
            caps.push(`250 AUTH ${authMechanisms.join(' ')}`);
          } else {
            caps[caps.length - 1] = caps[caps.length - 1].replace(/^250-/, '250 ');
          }
          socket.write(`${caps.join('\r\n')}\r\n`);
        } else if (upper === 'STARTTLS' && mode === 'starttls' && !tlsUpgraded) {
          socket.off('data', onData);
          socket.write('220 2.0.0 Ready to start TLS\r\n');
          const tlsSocket = new tls.TLSSocket(socket, {
            isServer: true,
            key: TEST_TLS_CREDS.key,
            cert: TEST_TLS_CREDS.cert
          });
          tlsUpgraded = true;
          record.upgradedTls = true;
          socket = tlsSocket;
          socket.on('data', onData);
          socket.on('error', () => {});
          return;
        } else if (upper.startsWith('AUTH PLAIN ')) {
          const decoded = Buffer.from(line.slice(11).trim(), 'base64').toString('utf8');
          const parts = decoded.split('\0');
          const user = parts[1] || '';
          const pass = parts[2] || '';
          record.authDecoded.push({ mechanism: 'PLAIN', user, pass });
          if (user === expectedUser && pass === expectedPass) {
            socket.write('235 2.7.0 Authentication successful\r\n');
          } else {
            socket.write('535 5.7.8 Authentication failed\r\n');
          }
        } else if (upper === 'AUTH LOGIN') {
          loginStage = 1;
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          currentTx.mailFrom = line.slice(10).trim();
          socket.write('250 2.1.0 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          const rawRcpt = line.slice(8).trim();
          const bareRcpt = rawRcpt.replace(/^<|>$/g, '').toLowerCase();
          if (rejectRecipients.has(bareRcpt)) {
            socket.write('550 5.1.1 User unknown\r\n');
          } else {
            currentTx.rcptTo.push(rawRcpt);
            socket.write('250 2.1.5 OK\r\n');
          }
        } else if (upper === 'DATA') {
          inData = true;
          dataLines = [];
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'RSET') {
          currentTx = { mailFrom: '', rcptTo: [], data: '' };
          socket.write('250 2.0.0 OK\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else {
          socket.write('502 Command not implemented\r\n');
        }

        idx = buffer.indexOf('\n');
      }
    };

    socket.on('data', onData);
    socket.on('error', () => {});
  }

  const server = mode === 'tls'
    ? tls.createServer({ key: TEST_TLS_CREDS.key, cert: TEST_TLS_CREDS.cert }, attachProtocol)
    : net.createServer(attachProtocol);

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      t.after(() => new Promise((done) => server.close(() => done())));
      resolve({ port, record, server });
    });
  });
}

test('STARTTLS + AUTH PLAIN + Bcc mode hides recipient addresses from To header and redacts secrets in diagnostics', async (t) => {
  const { port, record } = await startMockSmtpServer(t, { mode: 'starttls' });
  const sender = createSmtpSender({
    host: '127.0.0.1',
    port,
    protocol: 'starttls',
    username: 'alerts-user',
    fromAddr: 'alerts@example.com',
    fromName: 'Token Monitor',
    deliveryMode: 'bcc'
  }, {
    password: 'super-secret-pass',
    tlsOptions: { rejectUnauthorized: false }
  });

  const result = await sender.sendWithDiagnostics({
    to: ['alice@example.com', 'bob@example.com'],
    subject: 'Claude quota reset',
    text: 'Your 5-hour quota reset.'
  });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.recipientsSent, 2);
  assert.equal(record.upgradedTls, true);
  assert.equal(record.authDecoded.length, 1);
  assert.deepEqual(record.authDecoded[0], {
    mechanism: 'PLAIN',
    user: 'alerts-user',
    pass: 'super-secret-pass'
  });

  // Only one SMTP transaction in bcc mode with both RCPT TOs and Undisclosed recipients in To:
  assert.equal(record.transactions.length, 1);
  assert.deepEqual(record.transactions[0].rcptTo, ['<alice@example.com>', '<bob@example.com>']);
  assert.match(record.transactions[0].data, /^To: Undisclosed recipients:;$/m);
  assert.doesNotMatch(record.transactions[0].data, /alice@example\.com/);
  assert.doesNotMatch(record.transactions[0].data, /bob@example\.com/);

  // Diagnostics must never expose SMTP password
  assert.doesNotMatch(result.diagnostics.join('\n'), /super-secret-pass/);
});

test('implicit TLS + AUTH LOGIN + individual mode sends isolated per-recipient messages over one session', async (t) => {
  const { port, record } = await startMockSmtpServer(t, {
    mode: 'tls',
    authMechanisms: ['LOGIN']
  });

  const sender = createSmtpSender({
    host: '127.0.0.1',
    port,
    protocol: 'tls',
    username: 'alerts-user',
    fromAddr: 'alerts@example.com',
    fromName: 'Token Monitor',
    deliveryMode: 'individual'
  }, {
    password: 'super-secret-pass',
    tlsOptions: { rejectUnauthorized: false }
  });

  const result = await sender.send({
    to: ['alice@example.com', 'bob@example.com'],
    subject: 'Codex quota reset',
    text: 'Line 1\n.leading-dot\n.\nLine 4'
  });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.recipientsSent, 2);
  assert.equal(record.authDecoded[0].mechanism, 'LOGIN');
  assert.equal(record.transactions.length, 2);
  assert.deepEqual(record.transactions[0].rcptTo, ['<alice@example.com>']);
  assert.match(record.transactions[0].data, /^To: <alice@example\.com>$/m);
  assert.doesNotMatch(record.transactions[0].data, /bob@example\.com/);
  assert.deepEqual(record.transactions[1].rcptTo, ['<bob@example.com>']);
  assert.match(record.transactions[1].data, /^To: <bob@example\.com>$/m);
  assert.doesNotMatch(record.transactions[1].data, /alice@example\.com/);

  // Dot-stuffing prevents premature DATA termination
  assert.match(record.transactions[0].data, /\r\n\.\.leading-dot\r\n\.\.\r\nLine 4/);
  assert.equal(dotStuffBody('hello\n.\n.world'), 'hello\r\n..\r\n..world\r\n.\r\n');
});

test('sanitizes CR/LF in Subject and From display name and rejects CR/LF in envelope addresses', async (t) => {
  const { port, record } = await startMockSmtpServer(t, { mode: 'plain' });

  const badRecipientSender = createSmtpSender({
    host: '127.0.0.1',
    port,
    protocol: 'none',
    fromAddr: 'alerts@example.com'
  });
  const badRecipientRes = await badRecipientSender.send({
    to: ['alice@example.com\r\nRCPT TO:<evil@example.com>'],
    subject: 'Test',
    text: 'Hi'
  });
  assert.equal(badRecipientRes.ok, false);
  assert.match(badRecipientRes.error, /CR\/LF/);

  const badFromSender = createSmtpSender({
    host: '127.0.0.1',
    port,
    protocol: 'none',
    fromAddr: 'alerts@example.com\r\nMAIL FROM:<evil@example.com>'
  });
  const badFromRes = await badFromSender.send({
    to: ['alice@example.com'],
    subject: 'Test',
    text: 'Hi'
  });
  assert.equal(badFromRes.ok, false);
  assert.equal(record.transactions.length, 0);

  // Header sanitization for display name and subject
  const cleanSender = createSmtpSender({
    host: '127.0.0.1',
    port,
    protocol: 'none',
    fromAddr: 'alerts@example.com',
    fromName: 'Token Monitor\r\nBcc: evil@example.com'
  });
  const cleanRes = await cleanSender.send({
    to: ['alice@example.com'],
    subject: 'Quota Reset\r\nX-Injected: yes',
    text: 'Body'
  });
  assert.equal(cleanRes.ok, true, cleanRes.error);
  const raw = record.transactions[0].data;
  assert.doesNotMatch(raw, /^Bcc:/m);
  assert.doesNotMatch(raw, /^X-Injected:/m);
});

test('rejects oversized credentials, refuses unencrypted non-loopback AUTH, and enforces timeout', async (t) => {
  // Credential size cap (> 2048 bytes)
  const oversized = createSmtpSender({
    host: '127.0.0.1',
    port: 2525,
    protocol: 'none',
    username: 'a'.repeat(1025),
    fromAddr: 'alerts@example.com'
  }, { password: 'b'.repeat(1025) });
  const sizeRes = await oversized.send({
    to: ['alice@example.com'],
    subject: 'Test',
    text: 'Body'
  });
  assert.equal(sizeRes.ok, false);
  assert.match(sizeRes.error, /2048/);

  // Fail closed when STARTTLS is required but server does not advertise it
  const plainServer = await startMockSmtpServer(t, { mode: 'plain' });
  const starttlsRequired = createSmtpSender({
    host: '127.0.0.1',
    port: plainServer.port,
    protocol: 'starttls',
    username: 'alerts-user',
    fromAddr: 'alerts@example.com'
  }, { password: 'super-secret-pass' });
  const starttlsRes = await starttlsRequired.send({
    to: ['alice@example.com'],
    subject: 'Test',
    text: 'Body'
  });
  assert.equal(starttlsRes.ok, false);
  assert.match(starttlsRes.error, /STARTTLS/);

  // Fail closed for AUTH over unencrypted connection on a non-loopback host (using loopback override via custom hostname check)
  // Using net.connect override or protocol='auto' on plainServer when host is loopback succeeds,
  // while non-loopback IPv4/hostname without STARTTLS fails closed.
  const loopbackAuto = createSmtpSender({
    host: '127.0.0.1',
    port: plainServer.port,
    protocol: 'auto',
    username: 'alerts-user',
    fromAddr: 'alerts@example.com'
  }, { password: 'super-secret-pass' });
  const loopbackRes = await loopbackAuto.send({
    to: ['alice@example.com'],
    subject: 'Loopback',
    text: 'Allowed on loopback'
  });
  assert.equal(loopbackRes.ok, true, loopbackRes.error);

  // Verify non-loopback unencrypted AUTH refusal by connecting to 127.0.0.2 (or stubbing net.connect)
  const origConnect = net.connect;
  t.after(() => { net.connect = origConnect; });
  net.connect = (opts, ...rest) => origConnect({ ...opts, host: '127.0.0.1' }, ...rest);

  const remoteUnencrypted = createSmtpSender({
    host: 'smtp.example.com',
    port: plainServer.port,
    protocol: 'auto',
    username: 'alerts-user',
    fromAddr: 'alerts@example.com'
  }, { password: 'super-secret-pass' });
  const remoteRes = await remoteUnencrypted.send({
    to: ['alice@example.com'],
    subject: 'Blocked',
    text: 'Must fail closed'
  });
  assert.equal(remoteRes.ok, false);
  assert.match(remoteRes.error, /unencrypted/i);
  net.connect = origConnect;

  // Enforce session deadline against stalled server
  const hangServer = await startMockSmtpServer(t, { mode: 'hang' });
  const timeoutSender = createSmtpSender({
    host: '127.0.0.1',
    port: hangServer.port,
    protocol: 'none',
    fromAddr: 'alerts@example.com'
  }, { timeoutMs: 120 });
  const timeoutRes = await timeoutSender.send({
    to: ['alice@example.com'],
    subject: 'Timeout',
    text: 'Body'
  });
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error, /timed out/i);
});

test('individual mode continues past one rejected recipient, reports partialFailure, and hardens SMTP protocol parsing', async (t) => {
  // Partial recipient resilience in individual mode
  const partialServer = await startMockSmtpServer(t, {
    mode: 'plain',
    rejectRecipients: ['bad@example.com']
  });
  const partialSender = createSmtpSender({
    host: '127.0.0.1',
    port: partialServer.port,
    protocol: 'none',
    fromAddr: 'alerts@example.com',
    deliveryMode: 'individual'
  });
  const partialRes = await partialSender.send({
    to: ['alice@example.com', 'bad@example.com', 'carol@example.com'],
    subject: 'Partial resilience test',
    text: 'Hello'
  });
  assert.equal(partialRes.ok, true);
  assert.equal(partialRes.partialFailure, true);
  assert.equal(partialRes.recipientsSent, 2);
  assert.equal(partialRes.failedRecipients.length, 1);
  assert.equal(partialRes.failedRecipients[0].address, 'bad@example.com');
  assert.equal(partialServer.record.transactions.length, 2);
  assert.deepEqual(partialServer.record.transactions[0].rcptTo, ['<alice@example.com>']);
  assert.deepEqual(partialServer.record.transactions[1].rcptTo, ['<carol@example.com>']);

  // Buffer cap (> 64 KiB without newline) fails cleanly
  const oversizedServer = await startMockSmtpServer(t, { mode: 'oversized' });
  const oversizedRes = await createSmtpSender({
    host: '127.0.0.1',
    port: oversizedServer.port,
    protocol: 'none',
    fromAddr: 'alerts@example.com'
  }).send({ to: ['alice@example.com'], subject: 'Test', text: 'Body' });
  assert.equal(oversizedRes.ok, false);
  assert.match(oversizedRes.error, /64 KiB/);

  // Line queue cap (> 512 lines) fails cleanly
  const floodServer = await startMockSmtpServer(t, { mode: 'lineFlood' });
  const floodRes = await createSmtpSender({
    host: '127.0.0.1',
    port: floodServer.port,
    protocol: 'none',
    fromAddr: 'alerts@example.com'
  }).send({ to: ['alice@example.com'], subject: 'Test', text: 'Body' });
  assert.equal(floodRes.ok, false);
  assert.match(floodRes.error, /512/);

  // Multiline reply code mismatch fails cleanly (RFC 5321 §4.2.1)
  const mismatchServer = await startMockSmtpServer(t, { mode: 'codeMismatch' });
  const mismatchRes = await createSmtpSender({
    host: '127.0.0.1',
    port: mismatchServer.port,
    protocol: 'none',
    fromAddr: 'alerts@example.com'
  }).send({ to: ['alice@example.com'], subject: 'Test', text: 'Body' });
  assert.equal(mismatchRes.ok, false);
  assert.match(mismatchRes.error, /Mismatched multiline/i);

  // Port 465 auto fallback to STARTTLS MUST fail closed when server does not advertise STARTTLS
  const origTlsConnect = tls.connect;
  const origNetConnect = net.connect;
  t.after(() => {
    tls.connect = origTlsConnect;
    net.connect = origNetConnect;
  });
  tls.connect = (opts, ...rest) => origTlsConnect({ ...opts, port: partialServer.port }, ...rest);
  net.connect = (opts, ...rest) => origNetConnect({ ...opts, port: partialServer.port }, ...rest);

  const port465Fallback = createSmtpSender({
    host: '127.0.0.1',
    port: 465,
    protocol: 'auto',
    fromAddr: 'alerts@example.com'
  }, { tlsOptions: { rejectUnauthorized: false } });
  const fallbackRes = await port465Fallback.send({
    to: ['alice@example.com'],
    subject: 'No plaintext downgrade',
    text: 'Must require STARTTLS'
  });
  assert.equal(fallbackRes.ok, false);
  assert.match(fallbackRes.error, /STARTTLS/);

  // RFC 2047 UTF-8 encoded-word folding keeps every chunk <= 75 octets and preserves multibyte chars
  const longUnicode = '【配额重置提醒】Claude 5小时会话额度已刷新，欢迎继续使用🚀✨🎉';
  const encoded = encodeHeaderText(longUnicode);
  const words = encoded.split('\r\n ');
  assert.ok(words.length >= 2);
  let decoded = '';
  for (const word of words) {
    assert.ok(word.length <= 75, `encoded word exceeded 75 octets: ${word.length}`);
    const match = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(word);
    assert.ok(match, `expected RFC 2047 UTF-8 Base64 word: ${word}`);
    decoded += Buffer.from(match[1], 'base64').toString('utf8');
  }
  assert.equal(decoded, longUnicode);
});
