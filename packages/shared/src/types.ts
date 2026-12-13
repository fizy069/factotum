/** Domain types shared by the API server and the Expo app. */

export type TaskState = "planning" | "waiting_for_you" | "running" | "done" | "blocked";

export interface Task {
  id: string;
  userId: string;
  title: string;
  state: TaskState;
  blockedReason: string | null;
  piSessionPath: string | null;
  createdAt: string;
  updatedAt: string;
}

export type MessageRole = "user" | "assistant" | "system" | "reminder";

export interface ChatMessage {
  id: string;
  taskId: string;
  userId: string;
  role: MessageRole;
  content: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export type ApprovalAction =
  | "gmail_send_email"
  | "calendar_create_event"
  | "calendar_update_event"
  | "calendar_delete_event"
  | "browser_submit_confirmation"
  | "delete_resource";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "executed" | "failed";

export interface SendEmailApprovalPayload {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  threadId?: string;
  draftId?: string;
}

export interface CalendarCreateApprovalPayload {
  calendarId: string;
  summary: string;
  description?: string;
  location?: string;
  startIso: string;
  endIso: string;
  attendees?: string[];
  timeZone?: string;
}

export interface CalendarUpdateApprovalPayload {
  calendarId: string;
  eventId: string;
  originalSummary?: string;
  originalStartIso?: string;
  originalEndIso?: string;
  summary?: string;
  description?: string;
  location?: string;
  startIso?: string;
  endIso?: string;
  attendees?: string[];
  timeZone?: string;
}

export interface CalendarDeleteApprovalPayload {
  calendarId: string;
  eventId: string;
  summary?: string;
  startIso?: string;
}

export interface BrowserConfirmApprovalPayload {
  url: string;
  siteName: string;
  summary: string;
  details: Record<string, string>;
  isPaymentStep: boolean;
}

export interface DeleteResourceApprovalPayload {
  resourceType: string;
  resourceId: string;
  description: string;
}

export type ApprovalPayload =
  | SendEmailApprovalPayload
  | CalendarCreateApprovalPayload
  | CalendarUpdateApprovalPayload
  | CalendarDeleteApprovalPayload
  | BrowserConfirmApprovalPayload
  | DeleteResourceApprovalPayload;

export interface ApprovalRecord {
  id: string;
  taskId: string;
  userId: string;
  action: ApprovalAction;
  title: string;
  summary: string;
  payload: ApprovalPayload;
  payloadHash: string;
  status: ApprovalStatus;
  decisionNote: string | null;
  auditLogId: string | null;
  createdAt: string;
  decidedAt: string | null;
  executedAt: string | null;
}

export type AuditStatus = "ok" | "retried_ok" | "error" | "blocked";

export interface AuditLogEntry {
  id: string;
  taskId: string;
  userId: string;
  toolName: string;
  argsRedacted: Record<string, unknown>;
  resultSummary: string;
  resultData: unknown;
  mutated: boolean;
  approvalId: string | null;
  status: AuditStatus;
  attempts: number;
  durationMs: number;
  errorMessage: string | null;
  createdAt: string;
}

export type BrowserTakeoverReason =
  | "captcha"
  | "two_factor"
  | "login_required"
  | "payment_or_confirmation"
  | "site_blocked"
  | "manual";

export interface BrowserTakeoverSession {
  id: string;
  taskId: string;
  userId: string;
  active: boolean;
  reason: BrowserTakeoverReason;
  instruction: string;
  currentUrl: string;
  pageTitle: string;
  viewportWidth: number;
  viewportHeight: number;
  updatedAt: string;
}

export type BrowserInputEvent =
  | { type: "click"; x: number; y: number }
  | { type: "type"; text: string }
  | { type: "key"; key: string }
  | { type: "scroll"; deltaX: number; deltaY: number }
  | { type: "navigate"; url: string }
  | { type: "back" }
  | { type: "reload" };

export type ReminderStatus = "scheduled" | "sent" | "cancelled" | "failed";

export interface ReminderRecord {
  id: string;
  taskId: string;
  userId: string;
  message: string;
  fireAt: string;
  status: ReminderStatus;
  sentAt: string | null;
  createdAt: string;
}

export interface UserPublic {
  id: string;
  email: string;
  name: string;
  googleConnected: boolean;
  googleEmail: string | null;
  createdAt: string;
}

export interface AuthResponse {
  token: string;
  user: UserPublic;
}

export interface StoredCredentialMeta {
  id: string;
  domain: string;
  label: string;
  usernameHint: string;
  createdAt: string;
}

export interface PreferencesDocument {
  content: string;
  updatedAt: string;
}

export interface TaskDetailResponse {
  task: Task;
  messages: ChatMessage[];
  approvals: ApprovalRecord[];
  auditLog: AuditLogEntry[];
  takeover: BrowserTakeoverSession | null;
  reminders: ReminderRecord[];
}

/** Human-readable labels for each {@link TaskState}. */
export const TaskStateMeta = {
  planning: "Planning",
  waiting_for_you: "Waiting for you",
  running: "Running",
  done: "Done",
  blocked: "Blocked",
} as const satisfies Record<TaskState, string>;
