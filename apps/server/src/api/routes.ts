/**
 * HTTP and SSE routes for the personal assistant API.
 * Request bodies and query strings are validated with zod.
 * Failures use `{ error, code? }` and an HTTP status.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ZodError, z } from "zod";
import type {
  AuditLogEntry,
  BrowserInputEvent,
  ReminderRecord,
  Task,
  UserPublic,
} from "@personal-assistant/shared";
import { AuthError, type AuthService } from "../auth/service.js";
import type { AppChannel } from "../channel/app-channel.js";
import type { ServerConfig } from "../config.js";
import type { AppStore } from "../db/store.js";
import { GoogleApiError, GoogleAuthError, type GoogleOAuthService } from "../google/index.js";
import type { BrowserManager } from "../browser/index.js";
import type { PreferencesStore } from "../memory/preferences.js";
import type { TaskAgentRunner } from "../agent/index.js";

export interface ApiDependencies {
  config: ServerConfig;
  auth: AuthService;
  store: AppStore;
  preferences: PreferencesStore;
  appChannel: AppChannel;
  googleOAuth: GoogleOAuthService;
  browser: BrowserManager;
  runner: TaskAgentRunner;
}

interface Authenticated {
  user: UserPublic;
  token: string;
}

interface ErrorPayload {
  error: string;
  code?: string;
}

const idSchema = z.string().trim().min(1).max(200);

const signupSchema = z.object({
  email: z.string(),
  password: z.string(),
  name: z.string(),
});

const signinSchema = z.object({
  email: z.string(),
  password: z.string(),
});

const createTaskSchema = z.object({
  message: z.string().trim().min(1).max(20_000),
  title: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((value) => (value ? value : undefined)),
});

const taskMessageSchema = z.object({
  text: z.string().trim().min(1).max(20_000),
});

const approvalDecisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  note: z.string().max(2_000).optional(),
});

const auditQuerySchema = z.object({
  taskId: idSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const reminderQuerySchema = z.object({
  taskId: idSchema.optional(),
});

const browserInputSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("click"),
    x: z.number().finite(),
    y: z.number().finite(),
  }),
  z.object({
    type: z.literal("type"),
    text: z.string().max(20_000),
  }),
  z.object({
    type: z.literal("key"),
    key: z.string().min(1).max(100),
  }),
  z.object({
    type: z.literal("scroll"),
    deltaX: z.number().finite(),
    deltaY: z.number().finite(),
  }),
  z.object({
    type: z.literal("navigate"),
    url: z.string().trim().min(1).max(4_000),
  }),
  z.object({ type: z.literal("back") }),
  z.object({ type: z.literal("reload") }),
]);

const takeoverOpenSchema = z.object({
  url: z.string().trim().min(1).max(4_000).optional(),
  instruction: z.string().trim().min(1).max(2_000).optional(),
});

const takeoverCompleteSchema = z.object({
  note: z.string().max(2_000).optional(),
});

const preferencesSchema = z.object({
  content: z.string().max(200_000),
});

const googleConnectSchema = z.object({
  redirectTarget: z.string().trim().min(1).max(2_000).optional(),
});

const googleCallbackSchema = z.object({
  code: z.string().optional(),
  state: z.string().optional(),
  error: z.string().optional(),
});

const credentialSchema = z.object({
  domain: z.string().trim().min(1).max(253),
  label: z.string().trim().min(1).max(200),
  username: z.string().trim().min(1).max(320),
  password: z.string().min(1).max(1_024),
});

const pushTokenSchema = z.object({
  expoPushToken: z.string().trim().min(1).max(512),
  platform: z.enum(["ios", "android", "web"]),
});

const taskParamsSchema = z.object({ taskId: idSchema });
const approvalParamsSchema = z.object({ approvalId: idSchema });
const credentialParamsSchema = z.object({ id: idSchema });

const CONNECTED_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Google connected</title>
</head>
<body>
<p>Google connected! You can return to the app.</p>
</body>
</html>
`;

const CANCELLED_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Google connection cancelled</title>
</head>
<body>
<p>Google connection was cancelled. You can return to the app and try again.</p>
</body>
</html>
`;

const FAILED_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Google connection failed</title>
</head>
<body>
<p>Google connection could not be completed. You can return to the app and try again.</p>
</body>
</html>
`;

class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string | undefined;

  constructor(statusCode: number, message: string, code?: string) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function registerApiRoutes(fastify: FastifyInstance, deps: ApiDependencies): void {
  fastify.setErrorHandler((error, request, reply) => {
    if (reply.sent || reply.raw.headersSent) {
      console.error(error);
      return;
    }
    const mapped = toErrorPayload(error);
    if (mapped.statusCode >= 500) console.error(error);
    reply.code(mapped.statusCode).send(mapped.body);
  });

  fastify.setNotFoundHandler((_request, reply) => {
    reply.code(404).send(errorPayload("Not found.", "NOT_FOUND"));
  });

  fastify.get("/api/health", async () => ({
    ok: true,
    piProvider: deps.config.piProvider,
    piModel: deps.config.piModel,
    googleConfigured: deps.googleOAuth.isConfigured(),
  }));

  fastify.post("/api/auth/signup", async (request, reply) => {
    const body = parseBody(signupSchema, request.body);
    const session = await deps.auth.signup(body);
    return reply.code(201).send(session);
  });

  fastify.post("/api/auth/signin", async (request, reply) => {
    const body = parseBody(signinSchema, request.body);
    return reply.send(await deps.auth.signin(body));
  });

  fastify.post("/api/auth/signout", async (request, reply) => {
    const { token } = requireUser(deps.auth, request, false);
    deps.auth.signout(token);
    return reply.send({ ok: true });
  });

  fastify.get("/api/auth/me", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    return reply.send({ user });
  });

  fastify.get("/api/events", (request, reply) => {
    const { user } = requireUser(deps.auth, request, true);
    openEventStream(request, reply, deps.appChannel, user.id);
  });

  fastify.get("/api/tasks", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    return reply.send({ tasks: deps.store.listTasks(user.id) });
  });

  fastify.post("/api/tasks", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    const body = parseBody(createTaskSchema, request.body);
    const created = await deps.runner.startTask({
      userId: user.id,
      text: body.message,
      ...(body.title !== undefined ? { title: body.title } : {}),
    });
    return reply.code(201).send(created);
  });

  fastify.get("/api/tasks/:taskId", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    const { taskId } = parseParams(taskParamsSchema, request.params);
    const detail = deps.store.getTaskDetail(user.id, taskId);
    if (!detail) throw new HttpError(404, "Task not found.", "NOT_FOUND");
    return reply.send(detail);
  });

  fastify.post("/api/tasks/:taskId/messages", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    const { taskId } = parseParams(taskParamsSchema, request.params);
    const body = parseBody(taskMessageSchema, request.body);
    requireOwnedTask(deps.store, user.id, taskId);
    await deps.appChannel.dispatchInbound({
      channelId: deps.appChannel.id,
      userId: user.id,
      taskId,
      text: body.text,
      receivedAt: new Date().toISOString(),
    });
    return reply.send({ ok: true, taskId });
  });

  fastify.get("/api/approvals/pending", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    return reply.send({ approvals: deps.store.listPendingApprovals(user.id) });
  });

  fastify.post("/api/approvals/:approvalId/decision", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    const { approvalId } = parseParams(approvalParamsSchema, request.params);
    const body = parseBody(approvalDecisionSchema, request.body);
    const existing = deps.store.getApproval(approvalId);
    if (!existing || existing.userId !== user.id) {
      throw new HttpError(404, "Approval not found.", "NOT_FOUND");
    }
    if (existing.status !== "pending") {
      throw new HttpError(409, "Approval is not pending.", "APPROVAL_NOT_PENDING");
    }
    const result = await deps.runner.handleApprovalDecision({
      userId: user.id,
      approvalId,
      decision: body.decision,
      ...(body.note !== undefined ? { note: body.note } : {}),
    });
    return reply.send({
      approval: result.approval,
      auditEntry: result.auditEntry ?? null,
      task: result.task,
    });
  });

  fastify.get("/api/audit", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    const query = parseQuery(auditQuerySchema, request.query);
    return reply.send({
      entries: listAuditEntries(deps.store, user.id, query.taskId, query.limit),
    });
  });

  fastify.get("/api/tasks/:taskId/takeover/screenshot", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, true);
    const { taskId } = parseParams(taskParamsSchema, request.params);
    requireOwnedTask(deps.store, user.id, taskId);
    return reply.send(await deps.browser.getScreenshot(user.id));
  });

  fastify.post("/api/tasks/:taskId/takeover/input", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    const { taskId } = parseParams(taskParamsSchema, request.params);
    const input: BrowserInputEvent = parseBody(browserInputSchema, request.body);
    requireOwnedTask(deps.store, user.id, taskId);
    return reply.send(await deps.browser.handleTakeoverInput(user.id, taskId, input));
  });

  fastify.post("/api/tasks/:taskId/takeover/open", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    const { taskId } = parseParams(taskParamsSchema, request.params);
    const body = parseBody(takeoverOpenSchema, request.body ?? {});
    requireOwnedTask(deps.store, user.id, taskId);
    if (body.url) await deps.browser.openUrl(user.id, taskId, body.url);
    const takeover = await deps.browser.handoffToUser(
      user.id,
      taskId,
      "manual",
      body.instruction ?? "Continue this step in the browser, then mark the takeover complete.",
    );
    const screenshot = await deps.browser.getScreenshot(user.id);
    return reply.send({ takeover, screenshot });
  });

  fastify.post("/api/tasks/:taskId/takeover/complete", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    const { taskId } = parseParams(taskParamsSchema, request.params);
    const body = parseBody(takeoverCompleteSchema, request.body ?? {});
    requireOwnedTask(deps.store, user.id, taskId);
    const result = await deps.runner.handleTakeoverCompleted({
      userId: user.id,
      taskId,
      ...(body.note !== undefined ? { note: body.note } : {}),
    });
    return reply.send({ task: result.task });
  });

  fastify.get("/api/preferences", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    return reply.send(await deps.preferences.read(user.id));
  });

  fastify.put("/api/preferences", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    const body = parseBody(preferencesSchema, request.body);
    return reply.send(await deps.preferences.write(user.id, body.content));
  });

  fastify.get("/api/google/status", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    return reply.send({
      configured: deps.googleOAuth.isConfigured(),
      connected: user.googleConnected,
      email: user.googleEmail,
    });
  });

  fastify.post("/api/google/connect", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    if (!deps.googleOAuth.isConfigured()) {
      throw new HttpError(503, "Google OAuth is not configured.", "GOOGLE_NOT_CONFIGURED");
    }
    const body = parseBody(googleConnectSchema, request.body ?? {});
    const redirectTarget = body.redirectTarget ?? deps.config.appWebUrl;
    if (!isSafeRedirectTarget(redirectTarget, deps.config)) {
      throw new HttpError(400, "Redirect target is not allowed.", "INVALID_REDIRECT");
    }
    const authorization = deps.googleOAuth.buildAuthorizationUrl(user.id, redirectTarget);
    return reply.send({ authUrl: authorization.url, state: authorization.state });
  });

  fastify.get("/api/google/callback", async (request, reply) => {
    const query = parseQuery(googleCallbackSchema, request.query);
    if (query.error) return sendCallbackHtml(reply, 400, CANCELLED_HTML);
    if (!query.code || !query.state) return sendCallbackHtml(reply, 400, FAILED_HTML);
    try {
      const result = await deps.googleOAuth.handleCallback({ code: query.code, state: query.state });
      if (isSafeRedirectTarget(result.redirectTarget, deps.config)) {
        return reply.redirect(result.redirectTarget, 302);
      }
      return sendCallbackHtml(reply, 200, CONNECTED_HTML);
    } catch (error) {
      if (error instanceof GoogleAuthError) {
        return sendCallbackHtml(reply, clientStatus(error.status), FAILED_HTML);
      }
      console.error(error);
      return sendCallbackHtml(reply, 500, FAILED_HTML);
    }
  });

  fastify.post("/api/google/disconnect", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    await deps.googleOAuth.disconnect(user.id);
    return reply.send({ ok: true });
  });

  fastify.get("/api/credentials", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    return reply.send({ credentials: deps.store.listCredentials(user.id) });
  });

  fastify.post("/api/credentials", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    const body = parseBody(credentialSchema, request.body);
    const credential = deps.store.upsertCredential({
      userId: user.id,
      domain: body.domain,
      label: body.label,
      username: body.username,
      password: body.password,
    });
    return reply.code(201).send({ credential });
  });

  fastify.delete("/api/credentials/:id", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    const { id } = parseParams(credentialParamsSchema, request.params);
    const removed = deps.store.deleteCredential(user.id, id);
    if (!removed) throw new HttpError(404, "Credential not found.", "NOT_FOUND");
    return reply.send({ ok: true });
  });

  fastify.get("/api/reminders", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    const query = parseQuery(reminderQuerySchema, request.query);
    return reply.send({ reminders: listUserReminders(deps.store, user.id, query.taskId) });
  });

  fastify.post("/api/push-tokens", async (request, reply) => {
    const { user } = requireUser(deps.auth, request, false);
    const body = parseBody(pushTokenSchema, request.body);
    deps.store.registerPushToken(user.id, body.expoPushToken, body.platform);
    return reply.send({ ok: true });
  });
}

function requireUser(auth: AuthService, request: FastifyRequest, allowQueryToken: boolean): Authenticated {
  const token = readAccessToken(request, allowQueryToken);
  if (!token) throw new HttpError(401, "Authentication required.", "UNAUTHORIZED");
  const user = auth.authenticate(token);
  if (!user) throw new HttpError(401, "Authentication required.", "UNAUTHORIZED");
  return { user, token };
}

function readAccessToken(request: FastifyRequest, allowQueryToken: boolean): string | null {
  const header = request.headers.authorization;
  if (typeof header === "string" && header.trim().length > 0) {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
    const token = match?.[1];
    if (!token) throw new HttpError(401, "Authentication required.", "UNAUTHORIZED");
    return token;
  }
  if (!allowQueryToken) return null;
  const query = request.query;
  if (!query || typeof query !== "object") return null;
  const raw = (query as { token?: unknown }).token;
  if (typeof raw === "string" && raw.length > 0) return raw;
  return null;
}

function requireOwnedTask(store: AppStore, userId: string, taskId: string): Task {
  const task = store.getTask(userId, taskId);
  if (!task) throw new HttpError(404, "Task not found.", "NOT_FOUND");
  return task;
}

function listAuditEntries(
  store: AppStore,
  userId: string,
  taskId: string | undefined,
  limit: number | undefined,
): AuditLogEntry[] {
  if (taskId !== undefined) {
    requireOwnedTask(store, userId, taskId);
    const newestFirst = store.listAuditForTask(taskId).slice().reverse();
    if (limit === undefined) return newestFirst;
    return newestFirst.slice(0, limit);
  }
  return store.listAuditForUser(userId, limit ?? 100);
}

function listUserReminders(store: AppStore, userId: string, taskId: string | undefined): ReminderRecord[] {
  if (taskId !== undefined) {
    requireOwnedTask(store, userId, taskId);
    return store.listRemindersForTask(taskId);
  }
  const reminders = store.listTasks(userId).flatMap((task) => store.listRemindersForTask(task.id));
  reminders.sort((left, right) => {
    if (left.fireAt < right.fireAt) return -1;
    if (left.fireAt > right.fireAt) return 1;
    if (left.id < right.id) return -1;
    if (left.id > right.id) return 1;
    return 0;
  });
  return reminders;
}

function openEventStream(
  request: FastifyRequest,
  reply: FastifyReply,
  appChannel: AppChannel,
  userId: string,
): void {
  reply.hijack();
  const headers: Record<string, string> = {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  };
  const origin = request.headers.origin;
  if (typeof origin === "string" && origin.length > 0 && !/[\r\n]/.test(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Credentials"] = "true";
    headers.Vary = "Origin";
  }
  reply.raw.writeHead(200, headers);
  request.raw.setTimeout(0);
  reply.raw.setTimeout(0);

  let closed = false;
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    unsubscribe?.();
  };

  const writeFrame = (frame: string): void => {
    if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
      cleanup();
      return;
    }
    try {
      reply.raw.write(frame);
    } catch {
      cleanup();
    }
  };

  writeFrame(": connected\n\n");
  if (closed) return;

  unsubscribe = appChannel.subscribe(userId, (event) => {
    writeFrame(`data: ${JSON.stringify(event)}\n\n`);
  });
  timer = setInterval(() => {
    writeFrame(": ping\n\n");
  }, 20_000);
  timer.unref();
  request.raw.on("close", cleanup);
}

function isSafeRedirectTarget(target: string, config: ServerConfig): boolean {
  if (!target || target.length > 2_000) return false;
  if (/[\u0000-\u001F\u007F\\]/.test(target)) return false;

  const schemePrefix = `${config.appScheme.toLowerCase()}://`;
  if (target.toLowerCase().startsWith(schemePrefix)) {
    const rest = target.slice(schemePrefix.length);
    return rest.length > 0 && !rest.includes("://") && !rest.includes("\\");
  }

  let parsed: URL;
  let allowed: URL;
  try {
    parsed = new URL(target);
    allowed = new URL(config.appWebUrl);
  } catch {
    return false;
  }
  if (parsed.origin !== allowed.origin) return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  return true;
}

function sendCallbackHtml(reply: FastifyReply, statusCode: number, html: string): FastifyReply {
  return reply
    .code(statusCode)
    .header("Content-Security-Policy", "default-src 'none'; base-uri 'none'; form-action 'none'")
    .header("X-Content-Type-Options", "nosniff")
    .header("Referrer-Policy", "no-referrer")
    .type("text/html; charset=utf-8")
    .send(html);
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  return parseWith(schema, body ?? {});
}

function parseQuery<T>(schema: z.ZodType<T>, query: unknown): T {
  return parseWith(schema, query ?? {});
}

function parseParams<T>(schema: z.ZodType<T>, params: unknown): T {
  return parseWith(schema, params ?? {});
}

function parseWith<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new HttpError(400, formatZodError(result.error), "VALIDATION_ERROR");
  }
  return result.data;
}

function formatZodError(error: ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "Invalid request.";
  const path = issue.path.map((part) => String(part)).join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
}

function errorPayload(error: string, code?: string): ErrorPayload {
  return code ? { error, code } : { error };
}

function toErrorPayload(error: unknown): { statusCode: number; body: ErrorPayload } {
  if (error instanceof HttpError) {
    return { statusCode: error.statusCode, body: errorPayload(error.message, error.code) };
  }
  if (error instanceof AuthError) {
    return {
      statusCode: error.statusCode,
      body: errorPayload(error.message, error.code),
    };
  }
  if (error instanceof ZodError) {
    return { statusCode: 400, body: errorPayload(formatZodError(error), "VALIDATION_ERROR") };
  }
  if (error instanceof GoogleAuthError || error instanceof GoogleApiError) {
    return {
      statusCode: clientStatus(error.status),
      body: errorPayload(error.message, error.code),
    };
  }

  const fastify = readFastifyError(error);
  if (fastify) return fastify;

  if (error instanceof Error) {
    const domain = mapDomainError(error);
    if (domain) return domain;
    const status = readNumericStatus(error);
    if (status !== undefined && status >= 400 && status < 500) {
      const code = readStringCode(error);
      return { statusCode: status, body: errorPayload(error.message, code) };
    }
  }

  return { statusCode: 500, body: errorPayload("Internal server error.", "INTERNAL") };
}

function mapDomainError(error: Error): { statusCode: number; body: ErrorPayload } | null {
  const message = error.message;
  if (message.startsWith("Invalid URL") || message.startsWith("Only http and https")) {
    return { statusCode: 400, body: errorPayload("Enter an http or https URL.", "INVALID_URL") };
  }
  if (message === "Credential domain, label, and username are required.") {
    return { statusCode: 400, body: errorPayload(message, "VALIDATION_ERROR") };
  }
  if (message === "Expo push token and platform are required.") {
    return { statusCode: 400, body: errorPayload(message, "VALIDATION_ERROR") };
  }
  if (/not pending/i.test(message)) {
    return {
      statusCode: 409,
      body: errorPayload("Approval is not pending.", "APPROVAL_NOT_PENDING"),
    };
  }
  if (/another user/i.test(message)) {
    return { statusCode: 403, body: errorPayload("Forbidden.", "FORBIDDEN") };
  }
  if (/not found/i.test(message)) {
    return { statusCode: 404, body: errorPayload("Not found.", "NOT_FOUND") };
  }
  return null;
}

function readFastifyError(error: unknown): { statusCode: number; body: ErrorPayload } | null {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) return null;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  const code = (error as { code?: unknown }).code;
  if (typeof statusCode !== "number" || typeof code !== "string" || !code.startsWith("FST_")) {
    return null;
  }
  if (statusCode === 404) return { statusCode: 404, body: errorPayload("Not found.", "NOT_FOUND") };
  if (statusCode === 401) {
    return { statusCode: 401, body: errorPayload("Authentication required.", "UNAUTHORIZED") };
  }
  if (statusCode === 400 || statusCode === 415 || statusCode === 413) {
    return { statusCode: 400, body: errorPayload("Invalid request.", "BAD_REQUEST") };
  }
  if (statusCode >= 500) {
    return { statusCode: 500, body: errorPayload("Internal server error.", "INTERNAL") };
  }
  return { statusCode, body: errorPayload("Request failed.", code) };
}

function readNumericStatus(error: object): number | undefined {
  if ("statusCode" in error && typeof error.statusCode === "number") return error.statusCode;
  if ("status" in error && typeof error.status === "number") return error.status;
  return undefined;
}

function readStringCode(error: object): string | undefined {
  if ("code" in error && typeof error.code === "string") return error.code;
  return undefined;
}

function clientStatus(status: number): number {
  if (Number.isInteger(status) && status >= 400 && status <= 599) return status;
  return 500;
}
