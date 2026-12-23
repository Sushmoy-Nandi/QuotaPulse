'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  parseTelegramChatIds,
  validateTelegramBotToken,
  validateTelegramChatId
} = require('../../src/shared/notifications/config');
const {
  createTelegramSender,
  redactTelegramSecret
} = require('../../src/shared/notifications/telegram');

const VALID_BOT_TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

test('validateTelegramChatId, parseTelegramChatIds, and validateTelegramBotToken enforce strict rules', () => {
  // Valid numeric user, group, supergroup/channel IDs, and @channel usernames
  assert.equal(validateTelegramChatId('123456789'), true);
  assert.equal(validateTelegramChatId('-987654321'), true);
  assert.equal(validateTelegramChatId('-1001234567890'), true);
  assert.equal(validateTelegramChatId('@token_monitor_alerts'), true);

  // Invalid chat IDs (too short, zero, whitespace, CR/LF, bad handles)
  assert.equal(validateTelegramChatId('0'), false);
  assert.equal(validateTelegramChatId('123'), false);
  assert.equal(validateTelegramChatId('@ab'), false);
  assert.equal(validateTelegramChatId('@12345'), false);
  assert.equal(validateTelegramChatId('123456789\r\n987654321'), false);
  assert.equal(validateTelegramChatId('123456 789'), false);
  assert.equal(validateTelegramChatId('not-a-chat'), false);

  // Deduplicates case-insensitively and skips invalid entries
  assert.deepEqual(
    parseTelegramChatIds('123456789, -1001234567890;\n@MyChannel\n@mychannel\ninvalid-chat'),
    ['123456789', '-1001234567890', '@MyChannel']
  );

  // Rejects array entries with embedded CR/LF rather than splitting them
  assert.deepEqual(
    parseTelegramChatIds(['123456789', '-1001234567890\r\n999999999']),
    ['123456789']
  );

  // Caps at 50 chat IDs
  const many = Array.from({ length: 70 }, (_, i) => String(100000 + i));
  assert.equal(parseTelegramChatIds(many).length, 50);

  // Bot token validation
  assert.equal(validateTelegramBotToken(VALID_BOT_TOKEN), true);
  assert.equal(validateTelegramBotToken('short:tok'), false);
  assert.equal(validateTelegramBotToken(`${VALID_BOT_TOKEN}\r\n`), false);
  assert.equal(validateTelegramBotToken('not-a-token'), false);
});

test('createTelegramSender posts plain-text messages with credentials omit, redirect error, and silent mode', async () => {
  const requests = [];
  const sender = createTelegramSender({
    chatIds: ['123456789', '-1001234567890', '@my_channel'],
    disableNotification: true
  }, {
    botToken: VALID_BOT_TOKEN,
    fetch: async (url, init) => {
      requests.push({ url: String(url), init, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        async text() { return JSON.stringify({ ok: true, result: { message_id: 42 } }); }
      };
    }
  });

  const res = await sender.send({ text: 'Antigravity Gemini 5-hour quota reset.' });
  assert.equal(res.ok, true);
  assert.equal(res.partialFailure, false);
  assert.equal(res.sentCount, 3);
  assert.equal(res.failedCount, 0);
  assert.deepEqual(res.failedChats, []);
  assert.equal(requests.length, 3);

  for (const [index, expectedChat] of ['123456789', '-1001234567890', '@my_channel'].entries()) {
    assert.equal(requests[index].url, `https://api.telegram.org/bot${VALID_BOT_TOKEN}/sendMessage`);
    assert.equal(requests[index].init.method, 'POST');
    assert.equal(requests[index].init.credentials, 'omit');
    assert.equal(requests[index].init.redirect, 'error');
    assert.equal(requests[index].init.headers.Host, undefined);
    assert.equal(requests[index].body.chat_id, expectedChat);
    assert.equal(requests[index].body.text, 'Antigravity Gemini 5-hour quota reset.');
    assert.equal(requests[index].body.disable_web_page_preview, true);
    assert.equal(requests[index].body.disable_notification, true);
  }

  // Diagnostics must never contain the raw bot token
  assert.doesNotMatch(res.diagnostics.join('\n'), new RegExp(VALID_BOT_TOKEN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(res.diagnostics.join('\n'), /\/bot\[REDACTED\]\/sendMessage/);
});

test('createTelegramSender handles partial chat failures and HTTP 200 ok:false responses', async () => {
  const warnings = [];
  const sender = createTelegramSender({
    chatIds: ['123456789', '987654321', '-1001234567890']
  }, {
    botToken: VALID_BOT_TOKEN,
    logger: { warn: (msg) => warnings.push(msg) },
    fetch: async (_url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.chat_id === '987654321') {
        return {
          ok: false,
          status: 403,
          async text() {
            return JSON.stringify({
              ok: false,
              error_code: 403,
              description: 'Forbidden: bot was blocked by the user'
            });
          }
        };
      }
      return {
        ok: true,
        status: 200,
        async text() { return JSON.stringify({ ok: true, result: { message_id: 1 } }); }
      };
    }
  });

  const partial = await sender.send({ text: 'Quota reset' });
  assert.equal(partial.ok, true);
  assert.equal(partial.partialFailure, true);
  assert.equal(partial.sentCount, 2);
  assert.equal(partial.failedCount, 1);
  assert.equal(partial.failedChats.length, 1);
  assert.equal(partial.failedChats[0].chatId, '987654321');
  assert.match(partial.failedChats[0].error, /bot was blocked by the user/);
  assert.equal(warnings.length, 1);

  // HTTP 200 with Telegram API body { ok: false } must fail
  const softFailSender = createTelegramSender({ chatIds: ['123456789'] }, {
    botToken: VALID_BOT_TOKEN,
    fetch: async () => ({
      ok: true,
      status: 200,
      async text() { return JSON.stringify({ ok: false, description: 'Bad Request: chat not found' }); }
    })
  });
  const softFail = await softFailSender.send({ text: 'Hi' });
  assert.equal(softFail.ok, false);
  assert.match(softFail.error, /chat not found/);
});

test('createTelegramSender scrubs bot tokens from thrown network errors, response snippets, and logs', async () => {
  const warnings = [];
  const sender = createTelegramSender({ chatIds: ['123456789'] }, {
    botToken: VALID_BOT_TOKEN,
    logger: { warn: (msg) => warnings.push(msg) },
    fetch: async (url) => {
      throw new Error(`request to ${url} failed: ECONNRESET`);
    }
  });

  const res = await sender.send({ text: 'Reset!' });
  assert.equal(res.ok, false);
  assert.equal(res.sentCount, 0);
  assert.equal(res.failedCount, 1);

  const combined = [
    res.error,
    ...res.diagnostics,
    ...res.failedChats.map((entry) => entry.error),
    ...warnings
  ].join('\n');
  assert.doesNotMatch(combined, /123456789:AAH/);
  assert.match(combined, /\[REDACTED\]/);

  // Standalone redactor helper
  assert.equal(
    redactTelegramSecret(`Failed POST https://api.telegram.org/bot${VALID_BOT_TOKEN}/sendMessage`, VALID_BOT_TOKEN),
    'Failed POST https://api.telegram.org/bot[REDACTED]/sendMessage'
  );
});

test('createTelegramSender rejects missing/invalid bot tokens, invalid chat IDs, and truncates overly long text', async () => {
  let receivedText = '';
  const validSender = createTelegramSender({ chatIds: ['123456789'] }, {
    botToken: VALID_BOT_TOKEN,
    fetch: async (_url, init) => {
      receivedText = JSON.parse(init.body).text;
      return { ok: true, status: 200, async text() { return '{"ok":true}'; } };
    }
  });

  const longText = 'A'.repeat(5000);
  const longRes = await validSender.send({ text: longText });
  assert.equal(longRes.ok, true);
  assert.equal(receivedText.length, 4096);
  assert.ok(receivedText.endsWith('...'));

  const missingToken = createTelegramSender({ chatIds: ['123456789'] }, {
    botToken: '',
    fetch: async () => { throw new Error('should not fetch'); }
  });
  const missingRes = await missingToken.send({ text: 'Hi' });
  assert.equal(missingRes.ok, false);
  assert.match(missingRes.error, /token is required/i);

  const badToken = createTelegramSender({ chatIds: ['123456789'] }, {
    botToken: 'bad-token-value',
    fetch: async () => { throw new Error('should not fetch'); }
  });
  const badTokenRes = await badToken.send({ text: 'Hi' });
  assert.equal(badTokenRes.ok, false);
  assert.doesNotMatch(badTokenRes.error, /bad-token-value/);

  const badChatRes = await validSender.send({ chatIds: ['123456789\r\n999999999'], text: 'Hi' });
  assert.equal(badChatRes.ok, false);
  assert.match(badChatRes.error, /CR\/LF/);
});
