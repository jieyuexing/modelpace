import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSnapshot,
  summarizeDispatchScores,
  decideDispatch,
  rebalanceTarget,
  failoverTarget,
  normalizePolicy,
  validatePolicy,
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

function makeFailoverPolicy() {
  return {
    schemaVersion: 2,
    tiers: ['T0', 'T1', 'T2', 'T3', 'T4'],
    defaultTier: 'T3',
    taskToSlot: {
      general: 'worker',
      research: 'worker',
      review: 'review',
      slice: 'worker',
      long: 'heavy',
    },
    instances: {
      codex: {
        driver: 'codex',
        scoreProvider: 'codex',
        modelTiers: {
          'gpt-6.3-astra': 'T1',
          'gpt-6.2-sol': 'T2',
          '*': 'T4',
        },
        shortWindowMaxUsedPercent: 90,
      },
      claudeAgent: {
        driver: 'claudeAgent',
        scoreProvider: 'claude',
        modelTiers: {
          'claude-fable-5-2': 'T0',
          'claude-opus-5-5': 'T1',
          'claude-sonnet-5-5': 'T2',
        },
      },
      antigravity: {
        driver: 'antigravity',
        scoreProvider: 'antigravity-ultra',
        modelTiers: {
          'gemini-4-carbon': 'T0',
          'gemini-4-neon': 'T1',
          'gemini-4-hydrogen': 'T2',
          '*': 'T3',
        },
        shortWindowMaxUsedPercent: 90,
      },
      opencode: {
        driver: 'opencode',
        scoreProvider: 'opencode',
        modelTiers: { '*': 'T4' },
        allowUnmetered: true,
      },
    },
    slots: {
      lead: {
        balanceMode: 'quality-first',
        maxTier: 'T1',
        candidates: [
          { id: 'claude-opus-lead', instanceId: 'claudeAgent', model: 'claude-opus-5-5', tiers: ['T1', 'T2', 'T3', 'T4'], effort: 'high', priority: 1 },
          { id: 'ultra-neon-lead', instanceId: 'antigravity', model: 'gemini-4-neon', tiers: ['T1', 'T2', 'T3', 'T4'], pool: 'gemini', effort: 'high', priority: 2 },
          { id: 'opencode-lead-t4', instanceId: 'opencode', model: 'google-ai-plan/gemini-4-neon', tiers: ['T4'], effort: 'high', priority: 3 },
          { id: 'ultra-hydrogen-lead-t2', instanceId: 'antigravity', model: 'gemini-4-hydrogen', tiers: ['T2', 'T3', 'T4'], pool: 'gemini', effort: 'high', priority: 4 },
        ],
      },
      worker: {
        balanceMode: 'pace-first',
        candidates: [
          { id: 'opencode-worker', instanceId: 'opencode', model: 'google-ai-plan/gemini-4-hydrogen', tiers: ['T4'], effort: 'high', priority: 1 },
          { id: 'ultra-hydrogen-worker', instanceId: 'antigravity', model: 'gemini-4-hydrogen', tiers: ['T2', 'T3', 'T4'], pool: 'gemini', effort: 'high', priority: 2 },
          { id: 'claude-sonnet-worker', instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', tiers: ['T2', 'T3', 'T4'], effort: 'high', priority: 2 },
          { id: 'codex-sol-worker', instanceId: 'codex', model: 'gpt-6.2-sol', tiers: ['T2', 'T3', 'T4'], effort: 'high', priority: 2 },
          { id: 'claude-low-priority-worker', instanceId: 'claudeAgent', model: 'claude-haiku-5-5', tiers: ['T3', 'T4'], effort: 'high', priority: 3 },
        ],
      },
      heavy: {
        balanceMode: 'quality-first',
        candidates: [
          { id: 'opencode-heavy', instanceId: 'opencode', model: 'google-ai-plan/gemini-4-carbon', tiers: ['T4'], effort: 'high', priority: 1 },
          { id: 'ultra-carbon-heavy', instanceId: 'antigravity', model: 'gemini-4-carbon', tiers: ['T0', 'T1', 'T2', 'T3', 'T4'], pool: 'gemini', effort: 'high', priority: 2 },
          { id: 'claude-opus-heavy', instanceId: 'claudeAgent', model: 'claude-opus-5-5', tiers: ['T1', 'T2', 'T3', 'T4'], effort: 'high', priority: 3 },
        ],
      },
    },
    pacing: {
      paceMarginPercent: 10,
      hardMinRemainingPercent: 5,
    },
  };
}

function makeFailoverSnapshot(overrides = {}) {
  const knownKeys = new Set(['codex', 'claudeAgent', 'antigravity', 'opencode', 'grok']);
  const extraInstances = {};
  for (const [k, v] of Object.entries(overrides)) {
    if (!knownKeys.has(k) && v) {
      extraInstances[k] = {
        enabled: true,
        status: 'ready',
        checkedAt: freshAt,
        windows: [],
        ...v,
      };
    }
  }
  return normalizeSnapshot(
    {
      schemaVersion: 2,
      observedAt: freshAt,
      source: 'json',
      instances: {
        ...extraInstances,
        codex: {
          driver: 'codex',
          enabled: true,
          status: 'ready',
          checkedAt: freshAt,
          windows: [
            { id: 'five_hour', kind: 'session', usedPercent: 15, resetsAt: hoursLater(4), windowDurationMins: 300 },
            { id: 'seven_day', kind: 'weekly', usedPercent: 20, resetsAt: hoursLater(120), windowDurationMins: 10080 },
          ],
          ...overrides.codex,
        },
        claudeAgent: {
          driver: 'claudeAgent',
          enabled: true,
          status: 'ready',
          checkedAt: freshAt,
          windows: [
            { id: 'five_hour', kind: 'session', usedPercent: 10, resetsAt: hoursLater(4), windowDurationMins: 300 },
            { id: 'seven_day', kind: 'weekly', usedPercent: 81, resetsAt: hoursLater(120), windowDurationMins: 10080 },
          ],
          ...overrides.claudeAgent,
        },
        antigravity: {
          driver: 'antigravity',
          enabled: true,
          status: 'ready',
          checkedAt: freshAt,
          windows: [
            { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 5, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
            { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 6, resetsAt: hoursLater(120), windowDurationMins: 10080 },
          ],
          ...overrides.antigravity,
        },
        opencode: {
          driver: 'opencode',
          enabled: true,
          status: 'not_applicable',
          checkedAt: freshAt,
          windows: [],
          ...overrides.opencode,
        },
        ...(overrides.grok
          ? {
              grok: {
                driver: 'grok',
                enabled: true,
                status: 'ready',
                checkedAt: freshAt,
                windows: [
                  { id: 'subscription', kind: 'weekly', usedPercent: 5, resetsAt: hoursLater(120), windowDurationMins: 10080 },
                ],
                ...overrides.grok,
              },
            }
          : {}),
      },
    },
    { now: NOW },
  );
}

test('failoverTarget: usage_limit + 5d weekly reset maps modelTiers to lead, skips conserve claudeAgent, picks healthy antigravity and converts options', () => {
  const policy = makeFailoverPolicy();
  // Even when codex snapshot itself is unknown/missing, substitutes are healthy so usage_limit switches
  const snap = makeFailoverSnapshot({
    codex: { status: 'unavailable', detail: 'rate limit', windows: [] },
  });

  const res = failoverTarget({
    snapshot: snap,
    policy,
    currentTarget: {
      providerInstanceId: 'codex',
      model: 'gpt-6.3-astra',
      options: { reasoningEffort: 'high' },
    },
    tier: 'T3',
    trigger: 'usage_limit',
    resetAt: hoursLater(120),
    now: NOW,
  });

  assert.equal(res.changed, true);
  assert.equal(res.slot, 'lead');
  assert.equal(res.trigger, 'usage_limit');
  assert.equal(res.resetWaitMinutes, 7200);
  assert.equal(res.selectedCandidateId, 'ultra-neon-lead');
  assert.equal(res.target.providerInstanceId, 'antigravity');
  assert.equal(res.target.model, 'gemini-4-neon');
  assert.deepEqual(res.target.options, { thought_level: 'high' });
});

test('failoverTarget: usage_limit with short, missing, invalid, or expired resetAt returns short_reset_wait', () => {
  const policy = makeFailoverPolicy();
  const snap = makeFailoverSnapshot();
  const baseArgs = {
    snapshot: snap,
    policy,
    currentTarget: { providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: 'high' } },
    tier: 'T3',
    trigger: 'usage_limit',
    now: NOW,
  };

  // 25 minutes later (< 60m)
  const shortRes = failoverTarget({ ...baseArgs, resetAt: NOW + 25 * 60_000 });
  assert.equal(shortRes.changed, false);
  assert.equal(shortRes.reason, 'short_reset_wait');
  assert.equal(shortRes.resetWaitMinutes, 25);

  // Missing resetAt
  const missingRes = failoverTarget({ ...baseArgs, resetAt: null });
  assert.equal(missingRes.changed, false);
  assert.equal(missingRes.reason, 'reset_unknown');

  // Invalid resetAt
  const invalidRes = failoverTarget({ ...baseArgs, resetAt: 'not-a-timestamp' });
  assert.equal(invalidRes.changed, false);
  assert.equal(invalidRes.reason, 'reset_unknown');

  // Expired resetAt (<= now)
  const expiredRes = failoverTarget({ ...baseArgs, resetAt: NOW - 5 * 60_000 });
  assert.equal(expiredRes.changed, false);
  assert.equal(expiredRes.reason, 'short_reset_wait');
});

test('failoverTarget: turn_boundary keeps conserve/available/expiring sessions via current_not_blocked', () => {
  const policy = makeFailoverPolicy();
  // claudeAgent is at 81% used with 120h left -> remaining 19% vs remainingTime 71.4% -> conserve (not blocked)
  const snap = makeFailoverSnapshot();

  const conserveRes = failoverTarget({
    snapshot: snap,
    policy,
    currentTarget: { providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5', options: { effort: 'high' } },
    tier: 'T3',
    trigger: 'turn_boundary',
    now: NOW,
  });
  assert.equal(conserveRes.changed, false);
  assert.equal(conserveRes.slot, 'lead');
  assert.equal(conserveRes.reason, 'current_not_blocked');

  // Expiring/available antigravity (50% left, 10h to reset -> expiringBonus=1, available)
  const expiringSnap = makeFailoverSnapshot({
    antigravity: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 5, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 50, resetsAt: hoursLater(10), windowDurationMins: 10080 },
      ],
    },
  });
  const expiringRes = failoverTarget({
    snapshot: expiringSnap,
    policy,
    currentTarget: { providerInstanceId: 'antigravity', model: 'gemini-4-neon', options: { thought_level: 'high' } },
    tier: 'T3',
    trigger: 'turn_boundary',
    now: NOW,
  });
  assert.equal(expiringRes.changed, false);
  assert.equal(expiringRes.reason, 'current_not_blocked');
});

test('failoverTarget: turn_boundary switches when red (1% remaining) with 5d reset, and stays when 5h resets in 20m', () => {
  const policy = makeFailoverPolicy();

  // Case 1: codex weekly at 99% used (1% remaining < 5% hard floor), resets in 5 days
  const weeklyRedSnap = makeFailoverSnapshot({
    codex: {
      windows: [
        { id: 'five_hour', kind: 'session', usedPercent: 20, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'seven_day', kind: 'weekly', usedPercent: 99, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
  });
  const switchRes = failoverTarget({
    snapshot: weeklyRedSnap,
    policy,
    currentTarget: { providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: 'high' } },
    tier: 'T3',
    trigger: 'turn_boundary',
    now: NOW,
  });
  assert.equal(switchRes.changed, true);
  assert.equal(switchRes.slot, 'lead');
  assert.equal(switchRes.selectedCandidateId, 'ultra-neon-lead');
  assert.equal(switchRes.target.providerInstanceId, 'antigravity');
  assert.deepEqual(switchRes.target.options, { thought_level: 'high' });

  // Case 2: codex 5h session at 95% used (> 90% cap), resets in 20 minutes -> short_reset_wait
  const shortRedSnap = makeFailoverSnapshot({
    codex: {
      windows: [
        { id: 'five_hour', kind: 'session', usedPercent: 95, resetsAt: new Date(NOW + 20 * 60_000).toISOString(), windowDurationMins: 300 },
        { id: 'seven_day', kind: 'weekly', usedPercent: 20, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
  });
  const waitRes = failoverTarget({
    snapshot: shortRedSnap,
    policy,
    currentTarget: { providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: 'high' } },
    tier: 'T3',
    trigger: 'turn_boundary',
    now: NOW,
  });
  assert.equal(waitRes.changed, false);
  assert.equal(waitRes.reason, 'short_reset_wait');
  assert.equal(waitRes.resetWaitMinutes, 20);
});

test('failoverTarget: safety tier T3 never picks T4 (opencode) and lead maxTier T1 never downgrades to T2', () => {
  const policy = makeFailoverPolicy();
  // In worker slot, opencode has priority 1 (available, allowUnmetered), while antigravity is exhausted
  // and claudeAgent is conserve; with tier='T3', opencode (T4) must NEVER be chosen.
  const snap = makeFailoverSnapshot({
    antigravity: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 100, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
  });

  const workerRes = failoverTarget({
    snapshot: snap,
    policy,
    currentTarget: { providerInstanceId: 'antigravity', model: 'gemini-4-hydrogen', options: { thought_level: 'high' } },
    tier: 'T3',
    trigger: 'turn_boundary',
    now: NOW,
  });
  assert.equal(workerRes.changed, true);
  assert.equal(workerRes.slot, 'worker');
  assert.notEqual(workerRes.target.providerInstanceId, 'opencode');
  assert.equal(workerRes.target.providerInstanceId, 'codex');
  assert.equal(workerRes.target.model, 'gpt-6.2-sol');
  assert.deepEqual(workerRes.target.options, { reasoningEffort: 'high' });

  // In lead slot (maxTier T1), even if tier='T4' and claudeAgent + neon are exhausted,
  // it must NOT pick opencode-lead-t4 (T4) or ultra-hydrogen-lead-t2 (T2).
  const leadOnlyLowerSnap = makeFailoverSnapshot({
    claudeAgent: {
      windows: [
        { id: 'five_hour', kind: 'session', usedPercent: 10, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'seven_day', kind: 'weekly', usedPercent: 100, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
    antigravity: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 100, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
  });
  const leadBlockedRes = failoverTarget({
    snapshot: leadOnlyLowerSnap,
    policy,
    currentTarget: { providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: 'high' } },
    tier: 'T4',
    trigger: 'usage_limit',
    resetAt: hoursLater(120),
    now: NOW,
  });
  assert.equal(leadBlockedRes.changed, false);
  assert.equal(leadBlockedRes.reason, 'no_eligible_peer');
});

test('failoverTarget: fail-open guards for pinned, missing currentTarget, unmanaged, no substitute, stale/no-window snapshot', () => {
  const policy = makeFailoverPolicy();
  const snap = makeFailoverSnapshot();

  // 1. pinned
  const pinnedRes = failoverTarget({
    snapshot: snap,
    policy,
    currentTarget: { providerInstanceId: 'codex', model: 'gpt-6.3-astra' },
    trigger: 'usage_limit',
    resetAt: hoursLater(120),
    pinned: true,
    now: NOW,
  });
  assert.equal(pinnedRes.changed, false);
  assert.equal(pinnedRes.reason, 'pinned');

  // 2. missing currentTarget.providerInstanceId
  const missingTargetRes = failoverTarget({
    snapshot: snap,
    policy,
    currentTarget: { model: 'gpt-6.3-astra' },
    trigger: 'usage_limit',
    resetAt: hoursLater(120),
    now: NOW,
  });
  assert.equal(missingTargetRes.changed, false);
  assert.equal(missingTargetRes.reason, 'missing_current_target');

  // 3. unmanaged instance/model
  const unmanagedRes = failoverTarget({
    snapshot: snap,
    policy,
    currentTarget: { providerInstanceId: 'local_lm', model: 'qwen-32b' },
    trigger: 'usage_limit',
    resetAt: hoursLater(120),
    now: NOW,
  });
  assert.equal(unmanagedRes.changed, false);
  assert.equal(unmanagedRes.reason, 'unmanaged');

  // 4. stale snapshot on turn_boundary -> snapshot_unknown
  const staleSnap = makeFailoverSnapshot({
    codex: { checkedAt: new Date(NOW - 30 * 60_000).toISOString() },
  });
  const staleRes = failoverTarget({
    snapshot: staleSnap,
    policy,
    currentTarget: { providerInstanceId: 'codex', model: 'gpt-6.3-astra' },
    trigger: 'turn_boundary',
    now: NOW,
  });
  assert.equal(staleRes.changed, false);
  assert.equal(staleRes.reason, 'snapshot_unknown');

  // 5. ready snapshot with empty windows on turn_boundary -> snapshot_unknown
  const noWindowSnap = makeFailoverSnapshot({
    codex: { windows: [] },
  });
  const noWindowRes = failoverTarget({
    snapshot: noWindowSnap,
    policy,
    currentTarget: { providerInstanceId: 'codex', model: 'gpt-6.3-astra' },
    trigger: 'turn_boundary',
    now: NOW,
  });
  assert.equal(noWindowRes.changed, false);
  assert.equal(noWindowRes.reason, 'snapshot_unknown');

  // 6. usage_limit when all substitutes are exhausted -> no_eligible_peer
  const allExhaustedSnap = makeFailoverSnapshot({
    claudeAgent: {
      windows: [
        { id: 'five_hour', kind: 'session', usedPercent: 10, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'seven_day', kind: 'weekly', usedPercent: 100, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
    antigravity: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 100, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
  });
  const noSubRes = failoverTarget({
    snapshot: allExhaustedSnap,
    policy,
    currentTarget: { providerInstanceId: 'codex', model: 'gpt-6.3-astra' },
    tier: 'T3',
    trigger: 'usage_limit',
    resetAt: hoursLater(120),
    now: NOW,
  });
  assert.equal(noSubRes.changed, false);
  assert.equal(noSubRes.reason, 'no_eligible_peer');
});

test('failoverTarget: falls back to top-ranked conserve substitute when all substitutes are in conserve, and allows cross-priority in quality-first heavy slot', () => {
  const policy = makeFailoverPolicy();
  // Both claudeAgent (priority 1, 19% remaining) and antigravity (priority 2, 25% remaining) are in conserve (120h left -> timeRem ~71.4%)
  const allConserveSnap = makeFailoverSnapshot({
    claudeAgent: {
      windows: [
        { id: 'five_hour', kind: 'session', usedPercent: 10, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'seven_day', kind: 'weekly', usedPercent: 81, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
    antigravity: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 75, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
  });

  const res = failoverTarget({
    snapshot: allConserveSnap,
    policy,
    currentTarget: { providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: 'high' } },
    tier: 'T3',
    trigger: 'usage_limit',
    resetAt: hoursLater(120),
    now: NOW,
  });
  assert.equal(res.changed, true);
  assert.equal(res.selectedCandidateId, 'claude-opus-lead');
  assert.equal(res.target.providerInstanceId, 'claudeAgent');
  assert.deepEqual(res.target.options, { effort: 'high' });

  // quality-first heavy slot allows switching from priority 2 (antigravity carbon) to priority 3 (claudeAgent opus)
  const heavySnap = makeFailoverSnapshot({
    antigravity: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 95, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
  });
  const heavyRes = failoverTarget({
    snapshot: heavySnap,
    policy,
    currentTarget: { providerInstanceId: 'antigravity', model: 'gemini-4-carbon', options: { thought_level: 'high' } },
    tier: 'T3',
    trigger: 'turn_boundary',
    now: NOW,
  });
  assert.equal(heavyRes.changed, true);
  assert.equal(heavyRes.slot, 'heavy');
  assert.equal(heavyRes.selectedCandidateId, 'claude-opus-heavy');
  assert.equal(heavyRes.target.providerInstanceId, 'claudeAgent');
  assert.deepEqual(heavyRes.target.options, { effort: 'high' });

  // pace-first worker slot does NOT downgrade priority 2 -> priority 3 weak item
  const workerBlockedSnap = makeFailoverSnapshot({
    antigravity: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 95, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 20, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
    claudeAgent: {
      windows: [
        { id: 'five_hour', kind: 'session', usedPercent: 10, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'seven_day', kind: 'weekly', usedPercent: 100, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
    codex: {
      windows: [
        { id: 'five_hour', kind: 'session', usedPercent: 10, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'seven_day', kind: 'weekly', usedPercent: 100, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
    grok: {},
  });
  const pacePolicy = makeFailoverPolicy();
  pacePolicy.instances.grok = { driver: 'grok', modelTiers: { '*': 'T3' } };
  pacePolicy.slots.worker.candidates.push({
    id: 'grok-low-priority',
    instanceId: 'grok',
    model: 'grok-4.6',
    tiers: ['T3', 'T4'],
    effort: 'high',
    priority: 3,
  });
  const paceNoDowngrade = failoverTarget({
    snapshot: workerBlockedSnap,
    policy: pacePolicy,
    currentTarget: { providerInstanceId: 'antigravity', model: 'gemini-4-hydrogen' },
    tier: 'T3',
    trigger: 'turn_boundary',
    now: NOW,
  });
  assert.equal(paceNoDowngrade.changed, false);
  assert.equal(paceNoDowngrade.reason, 'no_eligible_peer');
});

test('failoverTarget & validatePolicy: fail-closed tier enforcement, exact minResetWaitMinutes boundary, same-driver options, and blocker without resetsAt', () => {
  const basePolicy = makeFailoverPolicy();

  // 1. validatePolicy rejects unknown tier in instances.<id>.modelTiers and slots.<name>.maxTier
  const badModelTiers = structuredClone(basePolicy);
  badModelTiers.instances.codex.modelTiers['gpt-6.3-astra'] = 'gold';
  assert.throws(() => validatePolicy(badModelTiers), /modelTiers/);

  const badMaxTier = structuredClone(basePolicy);
  badMaxTier.slots.lead.maxTier = 'T99';
  assert.throws(() => validatePolicy(badMaxTier), /maxTier/);

  // 2. Strict tier (T0) must NOT pick a candidate lacking both modelTiers and tiers (fail-closed)
  const untieredPolicy = structuredClone(basePolicy);
  untieredPolicy.instances.untiered = { driver: 'opencode', allowUnmetered: true };
  untieredPolicy.slots.lead.candidates.push({
    id: 'untiered-lead',
    instanceId: 'untiered',
    model: 'mystery-model',
    effort: 'high',
    priority: 1,
  });
  const untieredSnap = makeFailoverSnapshot({
    untiered: { status: 'not_applicable', windows: [] },
    claudeAgent: {
      windows: [
        { id: 'five_hour', kind: 'session', usedPercent: 10, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'seven_day', kind: 'weekly', usedPercent: 100, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
    antigravity: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 100, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
  });
  const strictTierRes = failoverTarget({
    snapshot: untieredSnap,
    policy: untieredPolicy,
    currentTarget: { providerInstanceId: 'codex', model: 'gpt-6.3-astra' },
    tier: 'T0',
    trigger: 'usage_limit',
    resetAt: hoursLater(120),
    now: NOW,
  });
  assert.equal(strictTierRes.changed, false);
  assert.equal(strictTierRes.reason, 'no_eligible_peer');

  // 3. Exact minResetWaitMinutes boundary (59.9m blocked, 60.0m allowed)
  const snap = makeFailoverSnapshot();
  const justUnder = failoverTarget({
    snapshot: snap,
    policy: basePolicy,
    currentTarget: { providerInstanceId: 'codex', model: 'gpt-6.3-astra' },
    tier: 'T3',
    trigger: 'usage_limit',
    resetAt: new Date(NOW + 59.9 * 60_000).toISOString(),
    minResetWaitMinutes: 60,
    now: NOW,
  });
  assert.equal(justUnder.changed, false);
  assert.equal(justUnder.reason, 'short_reset_wait');

  const exact60 = failoverTarget({
    snapshot: snap,
    policy: basePolicy,
    currentTarget: { providerInstanceId: 'codex', model: 'gpt-6.3-astra' },
    tier: 'T3',
    trigger: 'usage_limit',
    resetAt: new Date(NOW + 60 * 60_000).toISOString(),
    minResetWaitMinutes: 60,
    now: NOW,
  });
  assert.equal(exact60.changed, true);
  assert.equal(exact60.target.providerInstanceId, 'antigravity');

  // 4. Same-driver failover preserves compatible custom options
  const sameDriverPolicy = structuredClone(basePolicy);
  sameDriverPolicy.instances.antigravity_2 = {
    driver: 'antigravity',
    modelTiers: { 'gemini-4-neon': 'T1', '*': 'T3' },
  };
  sameDriverPolicy.slots.lead.candidates.push({
    id: 'pro-neon-lead',
    instanceId: 'antigravity_2',
    model: 'gemini-4-neon',
    tiers: ['T1', 'T2', 'T3', 'T4'],
    pool: 'gemini',
    effort: 'high',
    priority: 3,
  });
  const sameDriverSnap = makeFailoverSnapshot({
    antigravity_2: {
      driver: 'antigravity',
      status: 'ready',
      checkedAt: freshAt,
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 5, resetsAt: hoursLater(4), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
  });
  const sameDriverRes = failoverTarget({
    snapshot: sameDriverSnap,
    policy: sameDriverPolicy,
    currentTarget: {
      providerInstanceId: 'antigravity',
      model: 'gemini-4-neon',
      options: { thought_level: 'xhigh' },
    },
    tier: 'T3',
    trigger: 'usage_limit',
    resetAt: hoursLater(120),
    now: NOW,
  });
  assert.equal(sameDriverRes.changed, true);
  assert.equal(sameDriverRes.target.providerInstanceId, 'antigravity_2');
  assert.deepEqual(sameDriverRes.target.options, { thought_level: 'xhigh' });

  // 5. turn_boundary blocker without resetsAt returns reset_unknown
  const noResetSnap = makeFailoverSnapshot({
    codex: {
      windows: [
        { id: 'primary', kind: 'weekly', usedPercent: 99, resetsAt: null, windowDurationMins: 10080 },
      ],
    },
  });
  const noResetRes = failoverTarget({
    snapshot: noResetSnap,
    policy: basePolicy,
    currentTarget: { providerInstanceId: 'codex', model: 'gpt-6.3-astra' },
    tier: 'T3',
    trigger: 'turn_boundary',
    now: NOW,
  });
  assert.equal(noResetRes.changed, false);
  assert.equal(noResetRes.reason, 'reset_unknown');
});

test('failoverTarget: provider_failure switches without resetAt or failing instance snapshot, leaving old triggers unchanged', () => {
  const policy = makeFailoverPolicy();
  const codexTarget = { providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: 'high' } };
  const healthySnap = makeFailoverSnapshot();
  const missingSnap = makeFailoverSnapshot();
  delete missingSnap.instances.codex;
  const base = { policy, currentTarget: codexTarget, tier: 'T3', trigger: 'provider_failure', now: NOW };

  // 失败实例缺失快照且无有效未来 resetAt，以及失败实例快照仍健康时，均应切换
  for (const [snapshot, resetAt] of [
    [missingSnap, null],
    [missingSnap, 'not-a-timestamp'],
    [missingSnap, NOW - 5 * 60_000],
    [missingSnap, NOW + 10 * 60_000],
    [healthySnap, null],
  ]) {
    const res = failoverTarget({ ...base, snapshot, resetAt });
    assert.equal(res.changed, true);
    assert.equal(res.slot, 'lead');
    assert.equal(res.trigger, 'provider_failure');
    assert.equal(res.resetWaitMinutes, null);
    assert.equal(res.selectedCandidateId, 'ultra-neon-lead');
    assert.equal(res.target.providerInstanceId, 'antigravity');
    assert.equal(res.target.model, 'gemini-4-neon');
    assert.deepEqual(res.target.options, { thought_level: 'high' });
    assert.match(res.reason, /^failover\(provider_failure\):/);
  }

  // 旧触发方式行为不变
  assert.equal(failoverTarget({ ...base, snapshot: healthySnap, trigger: 'usage_limit', resetAt: null }).reason, 'reset_unknown');
  assert.equal(failoverTarget({ ...base, snapshot: healthySnap, trigger: 'turn_boundary' }).reason, 'current_not_blocked');
});

test('failoverTarget: provider_failure excludes current and excludedInstanceIds without jumping back', () => {
  const base = {
    snapshot: makeFailoverSnapshot(),
    policy: makeFailoverPolicy(),
    tier: 'T3',
    trigger: 'provider_failure',
    now: NOW,
  };
  const codexTarget = { providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: 'high' } };

  // 依次失败：codex -> antigravity -> claudeAgent（conserve）-> no_eligible_peer（不回跳、不降档）
  const hop1 = failoverTarget({ ...base, currentTarget: codexTarget, excludedInstanceIds: Object.freeze([' codex ', '', null]) });
  assert.equal(hop1.changed, true);
  assert.equal(hop1.selectedCandidateId, 'ultra-neon-lead');
  assert.equal(hop1.target.providerInstanceId, 'antigravity');

  const hop2 = failoverTarget({ ...base, currentTarget: hop1.target, excludedInstanceIds: Object.freeze(['codex', 'antigravity']) });
  assert.equal(hop2.changed, true);
  assert.equal(hop2.selectedCandidateId, 'claude-opus-lead');
  assert.equal(hop2.target.providerInstanceId, 'claudeAgent');
  assert.deepEqual(hop2.target.options, { effort: 'high' });

  const hop3 = failoverTarget({ ...base, currentTarget: hop2.target, excludedInstanceIds: Object.freeze(['codex', 'antigravity', 'claudeAgent']) });
  assert.equal(hop3.changed, false);
  assert.equal(hop3.reason, 'no_eligible_peer');
  assert.equal(hop3.trigger, 'provider_failure');
  assert.equal(hop3.slot, 'lead');

  // 直接排除首选健康替补 antigravity 时，改选 claudeAgent
  const skipTop = failoverTarget({ ...base, currentTarget: codexTarget, excludedInstanceIds: ['antigravity'] });
  assert.equal(skipTop.changed, true);
  assert.equal(skipTop.target.providerInstanceId, 'claudeAgent');
});

test('failoverTarget: provider_failure preserves slot, health, data tier, quality gate, and pinned guard', () => {
  const policy = makeFailoverPolicy();
  const codexTarget = { providerInstanceId: 'codex', model: 'gpt-6.3-astra' };
  const claudeExhausted = {
    windows: [
      { id: 'five_hour', kind: 'session', usedPercent: 10, resetsAt: hoursLater(4), windowDurationMins: 300 },
      { id: 'seven_day', kind: 'weekly', usedPercent: 100, resetsAt: hoursLater(120), windowDurationMins: 10080 },
    ],
  };
  const base = { policy, tier: 'T3', trigger: 'provider_failure', now: NOW };

  // 资料档位 T3 不选 T4（opencode）
  const workerBlockedT4 = failoverTarget({
    ...base,
    snapshot: makeFailoverSnapshot({ claudeAgent: claudeExhausted }),
    currentTarget: { providerInstanceId: 'antigravity', model: 'gemini-4-hydrogen' },
    excludedInstanceIds: ['codex'],
  });
  assert.equal(workerBlockedT4.changed, false);
  assert.equal(workerBlockedT4.slot, 'worker');
  assert.equal(workerBlockedT4.reason, 'no_eligible_peer');

  // 替补快照过期时返回 snapshot_unknown
  const unknownSubRes = failoverTarget({
    ...base,
    snapshot: makeFailoverSnapshot({
      antigravity: { checkedAt: new Date(NOW - 30 * 60_000).toISOString() },
      claudeAgent: claudeExhausted,
    }),
    currentTarget: codexTarget,
  });
  assert.equal(unknownSubRes.changed, false);
  assert.equal(unknownSubRes.reason, 'snapshot_unknown');

  // 默认 demote 模式下跳过质量低于门槛的替补
  const scoresSummary = summarizeDispatchScores(
    makeScoreRecords('antigravity-ultra', 'gemini-4-neon', 'high', 'default', 5, { passCount: 2, task: 'slice' }),
    { minSamples: 5, minPassRate: 0.85 },
  );
  const qualityFiltered = failoverTarget({
    ...base,
    snapshot: makeFailoverSnapshot(),
    scoresSummary,
    currentTarget: codexTarget,
    task: 'slice',
  });
  assert.equal(qualityFiltered.changed, true);
  assert.equal(qualityFiltered.selectedCandidateId, 'claude-opus-lead');
  assert.equal(qualityFiltered.target.providerInstanceId, 'claudeAgent');

  // pinned 仍直接放行不切换
  const pinnedRes = failoverTarget({ ...base, snapshot: makeFailoverSnapshot(), currentTarget: codexTarget, pinned: true });
  assert.equal(pinnedRes.changed, false);
  assert.equal(pinnedRes.reason, 'pinned');
});

test('B-1 rebalanceTarget: never crosses modelTiers (T2 stays in T2, never jumps to T1 or T4) and legacy policies stay within same priority', () => {
  const policy = makeFailoverPolicy();
  policy.instances.antigravity_2 = {
    driver: 'antigravity',
    scoreProvider: 'antigravity-pro',
    modelTiers: {
      'gemini-4-neon': 'T1',
      'gemini-4-hydrogen': 'T2',
      '*': 'T3',
    },
    shortWindowMaxUsedPercent: 70,
  };
  policy.slots.review = {
    balanceMode: 'pace-first',
    candidates: [
      { id: 'opencode-neon-review', instanceId: 'opencode', model: 'google-ai-plan/gemini-4-neon', tiers: ['T4'], effort: 'high', priority: 1 },
      { id: 'pro-neon-review', instanceId: 'antigravity_2', model: 'gemini-4-neon', tiers: ['T1', 'T2', 'T3', 'T4'], pool: 'gemini', effort: 'high', maxShortUsedPercent: 70, priority: 2 },
      { id: 'claude-opus-review', instanceId: 'claudeAgent', model: 'claude-opus-5-5', tiers: ['T1', 'T2', 'T3', 'T4'], effort: 'high', priority: 2 },
      { id: 'claude-sonnet-review', instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', tiers: ['T2', 'T3', 'T4'], effort: 'high', priority: 3 },
      { id: 'pro-hydrogen-review', instanceId: 'antigravity_2', model: 'gemini-4-hydrogen', tiers: ['T2', 'T3', 'T4'], pool: 'gemini', effort: 'high', maxShortUsedPercent: 70, priority: 3 },
    ],
  };

  // claudeAgent is in soft-conserve (81% used with 120h left); antigravity_2 is healthy.
  const healthyProSnap = makeFailoverSnapshot({
    antigravity_2: {
      driver: 'antigravity',
      status: 'ready',
      checkedAt: freshAt,
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 20, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
  });

  // 1. Explicit T2 Sonnet in review switches to same-tier T2 Hydrogen, NOT higher-priority T1 Neon
  const sameTierRes = rebalanceTarget({
    snapshot: healthyProSnap,
    policy,
    requestedTarget: { providerInstanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: { effort: 'high' } },
    role: 'review',
    now: NOW,
  });
  assert.equal(sameTierRes.changed, true);
  assert.equal(sameTierRes.selectedCandidateId, 'pro-hydrogen-review');
  assert.equal(sameTierRes.target.model, 'gemini-4-hydrogen');

  // 2. Even if T2 Sonnet shared priority 2 with T1 Neon (misconfigured mixed pool) and had no T2 peer,
  //    it must still stay on Sonnet rather than jumping to T1 Neon
  const mixedPolicy = structuredClone(policy);
  mixedPolicy.slots.review.candidates = mixedPolicy.slots.review.candidates.filter(
    (c) => c.id !== 'pro-hydrogen-review',
  );
  mixedPolicy.slots.review.candidates.find((c) => c.id === 'claude-sonnet-review').priority = 2;
  const noCrossTierRes = rebalanceTarget({
    snapshot: healthyProSnap,
    policy: mixedPolicy,
    requestedTarget: { providerInstanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: { effort: 'high' } },
    role: 'review',
    now: NOW,
  });
  assert.equal(noCrossTierRes.changed, false);
  assert.equal(noCrossTierRes.reason, 'already_optimal');

  // 3. Explicit T1 Opus in review switches to same-tier T1 Neon (allowed)
  const t1Res = rebalanceTarget({
    snapshot: healthyProSnap,
    policy,
    requestedTarget: { providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5', options: { effort: 'high' } },
    role: 'review',
    now: NOW,
  });
  assert.equal(t1Res.changed, true);
  assert.equal(t1Res.selectedCandidateId, 'pro-neon-review');
  assert.equal(t1Res.target.model, 'gemini-4-neon');

  // 4. Explicit official T2 in worker with tier='T4' must NOT jump to priority-1 T4 opencode
  const t2NoT4Res = rebalanceTarget({
    snapshot: makeFailoverSnapshot({
      antigravity: {
        windows: [
          { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
          { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 100, resetsAt: hoursLater(120), windowDurationMins: 10080 },
        ],
      },
      codex: {
        windows: [
          { id: 'five_hour', kind: 'session', usedPercent: 10, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
          { id: 'seven_day', kind: 'weekly', usedPercent: 100, resetsAt: hoursLater(120), windowDurationMins: 10080 },
        ],
      },
    }),
    policy,
    requestedTarget: { providerInstanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: { effort: 'high' } },
    role: 'implementation',
    tier: 'T4',
    now: NOW,
  });
  assert.equal(t2NoT4Res.changed, false);
  assert.equal(t2NoT4Res.reason, 'already_optimal');

  // 5. Omitted providerInstanceId with model='claude-sonnet-5-5' when Sonnet is exhausted:
  //    falls back to T2 Hydrogen; when no T2 peer exists, returns no_eligible_peer (never jumps to T1 Neon)
  const sonnetExhaustedSnap = makeFailoverSnapshot({
    claudeAgent: {
      windows: [
        { id: 'five_hour', kind: 'session', usedPercent: 10, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
        { id: 'seven_day', kind: 'weekly', usedPercent: 100, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
    antigravity_2: {
      driver: 'antigravity',
      status: 'ready',
      checkedAt: freshAt,
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 20, resetsAt: hoursLater(120), windowDurationMins: 10080 },
      ],
    },
  });
  const modelOnlySameTier = rebalanceTarget({
    snapshot: sonnetExhaustedSnap,
    policy,
    requestedTarget: { model: 'claude-sonnet-5-5' },
    role: 'review',
    now: NOW,
  });
  assert.equal(modelOnlySameTier.changed, true);
  assert.equal(modelOnlySameTier.selectedCandidateId, 'pro-hydrogen-review');

  const modelOnlyNoT2Peer = rebalanceTarget({
    snapshot: sonnetExhaustedSnap,
    policy: mixedPolicy,
    requestedTarget: { model: 'claude-sonnet-5-5' },
    role: 'review',
    now: NOW,
  });
  assert.equal(modelOnlyNoT2Peer.changed, false);
  assert.equal(modelOnlyNoT2Peer.reason, 'no_eligible_peer');

  // 6. Legacy policy without modelTiers: priority-2 candidate must NOT jump upward to priority-1
  const legacyPolicy = makeBalancedPolicy();
  const legacySnap = makeSnapshot({
    antigravity_2: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 80, resetsAt: hoursLater(96), windowDurationMins: 10080 },
      ],
    },
    antigravity: {
      windows: [
        { id: 'gemini-5h', kind: 'session', pool: 'gemini', usedPercent: 10, resetsAt: hoursLater(4.5), windowDurationMins: 300 },
        { id: 'gemini-weekly', kind: 'weekly', pool: 'gemini', usedPercent: 15, resetsAt: hoursLater(96), windowDurationMins: 10080 },
      ],
    },
  });
  const legacyNoUpgrade = rebalanceTarget({
    snapshot: legacySnap,
    policy: legacyPolicy,
    requestedTarget: { providerInstanceId: 'antigravity_2', model: 'gemini-4-hydrogen' },
    role: 'review',
    now: NOW,
  });
  assert.equal(legacyNoUpgrade.changed, false);
  assert.equal(legacyNoUpgrade.reason, 'already_optimal');
});
