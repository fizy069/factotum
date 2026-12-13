/** Expo Push API client used to deliver reminder notifications. */

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const EXPO_PUSH_CHUNK_SIZE = 100;
const EXPO_PUSH_TOKEN_PATTERN = /^(ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/;

export interface ExpoPushMessage {
  to: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  sound?: "default";
}

export interface ExpoPushResult {
  sent: number;
  failed: number;
  invalidTokens: string[];
  errors: string[];
}

export interface ExpoPushServiceOptions {
  accessToken?: string;
  fetchImpl?: typeof fetch;
  onInvalidToken?: (token: string) => void;
}

export interface ExpoPushPayload {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

export function isValidExpoPushToken(token: string): boolean {
  return EXPO_PUSH_TOKEN_PATTERN.test(token);
}

/**
 * Sends notification batches to the Expo push service.
 * Network and HTTP failures are reported on {@link ExpoPushResult} and do not throw.
 */
export class ExpoPushService {
  private readonly accessToken: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly onInvalidToken: ((token: string) => void) | undefined;

  constructor(options: ExpoPushServiceOptions = {}) {
    this.accessToken = options.accessToken;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onInvalidToken = options.onInvalidToken;
  }

  async send(tokens: string[], payload: ExpoPushPayload): Promise<ExpoPushResult> {
    const result: ExpoPushResult = {
      sent: 0,
      failed: 0,
      invalidTokens: [],
      errors: [],
    };
    const validTokens = tokens.filter((token) => isValidExpoPushToken(token));

    for (let offset = 0; offset < validTokens.length; offset += EXPO_PUSH_CHUNK_SIZE) {
      const chunk = validTokens.slice(offset, offset + EXPO_PUSH_CHUNK_SIZE);
      await this.sendChunk(chunk, payload, result);
    }

    return result;
  }

  private async sendChunk(
    tokens: string[],
    payload: ExpoPushPayload,
    result: ExpoPushResult,
  ): Promise<void> {
    const messages = tokens.map((token) => toPushMessage(token, payload));

    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
        "Content-Type": "application/json",
      };
      if (this.accessToken) {
        headers.Authorization = `Bearer ${this.accessToken}`;
      }

      const response = await this.fetchImpl(EXPO_PUSH_URL, {
        method: "POST",
        headers,
        body: JSON.stringify(messages),
      });
      const body = await readJsonBody(response);
      this.recordResponse(tokens, response.ok, response.status, body, result);
    } catch (error) {
      result.failed += tokens.length;
      result.errors.push(errorMessage(error));
    }
  }

  private recordResponse(
    tokens: string[],
    ok: boolean,
    status: number,
    body: unknown,
    result: ExpoPushResult,
  ): void {
    const requestErrors = readRequestErrors(body);
    result.errors.push(...requestErrors);

    const tickets = readTickets(body);
    if (tickets) {
      this.recordTickets(tokens, tickets, result);
      return;
    }

    result.failed += tokens.length;
    if (requestErrors.length === 0) {
      result.errors.push(ok ? "Push response missing tickets" : `Push request failed (${status})`);
    }
  }

  private recordTickets(tokens: string[], tickets: unknown[], result: ExpoPushResult): void {
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token === undefined) continue;

      const ticket = tickets[index];
      if (!isRecord(ticket)) {
        result.failed += 1;
        result.errors.push("Missing push ticket");
        continue;
      }

      if (ticket.status === "ok") {
        result.sent += 1;
        continue;
      }

      result.failed += 1;
      result.errors.push(ticketErrorMessage(ticket));

      const details = isRecord(ticket.details) ? ticket.details : undefined;
      if (details?.error === "DeviceNotRegistered") {
        result.invalidTokens.push(token);
        try {
          this.onInvalidToken?.(token);
        } catch (error) {
          result.errors.push(errorMessage(error));
        }
      }
    }
  }
}

function toPushMessage(token: string, payload: ExpoPushPayload): ExpoPushMessage {
  const message: ExpoPushMessage = {
    to: token,
    title: payload.title,
    body: payload.body,
    sound: "default",
  };
  if (payload.data !== undefined) {
    message.data = payload.data;
  }
  return message;
}

async function readJsonBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) return null;
  return JSON.parse(text) as unknown;
}

function readRequestErrors(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body.errors)) return [];

  const messages: string[] = [];
  for (const entry of body.errors) {
    if (typeof entry === "string") {
      messages.push(entry);
      continue;
    }
    if (!isRecord(entry)) continue;
    if (typeof entry.message === "string" && entry.message.length > 0) {
      messages.push(entry.message);
    } else if (typeof entry.code === "string" && entry.code.length > 0) {
      messages.push(entry.code);
    }
  }
  return messages;
}

function readTickets(body: unknown): unknown[] | null {
  if (!isRecord(body) || !("data" in body)) return null;
  const { data } = body;
  if (Array.isArray(data)) return data;
  if (isRecord(data) && (data.status === "ok" || data.status === "error")) return [data];
  return null;
}

function ticketErrorMessage(ticket: Record<string, unknown>): string {
  if (typeof ticket.message === "string" && ticket.message.length > 0) return ticket.message;
  const details = isRecord(ticket.details) ? ticket.details : undefined;
  if (typeof details?.error === "string" && details.error.length > 0) return details.error;
  return "Push ticket failed";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return String(error);
}
