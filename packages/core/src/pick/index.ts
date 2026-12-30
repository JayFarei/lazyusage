/**
 * Quota-aware provider picker for coding jobs.
 *
 * Shared by `lazyusage pick` and `GET /pick`.
 */

export {
  enrichMetricsForPick,
  estimateUnusedAtReset,
  hoursUntilReset,
} from "./enrich.js";
export { type LoadedSnapshot, type LoadPickSnapshotsOptions, loadPickProviderInputs } from "./load.js";
export { PICK_POLICY_SUMMARY, selectProvider } from "./select.js";
export {
  DEFAULT_PICK_PROVIDERS,
  PICK_EXHAUSTED_USED_PCT,
  PICK_HARVEST_MIN_REMAINING_PCT,
  PICK_HARVEST_WINDOW_HOURS,
  type PickCandidateResult,
  type PickMetricView,
  type PickProviderInput,
  type PickResult,
  type PickTier,
  type SelectProviderOptions,
  type UnusedEstimateSource,
} from "./types.js";

import { type LoadPickSnapshotsOptions, loadPickProviderInputs } from "./load.js";
import { selectProvider } from "./select.js";
import type { PickResult, SelectProviderOptions } from "./types.js";

export interface RunPickOptions extends LoadPickSnapshotsOptions, SelectProviderOptions {}

/** Load snapshots (daemon → cache → live) and select a provider. */
export async function runPick(options: RunPickOptions): Promise<PickResult> {
  const inputs = await loadPickProviderInputs(options);
  return selectProvider(inputs, {
    exhaustedUsedPct: options.exhaustedUsedPct,
    harvestMinRemainingPct: options.harvestMinRemainingPct,
    harvestWindowHours: options.harvestWindowHours,
  });
}
