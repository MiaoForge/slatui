# slatui (`slt`) 技术架构与数据设计规范

本文档配套 [PRD-zh.md](./PRD-zh.md)（v0.3 多领域双视角版）与 [AI-DESIGN-zh.md](./AI-DESIGN-zh.md)，定义 `slatui` 的工程架构、运行与打包策略、完整 SQLite Schema、会议同步引擎、透明 TUI 渲染架构以及 Linux / Hyprland 集成契约。

---

## 1. 核心技术栈与关键选型

| 层级 | 选型 | 理由 |
| :--- | :--- | :--- |
| 运行时与打包 | **Bun** | 原生高性能 `bun:sqlite`、内置 TypeScript/JSX、`Bun.stringWidth` 精准计算 CJK 宽度、支持 `bun build --compile` 单二进制发布 |
| TUI 框架 | **OpenTUI (`@opentui/react` + `@opentui/core`)** | Zig + Yoga Flexbox 高性能渲染、原生支持透明终端背景与内置 `@opentui/react/test-utils` 无头测试 |
| 持久化 | **`bun:sqlite` (WAL 模式)** | 零外部进程依赖、多进程并发安全读写、内置递归 CTE 与事务 |
| 配置与外部数据解析 | **TOML (`Bun.TOML`) + YAML (`yaml`)** | `config.toml` 与 `conferences.toml` 人类可读；`yaml` 解析 `ccf-ddl` 的 `allconf.yml` |
| AI 编排与校验 | **Vercel AI SDK + Zod** | 统一云端模型与本地 OpenAI 兼容端点（llama.cpp / vLLM / Ollama），强类型结构化输出 |

---

## 2. 运行模式与打包分发策略（开发 vs. 日常安装）

采用**“开发态 Bun 直跑 + 使用/分发态单二进制编译”**双轨策略：

1. **开发阶段**：使用 `bun run` + `bun test` + `bun run check`，零编译等待。
2. **日常安装与分发阶段**：通过 [scripts/build.ts](../scripts/build.ts) 执行 `bun build --compile` 生成独立可执行文件 `slt`（`bun run install:bin` 安装到 `~/.local/bin/slt`）。
   - **核心优势**：`systemd --user` timer、Waybar、Hyprland 快捷键调用 `~/.local/bin/slt` 时，**完全免疫 non-interactive shell 找不到 `bun` 的 PATH 问题**。
   - **Linux glibc 编译优化**：编译脚本注入 `define: { "process.env.OPENTUI_LIBC": JSON.stringify("glibc") }`。
   - **开源分发合规注意**：OpenTUI 默认 native 库包含 LGPL-2.1 许可的 FFmpeg 组件，若公开分发预编译二进制，需随 Release 附带 `LICENSE-FFMPEG` 与源码声明。

### 双轨兼容的 2 条架构铁律

1. **零源码目录磁盘依赖**：SQL 迁移脚本与桌面集成模板（systemd / Waybar / Hyprland）全部静态内联为 TypeScript 模块，禁止通过 `import.meta.dir` 读取散落磁盘文件。
2. **严格按子命令动态 `import()` 懒加载**：
   - `src/cli/index.ts` 仅负责参数解析与子命令分发，**顶层禁止引入 `@opentui/*` 或 AI SDK**。
   - `slt waybar` / `slt notify` / `slt add` / `slt ls` / `slt show` / `slt mv` / `slt done` / `slt doctor` 仅加载 `src/core`（纯 `bun:sqlite`），保证毫秒级冷启动。
   - 仅启动交互式 TUI 时动态加载 `src/tui`，仅调用 AI 功能时动态加载 `src/ai`。

---

## 3. 目录结构与模块边界

依赖方向严格单向：`src/cli` / `src/tui` / `src/sync` / `src/ai` / `src/integrations` → `src/core` → `src/config`。`src/core` 永不反向依赖 TUI、AI 或桌面 shell 命令。

```text
slatui/
├── AGENTS.md
├── docs/
│   ├── PRD-zh.md
│   └── ARCHITECTURE-zh.md
├── scripts/
│   └── build.ts                # bun build --compile 脚本（glibc / musl，支持 --install）
├── src/
│   ├── cli/
│   │   ├── index.ts            # 极薄入口：参数解析 + 动态路由（禁止顶层 import TUI/AI）
│   │   ├── parser.ts           # 行内速记解析（#kind @area/proj !prio due: defer: ref: +weekly）
│   │   └── commands/           # add / ls / show / mv / done / undo / sync / conf / notify / waybar / report / export / ingest / triage / init-desktop
│   ├── config/
│   │   ├── paths.ts            # XDG 路径解析 + SLATUI_* 环境变量覆盖
│   │   ├── schema.ts           # config.toml（含 areas / kinds / ui / keybindings / sync / ai）与 conferences.toml 的 Zod Schema
│   │   └── loader.ts           # 配置读取与默认值合并
│   ├── core/
│   │   ├── db.ts               # bun:sqlite 连接工厂（WAL / busy_timeout / foreign_keys / data_version）
│   │   ├── migrations/         # 静态内联版本化 SQL 迁移数组
│   │   ├── types.ts            # 领域模型类型定义
│   │   ├── card-yaml.ts        # 单卡 YAML v1 导出/校验/写回与 computeCardRevision
│   │   ├── write-plan.ts       # 纯领域统一写入计划、引用/依赖/版本校验与原子执行器
│   │   ├── repos/
│   │   │   ├── nodes.ts        # Area/Project/Stage/Task CRUD、递归树查询、Board 双视角查询、延后过滤、周期滚动、归档与 Undo
│   │   │   ├── checklists.ts   # 子清单管理与完成率汇总
│   │   │   ├── deps.ts         # 内部阻塞依赖与 DFS 防环校验
│   │   │   ├── conferences.ts  # 会议库查询、关注列表与变更日志
│   │   │   ├── milestones.ts   # 跨领域硬 DDL、项目绑定会议、`locked` 保护与改投（Re-target）
│   │   │   ├── inbox.ts        # AI 草稿箱 CRUD、`write_plan` v1 解析与事务入库
│   │   │   ├── draft-batch.ts  # 拆解/Inbox 批次快照（含多目标 `befores` 与新增依赖边 `deps` 精准撤销）
│   │   │   ├── activity.ts     # 状态变更流水（周报聚合与单步撤销）
│   │   │   └── notifications.ts# 提醒窗口判定与防重表
│   │   └── services/
│   │       ├── query.ts        # `TaskQueryPlan` 预校验/编译、`answer_fields`/`remaining_after`、`[start, before)`/`next_hours` 与终态输出
│   │       ├── report.ts       # 按 Area / Project 分组的 Markdown 组会周报与全量导出
│   │       └── time.ts         # AoE / UTC±N 时区解析、相对时间与周期递增（daily/weekly/monthly/yearly）
│   ├── sync/
│   │   ├── types.ts            # 统一外部信号源 Feed 接口（预留后续 GitHub / .ics 扩展）
│   │   ├── ccfddl.ts           # allconf.yml 拉取（ETag 缓存）与标准化解析
│   │   ├── custom.ts           # conferences.toml 加载与标准化
│   │   └── engine.ts           # 快照入库、关注会议 Diff 检测、未锁定项目里程碑自动更新
│   ├── ai/
│   │   ├── router.ts           # Provider 工厂与继承式隐私路由（节点 > 项目 > Area > 全局）
│   │   ├── context.ts          # 精简 Areas/Projects/Stages/WatchedConfs 骨架构造
│   │   ├── schemas.ts          # Decompose / Ingest / Triage 的 Zod 契约
│   │   └── runner.ts           # Structured Output + 本地模型 JSON 提取/单次纠错兜底
│   ├── integrations/
│   │   ├── open.ts             # xdg-open 非阻塞外链打开封装
│   │   ├── waybar.ts           # Waybar JSON 生成
│   │   ├── notify.ts           # notify-send 封装
│   │   └── templates.ts        # systemd user service/timer、Waybar、Hyprland Scratchpad 内联模板
│   └── tui/
│       ├── index.tsx           # OpenTUI renderer 启动与 DB 生命周期清理
│       ├── App.tsx             # 可独立单测的根组件（接收注入的 Database）
│       ├── theme.ts            # Catppuccin Mocha 调色板 + 透明画布开关
│       ├── state/              # 双视角 Board 模型、CJK 宽度截断、WAL data_version 热刷新 Hook
│       ├── components/         # TopBar, BottomBar, TaskCard, ProgressBar
│       ├── views/              # BoardView (Area/Status + 3档断点), TreeView (65/35), RadarView (3区), InboxView (36/64)
│       └── overlays/           # CommandPaletteOverlay, ConfigOverlay, DetailOverlay, AiDecomposeOverlay, FuzzyJumpOverlay, ScopeOverlay, ConfBrowserOverlay, HelpOverlay
└── tests/
    ├── core/                   # 内存/临时 SQLite 仓库、防环、延后、4档周期、改投、Undo 测试
    ├── sync/                   # ccf-ddl YAML fixture、AoE 时区、Diff 变更检测测试
    ├── cli/                    # 行内语法解析与子命令端到端测试
    ├── tui/                    # 基于 @opentui/react/test-utils 的无头渲染与按键测试
    └── ai/                     # 按领域隐私路由与畸形 JSON 重试兜底测试
```

---

## 4. XDG 路径与配置文件规范

严格遵守 XDG Base Directory 规范，全部支持环境变量覆盖以保证测试隔离：

| 用途 | 默认路径 | 覆盖环境变量 |
| :--- | :--- | :--- |
| 主配置 | `~/.config/slatui/config.toml` | `SLATUI_CONFIG` |
| 自定义会议/硬节点源 | `~/.config/slatui/conferences.toml` | `SLATUI_CUSTOM_CONFS` |
| SQLite 数据库 | `~/.local/share/slatui/slatui.db` | `SLATUI_DATA_DIR` |
| 同步缓存（ETag / 原始快照） | `~/.cache/slatui/` | `SLATUI_CACHE_DIR` |

### `config.toml` 示例（v0.3 多领域配置）

```toml
[general]
timezone = "local"               # 默认使用本机时区
default_area = "research"        # 未指定 Area 时默认归属
archive_done_after_days = 14     # Done 超过 14 天可自动归档（0 表示仅手动归档）

[ui]
theme = "catppuccin-mocha"
transparent = true               # 默认透明主画布，透出 Hyprland 毛玻璃模糊
default_board_group = "area"     # "area"（Research|OSS|Life）或 "status"（Backlog|WIP|Wait|Done）
board_wide_cols = 130
board_medium_cols = 90

# 可自由增删、改名和调整顺序的顶级领域
[[areas]]
key = "research"
label = "Research"
short = "RES"
color = "#cba6f7"                # mauve
default_privacy = "private"

[[areas]]
key = "oss"
label = "OSS"
short = "OSS"
color = "#74c7ec"                # sapphire
default_privacy = "public"

[[areas]]
key = "life"
label = "Life"
short = "LIFE"
color = "#a6e3a1"                # green
default_privacy = "private"

# 可扩展任务类型（未命中配置的类型也允许使用，按默认配色展示）
[kinds]
paper   = { color = "#cba6f7" }
exp     = { color = "#74c7ec" }
meet    = { color = "#f9e2af" }
read    = { color = "#b4befe" }
pr      = { color = "#89b4fa" }
issue   = { color = "#fab387" }
review  = { color = "#f5c2e7" }
release = { color = "#94e2d5" }
code    = { color = "#89b4fa" }
doc     = { color = "#bac2de" }
errand  = { color = "#a6e3a1" }
finance = { color = "#f9e2af" }
health  = { color = "#f38ba8" }
trip    = { color = "#94e2d5" }
misc    = { color = "#a6adc8" }

[sync]
ccfddl_url = "https://ccfddl.com/conference/allconf.yml"
auto_sync_interval_hours = 24
ai_conference_lookup = true
notify_on_conf_change = true

[notifications]
ddl_windows = ["7d", "3d", "24h"]
meeting_windows = ["15m"]
critical_within_hours = 24

[waybar]
areas = ["all"]                  # 默认聚合全领域最紧急项；也可配为 ["research", "life"]

[ai]
default_privacy = "private"      # 兜底安全策略（详见 AI-DESIGN-zh.md）
default_private_profile = "qwen-local"
default_cloud_profile = "kimi"
cli_write_mode = "confirm"       # confirm | smart | inbox

[ai.profiles.qwen-local]
protocol = "openai-compatible"
trust = "private"
base_url = "http://127.0.0.1:8080/v1"
model = "qwen4-35b"

[ai.profiles.kimi]
protocol = "openai-compatible"   # 若走 Anthropic 兼容端点可改 "anthropic"
trust = "cloud"
base_url = "https://api.moonshot.cn/v1"
model = "kimi-k2.5"
api_key_env = "MOONSHOT_API_KEY"

[ai.profiles.claude]
protocol = "anthropic"
trust = "cloud"
model = "claude-sonnet-4-5"
api_key_env = "ANTHROPIC_API_KEY"
```

---

## 5. SQLite 数据库设计（WAL + v0.3 完整 Schema）

每次打开文件型连接必须执行：

```sql
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
```

### 5.1 核心表 DDL

```sql
-- 0. 迁移版本记录
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

-- 1. 节点统一表（Area -> Project -> Stage -> Task）
-- 约束：
--   - 仅 node_type = 'task' 上 Board；子步骤放 checklists；
--   - area_key 标识所属领域（如 research / oss / life），支持无 Project 的独立任务；
--   - kind 不做死枚举 CHECK，便于多领域自由扩展。
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,                           -- UUID
  seq_id INTEGER NOT NULL UNIQUE,                -- 自增短号 (#12)
  area_key TEXT NOT NULL DEFAULT 'research',     -- 归属领域 key（对应 config.toml [[areas]]）
  parent_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
  node_type TEXT NOT NULL CHECK (node_type IN ('project', 'stage', 'task')),
  slug TEXT UNIQUE,                              -- 主要用于 project（如 cvpr27 / llvm / slatui）
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'misc',             -- 开放任务类型：exp / paper / pr / issue / errand / finance ...
  status TEXT NOT NULL DEFAULT 'backlog' CHECK (status IN ('backlog', 'in_progress', 'waiting', 'done')),
  priority TEXT NOT NULL DEFAULT 'med' CHECK (priority IN ('low', 'med', 'high', 'urgent')),
  privacy TEXT NOT NULL DEFAULT 'private' CHECK (privacy IN ('private', 'public')),
  external_ref TEXT,                             -- 外部引用（如 llvm/llvm-project#91240, exp-run-042）
  blocker_note TEXT,                             -- 外部阻塞说明（如 "GPU queue" / "等 reviewer LGTM"）
  waiting_since TEXT,                            -- 切入 waiting 时的 UTC ISO8601
  defer_until TEXT,                              -- 稍后浮现时间 UTC ISO8601（未到点前折叠）
  due_at TEXT,                                   -- 截止时间 UTC ISO8601
  scheduled_at TEXT,                             -- 日程/会议开始时间 UTC ISO8601
  recurrence TEXT CHECK (recurrence IS NULL OR recurrence IN ('daily', 'weekly', 'monthly', 'yearly')),
  tags_json TEXT NOT NULL DEFAULT '[]',          -- JSON string[]
  links_json TEXT NOT NULL DEFAULT '[]',         -- JSON Array<{label, kind, target}>
  sort_order REAL NOT NULL DEFAULT 0,
  started_at TEXT,
  completed_at TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nodes_area ON nodes(area_key, node_type, archived_at);
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id);
CREATE INDEX IF NOT EXISTS idx_nodes_board ON nodes(node_type, archived_at, status, sort_order);
CREATE INDEX IF NOT EXISTS idx_nodes_due ON nodes(due_at) WHERE due_at IS NOT NULL AND archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_nodes_sched ON nodes(scheduled_at) WHERE scheduled_at IS NOT NULL AND archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_nodes_defer ON nodes(defer_until) WHERE defer_until IS NOT NULL AND archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_nodes_extref ON nodes(external_ref) WHERE external_ref IS NOT NULL;

-- 2. 卡片内子清单（不上 Board，卡片汇总为 done/total）
CREATE TABLE IF NOT EXISTS checklists (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  sort_order REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checklists_node ON checklists(node_id, sort_order);

-- 3. 卡片间内部阻塞依赖（多对多；写入前做 DFS 防环校验）
CREATE TABLE IF NOT EXISTS node_dependencies (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  blocker_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (node_id, blocker_id),
  CHECK (node_id != blocker_id)
);
CREATE INDEX IF NOT EXISTS idx_deps_blocker ON node_dependencies(blocker_id);

-- 4. 会议库缓存（ccf-ddl + conferences.toml 合并归一后的每届/每轮快照）
CREATE TABLE IF NOT EXISTS conference_catalog (
  id TEXT PRIMARY KEY,                           -- 稳定主键：{source}:{edition_id}:{round_key}
  source TEXT NOT NULL CHECK (source IN ('ccfddl', 'custom')),
  conf_key TEXT NOT NULL,                        -- 会议系列名大写，如 CVPR / SIGMOD
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sub TEXT NOT NULL DEFAULT '',                  -- CCF 领域：AI / CG / DB / SE / NW ...
  rank_ccf TEXT,                                 -- A / B / C / N
  rank_core TEXT,                                -- A* / A / B / C / N
  rank_thcpl TEXT,                               -- A / B / N
  year INTEGER NOT NULL,
  edition_id TEXT NOT NULL,                      -- 如 cvpr27
  round_key TEXT NOT NULL DEFAULT 'main',        -- 如 main / round-1 / round-2
  round_label TEXT NOT NULL DEFAULT '',          -- 原始 comment
  timezone TEXT NOT NULL DEFAULT 'AoE',          -- 原始时区串
  abstract_at TEXT,                              -- UTC ISO8601
  deadline_at TEXT,                              -- UTC ISO8601（TBD 时为 NULL）
  rebuttal_at TEXT,                              -- UTC ISO8601
  decision_at TEXT,                              -- UTC ISO8601
  is_tbd INTEGER NOT NULL DEFAULT 0 CHECK (is_tbd IN (0, 1)),
  date_text TEXT NOT NULL DEFAULT '',
  place TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  raw_hash TEXT NOT NULL,
  synced_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conf_key_year ON conference_catalog(conf_key, year DESC);
CREATE INDEX IF NOT EXISTS idx_conf_deadline ON conference_catalog(deadline_at) WHERE deadline_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_conf_sub_rank ON conference_catalog(sub, rank_ccf);

-- 5. 用户关注的会议系列（按系列关注，自动滚年）
CREATE TABLE IF NOT EXISTS conference_watches (
  conf_key TEXT PRIMARY KEY,
  notify_on_change INTEGER NOT NULL DEFAULT 1 CHECK (notify_on_change IN (0, 1)),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  created_at TEXT NOT NULL
);

-- 6. 关注会议变更记录（驱动 Radar [UPDATED] 角标与桌面推送）
CREATE TABLE IF NOT EXISTS conference_changes (
  id TEXT PRIMARY KEY,
  conf_key TEXT NOT NULL,
  catalog_id TEXT NOT NULL REFERENCES conference_catalog(id) ON DELETE CASCADE,
  change_type TEXT NOT NULL CHECK (change_type IN (
    'NEW_EDITION', 'TBD_RESOLVED', 'DEADLINE_MOVED', 'MILESTONE_ADDED'
  )),
  summary TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  acknowledged INTEGER NOT NULL DEFAULT 0 CHECK (acknowledged IN (0, 1)),
  detected_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conf_changes_unack ON conference_changes(acknowledged, detected_at DESC);

-- 7. 论文项目投稿目标与改投历史
CREATE TABLE IF NOT EXISTS project_submissions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  catalog_id TEXT REFERENCES conference_catalog(id) ON DELETE SET NULL,
  venue_label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'target' CHECK (status IN (
    'target', 'submitted', 'under_review', 'accepted', 'rejected', 'withdrawn'
  )),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_submissions_project ON project_submissions(project_id, is_active);

-- 8. 跨领域硬 DDL 与多阶段里程碑
-- 支持挂载在具体 project（论文投稿 / 开源发版）或直接挂载在 area（生活硬截止）
CREATE TABLE IF NOT EXISTS milestones (
  id TEXT PRIMARY KEY,
  area_key TEXT NOT NULL DEFAULT 'research',
  project_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
  submission_id TEXT REFERENCES project_submissions(id) ON DELETE CASCADE,
  venue TEXT NOT NULL DEFAULT '',                -- 会议/版本/事件标题，如 "CVPR '27" / "slatui v0.1" / "Apartment Lease"
  phase TEXT NOT NULL DEFAULT 'deadline' CHECK (phase IN (
    'abstract', 'full', 'rebuttal', 'decision', 'camera_ready', 'release', 'deadline', 'custom'
  )),
  label TEXT NOT NULL DEFAULT '',
  deadline_at TEXT NOT NULL,                     -- UTC ISO8601
  timezone TEXT NOT NULL DEFAULT 'local',
  source TEXT NOT NULL DEFAULT 'custom' CHECK (source IN ('conference', 'custom')),
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)), -- 1=用户手动修改，sync 不覆盖
  status TEXT NOT NULL DEFAULT 'upcoming' CHECK (status IN ('upcoming', 'done', 'missed', 'skipped')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_milestones_area ON milestones(area_key, status, deadline_at);
CREATE INDEX IF NOT EXISTS idx_milestones_project ON milestones(project_id, deadline_at);
CREATE INDEX IF NOT EXISTS idx_milestones_upcoming ON milestones(status, deadline_at);

-- 9. AI 异步收件箱草稿（支持私有模型离线时先存原文 parse_state = 'unparsed'）
CREATE TABLE IF NOT EXISTS inbox_drafts (
  id TEXT PRIMARY KEY,
  area_key TEXT,                                 -- AI 推断或指定的目标领域
  source TEXT NOT NULL CHECK (source IN ('clipboard', 'pipe', 'manual')),
  route_used TEXT NOT NULL DEFAULT 'private',
  model_used TEXT NOT NULL DEFAULT '',
  parse_state TEXT NOT NULL DEFAULT 'parsed' CHECK (parse_state IN ('parsed', 'unparsed', 'failed')),
  raw_text TEXT NOT NULL,
  parsed_payload_json TEXT NOT NULL DEFAULT '{}',-- Zod 校验通过的 JSON
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'discarded')),
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_inbox_pending ON inbox_drafts(status, created_at DESC);

-- 10. 轻量操作流水（驱动按 Area/Project 分组周报与单步撤销 Undo）
CREATE TABLE IF NOT EXISTS activity_logs (
  id TEXT PRIMARY KEY,
  node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
  area_key TEXT,
  action TEXT NOT NULL,                          -- create | move | done | archive | update | retarget
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_time ON activity_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_area ON activity_logs(area_key, created_at DESC);

-- 11. 通知防重表
CREATE TABLE IF NOT EXISTS notification_logs (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('milestone', 'node_due', 'meeting', 'conf_change')),
  target_id TEXT NOT NULL,
  trigger_window TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  UNIQUE (target_type, target_id, trigger_window)
);

-- 12. 同步元数据（存 ETag、上次同步时间等）
CREATE TABLE IF NOT EXISTS sync_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

---

## 6. 跨进程并发与 TUI 实时热刷新

1. **写入安全与撤销粒度**：
   - WAL 模式允许读不阻塞写、写不阻塞读；文件连接先设置 `busy_timeout = 5000` 再切 `WAL`。
   - 所有多表变更（卡片流转、流水、周期滚动、Inbox 接受、改投 `Re-target`、会议同步）均包在
     `db.transaction()` 中；统一写入计划与单卡写回使用 `.immediate()` 先取写锁再校验版本。
   - 混合/多更新草稿以 `write_plan`（`schema_version: 1`）单条入箱并绑定 `expected_refs` 与
     `expected_revision`；冲突时拒绝覆盖并保留双方内容（TUI Inbox 按 `R` 载入最新卡对照后
     再 `y`）。
   - 接受 Inbox 或拆解批次经 `draft-batch.ts` 整批撤销（仅删本批新增依赖边）；直接 CLI 写入
     按实际记录步撤销。
2. **TUI 零感热刷新**：监听数据库目录的 `-wal` 文件变更（debounce 150ms）+ 每 2 秒保底检查 `PRAGMA data_version;`；检测到版本号变化时平滑重载当前视图数据并保持焦点不跳动。

---

## 7. 外部信号同步引擎（`ccf-ddl` + `conferences.toml`）

### 7.1 时区解析规则
- `AoE` → 固定等价 **`UTC-12`**。
- `UTC+N` / `UTC-N` / `UTC±H:MM` → 精确偏移换算。
- 仅含日期无时间时按 `ccf-ddl` 约定补 `23:59:59`；缺省时区按 `AoE`；统一转 **UTC ISO8601** 落库，渲染时转本机时区。

### 7.2 同步、Diff 与里程碑联动（`slt sync`）
1. 请求 `ccfddl_url` 携带 `If-None-Match` (ETag)；`304` 时跳过上游 YAML 解析（仍合并检查本地 `conferences.toml`）。
2. 事务内逐条对比 `conference_catalog` 旧快照，若该 `conf_key` 在 `conference_watches` 中，识别 `NEW_EDITION` / `TBD_RESOLVED` / `DEADLINE_MOVED` / `MILESTONE_ADDED` 并写入 `conference_changes`。
3. 联动更新已绑定项目里程碑：仅更新 `source = 'conference' AND locked = 0` 的行，**严禁覆盖用户锁定的里程碑**。

**AI 按需查询**走独立的只读路径。CLI 和 Radar 共用本地会议库检索，支持将 `ISSTA 2027`
拆成名称和届次筛选。AI 工具在本地未命中或上次同步超过 `auto_sync_interval_hours` 时，
可按 `ccfddl_url` 拉取公开目录，复用同一套 YAML 和时区解析逻辑。指定会议和年份后，
查不到截止时间或用户要求官网核实时，可在本地检索 Researchr 的公开索引，读取相符届次
官网的研究论文日程。网络请求限制响应大小、超时和重定向，不接受模型指定的地址。

查询结果在当前对话内供补问与计划预览复用。查询本身不调用同步事务，不修改会议库、
同步时间、关注列表或已绑定的项目。设置 `sync.ai_conference_lookup = false` 可关闭 AI
的在线查询，保留本地检索和显式同步。计划中采纳的时间是当次快照，后续联动须显式绑定。

### 7.3 一键改投（Re-target）事务
将旧 `project_submissions` 置为 `is_active = 0`（`withdrawn`/`rejected`），旧会议派生的未完成里程碑置为 `skipped`，创建新 `project_submissions (is_active = 1)` 并从目标会议派生新里程碑；项目下全部 `stage`/`task`/`checklists` 原封不动保留。

---

## 8. AI 编排与按领域继承的隐私路由

完整的 Vercel AI SDK 多协议配置、`slt <自然语言>` CLI 意图分发状态机、Read/Write 受控 Tool Calling 清单、Zod Schema 及本地推理模型（如 Qwen4 35B）三层容错管线详见独立规范 **[AI-DESIGN-zh.md](./AI-DESIGN-zh.md)**。核心架构约束如下：

- **四协议通用接入**：仅依赖 `ai` + `@ai-sdk/openai-compatible` / `@ai-sdk/anthropic` / `@ai-sdk/openai` / `@ai-sdk/google`，零手写协议适配；
- **Fail-Closed 隐私路由**：`research`/`life` 与未指定领域的自由文本 `slt <text>` 强制锁定 `trust = "private"`，永不静默回退云端；
- **严格懒加载**：`src/ai/` 仅在调用 AI 功能时动态 `import()`，不影响短命令与 TUI 启动速度。

---

## 9. TUI 架构（`@opentui/react` + 透明毛玻璃适配）

### 9.1 透明画布与视觉层次
- 当 `ui.transparent = true`（默认）时，根容器与普通面板**不覆盖不透明底色**，让 Hyprland / Ghostty / Kitty 的高斯模糊透明背景自然透出；
- 仅在顶栏/底栏、当前选中卡片、以及居中浮窗（Card Detail / AI Decompose / Fuzzy Jump）使用高对比度边框与柔和实底/深色层次，确保文字清晰易读。

### 9.2 Board 双视角状态管理
- `groupBy: "area" | "status"`（默认读取 `config.ui.default_board_group`）：
  - 在 `Scope: All` 下按 `g` 自由切换 `Area`（列 = 配置的 `[[areas]]`）与 `Status`（列 = `Backlog | In Progress | Waiting | Done`）；
  - 当通过 `f` 或 `Tree` 聚焦到单一 Area 或具体 Project 时，自动切入 `Status` 视角；切回 `All` 时恢复用户偏好的全局视角；
  - `showDeferred`（默认 `false`，`V` 切换）与 `showDoneInArea`（默认折叠，`D` 切换）保持活跃视野干净。

### 9.3 分层按键调度
1. **文本输入激活态**（底部快录框、浮窗输入框）→ 输入框独占按键（`Esc` 取消，`Enter` 提交）；
2. **浮窗栈顶**（CommandPalette / Config / Detail / AI / FuzzyJump / Scope / ConfBrowser / Help）→ 浮窗独占；
3. **全局热键**（`?`/`:` 命令面板、`F1` 帮助、`1–4` 切页、`Ctrl+K` AI 拆解、`/`/`Ctrl+P` 模糊跳、`u` 撤销、`q` 退出；默认 `ijkl` 预设，支持 `[keybindings]` 切 `vim`）；
4. **当前页面热键**（Board / Tree / Radar / Inbox 各自专属操作）。

---

## 10. Linux / Hyprland 桌面集成契约

### 10.1 Waybar JSON 输出契约（`slt waybar`）
```json
{
  "text": "󰃰 CVPR '27 12d · 4 left",
  "tooltip": "Next DDL: [RES] CVPR '27 Full (12d · 4 tasks left)\nUrgent: [LIFE] Apartment Lease (2d)\nToday: 14:00 Weekly Lab Group Meeting\nActive: 4 WIP | 4 Waiting | 3 Inbox",
  "class": "warning",
  "alt": "research"
}
```
- 支持通过 `config.toml` `[waybar].areas` 配置聚合全领域或仅监听指定领域。

### 10.2 `systemd --user` 与 Hyprland Scratchpad（由 `slt init-desktop` 生成）
- `slatui-notify.timer`（每分钟触发 `slt notify`）与 `slatui-sync.timer`（每日 + 开机后 5 分钟触发 `slt sync --notify`），`ExecStart` 写入二进制绝对路径；
- Hyprland 推荐配置将 `slt` 绑定至 `special:slatui` 浮窗，配合 Ghostty/Kitty 透明模糊与 `ui.transparent = true` 实现一键秒呼。

---

## 11. 测试与质量基线

- **核心层 100% 离线单测**：所有测试使用 `:memory:` 或临时目录 SQLite + 环境变量隔离，绝不触碰用户真实 XDG 目录，绝不发真实网络/LLM 请求。
- **重点回归覆盖**：
  1. `Area → Project → Stage → Task` 层级约束、`checklists` 汇总、`node_dependencies` 间接环检测；
  2. `defer_until` 隐藏/到期浮现、4 档 `recurrence` 完卡自动滚动、单步 `Undo`；
  3. `ccf-ddl` fixture 解析（`AoE` 换算、多轮次、`TBD`、diff 检测）、`locked` 里程碑保护与改投 `Re-target`；
  4. 按 Area 继承的 AI 隐私路由（`research`/`life` 永不静默泄漏至云端）与本地 JSON 重试兜底；
  5. 基于 `@opentui/react/test-utils` 的无头渲染测试（验证宽/中/窄屏断点、`g` 切 `Area`/`Status` 双视角与核心快捷键）；
  6. `bun run build:bin` 单二进制冷启动烟雾测试。
