/**
 * HTTP client for the personal assistant API.
 * Paths, methods, and bodies match `apps/server/src/api/routes.ts`.
 */
import { Platform } from "react-native";
import type {
  ApprovalRecord,
  AuditLogEntry,
  AuthResponse,
  BrowserInputEvent,
  BrowserTakeoverSession,
  ChatMessage,
  PreferencesDocument,
  ReminderRecord,
  StoredCredentialMeta,
  Task,
  TaskDetailResponse,
  UserPublic,
} from "@personal-assistant/shared";

export type ScreenshotPayload = {
  imageBase64: string;
  mimeType: string;
  url: string;
  title: string;
  viewportWidth: number;
  viewportHeight: number;
};

export type GoogleStatus = {
  configured: boolean;
  connected: boolean;
  email: string | null;
};

export interface HealthResponse {
  ok: boolean;
  piProvider: string;
  piModel: string;
  googleConfigured: boolean;
}

type QueryValue = string | number | boolean | null | undefined;

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

/**
 * Resolves the API origin.
 * `EXPO_PUBLIC_SERVER_URL` wins. Otherwise web uses localhost:3001, keeping the
 * current hostname when the page itself is already on localhost. Android
 * emulators reach the host machine at 10.0.2.2. iOS uses localhost.
 */
export function getDefaultServerUrl(): string {
  const configured = process.env.EXPO_PUBLIC_SERVER_URL?.trim();
  if (configured) return stripTrailingSlashes(configured);

  if (Platform.OS === "web") {
    if (typeof window !== "undefined") {
      const host = window.location.hostname;
      if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
        const hostname = host === "::1" ? "[::1]" : host;
        return `http://${hostname}:3001`;
      }
    }
    return "http://localhost:3001";
  }

  if (Platform.OS === "android") return "http://10.0.2.2:3001";
  return "http://localhost:3001";
}

export class ApiClient {
  private baseUrl: string;
  private token: string | null;

  constructor(baseUrl: string, token: string | null) {
    this.baseUrl = stripTrailingSlashes(baseUrl.trim());
    this.token = token;
  }

  setBaseUrl(url: string): void {
    this.baseUrl = stripTrailingSlashes(url.trim());
  }

  setToken(token: string | null): void {
    this.token = token;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  getToken(): string | null {
    return this.token;
  }

  health(): Promise<HealthResponse> {
    return this.request<HealthResponse>("GET", "/api/health", { auth: false });
  }

  signup(input: { email: string; password: string; name: string }): Promise<AuthResponse> {
    return this.request<AuthResponse>("POST", "/api/auth/signup", { auth: false, body: input });
  }

  signin(input: { email: string; password: string }): Promise<AuthResponse> {
    return this.request<AuthResponse>("POST", "/api/auth/signin", { auth: false, body: input });
  }

  async signout(): Promise<void> {
    await this.request<{ ok: boolean }>("POST", "/api/auth/signout");
  }

  me(): Promise<{ user: UserPublic }> {
    return this.request<{ user: UserPublic }>("GET", "/api/auth/me");
  }

  listTasks(): Promise<{ tasks: Task[] }> {
    return this.request<{ tasks: Task[] }>("GET", "/api/tasks");
  }

  createTask(message: string, title?: string): Promise<{ task: Task; userMessage: ChatMessage }> {
    return this.request<{ task: Task; userMessage: ChatMessage }>("POST", "/api/tasks", {
      body: title !== undefined ? { message, title } : { message },
    });
  }

  getTaskDetail(taskId: string): Promise<TaskDetailResponse> {
    return this.request<TaskDetailResponse>("GET", taskPath(taskId));
  }

  sendTaskMessage(taskId: string, text: string): Promise<{ ok: boolean; taskId: string }> {
    return this.request<{ ok: boolean; taskId: string }>("POST", taskPath(taskId, "/messages"), {
      body: { text },
    });
  }

  listPendingApprovals(): Promise<{ approvals: ApprovalRecord[] }> {
    return this.request<{ approvals: ApprovalRecord[] }>("GET", "/api/approvals/pending");
  }

  async decideApproval(
    approvalId: string,
    decision: "approved" | "rejected",
    note?: string,
  ): Promise<{ approval: ApprovalRecord; auditEntry?: AuditLogEntry; task: Task }> {
    const result = await this.request<{
      approval: ApprovalRecord;
      auditEntry?: AuditLogEntry | null;
      task: Task;
    }>("POST", `/api/approvals/${encodeURIComponent(approvalId)}/decision`, {
      body: note !== undefined ? { decision, note } : { decision },
    });
    return {
      approval: result.approval,
      task: result.task,
      ...(result.auditEntry ? { auditEntry: result.auditEntry } : {}),
    };
  }

  listAudit(taskId?: string, limit?: number): Promise<{ entries: AuditLogEntry[] }> {
    return this.request<{ entries: AuditLogEntry[] }>("GET", "/api/audit", {
      query: { taskId, limit },
    });
  }

  getTakeoverScreenshot(taskId: string): Promise<ScreenshotPayload> {
    return this.request<ScreenshotPayload>("GET", taskPath(taskId, "/takeover/screenshot"));
  }

  sendTakeoverInput(taskId: string, input: BrowserInputEvent): Promise<ScreenshotPayload> {
    return this.request<ScreenshotPayload>("POST", taskPath(taskId, "/takeover/input"), {
      body: input,
    });
  }

  openTakeover(
    taskId: string,
    opts?: { url?: string; instruction?: string },
  ): Promise<{ takeover: BrowserTakeoverSession; screenshot: ScreenshotPayload }> {
    const body: { url?: string; instruction?: string } = {};
    if (opts?.url !== undefined) body.url = opts.url;
    if (opts?.instruction !== undefined) body.instruction = opts.instruction;
    return this.request<{ takeover: BrowserTakeoverSession; screenshot: ScreenshotPayload }>(
      "POST",
      taskPath(taskId, "/takeover/open"),
      { body },
    );
  }

  completeTakeover(taskId: string, note?: string): Promise<{ task: Task }> {
    return this.request<{ task: Task }>("POST", taskPath(taskId, "/takeover/complete"), {
      body: note !== undefined ? { note } : {},
    });
  }

  getPreferences(): Promise<PreferencesDocument> {
    return this.request<PreferencesDocument>("GET", "/api/preferences");
  }

  savePreferences(content: string): Promise<PreferencesDocument> {
    return this.request<PreferencesDocument>("PUT", "/api/preferences", { body: { content } });
  }

  getGoogleStatus(): Promise<GoogleStatus> {
    return this.request<GoogleStatus>("GET", "/api/google/status");
  }

  startGoogleConnect(redirectTarget?: string): Promise<{ authUrl: string; state: string }> {
    return this.request<{ authUrl: string; state: string }>("POST", "/api/google/connect", {
      body: redirectTarget !== undefined ? { redirectTarget } : {},
    });
  }

  disconnectGoogle(): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>("POST", "/api/google/disconnect");
  }

  listCredentials(): Promise<{ credentials: StoredCredentialMeta[] }> {
    return this.request<{ credentials: StoredCredentialMeta[] }>("GET", "/api/credentials");
  }

  saveCredential(input: {
    domain: string;
    label: string;
    username: string;
    password: string;
  }): Promise<{ credential: StoredCredentialMeta }> {
    return this.request<{ credential: StoredCredentialMeta }>("POST", "/api/credentials", {
      body: input,
    });
  }

  deleteCredential(id: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>("DELETE", `/api/credentials/${encodeURIComponent(id)}`);
  }

  listReminders(taskId?: string): Promise<{ reminders: ReminderRecord[] }> {
    return this.request<{ reminders: ReminderRecord[] }>("GET", "/api/reminders", {
      query: { taskId },
    });
  }

  registerPushToken(
    expoPushToken: string,
    platform: "ios" | "android" | "web",
  ): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>("POST", "/api/push-tokens", {
      body: { expoPushToken, platform },
    });
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    options?: { query?: Record<string, QueryValue>; body?: unknown; auth?: boolean },
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (options?.auth !== false && this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    let body: string | undefined;
    if (options?.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await fetch(this.url(path, options?.query), {
        method,
        headers,
        body,
        cache: "no-store",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Network request failed.";
      throw new ApiError(0, message);
    }

    const text = await response.text();
    let payload: unknown;
    if (text) {
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        if (!response.ok) {
          throw new ApiError(response.status, text || response.statusText || "Request failed.");
        }
        throw new ApiError(response.status, "Response was not valid JSON.");
      }
    }

    if (!response.ok) {
      const record = asRecord(payload);
      const message = typeof record?.error === "string" ? record.error : response.statusText || "Request failed.";
      const code = typeof record?.code === "string" ? record.code : undefined;
      throw new ApiError(response.status, message, code);
    }

    return payload as T;
  }

  private url(path: string, query?: Record<string, QueryValue>): string {
    const params = new URLSearchParams();
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) params.set(key, String(value));
      }
    }
    const qs = params.toString();
    return `${this.baseUrl}${path}${qs ? `?${qs}` : ""}`;
  }
}

function taskPath(taskId: string, suffix = ""): string {
  return `/api/tasks/${encodeURIComponent(taskId)}${suffix}`;
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

function asRecord(value: unknown): { error?: unknown; code?: unknown } | null {
  if (!value || typeof value !== "object") return null;
  return value as { error?: unknown; code?: unknown };
}
