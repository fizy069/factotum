/** Typed CRUD over the assistant SQLite database. */
import type Database from "better-sqlite3";
import { canonicalizeApprovalPayload } from "@personal-assistant/shared";
import type {
  ApprovalAction,
  ApprovalPayload,
  ApprovalRecord,
  ApprovalStatus,
  AuditLogEntry,
  AuditStatus,
  BrowserTakeoverReason,
  BrowserTakeoverSession,
  ChatMessage,
  MessageRole,
  ReminderRecord,
  ReminderStatus,
  StoredCredentialMeta,
  Task,
  TaskDetailResponse,
  TaskState,
  UserPublic,
} from "@personal-assistant/shared";
import { decryptSecret, encryptSecret, generateId, hashApprovalPayload } from "../crypto.js";

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  createdAt: string;
}

export interface AuthSessionRecord {
  tokenHash: string;
  userId: string;
  expiresAt: string;
  createdAt: string;
}

export interface OAuthStateRecord {
  state: string;
  userId: string;
  codeVerifier: string;
  redirectTarget: string;
  expiresAt: string;
  createdAt: string;
}

/** Decrypted Google OAuth tokens for one user. */
export interface GoogleTokenRecord {
  userId: string;
  googleEmail: string;
  accessToken: string;
  refreshToken: string;
  scope: string;
  expiryDate: number;
  updatedAt: string;
}

export interface DecryptedCredential {
  id: string;
  domain: string;
  label: string;
  username: string;
  password: string;
}

export interface PushTokenRecord {
  id: string;
  userId: string;
  expoPushToken: string;
  platform: string;
  createdAt: string;
  updatedAt: string;
}

export interface SaveOAuthStateInput {
  state: string;
  userId: string;
  codeVerifier: string;
  redirectTarget: string;
  expiresAt: string;
}

export interface SaveGoogleTokensInput {
  userId: string;
  googleEmail: string;
  accessToken: string;
  refreshToken: string;
  scope: string;
  expiryDate: number;
}

export interface UpsertCredentialInput {
  userId: string;
  domain: string;
  label: string;
  username: string;
  password: string;
}

export interface CreateApprovalInput {
  userId: string;
  taskId: string;
  action: ApprovalAction;
  title: string;
  summary: string;
  payload: ApprovalPayload;
  payloadHash: string;
}

export interface ConsumeApprovalInput {
  approvalId: string;
  userId: string;
  taskId: string;
  action: string;
  payloadHash: string;
}

export interface CreateAuditInput {
  taskId: string;
  userId: string;
  toolName: string;
  argsRedacted: Record<string, unknown>;
  resultSummary: string;
  resultData?: unknown;
  mutated?: boolean;
  approvalId?: string | null;
  status: AuditStatus;
  attempts?: number;
  durationMs?: number;
  errorMessage?: string | null;
}

export interface UpsertTakeoverInput {
  id?: string;
  taskId: string;
  userId: string;
  reason: BrowserTakeoverReason;
  instruction: string;
  currentUrl: string;
  pageTitle: string;
  viewportWidth: number;
  viewportHeight: number;
}

export class AppStore {
  constructor(
    private readonly db: Database.Database,
    private readonly encryptionKey: Buffer,
  ) {
    if (encryptionKey.length !== 32) {
      throw new Error("AppStore encryption key must be 32 bytes.");
    }
  }

  createUser(input: { email: string; name: string; passwordHash: string }): UserRecord {
    const now = nowIso();
    const row = this.getRow<UserRow>(
      `INSERT INTO users (id, email, name, password_hash, created_at)
       VALUES (?, ?, ?, ?, ?)
       RETURNING *`,
      generateId("usr_"),
      normalizeEmail(input.email),
      input.name.trim(),
      input.passwordHash,
      now,
    );
    if (!row) throw new Error("Failed to create user.");
    return mapUser(row);
  }

  getUserByEmail(email: string): UserRecord | null {
    const row = this.getRow<UserRow>(`SELECT * FROM users WHERE email = ?`, normalizeEmail(email));
    return row ? mapUser(row) : null;
  }

  getUserById(id: string): UserRecord | null {
    const row = this.getRow<UserRow>(`SELECT * FROM users WHERE id = ?`, id);
    return row ? mapUser(row) : null;
  }

  getUserPublic(userId: string): UserPublic | null {
    const row = this.getRow<UserPublicRow>(
      `SELECT u.id, u.email, u.name, u.created_at, g.google_email
       FROM users u
       LEFT JOIN google_tokens g ON g.user_id = u.id
       WHERE u.id = ?`,
      userId,
    );
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      googleConnected: row.google_email !== null,
      googleEmail: row.google_email,
      createdAt: row.created_at,
    };
  }

  createAuthSession(input: { tokenHash: string; userId: string; expiresAt: string }): AuthSessionRecord {
    const createdAt = nowIso();
    const row = this.getRow<AuthSessionRow>(
      `INSERT INTO auth_sessions (token_hash, user_id, expires_at, created_at)
       VALUES (?, ?, ?, ?)
       RETURNING *`,
      input.tokenHash,
      input.userId,
      input.expiresAt,
      createdAt,
    );
    if (!row) throw new Error("Failed to create auth session.");
    return mapAuthSession(row);
  }

  getAuthSession(tokenHash: string): AuthSessionRecord | null {
    const row = this.getRow<AuthSessionRow>(
      `SELECT * FROM auth_sessions WHERE token_hash = ?`,
      tokenHash,
    );
    return row ? mapAuthSession(row) : null;
  }

  deleteAuthSession(tokenHash: string): boolean {
    return this.db.prepare(`DELETE FROM auth_sessions WHERE token_hash = ?`).run(tokenHash).changes > 0;
  }

  saveOAuthState(input: SaveOAuthStateInput): OAuthStateRecord {
    const createdAt = nowIso();
    const row = this.getRow<OAuthStateRow>(
      `INSERT INTO oauth_states (state, user_id, code_verifier, redirect_target, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(state) DO UPDATE SET
         user_id = excluded.user_id,
         code_verifier = excluded.code_verifier,
         redirect_target = excluded.redirect_target,
         expires_at = excluded.expires_at
       RETURNING *`,
      input.state,
      input.userId,
      input.codeVerifier,
      input.redirectTarget,
      input.expiresAt,
      createdAt,
    );
    if (!row) throw new Error("Failed to save OAuth state.");
    return mapOAuthState(row);
  }

  /** Deletes the state on read. Returns null when it is missing or expired. */
  consumeOAuthState(state: string): OAuthStateRecord | null {
    const consume = this.db.transaction((): OAuthStateRecord | null => {
      const row = this.getRow<OAuthStateRow>(`SELECT * FROM oauth_states WHERE state = ?`, state);
      if (!row) return null;
      this.db.prepare(`DELETE FROM oauth_states WHERE state = ?`).run(state);
      const expiresAt = Date.parse(row.expires_at);
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
      return mapOAuthState(row);
    });
    return consume.immediate();
  }

  saveGoogleTokens(input: SaveGoogleTokensInput): GoogleTokenRecord {
    if (!Number.isFinite(input.expiryDate)) {
      throw new Error("Google token expiry must be a finite number.");
    }
    const updatedAt = nowIso();
    const row = this.getRow<GoogleTokenRow>(
      `INSERT INTO google_tokens (
         user_id, google_email, access_token_enc, refresh_token_enc, scope, expiry_date, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         google_email = excluded.google_email,
         access_token_enc = excluded.access_token_enc,
         refresh_token_enc = excluded.refresh_token_enc,
         scope = excluded.scope,
         expiry_date = excluded.expiry_date,
         updated_at = excluded.updated_at
       RETURNING *`,
      input.userId,
      input.googleEmail.trim(),
      this.encrypt(input.accessToken),
      this.encrypt(input.refreshToken),
      input.scope,
      Math.trunc(input.expiryDate),
      updatedAt,
    );
    if (!row) throw new Error("Failed to save Google tokens.");
    return {
      userId: row.user_id,
      googleEmail: row.google_email,
      accessToken: input.accessToken,
      refreshToken: input.refreshToken,
      scope: row.scope,
      expiryDate: row.expiry_date,
      updatedAt: row.updated_at,
    };
  }

  getGoogleTokens(userId: string): GoogleTokenRecord | null {
    const row = this.getRow<GoogleTokenRow>(`SELECT * FROM google_tokens WHERE user_id = ?`, userId);
    if (!row) return null;
    return {
      userId: row.user_id,
      googleEmail: row.google_email,
      accessToken: this.decrypt(row.access_token_enc),
      refreshToken: this.decrypt(row.refresh_token_enc),
      scope: row.scope,
      expiryDate: row.expiry_date,
      updatedAt: row.updated_at,
    };
  }

  deleteGoogleTokens(userId: string): boolean {
    return this.db.prepare(`DELETE FROM google_tokens WHERE user_id = ?`).run(userId).changes > 0;
  }

  upsertCredential(input: UpsertCredentialInput): StoredCredentialMeta {
    const domain = normalizeDomain(input.domain);
    const label = input.label.trim();
    const username = input.username.trim();
    if (!domain || !label || !username) {
      throw new Error("Credential domain, label, and username are required.");
    }
    const now = nowIso();
    const row = this.getRow<CredentialMetaRow>(
      `INSERT INTO credentials_vault (
         id, user_id, domain, label, username_enc, username_hint, password_enc, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, domain) DO UPDATE SET
         label = excluded.label,
         username_enc = excluded.username_enc,
         username_hint = excluded.username_hint,
         password_enc = excluded.password_enc,
         updated_at = excluded.updated_at
       RETURNING id, domain, label, username_hint, created_at`,
      generateId("crd_"),
      input.userId,
      domain,
      label,
      this.encrypt(username),
      usernameHint(username),
      this.encrypt(input.password),
      now,
      now,
    );
    if (!row) throw new Error("Failed to save credential.");
    return mapCredentialMeta(row);
  }

  listCredentials(userId: string): StoredCredentialMeta[] {
    return this.getRows<CredentialMetaRow>(
      `SELECT id, domain, label, username_hint, created_at
       FROM credentials_vault
       WHERE user_id = ?
       ORDER BY domain ASC, id ASC`,
      userId,
    ).map(mapCredentialMeta);
  }

  deleteCredential(userId: string, id: string): boolean {
    return (
      this.db
        .prepare(`DELETE FROM credentials_vault WHERE id = ? AND user_id = ?`)
        .run(id, userId).changes > 0
    );
  }

  getDecryptedCredentialForDomain(userId: string, domain: string): DecryptedCredential | null {
    const normalized = normalizeDomain(domain);
    if (!normalized) return null;
    const row = this.getRow<CredentialRow>(
      `SELECT * FROM credentials_vault
       WHERE user_id = ? AND domain = ?
       ORDER BY updated_at DESC
       LIMIT 1`,
      userId,
      normalized,
    );
    if (!row) return null;
    return {
      id: row.id,
      domain: row.domain,
      label: row.label,
      username: this.decrypt(row.username_enc),
      password: this.decrypt(row.password_enc),
    };
  }

  createTask(input: { userId: string; title: string; state?: TaskState }): Task {
    const title = input.title.trim();
    if (!title) throw new Error("Task title is required.");
    const now = nowIso();
    const row = this.getRow<TaskRow>(
      `INSERT INTO tasks (id, user_id, title, state, blocked_reason, pi_session_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)
       RETURNING *`,
      generateId("tsk_"),
      input.userId,
      title,
      input.state ?? "planning",
      now,
      now,
    );
    if (!row) throw new Error("Failed to create task.");
    return mapTask(row);
  }

  getTask(userId: string, taskId: string): Task | null {
    const row = this.getRow<TaskRow>(
      `SELECT * FROM tasks WHERE id = ? AND user_id = ?`,
      taskId,
      userId,
    );
    return row ? mapTask(row) : null;
  }

  listTasks(userId: string): Task[] {
    return this.getRows<TaskRow>(
      `SELECT * FROM tasks WHERE user_id = ? ORDER BY updated_at DESC, id DESC`,
      userId,
    ).map(mapTask);
  }

  updateTaskState(taskId: string, state: TaskState, blockedReason?: string | null): Task | null {
    const reason = state === "blocked" ? (blockedReason ?? null) : null;
    const row = this.getRow<TaskRow>(
      `UPDATE tasks
       SET state = ?, blocked_reason = ?, updated_at = ?
       WHERE id = ?
       RETURNING *`,
      state,
      reason,
      nowIso(),
      taskId,
    );
    return row ? mapTask(row) : null;
  }

  updateTaskTitle(taskId: string, title: string): Task | null {
    const trimmed = title.trim();
    if (!trimmed) throw new Error("Task title is required.");
    const row = this.getRow<TaskRow>(
      `UPDATE tasks SET title = ?, updated_at = ? WHERE id = ? RETURNING *`,
      trimmed,
      nowIso(),
      taskId,
    );
    return row ? mapTask(row) : null;
  }

  updateTaskSessionPath(taskId: string, sessionPath: string | null): Task | null {
    const row = this.getRow<TaskRow>(
      `UPDATE tasks SET pi_session_path = ?, updated_at = ? WHERE id = ? RETURNING *`,
      sessionPath,
      nowIso(),
      taskId,
    );
    return row ? mapTask(row) : null;
  }

  getTaskDetail(userId: string, taskId: string): TaskDetailResponse | null {
    const read = this.db.transaction((): TaskDetailResponse | null => {
      const task = this.getTask(userId, taskId);
      if (!task) return null;
      return {
        task,
        messages: this.listMessages(taskId),
        approvals: this.listApprovalsForTask(taskId),
        auditLog: this.listAuditForTask(taskId),
        takeover: this.getActiveTakeover(taskId),
        reminders: this.listRemindersForTask(taskId),
      };
    });
    return read();
  }

  createMessage(input: {
    taskId: string;
    userId: string;
    role: MessageRole;
    content: string;
    metadata?: Record<string, unknown>;
  }): ChatMessage {
    const row = this.getRow<MessageRow>(
      `INSERT INTO messages (id, task_id, user_id, role, content, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
      generateId("msg_"),
      input.taskId,
      input.userId,
      input.role,
      input.content,
      input.metadata === undefined ? null : toJson(input.metadata),
      nowIso(),
    );
    if (!row) throw new Error("Failed to create message.");
    return mapMessage(row);
  }

  listMessages(taskId: string): ChatMessage[] {
    return this.getRows<MessageRow>(
      `SELECT * FROM messages WHERE task_id = ? ORDER BY created_at ASC, id ASC`,
      taskId,
    ).map(mapMessage);
  }

  createApproval(input: CreateApprovalInput): ApprovalRecord {
    const payloadJson = canonicalizeApprovalPayload(input.payload);
    const computedHash = hashApprovalPayload(input.payload);
    if (computedHash !== input.payloadHash) {
      throw new Error("Approval payload hash does not match payload.");
    }
    const row = this.getRow<ApprovalRow>(
      `INSERT INTO approvals (
         id, task_id, user_id, action, title, summary, payload_json, payload_hash, status,
         decision_note, audit_log_id, created_at, decided_at, executed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL, NULL)
       RETURNING *`,
      generateId("apr_"),
      input.taskId,
      input.userId,
      input.action,
      input.title,
      input.summary,
      payloadJson,
      computedHash,
      nowIso(),
    );
    if (!row) throw new Error("Failed to create approval.");
    return mapApproval(row);
  }

  getApproval(approvalId: string): ApprovalRecord | null {
    const row = this.getRow<ApprovalRow>(`SELECT * FROM approvals WHERE id = ?`, approvalId);
    return row ? mapApproval(row) : null;
  }

  listApprovalsForTask(taskId: string): ApprovalRecord[] {
    return this.getRows<ApprovalRow>(
      `SELECT * FROM approvals WHERE task_id = ? ORDER BY created_at ASC, id ASC`,
      taskId,
    ).map(mapApproval);
  }

  listPendingApprovals(userId: string): ApprovalRecord[] {
    return this.getRows<ApprovalRow>(
      `SELECT * FROM approvals
       WHERE user_id = ? AND status = 'pending'
       ORDER BY created_at ASC, id ASC`,
      userId,
    ).map(mapApproval);
  }

  decideApproval(
    approvalId: string,
    userId: string,
    status: "approved" | "rejected",
    decisionNote?: string,
  ): ApprovalRecord | null {
    const row = this.getRow<ApprovalRow>(
      `UPDATE approvals
       SET status = ?, decision_note = ?, decided_at = ?
       WHERE id = ? AND user_id = ? AND status = 'pending'
       RETURNING *`,
      status,
      decisionNote ?? null,
      nowIso(),
      approvalId,
      userId,
    );
    return row ? mapApproval(row) : null;
  }

  /**
   * Atomically checks ownership, task, action, approved status, and payload hash.
   * Sets `executed_at` as a one-time claim so a second caller cannot pass the gate.
   * Status stays `approved` until {@link markApprovalExecutionResult}.
   */
  consumeApprovedForExecution(params: ConsumeApprovalInput): ApprovalRecord | null {
    const consume = this.db.transaction((): ApprovalRecord | null => {
      const claimedAt = nowIso();
      const result = this.db
        .prepare(
          `UPDATE approvals
           SET executed_at = ?
           WHERE id = ?
             AND user_id = ?
             AND task_id = ?
             AND action = ?
             AND status = 'approved'
             AND payload_hash = ?
             AND executed_at IS NULL`,
        )
        .run(
          claimedAt,
          params.approvalId,
          params.userId,
          params.taskId,
          params.action,
          params.payloadHash,
        );
      if (result.changes !== 1) return null;
      const approval = this.getApproval(params.approvalId);
      if (!approval) throw new Error("Approved row disappeared during claim.");
      return approval;
    });
    return consume.immediate();
  }

  markApprovalExecutionResult(
    approvalId: string,
    status: "executed" | "failed",
    auditLogId?: string,
  ): ApprovalRecord | null {
    const row = this.getRow<ApprovalRow>(
      `UPDATE approvals
       SET status = ?, audit_log_id = COALESCE(?, audit_log_id), executed_at = ?
       WHERE id = ? AND status = 'approved'
       RETURNING *`,
      status,
      auditLogId ?? null,
      nowIso(),
      approvalId,
    );
    return row ? mapApproval(row) : null;
  }

  createAuditEntry(input: CreateAuditInput): AuditLogEntry {
    const row = this.getRow<AuditRow>(
      `INSERT INTO audit_log (
         id, task_id, user_id, tool_name, args_redacted_json, result_summary, result_data_json,
         mutated, approval_id, status, attempts, duration_ms, error_message, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
      generateId("aud_"),
      input.taskId,
      input.userId,
      input.toolName,
      toJson(input.argsRedacted),
      input.resultSummary,
      input.resultData === undefined ? null : toJson(input.resultData),
      input.mutated ? 1 : 0,
      input.approvalId ?? null,
      input.status,
      input.attempts ?? 1,
      input.durationMs ?? 0,
      input.errorMessage ?? null,
      nowIso(),
    );
    if (!row) throw new Error("Failed to create audit entry.");
    return mapAudit(row);
  }

  listAuditForTask(taskId: string): AuditLogEntry[] {
    return this.getRows<AuditRow>(
      `SELECT * FROM audit_log WHERE task_id = ? ORDER BY created_at ASC, id ASC`,
      taskId,
    ).map(mapAudit);
  }

  listAuditForUser(userId: string, limit = 100): AuditLogEntry[] {
    const bounded = Number.isFinite(limit) ? Math.min(Math.max(Math.floor(limit), 0), 500) : 100;
    return this.getRows<AuditRow>(
      `SELECT * FROM audit_log
       WHERE user_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      userId,
      bounded,
    ).map(mapAudit);
  }

  getAuditEntry(id: string): AuditLogEntry | null {
    const row = this.getRow<AuditRow>(`SELECT * FROM audit_log WHERE id = ?`, id);
    return row ? mapAudit(row) : null;
  }

  createReminder(input: {
    userId: string;
    taskId: string;
    message: string;
    fireAt: string;
  }): ReminderRecord {
    const row = this.getRow<ReminderRow>(
      `INSERT INTO reminders (id, task_id, user_id, message, fire_at, status, sent_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'scheduled', NULL, ?)
       RETURNING *`,
      generateId("rem_"),
      input.taskId,
      input.userId,
      input.message,
      input.fireAt,
      nowIso(),
    );
    if (!row) throw new Error("Failed to create reminder.");
    return mapReminder(row);
  }

  listRemindersForTask(taskId: string): ReminderRecord[] {
    return this.getRows<ReminderRow>(
      `SELECT * FROM reminders WHERE task_id = ? ORDER BY fire_at ASC, id ASC`,
      taskId,
    ).map(mapReminder);
  }

  listDueReminders(nowIsoValue: string): ReminderRecord[] {
    return this.getRows<ReminderRow>(
      `SELECT * FROM reminders
       WHERE status = 'scheduled' AND fire_at <= ?
       ORDER BY fire_at ASC, id ASC`,
      nowIsoValue,
    ).map(mapReminder);
  }

  /** Claims a scheduled reminder. Returns null when another worker already claimed it. */
  markReminderSent(id: string, sentAt: string): ReminderRecord | null {
    const row = this.getRow<ReminderRow>(
      `UPDATE reminders
       SET status = 'sent', sent_at = ?
       WHERE id = ? AND status = 'scheduled'
       RETURNING *`,
      sentAt,
      id,
    );
    return row ? mapReminder(row) : null;
  }

  markReminderFailed(id: string): ReminderRecord | null {
    const row = this.getRow<ReminderRow>(
      `UPDATE reminders
       SET status = 'failed', sent_at = NULL
       WHERE id = ? AND status IN ('scheduled', 'sent')
       RETURNING *`,
      id,
    );
    return row ? mapReminder(row) : null;
  }

  cancelReminder(userId: string, id: string): ReminderRecord | null {
    const row = this.getRow<ReminderRow>(
      `UPDATE reminders
       SET status = 'cancelled'
       WHERE id = ? AND user_id = ? AND status = 'scheduled'
       RETURNING *`,
      id,
      userId,
    );
    return row ? mapReminder(row) : null;
  }

  registerPushToken(userId: string, expoPushToken: string, platform: string): PushTokenRecord {
    const token = expoPushToken.trim();
    const devicePlatform = platform.trim();
    if (!token || !devicePlatform) {
      throw new Error("Expo push token and platform are required.");
    }
    const now = nowIso();
    const row = this.getRow<PushTokenRow>(
      `INSERT INTO push_tokens (id, user_id, expo_push_token, platform, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(expo_push_token) DO UPDATE SET
         user_id = excluded.user_id,
         platform = excluded.platform,
         updated_at = excluded.updated_at
       RETURNING *`,
      generateId("psh_"),
      userId,
      token,
      devicePlatform,
      now,
      now,
    );
    if (!row) throw new Error("Failed to register push token.");
    return mapPushToken(row);
  }

  /** Expo push token strings, newest registration first. */
  listPushTokens(userId: string): string[] {
    return this.getRows<PushTokenRow>(
      `SELECT * FROM push_tokens WHERE user_id = ? ORDER BY updated_at DESC, id ASC`,
      userId,
    ).map((row) => row.expo_push_token);
  }

  listPushTokenRecords(userId: string): PushTokenRecord[] {
    return this.getRows<PushTokenRow>(
      `SELECT * FROM push_tokens WHERE user_id = ? ORDER BY updated_at DESC, id ASC`,
      userId,
    ).map(mapPushToken);
  }

  deletePushToken(expoPushToken: string): boolean {
    return (
      this.db.prepare(`DELETE FROM push_tokens WHERE expo_push_token = ?`).run(expoPushToken.trim())
        .changes > 0
    );
  }

  upsertTakeover(input: UpsertTakeoverInput): BrowserTakeoverSession {
    const save = this.db.transaction((): BrowserTakeoverSession => {
      const existing = this.getRow<TakeoverRow>(
        `SELECT * FROM browser_takeovers
         WHERE task_id = ? AND active = 1
         ORDER BY updated_at DESC
         LIMIT 1`,
        input.taskId,
      );
      const now = nowIso();
      if (existing) {
        if (existing.user_id !== input.userId) {
          throw new Error("Takeover belongs to another user.");
        }
        const updated = this.getRow<TakeoverRow>(
          `UPDATE browser_takeovers
           SET reason = ?, instruction = ?, current_url = ?, page_title = ?,
               viewport_width = ?, viewport_height = ?, active = 1, updated_at = ?
           WHERE id = ?
           RETURNING *`,
          input.reason,
          input.instruction,
          input.currentUrl,
          input.pageTitle,
          Math.round(input.viewportWidth),
          Math.round(input.viewportHeight),
          now,
          existing.id,
        );
        if (!updated) throw new Error("Failed to update takeover.");
        return mapTakeover(updated);
      }

      const inserted = this.getRow<TakeoverRow>(
        `INSERT INTO browser_takeovers (
           id, task_id, user_id, active, reason, instruction, current_url, page_title,
           viewport_width, viewport_height, updated_at
         ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
        input.id?.trim() || generateId("tkv_"),
        input.taskId,
        input.userId,
        input.reason,
        input.instruction,
        input.currentUrl,
        input.pageTitle,
        Math.round(input.viewportWidth),
        Math.round(input.viewportHeight),
        now,
      );
      if (!inserted) throw new Error("Failed to create takeover.");
      return mapTakeover(inserted);
    });
    return save.immediate();
  }

  getActiveTakeover(taskId: string): BrowserTakeoverSession | null {
    const row = this.getRow<TakeoverRow>(
      `SELECT * FROM browser_takeovers
       WHERE task_id = ? AND active = 1
       ORDER BY updated_at DESC
       LIMIT 1`,
      taskId,
    );
    return row ? mapTakeover(row) : null;
  }

  deactivateTakeover(taskId: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE browser_takeovers
           SET active = 0, updated_at = ?
           WHERE task_id = ? AND active = 1`,
        )
        .run(nowIso(), taskId).changes > 0
    );
  }

  private encrypt(plaintext: string): string {
    return encryptSecret(plaintext, this.encryptionKey);
  }

  private decrypt(ciphertext: string): string {
    return decryptSecret(ciphertext, this.encryptionKey);
  }

  private getRow<T>(sql: string, ...params: unknown[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  private getRows<T>(sql: string, ...params: unknown[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  created_at: string;
}

interface UserPublicRow {
  id: string;
  email: string;
  name: string;
  created_at: string;
  google_email: string | null;
}

interface AuthSessionRow {
  token_hash: string;
  user_id: string;
  expires_at: string;
  created_at: string;
}

interface OAuthStateRow {
  state: string;
  user_id: string;
  code_verifier: string;
  redirect_target: string;
  expires_at: string;
  created_at: string;
}

interface GoogleTokenRow {
  user_id: string;
  google_email: string;
  access_token_enc: string;
  refresh_token_enc: string;
  scope: string;
  expiry_date: number;
  updated_at: string;
}

interface CredentialRow {
  id: string;
  user_id: string;
  domain: string;
  label: string;
  username_enc: string;
  username_hint: string;
  password_enc: string;
  created_at: string;
  updated_at: string;
}

interface CredentialMetaRow {
  id: string;
  domain: string;
  label: string;
  username_hint: string;
  created_at: string;
}

interface TaskRow {
  id: string;
  user_id: string;
  title: string;
  state: string;
  blocked_reason: string | null;
  pi_session_path: string | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  task_id: string;
  user_id: string;
  role: string;
  content: string;
  metadata_json: string | null;
  created_at: string;
}

interface ApprovalRow {
  id: string;
  task_id: string;
  user_id: string;
  action: string;
  title: string;
  summary: string;
  payload_json: string;
  payload_hash: string;
  status: string;
  decision_note: string | null;
  audit_log_id: string | null;
  created_at: string;
  decided_at: string | null;
  executed_at: string | null;
}

interface AuditRow {
  id: string;
  task_id: string;
  user_id: string;
  tool_name: string;
  args_redacted_json: string;
  result_summary: string;
  result_data_json: string | null;
  mutated: number;
  approval_id: string | null;
  status: string;
  attempts: number;
  duration_ms: number;
  error_message: string | null;
  created_at: string;
}

interface ReminderRow {
  id: string;
  task_id: string;
  user_id: string;
  message: string;
  fire_at: string;
  status: string;
  sent_at: string | null;
  created_at: string;
}

interface PushTokenRow {
  id: string;
  user_id: string;
  expo_push_token: string;
  platform: string;
  created_at: string;
  updated_at: string;
}

interface TakeoverRow {
  id: string;
  task_id: string;
  user_id: string;
  active: number;
  reason: string;
  instruction: string;
  current_url: string;
  page_title: string;
  viewport_width: number;
  viewport_height: number;
  updated_at: string;
}

function mapUser(row: UserRow): UserRecord {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    passwordHash: row.password_hash,
    createdAt: row.created_at,
  };
}

function mapAuthSession(row: AuthSessionRow): AuthSessionRecord {
  return {
    tokenHash: row.token_hash,
    userId: row.user_id,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

function mapOAuthState(row: OAuthStateRow): OAuthStateRecord {
  return {
    state: row.state,
    userId: row.user_id,
    codeVerifier: row.code_verifier,
    redirectTarget: row.redirect_target,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

function mapCredentialMeta(row: CredentialMetaRow): StoredCredentialMeta {
  return {
    id: row.id,
    domain: row.domain,
    label: row.label,
    usernameHint: row.username_hint,
    createdAt: row.created_at,
  };
}

function mapTask(row: TaskRow): Task {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    state: row.state as TaskState,
    blockedReason: row.blocked_reason,
    piSessionPath: row.pi_session_path,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMessage(row: MessageRow): ChatMessage {
  const metadata = parseMetadata(row.metadata_json);
  return {
    id: row.id,
    taskId: row.task_id,
    userId: row.user_id,
    role: row.role as MessageRole,
    content: row.content,
    ...(metadata ? { metadata } : {}),
    createdAt: row.created_at,
  };
}

function mapApproval(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    userId: row.user_id,
    action: row.action as ApprovalAction,
    title: row.title,
    summary: row.summary,
    payload: JSON.parse(row.payload_json) as ApprovalPayload,
    payloadHash: row.payload_hash,
    status: row.status as ApprovalStatus,
    decisionNote: row.decision_note,
    auditLogId: row.audit_log_id,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    executedAt: row.executed_at,
  };
}

function mapAudit(row: AuditRow): AuditLogEntry {
  const parsedArgs = row.args_redacted_json ? (JSON.parse(row.args_redacted_json) as unknown) : {};
  return {
    id: row.id,
    taskId: row.task_id,
    userId: row.user_id,
    toolName: row.tool_name,
    argsRedacted: isRecord(parsedArgs) ? parsedArgs : {},
    resultSummary: row.result_summary,
    resultData: row.result_data_json === null ? null : (JSON.parse(row.result_data_json) as unknown),
    mutated: row.mutated === 1,
    approvalId: row.approval_id,
    status: row.status as AuditStatus,
    attempts: row.attempts,
    durationMs: row.duration_ms,
    errorMessage: row.error_message,
    createdAt: row.created_at,
  };
}

function mapReminder(row: ReminderRow): ReminderRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    userId: row.user_id,
    message: row.message,
    fireAt: row.fire_at,
    status: row.status as ReminderStatus,
    sentAt: row.sent_at,
    createdAt: row.created_at,
  };
}

function mapPushToken(row: PushTokenRow): PushTokenRecord {
  return {
    id: row.id,
    userId: row.user_id,
    expoPushToken: row.expo_push_token,
    platform: row.platform,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTakeover(row: TakeoverRow): BrowserTakeoverSession {
  return {
    id: row.id,
    taskId: row.task_id,
    userId: row.user_id,
    active: row.active === 1,
    reason: row.reason as BrowserTakeoverReason,
    instruction: row.instruction,
    currentUrl: row.current_url,
    pageTitle: row.page_title,
    viewportWidth: row.viewport_width,
    viewportHeight: row.viewport_height,
    updatedAt: row.updated_at,
  };
}

function parseMetadata(value: string | null): Record<string, unknown> | undefined {
  if (value === null) return undefined;
  const parsed = JSON.parse(value) as unknown;
  return isRecord(parsed) ? parsed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toJson(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError("Value is not JSON-serializable.");
  }
  return serialized;
}

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function normalizeDomain(domain: string): string {
  let value = domain.trim().toLowerCase();
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  const slash = value.indexOf("/");
  if (slash >= 0) value = value.slice(0, slash);
  const colon = value.indexOf(":");
  if (colon >= 0) value = value.slice(0, colon);
  if (value.startsWith("www.")) value = value.slice(4);
  return value;
}

function usernameHint(username: string): string {
  if (username.length <= 2) return "••";
  const at = username.indexOf("@");
  const first = username[0];
  const last = username[username.length - 1];
  if (first === undefined || last === undefined) return "••";
  if (at > 1) return `${first}•••${username.slice(at)}`;
  return `${first}•••${last}`;
}
