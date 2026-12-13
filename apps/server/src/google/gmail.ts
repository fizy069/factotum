/**
 * Gmail read, draft, and approved-send client.
 * The raw MIME body is the approved text, base64-encoded so it cannot inject headers.
 */
import { Buffer } from "node:buffer";
import type { SendEmailApprovalPayload } from "@personal-assistant/shared";
import type { GoogleOAuthService } from "./oauth.js";
import {
  createGoogleApiError,
  expectJsonRecord,
  isJsonRecord,
  jsonString,
  type FetchLike,
  type GmailAttachment,
  type GmailDraftResult,
  type GmailMessageDetail,
  type GmailSendResult,
  type GmailThreadDetail,
  type GmailThreadSummary,
} from "./types.js";

const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";
const METADATA_HEADERS = ["Subject", "From", "To", "Date"] as const;

interface MimeCollected {
  plain: string[];
  html: string[];
  attachments: GmailAttachment[];
}

interface RawMessageInput {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
}

export class GmailClient {
  constructor(
    private readonly oauth: GoogleOAuthService,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  /**
   * Search threads and load Subject, From, To, and Date so the caller can act without a second hop.
   */
  async searchThreads(userId: string, query: string, maxResults = 10): Promise<GmailThreadSummary[]> {
    const limit = clampInt(maxResults, 1, 500, 10);
    const url = new URL(`${GMAIL_API}/threads`);
    url.searchParams.set("q", query);
    url.searchParams.set("maxResults", String(limit));
    const listed = await this.getJson(userId, url);
    const ids = (Array.isArray(listed.threads) ? listed.threads : [])
      .map((thread) => (isJsonRecord(thread) ? jsonString(thread.id) : ""))
      .filter((id) => id.length > 0);
    return mapLimit(ids, 8, (id) => this.fetchThreadSummary(userId, id));
  }

  async getThread(userId: string, threadId: string): Promise<GmailThreadDetail> {
    if (!threadId.trim()) {
      throw createGoogleApiError(400, "invalid_thread", "threadId is required");
    }
    const url = new URL(`${GMAIL_API}/threads/${encodeURIComponent(threadId)}`);
    url.searchParams.set("format", "full");
    return toThreadDetail(await this.getJson(userId, url));
  }

  async createDraft(
    userId: string,
    params: {
      to: string[];
      cc?: string[];
      bcc?: string[];
      subject: string;
      body: string;
      threadId?: string;
    },
  ): Promise<GmailDraftResult> {
    const raw = encodeRawMessage(buildRawMessage(params));
    const message: { raw: string; threadId?: string } = { raw };
    if (params.threadId?.trim()) message.threadId = params.threadId.trim();
    const record = await this.sendJson(userId, "POST", `${GMAIL_API}/drafts`, { message });
    const messageRecord = isJsonRecord(record.message) ? record.message : null;
    const draftId = jsonString(record.id);
    const messageId = messageRecord ? jsonString(messageRecord.id) : "";
    const threadId = (messageRecord ? jsonString(messageRecord.threadId) : "") || message.threadId || "";
    if (!draftId || !messageId) {
      throw createGoogleApiError(502, "invalid_draft_response", "Gmail draft response was missing ids");
    }
    return { draftId, messageId, threadId };
  }

  /**
   * Send the approved payload as a new raw MIME message.
   * Building the message from `payload` (instead of `drafts.send`) keeps the delivered
   * body equal to the approved text even if the Gmail draft was edited elsewhere.
   * When `payload.draftId` is set, that draft is deleted after a successful send.
   * The caller must enforce the approval gate before invoking this method.
   */
  async sendApprovedEmail(userId: string, payload: SendEmailApprovalPayload): Promise<GmailSendResult> {
    const raw = encodeRawMessage(buildRawMessage(payload));
    const body: { raw: string; threadId?: string } = { raw };
    if (payload.threadId?.trim()) body.threadId = payload.threadId.trim();
    const record = await this.sendJson(userId, "POST", `${GMAIL_API}/messages/send`, body);
    const messageId = jsonString(record.id);
    if (!messageId) {
      throw createGoogleApiError(502, "invalid_send_response", "Gmail send response was missing a message id");
    }
    const result: GmailSendResult = {
      messageId,
      threadId: jsonString(record.threadId) || body.threadId || "",
      labelIds: stringList(record.labelIds),
    };
    if (payload.draftId?.trim()) {
      await this.deleteDraftBestEffort(userId, payload.draftId.trim());
    }
    return result;
  }

  private async fetchThreadSummary(userId: string, threadId: string): Promise<GmailThreadSummary> {
    const url = new URL(`${GMAIL_API}/threads/${encodeURIComponent(threadId)}`);
    url.searchParams.set("format", "metadata");
    for (const name of METADATA_HEADERS) url.searchParams.append("metadataHeaders", name);
    return toThreadSummary(await this.getJson(userId, url));
  }

  private async deleteDraftBestEffort(userId: string, draftId: string): Promise<void> {
    try {
      await this.oauth.authorizedJson(
        userId,
        `${GMAIL_API}/drafts/${encodeURIComponent(draftId)}`,
        { method: "DELETE" },
        this.fetchImpl,
      );
    } catch {
      // The approved message is already sent. A leftover draft is not a send failure.
    }
  }

  private async getJson(userId: string, url: URL): Promise<Record<string, unknown>> {
    return expectJsonRecord(await this.oauth.authorizedJson(userId, url.toString(), undefined, this.fetchImpl));
  }

  private async sendJson(
    userId: string,
    method: "POST" | "PATCH",
    url: string,
    body: unknown,
  ): Promise<Record<string, unknown>> {
    return expectJsonRecord(
      await this.oauth.authorizedJson(
        userId,
        url,
        {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        this.fetchImpl,
      ),
    );
  }
}

function toThreadSummary(record: Record<string, unknown>): GmailThreadSummary {
  const messages = messageRecords(record);
  const headers = messages.map((message) => headerMap(messagePayload(message)?.headers));
  const latest = messages.at(-1);
  const latestHeaders = headers.at(-1);
  return {
    id: jsonString(record.id),
    historyId: jsonString(record.historyId),
    snippet: jsonString(record.snippet) || (latest ? jsonString(latest.snippet) : ""),
    subject: firstHeader(headers, "subject"),
    from: latestHeaders?.get("from") ?? "",
    to: latestHeaders?.get("to") ?? "",
    date: latestHeaders?.get("date") || (latest ? internalDate(latest) : ""),
    messageCount: messages.length,
    labelIds: latest ? stringList(latest.labelIds) : [],
  };
}

function toThreadDetail(record: Record<string, unknown>): GmailThreadDetail {
  const messages = messageRecords(record).map(toMessageDetail);
  const snippet = jsonString(record.snippet) || messages.find((message) => message.snippet)?.snippet || "";
  return {
    id: jsonString(record.id),
    historyId: jsonString(record.historyId),
    snippet,
    messages,
  };
}

function toMessageDetail(message: Record<string, unknown>): GmailMessageDetail {
  const payload = messagePayload(message);
  const headers = headerMap(payload?.headers);
  const collected: MimeCollected = { plain: [], html: [], attachments: [] };
  if (payload) collectMime(payload, collected);
  const plain = collected.plain.map((part) => part.trim()).filter((part) => part.length > 0).join("\n\n");
  const html = collected.html.map((part) => htmlToText(part)).filter((part) => part.length > 0).join("\n\n");
  return {
    id: jsonString(message.id),
    threadId: jsonString(message.threadId),
    historyId: jsonString(message.historyId),
    labelIds: stringList(message.labelIds),
    snippet: jsonString(message.snippet),
    subject: headers.get("subject") ?? "",
    from: headers.get("from") ?? "",
    to: headers.get("to") ?? "",
    cc: headers.get("cc") ?? "",
    date: headers.get("date") || internalDate(message),
    internetMessageId: headers.get("message-id") ?? "",
    bodyText: plain || html,
    attachments: collected.attachments,
  };
}

function collectMime(part: Record<string, unknown>, collected: MimeCollected): void {
  const mimeType = jsonString(part.mimeType) || "application/octet-stream";
  const baseMime = mimeType.split(";")[0]?.trim().toLowerCase() || "application/octet-stream";
  const filename = jsonString(part.filename).trim();
  const body = isJsonRecord(part.body) ? part.body : null;
  const attachmentId = body ? jsonString(body.attachmentId) : "";
  const sizeBytes = body && typeof body.size === "number" && Number.isFinite(body.size) ? body.size : 0;
  const data = body ? jsonString(body.data) : "";
  if (filename || attachmentId) {
    collected.attachments.push({
      filename: filename || "attachment",
      mimeType: baseMime,
      sizeBytes,
      ...(attachmentId ? { attachmentId } : {}),
    });
  } else if (data && baseMime === "text/plain") {
    collected.plain.push(decodeBase64Url(data, charsetOf(part, mimeType)));
  } else if (data && baseMime === "text/html") {
    collected.html.push(decodeBase64Url(data, charsetOf(part, mimeType)));
  }
  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      if (isJsonRecord(child)) collectMime(child, collected);
    }
  }
}

function encodeRawMessage(mime: string): string {
  return Buffer.from(mime, "utf8").toString("base64url");
}

function buildRawMessage(params: RawMessageInput): string {
  if (params.to.length === 0) {
    throw createGoogleApiError(400, "invalid_recipient", "At least one recipient is required");
  }
  const lines = [`To: ${formatAddressList(params.to)}`];
  if (params.cc && params.cc.length > 0) lines.push(`Cc: ${formatAddressList(params.cc)}`);
  if (params.bcc && params.bcc.length > 0) lines.push(`Bcc: ${formatAddressList(params.bcc)}`);
  lines.push(headerLine("Subject", params.subject));
  lines.push("MIME-Version: 1.0");
  lines.push('Content-Type: text/plain; charset="UTF-8"');
  lines.push("Content-Transfer-Encoding: base64");
  const encodedBody = wrapBase64(Buffer.from(params.body, "utf8"));
  return `${lines.join("\r\n")}\r\n\r\n${encodedBody}${encodedBody ? "\r\n" : ""}`;
}

function formatAddressList(addresses: readonly string[]): string {
  return addresses.map(formatMailbox).join(", ");
}

function formatMailbox(raw: string): string {
  const clean = sanitizeHeaderValue(raw);
  const angled = /^(.*)<([^<>]+)>$/.exec(clean);
  if (angled) {
    const display = (angled[1] ?? "").trim();
    const email = (angled[2] ?? "").trim();
    assertEmailAddress(email);
    if (!display) return email;
    return `${formatDisplayName(display)} <${email}>`;
  }
  assertEmailAddress(clean);
  return clean;
}

function formatDisplayName(name: string): string {
  if (isAsciiPrintable(name)) {
    return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return encodeRfc2047(name, false);
}

function headerLine(name: string, value: string): string {
  const safe = sanitizeHeaderValue(value);
  const encoded = isAsciiPrintable(safe) ? safe : encodeRfc2047(safe, true);
  return `${name}: ${encoded}`;
}

function assertEmailAddress(email: string): void {
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(email)) {
    throw createGoogleApiError(400, "invalid_recipient", "Recipient address is invalid");
  }
}

/** Drop CR, LF, and other controls so a subject or address cannot inject another header. */
function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F\u2028\u2029]+/g, " ").trim();
}

function isAsciiPrintable(value: string): boolean {
  return /^[\x20-\x7E]*$/.test(value);
}

function encodeRfc2047(value: string, fold: boolean): string {
  const bytes = Buffer.from(value, "utf8");
  const words: string[] = [];
  const chunkSize = 45;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    words.push(`=?UTF-8?B?${chunk.toString("base64")}?=`);
  }
  return words.join(fold ? "\r\n " : " ");
}

function wrapBase64(value: Buffer): string {
  const encoded = value.toString("base64");
  const lines: string[] = [];
  for (let offset = 0; offset < encoded.length; offset += 76) {
    lines.push(encoded.slice(offset, offset + 76));
  }
  return lines.join("\r\n");
}

function messageRecords(thread: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(thread.messages)) return [];
  return thread.messages.filter(isJsonRecord);
}

function messagePayload(message: Record<string, unknown>): Record<string, unknown> | null {
  return isJsonRecord(message.payload) ? message.payload : null;
}

function headerMap(value: unknown): Map<string, string> {
  const headers = new Map<string, string>();
  if (!Array.isArray(value)) return headers;
  for (const item of value) {
    if (!isJsonRecord(item)) continue;
    const name = jsonString(item.name).toLowerCase();
    if (!name || headers.has(name)) continue;
    headers.set(name, jsonString(item.value));
  }
  return headers;
}

function firstHeader(headers: ReadonlyArray<Map<string, string>>, name: string): string {
  for (const map of headers) {
    const value = map.get(name);
    if (value) return value;
  }
  return "";
}

function internalDate(message: Record<string, unknown>): string {
  const raw = jsonString(message.internalDate);
  if (!/^\d+$/.test(raw)) return "";
  const ms = Number(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
}

function charsetOf(part: Record<string, unknown>, mimeType: string): string {
  const headers = headerMap(part.headers);
  const contentType = headers.get("content-type") || mimeType;
  const match = /charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType);
  return match?.[1]?.trim() || "utf-8";
}

function decodeBase64Url(data: string, charset: string): string {
  const bytes = Buffer.from(data, "base64url");
  try {
    return new TextDecoder(charset).decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    return new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
  }
}

function htmlToText(html: string): string {
  const withoutBlocks = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  const withBreaks = withoutBlocks
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|h[1-6]|li|blockquote|table)>/gi, "\n")
    .replace(/<\/(td|th)>/gi, " ")
    .replace(/<li\b[^>]*>/gi, "- ");
  const stripped = withBreaks.replace(/<[^>]+>/g, "");
  return decodeHtmlEntities(stripped)
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_match, digits: string) => codePointToChar(Number(digits)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => codePointToChar(Number.parseInt(hex, 16)))
    .replace(/&amp;/gi, "&");
}

function codePointToChar(code: number): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return "";
  if (code >= 0xd800 && code <= 0xdfff) return "";
  return String.fromCodePoint(code);
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  const size = Math.max(1, limit);
  for (let offset = 0; offset < items.length; offset += size) {
    const batch = items.slice(offset, offset + size);
    results.push(...(await Promise.all(batch.map((item) => mapper(item)))));
  }
  return results;
}
