# slatui (`slt`) Agent & Contributor Guidelines

Working guidelines for developing and maintaining `slatui`. Read
[docs/PRD-zh.md](docs/PRD-zh.md), [docs/ARCHITECTURE-zh.md](docs/ARCHITECTURE-zh.md),
and [docs/AI-DESIGN-zh.md](docs/AI-DESIGN-zh.md)
before making structural or product-level changes. If a requirement conflicts
with existing code or docs, surface the conflict and ask rather than guessing.

## 1. Investigation & Change Scope

- Read the affected modules, callers, schema definitions, and nearby tests
  before editing. Separate verified facts from assumptions.
- Reproduce issues through real entry paths (CLI invocation, TUI interaction,
  SQLite multi-process access, `ccf-ddl` sync input) instead of forcing
  impossible internal states. Only report or fix bugs reachable through actual
  usage or supported interfaces.
- Reuse existing domain repositories, config loaders, and time/parser utilities
  in `src/core` and `src/config` before introducing new helpers.
- Fix root causes rather than masking symptoms. Assess impact across callers,
  SQLite invariants, concurrent WAL readers/writers, CLI startup latency,
  standalone binary bundling, and AI privacy routing.
- Keep edits minimal and cohesive. Split independent changes, avoid unrelated
  cleanup or speculative abstractions, and never remove or weaken schema checks,
  cycle guards, or privacy guards without a concrete justification.

## 2. Architecture & Core Invariants

Maintain explicit module boundaries and one-way dependencies:

- **Pure domain core**: `src/core/` owns SQLite access, migrations, and domain
  logic (`nodes`, `checklists`, `deps`, `conferences`, `milestones`, `inbox`,
  `activity`, `notifications`). It must never import from `src/tui/`,
  `src/ai/`, `@opentui/*`, or desktop shell wrappers (`notify-send`, `xdg-open`).
- **Thin lazy-loaded CLI**: `src/cli/index.ts` parses arguments and dynamically
  `import()`s heavy subsystems (`src/tui/`, `src/ai/`) only when invoked. Short
  commands (`waybar`, `notify`, `add`, `ls`, `show`, `mv`, `done`, `doctor`)
  must stay millisecond-fast and avoid loading OpenTUI or AI SDKs at startup.
- **Dual-mode runtime compatibility**: All code must work identically under
  `bun run` (development) and `bun build --compile` (standalone binary).
  SQL migrations and desktop integration templates must remain statically
  inlined as TypeScript modules—never read loose asset files relative to
  `import.meta.dir`.
- **SQLite WAL & data integrity**:
  - Every database connection runs with `WAL` (for file-backed DBs),
    `busy_timeout`, and `foreign_keys = ON`.
  - Multi-step mutations (card transitions + activity logs, inbox acceptance,
    conference sync + milestone updates, project re-targeting) execute inside
    `db.transaction()`.
  - Only `node_type = 'task'` records appear on the Board; granular steps belong
    in `checklists`.
  - Upstream `ccf-ddl` sync must never overwrite user-locked (`locked = 1`)
    milestones.
- **Default-safe AI privacy**: Projects default to `private`. Private projects
  and unspecified research text must route strictly to the configured local
  profile and fail clearly if unavailable—never silently fall back to a cloud
  provider.

## 3. Code Style & Documentation

- Write strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`).
  Express domain intent through clear types, Zod schemas, and explicit error
  boundaries; avoid `any` escapes and circular imports.
- Keep code and documentation clean and readable. Wrap prose comfortably
  (~80–100 columns) without breaking URLs, Markdown tables, SQL DDL, or
  indivisible literals. Do not reformat unrelated files.
- Comments explain non-obvious constraints, invariants, or tradeoffs rather than
  restating code. Leave accurate existing comments intact; update only affected
  lines in place.
- Documentation layout and language:
  - Write user-facing documentation (`README.md`, release notes at
    `docs/release/releasenote-<tag>.md`) in English by default.
  - Use a `-zh` filename suffix for Simplified Chinese documents (for example,
    `README-zh.md`, `PRD-zh.md`).
  - Keep active guides and specs in `docs/`; move superseded drafts or design
    experiments to `docs/archive/`.

## 4. Testing & Pre-Commit Verification

- New features and bug fixes require focused regression tests. For bugs, verify
  the test fails before the fix and passes afterward when practical (otherwise
  note the limitation).
- Assert meaningful observable behavior (database rows, constraint enforcement,
  CLI stdout/exit codes, `AoE`/timezone conversion, diff detection, milestone
  lock protection, privacy routing). Avoid brittle implementation-mirroring
  tests or flaky sleeps.
- Keep tests 100% deterministic and offline:
  - Use `:memory:` SQLite or temporary directories via `SLATUI_DATA_DIR`,
    `SLATUI_CONFIG`, and `SLATUI_CACHE_DIR`. Never touch real user XDG paths.
  - Mock or use fixture files for `ccf-ddl` HTTP fetches, LLM calls, and
    desktop notification commands.
- Verification workflow:
  1. Run targeted tests first: `bun test <file-path>`.
  2. Run the repository check suite before handoff or commit: `bun run check`
     (`biome check` + `tsc --noEmit` + `bun test`).
  3. Whenever dependencies, `scripts/build.ts`, migrations, or OpenTUI imports
     change, also verify `bun run build:bin` and smoke-test `./dist/slt doctor`
     against a temporary `SLATUI_DATA_DIR`.
- Fix failures and rerun checks. Never silence errors, skip valid tests, or
  report an unrun check as passing.

## 5. Git Workflow, Commits & Boundaries

- **Strict autonomy boundaries**:
  - Never commit, push, amend, rebase, force-push, or create PRs/Issues
    (including drafts) unless explicitly requested by the user.
  - Never overwrite or discard uncommitted user changes.
- **Commit conventions (Conventional Commits, English)**:
  - Format: `<type>(<scope>): <imperative summary>` (scope optional).
  - Standard types: `feat`, `fix`, `refactor`, `docs`, `test`, `build`, `ci`,
    `chore`, `perf`, `style`.
  - Scopes follow repository modules: `core`, `db`, `config`, `cli`, `tui`,
    `board`, `tree`, `radar`, `sync`, `ai`, `desktop`.
  - Keep each commit focused on one logical, verified milestone. Mark breaking
    schema, config, or CLI changes with `!` and explain migration steps in a
    `BREAKING CHANGE:` footer.
  - When a body is needed, write 1–2 short factual paragraphs explaining prior
    behavior, motivation, and new behavior. Avoid stock filler, diff
    restatements, and build/test output logs inside commit messages.
  - Inspect the staged diff before committing; exclude secrets, `.db` files,
    `dist/`, and temporary artifacts.
- **Handoff summary** (always in conversation, separate from commit messages):
  concisely report the root cause or change, affected surface, test coverage
  rationale, exact verification commands and results, and any remaining gaps.
