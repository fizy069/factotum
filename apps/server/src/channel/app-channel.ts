/** In-process app channel (SSE fan-out) and a registry for future transports. */
import type {
  ApprovalRecord,
  Channel,
  ChannelInboundMessage,
  ChannelOutboundEvent,
  ChatMessage,
  ReminderRecord,
  Task,
} from "@personal-assistant/shared";

export type AppChannelListener = (event: ChannelOutboundEvent) => void | Promise<void>;

type InboundHandler = (message: ChannelInboundMessage) => Promise<void>;

export class AppChannel implements Channel {
  readonly id = "app";
  readonly kind = "app" as const;

  private readonly listeners = new Map<string, Set<AppChannelListener>>();
  private readonly inboundHandlers = new Set<InboundHandler>();

  /** Registers an SSE-style listener. The returned function removes it. */
  subscribe(userId: string, listener: AppChannelListener): () => void {
    let listeners = this.listeners.get(userId);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(userId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.listeners.get(userId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(userId);
    };
  }

  async emit(userId: string, event: ChannelOutboundEvent): Promise<void> {
    const listeners = this.listeners.get(userId);
    if (!listeners || listeners.size === 0) return;
    await Promise.all(
      [...listeners].map(async (listener) => {
        try {
          await listener(event);
        } catch (error) {
          console.error("App channel listener failed", error);
        }
      }),
    );
  }

  async sendMessage(userId: string, taskId: string, message: ChatMessage): Promise<void> {
    if (message.taskId !== taskId) {
      throw new Error("Message task id does not match the channel task id.");
    }
    await this.emit(userId, { type: "message_created", message });
  }

  async sendApprovalRequest(userId: string, taskId: string, approval: ApprovalRecord): Promise<void> {
    if (approval.taskId !== taskId) {
      throw new Error("Approval task id does not match the channel task id.");
    }
    await this.emit(userId, { type: "approval_created", approval });
  }

  async sendTaskState(userId: string, task: Task): Promise<void> {
    await this.emit(userId, { type: "task_updated", task });
  }

  async sendReminder(
    userId: string,
    taskId: string,
    reminder: ReminderRecord,
    message: ChatMessage,
  ): Promise<void> {
    if (reminder.taskId !== taskId || message.taskId !== taskId) {
      throw new Error("Reminder task id does not match the channel task id.");
    }
    await this.emit(userId, { type: "reminder_fired", reminder, message });
  }

  onInbound(handler: InboundHandler): () => void {
    this.inboundHandlers.add(handler);
    return () => {
      this.inboundHandlers.delete(handler);
    };
  }

  async dispatchInbound(message: ChannelInboundMessage): Promise<void> {
    for (const handler of [...this.inboundHandlers]) {
      await handler(message);
    }
  }
}

/**
 * Registers channels so the task loop can broadcast without knowing each transport.
 * Inbound handlers attached here are also bound to channels registered later.
 */
export class ChannelHub {
  private readonly channels = new Map<string, Channel>();
  private readonly inboundHandlers = new Set<InboundHandler>();
  private readonly inboundUnsubs = new Map<Channel, Map<InboundHandler, () => void>>();

  register(channel: Channel): void {
    const existing = this.channels.get(channel.id);
    if (existing) this.detach(existing);
    this.channels.set(channel.id, channel);

    const subs = new Map<InboundHandler, () => void>();
    for (const handler of this.inboundHandlers) {
      subs.set(handler, channel.onInbound(handler));
    }
    this.inboundUnsubs.set(channel, subs);
  }

  unregister(channelId: string): void {
    const channel = this.channels.get(channelId);
    if (!channel) return;
    this.detach(channel);
    this.channels.delete(channelId);
  }

  get(channelId: string): Channel | undefined {
    return this.channels.get(channelId);
  }

  has(channelId: string): boolean {
    return this.channels.has(channelId);
  }

  list(): Channel[] {
    return [...this.channels.values()];
  }

  onInbound(handler: InboundHandler): () => void {
    this.inboundHandlers.add(handler);
    for (const channel of this.channels.values()) {
      const subs = this.inboundUnsubs.get(channel) ?? new Map<InboundHandler, () => void>();
      subs.set(handler, channel.onInbound(handler));
      this.inboundUnsubs.set(channel, subs);
    }
    return () => {
      this.inboundHandlers.delete(handler);
      for (const subs of this.inboundUnsubs.values()) {
        const unsubscribe = subs.get(handler);
        if (!unsubscribe) continue;
        unsubscribe();
        subs.delete(handler);
      }
    };
  }

  async emit(userId: string, event: ChannelOutboundEvent): Promise<void> {
    await this.broadcast((channel) => channel.emit(userId, event));
  }

  async sendMessage(userId: string, taskId: string, message: ChatMessage): Promise<void> {
    await this.broadcast((channel) => channel.sendMessage(userId, taskId, message));
  }

  async sendApprovalRequest(userId: string, taskId: string, approval: ApprovalRecord): Promise<void> {
    await this.broadcast((channel) => channel.sendApprovalRequest(userId, taskId, approval));
  }

  async sendTaskState(userId: string, task: Task): Promise<void> {
    await this.broadcast((channel) => channel.sendTaskState(userId, task));
  }

  async sendReminder(
    userId: string,
    taskId: string,
    reminder: ReminderRecord,
    message: ChatMessage,
  ): Promise<void> {
    await this.broadcast((channel) => channel.sendReminder(userId, taskId, reminder, message));
  }

  private detach(channel: Channel): void {
    const subs = this.inboundUnsubs.get(channel);
    if (!subs) return;
    for (const unsubscribe of subs.values()) unsubscribe();
    this.inboundUnsubs.delete(channel);
  }

  private async broadcast(invoke: (channel: Channel) => Promise<void>): Promise<void> {
    await Promise.all([...this.channels.values()].map((channel) => invoke(channel)));
  }
}
