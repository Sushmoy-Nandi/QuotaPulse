'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  detectLimitResets,
  emptyResetDetectorState,
  markCyclesNotified,
  normalizeResetDetectorState,
  recordChannelDeliveries
} = require('../../src/shared/notifications/resetDetector');

function makeLimits(providers) {
  return {
    updatedAt: '2026-04-01T10:00:00.000Z',
    providers
  };
}

function claudeProvider({
  status = 'ok',
  accountKey = 'acct-claude-1',
  accountEmail = '',
  accountName = '',
  accountLabel = 'Work',
  windows = []
} = {}) {
  return {
    provider: 'claude',
    status,
    accountKey,
    accountEmail,
    accountName,
    accountLabel,
    windows
  };
}

test('cold-start baseline suppresses reset notifications and does not mutate input state', () => {
  const initialState = emptyResetDetectorState();
  const frozenCopy = JSON.stringify(initialState);
  const snap = makeLimits([
    claudeProvider({
      windows: [{
        kind: 'session',
        label: '5-Hour',
        usedPercent: 42,
        resetsAt: '2026-04-01T15:00:00.000Z'
      }]
    })
  ]);

  const { events, nextState } = detectLimitResets(null, snap, initialState, {
    nowMs: Date.parse('2026-04-01T10:00:00.000Z')
  });

  assert.deepEqual(events, []);
  assert.equal(JSON.stringify(initialState), frozenCopy);
  assert.equal(Object.keys(nextState.windows).length, 1);
  assert.equal(
    nextState.windows['claude:acct-claude-1:session:5-hour'].resetsAt,
    '2026-04-01T15:00:00.000Z'
  );
});

test('primary resetsAt advance beyond jitter tolerance emits one canonical reset event', () => {
  const snap1 = makeLimits([
    claudeProvider({
      accountEmail: 'alice@example.com',
      windows: [{
        kind: 'session',
        label: '5-Hour',
        usedPercent: 85,
        resetsAt: '2026-04-01T15:00:00.000Z'
      }]
    })
  ]);
  const snap2 = makeLimits([
    claudeProvider({
      accountEmail: 'alice@example.com',
      windows: [{
        kind: 'session',
        label: '5-Hour',
        usedPercent: 3,
        resetsAt: '2026-04-01T20:00:00.000Z'
      }]
    })
  ]);

  const first = detectLimitResets(null, snap1, emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T14:55:00.000Z')
  });
  assert.equal(first.events.length, 0);

  const second = detectLimitResets(snap1, snap2, first.nextState, {
    nowMs: Date.parse('2026-04-01T15:00:35.000Z')
  });
  assert.equal(second.events.length, 1);
  const [event] = second.events;
  assert.equal(event.event, 'reset');
  assert.equal(event.provider, 'claude');
  assert.equal(event.providerLabel, 'Claude');
  assert.equal(event.accountEmail, 'alice@example.com');
  assert.equal(event.accountLabel, 'Work');
  assert.equal(event.windowKind, 'session');
  assert.equal(event.windowLabel, '5-Hour');
  assert.equal(event.previousUsedPercent, 85);
  assert.equal(event.currentUsedPercent, 3);
  assert.equal(event.previousResetsAt, '2026-04-01T15:00:00.000Z');
  assert.equal(event.resetsAt, '2026-04-01T20:00:00.000Z');
  assert.equal(event.cycleKey, 'claude:acct-claude-1:session:5-hour@2026-04-01T20:00:00.000Z');
});

test('sub-jitter resetsAt wobble does not emit false resets', () => {
  const base = makeLimits([
    claudeProvider({
      windows: [{
        kind: 'session',
        label: '5-Hour',
        usedPercent: 50,
        resetsAt: '2026-04-01T15:00:00.000Z'
      }]
    })
  ]);
  const wobble1 = makeLimits([
    claudeProvider({
      windows: [{
        kind: 'session',
        label: '5-Hour',
        usedPercent: 55,
        resetsAt: '2026-04-01T15:00:35.000Z'
      }]
    })
  ]);
  const wobble2 = makeLimits([
    claudeProvider({
      windows: [{
        kind: 'session',
        label: '5-Hour',
        usedPercent: 60,
        resetsAt: '2026-04-01T15:00:59.000Z'
      }]
    })
  ]);

  let state = detectLimitResets(null, base, emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T12:00:00.000Z')
  }).nextState;

  const r1 = detectLimitResets(base, wobble1, state, {
    nowMs: Date.parse('2026-04-01T12:05:00.000Z')
  });
  assert.equal(r1.events.length, 0);
  state = r1.nextState;

  const r2 = detectLimitResets(wobble1, wobble2, state, {
    nowMs: Date.parse('2026-04-01T12:10:00.000Z')
  });
  assert.equal(r2.events.length, 0);
});

test('mid-window hydration guard suppresses rising null->resetsAt and detects genuine drops', () => {
  const snapNull = makeLimits([
    claudeProvider({
      windows: [{
        kind: 'session',
        label: '5-Hour',
        usedPercent: 25,
        resetsAt: null
      }]
    })
  ]);
  const snapHydratedClimbing = makeLimits([
    claudeProvider({
      windows: [{
        kind: 'session',
        label: '5-Hour',
        usedPercent: 30,
        resetsAt: '2026-04-01T15:00:00.000Z'
      }]
    })
  ]);

  const s1 = detectLimitResets(null, snapNull, emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T11:00:00.000Z')
  });
  const s2 = detectLimitResets(snapNull, snapHydratedClimbing, s1.nextState, {
    nowMs: Date.parse('2026-04-01T11:05:00.000Z')
  });
  assert.equal(s2.events.length, 0);
  assert.equal(
    s2.nextState.windows['claude:acct-claude-1:session:5-hour'].resetsAt,
    '2026-04-01T15:00:00.000Z'
  );

  // Genuine reset when null->resetsAt coincides with sharp drop to low usage
  const snapHighNull = makeLimits([
    claudeProvider({
      windows: [{
        kind: 'weekly',
        label: 'Weekly',
        usedPercent: 70,
        resetsAt: null
      }]
    })
  ]);
  const snapDropped = makeLimits([
    claudeProvider({
      windows: [{
        kind: 'weekly',
        label: 'Weekly',
        usedPercent: 4,
        resetsAt: '2026-04-08T00:00:00.000Z'
      }]
    })
  ]);
  const d1 = detectLimitResets(null, snapHighNull, emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T00:00:00.000Z')
  });
  const d2 = detectLimitResets(snapHighNull, snapDropped, d1.nextState, {
    nowMs: Date.parse('2026-04-01T00:05:00.000Z')
  });
  assert.equal(d2.events.length, 1);
  assert.equal(d2.events[0].windowKind, 'weekly');
});

test('stale-reset lag emits exactly once across stale polls and eventual fresh resetsAt catch-up', () => {
  const t1 = '2026-04-01T15:00:00.000Z';
  const t2 = '2026-04-01T20:00:00.000Z';
  const t3 = '2026-04-02T01:00:00.000Z';

  const baseline = makeLimits([
    claudeProvider({
      windows: [{ kind: 'session', label: '5-Hour', usedPercent: 90, resetsAt: t1 }]
    })
  ]);
  const staleDropped = makeLimits([
    claudeProvider({
      windows: [{ kind: 'session', label: '5-Hour', usedPercent: 0, resetsAt: t1 }]
    })
  ]);
  const staleStillOld = makeLimits([
    claudeProvider({
      windows: [{ kind: 'session', label: '5-Hour', usedPercent: 2, resetsAt: t1 }]
    })
  ]);
  const caughtUp = makeLimits([
    claudeProvider({
      windows: [{ kind: 'session', label: '5-Hour', usedPercent: 5, resetsAt: t2 }]
    })
  ]);
  const nextCycle = makeLimits([
    claudeProvider({
      windows: [{ kind: 'session', label: '5-Hour', usedPercent: 0, resetsAt: t3 }]
    })
  ]);

  let state = detectLimitResets(null, baseline, emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T14:55:00.000Z')
  }).nextState;

  // Poll after T1: usage drops to 0% while API still returns stale T1
  const p1 = detectLimitResets(baseline, staleDropped, state, {
    nowMs: Date.parse('2026-04-01T15:00:35.000Z')
  });
  assert.equal(p1.events.length, 1);
  assert.equal(p1.events[0].cycleKey, `claude:acct-claude-1:session:5-hour@${t1}`);
  assert.equal(p1.nextState.windows['claude:acct-claude-1:session:5-hour'].awaitingFreshReset, true);
  state = markCyclesNotified(p1.nextState, [p1.events[0].cycleKey], Date.parse('2026-04-01T15:00:36.000Z'));

  // Subsequent stale poll must NOT re-fire
  const p2 = detectLimitResets(staleDropped, staleStillOld, state, {
    nowMs: Date.parse('2026-04-01T15:01:30.000Z')
  });
  assert.equal(p2.events.length, 0);
  assert.equal(p2.nextState.windows['claude:acct-claude-1:session:5-hour'].awaitingFreshReset, true);
  state = p2.nextState;

  // API catches up with fresh T2 -> must clear awaitingFreshReset and NOT emit a second reset
  const p3 = detectLimitResets(staleStillOld, caughtUp, state, {
    nowMs: Date.parse('2026-04-01T15:02:30.000Z')
  });
  assert.equal(p3.events.length, 0);
  assert.equal(p3.nextState.windows['claude:acct-claude-1:session:5-hour'].awaitingFreshReset, false);
  assert.equal(p3.nextState.windows['claude:acct-claude-1:session:5-hour'].resetsAt, t2);
  state = p3.nextState;

  // Next genuine reset 5 hours later (T2 -> T3) MUST fire normally
  const p4 = detectLimitResets(caughtUp, nextCycle, state, {
    nowMs: Date.parse('2026-04-01T20:00:35.000Z')
  });
  assert.equal(p4.events.length, 1);
  assert.equal(p4.events[0].cycleKey, `claude:acct-claude-1:session:5-hour@${t3}`);
});

test('skips expiry, credits, non-ok rows, and muted providers by default', () => {
  const prev = makeLimits([
    claudeProvider({
      windows: [
        { kind: 'billing', label: 'Plan', boundaryKind: 'expiry', usedPercent: 50, resetsAt: '2026-05-01T00:00:00.000Z' },
        { kind: 'billing', label: 'Balance', metric: 'credits', usedPercent: 40, resetsAt: '2026-05-01T00:00:00.000Z' },
        { kind: 'session', label: '5-Hour', usedPercent: 80, resetsAt: '2026-04-01T15:00:00.000Z' }
      ]
    }),
    {
      provider: 'codex',
      status: 'error',
      accountKey: 'codex-1',
      windows: [{ kind: 'session', label: 'Session', usedPercent: 80, resetsAt: '2026-04-01T15:00:00.000Z' }]
    }
  ]);
  const next = makeLimits([
    claudeProvider({
      windows: [
        { kind: 'billing', label: 'Plan', boundaryKind: 'expiry', usedPercent: 0, resetsAt: '2026-06-01T00:00:00.000Z' },
        { kind: 'billing', label: 'Balance', metric: 'credits', usedPercent: 0, resetsAt: '2026-06-01T00:00:00.000Z' },
        { kind: 'session', label: '5-Hour', usedPercent: 0, resetsAt: '2026-04-01T20:00:00.000Z' }
      ]
    }),
    {
      provider: 'codex',
      status: 'error',
      accountKey: 'codex-1',
      windows: [{ kind: 'session', label: 'Session', usedPercent: 0, resetsAt: '2026-04-01T20:00:00.000Z' }]
    }
  ]);

  // Seed from previousLimits when state is empty
  const defaultRes = detectLimitResets(prev, next, emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T15:01:00.000Z')
  });
  assert.equal(defaultRes.events.length, 1);
  assert.equal(defaultRes.events[0].windowKind, 'session');

  // With muted provider: 0 events
  const mutedRes = detectLimitResets(prev, next, emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T15:01:00.000Z'),
    mutedProviders: ['claude']
  });
  assert.equal(mutedRes.events.length, 0);

  // With includeExpiry and includeCredits: all 3 windows emit
  const includedRes = detectLimitResets(prev, next, emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T15:01:00.000Z'),
    includeExpiry: true,
    includeCredits: true
  });
  assert.equal(includedRes.events.length, 3);
});

test('pending-retry queue retries undelivered events, respects TTL, and markCyclesNotified prunes history', () => {
  const prev = makeLimits([
    claudeProvider({
      windows: [{ kind: 'session', label: '5-Hour', usedPercent: 90, resetsAt: '2026-04-01T15:00:00.000Z' }]
    })
  ]);
  const next = makeLimits([
    claudeProvider({
      windows: [{ kind: 'session', label: '5-Hour', usedPercent: 0, resetsAt: '2026-04-01T20:00:00.000Z' }]
    })
  ]);

  const t0 = Date.parse('2026-04-01T15:01:00.000Z');
  const first = detectLimitResets(prev, next, emptyResetDetectorState(), { nowMs: t0 });
  assert.equal(first.events.length, 1);
  const cycleKey = first.events[0].cycleKey;

  // Delivery failed -> state saved WITHOUT markCyclesNotified -> next poll retries the event
  const retry = detectLimitResets(next, next, first.nextState, { nowMs: t0 + 60_000 });
  assert.equal(retry.events.length, 1);
  assert.equal(retry.events[0].cycleKey, cycleKey);

  // Delivery succeeded -> markCyclesNotified clears pendingEvents and dedups future polls
  const persisted = JSON.parse(JSON.stringify(
    markCyclesNotified(retry.nextState, [cycleKey], t0 + 61_000)
  ));
  const afterMark = detectLimitResets(next, next, persisted, { nowMs: t0 + 120_000 });
  assert.equal(afterMark.events.length, 0);
  assert.deepEqual(afterMark.nextState.pendingEvents, {});

  // Expired pending event past pendingTtlMs drops without retrying forever
  const expired = detectLimitResets(next, next, first.nextState, {
    nowMs: t0 + (20 * 60 * 1000),
    pendingTtlMs: 15 * 60 * 1000
  });
  assert.equal(expired.events.length, 0);
  assert.deepEqual(expired.nextState.pendingEvents, {});

  // Pruning notifiedCycles beyond maxNotifiedCycles retains the newest entries
  let pruned = emptyResetDetectorState();
  pruned = markCyclesNotified(pruned, ['cycle-1'], 1_000, 2);
  pruned = markCyclesNotified(pruned, ['cycle-2'], 2_000, 2);
  pruned = markCyclesNotified(pruned, ['cycle-3'], 3_000, 2);
  assert.deepEqual(Object.keys(pruned.notifiedCycles).sort(), ['cycle-2', 'cycle-3']);
  assert.equal(normalizeResetDetectorState(pruned).version, 1);
});

test('Worker-safe notification modules contain zero Node built-ins', () => {
  const dir = path.resolve(__dirname, '../../src/shared/notifications');
  const workerSafeFiles = [
    'config.js',
    'payload.js',
    'resetDetector.js',
    'webhook.js',
    'emailApi.js',
    'telegram.js',
    'dispatcher.js'
  ];

  for (const file of workerSafeFiles) {
    const content = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.doesNotMatch(content, /require\(\s*['"]node:/, `${file} must not require node:* built-ins`);
    assert.doesNotMatch(content, /\bBuffer\b/, `${file} must not reference Node Buffer`);
    assert.doesNotMatch(content, /\bprocess\b/, `${file} must not reference Node process`);
  }

  // config.js must also be completely require-free
  const configSource = fs.readFileSync(path.join(dir, 'config.js'), 'utf8');
  assert.doesNotMatch(configSource, /\brequire\s*\(/, 'config.js must be require-free');
});

test('partial multi-channel delivery tracking via recordChannelDeliveries keeps pending until all required channels succeed', () => {
  const prev = makeLimits([
    claudeProvider({
      windows: [{ kind: 'session', label: '5-Hour', usedPercent: 90, resetsAt: '2026-04-01T15:00:00.000Z' }]
    })
  ]);
  const next = makeLimits([
    claudeProvider({
      windows: [{ kind: 'session', label: '5-Hour', usedPercent: 0, resetsAt: '2026-04-01T20:00:00.000Z' }]
    })
  ]);
  const t0 = Date.parse('2026-04-01T15:01:00.000Z');
  const first = detectLimitResets(prev, next, emptyResetDetectorState(), { nowMs: t0 });
  const cycleKey = first.events[0].cycleKey;

  // Event payload must NOT be polluted with deliveredChannels
  assert.equal(Object.hasOwn(first.events[0], 'deliveredChannels'), false);
  assert.deepEqual(first.pendingDeliveredChannels, { [cycleKey]: {} });

  // Older state files missing deliveredChannels normalize gracefully
  const legacyState = JSON.parse(JSON.stringify(first.nextState));
  delete legacyState.pendingEvents[cycleKey].deliveredChannels;
  assert.deepEqual(normalizeResetDetectorState(legacyState).pendingEvents[cycleKey].deliveredChannels, {});

  // Webhook succeeded, email failed -> stays pending with webhook: true
  const afterPartial = recordChannelDeliveries(
    first.nextState,
    { [cycleKey]: { webhook: true } },
    ['email', 'webhook'],
    t0 + 1_000
  );
  assert.equal(Object.hasOwn(afterPartial.pendingEvents, cycleKey), true);
  assert.equal(Object.hasOwn(afterPartial.notifiedCycles, cycleKey), false);
  assert.deepEqual(afterPartial.pendingEvents[cycleKey].deliveredChannels, { webhook: true });

  // Next poll exposes pendingDeliveredChannels so dispatcher skips webhook
  const poll2 = detectLimitResets(next, next, afterPartial, { nowMs: t0 + 60_000 });
  assert.equal(poll2.events.length, 1);
  assert.deepEqual(poll2.pendingDeliveredChannels, { [cycleKey]: { webhook: true } });

  // Email succeeds on retry -> moves cleanly from pendingEvents into notifiedCycles
  const afterComplete = recordChannelDeliveries(
    poll2.nextState,
    { [cycleKey]: { email: true } },
    ['email', 'webhook'],
    t0 + 61_000
  );
  assert.equal(Object.hasOwn(afterComplete.pendingEvents, cycleKey), false);
  assert.equal(Object.hasOwn(afterComplete.notifiedCycles, cycleKey), true);
});

test('disambiguates alibaba regions and anonymous antigravity devices, and avoids colliding cold-start false resets', () => {
  const t1 = '2026-04-01T15:00:00.000Z';
  const t2 = '2026-04-01T20:00:00.000Z';

  // Alibaba Team (cn) vs Personal (cn-personal) share accountKey without colliding
  const aliSnap1 = makeLimits([
    {
      provider: 'alibaba',
      status: 'ok',
      accountKey: 'ali-1',
      region: 'cn',
      windows: [{ kind: 'session', label: 'Session', usedPercent: 50, resetsAt: t1 }]
    },
    {
      provider: 'alibaba',
      status: 'ok',
      accountKey: 'ali-1',
      region: 'cn-personal',
      windows: [{ kind: 'session', label: 'Session', usedPercent: 10, resetsAt: t2 }]
    }
  ]);
  const aliCold = detectLimitResets(null, aliSnap1, emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T12:00:00.000Z')
  });
  assert.equal(aliCold.events.length, 0);
  assert.ok(Object.hasOwn(aliCold.nextState.windows, 'alibaba:ali-1:cn:session:session'));
  assert.ok(Object.hasOwn(aliCold.nextState.windows, 'alibaba:ali-1:cn-personal:session:session'));

  // Anonymous Antigravity rows separate by sourceDeviceId; signed-in rows share identity across devices
  const agSnap = makeLimits([
    {
      provider: 'antigravity',
      status: 'ok',
      accountKey: 'rpc-local',
      sourceDeviceId: 'dev-mac',
      windows: [{ kind: 'session', label: 'Session', usedPercent: 40, resetsAt: t1 }]
    },
    {
      provider: 'antigravity',
      status: 'ok',
      accountKey: 'rpc-local',
      sourceDeviceId: 'dev-win',
      windows: [{ kind: 'session', label: 'Session', usedPercent: 20, resetsAt: t2 }]
    },
    {
      provider: 'antigravity',
      status: 'ok',
      accountKey: 'g-1',
      accountEmail: 'dev@example.com',
      sourceDeviceId: 'dev-mac',
      windows: [{ kind: 'session', label: 'Session', usedPercent: 30, resetsAt: t1 }]
    }
  ]);
  const agCold = detectLimitResets(null, agSnap, emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T12:00:00.000Z')
  });
  assert.equal(agCold.events.length, 0);
  assert.ok(Object.hasOwn(agCold.nextState.windows, 'antigravity:rpc-local:device:dev-mac:session:session'));
  assert.ok(Object.hasOwn(agCold.nextState.windows, 'antigravity:rpc-local:device:dev-win:session:session'));
  assert.ok(Object.hasOwn(agCold.nextState.windows, 'antigravity:g-1:session:session'));

  // Duplicate colliding window keys in same cold-start nextLimits must NOT emit false reset
  const collidingCold = makeLimits([
    claudeProvider({
      accountKey: 'dup',
      windows: [{ kind: 'session', label: '5-Hour', usedPercent: 80, resetsAt: t1 }]
    }),
    claudeProvider({
      accountKey: 'dup',
      windows: [{ kind: 'session', label: '5-Hour', usedPercent: 0, resetsAt: t2 }]
    })
  ]);
  const dupRes = detectLimitResets(null, collidingCold, emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T12:00:00.000Z')
  });
  assert.equal(dupRes.events.length, 0);
});

test('stale-reset lag tolerates clock skew, Case 5 prevents backwards clock-skew oscillation, and stale windows are pruned', () => {
  const t1 = '2026-04-01T15:00:00.000Z';
  const t1SkewEarlier = '2026-04-01T14:58:00.000Z';

  // Case 5 backwards skew protection: Device A -> Device B (2m behind, rising usage) -> Device A
  const devA1 = makeLimits([
    claudeProvider({ windows: [{ kind: 'session', label: '5-Hour', usedPercent: 50, resetsAt: t1 }] })
  ]);
  const devB = makeLimits([
    claudeProvider({ windows: [{ kind: 'session', label: '5-Hour', usedPercent: 55, resetsAt: t1SkewEarlier }] })
  ]);
  const devA2 = makeLimits([
    claudeProvider({ windows: [{ kind: 'session', label: '5-Hour', usedPercent: 60, resetsAt: t1 }] })
  ]);

  let state = detectLimitResets(null, devA1, emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T12:00:00.000Z')
  }).nextState;
  const skew1 = detectLimitResets(devA1, devB, state, {
    nowMs: Date.parse('2026-04-01T12:05:00.000Z')
  });
  assert.equal(skew1.events.length, 0);
  assert.equal(skew1.nextState.windows['claude:acct-claude-1:session:5-hour'].resetsAt, t1);

  const skew2 = detectLimitResets(devB, devA2, skew1.nextState, {
    nowMs: Date.parse('2026-04-01T12:10:00.000Z')
  });
  assert.equal(skew2.events.length, 0);
  state = skew2.nextState;

  // Case 4 clock skew: nowMs is 30s BEFORE prevResetsAt (within 60s jitter tolerance) and usage drops 60% -> 0%
  const droppedEarly = makeLimits([
    claudeProvider({ windows: [{ kind: 'session', label: '5-Hour', usedPercent: 0, resetsAt: t1 }] })
  ]);
  const skewedLag = detectLimitResets(devA2, droppedEarly, state, {
    nowMs: Date.parse('2026-04-01T14:59:30.000Z')
  });
  assert.equal(skewedLag.events.length, 1);

  // Stale window pruning beyond windowTtlMs
  const pruned = detectLimitResets(null, makeLimits([]), state, {
    nowMs: Date.parse('2026-05-10T00:00:00.000Z'),
    windowTtlMs: 30 * 24 * 60 * 60 * 1000
  });
  assert.deepEqual(pruned.nextState.windows, {});
});

test('usage threshold alerts suppress cold start, emit highest crossed threshold once per cycle, and re-arm after reset', () => {
  const r1 = '2026-04-01T15:00:00.000Z';
  const r2 = '2026-04-01T20:00:00.000Z';
  const snap = (usedPercent, resetsAt) => makeLimits([
    claudeProvider({ windows: [{ kind: 'session', label: '5-Hour', usedPercent, resetsAt }] })
  ]);
  const opts = (nowIso, extra = {}) => ({
    nowMs: Date.parse(nowIso),
    notifyOnReset: false,
    notifyOnThreshold: true,
    usageThresholds: [50, 80, 100],
    ...extra
  });

  // Cold start already at 90% must not fire
  let state = emptyResetDetectorState();
  const cold = detectLimitResets(null, snap(90, r1), state, opts('2026-04-01T11:00:00.000Z'));
  assert.equal(cold.events.length, 0);
  state = cold.nextState;

  // Crossing 100% from 90% emits one exhausted threshold alert
  const hit100 = detectLimitResets(null, snap(100, r1), state, opts('2026-04-01T11:05:00.000Z'));
  assert.equal(hit100.events.length, 1);
  assert.equal(hit100.events[0].event, 'threshold');
  assert.equal(hit100.events[0].thresholdPercent, 100);
  assert.equal(hit100.events[0].remainingPercent, 0);
  state = markCyclesNotified(hit100.nextState, [hit100.events[0].cycleKey], Date.parse('2026-04-01T11:05:00.000Z'));

  // Staying at 100% emits zero duplicates
  const stay100 = detectLimitResets(null, snap(100, r1), state, opts('2026-04-01T11:10:00.000Z'));
  assert.equal(stay100.events.length, 0);
  state = stay100.nextState;

  // Cycle resets with notifyOnReset: false -> no reset alert, baseline resets cleanly
  const afterReset = detectLimitResets(null, snap(10, r2), state, opts('2026-04-01T15:01:00.000Z'));
  assert.equal(afterReset.events.length, 0);
  state = afterReset.nextState;

  // Single jump 10% -> 92% crosses both 50% and 80%, emitting ONLY the highest (80%)
  const jump = detectLimitResets(null, snap(92, r2), state, opts('2026-04-01T15:20:00.000Z'));
  assert.equal(jump.events.length, 1);
  assert.equal(jump.events[0].event, 'threshold');
  assert.equal(jump.events[0].thresholdPercent, 80);
  assert.equal(jump.events[0].currentUsedPercent, 92);
  assert.equal(jump.events[0].remainingPercent, 8);
});

test('pre-reset reminders skip idle windows, respect minRemaining floor, and fire once per cycle', () => {
  const resetsAt = '2026-04-01T15:00:00.000Z';
  const snap = (usedPercent) => makeLimits([
    claudeProvider({ windows: [{ kind: 'session', label: '5-Hour', usedPercent, resetsAt }] })
  ]);

  // Seed baseline at 14:00 with 0% used
  let state = detectLimitResets(null, snap(0), emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T14:00:00.000Z'),
    notifyOnPreReset: true,
    preResetMinutes: 15,
    preResetMinRemainingPercent: 0
  }).nextState;

  // Idle 0%-used window 10m before reset stays silent
  const idle = detectLimitResets(null, snap(0), state, {
    nowMs: Date.parse('2026-04-01T14:50:00.000Z'),
    notifyOnPreReset: true,
    preResetMinutes: 15,
    preResetMinRemainingPercent: 0
  });
  assert.equal(idle.events.length, 0);

  // Active 60%-used window (40% left) 40m before reset is outside 15m window
  state = detectLimitResets(null, snap(60), state, {
    nowMs: Date.parse('2026-04-01T14:20:00.000Z'),
    notifyOnPreReset: true,
    preResetMinutes: 15,
    preResetMinRemainingPercent: 10
  }).nextState;

  // At 14:48 (12m before reset), emits one pre_reset reminder
  const remind = detectLimitResets(null, snap(60), state, {
    nowMs: Date.parse('2026-04-01T14:48:00.000Z'),
    notifyOnPreReset: true,
    preResetMinutes: 15,
    preResetMinRemainingPercent: 10
  });
  assert.equal(remind.events.length, 1);
  assert.equal(remind.events[0].event, 'pre_reset');
  assert.equal(remind.events[0].minutesUntilReset, 12);
  assert.equal(remind.events[0].remainingPercent, 40);
  state = markCyclesNotified(remind.nextState, [remind.events[0].cycleKey], Date.parse('2026-04-01T14:48:00.000Z'));

  // Subsequent poll at 14:53 does not duplicate
  const dup = detectLimitResets(null, snap(60), state, {
    nowMs: Date.parse('2026-04-01T14:53:00.000Z'),
    notifyOnPreReset: true,
    preResetMinutes: 15,
    preResetMinRemainingPercent: 10
  });
  assert.equal(dup.events.length, 0);

  // Exhausted window (100% used, 0% left): suppressed when minRemaining=10, fires when minRemaining=0
  const exhaustedBase = detectLimitResets(null, snap(100), emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T14:20:00.000Z'),
    notifyOnPreReset: true,
    preResetMinutes: 15,
    preResetMinRemainingPercent: 10
  }).nextState;
  const blockedByMin = detectLimitResets(null, snap(100), exhaustedBase, {
    nowMs: Date.parse('2026-04-01T14:50:00.000Z'),
    notifyOnPreReset: true,
    preResetMinutes: 15,
    preResetMinRemainingPercent: 10
  });
  assert.equal(blockedByMin.events.length, 0);

  const allowedAtZero = detectLimitResets(null, snap(100), exhaustedBase, {
    nowMs: Date.parse('2026-04-01T14:50:00.000Z'),
    notifyOnPreReset: true,
    preResetMinutes: 15,
    preResetMinRemainingPercent: 0
  });
  assert.equal(allowedAtZero.events.length, 1);
  assert.equal(allowedAtZero.events[0].event, 'pre_reset');
  assert.equal(allowedAtZero.events[0].remainingPercent, 0);
});

test('burn-rate warnings fire once per cycle when projected exhaustion precedes reset within lead time', () => {
  const resetsAt = '2026-04-01T15:00:00.000Z';
  const snap = (usedPercent, updatedAt) => makeLimits([
    {
      ...claudeProvider({ windows: [{ kind: 'session', label: '5-Hour', usedPercent, resetsAt }] }),
      updatedAt
    }
  ]);

  // Baseline at 10:00 (20% used, 5h until reset)
  let state = detectLimitResets(null, snap(20, '2026-04-01T10:00:00.000Z'), emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T10:00:00.000Z'),
    notifyOnBurnRate: true,
    burnRateLeadMinutes: 60
  }).nextState;

  // Duplicate snapshot with identical updatedAt must NOT trigger a burn-rate spike
  const stale = detectLimitResets(null, snap(20, '2026-04-01T10:00:00.000Z'), state, {
    nowMs: Date.parse('2026-04-01T10:05:00.000Z'),
    notifyOnBurnRate: true,
    burnRateLeadMinutes: 60
  });
  assert.equal(stale.events.length, 0);
  state = stale.nextState;

  // Fast burn: 20% -> 40% in 10 minutes (= 120%/hr, 60% remaining -> ~30m to exhaustion < 60m lead and < 290m until reset)
  const fast = detectLimitResets(null, snap(40, '2026-04-01T10:10:00.000Z'), state, {
    nowMs: Date.parse('2026-04-01T10:10:00.000Z'),
    notifyOnBurnRate: true,
    burnRateLeadMinutes: 60
  });
  assert.equal(fast.events.length, 1);
  assert.equal(fast.events[0].event, 'burn_rate');
  assert.equal(fast.events[0].projectedMinutesToExhaustion, 30);
  assert.equal(fast.events[0].burnRatePercentPerHour, 120);
  assert.equal(fast.events[0].minutesUntilReset, 290);
  state = markCyclesNotified(fast.nextState, [fast.events[0].cycleKey], Date.parse('2026-04-01T10:10:00.000Z'));

  // Continued burning in same cycle does not duplicate
  const again = detectLimitResets(null, snap(60, '2026-04-01T10:20:00.000Z'), state, {
    nowMs: Date.parse('2026-04-01T10:20:00.000Z'),
    notifyOnBurnRate: true,
    burnRateLeadMinutes: 60
  });
  assert.equal(again.events.length, 0);

  // If projected exhaustion (45m) is AFTER resetsAt (20m away), no warning fires
  const nearResetBase = detectLimitResets(null, snap(20, '2026-04-01T14:30:00.000Z'), emptyResetDetectorState(), {
    nowMs: Date.parse('2026-04-01T14:30:00.000Z'),
    notifyOnBurnRate: true,
    burnRateLeadMinutes: 60
  }).nextState;
  const safeBeforeReset = detectLimitResets(null, snap(35, '2026-04-01T14:40:00.000Z'), nearResetBase, {
    nowMs: Date.parse('2026-04-01T14:40:00.000Z'),
    notifyOnBurnRate: true,
    burnRateLeadMinutes: 60
  });
  assert.equal(safeBeforeReset.events.length, 0);
});
