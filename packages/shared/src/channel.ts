/**
 * Channel contract shared by the server and clients.
 * Only `app` is implemented in v1; the other kinds document future transports.
 */
import type {
  ApprovalRecord,
  AuditLogEntry,
  BrowserTakeoverSession,
  ChatMessage,
  ReminderRecord,
  Task,
} from "./types.js";

export type ChannelKind = "app" | "whatsapp" | "imessage" | "sms" | "voice";

export interface ChannelInboundMessage {
  channelId: string;
  userId: string;
  taskId?: string;
  text: string;
  receivedAt: string;
  metadata?: Record<string, unknown>;
}

export type ChannelOutboundEvent =
  | { type: "task_updated"; task: Task }
  | { type: "message_created"; message: ChatMessage }
  | { type: "assistant_delta"; taskId: string; delta: string }
  | { type: "approval_created"; approval: ApprovalRecord }
  | { type: "approval_updated"; approval: ApprovalRecord }
  | { type: "audit_logged"; entry: AuditLogEntry }
  | { type: "takeover_updated"; takeover: BrowserTakeoverSession }
  | { type: "reminder_fired"; reminder: ReminderRecord; message: ChatMessage };

export interface Channel {
  readonly id: string;
  readonly kind: ChannelKind;
  emit(userId: string, event: ChannelOutboundEvent): Promise<void>;
  sendMessage(userId: string, taskId: string, message: ChatMessage): Promise<void>;
  sendApprovalRequest(userId: string, taskId: string, approval: ApprovalRecord): Promise<void>;
  sendTaskState(userId: string, task: Task): Promise<void>;
  sendReminder(
    userId: string,
    taskId: string,
    reminder: ReminderRecord,
    message: ChatMessage,
  ): Promise<void>;
  onInbound(handler: (msg: ChannelInboundMessage) => Promise<void>): () => void;
}
