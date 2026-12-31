# Changelog

## Unreleased

- An API balance reading without quota windows (`usageLimits.apiBalance`) no longer makes a T3 instance `not_applicable`; dispatch treats it like an instance that has not reported usage.
- `scores --by-pair` summarizes rework, wall time and quota coverage by task, executor identity and the ledger's scorer label. It reports cancellations and flags small samples.
- `plan` and MCP `dispatch_plan` report machine load alongside the quota recommendation. Live plans read CPU and memory on the quota connection, and `--machines FILE|-` or MCP `machines` supplies linked machine readings for advice on heavy commands.
- `plan --skill-ref DIR --skill-copy INSTANCE=DIR` compares local Skill copies and flags manual-only declarations without changing which candidate is recommended.
- `speed --format png --out FILE`: the dashboard's Share Image (1200px @2x) without a browser tab, drawn by headless Chrome or Chromium (`MODELPACE_CHROME` overrides the path) and read back from the page.
- `speed --source t3`: reads the usage of the local T3 Code (all channels it reads, such as Antigravity and Pi) through a short `diagnostics:read` session, for any window via `--since`/`--until`; `--hide` drops rows by `provider/model` substring.
- Share Image names follow the T3 usage page: effort suffix in parentheses, `-build` dropped, `V4` style tokens, gateway alias for `deepseek-flash`, and the Cursor, Pi and Muse Code client labels.
- Internal: `withT3Session` is the one place that issues and revokes a temporary T3 session; `fetchT3AutoConfig` uses it.

## 0.2.0 - 2026-12-07

- Pacing & scoring fixes:
  - Halved Even Pace tolerance for `long` tasks and added provider validation against the configured instance map in `scores`.
  - Model/provider aliases now merge scoring cells only, while monthly cost remains attributed to the original recorded account.
  - Added optional `outcome` and `abortReason` fields to ledger records so cancelled/aborted runs do not penalize pass rates; added optional prompt cache hit rate tracking (`speed`, dashboard, and share image).
- Normalized `package.json` `bin` paths (removing leading `./`) to eliminate npm publish warnings.
- Speed scanner fixes found by comparing against real logs (the incremental cache is rebuilt once, cache version 3):
  - Codex: in current rollouts the `token_count` of a request is written after the tool output that starts the next one. Settling it wiped that start, so almost every request after the first in a turn went untimed. The start is now bound to a request at its first output item, and settling clears only the bound span.
  - Claude Code: a message whose content blocks are separated by tool-result lines was timed once per run of lines (too many requests, some with a too-short span). It is now one request per `message.id`, from the last user entry before its first block to its last block.
- `--t3-auto` and MCP `MODELPACE_AUTO=1` support an explicit opt-in refresh timeout via `--t3-refresh-timeout <seconds>`, MCP `t3RefreshTimeoutSeconds`, or `MODELPACE_T3_REFRESH_TIMEOUT` (default `0`, off — preserving single-`server.getConfig` behavior by default). When set > 0 and an enabled instance in `server.getConfig` has missing `usageLimits` or a `usageLimits.checkedAt` older than `pacing.maxSnapshotAgeMinutes` (default 15), `fetchT3AutoConfig` calls `server.refreshProviders` (without `refreshModels`) — causing T3 to probe each stale provider (spawning the official CLI once per Antigravity account) — and polls `server.getConfig` up to the given seconds (the maximum blocking time). Polling stops early as soon as all targets become fresh, or 10 seconds after the latest target refreshes if another stays stale; errors during refresh/polling fall back to the last successfully read config so the decision core degrades to `refresh` as usual; fresh snapshots send zero extra RPCs.
- `record` and MCP `dispatch_record` accept optional `executedModel` (`string | null`, e.g. from `task_status`). On write, non-empty `executedModel` and `executor.model` are normalized via `scoring.aliases.model`; mismatches still append the record and return a warning (in CLI text output, CLI `record --format json`, and `dispatch_record` `warnings[]`) advising to set `executor.model` to the model that actually ran.
- Documented multi-lane dispatch usage (`plan` per lane, log actual `provider`/`model`/`effort`, `record` per verified lane with `executedModel`) and unattended quota stop lines (`weeklyMinRemainingPercent`, `defaultMinRemainingPercent`, `longTaskMinRemainingPercent`, stop on `pause`, user-decided paid credits) across `SKILL.md`, `AGENTS.md`, `README.md`, `README.zh-CN.md`, and `docs/SCHEMA.md`.
- `plan` ranks qualified candidates by duration bands anchored at the fastest median, so the recommendation no longer depends on the order candidates are listed in the config. Before, near-tie durations were compared pair by pair (10 vs 11 vs 12 minutes: each neighbour a tie, the ends not), which together with the speed tie-breaker formed a cycle.
- `plan` only suggests redeeming a reset credit (`redeem`, or running below the floor as `credit_low`) when the usable credits cover every blocking window. Before, a credit that covered one of two exhausted windows was suggested, and redeeming it left the candidate blocked.
- MCP `dispatch_scores` no longer returns the raw ledger records next to the summary. With a few hundred records the result grew past what an MCP client accepts in one tool result; `modelpace scores --format json` still prints them.
- The dashboard no longer shows instances that are disabled in the policy (`enabled: false`) or in the snapshot: their quota cards, pool entries and decision-audit rows are hidden, matching `plan`, which already skips them.
- Test fix: the MCP subprocess tests now kill the server in `finally`, so a failing assertion no longer leaves `node --test test/cli-mcp.test.mjs` hanging.

## 0.1.0

First public release (renamed from `t3-dispatch` to `modelpace`).

- `plan`: quota-gated dispatch recommendation with Even Pace, reset credits and quality × speed ranking; `--now ISO` replays a saved snapshot at a fixed instant.
- Built-in default policy for official T3 Code instance ids (`codex`, `claudeAgent`, `antigravity`); multi-account setups live in `examples/multi-account.config.json`.
- `record` / `scores`: JSONL acceptance ledger with Beta posterior pass rates; `plan` returns a ready-to-copy `recommended.executor`. Default ledger: `$XDG_DATA_HOME/modelpace/scores.jsonl`.
- `speed` / `dashboard` / `serve`: local Speed leaderboard from session logs and a self-contained HTML dashboard.
- `--t3-auto`: reads quota from the local T3 Code through a 2-minute `orchestration:read` session that is always revoked.
- Zero-dependency MCP server (`modelpace-mcp`) with `dispatch_plan`, `dispatch_record`, `dispatch_scores`, `dispatch_speed`.
- Agent entry points: `AGENTS.md` (install, validate/plan/record loop, MCP setup for Claude Code and Codex, privacy, troubleshooting), `llms.txt`, an Agent Skills `SKILL.md`, `examples/record.example.json`, MCP tool descriptions written for agents, and fix hints in CLI errors and `plan` reasons. Commands marked `<!-- docs-test -->` in the docs are executed by the tests.
- Experimental Agent Plugins package in `plugin/` (repository only, not in the npm package).
