/**
 * Load provider snapshots for pick: prefer fresh daemon SQLite data, then
 * non-stale filesystem cache, optionally falling back to a live chain fetch.
 */

import { WEEKLY_WINDOW_HOURS } from "../constants.js";
import { computeDailyDeltas } from "../prediction/deltas.js";
import { predict } from "../prediction/project.js";
import { UsageCache } from "../providers/cache.js";
import type { FallbackChain } from "../providers/chain.js";
import { createChain } from "../providers/factory.js";
import { SERVICES, type ServiceName } from "../services.js";
import { UsageStore } from "../storage/database.js";
import type { MetricsDict } from "../types.js";
import { DataSource } from "../types.js";
import { enrichMetricsForPick } from "./enrich.js";
import type { PickProviderInput } from "./types.js";

export interface LoadedSnapshot {
  name: ServiceName;
  available: boolean;
  source: string | null;
  stale: boolean;
  error: string | null;
  metrics: MetricsDict | null;
  dataOrigin: "daemon" | "cache" | "live" | "none";
}

export interface LoadPickSnapshotsOptions {
  providers: readonly ServiceName[];
  /** Force live chain fetch even when daemon/cache data exists. */
  refresh?: boolean;
  /** When true, skip live fetch and use only daemon/cache. */
  cachedOnly?: boolean;
  now?: Date;
  /** Test seam: override per-provider load. */
  loadOne?: (name: ServiceName) => Promise<LoadedSnapshot>;
  /** Include history-based predicted_spare when the local store has data. */
  includePredictions?: boolean;
}

async function loadFromDaemon(name: ServiceName): Promise<LoadedSnapshot | null> {
  const store = new UsageStore();
  try {
    if (!store.isDaemonHeartbeatFresh(name)) return null;
    const metrics = store.getLatestSnapshot(name);
    if (!metrics) return null;
    return {
      name,
      available: true,
      source: DataSource.API,
      stale: false,
      error: null,
      metrics,
      dataOrigin: "daemon",
    };
  } catch {
    return null;
  } finally {
    store.close();
  }
}

async function loadFromCache(name: ServiceName): Promise<LoadedSnapshot | null> {
  const cache = new UsageCache(name);
  if (!cache.isAvailable()) return null;
  const result = await cache.fetch();
  if (!result.metrics || result.error) return null;
  return {
    name,
    available: true,
    source: DataSource.CACHE,
    stale: result.stale,
    error: null,
    metrics: result.metrics,
    dataOrigin: "cache",
  };
}

async function loadLive(name: ServiceName): Promise<LoadedSnapshot> {
  const binary = SERVICES[name].binary;
  const installed = Boolean(Bun.which(binary));
  if (!installed) {
    return {
      name,
      available: false,
      source: null,
      stale: false,
      error: `${binary} not found in PATH`,
      metrics: null,
      dataOrigin: "none",
    };
  }

  const chain = createChain(name, false) as FallbackChain;
  const result = await chain.fetch();
  return {
    name,
    available: true,
    source: result.source,
    stale: result.stale,
    error: result.error,
    metrics: result.metrics,
    dataOrigin: "live",
  };
}

async function defaultLoadOne(name: ServiceName, refresh: boolean, cachedOnly: boolean): Promise<LoadedSnapshot> {
  if (!refresh) {
    const daemon = await loadFromDaemon(name);
    if (daemon) return daemon;

    const cache = await loadFromCache(name);
    // Prefer non-stale cache; stale cache is still usable when cachedOnly.
    if (cache && (!cache.stale || cachedOnly)) return cache;
  }

  if (cachedOnly) {
    const cache = await loadFromCache(name);
    if (cache) return cache;
    return {
      name,
      available: Boolean(Bun.which(SERVICES[name].binary)),
      source: null,
      stale: false,
      error: "no cached or daemon snapshot",
      metrics: null,
      dataOrigin: "none",
    };
  }

  return loadLive(name);
}

function predictionsForService(name: ServiceName, metrics: MetricsDict): Record<string, number> | undefined {
  const store = new UsageStore();
  try {
    const out: Record<string, number> = {};
    for (const metricName of SERVICES[name].predictableMetrics) {
      const metricData = metrics[metricName];
      if (!metricData || typeof metricData !== "object" || !("used_pct" in metricData)) continue;
      const boundaries = store.getDailyBoundaries(name, metricName, 30);
      if (boundaries.length === 0) continue;
      const deltas = computeDailyDeltas(boundaries);
      const lastBoundary = boundaries[boundaries.length - 1];
      const windowEnds = lastBoundary?.resetsAt ?? new Date(Date.now() + WEEKLY_WINDOW_HOURS * 3600_000).toISOString();
      const remainingDays = Math.max(0, (new Date(windowEnds).getTime() - Date.now()) / (24 * 3600_000));
      const marks = store.getCapacityMarks();
      const prediction = predict(
        deltas,
        (metricData as { used_pct: number }).used_pct,
        remainingDays,
        windowEnds,
        name,
        metricName,
        marks,
      );
      // Only treat real history as predicted_spare; cold-start would mislead ranking.
      if (prediction.sampleDays > 0) {
        out[metricName] = prediction.predictedSpare;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  } finally {
    store.close();
  }
}

/** Load and enrich provider inputs for selectProvider(). */
export async function loadPickProviderInputs(options: LoadPickSnapshotsOptions): Promise<PickProviderInput[]> {
  const refresh = options.refresh ?? false;
  const cachedOnly = options.cachedOnly ?? false;
  const now = options.now ?? new Date();
  const includePredictions = options.includePredictions ?? true;

  const inputs: PickProviderInput[] = [];
  for (const name of options.providers) {
    const loaded = options.loadOne ? await options.loadOne(name) : await defaultLoadOne(name, refresh, cachedOnly);

    const predictions = includePredictions && loaded.metrics ? predictionsForService(name, loaded.metrics) : undefined;

    inputs.push({
      name,
      available: loaded.available,
      source: loaded.source,
      stale: loaded.stale,
      error: loaded.error,
      metrics: enrichMetricsForPick(loaded.metrics, predictions, now),
    });
  }
  return inputs;
}
