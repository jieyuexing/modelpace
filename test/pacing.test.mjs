import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PACING_CONFIG,
  evaluateWindow,
  isWindowApplicable,
  evaluateInstanceCandidate,
  normalizePolicy,
  normalizeT3ConfigToSnapshot,
} from '../src/index.mjs';

const NOW = Date.parse('2026-11-23T07:00:00.000Z');
const hoursLater = (h) => new Date(NOW + h * 3600000).toISOString();

test('evaluateWindow computes effectiveRemaining and Even Pace accurately', () => {
  // 7-day window (168h), 84h left -> remainingTimePercent = 50%
  const w = evaluateWindow(
    {
      id: 'seven_day',
      kind: 'weekly',
      usedPercent: 30,
      remainingPercent: 71, // rounding drift: min(71, 70) = 70
      resetsAt: hoursLater(84),
      windowDurationMins: 10080,
    },
    { now: NOW, paceMarginPercent: 10 },
  );
  assert.equal(w.valid, true);
  assert.equal(w.effectiveRemainingPercent, 70);
  assert.ok(Math.abs(w.remainingTimePercent - 50) < 1e-6);
  assert.ok(Math.abs(w.paceBalancePercent - 20) < 1e-6);
  assert.equal(w.pace, 'surplus');

  const invalid = evaluateWindow({ id: 'bad', usedPercent: 80, remainingPercent: 50 }, { now: NOW });
  assert.equal(invalid.valid, false);
});

test('short window guard & secondary overflow cap', () => {
  const instance = {
    instanceId: 'antigravity-pro',
    driver: 'antigravity',
    enabled: true,
    status: 'ready',
    checkedAt: new Date(NOW - 60_000).toISOString(),
    windows: [
      {
        id: 'gemini-5h',
        kind: 'session',
        pool: 'gemini',
        usedPercent: 75,
        remainingPercent: 25,
        resetsAt: hoursLater(3),
        windowDurationMins: 300,
      },
    ],
    resetCredits: null,
    budget: null,
  };

  // Default 90% short cap allows 75% used
  const normalEval = evaluateInstanceCandidate({
    instance,
    candidate: { model: 'gemini-4-hydrogen', pool: 'gemini' },
    request: { task: 'slice' },
    now: NOW,
  });
  assert.equal(normalEval.quotaState, 'available');

  // Secondary overflow cap at 70% blocks 75% used
  const overflowEval = evaluateInstanceCandidate({
    instance,
    candidate: { model: 'gemini-4-hydrogen', pool: 'gemini', maxShortUsedPercent: 70 },
    request: { task: 'slice' },
    now: NOW,
  });
  assert.equal(overflowEval.quotaState, 'low');
  assert.equal(overflowEval.eligible, false);
});

test('Even Pace is soft conserve (-5 long / -10 normal), while hardMinRemainingPercent hard-blocks near exhaustion', () => {
  // 84h left out of 168h => remainingTimePercent = 50%; paceBalance = remaining - 50
  const evaluate = (remaining, task, pacingOverrides = {}) => evaluateInstanceCandidate({
    instance: {
      instanceId: 'claude',
      driver: 'claudeAgent',
      enabled: true,
      status: 'ready',
      checkedAt: new Date(NOW - 60_000).toISOString(),
      windows: [
        { id: 'five_hour', kind: 'session', usedPercent: 10, remainingPercent: 90, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'seven_day', kind: 'weekly', usedPercent: 100 - remaining, remainingPercent: remaining, resetsAt: hoursLater(84), windowDurationMins: 10080 },
      ],
      resetCredits: null,
      budget: null,
    },
    candidate: { model: 'claude-sonnet-4-5' },
    request: { task },
    pacingConfig: { ...DEFAULT_PACING_CONFIG, ...pacingOverrides },
    now: NOW,
  });

  // -4：普通与 long 都健康
  assert.equal(evaluate(46, 'slice').quotaState, 'available');
  assert.equal(evaluate(46, 'long').quotaState, 'available');
  // -6：普通健康，long 软配速 conserve（仍 eligible + 告警）
  assert.equal(evaluate(44, 'slice').quotaState, 'available');
  const longConserve = evaluate(44, 'long');
  assert.equal(longConserve.quotaState, 'conserve');
  assert.equal(longConserve.eligible, true);
  assert.ok(longConserve.warnings.some((w) => /behind Even Pace/.test(w)));
  // -11（剩 39% > 默认 hardMinRemainingPercent 5%）：普通也软配速 conserve，不硬阻断
  const sliceConserve = evaluate(39, 'slice');
  assert.equal(sliceConserve.quotaState, 'conserve');
  assert.equal(sliceConserve.eligible, true);
  // 剩 2.2% < 默认硬保底 5%：硬停为 low
  const hardBlocked = evaluate(2.2, 'slice');
  assert.equal(hardBlocked.quotaState, 'low');
  assert.equal(hardBlocked.eligible, false);
  assert.ok(hardBlocked.blockers.some((b) => /hard floor/.test(b.reason)));
  // hardMinRemainingPercent=0 时仅 0% 才硬停，2.2% 走软 conserve
  const noHardFloor = evaluate(2.2, 'slice', { hardMinRemainingPercent: 0 });
  assert.equal(noHardFloor.quotaState, 'conserve');
  assert.equal(noHardFloor.eligible, true);
  // 0% 无论 hardMinRemainingPercent 是否为 0 都硬停 exhausted
  const zeroEval = evaluate(0, 'slice', { hardMinRemainingPercent: 0 });
  assert.equal(zeroEval.quotaState, 'exhausted');
  assert.equal(zeroEval.eligible, false);
});

test('missing resetsAt falls back to weeklyMinRemainingPercent/defaultMinRemainingPercent without conflicting with hardMinRemainingPercent', () => {
  const noResetInstance = {
    instanceId: 'antigravity_2',
    driver: 'antigravity',
    enabled: true,
    status: 'ready',
    checkedAt: new Date(NOW - 60_000).toISOString(),
    windows: [
      { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 85, remainingPercent: 15 },
    ],
    resetCredits: null,
    budget: null,
  };
  // Default static fallback is 20% (> hardMinRemainingPercent 5%) -> blocks at 15%
  const fallbackBlocked = evaluateInstanceCandidate({
    instance: noResetInstance,
    candidate: { model: 'gemini-4-hydrogen', pool: 'gemini' },
    request: { task: 'slice' },
    now: NOW,
  });
  assert.equal(fallbackBlocked.quotaState, 'low');
  assert.equal(fallbackBlocked.eligible, false);

  // Explicit instance weeklyMinRemainingPercent: 10 allows 15% when above hardMinRemainingPercent: 5
  const fallbackAllowed = evaluateInstanceCandidate({
    instance: noResetInstance,
    instancePolicy: { weeklyMinRemainingPercent: 10 },
    candidate: { model: 'gemini-4-hydrogen', pool: 'gemini' },
    request: { task: 'slice' },
    now: NOW,
  });
  assert.equal(fallbackAllowed.quotaState, 'available');
  assert.equal(fallbackAllowed.eligible, true);
});

test('reset credits provide credit_low / credit_redeem and skip near natural reset', () => {
  const baseInstance = {
    instanceId: 'codex',
    driver: 'codex',
    enabled: true,
    status: 'ready',
    checkedAt: new Date(NOW - 60_000).toISOString(),
    windows: [
      { id: 'primary', kind: 'session', usedPercent: 20, remainingPercent: 80, resetsAt: hoursLater(4), windowDurationMins: 300 },
      { id: 'secondary', kind: 'weekly', usedPercent: 90, remainingPercent: 10, resetsAt: hoursLater(120), windowDurationMins: 10080 },
    ],
    resetCredits: {
      known: true,
      availableCount: 1,
      nextExpiresAt: hoursLater(200),
      cards: [
        {
          creditId: 'codex-1',
          resetType: 'codexRateLimits',
          status: 'available',
          resetsLeft: 1,
          coversWindowIds: null,
          coversWindowPrefixes: null,
          expiresAt: hoursLater(200),
        },
      ],
    },
    budget: null,
  };

  // Exhaustion is projected before 120h reset, card expires at 200h > exhaustion -> creditAdjustedBalance = pace + 100 > 0!
  const backed = evaluateInstanceCandidate({
    instance: baseInstance,
    candidate: { model: 'gpt-5.3-codex' },
    request: { task: 'general' },
    now: NOW,
  });
  assert.equal(backed.quotaState, 'available');
  assert.equal(backed.applicableWindows[1].creditBacked, true);

  // When exhausted (0% remaining) and natural reset is 48h away (> skipIfResetWithinHours=6h) -> credit_redeem
  const exhausted = {
    ...baseInstance,
    windows: [
      { id: 'primary', kind: 'session', usedPercent: 100, remainingPercent: 0, resetsAt: hoursLater(48), windowDurationMins: 300 },
    ],
  };
  const redeemEval = evaluateInstanceCandidate({
    instance: exhausted,
    candidate: { model: 'gpt-5.3-codex' },
    request: { task: 'general' },
    now: NOW,
  });
  assert.equal(redeemEval.quotaState, 'credit_redeem');

  // When natural reset is 2h away (<= skipIfResetWithinHours=6h) -> exhausted (do not waste card)
  const nearReset = {
    ...baseInstance,
    windows: [
      { id: 'primary', kind: 'session', usedPercent: 100, remainingPercent: 0, resetsAt: hoursLater(2), windowDurationMins: 300 },
    ],
  };
  const nearEval = evaluateInstanceCandidate({
    instance: nearReset,
    candidate: { model: 'gpt-5.3-codex' },
    request: { task: 'general' },
    now: NOW,
  });
  assert.equal(nearEval.quotaState, 'exhausted');
});

test('snapshot staleness, future timestamp, and pool / model applicability isolation', () => {
  const stale = evaluateInstanceCandidate({
    instance: {
      instanceId: 'grok',
      driver: 'grok',
      enabled: true,
      status: 'ready',
      checkedAt: new Date(NOW - 20 * 60000).toISOString(),
      windows: [{ id: 'primary', kind: 'weekly', usedPercent: 10, remainingPercent: 90 }],
    },
    now: NOW,
    pacingConfig: DEFAULT_PACING_CONFIG,
  });
  assert.equal(stale.freshness, 'stale');
  assert.equal(stale.quotaState, 'unknown');

  const future = evaluateInstanceCandidate({
    instance: {
      instanceId: 'grok',
      driver: 'grok',
      enabled: true,
      status: 'ready',
      checkedAt: new Date(NOW + 5 * 60000).toISOString(),
      windows: [{ id: 'primary', kind: 'weekly', usedPercent: 10, remainingPercent: 90 }],
    },
    now: NOW,
  });
  assert.equal(future.freshness, 'future');
  assert.equal(future.quotaState, 'unknown');

  // Antigravity pool isolation: carbon window does not block gemini model
  assert.equal(
    isWindowApplicable({ id: 'gemini-carbon-5h', pool: 'carbon' }, { driver: 'antigravity', model: 'gemini-4-hydrogen' }),
    false,
  );
  assert.equal(
    isWindowApplicable({ id: 'gemini-carbon-5h', pool: 'carbon' }, { driver: 'antigravity', model: 'gemini-4-carbon' }),
    true,
  );
  assert.equal(
    isWindowApplicable({ id: '3p-5h', pool: '3p' }, { driver: 'antigravity', model: 'claude-sonnet-5-5' }),
    true,
  );

  // Claude seven_day_sonnet applies only when model matches sonnet or claudeModel='sonnet'
  assert.equal(
    isWindowApplicable({ id: 'seven_day_sonnet' }, { driver: 'claudeAgent', model: 'claude-opus-4-5' }),
    false,
  );
  assert.equal(
    isWindowApplicable({ id: 'seven_day_sonnet' }, { driver: 'claudeAgent', model: 'claude-sonnet-4-5' }),
    true,
  );
});

test('pay-as-you-go budget gating blocks when spent >= budget or isAvailable=false', () => {
  const overBudget = evaluateInstanceCandidate({
    instance: {
      instanceId: 'deepseek',
      driver: 'api',
      enabled: true,
      status: 'ready',
      checkedAt: new Date(NOW - 60_000).toISOString(),
      windows: [],
      budget: { spent: 100, budget: 100, balance: 20, isAvailable: true, resetsAt: hoursLater(240) },
    },
    now: NOW,
  });
  assert.equal(overBudget.quotaState, 'exhausted');
  assert.equal(overBudget.eligible, false);
});

test('an API balance reading without quota windows does not change eligibility', () => {
  const evaluate = (usageLimits) => {
    const snapshot = normalizeT3ConfigToSnapshot(
      {
        providers: [
          {
            instanceId: 'deepseek-harness',
            driver: 'acpRegistry',
            status: 'ready',
            checkedAt: new Date(NOW - 60_000).toISOString(),
            ...(usageLimits ? { usageLimits } : {}),
          },
        ],
      },
      NOW,
    );
    return evaluateInstanceCandidate({
      instance: snapshot.instances['deepseek-harness'],
      instancePolicy: {},
      now: NOW,
    });
  };
  const unread = evaluate();
  assert.equal(unread.eligible, true);
  for (const apiBalance of [
    { status: 'reported', available: true, balances: [{ currency: 'CNY', total: '8.00', toppedUp: '8.00', granted: '0.00' }] },
    { status: 'failed' },
  ]) {
    const checkedAt = new Date(NOW - 3_600_000).toISOString();
    assert.deepEqual(
      evaluate({ checkedAt, windows: [], unavailable: { reason: 'unsupported' }, apiBalance }),
      unread,
    );
  }
});

test('allowUnmetered allows ready authenticated not_applicable instances while keeping unavailable blocked', () => {
  const snapshot = normalizeT3ConfigToSnapshot(
    {
      providers: [
        {
          instanceId: 'opencode',
          driver: 'opencode',
          enabled: true,
          installed: true,
          status: 'ready',
          auth: { status: 'authenticated' },
          usageLimits: {
            checkedAt: new Date(NOW - 60_000).toISOString(),
            unavailable: { reason: 'unsupported' },
          },
        },
        {
          instanceId: 'opencode_logged_out',
          driver: 'opencode',
          enabled: true,
          installed: true,
          status: 'warning',
          auth: { status: 'unauthenticated' },
          message: 'Sign in required',
          usageLimits: {
            checkedAt: new Date(NOW - 60_000).toISOString(),
            unavailable: { reason: 'unsupported' },
          },
        },
      ],
    },
    NOW,
  );

  assert.equal(snapshot.instances.opencode.status, 'not_applicable');
  assert.equal(snapshot.instances.opencode_logged_out.status, 'unavailable');

  // Default policy blocks not_applicable
  const blocked = evaluateInstanceCandidate({
    instance: snapshot.instances.opencode,
    instancePolicy: {},
    now: NOW,
  });
  assert.equal(blocked.quotaState, 'unknown');
  assert.equal(blocked.eligible, false);

  // Explicit allowUnmetered=true allows ready/authenticated not_applicable
  const allowed = evaluateInstanceCandidate({
    instance: snapshot.instances.opencode,
    instancePolicy: { allowUnmetered: true },
    now: NOW,
  });
  assert.equal(allowed.quotaState, 'available');
  assert.equal(allowed.eligible, true);
  assert.equal(allowed.paceScore, null);
  assert.ok(allowed.warnings.some((w) => w.includes('allowUnmetered')));

  // Unauthenticated / non-ready stays unavailable and blocked even with allowUnmetered=true
  const stillBlocked = evaluateInstanceCandidate({
    instance: snapshot.instances.opencode_logged_out,
    instancePolicy: { allowUnmetered: true },
    now: NOW,
  });
  assert.equal(stillBlocked.quotaState, 'unknown');
  assert.equal(stillBlocked.eligible, false);

  // Policy validation rejects non-boolean allowUnmetered
  assert.throws(
    () =>
      normalizePolicy({
        schemaVersion: 2,
        tiers: ['T1'],
        instances: { opencode: { driver: 'opencode', allowUnmetered: 'yes' } },
        slots: { worker: { candidates: [{ id: 'o', instanceId: 'opencode', model: 'm', priority: 1 }] } },
      }),
    /allowUnmetered must be a boolean/,
  );
});
