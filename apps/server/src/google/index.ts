/**
 * Google OAuth, Gmail, and Calendar connector.
 */
export {
  GoogleApiError,
  GoogleAuthError,
} from "./types.js";
export type {
  CalendarConflict,
  CalendarDeleteResult,
  CalendarEventItem,
  CalendarMutationResult,
  FetchLike,
  GmailAttachment,
  GmailDraftResult,
  GmailMessageDetail,
  GmailSendResult,
  GmailThreadDetail,
  GmailThreadSummary,
  GoogleAuthorizationResult,
  GoogleCallbackResult,
  GoogleErrorInit,
  GoogleOAuthConfig,
  GoogleTokenStore,
  OAuthStateRecord,
  ProposedTimeSlot,
  StoredGoogleTokens,
} from "./types.js";
export { GOOGLE_SCOPES, GoogleOAuthService } from "./oauth.js";
export type { GoogleScope } from "./oauth.js";
export { GmailClient } from "./gmail.js";
export { CalendarClient } from "./calendar.js";
