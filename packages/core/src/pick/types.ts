/**
 * Types for the quota-aware provider picker (`lazyusage pick` / GET /pick).
 */

import type { ServiceName } from "../services.js";

/** Default providers a launcher may route across (excludes metered Grok). */
export const DEFAULT_PICK_PROVIDERS: readonly ServiceName[] = ["claude", "codex", "google"] as const;

/** Accounts at or above this used% on the binding metric are skipped. */
export const PICK_EXHAUSTED_USED_PCT = 95;

/** Minimum remaining% required to harvest a soon-resetting window. */
export const PICK_HARVEST_MIN_REMAINING_PCT = 10;

/** Prefer windows that reset within this many hours when they still have unused headroom. */
export const PICK_HARVEST_WINDOW_HOURS = 6;

/** How unused-at-reset was estimated for a metric. */
export type UnusedEstimateSource = "predicted_spare" | "pace";

/** Eligibility tier used for ranking. */
export type PickTier = "harvest" | "headroom";

export interface PickMetricView {
  name: string;
  used_pct: number;
  remaining_pct: number;
  time_elapsed_pct: number;
  /** Pace headroom: time_elapsed_pct - used_pct (positive = ahead of even burn). */
  capacity_remaining: number;
  resets: string;
  /** Hours until this window resets (null when the reset string cannot be parsed usefully). */
  hours_until_reset: number | null;
  /**
   * Estimated % of the window that would remain unused at reset if current pace continues.
   * Under even consumption this equals max(0, capacity_remaining). When a history-based
   * prediction exists, it is that metric's predicted_spare (clamped at 0 for ranking).
   */
  unused_at_reset: number;
  unused_source: UnusedEstimateSource;
}

export interface PickProviderInput {
  name: ServiceName;
  available: boolean;
  source: string | null;
  stale: boolean;
  error: string | null;
  metrics: PickMetricView[];
}

export interface PickCandidateResult {
  provider: ServiceName;
  eligible: boolean;
  reason: string;
  tier: PickTier | null;
  binding_metric: string | null;
  remaining_pct: number | null;
  capacity_remaining: number | null;
  unused_at_reset: number | null;
  unused_source: UnusedEstimateSource | null;
  hours_until_reset: number | null;
  source: string | null;
  stale: boolean;
}

export interface PickResult {
  ok: boolean;
  provider: ServiceName | null;
  reason: string;
  tier: PickTier | null;
  binding_metric: string | null;
  remaining_pct: number | null;
  capacity_remaining: number | null;
  unused_at_reset: number | null;
  unused_source: UnusedEstimateSource | null;
  hours_until_reset: number | null;
  source: string | null;
  stale: boolean;
  policy: string;
  candidates: PickCandidateResult[];
}

export interface SelectProviderOptions {
  /** Used% at or above this skips the provider (default 95). */
  exhaustedUsedPct?: number;
  /** Remaining% required to enter the harvest tier (default 10). */
  harvestMinRemainingPct?: number;
  /** Hours until reset for harvest tier (default 6). */
  harvestWindowHours?: number;
}
