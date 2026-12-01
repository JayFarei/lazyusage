/** Shared constants for the lazyusage monorepo */

/** Hours in a weekly window (7 days * 24 hours) */
export const WEEKLY_WINDOW_HOURS = 168;

/** Hours in a session window (5 hours) */
export const SESSION_WINDOW_HOURS = 5;

/** Default API request timeout in milliseconds */
export const API_TIMEOUT_MS = 10_000;

/** Default retry-after duration in seconds when no header provided.
 * The Anthropic usage API allows ~1 request per 3-4 minutes. */
export const RATE_LIMIT_DEFAULT_SECONDS = 240;

/** Conservative live polling interval; the OAuth usage endpoint has no published polling budget. */
export const CLAUDE_API_MIN_INTERVAL_MS = 5 * 60_000;

/** Default retry-after for Codex usage API (shorter window than Claude) */
export const CODEX_RATE_LIMIT_DEFAULT_SECONDS = 60;

/**
 * Minimum spacing between live requests to the Grok billing endpoint. Its rate
 * limit is undocumented; the grok CLI itself re-checks the subscription every 60s.
 */
export const GROK_API_MIN_INTERVAL_MS = 60_000;

/** Default retry-after for the Grok billing endpoint when a 429 carries no header */
export const GROK_RATE_LIMIT_DEFAULT_SECONDS = 120;

/** Minimum spacing between `agy --print /usage` runs (each takes a few seconds and starts the CLI). */
export const GOOGLE_AGY_MIN_INTERVAL_MS = 60_000;

/** Hard timeout for one `agy /usage` run; agy's own --print-timeout is 25s. */
export const GOOGLE_AGY_TIMEOUT_MS = 30_000;

/** Error a fallback chain reports when every source failed and it returns zeros */
export const FALLBACK_ERROR_MESSAGE = "Unable to fetch usage data";

/** TUI tick interval in milliseconds (30 seconds) */
export const TICK_INTERVAL_MS = 30_000;

/** Human-readable labels for DataSource enum values */
export const DATA_SOURCE_LABELS: Record<string, string> = {
  api: "API",
  web: "Web",
  pty: "Terminal",
  cache: "Cached",
  fallback: "Offline",
};

/** Codex plan type display names (shared by API and session providers) */
export const CODEX_PLAN_TYPE_MAP: Record<string, string> = {
  plus: "Plus",
  pro: "Pro",
  prolite: "Pro Lite",
  free: "Free",
  go: "Go",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
};

/**
 * A drop in used_pct of at least this many points between consecutive snapshots
 * is treated as a window reset or a provider-side adjustment (usage zeroed
 * mid-window), which starts a new consumption segment. Smaller dips are jitter.
 */
export const USAGE_DROP_RESET_THRESHOLD = 5;

/** Fixed daily rates for each regime level (v1) */
export const REGIME_RATES: Record<string, number> = {
  L: 3,
  M: 9,
  H: 15,
  B: 25,
};

/** Cold-start daily consumption rate when no history is available */
export const COLD_START_RATE = 15;
