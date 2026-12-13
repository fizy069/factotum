/** Audited personal-assistant tools. Pi sees only this set. */
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type {
  ApprovalAction,
  ApprovalPayload,
  AuditStatus,
  CalendarCreateApprovalPayload,
  CalendarDeleteApprovalPayload,
  CalendarUpdateApprovalPayload,
  SendEmailApprovalPayload,
} from "@personal-assistant/shared";
import { Type } from "typebox";
import { runToolWithRetryOnce } from "../audit/logger.js";
import type { AuditLogger } from "../audit/logger.js";
import { ApprovalRequiredError, type ApprovalService } from "../approvals/service.js";
import type { BrowserPageSnapshot, BlockDetectionResult } from "../browser/types.js";
import { BookingStopError } from "../browser/types.js";
import type { BrowserManager } from "../browser/manager.js";
import type { AppStore } from "../db/store.js";
import type { CalendarClient } from "../google/calendar.js";
import type { GmailClient } from "../google/gmail.js";
import { GoogleApiError, GoogleAuthError } from "../google/types.js";
import type { PreferencesStore } from "../memory/preferences.js";
import type { ReminderScheduler } from "../reminders/scheduler.js";

export interface TaskToolContext {
  userId: string;
  taskId: string;
  store: AppStore;
  approvalService: ApprovalService;
  auditLogger: AuditLogger;
  preferencesStore: PreferencesStore;
  gmail: GmailClient;
  calendar: CalendarClient;
  browser: BrowserManager;
  reminders: ReminderScheduler;
  markBlocked(reason: string): Promise<void>;
  markWaitingForUser(reason: string): Promise<void>;
}

interface ToolSuccess<T> {
  value: T;
  summary: string;
  data?: unknown;
  mutated?: boolean;
  approvalId?: string | null;
  status?: "ok" | "blocked";
  attempts?: number;
  durationMs?: number;
}

const takeoverReasonSchema = Type.Union([
  Type.Literal("captcha"),
  Type.Literal("two_factor"),
  Type.Literal("login_required"),
  Type.Literal("payment_or_confirmation"),
  Type.Literal("site_blocked"),
  Type.Literal("manual"),
]);

export function createTaskTools(ctx: TaskToolContext): ToolDefinition[] {
  return [
    defineTool({
      name: "gmail_search_threads",
      label: "Search Gmail",
      description: "Search the user's Gmail threads. Returns subject, from, to, date, and snippet for each match.",
      promptSnippet: "Search Gmail threads",
      executionMode: "sequential",
      parameters: Type.Object({
        query: Type.String({ description: "Gmail search query, such as 'is:unread newer_than:7d'" }),
        maxResults: Type.Optional(Type.Number({ description: "Maximum threads to return. Default 10." })),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "gmail_search_threads", params, async () => {
          const threads = await ctx.gmail.searchThreads(ctx.userId, params.query, params.maxResults ?? 10);
          return {
            value: threads,
            summary: `Found ${threads.length} Gmail thread${threads.length === 1 ? "" : "s"}.`,
            data: threads,
          };
        }),
    }),
    defineTool({
      name: "gmail_get_thread",
      label: "Read Gmail thread",
      description: "Read one Gmail thread, including message bodies, so you can summarize open decisions.",
      promptSnippet: "Read a Gmail thread",
      executionMode: "sequential",
      parameters: Type.Object({
        threadId: Type.String({ description: "Gmail thread id" }),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "gmail_get_thread", params, async () => {
          const thread = await ctx.gmail.getThread(ctx.userId, params.threadId);
          const data = {
            id: thread.id,
            snippet: thread.snippet,
            messages: thread.messages.map((message) => ({
              id: message.id,
              subject: message.subject,
              from: message.from,
              to: message.to,
              cc: message.cc,
              date: message.date,
              snippet: message.snippet,
              bodyText: clip(message.bodyText, 8000),
              attachments: message.attachments.map((attachment) => ({
                filename: attachment.filename,
                mimeType: attachment.mimeType,
                sizeBytes: attachment.sizeBytes,
              })),
            })),
          };
          return {
            value: data,
            summary: `Read Gmail thread ${thread.id} (${thread.messages.length} messages).`,
            data,
          };
        }),
    }),
    defineTool({
      name: "gmail_create_draft",
      label: "Create Gmail draft",
      description: "Create a Gmail draft. This does not send the message. Call propose_send_email with the exact final body before anything is sent.",
      promptSnippet: "Create a Gmail draft",
      executionMode: "sequential",
      parameters: Type.Object({
        to: Type.Array(Type.String({ description: "Recipient email address" })),
        cc: Type.Optional(Type.Array(Type.String())),
        bcc: Type.Optional(Type.Array(Type.String())),
        subject: Type.String(),
        body: Type.String({ description: "Plain-text draft body" }),
        threadId: Type.Optional(Type.String({ description: "Reply in this Gmail thread" })),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "gmail_create_draft", params, async () => {
          const draft = await ctx.gmail.createDraft(ctx.userId, {
            to: requireEmails("to", params.to),
            ...optionalEmails("cc", params.cc),
            ...optionalEmails("bcc", params.bcc),
            subject: requireText("subject", params.subject),
            body: requireText("body", params.body),
            ...(params.threadId?.trim() ? { threadId: params.threadId.trim() } : {}),
          });
          return {
            value: draft,
            summary: `Created Gmail draft ${draft.draftId}.`,
            data: draft,
            mutated: true,
          };
        }),
    }),
    defineTool({
      name: "propose_send_email",
      label: "Propose sending email",
      description:
        "Create an approval card to send an email. Nothing is sent until the user approves the card. Pass the exact final body.",
      promptSnippet: "Propose an email for approval",
      executionMode: "sequential",
      parameters: Type.Object({
        to: Type.Array(Type.String()),
        cc: Type.Optional(Type.Array(Type.String())),
        bcc: Type.Optional(Type.Array(Type.String())),
        subject: Type.String(),
        body: Type.String({ description: "Exact final email body" }),
        threadId: Type.Optional(Type.String()),
        draftId: Type.Optional(Type.String()),
        title: Type.Optional(Type.String({ description: "Short approval card title" })),
        summary: Type.Optional(Type.String({ description: "What the user is approving" })),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "propose_send_email", params, async () => {
          const to = requireEmails("to", params.to);
          const subject = requireText("subject", params.subject);
          const body = requireText("body", params.body);
          const payload = compactPayload({
            to,
            ...optionalEmails("cc", params.cc),
            ...optionalEmails("bcc", params.bcc),
            subject,
            body,
            threadId: params.threadId?.trim() || undefined,
            draftId: params.draftId?.trim() || undefined,
          });
          const approval = await ctx.approvalService.propose({
            userId: ctx.userId,
            taskId: ctx.taskId,
            action: "gmail_send_email",
            title: params.title?.trim() || `Send email: ${subject}`,
            summary: params.summary?.trim() || `To ${to.join(", ")} — ${subject}`,
            payload,
          });
          return approvalResult(approval, `Proposed sending email to ${to.join(", ")}.`);
        }),
    }),
    defineTool({
      name: "gmail_send_email",
      label: "Send approved email",
      description:
        "Send an email that the user already approved. Hard-gated by approvalId. Prefer letting the app execute the card; call this only with an approved, unused approval id.",
      promptSnippet: "Send an approved email",
      executionMode: "sequential",
      parameters: Type.Object({
        approvalId: Type.String({ description: "Approved gmail_send_email approval id" }),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "gmail_send_email", params, () =>
          runApproved(ctx, params.approvalId, "gmail_send_email", (payload) =>
            ctx.gmail.sendApprovedEmail(ctx.userId, payload as SendEmailApprovalPayload),
          ),
        ),
    }),
    defineTool({
      name: "calendar_list_events",
      label: "List calendar events",
      description: "List events on the user's calendar between timeMin and timeMax.",
      promptSnippet: "List calendar events",
      executionMode: "sequential",
      parameters: Type.Object({
        timeMin: Type.String({ description: "Window start, ISO 8601 or YYYY-MM-DD" }),
        timeMax: Type.String({ description: "Window end, ISO 8601 or YYYY-MM-DD" }),
        calendarId: Type.Optional(Type.String({ description: "Calendar id. Default primary." })),
        timeZone: Type.Optional(Type.String({ description: "IANA time zone for the query" })),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "calendar_list_events", params, async () => {
          const events = await ctx.calendar.listEvents(ctx.userId, {
            timeMin: requireTime("timeMin", params.timeMin),
            timeMax: requireTime("timeMax", params.timeMax),
            calendarId: params.calendarId?.trim() || "primary",
            ...(params.timeZone?.trim() ? { timeZone: params.timeZone.trim() } : {}),
          });
          return {
            value: events,
            summary: `Listed ${events.length} calendar event${events.length === 1 ? "" : "s"}.`,
            data: events,
          };
        }),
    }),
    defineTool({
      name: "calendar_find_conflicts",
      label: "Find calendar conflicts",
      description:
        "List events in a window, detect overlapping busy events, and optionally propose free slots when durationMinutes is set.",
      promptSnippet: "Find calendar conflicts and free slots",
      executionMode: "sequential",
      parameters: Type.Object({
        timeMin: Type.String({ description: "Window start, ISO 8601" }),
        timeMax: Type.String({ description: "Window end, ISO 8601" }),
        calendarId: Type.Optional(Type.String()),
        timeZone: Type.Optional(Type.String()),
        durationMinutes: Type.Optional(
          Type.Number({ description: "When set, also propose free slots at least this long." }),
        ),
        maxSlots: Type.Optional(Type.Number({ description: "Maximum free slots to return. Default 5." })),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "calendar_find_conflicts", params, async () => {
          const timeMin = requireTime("timeMin", params.timeMin);
          const timeMax = requireTime("timeMax", params.timeMax);
          const events = await ctx.calendar.listEvents(ctx.userId, {
            timeMin,
            timeMax,
            calendarId: params.calendarId?.trim() || "primary",
            ...(params.timeZone?.trim() ? { timeZone: params.timeZone.trim() } : {}),
          });
          const conflicts = ctx.calendar.detectConflicts(events);
          const data: Record<string, unknown> = { events, conflicts };
          if (params.durationMinutes !== undefined) {
            if (!Number.isFinite(params.durationMinutes) || params.durationMinutes <= 0) {
              throw noRetry("durationMinutes must be a positive number.");
            }
            data.freeSlots = ctx.calendar.proposeFreeSlots(events, {
              windowStartIso: timeMin,
              windowEndIso: timeMax,
              durationMinutes: params.durationMinutes,
              maxSlots: params.maxSlots ?? 5,
            });
          }
          const slotCount = Array.isArray(data.freeSlots) ? data.freeSlots.length : 0;
          return {
            value: data,
            summary: `Found ${conflicts.length} conflict${conflicts.length === 1 ? "" : "s"}${
              params.durationMinutes !== undefined ? ` and ${slotCount} free slot${slotCount === 1 ? "" : "s"}` : ""
            }.`,
            data,
          };
        }),
    }),
    defineTool({
      name: "propose_calendar_create",
      label: "Propose calendar event",
      description: "Create an approval card for a new calendar event. The event is not created until the user approves.",
      promptSnippet: "Propose a new calendar event",
      executionMode: "sequential",
      parameters: Type.Object({
        summary: Type.String(),
        startIso: Type.String({ description: "Event start, ISO 8601 or YYYY-MM-DD" }),
        endIso: Type.String({ description: "Event end, ISO 8601 or YYYY-MM-DD" }),
        calendarId: Type.Optional(Type.String()),
        description: Type.Optional(Type.String()),
        location: Type.Optional(Type.String()),
        attendees: Type.Optional(Type.Array(Type.String())),
        timeZone: Type.Optional(Type.String()),
        title: Type.Optional(Type.String()),
        summaryText: Type.Optional(Type.String({ description: "Approval card summary. Defaults to the event time." })),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "propose_calendar_create", params, async () => {
          const summary = requireText("summary", params.summary);
          const startIso = requireTime("startIso", params.startIso);
          const endIso = requireTime("endIso", params.endIso);
          const payload = compactPayload({
            calendarId: params.calendarId?.trim() || "primary",
            summary,
            description: optionalText(params.description),
            location: optionalText(params.location),
            startIso,
            endIso,
            attendees: cleanList(params.attendees),
            timeZone: optionalText(params.timeZone),
          });
          const approval = await ctx.approvalService.propose({
            userId: ctx.userId,
            taskId: ctx.taskId,
            action: "calendar_create_event",
            title: params.title?.trim() || `Create event: ${summary}`,
            summary: params.summaryText?.trim() || `${summary} from ${startIso} to ${endIso}`,
            payload,
          });
          return approvalResult(approval, `Proposed creating calendar event "${summary}".`);
        }),
    }),
    defineTool({
      name: "propose_calendar_update",
      label: "Propose calendar update",
      description:
        "Create an approval card to update one calendar event. Include the event id and only the fields that should change. The event is not changed until the user approves.",
      promptSnippet: "Propose a calendar event update",
      executionMode: "sequential",
      parameters: Type.Object({
        eventId: Type.String(),
        calendarId: Type.Optional(Type.String()),
        originalSummary: Type.Optional(Type.String()),
        originalStartIso: Type.Optional(Type.String()),
        originalEndIso: Type.Optional(Type.String()),
        summary: Type.Optional(Type.String()),
        description: Type.Optional(Type.String()),
        location: Type.Optional(Type.String()),
        startIso: Type.Optional(Type.String()),
        endIso: Type.Optional(Type.String()),
        attendees: Type.Optional(Type.Array(Type.String())),
        timeZone: Type.Optional(Type.String()),
        title: Type.Optional(Type.String()),
        summaryText: Type.Optional(Type.String()),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "propose_calendar_update", params, async () => {
          const eventId = requireText("eventId", params.eventId);
          const changes = compactPayload({
            summary: optionalText(params.summary),
            description: params.description,
            location: params.location,
            startIso: params.startIso ? requireTime("startIso", params.startIso) : undefined,
            endIso: params.endIso ? requireTime("endIso", params.endIso) : undefined,
            attendees: cleanList(params.attendees),
            timeZone: optionalText(params.timeZone),
          });
          if (Object.keys(changes).length === 0) {
            throw noRetry("Calendar update needs at least one field to change.");
          }
          const payload = compactPayload({
            calendarId: params.calendarId?.trim() || "primary",
            eventId,
            originalSummary: optionalText(params.originalSummary),
            originalStartIso: optionalText(params.originalStartIso),
            originalEndIso: optionalText(params.originalEndIso),
            ...changes,
          });
          const label = optionalText(params.summary) || optionalText(params.originalSummary) || eventId;
          const approval = await ctx.approvalService.propose({
            userId: ctx.userId,
            taskId: ctx.taskId,
            action: "calendar_update_event",
            title: params.title?.trim() || `Update event: ${label}`,
            summary: params.summaryText?.trim() || `Update ${label}`,
            payload,
          });
          return approvalResult(approval, `Proposed updating calendar event ${label}.`);
        }),
    }),
    defineTool({
      name: "propose_calendar_delete",
      label: "Propose calendar delete",
      description: "Create an approval card to delete one calendar event. The event is not deleted until the user approves.",
      promptSnippet: "Propose deleting a calendar event",
      executionMode: "sequential",
      parameters: Type.Object({
        eventId: Type.String(),
        calendarId: Type.Optional(Type.String()),
        summary: Type.Optional(Type.String({ description: "Event title, shown on the card" })),
        startIso: Type.Optional(Type.String()),
        title: Type.Optional(Type.String()),
        summaryText: Type.Optional(Type.String()),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "propose_calendar_delete", params, async () => {
          const eventId = requireText("eventId", params.eventId);
          const label = optionalText(params.summary) || eventId;
          const payload = compactPayload({
            calendarId: params.calendarId?.trim() || "primary",
            eventId,
            summary: optionalText(params.summary),
            startIso: params.startIso ? requireTime("startIso", params.startIso) : undefined,
          });
          const approval = await ctx.approvalService.propose({
            userId: ctx.userId,
            taskId: ctx.taskId,
            action: "calendar_delete_event",
            title: params.title?.trim() || `Delete event: ${label}`,
            summary: params.summaryText?.trim() || `Delete ${label}`,
            payload,
          });
          return approvalResult(approval, `Proposed deleting calendar event ${label}.`);
        }),
    }),
    defineTool({
      name: "calendar_create_event",
      label: "Create approved event",
      description: "Create a calendar event the user already approved. Hard-gated by approvalId.",
      promptSnippet: "Create an approved calendar event",
      executionMode: "sequential",
      parameters: Type.Object({
        approvalId: Type.String(),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "calendar_create_event", params, () =>
          runApproved(ctx, params.approvalId, "calendar_create_event", (payload) =>
            ctx.calendar.createApprovedEvent(ctx.userId, payload as CalendarCreateApprovalPayload),
          ),
        ),
    }),
    defineTool({
      name: "calendar_update_event",
      label: "Update approved event",
      description: "Update a calendar event the user already approved. Hard-gated by approvalId.",
      promptSnippet: "Update an approved calendar event",
      executionMode: "sequential",
      parameters: Type.Object({
        approvalId: Type.String(),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "calendar_update_event", params, () =>
          runApproved(ctx, params.approvalId, "calendar_update_event", (payload) =>
            ctx.calendar.updateApprovedEvent(ctx.userId, payload as CalendarUpdateApprovalPayload),
          ),
        ),
    }),
    defineTool({
      name: "calendar_delete_event",
      label: "Delete approved event",
      description: "Delete a calendar event the user already approved. Hard-gated by approvalId.",
      promptSnippet: "Delete an approved calendar event",
      executionMode: "sequential",
      parameters: Type.Object({
        approvalId: Type.String(),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "calendar_delete_event", params, () =>
          runApproved(ctx, params.approvalId, "calendar_delete_event", (payload) =>
            ctx.calendar.deleteApprovedEvent(ctx.userId, payload as CalendarDeleteApprovalPayload),
          ),
        ),
    }),
    defineTool({
      name: "browser_search",
      label: "Search the web",
      description: "Search the open web in the user's browser. Returns titles, links, and snippets. Says when the search page was blocked.",
      promptSnippet: "Search the web",
      executionMode: "sequential",
      parameters: Type.Object({
        query: Type.String(),
        maxResults: Type.Optional(Type.Number({ description: "Maximum results. Default 8." })),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "browser_search", params, async () => {
          const response = await ctx.browser.searchWeb(
            ctx.userId,
            ctx.taskId,
            requireText("query", params.query),
            params.maxResults ?? 8,
          );
          if (response.blocked) {
            await ctx.markWaitingForUser(response.blockedReason ?? "Web search was blocked.");
          }
          return {
            value: response,
            summary: response.blocked
              ? `Web search was blocked${response.blockedReason ? `: ${response.blockedReason}` : ""}.`
              : `Web search returned ${response.results.length} result${response.results.length === 1 ? "" : "s"}.`,
            data: response,
            status: response.blocked ? "blocked" : "ok",
          };
        }),
    }),
    defineTool({
      name: "browser_open_url",
      label: "Open URL",
      description: "Open an http(s) URL in the user's browser and return the page snapshot. Pauses when the page is blocked or needs the user.",
      promptSnippet: "Open a URL in the browser",
      executionMode: "sequential",
      parameters: Type.Object({
        url: Type.String({ description: "Absolute http or https URL" }),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "browser_open_url", params, async () => {
          const snapshot = await ctx.browser.openUrl(ctx.userId, ctx.taskId, requireText("url", params.url));
          const status = await syncPagePause(ctx, snapshot.detection, false);
          const data = pageForModel(snapshot);
          return {
            value: data,
            summary: pageSummary(snapshot),
            data,
            status,
          };
        }),
    }),
    defineTool({
      name: "browser_inspect_page",
      label: "Inspect page",
      description: "Read the user's current browser page without navigating.",
      promptSnippet: "Inspect the current browser page",
      executionMode: "sequential",
      parameters: Type.Object({}),
      execute: async () =>
        audited(ctx, "browser_inspect_page", {}, async () => {
          const snapshot = await ctx.browser.inspectCurrentPage(ctx.userId);
          const status = await syncPagePause(ctx, snapshot.detection, false);
          const data = pageForModel(snapshot);
          return { value: data, summary: pageSummary(snapshot), data, status };
        }),
    }),
    defineTool({
      name: "browser_click",
      label: "Click page element",
      description:
        "Click a CSS selector or visible text. Payment and final confirmation controls are not clicked; the browser is handed to the user instead.",
      promptSnippet: "Click an element in the browser",
      executionMode: "sequential",
      parameters: Type.Object({
        selectorOrText: Type.String({ description: "CSS selector or accessible text" }),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "browser_click", params, async () => {
          const clicked = await ctx.browser.clickElement(
            ctx.userId,
            ctx.taskId,
            requireText("selectorOrText", params.selectorOrText),
          );
          const status = await syncPagePause(
            ctx,
            clicked.snapshot.detection,
            clicked.stoppedForPaymentOrConfirmation,
          );
          const data = {
            stoppedForPaymentOrConfirmation: clicked.stoppedForPaymentOrConfirmation,
            page: pageForModel(clicked.snapshot),
          };
          return {
            value: data,
            summary: clicked.stoppedForPaymentOrConfirmation
              ? "Stopped before payment or confirmation and handed the browser to the user."
              : `Clicked and landed on ${clicked.snapshot.url}.`,
            data,
            status,
          };
        }),
    }),
    defineTool({
      name: "browser_fill_field",
      label: "Fill a field",
      description:
        "Fill a non-secret field. Password and card fields are refused. Do not use this for payment details.",
      promptSnippet: "Fill a non-secret browser field",
      executionMode: "sequential",
      parameters: Type.Object({
        selector: Type.String({ description: "CSS selector for the field" }),
        value: Type.String(),
        pressEnter: Type.Optional(Type.Boolean({ description: "Press Enter after filling. Default false." })),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "browser_fill_field", params, async () => {
          try {
            const snapshot = await ctx.browser.fillField(
              ctx.userId,
              ctx.taskId,
              requireText("selector", params.selector),
              params.value,
              params.pressEnter ?? false,
            );
            const status = await syncPagePause(ctx, snapshot.detection, false);
            const data = pageForModel(snapshot);
            return { value: data, summary: `Filled a field on ${snapshot.url}.`, data, status };
          } catch (error) {
            if (error instanceof BookingStopError) {
              await ctx.markWaitingForUser(error.message);
              const data = {
                stoppedForPaymentOrConfirmation: true,
                url: error.url,
                pageTitle: error.pageTitle,
                message: error.message,
              };
              return {
                value: data,
                summary: error.message,
                data,
                status: "blocked" as const,
              };
            }
            throw error;
          }
        }),
    }),
    defineTool({
      name: "browser_fill_credentials",
      label: "Fill saved credentials",
      description:
        "Fill a saved username and password for the current site. Credentials are read from the vault outside the prompt and are never returned. Use this when a site asks for login.",
      promptSnippet: "Fill saved login credentials",
      executionMode: "sequential",
      parameters: Type.Object({
        domain: Type.Optional(Type.String({ description: "Site domain. Defaults to the current page." })),
        usernameSelector: Type.Optional(Type.String()),
        passwordSelector: Type.Optional(Type.String()),
        submitSelector: Type.Optional(Type.String({ description: "Optional submit control. Payment submits are refused." })),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "browser_fill_credentials", params, async () => {
          const filled = await ctx.browser.fillSavedCredentials(ctx.userId, ctx.taskId, {
            ...(params.domain?.trim() ? { domain: params.domain.trim() } : {}),
            ...(params.usernameSelector?.trim() ? { usernameSelector: params.usernameSelector.trim() } : {}),
            ...(params.passwordSelector?.trim() ? { passwordSelector: params.passwordSelector.trim() } : {}),
            ...(params.submitSelector?.trim() ? { submitSelector: params.submitSelector.trim() } : {}),
          });
          let status: "ok" | "blocked" = "ok";
          if (filled.snapshot) status = await syncPagePause(ctx, filled.snapshot.detection, false);
          const data = {
            filled: filled.filled,
            domain: filled.domain,
            ...(filled.label ? { label: filled.label } : {}),
            message: filled.message,
            ...(filled.snapshot ? { page: pageForModel(filled.snapshot) } : {}),
          };
          return { value: data, summary: filled.message, data, status, mutated: filled.filled };
        }),
    }),
    defineTool({
      name: "browser_handoff_to_user",
      label: "Hand browser to user",
      description:
        "Pause automation and hand the live browser to the user. Use this at checkout, for 2FA, CAPTCHA, login you cannot fill, or a blocked page. Never pay.",
      promptSnippet: "Hand the browser to the user",
      executionMode: "sequential",
      parameters: Type.Object({
        reason: takeoverReasonSchema,
        instruction: Type.String({ description: "What the user should do on the live page" }),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "browser_handoff_to_user", params, async () => {
          const instruction = requireText("instruction", params.instruction);
          const takeover = await ctx.browser.handoffToUser(ctx.userId, ctx.taskId, params.reason, instruction);
          if (params.reason === "site_blocked") {
            await ctx.markBlocked(
              `The site blocked the browser: "${instruction}". Open it yourself in the browser takeover, or try a different site.`,
            );
          } else {
            await ctx.markWaitingForUser(instruction);
          }
          const data = {
            id: takeover.id,
            reason: takeover.reason,
            instruction: takeover.instruction,
            currentUrl: takeover.currentUrl,
            pageTitle: takeover.pageTitle,
            active: takeover.active,
          };
          return {
            value: data,
            summary: `Handed the browser to the user (${takeover.reason}).`,
            data,
            status: params.reason === "site_blocked" ? "blocked" : "ok",
          };
        }),
    }),
    defineTool({
      name: "schedule_reminder",
      label: "Schedule reminder",
      description: "Schedule a reminder at an exact ISO 8601 UTC timestamp computed from the current time in the system prompt.",
      promptSnippet: "Schedule a reminder",
      executionMode: "sequential",
      parameters: Type.Object({
        message: Type.String({ description: "What to remind the user about" }),
        fireAtIso: Type.String({ description: "Exact ISO 8601 UTC timestamp, for example 2026-12-14T15:00:00.000Z" }),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "schedule_reminder", params, async () => {
          const reminder = ctx.reminders.schedule({
            userId: ctx.userId,
            taskId: ctx.taskId,
            message: requireText("message", params.message),
            fireAtIso: requireTime("fireAtIso", params.fireAtIso),
          });
          return {
            value: reminder,
            summary: `Scheduled reminder ${reminder.id} at ${reminder.fireAt}.`,
            data: reminder,
            mutated: true,
          };
        }),
    }),
    defineTool({
      name: "read_preferences",
      label: "Read preferences",
      description: "Read the user's saved preferences markdown.",
      promptSnippet: "Read saved preferences",
      executionMode: "sequential",
      parameters: Type.Object({}),
      execute: async () =>
        audited(ctx, "read_preferences", {}, async () => {
          const document = await ctx.preferencesStore.read(ctx.userId);
          return {
            value: document,
            summary: "Read saved preferences.",
            data: document,
          };
        }),
    }),
    defineTool({
      name: "update_preference",
      label: "Update preference",
      description:
        "Save one stable preference such as party size, dietary limits, home city, or usual airlines. Updates a matching bullet or appends one.",
      promptSnippet: "Update a saved preference",
      executionMode: "sequential",
      parameters: Type.Object({
        key: Type.String({ description: "Preference name, such as Party size" }),
        value: Type.String({ description: "Single-line preference value" }),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "update_preference", params, async () => {
          const document = await ctx.preferencesStore.upsertKey(
            ctx.userId,
            requireText("key", params.key),
            params.value,
          );
          return {
            value: document,
            summary: `Updated preference "${params.key.trim()}".`,
            data: { key: params.key.trim(), value: params.value.trim(), updatedAt: document.updatedAt },
            mutated: true,
          };
        }),
    }),
    defineTool({
      name: "mark_task_blocked",
      label: "Mark task blocked",
      description:
        "Stop the task and tell the user the single thing they need to do. Use this when you cannot continue without them and no approval card or browser handoff fits.",
      promptSnippet: "Mark the task blocked",
      executionMode: "sequential",
      parameters: Type.Object({
        reason: Type.String({ description: "Exact blocker and the one action the user should take" }),
      }),
      execute: async (_toolCallId, params) =>
        audited(ctx, "mark_task_blocked", params, async () => {
          const reason = requireText("reason", params.reason);
          await ctx.markBlocked(reason);
          return {
            value: { blocked: true, reason },
            summary: `Marked the task blocked: ${reason}`,
            data: { blocked: true, reason },
            status: "blocked",
          };
        }),
    }),
  ];
}

async function audited<T>(
  ctx: TaskToolContext,
  toolName: string,
  args: unknown,
  run: () => Promise<ToolSuccess<T>>,
): Promise<{
  content: Array<{ type: "text"; text: string }>;
  details: { auditId: string };
  isError?: true;
}> {
  const attempt = await runToolWithRetryOnce(run);
  if (attempt.ok) {
    const success = attempt.value;
    const attempts = Math.max(attempt.attempts, success.attempts ?? 1);
    const status: AuditStatus =
      success.status === "blocked" ? "blocked" : attempts > 1 ? "retried_ok" : "ok";
    const entry = await ctx.auditLogger.log({
      userId: ctx.userId,
      taskId: ctx.taskId,
      toolName,
      args,
      resultSummary: success.summary,
      resultData: success.data === undefined ? success.value : success.data,
      mutated: success.mutated ?? false,
      approvalId: success.approvalId ?? null,
      status,
      attempts,
      durationMs: success.durationMs ?? attempt.durationMs,
      errorMessage: null,
    });
    return modelResult({ auditId: entry.id, ok: true, result: success.data === undefined ? success.value : success.data });
  }

  const blockTask = shouldBlockTask(attempt.error, attempt.attempts);
  const status: AuditStatus = blockTask ? "blocked" : "error";
  const message = errorMessage(attempt.error);
  const entry = await ctx.auditLogger.log({
    userId: ctx.userId,
    taskId: ctx.taskId,
    toolName,
    args,
    resultSummary: `Failed: ${message}`,
    mutated: false,
    approvalId: null,
    status,
    attempts: attempt.attempts,
    durationMs: attempt.durationMs,
    errorMessage: message,
  });
  if (blockTask) {
    await ctx.markBlocked(blockedReason(attempt.error));
  }
  return {
    ...modelResult({ auditId: entry.id, ok: false, error: message }),
    isError: true,
  };
}

async function runApproved(
  ctx: TaskToolContext,
  approvalId: string,
  action: ApprovalAction,
  execute: (payload: ApprovalPayload) => Promise<unknown>,
): Promise<ToolSuccess<unknown>> {
  const approval = ctx.store.getApproval(approvalId);
  if (!approval || approval.userId !== ctx.userId || approval.taskId !== ctx.taskId) {
    throw noRetry("Approval not found for this task.");
  }
  if (approval.action !== action) {
    throw noRetry(`Approval action is ${approval.action}, not ${action}.`);
  }

  let innerAttempts = 1;
  let innerDuration = 0;
  try {
    const gated = await ctx.approvalService.requireApprovedAndExecute({
      userId: ctx.userId,
      taskId: ctx.taskId,
      approvalId: approval.id,
      action,
      payload: approval.payload,
      execute: async () => {
        const run = await runToolWithRetryOnce(() => execute(approval.payload));
        innerAttempts = run.attempts;
        innerDuration = run.durationMs;
        if (!run.ok) throw blockIfExhausted(run.error, run.attempts);
        return run.value;
      },
    });
    return {
      value: gated.result,
      summary: `Executed approved ${action}.`,
      data: gated.result,
      mutated: true,
      approvalId: approval.id,
      attempts: innerAttempts,
      durationMs: innerDuration,
    };
  } catch (error) {
    throw asNoRetry(error);
  }
}

function approvalResult(
  approval: { id: string; action: string; title: string; summary: string; status: string },
  summary: string,
): ToolSuccess<unknown> {
  const data = {
    approvalId: approval.id,
    action: approval.action,
    title: approval.title,
    summary: approval.summary,
    status: approval.status,
    message: "Approval card is waiting. The action has not been applied.",
  };
  return { value: data, summary, data, approvalId: approval.id };
}

async function syncPagePause(
  ctx: TaskToolContext,
  detection: BlockDetectionResult,
  stoppedForPaymentOrConfirmation: boolean,
): Promise<"ok" | "blocked"> {
  if (detection.reason === "site_blocked") {
    const summary = detection.summary || "The site blocked the browser.";
    await ctx.markBlocked(
      `The site blocked the browser: "${summary}". Open it yourself in the browser takeover, or try a different site.`,
    );
    return "blocked";
  }
  if (stoppedForPaymentOrConfirmation || detection.reason === "payment_or_confirmation" || detection.blocked) {
    const summary =
      detection.summary ||
      (stoppedForPaymentOrConfirmation || detection.reason === "payment_or_confirmation"
        ? "Stopped before payment or confirmation. Finish this step in the live browser."
        : "This page needs you in the browser.");
    await ctx.markWaitingForUser(summary);
  }
  return "ok";
}

function pageForModel(snapshot: BrowserPageSnapshot): Record<string, unknown> {
  return {
    url: snapshot.url,
    title: snapshot.title,
    httpStatus: snapshot.httpStatus,
    textExcerpt: clip(snapshot.textExcerpt, 4000),
    links: snapshot.links.slice(0, 20),
    pricesFound: snapshot.pricesFound,
    timesFound: snapshot.timesFound,
    interactiveElements: snapshot.interactiveElements.slice(0, 40).map((element) => ({
      index: element.index,
      tag: element.tag,
      role: element.role,
      text: clip(element.text, 200),
      selector: element.selector,
      type: element.type,
      href: element.href,
      placeholder: element.placeholder,
      name: element.name,
    })),
    detection: snapshot.detection,
  };
}

function pageSummary(snapshot: BrowserPageSnapshot): string {
  if (snapshot.detection.blocked) {
    return `Opened ${snapshot.url}. Blocked: ${snapshot.detection.summary}`;
  }
  return `Opened ${snapshot.title || snapshot.url}.`;
}

function modelResult(payload: { auditId: string; ok: boolean; result?: unknown; error?: string }): {
  content: Array<{ type: "text"; text: string }>;
  details: { auditId: string };
} {
  let text = JSON.stringify(payload);
  if (text.length > 20_000) {
    text = JSON.stringify({
      auditId: payload.auditId,
      ok: payload.ok,
      truncated: true,
      error: payload.error,
      preview: text.slice(0, 12_000),
    });
  }
  return {
    content: [{ type: "text", text }],
    details: { auditId: payload.auditId },
  };
}

function shouldBlockTask(error: unknown, attempts: number): boolean {
  if (hasFlag(error, "blockTask") || requiresReconnect(error)) return true;
  if (error instanceof ApprovalRequiredError) return false;
  if (isNoRetry(error)) return false;
  return attempts >= 2;
}

function blockIfExhausted(error: unknown, attempts: number): Error {
  const err = asNoRetry(error);
  if (attempts >= 2 || requiresReconnect(err)) {
    Object.defineProperty(err, "blockTask", { value: true, enumerable: true });
  }
  return err;
}

function hasFlag(error: unknown, key: string): boolean {
  return typeof error === "object" && error !== null && key in error && (error as Record<string, unknown>)[key] === true;
}

function blockedReason(error: unknown): string {
  const message = errorMessage(error);
  const action = requiresReconnect(error)
    ? "Reconnect Google in Settings, then ask me to retry."
    : "Reply with the one change to make, or ask me to retry.";
  return `Couldn't complete this step: "${message}". ${action}`;
}

function compactPayload(input: Record<string, unknown>): ApprovalPayload {
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) payload[key] = value;
  }
  return payload as unknown as ApprovalPayload;
}

function optionalEmails(key: "cc" | "bcc", emails: string[] | undefined): Record<string, string[]> {
  const cleaned = cleanList(emails);
  return cleaned && cleaned.length > 0 ? { [key]: cleaned } : {};
}

function cleanList(values: string[] | undefined): string[] | undefined {
  if (!values) return undefined;
  const cleaned = values.map((value) => value.trim()).filter((value) => value.length > 0);
  return cleaned;
}

function requireEmails(label: string, emails: string[]): string[] {
  const cleaned = cleanList(emails) ?? [];
  if (cleaned.length === 0) throw noRetry(`${label} needs at least one address.`);
  return cleaned;
}

function requireText(label: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw noRetry(`${label} is required.`);
  return trimmed;
}

function optionalText(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function requireTime(label: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || Number.isNaN(Date.parse(trimmed))) {
    throw noRetry(`${label} must be an ISO 8601 timestamp or a YYYY-MM-DD date.`);
  }
  return trimmed;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function noRetry(message: string): Error {
  return asNoRetry(new Error(message));
}

function asNoRetry(error: unknown): Error {
  const err = error instanceof Error ? error : new Error(errorMessage(error));
  if (!isNoRetry(err)) {
    Object.defineProperty(err, "noRetry", { value: true, enumerable: true });
  }
  return err;
}

function isNoRetry(error: unknown): boolean {
  return typeof error === "object" && error !== null && "noRetry" in error && (error as { noRetry?: unknown }).noRetry === true;
}

function requiresReconnect(error: unknown): boolean {
  return (error instanceof GoogleAuthError || error instanceof GoogleApiError) && error.requiresReconnect === true;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return "Tool failed.";
}
