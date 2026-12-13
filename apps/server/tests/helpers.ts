/**
 * Isolated app boot, a scripted Pi session that runs the real audited tools,
 * and a fetch recorder for Google and Expo.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AuthResponse, TaskDetailResponse } from "@personal-assistant/shared";
import type { PiSessionFactory } from "../src/agent/runner.js";
import { createAppServer, type AppServerContext } from "../src/server.js";

export const MOCK_ACCESS_TOKEN = "test-access-token";
export const MOCK_DRAFT_ID = "draft_1";
export const MOCK_RECEIPT_THREAD_ID = "thr_receipt";
export const MOCK_RECEIPT_TEXT =
  "Forwarded receipt\nOrder #A100\nItem: Headphones\nTotal: $89.00\nSeller: shop@example.com";

const CALENDAR_FAILURE = "Calendar backend unavailable";

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

export interface MockFetch {
  requests: RecordedRequest[];
  fetchImpl: typeof fetch;
}

export interface ToolCallResult {
  isError: boolean;
  parsed: {
    auditId?: string;
    ok: boolean;
    result?: unknown;
    error?: string;
  };
}

export interface ScriptContext {
  text: string;
  systemPrompt: string;
  tools: ToolDefinition[];
  userId: string;
  taskId: string;
  sessionPath: string | null;
  sessionDir: string;
  callTool: (name: string, params: Record<string, unknown>) => Promise<ToolCallResult>;
}

export type ScriptedPrompt = (ctx: ScriptContext) => Promise<string | void>;

export interface TestApp {
  ctx: AppServerContext;
  dataDir: string;
  requests: RecordedRequest[];
  token: string;
  user: AuthResponse["user"];
  api: <T>(method: string, url: string, payload?: unknown) => Promise<{ status: number; body: T }>;
  detail: (taskId: string) => Promise<TaskDetailResponse>;
  close: () => Promise<void>;
}

export interface BootOptions {
  script: ScriptedPrompt;
  /** Fail the next N calendar event list calls with HTTP 503, then succeed. */
  calendarListFailures?: number;
  connectGoogle?: boolean;
}

interface MockFetchOptions {
  calendarListFailures?: number;
}

export function createScriptedPiSessionFactory(script: ScriptedPrompt): PiSessionFactory {
  return async (params) => {
    const sessionFile = params.sessionPath ?? path.join(params.sessionDir, `${params.taskId}.jsonl`);
    mkdirSync(params.sessionDir, { recursive: true });
    if (!existsSync(sessionFile)) writeFileSync(sessionFile, "{}\n");

    const listeners = new Set<(event: unknown) => void>();
    let lastText: string | undefined;

    return {
      async prompt(text: string) {
        const reply = await script({
          text,
          systemPrompt: params.systemPrompt,
          tools: params.tools,
          userId: params.userId,
          taskId: params.taskId,
          sessionPath: params.sessionPath,
          sessionDir: params.sessionDir,
          callTool: (name, toolParams) => invokeTool(params.tools, name, toolParams),
        });
        const trimmed = typeof reply === "string" ? reply.trim() : "";
        if (!trimmed) return;
        lastText = trimmed;
        const event = {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: trimmed }],
          },
        };
        for (const listener of listeners) listener(event);
      },
      subscribe(listener: (event: unknown) => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getLastAssistantText() {
        return lastText;
      },
      getSessionFile() {
        return sessionFile;
      },
      dispose() {
        listeners.clear();
      },
    };
  };
}

export function createMockFetch(options: MockFetchOptions = {}): MockFetch {
  const requests: RecordedRequest[] = [];
  let calendarListFailures = options.calendarListFailures ?? 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = requestUrl(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : undefined;
    requests.push({
      url,
      method,
      headers: headerRecord(init?.headers),
      ...(body !== undefined ? { body } : {}),
    });
    return route(url, method, body, () => {
      if (calendarListFailures <= 0) return false;
      calendarListFailures -= 1;
      return true;
    });
  };

  return { requests, fetchImpl };
}

export async function bootTestApp(options: BootOptions): Promise<TestApp> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "pa-server-"));
  const mock = createMockFetch({ calendarListFailures: options.calendarListFailures ?? 0 });
  let ctx: AppServerContext | undefined;
  try {
    ctx = await createAppServer({
      config: {
        dbPath: ":memory:",
        dataDir,
        encryptionKey: createHash("sha256").update("personal-assistant-vitest").digest(),
        googleClientId: "test-client-id",
        googleClientSecret: "test-client-secret",
        googleRedirectUri: "http://127.0.0.1:9/api/google/callback",
        playwrightHeadless: true,
      },
      sessionFactory: createScriptedPiSessionFactory(options.script),
      fetchImpl: mock.fetchImpl,
      startReminderScheduler: false,
    });
    const session = await signup(ctx);
    if (options.connectGoogle !== false) {
      ctx.store.saveGoogleTokens({
        userId: session.user.id,
        googleEmail: session.user.email,
        accessToken: MOCK_ACCESS_TOKEN,
        refreshToken: "test-refresh-token",
        scope: "openid email",
        expiryDate: Date.now() + 60 * 60 * 1000,
      });
    }
    const app: TestApp = {
      ctx,
      dataDir,
      requests: mock.requests,
      token: session.token,
      user: session.user,
      api: (method, url, payload) => injectJson(ctx!, session.token, method, url, payload),
      detail: async (taskId) => {
        const response = await injectJson<TaskDetailResponse>(ctx!, session.token, "GET", `/api/tasks/${taskId}`);
        if (response.status !== 200) {
          throw new Error(`GET /api/tasks/${taskId} returned ${response.status}: ${JSON.stringify(response.body)}`);
        }
        return response.body;
      },
      close: async () => {
        await ctx?.fastify.close();
        await rm(dataDir, { recursive: true, force: true });
      },
    };
    return app;
  } catch (error) {
    if (ctx) await ctx.fastify.close().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
    throw error;
  }
}

export async function withTestApp(options: BootOptions, run: (app: TestApp) => Promise<void>): Promise<void> {
  const app = await bootTestApp(options);
  try {
    await run(app);
  } finally {
    await app.close();
  }
}

export async function runTask(app: TestApp, message: string): Promise<string> {
  const created = await app.api<{ task: { id: string } }>("POST", "/api/tasks", { message });
  if (created.status !== 201) {
    throw new Error(`POST /api/tasks returned ${created.status}: ${JSON.stringify(created.body)}`);
  }
  await app.ctx.runner.waitForTaskIdle(created.body.task.id);
  return created.body.task.id;
}

/** Decode the raw MIME Gmail sends after an approval. */
export function decodeApprovedMime(raw: string): { headers: string; body: string } {
  const mime = Buffer.from(raw, "base64url").toString("utf8");
  const separator = mime.indexOf("\r\n\r\n");
  const headers = separator >= 0 ? mime.slice(0, separator) : mime;
  const encoded = separator >= 0 ? mime.slice(separator + 4) : "";
  const body = Buffer.from(encoded.replace(/\s+/g, ""), "base64").toString("utf8");
  return { headers, body };
}

async function invokeTool(
  tools: readonly ToolDefinition[],
  name: string,
  params: Record<string, unknown>,
): Promise<ToolCallResult> {
  const tool = tools.find((item) => item.name === name);
  if (!tool) throw new Error(`Missing tool ${name}`);
  const result = await tool.execute(`test_${name}`, params as never, undefined, undefined, undefined as never);
  const text = result.content
    .map((block) => {
      if (block && typeof block === "object" && "text" in block && typeof block.text === "string") return block.text;
      return "";
    })
    .join("");
  let parsed: ToolCallResult["parsed"];
  try {
    parsed = JSON.parse(text) as ToolCallResult["parsed"];
  } catch {
    throw new Error(`Tool ${name} returned non-JSON: ${text.slice(0, 800)}`);
  }
  return { isError: result.isError === true, parsed };
}

async function signup(ctx: AppServerContext): Promise<AuthResponse> {
  const response = await ctx.fastify.inject({
    method: "POST",
    url: "/api/auth/signup",
    headers: { "content-type": "application/json" },
    payload: {
      email: `user-${randomUUID()}@example.com`,
      password: "test-password-1",
      name: "ContextWeaver",
    },
  });
  if (response.statusCode !== 201) {
    throw new Error(`Signup failed (${response.statusCode}): ${response.body}`);
  }
  return JSON.parse(response.body) as AuthResponse;
}

async function injectJson<T>(
  ctx: AppServerContext,
  token: string,
  method: string,
  url: string,
  payload?: unknown,
): Promise<{ status: number; body: T }> {
  const response = await ctx.fastify.inject({
    method: method as "GET",
    url,
    headers: {
      authorization: `Bearer ${token}`,
      ...(payload !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(payload !== undefined ? { payload } : {}),
  });
  const body = response.body ? (JSON.parse(response.body) as T) : (undefined as T);
  return { status: response.statusCode, body };
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  if (!headers) return record;
  new Headers(headers).forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function route(url: string, method: string, body: string | undefined, takeCalendarFailure: () => boolean): Response {
  const parsed = new URL(url);

  if (parsed.origin === "https://oauth2.googleapis.com" && parsed.pathname === "/token") {
    return jsonResponse(200, { access_token: "refreshed-access-token", expires_in: 3600, token_type: "Bearer" });
  }
  if (parsed.origin === "https://oauth2.googleapis.com" && parsed.pathname === "/revoke") {
    return new Response(null, { status: 200 });
  }
  if (parsed.origin === "https://www.googleapis.com" && parsed.pathname === "/oauth2/v2/userinfo") {
    return jsonResponse(200, { email: "connected@example.com" });
  }

  if (parsed.origin === "https://www.googleapis.com" && parsed.pathname.includes("/calendar/v3/calendars/")) {
    const eventMatch = /\/events\/([^/]+)$/.exec(parsed.pathname);
    if (method === "GET" && parsed.pathname.endsWith("/events")) {
      if (takeCalendarFailure()) {
        return jsonResponse(503, {
          error: {
            message: CALENDAR_FAILURE,
            errors: [{ reason: "backendError", message: CALENDAR_FAILURE }],
          },
        });
      }
      return jsonResponse(200, { items: thursdayEvents() });
    }
    if (method === "DELETE" && eventMatch) return new Response(null, { status: 204 });
    if ((method === "PATCH" || method === "POST") && (eventMatch || parsed.pathname.endsWith("/events"))) {
      const sent = body ? (JSON.parse(body) as Record<string, unknown>) : {};
      const eventId = eventMatch?.[1] ? decodeURIComponent(eventMatch[1]) : "evt_created";
      return jsonResponse(200, {
        id: eventId,
        summary: typeof sent.summary === "string" ? sent.summary : "Event",
        start: sent.start ?? { dateTime: "2026-12-17T21:00:00.000Z" },
        end: sent.end ?? { dateTime: "2026-12-17T22:00:00.000Z" },
        status: "confirmed",
      });
    }
  }

  if (parsed.origin === "https://gmail.googleapis.com") {
    if (method === "GET" && parsed.pathname.endsWith("/threads")) {
      return jsonResponse(200, { threads: [{ id: MOCK_RECEIPT_THREAD_ID }] });
    }
    if (method === "GET" && parsed.pathname.includes(`/threads/${MOCK_RECEIPT_THREAD_ID}`)) {
      return jsonResponse(200, receiptThread());
    }
    if (method === "POST" && parsed.pathname.endsWith("/drafts")) {
      return jsonResponse(200, {
        id: MOCK_DRAFT_ID,
        message: { id: "msg_draft_1", threadId: "thr_draft_1" },
      });
    }
    if (method === "POST" && parsed.pathname.endsWith("/messages/send")) {
      return jsonResponse(200, { id: "msg_sent_1", threadId: "thr_sent_1", labelIds: ["SENT"] });
    }
    if (method === "DELETE" && parsed.pathname.includes("/drafts/")) {
      return new Response(null, { status: 204 });
    }
  }

  if (url === "https://exp.host/--/api/v2/push/send" && method === "POST") {
    return jsonResponse(200, { data: [{ status: "ok", id: "ticket_1" }] });
  }

  return jsonResponse(404, {
    error: {
      message: `No mock for ${method} ${url}`,
      errors: [{ reason: "notFound", message: `No mock for ${method} ${url}` }],
    },
  });
}

function thursdayEvents(): unknown[] {
  return [
    event("evt_focus", "Focus time", "2026-12-17T15:00:00.000Z", "2026-12-17T16:00:00.000Z"),
    event("evt_afternoon", "Afternoon meeting", "2026-12-17T19:00:00.000Z", "2026-12-17T20:00:00.000Z"),
    event("evt_review", "Design review", "2026-12-17T19:30:00.000Z", "2026-12-17T20:30:00.000Z"),
  ];
}

function event(id: string, summary: string, start: string, end: string): unknown {
  return {
    id,
    summary,
    status: "confirmed",
    start: { dateTime: start },
    end: { dateTime: end },
  };
}

function receiptThread(): unknown {
  return {
    id: MOCK_RECEIPT_THREAD_ID,
    historyId: "100",
    snippet: "Forwarded order receipt",
    messages: [
      {
        id: "msg_receipt",
        threadId: MOCK_RECEIPT_THREAD_ID,
        historyId: "100",
        labelIds: ["INBOX"],
        snippet: "Order #A100",
        internalDate: "1765368000000",
        payload: {
          mimeType: "text/plain",
          headers: [
            { name: "Subject", value: "Fwd: Order receipt #A100" },
            { name: "From", value: "me@example.com" },
            { name: "To", value: "me@example.com" },
            { name: "Date", value: "Thu, 10 Dec 2026 12:00:00 +0000" },
          ],
          body: { data: Buffer.from(MOCK_RECEIPT_TEXT, "utf8").toString("base64url"), size: MOCK_RECEIPT_TEXT.length },
        },
      },
    ],
  };
}
