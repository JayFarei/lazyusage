/**
 * Deterministic cross-provider selection for coding jobs.
 *
 * Policy (stable sort keys, easy to explain):
 * 1. Skip unavailable, empty, fallback-only, or exhausted providers
 *    (binding used% >= 95 by default).
 * 2. Harvest tier first: any metric that resets within 6h, has at least 10%
 *    remaining, and unused_at_reset > 0 (quota that would otherwise expire).
 *    Rank harvest by earliest reset, then highest unused_at_reset.
 * 3. Otherwise headroom tier: highest unused_at_reset, then highest remaining%,
 *    then highest capacity_remaining.
 * 4. Prefer non-stale `api` over other sources, then stable provider name order.
 *
 * `unused_at_reset` is predicted_spare when available, else pace leftover
 * (max(0, capacity_remaining)). See enrich.ts.
 */

import { SERVICES, type ServiceName } from "../services.js";
import type { PickMetricView } from "./types.js";
import {
  PICK_EXHAUSTED_USED_PCT,
  PICK_HARVEST_MIN_REMAINING_PCT,
  PICK_HARVEST_WINDOW_HOURS,
  type PickCandidateResult,
  type PickProviderInput,
  type PickResult,
  type PickTier,
  type SelectProviderOptions,
} from "./types.js";

export const PICK_POLICY_SUMMARY =
  "Skip exhausted/fallback; harvest reset≤6h with ≥10% left and unused>0 first (earliest reset, then most unused); else most unused_at_reset, then remaining%, then capacity_remaining; prefer fresh api.";

const PROVIDER_ORDER = Object.fromEntries(
  (Object.keys(SERVICES) as ServiceName[]).map((name, index) => [name, index]),
) as Record<ServiceName, number>;

function bindingMetric(metrics: PickMetricView[]): PickMetricView {
  return metrics.reduce((a, b) => (a.remaining_pct <= b.remaining_pct ? a : b));
}

function freshnessRank(source: string | null, stale: boolean): number {
  if (source === "api" && !stale) return 0;
  if (source === "api") return 1;
  if (source === "pty" && !stale) return 2;
  if (source === "cache" && !stale) return 3;
  if (source === "pty" || source === "cache") return 4;
  return 5;
}

function findHarvestMetric(
  metrics: PickMetricView[],
  harvestWindowHours: number,
  harvestMinRemainingPct: number,
): PickMetricView | null {
  const harvestable = metrics.filter(
    (m) =>
      m.hours_until_reset !== null &&
      m.hours_until_reset <= harvestWindowHours &&
      m.remaining_pct >= harvestMinRemainingPct &&
      m.unused_at_reset > 0,
  );
  if (harvestable.length === 0) return null;
  return harvestable.reduce((a, b) => {
    const ah = a.hours_until_reset ?? Number.POSITIVE_INFINITY;
    const bh = b.hours_until_reset ?? Number.POSITIVE_INFINITY;
    if (ah !== bh) return ah < bh ? a : b;
    if (a.unused_at_reset !== b.unused_at_reset) return a.unused_at_reset > b.unused_at_reset ? a : b;
    return a.remaining_pct >= b.remaining_pct ? a : b;
  });
}

function formatHours(hours: number | null): string {
  if (hours === null) return "unknown";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 24) return `${Math.round(hours * 10) / 10}h`;
  return `${Math.round((hours / 24) * 10) / 10}d`;
}

function reasonForPick(provider: ServiceName, tier: PickTier, metric: PickMetricView): string {
  const label = SERVICES[provider]?.label ?? provider;
  const unused = Math.round(metric.unused_at_reset);
  const remaining = Math.round(metric.remaining_pct);
  const via = metric.unused_source === "predicted_spare" ? "predicted spare" : "pace leftover";
  if (tier === "harvest") {
    return `${label} ${metric.name} resets in ${formatHours(metric.hours_until_reset)} with ${remaining}% left (~${unused}% unused at reset via ${via})`;
  }
  return `${label} has the most unused-at-reset (~${unused}% via ${via} on ${metric.name}, ${remaining}% remaining)`;
}

interface Ranked {
  input: PickProviderInput;
  eligible: true;
  tier: PickTier;
  focus: PickMetricView;
  binding: PickMetricView;
}

function compareRanked(a: Ranked, b: Ranked): number {
  if (a.tier !== b.tier) return a.tier === "harvest" ? -1 : 1;

  if (a.tier === "harvest") {
    const ah = a.focus.hours_until_reset ?? Number.POSITIVE_INFINITY;
    const bh = b.focus.hours_until_reset ?? Number.POSITIVE_INFINITY;
    if (ah !== bh) return ah - bh;
    if (a.focus.unused_at_reset !== b.focus.unused_at_reset) {
      return b.focus.unused_at_reset - a.focus.unused_at_reset;
    }
  } else {
    if (a.focus.unused_at_reset !== b.focus.unused_at_reset) {
      return b.focus.unused_at_reset - a.focus.unused_at_reset;
    }
    if (a.binding.remaining_pct !== b.binding.remaining_pct) {
      return b.binding.remaining_pct - a.binding.remaining_pct;
    }
    if (a.focus.capacity_remaining !== b.focus.capacity_remaining) {
      return b.focus.capacity_remaining - a.focus.capacity_remaining;
    }
  }

  const fresh = freshnessRank(a.input.source, a.input.stale) - freshnessRank(b.input.source, b.input.stale);
  if (fresh !== 0) return fresh;
  return (PROVIDER_ORDER[a.input.name] ?? 99) - (PROVIDER_ORDER[b.input.name] ?? 99);
}

function toCandidate(
  input: PickProviderInput,
  eligible: boolean,
  reason: string,
  tier: PickTier | null,
  focus: PickMetricView | null,
  binding: PickMetricView | null,
): PickCandidateResult {
  const metric = focus ?? binding;
  return {
    provider: input.name,
    eligible,
    reason,
    tier,
    binding_metric: binding?.name ?? null,
    remaining_pct: binding ? binding.remaining_pct : null,
    capacity_remaining: metric ? metric.capacity_remaining : null,
    unused_at_reset: metric ? metric.unused_at_reset : null,
    unused_source: metric ? metric.unused_source : null,
    hours_until_reset: metric?.hours_until_reset ?? null,
    source: input.source,
    stale: input.stale,
  };
}

/**
 * Choose one provider from pre-enriched snapshots. Pure and deterministic.
 */
export function selectProvider(
  providers: readonly PickProviderInput[],
  options: SelectProviderOptions = {},
): PickResult {
  const exhaustedUsedPct = options.exhaustedUsedPct ?? PICK_EXHAUSTED_USED_PCT;
  const harvestMinRemainingPct = options.harvestMinRemainingPct ?? PICK_HARVEST_MIN_REMAINING_PCT;
  const harvestWindowHours = options.harvestWindowHours ?? PICK_HARVEST_WINDOW_HOURS;

  const candidates: PickCandidateResult[] = [];
  const ranked: Ranked[] = [];

  for (const input of providers) {
    if (!input.available) {
      candidates.push(toCandidate(input, false, "unavailable", null, null, null));
      continue;
    }
    if (input.source === "fallback") {
      candidates.push(toCandidate(input, false, "fallback zeros only", null, null, null));
      continue;
    }
    if (!input.metrics || input.metrics.length === 0) {
      candidates.push(toCandidate(input, false, "missing usage data", null, null, null));
      continue;
    }

    const binding = bindingMetric(input.metrics);
    if (binding.used_pct >= exhaustedUsedPct) {
      candidates.push(
        toCandidate(
          input,
          false,
          `exhausted (${Math.round(binding.used_pct)}% used on ${binding.name})`,
          null,
          null,
          binding,
        ),
      );
      continue;
    }

    const harvest = findHarvestMetric(input.metrics, harvestWindowHours, harvestMinRemainingPct);
    const tier: PickTier = harvest ? "harvest" : "headroom";
    // Headroom focuses on the metric with the most unused-at-reset; harvest on the expiring window.
    const focus = harvest ?? input.metrics.reduce((a, b) => (a.unused_at_reset >= b.unused_at_reset ? a : b));

    ranked.push({ input, eligible: true, tier, focus, binding });
    candidates.push(toCandidate(input, true, reasonForPick(input.name, tier, focus), tier, focus, binding));
  }

  ranked.sort(compareRanked);

  if (ranked.length === 0) {
    return {
      ok: false,
      provider: null,
      reason: "No eligible provider: all candidates are unavailable, exhausted, or missing usable data",
      tier: null,
      binding_metric: null,
      remaining_pct: null,
      capacity_remaining: null,
      unused_at_reset: null,
      unused_source: null,
      hours_until_reset: null,
      source: null,
      stale: false,
      policy: PICK_POLICY_SUMMARY,
      candidates,
    };
  }

  const winner = ranked[0];
  return {
    ok: true,
    provider: winner.input.name,
    reason: reasonForPick(winner.input.name, winner.tier, winner.focus),
    tier: winner.tier,
    binding_metric: winner.binding.name,
    remaining_pct: winner.binding.remaining_pct,
    capacity_remaining: winner.focus.capacity_remaining,
    unused_at_reset: winner.focus.unused_at_reset,
    unused_source: winner.focus.unused_source,
    hours_until_reset: winner.focus.hours_until_reset,
    source: winner.input.source,
    stale: winner.input.stale,
    policy: PICK_POLICY_SUMMARY,
    candidates,
  };
}
