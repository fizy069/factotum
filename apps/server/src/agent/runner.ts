/** Task loop over a Pi agent session and the approval gate. */
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
  ApprovalRecord,
  AuditLogEntry,
  Channel,
  ChannelInboundMessage,
  ChatMessage,
  MessageRole,
  Task,
} from "@personal-assistant/shared";
import type { AuditLogger } from "../audit/logger.js";
import type { ApprovalService } from "../approvals/service.js";
import type { BrowserManager } from "../browser/manager.js";
import type { ServerConfig } from "../config.js";
import type { AppStore } from "../db/store.js";
import type { CalendarClient } from "../google/calendar.js";
import type { GmailClient } from "../google/gmail.js";
import { GoogleApiError, GoogleAuthError } from "../google/types.js";
import type { PreferencesStore } from "../memory/preferences.js";
import type { ReminderScheduler } from "../reminders/scheduler.js";
import { ApprovedActionExecutor, PAYMENT_REFUSAL_MESSAGE } from "./executor.js";
import { OLLAMA_PROVIDER_ID, registerOllamaProvider } from "./ollama.js";
import { buildSystemPrompt } from "./system-prompt.js";
import { createTaskTools, type TaskToolContext } from "./tools.js";

export interface PiSessionHandle {
  prompt(text: string): Promise<void>;
  subscribe(listener: (event: any) => void): () => void;
  getLastAssistantText(): string | undefined;
  getSessionFile(): string | undefined;
  compact?(customInstructions?: string): Promise<unknown>;
  dispose(): void;
}

export type PiSessionFactory = (params: {
  userId: string;
  taskId: string;
  sessionPath: string | null;
  sessionDir: string;
  systemPrompt: string;
  tools: ToolDefinition[];
}) => Promise<PiSessionHandle>;

export interface TaskAgentRunnerDeps {
  config: ServerConfig;
  store: AppStore;
  channel: Channel;
  approvalService: ApprovalService;
  auditLogger: AuditLogger;
  preferencesStore: PreferencesStore;
  gmail: GmailClient;
  calendar: CalendarClient;
  browser: BrowserManager;
  reminders: ReminderScheduler;
  sessionFactory?: PiSessionFactory;
}

const PROVIDER_API_KEY_ENV: Record<string, readonly string[]> = {
  anthropic: ["ANTHROPIC_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  groq: ["GROQ_API_KEY"],
  xai: ["XAI_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  together: ["TOGETHER_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"],
  huggingface: ["HF_TOKEN"],
};

export function createDefaultPiSessionFactory(config: ServerConfig): PiSessionFactory {
  let runtimePromise: Promise<ModelRuntime> | undefined;

  const getRuntime = (): Promise<ModelRuntime> => {
    if (!runtimePromise) {
      const agentDir = path.join(config.dataDir, "pi-agent");
      // Ollama is keyless. Keep its Pi credential file in the server data dir so a
      // missing ~/.pi directory cannot fail the request.
      if (config.piProvider === OLLAMA_PROVIDER_ID) mkdirSync(agentDir, { recursive: true });
      runtimePromise = ModelRuntime.create({
        allowModelNetwork: false,
        ...(config.piProvider === OLLAMA_PROVIDER_ID
          ? { authPath: path.join(agentDir, "auth.json"), modelsPath: null }
          : {}),
      })
        .then(async (runtime) => {
          if (config.piProvider === OLLAMA_PROVIDER_ID) {
            await registerOllamaProvider(runtime, {
              baseUrl: config.ollamaBaseUrl,
              modelId: config.piModel,
              apiKey: apiKeyFromEnv(OLLAMA_PROVIDER_ID),
            });
            return runtime;
          }
          const apiKey = apiKeyFromEnv(config.piProvider);
          if (apiKey) await runtime.setRuntimeApiKey(config.piProvider, apiKey);
          return runtime;
        })
        .catch((error: unknown) => {
          runtimePromise = undefined;
          throw error;
        });
    }
    return runtimePromise;
  };

  return async (params) => {
    const runtime = await getRuntime();
    const model = runtime.getModel(config.piProvider, config.piModel);
    if (!model) {
      const hint =
        config.piProvider === OLLAMA_PROVIDER_ID
          ? `Pull it with \`ollama pull ${config.piModel}\` and retry.`
          : "Set PI_PROVIDER and PI_MODEL to a model in the Pi catalog.";
      throw new Error(`Pi model "${config.piProvider}/${config.piModel}" is not available. ${hint}`);
    }
    if (!runtime.hasConfiguredAuth(config.piProvider)) {
      const auth = await runtime.getAuth(config.piProvider).catch(() => undefined);
      if (!auth) {
        throw new Error(
          `No API key is configured for Pi provider "${config.piProvider}". Set its API key in the environment (for example ANTHROPIC_API_KEY) and retry.`,
        );
      }
    }

    const cwd = path.join(config.dataDir, "pi-workspace");
    const agentDir = path.join(config.dataDir, "pi-agent");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(params.sessionDir, { recursive: true });

    const sessionManager =
      params.sessionPath && existsSync(params.sessionPath)
        ? SessionManager.open(params.sessionPath, params.sessionDir, cwd)
        : SessionManager.create(cwd, params.sessionDir);

    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => params.systemPrompt,
    });

    const { session } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime: runtime,
      model,
      noTools: "all",
      customTools: params.tools,
      resourceLoader,
      sessionManager,
    });

    return {
      prompt: (text) => session.prompt(text),
      subscribe: (listener) => session.subscribe(listener),
      getLastAssistantText: () => session.getLastAssistantText(),
      getSessionFile: () => sessionManager.getSessionFile(),
      compact: (customInstructions) => session.compact(customInstructions),
      dispose: () => {
        session.dispose();
      },
    };
  };
}

export class TaskAgentRunner {
  private readonly sessionFactory: PiSessionFactory;
  private readonly executor: ApprovedActionExecutor;
  private readonly turnTails = new Map<string, Promise<void>>();
  private readonly turnBlocked = new Map<string, string>();
  private readonly turnWaiting = new Map<string, string>();
  private inboundUnsubscribe: (() => void) | undefined;

  constructor(private readonly deps: TaskAgentRunnerDeps) {
    this.sessionFactory = deps.sessionFactory ?? createDefaultPiSessionFactory(deps.config);
    this.executor = new ApprovedActionExecutor({
      approvalService: deps.approvalService,
      auditLogger: deps.auditLogger,
      gmail: deps.gmail,
      calendar: deps.calendar,
      store: deps.store,
    });
    this.bindChannel();
  }

  /**
   * Receives messages from every Channel implementation, including ones registered later on a hub.
   * Returns the function that removes this handler.
   */
  bindChannel(): () => void {
    if (!this.inboundUnsubscribe) {
      this.inboundUnsubscribe = this.deps.channel.onInbound((message) => this.handleInboundChannelMessage(message));
    }
    const unsubscribe = this.inboundUnsubscribe;
    return () => {
      unsubscribe();
      if (this.inboundUnsubscribe === unsubscribe) this.inboundUnsubscribe = undefined;
    };
  }

  async startTask(params: {
    userId: string;
    text: string;
    title?: string;
  }): Promise<{ task: Task; userMessage: ChatMessage }> {
    const text = requireText(params.text);
    const task = this.deps.store.createTask({
      userId: params.userId,
      title: params.title?.trim() || titleFromText(text),
      state: "planning",
    });
    const userMessage = this.deps.store.createMessage({
      taskId: task.id,
      userId: params.userId,
      role: "user",
      content: text,
    });
    await this.deps.channel.sendTaskState(params.userId, task);
    await this.deps.channel.sendMessage(params.userId, task.id, userMessage);
    this.kickTurn(params.userId, task.id, text);
    return { task, userMessage };
  }

  async sendMessageToTask(params: {
    userId: string;
    taskId: string;
    text: string;
  }): Promise<{ task: Task; userMessage: ChatMessage }> {
    const task = this.requireTask(params.userId, params.taskId);
    const text = requireText(params.text);
    const userMessage = await this.postMessage(params.userId, task.id, "user", text);
    this.kickTurn(params.userId, task.id, text);
    return { task, userMessage };
  }

  async handleInboundChannelMessage(message: ChannelInboundMessage): Promise<void> {
    if (message.taskId) {
      await this.sendMessageToTask({
        userId: message.userId,
        taskId: message.taskId,
        text: message.text,
      });
      return;
    }
    await this.startTask({ userId: message.userId, text: message.text });
  }

  async handleApprovalDecision(params: {
    userId: string;
    approvalId: string;
    decision: "approved" | "rejected";
    note?: string;
  }): Promise<{ approval: ApprovalRecord; auditEntry?: AuditLogEntry; task: Task }> {
    const approval = await this.deps.approvalService.decide(params);
    this.requireTask(params.userId, approval.taskId);
    return this.enqueue(approval.taskId, () => this.finishApprovalDecision(params, approval));
  }

  private async finishApprovalDecision(
    params: {
      userId: string;
      approvalId: string;
      decision: "approved" | "rejected";
      note?: string;
    },
    approval: ApprovalRecord,
  ): Promise<{ approval: ApprovalRecord; auditEntry?: AuditLogEntry; task: Task }> {
    let auditEntry: AuditLogEntry | undefined;
    const task = this.requireTask(params.userId, approval.taskId);

    if (params.decision === "approved") {
      try {
        const executed = await this.executor.executeApproved(approval);
        auditEntry = executed.auditEntry;
        await this.postMessage(
          params.userId,
          approval.taskId,
          "assistant",
          confirmationText(approval, auditEntry.id),
          { approvalId: approval.id, auditId: auditEntry.id },
        );
      } catch (error) {
        const message = errorMessage(error);
        const action = userActionForFailure(error);
        const reason = `Couldn't complete this step: "${message}". ${action}`;
        const blocked = await this.setTaskState(params.userId, approval.taskId, "blocked", reason);
        await this.postMessage(
          params.userId,
          approval.taskId,
          "assistant",
          `I could not finish that approved action. "${message}". ${action}`,
          { approvalId: approval.id },
        );
        const updated = this.deps.store.getApproval(approval.id);
        if (updated?.auditLogId) {
          auditEntry = this.deps.store.getAuditEntry(updated.auditLogId) ?? undefined;
        }
        const latest = await this.publishApproval(params.userId, approval.id);
        return {
          approval: updated ?? latest ?? approval,
          ...(auditEntry ? { auditEntry } : {}),
          task: blocked ?? task,
        };
      }
      const latest = await this.publishApproval(params.userId, approval.id);
      const settled = await this.settleIdle(params.userId, approval.taskId);
      return {
        approval: latest ?? approval,
        ...(auditEntry ? { auditEntry } : {}),
        task: settled ?? task,
      };
    }

    const note = params.note?.trim();
    const declined = note
      ? `Declined "${approval.title}" and did not apply it. Note: ${note}`
      : `Declined "${approval.title}" and did not apply it.`;
    await this.postMessage(params.userId, approval.taskId, "assistant", declined, { approvalId: approval.id });
    const settled = await this.settleIdle(params.userId, approval.taskId);
    return { approval, task: settled ?? task };
  }

  async handleTakeoverCompleted(params: {
    userId: string;
    taskId: string;
    note?: string;
  }): Promise<{ task: Task }> {
    this.requireTask(params.userId, params.taskId);
    const prepared = await this.enqueue(params.taskId, async () => {
      const snapshot = await this.deps.browser.completeTakeover(params.userId, params.taskId);
      return this.prepareTakeoverContinuation(params, snapshot);
    });
    this.kickTurn(params.userId, params.taskId, prepared.prompt);
    return { task: prepared.task };
  }

  private async prepareTakeoverContinuation(
    params: { userId: string; taskId: string; note?: string },
    snapshot: Awaited<ReturnType<BrowserManager["completeTakeover"]>>,
  ): Promise<{ task: Task; prompt: string }> {
    const note = params.note?.trim();
    const lines = [
      "Browser takeover finished.",
      `Page: ${snapshot.title || "Untitled"}`,
      `URL: ${snapshot.url}`,
    ];
    if (note) lines.push(`Note: ${note}`);
    await this.postMessage(params.userId, params.taskId, "system", lines.join("\n"));
    const running = (await this.setTaskState(params.userId, params.taskId, "running")) ?? this.requireTask(params.userId, params.taskId);
    const prompt = [
      "The user finished the browser takeover and handed the page back.",
      `URL: ${snapshot.url}`,
      `Title: ${snapshot.title}`,
      note ? `User note: ${note}` : "",
      snapshot.pricesFound.length > 0 ? `Prices found: ${snapshot.pricesFound.join(", ")}` : "",
      snapshot.timesFound.length > 0 ? `Times found: ${snapshot.timesFound.join(", ")}` : "",
      "Visible text excerpt:",
      clip(snapshot.textExcerpt, 2000),
      "Continue the task from this page. If payment or a final confirmation is still required, stop and hand the browser back. Do not pay or submit a booking confirmation.",
    ]
      .filter((line) => line.length > 0)
      .join("\n");
    return { task: running, prompt };
  }

  async compactTaskSession(userId: string, taskId: string): Promise<void> {
    this.requireTask(userId, taskId);
    await this.enqueue(taskId, async () => {
      const session = await this.openSession(userId, taskId);
      try {
        if (session.compact) await session.compact();
        this.rememberSessionPath(userId, taskId, session.getSessionFile());
      } finally {
        session.dispose();
      }
    });
  }

  waitForTaskIdle(taskId: string): Promise<void> {
    return this.turnTails.get(taskId) ?? Promise.resolve();
  }

  private kickTurn(userId: string, taskId: string, text: string): void {
    void this.enqueue(taskId, () => this.runTurn(userId, taskId, text)).catch((error: unknown) => {
      console.error("Task turn failed", error);
    });
  }

  private enqueue<T>(taskId: string, job: () => Promise<T>): Promise<T> {
    const previous = this.turnTails.get(taskId) ?? Promise.resolve();
    const run = previous.then(job, job);
    this.turnTails.set(
      taskId,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  private async runTurn(userId: string, taskId: string, text: string): Promise<void> {
    this.turnBlocked.delete(taskId);
    this.turnWaiting.delete(taskId);
    const existing = this.deps.store.getTask(userId, taskId);
    if (!existing) return;

    await this.setTaskState(userId, taskId, "running");
    let session: PiSessionHandle | undefined;
    const assistantTexts: string[] = [];
    try {
      session = await this.openSession(userId, taskId);
      const unsubscribe = session.subscribe((event) => {
        this.collectSessionEvent(userId, taskId, event, assistantTexts);
      });
      try {
        await session.prompt(text);
      } finally {
        unsubscribe();
        try {
          await this.storeAssistantTexts(userId, taskId, assistantTexts, session.getLastAssistantText());
          this.rememberSessionPath(userId, taskId, session.getSessionFile());
        } catch (persistError) {
          console.error("Failed to persist turn output", persistError);
        }
      }
    } catch (error) {
      const message = errorMessage(error);
      const action = userActionForFailure(error);
      this.turnBlocked.set(taskId, `Couldn't complete this step: "${message}". ${action}`);
      await this.postMessage(userId, taskId, "assistant", `I stopped because this failed: "${message}". ${action}`);
    } finally {
      if (session) {
        try {
          session.dispose();
        } catch (error) {
          console.error("Failed to dispose Pi session", error);
        }
      }
      await this.settleAfterTurn(userId, taskId);
    }
  }

  private collectSessionEvent(userId: string, taskId: string, event: any, assistantTexts: string[]): void {
    if (!isRecord(event)) return;
    if (event.type === "message_update") {
      const assistantEvent = event.assistantMessageEvent;
      if (
        isRecord(assistantEvent) &&
        assistantEvent.type === "text_delta" &&
        typeof assistantEvent.delta === "string" &&
        assistantEvent.delta.length > 0
      ) {
        void this.deps.channel
          .emit(userId, { type: "assistant_delta", taskId, delta: assistantEvent.delta })
          .catch((error: unknown) => {
            console.error("Failed to emit assistant delta", error);
          });
      }
      return;
    }
    if (event.type !== "message_end") return;
    const text = assistantText(event.message);
    if (!text || assistantTexts.at(-1) === text) return;
    assistantTexts.push(text);
  }

  private async storeAssistantTexts(
    userId: string,
    taskId: string,
    assistantTexts: string[],
    fallback: string | undefined,
  ): Promise<void> {
    const texts = assistantTexts.length > 0 ? assistantTexts : fallback?.trim() ? [fallback.trim()] : [];
    for (const text of texts) {
      await this.postMessage(userId, taskId, "assistant", text);
    }
  }

  private async openSession(userId: string, taskId: string): Promise<PiSessionHandle> {
    const task = this.requireTask(userId, taskId);
    const user = this.deps.store.getUserPublic(userId);
    const preferences = await this.deps.preferencesStore.read(userId);
    const systemPrompt = buildSystemPrompt({
      nowIso: new Date().toISOString(),
      userName: user?.name?.trim() || "there",
      googleConnected: user?.googleConnected ?? false,
      googleEmail: user?.googleEmail ?? null,
      preferencesMarkdown: preferences.content,
    });
    return this.sessionFactory({
      userId,
      taskId,
      sessionPath: task.piSessionPath,
      sessionDir: sessionDirFor(this.deps.config, userId),
      systemPrompt,
      tools: createTaskTools(this.toolContext(userId, taskId)),
    });
  }

  private toolContext(userId: string, taskId: string): TaskToolContext {
    return {
      userId,
      taskId,
      store: this.deps.store,
      approvalService: this.deps.approvalService,
      auditLogger: this.deps.auditLogger,
      preferencesStore: this.deps.preferencesStore,
      gmail: this.deps.gmail,
      calendar: this.deps.calendar,
      browser: this.deps.browser,
      reminders: this.deps.reminders,
      markBlocked: async (reason) => {
        this.turnWaiting.delete(taskId);
        this.turnBlocked.set(taskId, reason);
        await this.setTaskState(userId, taskId, "blocked", reason);
      },
      markWaitingForUser: async (reason) => {
        if (this.turnBlocked.has(taskId)) return;
        const current = this.deps.store.getTask(userId, taskId);
        if (!current || current.state === "blocked") return;
        this.turnWaiting.set(taskId, reason);
        if (current.state !== "waiting_for_you") {
          await this.setTaskState(userId, taskId, "waiting_for_you");
        }
      },
    };
  }

  private async settleAfterTurn(userId: string, taskId: string): Promise<void> {
    const blocked = this.turnBlocked.get(taskId);
    if (blocked) {
      this.turnBlocked.delete(taskId);
      this.turnWaiting.delete(taskId);
      await this.setTaskState(userId, taskId, "blocked", blocked);
      return;
    }
    const waiting = this.turnWaiting.get(taskId);
    this.turnWaiting.delete(taskId);
    if (waiting) {
      const task = this.deps.store.getTask(userId, taskId);
      if (task && task.state !== "blocked" && task.state !== "waiting_for_you") {
        await this.setTaskState(userId, taskId, "waiting_for_you");
      }
      return;
    }
    await this.settleIdle(userId, taskId);
  }

  private async settleIdle(userId: string, taskId: string): Promise<Task | null> {
    const task = this.deps.store.getTask(userId, taskId);
    if (!task || task.state === "blocked") return task;
    const pending = this.deps.store.listApprovalsForTask(taskId).some((item) => item.status === "pending");
    const takeover = this.deps.store.getActiveTakeover(taskId);
    if (pending || takeover) {
      if (task.state === "waiting_for_you") return task;
      return this.setTaskState(userId, taskId, "waiting_for_you");
    }
    if (task.state === "done") return task;
    return this.setTaskState(userId, taskId, "done");
  }

  private async publishApproval(userId: string, approvalId: string): Promise<ApprovalRecord | null> {
    const approval = this.deps.store.getApproval(approvalId);
    if (approval) await this.deps.channel.emit(userId, { type: "approval_updated", approval });
    return approval;
  }

  private rememberSessionPath(userId: string, taskId: string, sessionFile: string | undefined): void {
    if (!sessionFile) return;
    const task = this.deps.store.getTask(userId, taskId);
    if (task?.piSessionPath === sessionFile) return;
    const updated = this.deps.store.updateTaskSessionPath(taskId, sessionFile);
    if (!updated) return;
    void this.deps.channel.sendTaskState(userId, updated).catch((error: unknown) => {
      console.error("Failed to emit session path update", error);
    });
  }

  private requireTask(userId: string, taskId: string): Task {
    const task = this.deps.store.getTask(userId, taskId);
    if (!task) throw new Error("Task not found.");
    return task;
  }

  private async setTaskState(
    userId: string,
    taskId: string,
    state: Task["state"],
    blockedReason?: string | null,
  ): Promise<Task | null> {
    const task = this.deps.store.updateTaskState(taskId, state, blockedReason);
    if (task) await this.deps.channel.sendTaskState(userId, task);
    return task;
  }

  private async postMessage(
    userId: string,
    taskId: string,
    role: MessageRole,
    content: string,
    metadata?: Record<string, unknown>,
  ): Promise<ChatMessage> {
    const message = this.deps.store.createMessage({
      taskId,
      userId,
      role,
      content,
      ...(metadata ? { metadata } : {}),
    });
    await this.deps.channel.sendMessage(userId, taskId, message);
    return message;
  }
}

function sessionDirFor(config: ServerConfig, userId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(userId)) throw new Error("Invalid user id.");
  return path.join(config.dataDir, "pi-sessions", userId);
}

function titleFromText(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0] ?? "";
  const compact = line.replace(/\s+/g, " ").trim();
  if (!compact) return "New task";
  return compact.length > 80 ? `${compact.slice(0, 77)}...` : compact;
}

function requireText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Message text is required.");
  return trimmed;
}

function confirmationText(approval: ApprovalRecord, auditId: string): string {
  const cite = `[audit:${auditId}]`;
  switch (approval.action) {
    case "gmail_send_email":
      return `Sent email to ${emailRecipients(approval)}. ${cite}`;
    case "calendar_create_event":
      return `Created calendar event ${eventLabel(approval)}. ${cite}`;
    case "calendar_update_event":
      return `Updated calendar event ${eventLabel(approval)}. ${cite}`;
    case "calendar_delete_event":
      return `Deleted calendar event ${eventLabel(approval)}. ${cite}`;
    case "browser_submit_confirmation":
      return `Confirmed the browser handoff for ${payloadString(approval, "siteName") || "the site"}. ${cite}`;
    case "delete_resource":
      return `Deleted ${payloadString(approval, "description") || payloadString(approval, "resourceType") || "the resource"}. ${cite}`;
    default: {
      const unexpected: never = approval.action;
      return `Finished ${String(unexpected)}. ${cite}`;
    }
  }
}

function emailRecipients(approval: ApprovalRecord): string {
  if (!isRecord(approval.payload) || !Array.isArray(approval.payload.to)) return "the recipient";
  const recipients = approval.payload.to.filter((item): item is string => typeof item === "string" && item.length > 0);
  return recipients.length > 0 ? recipients.join(", ") : "the recipient";
}

function eventLabel(approval: ApprovalRecord): string {
  return (
    payloadString(approval, "summary") ||
    payloadString(approval, "originalSummary") ||
    payloadString(approval, "eventId") ||
    "the event"
  );
}

function payloadString(approval: ApprovalRecord, key: string): string {
  if (!isRecord(approval.payload)) return "";
  const value = approval.payload[key];
  return typeof value === "string" ? value.trim() : "";
}

function userActionForFailure(error: unknown): string {
  if (errorMessage(error) === PAYMENT_REFUSAL_MESSAGE) {
    return "Complete the payment yourself in the browser takeover view.";
  }
  if (requiresReconnect(error)) return "Reconnect Google in Settings, then ask me to retry.";
  const message = errorMessage(error);
  if (/ollama/i.test(message)) {
    return "Start Ollama, pull the configured model, and send the message again.";
  }
  if (/api key/i.test(message) || /PI_PROVIDER|PI_MODEL|not available/i.test(message)) {
    return "Set the provider API key and model, then send the message again.";
  }
  return "Reply with the one change to make, or ask me to retry.";
}

function requiresReconnect(error: unknown): boolean {
  return (error instanceof GoogleAuthError || error instanceof GoogleApiError) && error.requiresReconnect === true;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return "The request failed.";
}

function assistantText(message: unknown): string | undefined {
  if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
  const text = message.content
    .filter((block): block is { type: "text"; text: string } => isRecord(block) && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function apiKeyFromEnv(provider: string): string | undefined {
  const names = PROVIDER_API_KEY_ENV[provider] ?? [`${provider.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}_API_KEY`];
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}
