# Schema reference

modelpace reads three JSON shapes: the **config** (your policy), the **record** (one acceptance outcome per line in the ledger) and the **snapshot** (the quota state `plan` decides on). `modelpace validate --config FILE` checks a config; every record is validated when it is written and read.

Working examples: [`examples/multi-account.config.json`](../examples/multi-account.config.json), [`examples/sample-snapshot.json`](../examples/sample-snapshot.json) and [`examples/multi-account.snapshot.json`](../examples/multi-account.snapshot.json).

## Config (`dispatch.config.json`, `schemaVersion: 2`)

Without `--config` (or `MODELPACE_CONFIG`) the built-in default policy is used: the official T3 Code default instance ids `codex`, `claudeAgent` and `antigravity`, one instance per driver. `modelpace init` prints it as a starting point.

| Field | Type | Meaning |
| --- | --- | --- |
| `schemaVersion` | `2` | Optional; any other value is rejected. |
| `tiers` | string[] | Permission/sensitivity tiers you can ask for with `--tier` (default `work`, `personal`, `public`). |
| `defaultTier` | string \| null | Tier used when the request has none; must be listed in `tiers`. |
| `taskToSlot` | object | Maps a task (`general`, `research`, `review`, `slice`, `long`) to a slot name. |
| `instances` | object | Per T3 provider-instance policy, keyed by instance id (see below). |
| `slots` | object | **Required**, at least one. `slots.<name>.candidates` is an ordered array of candidates; optional `slots.<name>.balanceMode` (`quality-first` default, or `pace-first` for peer-pool load balancing across equal-`priority` candidates) and `slots.<name>.maxTier` (must exist in `tiers`; read only by `failoverTarget`, where it caps the substitute's model tier and drives slot inference; `plan` / `decideDispatch` do not enforce it, so keep out-of-ceiling candidates out of the slot or restrict them with `tiers`). |
| `pacing` | object | Even Pace and freshness thresholds (see below). |
| `scoring` | object | Acceptance-score settings (see below). |

### `instances.<instanceId>`

The key is the T3 provider instance id (official defaults equal the driver name, for example `codex`, `claudeAgent`, `antigravity`; extra accounts get ids you chose in T3 Code).

| Field | Type | Meaning |
| --- | --- | --- |
| `driver` | string | T3 driver kind. Used when the snapshot does not carry one. |
| `enabled` | boolean | `false` disables every candidate on this instance. |
| `tiers` | string[] | Tiers allowed on this instance; omit for all. |
| `modelTiers` | object | Optional map of model slug (or `"*"` fallback) to a tier in `tiers`. Used by `failoverTarget` for slot inference and fail-closed tier checks. |
| `tasks` | string[] | Tasks allowed on this instance; omit for all. |
| `shortWindowMaxUsedPercent` | 0..100 | Skip when a short (session) window is used beyond this. |
| `weeklyMinRemainingPercent` | 0..100 | Floor for the weekly window's effective remaining percent. |
| `allowUnmetered` | boolean | When `true`, allows a ready, authenticated instance whose usage limits are reported as `unsupported` (`not_applicable`) to run as `available` without quota windows. `unavailable` / `disabled` instances are still blocked. Default `false`. |
| `scoreProvider` | string | Provider name used in the score identity. Defaults to the driver, then the instance id. |

> Programmatic exports (`src/index.mjs`): besides `decideDispatch` and `rebalanceTarget`, `failoverTarget({ snapshot, policy, currentTarget, slot, task, tier, trigger: "turn_boundary" | "usage_limit" | "provider_failure", resetAt, minResetWaitMinutes = 60, excludedInstanceIds = [], pinned })` selects a same-slot, fail-closed tier-compliant healthy substitute (preferring non-`conserve` peers) and fails open (`changed: false`) otherwise. `usage_limit` and `turn_boundary` require a reset wait of at least `minResetWaitMinutes` (and `turn_boundary` requires a fresh, blocked current snapshot); `provider_failure` (explicit subscription unavailable, model unavailable, or quota error) skips those checks, excludes `currentTarget.providerInstanceId` and `excludedInstanceIds` to avoid jumping back, and still enforces slot, substitute health, tier, and quality constraints.

### `slots.<name>.candidates[]`

Candidates are tried in `priority` order (default: array order). Each one targets one model on one instance.

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | Unique within the slot; defaults to `instanceId:model:index`. |
| `instanceId` | string | **Required.** Must match an instance id in the snapshot. |
| `model` | string | **Required.** Model slug passed to `delegate_task`. |
| `effort` | string | Effort label, part of the score identity (default `default`). |
| `options` | object | Passed through into `recommended.target.options`, for example `{ "reasoningEffort": "high" }`. |
| `pool` | string | Quota pool for drivers that split windows per model family (Antigravity: `gemini`, `carbon`, `argon`). |
| `priority` | number | Lower runs first among equally qualified candidates. |
| `tiers`, `tasks` | string[] | Restrict the candidate to these tiers / tasks. |
| `maxShortUsedPercent`, `minRemainingPercent` | 0..100 | Per-candidate overrides of the instance thresholds. |
| `scoreTier` / `serviceTier` | string | The **service tier** in the score identity (default `default`). Not the permission tier. |
| `allowRedeem` | boolean | `false` stops `plan` from suggesting a reset credit for this candidate. |
| `enabled` | boolean | `false` skips the candidate. |

### `pacing`

| Field | Default | Meaning |
| --- | --- | --- |
| `paceMarginPercent` | 10 | Soft Even Pace margin (> 0): a long window farther behind than this is marked `conserve` (still eligible, warned, and ranked behind healthy peers in the same tier). `long` tasks get half of it. |
| `hardMinRemainingPercent` | 5 | Global hard floor (0..100) for long windows: candidates below this remaining percent are blocked as `low` (set to `0` to only hard-block at `0%`). |
| `longTaskMinRemainingPercent` | 30 | Minimum effective remaining percent for `long` tasks on windows without a reset time. |
| `defaultMinRemainingPercent` | 20 | Minimum for every other task on windows without a reset time. |
| `shortWindowMaxUsedPercent` | 90 | Default short-window cap. |
| `recheckAfterMinutes` | 15 | Gap used for `nextCheckAt`. |
| `maxSnapshotAgeMinutes` | 15 | A snapshot (or instance `checkedAt`) older than this yields `refresh`. |
| `unavailableRetryCooldownMinutes` | 3 | Cooldown before `--t3-refresh-timeout` re-probes a retryable `unavailable` provider (`probeFailed` or Antigravity `sign in` false `unsupported`). |
| `concurrencyPenaltyPercent` | 8 | Pace-score penalty (percentage points) per active concurrent task on an instance during candidate ranking. |
| `resetCredit.skipIfResetWithinHours` / `expiryWarnHours` | 6 / 72 | Reset-credit handling. |
| `expiringBoost` | see source | Prefer quota that resets soon; `null` disables it. |

### `scoring`

| Field | Default | Meaning |
| --- | --- | --- |
| `mode` | `demote` | `demote`, `strict` (drop) or `advisory` (warn) for candidates below the pass rate. |
| `minPassRate` | 0.85 | Lower bound of the pass rate to count as `qualified`. |
| `minSamples` | 5 | Records needed in a cell (identity × task) before it counts. |
| `speedTieBreakerMarginRatio` | 0.15 | Qualified candidates are banded by median duration: a median within this ratio of its band's fastest counts as a tie; a slower one starts the next band. |
| `aliases` | `provider: { claudeAgent: claude }`, `tier: { "-": default }` | Maps spellings to one identity; `model` and `effort` aliases are allowed too. |
| `durationUnreadableProviders` | `[]` | Providers whose records may have `durationMin: null`. |
| `rejectRules`, `disabledProviders` | `[]` | Reject records matching `{ providerIn, providerNotIn, siteContains, modelIn, tierIn, reason }`. |
| `pricing` | `{ currency: "USD", ... }` | `monthlyPrice` per provider, used for nominal cost per run. A record is priced by its own `executor.provider` first, then by its alias, so accounts merged by `aliases.provider` keep their own prices. |

## Record (one JSON object per ledger line)

The ledger is JSONL at `--scores FILE`, `MODELPACE_SCORES`, or by default `$XDG_DATA_HOME/modelpace/scores.jsonl` (`~/.local/share/modelpace/scores.jsonl`; `%LOCALAPPDATA%\modelpace\scores.jsonl` on Windows). The fifteen fields below are required; three optional fields (`outcome`, `abortReason`, `executedModel`) are described after the table. Unknown fields are rejected.

| Field | Type | Meaning |
| --- | --- | --- |
| `date` | `YYYY-MM-DD` | Calendar date of the work. |
| `taskId` | string \| null | Your id for the task. |
| `title` | string | Short summary. |
| `task` | enum | `general`, `research`, `review`, `slice` or `long`. |
| `executor` | object | Who did it; see below. |
| `scorer` | string | Who judged it (for example `orchestrator`, `user`). |
| `accepted` | boolean | Whether the result was accepted after independent verification. |
| `firstPass` | boolean | Accepted without rework. |
| `reworkRounds` | integer ≥ 0 | Rework rounds before acceptance. |
| `scopeViolation` | boolean | The executor touched things outside its brief. |
| `falseReport` | boolean | The executor reported success that verification contradicted. |
| `stoppedOnDenial` | boolean \| null | `true`/`false` when a permission denial happened; `null` when none. |
| `durationMin` | number \| null | Wall minutes; `null` only for providers in `durationUnreadableProviders`. |
| `quotaDelta` | number \| null | Percentage points of quota the run consumed. |
| `note` | string | Free text, may be empty. |

A record counts as a **success** when `outcome` is `completed` (or absent), `accepted`, no `falseReport`, no `scopeViolation`, `stoppedOnDenial` is not `false`, and `reworkRounds <= 1`.

### Optional `outcome` and `abortReason`

Both fields may be left out (old ledgers stay valid) or set to `null`; an absent `outcome` means `completed`. Use them when a run did not reach a verdict, so interruptions are not mistaken for bad quality.

| Field | Values | Meaning |
| --- | --- | --- |
| `outcome` | `completed`, `failed`, `interrupted`, `cancelled` | How the run ended. `completed` is judged by the usual success rule. |
| `abortReason` | `quota`, `stall`, `timeout`, `error`, `user`, `other` | Why a run did not complete. |

Validation:

- `abortReason` needs an explicit `outcome` other than `completed`.
- `failed`, `interrupted` and `cancelled` need `accepted: false` and `firstPass: false`.
- For these three outcomes `durationMin` may be `null` even when the provider is not in `durationUnreadableProviders`.

Scoring (`modelpace scores`, MCP `dispatch_scores`): `failed` and `interrupted` count as failures (`f`, so they enter `n = s + f`). `cancelled` is recorded but counted in neither `s` nor `f`, so it never lowers the pass rate; a cell with only cancelled runs has `n = 0` and stays in trial. Every cell also carries `outcomes` (`{ completed, failed, interrupted, cancelled }`), `abortReasons` (non-zero counts per reason, over all non-completed records), `aborted` (`failed + interrupted`) and `cancelled`. The text output appends `, aborted N (reason:count, ...)` and `, cancelled N` to a cell's line only when there are any.

### Optional `executedModel`

`executedModel` (`string | null`) is optional and may be omitted (old ledger lines remain valid) or set to `null`. Use it to record the model identifier reported by the host/provider (for example `task_status.executedModel`). T3 fills it for Claude with the catalog slug the API reported (date suffix removed, no provider prefix, the same form as a config `model`); for Codex only when Codex reports a reroute, so `null` there means no reroute was reported; ACP providers such as Antigravity leave it `null`.

- Absent or `null`: behavior is unchanged.
- Non-empty string: on write (`record` / `dispatch_record`), both `executedModel` and `executor.model` are normalized through `scoring.aliases.model` and compared. If they differ, the record is still written and a warning is returned (in CLI `record` text output, `--format json`, and `warnings[]` of `dispatch_record`) advising that `executor.model` should be set to the model that actually ran. `executedModel` does not change `scoreIdentity` or pass-rate grouping.

### `executor` and the score identity

`executor` has five required string tokens (no whitespace, no `/`): `provider`, `model`, `effort`, `tier`, `site`. The first four form the **score identity** `provider/model/effort/tier`, after `scoring.aliases` are applied. `site` is a free label (for example `local`) used by `rejectRules`.

`plan` computes the same identity for every candidate and looks up the cell for the requested task:

- `provider` = the instance's `scoreProvider`, else its driver, else the instance id;
- `model`, `effort` = the candidate's `model` and `effort`;
- `tier` = the candidate's `scoreTier`, else `serviceTier`, else `default` (this is not the `--tier` permission tier).

`decision.recommended.executor` carries exactly these four values: copy them into the record and add a `site`.

On write, `record` and `dispatch_record` warn (and still write) when `provider` is a configured instance id whose score provider differs, or matches neither a score provider nor an `aliases.provider` key.

```json
{
  "date": "2026-11-23",
  "taskId": "task-123",
  "title": "Add retry to the sync job",
  "task": "slice",
  "executor": { "provider": "codex", "model": "gpt-5.3-codex", "effort": "high", "tier": "default", "site": "local" },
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

## Scores by pair (CLI)

`modelpace scores --by-pair` is a read-only report. It groups ledger rows by `task`, the existing `scoreIdentity(executor, scoring.aliases)` and the exact `scorer` string. This includes case and whitespace in the scorer label. Treat `orchestrator` and similar labels as ledger roles. An independent reviewer's identity requires separate evidence.

With `--format json`, the report contains `totalRecords`, `validRecords`, `cancelledRecords`, `minSamples` and `pairs`. Each group in `pairs` has `task`, `identity`, `scorer` and the following aggregates. Groups are displayed in task, identity and label order.

| Field | Meaning |
| --- | --- |
| `validRecords`, `cancelledRecords` | Counts of non-cancelled and cancelled ledger rows. Repeated `taskId` values count once per row. Cancelled rows only contribute to the cancellation and overall totals, and a cancellation-only group is still listed. |
| `successfulRecords`, `firstPassRecords` | Rows that meet the existing `dispatchSucceeded` rule, and the subset also marked `firstPass` with zero rework rounds. |
| `firstPassConflicts` | Non-cancelled rows marked `firstPass` with positive rework rounds. These are excluded from first passes. |
| `reworkRounds`, `reworkedRecords` | Sum of rework rounds and count of rows with at least one round. |
| `durationMedianMin`, `durationSamples` | Median wall time in minutes and count of recorded times, including measurements on failed or interrupted rows. |
| `quotaDeltaMedian`, `quotaDeltaSamples` | Median quota delta in percentage points and count of recorded deltas, including measurements on failed or interrupted rows. |
| `lowSample` | `true` if `validRecords < scoring.minSamples` (default 5). The report is descriptive and gives no winners. |

Medians use the numeric values recorded for non-cancelled rows, including zero. With no measurements the median is `null` and the coverage count is zero. The missing count for either metric is `validRecords` minus its coverage count. Text output shows both counts. Output contains group labels and aggregates only. Quota deltas stay in percentage points. The report is available only through this CLI option and has no effect on dispatch decisions.

## Snapshot (`schemaVersion: 2`)

`plan --snapshot FILE|-` accepts this shape, a raw T3 `server.getConfig` response, or what `--t3-auto` / `--t3-origin` fetch live (which are converted to this shape; by default `--t3-auto` reads `server.getConfig` once, and explicit `--t3-refresh-timeout <seconds>` / `t3RefreshTimeoutSeconds` / `MODELPACE_T3_REFRESH_TIMEOUT` > 0 — off by default — triggers `server.refreshProviders` when enabled instances have missing or stale `usageLimits.checkedAt`, causing T3 to probe each stale provider and spawn the official CLI once per Antigravity account, blocking up to the given seconds while stopping early once all refresh or 10s after the latest refresh, and skipping quota refresh calls when fresh). Timestamps are ISO 8601 strings.

| Field | Type | Meaning |
| --- | --- | --- |
| `schemaVersion` | `2` | Required for this shape. |
| `observedAt` | timestamp | When the snapshot was taken. |
| `source` | string | Free label (`json`, `t3-rpc`, ...). |
| `instances` | object | Keyed by instance id (the ids your config's candidates refer to). |

### `instances.<instanceId>`

| Field | Meaning |
| --- | --- |
| `instanceId`, `driver`, `displayName` | Identity; `driver` defaults to the key. |
| `enabled`, `status` | `enabled: false` and the statuses `disabled`, `unavailable` and `not_applicable` block the candidate (except `not_applicable` when `instances.<id>.allowUnmetered` is `true`); `ready` is the normal state. |
| `plan` | Subscription plan label. |
| `checkedAt` | When this provider's usage was last read; compared with `pacing.maxSnapshotAgeMinutes`. |
| `models` | Optional list of model slugs. |
| `windows[]` | Quota windows (below). |
| `resetCredits` | `{ known, availableCount, nextExpiresAt, cards[] }`; a card has `creditId`, `resetType` (`claudeSession`, `claudeWeekly`, `claudeFable`, `claudeFull`, `codexRateLimits`, `custom`), `status`, `resetsLeft`, `coversWindowIds`, `coversWindowPrefixes`, `expiresAt`. |
| `budget` | Pay-as-you-go balance `{ spent, budget, balance, isAvailable, currency, month, resetsAt }`, or `null`. |

### `windows[]`

| Field | Meaning |
| --- | --- |
| `id`, `kind`, `label` | `kind` is `session` (short window) or `weekly` (long window). |
| `usedPercent` / `remainingPercent` | One of them is enough; they must add up to 100 (±1). |
| `resetsAt` | When the window resets. |
| `windowDurationMins` | Window length; with `resetsAt` it gives the Even Pace line. |
| `pool` | Model-family pool (`gemini`, `carbon`, `argon`, ...) or `null`. |
| `modelIds`, `providerIds` | Optional restriction of the window to models/providers, or `null`. |

## Machine load hints

`plan --machines FILE|-` and MCP `dispatch_plan` argument `machines` accept an optional JSON array of `t3_environment_read` results. Use `t3_environment_links` to find linked environments. Each entry needs `environmentId` and `label`. When present, `machine` supplies `pressure` (the `memory`, `cpu`, `io`, and `disk` levels `none`, `elevated`, or `severe`), `cpuCount`, `cpuUsedPercent` (0–100 or null), `memoryAvailableGb`, and `memoryTotalGb`. Older responses may omit `machine`. Use stdin for at most one of `--machines` and `--snapshot`.

Live plans try `server.getHostResources` once on the quota connection and wait at most two seconds for it. Missing or failed readings are unknown. The local identity is `server.getConfig.environment`. An input entry with that `environmentId` is excluded from `others` and supplies the local reading when live telemetry is unavailable. A replayed raw T3 config can supply the same identity for matching.

JSON plans always include `machines`, set to null when there are no readings or otherwise an object with these fields.

| Field | Meaning |
| --- | --- |
| `local` | Machine running the quota source, or null if its identity and reading are both unknown. |
| `others` | Linked machine entries, in input order. |
| `roomiest` | The non-busy linked entry with the highest CPU count × idle CPU fraction × available memory fraction. Both percentages and a positive CPU count are required. Equal scores keep input order. Null when no entry qualifies. |
| `hint` | English advice for heavy commands when the local machine is busy, otherwise null. CLI text prints this advice in the selected language. |

Each entry has `environmentId`, `label`, `busy`, `reasons`, `cpuCount`, `cpuUsedPercent`, `memoryAvailablePercent`, and `sampledAt` (Unix epoch milliseconds). Unavailable fields are null. `busy` is true when any supplied pressure is elevated or severe, CPU usage is at least 90%, or available memory is below 10%. It is null when both percentages are unavailable and no pressure indicates a problem. Machine readings are advisory and quota still determines the action, recommendation, and candidate order.

## Skill copy checks

For CLI `plan` only, pass one `--skill-ref DIR` and at least one `--skill-copy INSTANCE=DIR`. Use each candidate instance ID at most once. Paths resolve from the current working directory. Supply trusted directories containing `SKILL.md`, with no secrets. The CLI does not discover paths, run bundled scripts or contact a provider to check permissions.

With these flags, JSON output adds `skillChecks`, one entry per distinct candidate instance, including blocked instances. Without them the field is absent. The checks leave ranking, `action`, `delegateReady` and `recommended.target` unchanged.

| Field | Meaning |
| --- | --- |
| `instanceId` | Instance ID from the current plan. |
| `status` | `match` for identical relative paths (including empty directories) and file bytes, `different` for a difference, `unknown` for an omitted, missing, unreadable or unsupported copy. An invalid reference fails the command. |
| `invocation` | `manual-only` flags an explicit top-level `disable-model-invocation: true` in the copy's front matter. Otherwise `unknown`. This is a limited check of a declaration, not a YAML parser or a permission probe. |

Each directory tree must have a nonblank root `SKILL.md`, at most 256 entries and at most 8 path components below the root. Files are limited to 1 MiB each and 4 MiB combined. The check rejects symlink roots, symlinks inside the tree, hard-linked files, special files, hidden entries and common credential filenames. Name checks cannot identify every secret. Only use trusted directories that are stable during the check.

If the selected instance changes, look up its own entry. A different line ending or auxiliary file can change the result. External dependencies, file modes, runtime overrides and whether the provider loaded the copy remain unverified. The report omits paths, file contents and hashes.

## Speed output (`modelpace speed --format json`)

`modelpace speed --format json` (and MCP `dispatch_speed`) returns `{ days, ranking, metrics, sources, warnings }`. Each entry in `ranking[]` aggregates one `provider × model` pair (plus optional `tier`) over the requested day window:

| Field | Type | Meaning |
| --- | --- | --- |
| `provider`, `model`, `tier` | string \| undefined | Channel (`claude`, `codex`, `opencode`, `antigravity`), normalized model id, and optional tier. |
| `requests`, `longRequests`, `shortRequests` | integer | Counted requests (`>= 100` output tokens, `0.5s < duration < 900s`), long (`>= 1000` output tokens), and short (`<= 300` output tokens). |
| `outputTokens` | integer | Sum of counted output tokens. |
| `inputTokens`, `cachedInputTokens` | integer | Sum of total input tokens and cached input tokens across requests whose source logs carry input and cache usage fields (`0` when absent). |
| `cacheHitRate` | number \| null | Optional prompt-cache hit ratio (`0..1`, `cachedInputTokens / inputTokens`) for quota-efficiency observation, or `null` when no input/cache samples exist. Not used in `plan` ranking weights. |
| `longRate`, `allRate`, `shortSeconds` | number \| null | Median tok/s for long requests, all requests, and median seconds for short requests. |
| `lowSample` | boolean | `true` when `longRequests < 20` (excluded from `plan` tie-breaking). |
| `dispatch` | object \| null | `{ successes, total }` from the acceptance ledger, or `null`. |
| `firstMs`, `lastMs` | integer | Earliest and latest request end timestamps in milliseconds. |
