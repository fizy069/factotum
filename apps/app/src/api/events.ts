/**
 * Live subscription to `GET /api/events`.
 * Browsers use EventSource. Runtimes without it read the fetch stream, or
 * report connected so the app can keep polling.
 */
import type { ChannelOutboundEvent } from "@personal-assistant/shared";

export type ConnectionState = "connected" | "reconnecting" | "offline";

const CHANNEL_EVENT_TYPES: ReadonlySet<string> = new Set([
  "task_updated",
  "message_created",
  "assistant_delta",
  "approval_created",
  "approval_updated",
  "audit_logged",
  "takeover_updated",
  "reminder_fired",
]);

const INITIAL_RETRY_MS = 1000;
const MAX_RETRY_MS = 15_000;

/**
 * Subscribe to server events for one signed-in user.
 * The returned function closes the stream and stops reconnecting.
 */
export function subscribeToEvents(
  baseUrl: string,
  token: string,
  onEvent: (ev: ChannelOutboundEvent) => void,
  onState?: (state: ConnectionState) => void,
): () => void {
  if (!token.trim() || !baseUrl.trim()) {
    onState?.("offline");
    return () => {};
  }

  const url = `${stripTrailingSlashes(baseUrl)}/api/events?token=${encodeURIComponent(token)}`;
  if (typeof EventSource !== "undefined") {
    return subscribeWithEventSource(url, onEvent, onState);
  }
  return subscribeWithFetch(url, token, onEvent, onState);
}

function subscribeWithEventSource(
  url: string,
  onEvent: (ev: ChannelOutboundEvent) => void,
  onState?: (state: ConnectionState) => void,
): () => void {
  const source = new EventSource(url);
  onState?.("reconnecting");

  source.onopen = () => {
    onState?.("connected");
  };

  source.onmessage = (message: MessageEvent<string>) => {
    const event = parseChannelEvent(message.data);
    if (event) onEvent(event);
  };

  source.onerror = () => {
    if (source.readyState === EventSource.CLOSED) {
      onState?.("offline");
      return;
    }
    onState?.(browserOffline() ? "offline" : "reconnecting");
  };

  return () => {
    source.close();
  };
}

function subscribeWithFetch(
  url: string,
  token: string,
  onEvent: (ev: ChannelOutboundEvent) => void,
  onState?: (state: ConnectionState) => void,
): () => void {
  let stopped = false;
  let attempt = 0;
  let unsupported = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;

  const stop = (): void => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    controller?.abort();
  };

  const schedule = (): void => {
    if (stopped || unsupported) return;
    onState?.(browserOffline() ? "offline" : "reconnecting");
    const delay = Math.min(MAX_RETRY_MS, INITIAL_RETRY_MS * 2 ** attempt) + Math.floor(Math.random() * 250);
    attempt += 1;
    timer = setTimeout(() => {
      void run();
    }, delay);
  };

  const run = async (): Promise<void> => {
    if (stopped) return;
    onState?.(browserOffline() ? "offline" : "reconnecting");
    controller = typeof AbortController === "undefined" ? undefined : new AbortController();

    try {
      const response = await fetch(url, {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          Authorization: `Bearer ${token}`,
          "Cache-Control": "no-cache",
        },
        cache: "no-store",
        signal: controller?.signal,
      });
      if (stopped) return;

      if (response.status === 401 || response.status === 403) {
        onState?.("offline");
        return;
      }
      if (!response.ok) {
        schedule();
        return;
      }

      const body = response.body;
      if (!body || typeof body.getReader !== "function") {
        unsupported = true;
        onState?.("connected");
        controller?.abort();
        return;
      }

      let reader: ReadableStreamDefaultReader<Uint8Array>;
      try {
        reader = body.getReader();
      } catch {
        unsupported = true;
        onState?.("connected");
        controller?.abort();
        return;
      }

      attempt = 0;
      onState?.("connected");
      const decoder = new TextDecoder();
      let buffer = "";
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        buffer = drainSseBuffer(buffer, onEvent);
      }
      if (!stopped) schedule();
    } catch (error) {
      if (stopped || unsupported || isAbortError(error)) return;
      schedule();
    }
  };

  void run();
  return stop;
}

function drainSseBuffer(buffer: string, onEvent: (ev: ChannelOutboundEvent) => void): string {
  const frames = buffer.split("\n\n");
  const remainder = frames.pop() ?? "";
  for (const frame of frames) {
    const data = sseData(frame);
    if (!data) continue;
    const event = parseChannelEvent(data);
    if (event) onEvent(event);
  }
  return remainder;
}

function sseData(frame: string): string | null {
  const lines: string[] = [];
  for (const line of frame.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("data:")) lines.push(line.slice(5).replace(/^ /, ""));
  }
  if (lines.length === 0) return null;
  return lines.join("\n");
}

function parseChannelEvent(raw: string): ChannelOutboundEvent | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || !("type" in parsed)) return null;
    const type = (parsed as { type?: unknown }).type;
    if (typeof type !== "string" || !CHANNEL_EVENT_TYPES.has(type)) return null;
    return parsed as ChannelOutboundEvent;
  } catch {
    return null;
  }
}

function browserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}
