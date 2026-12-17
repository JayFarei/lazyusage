/**
 * Tests for Grok Build support: credentials, billing parsing, API provider, ledger parser.
 * All tests run against a temporary GROK_HOME so they never touch real credentials.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseGrokSessions } from "../../packages/core/src/parsers/grok-parser.js";
import { GrokAPIProvider, parseGrokBillingResponse } from "../../packages/core/src/providers/api-grok.js";
import { PersistentFallbackChain } from "../../packages/core/src/providers/chain.js";
import { GrokCredentialStore } from "../../packages/core/src/providers/credentials.js";
import { DataSource, type UsageProvider } from "../../packages/core/src/types.js";

const originalFetch = globalThis.fetch;
type GrokApiStatics = { _rateLimitedUntil: number; _lastSuccess: unknown };

let home: string;

function writeAuth(expiresAt: string, key = "grok-access-token"): void {
  writeFileSync(
    join(home, "auth.json"),
    JSON.stringify({
      "https://auth.x.ai::client-id": {
        key,
        auth_mode: "oidc",
        refresh_token: "xai-refresh",
        oidc_issuer: "https://auth.x.ai",
        oidc_client_id: "client-id",
        expires_at: expiresAt,
      },
    }),
  );
}

function writeSettingsCache(display: string): void {
  const payload = JSON.stringify({ settings: { subscription_tier: null, subscription_tier_display: display } });
  writeFileSync(join(home, "settings_cache.json"), JSON.stringify({ payload, signature: "sig" }));
}

const inOneHour = () => new Date(Date.now() + 3600_000).toISOString();

function billing(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    config: {
      currentPeriod: {
        type: "USAGE_PERIOD_TYPE_WEEKLY",
        start: "2026-10-05T03:00:15.336969+00:00",
        end: "2026-10-12T03:00:15.336969+00:00",
      },
      creditUsagePercent: 10.0,
      productUsage: [{ product: "GrokBuild", usagePercent: 10.0 }],
      ...overrides,
    },
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lazyusage-grok-"));
  (GrokAPIProvider as unknown as GrokApiStatics)._rateLimitedUntil = 0;
  (GrokAPIProvider as unknown as GrokApiStatics)._lastSuccess = null;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  rmSync(home, { recursive: true, force: true });
});

describe("GrokCredentialStore", () => {
  test("reads the OIDC access token and expiry from auth.json", () => {
    const expiresAt = inOneHour();
    writeAuth(expiresAt);
    const store = new GrokCredentialStore(home);
    expect(store.getCredentials()).toEqual({ accessToken: "grok-access-token", expiresAt: Date.parse(expiresAt) });
    expect(store.isAvailable()).toBe(true);
  });

  test("an expired token is unavailable but refreshable from disk", () => {
    writeAuth(new Date(Date.now() - 1000).toISOString());
    const store = new GrokCredentialStore(home);
    expect(store.isAvailable()).toBe(false);
    expect(store.canRefresh()).toBe(true);
  });

  test("tryRefreshToken picks up a token the grok CLI rewrote", async () => {
    writeAuth(new Date(Date.now() - 1000).toISOString(), "old");
    const store = new GrokCredentialStore(home);
    expect(store.isAvailable()).toBe(false);

    writeAuth(inOneHour(), "new");
    expect(await store.tryRefreshToken()).toBe(true);
    expect(store.getCredentials()?.accessToken).toBe("new");
  });

  test("without a refresh token, falls back to running grok and re-reading auth.json", async () => {
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({
        "https://auth.x.ai::client-id": { key: "old", expires_at: new Date(Date.now() - 1000).toISOString() },
      }),
    );
    const fresh = JSON.stringify({ "https://auth.x.ai::client-id": { key: "new", expires_at: inOneHour() } });
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, "bin", "grok"), `#!/bin/sh\nprintf '%s' '${fresh}' > "$GROK_HOME/auth.json"\n`, {
      mode: 0o755,
    });
    const store = new GrokCredentialStore(home);
    expect(store.isAvailable()).toBe(false);
    expect(store.canRefresh()).toBe(true);
    expect(await store.tryRefreshToken()).toBe(true);
    expect(store.getCredentials()?.accessToken).toBe("new");
  });

  test("missing auth.json means not available and not refreshable", () => {
    const store = new GrokCredentialStore(home);
    expect(store.getCredentials()).toBeNull();
    expect(store.isAvailable()).toBe(false);
    expect(store.canRefresh()).toBe(false);
  });

  test("prefers the session that expires last when auth.json has several", () => {
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({
        "https://auth.x.ai::stale": { key: "stale-token", expires_at: new Date(Date.now() - 3600_000).toISOString() },
        "https://auth.x.ai::fresh": { key: "fresh-token", expires_at: inOneHour() },
      }),
    );
    expect(new GrokCredentialStore(home).getCredentials()?.accessToken).toBe("fresh-token");
  });

  test("ignores a Cursor session that expires later than the x.ai one", () => {
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({
        "https://auth.x.ai::client-id": { key: "xai-token", expires_at: inOneHour() },
        "cursor::session": { key: "cursor-token", expires_at: "2027-01-15T00:00:00Z" },
      }),
    );
    expect(new GrokCredentialStore(home).getCredentials()?.accessToken).toBe("xai-token");
  });

  test("a Cursor-only auth.json has no usable credentials", () => {
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({ "cursor::session": { key: "cursor-token", expires_at: "2027-01-15T00:00:00Z" } }),
    );
    const store = new GrokCredentialStore(home);
    expect(store.getCredentials()).toBeNull();
    expect(store.isAvailable()).toBe(false);
  });

  test("skips sessions from issuers other than https://auth.x.ai", () => {
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({
        "https://auth.x.ai::client-id": { key: "xai-token", expires_at: inOneHour() },
        "https://example.com::id": { key: "other-token", expires_at: "2027-01-15T00:00:00Z" },
        "https://auth.x.ai.example.com::id": { key: "lookalike-token", expires_at: "2027-01-15T00:00:00Z" },
      }),
    );
    expect(new GrokCredentialStore(home).getCredentials()?.accessToken).toBe("xai-token");
  });

  test("reads the plan display name from the settings cache", () => {
    writeAuth(inOneHour());
    writeSettingsCache("X Premium");
    expect(new GrokCredentialStore(home).getSubscription()).toBe("X Premium");
  });
});

describe("GrokCredentialStore OAuth refresh", () => {
  type TokenRequest = { contentType: string; form: Record<string, string> };
  let server: ReturnType<typeof Bun.serve>;
  let requests: TokenRequest[];
  let respond: () => Response;

  const expired = () => new Date(Date.now() - 1000).toISOString();
  const cursorSession = { key: "cursor-token", refresh_token: "cursor-refresh", expires_at: "2027-01-30T00:00:00Z" };
  const xaiSession = (overrides: Record<string, unknown> = {}) => ({
    key: "xai-token",
    auth_mode: "oidc",
    refresh_token: "xai-refresh",
    oidc_issuer: "https://auth.x.ai",
    oidc_client_id: "client-id",
    expires_at: expired(),
    ...overrides,
  });
  const authPath = () => join(home, "auth.json");
  const writeRaw = (data: Record<string, unknown>) =>
    writeFileSync(authPath(), JSON.stringify(data, null, 2), { mode: 0o600 });
  const readAuth = () => JSON.parse(readFileSync(authPath(), "utf-8")) as Record<string, Record<string, unknown>>;
  const store = () =>
    new GrokCredentialStore(home, { tokenUrl: `http://127.0.0.1:${server.port}/oauth2/token`, cliFallback: false });
  const tokenResponse = (body: Record<string, unknown>) => () => Response.json(body);

  beforeEach(() => {
    requests = [];
    respond = tokenResponse({
      access_token: "fresh-token",
      expires_in: 21600,
      refresh_token: "xai-refresh-2",
      token_type: "Bearer",
    });
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const form = Object.fromEntries(new URLSearchParams(await req.text()));
        requests.push({ contentType: req.headers.get("content-type") ?? "", form });
        return respond();
      },
    });
  });

  afterEach(() => server.stop(true));

  test("refreshes an expired x.ai session and writes the new tokens back atomically", async () => {
    writeRaw({ "https://auth.x.ai::client-id": xaiSession(), "cursor::session": cursorSession });
    const s = store();
    expect(s.isAvailable()).toBe(false);
    expect(s.canRefresh()).toBe(true);

    const before = Date.now();
    expect(await s.tryRefreshToken()).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0].contentType).toContain("application/x-www-form-urlencoded");
    expect(requests[0].form).toEqual({
      grant_type: "refresh_token",
      refresh_token: "xai-refresh",
      client_id: "client-id",
    });
    expect(s.getCredentials()?.accessToken).toBe("fresh-token");
    expect(s.isAvailable()).toBe(true);

    const written = readAuth();
    const xai = written["https://auth.x.ai::client-id"];
    expect(xai.key).toBe("fresh-token");
    expect(xai.refresh_token).toBe("xai-refresh-2");
    expect(xai).toMatchObject({ auth_mode: "oidc", oidc_issuer: "https://auth.x.ai", oidc_client_id: "client-id" });
    expect(xai.expires_at as string).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    const expiresAt = Date.parse(xai.expires_at as string);
    expect(expiresAt).toBeGreaterThanOrEqual(before + 21600_000 - 1000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 21600_000);
    expect(written["cursor::session"]).toEqual(cursorSession);
    expect(statSync(authPath()).mode & 0o777).toBe(0o600);
  });

  test("keeps the previous refresh token when the response does not rotate it", async () => {
    respond = tokenResponse({ access_token: "fresh-token", expires_in: 3600, token_type: "Bearer" });
    writeRaw({ "https://auth.x.ai::client-id": xaiSession() });
    expect(await store().tryRefreshToken()).toBe(true);
    const xai = readAuth()["https://auth.x.ai::client-id"];
    expect(xai.key).toBe("fresh-token");
    expect(xai.refresh_token).toBe("xai-refresh");
  });

  test.each([
    ["no refresh token", { refresh_token: undefined }],
    ["an empty refresh token", { refresh_token: "" }],
    ["no oidc_client_id", { oidc_client_id: undefined }],
    ["no oidc_issuer", { oidc_issuer: undefined }],
  ])("does not call the endpoint or rewrite auth.json with %s", async (_label, overrides) => {
    writeRaw({ "https://auth.x.ai::client-id": xaiSession(overrides) });
    const original = readFileSync(authPath(), "utf-8");
    const s = store();
    expect(s.canRefresh()).toBe(false);
    expect(await s.tryRefreshToken()).toBe(false);
    expect(requests).toHaveLength(0);
    expect(readFileSync(authPath(), "utf-8")).toBe(original);
  });

  test("an invalid_grant leaves auth.json untouched and is not retried", async () => {
    respond = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    writeRaw({ "https://auth.x.ai::client-id": xaiSession(), "cursor::session": cursorSession });
    const original = readFileSync(authPath(), "utf-8");
    const s = store();
    expect(await s.tryRefreshToken()).toBe(false);
    expect(await s.tryRefreshToken()).toBe(false);
    expect(requests).toHaveLength(1);
    expect(readFileSync(authPath(), "utf-8")).toBe(original);
    expect(s.getCredentials()?.accessToken).toBe("xai-token");
    expect(s.isAvailable()).toBe(false);
  });

  test("a server error leaves auth.json untouched and backs off", async () => {
    respond = () => new Response("unavailable", { status: 503 });
    writeRaw({ "https://auth.x.ai::client-id": xaiSession() });
    const original = readFileSync(authPath(), "utf-8");
    const s = store();
    expect(await s.tryRefreshToken()).toBe(false);
    expect(await s.tryRefreshToken()).toBe(false);
    expect(requests).toHaveLength(1);
    expect(readFileSync(authPath(), "utf-8")).toBe(original);
  });

  test("never selects or sends a later-expiring Cursor session", async () => {
    writeRaw({ "cursor::session": cursorSession, "https://auth.x.ai::client-id": xaiSession() });
    const s = store();
    expect(s.getCredentials()?.accessToken).toBe("xai-token");
    expect(await s.tryRefreshToken()).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0].form.refresh_token).toBe("xai-refresh");
    expect(JSON.stringify(requests)).not.toContain("cursor");
    expect(readAuth()["cursor::session"]).toEqual(cursorSession);
  });

  test("a Cursor-only auth.json is not refreshable", async () => {
    writeRaw({ "cursor::session": cursorSession });
    const s = store();
    expect(s.canRefresh()).toBe(false);
    expect(await s.tryRefreshToken()).toBe(false);
    expect(requests).toHaveLength(0);
  });

  test("an already-valid access token returns true without a network call", async () => {
    writeRaw({ "https://auth.x.ai::client-id": xaiSession({ expires_at: inOneHour() }) });
    const original = readFileSync(authPath(), "utf-8");
    expect(await store().tryRefreshToken()).toBe(true);
    expect(requests).toHaveLength(0);
    expect(readFileSync(authPath(), "utf-8")).toBe(original);
  });

  test("concurrent refreshes share one token request", async () => {
    writeRaw({ "https://auth.x.ai::client-id": xaiSession() });
    const s = store();
    const results = await Promise.all([s.tryRefreshToken(), s.tryRefreshToken()]);
    expect(results).toEqual([true, true]);
    expect(requests).toHaveLength(1);
  });

  test("skips the refresh when grok holds auth.json.lock", async () => {
    writeRaw({ "https://auth.x.ai::client-id": xaiSession() });
    const original = readFileSync(authPath(), "utf-8");
    const { acquireFileLock } = await import("../../packages/core/src/utils/flock.js");
    const lockPath = join(home, "auth.json.lock");
    // flock locks are per open file description, so a lock taken by a child process blocks us
    const holder = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const {acquireFileLock}=await import(${JSON.stringify(require.resolve("../../packages/core/src/utils/flock.ts"))});await acquireFileLock(${JSON.stringify(lockPath)},1000);console.log("locked");await Bun.sleep(5000);`,
      ],
      { stdout: "pipe", stderr: "ignore" },
    );
    const reader = holder.stdout.getReader();
    await reader.read();
    try {
      const s = new GrokCredentialStore(home, {
        tokenUrl: `http://127.0.0.1:${server.port}/oauth2/token`,
        cliFallback: false,
        lockTimeoutMs: 200,
      });
      expect(await s.tryRefreshToken()).toBe(false);
      expect(requests).toHaveLength(0);
      expect(readFileSync(authPath(), "utf-8")).toBe(original);
    } finally {
      holder.kill();
      await holder.exited;
    }
    // Once released, the same lock is available again
    const release = await acquireFileLock(lockPath, 1000);
    expect(release).not.toBeNull();
    release?.();
  });
});

describe("parseGrokBillingResponse", () => {
  test("maps the weekly credit pool to the weekly metric", () => {
    const metrics = parseGrokBillingResponse(billing(), "X Premium");
    expect(metrics?.subscription_type).toBe("X Premium");
    expect(metrics?.weekly).toMatchObject({ used_pct: 10, remaining_pct: 90 });
    expect(typeof (metrics?.weekly as { resets: string }).resets).toBe("string");
  });

  test("treats an omitted usage percent as 0% (proto3 drops zero values)", () => {
    const body = billing();
    delete (body.config as Record<string, unknown>).creditUsagePercent;
    expect(parseGrokBillingResponse(body)?.weekly).toMatchObject({ used_pct: 0, remaining_pct: 100 });
  });

  test("clamps and rounds the percentage", () => {
    expect(parseGrokBillingResponse(billing({ creditUsagePercent: 42.6 }))?.weekly).toMatchObject({ used_pct: 43 });
    expect(parseGrokBillingResponse(billing({ creditUsagePercent: 130 }))?.weekly).toMatchObject({ used_pct: 100 });
  });

  test("does not turn the per-product split of the pool into a Bot bar", () => {
    const metrics = parseGrokBillingResponse(
      billing({
        creditUsagePercent: 16,
        productUsage: [
          { product: "GrokBot", usagePercent: 11 },
          { product: "GrokImagine", usagePercent: 5 },
        ],
      }),
    );
    expect(metrics?.weekly).toMatchObject({ used_pct: 16, remaining_pct: 84 });
    expect(metrics?.bot).toBeUndefined();
  });

  test("rejects periods other than the weekly pool and malformed bodies", () => {
    const monthly = billing({ currentPeriod: { type: "USAGE_PERIOD_TYPE_MONTHLY", end: "2026-11-01T00:00:00Z" } });
    expect(parseGrokBillingResponse(monthly)).toBeNull();
    expect(parseGrokBillingResponse({})).toBeNull();
    expect(parseGrokBillingResponse({ config: { creditUsagePercent: 5 } })).toBeNull();
  });
});

describe("GrokAPIProvider", () => {
  test("fetches billing with the bearer token and parses it", async () => {
    writeAuth(inOneHour());
    writeSettingsCache("X Premium");
    let seenAuth = "";
    let seenUrl = "";
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      seenUrl = url;
      seenAuth = new Headers(init?.headers).get("authorization") ?? "";
      return new Response(JSON.stringify(billing({ creditUsagePercent: 37 })), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await new GrokAPIProvider(new GrokCredentialStore(home)).fetch();
    expect(result.error).toBeNull();
    expect(result.source).toBe(DataSource.API);
    expect(result.metrics?.weekly).toMatchObject({ used_pct: 37 });
    expect(result.metrics?.subscription_type).toBe("X Premium");
    expect(seenUrl).toBe(GrokAPIProvider.API_URL);
    expect(seenAuth).toBe("Bearer grok-access-token");
  });

  test("adds the Bot bar when that allowance is separate, and keeps weekly when it is not", async () => {
    writeAuth(inOneHour());
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(billing({ creditUsagePercent: 11 })), { status: 200 })) as unknown as typeof fetch;

    const separate = await new GrokAPIProvider(new GrokCredentialStore(home), {
      metric: async () => ({ used_pct: 40, remaining_pct: 60, resets: "Oct 28 at 8:00am" }),
    }).fetch();
    expect(separate.metrics?.weekly).toMatchObject({ used_pct: 11 });
    expect(separate.metrics?.bot).toEqual({ used_pct: 40, remaining_pct: 60, resets: "Oct 28 at 8:00am" });

    (GrokAPIProvider as unknown as GrokApiStatics)._lastSuccess = null;
    const shared = await new GrokAPIProvider(new GrokCredentialStore(home), { metric: async () => null }).fetch();
    expect(shared.metrics?.weekly).toMatchObject({ used_pct: 11 });
    expect(shared.metrics?.bot).toBeUndefined();
  });

  test("a Bot failure leaves the weekly pool in place", async () => {
    writeAuth(inOneHour());
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(billing()), { status: 200 })) as unknown as typeof fetch;
    const result = await new GrokAPIProvider(new GrokCredentialStore(home), {
      metric: async () => {
        throw new Error("keychain denied");
      },
    }).fetch();
    expect(result.error).toBeNull();
    expect(result.metrics?.weekly).toMatchObject({ used_pct: 10 });
    expect(result.metrics?.bot).toBeUndefined();
  });

  test("reuses the last result within the minimum polling interval", async () => {
    writeAuth(inOneHour());
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify(billing()), { status: 200 });
    }) as unknown as typeof fetch;

    const provider = new GrokAPIProvider(new GrokCredentialStore(home));
    await provider.fetch();
    const second = await provider.fetch();
    expect(calls).toBe(1);
    expect(second.metrics?.weekly).toMatchObject({ used_pct: 10 });

    // --live and SSE build a new provider per poll; the throttle must still hold
    const third = await new GrokAPIProvider(new GrokCredentialStore(home)).fetch();
    expect(calls).toBe(1);
    expect(third.metrics?.weekly).toMatchObject({ used_pct: 10 });
  });

  test("a 429 sets the rate-limit window and skips the network until it passes", async () => {
    writeAuth(inOneHour());
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("slow down", {
        status: 429,
        statusText: "Too Many Requests",
        headers: { "Retry-After": "30" },
      });
    }) as unknown as typeof fetch;

    const provider = new GrokAPIProvider(new GrokCredentialStore(home));
    const first = await provider.fetch();
    expect(first.error).toContain("429");
    expect(GrokAPIProvider.isRateLimited()).toBe(true);

    const second = await provider.fetch();
    expect(second.error).toContain("429");
    expect(calls).toBe(1);
  });

  test("surfaces auth failures as errors", async () => {
    writeAuth(inOneHour());
    globalThis.fetch = (async () =>
      new Response("unauthorized", { status: 401, statusText: "Unauthorized" })) as unknown as typeof fetch;
    const result = await new GrokAPIProvider(new GrokCredentialStore(home)).fetch();
    expect(result.metrics).toBeNull();
    expect(result.error).toContain("401");
  });

  test("an unrecognized body is an error, not zeros", async () => {
    writeAuth(inOneHour());
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ config: {} }), { status: 200 })) as unknown as typeof fetch;
    const result = await new GrokAPIProvider(new GrokCredentialStore(home)).fetch();
    expect(result.metrics).toBeNull();
    expect(result.error).toContain("Unrecognized");
  });
});

describe("PersistentFallbackChain without a PTY provider (grok)", () => {
  const service = `grok-test-${process.pid}`;
  afterEach(() => rmSync(join(homedir(), ".cache", "lazyusage", `${service}.json`), { force: true }));

  test("refresh reuses the last good result instead of redirecting into start()", async () => {
    let calls = 0;
    let ok = true;
    const provider: UsageProvider = {
      name: "MockGrok",
      sourceType: DataSource.API,
      isAvailable: () => true,
      fetch: async () => {
        calls++;
        return {
          metrics: ok
            ? { subscription_type: null, weekly: { used_pct: 12, remaining_pct: 88, resets: "Oct 12" } }
            : null,
          source: DataSource.API,
          timestamp: Date.now() / 1000,
          error: ok ? null : "API request failed: 503",
          stale: false,
        };
      },
    };

    const chain = new PersistentFallbackChain(service, [provider]);
    expect((await chain.start()).metrics?.weekly).toMatchObject({ used_pct: 12 });

    ok = false;
    const refreshed = await chain.refresh();
    expect(refreshed.stale).toBe(true);
    expect(refreshed.metrics?.weekly).toMatchObject({ used_pct: 12 });
    // One fetch for start, one for refresh; a redirect into start() would add a third
    expect(calls).toBe(2);
    await chain.stop();
  });
});

describe("parseGrokSessions", () => {
  function writeSession(cwd: string, id: string, turns: Array<Record<string, unknown>>): void {
    const dir = join(home, "sessions", encodeURIComponent(cwd), id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "usage.json"), JSON.stringify({ sessionId: id, turns }));
  }

  const turn = (endedAt: string, input: number, cached: number, output: number) => ({
    endedAt,
    inputTokens: input,
    cachedReadTokens: cached,
    cacheCreationTokens: 0,
    outputTokens: output,
    totalTokens: input + output,
  });

  test("splits cache reads out of input and buckets turns by local end date", async () => {
    const day1 = new Date(2026, 9, 3, 23, 0).toISOString();
    const day2 = new Date(2026, 9, 4, 1, 0).toISOString();
    writeSession("/tmp/grok-project-a", "s1", [turn(day1, 1000, 800, 50), turn(day2, 500, 100, 20)]);

    const sessions = await parseGrokSessions(undefined, join(home, "sessions"));
    const byDate = Object.fromEntries(sessions.map((s) => [s.date, s]));

    expect(sessions).toHaveLength(2);
    expect(byDate["2026-10-03"]).toMatchObject({
      service: "grok",
      cwd: "/tmp/grok-project-a",
      inputTokens: 200,
      cacheReadTokens: 800,
      outputTokens: 50,
      totalTokens: 1050,
    });
    expect(byDate["2026-10-04"]).toMatchObject({ inputTokens: 400, cacheReadTokens: 100, totalTokens: 520 });
  });

  test("filters by since date and tolerates junk files", async () => {
    writeSession("/tmp/grok-project-b", "old", [turn(new Date(2026, 0, 1, 12).toISOString(), 10, 0, 1)]);
    writeSession("/tmp/grok-project-b", "new", [turn(new Date(2026, 9, 4, 12).toISOString(), 10, 0, 1)]);
    const junkDir = join(home, "sessions", "junk", "bad");
    mkdirSync(junkDir, { recursive: true });
    writeFileSync(join(junkDir, "usage.json"), "{not json");

    const sessions = await parseGrokSessions("2026-10-01", join(home, "sessions"));
    expect(sessions.map((s) => s.date)).toEqual(["2026-10-04"]);
  });

  test("returns nothing when the sessions directory does not exist", async () => {
    expect(await parseGrokSessions(undefined, join(home, "missing"))).toEqual([]);
  });
});
