---
name: modelpace
description: Choose which T3 Code provider instance and model should take a delegated task, using live quota pacing and past acceptance records, and record the verified outcome afterwards. Use before calling delegate_task when more than one provider/model could take the work or quota may be tight, and after independently verifying a delegated result. Also draws the shareable model speed leaderboard picture (T3 data share) for any time window. Triggers on requests such as "which model should run this", "dispatch this task", "check my quota before delegating", "record this result", "which model passes more often", "which model is fastest", "make a speed ranking share image".
license: MIT
compatibility: Needs Node.js 22+ and the modelpace CLI or its MCP server (dispatch_plan, dispatch_record, dispatch_scores, dispatch_speed). Live quota needs a running T3 Code; replaying a saved snapshot works offline.
---

# modelpace

`modelpace` recommends a `delegate_task` target; it never starts work itself. `modelpace` below is `node <checkout>/bin/modelpace.mjs` or `npx modelpace`; each CLI command has an MCP tool of the same purpose (`dispatch_plan`, `dispatch_record`, `dispatch_scores`, `dispatch_speed`). Full setup, privacy notes and troubleshooting: [AGENTS.md](../../AGENTS.md). Field reference: [docs/SCHEMA.md](../../docs/SCHEMA.md).

## 1. Plan before dispatching

```bash
modelpace plan --t3-auto --task slice --format json
```

- `--task`: `general` | `research` | `review` | `slice` (bounded implementation piece) | `long` (large or hard work). It selects the slot through the config.
- Optional: `--tier T` (permission tier from the config; omit to skip tier gating), `--wait-minutes N` (willing to wait for a reset), `--speed-scan` (break ties by measured tok/s).
- `--t3-auto` issues a 2-minute `orchestration:read` session on the local T3 Code, reads `server.getConfig` once by default (refresh off), tries one CPU and memory read on the same connection, and revokes it. Pass `--t3-refresh-timeout <seconds>` (MCP `t3RefreshTimeoutSeconds`, or `MODELPACE_T3_REFRESH_TIMEOUT`, default `0` / off) > 0 to opt in: if any enabled instance has missing or stale `usageLimits.checkedAt`, it calls `server.refreshProviders` — causing T3 to probe each stale provider (spawning the official CLI once per Antigravity account) — and blocks at most the given seconds (stopping early once all refresh, 10s after the latest target refreshes, or on error returning the last read config; no refresh calls when fresh). If the user has not agreed to `--t3-auto`, use `--snapshot FILE` or `--t3-origin URL` instead.
- Without `--config` the built-in policy for the official instances `codex`, `claudeAgent`, `antigravity` is used.

If the task requires a specific Skill and you know the local paths the providers selected, add `--skill-ref DIR` and one `--skill-copy INSTANCE=DIR` per known copy to the CLI plan. Use trusted directories only. Inspect `skillChecks` before dispatch. A file match cannot establish permission to invoke a Skill. Treat a manual-only declaration as a reason to check how the task will invoke it. The ranking stays unchanged.

When `machines.hint` reports a busy host, consider where to run heavy commands such as builds or full test suites. List linked environments with `t3_environment_links`, get readings with `t3_environment_read`, and pass the JSON array via `--machines FILE|-` or MCP `machines`. The account recommendation uses the quota host's data. Before switching machines, verify that the destination has the provider and project.

Act on `action`:

| `action` | What to do |
| --- | --- |
| `run` | Pass `recommended.target` (`{ providerInstanceId, model, options }`) to `delegate_task` unchanged. Keep `recommended.executor` for step 2. |
| `wait` | Retry at `waitUntil` or dispatch elsewhere. |
| `redeem` | Ask the user to redeem the credit in `redeemCandidate`, then plan again. |
| `refresh` | Quota data is missing or stale: re-run with `--t3-auto` or `--t3-origin`; when replaying a file add `--now` close to its `observedAt`. |
| `pause` | Every candidate is blocked: read `reasons`, retry at `nextCheckAt`, or tell the user. |

## 2. Record after independent verification

Record only after you verified the delegated result yourself (tests, diff, or the user's explicit acceptance), never on the sub-agent's own report.

The `executor` in the record must be the identity the plan used, otherwise the record never counts. Copy `provider`, `model`, `effort` and `tier` from `recommended.executor` and add your own `site` label. Do not use the `--tier` permission tier here: the record's `tier` is the candidate's service tier (`default` unless the config sets `scoreTier`/`serviceTier`).

```json
{
  "date": "2026-11-23",
  "taskId": "task-123",
  "title": "Add retry to the sync job",
  "task": "slice",
  "executor": {
    "provider": "codex",
    "model": "gpt-5.3-codex",
    "effort": "high",
    "tier": "default",
    "site": "local"
  },
  "scorer": "orchestrator",
  "accepted": true,
  "firstPass": true,
  "reworkRounds": 0,
  "scopeViolation": false,
  "falseReport": false,
  "stoppedOnDenial": null,
  "durationMin": 4.2,
  "quotaDelta": 3,
  "note": "Verified with unit tests."
}
```

Save it as `record.json` (the same content ships as `examples/record.example.json`) and run:

```bash
modelpace record --json record.json
```

All fifteen fields are required; a rejected record names the missing or wrong field. Optional fields (`outcome`, `abortReason`, `executedModel`) are documented in [docs/SCHEMA.md](../../docs/SCHEMA.md): when `task_status` reports a non-empty `executedModel`, pass it through on the record so `record` can warn if `executor.model` does not match what actually ran (after `scoring.aliases.model`). Judge honestly: `accepted` is whether the result was accepted after your verification, `firstPass` means no rework, `falseReport` means the executor claimed success that verification contradicted.

A candidate becomes `qualified` after 5 successful records for the same executor and task (success: accepted, no false report, no scope violation, at most one rework round). Until then it is `trial` and still eligible.

## 3. Review rankings and speed

```bash
modelpace scores
modelpace speed --days 30
```

`scores` shows pass rate with a 90% interval, sample count, median duration and cost per executor and task. `speed` ranks models by tok/s measured from local session logs; rows marked `lowSample` (fewer than 20 long requests) are not used as tie-breakers. Share picture of the speed leaderboard (the 1200px @2x PNG the dashboard's Share Image button saves), without opening a browser tab:

```bash
modelpace speed --source t3 --since 2026-12-01 --until 2026-12-07 --format png --lang zh --out speed.png
modelpace speed --days 7 --format png --lang en --out speed.png   # local logs only, no T3 needed
```

`--source t3` asks the running local T3 Code for its usage (more channels than the log scan: Antigravity, Pi) and accepts any `--since`/`--until` (YYYY-MM-DD); ask the user first because it issues a short `diagnostics:read` session. It needs a T3 Code build that reports request speed (the usage page's Speed section, t3code-cn); upstream T3 Code fails with `T3_NO_REQUEST_SPEED`, so use `--source local` there. Needs Chrome or Chromium (`MODELPACE_CHROME`). `--hide pi/,private` leaves out rows by `provider/model` substring. The picture has no machine, user, path or session names, but look at it before sending it anywhere: unknown providers print as they are named.

For a visual overview run `modelpace dashboard --t3-auto --out dashboard.html` and render the file with `html_render`.

## 4. Multi-lane and unattended runs

- **Multi-lane runs**: when breaking a larger task into multiple lanes, call `plan` / `dispatch_plan` separately before starting each lane, and log the actual `provider`, `model`, and `effort` used in your own run log. After independently verifying each lane, write one `record` / `dispatch_record` entry per lane, copying `executedModel` from `task_status` into the record when present.
- **Unattended quota stop lines**: before starting an unattended run, agree on reserve stop lines with the user (such as how much weekly quota must stay untouched) and encode them in the existing config fields (`weeklyMinRemainingPercent`, `defaultMinRemainingPercent`, `longTaskMinRemainingPercent`; see [docs/SCHEMA.md](../../docs/SCHEMA.md)). Stop opening new lanes as soon as `plan` returns `pause`. Whether paid credits may be used is for the user to decide; modelpace does not make that decision.
