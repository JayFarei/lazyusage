/**
 * Enrich raw metrics into pick views, including the unused-at-reset estimate.
 *
 * Unused-at-reset (documented simple prediction):
 * - Preferred: history-based `predicted_spare` from the capacity prediction engine
 *   when the caller supplies it for that metric.
 * - Fallback ("pace"): under even consumption through the rest of the window,
 *   leftover % equals `capacity_remaining` (= time_elapsed_pct - used_pct).
 *   Negative pace headroom means the window will empty before reset → unused = 0.
 */

import { SESSION_WINDOW_HOURS, WEEKLY_WINDOW_HOURS } from "../constants.js";
import type { MetricsDict } from "../types.js";
import { calculateTimeProgress, parseTimeToDatetime } from "../utils/time.js";
import type { PickMetricView, UnusedEstimateSource } from "./types.js";

const WINDOW_HOURS: Record<string, number> = {
  session: SESSION_WINDOW_HOURS,
  week_all: WEEKLY_WINDOW_HOURS,
  week_sonnet: WEEKLY_WINDOW_HOURS,
  "5h": SESSION_WINDOW_HOURS,
  weekly: WEEKLY_WINDOW_HOURS,
  bot: WEEKLY_WINDOW_HOURS,
  "3p_session": SESSION_WINDOW_HOURS,
  "3p_weekly": WEEKLY_WINDOW_HOURS,
};

export function hoursUntilReset(resets: string, now: Date = new Date()): number | null {
  if (!resets) return null;
  const resetAt = parseTimeToDatetime(resets);
  const ms = resetAt.getTime() - now.getTime();
  // parseTimeToDatetime bumps past clock times to "tomorrow"; for long windows
  // that can overshoot by nearly a full window. Cap relative to weekly max.
  if (ms < 0) return 0;
  return ms / 3600_000;
}

export function estimateUnusedAtReset(
  capacityRemaining: number,
  predictedSpare?: number | null,
): { unused: number; source: UnusedEstimateSource } {
  if (typeof predictedSpare === "number" && Number.isFinite(predictedSpare)) {
    return { unused: Math.max(0, predictedSpare), source: "predicted_spare" };
  }
  return { unused: Math.max(0, capacityRemaining), source: "pace" };
}

/** Build pick metric views from a raw MetricsDict. */
export function enrichMetricsForPick(
  metrics: MetricsDict | null | undefined,
  predictions?: Record<string, { predictedSpare?: number; predicted_spare?: number } | number>,
  now: Date = new Date(),
): PickMetricView[] {
  if (!metrics) return [];

  const views: PickMetricView[] = [];
  for (const [name, data] of Object.entries(metrics)) {
    if (name === "subscription_type" || typeof data !== "object" || data === null) continue;
    if (!("used_pct" in data) || !("remaining_pct" in data) || !("resets" in data)) continue;

    const used = Number(data.used_pct);
    const remaining = Number(data.remaining_pct);
    const resets = String(data.resets ?? "");
    if (!Number.isFinite(used) || !Number.isFinite(remaining)) continue;

    const windowHours = WINDOW_HOURS[name] ?? WEEKLY_WINDOW_HOURS;
    const timeElapsedPct = Math.round(calculateTimeProgress(resets, windowHours));
    const capacityRemaining = timeElapsedPct - used;

    let predicted: number | null = null;
    const pred = predictions?.[name];
    if (typeof pred === "number") {
      predicted = pred;
    } else if (pred && typeof pred === "object") {
      const value = pred.predictedSpare ?? pred.predicted_spare;
      if (typeof value === "number") predicted = value;
    }

    const { unused, source } = estimateUnusedAtReset(capacityRemaining, predicted);

    views.push({
      name,
      used_pct: used,
      remaining_pct: remaining,
      time_elapsed_pct: timeElapsedPct,
      capacity_remaining: capacityRemaining,
      resets,
      hours_until_reset: hoursUntilReset(resets, now),
      unused_at_reset: unused,
      unused_source: source,
    });
  }

  return views;
}
