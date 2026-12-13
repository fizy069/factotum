/** Claims due reminders, writes them into the task chat, and sends a push. */

import type { Channel, ChatMessage, ReminderRecord } from "@personal-assistant/shared";
import type { ExpoPushPayload, ExpoPushService } from "./push.js";

const DEFAULT_INTERVAL_MS = 15_000;

export interface CreateReminderInput {
  userId: string;
  taskId: string;
  message: string;
  fireAt: string;
}

export interface CreateReminderMessageInput {
  taskId: string;
  userId: string;
  role: "reminder";
  content: string;
  metadata?: Record<string, unknown>;
}

/**
 * Persistence port for reminders. Sync on purpose so it binds to a
 * better-sqlite3 `AppStore` and to in-memory fakes in tests.
 */
export interface ReminderStore {
  createReminder(input: CreateReminderInput): ReminderRecord;
  listDueReminders(nowIso: string): ReminderRecord[];
  markReminderSent(id: string, sentAt: string): ReminderRecord | null;
  markReminderFailed(id: string): void;
  listPushTokens(userId: string): string[];
  createMessage(input: CreateReminderMessageInput): ChatMessage;
}

export interface ScheduleReminderInput {
  userId: string;
  taskId: string;
  message: string;
  fireAtIso: string;
}

export interface ProcessDueResult {
  processed: number;
  failed: number;
}

export interface ReminderSchedulerDeps {
  store: ReminderStore;
  channel: Channel;
  pushService: ExpoPushService;
  /** Delay between ticks. Defaults to 15 seconds. */
  intervalMs?: number;
}

type DeliveryOutcome = "processed" | "failed" | "skipped";

export class ReminderScheduler {
  private readonly store: ReminderStore;
  private readonly channel: Channel;
  private readonly pushService: ExpoPushService;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private processing = false;

  constructor(deps: ReminderSchedulerDeps) {
    this.store = deps.store;
    this.channel = deps.channel;
    this.pushService = deps.pushService;
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  /**
   * Validates `fireAtIso`, stores it as a UTC ISO timestamp, and returns the record.
   * Throws if `fireAtIso` is not a parseable date string.
   */
  schedule(input: ScheduleReminderInput): ReminderRecord {
    const fireAtMs = Date.parse(input.fireAtIso);
    if (Number.isNaN(fireAtMs)) {
      throw new Error(`Invalid fireAtIso: ${input.fireAtIso}`);
    }

    return this.store.createReminder({
      userId: input.userId,
      taskId: input.taskId,
      message: input.message,
      fireAt: new Date(fireAtMs).toISOString(),
    });
  }

  /**
   * Delivers every reminder that is still scheduled and due at `now`.
   * Each reminder is claimed with `markReminderSent` before delivery so overlapping
   * ticks cannot send it twice. A `null` claim is skipped.
   */
  async processDueNow(now: Date = new Date()): Promise<ProcessDueResult> {
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const due = this.store
      .listDueReminders(nowIso)
      .filter((reminder) => isDue(reminder, nowMs));

    let processed = 0;
    let failed = 0;
    for (const reminder of due) {
      const outcome = await this.deliver(reminder, nowIso);
      if (outcome === "processed") processed += 1;
      else if (outcome === "failed") failed += 1;
    }

    return { processed, failed };
  }

  /** Starts a non-overlapping poll. The timer is unref'd so tests can exit. */
  start(): void {
    if (this.timer !== null) return;

    const timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    this.timer = timer;
  }

  stop(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      await this.processDueNow();
    } catch (error) {
      console.error("Reminder scheduler tick failed", error);
    } finally {
      this.processing = false;
    }
  }

  private async deliver(reminder: ReminderRecord, sentAt: string): Promise<DeliveryOutcome> {
    let sentReminder: ReminderRecord | null;
    try {
      sentReminder = this.store.markReminderSent(reminder.id, sentAt);
    } catch {
      return "failed";
    }
    if (sentReminder === null) return "skipped";

    try {
      const chatMessage = this.store.createMessage({
        taskId: reminder.taskId,
        userId: reminder.userId,
        role: "reminder",
        content: `Reminder: ${reminder.message}`,
        metadata: {
          reminderId: reminder.id,
          fireAt: reminder.fireAt,
        },
      });
      await this.channel.sendReminder(
        reminder.userId,
        reminder.taskId,
        sentReminder,
        chatMessage,
      );

      const tokens = this.store.listPushTokens(reminder.userId);
      if (tokens.length > 0) {
        const payload: ExpoPushPayload = {
          title: "Reminder",
          body: reminder.message,
          data: {
            taskId: reminder.taskId,
            reminderId: reminder.id,
          },
        };
        await this.pushService.send(tokens, payload);
      }
      return "processed";
    } catch {
      try {
        this.store.markReminderFailed(reminder.id);
      } catch {
        // The reminder is already counted as failed.
      }
      return "failed";
    }
  }
}

function isDue(reminder: ReminderRecord, nowMs: number): boolean {
  if (reminder.status !== "scheduled") return false;
  const fireAtMs = Date.parse(reminder.fireAt);
  return !Number.isNaN(fireAtMs) && fireAtMs <= nowMs;
}
