/**
 * Core types for usage monitoring.
 * Ported from Python src/providers/base.py
 */

import type { ServiceName } from "./services.js";

/** Source of usage data */
export enum DataSource {
  API = "api",
  WEB = "web",
  PTY = "pty",
  CACHE = "cache",
  FALLBACK = "fallback",
}

/** Individual metric data (e.g., session, weekly) */
export interface MetricData {
  used_pct: number;
  remaining_pct: number;
  resets: string;
}

/** Generic metrics dict (runtime shape used across providers) */
export type MetricsDict = Record<string, MetricData | string | null>;

/** Result of a usage data fetch operation */
export interface FetchResult {
  metrics: MetricsDict | null;
  source: DataSource;
  timestamp: number;
  error: string | null;
  stale: boolean;
  /**
   * True when a provider deliberately re-served its last live reading because its own
   * minimum poll interval has not elapsed. Not a failure: the daemon skips it silently.
   */
  throttled?: boolean;
}

/** Machine-readable freshness and fallback metadata for a service snapshot */
export interface ServiceResourceInfo {
  source: DataSource | null;
  stale: boolean;
  error: string | null;
}

/** Claude service metrics */
export interface ClaudeMetrics {
  subscription_type: string | null;
  session: MetricData;
  week_all: MetricData;
  /** Legacy key for Claude's model-specific weekly budget, now displayed as Fable. */
  week_sonnet: MetricData;
}

/** Codex service metrics */
export interface CodexMetrics {
  subscription_type: string | null;
  /** 5-hour window; absent on plans that only report a weekly limit (all consumer plans since mid-2026). */
  "5h"?: MetricData;
  weekly: MetricData;
}

/** Grok Build metrics. `bot` is set only when Grok Bot has its own weekly allowance. */
export interface GrokMetrics {
  subscription_type: string | null;
  weekly: MetricData;
  bot?: MetricData;
}

/** Google Ultra (Antigravity) metrics. 3p_* (Claude and GPT models pool) only when that pool has a real reset time. */
export interface GoogleMetrics {
  subscription_type: string | null;
  session: MetricData;
  weekly: MetricData;
  "3p_session"?: MetricData;
  "3p_weekly"?: MetricData;
}

/** Union of service metrics */
export type ServiceMetrics = ClaudeMetrics | CodexMetrics | GrokMetrics | GoogleMetrics;

export type { ServiceName } from "./services.js";

/** Metrics keyed by service; a missing or null entry means the service was not collected */
export type ServiceMetricsMap = Partial<Record<ServiceName, MetricsDict | null>>;

/** Usage provider interface (ephemeral) */
export interface UsageProvider {
  name: string;
  sourceType: DataSource;
  isAvailable(): boolean;
  fetch(): Promise<FetchResult>;
}

/** Persistent usage provider interface (for TUI) */
export interface PersistentUsageProvider extends UsageProvider {
  start(): Promise<FetchResult>;
  refresh(): Promise<FetchResult>;
  stop(): Promise<void>;
}

/** Ephemeral collector interface */
export interface EphemeralCollector {
  collect(): Promise<MetricsDict>;
}

/** Persistent collector interface */
export interface PersistentCollector {
  start(): Promise<MetricsDict>;
  refresh(): Promise<MetricsDict>;
  stop(): Promise<void>;
}

/** Database snapshot row */
export interface SnapshotRow {
  id: number;
  timestamp: string;
  service: ServiceName;
  metric_name: string;
  used_pct: number;
  remaining_pct: number;
  resets: string | null;
  resets_at: string | null;
  subscription_type: string | null;
  source: string;
  collection_id: string | null;
}

/** History entry returned by getHistory() */
export interface HistoryEntry {
  timestamp: string;
  used_pct: number;
}

/** Claude credential data */
export interface ClaudeCredentials {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // Unix timestamp in milliseconds
  subscriptionType: string;
  rateLimitTier: string;
}

/** Codex credential data */
export interface CodexCredentials {
  accessToken: string;
  refreshToken: string;
  accountId: string;
  lastRefresh: string;
}

/** Grok Build credential data (from ~/.grok/auth.json) */
export interface GrokCredentials {
  accessToken: string;
  /** Unix timestamp in milliseconds; 0 when unknown */
  expiresAt: number;
}

/** CLI exit codes for machine consumers */
export enum ExitCode {
  SUCCESS = 0,
  FAILURE = 1,
  BINARY_NOT_FOUND = 2,
  PARSE_ERROR = 3,
  TIMEOUT = 4,
}

/** Regime level for supervised capacity marks */
export type Regime = "L" | "M" | "H" | "B";

/** Daily usage boundary extracted from snapshots */
export interface DailyBoundary {
  date: string; // YYYY-MM-DD
  firstUsedPct: number;
  lastUsedPct: number;
  /**
   * Allowance consumed during the day: gains summed across segments split at
   * drops of USAGE_DROP_RESET_THRESHOLD or more (window resets, mid-window
   * adjustments), so a reset day counts what was really used, not 100 - first.
   */
  consumedPct: number;
  resetsAt: string | null; // ISO timestamp from resets_at column
  sampleCount: number;
}

/** Processed daily delta with validity flag */
export interface DailyDelta {
  date: string; // YYYY-MM-DD
  delta: number; // % of weekly allowance consumed that day
  valid: boolean; // false if single-sample or multi-reset day
}

/** Capacity prediction result */
export interface CapacityPrediction {
  service: string;
  metricName: string; // "week_all", "week_sonnet", or "weekly"
  usedSoFar: number;
  remainingDays: number; // fractional
  averageRate: number; // daily consumption rate used for projection
  projectedTotal: number;
  predictedSpare: number; // can be negative
  overBudget: boolean;
  source: "unsupervised" | "supervised" | "blended";
  confidence: "low" | "medium" | "high";
  sampleDays: number;
  windowEnds: string; // ISO timestamp
}

/** Supervised mark for capacity planning */
export interface SupervisedMark {
  date: string; // YYYY-MM-DD
  regime: Regime;
}

/** 3-segment prediction bar segments */
export interface PredictionBarSegments {
  used: string; // characters
  predicted: string; // characters
  spare: string; // characters
}
