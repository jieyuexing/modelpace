import { decideDispatch } from './decide.mjs';
import { evaluateInstanceCandidate, parseTimestampMs } from './pacing.mjs';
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

function toTimestampMs(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : NaN;
  }
  return parseTimestampMs(value);
}

function getModelTier(policy, instanceId, model) {
  const modelTiers = policy.instances[instanceId]?.modelTiers;
  if (!isObject(modelTiers)) return null;
  if (model && typeof modelTiers[model] === 'string') return modelTiers[model];
  if (typeof modelTiers['*'] === 'string') return modelTiers['*'];
  return null;
}

function compareTiers(policy, tierA, tierB) {
  if (!tierA || !tierB) return null;
  const idxA = policy.tiers.indexOf(tierA);
  const idxB = policy.tiers.indexOf(tierB);
  if (idxA >= 0 && idxB >= 0) return idxA - idxB;
  const matchA = /^T(\d+)$/i.exec(String(tierA).trim());
  const matchB = /^T(\d+)$/i.exec(String(tierB).trim());
  if (matchA && matchB) return Number(matchA[1]) - Number(matchB[1]);
  return null;
}

function findFailoverSlot(policy, { explicitSlot, task, currentInstanceId, currentModel }) {
  if (explicitSlot && policy.slots[explicitSlot]) {
    return explicitSlot;
  }
  const matched = findMatchingSlot(policy, {
    explicitSlot: null,
    task,
    requestedInstanceId: currentInstanceId,
    requestedModel: currentModel,
  });
  if (matched) return matched;

  if (!currentModel) return null;
  const inst = policy.instances[currentInstanceId];
  if (inst && inst.enabled === false) return null;
  const currentModelTier = getModelTier(policy, currentInstanceId, currentModel);
  if (!currentModelTier) return null;

  const preferredSlot = policy.taskToSlot[task];
  const orderedSlots = [
    ...(policy.slots.lead ? ['lead'] : []),
    ...(preferredSlot && preferredSlot !== 'lead' && policy.slots[preferredSlot] ? [preferredSlot] : []),
    ...Object.keys(policy.slots).filter((name) => name !== 'lead' && name !== preferredSlot),
  ];

  for (const name of orderedSlots) {
    const slotDef = policy.slots[name];
    if (!slotDef?.maxTier) continue;
    const cmp = compareTiers(policy, currentModelTier, slotDef.maxTier);
    if (cmp !== null && cmp <= 0) {
      return name;
    }
  }
  return null;
}

function matchesTierConstraints(policy, slotDef, rawCandidate, tier) {
  const candModelTier = getModelTier(policy, rawCandidate.instanceId, rawCandidate.model);
  const allowedTiers = rawCandidate.tiers ?? policy.instances[rawCandidate.instanceId]?.tiers ?? null;
  const hasAllowedTiers = Array.isArray(allowedTiers) && allowedTiers.length > 0;

  if (tier !== null) {
    if (candModelTier) {
      const cmp = compareTiers(policy, candModelTier, tier);
      if (cmp === null || cmp > 0) return false;
    } else if (hasAllowedTiers) {
      if (!allowedTiers.includes(tier)) return false;
    } else {
      return false;
    }
  }
  if (slotDef.maxTier) {
    if (candModelTier) {
      const cmp = compareTiers(policy, candModelTier, slotDef.maxTier);
      if (cmp === null || cmp > 0) return false;
    } else if (hasAllowedTiers) {
      const meetsMaxTier = allowedTiers.some((t) => {
        const cmp = compareTiers(policy, t, slotDef.maxTier);
        return cmp !== null && cmp <= 0;
      });
      if (!meetsMaxTier) return false;
    } else {
      return false;
    }
  }
  return true;
}

function resolveCurrentEval({ snapshot, policy, slotDef, currentInstanceId, currentModel, task, tier, nowMs }) {
  const rawCand = slotDef.candidates.find(
    (c) =>
      isCandidateEnabled(policy, c) &&
      c.instanceId === currentInstanceId &&
      (!currentModel || c.model === currentModel),
  );
  const instancePolicy = policy.instances[currentInstanceId] ?? {};
  const instance = snapshot?.instances?.[currentInstanceId] ?? null;
  const evalResult = evaluateInstanceCandidate({
    instance,
    instancePolicy,
    candidate: rawCand ?? {
      instanceId: currentInstanceId,
      model: currentModel,
    },
    request: { task, tier },
    pacingConfig: policy.pacing,
    now: nowMs,
  });
  return { instance, instancePolicy, evalResult };
}

/**
 * B-1 均衡选号器：
 * 1) 省略 providerInstanceId 时，在匹配槽位（或同模型多实例池）里按实时额度与并发数自动挑最宽裕候选；
 *    指定 model 但同模型全受阻时，pace-first 仅在同能力梯队（modelTiers）或同 priority 平权池内寻找替补；
 * 2) 显式指定 providerInstanceId 时，若该槽位启用了 pace-first 且原目标已触红（low/exhausted）
 *    或处于偏紧/已有并发且同能力梯队平权池内有明显更宽裕候选，则自动切号并保留兼容 options（不跨 modelTiers 升/降档）；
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
        const modelCandidates = decision.candidates.filter(
          (c) => c.compliant && c.model === requestedModel,
        );
        const modelPriorities = modelCandidates.map((c) => c.priority);
        const maxAllowedPriority = modelPriorities.length > 0 ? Math.min(...modelPriorities) : Infinity;
        const reqModelTiers = new Set(
          modelCandidates.map((c) => getModelTier(policy, c.instanceId, c.model)).filter(Boolean),
        );
        const allowedPriorities = new Set(modelPriorities);
        winner =
          rankedEligible.find((c) => {
            if (reqModelTiers.size > 0) {
              const candModelTier = getModelTier(policy, c.instanceId, c.model);
              if (!candModelTier || !reqModelTiers.has(candModelTier)) return false;
              if (c.priority > maxAllowedPriority) return false;
            } else if (allowedPriorities.size > 0) {
              if (!allowedPriorities.has(c.priority)) return false;
            } else if (c.priority > maxAllowedPriority) {
              return false;
            }
            return policy.scoring.mode === 'advisory' || c.qualityTier !== 'below_threshold';
          }) ?? null;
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

  const reqModelTier = getModelTier(policy, reqCand.instanceId, reqCand.model);
  const peerCandidates = rankedEligible.filter((c) => {
    if (reqModelTier !== null) {
      const candModelTier = getModelTier(policy, c.instanceId, c.model);
      if (candModelTier !== reqModelTier) return false;
      if (c.priority > reqCand.priority) return false;
    } else if (c.priority !== reqCand.priority) {
      return false;
    }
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

/**
 * 跨号故障转移纯函数：
 * 在撞限（usage_limit）、轮次边界（turn_boundary）或显式提供方故障（provider_failure）时，
 * 决定是否将已有会话切到同槽位、同/更高安全档位的健康替代号；
 * provider_failure 不要求未来的 resetAt 或失败者健康快照，并排除 currentTarget 及 excludedInstanceIds（不回跳）；
 * 优先选非 conserve 候选（仅当全部替补都在 conserve 时才退回 rankedEligible 首位），未命中条件一律 fail-open。
 */
export function failoverTarget({
  snapshot,
  policy: rawPolicy,
  scoresSummary = null,
  speedMetrics = null,
  currentTarget = null,
  slot: explicitSlot = null,
  task: rawTask = null,
  role = null,
  tier: rawTier = null,
  activeCounts = null,
  now = Date.now(),
  trigger = 'turn_boundary',
  resetAt = null,
  minResetWaitMinutes = 60,
  excludedInstanceIds = [],
  pinned = false,
} = {}) {
  const policy = normalizePolicy(rawPolicy);
  const task = rawTask && TASKS.includes(rawTask) ? rawTask : inferTaskFromRole(role);
  const tier = rawTier ?? policy.defaultTier ?? null;
  const curTarget = isObject(currentTarget) ? currentTarget : {};
  const currentInstanceId =
    typeof curTarget.providerInstanceId === 'string' && curTarget.providerInstanceId.trim()
      ? curTarget.providerInstanceId.trim()
      : null;
  const currentModel =
    typeof curTarget.model === 'string' && curTarget.model.trim()
      ? curTarget.model.trim()
      : null;
  const parsedNow = toTimestampMs(now);
  const nowMs = parsedNow !== null && Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const minWaitMins =
    typeof minResetWaitMinutes === 'number' && Number.isFinite(minResetWaitMinutes) && minResetWaitMinutes >= 0
      ? minResetWaitMinutes
      : 60;

  const unchanged = (reason, extra = {}) => ({
    changed: false,
    target: currentTarget ?? null,
    originalTarget: currentTarget ?? null,
    slot: extra.slot ?? null,
    task,
    reason,
    selectedCandidateId: extra.selectedCandidateId ?? null,
    originalCandidateId: extra.originalCandidateId ?? null,
    trigger,
    resetWaitMinutes: extra.resetWaitMinutes ?? null,
    decision: extra.decision ?? null,
  });

  if (pinned === true) {
    return unchanged('pinned');
  }
  if (!currentInstanceId) {
    return unchanged('missing_current_target');
  }
  if (
    trigger !== 'usage_limit' &&
    trigger !== 'turn_boundary' &&
    trigger !== 'provider_failure'
  ) {
    return unchanged('unsupported_trigger');
  }
  const excludedInstances = new Set(
    Array.isArray(excludedInstanceIds)
      ? excludedInstanceIds
          .filter((id) => typeof id === 'string')
          .map((id) => id.trim())
          .filter(Boolean)
      : [],
  );

  const slot = findFailoverSlot(policy, {
    explicitSlot,
    task,
    currentInstanceId,
    currentModel,
  });
  if (!slot) {
    return unchanged('unmanaged');
  }

  let resetWaitMinutes = null;
  if (trigger === 'usage_limit') {
    const resetAtMs = toTimestampMs(resetAt);
    if (resetAtMs === null || Number.isNaN(resetAtMs)) {
      return unchanged('reset_unknown', { slot, resetWaitMinutes: null });
    }
    resetWaitMinutes = (resetAtMs - nowMs) / 60000;
    if (resetWaitMinutes <= 0 || resetWaitMinutes < minWaitMins) {
      return unchanged('short_reset_wait', { slot, resetWaitMinutes });
    }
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
    now: nowMs,
  });

  const rawCandById = new Map(slotDef.candidates.map((c) => [c.id, c]));
  const rawCurrentCand = slotDef.candidates.find(
    (c) =>
      isCandidateEnabled(policy, c) &&
      c.instanceId === currentInstanceId &&
      (!currentModel || c.model === currentModel),
  );
  const decisionCurrentCand = decision.candidates.find(
    (c) =>
      c.instanceId === currentInstanceId &&
      (!currentModel || c.model === currentModel),
  ) ?? null;
  const originalCandidateId = decisionCurrentCand?.candidateId ?? rawCurrentCand?.id ?? null;

  if (trigger === 'turn_boundary') {
    const useDecisionEval = decisionCurrentCand && decisionCurrentCand.compliant;
    const resolved = useDecisionEval
      ? {
          instance: snapshot?.instances?.[currentInstanceId] ?? null,
          instancePolicy: policy.instances[currentInstanceId] ?? {},
          evalResult: decisionCurrentCand,
        }
      : resolveCurrentEval({
          snapshot,
          policy,
          slotDef,
          currentInstanceId,
          currentModel,
          task,
          tier,
          nowMs,
        });

    const { instance, instancePolicy, evalResult } = resolved;
    const unmeteredAllowed =
      instance?.status === 'not_applicable' && instancePolicy.allowUnmetered === true;
    const noWindowsReported =
      !unmeteredAllowed &&
      (!evalResult.applicableWindows || evalResult.applicableWindows.length === 0) &&
      !evalResult.budgetView;

    if (
      evalResult.quotaState === 'unknown' ||
      evalResult.quotaState === 'disabled' ||
      evalResult.freshness === 'stale' ||
      evalResult.freshness === 'future' ||
      noWindowsReported
    ) {
      return unchanged('snapshot_unknown', {
        slot,
        originalCandidateId,
        decision,
      });
    }

    if (evalResult.quotaState !== 'low' && evalResult.quotaState !== 'exhausted') {
      return unchanged('current_not_blocked', {
        slot,
        originalCandidateId,
        selectedCandidateId: originalCandidateId,
        decision,
      });
    }

    const resetMsList = (evalResult.blockers ?? [])
      .map((b) => toTimestampMs(b.resetsAt))
      .filter((ms) => ms !== null && !Number.isNaN(ms));
    if (resetMsList.length === 0) {
      return unchanged('reset_unknown', {
        slot,
        originalCandidateId,
        resetWaitMinutes: null,
        decision,
      });
    }
    const maxResetMs = Math.max(...resetMsList);
    resetWaitMinutes = (maxResetMs - nowMs) / 60000;
    if (resetWaitMinutes <= 0 || resetWaitMinutes < minWaitMins) {
      return unchanged('short_reset_wait', {
        slot,
        originalCandidateId,
        resetWaitMinutes,
        decision,
      });
    }
  }

  const currentPriority = decisionCurrentCand?.priority ?? rawCurrentCand?.priority ?? null;
  const isSubstituteAllowed = (c) => {
    if (c.instanceId === currentInstanceId) return false;
    if (excludedInstances.has(c.instanceId)) return false;
    if (policy.scoring.mode !== 'advisory' && c.qualityTier === 'below_threshold') return false;
    if (slotDef.balanceMode === 'pace-first' && currentPriority != null && c.priority > currentPriority) {
      return false;
    }
    const rawCand = rawCandById.get(c.candidateId) ?? c;
    return matchesTierConstraints(policy, slotDef, rawCand, tier);
  };

  const byId = new Map(decision.candidates.map((c) => [c.candidateId, c]));
  const rankedEligible = decision.rankedEligibleIds
    .map((id) => byId.get(id))
    .filter(Boolean);

  const eligiblePeers = rankedEligible.filter(
    (c) => c.quotaState !== 'unknown' && isSubstituteAllowed(c),
  );

  if (eligiblePeers.length === 0) {
    const potentialSubstitutes = decision.candidates.filter(
      (c) => c.compliant && isSubstituteAllowed(c),
    );
    const anyUnknownSubstitute =
      potentialSubstitutes.length > 0 && potentialSubstitutes.some((c) => c.quotaState === 'unknown');
    return unchanged(anyUnknownSubstitute ? 'snapshot_unknown' : 'no_eligible_peer', {
      slot,
      originalCandidateId,
      resetWaitMinutes,
      decision,
    });
  }

  const healthyPeers = eligiblePeers.filter((c) => c.quotaState !== 'conserve');
  const winner = healthyPeers[0] ?? eligiblePeers[0];

  const originalDriver =
    decisionCurrentCand?.driver ??
    policy.instances[currentInstanceId]?.driver ??
    snapshot?.instances?.[currentInstanceId]?.driver ??
    null;
  const nextTarget = buildTargetForCandidate(winner, curTarget, originalDriver);
  const fromLabel = originalCandidateId ?? `${currentInstanceId}/${currentModel ?? '*'}`;

  return {
    changed: true,
    target: nextTarget,
    originalTarget: currentTarget ?? null,
    slot,
    task,
    reason: `failover(${trigger}):${fromLabel}->${winner.candidateId}`,
    selectedCandidateId: winner.candidateId,
    originalCandidateId,
    trigger,
    resetWaitMinutes,
    decision,
  };
}
