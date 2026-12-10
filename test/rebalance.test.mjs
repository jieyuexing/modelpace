import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSnapshot,
  summarizeDispatchScores,
  decideDispatch,
  rebalanceTarget,
  normalizePolicy,
} from '../src/index.mjs';

const NOW = Date.parse('2026-12-09T02:00:00.000Z');
const hoursLater = (h) => new Date(NOW + h * 3600000).toISOString();
const freshAt = new Date(NOW - 60_000).toISOString();

function makeScoreRecords(provider, model, effort, tier, count, { passCount = count, durationMin = 12, task = 'slice' } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    date: '2026-12-08',
    taskId: `${provider}-${task}-${i}`,
    title: 'Run',
    task,
    executor: { provider, model, effort, tier, site: 'local' },
    scorer: 'orchestrator',
    accepted: i < passCount,
    firstPass: i < passCount,
    reworkRounds: 0,
    scopeViolation: false,
    falseReport: false,
    stoppedOnDenial: null,
    durationMin,
    quotaDelta: 1,
    note: 'ok',
  }));
}

function makeBalancedPolicy() {
  return {
    schemaVersion: 2,
    tiers: ['T1', 'T2'],
    defaultTier: 'T1',
    taskToSlot: {
      general: 'worker',
      research: 'worker',
      review: 'review',
      slice: 'worker',
      long: 'heavy',
    },
    instances: {
      antigravity: { driver: 'antigravity', scoreProvider: 'antigravity-ultra', tiers: ['T1', 'T2'], shortWindowMaxUsedPercent: 90 },
      antigravity_2: { driver: 'antigravity', scoreProvider: 'antigravity-pro', tiers: ['T1', 'T2'], shortWindowMaxUsedPercent: 70 },
      claudeAgent: { driver: 'claudeAgent', scoreProvider: 'claude', tiers: ['T1', 'T2'] },
      grok: { driver: 'grok', scoreProvider: 'grok', tiers: ['T1', 'T2'], shortWindowMaxUsedPercent: 90 },
    },
    slots: {
      worker: {
        balanceMode: 'pace-first',
        candidates: [
          { id: 'pro-hydrogen', instanceId: 'antigravity_2', model: 'gemini-4-hydrogen', pool: 'gemini', effort: 'high', maxShortUsedPercent: 70, priority: 1 },
          { id: 'ultra-hydrogen', instanceId: 'antigravity', model: 'gemini-4-hydrogen', pool: 'gemini', effort: 'high', priority: 1 },
          { id: 'claude-sonnet', instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', effort: 'high', priority: 1 },
          { id: 'grok-worker', instanceId: 'grok', model: 'grok-4.6', effort: 'high', priority: 2 },
        ],
      },
      review: {
        balanceMode: 'pace-first',
        candidates: [
          { id: 'pro-neon', instanceId: 'antigravity_2', model: 'gemini-4-neon', pool: 'gemini', effort: 'high', maxShortUsedPercent: 70, priority: 1 },
          { id: 'ultra-neon', instanceId: 'antigravity', model: 'gemini-4-neon', pool: 'gemini', effort: 'high', priority: 1 },
          { id: 'claude-sonnet-review', instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', effort: 'high', priority: 1 },
          { id: 'pro-hydrogen-review', instanceId: 'antigravity_2', model: 'gemini-4-hydrogen', pool: 'gemini', effort: 'high', priority: 2 },
        ],
      },
      heavy: {
        balanceMode: 'quality-first',
        candidates: [
          { id: 'ultra-carbon', instanceId: 'antigravity', model: 'gemini-4-carbon', pool: 'gemini', effort: 'high', priority: 1 },
          { id: 'claude-opus', instanceId: 'claudeAgent', model: 'claude-opus-5-5', effort: 'high', priority: 2 },
        ],
      },
    },
    pacing: {
      paceMarginPercent: 10,
      concurrencyPenaltyPercent: 8,
    },
    scoring: {
      mode: 'demote',
      minPassRate: 0.85,
      minSamples: 5,
      aliases: {
        provider: {
          claudeAgent: 'claude',
          'antigravity-ultra': 'antigravity',
          'antigravity-pro': 'antigravity',
          antigravity_2: 'antigravity',
        },
        tier: { '-': 'default', T1: 'default' },
      },
    },
  };
}

function makeSnapshot(overrides = {}) {
  return normalizeSnapshot(
    {
      schemaVersion: 2,
      observedAt: freshAt,
      source: 'json',
      instances: {
        antigravity_2: {
          driver: 'antigravity',
          enabled: true,
          status: 'ready',
          checkedAt: freshAt,
          windows: [
            { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
            { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 39, resetsAt: hoursLater(96), windowDurationMins: 10080 },
          ],
          ...overrides.antigravity_2,
        },
        antigravity: {
          driver: 'antigravity',
          enabled: true,
          status: 'ready',
          checkedAt: freshAt,
          windows: [
            { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
            { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 72, resetsAt: hoursLater(96), windowDurationMins: 10080 },
          ],
          ...overrides.antigravity,
        },
        claudeAgent: {
          driver: 'claudeAgent',
          enabled: true,
          status: 'ready',
          checkedAt: freshAt,
          windows: [
            { id: 'five_hour', kind: 'session', usedPercent: 18, resetsAt: hoursLater(4.2), windowDurationMins: 300 },
            { id: 'seven_day', kind: 'weekly', usedPercent: 87, resetsAt: hoursLater(33), windowDurationMins: 10080 },
          ],
          ...overrides.claudeAgent,
        },
        grok: {
          driver: 'grok',
          enabled: true,
          status: 'ready',
          checkedAt: freshAt,
          windows: [
            { id: 'subscription', kind: 'weekly', usedPercent: 5, resetsAt: hoursLater(96), windowDurationMins: 10080 },
          ],
          ...overrides.grok,
        },
      },
    },
    { now: NOW },
  );
}

test('policy validation rejects invalid balanceMode and negative concurrencyPenaltyPercent', () => {
  const badMode = makeBalancedPolicy();
  badMode.slots.worker.balanceMode = 'random';
  assert.throws(() => normalizePolicy(badMode), /balanceMode/);

  const badPenalty = makeBalancedPolicy();
  badPenalty.pacing.concurrencyPenaltyPercent = -1;
  assert.throws(() => normalizePolicy(badPenalty), /concurrencyPenaltyPercent/);
});

test('pace-first balances peer pool by quota surplus without downgrading tiers or promoting unverified trials', () => {
  const policy = makeBalancedPolicy();
  const snap = makeSnapshot();

  // claude-sonnet is qualified on general (n=10); hydrogen is proven on slice (n=10) but only n=2 on general;
  // grok is priority 2 with 95% remaining; should NOT outrank priority 1 peers.
  const records = [
    ...makeScoreRecords('claude', 'claude-sonnet-5-5', 'high', 'default', 10, { passCount: 10, durationMin: 20, task: 'general' }),
    ...makeScoreRecords('antigravity-pro', 'gemini-4-hydrogen', 'high', 'default', 10, { passCount: 10, durationMin: 13, task: 'slice' }),
    ...makeScoreRecords('antigravity-pro', 'gemini-4-hydrogen', 'high', 'default', 2, { passCount: 2, durationMin: 18, task: 'general' }),
  ];
  const scoresSummary = summarizeDispatchScores(records, policy.scoring);

  const plan = decideDispatch({
    snapshot: snap,
    policy,
    scoresSummary,
    request: { slot: 'worker', task: 'general', tier: 'T1' },
    now: NOW,
  });

  // Pro Hydrogen (+3.9% pace) beats tight Claude Sonnet (-6.6% pace) inside priority=1 peer pool;
  // Ultra Hydrogen (28% remaining, soft conserve) stays behind healthy priority=1 peers yet ahead of priority=2 Grok.
  assert.equal(plan.action, 'run');
  assert.equal(plan.balanceMode, 'pace-first');
  assert.equal(plan.recommended.candidateId, 'pro-hydrogen');
  assert.deepEqual(plan.rankedEligibleIds, ['pro-hydrogen', 'claude-sonnet', 'ultra-hydrogen', 'grok-worker']);
});

test('pace-first protects against unverified zero-history trial model and below_threshold model', () => {
  const policy = makeBalancedPolicy();
  // Add an unproven trial model into priority 1 with abundant quota
  policy.slots.worker.candidates.push({
    id: 'grok-trial-p1',
    instanceId: 'grok',
    model: 'grok-4.6',
    effort: 'high',
    priority: 1,
  });
  const snap = makeSnapshot();
  const records = [
    ...makeScoreRecords('claude', 'claude-sonnet-5-5', 'high', 'default', 10, { passCount: 10, durationMin: 12, task: 'slice' }),
    // Hydrogen fails review threshold -> below_threshold
    ...makeScoreRecords('antigravity-pro', 'gemini-4-hydrogen', 'high', 'default', 6, { passCount: 2, durationMin: 5, task: 'review' }),
    ...makeScoreRecords('antigravity-pro', 'gemini-4-neon', 'high', 'default', 10, { passCount: 10, durationMin: 7, task: 'review' }),
  ];
  const scoresSummary = summarizeDispatchScores(records, policy.scoring);

  // Zero-history grok-trial-p1 cannot beat proven claude-sonnet despite much higher remaining quota
  const workerPlan = decideDispatch({
    snapshot: snap,
    policy,
    scoresSummary,
    request: { slot: 'worker', task: 'slice', tier: 'T1' },
    now: NOW,
  });
  assert.equal(workerPlan.recommended.candidateId, 'claude-sonnet');

  // below_threshold model in review stays at the bottom even if quota is full
  const reviewPlan = decideDispatch({
    snapshot: snap,
    policy,
    scoresSummary,
    request: { slot: 'review', task: 'review', tier: 'T1' },
    now: NOW,
  });
  assert.equal(reviewPlan.recommended.candidateId, 'pro-neon');
  assert.equal(reviewPlan.rankedEligibleIds.at(-1), 'pro-hydrogen-review');
});

test('concurrencyPenaltyPercent spreads 3 parallel dispatches across instances', () => {
  const policy = makeBalancedPolicy();
  const snap = makeSnapshot({
    antigravity_2: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 35, resetsAt: hoursLater(96), windowDurationMins: 10080 },
      ],
    },
    antigravity: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 38, resetsAt: hoursLater(96), windowDurationMins: 10080 },
      ],
    },
    claudeAgent: {
      windows: [
        { id: 'five_hour', kind: 'session', usedPercent: 10, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
        { id: 'seven_day', kind: 'weekly', usedPercent: 40, resetsAt: hoursLater(96), windowDurationMins: 10080 },
      ],
    },
  });

  const activeCounts = {};
  const chosen = [];
  for (let i = 0; i < 3; i++) {
    const res = rebalanceTarget({
      snapshot: snap,
      policy,
      requestedTarget: { model: 'gemini-4-hydrogen' },
      role: 'implementation',
      activeCounts,
      now: NOW,
    });
    assert.equal(res.changed, true);
    chosen.push(res.target.providerInstanceId);
    activeCounts[res.target.providerInstanceId] = (activeCounts[res.target.providerInstanceId] ?? 0) + 1;
  }

  // First goes to antigravity_2 (highest surplus), second spills to antigravity (peer model), third back to least loaded
  assert.equal(chosen[0], 'antigravity_2');
  assert.equal(chosen[1], 'antigravity');
  assert.equal(new Set(chosen).size >= 2, true);
});

test('B-1 rebalanceTarget: quota-blocked and soft-conserve explicit targets switch and translate options across drivers', () => {
  const policy = makeBalancedPolicy();
  // Both Antigravity accounts hard-blocked (Pro 5h hot, Ultra 2.2% < 5% hard floor) -> spill to claudeAgent/claude-sonnet-5-5
  const hardBlockedSnap = makeSnapshot({
    antigravity_2: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 78, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 39, resetsAt: hoursLater(96), windowDurationMins: 10080 },
      ],
    },
    antigravity: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 97.8, resetsAt: hoursLater(96), windowDurationMins: 10080 },
      ],
    },
  });
  const records = [
    ...makeScoreRecords('claude', 'claude-sonnet-5-5', 'high', 'default', 10, { passCount: 10, durationMin: 12, task: 'slice' }),
    ...makeScoreRecords('antigravity-pro', 'gemini-4-hydrogen', 'high', 'default', 10, { passCount: 10, durationMin: 13, task: 'slice' }),
  ];
  const scoresSummary = summarizeDispatchScores(records, policy.scoring);

  const res = rebalanceTarget({
    snapshot: hardBlockedSnap,
    policy,
    scoresSummary,
    requestedTarget: {
      providerInstanceId: 'antigravity',
      model: 'gemini-4-hydrogen',
      options: { thought_level: 'high' },
    },
    role: 'implementation',
    now: NOW,
  });

  assert.equal(res.changed, true);
  assert.equal(res.target.providerInstanceId, 'claudeAgent');
  assert.equal(res.target.model, 'claude-sonnet-5-5');
  assert.deepEqual(res.target.options, { effort: 'high' });
  assert.match(res.reason, /quota_blocked/);

  // Soft-conserve Ultra (28% remaining) switches to healthy peer Claude Sonnet via pace_conserve
  const conserveSnap = makeSnapshot({
    antigravity_2: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 78, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 39, resetsAt: hoursLater(96), windowDurationMins: 10080 },
      ],
    },
  });
  const conserveRes = rebalanceTarget({
    snapshot: conserveSnap,
    policy,
    scoresSummary,
    requestedTarget: {
      providerInstanceId: 'antigravity',
      model: 'gemini-4-hydrogen',
      options: { thought_level: 'high' },
    },
    role: 'implementation',
    now: NOW,
  });
  assert.equal(conserveRes.changed, true);
  assert.equal(conserveRes.target.providerInstanceId, 'claudeAgent');
  assert.match(conserveRes.reason, /pace_conserve/);
});

test('B-1 rebalanceTarget & decideDispatch: Ultra 2.2% hard-blocks and switches to Pro 31% conserve; quality-first never cross-tier downgrades conserve', () => {
  const policy = makeBalancedPolicy();
  // Real-world scenario: ~70.4h left (remainingTimePercent ~41.9%), Pro has 31.0% (conserve), Ultra has 2.2% (<5% hard floor), Claude has 0%
  const snap = makeSnapshot({
    antigravity_2: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 12, resetsAt: hoursLater(3.2), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 69, resetsAt: hoursLater(70.4), windowDurationMins: 10080 },
      ],
    },
    antigravity: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 1, resetsAt: hoursLater(2.8), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 97.8, resetsAt: hoursLater(69.1), windowDurationMins: 10080 },
      ],
    },
    claudeAgent: {
      windows: [
        { id: 'five_hour', kind: 'session', usedPercent: 7, resetsAt: hoursLater(2.8), windowDurationMins: 300 },
        { id: 'seven_day', kind: 'weekly', usedPercent: 100, resetsAt: hoursLater(7.6), windowDurationMins: 10080 },
      ],
    },
  });

  // 1. decideDispatch picks Pro (conserve + warning) instead of pausing, while Ultra is hard-blocked as low
  const plan = decideDispatch({
    snapshot: snap,
    policy,
    request: { slot: 'worker', task: 'general', tier: 'T1' },
    now: NOW,
  });
  assert.equal(plan.action, 'run');
  assert.equal(plan.recommended.candidateId, 'pro-hydrogen');
  assert.equal(plan.recommended.quotaState, 'conserve');
  assert.ok(plan.recommended.warnings.some((w) => /behind Even Pace/.test(w)));
  const ultraAudit = plan.candidates.find((c) => c.candidateId === 'ultra-hydrogen');
  assert.equal(ultraAudit.quotaState, 'low');
  assert.equal(ultraAudit.eligible, false);

  // 2. B-1 rebalanceTarget switches explicit Ultra (2.2% hard-blocked) to Pro (31% conserve)
  const rebalanced = rebalanceTarget({
    snapshot: snap,
    policy,
    requestedTarget: { providerInstanceId: 'antigravity', model: 'gemini-4-hydrogen', options: { thought_level: 'high' } },
    role: 'implementation',
    now: NOW,
  });
  assert.equal(rebalanced.changed, true);
  assert.equal(rebalanced.target.providerInstanceId, 'antigravity_2');
  assert.match(rebalanced.reason, /quota_blocked\(low\):ultra-hydrogen->pro-hydrogen/);

  // 3. quality-first heavy slot: priority 1 Carbon in soft-conserve (35% left) must NOT downgrade to priority 2 healthy Opus
  const heavySnap = makeSnapshot({
    antigravity: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 5, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 65, resetsAt: hoursLater(84), windowDurationMins: 10080 },
      ],
    },
    claudeAgent: {
      windows: [
        { id: 'five_hour', kind: 'session', usedPercent: 5, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'seven_day', kind: 'weekly', usedPercent: 10, resetsAt: hoursLater(84), windowDurationMins: 10080 },
      ],
    },
  });
  const heavyPlan = decideDispatch({
    snapshot: heavySnap,
    policy,
    request: { slot: 'heavy', task: 'long', tier: 'T1' },
    now: NOW,
  });
  assert.equal(heavyPlan.action, 'run');
  assert.equal(heavyPlan.recommended.candidateId, 'ultra-carbon');
  assert.equal(heavyPlan.recommended.quotaState, 'conserve');
});

test('B-1 rebalanceTarget: respects quality-first heavy slot, pinned flag, unmanaged models, and unknown snapshot (fail-open)', () => {
  const policy = makeBalancedPolicy();
  const snap = makeSnapshot();

  // 1. heavy slot (quality-first) is not rebalanced even when ultra-carbon is low
  const heavyRes = rebalanceTarget({
    snapshot: snap,
    policy,
    requestedTarget: { providerInstanceId: 'antigravity', model: 'gemini-4-carbon' },
    task: 'long',
    now: NOW,
  });
  assert.equal(heavyRes.changed, false);
  assert.equal(heavyRes.reason, 'quality_first_slot');

  // 2. pinned=true is never touched
  const pinnedRes = rebalanceTarget({
    snapshot: snap,
    policy,
    requestedTarget: { providerInstanceId: 'antigravity', model: 'gemini-4-hydrogen' },
    pinned: true,
    now: NOW,
  });
  assert.equal(pinnedRes.changed, false);
  assert.equal(pinnedRes.reason, 'pinned');

  // 3. unmanaged local model is untouched
  const localRes = rebalanceTarget({
    snapshot: snap,
    policy,
    requestedTarget: { providerInstanceId: 'pi_lmstudio', model: 'local-qwen4/local/Qwen4-35B-A3B-Hybrid-MLX' },
    now: NOW,
  });
  assert.equal(localRes.changed, false);
  assert.equal(localRes.reason, 'unmanaged');

  // 4. stale/missing snapshot fails open
  const staleSnap = makeSnapshot({
    antigravity: { checkedAt: new Date(NOW - 30 * 60_000).toISOString() },
    antigravity_2: { checkedAt: new Date(NOW - 30 * 60_000).toISOString() },
    claudeAgent: { checkedAt: new Date(NOW - 30 * 60_000).toISOString() },
  });
  const staleRes = rebalanceTarget({
    snapshot: staleSnap,
    policy,
    requestedTarget: { providerInstanceId: 'antigravity', model: 'gemini-4-hydrogen' },
    now: NOW,
  });
  assert.equal(staleRes.changed, false);
  assert.equal(staleRes.reason, 'snapshot_unknown');
});
