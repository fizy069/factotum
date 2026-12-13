/** Hard gate between a proposed side effect and its execution. */
import { isApprovalRequiredAction } from "@personal-assistant/shared";
import type {
  ApprovalAction,
  ApprovalPayload,
  ApprovalRecord,
  Channel,
} from "@personal-assistant/shared";
import { hashApprovalPayload } from "../crypto.js";
import type { AppStore } from "../db/store.js";

export class ApprovalRequiredError extends Error {
  readonly noRetry = true;
  readonly code = "APPROVAL_REQUIRED";

  constructor(message = "This action requires an approved matching payload before it can run.") {
    super(message);
    this.name = "ApprovalRequiredError";
  }
}

export interface ProposeApprovalInput {
  userId: string;
  taskId: string;
  action: ApprovalAction;
  title: string;
  summary: string;
  payload: ApprovalPayload;
}

export interface DecideApprovalInput {
  userId: string;
  approvalId: string;
  decision: "approved" | "rejected";
  note?: string;
}

export interface ExecuteApprovedInput<T> {
  userId: string;
  taskId: string;
  approvalId: string | null | undefined;
  action: ApprovalAction;
  payload: ApprovalPayload;
  execute: () => Promise<T>;
}

export class ApprovalService {
  constructor(
    private readonly store: AppStore,
    private readonly channel: Pick<Channel, "emit">,
  ) {}

  async propose(input: ProposeApprovalInput): Promise<ApprovalRecord> {
    if (!isApprovalRequiredAction(input.action)) {
      throw new Error(`Action is not approval-gated: ${input.action}`);
    }
    const task = this.store.getTask(input.userId, input.taskId);
    if (!task) throw new Error("Task not found.");

    const payloadHash = hashApprovalPayload(input.payload);
    const approval = this.store.createApproval({
      userId: input.userId,
      taskId: input.taskId,
      action: input.action,
      title: input.title,
      summary: input.summary,
      payload: input.payload,
      payloadHash,
    });
    await this.channel.emit(input.userId, { type: "approval_created", approval });

    const updated = this.store.updateTaskState(input.taskId, "waiting_for_you");
    if (updated) {
      await this.channel.emit(input.userId, { type: "task_updated", task: updated });
    }
    return approval;
  }

  async decide(input: DecideApprovalInput): Promise<ApprovalRecord> {
    const approval = this.store.decideApproval(
      input.approvalId,
      input.userId,
      input.decision,
      input.note,
    );
    if (!approval) {
      throw new Error("Approval is not pending or does not belong to this user.");
    }
    await this.channel.emit(input.userId, { type: "approval_updated", approval });
    return approval;
  }

  /**
   * Refuses to run `execute` unless `approvalId` points at an approved row
   * for this user, task, action, and exact payload hash.
   */
  async requireApprovedAndExecute<T>(
    input: ExecuteApprovedInput<T>,
  ): Promise<{ approval: ApprovalRecord; result: T }> {
    const approvalId = input.approvalId?.trim() ?? "";
    if (!approvalId) {
      throw new ApprovalRequiredError("Approval id is required before this action can run.");
    }

    const payloadHash = hashApprovalPayload(input.payload);
    const claimed = this.store.consumeApprovedForExecution({
      approvalId,
      userId: input.userId,
      taskId: input.taskId,
      action: input.action,
      payloadHash,
    });
    if (!claimed) {
      throw new ApprovalRequiredError("No approved matching approval is available for this action.");
    }

    let result: T;
    try {
      result = await input.execute();
    } catch (error) {
      try {
        const failed = this.store.markApprovalExecutionResult(approvalId, "failed");
        if (failed) {
          await this.channel.emit(input.userId, { type: "approval_updated", approval: failed });
        }
      } catch (recordError) {
        console.error("Failed to record approval execution failure", recordError);
      }
      throw error;
    }

    const approval = this.store.markApprovalExecutionResult(approvalId, "executed");
    if (!approval) {
      throw new Error("Approved action could not be marked executed.");
    }
    await this.channel.emit(input.userId, { type: "approval_updated", approval });
    return { approval, result };
  }
}
