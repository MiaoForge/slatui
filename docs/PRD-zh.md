# PRD: slatui (`slt`) — 面向科研、开源工程与日常生活的现代 TUI 个人指挥台

- **版本**: v0.3（多领域双视角收敛版）
- **仓库名**: `slatui` / **CLI 命令**: `slt`
- **目标环境**: Linux（优先适配 CachyOS / Arch + Hyprland / Wayland 毛玻璃透明终端）
- **核心技术栈**: Bun + OpenTUI (`@opentui/react`) + `bun:sqlite` (WAL) + Vercel AI SDK + Zod

---

## 1. 产品定位与核心痛点

`slatui` 是一款**本地优先、面板优先（Board-first）**的现代终端个人任务面板与截止雷达，面向同时并行**科研推进、开源维护与日常生活事务**的高并发终端用户设计。

解决四个核心痛点：

1. **多线并行易失控与串台**：科研论文、开源 PR/Issue、生活琐事混在一起缺乏清晰分面；纯平铺看板任务一多就丧失项目与阶段归属，难以一眼看清各条战线的轻重缓急。
2. **跨领域硬 DDL、顶会追踪与执行割裂**：论文投稿（`Abstract → Full → Rebuttal → Decision → Camera Ready`）与 `ccf-ddl` 会议变更、开源版本节点（如分支切出/发版）、生活硬截止（续租/签证/缴费/预约）散落在网页与日历里，缺少“DDL × 剩余工作量”的持续感知。
3. **录入与提醒阻力大**：切窗口建卡打断心流；生活杂事还要强建项目太重；纯 TUI 退出后无法在桌面持续推送定时提醒和会议变更通知。
4. **上下文与复盘碎片化**：Overleaf / WandB / GitHub PR / 本地 worktree / 账单路径散落各处；开组会前写周报还要翻记录、手动剔除生活和开源内容。

---

## 2. 设计原则

1. **Board-first，双视角一键切换**：默认启动直接进入全屏实体卡片面板，支持按 `g` 在 **Area 分列（`Research | OSS | Life` 全局多面总览）** 与 **Status 分列（`Backlog | In Progress | Waiting | Done` 聚焦执行流水线）** 之间无缝切换。
2. **多领域解耦、零摩擦录入**：采用 **`Area（可配置领域） → Project（可选）→ Stage（可选）→ Task (+ Checklist)`** 结构。大型论文与开源仓库用项目/阶段承载；生活琐事无需建项目，直接挂在 `life` 领域下即可上板。
3. **只有 `Task` 上 Board，细节归 `Checklist`**：保持看板密度克制，Task 内部的细碎步骤作为轻量 `Checklist` 呈现在卡片进度条（`2/5`）和详情浮窗中。
4. **Hyprland 原生观感与响应式断点**：默认启用**透明画布（`ui.transparent = true`）**自然透出终端毛玻璃模糊，配合宽/中/窄屏 3 档响应式布局，全屏、半屏平铺与 Scratchpad 浮窗均清晰锐利。
5. **跨领域硬节点 + `ccf-ddl` 自动监测**：`Radar` 统一聚合科研、开源与生活硬 DDL，并内置 `ccf-ddl` + 本地 `conferences.toml` 自动同步、关注列表、变更推送与一键改投（Re-target）。
6. **按领域默认安全的 AI 隐私路由**：`research` 与 `life` 默认 `private`（强制走本地模型），`oss` 默认 `public`（允许走云端强模型）；AI 聚焦结构化拆解与异步入箱，不做通用聊天框。
7. **多进程安全与毫秒级 CLI**：基于 SQLite WAL 支持 TUI、CLI、Waybar 轮询与 `systemd` 定时任务并发读写，短命令严格懒加载，保证毫秒级冷启动。

---

## 3. TUI 信息架构与交互

全局固定仅占 2 行，主背景默认透明以适配 Hyprland 毛玻璃终端：

- **顶部栏（1 行）**：页面 Tab（`[1] Board` / `[2] Tree` / `[3] Radar` / `[4] Inbox(n)`）+ 当前分组与过滤范围（如 `Group: Area (g) · Scope: All` 或 `Scope: @cvpr27`）+ 最近 1 条硬 DDL 倒计时与剩余工作量（如 `CVPR '27 Full: 12d · 4 left`）。
- **底部栏（1 行）**：随当前页面与浮窗动态变化的 Vim 键位提示（操作后短暂显示 Toast 反馈）+ 状态指示（`DB:WAL`、`AI:LOCAL/PUBLIC`、终端尺寸与布局档位）。

### 3.1 四个视图页面

| 快捷键 | 页面 | 定位 | 核心内容与交互 |
| :--- | :--- | :--- | :--- |
| **`1`** | **Board** *(默认)* | **核心主场（双视角卡片面板）** | 支持按 `g` 切换两种分列模式：<br>1) **Area 分列（默认总览）**：并排展示 `Research` / `OSS` / `Life` 等可配置领域列；列顶 1 行领域摘要（临近 DDL / WIP / WAIT / 紧急项），列内按 `● WIP → ⏸ WAIT → ○ TODO` 排序展示实体卡片，底部折叠 `✓ Done (n) [D]` 与延后计数；在某列按 `a` 新卡自动归属该领域。<br>2) **Status 分列（执行流水线）**：`Backlog` / `In Progress` / `Waiting` / `Done` 四列，卡片带彩色领域角标（`[RES]`/`[OSS]`/`[LIFE]`）；当通过 `f` 或 `Tree` 聚焦到单个 Area/Project 时自动切入此视角。<br>核心按键（默认 `ijkl` 预设，支持 `[keybindings]` 切 `vim`）：`i/j/k/l`（或方向键）移动，`J/L` 跨列移动，`g` 切 Area/Status，`Space` 推状态，`a` 行内快录，`e` 重命名，`d` 软归档，`f` 切 Scope，`D` 展开/折叠 Done，`V` 切换显示延后项，`A` 归档 Done，`u` 撤销，`?` / `:` 呼出命令面板 |
| **`2`** | **Tree** | 多领域结构拆解与进度总览 | 宽屏采用 **65% 左树 + 35% 右摘要** 分栏（窄屏折叠为纯树）：<br>- 左侧展示 `Area → Project → Stage → Task` 递归树、隐私标记、绑定会议倒计时与自动进度条；<br>- 右侧展示当前焦点节点的绑定目标、多阶段管线、任务统计与快捷外链；<br>- `h/l` 折叠展开，`n` 新建子节点，`Enter` 带着该 Scope 直接跳回 `[1] Board` |
| **`3`** | **Radar** | 跨领域硬 DDL、顶会监测与日程 | 三分区视图：<br>1) **Active Hard Deadlines & Milestones（上区全宽）**：统一聚合科研论文多阶段轴、开源发版/分支切出节点、生活紧急硬截止，联动显示剩余任务/清单数（`<7d` 黄 / `<24h` 或 `urgent` 红）；<br>2) **Watched Conferences（左下，`ccf-ddl + conferences.toml`）**：关注会议倒计时、`[BOUND]` / `[UPDATED +3d]` / `[TBD]` 提示，`c` 浏览全量会议库按方向/CCF/CORE 筛选，`w` 关注，`b` 绑定项目，`R` 一键改投，`s` 立即同步；<br>3) **Today & Next 7d Agenda（右下）**：今日日程、未来 7 天到期项、延后浮现项、周期重复事项，以及按 `t` 触发的 Daily Triage Top 3 |
| **`4`** | **Inbox** | AI 异步收件箱审查流 | 宽屏采用 **36% 待审列表 + 64% 结构化预览** 分栏：<br>- 左侧按来源（`pipe` / `clipboard` / `manual`）与模型路由（`[LOCAL]` / `[CLOUD]`）列出待审草稿；<br>- 右侧展示匹配到的目标 Area/Project、隐私保护状态、拟建卡片与子清单及原文摘录；<br>- `y` 一键入库上板，`e` 微调归属/字段，`r` 查看全文，`d` 丢弃 |

### 3.2 响应式布局断点（适配 Hyprland 全屏 / 半屏 / Scratchpad）

| 终端宽度 | Board — Area 分列 | Board — Status 分列 | Tree / Inbox / Radar |
| :--- | :--- | :--- | :--- |
| **`≥ 130 cols` (`wide`)** | 同屏展开 3~4 个 Area 列，标准 3 行卡片 | 4 列全展开，标准 3 行卡片 | 完整左右双栏布局 |
| **`90–129 cols` (`medium`)** | 最多展开 3 列（超出 Area 折叠为侧边计数条，随焦点平滑滑动），2 行紧凑卡片 | 3 活跃列 + `Done` 折叠为右侧计数条（焦点移入时展开），2 行紧凑卡片 | 压缩比例或按需折叠次栏 |
| **`< 90 cols` (`narrow`)** | 顶部 Area 标签切换条 + 单列全宽卡片 | 顶部 Status 标签切换条 + 单列全宽卡片 | 自动切为单栏/上下切区 |

### 3.3 全局浮窗（Overlay）

1. **卡片详情浮窗（`Enter`）**：居中叠加在微暗的看板上方，完整展示并支持快捷编辑：归属路径、状态/类型/优先级/隐私、截止时间与延后时间（`defer_until`）、外部引用（`external_ref`）、交互式子清单（`j/k` + `Space` 勾选 + `c` 新增 + `x` 删除）、内部依赖（`Blocked by` / `Blocking`）与外部阻塞原因（`blocker_note` + 等待天数）、结构化外链（`Tab` 切换、`o` 调用 `xdg-open` 直达）及 Markdown 备注。
2. **AI 全局拆解浮窗（`Ctrl+K`）**：任意页面呼出，顶部明示当前路由与隐私档位（`[LOCAL: qwen3-14b · PRIVATE]` / `[CLOUD: ...]`，`Tab` 可临时切换）及注入的上下文摘要；输入想法或粘贴 CFP / 邮件 / GitHub Issue 讨论后展示 Zod 校验通过的结构化草稿预览，`Enter` 直推看板或 `Ctrl+I` 转存 Inbox。
3. **全局模糊跳转（`/` 或 `Ctrl+P`）**：跨 Area 模糊检索任意卡片（`#seq_id` / 标题 / `#tag` / `external_ref`）、项目、阶段或关注会议，回车直达并高亮。
4. **Scope 过滤浮窗（`f`）**：按 `All` / 单个 `Area` / 单个 `Project` 两级快速聚焦；另有 `?` 快捷键速查浮窗。

### 3.4 行内快录语法（Board 按 `a` 或 CLI `slt add`）

```text
补消融实验 #exp @cvpr27 !high due:3d
Review Clang Lexer PR #pr @llvm !high ref:llvm/llvm-project#91240
续签租房合同 #errand @life !urgent due:2026-12-21
交电费和宽带 #finance @life due:2026-12-28 +monthly
3天后催合作者回复 #meet @cvpr27 defer:3d
```

- `#<kind>` → 匹配配置中的任务类型（如 `paper`/`exp`/`meet`/`read`/`pr`/`issue`/`review`/`release`/`code`/`doc`/`errand`/`finance`/`health`/`trip`/`misc`），其余 `#<tag>` 存为自由标签
- `@<area_or_project_slug>` → 匹配 Area（如 `@research`/`@oss`/`@life`）或已有 Project slug（如 `@cvpr27`/`@llvm`）
- `!low | !med | !high | !urgent` → 优先级
- `due:<expr>` / `at:<expr>` / `defer:<expr>` → 截止、日程或延后浮现时间
- `ref:<external_ref>` → 外部引用号（如 `llvm/llvm-project#91240`）
- `status:<backlog|wip|waiting|done>` → 初始状态
- `+daily | +weekly | +monthly | +yearly` → 周期重复规则

---

## 4. 多领域数据语义与核心机制

### 4.1 可配置领域（Areas）与类型（Kinds）
- 在 `config.toml` 中定义领域列表（默认内置 `research` / `oss` / `life`，可自由增删、改名、排序、配置主题色与默认隐私级别）。
- 任务类型 `kind` 不在数据库写死枚举，由配置提供各领域的推荐预设与配色，用户可按习惯扩展。

### 4.2 延后浮现（`defer_until`）与四档周期重复（`recurrence`）
- **延后浮现**：生活杂事（如“周六再买菜”）或跟进提醒（如“3 天后催 PR review”）可设 `defer_until`；未到时间前默认折叠不打扰活跃看板，到点自动浮现到 Board 与 Radar Agenda。
- **周期重复**：支持 `daily` / `weekly` / `monthly` / `yearly`；将当前任务标记 `Done` 时，事务内自动按周期滚动生成下一期任务。

### 4.3 会议自动监测与跨领域硬节点（`ccf-ddl` + `conferences.toml`）
- **跨领域硬 DDL**：任何 Area 或 Project（含无项目的生活大事件）都可拥有单点或多阶段 `milestones`。
- 用户用自然语言给出会议和届次后，即使尚未执行过 `slt sync`，AI 也能主动查证公开日程
  并说明来源和时区。规划时只补问必要的个人目标或轮次选择。实验、论文、汇报等交付物
  分别保留，会议节点独立预览。仅查询或取消计划时不修改已有日程。
- **上游科研会议源**：`ccfddl/ccf-deadlines` 的 `allconf.yml`（按 ETag 增量拉取并缓存至本地 SQLite，断网可用）+ `~/.config/slatui/conferences.toml`（补充非 CCF 会议、Workshop、期刊 Special Issue、开题/答辩、基金截稿）。
- **时区与多轮次归一**：原生解析 `AoE`（UTC-12）、`UTC±N`、多轮次（`Round 1/2`）与 `TBD`。
- **系列级关注与变更监测（`slt sync`）**：按会议系列关注（自动滚年），精准检测 `NEW_EDITION` / `TBD_RESOLVED` / `DEADLINE_MOVED`（如 `+3d`）/ `MILESTONE_ADDED`，写入变更日志并在 Radar 高亮、可选触发 `notify-send`。
- **项目绑定与一键改投（Bind & Re-target）**：项目绑定会议后自动派生并同步里程碑；手动微调的节点标为 `locked = 1` 永不被上游覆写；一键改投（如 `CVPR '27 → ICCV '27`）完整保留任务与实验记录，只切换目标里程碑并记录投稿历史。

---

## 5. AI 能力与按领域隐私路由

详细设计见独立规范 [AI-DESIGN-zh.md](./AI-DESIGN-zh.md)。基于 **Vercel AI SDK**（`openai-compatible` / `anthropic` / `openai` / `google` 四大标准协议，零手写适配，开箱支持本机 Qwen4 35B、实验室 vLLM、Kimi、Claude、Gemini 等）+ **Zod**：

1. **CLI 自然语言直通（`slt <一句话>` / `slt ask` / `slt do`）**：无需进入 TUI，终端直接说一句话即可自动归类建卡、更新已有卡片状态，或调用只读工具直接回答 DDL / 进展 / 建议；保留子命令毫秒直达并带拼写防误触护栏；AI 写入通过 `propose_changes` 统一暂存并默认按 `cli_write_mode = "confirm"` 展示 `[Y] Confirm / [r] Revise / [i] Inbox / [n] Cancel` 交互审查后原子落盘（支持 `slt undo` 秒撤）。
2. **TUI 全局拆解浮窗（`Ctrl+K`）**：注入精简 `Areas + Projects + Stages + Watched Confs` 骨架，自动归类并复用已有项目，预览 Zod 草稿后直推看板或进 Inbox。
3. **无感后台摄入（`slt ingest`）**：`wl-paste | slt ingest --notify` 将审稿意见、CFP、GitHub Issue/PR 讨论或生活备忘异步解析写入 `Inbox`；私有模型离线时原文先落盘 `unparsed` 绝不丢数据。
4. **每日聚焦（Daily Triage）**：综合全领域临近硬 DDL、今日日程、`In Progress` 积压与 `Waiting` 阻塞天数，输出当日 Top 3 推进建议与冲突预警（按日缓存）。
5. **单卡拆子清单 & 周报润色**：详情浮窗内一键为大卡生成 3–6 条可勾选子清单；`slt report --ai` 将流水润色为可直接粘贴的组会/周报 Markdown。
6. **默认私有（Fail-Closed）**：自由文本与 `research`/`life` 默认强制路由至 `trust = "private"` 的本地/自托管模型，永不静默回退云端；`oss` 默认 `public` 允许走云端；支持三层结构化输出容错与 `<think>` 标签自动剥离。

---

## 6. CLI 与 Hyprland / Linux 系统集成

所有入口收束为单一命令 `slt`：

| 命令 | 触发方式 | 职责 |
| :--- | :--- | :--- |
| `slt` | 前台全屏 TUI | 默认打开 `[1] Board`（建议绑定 Hyprland `special` workspace 一键呼出/隐藏） |
| `slt <自然语言>` | 终端免 TUI 直通 | 自由文字自动识别意图：归类建卡/更新卡片状态（`smart` 写入可 `slt undo`），或直接查询/总结输出 |
| `slt ask "<问题>"` / `slt do "<指令>"` | 显式 AI 入口 | `ask` 强制只读问答（绝不写库）；`do` 强制走 AI 指令执行 |
| `slt add "<text>" [flags]` | 终端快捷录入 | 确定性无 AI 毫秒建卡，支持行内快录或显式 flags（`-a`、`-p`、`-k`、`-P`、`-d`、`--defer`、`--ref`、`--every`） |
| `slt ls` / `slt show <#id>` | 终端速查 | 按 Area/Project/Status/Kind 筛选列表，或查看单卡完整详情与链接 |
| `slt mv <#id> <status>` / `slt done <#id>` / `slt undo` | 终端状态流转 | 秒流转状态（支持 `--wait-note`）、完卡自动滚周期、或撤销上步操作（含 AI 写入） |
| `slt sync [--notify]` | 手动 / `systemd` 每日 Timer | 同步 `ccf-ddl` + `conferences.toml`，检测关注会议变更并更新未锁定项目里程碑 |
| `slt conf [list\|watch\|unwatch\|bind\|retarget]` | 终端管理会议 | 检索、关注会议，绑定或改投论文项目 |
| `slt ingest [--notify] [--area <key>] [--route local\|cloud]` | 管道 / 全局快捷键 | 读取 `stdin` 调 AI 提取草稿进 `Inbox`（离线自动存 `unparsed`），完成后可选 `notify-send` |
| `slt triage [--area <key>]` | 终端 / Radar | 输出当日 Top 3 聚焦建议与跨领域风险预警 |
| `slt notify` | `systemd --user` 每分钟 Timer | 检查 15m 日程、7d/3d/24h 硬 DDL 与未推送会议变更，调用 `notify-send`（紧急项 `-u critical`）并写防重表 |
| `slt waybar` | Waybar `custom` 模块 | 毫秒级输出顶栏 JSON（全领域或指定 Area 最近硬 DDL + 今日日程 + 紧急度 `class`） |
| `slt report [--since 7d] [--area <key>] [--ai]` | 组会 / 周复盘 | 基于 `activity_logs` 生成按 Area / Project 分组的 Markdown 汇报；加 `--ai` 润色总结 |
| `slt export --format md\|json` | 手动 / Git Hook | 导出全量纯文本快照 |
| `slt init-desktop` | 初始化集成 | 生成 `systemd --user` 定时模板、Waybar 片段与 Hyprland Scratchpad 配置 |
| `slt doctor [--ai]` | 自检 | 检查 XDG 路径、配置、WAL 状态与 Schema 版本；加 `--ai` 探测各模型 Profile 连通性 |

---

## 7. 开发路线图（Roadmap）

### Phase 1: 多领域数据地基 + 双视角 Board MVP
- [x] 初始化 Bun + TypeScript + `@opentui/react` + `bun:sqlite` (WAL) 工程、XDG 配置加载与编译脚本
- [x] 升级 v1 Schema 与配置层以支持 `areas`、`kind`、`defer_until`、`external_ref`、4 档 `recurrence` 与泛化 `milestones`
- [x] 实现 `nodes` / `checklists` / `deps` / `activity`（含 Undo 与周期滚动）核心数据层与回归测试
- [x] 实现 `[1] Board`（透明画布 + `Area`/`Status` 双视角 `g` 切换 + 3 档响应式断点 + 行内快录 + 延后与归档）
- [x] 实现卡片详情浮窗（子清单、依赖阻塞、外链 `xdg-open`、字段编辑）、Scope 过滤浮窗与全局模糊跳转
- [x] 实现基础 CLI：`slt add` / `slt ls` / `slt show` / `slt mv` / `slt done` / `slt undo`

### Phase 2: Tree、跨领域 Radar 与 `ccf-ddl` 自动监测引擎
- [x] 实现 `ccf-ddl` (`allconf.yml`) 增量拉取、`AoE`/时区换算、`conferences.toml` 合并与变更 diff 引擎（`slt sync` / `slt conf`）
- [x] 实现会议关注列表、跨领域 `milestones`、论文绑定、`locked` 保护与一键改投（Re-target）
- [x] 实现 `[2] Tree`（65/35 左右分栏、`Area → Project → Stage → Task` 折叠展开与 Scope 跳回 Board）
- [x] 实现 `[3] Radar`（全领域硬 DDL + 关注会议监测 + 今日/未来 7 天 Agenda）

### Phase 3: Linux / Hyprland 系统闭环与周报沉淀
- [x] 实现 `slt notify`（15m 日程、7d/3d/24h 硬 DDL、会议变更推送与防重）
- [x] 实现 `slt waybar` 毫秒级 JSON 输出（支持按 Area 过滤或全领域聚合）
- [x] 实现 `slt report`（支持 `--area` 隔离导出组会周报与全领域周复盘）与 `slt export`
- [x] 实现 `slt init-desktop` 并完整验证 `bun build --compile` 单二进制打包与冷启动延迟

### Phase 4: AI 嵌入式工作流与异步收件箱
- [x] 接入 Vercel AI SDK 四协议适配（`openai-compatible` / `anthropic` / `openai` / `google`）、按 Area 继承的 `trust` 隐私路由、三层本地模型容错（含 `<think>` 剥离）与 `slt doctor --ai`
- [x] 实现 `slt <自然语言>` / `slt ask` / `slt do` 意图路由、Typo 防误触、受控 Tool Calling 与 `cli_write_mode` 拦截
- [x] 实现全局 AI 拆解浮窗（`Ctrl+K`）与 Card Detail 单卡一键拆子清单（`C`）
- [x] 实现 `slt ingest` 管道摄入（含离线 `unparsed` 兜底）与 `[4] Inbox`（36/64 分栏审查流）
- [x] 实现 Daily Triage（`slt triage` 与 Radar 触发面板）与 `slt report --ai` 润色

### Phase 5: 生态扩展（Post-v1.0）
- [ ] 外部 `.ics` 日历订阅导入
- [ ] 开源侧轻量外部信号同步（如 GitHub PR/Issue 状态变化监测，复用 `src/sync/` 变更推送管线）
- [ ] 实验跑完 Webhook / 本地 Hook 自动流转 `Waiting → In Progress`
