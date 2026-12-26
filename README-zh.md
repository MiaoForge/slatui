# slatui (`slt`)

[English](README.md) | 简体中文

面向 Windows x64 和 Linux（Arch / CachyOS + Hyprland / Wayland）科研与高并发工程工作流的本地优先、
**看板优先（Board-first）**终端任务管理与会议截稿雷达。

## 核心能力

- **多领域 Board-first 看板（`research` / `oss` / `life`）**：
  - 默认透明毛玻璃画布（`ui.transparent = true`），自然融入 Hyprland / Ghostty / Kitty。
  - 按 `g` 自由切换 **Area**（跨领域总览）与 **Status**（`Backlog` / `In Progress` / `Waiting` /
    `Done`）双分列视角。
  - 三档响应式断点：**wide**（`>= 130` 列）、**medium**（`90–129` 列平滑窗口滑动）、**narrow**
    （`< 90` 列单列切换）。
  - 行内快录（`a`）、延后任务隐藏/切换（`V`）、Done 折叠/展开（`D`）、批量归档（`A`）、四档周期
    任务自动滚动（`+daily`/`+weekly`/`+monthly`/`+yearly`）及一键撤销（`u`）。
- **四大视图与全局浮窗**：
  - **`[1] Board`**：严格仅展示可执行任务（`node_type = 'task'`），聚合项目/阶段上下文、子清单进度、
    内部依赖阻塞数与倒计时紧急度角标。
  - **`[2] Tree`**：65/35 分栏递归树（`Area → Project → Stage → Task`）与 Scope Inspector，支持
    折叠展开（`h`/`l`）、新建子节点（`n`）及带 Scope 跳回看板（`Enter`）。
  - **`[3] Radar`**：全领域硬 DDL 与多阶段会议管线、关注会议变更监测、今日与未来 7 天日程；内置
    Conference Browser（`c`）、绑定（`b`）、一键改投（`R`）、锁定切换（`L`）、确认变更（`x`）、
    同步（`s`）与 Daily Triage（`t`）。
  - **`[4] Inbox`**：36/64 分栏异步草稿审查队列（`[PIPE]`/`[CLIP]`/`[MANUAL]`、`[LOCAL]`/`[CLOUD]`、
    `[PARSED]`/`[UNPARSED]`/`[FAILED]`），支持原文切换（`r`）、覆盖 Area（`e`）、AI 解析/重解析
    （`p`）、事务验收（`y`/`Enter`）与丢弃（`d`）。
  - **全局浮窗**：浮动命令面板（`?` / `:`）、可视化配置与快捷键面板（`config` 命令，实时切换
    `ijkl`/`vim` 预设、冲突检测与原子落盘）、卡片详情（`Enter` — 交互子清单、依赖、`xdg-open`
    外链、行内编辑、`C` AI 拆子清单）、AI 拆解（`Ctrl+K`）、模糊跳转（`/` / `Ctrl+P`）、Scope
    过滤（`f`）与动态帮助（`F1` / `help` 命令）。
- **`ccf-ddl` + 自定义 `conferences.toml` 自动监测引擎**：
  - 基于 `ETag` 的增量 `allconf.yml` 拉取（`304 Not Modified`）并合并本地
    `~/.config/slatui/conferences.toml`（兼容扁平与嵌套格式）。
  - 精准 `AoE` / 时区换算、关注会议 Diff 检测（`NEW_EDITION`、`TBD_RESOLVED`、`DEADLINE_MOVED`、
    `MILESTONE_ADDED`）、`locked = 1` 防上游同步覆写，以及无损一键改投（完整保留任务、子清单与
    自定义里程碑）。
- **Linux / Hyprland 桌面闭环**：
  - `slt waybar` 毫秒级 JSON 输出（支持全领域或 `--area` 过滤）。
  - `slt notify` 桌面提醒与防重（`15m` 会议、`7d`/`3d`/`24h`/`overdue` 硬 DDL 与会议变更）。
  - `slt init-desktop` 生成静态内联的 `systemd --user` 服务/定时器、Waybar 配置片段与 Hyprland
    Scratchpad（`special:slatui`）规则。
- **隐私优先的多协议 AI 接入（Vercel AI SDK）**：
  - 支持四大协议：`openai-compatible`（本机 Strata `Qwen4-35B` `127.0.0.1:8184`、llama.cpp、
    vLLM、Kimi）、`anthropic`（Claude）、`openai` 与 `google`（Gemini）。
  - **Fail-Closed 隐私路由**：`research`、`life`、`privacy = "private"` 节点及未指定公开领域的
    自由文本 `slt <text>` 强制路由至 `trust = "private"` Profile，严禁静默回退云端。
  - 三层结构化输出容错、流式实时 `<think>...</think>` 剥离、单次纠错重试、断网/超时快失败，以及
    不唤醒 GPU 显存的轻量 `GET /models` 探活（`slt doctor --ai`）。
  - 声明式 **`intake.yaml` 录入范式引擎**：新建录入统一经 `submit_intake` 输出三态槽位
    （`known` | `tbd` | `missing`），单卡支持并存独立的日程与截止时间（含“某日前”排他截止
    日期），并确定性编译为 **单张卡片 + `[x]`/`[ ]` 清单** 或带 ASCII 树形预览的
    **Project → Stage → Task 项目树**（支持 `target_stage_title` 无损入库与 Inbox）。默认
    `intake.yaml` 将非关键细节设为可选，普通任务不频繁追问；显式自定义 `intake.yaml` 中的
    `required`/`ask_if_missing` 仍继续生效。
  - 内置按能力选择的精简 Skill 规则（`src/ai/skills.ts`，静态编译、零额外 LLM 路由调用）：`slt ask`
    仅注入只读核验与推荐规则、零写工具，不读取 `intake.yaml`（损坏的录入配置不阻塞只读查询），
    在模型选择能完整表达意图的单一 `query_tasks` 查询时直接输出精确结果（`count`/`ids`/
    `id_time`；列表、推荐与多读查询则返回有界结构化事实供综合）；可写 CLI 仅在实际注册
    `ask_user` 时提示澄清。
  - 既有任务更新走 `propose_changes` 统一暂存；TTY 下支持内联 ANSI 交互澄清选项与方案预览
    （`↑/↓` 移动、`Space` 勾选 `[ ]`↔`[x]` 或单选、`d`/`Backspace` 剔除/恢复条目、`Enter` 确认、
    `r` 或直接打字修订如「展开成树」/「合并成一张卡」、`i` 存收件箱、`n`/`Esc` 取消，无全屏切屏、
    零 OpenTUI 依赖），零删除工具；支持只读 `slt ask` 与 Typo 防误触。

## 技术栈

- **运行时与打包**：[Bun](https://bun.sh/)（开发 `bun run`，单二进制 `bun build --compile`）
- **TUI**：[OpenTUI](https://opentui.com/)（`@opentui/react` + `@opentui/core`）
- **存储**：`bun:sqlite` WAL 模式（`~/.local/share/slatui/slatui.db`）
- **会议同步**：`ccf-ddl`（`allconf.yml`）+ `~/.config/slatui/conferences.toml`
- **AI**：Vercel AI SDK（`ai`、`@ai-sdk/openai-compatible`、`@ai-sdk/anthropic`、`@ai-sdk/openai`、
  `@ai-sdk/google`）+ Zod

## 快速开始

```bash
# 安装依赖
bun install

# 开发模式启动 TUI
bun run slt

# 查看帮助与数据库健康自检
bun run slt --help
bun run slt doctor

# 运行完整质量门禁（Biome + TypeScript + 测试）
bun run check

# 编译单二进制（dist/slt）或安装到 ~/.local/bin/slt
bun run build:bin
bun run install:bin
```

### Windows x64

建议使用 Windows Terminal 和与 CI 一致的 Bun 1.4.5。Bun 1.3.14 无法读取本仓库的锁文件。
在仓库根目录打开 PowerShell，依次运行以下命令。

```powershell
bun install --frozen-lockfile
bun run build:bin
.\dist\slt.exe doctor
.\dist\slt.exe
```

`bun run install:bin` 会将程序复制到 `$HOME\.local\bin\slt.exe`。将该目录加入用户 PATH
后即可在任意目录运行 `slt`。Windows 沿用 Linux 的用户目录布局和 XDG、SLATUI 环境变量，
可用 `slt doctor` 查看实际路径。

`config edit` 依次使用 VISUAL、EDITOR 和记事本。带参数的编辑器命令和 `api_key_cmd`
由 Windows PowerShell 执行。外链使用系统默认应用，桌面提醒使用 Windows 通知。
若需定时提醒，可用任务计划程序在用户登录时定期运行 `slt.exe notify`。
`init-desktop` 仅生成 Linux 模板。PowerShell 中请给任务编号加引号，例如 `slt show '#1'`。

## CLI 速查表

| 命令 | 说明 |
| --- | --- |
| `slt` | 启动 Board-first 交互式 TUI |
| `slt add "<text>" [flags]` | 行内快录创建任务/项目/阶段（`#kind @area/proj !prio due: defer: +weekly`） |
| `slt ls [flags]` | 列表查询任务/项目/阶段（`-a`、`-p`、`--scope`、`-s`、`-k`、`--deferred`、`--json`） |
| `slt show <#id\|slug>` | 查看节点完整详情、子清单、依赖、外链与备注 |
| `slt card export <#id\|slug> [-o <path>]` | 导出单卡严格 v1 YAML（默认标准输出；拒绝覆盖已有文件，权限 `0600`） |
| `slt card check <file>` | 只读校验 YAML schema、只读字段保护与 SHA-256 冲突令牌 |
| `slt card apply <file>` | 单事务原子写回 SQLite（冲突时双边均不改动） |
| `slt mv <#id> <status>` | 流转状态（`backlog` \| `wip` \| `waiting` \| `done`） |
| `slt done <#id>` | 标记完成（周期任务自动滚动生成下一期） |
| `slt undo` | 撤销最近一次可撤操作 |
| `slt sync [--force] [--notify]` | 同步 `ccf-ddl` 与 `conferences.toml`（可选推送变更提醒） |
| `slt conf <cmd>` | `list`、`watch`、`unwatch`、`bind`、`retarget`、`changes` |
| `slt milestone <add\|ls>` | 管理跨领域硬 DDL 与里程碑 |
| `slt notify [--dry-run] [--json]` | 评估并推送待发 `notify-send` 提醒 |
| `slt waybar [--area <keys>]` | 毫秒级输出 Waybar 自定义模块 JSON |
| `slt report [--since 7d] [--area <key>] [--ai]` | 生成确定性或 AI 润色 Markdown/JSON 汇报 |
| `slt export [--format md\|json] [-o <path>]` | 导出完整工作区快照 |
| `slt init-desktop [--install-systemd] [--print]` | 生成 `systemd --user`、Waybar 与 Hyprland 集成文件 |
| `slt config <cmd>` | 管理 `config.toml`、`intake.yaml` 与 AI Profile（`show` \| `path` \| `init` \| `get` \| `set` \| `edit` \| `intake` \| `ai`） |
| `slt ask "<question>"` | 只读自然语言查询（零写工具） |
| `slt do "<instruction>" [--mode confirm\|smart\|inbox]` | 带暂存计划审查（`[Y/r/i/n]`）的自然语言写入指令 |
| `slt ingest [text] [--notify]` | 管道/剪贴板/文本摄入至 Inbox 草稿（Fail-Closed） |
| `slt triage [--area <key>] [--refresh] [--json]` | 按日缓存的 Top-3 聚焦与风险提示 |
| `slt "<natural language>"` | 自由自然语言入口（默认走私有本地模型） |
| `slt doctor [--ai]` | 检查 XDG 路径、配置、WAL 状态与 AI 端点（仅 `GET /models`） |

## 单卡 YAML 编辑（`slt card`）

SQLite 保持唯一正式数据源，可将任意卡片导出为严格 v1 YAML，用任意编辑器修改并校验后原子写回：

```bash
slt card export '#12' -o card-12.yaml   # 拒绝覆盖已有文件（权限 0600）
# 编辑 title / kind / priority / status / 时间 / notes / tags / links / checklist
slt card check card-12.yaml             # 只读校验格式与并发冲突
slt card apply card-12.yaml             # 单事务原子写回，不覆盖你的编辑文件
```

- **清单行为**：已有清单项请保留 `id`（重命名、勾选、排序均保留原身份）；新增项省略 `id`；删除条目即可移除该清单项。
- **只读与标识字段**：请保持 `schema_version`、`revision`、`node_id`、`seq_id`、`node_type` 与 `readonly` 不变（归属领域/项目/阶段、隐私、归档与依赖请通过 CLI 或 TUI 修改）。
- **允许的时间格式**：请使用绝对时间——含时区的 ISO8601（如 `2027-01-15T17:00:00Z`）或 `YYYY-MM-DD HH:mm`。`due_at` 与 `defer_until` 也可仅填 `YYYY-MM-DD`；`scheduled_at` 必须含明确钟点。拒绝 `tomorrow`、`2h`、`15:00` 等相对或易漂移表达。
- **冲突恢复**：若导出后卡片正文或清单被其他进程修改，`check`/`apply` 会直接中止且不改动 SQLite 与本地编辑文件。请导出最新版到新路径（`slt card export '#12' -o card-12.latest.yaml`），以新导出的 `revision` 为准，把你的本地修改合并进新稿后再执行 `slt card apply card-12.latest.yaml`。

## 常用快捷键

默认采用 **`ijkl`** 预设（`i`/`j`/`k`/`l` + 方向键；可在命令面板执行 `:config preset vim` 或在
`config` 浮窗的 `[Keybindings]` 标签页实时切换为 **`vim`** 预设）：

| 范围 | 按键（默认 `ijkl` / `vim`） | 功能 |
| --- | --- | --- |
| 全局 | `?` / `:` | 浮动命令面板（`config`、`help`、`add`、`scope` 等） |
| 全局 | `F1` | 动态快捷键帮助浮窗 |
| 全局 | `1` / `2` / `3` / `4` | 切换 Board / Tree / Radar / Inbox |
| 全局 | `Ctrl+K` | 打开 AI 拆解浮窗（`input`/`error` 态按 `Tab` 切路由） |
| 全局 | `/` / `Ctrl+P` | 模糊跳转节点与会议 |
| 全局 | `u` / `q` | 撤销 / 退出 |
| Board | `i` `j` `k` `l`（`h` `j` `k` `l`）/ 方向键 | 跨列与卡片移动焦点 |
| Board | `J` `L`（`H` `L`） | 左右跨列移动卡片 |
| Board | `g` / `Space` / `Enter` / `f` | 切换 Area/Status / 推进状态 / 详情 / Scope |
| Board | `a` / `e` / `d` | 行内快录 / 重命名标题 / 软归档（`u` 撤销） |
| Board | `D` / `V` / `A` | 展开 Done / 显示延后卡 / 归档 Done |
| Detail | `i` `k`（`k` `j`）`Space` / `c` `C` `x` | 清单移动与勾选 / 新增、AI 拆清单、删除 |
| Detail | `e` `n` `t` `T` `f` `b` `r` | 编辑标题 / 备注 / 截止 / 日程 / 延后 / 阻塞 / 外链编号 |
| Detail | `s` / `p` / `L` `o` `Tab` / `d` | 状态 / 优先级 / 增开切外链 / 软归档 |
| Tree | `j` `l`（`h` `l`）/ `Enter` / `n` `a` `e` `d` | 折叠展开 / Scope 或详情 / 新建子节点、快录、重命名、归档子树 |
| Radar | `Tab` / `c` `w` `b` `R` `L` `x` `s` `t` | 切分区 / 浏览、取关、绑定、改投、锁定、确认、同步、Triage |
| Inbox | `i` `k`（`k` `j`）/ `y` `Enter` / `p` `e` `r` `d` | 移动 / 验收 / AI 解析 / 改 Area / 切原文 / 丢弃 |

### 审阅草稿和使用 AI

按 `a` 本地快录，按 `?` 搜索各视图操作。按 `i` 打开 AI 浮窗，`Ctrl+R` 在起草和只读提问
之间切换，`Tab` 切换路由，`Shift+Enter` 换行。按 `Ctrl+S` 将原文保存在本地，稍后可到
Inbox 按 `p` 使用私有模型解析。

在草稿预览中按 `v`，用空格勾选条目，按 `e` 改标题、`p` 改项目、`g` 改阶段、`d` 改日期。
按 `s` 只保留勾选项，或按 Esc 取消。预览中按 Enter 或 `y` 写入。窄屏 Inbox 列表中首次按
Enter 打开预览。若确认前目标卡片被其他进程修改，先按 `R` 载入最新卡片内容与提案对照确认，
再按 `y` 应用；若 `#编号` 或 `@slug` 项目/阻塞目标已被撤销重建为新记录，请重新选择或重新
提交草稿，避免误改新卡。

撤销粒度区分两种情况：接受 Inbox 或拆解草稿会以单批次原子写入，`u` / `slt undo` 可整批
回滚并仅移除本批新增的依赖边（相关记录有后续修改时停止撤销）；直接 CLI 写入则按实际记录
的操作步撤销，不保证所有多条直接写入都能整批撤回。

## 配置管理（`~/.config/slatui/config.toml`）

无需手写 TOML，可直接使用 `slt config` 管理配置与 AI Profile：

```bash
# 初始化带注释配置模板并查看路径
slt config init
slt config path

# 一行接入本机 Strata Qwen4-35B（通过 GET /v1/models 自动发现模型名，不唤醒 GPU）
slt config ai add qwen-local --protocol openai-compatible --trust private \
  --base-url http://127.0.0.1:8184/v1 --set-default

# 接入云端 Profile（仅传环境变量名，禁止明文密钥）
slt config ai add kimi --protocol openai-compatible --trust cloud \
  --base-url https://api.moonshot.cn/v1 --model kimi-k2.5 \
  --api-key-env MOONSHOT_API_KEY --set-default

# 查看 Profile、切换路由或修改单项配置
slt config ai list
slt config ai use triage qwen-local
slt config set ui.transparent true
```

切勿在 `config.toml` 中写入明文 API Key，请使用 `api_key_env` 或 `api_key_cmd`。

```toml
[general]
default_area = "research"
archive_done_after_days = 14

[ui]
transparent = true
default_board_group = "area"
board_wide_cols = 130
board_medium_cols = 90

[waybar]
areas = ["all"]

[ai]
default_privacy = "private"
default_private_profile = "qwen-local"
default_cloud_profile = "kimi"
cli_write_mode = "smart" # smart | confirm | inbox
max_tool_steps = 5
timeout_ms = 120000

[ai.routes]
cli_nl = "qwen-local"
decompose = "qwen-local"
ingest = "qwen-local"
triage = "qwen-local"
report = "qwen-local"

# 本机 Strata Qwen4-35B（支持懒加载待机，`slt doctor --ai` 不唤醒显存）
[ai.profiles.qwen-local]
protocol = "openai-compatible"
trust = "private"
base_url = "http://127.0.0.1:8184/v1"
model = "qwen4-35b"
temperature = 0.2

# 云端模型（仅公开领域或显式 --route cloud / Tab 切换时使用）
[ai.profiles.kimi]
protocol = "openai-compatible"
trust = "cloud"
base_url = "https://api.moonshot.cn/v1"
model = "kimi-k2.5"
api_key_env = "MOONSHOT_API_KEY"

[ai.profiles.claude]
protocol = "anthropic"
trust = "cloud"
model = "claude-sonnet-4-5"
api_key_cmd = "secret-tool lookup service anthropic"

[ai.profiles.openai]
protocol = "openai"
trust = "cloud"
model = "gpt-5"
api_key_env = "OPENAI_API_KEY"

[ai.profiles.gemini]
protocol = "google"
trust = "cloud"
model = "gemini-2.5-pro"
api_key_env = "GEMINI_API_KEY"
```

### 可选云端模型 OMP Kimi K3.2 Flash

在 OMP 登录 Kimi Code 后，先确认模型标识，再添加云端配置。

```sh
omp models find k3.2-flash
slt config ai add --preset omp-kimi
slt config ai list
slt ask "哪些公开 OSS 任务即将到期？" --area oss --profile omp-kimi
slt "帮我在开源那栏记一下明天复测 CSV 导出" --profile omp-kimi
```

最后两条命令会将输入内容发往 Kimi Code（`kimi-code/k3.2-flash`），请仅用公开文本。
预设只保存取凭据的命令 `omp token kimi-code`，看板工具由 slt 自己调用。
未单独传入 `--profile` 的自然语言输入仍走私有模型。

在交互终端的 smart 模式下，少量明确任务可直接写入。修改已有卡片时，如果没有给出
卡号，程序会先要求确认。管道输入先进入收件箱。只想查询时用 `slt ask`。
设置 `SLATUI_TRACE_TOOLS=1` 可在标准错误中查看工具名，追踪信息不包含参数和结果。
启用终端输出的 CLI 在模型同时返回前言与暂存写入（`submit_intake`/`propose_changes`）时
会抑制前言文字，仅由程序展示实际预览与回执；新建任务回执会附带已落库的日程与截止时间
（仅日期的截止不显示伪钟点）。

自然语言创建任务时，单卡可同时设置独立的日程与截止时间。常见日历短语（今天/明天/
后天、含当日的裸星期、按周一起算的本周/下周星期、缺年份的月日、下个月几号、元旦、
月底及明确 `YYYY-MM-DD` 与常见英语表达）由程序结合用户实际输入中的 `evidence` 统一
换算。“一月底之前”等月底期限落在月末最后一天，严格“某日前”落在前一天日末，“中午之前”/
“before noon”取当日 `12:00`。像“下周一一早”或普通“中午”这样的模糊时段保留在备注中，
不受支持的修饰（如“上周三”“下下周三”）不会强行猜日期。只给日期的截止时间按当地当天
结束计算。未设置日程或截止的循环任务在完成后生成下一项，备注中的星期不会触发定时提醒。
想查某张卡或补充上一条指令时，请带上卡号或完整事项，每次 `slt` 调用都是独立的。

只读 `slt ask` 不依赖 `intake.yaml`。可以直接问“哪些卡同时设了日程和截止？按截止先后
只给编号”。系统会先过滤，再计数、排序和分页。当模型选择精确输出（数量、编号或编号加
时间）时，结果由程序排好直接打印。普通文字回答仍由模型生成，不保证自由文本绝对按序。
旧版列表请求会降级为有限条数的查询。请求了精确或旧版列表输出后若转为综合回答，本轮
全程保持只读。只读问答连续两步各完成一次相同的任务查询，且两次返回内容一致时，下一步
只让模型总结。普通查证和写入流程不变。

## 桌面集成（Arch / Hyprland）

```bash
# 仅打印模板预览（不写盘）
slt init-desktop --print

# 输出 Waybar / Hyprland 片段并写入 systemd --user 定时器
slt init-desktop --install-systemd
```

生成的 `~/.config/slatui/desktop/` 文件中包含 Waybar 紧急度样式类（`.critical`、`.warning`、
`.normal`、`.idle`）以及 `special:slatui` 浮窗终端规则。

## 文档导航

- [README.md](README.md) — 英文 README
- [docs/PRD-zh.md](docs/PRD-zh.md) — 产品需求、多领域视图、会议监测与路线图
- [docs/ARCHITECTURE-zh.md](docs/ARCHITECTURE-zh.md) — 技术架构、SQLite Schema、同步引擎与桌面集成
- [docs/AI-DESIGN-zh.md](docs/AI-DESIGN-zh.md) — 多协议 AI SDK 设计、隐私路由、结构化容错与 Tool Calling
