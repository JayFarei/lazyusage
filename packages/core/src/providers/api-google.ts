/**
 * Google AI Ultra usage provider (Antigravity / Gemini quota pool).
 *
 * Runs the official Antigravity CLI's print-mode `/usage` command and parses its
 * JSON. `agy` uses its own sign-in; this provider never reads the keychain,
 * Gemini/Antigravity OAuth files or any token. The command spends no quota
 * (`num_turns: 0`, zero token counts).
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { GOOGLE_AGY_MIN_INTERVAL_MS, GOOGLE_AGY_TIMEOUT_MS } from "../constants.js";
import type { FetchResult, MetricData, MetricsDict, UsageProvider } from "../types.js";
import { DataSource } from "../types.js";
import { formatResetFromIso } from "../utils/time.js";

/** `/usage` bucket id -> lazyusage metric key. Anything else is ignored. */
export const GOOGLE_BUCKET_METRICS: Record<string, string> = {
  "gemini-5h": "session",
  "gemini-weekly": "weekly",
  "3p-5h": "3p_session",
  "3p-weekly": "3p_weekly",
};

/** Arguments after the binary: print-mode `/usage` as JSON. */
export const AGY_USAGE_ARGS = ["--print", "/usage", "--output-format", "json", "--print-timeout", "25s"];

/** `agy` on PATH, else the official installer location (launchd agents often lack ~/.local/bin on PATH). */
export function resolveAgyBinary(): string | null {
  const onPath = Bun.which("agy");
  if (onPath) return onPath;
  const installed = join(homedir(), ".local", "bin", "agy");
  return existsSync(installed) ? installed : null;
}

/** A bucket's reset time, or null when missing, unparsable or the Unix epoch (an unused pool reports 1970). */
function parseResetTime(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return value;
}

/**
 * Parse `agy --print /usage --output-format json` output into a MetricsDict.
 * Throws with a short reason when the payload is not a successful usage result.
 * Buckets without a usable reset time or remaining fraction are omitted.
 */
export function parseAgyUsageResponse(data: unknown): MetricsDict {
  if (data === null || typeof data !== "object") throw new Error("agy /usage returned non-object JSON");
  const root = data as Record<string, unknown>;
  if (root.status !== "SUCCESS") throw new Error(`agy /usage status ${JSON.stringify(root.status ?? null)}`);
  const command = root.command as Record<string, unknown> | undefined;
  const groups = (command?.data as Record<string, unknown> | undefined)?.groups;
  if (!Array.isArray(groups)) throw new Error("agy /usage payload has no command.data.groups");

  // The payload has no plan tier, so subscription_type stays null rather than guessing "Ultra".
  const metrics: MetricsDict = { subscription_type: null };
  for (const group of groups) {
    const buckets = (group as Record<string, unknown> | null)?.buckets;
    if (!Array.isArray(buckets)) continue;
    for (const raw of buckets) {
      if (raw === null || typeof raw !== "object") continue;
      const bucket = raw as Record<string, unknown>;
      const key = typeof bucket.id === "string" ? GOOGLE_BUCKET_METRICS[bucket.id] : undefined;
      if (!key) continue;
      const resetTime = parseResetTime(bucket.reset_time);
      const fraction = bucket.remaining_fraction;
      if (resetTime === null || typeof fraction !== "number" || !Number.isFinite(fraction)) continue;
      const used = Math.min(100, Math.max(0, Math.round((1 - fraction) * 100)));
      const metric: MetricData = { used_pct: used, remaining_pct: 100 - used, resets: formatResetFromIso(resetTime) };
      metrics[key] = metric;
    }
  }

  if (!metrics.session && !metrics.weekly) throw new Error("agy /usage reported no Gemini quota buckets");
  return metrics;
}

export interface GoogleUsageProviderOptions {
  /** Full command to run (tests inject a fixture command). Defaults to `agy` + AGY_USAGE_ARGS. */
  command?: string[];
  timeoutMs?: number;
}

export class GoogleUsageProvider implements UsageProvider {
  name = "GoogleUsageProvider";
  sourceType = DataSource.API;

  private _command: string[] | undefined;
  private _timeoutMs: number;

  /**
   * Last successful fetch, shared across instances: `--live`, the server and SSE build a
   * fresh chain per poll, and each `agy` run takes a few seconds.
   */
  private static _lastSuccess: { at: number; metrics: MetricsDict } | null = null;

  constructor(options: GoogleUsageProviderOptions = {}) {
    this._command = options.command;
    this._timeoutMs = options.timeoutMs ?? GOOGLE_AGY_TIMEOUT_MS;
  }

  private command(): string[] | null {
    if (this._command) return this._command;
    const bin = resolveAgyBinary();
    return bin ? [bin, ...AGY_USAGE_ARGS] : null;
  }

  isAvailable(): boolean {
    return this.command() !== null;
  }

  async fetch(): Promise<FetchResult> {
    const timestamp = Date.now() / 1000;
    const result = (metrics: MetricsDict | null, error: string | null): FetchResult => ({
      metrics,
      source: this.sourceType,
      timestamp,
      error,
      stale: false,
    });

    const command = this.command();
    if (command === null) return result(null, "agy CLI not found (install Antigravity and run `agy` to sign in)");

    const last = GoogleUsageProvider._lastSuccess;
    if (last !== null && Date.now() - last.at < GOOGLE_AGY_MIN_INTERVAL_MS) {
      return result(last.metrics, null);
    }

    let stdout: string;
    try {
      const proc = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill();
      }, this._timeoutMs);
      let exitCode: number;
      let stderr: string;
      try {
        [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (timedOut) return result(null, `agy /usage timed out after ${this._timeoutMs}ms`);
      if (exitCode !== 0) {
        const detail = stderr.trim().split("\n")[0]?.slice(0, 200) ?? "";
        return result(null, `agy /usage exited with code ${exitCode}${detail ? `: ${detail}` : ""}`);
      }
    } catch (e) {
      return result(null, `agy /usage failed to run: ${e instanceof Error ? e.message : String(e)}`);
    }

    let data: unknown;
    try {
      data = JSON.parse(stdout);
    } catch {
      return result(null, "agy /usage returned malformed JSON");
    }

    try {
      const metrics = parseAgyUsageResponse(data);
      GoogleUsageProvider._lastSuccess = { at: Date.now(), metrics };
      return result(metrics, null);
    } catch (e) {
      return result(null, e instanceof Error ? e.message : String(e));
    }
  }
}
