# slatui (`slt`)

English | [简体中文](README-zh.md)

Local-first, **Board-first** terminal task kanban & conference deadline radar built for researchers
and high-concurrency engineering workflows on Windows x64 and Linux (Arch / CachyOS + Hyprland / Wayland).

## Features

- **Multi-area Board-first TUI (`research` / `oss` / `life`)**:
  - Glassmorphism-friendly transparent canvas (`ui.transparent = true` by default).
  - Dual Board perspectives toggled with `g`: **Area** columns (cross-area overview) and **Status**
    columns (`Backlog` / `In Progress` / `Waiting` / `Done`).
  - Three responsive layout breakpoints: **wide** (`>= 130` cols), **medium** (`90–129` cols with
    smooth sliding column window), and **narrow** (`< 90` cols single-column tabs).
  - Inline Quick Capture (`a`), deferred-task hiding/toggle (`V`), Done folding/toggle (`D`), bulk
    archiving (`A`), recurring task rollover (`+daily`/`+weekly`/`+monthly`/`+yearly`), and `u`
    undo.
- **Four cohesive views + global overlays**:
  - **`[1] Board`**: Task-only Kanban board (`node_type = 'task'`) with project/stage context,
    checklist progress, dependency blocker counts, and deadline urgency badges.
  - **`[2] Tree`**: 65/35 split hierarchy (`Area → Project → Stage → Task`) plus Scope Inspector,
    fold/expand (`h`/`l`), child creation (`n`), and Scope-to-Board jump (`Enter`).
  - **`[3] Radar`**: Cross-area active hard deadlines & multi-stage conference pipelines, watched
    conference updates, and Today & Next 7d Agenda, with Conference Browser (`c`), bind (`b`),
    re-target (`R`), lock toggle (`L`), change ack (`x`), sync (`s`), and Daily Triage (`t`).
  - **`[4] Inbox`**: 36/64 split AI draft review queue (`[PIPE]`/`[CLIP]`/`[MANUAL]`,
    `[LOCAL]`/`[CLOUD]`, `[PARSED]`/`[UNPARSED]`/`[FAILED]`), raw/structured toggle (`r`), area
    override (`e`), AI parse/re-parse (`p`), transactional accept (`y`/`Enter`), and discard (`d`).
  - **Global overlays**: Floating Command Palette (`?` / `:`), Visual Config & Keybindings (`config`
    command — live `ijkl`/`vim` preset switching, conflict guard, atomic save), Card Detail
    (`Enter` — interactive checklists, dependencies, `xdg-open` links, inline edits, `C` AI
    checklist split), AI Decompose (`Ctrl+K`), Fuzzy Jump (`/` / `Ctrl+P`), Scope filter (`f`), and
    dynamic Help (`F1` / `help` command).
- **Automated conference monitoring (`ccf-ddl` + custom TOML)**:
  - Incremental `allconf.yml` sync with `ETag` (`304 Not Modified`) plus local
    `~/.config/slatui/conferences.toml` support (flat and nested formats).
  - Accurate `AoE` / timezone conversion, watchlist diff detection (`NEW_EDITION`, `TBD_RESOLVED`,
    `DEADLINE_MOVED`, `MILESTONE_ADDED`), `locked = 1` protection against upstream overwrites, and
    lossless one-key project re-targeting (tasks, checklists, and custom milestones preserved).
- **Linux / Hyprland desktop integration**:
  - Millisecond-fast `slt waybar` JSON output (all areas or `--area`-filtered).
  - Deduplicated desktop notifications via `slt notify` (`15m` meetings, `7d`/`3d`/`24h`/`overdue`
    deadlines, and conference changes).
  - `slt init-desktop` generates statically inlined `systemd --user` timers/services, Waybar JSONC,
    and Hyprland Scratchpad (`special:slatui`) configuration templates.
- **Privacy-first multi-protocol AI (Vercel AI SDK)**:
  - Supports four protocols: `openai-compatible` (e.g. local Strata `Qwen4-35B` on `127.0.0.1:8184`,
    llama.cpp, vLLM, Kimi), `anthropic` (Claude), `openai`, and `google` (Gemini).
  - **Fail-closed privacy routing**: `research`, `life`, `privacy = "private"` nodes, and
    unspecified free-text CLI inputs (`slt <text>`) strictly require a `trust = "private"` profile
    and never silently fall back to cloud.
  - Three-layer structured output pipeline with real-time `<think>...</think>` stream filtering,
    single corrective retry, fatal network/timeout fast-fail, and lazy-load-safe `GET /models`
    endpoint probing (`slt doctor --ai`).
  - Declarative **`intake.yaml` paradigm engine**: brand-new captures run through `submit_intake`
    with 3-state slots (`known` | `tbd` | `missing`), optional coexisting `scheduled_at` and
    `due_at` times per card (including exclusive "before date" deadlines), and deterministic
    compilation into either a **single Board card + `[x]`/`[ ]` checklist** or an ASCII-previewed
    **Project → Stage → Task tree** (`target_stage_title` supported in Board commit and Inbox).
    Default `intake.yaml` keeps non-critical details optional so ordinary tasks do not trigger
    unnecessary follow-ups; explicit `required`/`ask_if_missing` rules in a custom `intake.yaml`
    continue to be honored.
  - Built-in capability-gated AI skill rules (`src/ai/skills.ts`, statically compiled with zero
    extra LLM router calls): `slt ask` receives only read/grounding/recommendation rules and zero
    write tools, does not load `intake.yaml` (so a broken intake file never blocks read-only
    queries), and prints deterministic `count`/`ids`/`id_time` output when the model selects a
    single `query_tasks` call that completely answers the request (lists, recommendations, and
    multi-read steps return bounded structured facts for synthesis). Writable CLI turns gate
    `ask_user` guidance strictly on actual tool availability.
  - Unified staged write plan (`propose_changes`) for task updates, inline ANSI interactive
    clarification quick-picks and plan preview (`↑/↓` navigate, `Space` toggle `[ ]`↔`[x]` /
    single-select, `d`/`Backspace` exclude or restore items with dimmed strikethrough, `Enter`
    confirm, `r` or direct typing to revise, `i` save to Inbox, `n`/`Esc` cancel — pure Bun without
    alt-screen), read-only `slt ask`, no delete tools, and typo protection so mistyped commands like
    `slt doctro` never trigger AI.

## Core Stack

- **Runtime & Bundler**: [Bun](https://bun.sh/) (`bun run` for dev, `bun build --compile` for
  standalone binary)
- **TUI**: [OpenTUI](https://opentui.com/) (`@opentui/react` + `@opentui/core`)
- **Storage**: `bun:sqlite` in WAL mode (`~/.local/share/slatui/slatui.db`)
- **Conference Sync**: `ccf-ddl` (`allconf.yml`) + `~/.config/slatui/conferences.toml`
- **AI**: Vercel AI SDK (`ai`, `@ai-sdk/openai-compatible`, `@ai-sdk/anthropic`, `@ai-sdk/openai`,
  `@ai-sdk/google`) + Zod

## Quickstart

```bash
# Install dependencies
bun install

# Launch interactive TUI in development
bun run slt

# Inspect CLI help and database health
bun run slt --help
bun run slt doctor

# Full verification gate (Biome check + TypeScript + tests)
bun run check

# Build standalone binary (dist/slt) or install to ~/.local/bin/slt
bun run build:bin
bun run install:bin
```

### Windows x64

Use Windows Terminal and Bun 1.4.5 (the CI version). Bun 1.3.14 cannot read this
repository's lockfile. In PowerShell, run the following from the repository root.

```powershell
bun install --frozen-lockfile
bun run build:bin
.\dist\slt.exe doctor
.\dist\slt.exe
```

`bun run install:bin` copies the executable to `$HOME\.local\bin\slt.exe`. Add that
directory to your user PATH to run `slt` anywhere. Use `slt doctor` to see the active
paths. Windows keeps the same home-relative directories and XDG/SLATUI overrides as Linux.

`config edit` uses VISUAL, EDITOR, then Notepad. Editor commands with arguments and
`api_key_cmd` use Windows PowerShell. Links open with the system handler. Desktop
notifications use Windows toast notifications. For periodic reminders, schedule
`slt.exe notify` in Task Scheduler while signed in. The `init-desktop` templates
target Linux only. Quote task IDs such as `slt show '#1'` in PowerShell.

## CLI Quick Reference

| Command | Purpose |
| --- | --- |
| `slt` | Launch interactive Board-first TUI |
| `slt add "<text>" [flags]` | Quick-capture task, project, or stage (`#kind @area/proj !prio due: defer: +weekly`) |
| `slt ls [flags]` | List tasks, projects, or stages (`-a`, `-p`, `--scope`, `-s`, `-k`, `--deferred`, `--json`) |
| `slt show <#id\|slug>` | Show full details, checklists, dependencies, links, and notes |
| `slt card export <#id\|slug> [-o <path>]` | Export strict v1 YAML for a card (stdout default; refuses overwrite, mode `0600`) |
| `slt card check <file>` | Validate YAML schema, readonly guards, and SHA-256 revision conflict (read-only) |
| `slt card apply <file>` | Atomically apply card YAML edits back to SQLite (keeps both sides on conflict) |
| `slt mv <#id> <status>` | Move status (`backlog` \| `wip` \| `waiting` \| `done`) |
| `slt done <#id>` | Mark node done (automatically rolls recurring tasks) |
| `slt undo` | Undo the last reversible action |
| `slt sync [--force] [--notify]` | Sync `ccf-ddl` and custom `conferences.toml` (optional change alerts) |
| `slt conf <cmd>` | `list`, `watch`, `unwatch`, `bind`, `retarget`, `changes` |
| `slt milestone <add\|ls>` | Manage cross-area hard deadlines and milestones |
| `slt notify [--dry-run] [--json]` | Evaluate and dispatch pending `notify-send` alerts |
| `slt waybar [--area <keys>]` | Output millisecond Waybar custom module JSON |
| `slt report [--since 7d] [--area <key>] [--ai]` | Generate deterministic or AI-polished Markdown/JSON report |
| `slt export [--format md\|json] [-o <path>]` | Export workspace snapshot |
| `slt init-desktop [--install-systemd] [--print]` | Generate `systemd --user`, Waybar, and Hyprland integration files |
| `slt config <cmd>` | Manage `config.toml`, `intake.yaml`, & AI profiles (`show` \| `path` \| `init` \| `get` \| `set` \| `edit` \| `intake` \| `ai`) |
| `slt ask "<question>"` | Read-only natural-language query (zero write tools) |
| `slt do "<instruction>" [--mode confirm\|smart\|inbox]` | Natural-language action with staged plan review (`[Y/r/i/n]`) |
| `slt ingest [text] [--notify]` | Parse piped/clipboard/manual text into Inbox draft (fail-closed) |
| `slt triage [--area <key>] [--refresh] [--json]` | Cached daily top-3 focus & warnings |
| `slt "<natural language>"` | Free-text AI command (defaults to private local profile) |
| `slt doctor [--ai]` | Check XDG paths, config, SQLite WAL health, and AI endpoints (`GET /models` only) |

## Conference deadlines and submission plans

```bash
# Search the local catalog, including the edition year
slt conf list --query "ISSTA 2027"
slt conf list --query ISSTA --year 2027

# Ask a read-only question or review a project before saving
slt ask "Check the official ISSTA 2027 research paper and abstract deadlines."
slt do "Plan my ISSTA 2027 submission with experiments, a paper and slides for my advisor." --mode confirm
```

The conversation stays in your terminal scrollback. When a follow-up question
includes verified deadlines, compare local and conference times side by side.
On narrow terminals the two times appear on separate lines. At a free-text prompt,
press Enter to skip the question or `q` to cancel.

In the plan preview, use ↑/↓ to select a task or deadline and `d` to exclude
or restore it. Press Enter to apply the remaining changes, `r` to revise,
`i` to save a draft to Inbox, or Esc to cancel. Set `NO_COLOR=1` to turn off
color. You can pipe the answer from `slt ask` without the status messages,
which go to stderr.

For a named edition, the AI can call `query_conferences` even before the first `slt sync`.
It checks the local catalog first and can fetch the public CCF-DDL feed if data is missing
or stale. For missing deadlines or an explicit request to check the official site, it can
search the [Researchr directory](https://conf.researchr.org/) for the matching edition
and read its research paper dates. Coverage depends on the conference and track.

The lookup downloads public indexes and matches them locally. Only the selected public
edition page needs a conference-specific request. Prompts, card text and project titles
stay out of these requests. Run `slt config set sync.ai_conference_lookup false` to use
only local conference data. This setting leaves manual `slt sync` available.

Lookups leave the catalog, watches and existing milestones unchanged. A submission plan
can reference a result from the same conversation. The preview shows the source and
both local and conference times. Saving the plan captures a snapshot of those dates.
For ongoing tracking, bind a synced edition with `slt conf bind`. Binding creates its
own milestones, so exclude the snapshot dates from the preview if you plan to bind.

## Single-Card YAML Editing (`slt card`)

SQLite remains the single source of truth; you can export any card to strict v1 YAML, edit it in
your preferred editor, validate it, and apply it back atomically:

```bash
slt card export '#12' -o card-12.yaml   # refuses to overwrite an existing file (0600)
# edit title, kind, priority, status, times, notes, tags, links, or checklist
slt card check card-12.yaml             # read-only schema + conflict check
slt card apply card-12.yaml             # atomic writeback; never overwrites your file
```

- **Checklist items**: keep `id` for existing items (so renames, toggles, and reorders preserve
  identity), omit `id` when adding a new item, and remove an item from the list to delete it.
- **Metadata & identity**: keep `schema_version`, `revision`, `node_id`, `seq_id`, `node_type`, and
  `readonly` fields unchanged (use CLI or TUI commands to change area, project, stage, privacy,
  archive state, or dependencies).
- **Time formats**: use absolute times—ISO8601 with timezone (e.g. `2027-01-15T17:00:00Z`) or
  `YYYY-MM-DD HH:mm`. `due_at` and `defer_until` also accept `YYYY-MM-DD`; `scheduled_at` requires
  an explicit clock time. Relative or ambiguous values like `tomorrow`, `2h`, or `15:00` are rejected.
- **Conflict recovery**: if another process edits the card or its checklist after export, `check`
  and `apply` abort without modifying SQLite or your file. Export the latest copy to a new path
  (`slt card export '#12' -o card-12.latest.yaml`), keep the newly exported `revision`, merge your
  local edits into the new file, and run `slt card apply card-12.latest.yaml`.

## Keybindings Overview

Default preset is **`ijkl`** (`i`/`j`/`k`/`l` + Arrows; switch live to **`vim`** via `:config preset vim` or the `config` overlay under `[keybindings]`):

| Scope | Keys (`ijkl` default / `vim`) | Action |
| --- | --- | --- |
| Global | `?` / `:` | Floating Command Palette (`config`, `help`, `add`, `scope`, ...) |
| Global | `F1` | Dynamic Keybindings Help overlay |
| Global | `1` / `2` / `3` / `4` | Switch Board / Tree / Radar / Inbox |
| Global | `Ctrl+K` | AI Decompose overlay (`Tab` switches local/cloud in input/error) |
| Global | `/` / `Ctrl+P` | Fuzzy Jump across nodes & conferences |
| Global | `u` / `q` | Undo / Quit |
| Board | `i` `j` `k` `l` (`h` `j` `k` `l`) / Arrows | Navigate columns and cards |
| Board | `J` `L` (`H` `L`) | Move card across columns |
| Board | `g` / `Space` / `Enter` / `f` | Toggle Area/Status / cycle status / Detail / Scope |
| Board | `a` / `e` / `d` | Quick Capture / rename title / soft-archive (`u` undo) |
| Board | `D` / `V` / `A` | Toggle Done / toggle deferred / archive Done |
| Detail | `i` `k` (`k` `j`) `Space` / `c` `C` `x` | Checklist nav & toggle / add, AI split, delete |
| Detail | `e` `n` `t` `T` `f` `b` `r` | Edit title / notes / due / scheduled / defer / blocker / ref |
| Detail | `s` / `p` / `L` `o` `Tab` / `d` | Status / priority / add, open, cycle link / soft-archive |
| Tree | `j` `l` (`h` `l`) / `Enter` / `n` `a` `e` `d` | Fold & expand / Scope or Detail / new child, capture, rename, archive subtree |
| Radar | `Tab` / `c` `w` `b` `R` `L` `x` `s` `t` | Switch pane / browse, unwatch, bind, retarget, lock, ack, sync, triage |
| Inbox | `i` `k` (`k` `j`) / `y` `Enter` / `p` `e` `r` `d` | Navigate / accept / AI parse / area override / raw toggle / discard |

### Review and AI shortcuts

Press `a` for local capture. Use `?` to search actions across views. In the AI
overlay (`i`), `Ctrl+R` toggles between a draft and a read-only question.
`Tab` switches routes, `Shift+Enter` inserts a line, and `Ctrl+S` stores the raw
material locally for later parsing with `p` in Inbox.

In a draft preview, press `v` to select items with Space and edit the title
(`e`), project (`p`), stage (`g`) or date (`d`). Press `s` to keep the selected
items or Esc to cancel. Enter or `y` applies the preview. In narrow Inbox lists,
Enter opens the preview first. If another process edits a target card before you
confirm, press `R` to load the latest card alongside the proposal, review it,
and then press `y` to apply. If a `#id` or `@slug` project/blocker target was
replaced (for example undone and recreated), re-pick or resubmit the draft
instead of overwriting the new record.

Undo (`u` / `slt undo`) operates on the recorded undo unit: accepting an Inbox
or decompose draft rolls back the entire batch atomically (removing only newly
added dependency edges, and refusing if affected records changed since), while
direct CLI writes undo per recorded action step rather than guaranteeing
whole-batch rollback for every multi-item command.

## Configuration (`~/.config/slatui/config.toml`)

You can configure `slatui` without editing TOML by hand using `slt config`:

```bash
# Create an annotated config template and inspect paths
slt config init
slt config path

# One-line setup for local Strata Qwen4-35B (auto-discovers model via GET /v1/models)
slt config ai add qwen-local --protocol openai-compatible --trust private \
  --base-url http://127.0.0.1:8184/v1 --set-default

# Add a cloud profile (env var name only — never plaintext keys)
slt config ai add kimi --protocol openai-compatible --trust cloud \
  --base-url https://api.moonshot.cn/v1 --model kimi-k2.5 \
  --api-key-env MOONSHOT_API_KEY --set-default

# Inspect profiles, switch routes, or tweak settings
slt config ai list
slt config ai use triage qwen-local
slt config set ui.transparent true
```

Do **not** store raw API keys in `config.toml`; use `api_key_env` or `api_key_cmd`.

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

[sync]
ai_conference_lookup = true
auto_sync_interval_hours = 24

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

# Local Strata Qwen4-35B (lazy-load friendly; `slt doctor --ai` never wakes the GPU)
[ai.profiles.qwen-local]
protocol = "openai-compatible"
trust = "private"
base_url = "http://127.0.0.1:8184/v1"
model = "qwen4-35b"
temperature = 0.2

# Cloud providers (explicitly opted into for public areas or via --route cloud / Tab)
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

### Optional OMP Kimi K3.2 Flash profile

Sign into Kimi Code in OMP. Check the exact selector and add a cloud profile.

```sh
omp models find k3.2-flash
slt config ai add --preset omp-kimi
slt config ai list
slt ask "Which public OSS tasks are due?" --area oss --profile omp-kimi
slt "Add a task to check CSV export in OSS tomorrow" --profile omp-kimi
```

The last two commands send the supplied text to Kimi Code (`kimi-code/k3.2-flash`).
The preset stores the command `omp token kimi-code` and resolves it at runtime.
The app runs its own board tools. Use only public text with this profile.
Free text without a separate `--profile` flag still requires a private model.

In a terminal, smart mode writes small, clear tasks directly. An inferred edit
without a card number needs confirmation. Piped commands save drafts to Inbox.
Use `slt ask` for read-only access. Set `SLATUI_TRACE_TOOLS=1` to see tool names
on stderr without printing arguments or results. When terminal output mode is
enabled, model preamble text emitted alongside staged writes is suppressed and
task-creation receipts print the actual persisted scheduled/due times (omitting
clock times for date-only deadlines).

For natural-language capture, a card can carry both a scheduled time and a
deadline independently. Common calendar phrases (today/tomorrow/day after
tomorrow, bare weekdays including today, `this`/`next` ISO Mon–Sun weeks,
month-day without year, next-month day, New Year's Day, month-end, and explicit
`YYYY-MM-DD`) are resolved by the app using contiguous `evidence` from your
actual input. Month-end deadlines (such as "end of Jan" / "一月底之前") stay on
the last day of that month, strict "before DATE" deadlines map to the end of
the previous local day, and "before noon" / "中午之前" sets `12:00` local time.
Vague windows such as “early Monday” or plain “noon” stay in the notes.
Unsupported modifiers (such as “last Friday” or “two weeks from now”) are not
guessed. A date-only deadline ends at the end of the local day. Recurring tasks
without a schedule or deadline repeat on completion. Weekdays in notes do not
trigger reminders. Each command is independent, so include the card number or
restate the task when following up.

Read-only `slt ask` does not depend on `intake.yaml`. Try a specific question
like “Which cards have both a schedule and a due date? Return only the IDs in
due order.” Filters apply before counting, sorting, and paging. When the model
chooses exact output (`count`, `ids`, or `id_time`) for a single query, the app
prints the ordered result directly. Descriptive answers still involve the model,
so strict ordering is not guaranteed for arbitrary free text. Older list output
requests fall back to bounded lookup. Any turn that requests exact or legacy
list output and moves to synthesis stays read-only. In read-only mode, if two
consecutive steps each run one identical successful task query and return the
same data, the next step asks the model to summarize without tools. Normal
lookups and write paths stay unchanged.

## Desktop Integration (Arch / Hyprland)

```bash
# Preview generated templates without writing files
slt init-desktop --print

# Write systemd --user units, Waybar snippet, and Hyprland config
slt init-desktop --install-systemd
```

See the generated `~/.config/slatui/desktop/` files for Waybar styling classes
(`.critical`, `.warning`, `.normal`, `.idle`) and the `special:slatui` scratchpad rule.

## Documentation

- [README-zh.md](README-zh.md) — Simplified Chinese README
- [docs/PRD-zh.md](docs/PRD-zh.md) — Product requirements, views, conference monitoring & roadmap
  (Simplified Chinese)
- [docs/ARCHITECTURE-zh.md](docs/ARCHITECTURE-zh.md) — Technical architecture, SQLite schema, sync
  engine & desktop integration (Simplified Chinese)
- [docs/AI-DESIGN-zh.md](docs/AI-DESIGN-zh.md) — Multi-protocol AI SDK design, privacy routing,
  structured output pipeline & Tool Calling spec (Simplified Chinese)
