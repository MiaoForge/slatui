# slatui (`slt`) AI 能力与架构设计规范

本文档配套 [PRD-zh.md](./PRD-zh.md) 与 [ARCHITECTURE-zh.md](./ARCHITECTURE-zh.md)，详细定义 `slatui` 的通用 AI SDK 接入、多协议 Profile 配置、`slt <自然语言>` CLI 直通设计、隐私路由护栏、Tool Calling 清单、Zod 输出契约及本地模型容错方案。

---

## 1. 设计目标与 6 大高频场景

### 1.1 设计原则

1. **Task-Graph Native，不做通用聊天窗**：`slatui` 不内置长对话侧边栏；AI 的唯一职责是把自然语言、CFP、邮件、审稿意见、GitHub 讨论或生活备忘，转化为**结构化任务操作（录入/归类/拆解/更新）**或**基于真实数据库的精准问答与聚焦建议**。
2. **协议级通用，零手写适配**：完全基于 **Vercel AI SDK** 官方协议适配器接入模型，无论本机 `Qwen4 35B`（`llama.cpp` / `vLLM` / `Ollama`）、实验室服务器还是云端 `Kimi` / `Claude` / `OpenAI` / `Gemini`，仅改 `config.toml` 即可切换。
3. **免进 TUI 的自然语言直通**：在终端直接输入 `slt <一句话>` 即可完成自动分类建卡、更新卡片状态或直接输出 DDL / 进展问答；同时保留毫秒级确定性子命令（`slt ls` / `slt add` / `slt waybar` 等），互不干扰。
4. **默认私有（Fail-Closed）与安全可撤**：自由文本及 `research`/`life` 领域默认强制路由至私有模型，永不静默降级至云端；AI 绝不拥有删除权限，所有写入均进 `activity_logs`，随时可用 `slt undo` 撤回。
5. **严格懒加载**：AI SDK 与协议包仅在调用 AI 功能时动态 `import()`，不增加常规 CLI / Waybar / TUI 启动延迟。

### 1.2 核心 AI 场景矩阵

| 场景 | 触发入口 | 核心能力 | 写入/输出去向 |
| :--- | :--- | :--- | :--- |
| **1. CLI 自然语言直通** | `slt <一句话>` / `slt ask` / `slt do` | 自动判断记事/更新卡片或查询/总结问答，免进 TUI | 只读流式输出；写操作按 `cli_write_mode` 落盘或进 Inbox（支持 `slt undo`） |
| **2. TUI 全局结构化拆解** | 任意页 `i` 或 `Ctrl+K` | 贴想法/CFP/审稿意见/Issue 讨论，匹配已有项目拆成卡片与里程碑 | 浮窗 Zod 预览后回车直推 Board 或 `Ctrl+I` 进 Inbox |
| **3. 无感后台摄入** | `wl-paste \| slt ingest --notify`（Hyprland 快捷键/管道） | 后台提取 Action Items，离线时原文先落盘 `unparsed` 不丢数据 | 异步写入 `[4] Inbox`，`notify-send` 提示审查 |
| **4. 每日聚焦与风险预警** | Radar 按 `t` / `slt triage` | 综合全领域硬 DDL × 剩余任务、今日日程、WIP 与 Waiting 天数 | 输出当日 Top 3 聚焦（可回车跳卡）+ 催办预警（按日缓存） |
| **5. 单卡拆子清单** | Card Detail 浮窗按 `C` | 根据单卡标题与备注生成 3–6 条具体可勾选步骤 | 预览确认后追加至该卡 `checklists` |
| **6. 周报 / 组会汇报润色** | `slt report --area research --ai` | 将确定性流水润色为可直接粘贴的组会/周报总结（支持 `--lang zh\|en`） | 遵守对应 Area 隐私路由，流式输出 Markdown |

---

## 2. 通用 AI SDK 与多协议 Profile 配置

### 2.1 SDK 选型与协议覆盖

核心使用 `ai` + `zod` + 4 个官方协议适配器，覆盖全部主流本地与云端服务：

| 配置 `protocol` | 依赖包 | 适用服务示例 |
| :--- | :--- | :--- |
| **`openai-compatible`** | `@ai-sdk/openai-compatible` | 本机/内网 **Qwen4 35B**（`llama.cpp`、`vLLM`、`Ollama`、`SGLang`、`LM Studio`）、**Kimi (Moonshot)**、DeepSeek、DashScope、SiliconFlow、OpenRouter、任意 OpenAI 兼容中转 |
| **`anthropic`** | `@ai-sdk/anthropic` | 原生 Claude，以及提供 Anthropic 协议端点的第三方服务（如 Kimi / DeepSeek / 中转服务的 Anthropic 兼容端） |
| **`openai`** | `@ai-sdk/openai` | 原生 OpenAI API |
| **`google`** | `@ai-sdk/google` | 原生 Google Gemini API |

### 2.2 `config.toml` 的 `[ai]` 完整配置规范

每个 Profile 显式声明 `protocol` 与 `trust`（`"private"` = 本地或受信任自托管节点；`"cloud"` = 第三方云端 API）。配置文件**禁止存放明文 API Key**，仅允许通过 `api_key_env` 或 `api_key_cmd` 获取：

```toml
[ai]
default_privacy = "private"            # 兜底策略
default_private_profile = "qwen-local"
default_cloud_profile = "kimi"
cli_write_mode = "confirm"             # confirm | smart | inbox
max_tool_steps = 5                     # 单次对话最大工具调用步数上限
timeout_ms = 120000                    # 单次请求超时（适配本地大模型冷启与思考，支持 Esc / Ctrl+C 取消）

# 可按任务场景覆写所用 Profile（同样受隐私护栏校验）
[ai.routes]
cli_nl = "qwen-local"
decompose = "qwen-local"
ingest = "qwen-local"
triage = "qwen-local"
report = "qwen-local"

# 1. 本机大模型（如 Qwen4 35B via llama.cpp / vLLM / Ollama）
[ai.profiles.qwen-local]
protocol = "openai-compatible"
trust = "private"
base_url = "http://127.0.0.1:8080/v1"
model = "qwen4-35b"
temperature = 0.2

# 2. 实验室自托管 GPU 节点（非 localhost 但数据不出组，可标为 private）
[ai.profiles.lab-vllm]
protocol = "openai-compatible"
trust = "private"
base_url = "http://10.10.0.5:8000/v1"
model = "qwen4-35b-instruct"
api_key_env = "LAB_VLLM_KEY"

# 3. Kimi (Moonshot) — OpenAI 兼容协议（或按端点改为 protocol = "anthropic"）
[ai.profiles.kimi]
protocol = "openai-compatible"
trust = "cloud"
base_url = "https://api.moonshot.cn/v1"
model = "kimi-k2.5"
api_key_env = "MOONSHOT_API_KEY"

# 4. Claude（Anthropic 协议）
[ai.profiles.claude]
protocol = "anthropic"
trust = "cloud"
model = "claude-sonnet-4-5"
api_key_cmd = "secret-tool lookup service anthropic"

# 5. Gemini（Google 协议）
[ai.profiles.gemini]
protocol = "google"
trust = "cloud"
model = "gemini-2.5-flash"
api_key_env = "GEMINI_API_KEY"
```

---

## 3. `slt <自然语言>` CLI 分发与意图路由

### 3.1 CLI 三层入口与防误触规则

```mermaid
flowchart TD
    A["slt <argv>"] --> B{"无参数?"}
    B -- 是 --> C["动态 import src/tui (启动看板)"]
    B -- 否 --> D{"首词是保留子命令?"}
    D -- 是 --> E["确定性快路径 (毫秒级, 不加载 AI SDK)"]
    D -- 否 --> F{"单词纯 ASCII 且与保留子命令编辑距离 <= 2?"}
    F -- 是 --> G["Typo 拦截提示: Did you mean ...?"]
    F -- 否 --> H["动态 import src/ai (自然语言意图路由器)"]
    H --> I{"显式 slt ask?"}
    I -- 是 --> J["仅注入 Read Tools (流式输出信息, 绝不写库)"]
    I -- 否 --> K["注入 Read + 受控 Write Tools"]
    K --> L{"AI 判断意图"}
    L -- 查询/总结 --> M["调用只读工具 -> 终端流式输出答案"]
    L -- 建卡/更新/拆解 --> N["通过 cli_write_mode 策略校验并执行"]
```

- **保留子命令表**：`add`, `ls`, `list`, `show`, `mv`, `move`, `done`, `undo`, `sync`, `conf`, `notify`, `waybar`, `report`, `export`, `ingest`, `triage`, `init-desktop`, `doctor`, `ask`, `do`, `help`。
- **防打错字误调 AI**：像 `slt doctro`、`slt syncc`、`slt wyabar` 这类单个纯英文词且接近保留子命令的输入，直接报错建议正确命令，绝不误建一条名为 `"doctro"` 的任务。
- **显式兜底入口**：
  - `slt ask "<问题>"`：强制**只读问答**，绝不向模型暴露任何写工具；
  - `slt do "<指令>"`：强制走 AI（适用于句首恰好撞上保留字的情况，例如 `slt do "add a checklist to cvpr paper"`）；
  - `slt add "<语法>"`：100% 确定性无 AI 毫秒快录。

### 3.2 典型使用体验示例

**A. 随手记事与状态更新（Write Intent）**

```bash
$ slt 下周三前补完 cvpr 消融实验，还要画一个显存对比图
✓ Added #34 [Research / @cvpr27] 补完消融实验并画显存对比图
  kind: exp · prio: high · due: 2026-12-23 · checklist: 2 items
  route: private (qwen-local) · revert: `slt undo`

$ slt 房租下周一续签，记得带身份证和旧合同
✓ Added #35 [Life] 续签房租合同
  kind: errand · prio: high · due: 2026-12-21 · checklist: 2 items
  route: private (qwen-local) · revert: `slt undo`

$ slt llvm 那个 clang lexer pr 现在卡在等 reviewer 回复
✓ Updated #18 [OSS / @llvm] Address Clang Lexer PR review
  status: in_progress -> waiting · blocker: "等 reviewer 回复"
  route: private (qwen-local) · revert: `slt undo`
```

**B. 直接问答与信息输出（Read / Query Intent）**

```bash
$ slt 这周还有哪些硬 ddl？
[qwen-local · read-only]
1. [LIFE] Apartment Lease Renewal — 剩 2d (2026-12-21) · 2 项未勾 (#25)
2. [RES]  CVPR '27 Full Paper      — 剩 12d (Nov 15 AoE) · 4 卡未完 (@cvpr27)
3. [OSS]  slatui v0.1 Release      — 剩 19d (2027-01-08) · 6 卡未完 (@slatui)

$ slt 帮我总结一下这周科研进展，准备开组会
[qwen-local · research-only]
## 本周科研进展 (Dec 12 – Dec 19)
- 已完成：#09 Baseline PSNR 对比表、#08 清理 Mesh 数据加载器
- 进行中：#12 SparseGS 消融实验 (2/5)、#15 不透明度剪枝调度 (1/3)
- 阻塞中：#14 等待 4xA100 节点排队 (已等 2d)
```

### 3.3 `cli_write_mode` 写入安全策略

| 模式 | 1–2 张纯新建卡片（无项目/更新/里程碑） | 项目 / 更新 / 里程碑 / ≥3 张卡 | 非 TTY（管道 / 快捷键后台） |
| :--- | :--- | :--- | :--- |
| **`confirm`** *(默认)* | 终端渲染完整预览，交互提示 `[Y] Confirm / [r] Revise / [i] Inbox / [n] Cancel` | 终端渲染完整预览，交互提示 `[Y/r/i/n]`（单事务原子落盘） | 自动写入 `[4] Inbox` |
| **`smart`** | 直接单事务落盘 + 清晰回显 + `slt undo` 提示 | 终端渲染完整预览，交互提示 `[Y/r/i/n]` | 自动写入 `[4] Inbox` 等待审查 |
| **`inbox`** | 全部写入 `[4] Inbox` | 全部写入 `[4] Inbox` | 自动写入 `[4] Inbox` |

---

## 4. 隐私路由决策链与 Fail-Closed 护栏

### 4.1 隐私继承与判定顺序

```text
1. 显式覆盖：CLI `--route local|cloud` / `--profile <name>`，或 TUI `Ctrl+K` 手动按 `Tab` 切换
2. 目标项目/节点：`target_node.privacy`（若能确定目标项目）
3. 所属领域：`areas[area_key].default_privacy`（默认 research/life = private, oss = public）
4. 全局兜底：`config.ai.default_privacy`（默认 "private"）
```

**自由文本 `slt <text>` 特殊保护**：在送往模型解析之前，程序尚未解析出内容归属哪个领域，因此**未显式传 `--route cloud` 或 `--area oss` 的自由文本一律视为 `private`**，强制走 `trust = "private"` 的本地/自托管 Profile（例如本机 Qwen4 35B）。

### 4.2 Fail-Closed 失败处理矩阵

| 入口 | 当 `private` 请求遇到私有模型不可达/超时 | 是否允许回退云端 |
| :--- | :--- | :--- |
| `slt <text>` / `slt ask` / `slt triage` | 立即打印清晰错误（含 `base_url` 与排查提示 `slt doctor --ai`），返回非零退出码 | **严禁** |
| TUI `Ctrl+K` / 单卡拆清单 | 浮窗红字报错并提示“私密数据拒绝发往云端；若确认内容公开可按 `Tab` 显式切云端” | **严禁自动回退** |
| `wl-paste \| slt ingest --notify` | 将原文安全存入 `inbox_drafts (parse_state = 'unparsed')` 并弹窗提示“本地模型离线，原文已暂存 Inbox” | **严禁** |

---

## 5. 受控 Tool Calling 清单

所有工具均通过 Vercel AI SDK 的 `tool({ description, inputSchema, execute })` 注册，底层直接调用 `src/core/repos/*`，不重复拼 SQL。

### 5.1 只读工具（Read Tools）

| 工具名 | 职责 | 关键入参 |
| :--- | :--- | :--- |
| `get_workspace_overview` | 返回所有 `Areas`、活跃 `Projects`（含 slug / 隐私 / 进度）与各状态计数 | 无 |
| `query_tasks` | 基于 `src/core/services/query.ts` 编译并执行 `TaskQueryPlan` 检索卡片（含项目、阶段、子清单进度与阻塞数） | `area_key?`, `project_ref?`, `exclude_project_ref?`, `unassigned?`, `status?`, `exclude_status?`, `remaining_after?`, `kind?`, `include_deferred?`, `has_due?`, `has_scheduled?`, `has_open_steps?`, `time_field?`, `start?`, `before?`, `next_hours?`, `precise_time_only?`, `sort?`, `search?`, `rank_range?`, `limit?`, `offset?`, `answer_fields?`, `result?` |
| `get_task_detail` | 查看单卡完整备注、子清单、上下游依赖与外链 | `ref` (`#seq_id` / `id`) |
| `query_deadlines` | 查询跨领域硬 `milestones` 与临近 `due_at` 任务及剩余工作量 | `area_key?`, `within_days?` |
| `query_conferences` | 检索会议届次、投稿轮次与各阶段时间，或查询关注会议的倒计时和未读变更 | `watched_only?`, `query?`, `year?`, `sub?`, `rank_ccf?`, `include_past?`, `verify_official?` |
| `query_agenda` | 按本地自然日半开区间 `[今天 00:00, 第 N+1 天 00:00)` 查询日历总览。省略 `event_type` 时会同时列出日程、截止和未来延后项 | `days?`, `event_type?`, `area_key?` |
| `query_activity` | 按时间范围与 Area 聚合完成/流转流水（支撑组会汇报与复盘） | `since_days`, `area_key?`, `project_ref?` |

**会议查询与投稿计划**

1. 用户明确会议和届次后，问答和规划均可先调用 `query_conferences({query: "ISSTA", year: 2027})`。
   工具也接受 `query: "ISSTA 2027"`。只查看关注列表时仅读本地数据，受限作用域沿用访问限制。
2. 本地信息不足时可按需查询公开目录。明确要求官网核验时传 `verify_official: true`。
   Web 检索范围为 Researchr 收录的届次及其研究论文日程。请求中不拼接用户原文或卡片内容，
   私有模型路由保持不变。可在 `[sync]` 下设置 `ai_conference_lookup = false` 关闭联网。
3. 区分已查到、未收录和来源不可用。答复写明来源、年份、轮次和时区，分清摘要、全文、
   作者回复、最终通知和终稿。日期未公布时保留待定，遇到多轮或冲突时说明需选择的内容。
   如果本轮只查询会议且唯一可信的结果需要配合补问展示，程序直接显示日程和来源，
   并排给出本地时间与原时区时间。模型只提供需要用户回答的问题。
4. 同一投稿项目包含多项交付物时，`submit_intake` 使用 `shape: "tree"` 并在
   `project.conference_id` 中引用本次对话查到的记录。程序根据原始时间生成项目里程碑，
   模型无需把日期抄到 `project.deadline` 或各任务。补问只收集缺失的个人目标或必要选择，
   写入仍经过原有预览、确认或收件箱流程。后续官方核验如发现同一届的日期冲突，
   先前的记录也会失去自动生成里程碑的资格。

**`src/core/services/query.ts` 与精确查询（`result` 终态模式）边界**：

- `answer_fields` 与 `result` 仅在具备终端结果能力的入口（CLI 与 TUI 问答，
  `enableTerminalResults: true`）开放，未启用时隐藏且经 `.strict()` 拒绝。公开 `result`
  仍仅保留 `count`（仅总数）、`ids`（仅 `#编号`）、`id_time`（仅 `#编号` 与所选 `time_field`）、
  `count_ids`（过滤后总数 + 当前页 `#编号`，空页仅总数）、`id_title`（每行 `#编号 原标题`，
  无其他字段，清洗换行与控制字符并保留正常文字与路径，空页同 `ids`）五种。`answer_fields`
  （枚举 `count` / `id` / `title` / `status` / `time` / `project`，非空、无重复、顺序无关）
  由程序确定性推导已有五种精确投影及内部 `id_status`（输出 `#编号 状态中文 (status)` /
  `#编号 status`，空页同 `ids`）。含 `time` 时必传 `time_field`。若同时传入的 `result`
  与字段不匹配，返回可重试错误。程序只能核验模型声明的字段，模型漏报时答复仍可能不完整。
- `query_tasks` 对标题、备注、标签、外部引用和清单条目启用字面检索，转义 SQLite `LIKE`
  中的 `%`、`_` 和反斜杠。数字和 `#数字` 还会匹配卡号，单独的 `#` 和 `#非数字` 按原文查找。
  当 `search` 去除首尾空白后非空，且权限和条件过滤后的总数为零时，工具结果附带
  `search_hint`。提示只说明本次筛选未命中，不回显输入、额外查库或透露范围外的卡片。
  翻页超出范围但总数大于零时没有提示。直接输出仍按原规则结束本轮，只有继续调用模型时
  它才能看到提示并决定是否换词。
- 工作区快照首行 `Now:` 和工具使用同一请求时刻。快照用带本地时区偏移的 ISO 时间，
  精确到毫秒。指定 `start`、`before` 或 `next_hours` 时，`query_tasks` 在工具结果中
  附上实际执行的 `time_window`，包含时间字段 `field`、含起点的 `start`、不含终点的
  `before` 以及 `half_open: true`。未指定的一端为 `null`。滚动时长由程序计算，用户
  明确指定的上界保持不变。
- 默认及 `sort: "id"` 按编号升序，`newest` 按编号降序。`priority` 按优先级从高到低，
  同级按编号升序。只有明确要求同级再比截止时间时使用 `priority_due`，同级无截止的排在
  该级最后，截止相同再按编号升序。`due` 和 `scheduled` 按相应时间升序，缺少时间的排最后。
  指定 `time_field` 会过滤掉缺少该时间的卡片。需保留它们时只设排序，不传 `time_field`。
- **按时间列出任务时**，若省略 `search` 参数、显式指定相同的 `sort` 和 `time_field`
  （均为 `due` 或均为 `scheduled`），且 `answer_fields` 恰好包含编号、标题和时间，程序按当前页
  顺序直接输出。内部复用 `id_title_time`，仅日期时不补钟点。未指定排序或时间字段与排序
  不匹配时，此字段组合交由模型只读汇总。
- **传入检索词** `search` 时，`title+project`、`id+title+project` 和 `id+title+time`
  三组字段仅在检索词非空、权限和条件过滤后 `total === 1` 且当前页包含该行时直接输出。
  项目优先显示 `@slug`，其次显示项目标题，无归属时显示「未挂项目」或 `unassigned`。
  标题和项目信息清除控制字符与换行，时间沿用 `formatQueryDisplayTime`，仅日期时不补钟点。
  这三组字段在检索词为空、无命中、多命中（即使 `limit=1`）或越页时只返回有限条记录供只读汇总，
  允许换词重试。其他未支持的字段组合（如 `id+title+status`）同样交由模型汇总。
- 旧模型传入 `result: "list"` 时运行期兼容并自动降级为有界检索（默认 `limit=25`、上限 50），
  不再直出且不注入无界上下文；core 层 `formatTerminalQueryResult(..., "list")` 仍保留供
  程序内部调用。
- 同一步出现两个及以上纯读终态查询，或一个终态查询与另一成功只读工具并存时，降级为受原
  步数/调用预算约束的只读汇总（保留各自有界结果、丢弃已被替代的中间文字，并禁止后续步骤
  触发写工具或 `ask_user`）。若 `answer_fields` 需要汇总，后续步骤不能用字段更少的
  直接输出提前结束本轮。
- 同一轮已成功查询 `remaining_after=X` 后，若模型在相同筛选范围内又要求直接输出
  `status=X`，后一次查到的是假设已完成的那组任务。此时转为只读汇总，保留两组有界结果，
  分别用 `remaining_after` 和 `status_filter` 标明含义。范围比较复用执行成功的查询计划，
  包含解析后的项目、领域、时间窗口和其他筛选条件，忽略输出字段、排序和分页。
  失败的查询不形成依据。程序不替模型选择其中一组，自由文本仍需核对。
- 显式传过 `answer_fields` 或 `result`（含旧 `list`）后，本轮剩余步骤保持只读。
  即使 SDK 拒绝了参数，也要丢弃该步的猜测文字，并允许在只读范围内修正查询。
  终态查询与写入、澄清或无效工具混用时整轮拒绝，零写入。普通写前查证省略两个字段，
  保留原有写入流程。
- **`query_tasks` 排名区间 `rank_range` 与输出收尾**：`rank_range: { first, last }`
  为严格对象，使用从 1 起的闭区间正安全整数，要求 `first <= last` 且最多 50 项；禁止与
  `offset` 或 `limit` 并用。区间在计划编译期换算为同一 `TaskQueryPlan` 的 `offset` /
  `limit`，并在权限过滤和排序后应用；保留 `total`、`next_offset` 与最多 50 条的有界返回
  （不截断到默认 25），显式传 `sort` 时逐项返回全局 `rank`。只读重复查询去重会将合法且
  独立的 `rank_range` 归一化为等价 `offset` / `limit`。`limit` 省略时，`count` 仅输出总数，
  其余无分页的精确直出投影（如 `ids`、`id_title`、`id_status`、`id_time`）返回全部命中；
  普通有界检索默认 25、上限 50。启用终端结果缓冲的 CLI/TUI
  最终普通文本回复会保守解开一层无属性的整段 `<answer>…</answer>` 外包（排除嵌套、并列、
  代码/引用、未闭合及用户、快照或工具结果中逐字出现的 `<answer>` 字面量）。先检查空答复，
  在允许写入的入口还会用 `claimsUnwrittenMutation` 检查无实际写入的成功声明。检查通过后
  才向 `onTextDelta` 输出。确定性直出、写入回执、澄清前言与未缓冲流不受影响。
- **`TaskQueryPlan` 编译与执行前校验**：`executeTaskQuery`（唯一对外执行入口）统一通过
  `compileTaskQueryPlan` 在扫描任务行前生成冻结 `nowIso` 的纯 TS `TaskQueryPlan`，并在
  模块内部直接消费同一份计划完成过滤、排序、分页与输出。支持 `next_hours` 正安全整数（需
  `time_field`，按真实耗时毫秒生成 `[now, now + N * 3600_000)` 半开区间，覆盖跨年与 DST；
  禁止与 `start` / `before` 并用并校验日期溢出）、`start` / `before` 字面量 `now`（请求时刻
  毫秒精度）及 `exclude_status`（在授权后的任务过滤中剔除指定状态，可与 `unfinished_only: true`
  组合直接计算剩余任务）与 `remaining_after`（`waiting` / `in_progress` / `backlog`）。
  `status` 筛选当前状态。`remaining_after` 取假设完成的那组任务的原状态，等价于授权后
  `unfinished_only=true` 加对应 `exclude_status`，再排序分页。例如假设等待项全部完成，
  传 `remaining_after="waiting"` 即可得到其他未完成项。同传 `status`、冲突的
  `exclude_status` 或 `unfinished_only=false` 时仍拒绝执行，提示如何按原问题重试。
  扫描前拒绝缺 `time_field`、时间窗冲突、同状态 `status`/`exclude_status` 矛盾、
  `status="done"` 与 `unfinished_only=true`、
  `has_checklist=false` 与 `has_open_steps=true`、
  `time_field="due"` 与 `has_due=false`、`time_field="scheduled"` 与 `has_scheduled=false` 及
  非法分页参数，同时保留合法交叉筛选（如 `has_scheduled: true` 配 `sort: "due"`、
  `has_checklist: false` 配 `has_open_steps: false`）。
- `start` / `before` 构成左闭右开的本地半开区间 `[start, before)`；`YYYY-MM-DD` 与
  `today` / `tomorrow` / `tmr` 按本地 `00:00:00.000` 解析，绝不使用 `23:59:59` 作为日界下界。
  `precise_time_only` 仅保留含明确钟点的任务；日期占位哨兵（`23:59:59.000`）在同日排序中
  置于明确钟点之后，展示时不显示伪钟点。
- **过滤、排序与 `rank`**：所有过滤（含可组合的 `has_due` / `has_scheduled` 布尔存在筛选与
  `scope.node` 隐私过滤）均在计数、排序与分页之前执行。显式传入 `sort` 时返回顶层 `sort`
  及逐项 1 起始全局 `rank`（含 `offset`），未传 `sort` 时不附加额外字段。第 A 到 B 名
  （含首尾）使用 `offset=A-1`、`limit=B-A+1`。使用 `start`、`before`、`next_hours`、
  `precise_time_only`、`result: "id_time"` 或请求 `time` 字段时必传 `time_field`。
  指定日期的日程用 `query_tasks` 和 `time_field="scheduled"`，截止用 `time_field="due"`。
  默认包括仅日期项。精确时间边界、数量与编号也用 `query_tasks`。涉及钟点上界时
  `before` 须传精确日期时间。未来 N 小时用 `next_hours=N`，避免用快照中的分钟值手算上界。
  程序按传入的边界执行，无法判断模型是否把相对时长误写成固定时刻。
  未启用终态能力的内部入口不宣传 `answer_fields` 或 `result`。
  不承诺模型自由文本回答绝对按序。
- **只读连续重复查询收敛**：仅在 `options.readOnly` 下，若连续两步均为单个成功的
  `query_tasks` 读取、使用 `node:util` 的 `isDeepStrictEqual`（复用 `DEFAULT_QUERY_LIMIT`
  补齐默认分页与省略 `undefined` 键）比对有效入参和实际返回事实均一致，则复用既有无工具
  总结步骤（`activeTools: []`、`toolChoice: "none"`）提前收束，不缓存旧结果。不同页或条件、
  返回事实已因并发更新而改变、错误重试、多工具/非 `query_tasks` 步骤及可写查证均不提前
  收束。
- `count` 在完整授权与隐私过滤后统计总数；未传 `limit` 时，单步终态 `ids` / `count_ids` /
  `id_title` / `id_status` / `id_time` 及上述时间列表返回从 `offset` 开始的全部匹配行。
  空集合输出本地化说明（`count_ids` 空页仅返回总数行）。
  `query_agenda` 同样采用本地自然日边界，避免 DST 按 24 小时偏移及漏掉末日傍晚。
- 启用 `enableTerminalResults` 时，`onTextDelta` 在工具判定前于**整轮**内暂存文本，纯读
  中间步骤（含旧 `result: "list"`）、降级/终态命中以及产生暂存写入（`submit_intake` /
  `propose_changes`，不论确认、取消或入箱）时统一丢弃已被替代的模型前言，保证
  `onTextDelta` 与返回 `text` 一致且不泄漏未落库的预言文字或计划外伪回执（合法纯文本回复、
  只读总结、`ask_user` 理由及计划内 `note` 字段保持不变）。CLI 新建任务回执直接从落库的
  `res.createdTasks` 格式化输出 `scheduled_at` / `due_at`（复用 `formatPreviewTime`，
  日期占位不显示伪钟点）。单步合法终态经 `stopWhen`（依据执行期锁定的状态）立即停止，
  避免多余请求。

### 5.2 统一暂存写工具（Staging Write Tool，仅写意图可用）

**安全红线：绝不暴露 `delete_node` 或批量删除工具；纯新建优先经 `submit_intake` 严格三态槽位校验与确定性编译器产出计划，修改或混合新建+修改仅交一份 `propose_changes`，经用户审查后单事务原子落盘。**

| 工具名 | 职责 | 事务与审计 |
| :--- | :--- | :--- |
| `submit_intake` | 提交纯新建任务的扁平三态槽位与形状（`single_card` / `standalone_list` / `tree`） | 经 `intake.yaml` 校验、编译与 `validateWritePlan` 预审 |
| `propose_changes` | 一次性暂存修改或混合新建+修改的完整变更计划（项目/任务/更新/里程碑） | 经 `src/core/write-plan.ts` 统一校验并在 `.immediate()` 事务中落盘 |
| `ask_user` | 仅在交互式 TTY 且缺关键信息或需用户确认时提出 1–3 个简短问题（最多 2 轮） | 回车跳过生成最小方案；回答后继续暂存；`q`/取消/EOF 零写入 |

**`submit_intake` 时间（`items[].times[]`）与兼容规则**：

- 配置文件为 `~/.config/slatui/intake.yaml`（可用 `SLATUI_INTAKE_SPEC` 覆盖、
  `slt config intake show|path|init|edit` 管理）。模型入口启用 `.strict()` 校验，拒收
  `due_at` / `due_date` 等未知或旧名键以防静默丢时间。
- 纯新建优先使用 `items[].times[]`（每项至多一个 `scheduled` 和一个 `due`，含 `date`、
  `time_window`、`before`、`evidence`），允许日程与截止独立并存；禁止与外层
  `date` / `time_window` 混用。
- **日历解析与 `evidence` 核验（`src/ai/calendar.ts`）**：支持今天/明天/明儿/后天、
  含当日的裸星期、按周一起算的本周/下周星期（如 `本周一` / `this Monday` 严格取本周一，
  `下周五` / `下星期六` 取下个日历周）、缺年份的月日（不早于今日并处理闰日）、明年某月某日、
  下个月几号、元旦/元旦前一天、月底（`一月底`/`end of Jan`）及明确 `YYYY-MM-DD`。
  “一月底之前”等月底短语落在月末最后一天，`before: true` 仅用于严格早于某日的 `due`
  （不减月底）；“中午之前” / `before noon` / `by noon` 仅在 `role: "due"` 时解析为当日
  `12:00`（不减一天），`role: "scheduled"` 及普通“中午”保留为模糊备注。`evidence` 需按
  完整日期词边界匹配真实用户输入（含澄清与修订文本），拒绝截断子串（如“下周日”中的“周日”、
  “2028年1月5日”中的“1月5日”、“元旦前一天”中的“元旦”）、多日期片段及不支持的修饰；
  不支持的复合或序数限定（如“下个月第一周的周二”、“first Tuesday of next month”、
  “every Friday”、“Wednesday next week”、“周二后的周五”）同样会保守拒绝局部星期/日期
  截取，保留模型给出的合法明确 ISO 日期而不猜测新日历语义。
  保留无关补充前的有效依据。带明确钟点（含时区或正午截止）时 `hasBefore` 不减日期，显式
  `before: true` 配钟点仍拒绝。明确年份与 `before` 保持一致（已减一日不重复减，严格前不漏减，
  月底不减）；模型 `date` 与有效 `evidence` 冲突时（含旧依据对抗用户新修订日期，以及原句含
  多个日期且模型日期也直接受原句支持时）在 `submit_intake` 返回错误供模型自纠、在预览修订
  阶段显式报错零写入，快捷选择或跳过会清除过时 `evidence`。旧版无 `evidence` 的明确日期与
  外层 `date`+`time_window` 兼容。
- 默认 `intake.yaml` 将 `event.prep_steps`、`deliverable.scope`、`deliverable.due_date`、
  `plan.deadline` 设为非必填且默认不追问；显式自定义配置中的 `required` / `ask_if_missing`
  仍按用途生效（`due_date` 仅由 `role: "due"` 满足，缺失 `time_window` 与明确 `'tbd'`
  严格区分，快选/跳过直接写回同一份 `times[]` 而不混入外层槽位）。
- `single_card` 严格限 1 项并绑定显式 `project.existing_ref`（支持可见范围内唯一的精确
  项目标题，冲突/不可见/无效引用拒绝）；多独立目标用 `standalone_list`，同一目标步骤放入
  `checklist`，明确多阶段计划用 `tree`。未进入清单且非占位的明确 `prep_steps` 原样保留
  在备注（去重、不触发闹钟）。

**`propose_changes` 合并边界、身份绑定、冲突恢复与撤销粒度**：

- 输入 Schema 严格 `.strict()` 并拒收空白清单项；本地自动绑定 `target_id` /
  `expected_revision` / `expected_project_id` / `expected_refs`（不允许模型提供）。
- **同轮写入与合并**：Skill 提示要求一次提交完整单份计划；执行器允许经 `mergeStagedPlans`
  合并同轮多个互不冲突的 `propose_changes`（合并后仍须通过完整 `validateWritePlan` 校验），
  而同轮多次 `submit_intake`、混用 `submit_intake` 与 `propose_changes`、互不兼容的计划
  冲突（如双 `create_project`、未指定归属的合并改挂、同目标重复修改）、`ask_user` 混写入，
  以及有效写混杂无效/未知工具，均整轮拒绝、零落盘（跨轮重试仍支持）。
- **审批与 `smart` 例外**：CLI 确认与 Inbox 接受共用 `src/core/write-plan.ts`
  （`db.transaction(...).immediate()` 原子校验范围、版本、依赖与环）。仅 `cli_write_mode = "smart"`
  且交互 TTY 下，1–2 张纯新建卡片（无项目/更新/里程碑）可直接落盘，其余操作均需预览确认；
  混合或多项更新以单条 `proposal_type: "write_plan"`（`schema_version: 1`）原子入箱。
- **冲突恢复**：冲突时保留数据库最新卡片与待审提案。TUI Inbox 支持按 `R` 载入最新卡片与
  提案对照后再按 `y` 应用；若 `#编号` 或 `@slug` 项目/阻塞目标已被撤销重建为新记录，须重新
  选择或重新提交草稿。
- **撤销粒度区分**：接受 Inbox 或拆解草稿支持整批撤销（`draft-batch.ts` 记录多目标快照与
  新增依赖边，`slt undo` 仅撤销本批新增的边，不误删既有依赖）；直接 CLI 写入按记录的操作步
  撤销，不保证所有多条直接写入均整批撤回。

---

## 6. 核心 Zod Structured Output 契约

用于 `Ctrl+K` 浮窗、`slt ingest`、Daily Triage 与单卡拆子清单等确定性结构化输出场景：

```ts
// 1. Decompose / Ingest 草稿契约（存入 inbox_drafts.parsed_payload_json）
export const DraftTaskSchema = z.object({
  title: z.string().min(1),
  area_key: z.string().min(1),
  target_project_ref: z.string().nullable().default(null), // 优先复用已有项目 slug/id
  target_stage_title: z.string().nullable().default(null),
  kind: z.string().default("misc"),
  priority: z.enum(["low", "med", "high", "urgent"]).default("med"),
  status: z.enum(["backlog", "in_progress", "waiting"]).default("backlog"),
  due_at: z.string().nullable().default(null),             // ISO8601 或相对表达
  defer_until: z.string().nullable().default(null),
  external_ref: z.string().nullable().default(null),
  recurrence: z.enum(["daily", "weekly", "monthly", "yearly"]).nullable().default(null),
  blocker_note: z.string().nullable().default(null),
  notes: z.string().default(""),
  checklist: z.array(z.string().min(1)).default([]),
});

export const DraftMilestoneSchema = z.object({
  area_key: z.string().min(1),
  target_project_ref: z.string().nullable().default(null),
  venue: z.string().min(1),
  phase: z.enum(["abstract", "full", "rebuttal", "decision", "camera_ready", "release", "deadline", "custom"]),
  deadline_at: z.string().min(1),
  timezone: z.string().default("local"),
});

export const DecomposeDraftSchema = z.object({
  summary: z.string().min(1),
  suggested_area: z.string().min(1),
  create_project: z.object({
    area_key: z.string().min(1),
    slug: z.string().min(1),
    title: z.string().min(1),
  }).nullable().default(null),
  tasks: z.array(DraftTaskSchema).default([]),
  milestones: z.array(DraftMilestoneSchema).default([]),
});

// 2. Daily Triage 契约（按日缓存）
export const DailyTriageSchema = z.object({
  top_focus: z.array(z.object({
    seq_id: z.number().int().positive(),
    reason: z.string().min(1),
    next_action: z.string().min(1),
  })).max(3),
  warnings: z.array(z.object({
    severity: z.enum(["critical", "warning", "info"]),
    area_key: z.string(),
    message: z.string().min(1),
    seq_id: z.number().int().positive().nullable().default(null),
  })).max(5),
});

// 3. 单卡智能拆子清单契约（Card Detail 按 C）
export const ChecklistSplitSchema = z.object({
  items: z.array(z.string().min(1)).min(1).max(8),
});
```

---

## 7. 内置 Skill 规则与上下文骨架预算

`src/ai/skills.ts` 以静态编译的 TypeScript 模块按入口/能力组合中英文规则（零磁盘读取、零额外 LLM 路由调用、不按题目做正则分流），替代原先散落在多处且含硬编码示例的重复提示词：

- **`read_query`（`slt ask` / 只读查询）** 注入事实核验、全局排序与候选推荐规则。
  按截止时间从早到晚用 `due`，按优先级且同级按编号升序用 `priority`，
  先比优先级、同级再按截止时间排才用 `priority_due`。
  `queryAccountingRule(lang, { terminalResults })` 仅在支持终态输出的入口说明
  `answer_fields` 与 `result`。只读查询不注入建卡规则或 `submit_intake`、`propose_changes`、
  `ask_user` 等工具说明，也不加载 `intake.yaml`，损坏的录入配置不阻塞查询。
- **问答和录入修订共用的语言规则**只约束模型新写的内容。已有标题和直接引文逐字保留。
  描述性检索优先用快照里卡片所用语言的短关键词，未命中可换词。精确引文、代码、路径和
  编号按原文查找。译词只用来检索，答复依据可见卡片和工具返回的事实。
- **`capture_and_revise`（可写 `slt <text>` / `slt do`）**：按 `allowClarification` 开关切换澄清规则（非 TTY 与续轮/修订轮不指令调用 `ask_user`），启用 `captureItemCheckRule(lang, { itemTimes: true })` 并与动态 `intake.yaml` 槽位说明拼装；明确纯新建走 `submit_intake`（优先 `items[].times[]`）、修改或混合新建+修改仅交一份 `propose_changes`。无指定时区用本地 `YYYY-MM-DD` + 明确 `HH:mm`，明确 UTC/GMT 或固定偏移时保留原区日期与 `HH:mm UTC` / `HH:mm GMT±HH:mm` 由程序换算，模糊时段/时长留 `notes`，回执由程序生成。
- **`decompose_ingest` / `checklist_split` / `daily_triage` / `report_polish`**：各自使用最小必要规则集合与安全边界，不暴露不可用工具。
- **`composeIntakeMergePrompt`**：供澄清/修订 JSON 合并专用，启用 `{ itemTimes: true }` 复用共享排版/领域/时间规则且不提及任何工具名。

每次调用 AI 前，由 `src/ai/context.ts` 构造一份控制在 **~350–500 tokens** 的轻量工作区骨架注入 System Prompt（包含当前本机日期与时区，确保“下周三 / 明天”时间换算精准）：

- **当前时间**：`Now: 2026-12-19T02:14:00.000+08:00 (Sat)`
- **Areas**：`research (private) | oss (public) | life (private)`
- **活跃 Projects & Stages**：仅列 `{ slug, area, title, next_ddl, stages[] }`
- **关注会议**：`CVPR '27 (12d), SIGGRAPH (34d), ICCV '27 (88d)...`
- **可用 Kinds**：`paper, exp, meet, read, pr, issue, review, release, code, doc, errand, finance, health, trip, misc`

这样本地 35B 模型在单轮 prefill 阶段延迟极低，同时几乎不会重复造已有项目名。

---

## 8. 本地模型容错、离线入箱与健康诊断

### 8.1 三层结构化输出容错管线（适配本地与推理模型）
1. **Layer 1（原生模式）**：调用 Vercel AI SDK 原生 `Output.object({ schema })` / Tool Calling。
2. **Layer 2（文本提取降级）**：当某些本地 OpenAI 兼容服务端不完全支持 strict JSON Schema 时，自动降级为 `generateText` → **正则剥离 `<think>...</think>` 思考过程**（原生兼容 Qwen / DeepSeek 推理输出）→ 提取最外层 JSON 代码块 → `zod.safeParse()`。
3. **Layer 3（单次纠错重试）**：若 Zod 校验失败，将精简字段错误拼成 1 条纠正消息重试 **1 次**；仍失败则返回明确解析错误并保留原文，绝不静默丢弃。

### 8.2 异步体验与取消
- 问答类命令（`slt <问题>` / `slt ask` / `slt report --ai`）采用 `streamText` 流式输出到终端，首字延迟低；
- 所有 AI 调用透传 `AbortController`：TUI 按 `Esc`、CLI 按 `Ctrl+C` 立即中断 HTTP 请求并释放资源；
- `inbox_drafts` 增设 `parse_state`（`'parsed' | 'unparsed' | 'failed'`）字段，支持离线先存原文、联网或启动本地模型后在 `[4] Inbox` 按 `p` 补解析。

### 8.3 健康诊断命令：`slt doctor --ai`
- 逐一检查配置的 Profile（验证环境变量 / `api_key_cmd` 是否存在、尝试向 `base_url` 发轻量探测请求、汇报首字节延迟与 `trust` 档位），快速定位本地服务未启动或端口错误。

---

## 9. 离线确定性测试策略

- 通过依赖注入将 Vercel AI SDK 的 `LanguageModel` 工厂抽象在 `src/ai/router.ts`，单测全部注入内存 Mock Model，**0 真实网络请求**；
- 必测回归集：
  1. **隐私路由红线**：`research`/`life` 与自由文本 `slt <text>` 在私有模型缺失时必须抛错，绝不路由至 `trust = "cloud"`；
  2. **Typo 防误触**：`slt doctro` / `slt syncc` 命中拼写提示，绝不触发 AI；`slt 明天交房租` / `slt what is due this week` 正常进入 AI 分发；
  3. **Write Mode 护栏**：验证 `smart` 模式下单卡直写并可 `slt undo`、≥3 张卡/建项目/非 TTY 触发确认或转存 `Inbox`；`slt ask` 绝不注册写工具；
  4. **本地推理模型容错**：含 `<think>...</think>` 包裹的 JSON、带多余 markdown 围栏的 JSON、首轮字段缺漏经 1 次重试修复后通过 Zod 校验；
  5. **离线降级入箱**：私有模型连接失败时 `slt ingest` 将原文以 `parse_state = 'unparsed'` 安全写入 `inbox_drafts`。
