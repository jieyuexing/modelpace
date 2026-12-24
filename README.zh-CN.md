# modelpace

**零配置本机 AI 编码速度榜与缓存命中率面板（Claude Code · Codex · OpenCode · Antigravity 通用）——并为 T3 Code 提供 Even Pace 多模型额度配速派发。**

> **非官方社区工具（Unofficial）** — 零运行时依赖（Node.js >= 22 ESM），对本机日志只读、不碰凭据文件。与 T3 Tools Inc. 无隶属或官方背书关系。

[English README](./README.md) · [Agent 指南（`AGENTS.md`）](./AGENTS.md) · [字段规范](./docs/SCHEMA.md) · [Skill](./skills/modelpace/SKILL.md)

![modelpace 速度榜面板：展示 Antigravity、Codex、Claude Code 的实测中位 tok/s、短请求耗时、请求数、缓存命中率与派发通过率](docs/images/speed-leaderboard.png)

<sub>由 `modelpace speed --format html` 用脱敏示例数据渲染；内置 1200px @2x PNG 一键分享图与中英文切换。</sub>

## 它做什么

1. **本机实测速度榜与缓存命中率（无需 T3 Code，直接可用）**：只读扫描本机已有的会话日志（`~/.claude/projects`、`~/.codex/sessions`、OpenCode SQLite、Antigravity），算出每款模型在你这台机器上的真实输出速度（`tok/s`）与提示词缓存命中率（`cacheHitRate`），一键导出带 PNG 分享图的单文件 HTML 面板。
2. **Even Pace 额度配速与贝叶斯验收评分（面向 T3 Code / 多账号派发）**：Agent 调用 `delegate_task` 之前，读取 T3 Code 实时额度（Even Pace、重置卡），优先选在你历史验收里真正通过的模型，打印可直接使用的派发目标。它只给建议，真正开工的还是你的 Agent。

## 交给你的 Agent

把下面这段粘给 Claude Code、Codex、T3 Code 或任何 coding agent：

```text
帮我装好 modelpace。先读 https://github.com/jieyuexing/modelpace 的 AGENTS.md（或克隆后的本地副本），克隆仓库并用 AGENTS.md 里的离线回放确认能跑（在临时目录里跑，演示记录不要写进我真正的账本），把它的 MCP Server 注册到当前客户端；之后每次 delegate_task 前调用 dispatch_plan，我验收通过后调用 dispatch_record。用 --t3-auto 之前先问我。
```

Agent 也可以直接从 [AGENTS.md](./AGENTS.md)（安装、命令、MCP 工具、隐私、排错，英文）、[llms.txt](./llms.txt)（索引）和 [skills/modelpace/SKILL.md](./skills/modelpace/SKILL.md) 开始。

## 10 秒上手（免配置，不依赖 T3 Code）

需要 Node.js 22 及以上，无需构建，零依赖：

```bash
# 只读扫描本机 Claude Code / Codex / OpenCode 日志，打印近 30 天速度与缓存命中率榜
npx github:jieyuexing/modelpace speed --days 30

# 或导出一份带一键 2x PNG 分享图的自包含 HTML 面板
npx github:jieyuexing/modelpace speed --days 30 --format html --out speed.html
```

也可以克隆后本地运行：

```bash
git clone https://github.com/jieyuexing/modelpace.git
cd modelpace
node ./bin/modelpace.mjs speed --days 30
```

下文示例都用检出目录的写法 `node ./bin/modelpace.mjs`；不克隆时可换成 `npx github:jieyuexing/modelpace`（发布 npm 后可用 `npx modelpace`）。

## 快速开始

<!-- docs-test expect: 建议动作: run -->
```bash
# 用固定时刻回放一份已保存的快照（--now 让示例可复现）
node ./bin/modelpace.mjs plan \
  --snapshot examples/sample-snapshot.json \
  --now 2026-11-23T07:05:00Z \
  --task slice \
  --lang zh
```

快照超过 15 分钟会得到 `refresh`，所以保存的文件只有在 `--now` 接近其 `observedAt` 时才有意义。连实时的 T3 Code 则无需固定时间：

```bash
# 零配置：自动发现本机 T3 Code（见下文「连接 T3 Code」）
node ./bin/modelpace.mjs plan --t3-auto --task slice

# 或显式指定 T3 服务
node ./bin/modelpace.mjs plan --t3-origin http://127.0.0.1:3773 --t3-token "$T3_TOKEN" --task long
```

### 策略

不传 `--config`（也没有 `MODELPACE_CONFIG`）时使用内置默认策略，`plan` 的文本输出会明确提示。它面向官方 T3 Code 的默认实例 id `codex`、`claudeAgent`、`antigravity`（一种 driver 一个实例），有 `worker`、`heavy`、`review` 三个槽位；快照里没有的实例对应的候选会被跳过。

要调整模型、优先级、阈值，或加入多个账号（多个 Codex / Antigravity 订阅、自定义实例 id），从内置策略或示例出发：

<!-- docs-test expect: Valid dispatch policy -->
```bash
node ./bin/modelpace.mjs init --out dispatch.config.json
node ./bin/modelpace.mjs validate --config dispatch.config.json
```

`examples/multi-account.config.json`（配 `examples/multi-account.snapshot.json`）演示了双 Antigravity 订阅加 Codex、Claude 的组合。全部字段见 [docs/SCHEMA.md](./docs/SCHEMA.md)（英文）。

### 派发前对照本地 Skill 副本

名称相同的 Skill 可能带着不同的脚本。在仓库根运行下面的离线示例，用随仓提供的 Skill 对照指定目录，即使副本不存在也能运行。

<!-- docs-test expect: "skillChecks" -->
```bash
node ./bin/modelpace.mjs plan --snapshot examples/sample-snapshot.json --now 2026-11-23T07:05:00Z --task slice \
  --skill-ref skills/modelpace --skill-copy codex=.agents/skills/modelpace \
  --skill-copy claudeAgent=.claude/skills/modelpace --format json
```

在 `skillChecks` 中查看目标实例。副本缺失会显示 `unknown`，`match` 只说明文件一致。还需确认提供方实际选中的路径和调用权限。这项检查仅在命令行显式开启，保留原派发建议。只传入可信的 Skill 目录。详见[检查范围与限制](docs/SCHEMA.md#skill-copy-checks)。

### 记录验收结果

`plan` 只给建议，真正派发的是调用 `delegate_task` 的 Agent。独立验证结果之后再记录，之后的 `plan` 才会偏向真正通过的模型：

<!-- docs-test expect: Recorded codex/gpt-5.3-codex/high/default/local -->
```bash
node ./bin/modelpace.mjs plan --snapshot examples/sample-snapshot.json --now 2026-11-23T07:05:00Z --task slice --format json
# 把 decision.recommended.executor 抄进记录并补上 "site"；examples/record.example.json 是完整模板
node ./bin/modelpace.mjs record --json examples/record.example.json --scores demo-scores.jsonl
node ./bin/modelpace.mjs scores --scores demo-scores.jsonl
```

示例记录是假的，`demo-scores.jsonl` 只是演示用账本，用完请删除；不带 `--scores` 时记录会写进你真正的账本（见下）。

账本默认在 `$XDG_DATA_HOME/modelpace/scores.jsonl`（`~/.local/share/modelpace/scores.jsonl`；Windows 为 `%LOCALAPPDATA%\modelpace\scores.jsonl`），可用 `--scores FILE` 或 `MODELPACE_SCORES` 改。`record` 新建缺失目录时权限为 0700、账本文件 0600，不改已存在目录的权限。Agent 可参照 [skills/modelpace/SKILL.md](./skills/modelpace/SKILL.md)。没跑完的任务可用可选字段 `outcome`（`completed`、`failed`、`interrupted`、`cancelled`）与 `abortReason`（`quota`、`stall`、`timeout`、`error`、`user`、`other`）记录；`cancelled` 会显示但不计入通过率分母。可选字段 `executedModel`（如从 `task_status` 抄来）会在写入时经 `scoring.aliases.model` 归一后与 `executor.model` 核对，不一致时照常写入并给出警告。同一执行身份、同一任务有 5 条成功记录后，候选变为 `qualified`；记录字段与身份规则见 [docs/SCHEMA.md](./docs/SCHEMA.md)。

拆分多条 lane 时，每条 lane 派发前各自 `plan`、在运行记录里记下实跑的 `provider`/`model`/`effort`，验收后逐条 `record`（有 `executedModel` 就带上）。无人值守长跑前先与用户约定停线，写进 `weeklyMinRemainingPercent`、`defaultMinRemainingPercent`、`longTaskMinRemainingPercent`，`plan` 返回 `pause` 即停止开新 lane；是否使用付费额度由用户决定，modelpace 不代决。

### 比较执行与评分组合

用上面的演示账本查看成功、首过、返工次数，以及耗时和额度的中位数与覆盖数。首过要求验收成功、标记首过且零返工。标记首过又有返工的记录单列提示。报表按任务类型、经别名归一的执行身份和账本中的原始 `scorer` 标签分组。`orchestrator` 这类标签表示账本记下的评分角色，确认独立评审者的身份需要另有依据。

<!-- docs-test expect: 评分标签 "orchestrator" -->
```bash
node ./bin/modelpace.mjs scores --by-pair --scores demo-scores.jsonl --lang zh
```

报表按账本记录计数，取消记录单独列出。文本列明测量覆盖与缺失数量，额度单位为百分点。可用 `--config FILE` 指定执行身份别名和样本门槛，或用 `--format json` 读取汇总字段。统计口径见[字段说明](docs/SCHEMA.md#scores-by-pair-cli)。

### 连接 T3 Code

`--t3-auto` 会运行本机 T3 CLI（`t3 auth session issue --scope orchestration:read --ttl 2m --label modelpace`），用该令牌读取 `server.getConfig`，并在 `finally` 中吊销会话。默认关闭刷新，只读取一次 `server.getConfig`；显式传入 `--t3-refresh-timeout <秒>`（或 MCP `t3RefreshTimeoutSeconds`、环境变量 `MODELPACE_T3_REFRESH_TIMEOUT`，默认 `0` 关闭）且值大于 0 时才开启刷新：若所有启用实例的 `usageLimits.checkedAt` 都未超过 `pacing.maxSnapshotAgeMinutes`（默认 15 分钟），不发额度刷新 RPC；如有启用实例额度缺失或过期，会为这些实例调用 `server.refreshProviders`——触发 T3 去探测对应提供方（Antigravity 每个号会起一次官方 CLI）——并轮询 `server.getConfig`，最长阻塞时间等于给定秒数（全部变新、或至少一个变新后 10 秒内无新目标变新时提前结束；刷新或轮询出错、超时则返回最后一次成功读到的配置由决策核照常降级）。会话最长 2 分钟，只能读取编排状态，不能开终端或写文件。它按命令显式开启（`--t3-auto` 或 `MODELPACE_AUTO=1`）；不想用就改用 `--snapshot`，或 `--t3-origin` 加自己的令牌。每次 `plan --t3-auto` 签发一次会话；`dashboard` 还会扫描本机会话日志算 Speed；`serve` 在页面打开期间每 15 秒重跑一遍完整加载，所以 `serve --t3-auto` 每 15 秒签发并吊销一次会话。

在线计划还会在同一条 T3 连接上尝试读取一次 CPU 和内存。本机繁忙时，计划会提示可考虑在哪台较空闲的机器上跑构建或全量测试。用 `--machines FILE|-` 或 MCP 的 `machines` 参数传入 `t3_environment_read` 结果的 JSON 数组。账号建议仍按额度来源机器的数据计算。详见 [机器忙闲提示](./docs/SCHEMA.md#machine-load-hints)。

令牌建议走 `MODELPACE_TOKEN` 或 `--t3-token-cmd`，不要用命令行参数 `--t3-token`（进程列表可见）。

## 核心特性

- **零外部运行时依赖**：纯 Node.js ESM（`>= 22.0.0`），仅使用内置 `node:*`、全局 `fetch` 与 `WebSocket`，无需 `node_modules`。
- **直连 T3 WebSocket RPC**：通过 `/api/auth/websocket-ticket` 与 `/ws?orchestrationProtocol=2` 实时拉取 `server.getConfig`（`usageLimits` 与 `usageLimitSources`），支持显式 `bearer` 或外部 `tokenCommand`，绝不直接读取任何凭据缓存文件。
- **统一快照 `UsageSnapshot v2`**：规整 Codex、Claude、Gemini / Antigravity（多实例及 `gemini`/`carbon`/`argon`/`3p` 池隔离）、Grok、OpenCode 与按量付费 API 预算。
- **Even Pace 与重置卡门控**：
  - 长周期窗口对比 `effectiveRemainingPercent` 与 `remainingTimePercent`。
  - 支持短窗突发上限（`shortWindowMaxUsedPercent`）与副号泄洪阈值（`maxShortUsedPercent`）。
  - 支持 Codex（`codexRateLimits`）与 Claude（`claudeSession`、`claudeWeekly`、`claudeFable`、`claudeFull`）重置卡覆盖、持卡节奏与临近自然重置跳过逻辑。
- **质量 × 速度融合排序**：
  - 精确 Beta(1, 1) 后验通过率与 90% 置信区间（Lanczos log-Gamma + 续分数）。
  - 区分 `qualified`、`trial`（冷启动不拦截）与 `below_threshold`（支持 `demote` / `strict` / `advisory`）。
  - 达标模型按成功任务耗时中位数升序，在容差范围内按 Speed `longRate`（tok/s）与 Even Pace 富余度决胜。
- **本机 Speed 排行**：只读解析自己的会话日志（Claude Code、Codex、OpenCode，以及 Antigravity / Gemini 的通用事件格式）测出真实输出速度；稀疏对数直方图（桶比 1.02，中位数误差 ≤ 1%）、增量缓存，并作为 `plan` 的决胜因子。
- **零配置连接 T3**（`--t3-auto`）：自动发现本机 T3 Code，经官方 `auth session issue` 签发 2 分钟、仅含 `orchestration:read` 的会话，默认只读取一次 `server.getConfig`，用完必定吊销；可选 `--t3-refresh-timeout <秒>`（或 `MODELPACE_T3_REFRESH_TIMEOUT`，默认关闭）显式开启过期刷新，触发 T3 探测各提供方（Antigravity 每个号会起一次官方 CLI），最长阻塞时间等于给定秒数（数据新鲜时不调用额度刷新），不读取任何凭据文件。
- **自包含仪表盘**：单文件 HTML（无 CDN、明暗主题、EN/ZH 切换），含额度与 Even Pace、速度排行及一键分享图（1200px @2x PNG）、验收评分与派发审计。
- **CLI 与零依赖 MCP Server**：
  - `modelpace`（`plan`、`record`、`scores`、`speed`、`dashboard`、`serve`、`validate`、`init`，支持 `--lang en|zh` 与 `--format`）
  - `modelpace-mcp`（标准 stdio JSON-RPC 2.0 MCP Server，提供 `dispatch_plan`、`dispatch_record`、`dispatch_scores`、`dispatch_speed`）
- **实验性 T3 插件**（`plugin/`，仅在仓库内）：见下文「T3 插件」。

## Speed 与仪表盘

```bash
# 本机速度排行（text | json | html | png）
node ./bin/modelpace.mjs speed --days 30
node ./bin/modelpace.mjs speed --format html --out speed.html

# 不开浏览器直接出 1200px @2x 分享图（需要 Chrome 或 Chromium，可用 MODELPACE_CHROME 指定）
node ./bin/modelpace.mjs speed --days 7 --format png --lang zh --out speed.png
# 读本机 T3 Code 的用量（含它读得到的全部通道，如 Antigravity、Pi），可指定任意时段；需 T3 Code 在运行，且其用量摘要带单次请求速度（t3code-cn 有；没有时报 T3_NO_REQUEST_SPEED，改用默认的 --source local）
node ./bin/modelpace.mjs speed --source t3 --since 2026-12-01 --until 2026-12-07 --format png --lang zh --hide pi/ --out speed.png

# 零配置：连本机 T3 规划，并把实测速度并入决策
node ./bin/modelpace.mjs plan --t3-auto --speed-scan --task slice

# 自包含 HTML 仪表盘，或本机实时服务
node ./bin/modelpace.mjs dashboard --t3-auto --scores dispatch-scores.jsonl --out dashboard.html
node ./bin/modelpace.mjs serve --t3-auto --scores dispatch-scores.jsonl --port 8787
```

口径（单次请求）：输出 token ÷ 墙钟耗时，仅统计输出 ≥ 100 token 且 0.5 秒 < 耗时 < 900 秒的请求。主指标是输出 ≥ 1000 token 请求的 tok/s 中位数；长请求少于 20 次的行标「样本少」，不参与 `plan` 决胜。「派发通过」列与验收评分共用同一成功公式。

单请求 tok/s 与端到端 `delegate_task` 墙钟耗时不同：高频短切片委派的端到端中位耗时通常在 2–6 分钟，而重型长程交付跨越多次工具调用与核验可达 15–20 分钟以上；因此 `plan` 先按账本任务耗时中位数排序，只在耗时相近时用 Speed 决胜。当会话日志带有输入与缓存字段时（Claude Code、Codex 或通用事件），`speed` 还会额外聚合可选的 `cacheHitRate`（`cachedInputTokens / inputTokens`，范围 `0..1`，文本表在有样本时展示 `cache=` 列），仅作额度消耗效率观测，不改 `plan` 排序权重。

数据源（全部只读、路径均可覆盖）：`MODELPACE_CLAUDE_DIR`（默认 `~/.claude/projects`）、`MODELPACE_CODEX_DIR`（`~/.codex/sessions`）、`MODELPACE_OPENCODE_DB`（`~/.local/share/opencode/opencode.db`，需要 `node:sqlite`）、`MODELPACE_ANTIGRAVITY_PATHS`（默认 `~/.gemini/antigravity`，JSONL 文件或含 `speed_events` 表的 SQLite，每请求一条 `{ model, outputTokens, startedAt, endedAt }`）。`MODELPACE_SPEED_CACHE` 指定增量缓存位置（默认 `~/.cache/modelpace/speed-cache.json`）。

`--t3-auto` / `MODELPACE_AUTO=1` 依次找 `MODELPACE_T3_BIN`、`PATH` 中的 `t3`、macOS 上 bundle id 为 `com.t3tools.t3code` 的应用；服务 origin 取自 `T3CODE_HOME`（默认 `~/.t3`）下运行中服务的 `userdata/server-runtime.json`，或 `MODELPACE_ORIGIN`。

仪表盘是纯函数：`renderDashboardHtml({ decision, snapshot, scoresSummary, speedRanking, options })` 返回 HTML 字符串，也可直接用于 T3 Code 的 `html_render`。

## T3 插件（实验性）

`plugin/` 是 Agent Plugins 1.0 包，只适用于实现了它所声明的插件宿主扩展（扩展命名空间 `com.jieyuexing.t3code`）的 T3 Code 构建；官方 T3 Code 发行版没有插件宿主，装了也不起作用。它不在 npm 包里，需从检出目录使用（复用 `../src` 的引擎）：侧栏视图 `dashboard`、只读服务 `dispatch.plan`、`dispatch.scores`、`dispatch.speed`，以及本机 T3 连接、快照、配置、评分文件、速度窗口等设置项。

## MCP 集成

MCP Server 走 stdio。在你的 Agent 所用的客户端里注册，路径写检出目录的绝对路径（T3 Code 自己拉起 Claude 和 Codex，并且按其源码会加载它们的常规设置——Claude 的 user、project、local 三级设置与 Codex 的 `config.toml`，除非某个供应商实例单独指定了 home 目录——所以没有单独的 T3 Code MCP 设置；这是读源码得出的，没有实际运行）：

```bash
# Claude Code
claude mcp add modelpace -- node /absolute/path/to/modelpace/bin/modelpace-mcp.mjs
# Codex CLI
codex mcp add modelpace -- node /absolute/path/to/modelpace/bin/modelpace-mcp.mjs
```

以上默认不访问额度。要让服务读取本机 T3 Code 的额度（2 分钟、仅 `orchestration:read` 的会话，见「连接 T3 Code」），Claude Code 在名字后加 `-e MODELPACE_AUTO=1`，Codex 加 `--env MODELPACE_AUTO=1`。

Codex 的 `~/.codex/config.toml`（`env` 表即开启 `--t3-auto`，不想访问额度就删掉）：

```toml
[mcp_servers.modelpace]
command = "node"
args = ["/absolute/path/to/modelpace/bin/modelpace-mcp.mjs"]

[mcp_servers.modelpace.env]
MODELPACE_AUTO = "1"
```

其他 MCP 客户端（JSON；`MODELPACE_AUTO` 即开启 `--t3-auto`，不想访问额度就删掉）：

```json
{
  "mcpServers": {
    "modelpace": {
      "command": "node",
      "args": ["/absolute/path/to/modelpace/bin/modelpace-mcp.mjs"],
      "env": {
        "MODELPACE_CONFIG": "/path/to/dispatch.config.json",
        "MODELPACE_SCORES": "/path/to/dispatch-scores.jsonl",
        "MODELPACE_AUTO": "1"
      }
    }
  }
}
```

发布到 npm 后，把 `node /absolute/path/.../modelpace-mcp.mjs` 换成 `npx -y -p modelpace modelpace-mcp`：包名是 `modelpace`，`modelpace-mcp` 只是它的第二个可执行名，直接写 `npx -y modelpace-mcp` 会去找另一个包。配置与账本都可省略（用内置策略与默认账本）；去掉 `MODELPACE_AUTO` 即不访问额度。提供的工具：`dispatch_plan`、`dispatch_record`、`dispatch_scores`、`dispatch_speed`，入参与返回见 [AGENTS.md](./AGENTS.md)。

## 运行测试

```bash
node --test test/*.test.mjs
```

## 许可证

[MIT](./LICENSE)
