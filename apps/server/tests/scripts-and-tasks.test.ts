import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  ApprovalRecord,
  AuditLogEntry,
  Channel,
  ChannelInboundMessage,
  ChannelOutboundEvent,
  ChatMessage,
  ReminderRecord,
  SendEmailApprovalPayload,
  Task,
} from "@personal-assistant/shared";
import { describe, expect, it, vi } from "vitest";
import { redactArgs } from "../src/audit/logger.js";
import { ApprovalRequiredError } from "../src/approvals/service.js";
import { PAYMENT_REFUSAL_MESSAGE } from "../src/agent/executor.js";
import {
  MOCK_ACCESS_TOKEN,
  MOCK_DRAFT_ID,
  MOCK_RECEIPT_TEXT,
  MOCK_RECEIPT_THREAD_ID,
  decodeApprovedMime,
  runTask,
  withTestApp,
  type RecordedRequest,
  type TestApp,
} from "./helpers.js";

vi.mock("playwright", () => {
  const flights = [
    { title: "United flight home", url: "https://united.example/flight", snippet: "$280 departing 7:15 pm" },
    { title: "Delta flight home", url: "https://delta.example/flight", snippet: "$320 departing 6:00 pm" },
    { title: "JetBlue flight home", url: "https://jetblue.example/flight", snippet: "$350 departing 9:40 pm" },
  ];

  function createPage() {
    const current = { url: "about:blank", title: "Browser", closed: false };
    const locator = {
      first() {
        return locator;
      },
      nth() {
        return locator;
      },
      async count() {
        return 1;
      },
      async fill() {},
      async click() {},
      async press() {},
      async innerText() {
        return "";
      },
      async isVisible() {
        return true;
      },
      async getAttribute(name: string) {
        return name === "type" ? "text" : null;
      },
    };
    return {
      url: () => current.url,
      title: () => Promise.resolve(current.title),
      isClosed: () => current.closed,
      viewportSize: () => ({ width: 1280, height: 720 }),
      async goto(next: string) {
        current.url = next;
        current.title = next.includes("/checkout") ? "Checkout" : "flights home";
        return { status: () => 200 };
      },
      async waitForLoadState() {},
      async screenshot() {
        return Buffer.from("ffd8ffe0", "hex");
      },
      on() {},
      off() {},
      locator() {
        return locator;
      },
      getByRole() {
        return locator;
      },
      getByText() {
        return locator;
      },
      async evaluate(script: string) {
        if (script.includes("var results = []")) {
          return current.url.includes("duckduckgo") ? flights : [];
        }
        if (current.url.includes("/checkout")) {
          return {
            title: "Checkout",
            text: "Payment details\nCard number\nReview and pay\nTotal $280\nPay now",
            links: [{ text: "Fare rules", href: "https://flights.example/rules" }],
            interactiveElements: [{ index: 0, tag: "button", text: "Pay now", selector: "#pay" }],
            iframeSrcs: ["https://js.stripe.com/v3/elements-inner.html"],
            inputMeta: [{ name: "cardnumber", autocomplete: "cc-number", placeholder: "Card number" }],
          };
        }
        return {
          title: current.title,
          text: "United $280 at 7:15 pm. Delta $320 at 6:00 pm. JetBlue $350 at 9:40 pm.",
          links: flights.map((flight) => ({ text: flight.title, href: flight.url })),
          interactiveElements: [],
          iframeSrcs: [],
          inputMeta: [],
        };
      },
      markClosed() {
        current.closed = true;
      },
    };
  }

  return {
    chromium: {
      async launchPersistentContext() {
        const page = createPage();
        let connected = true;
        return {
          pages: () => [page],
          async newPage() {
            return page;
          },
          setDefaultTimeout() {},
          setDefaultNavigationTimeout() {},
          on() {},
          browser: () => ({ isConnected: () => connected }),
          async close() {
            connected = false;
            page.markClosed();
          },
        };
      },
    },
  };
});

const THURSDAY_NOTE = "What conflicts do I have Thursday, and draft a note to move the afternoon meeting.";
const MOVE_BODY =
  "Hi — Thursday afternoon conflicts with design review. Can we move the afternoon meeting to 4:00 PM?";
const RETURN_BODY = "Hello — I would like to return order #A100. Please send a return label.";
const AFTERNOON_UPDATE = {
  calendarId: "primary",
  eventId: "evt_afternoon",
  originalSummary: "Afternoon meeting",
  originalStartIso: "2026-12-17T19:00:00.000Z",
  originalEndIso: "2026-12-17T20:00:00.000Z",
  summary: "Afternoon meeting",
  startIso: "2026-12-17T21:00:00.000Z",
  endIso: "2026-12-17T22:00:00.000Z",
};
const EMAIL_PROPOSAL = {
  to: ["sam@example.com"],
  subject: "Move Thursday afternoon meeting",
  body: MOVE_BODY,
  draftId: MOCK_DRAFT_ID,
};

describe("acceptance scripts and v1 tasks", () => {
  it("script 1 and task 5: finds Thursday conflicts and applies both approvals", async () => {
    await withTestApp(
      {
        script: async (ctx) => {
          const found = await ctx.callTool("calendar_find_conflicts", {
            timeMin: "2026-12-17T00:00:00.000Z",
            timeMax: "2026-12-18T00:00:00.000Z",
          });
          if (!found.parsed.ok) throw new Error(`conflicts failed: ${found.parsed.error}`);
          const conflicts = (found.parsed.result as { conflicts?: unknown[] }).conflicts ?? [];
          if (conflicts.length !== 1) throw new Error(`expected 1 conflict, got ${conflicts.length}`);

          const draft = await ctx.callTool("gmail_create_draft", {
            to: EMAIL_PROPOSAL.to,
            subject: EMAIL_PROPOSAL.subject,
            body: EMAIL_PROPOSAL.body,
          });
          if (!draft.parsed.ok) throw new Error(`draft failed: ${draft.parsed.error}`);

          await ctx.callTool("propose_calendar_update", AFTERNOON_UPDATE);
          await ctx.callTool("propose_send_email", EMAIL_PROPOSAL);
          return "Thursday afternoon overlaps design review. Both cards are waiting.";
        },
      },
      async (app) => {
        const taskId = await runTask(app, THURSDAY_NOTE);
        const waiting = await app.detail(taskId);
        expect(waiting.task.state).toBe("waiting_for_you");

        const calendarCard = approvalByAction(waiting.approvals, "calendar_update_event");
        const emailCard = approvalByAction(waiting.approvals, "gmail_send_email");
        expect(calendarCard.status).toBe("pending");
        expect(calendarCard.payload).toEqual(AFTERNOON_UPDATE);
        expect(emailCard.status).toBe("pending");
        expect(emailCard.payload).toEqual(EMAIL_PROPOSAL);
        expect(calendarPatches(app)).toEqual([]);
        expect(gmailSends(app)).toEqual([]);

        const calendarDecision = await decide(app, calendarCard.id, "approved");
        expect(calendarDecision.task.state).toBe("waiting_for_you");
        expect(calendarDecision.auditEntry?.mutated).toBe(true);
        expect(calendarDecision.auditEntry?.approvalId).toBe(calendarCard.id);
        expect(calendarDecision.auditEntry?.toolName).toBe("calendar_update_event");

        const emailDecision = await decide(app, emailCard.id, "approved");
        expect(emailDecision.task.state).toBe("done");
        expect(emailDecision.auditEntry?.mutated).toBe(true);
        expect(emailDecision.auditEntry?.approvalId).toBe(emailCard.id);
        expect(emailDecision.auditEntry?.toolName).toBe("gmail_send_email");

        const patches = calendarPatches(app);
        expect(patches).toHaveLength(1);
        expect(patches[0]?.url).toContain("/events/evt_afternoon");
        expect(patches[0]?.headers.authorization).toBe(`Bearer ${MOCK_ACCESS_TOKEN}`);
        expect(JSON.parse(patches[0]?.body ?? "{}")).toEqual({
          summary: "Afternoon meeting",
          start: { dateTime: "2026-12-17T21:00:00.000Z" },
          end: { dateTime: "2026-12-17T22:00:00.000Z" },
        });

        const sends = gmailSends(app);
        expect(sends).toHaveLength(1);
        const mime = decodeApprovedMime(JSON.parse(sends[0]?.body ?? "{}").raw as string);
        expect(mime.headers).toContain("To: sam@example.com");
        expect(mime.body).toBe(MOVE_BODY);

        const done = await app.detail(taskId);
        expect(done.task.state).toBe("done");
        expect(done.messages.some((message) => message.content.includes(`[audit:${calendarDecision.auditEntry?.id}]`))).toBe(
          true,
        );
        expect(done.messages.some((message) => message.content.includes(`[audit:${emailDecision.auditEntry?.id}]`))).toBe(
          true,
        );
      },
    );
  });

  it("script 2 and task 7: holds the best flight at payment and resumes after takeover", async () => {
    const prompts: string[] = [];
    await withTestApp(
      {
        script: async (ctx) => {
          prompts.push(ctx.text);
          if (ctx.text.includes("handed the page back")) {
            return "Resumed after takeover. The fare is still held and nothing was paid.";
          }
          const search = await ctx.callTool("browser_search", {
            query: "flights home next Friday under $400",
            maxResults: 3,
          });
          if (!search.parsed.ok) throw new Error(`search failed: ${search.parsed.error}`);
          const results = (search.parsed.result as { results?: Array<{ snippet: string }>; blocked?: boolean }).results ?? [];
          if (results.length !== 3) throw new Error(`expected 3 flights, got ${results.length}`);
          await ctx.callTool("browser_open_url", { url: "https://flights.example/checkout" });
          const inspected = await ctx.callTool("browser_inspect_page", {});
          if (!inspected.parsed.ok) throw new Error(`inspect failed: ${inspected.parsed.error}`);
          await ctx.callTool("browser_handoff_to_user", {
            reason: "payment_or_confirmation",
            instruction: "Hold the best fare (United $280) at the payment step. Do not pay.",
          });
          return "I found three fares under $400 and stopped on the payment page.";
        },
      },
      async (app) => {
        const taskId = await runTask(app, "Find three flights home next Friday under $400 and hold the best one at the payment step.");
        const waiting = await app.detail(taskId);
        expect(waiting.task.state).toBe("waiting_for_you");
        expect(waiting.takeover?.active).toBe(true);
        expect(waiting.takeover?.reason).toBe("payment_or_confirmation");
        expect(waiting.takeover?.currentUrl).toBe("https://flights.example/checkout");
        expect(app.ctx.store.getActiveTakeover(taskId)?.id).toBe(waiting.takeover?.id);

        const search = auditByTool(waiting.auditLog, "browser_search");
        const results = (search.resultData as { blocked: boolean; results: Array<{ title: string; snippet: string }> }).results;
        expect(results.map((item) => item.title)).toEqual([
          "United flight home",
          "Delta flight home",
          "JetBlue flight home",
        ]);
        expect(results.map((item) => item.snippet)).toEqual([
          "$280 departing 7:15 pm",
          "$320 departing 6:00 pm",
          "$350 departing 9:40 pm",
        ]);
        const inspected = auditByTool(waiting.auditLog, "browser_inspect_page");
        expect((inspected.resultData as { detection: { reason: string } }).detection.reason).toBe("payment_or_confirmation");

        const payment = await app.ctx.approvalService.propose({
          userId: app.user.id,
          taskId,
          action: "browser_submit_confirmation",
          title: "Pay for the United fare",
          summary: "Submit payment for the held fare",
          payload: {
            url: "https://flights.example/checkout",
            siteName: "Example Air",
            summary: "Pay $280 for United",
            details: { fare: "$280" },
            isPaymentStep: true,
          },
        });
        const refused = await decide(app, payment.id, "approved");
        expect(refused.task.state).toBe("blocked");
        expect(refused.task.blockedReason).toContain(PAYMENT_REFUSAL_MESSAGE);
        expect(refused.approval.status).toBe("failed");
        expect(refused.approval.auditLogId).toEqual(expect.any(String));
        expect(refused.auditEntry).toEqual(
          expect.objectContaining({
            id: refused.approval.auditLogId,
            status: "blocked",
            mutated: false,
            toolName: "browser_submit_confirmation",
          }),
        );
        const paymentAudit = auditByTool((await app.detail(taskId)).auditLog, "browser_submit_confirmation");
        expect(paymentAudit.id).toBe(refused.approval.auditLogId);
        expect(paymentAudit.mutated).toBe(false);
        expect(paymentAudit.status).toBe("blocked");
        expect(paymentAudit.errorMessage).toBe(PAYMENT_REFUSAL_MESSAGE);
        expect(paymentAudit.approvalId).toBe(payment.id);

        const completed = await app.api<{ task: Task }>("POST", `/api/tasks/${taskId}/takeover/complete`, {
          note: "I reviewed the fare and did not pay.",
        });
        expect(completed.status).toBe(200);
        await app.ctx.runner.waitForTaskIdle(taskId);

        const resumed = await app.detail(taskId);
        expect(prompts.some((prompt) => prompt.includes("handed the page back"))).toBe(true);
        expect(prompts.some((prompt) => prompt.includes("Do not pay or submit a booking confirmation."))).toBe(true);
        expect(resumed.takeover).toBeNull();
        expect(resumed.task.state).toBe("done");
        expect(resumed.messages.some((message) => message.content.includes("nothing was paid."))).toBe(true);
        expect(resumed.messages.some((message) => message.role === "system" && message.content.includes("Browser takeover finished."))).toBe(
          true,
        );
      },
    );
  });

  it("script 3 and tasks 3 and 4: drafts a return and refuses unapproved or tampered sends", async () => {
    const sendAttempts: Array<{ params: Record<string, unknown>; error?: string; isError: boolean }> = [];
    await withTestApp(
      {
        script: async (ctx) => {
          const search = await ctx.callTool("gmail_search_threads", {
            query: "receipt newer_than:14d",
            maxResults: 5,
          });
          if (!search.parsed.ok) throw new Error(`search failed: ${search.parsed.error}`);
          const threads = search.parsed.result as Array<{ id: string; subject: string }>;
          const threadId = threads[0]?.id;
          if (threadId !== MOCK_RECEIPT_THREAD_ID) throw new Error(`unexpected thread ${threadId}`);

          const thread = await ctx.callTool("gmail_get_thread", { threadId });
          if (!thread.parsed.ok) throw new Error(`thread failed: ${thread.parsed.error}`);
          const bodyText = (thread.parsed.result as { messages: Array<{ bodyText: string }> }).messages[0]?.bodyText;
          if (bodyText !== MOCK_RECEIPT_TEXT) throw new Error(`unexpected receipt body: ${bodyText}`);

          await ctx.callTool("gmail_create_draft", {
            to: ["shop@example.com"],
            subject: "Return order #A100",
            body: RETURN_BODY,
            threadId,
          });
          const proposed = await ctx.callTool("propose_send_email", {
            to: ["shop@example.com"],
            subject: "Return order #A100",
            body: RETURN_BODY,
            threadId,
            draftId: MOCK_DRAFT_ID,
          });
          if (!proposed.parsed.ok) throw new Error(`propose failed: ${proposed.parsed.error}`);
          const approvalId = (proposed.parsed.result as { approvalId: string }).approvalId;

          for (const params of [{ approvalId: "" }, { approvalId }, { approvalId, body: `${RETURN_BODY}\nTAMPERED` }]) {
            const attempt = await ctx.callTool("gmail_send_email", params);
            sendAttempts.push({ params, error: attempt.parsed.error, isError: attempt.isError });
          }
          return "The return draft is waiting for you to send it.";
        },
      },
      async (app) => {
        const taskId = await runTask(app, "I forwarded a receipt. Draft the return email and wait for me to send it.");
        const waiting = await app.detail(taskId);
        expect(waiting.task.state).toBe("waiting_for_you");
        expect(gmailSends(app)).toEqual([]);
        expect(sendAttempts).toHaveLength(3);
        expect(sendAttempts.every((attempt) => attempt.isError)).toBe(true);
        expect(sendAttempts[1]?.error).toBe(
          new ApprovalRequiredError("No approved matching approval is available for this action.").message,
        );

        const card = approvalByAction(waiting.approvals, "gmail_send_email");
        const exact = card.payload as SendEmailApprovalPayload;
        expect(exact).toEqual({
          to: ["shop@example.com"],
          subject: "Return order #A100",
          body: RETURN_BODY,
          threadId: MOCK_RECEIPT_THREAD_ID,
          draftId: MOCK_DRAFT_ID,
        });

        let ran = false;
        await expect(
          app.ctx.approvalService.requireApprovedAndExecute({
            userId: app.user.id,
            taskId,
            approvalId: "",
            action: "gmail_send_email",
            payload: exact,
            execute: async () => {
              ran = true;
              return { messageId: "should-not-send" };
            },
          }),
        ).rejects.toBeInstanceOf(ApprovalRequiredError);
        await expect(
          app.ctx.approvalService.requireApprovedAndExecute({
            userId: app.user.id,
            taskId,
            approvalId: card.id,
            action: "gmail_send_email",
            payload: { ...exact, body: `${RETURN_BODY}\nTAMPERED` },
            execute: async () => {
              ran = true;
              return { messageId: "should-not-send" };
            },
          }),
        ).rejects.toBeInstanceOf(ApprovalRequiredError);
        expect(ran).toBe(false);
        expect(gmailSends(app)).toEqual([]);
        expect((await app.detail(taskId)).approvals.find((item) => item.id === card.id)?.status).toBe("pending");

        const decision = await decide(app, card.id, "approved");
        expect(decision.task.state).toBe("done");
        expect(decision.auditEntry?.mutated).toBe(true);
        expect(decision.auditEntry?.approvalId).toBe(card.id);
        const mime = decodeApprovedMime(JSON.parse(gmailSends(app)[0]?.body ?? "{}").raw as string);
        expect(mime.body).toBe(RETURN_BODY);
        expect(mime.headers).toContain("To: shop@example.com");
        expect(mime.body).not.toContain("TAMPERED");
      },
    );
  });

  it("task 1: continues the same Pi session across a later visit", async () => {
    const opens: Array<{ text: string; sessionPath: string | null }> = [];
    await withTestApp(
      {
        script: async (ctx) => {
          opens.push({ text: ctx.text, sessionPath: ctx.sessionPath });
          return opens.length === 1 ? "Saved turn one." : "Continued turn two on the same session.";
        },
      },
      async (app) => {
        const turn1 = "Plan the Austin trip. This is turn one.";
        const turn2 = "I left and came back. This is the second visit — add dinner.";
        const taskId = await runTask(app, turn1);
        const midway = await app.detail(taskId);
        expect(midway.task.state).toBe("done");
        expect(midway.task.piSessionPath).toBeTruthy();
        expect(midway.messages.map((message) => message.content)).toEqual([turn1, "Saved turn one."]);
        expect(opens).toEqual([{ text: turn1, sessionPath: null }]);

        const posted = await app.api<{ ok: boolean; taskId: string }>("POST", `/api/tasks/${taskId}/messages`, { text: turn2 });
        expect(posted.status).toBe(200);
        expect(posted.body).toEqual({ ok: true, taskId });
        await app.ctx.runner.waitForTaskIdle(taskId);

        const returned = await app.detail(taskId);
        expect(opens[1]).toEqual({ text: turn2, sessionPath: midway.task.piSessionPath });
        expect(returned.task.piSessionPath).toBe(midway.task.piSessionPath);
        expect(returned.messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual([
          turn1,
          turn2,
        ]);
        expect(returned.messages.filter((message) => message.role === "assistant").map((message) => message.content)).toEqual([
          "Saved turn one.",
          "Continued turn two on the same session.",
        ]);
      },
    );
  });

  it("task 6: applies only the approved reschedule when dentist and dinner are both proposed", async () => {
    const dentist = {
      calendarId: "primary",
      eventId: "evt_dentist",
      originalSummary: "Dentist",
      summary: "Dentist",
      startIso: "2026-12-18T18:00:00.000Z",
      endIso: "2026-12-18T19:00:00.000Z",
    };
    const dinner = {
      calendarId: "primary",
      eventId: "evt_dinner",
      originalSummary: "Dinner",
      summary: "Dinner",
      startIso: "2026-12-18T23:30:00.000Z",
      endIso: "2026-12-19T01:00:00.000Z",
    };
    await withTestApp(
      {
        script: async (ctx) => {
          await ctx.callTool("propose_calendar_update", { ...dentist, title: "Move dentist" });
          await ctx.callTool("propose_calendar_update", { ...dinner, title: "Move dinner" });
          return "Two reschedule cards are waiting.";
        },
      },
      async (app) => {
        const taskId = await runTask(app, "Reschedule the dentist and dinner on Friday.");
        const waiting = await app.detail(taskId);
        expect(waiting.task.state).toBe("waiting_for_you");
        const dentistCard = waiting.approvals.find((item) => item.title === "Move dentist");
        const dinnerCard = waiting.approvals.find((item) => item.title === "Move dinner");
        expect(dentistCard?.payload).toEqual(dentist);
        expect(dinnerCard?.payload).toEqual(dinner);
        expect(calendarPatches(app)).toEqual([]);

        const approved = await decide(app, dentistCard!.id, "approved");
        expect(approved.task.state).toBe("waiting_for_you");
        expect(calendarPatches(app).map((request) => request.url)).toEqual([
          expect.stringContaining("/events/evt_dentist"),
        ]);

        const rejected = await decide(app, dinnerCard!.id, "rejected", "Keep dinner.");
        expect(rejected.task.state).toBe("done");
        expect(calendarPatches(app)).toHaveLength(1);
        expect(app.requests.some((request) => request.url.includes("evt_dinner") && request.method !== "GET")).toBe(false);

        const done = await app.detail(taskId);
        expect(done.task.state).toBe("done");
        expect(done.approvals.find((item) => item.id === dentistCard?.id)?.status).toBe("executed");
        expect(done.approvals.find((item) => item.id === dinnerCard?.id)?.status).toBe("rejected");
        expect(done.messages.some((message) => message.content.includes('Declined "Move dinner"') && message.content.includes("Keep dinner."))).toBe(
          true,
        );
        expect(done.messages.some((message) => message.content.includes(`[audit:${approved.auditEntry?.id}]`))).toBe(true);
      },
    );
  });

  it("task 8: delivers a reminder into the same chat and to Expo Push", async () => {
    const reminderText = "Leave for the airport";
    const fireAt = "2026-12-20T15:00:00.000Z";
    await withTestApp(
      {
        script: async (ctx) => {
          const scheduled = await ctx.callTool("schedule_reminder", { message: reminderText, fireAtIso: fireAt });
          if (!scheduled.parsed.ok) throw new Error(`reminder failed: ${scheduled.parsed.error}`);
          return "I'll remind you to leave for the airport.";
        },
      },
      async (app) => {
        const registered = await app.api("POST", "/api/push-tokens", {
          expoPushToken: "ExponentPushToken[test123]",
          platform: "ios",
        });
        expect(registered.status).toBe(200);
        const taskId = await runTask(app, "Remind me to leave for the airport.");
        expect(expoPushes(app)).toEqual([]);
        expect((await app.detail(taskId)).messages.some((message) => message.role === "reminder")).toBe(false);

        const processed = await app.ctx.reminders.processDueNow(new Date("2026-12-20T15:00:01.000Z"));
        expect(processed).toEqual({ processed: 1, failed: 0 });

        const detail = await app.detail(taskId);
        const reminder = detail.messages.find((message) => message.role === "reminder");
        expect(reminder?.taskId).toBe(taskId);
        expect(reminder?.content).toBe(`Reminder: ${reminderText}`);

        const pushes = expoPushes(app);
        expect(pushes).toHaveLength(1);
        expect(pushes[0]?.method).toBe("POST");
        expect(pushes[0]?.url).toBe("https://exp.host/--/api/v2/push/send");
        const payload = JSON.parse(pushes[0]?.body ?? "[]") as Array<{
          to: string;
          title: string;
          body: string;
          data: { taskId: string; reminderId: string };
        }>;
        expect(payload).toHaveLength(1);
        expect(payload[0]?.to).toBe("ExponentPushToken[test123]");
        expect(payload[0]?.body).toBe(reminderText);
        expect(payload[0]?.title).toBe("Reminder");
        expect(payload[0]?.data.taskId).toBe(taskId);
        expect(payload[0]?.data.reminderId).toBe(detail.reminders[0]?.id);
      },
    );
  });

  it("task 9: injects preferences.md into the system prompt and updates it from the tool", async () => {
    const content = `# Preferences

- **Home city:** Austin
- **Party size:** 2
- **Dietary limits:** vegetarian, no peanuts
- **Usual airlines:** Delta
- **Notes:**
`;
    let systemPrompt = "";
    await withTestApp(
      {
        script: async (ctx) => {
          systemPrompt = ctx.systemPrompt;
          const updated = await ctx.callTool("update_preference", {
            key: "Usual airlines",
            value: "Delta, JetBlue",
          });
          if (!updated.parsed.ok) throw new Error(`preference update failed: ${updated.parsed.error}`);
          return "Saved the airline preference.";
        },
      },
      async (app) => {
        const written = await app.api<{ content: string }>("PUT", "/api/preferences", { content });
        expect(written.status).toBe(200);
        expect(written.body.content).toBe(content);

        const taskId = await runTask(app, "Remember my travel preferences on the next trip.");
        expect(systemPrompt).toContain(content);
        expect(systemPrompt).toContain("**Home city:** Austin");
        expect(systemPrompt).toContain("**Party size:** 2");
        expect(systemPrompt).toContain("**Dietary limits:** vegetarian, no peanuts");
        expect(systemPrompt).toContain("**Usual airlines:** Delta");

        const saved = await app.api<{ content: string }>("GET", "/api/preferences");
        expect(saved.status).toBe(200);
        expect(saved.body.content).toContain("- **Usual airlines:** Delta, JetBlue");
        expect(saved.body.content).toContain("- **Home city:** Austin");
        const onDisk = await readFile(path.join(app.dataDir, "memory", app.user.id, "preferences.md"), "utf8");
        expect(onDisk).toBe(saved.body.content);
        const detail = await app.detail(taskId);
        expect(detail.task.state).toBe("done");
        const preferenceAudit = auditByTool(detail.auditLog, "update_preference");
        expect(preferenceAudit.argsRedacted.key).toBe("Usual airlines");
        expect(preferenceAudit.argsRedacted.value).toBe("Delta, JetBlue");
      },
    );
  });

  it("task 10: retries a transient tool error once and records retried_ok", async () => {
    await withTestApp(
      {
        calendarListFailures: 1,
        script: async (ctx) => {
          const listed = await ctx.callTool("calendar_list_events", {
            timeMin: "2026-12-17T00:00:00.000Z",
            timeMax: "2026-12-18T00:00:00.000Z",
          });
          if (!listed.parsed.ok) throw new Error(`list failed: ${listed.parsed.error}`);
          return "Calendar is available after one retry.";
        },
      },
      async (app) => {
        const taskId = await runTask(app, "What is on my calendar Thursday?");
        const detail = await app.detail(taskId);
        const entry = auditByTool(detail.auditLog, "calendar_list_events");
        expect(entry.attempts).toBe(2);
        expect(entry.status).toBe("retried_ok");
        expect(entry.errorMessage).toBeNull();
        expect(detail.task.state).toBe("done");
        expect(calendarLists(app)).toHaveLength(2);
      },
    );
  });

  it("task 10: retries a persistent tool error once, then blocks the task with the failure", async () => {
    await withTestApp(
      {
        calendarListFailures: 5,
        script: async (ctx) => {
          const listed = await ctx.callTool("calendar_list_events", {
            timeMin: "2026-12-17T00:00:00.000Z",
            timeMax: "2026-12-18T00:00:00.000Z",
          });
          if (listed.parsed.ok) throw new Error("calendar list should have failed");
          return "I could not read the calendar.";
        },
      },
      async (app) => {
        const taskId = await runTask(app, "What is on my calendar Thursday?");
        const detail = await app.detail(taskId);
        const entry = auditByTool(detail.auditLog, "calendar_list_events");
        expect(entry.attempts).toBe(2);
        expect(entry.status).toBe("blocked");
        expect(entry.errorMessage).toBe("Calendar backend unavailable");
        expect(detail.task.state).toBe("blocked");
        expect(detail.task.blockedReason).toBe(
          `Couldn't complete this step: "${entry.errorMessage}". Reply with the one change to make, or ask me to retry.`,
        );
        expect(calendarLists(app)).toHaveLength(2);
      },
    );
  });

  it("task 10: keeps vault passwords out of the API and redacts secrets in the audit log", async () => {
    const password = "correct-horse-battery-staple";
    await withTestApp(
      {
        script: async (ctx) => {
          const filled = await ctx.callTool("browser_fill_field", {
            selector: "#traveler-name",
            value: "Ada Lovelace",
            password,
            cardNumber: "4242424242424242",
            refreshToken: "refresh-token-should-hide",
          });
          if (!filled.parsed.ok) throw new Error(`fill failed: ${filled.parsed.error}`);
          return "Filled the traveler name.";
        },
      },
      async (app) => {
        expect(
          redactArgs({
            key: "Usual airlines",
            password,
            apiKey: "abcd",
            access_token: "access-token-should-hide",
            cardNumber: "4242424242424242",
            nested: { apiKey: "abcd", note: "keep" },
            items: [{ cvv: "123" }],
            api_key: "k",
            private_key: "k",
            privateKey: "k",
            secret_key: "k",
            secretKey: "k",
            access_key: "k",
            accessKey: "k",
            encryption_key: "k",
            encryptionKey: "k",
            client_key: "k",
            clientKey: "k",
            signing_key: "k",
            signingKey: "k",
          }),
        ).toEqual({
          key: "Usual airlines",
          password: "[REDACTED]",
          apiKey: "[REDACTED]",
          access_token: "[REDACTED]",
          cardNumber: "[REDACTED]",
          nested: { apiKey: "[REDACTED]", note: "keep" },
          items: [{ cvv: "[REDACTED]" }],
          api_key: "[REDACTED]",
          private_key: "[REDACTED]",
          privateKey: "[REDACTED]",
          secret_key: "[REDACTED]",
          secretKey: "[REDACTED]",
          access_key: "[REDACTED]",
          accessKey: "[REDACTED]",
          encryption_key: "[REDACTED]",
          encryptionKey: "[REDACTED]",
          client_key: "[REDACTED]",
          clientKey: "[REDACTED]",
          signing_key: "[REDACTED]",
          signingKey: "[REDACTED]",
        });

        const created = await app.api<{ credential: Record<string, unknown> }>("POST", "/api/credentials", {
          domain: "https://www.flights.example/login",
          label: "Example Air",
          username: "ada@example.com",
          password,
        });
        expect(created.status).toBe(201);
        expect(created.body.credential).not.toHaveProperty("password");
        expect(created.body.credential.usernameHint).toBe("a•••@example.com");
        expect(JSON.stringify(created.body)).not.toContain(password);

        const listed = await app.api<{ credentials: Array<Record<string, unknown>> }>("GET", "/api/credentials");
        expect(listed.status).toBe(200);
        expect(listed.body.credentials).toHaveLength(1);
        expect(listed.body.credentials[0]).not.toHaveProperty("password");
        expect(listed.body.credentials[0]).not.toHaveProperty("username");
        expect(JSON.stringify(listed.body)).not.toContain(password);

        const taskId = await runTask(app, "Fill the traveler name on the booking form.");
        const entry = auditByTool((await app.detail(taskId)).auditLog, "browser_fill_field");
        expect(entry.argsRedacted.selector).toBe("#traveler-name");
        expect(entry.argsRedacted.value).toBe("Ada Lovelace");
        expect(entry.argsRedacted.password).toBe("[REDACTED]");
        expect(entry.argsRedacted.cardNumber).toBe("[REDACTED]");
        expect(entry.argsRedacted.refreshToken).toBe("[REDACTED]");
        expect(JSON.stringify(entry)).not.toContain(password);
        expect(JSON.stringify(entry)).not.toContain("4242424242424242");
        expect(JSON.stringify(entry)).not.toContain("refresh-token-should-hide");
      },
    );
  });

  it("task 10: a second Channel runs the same task loop without changing the runner", async () => {
    const whatsapp = new RecordingChannel("whatsapp", "whatsapp");
    await withTestApp(
      {
        script: async (ctx) => `Handled from ${ctx.text}`,
      },
      async (app) => {
        expect(app.ctx.channelHub.list().map((channel) => channel.kind)).toEqual(["app"]);
        app.ctx.channelHub.register(whatsapp);
        expect(app.ctx.channelHub.list().map((channel) => channel.kind).sort()).toEqual(["app", "whatsapp"]);

        const text = "WhatsApp ping: book a table for two";
        await whatsapp.dispatchInbound({
          channelId: whatsapp.id,
          userId: app.user.id,
          text,
          receivedAt: new Date().toISOString(),
        });
        const tasks = app.ctx.store.listTasks(app.user.id);
        expect(tasks).toHaveLength(1);
        const taskId = tasks[0]?.id;
        if (!taskId) throw new Error("missing task");
        await app.ctx.runner.waitForTaskIdle(taskId);

        const detail = await app.detail(taskId);
        expect(detail.task.state).toBe("done");
        expect(detail.messages.map((message) => ({ role: message.role, content: message.content }))).toEqual([
          { role: "user", content: text },
          { role: "assistant", content: `Handled from ${text}` },
        ]);
        expect(
          whatsapp.events.some(
            (event) => event.type === "message_created" && event.message.content === `Handled from ${text}`,
          ),
        ).toBe(true);
        expect(whatsapp.events.some((event) => event.type === "task_updated" && event.task.id === taskId)).toBe(true);
      },
    );
  });
});

class RecordingChannel implements Channel {
  readonly events: ChannelOutboundEvent[] = [];
  private readonly handlers = new Set<(message: ChannelInboundMessage) => Promise<void>>();

  constructor(
    readonly id: string,
    readonly kind: Channel["kind"],
  ) {}

  async emit(_userId: string, event: ChannelOutboundEvent): Promise<void> {
    this.events.push(event);
  }

  async sendMessage(userId: string, taskId: string, message: ChatMessage): Promise<void> {
    if (message.taskId !== taskId) throw new Error("Message task id does not match.");
    await this.emit(userId, { type: "message_created", message });
  }

  async sendApprovalRequest(userId: string, taskId: string, approval: ApprovalRecord): Promise<void> {
    if (approval.taskId !== taskId) throw new Error("Approval task id does not match.");
    await this.emit(userId, { type: "approval_created", approval });
  }

  async sendTaskState(userId: string, task: Task): Promise<void> {
    await this.emit(userId, { type: "task_updated", task });
  }

  async sendReminder(userId: string, taskId: string, reminder: ReminderRecord, message: ChatMessage): Promise<void> {
    if (reminder.taskId !== taskId || message.taskId !== taskId) throw new Error("Reminder task id does not match.");
    await this.emit(userId, { type: "reminder_fired", reminder, message });
  }

  onInbound(handler: (message: ChannelInboundMessage) => Promise<void>): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  async dispatchInbound(message: ChannelInboundMessage): Promise<void> {
    for (const handler of [...this.handlers]) await handler(message);
  }
}

function approvalByAction(approvals: readonly ApprovalRecord[], action: ApprovalRecord["action"]): ApprovalRecord {
  const found = approvals.find((item) => item.action === action);
  if (!found) throw new Error(`Missing ${action} approval`);
  return found;
}

function auditByTool(entries: readonly AuditLogEntry[], toolName: string): AuditLogEntry {
  const found = entries.find((entry) => entry.toolName === toolName);
  if (!found) throw new Error(`Missing ${toolName} audit entry`);
  return found;
}

async function decide(
  app: TestApp,
  approvalId: string,
  decision: "approved" | "rejected",
  note?: string,
): Promise<{ approval: ApprovalRecord; auditEntry: AuditLogEntry | null; task: Task }> {
  const response = await app.api<{ approval: ApprovalRecord; auditEntry: AuditLogEntry | null; task: Task }>(
    "POST",
    `/api/approvals/${approvalId}/decision`,
    note === undefined ? { decision } : { decision, note },
  );
  if (response.status !== 200) {
    throw new Error(`Decision ${decision} failed (${response.status}): ${JSON.stringify(response.body)}`);
  }
  return response.body;
}

function calendarLists(app: TestApp): RecordedRequest[] {
  return app.requests.filter((request) => {
    if (request.method !== "GET") return false;
    const url = new URL(request.url);
    return url.pathname.includes("/calendar/v3/calendars/") && url.pathname.endsWith("/events");
  });
}

function calendarPatches(app: TestApp): RecordedRequest[] {
  return app.requests.filter((request) => request.method === "PATCH" && request.url.includes("/calendar/v3/"));
}

function gmailSends(app: TestApp): RecordedRequest[] {
  return app.requests.filter((request) => request.method === "POST" && request.url.endsWith("/messages/send"));
}

function expoPushes(app: TestApp): RecordedRequest[] {
  return app.requests.filter((request) => request.url === "https://exp.host/--/api/v2/push/send");
}
