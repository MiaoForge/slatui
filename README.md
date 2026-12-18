# slatui (`slt`)

Local-first, **Board-first** modern terminal task kanban & conference deadline radar built for researchers and high-concurrency engineering workflows on Linux (Arch / CachyOS + Hyprland / Wayland).

## Core Stack

- **Runtime & Bundler**: [Bun](https://bun.sh/) (`bun run` for dev, `bun build --compile` for standalone binary)
- **TUI**: [OpenTUI](https://opentui.com/) (`@opentui/react` + `@opentui/core`)
- **Storage**: `bun:sqlite` in WAL mode (`~/.local/share/slatui/slatui.db`)
- **Conference Sync**: `ccf-ddl` (`allconf.yml`) + local `~/.config/slatui/conferences.toml`
- **AI**: Vercel AI SDK + Zod structured outputs with local-first privacy routing

## Quickstart

```bash
# Install dependencies
bun install

# Run CLI / TUI in development
bun run slt --help
bun run slt

# Typecheck & test
bun run typecheck
bun test

# Build standalone binary (dist/slt) or install to ~/.local/bin/slt
bun run build:bin
bun run install:bin
```

## Documentation

- [docs/PRD-zh.md](docs/PRD-zh.md) — Product requirements, multi-area Board/Tree/Radar/Inbox views, conference monitoring & roadmap (Simplified Chinese)
- [docs/ARCHITECTURE-zh.md](docs/ARCHITECTURE-zh.md) — Technical architecture, SQLite schema, sync engine & desktop integration (Simplified Chinese)
- [docs/AI-DESIGN-zh.md](docs/AI-DESIGN-zh.md) — Universal AI SDK protocols, `slt <natural language>` routing, privacy guardrails & Tool Calling spec (Simplified Chinese)
