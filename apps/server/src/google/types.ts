/**
 * Google connector types and errors.
 * Token strings must never be placed on these errors or their messages.
 */

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface StoredGoogleTokens {
  userId: string;
  googleEmail: string;
  accessToken: string;
  refreshToken: string;
  scope: string;
  /** Access-token expiry as milliseconds since the Unix epoch. */
  expiryDate: number;
}

export interface OAuthStateRecord {
  state: string;
  userId: string;
  codeVerifier: string;
  redirectTarget: string;
  /** ISO-8601 timestamp. Authorization state expires 10 minutes after it is issued. */
  expiresAt: string;
}

/**
 * Persistence port for OAuth state and refreshable Google credentials.
 * Implementations (SQLite or an in-memory fake) stay outside this module.
 */
export interface GoogleTokenStore {
  saveOAuthState(record: OAuthStateRecord): void;
  consumeOAuthState(state: string): OAuthStateRecord | null;
  saveGoogleTokens(tokens: StoredGoogleTokens): void;
  getGoogleTokens(userId: string): StoredGoogleTokens | null;
  deleteGoogleTokens(userId: string): void;
}

export interface GoogleErrorInit {
  status: number;
  code: string;
  requiresReconnect?: boolean;
  noRetry?: boolean;
}

/**
 * Credential and consent failures.
 * HTTP 400 sets `noRetry`. HTTP 401 and 403 set `noRetry` and `requiresReconnect`.
 * A revoked refresh token (`invalid_grant`, often HTTP 400) also sets both flags.
 */
export class GoogleAuthError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requiresReconnect?: boolean;
  readonly noRetry?: boolean;

  constructor(message: string, init: GoogleErrorInit) {
    super(message);
    this.name = "GoogleAuthError";
    this.status = init.status;
    this.code = init.code;
    if (init.requiresReconnect) this.requiresReconnect = true;
    if (init.noRetry) this.noRetry = true;
  }
}

/**
 * Gmail and Calendar API failures.
 * HTTP 400 sets `noRetry`. HTTP 401 and 403 set `noRetry` and `requiresReconnect`.
 */
export class GoogleApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requiresReconnect?: boolean;
  readonly noRetry?: boolean;

  constructor(message: string, init: GoogleErrorInit) {
    super(message);
    this.name = "GoogleApiError";
    this.status = init.status;
    this.code = init.code;
    if (init.requiresReconnect) this.requiresReconnect = true;
    if (init.noRetry) this.noRetry = true;
  }
}

export type FetchLike = typeof fetch;

export interface GoogleAuthorizationResult {
  url: string;
  state: string;
}

export interface GoogleCallbackResult {
  userId: string;
  googleEmail: string;
  redirectTarget: string;
}

export interface GmailAttachment {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  attachmentId?: string;
}

export interface GmailThreadSummary {
  id: string;
  historyId: string;
  snippet: string;
  subject: string;
  from: string;
  to: string;
  date: string;
  messageCount: number;
  labelIds: string[];
}

export interface GmailMessageDetail {
  id: string;
  threadId: string;
  historyId: string;
  labelIds: string[];
  snippet: string;
  subject: string;
  from: string;
  to: string;
  cc: string;
  date: string;
  /** RFC 5322 Message-ID header, kept distinct from the Gmail message id. */
  internetMessageId: string;
  bodyText: string;
  attachments: GmailAttachment[];
}

export interface GmailThreadDetail {
  id: string;
  historyId: string;
  snippet: string;
  messages: GmailMessageDetail[];
}

export interface GmailDraftResult {
  draftId: string;
  messageId: string;
  threadId: string;
}

export interface GmailSendResult {
  messageId: string;
  threadId: string;
  labelIds: string[];
}

export interface CalendarEventItem {
  id: string;
  calendarId: string;
  summary: string;
  description?: string;
  location?: string;
  /** RFC3339 timestamp, or `YYYY-MM-DD` for an all-day event. */
  startIso: string;
  /** RFC3339 timestamp, or the exclusive `YYYY-MM-DD` end for an all-day event. */
  endIso: string;
  allDay: boolean;
  status: string;
  /** `"transparent"` means free. Missing or `"opaque"` means busy. */
  transparency?: string;
  htmlLink?: string;
  attendees?: string[];
  timeZone?: string;
}

export interface CalendarConflict {
  eventA: CalendarEventItem;
  eventB: CalendarEventItem;
  overlapStartIso: string;
  overlapEndIso: string;
  overlapMinutes: number;
}

export interface ProposedTimeSlot {
  startIso: string;
  endIso: string;
  durationMinutes: number;
}

export interface CalendarMutationResult {
  eventId: string;
  calendarId: string;
  summary: string;
  htmlLink?: string;
  startIso: string;
  endIso: string;
  allDay: boolean;
  status: string;
}

export interface CalendarDeleteResult {
  deleted: true;
  eventId: string;
  calendarId: string;
}

export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function jsonString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Strip credential material from text that might be surfaced to logs or the model.
 * Secrets are removed by literal match so a token can never be interpolated into an error.
 */
export function redactSensitive(text: string, secrets: readonly string[] = []): string {
  let redacted = text;
  for (const secret of secrets) {
    if (secret.length < 8) continue;
    redacted = redacted.split(secret).join("[redacted]");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      redacted = redacted.split(encoded).join("[redacted]");
    }
  }
  redacted = redacted
    .replace(/\bya29\.[A-Za-z0-9_\-]+/g, "[redacted]")
    .replace(/\b1\/\/[A-Za-z0-9_\-]+/g, "[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [redacted]");
  return redacted.replace(/[\u0000-\u001F\u007F]/g, " ").slice(0, 300);
}

export function failureFlags(
  status: number,
  code: string,
): Pick<GoogleErrorInit, "requiresReconnect" | "noRetry"> {
  if (
    status === 401 ||
    status === 403 ||
    code === "invalid_grant" ||
    code === "google_not_connected" ||
    code === "google_refresh_token_missing"
  ) {
    return { requiresReconnect: true, noRetry: true };
  }
  if (status === 400 || (status >= 400 && status < 500 && status !== 408 && status !== 429)) {
    return { noRetry: true };
  }
  return {};
}

export function createGoogleApiError(
  status: number,
  code: string,
  message: string,
  secrets: readonly string[] = [],
): GoogleApiError {
  const safe = redactSensitive(message, secrets).trim() || `Google request failed (${status})`;
  return new GoogleApiError(safe, { status, code, ...failureFlags(status, code) });
}

export function expectJsonRecord(value: unknown): Record<string, unknown> {
  if (!isJsonRecord(value)) {
    throw createGoogleApiError(502, "invalid_json", "Google returned an unexpected response");
  }
  return value;
}
