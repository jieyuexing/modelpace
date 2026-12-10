import { decideDispatch } from './decide.mjs';
import { normalizePolicy } from './policy.mjs';
import { TASKS } from './scores.mjs';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function inferTaskFromRole(role) {
  if (role === 'review') return 'review';
  if (role === 'research') return 'research';
  return 'slice';
}

function defaultOptionsForDriver(driver, effort) {
  if (!effort || effort === 'default') return undefined;
  if (driver === 'antigravity' || driver === 'gemini') {
    return { thought_level: effort };
  }
  if (driver === 'claudeAgent' || driver === 'claude') {
    return { effort };
  }
  if (driver === 'codex') {
    return { reasoningEffort: effort };
  }
  if (driver === 'opencode') {
    return { variant: effort };
  }
  return undefined;
}

function buildTargetForCandidate(candidate, requestedTarget, originalDriver) {
  let options;
  if (candidate.options && isObject(candidate.options)) {
    options = { ...candidate.options };
  } else if (
    requestedTarget?.options !== undefined &&
    originalDriver != null &&
    candidate.driver === originalDriver
  ) {
    options = requestedTarget.options;
  } else {
    options = defaultOptionsForDriver(candidate.driver, candidate.effort);
  }
  return {
    providerInstanceId: candidate.instanceId,
    model: candidate.model,
    ...(options !== undefined ? { options } : {}),
  };
}

function isCandidateEnabled(policy, candidate) {
  if (candidate.enabled === false) return false;
  const inst = policy.instances[candidate.instanceId];
  if (inst && inst.enabled === false) return false;
  return true;
}

function findMatchingSlot(policy, { explicitSlot, task, requestedInstanceId, requestedModel }) {
  if (explicitSlot && policy.slots[explicitSlot]) {
    return explicitSlot;
  }
  const preferredSlot = policy.taskToSlot[task];
  const slotNames = [
    ...(preferredSlot && policy.slots[preferredSlot] ? [preferredSlot] : []),
    ...Object.keys(policy.slots).filter((name) => name !== preferredSlot),
  ];

  if (requestedInstanceId && requestedModel) {
    for (const name of slotNames) {
      const hit = policy.slots[name].candidates.some(
        (c) =>
          isCandidateEnabled(policy, c) &&
          c.instanceId === requestedInstanceId &&
          c.model === requestedModel,
      );
      if (hit) return name;
    }
    return null;
  }

  if (requestedModel) {
    for (const name of slotNames) {
      const hit = policy.slots[name].candidates.some(
        (c) => isCandidateEnabled(policy, c) && c.model === requestedModel,
      );
      if (hit) return name;
    }
    return null;
  }

  if (requestedInstanceId) {
    for (const name of slotNames) {
      const hit = policy.slots[name].candidates.some(
        (c) => isCandidateEnabled(policy, c) && c.instanceId === requestedInstanceId,
      );
      if (hit) return name;
    }
    return null;
  }

  return preferredSlot && policy.slots[preferredSlot] ? preferredSlot : null;
}

/**
 * B-1 均衡选号器：
 * 1) 省略 providerInstanceId 时，在匹配槽位（或同模型多实例池）里按实时额度与并发数自动挑最宽裕候选；
 * 2) 显式指定 providerInstanceId 时，若该槽位启用了 pace-first 且原目标已触红（low/exhausted）
 *    或处于偏紧/已有并发且同能力平权池内有明显更宽裕候选，则自动切号并保留兼容 options；
 * 3) 快照缺失/过期、未登记目标、quality-first 槽位或 pinned=true 时一律 fail-open 原样放行。
 */
export function rebalanceTarget({
  snapshot,
  policy: rawPolicy,
  scoresSummary = null,
  speedMetrics = null,
  requestedTarget = null,
  role = null,
  task: rawTask = null,
  slot: explicitSlot = null,
  tier: rawTier = null,
  activeCounts = null,
  now = Date.now(),
  rebalanceMinDelta = null,
  pinned = false,
} = {}) {
  const policy = normalizePolicy(rawPolicy);
  const task = rawTask && TASKS.includes(rawTask) ? rawTask : inferTaskFromRole(role);
  const tier = rawTier ?? policy.defaultTier ?? null;
  const reqTarget = isObject(requestedTarget) ? requestedTarget : {};
  const requestedInstanceId =
    typeof reqTarget.providerInstanceId === 'string' && reqTarget.providerInstanceId.trim()
      ? reqTarget.providerInstanceId.trim()
      : null;
  const requestedModel =
    typeof reqTarget.model === 'string' && reqTarget.model.trim()
      ? reqTarget.model.trim()
      : null;

  const unchanged = (reason, extra = {}) => ({
    changed: false,
    target: requestedTarget ?? null,
    originalTarget: requestedTarget ?? null,
    slot: extra.slot ?? null,
    task,
    reason,
    selectedCandidateId: extra.selectedCandidateId ?? null,
    originalCandidateId: extra.originalCandidateId ?? null,
    decision: extra.decision ?? null,
  });

  if (pinned) {
    return unchanged('pinned');
  }

  const slot = findMatchingSlot(policy, {
    explicitSlot,
    task,
    requestedInstanceId,
    requestedModel,
  });
  if (!slot) {
    return unchanged('unmanaged');
  }

  const slotDef = policy.slots[slot];
  const decision = decideDispatch({
    snapshot,
    policy,
    scoresSummary,
    speedMetrics,
    request: {
      slot,
      task,
      tier,
      activeCounts,
    },
    now,
  });

  const byId = new Map(decision.candidates.map((c) => [c.candidateId, c]));
  const rankedEligible = decision.rankedEligibleIds
    .map((id) => byId.get(id))
    .filter(Boolean);

  // Case 1: providerInstanceId omitted -> automatic balanced selection
  if (!requestedInstanceId) {
    if (rankedEligible.length === 0) {
      return unchanged(decision.action === 'refresh' ? 'snapshot_unknown' : 'no_eligible_candidate', {
        slot,
        decision,
      });
    }

    let winner = null;
    if (requestedModel) {
      const sameModelEligible = rankedEligible.filter((c) => c.model === requestedModel);
      if (sameModelEligible.length > 0) {
        winner = sameModelEligible[0];
      } else if (slotDef.balanceMode === 'pace-first') {
        const modelPriorities = decision.candidates
          .filter((c) => c.compliant && c.model === requestedModel)
          .map((c) => c.priority);
        const maxAllowedPriority = modelPriorities.length > 0 ? Math.min(...modelPriorities) : Infinity;
        winner =
          rankedEligible.find(
            (c) =>
              c.priority <= maxAllowedPriority &&
              (policy.scoring.mode === 'advisory' || c.qualityTier !== 'below_threshold'),
          ) ?? null;
      }
    } else {
      winner = rankedEligible[0];
    }

    if (!winner) {
      return unchanged('no_eligible_peer', { slot, decision });
    }

    const nextTarget = buildTargetForCandidate(winner, reqTarget, null);
    return {
      changed: true,
      target: nextTarget,
      originalTarget: requestedTarget ?? null,
      slot,
      task,
      reason: `auto_selected:${winner.candidateId}`,
      selectedCandidateId: winner.candidateId,
      originalCandidateId: null,
      decision,
    };
  }

  // Case 2: explicit providerInstanceId -> B-1 rebalance only in pace-first slots
  if (slotDef.balanceMode !== 'pace-first') {
    return unchanged('quality_first_slot', { slot, decision });
  }

  const reqCand = decision.candidates.find(
    (c) =>
      c.compliant &&
      c.instanceId === requestedInstanceId &&
      (!requestedModel || c.model === requestedModel),
  );
  if (!reqCand) {
    return unchanged('unmanaged_candidate', { slot, decision });
  }

  if (reqCand.quotaState === 'unknown' || decision.action === 'refresh') {
    return unchanged('snapshot_unknown', {
      slot,
      originalCandidateId: reqCand.candidateId,
      decision,
    });
  }

  const peerCandidates = rankedEligible.filter((c) => {
    if (c.priority > reqCand.priority) return false;
    if (policy.scoring.mode !== 'advisory' && c.qualityTier === 'below_threshold') return false;
    if (policy.scoring.mode !== 'advisory' && reqCand.crossTaskQualified && !c.crossTaskQualified) {
      return false;
    }
    return true;
  });

  const best = peerCandidates[0] ?? null;
  if (!best || best.candidateId === reqCand.candidateId) {
    return unchanged('already_optimal', {
      slot,
      originalCandidateId: reqCand.candidateId,
      selectedCandidateId: reqCand.candidateId,
      decision,
    });
  }

  const minDelta = Number.isFinite(rebalanceMinDelta)
    ? rebalanceMinDelta
    : (policy.pacing.paceMarginPercent ?? 10);

  const blockedByQuota = !reqCand.eligible && (reqCand.quotaState === 'low' || reqCand.quotaState === 'exhausted');
  const behindPaceWithHealthyPeer = reqCand.quotaState === 'conserve' && best.quotaState !== 'conserve';
  const paceGap =
    best.effectivePaceScore != null && reqCand.effectivePaceScore != null
      ? best.effectivePaceScore - reqCand.effectivePaceScore
      : null;
  const imbalanced =
    reqCand.eligible &&
    ((reqCand.paceScore ?? 0) < 0 || reqCand.activeCount > 0) &&
    paceGap !== null &&
    paceGap >= minDelta;

  if (!blockedByQuota && !behindPaceWithHealthyPeer && !imbalanced) {
    return unchanged('within_balance_margin', {
      slot,
      originalCandidateId: reqCand.candidateId,
      selectedCandidateId: reqCand.candidateId,
      decision,
    });
  }

  const nextTarget = buildTargetForCandidate(best, reqTarget, reqCand.driver);
  const triggerReason = blockedByQuota
    ? `quota_blocked(${reqCand.quotaState}):${reqCand.candidateId}->${best.candidateId}`
    : behindPaceWithHealthyPeer
      ? `pace_conserve:${reqCand.candidateId}->${best.candidateId}`
      : `pace_rebalance(delta=${paceGap.toFixed(1)},active=${reqCand.activeCount}):${reqCand.candidateId}->${best.candidateId}`;

  return {
    changed: true,
    target: nextTarget,
    originalTarget: requestedTarget ?? null,
    slot,
    task,
    reason: triggerReason,
    selectedCandidateId: best.candidateId,
    originalCandidateId: reqCand.candidateId,
    decision,
  };
}
