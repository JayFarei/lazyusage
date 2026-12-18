/**
 * Credential discovery for Claude, Codex and Grok APIs.
 * Port of src/providers/credentials.py
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { API_TIMEOUT_MS } from "../constants.js";
import type { ClaudeCredentials, CodexCredentials, GrokCredentials } from "../types.js";
import { acquireFileLock } from "../utils/flock.js";

/**
 * LAZYUSAGE_READONLY_AUTH=1: only read credentials, never refresh or write them.
 * For a secondary daemon fed by credential files synced from the host that owns the
 * logins. Claude and Grok rotate the refresh token on use, so two refreshers sharing
 * one token sign each other out; the read-only host waits for the next synced file.
 */
export function isReadOnlyAuth(): boolean {
  const v = process.env.LAZYUSAGE_READONLY_AUTH;
  return v === "1" || v === "true";
}

/**
 * Circuit breaker for OAuth token refresh.
 * Exponential backoff for transient errors (5m base, 6h max).
 * Terminal blocking for invalid_grant that auto-heals when credentials change on disk.
 */
export class RefreshFailureGate {
  private static readonly BASE_BACKOFF_MS = 5 * 60_000; // 5 minutes
  private static readonly MAX_BACKOFF_MS = 6 * 3600_000; // 6 hours

  private _consecutiveFailures = 0;
  private _blockedUntil = 0;
  private _terminalError = false;
  private _lastRefreshTokenHash = "";

  /** Check if a refresh attempt is currently allowed */
  canAttempt(currentRefreshToken: string): boolean {
    // Auto-heal: if the refresh token changed on disk, reset the gate
    const tokenHash = this._hashToken(currentRefreshToken);
    if (this._lastRefreshTokenHash && tokenHash !== this._lastRefreshTokenHash) {
      this.reset();
    }
    this._lastRefreshTokenHash = tokenHash;

    if (this._terminalError) return false;
    return Date.now() >= this._blockedUntil;
  }

  /** Record a successful refresh, resetting all state */
  recordSuccess(): void {
    this._consecutiveFailures = 0;
    this._blockedUntil = 0;
    this._terminalError = false;
  }

  /** Record a failed refresh. Terminal errors (invalid_grant) block permanently until credential change. */
  recordFailure(errorMessage: string): void {
    if (/invalid_grant/i.test(errorMessage)) {
      this._terminalError = true;
      return;
    }

    this._consecutiveFailures++;
    const backoff = Math.min(
      RefreshFailureGate.BASE_BACKOFF_MS * 2 ** (this._consecutiveFailures - 1),
      RefreshFailureGate.MAX_BACKOFF_MS,
    );
    this._blockedUntil = Date.now() + backoff;
  }

  /** Reset the gate (e.g., when credentials change) */
  reset(): void {
    this._consecutiveFailures = 0;
    this._blockedUntil = 0;
    this._terminalError = false;
  }

  /** Simple hash for token comparison */
  private _hashToken(token: string): string {
    // Use first and last 8 chars as a simple fingerprint
    if (token.length < 16) return token;
    return `${token.slice(0, 8)}...${token.slice(-8)}`;
  }
}

/** Manages Claude credential discovery from Keychain and file */
export class ClaudeCredentialStore {
  static readonly KEYCHAIN_SERVICE = "Claude Code-credentials";
  static readonly CREDENTIALS_FILE = join(homedir(), ".claude", ".credentials.json");
  /**
   * Claude Code's OAuth token endpoint. The old
   * https://console.anthropic.com/api/oauth/token now 301-redirects to
   * https://platform.claude.com/api/oauth/token, which answers 404, so every
   * refresh failed (K11, 18 Dec 2026).
   */
  static readonly TOKEN_URL = "https://platform.claude.com/v1/oauth/token";

  private static readonly CREDENTIAL_TTL_MS = 60_000; // Re-read from Keychain/file at most once per minute

  private _credentials: ClaudeCredentials | null = null;
  private _lastReadAt = 0;
  private _refreshInProgress = false;
  private _refreshGate = new RefreshFailureGate();

  getCredentials(): ClaudeCredentials | null {
    const now = Date.now();
    // Return cached credentials if they're fresh AND not expired
    if (
      this._credentials !== null &&
      now - this._lastReadAt < ClaudeCredentialStore.CREDENTIAL_TTL_MS &&
      this._credentials.expiresAt > now
    ) {
      return this._credentials;
    }

    return this._readCredentials();
  }

  /** Read credentials from all sources (env, Keychain, file) */
  private _readCredentials(): ClaudeCredentials | null {
    // Env override (for testing and headless envs)
    const envFile = process.env.CLAUDE_CREDENTIALS_FILE;
    if (envFile) {
      const fileCreds = this._getFromFilePath(envFile);
      if (fileCreds !== null) {
        this._credentials = fileCreds;
        this._lastReadAt = Date.now();
        return fileCreds;
      }
    }

    // Try Keychain first (macOS)
    const keychainCreds = this._getFromKeychain();
    if (keychainCreds !== null) {
      this._credentials = keychainCreds;
      this._lastReadAt = Date.now();
      return keychainCreds;
    }

    // Fallback to file
    const fileCreds = this._getFromFile();
    if (fileCreds !== null) {
      this._credentials = fileCreds;
      this._lastReadAt = Date.now();
      return fileCreds;
    }

    return null;
  }

  /** True if a sk-ant-ort01- refresh token is present (even when access token expired) */
  canRefresh(): boolean {
    if (isReadOnlyAuth()) return false;
    const creds = this._getStaleCredentials();
    return creds?.refreshToken?.startsWith("sk-ant-ort01-") ?? false;
  }

  /**
   * Calls OAuth refresh endpoint. Updates in-memory creds and persists.
   * Returns true on success.
   * oauthUrl is injectable so tests can point it at a local mock server.
   */
  async tryRefreshToken(oauthUrl = ClaudeCredentialStore.TOKEN_URL): Promise<boolean> {
    if (this._refreshInProgress || isReadOnlyAuth()) return false;
    const creds = this._getStaleCredentials();
    if (!creds?.refreshToken?.startsWith("sk-ant-ort01-")) return false;

    if (!this._refreshGate.canAttempt(creds.refreshToken)) return false;

    this._refreshInProgress = true;
    try {
      const resp = await globalThis.fetch(oauthUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: creds.refreshToken,
          // The Claude CLI's public OAuth client_id (not a secret; shipped in
          // the official CLI). Required for the refresh_token grant.
          client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
        }),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      if (!resp.ok) {
        const errorText = await resp.text().catch(() => `HTTP ${resp.status}`);
        this._refreshGate.recordFailure(errorText);
        return false;
      }
      const data = (await resp.json()) as Record<string, unknown>;
      this._credentials = {
        ...creds,
        accessToken: data.access_token as string,
        refreshToken: data.refresh_token as string,
        expiresAt: Date.now() + (data.expires_in as number) * 1000,
      };
      this._lastReadAt = Date.now();
      this._refreshGate.recordSuccess();
      this._persistCredentials(this._credentials).catch(() => {});
      return true;
    } catch (e) {
      this._refreshGate.recordFailure(e instanceof Error ? e.message : "unknown");
      return false;
    } finally {
      this._refreshInProgress = false;
    }
  }

  /**
   * Reads raw credentials bypassing expiry check.
   * Returns credentials struct even if access token is expired.
   * Re-reads from source when TTL has elapsed, so we pick up tokens
   * refreshed by the Claude CLI itself.
   */
  private _getStaleCredentials(): ClaudeCredentials | null {
    const now = Date.now();
    // Return cached credentials if TTL hasn't expired
    if (this._credentials !== null && now - this._lastReadAt < ClaudeCredentialStore.CREDENTIAL_TTL_MS) {
      return this._credentials;
    }
    // Re-read from sources (Keychain/file may have fresher tokens)
    return this._readCredentials() ?? this._credentials;
  }

  /**
   * Persists updated credentials back to their source.
   * Writes to CLAUDE_CREDENTIALS_FILE env override if set,
   * otherwise attempts Keychain, falling back to CREDENTIALS_FILE.
   */
  private async _persistCredentials(creds: ClaudeCredentials): Promise<void> {
    const envFile = process.env.CLAUDE_CREDENTIALS_FILE;
    // Keep fields lazyusage does not track (refreshTokenExpiresAt, scopes, accountUuid, ...)
    // so the Claude CLI can keep using the file.
    let existing: Record<string, unknown> = {};
    try {
      const raw = JSON.parse(readFileSync(envFile ?? ClaudeCredentialStore.CREDENTIALS_FILE, "utf-8"));
      if (raw && typeof raw.claudeAiOauth === "object" && raw.claudeAiOauth !== null) existing = raw.claudeAiOauth;
    } catch {
      /* no readable existing file */
    }
    const merged: Record<string, unknown> = {
      ...existing,
      accessToken: creds.accessToken,
      refreshToken: creds.refreshToken,
      expiresAt: creds.expiresAt,
      subscriptionType: creds.subscriptionType,
      rateLimitTier: creds.rateLimitTier,
    };
    if (
      typeof existing.refreshTokenExpiresAt === "number" &&
      typeof existing.refreshToken === "string" &&
      existing.refreshToken !== creds.refreshToken
    ) {
      // Rotated refresh token: the old expiry no longer describes it.
      delete merged.refreshTokenExpiresAt;
    }
    const payload = JSON.stringify({ claudeAiOauth: merged });

    // Env override file takes priority
    if (envFile) {
      await Bun.write(envFile, payload);
      chmodSync(envFile, 0o600);
      return;
    }

    // Try Keychain
    try {
      const proc = Bun.spawnSync([
        "/usr/bin/security",
        "add-generic-password",
        "-s",
        ClaudeCredentialStore.KEYCHAIN_SERVICE,
        "-a",
        ClaudeCredentialStore.KEYCHAIN_SERVICE,
        "-w",
        payload,
        "-U",
      ]);
      if (proc.exitCode === 0) return;
    } catch {
      /* fall through to file */
    }

    // Fall back to credentials file
    await Bun.write(ClaudeCredentialStore.CREDENTIALS_FILE, payload);
    chmodSync(ClaudeCredentialStore.CREDENTIALS_FILE, 0o600);
  }

  private static readonly KEYCHAIN_TIMEOUT_MS = 2000;

  private _getFromKeychain(): ClaudeCredentials | null {
    try {
      const proc = Bun.spawnSync([
        "/usr/bin/security",
        "find-generic-password",
        "-s",
        ClaudeCredentialStore.KEYCHAIN_SERVICE,
        "-w",
      ]);

      if (proc.exitCode !== 0) {
        return null;
      }

      const data = JSON.parse(proc.stdout.toString().trim());
      return this._parseCredentials(data);
    } catch {
      return null;
    }
  }

  /**
   * Async Keychain read with timeout.
   * Prevents blocking when macOS shows a Keychain authorization prompt.
   * Kills the security process if it doesn't respond within the timeout.
   */
  async _getFromKeychainAsync(): Promise<ClaudeCredentials | null> {
    try {
      const proc = Bun.spawn(
        ["/usr/bin/security", "find-generic-password", "-s", ClaudeCredentialStore.KEYCHAIN_SERVICE, "-w"],
        { stdout: "pipe", stderr: "ignore" },
      );

      const timeout = Bun.sleep(ClaudeCredentialStore.KEYCHAIN_TIMEOUT_MS).then(() => {
        proc.kill();
        return null as string | null;
      });

      const read = (async () => {
        const code = await proc.exited;
        if (code !== 0) return null;
        return await new Response(proc.stdout).text();
      })();

      const output = await Promise.race([read, timeout]);
      if (!output) return null;

      const data = JSON.parse(output.trim());
      return this._parseCredentials(data);
    } catch {
      return null;
    }
  }

  /**
   * Background Keychain refresh. Call after construction or on TTL expiry.
   * Populates the in-memory cache without blocking the caller.
   */
  refreshKeychainInBackground(): void {
    this._getFromKeychainAsync()
      .then((creds) => {
        if (creds !== null) {
          this._credentials = creds;
          this._lastReadAt = Date.now();
        }
      })
      .catch(() => {});
  }

  private _getFromFile(): ClaudeCredentials | null {
    try {
      if (!existsSync(ClaudeCredentialStore.CREDENTIALS_FILE)) {
        return null;
      }

      const raw = readFileSync(ClaudeCredentialStore.CREDENTIALS_FILE, "utf-8");
      const data = JSON.parse(raw);
      return this._parseCredentials(data);
    } catch {
      return null;
    }
  }

  private _getFromFilePath(filePath: string): ClaudeCredentials | null {
    try {
      if (!existsSync(filePath)) {
        return null;
      }

      const raw = readFileSync(filePath, "utf-8");
      const data = JSON.parse(raw);
      return this._parseCredentials(data);
    } catch {
      return null;
    }
  }

  private _parseCredentials(data: Record<string, unknown>): ClaudeCredentials | null {
    try {
      const oauth = (data.claudeAiOauth ?? {}) as Record<string, unknown>;

      return {
        accessToken: (oauth.accessToken as string) ?? "",
        refreshToken: (oauth.refreshToken as string) ?? "",
        expiresAt: (oauth.expiresAt as number) ?? 0,
        subscriptionType: (oauth.subscriptionType as string) ?? "unknown",
        rateLimitTier: (oauth.rateLimitTier as string) ?? "unknown",
      };
    } catch {
      return null;
    }
  }

  isAvailable(): boolean {
    const creds = this.getCredentials();
    if (creds === null) return false;

    // Check if token is expired (expiresAt is in milliseconds)
    if (creds.expiresAt / 1000 < Date.now() / 1000) return false;

    // Check if token has valid prefix
    if (!creds.accessToken.startsWith("sk-ant-oat01-")) return false;

    return true;
  }
}

/** Manages Codex credential discovery from file, with disk-based refresh */
export class CodexCredentialStore {
  static readonly CREDENTIALS_FILE = join(homedir(), ".codex", "auth.json");

  private static readonly DISK_READ_TTL_MS = 60_000; // Re-read from disk at most once per minute

  private _credentials: CodexCredentials | null = null;
  private _lastDiskReadAt = 0;

  getCredentials(): CodexCredentials | null {
    if (this._credentials !== null) {
      return this._credentials;
    }

    return this._readFromDisk();
  }

  /** True if a refresh token exists (uses TTL-cached disk read) */
  canRefresh(): boolean {
    const now = Date.now();
    if (this._credentials && now - this._lastDiskReadAt < CodexCredentialStore.DISK_READ_TTL_MS) {
      return (this._credentials.refreshToken?.length ?? 0) > 0;
    }
    const creds = this._readFromDisk();
    return (creds?.refreshToken?.length ?? 0) > 0;
  }

  /**
   * Re-reads credentials from disk. The Codex CLI auto-refreshes tokens
   * and writes them back to auth.json, so a disk re-read picks up fresh tokens.
   * Returns true if credentials were successfully refreshed.
   */
  async tryRefreshToken(): Promise<boolean> {
    this._credentials = null; // Clear cache to force disk re-read
    const creds = this._readFromDisk();
    return creds !== null && creds.accessToken.length > 0;
  }

  isAvailable(): boolean {
    const creds = this.getCredentials();
    if (creds === null) return false;
    if (!creds.accessToken || !creds.refreshToken) return false;
    return true;
  }

  private _readFromDisk(): CodexCredentials | null {
    try {
      if (!existsSync(CodexCredentialStore.CREDENTIALS_FILE)) {
        return null;
      }

      const raw = readFileSync(CodexCredentialStore.CREDENTIALS_FILE, "utf-8");
      const data = JSON.parse(raw) as Record<string, unknown>;

      const tokens = (data.tokens ?? {}) as Record<string, unknown>;

      const creds: CodexCredentials = {
        accessToken: (tokens.access_token as string) ?? "",
        refreshToken: (tokens.refresh_token as string) ?? "",
        accountId: (tokens.account_id as string) ?? "",
        lastRefresh: (data.last_refresh as string) ?? "",
      };

      this._credentials = creds;
      this._lastDiskReadAt = Date.now();
      return creds;
    } catch {
      return null;
    }
  }
}

/** Grok Build state directory: `$GROK_HOME`, defaulting to `~/.grok` (same rule as the grok CLI). */
export function grokHome(): string {
  return process.env.GROK_HOME || join(homedir(), ".grok");
}

/** An `https://auth.x.ai::…` session from auth.json, with what the OAuth refresh grant needs. */
interface GrokSession {
  /** auth.json key, e.g. `https://auth.x.ai::<client_id>` */
  id: string;
  creds: GrokCredentials;
  refreshToken: string;
  clientId: string;
  issuer: string;
}

export interface GrokCredentialStoreOptions {
  /** OAuth token endpoint; tests point this at a local mock server. */
  tokenUrl?: string;
  /** Run `grok models` when the session cannot be refreshed over OAuth (default true). */
  cliFallback?: boolean;
  /** How long to wait for grok's `auth.json.lock` before giving up. */
  lockTimeoutMs?: number;
}

/**
 * Manages Grok Build credentials from `$GROK_HOME/auth.json`.
 *
 * The x.ai access token lasts ~6h and grok only renews it while it runs (grok 2.0.6+ no longer
 * renews it on `grok models`). When it has expired we renew it ourselves with the standard OAuth
 * refresh grant against auth.x.ai (public client, no secret) and write the new tokens back to
 * auth.json. The write holds grok's own `auth.json.lock` flock for the whole read-refresh-write
 * cycle, so a rotated refresh token cannot be lost to a concurrent grok write, and goes through a
 * temp file + rename so the file is never torn. Only `https://auth.x.ai::` sessions are used; other
 * sign-ins (e.g. `cursor::session`) are never selected, sent or modified.
 */
export class GrokCredentialStore {
  static readonly TOKEN_URL = "https://auth.x.ai/oauth2/token";
  private static readonly XAI_ISSUER = "https://auth.x.ai";
  private static readonly DISK_READ_TTL_MS = 60_000;
  /** A signed-out grok fails every refresh, so retry at most this often. */
  private static readonly CLI_REFRESH_INTERVAL_MS = 5 * 60_000;
  private static readonly CLI_REFRESH_TIMEOUT_MS = 20_000;
  private static readonly LOCK_TIMEOUT_MS = 5_000;
  /** Used when the token response omits `expires_in`. */
  private static readonly DEFAULT_EXPIRES_IN_S = 3600;
  /** auth.json key prefix of sign-ins issued by https://auth.x.ai, the only issuer the billing API accepts. */
  private static readonly XAI_SESSION_PREFIX = "https://auth.x.ai::";

  private readonly _home: string;
  private readonly _tokenUrl: string;
  private readonly _cliFallback: boolean;
  private readonly _lockTimeoutMs: number;
  private readonly _refreshGate = new RefreshFailureGate();
  private _refreshInFlight: Promise<boolean> | null = null;
  private _lastCliRefreshAt = 0;
  private _session: GrokSession | null = null;
  private _credentials: GrokCredentials | null = null;
  private _subscription: string | null = null;
  private _lastDiskReadAt = 0;

  constructor(home?: string, options: GrokCredentialStoreOptions = {}) {
    this._home = home ?? grokHome();
    this._tokenUrl = options.tokenUrl ?? GrokCredentialStore.TOKEN_URL;
    this._cliFallback = options.cliFallback ?? true;
    this._lockTimeoutMs = options.lockTimeoutMs ?? GrokCredentialStore.LOCK_TIMEOUT_MS;
  }

  get credentialsFile(): string {
    return join(this._home, "auth.json");
  }

  get lockFile(): string {
    return join(this._home, "auth.json.lock");
  }

  getCredentials(): GrokCredentials | null {
    if (this._credentials !== null && Date.now() - this._lastDiskReadAt < GrokCredentialStore.DISK_READ_TTL_MS) {
      return this._credentials;
    }
    return this._readFromDisk();
  }

  /** Display name of the plan (e.g. "X Premium") from grok's settings cache, or null. */
  getSubscription(): string | null {
    this.getCredentials();
    return this._subscription;
  }

  /** True when the x.ai session can be renewed over OAuth (or, failing that, by the grok CLI). */
  canRefresh(): boolean {
    this.getCredentials();
    const session = this._session;
    if (session === null) return false;
    return this._canOAuthRefresh(session) || (this._cliFallback && this._grokBin() !== null);
  }

  /** `oauthUrl` is accepted for the chain's credential-store interface; it overrides the token URL. */
  async tryRefreshToken(oauthUrl?: string): Promise<boolean> {
    if (isReadOnlyAuth()) return false;
    if (this._refreshInFlight) return this._refreshInFlight;
    this._refreshInFlight = this._refresh(oauthUrl ?? this._tokenUrl).finally(() => {
      this._refreshInFlight = null;
    });
    return this._refreshInFlight;
  }

  private async _refresh(tokenUrl: string): Promise<boolean> {
    const session = this._readSession();
    if (session === null) return false;
    if (this._isUsable(session.creds)) return true;
    if (this._canOAuthRefresh(session)) return this._oauthRefresh(tokenUrl);
    return this._cliFallback ? this._cliRefresh() : false;
  }

  /** Refresh grant under grok's lock: re-read, POST, write back, release. */
  private async _oauthRefresh(tokenUrl: string): Promise<boolean> {
    const release = await acquireFileLock(this.lockFile, this._lockTimeoutMs);
    if (release === null) return false;
    try {
      // grok (or another lazyusage process) may have refreshed while we waited for the lock
      const data = this._readAuthFile();
      const session = data === null ? null : this._selectSession(data);
      if (data === null || session === null) return false;
      if (this._isUsable(session.creds)) {
        this._readFromDisk();
        return true;
      }
      if (!this._canOAuthRefresh(session)) return false;
      if (!this._refreshGate.canAttempt(session.refreshToken)) return false;

      let body: Record<string, unknown>;
      try {
        const resp = await globalThis.fetch(tokenUrl, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: session.refreshToken,
            client_id: session.clientId,
          }).toString(),
          signal: AbortSignal.timeout(API_TIMEOUT_MS),
        });
        if (!resp.ok) {
          // Only the OAuth error code feeds the gate (invalid_grant blocks until the token changes)
          const text = await resp.text().catch(() => "");
          this._refreshGate.recordFailure(/invalid_grant/i.test(text) ? "invalid_grant" : `HTTP ${resp.status}`);
          return false;
        }
        body = (await resp.json()) as Record<string, unknown>;
      } catch {
        this._refreshGate.recordFailure("network");
        return false;
      }

      const accessToken = body.access_token;
      if (typeof accessToken !== "string" || accessToken.length === 0) {
        this._refreshGate.recordFailure("malformed token response");
        return false;
      }
      this._refreshGate.recordSuccess();
      const expiresIn =
        typeof body.expires_in === "number" && body.expires_in > 0
          ? body.expires_in
          : GrokCredentialStore.DEFAULT_EXPIRES_IN_S;
      const newRefresh =
        typeof body.refresh_token === "string" && body.refresh_token.length > 0
          ? body.refresh_token
          : session.refreshToken;
      const expiresAt = Date.now() + expiresIn * 1000;

      const entry = data[session.id] as Record<string, unknown>;
      const updated = {
        ...data,
        [session.id]: { ...entry, key: accessToken, expires_at: formatExpiry(expiresAt), refresh_token: newRefresh },
      };
      try {
        writeFileAtomic(this.credentialsFile, serializeLike(updated, this._lastRawAuth));
      } catch {
        // The original file is untouched; still serve the new token from memory
        this._session = { ...session, creds: { accessToken, expiresAt }, refreshToken: newRefresh };
        this._credentials = this._session.creds;
        this._lastDiskReadAt = Date.now();
        return true;
      }
      return this._readFromDisk() !== null && this.isAvailable();
    } finally {
      release();
    }
  }

  /** Last resort when the session has no refresh token/client_id: `grok models` may rewrite auth.json. */
  private async _cliRefresh(): Promise<boolean> {
    if (Date.now() - this._lastCliRefreshAt < GrokCredentialStore.CLI_REFRESH_INTERVAL_MS) return false;
    this._lastCliRefreshAt = Date.now();
    if (!(await this._runGrokRefresh())) return false;
    const refreshed = this._readSession();
    return refreshed !== null && this._isUsable(refreshed.creds);
  }

  private _grokBin(): string | null {
    const installed = join(this._home, "bin", "grok");
    return existsSync(installed) ? installed : Bun.which("grok");
  }

  private async _runGrokRefresh(): Promise<boolean> {
    const bin = this._grokBin();
    if (!bin) return false;
    try {
      const proc = Bun.spawn([bin, "models"], {
        env: { ...process.env, GROK_HOME: this._home },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      const timer = setTimeout(() => proc.kill(), GrokCredentialStore.CLI_REFRESH_TIMEOUT_MS);
      try {
        await proc.exited;
      } finally {
        clearTimeout(timer);
      }
      return true;
    } catch {
      return false;
    }
  }

  isAvailable(): boolean {
    const creds = this.getCredentials();
    return creds !== null && this._isUsable(creds);
  }

  private _isUsable(creds: GrokCredentials): boolean {
    if (!creds.accessToken) return false;
    return creds.expiresAt === 0 || creds.expiresAt > Date.now();
  }

  private _canOAuthRefresh(session: GrokSession): boolean {
    return (
      session.refreshToken.length > 0 &&
      session.clientId.length > 0 &&
      session.issuer.replace(/\/+$/, "") === GrokCredentialStore.XAI_ISSUER
    );
  }

  /** Force a disk read and return the selected session. */
  private _readSession(): GrokSession | null {
    this._credentials = null;
    this._readFromDisk();
    return this._session;
  }

  private _lastRawAuth = "";

  private _readAuthFile(): Record<string, unknown> | null {
    try {
      if (!existsSync(this.credentialsFile)) return null;
      const raw = readFileSync(this.credentialsFile, "utf-8");
      const data = JSON.parse(raw) as unknown;
      if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
      this._lastRawAuth = raw;
      return data as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  /**
   * auth.json maps "<issuer>::<client_id>" to a session. Only x.ai sign-ins work against the billing
   * API (grok 2.0.6+ also stores e.g. "cursor::session"); prefer the one that expires last.
   */
  private _selectSession(data: Record<string, unknown>): GrokSession | null {
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    // Unknown expiry (0) is treated as non-expiring, so it ranks above any timestamp
    const rank = (c: GrokCredentials) => (c.expiresAt === 0 ? Number.POSITIVE_INFINITY : c.expiresAt);
    let best: GrokSession | null = null;
    for (const [id, entry] of Object.entries(data)) {
      if (!id.startsWith(GrokCredentialStore.XAI_SESSION_PREFIX)) continue;
      if (entry === null || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.key !== "string" || record.key.length === 0) continue;
      const parsed = typeof record.expires_at === "string" ? Date.parse(record.expires_at) : Number.NaN;
      const candidate: GrokSession = {
        id,
        creds: { accessToken: record.key, expiresAt: Number.isFinite(parsed) ? parsed : 0 },
        refreshToken: str(record.refresh_token),
        clientId: str(record.oidc_client_id),
        issuer: str(record.oidc_issuer),
      };
      if (best === null || rank(candidate.creds) > rank(best.creds)) best = candidate;
    }
    return best;
  }

  private _readFromDisk(): GrokCredentials | null {
    const data = this._readAuthFile();
    this._session = data === null ? null : this._selectSession(data);
    if (data === null) return null;
    this._credentials = this._session?.creds ?? null;
    this._subscription = this._readSubscription();
    this._lastDiskReadAt = Date.now();
    return this._credentials;
  }

  /** settings_cache.json wraps the server settings as a JSON string in `payload`. */
  private _readSubscription(): string | null {
    try {
      const file = join(this._home, "settings_cache.json");
      if (!existsSync(file)) return null;
      const cache = JSON.parse(readFileSync(file, "utf-8")) as { payload?: unknown };
      const payload = (typeof cache.payload === "string" ? JSON.parse(cache.payload) : cache.payload) as {
        settings?: { subscription_tier_display?: unknown };
      } | null;
      const display = payload?.settings?.subscription_tier_display;
      return typeof display === "string" && display.length > 0 ? display : null;
    } catch {
      return null;
    }
  }
}

/** ISO-8601 UTC with microseconds, matching grok's format (e.g. `2026-12-01T14:38:47.053000Z`). */
function formatExpiry(ms: number): string {
  return new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");
}

/** Keep grok's indentation style: pretty-printed if the original was multi-line. */
function serializeLike(data: unknown, original: string): string {
  return original.trimEnd().includes("\n") ? `${JSON.stringify(data, null, 2)}\n` : JSON.stringify(data);
}

/**
 * Replace `path` atomically: write a temp file in the same directory, fsync, rename over the target.
 * Preserves the existing file mode (0600 for a new file). On any failure the original is untouched.
 */
function writeFileAtomic(path: string, contents: string): void {
  if (contents.length === 0) throw new Error("refusing to write an empty file");
  let mode = 0o600;
  try {
    mode = statSync(path).mode & 0o777;
  } catch {
    /* new file */
  }
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "wx", mode);
    writeSync(fd, contents);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(tmp, mode); // openSync's mode is filtered by the umask
    renameSync(tmp, path);
  } catch (e) {
    if (fd !== null) closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
  try {
    const dirFd = openSync(dirname(path), "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    /* directory fsync is best effort */
  }
}
