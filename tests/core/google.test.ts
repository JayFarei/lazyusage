/**
 * Tests for Google Ultra support: `agy --print /usage` parsing and the provider.
 * The provider runs an injected fixture command, so no agy, network or credentials are used.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoogleUsageProvider, parseAgyUsageResponse } from "../../packages/core/src/providers/api-google.js";
import { FallbackChain } from "../../packages/core/src/providers/chain.js";
import { createChain } from "../../packages/core/src/providers/factory.js";
import { listedServices, SERVICES } from "../../packages/core/src/services.js";
import { DataSource } from "../../packages/core/src/types.js";
import { formatResetFromIso } from "../../packages/core/src/utils/time.js";

type GoogleStatics = { _lastSuccess: unknown };

const SESSION_RESET = "2026-12-01T15:42:18Z";
const WEEKLY_RESET = "2026-12-08T10:42:18Z";
const EPOCH = "1970-01-01T00:00:00Z";

function usagePayload(
  opts: { gemini?: [number, number]; thirdParty?: [number, number]; thirdPartyReset?: [string, string] } = {},
) {
  const [weeklyRemaining, sessionRemaining] = opts.gemini ?? [1, 1];
  const [tpWeeklyRemaining, tpSessionRemaining] = opts.thirdParty ?? [1, 1];
  const [tpWeeklyReset, tpSessionReset] = opts.thirdPartyReset ?? [EPOCH, EPOCH];
  return {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: weeklyRemaining,
                reset_time: WEEKLY_RESET,
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: sessionRemaining,
                reset_time: SESSION_RESET,
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: tpWeeklyRemaining,
                reset_time: tpWeeklyReset,
              },
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: tpSessionRemaining,
                reset_time: tpSessionReset,
              },
            ],
          },
        ],
      },
    },
    num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  };
}

let dir: string;

/** A provider whose command prints `body` (via cat), so the real agy is never run. */
function providerFor(body: string): GoogleUsageProvider {
  const file = join(dir, `usage-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, body);
  return new GoogleUsageProvider({ command: ["cat", file] });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lazyusage-google-"));
  (GoogleUsageProvider as unknown as GoogleStatics)._lastSuccess = null;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("parseAgyUsageResponse", () => {
  test("maps Gemini 5h/weekly buckets to session/weekly and omits 1970 third-party buckets", () => {
    const metrics = parseAgyUsageResponse(usagePayload({ gemini: [0.75, 0.4] }));
    expect(metrics).toEqual({
      subscription_type: null,
      session: { used_pct: 60, remaining_pct: 40, resets: formatResetFromIso(SESSION_RESET) },
      weekly: { used_pct: 25, remaining_pct: 75, resets: formatResetFromIso(WEEKLY_RESET) },
    });
    expect(metrics["3p_session"]).toBeUndefined();
    expect(metrics["3p_weekly"]).toBeUndefined();
  });

  test("full remaining fraction is 0% used, not a missing metric", () => {
    const metrics = parseAgyUsageResponse(usagePayload());
    expect(metrics.session).toMatchObject({ used_pct: 0, remaining_pct: 100 });
    expect(metrics.weekly).toMatchObject({ used_pct: 0, remaining_pct: 100 });
  });

  test("rounds fractional percentages", () => {
    const metrics = parseAgyUsageResponse(usagePayload({ gemini: [0.123, 0.996] }));
    expect(metrics.weekly).toMatchObject({ used_pct: 88, remaining_pct: 12 });
    expect(metrics.session).toMatchObject({ used_pct: 0, remaining_pct: 100 });
  });

  test("includes third-party buckets once they have a real reset time", () => {
    const tpWeekly = "2026-12-07T09:00:00Z";
    const tpSession = "2026-12-01T18:00:00Z";
    const metrics = parseAgyUsageResponse(
      usagePayload({ thirdParty: [0.5, 0.9], thirdPartyReset: [tpWeekly, tpSession] }),
    );
    expect(metrics["3p_weekly"]).toEqual({ used_pct: 50, remaining_pct: 50, resets: formatResetFromIso(tpWeekly) });
    expect(metrics["3p_session"]).toEqual({ used_pct: 10, remaining_pct: 90, resets: formatResetFromIso(tpSession) });
  });

  test("omits buckets with missing or unparsable reset_time or remaining_fraction", () => {
    const payload = usagePayload({ thirdPartyReset: ["not-a-date", ""] });
    const gemini = payload.command.data.groups[0].buckets;
    (gemini[1] as Record<string, unknown>).reset_time = undefined;
    const metrics = parseAgyUsageResponse(payload);
    expect(Object.keys(metrics).sort()).toEqual(["subscription_type", "weekly"]);

    (gemini[0] as Record<string, unknown>).remaining_fraction = "1";
    expect(() => parseAgyUsageResponse(payload)).toThrow("no Gemini quota buckets");
  });

  test("rejects non-success status and missing groups", () => {
    expect(() => parseAgyUsageResponse({ ...usagePayload(), status: "ERROR" })).toThrow('status "ERROR"');
    expect(() => parseAgyUsageResponse({ status: "SUCCESS", command: { name: "usage" } })).toThrow("groups");
    expect(() => parseAgyUsageResponse(null)).toThrow("non-object");
  });
});

describe("GoogleUsageProvider", () => {
  test("returns API metrics from the agy command output", async () => {
    const result = await providerFor(JSON.stringify(usagePayload({ gemini: [0.9, 0.5] }))).fetch();
    expect(result.error).toBeNull();
    expect(result.source).toBe(DataSource.API);
    expect(result.metrics?.weekly).toMatchObject({ used_pct: 10 });
    expect(result.metrics?.session).toMatchObject({ used_pct: 50 });
    expect(result.metrics?.subscription_type).toBeNull();
  });

  test("malformed JSON is an error, not 0% used", async () => {
    const result = await providerFor("{not json").fetch();
    expect(result.metrics).toBeNull();
    expect(result.error).toBe("agy /usage returned malformed JSON");
  });

  test("non-success status is an error", async () => {
    const result = await providerFor(JSON.stringify({ status: "ERROR", command: null })).fetch();
    expect(result.metrics).toBeNull();
    expect(result.error).toContain("status");
  });

  test("non-zero exit is an error carrying the first stderr line", async () => {
    const provider = new GoogleUsageProvider({ command: ["sh", "-c", "echo 'not signed in' >&2; exit 3"] });
    const result = await provider.fetch();
    expect(result.metrics).toBeNull();
    expect(result.error).toBe("agy /usage exited with code 3: not signed in");
  });

  test("missing binary is an error", async () => {
    const provider = new GoogleUsageProvider({ command: [join(dir, "no-such-agy"), "--print", "/usage"] });
    const result = await provider.fetch();
    expect(result.metrics).toBeNull();
    expect(result.error).toContain("agy /usage failed to run");
  });

  test("times out a hung command", async () => {
    const provider = new GoogleUsageProvider({ command: ["sleep", "5"], timeoutMs: 100 });
    const result = await provider.fetch();
    expect(result.metrics).toBeNull();
    expect(result.error).toBe("agy /usage timed out after 100ms");
  });

  test("reuses a recent success instead of re-running agy", async () => {
    const first = await providerFor(JSON.stringify(usagePayload({ gemini: [0.8, 0.8] }))).fetch();
    const second = await providerFor("{not json").fetch();
    expect(second.error).toBeNull();
    expect(second.metrics).toEqual(first.metrics);
  });
});

describe("google service registry", () => {
  test("is opt-in: listed only when agy is installed or google was collected", () => {
    expect(SERVICES.google).toMatchObject({ label: "Google Ultra", binary: "agy", alwaysListed: false });
    expect(listedServices(["claude", "codex"])).toEqual(["claude", "codex"]);
    expect(listedServices(["claude", "codex", "google"])).toEqual(["claude", "codex", "google"]);
    expect(listedServices([], ["google"])).toEqual(["claude", "codex", "google"]);
  });

  test("createChain builds a google chain", () => {
    expect(createChain("google")).toBeInstanceOf(FallbackChain);
  });
});
