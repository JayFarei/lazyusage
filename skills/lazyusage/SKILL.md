---
name: lazyusage
description: >
  Resource-aware usage monitoring for Claude CLI, Codex CLI, Grok Build CLI and
  Google Ultra (agy). Use when an agent needs to check quota before expensive
  work, pick which subscription should take a job, throttle near limits, react
  to stale or fallback data, fail over between services, or share a local usage
  server with other agents.
---

# lazyusage

Use `lazyusage` before starting expensive work or spawning many parallel agents.

## Core commands

```bash
# Fast human-readable checks
lazyusage --capacity
lazyusage claude --capacity
lazyusage --text

# Machine-readable snapshots
lazyusage --json
lazyusage claude --json
lazyusage usage-check --json

# Quota-aware provider pick (before a coding job)
lazyusage pick --json
lazyusage pick --providers claude,codex --text

# Continuous monitoring
lazyusage --json --live
lazyusage --capacity --json --live

# Shared local server
lazyusage --serve --port 3000
```

## Resource awareness

Do not look only at `remaining_pct`.

Inspect these fields per service:

- `source`: `api`, `pty`, `cache`, or `fallback`
- `stale`: `true` means the tool is reusing older good data
- `error`: non-null means a fresh clean fetch did not succeed

Recommended policy:

- `source=api` and `stale=false`: treat as fresh
- `source=pty`: usable, but slower and more fragile
- `source=cache` or `stale=true`: reduce confidence and avoid large fan-out
- `source=fallback` or non-null `error`: do not assume headroom is truly healthy

## Thresholds

- `remaining_pct >= 50`: green, full speed
- `remaining_pct 20-49`: yellow, reduce batch size and parallelism
- `remaining_pct < 20`: red, pause, fail over, or sleep until reset
- `capacity_remaining < 0`: burning faster than pace even if raw remaining looks acceptable

## Common patterns

### Prompt templates

Copy-paste prompts for agents:

- [`templates/claude-session-guard.prompt.md`](templates/claude-session-guard.prompt.md): prompt for Claude agents that should watch the Claude `session` / `Session (5h)` metric and sleep at 90-95% usage.
- [`templates/claude-goal-capacity.prompt.md`](templates/claude-goal-capacity.prompt.md): prompt for Claude agents on a goal/loop that may only spend a fixed share of remaining capacity (capacity budget for unsupervised work).
- [`templates/codex-goal-capacity.prompt.md`](templates/codex-goal-capacity.prompt.md): the same capacity-budget prompt for Codex agents, using the Codex `weekly` metric key (`5h` is only present on plans that still report a 5-hour window).

### Pre-flight gate

```bash
lazyusage usage-check --json | jq '.services[] | {name, source, stale, error, tightest: (.metrics | min_by(.remaining_pct))}'
```

Abort or reduce scope when:

- any service has `source="fallback"`
- `stale=true` for the service you plan to use
- the tightest metric has `remaining_pct < 20`

### Pick a provider before a job

Do **not** re-implement failover ranking in the agent. Ask lazyusage which
subscription should take the next coding job:

```bash
lazyusage pick --providers claude,codex --json
# or via the local server:
curl -s 'http://127.0.0.1:3000/pick?providers=claude,codex'
```

Response fields:

- `ok` / `provider` / `reason` — one answer a launcher can consume
- `tier` — `harvest` (soon-resetting unused quota) or `headroom`
- `unused_at_reset` — predicted spare when history exists, else pace leftover (`max(0, capacity_remaining)`)
- exit `0` when a provider is chosen, exit `5` when none is eligible (`ok: false`)

Default candidates are `claude`, `codex`, and `google`. Pass `--providers` when
the launcher only supports a subset (for example `claude,codex`). Pick prefers
daemon/cache snapshots for speed; use `--refresh` for a live fetch.

External launcher sketch (`agent-run`):

```bash
CHOICE=$(lazyusage pick --providers claude,codex --json)
ok=$(echo "$CHOICE" | jq -r .ok)
provider=$(echo "$CHOICE" | jq -r .provider)
if [ "$ok" != "true" ]; then
  echo "No subscription has usable quota: $(echo "$CHOICE" | jq -r .reason)" >&2
  exit 5
fi
# Map lazyusage names to launcher tools: claude -> claude, codex -> codex
agent-run --tool "$provider" "$@"
```

### Shared local server

Start one server and let multiple agents read from it:

```bash
lazyusage --serve --port 3000
curl -s http://127.0.0.1:3000/health
curl -s http://127.0.0.1:3000/ | jq '.services[] | {name, source, stale}'
curl -s 'http://127.0.0.1:3000/pick?providers=claude,codex'
```

The server is local-first and binds to `127.0.0.1` by default.
