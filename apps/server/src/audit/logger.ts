/** Redacts tool arguments, persists audit rows, and retries a tool once. */
import type { AuditLogEntry, AuditStatus, Channel, ChannelOutboundEvent } from "@personal-assistant/shared";
import type { AppStore } from "../db/store.js";

/**
 * Secret-bearing argument names. Bare `key` is the preference name on
 * `update_preference` and must stay visible. Compound names such as `api_key`
 * and `apiKey` still match through the `key` alternative.
 */
const SENSITIVE_KEY =
  /^(?!key$)(?=.*(?:pass|secret|token|auth|cookie|card|cvv|cvc|ssn|credential|key)).+/i;

export function redactArgs(input: unknown): Record<string, unknown> {
  if (Array.isArray(input)) {
    const redacted: Record<string, unknown> = Object.create(null);
    input.forEach((item, index) => {
      redacted[String(index)] = redactValue(item);
    });
    return redacted;
  }
  if (!isPlainObject(input)) return Object.create(null);
  return redactValue(input) as Record<string, unknown>;
}

export type ToolRunResult<T> =
  | { ok: true; value: T; attempts: number; durationMs: number }
  | { ok: false; error: Error; attempts: number; durationMs: number };

/**
 * Runs `fn` and retries once after a failure.
 * Errors with `noRetry = true` (approval gates, validation) are returned immediately.
 */
export async function runToolWithRetryOnce<T>(
  fn: (attempt: number) => Promise<T>,
): Promise<ToolRunResult<T>> {
  const started = Date.now();
  try {
    const value = await fn(1);
    return { ok: true, value, attempts: 1, durationMs: Date.now() - started };
  } catch (error) {
    const first = toError(error);
    if (isNoRetry(error)) {
      return { ok: false, error: first, attempts: 1, durationMs: Date.now() - started };
    }
    try {
      const value = await fn(2);
      return { ok: true, value, attempts: 2, durationMs: Date.now() - started };
    } catch (retryError) {
      return { ok: false, error: toError(retryError), attempts: 2, durationMs: Date.now() - started };
    }
  }
}

export interface AuditLogInput {
  userId: string;
  taskId: string;
  toolName: string;
  args?: unknown;
  resultSummary: string;
  resultData?: unknown;
  mutated?: boolean;
  approvalId?: string | null;
  status: AuditStatus;
  attempts?: number;
  durationMs?: number;
  errorMessage?: string | null;
}

export class AuditLogger {
  constructor(
    private readonly store: AppStore,
    private readonly channel: Pick<Channel, "emit">,
  ) {}

  async log(input: AuditLogInput): Promise<AuditLogEntry> {
    const entry = this.store.createAuditEntry({
      taskId: input.taskId,
      userId: input.userId,
      toolName: input.toolName,
      argsRedacted: redactArgs(input.args ?? {}),
      resultSummary: input.resultSummary,
      resultData: input.resultData,
      mutated: input.mutated ?? false,
      approvalId: input.approvalId ?? null,
      status: input.status,
      attempts: input.attempts ?? 1,
      durationMs: input.durationMs ?? 0,
      errorMessage: input.errorMessage ?? null,
    });
    const event: ChannelOutboundEvent = { type: "audit_logged", entry };
    await this.channel.emit(input.userId, event);
    return entry;
  }
}

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redactValue(item));
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) return "[binary]";
  if (!isPlainObject(value)) return value;

  const redacted: Record<string, unknown> = Object.create(null);
  for (const [key, child] of Object.entries(value)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    redacted[key] = SENSITIVE_KEY.test(key) ? "[REDACTED]" : redactValue(child);
  }
  return redacted;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNoRetry(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "noRetry" in error &&
    (error as { noRetry?: unknown }).noRetry === true
  );
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (typeof error === "string") return new Error(error);
  return new Error("Tool failed.");
}
