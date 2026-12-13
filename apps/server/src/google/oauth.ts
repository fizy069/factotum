/**
 * Google OAuth 2.0 with PKCE, offline refresh, and best-effort revocation.
 * Access tokens, refresh tokens, and authorization codes are never put in errors.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  createGoogleApiError,
  failureFlags,
  GoogleAuthError,
  isJsonRecord,
  jsonString,
  redactSensitive,
  type FetchLike,
  type GoogleAuthorizationResult,
  type GoogleCallbackResult,
  type GoogleOAuthConfig,
  type GoogleTokenStore,
  type StoredGoogleTokens,
} from "./types.js";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const ACCESS_TOKEN_REFRESH_SKEW_MS = 60 * 1000;

export const GOOGLE_SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/calendar.events",
] as const;

export type GoogleScope = (typeof GOOGLE_SCOPES)[number];

interface TokenPayload {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
  scope?: string;
}

export class GoogleOAuthService {
  constructor(
    private readonly config: GoogleOAuthConfig,
    private readonly store: GoogleTokenStore,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  isConfigured(): boolean {
    return (
      this.config.clientId.trim().length > 0 &&
      this.config.clientSecret.trim().length > 0 &&
      this.config.redirectUri.trim().length > 0
    );
  }

  /**
   * Start consent. Stores a one-time PKCE verifier and returns the Google authorization URL.
   * The verifier stays in the store; only the S256 challenge is sent to Google.
   */
  buildAuthorizationUrl(userId: string, redirectTarget = "/"): GoogleAuthorizationResult {
    this.assertConfigured();
    if (!userId.trim()) {
      throw new GoogleAuthError("userId is required", {
        status: 400,
        code: "invalid_user",
        noRetry: true,
      });
    }

    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const state = randomBytes(32).toString("base64url");
    this.store.saveOAuthState({
      state,
      userId,
      codeVerifier,
      redirectTarget,
      expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS).toISOString(),
    });

    const url = new URL(AUTH_URL);
    url.searchParams.set("client_id", this.config.clientId);
    url.searchParams.set("redirect_uri", this.config.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", GOOGLE_SCOPES.join(" "));
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("include_granted_scopes", "true");
    return { url: url.toString(), state };
  }

  async handleCallback(params: { code: string; state: string }): Promise<GoogleCallbackResult> {
    this.assertConfigured();
    if (!params.code || !params.state) {
      throw new GoogleAuthError("OAuth callback is missing code or state", {
        status: 400,
        code: "invalid_oauth_callback",
        noRetry: true,
      });
    }

    const record = this.store.consumeOAuthState(params.state);
    if (!record || record.state !== params.state) {
      throw new GoogleAuthError("OAuth state is invalid", {
        status: 400,
        code: "invalid_oauth_state",
        noRetry: true,
      });
    }
    const expiresAt = Date.parse(record.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new GoogleAuthError("OAuth state has expired", {
        status: 400,
        code: "expired_oauth_state",
        noRetry: true,
      });
    }

    const secrets = [this.config.clientSecret, params.code, record.codeVerifier];
    const token = await this.requestToken(
      new URLSearchParams({
        code: params.code,
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        redirect_uri: this.config.redirectUri,
        grant_type: "authorization_code",
        code_verifier: record.codeVerifier,
      }),
      secrets,
    );
    if (!token.refreshToken) {
      throw new GoogleAuthError("Google did not return a refresh token", {
        status: 401,
        code: "google_refresh_token_missing",
        requiresReconnect: true,
        noRetry: true,
      });
    }

    const googleEmail = await this.fetchGoogleEmail(token.accessToken);
    this.store.saveGoogleTokens({
      userId: record.userId,
      googleEmail,
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      scope: token.scope ?? GOOGLE_SCOPES.join(" "),
      expiryDate: Date.now() + token.expiresIn * 1000,
    });
    return { userId: record.userId, googleEmail, redirectTarget: record.redirectTarget };
  }

  /**
   * Return a usable access token, refreshing it when it is within 60 seconds of expiry.
   * Throws when Google is not connected or the refresh token was revoked.
   */
  async getValidAccessToken(userId: string): Promise<string> {
    const tokens = this.loadTokens(userId);
    const remainingMs = tokens.expiryDate - Date.now();
    if (!tokens.accessToken || !Number.isFinite(remainingMs) || remainingMs <= ACCESS_TOKEN_REFRESH_SKEW_MS) {
      return this.refresh(tokens);
    }
    return tokens.accessToken;
  }

  /**
   * Revoke the refresh token at Google when possible, then always delete the local copy.
   * Network failures during revocation are ignored.
   */
  async disconnect(userId: string): Promise<void> {
    const existing = this.store.getGoogleTokens(userId);
    const token = existing?.refreshToken || existing?.accessToken;
    if (token) {
      try {
        const response = await this.fetchImpl(REVOKE_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token }).toString(),
        });
        await response.body?.cancel();
      } catch {
        // Local credentials are removed even when Google cannot be reached.
      }
    }
    this.store.deleteGoogleTokens(userId);
  }

  /**
   * Authenticated JSON call used by Gmail and Calendar.
   * A single 401 refreshes the access token once and retries the same request.
   */
  async authorizedJson(
    userId: string,
    url: string,
    init?: RequestInit,
    fetchImpl?: FetchLike,
  ): Promise<unknown> {
    const request = fetchImpl ?? this.fetchImpl;
    const firstToken = await this.getValidAccessToken(userId);
    const first = await this.send(url, init, firstToken, request);
    if (first.status !== 401) {
      await throwIfNotOk(first, [firstToken]);
      return readResponseJson(first);
    }
    await discardBody(first);
    const refreshed = await this.refresh(this.loadTokens(userId));
    const second = await this.send(url, init, refreshed, request);
    await throwIfNotOk(second, [refreshed]);
    return readResponseJson(second);
  }

  private assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new GoogleAuthError("Google OAuth is not configured", {
        status: 500,
        code: "google_oauth_not_configured",
        noRetry: true,
      });
    }
  }

  private loadTokens(userId: string): StoredGoogleTokens {
    const tokens = this.store.getGoogleTokens(userId);
    if (!tokens) {
      throw new GoogleAuthError("Google account is not connected", {
        status: 401,
        code: "google_not_connected",
        requiresReconnect: true,
        noRetry: true,
      });
    }
    if (!tokens.refreshToken) {
      throw new GoogleAuthError("Google refresh token is missing", {
        status: 401,
        code: "google_refresh_token_missing",
        requiresReconnect: true,
        noRetry: true,
      });
    }
    return tokens;
  }

  private async refresh(tokens: StoredGoogleTokens): Promise<string> {
    this.assertConfigured();
    const secrets = [this.config.clientSecret, tokens.refreshToken, tokens.accessToken];
    let payload: TokenPayload;
    try {
      payload = await this.requestToken(
        new URLSearchParams({
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
          refresh_token: tokens.refreshToken,
          grant_type: "refresh_token",
        }),
        secrets,
      );
    } catch (error) {
      if (error instanceof GoogleAuthError && error.code === "invalid_grant") {
        throw new GoogleAuthError("Google refresh token was revoked", {
          status: error.status,
          code: "invalid_grant",
          requiresReconnect: true,
          noRetry: true,
        });
      }
      throw error;
    }

    const updated: StoredGoogleTokens = {
      userId: tokens.userId,
      googleEmail: tokens.googleEmail,
      accessToken: payload.accessToken,
      refreshToken: payload.refreshToken ?? tokens.refreshToken,
      scope: payload.scope ?? tokens.scope,
      expiryDate: Date.now() + payload.expiresIn * 1000,
    };
    this.store.saveGoogleTokens(updated);
    return updated.accessToken;
  }

  private async requestToken(body: URLSearchParams, secrets: readonly string[]): Promise<TokenPayload> {
    let response: Response;
    try {
      response = await this.fetchImpl(TOKEN_URL, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Google token request failed";
      throw new GoogleAuthError(redactSensitive(detail, secrets), {
        status: 503,
        code: "network_error",
      });
    }

    if (!response.ok) {
      throw await authErrorFromResponse(response, secrets);
    }
    try {
      return parseTokenPayload(await readResponseJson(response), secrets);
    } catch (error) {
      if (error instanceof GoogleAuthError) throw error;
      throw new GoogleAuthError("Google token response was not valid JSON", {
        status: 502,
        code: "invalid_token_response",
        noRetry: true,
      });
    }
  }

  private async fetchGoogleEmail(accessToken: string): Promise<string> {
    const secrets = [accessToken];
    let response: Response;
    try {
      response = await this.fetchImpl(USERINFO_URL, {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Google userinfo request failed";
      throw new GoogleAuthError(redactSensitive(detail, secrets), {
        status: 503,
        code: "network_error",
      });
    }
    if (!response.ok) {
      throw await authErrorFromResponse(response, secrets);
    }
    let parsed: unknown;
    try {
      parsed = await readResponseJson(response);
    } catch (error) {
      if (error instanceof GoogleAuthError) throw error;
      throw new GoogleAuthError("Google userinfo response was not valid JSON", {
        status: 502,
        code: "invalid_userinfo_response",
        noRetry: true,
      });
    }
    const email = isJsonRecord(parsed) ? jsonString(parsed.email).trim() : "";
    if (!email.includes("@")) {
      throw new GoogleAuthError("Google account email was not available", {
        status: 502,
        code: "google_email_missing",
        requiresReconnect: true,
        noRetry: true,
      });
    }
    return email;
  }

  private async send(
    url: string,
    init: RequestInit | undefined,
    accessToken: string,
    fetchImpl: FetchLike,
  ): Promise<Response> {
    const headers = new Headers(init?.headers);
    headers.set("Accept", "application/json");
    headers.set("Authorization", `Bearer ${accessToken}`);
    try {
      return await fetchImpl(url, { ...init, headers });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Google network request failed";
      throw createGoogleApiError(503, "network_error", detail, [accessToken]);
    }
  }
}

async function throwIfNotOk(response: Response, secrets: readonly string[]): Promise<void> {
  if (response.ok) return;
  throw await apiErrorFromResponse(response, secrets);
}

async function apiErrorFromResponse(response: Response, secrets: readonly string[]): Promise<never> {
  const { code, message } = await readErrorFields(response, secrets);
  throw createGoogleApiError(response.status, code, message, secrets);
}

async function authErrorFromResponse(response: Response, secrets: readonly string[]): Promise<GoogleAuthError> {
  const { code, message } = await readErrorFields(response, secrets);
  const safe = redactSensitive(message, secrets).trim() || `Google rejected the request (${response.status})`;
  return new GoogleAuthError(safe, {
    status: response.status,
    code,
    ...failureFlags(response.status, code),
  });
}

async function readErrorFields(
  response: Response,
  secrets: readonly string[],
): Promise<{ code: string; message: string }> {
  const fallback = { code: `http_${response.status}`, message: `Google request failed (${response.status})` };
  let text = "";
  try {
    text = await response.text();
  } catch {
    return fallback;
  }
  try {
    const parsed: unknown = text.trim() ? JSON.parse(text) : null;
    const record = isJsonRecord(parsed) ? parsed : null;
    if (!record) return fallback;
    if (typeof record.error === "string") {
      return {
        code: record.error,
        message: redactSensitive(jsonString(record.error_description) || record.error, secrets),
      };
    }
    if (isJsonRecord(record.error)) {
      const err = record.error;
      const reasons = Array.isArray(err.errors) ? err.errors.filter(isJsonRecord) : [];
      const reason = reasons.map((item) => jsonString(item.reason)).find((item) => item.length > 0);
      const detail = reasons.map((item) => jsonString(item.message)).find((item) => item.length > 0);
      return {
        code: reason || jsonString(err.status) || fallback.code,
        message: redactSensitive(detail || jsonString(err.message) || fallback.message, secrets),
      };
    }
  } catch {
    return fallback;
  }
  return fallback;
}

async function readResponseJson(response: Response): Promise<unknown> {
  if (response.status === 204) {
    await discardBody(response);
    return null;
  }
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw createGoogleApiError(502, "invalid_json", "Google returned a non-JSON response");
  }
}

function parseTokenPayload(value: unknown, secrets: readonly string[]): TokenPayload {
  const record = isJsonRecord(value) ? value : null;
  if (record && typeof record.error === "string") {
    const code = record.error;
    const message = redactSensitive(jsonString(record.error_description) || "Google token request failed", secrets);
    throw new GoogleAuthError(message, { status: 400, code, ...failureFlags(400, code) });
  }
  const accessToken = record ? jsonString(record.access_token) : "";
  if (!accessToken) {
    throw new GoogleAuthError("Google token response did not include an access token", {
      status: 502,
      code: "invalid_token_response",
      noRetry: true,
    });
  }
  const refreshToken = record ? jsonString(record.refresh_token) : "";
  const scope = record ? jsonString(record.scope) : "";
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    expiresIn: expiresInSeconds(record?.expires_in),
    ...(scope ? { scope } : {}),
  };
}

function expiresInSeconds(value: unknown): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return 3600;
  return parsed;
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The response is already unusable.
  }
}
