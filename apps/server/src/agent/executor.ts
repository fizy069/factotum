/** Executes an approval only after the hard gate accepts it. */
import type {
  ApprovalPayload,
  ApprovalRecord,
  AuditLogEntry,
  AuditStatus,
  BrowserConfirmApprovalPayload,
  CalendarCreateApprovalPayload,
  CalendarDeleteApprovalPayload,
  CalendarUpdateApprovalPayload,
  DeleteResourceApprovalPayload,
  SendEmailApprovalPayload,
} from "@personal-assistant/shared";
import { runToolWithRetryOnce } from "../audit/logger.js";
import type { AuditLogger } from "../audit/logger.js";
import type { ApprovalService } from "../approvals/service.js";
import type { AppStore } from "../db/store.js";
import type { CalendarClient } from "../google/calendar.js";
import type { GmailClient } from "../google/gmail.js";
import { GoogleApiError, GoogleAuthError } from "../google/types.js";

export const PAYMENT_REFUSAL_MESSAGE =
  "Payment steps must be completed directly by the user in the browser takeover view.";

export interface ApprovedActionExecutorDeps {
  approvalService: ApprovalService;
  auditLogger: AuditLogger;
  gmail: GmailClient;
  calendar: CalendarClient;
  store: AppStore;
}

interface RecordedAudit {
  status: AuditStatus;
  attempts: number;
  durationMs: number;
  resultSummary: string;
  resultData?: unknown;
  errorMessage?: string | null;
  mutated: boolean;
}

export class ApprovedActionExecutor {
  constructor(private readonly deps: ApprovedActionExecutorDeps) {}

  async executeApproved(
    approval: ApprovalRecord,
  ): Promise<{ result: unknown; auditEntry: AuditLogEntry }> {
    let result: unknown;
    let auditEntry: AuditLogEntry | undefined;
    let attempts = 1;
    let durationMs = 0;

    try {
      const gated = await this.deps.approvalService.requireApprovedAndExecute({
        userId: approval.userId,
        taskId: approval.taskId,
        approvalId: approval.id,
        action: approval.action,
        payload: approval.payload,
        execute: async () => {
          const run = await runToolWithRetryOnce(() => this.dispatch(approval));
          attempts = run.attempts;
          durationMs = run.durationMs;
          if (!run.ok) {
            const failure = actionFailure(run.error);
            auditEntry = await this.writeAudit(approval, {
              status: failure.status,
              attempts: run.attempts,
              durationMs: run.durationMs,
              resultSummary: `Failed: ${failure.message}`,
              errorMessage: failure.message,
              mutated: false,
            });
            // Link the audit while the row is still approved. The gate marks
            // failure itself if this update does not claim the row.
            this.deps.store.markApprovalExecutionResult(approval.id, "failed", auditEntry.id);
            throw run.error;
          }

          result = run.value;
          auditEntry = await this.writeAudit(approval, {
            status: run.attempts > 1 ? "retried_ok" : "ok",
            attempts: run.attempts,
            durationMs: run.durationMs,
            resultSummary: summarizeExecution(approval, run.value),
            resultData: run.value,
            errorMessage: null,
            mutated: true,
          });
          // The gate's own success mark only updates rows still in `approved`,
          // and it does not accept an audit id. Claim the link here first.
          this.deps.store.markApprovalExecutionResult(approval.id, "executed", auditEntry.id);
          return run.value;
        },
      });
      result = gated.result;
    } catch (error) {
      const linked = auditEntry ? this.deps.store.getApproval(approval.id) : null;
      if (
        auditEntry &&
        linked?.status === "executed" &&
        linked.auditLogId === auditEntry.id
      ) {
        return { result, auditEntry };
      }
      if (!auditEntry) {
        const message = errorMessage(error);
        auditEntry = await this.writeAudit(approval, {
          status: actionFailure(error).status,
          attempts,
          durationMs,
          resultSummary: `Failed: ${message}`,
          errorMessage: message,
          mutated: false,
        });
        this.deps.store.markApprovalExecutionResult(approval.id, "failed", auditEntry.id);
      }
      throw error instanceof Error ? error : new Error(errorMessage(error));
    }

    if (!auditEntry) {
      throw new Error("Approved action finished without an audit entry.");
    }
    return { result, auditEntry };
  }

  private async dispatch(approval: ApprovalRecord): Promise<unknown> {
    const userId = approval.userId;
    switch (approval.action) {
      case "gmail_send_email":
        return this.deps.gmail.sendApprovedEmail(userId, asSendEmail(approval.payload));
      case "calendar_create_event":
        return this.deps.calendar.createApprovedEvent(userId, asCalendarCreate(approval.payload));
      case "calendar_update_event":
        return this.deps.calendar.updateApprovedEvent(userId, asCalendarUpdate(approval.payload));
      case "calendar_delete_event":
        return this.deps.calendar.deleteApprovedEvent(userId, asCalendarDelete(approval.payload));
      case "browser_submit_confirmation":
        return confirmBrowser(asBrowserConfirm(approval.payload));
      case "delete_resource":
        return this.deleteResource(approval.userId, asDeleteResource(approval.payload));
      default: {
        const unexpected: never = approval.action;
        throw noRetry(`Unsupported approval action: ${String(unexpected)}`);
      }
    }
  }

  private deleteResource(userId: string, payload: DeleteResourceApprovalPayload): unknown {
    const resourceType = payload.resourceType.trim().toLowerCase();
    const resourceId = payload.resourceId.trim();
    if (!resourceId) throw noRetry("resourceId is required.");

    if (resourceType === "credential" || resourceType === "saved_credential" || resourceType === "credentials") {
      const deleted = this.deps.store.deleteCredential(userId, resourceId);
      if (!deleted) throw noRetry(`Saved credential ${resourceId} was not found.`);
      return { deleted: true, resourceType: "credential", resourceId };
    }

    if (resourceType === "reminder" || resourceType === "reminders") {
      const reminder = this.deps.store.cancelReminder(userId, resourceId);
      if (!reminder) {
        throw noRetry(`Reminder ${resourceId} is not a scheduled reminder for this user.`);
      }
      return { cancelled: true, resourceType: "reminder", resourceId, reminder };
    }

    throw noRetry(`Unsupported delete resource type: ${payload.resourceType}`);
  }

  private writeAudit(approval: ApprovalRecord, input: RecordedAudit): Promise<AuditLogEntry> {
    return this.deps.auditLogger.log({
      userId: approval.userId,
      taskId: approval.taskId,
      toolName: approval.action,
      args: approval.payload,
      resultSummary: input.resultSummary,
      resultData: input.resultData,
      mutated: input.mutated,
      approvalId: approval.id,
      status: input.status,
      attempts: input.attempts,
      durationMs: input.durationMs,
      errorMessage: input.errorMessage ?? null,
    });
  }
}

function confirmBrowser(payload: BrowserConfirmApprovalPayload): {
  confirmed: true;
  handedOff: true;
  url: string;
  siteName: string;
  summary: string;
  message: string;
} {
  if (payload.isPaymentStep) {
    throw noRetry(PAYMENT_REFUSAL_MESSAGE);
  }
  return {
    confirmed: true,
    handedOff: true,
    url: payload.url,
    siteName: payload.siteName,
    summary: payload.summary,
    message: `Confirmed handoff for ${payload.siteName}. The user completes this step in the browser. Nothing was submitted or paid.`,
  };
}

function summarizeExecution(approval: ApprovalRecord, result: unknown): string {
  switch (approval.action) {
    case "gmail_send_email": {
      const payload = asSendEmail(approval.payload);
      const messageId = readStringField(result, "messageId");
      return messageId
        ? `Sent email to ${payload.to.join(", ")} (${messageId}).`
        : `Sent email to ${payload.to.join(", ")}.`;
    }
    case "calendar_create_event": {
      const payload = asCalendarCreate(approval.payload);
      return `Created calendar event "${payload.summary}".`;
    }
    case "calendar_update_event": {
      const payload = asCalendarUpdate(approval.payload);
      return `Updated calendar event ${payload.summary || payload.originalSummary || payload.eventId}.`;
    }
    case "calendar_delete_event": {
      const payload = asCalendarDelete(approval.payload);
      return `Deleted calendar event ${payload.summary || payload.eventId}.`;
    }
    case "browser_submit_confirmation": {
      const payload = asBrowserConfirm(approval.payload);
      return `Confirmed browser handoff for ${payload.siteName}.`;
    }
    case "delete_resource": {
      const payload = asDeleteResource(approval.payload);
      return `Deleted ${payload.resourceType} ${payload.resourceId}.`;
    }
    default: {
      const unexpected: never = approval.action;
      return `Executed ${String(unexpected)}.`;
    }
  }
}

function actionFailure(error: unknown): { status: AuditStatus; message: string } {
  const message = errorMessage(error);
  if (message === PAYMENT_REFUSAL_MESSAGE || requiresReconnect(error)) {
    return { status: "blocked", message };
  }
  return { status: "error", message };
}

function asSendEmail(payload: ApprovalPayload): SendEmailApprovalPayload {
  if (!isRecord(payload) || !Array.isArray(payload.to) || typeof payload.subject !== "string" || typeof payload.body !== "string") {
    throw noRetry("Approved email payload is incomplete.");
  }
  return payload as unknown as SendEmailApprovalPayload;
}

function asCalendarCreate(payload: ApprovalPayload): CalendarCreateApprovalPayload {
  if (!isRecord(payload) || typeof payload.calendarId !== "string" || typeof payload.summary !== "string") {
    throw noRetry("Approved calendar create payload is incomplete.");
  }
  return payload as unknown as CalendarCreateApprovalPayload;
}

function asCalendarUpdate(payload: ApprovalPayload): CalendarUpdateApprovalPayload {
  if (!isRecord(payload) || typeof payload.calendarId !== "string" || typeof payload.eventId !== "string") {
    throw noRetry("Approved calendar update payload is incomplete.");
  }
  return payload as unknown as CalendarUpdateApprovalPayload;
}

function asCalendarDelete(payload: ApprovalPayload): CalendarDeleteApprovalPayload {
  if (!isRecord(payload) || typeof payload.calendarId !== "string" || typeof payload.eventId !== "string") {
    throw noRetry("Approved calendar delete payload is incomplete.");
  }
  return payload as unknown as CalendarDeleteApprovalPayload;
}

function asBrowserConfirm(payload: ApprovalPayload): BrowserConfirmApprovalPayload {
  if (
    !isRecord(payload) ||
    typeof payload.url !== "string" ||
    typeof payload.siteName !== "string" ||
    typeof payload.isPaymentStep !== "boolean"
  ) {
    throw noRetry("Approved browser confirmation payload is incomplete.");
  }
  return payload as unknown as BrowserConfirmApprovalPayload;
}

function asDeleteResource(payload: ApprovalPayload): DeleteResourceApprovalPayload {
  if (
    !isRecord(payload) ||
    typeof payload.resourceType !== "string" ||
    typeof payload.resourceId !== "string" ||
    typeof payload.description !== "string"
  ) {
    throw noRetry("Approved delete payload is incomplete.");
  }
  return payload as DeleteResourceApprovalPayload;
}

function readStringField(value: unknown, key: string): string {
  if (!isRecord(value)) return "";
  const field = value[key];
  return typeof field === "string" ? field : "";
}

function noRetry(message: string): Error {
  const error = new Error(message);
  Object.defineProperty(error, "noRetry", { value: true, enumerable: true });
  return error;
}

function requiresReconnect(error: unknown): boolean {
  return (
    (error instanceof GoogleAuthError || error instanceof GoogleApiError) && error.requiresReconnect === true
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return "Approved action failed.";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
