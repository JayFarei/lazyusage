# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

A TypeScript/Bun monorepo that provides interactive usage monitoring for Claude CLI, Codex CLI and Grok Build CLI. The primary interface is an OpenTUI/SolidJS terminal dashboard with real-time metrics, usage charts, and per-project ledger data.

## Architecture

```
packages/
  core/   - Data collection, parsing, aggregation, formatting (pure TS)
  cli/    - TUI application + CLI commands (OpenTUI/SolidJS + Commander)
  e2e/    - E2E tests via tmux (resolution, soak, visual equivalency)
tests/
  tui/    - Unit/snapshot tests for hooks and components (Bun test)
  core/   - Unit tests for parsers, chain, token refresh
examples/
  agent_integration.ts   - Full agentic capacity loop (TypeScript)
  agent_integration.sh   - Full agentic capacity loop (bash)
skills/
  lazyusage/             - Canonical agent skill + prompt templates
docs/
  design/                - Design documents (prediction, daemon)
  research/              - Research notes
scripts/
  build.ts - Pre-bundle CLI for fast cold starts
```

## Running the CLI

```bash
# Build first (one-time, for fast startup)
bun run build

# Interactive TUI (default, runs from dist/)
bun run lazyusage
bun run lazyusage claude
bun run lazyusage codex
bun run lazyusage grok

# Development mode (no build, uses Babel transform)
bun run lazyusage:dev

# Text snapshot (all fields, single line per service)
# Format: "Session: 17% allowance used, 42% time elapsed, 25% capacity remaining (resets 4:00pm) | ..."
bun run lazyusage:dev --text

# Capacity-only snapshot (most compact agent output)
# Format: "Session: +25% | Weekly: +18% | Fable: +22% [Subscription: max]"
# capacity remaining = time elapsed % - allowance used % (positive = ahead of pace)
bun run lazyusage:dev --capacity
bun run lazyusage:dev claude --capacity        # single service
bun run lazyusage:dev --capacity --json        # JSON, capacity_remaining only
bun run lazyusage:dev --capacity --json --live # NDJSON stream, capacity only

# JSON snapshot (structured, all fields including time_elapsed_pct and capacity_remaining)
bun run lazyusage --json

# Continuous NDJSON stream
bun run lazyusage --json --live

# Quota-aware provider pick (shared with GET /pick)
bun run lazyusage pick --providers claude,codex --json

# HTTP server
bun run lazyusage:dev --serve --port 3000
```

## Running Tests

```bash
# Core unit tests (parsers, chain, token refresh)
bun test tests/core/

# TUI component tests (requires OpenTUI preload)
bun run test:tui

# All E2E tests (requires tmux)
bun run test:e2e

# Visual equivalency tests (requires tmux + golden masters)
bun run test:visual

# Long-running soak test - 10 min (requires tmux)
bun run test:soak

# Regenerate golden masters
bun run capture-golden
```

## Key Architecture Details

### Data Flow

1. `PersistentFallbackChain` (core): API -> token refresh -> PTY -> cache -> fallback zeros
2. `ClaudeCredentialStore` (core): OAuth token refresh with Keychain + file persistence
3. `UsageStore` (core): SQLite snapshot storage for history (30-day auto-cleanup)
4. `useLedgerData` (cli/tui): Reads JSONL files to build per-project usage ledger
5. `useMetrics` (cli/tui): Reactive signals for live metric state

### TUI Layout (OpenTUI/SolidJS)

- One row per visible service (bars left, stats right); services come from the `SERVICES` registry in `packages/core/src/services.ts`
- `ServicePanel` fits each metric's rows to the panel height (`fitMetricRows`), so three rows still render at 80x24
- `ServicePanel`: horizontal bar chart with time markers (shared 30s tick)
- `StatsPanel`: tabbed stats panel (Daily / Weekly / Monthly ledger)
- `StatusBar`: data source, refresh interval, last updated time
- `HelpOverlay`: keyboard shortcut reference
- Startup: loads cached data for instant frame-1, then fetches live data concurrently

### Bar Width Calculation

`calculateBarWidth(panelCols)` in `packages/core/src/utils/bars.ts`:
- Snaps to multiples of `BAR_WIDTH_STEP` (35 chars)
- Clamped between `MIN_BAR_WIDTH` (35) and `MAX_BAR_WIDTH` (315)

### Time Markers

`createTimeMarkers(divisions, barWidth)` places markers at equal intervals.
Equidistance is validated in E2E tests via `extractAllMarkers()` in `packages/e2e/src/helpers/markers.ts`.

### Service Filter

`App` accepts `services?: ServiceName[]` (the CLI passes the installed or requested services) or a single `service?: ServiceName | "all"`.
`usage claude` shows only the Claude panel; `usage codex` only Codex; `usage grok` only Grok; `usage google` only Google Ultra.

### Adding a service

Add an entry to `SERVICES` / `SERVICE_NAMES` (`packages/core/src/services.ts`), a provider chain in `providers/factory.ts` (`createChain`), and a ledger parser in `tui/lib/ledger-worker.ts`. Formatters, storage, daemon, server and TUI iterate the registry. Grok is the reference for an API-only service: `GrokAPIProvider` + `GrokCredentialStore` (reads `$GROK_HOME/auth.json`, never writes it) and `parsers/grok-parser.ts`. Google Ultra (`google`) is the reference for a CLI-backed service: `GoogleUsageProvider` (`providers/api-google.ts`) shells out to `agy --print /usage --output-format json` and lets agy own its auth (no credential store, empty ledger). New services set `alwaysListed: false` so text/JSON output only lists them when installed or collected, leaving existing users' output unchanged.

## Modifying the Codebase

1. **Parser changes**: `packages/core/src/parsers/` - add `baseDir` parameter for testability
2. **New TUI components**: add to `packages/cli/src/tui/components/`, create snapshot test in `tests/tui/components/`
3. **New keybindings**: update `packages/cli/src/tui/hooks/useKeybindings.ts`
4. **E2E golden masters**: run `bun run capture-golden` after layout changes to update baselines
5. **After layout/component changes**: run `bun run build` to update the dist bundle

## Dependencies

- `bun` >= 1.3 - Runtime + package manager + test runner
- `@opentui/solid` + `@opentui/core` - TUI framework
- `solid-js` - Reactive UI framework
- `commander` - CLI argument parsing
- `better-sqlite3` - Snapshot storage
- `tmux` - Required for E2E tests only
