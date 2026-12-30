/**
 * End-to-end coverage for `lazyusage pick` and GET /pick.
 * Uses fixture usage snapshots only — no real credentials or network.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExitCode,
  enrichMetricsForPick,
  estimateUnusedAtReset,
  format12hTime,
  formatResetDate,
  type PickMetricView,
  type PickProviderInput,
  type ServiceName,
  selectProvider,
} from "lazyusage-core";
import { executePick, formatPickText } from "../../packages/cli/src/commands/pick.js";
import { startServer } from "../../packages/cli/src/server/index.js";

const REPO_ROOT = new URL("../../", import.meta.url).pathname;
const CLI_ENTRY = new URL("../../packages/cli/src/index.ts", import.meta.url).pathname;
const OPENTUI_PRELOAD = new URL("../../packages/cli/node_modules/@opentui/solid/scripts/preload.ts", import.meta.url)
  .pathname;

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function metric(partial: Partial<PickMetricView> & Pick<PickMetricView, "name">): PickMetricView {
  const used = partial.used_pct ?? 40;
  const remaining = partial.remaining_pct ?? 100 - used;
  const timeElapsed = partial.time_elapsed_pct ?? 60;
  const capacity = partial.capacity_remaining ?? timeElapsed - used;
  const unused = partial.unused_at_reset ?? Math.max(0, capacity);
  return {
    name: partial.name,
    used_pct: used,
    remaining_pct: remaining,
    time_elapsed_pct: timeElapsed,
    capacity_remaining: capacity,
    resets: partial.resets ?? "in 3 days",
    hours_until_reset: partial.hours_until_reset ?? 72,
    unused_at_reset: unused,
    unused_source: partial.unused_source ?? "pace",
  };
}

function provider(
  name: ServiceName,
  metrics: PickMetricView[],
  overrides: Partial<PickProviderInput> = {},
): PickProviderInput {
  return {
    name,
    available: true,
    source: "api",
    stale: false,
    error: null,
    metrics,
    ...overrides,
  };
}

let server: ReturnType<typeof Bun.serve> | null = null;

afterEach(() => {
  if (server) {
    server.stop(true);
    server = null;
  }
});

// ---------------------------------------------------------------------------
// Unused-at-reset estimate
// ---------------------------------------------------------------------------

describe("unused_at_reset estimate", () => {
  test("pace leftover equals max(0, capacity_remaining)", () => {
    expect(estimateUnusedAtReset(25).unused).toBe(25);
    expect(estimateUnusedAtReset(25).source).toBe("pace");
    expect(estimateUnusedAtReset(-10).unused).toBe(0);
  });

  test("predicted_spare wins when provided", () => {
    const result = estimateUnusedAtReset(10, 40);
    expect(result.unused).toBe(40);
    expect(result.source).toBe("predicted_spare");
  });

  test("enrichMetricsForPick wires capacity and unused", () => {
    const views = enrichMetricsForPick({
      weekly: { used_pct: 30, remaining_pct: 70, resets: "10:00pm" },
    });
    expect(views).toHaveLength(1);
    expect(views[0].name).toBe("weekly");
    expect(views[0].capacity_remaining).toBe(views[0].time_elapsed_pct - 30);
    expect(views[0].unused_at_reset).toBe(Math.max(0, views[0].capacity_remaining));
    expect(views[0].unused_source).toBe("pace");
  });
});

// ---------------------------------------------------------------------------
// Selection policy (fixture snapshots)
// ---------------------------------------------------------------------------

describe("selectProvider policy", () => {
  test("harvests soon-resetting unused quota over higher raw headroom", () => {
    const result = selectProvider([
      provider("claude", [
        metric({
          name: "week_all",
          used_pct: 20,
          remaining_pct: 80,
          time_elapsed_pct: 30,
          capacity_remaining: 10,
          unused_at_reset: 10,
          hours_until_reset: 96,
        }),
      ]),
      provider("codex", [
        metric({
          name: "weekly",
          used_pct: 55,
          remaining_pct: 45,
          time_elapsed_pct: 90,
          capacity_remaining: 35,
          unused_at_reset: 35,
          hours_until_reset: 3,
        }),
      ]),
    ]);

    expect(result.ok).toBe(true);
    expect(result.provider).toBe("codex");
    expect(result.tier).toBe("harvest");
    expect(result.reason).toContain("resets in");
  });

  test("when no harvest, picks highest unused_at_reset across providers", () => {
    const result = selectProvider([
      provider("claude", [
        metric({
          name: "week_all",
          used_pct: 50,
          remaining_pct: 50,
          unused_at_reset: 5,
          hours_until_reset: 48,
        }),
      ]),
      provider("codex", [
        metric({
          name: "weekly",
          used_pct: 40,
          remaining_pct: 60,
          unused_at_reset: 22,
          hours_until_reset: 60,
        }),
      ]),
      provider("google", [
        metric({
          name: "weekly",
          used_pct: 30,
          remaining_pct: 70,
          unused_at_reset: 15,
          hours_until_reset: 72,
        }),
      ]),
    ]);

    expect(result.ok).toBe(true);
    expect(result.provider).toBe("codex");
    expect(result.tier).toBe("headroom");
  });

  test("skips exhausted (95%+) providers", () => {
    const result = selectProvider([
      provider("claude", [
        metric({
          name: "week_all",
          used_pct: 96,
          remaining_pct: 4,
          unused_at_reset: 50,
          hours_until_reset: 2,
        }),
      ]),
      provider("codex", [
        metric({
          name: "weekly",
          used_pct: 40,
          remaining_pct: 60,
          unused_at_reset: 12,
          hours_until_reset: 40,
        }),
      ]),
    ]);

    expect(result.provider).toBe("codex");
    const claude = result.candidates.find((c) => c.provider === "claude");
    expect(claude?.eligible).toBe(false);
    expect(claude?.reason).toContain("exhausted");
  });

  test("skips fallback and missing data", () => {
    const result = selectProvider([
      provider("claude", [], { source: "fallback" }),
      provider("codex", [], { available: true, source: "api" }),
      provider("google", [metric({ name: "weekly", unused_at_reset: 8, hours_until_reset: 40 })]),
    ]);

    expect(result.provider).toBe("google");
    expect(result.candidates.find((c) => c.provider === "claude")?.reason).toContain("fallback");
    expect(result.candidates.find((c) => c.provider === "codex")?.reason).toContain("missing");
  });

  test("no eligible candidate returns distinguishable failure", () => {
    const result = selectProvider([
      provider("claude", [metric({ name: "week_all", used_pct: 97, remaining_pct: 3, hours_until_reset: 1 })]),
      provider("codex", [], { source: "fallback" }),
      provider("google", [], { available: false }),
    ]);

    expect(result.ok).toBe(false);
    expect(result.provider).toBeNull();
    expect(result.reason).toContain("No eligible provider");
  });

  test("restricting candidates only considers the requested providers", () => {
    const all = [
      provider("claude", [metric({ name: "week_all", unused_at_reset: 5, hours_until_reset: 40 })]),
      provider("codex", [metric({ name: "weekly", unused_at_reset: 40, hours_until_reset: 40 })]),
      provider("google", [metric({ name: "weekly", unused_at_reset: 50, hours_until_reset: 40 })]),
    ];

    const restricted = selectProvider(all.filter((p) => p.name === "claude" || p.name === "codex"));
    expect(restricted.provider).toBe("codex");
    expect(restricted.candidates.map((c) => c.provider)).toEqual(["claude", "codex"]);
  });

  test("prefers fresh api over stale cache when unused is tied", () => {
    const result = selectProvider([
      provider(
        "claude",
        [metric({ name: "week_all", unused_at_reset: 20, remaining_pct: 50, hours_until_reset: 40 })],
        { source: "cache", stale: true },
      ),
      provider("codex", [metric({ name: "weekly", unused_at_reset: 20, remaining_pct: 50, hours_until_reset: 40 })], {
        source: "api",
        stale: false,
      }),
    ]);

    expect(result.provider).toBe("codex");
  });
});

// ---------------------------------------------------------------------------
// CLI executePick with fixtures
// ---------------------------------------------------------------------------

describe("lazyusage pick CLI (fixture)", () => {
  test("JSON output and exit 0 on a pick", async () => {
    const fixture = [
      provider("claude", [metric({ name: "week_all", unused_at_reset: 5, hours_until_reset: 48 })]),
      provider("codex", [
        metric({
          name: "weekly",
          used_pct: 50,
          remaining_pct: 50,
          unused_at_reset: 30,
          hours_until_reset: 2,
        }),
      ]),
    ];

    const { result, exitCode, output } = await executePick({ fixture, providers: "claude,codex" });
    expect(exitCode).toBe(ExitCode.SUCCESS);
    expect(result.provider).toBe("codex");
    const parsed = JSON.parse(output);
    expect(parsed.ok).toBe(true);
    expect(parsed.provider).toBe("codex");
    expect(parsed.reason).toBeTruthy();
    expect(parsed.policy).toContain("harvest");
  });

  test("text output shape", async () => {
    const fixture = [provider("codex", [metric({ name: "weekly", unused_at_reset: 12, hours_until_reset: 40 })])];
    const { result, output } = await executePick({ fixture, text: true, providers: "codex" });
    expect(formatPickText(result)).toBe(output);
    expect(output.startsWith("codex:")).toBe(true);
  });

  test("no-candidate returns exit 5 and ok=false", async () => {
    const fixture = [
      provider("claude", [metric({ name: "week_all", used_pct: 99, remaining_pct: 1, hours_until_reset: 1 })]),
      provider("codex", [], { source: "fallback" }),
    ];

    const { result, exitCode, output } = await executePick({ fixture, providers: "claude,codex" });
    expect(exitCode).toBe(ExitCode.NO_CANDIDATE);
    expect(result.ok).toBe(false);
    expect(JSON.parse(output).provider).toBeNull();
  });

  test("spawned CLI help lists pick", async () => {
    const proc = Bun.spawn({
      cmd: [Bun.argv[0], "--preload", OPENTUI_PRELOAD, CLI_ENTRY, "pick", "--help"],
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("--providers");
    expect(stdout).toContain("no eligible provider");
  });
});

function resetAfterHours(hours: number): string {
  const dt = new Date(Date.now() + hours * 3600_000);
  if (dt.toDateString() === new Date().toDateString()) {
    return format12hTime(dt.getHours(), dt.getMinutes());
  }
  return formatResetDate(dt);
}

function writeUsageCache(home: string, service: string, metrics: Record<string, unknown>): void {
  const dir = join(home, ".cache", "lazyusage");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${service}.json`), JSON.stringify({ timestamp: Date.now() / 1000, metrics }));
}

async function spawnPick(args: string[], home: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn({
    cmd: [Bun.argv[0], "--preload", OPENTUI_PRELOAD, CLI_ENTRY, "pick", ...args],
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HOME: home,
      LAZYUSAGE_DB_PATH: join(home, "usage.db"),
    },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("lazyusage pick CLI (cache fixtures, no credentials)", () => {
  const homes: string[] = [];

  afterEach(() => {
    for (const home of homes) rmSync(home, { recursive: true, force: true });
    homes.length = 0;
  });

  function isolatedHome(): string {
    const home = mkdtempSync(join(tmpdir(), "lazyusage-pick-"));
    homes.push(home);
    return home;
  }

  test("harvests soon-resetting unused quota from cache", async () => {
    const home = isolatedHome();
    writeUsageCache(home, "claude", {
      session: { used_pct: 20, remaining_pct: 80, resets: resetAfterHours(3) },
      week_all: { used_pct: 20, remaining_pct: 80, resets: resetAfterHours(48) },
      week_sonnet: { used_pct: 10, remaining_pct: 90, resets: resetAfterHours(48) },
    });
    writeUsageCache(home, "codex", {
      weekly: { used_pct: 40, remaining_pct: 60, resets: resetAfterHours(2) },
    });

    const { stdout, exitCode } = await spawnPick(["--providers", "claude,codex", "--cached-only", "--json"], home);
    expect(exitCode).toBe(0);
    const body = JSON.parse(stdout);
    expect(body.ok).toBe(true);
    expect(body.provider).toBe("codex");
    expect(body.tier).toBe("harvest");
    expect(body.reason).toContain("resets in");
  });

  test("restricts candidates with --providers", async () => {
    const home = isolatedHome();
    writeUsageCache(home, "claude", {
      session: { used_pct: 10, remaining_pct: 90, resets: resetAfterHours(4) },
      week_all: { used_pct: 20, remaining_pct: 80, resets: resetAfterHours(72) },
      week_sonnet: { used_pct: 20, remaining_pct: 80, resets: resetAfterHours(72) },
    });
    writeUsageCache(home, "codex", {
      weekly: { used_pct: 10, remaining_pct: 90, resets: resetAfterHours(72) },
    });
    writeUsageCache(home, "google", {
      session: { used_pct: 5, remaining_pct: 95, resets: resetAfterHours(4) },
      weekly: { used_pct: 5, remaining_pct: 95, resets: resetAfterHours(72) },
    });

    const { stdout, exitCode } = await spawnPick(["--providers", "claude,codex", "--cached-only", "--json"], home);
    expect(exitCode).toBe(0);
    const body = JSON.parse(stdout);
    expect(body.candidates.map((c: { provider: string }) => c.provider)).toEqual(["claude", "codex"]);
    expect(body.provider).not.toBe("google");
  });

  test("no-candidate cache fixtures exit 5", async () => {
    const home = isolatedHome();
    writeUsageCache(home, "claude", {
      session: { used_pct: 99, remaining_pct: 1, resets: resetAfterHours(1) },
      week_all: { used_pct: 99, remaining_pct: 1, resets: resetAfterHours(24) },
      week_sonnet: { used_pct: 99, remaining_pct: 1, resets: resetAfterHours(24) },
    });
    writeUsageCache(home, "codex", {
      weekly: { used_pct: 98, remaining_pct: 2, resets: resetAfterHours(24) },
    });

    const { stdout, exitCode } = await spawnPick(["--providers", "claude,codex", "--cached-only", "--json"], home);
    expect(exitCode).toBe(ExitCode.NO_CANDIDATE);
    const body = JSON.parse(stdout);
    expect(body.ok).toBe(false);
    expect(body.provider).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// HTTP GET /pick with fixtures
// ---------------------------------------------------------------------------

describe("GET /pick endpoint (fixture)", () => {
  test("returns chosen provider JSON", async () => {
    const fixture = [
      provider("claude", [metric({ name: "week_all", unused_at_reset: 4, hours_until_reset: 50 })]),
      provider("codex", [
        metric({
          name: "weekly",
          remaining_pct: 40,
          unused_at_reset: 25,
          hours_until_reset: 4,
        }),
      ]),
      provider("google", [metric({ name: "weekly", unused_at_reset: 8, hours_until_reset: 60 })]),
    ];

    server = startServer({
      services: ["claude", "codex", "google"],
      port: 0,
      host: "127.0.0.1",
      refreshInterval: 60,
      debug: false,
      pickFixture: fixture,
    });

    const resp = await fetch(`http://127.0.0.1:${server.port}/pick?providers=claude,codex,google`);
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.ok).toBe(true);
    expect(body.provider).toBe("codex");
    expect(body.tier).toBe("harvest");
    expect(body.candidates).toHaveLength(3);
  });

  test("respects providers query filter", async () => {
    const fixture = [
      provider("claude", [metric({ name: "week_all", unused_at_reset: 5, hours_until_reset: 40 })]),
      provider("codex", [metric({ name: "weekly", unused_at_reset: 50, hours_until_reset: 40 })]),
      provider("google", [metric({ name: "weekly", unused_at_reset: 80, hours_until_reset: 40 })]),
    ];

    server = startServer({
      services: ["claude", "codex", "google"],
      port: 0,
      refreshInterval: 60,
      debug: false,
      pickFixture: fixture,
    });

    const resp = await fetch(`http://127.0.0.1:${server.port}/pick?providers=claude,codex`);
    const body = await resp.json();
    expect(body.provider).toBe("codex");
    expect(body.candidates.map((c: { provider: string }) => c.provider)).toEqual(["claude", "codex"]);
  });

  test("returns 409 when no candidate is eligible", async () => {
    const fixture = [
      provider("claude", [metric({ name: "week_all", used_pct: 98, remaining_pct: 2, hours_until_reset: 1 })]),
      provider("codex", [], { source: "fallback" }),
    ];

    server = startServer({
      services: ["claude", "codex"],
      port: 0,
      refreshInterval: 60,
      debug: false,
      pickFixture: fixture,
    });

    const resp = await fetch(`http://127.0.0.1:${server.port}/pick?providers=claude,codex`);
    expect(resp.status).toBe(409);
    const body = await resp.json();
    expect(body.ok).toBe(false);
    expect(body.provider).toBeNull();
  });

  test("rejects unknown provider names with 400", async () => {
    server = startServer({
      services: ["claude", "codex"],
      port: 0,
      refreshInterval: 60,
      debug: false,
      pickFixture: [],
    });

    const resp = await fetch(`http://127.0.0.1:${server.port}/pick?providers=claude,notreal`);
    expect(resp.status).toBe(400);
    const body = await resp.json();
    expect(body.error).toContain("notreal");
  });
});
