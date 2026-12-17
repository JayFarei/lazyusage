# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- Grok collection stopped once the x.ai access token expired, because grok CLI 2.0.6 no longer renews it on `grok models`. lazyusage now renews it itself with the OAuth refresh grant (`POST https://auth.x.ai/oauth2/token`, `grant_type=refresh_token`, public client using the session's `oidc_client_id`) and writes the new `key`, `expires_at` and rotated `refresh_token` back to that `https://auth.x.ai::` entry in `$GROK_HOME/auth.json`. The write holds grok's `auth.json.lock` flock for the whole read-refresh-write cycle and replaces the file atomically (temp file, fsync, rename, mode preserved); every other entry, including `cursor::session`, is left untouched. `invalid_grant` stops retries until the refresh token changes on disk. `grok models` remains only as a fallback for sessions without a refresh token or client id.

## [0.5.4] - 2026-12-01

### Added
- Opt-in `google` service ("Google Ultra") for the Google AI Ultra quota used by the Antigravity CLI (`agy`). It runs the official `agy --print /usage --output-format json --print-timeout 25s` (no model call, spends no quota) and maps the Gemini `5h` bucket to `session` and the `weekly` bucket to `weekly`. The Claude and GPT models pool appears as optional `3p_session` / `3p_weekly` only once it reports a real reset time; unused pools report the Unix epoch and are omitted. agy keeps its own sign-in: lazyusage never reads the keychain or Gemini/Antigravity OAuth files. A failed run, non-`SUCCESS` status or malformed JSON is an error, never 0% used. No plan tier is in the payload, so `subscription_type` stays null. Like Grok, Google is listed only when `agy` is installed or was collected; add it to the daemon with `--services claude,codex,grok,google`.

### Fixed
- Grok collection no longer fails with 401 after grok CLI 2.0.6 adds a `cursor::session` sign-in to `auth.json`. lazyusage picked whichever session expired last, which became the Cursor token. It now only uses `https://auth.x.ai` sign-ins (still preferring the one that expires last) and ignores other issuers.

## [0.5.3] - 2026-10-30

### Fixed
- OAuth refresh now runs only for unavailable credentials or authentication failures, rather than rotating tokens after rate limits, cooldown skips, and server errors.
- Claude polls at most every five minutes per provider instance. Reused readings retain their observation time and are marked stale instead of being counted as new live collections.
- Claude honors both seconds and HTTP-date Retry-After values, with exponential backoff as a minimum even when a server sends a short or zero delay. Requests identify the installed package version.
- The daemon logs successful live collections for operational verification.

## [0.5.2] - 2026-10-28

### Changed
- While a provider's usage API is rate-limited, `lazyusage daemon status` now shows `rate-limited, retrying in Nm` instead of `no live reading (serving last api value)`, so a backoff after a 429 is distinguishable from a broken source.

## [0.5.1] - 2026-10-28

### Fixed
- The daemon no longer records a re-served or cached reading as a fresh collection. When every source failed, the chain re-served its last reading (flagged stale, original `api` label kept), and the daemon logged it as a successful API collection, so `lazyusage daemon status` read "healthy via API" while the value was days old. Such cycles now count as failures with `no live reading (serving last <source> value)`, keep the last real collection time, and store no snapshot.

## [0.5.0] - 2026-10-28

### Fixed
- Grok usage no longer goes stale and then drops to 0%. The grok CLI only refreshes its login token while it runs, so once it sat idle the stored token expired and lazyusage kept serving an old reading until its reset time passed. When the token has expired, lazyusage now runs `grok models` (no model call) so grok refreshes it, at most every 5 minutes.

### Removed
- The `Weekly (Bot)` bar (metric `bot`) on a shared X Subscription. GrokBot's figure was its share of the one weekly pool, not a second allowance, so it read as a separate quota. `weekly` now matches grok.com's "Premium N% used". A `Bot` window still appears when the desktop app reports a separate Bot allowance.

## [0.4.0] - 2026-10-21

### Added
- Grok Bot window beside Weekly, the same way Fable sits beside Claude's weekly pool. On a shared X Subscription the figure is Grok Bot's share of that pool. When the Grok Bot desktop app reports a separate allowance, that figure is used instead. The desktop session is read from the app's local login and is never written back. The window is in the TUI as `Weekly (Bot)`, and in `--text`, `--capacity`, `--json`, and the HTTP API as metric `bot`.
- A TUI opened while an older collector is running probes once and keeps its own chain when the live reading adds an allowance the daemon snapshot does not have, so Bot is visible before that collector is upgraded.

## [0.3.0] - 2026-10-05

### Added
- Grok Build CLI support (#11): weekly allowance from the Grok billing API (token read from `$GROK_HOME/auth.json`, never written), plan name from the settings cache, and a per-project token ledger from `sessions/*/*/usage.json`. Available in the TUI (third row, keys `5`/`6`, `lazyusage grok`), `--text`, `--capacity`, `--json`, `--live`, the HTTP server (`/grok`, `/stream/grok`) and the daemon (opt-in via `services`). Grok API calls are spaced at least 60s apart and back off on 429.
- Service registry (`SERVICES` in `lazyusage-core`) that formatters, storage, daemon, server and TUI iterate, so a new service is one entry plus a provider chain and ledger parser.

### Changed
- Text and JSON output list Grok only when it is installed or has data; output for Claude/Codex-only users is unchanged.
- TUI rows fit their metrics to the available height, so three services render cleanly at 80x24.
- The snapshot database drops the old `service IN ('claude','codex')` CHECK on first open (automatic, keeps existing rows, waits for concurrent writers).

### Fixed
- The "data unavailable, run `<login command>`" warning now fires when every provider fails; it previously never matched the chain's fallback error.

## [0.2.6] - 2026-09-18

### Fixed
- Claude `/usage` PTY fallback works again with Claude Code 2.1.27x: the status screen gained a plugin footprint section that pushed the usage bars below tmux's default 80x24 pane, so the parser never saw them. Collector panes are now 160x60.
- The Claude PTY is no longer driven while the Anthropic usage API is rate-limited. Claude Code's `/usage` calls the same `/api/oauth/usage` endpoint, so refreshing it every 10s kept the account permanently 429'd (a 6h+ block that cleared within a minute of stopping the loop).
- Claude API requests are spaced at least 30s apart regardless of the TUI refresh interval, reusing the last live result in between.
- Capacity prediction measures daily consumption as the sum of gains across segments split at drops of 5+ points (window resets or provider-side adjustments), computed from every value change in the day. The old `last - first` delta was wrong in both directions: a provider adjustment that zeroed usage mid-week was booked as `100 - first` (68% instead of 22%), and usage consumed before a reset on days that started near 0% was dropped entirely (2% instead of 28%).

## [0.2.5] - 2026-09-14

### Fixed
- Codex usage now follows the new rate-limit shape where the account-wide limit is a single weekly window (`primary_window` with `secondary_window: null`). Windows are classified by duration instead of position, so the weekly budget is no longer shown as the 5h session and weekly no longer reads 0%.
- The Codex `5h` metric is only emitted when a plan actually reports a 5-hour window; CLI text/capacity output, JSON, the TUI bars and fullscreen graph, and metric navigation handle its absence.
- Codex session-file provider ignores per-model limit events (e.g. `codex_bengalfox` / GPT-5.3-Codex-Spark) and only reads the account-wide `limit_id: "codex"` events.
- Codex `/status` PTY parsing only reads the account-wide section (ignoring per-model blocks), accepts the weekly reset time on the same line, and parses multi-word plan names.
- New `prolite` plan type is labelled "Pro Lite".

## [0.2.4] - 2026-07-10

### Fixed
- Stale cached usage now produces an explicit warning instead of appearing to be current when live providers are temporarily unavailable.

## [0.2.3] - 2026-07-07

### Fixed
- Claude usage parsing now handles Anthropic's new `limits[]` API shape for the Fable weekly limit while preserving the existing `week_sonnet` JSON/storage key for compatibility.
- Claude `/usage` PTY parsing accepts the new `Current week (Fable)` label and keeps the legacy `Sonnet only` fallback.
- CLI and TUI output now label the model-specific weekly budget as Fable.

## [0.2.2] - 2026-06-12

### Fixed
- `lazyusage --version` now reports the real package version (was hardcoded to 0.1.0)

## [0.2.1] - 2026-06-12

### Fixed
- `lazyusage@0.2.0` was published with a stale `lazyusage-core@0.1.0` dependency (workspace version substituted from an outdated lockfile) and could not install; deprecated in favor of 0.2.1

## [0.2.0] - 2026-06-12

### Changed
- npm package names: the CLI publishes as `lazyusage` and the library as `lazyusage-core` (unscoped)

### Added
- Always-on collector daemon: `lazyusage daemon start|stop|status|logs`
- Background service install: `lazyusage daemon install|uninstall` (launchd on macOS, systemd user unit on Linux)
- Optional daemon configuration at `~/.config/lazyusage/daemon.toml`
- TUI hydrates from daemon snapshots when the daemon is healthy, skipping its own collection chain
- Graph tab in the stats panel for daemon-backed services (Tab cycles Daily, Weekly, Monthly, Graph)
- Capacity prediction: `--predict` shows projected spare capacity at window end
- `lazyusage plan` command for marking upcoming days with expected work intensity (L/M/H/B regimes)
- CONTRIBUTING.md and expanded README (daemon, prediction, tmux popup setup, agent capacity budgets)
- Copy-paste goal capacity prompt templates for Claude and Codex agents (`skills/lazyusage/templates/`)

### Fixed
- Collector tmux sessions no longer pile up: sessions created by this process are killed on exit, and stale sessions leaked by force-killed runs (e.g. a closed tmux popup) are reaped on the next run
- PTY collection fails fast when the target CLI is not installed instead of polling a dead tmux session for ~12s per service
- Narrow panels now truncate the border title (dropping the subscription suffix) instead of losing it entirely
- `pty_helpers.c` is now copied into both dist outputs so installed packages can compile the PTY helper at runtime

## [0.1.0] - 2026-03-17

### Added
- Interactive OpenTUI/SolidJS terminal dashboard with real-time metrics
- 2x2 grid layout: Claude row + Codex row, each with bars and stats panels
- Per-project token usage ledger (Daily/Weekly/Monthly tabs)
- `--text` and `--json` CLI output modes for agent integration
- `--capacity` flag for compact capacity-remaining output
- `--serve` HTTP server with polling and SSE streaming endpoints
- `--json-only` machine-safe JSON output (errors as JSON on stdout)
- OAuth token refresh with Keychain + file persistence
- PersistentFallbackChain: API -> token refresh -> PTY -> cache -> fallback zeros
- SQLite snapshot storage with 30-day auto-cleanup
- Circuit breaker (RefreshFailureGate) with exponential backoff for token refresh
- Dedup tracker to avoid redundant storage writes
- Structured logging with configurable log levels
- Service warnings system (rate limits, stale data, capacity alerts)
- Keyboard navigation, fullscreen metric view, help overlay
- Pre-bundled CLI for fast cold starts (`bun run build`)

### Security
- Credential redaction in logs
- File permissions (0o600) for persisted credentials
- Input validation on CLI arguments
- Rate limit handling with automatic backoff
