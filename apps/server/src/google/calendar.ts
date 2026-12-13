/**
 * Google Calendar reads, conflict checks, free-window search, and approved mutations.
 */
import type {
  CalendarCreateApprovalPayload,
  CalendarDeleteApprovalPayload,
  CalendarUpdateApprovalPayload,
} from "@personal-assistant/shared";
import type { GoogleOAuthService } from "./oauth.js";
import {
  createGoogleApiError,
  expectJsonRecord,
  GoogleApiError,
  isJsonRecord,
  jsonString,
  type CalendarConflict,
  type CalendarDeleteResult,
  type CalendarEventItem,
  type CalendarMutationResult,
  type FetchLike,
  type ProposedTimeSlot,
} from "./types.js";

const CALENDAR_API = "https://www.googleapis.com/calendar/v3/calendars";
const MAX_CALENDAR_PAGES = 20;

interface Interval {
  start: number;
  end: number;
}

interface EventWrite {
  summary?: string;
  description?: string;
  location?: string;
  startIso?: string;
  endIso?: string;
  attendees?: string[];
  timeZone?: string;
}

export class CalendarClient {
  constructor(
    private readonly oauth: GoogleOAuthService,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  async listEvents(
    userId: string,
    params: { timeMin: string; timeMax: string; calendarId?: string; timeZone?: string },
  ): Promise<CalendarEventItem[]> {
    if (!params.timeMin || !params.timeMax) {
      throw createGoogleApiError(400, "invalid_time_range", "timeMin and timeMax are required");
    }
    const calendarId = params.calendarId?.trim() || "primary";
    const events: CalendarEventItem[] = [];
    let pageToken = "";
    for (let page = 0; page < MAX_CALENDAR_PAGES; page += 1) {
      const url = new URL(`${CALENDAR_API}/${encodeURIComponent(calendarId)}/events`);
      url.searchParams.set("singleEvents", "true");
      url.searchParams.set("orderBy", "startTime");
      url.searchParams.set("timeMin", params.timeMin);
      url.searchParams.set("timeMax", params.timeMax);
      url.searchParams.set("maxResults", "250");
      if (params.timeZone?.trim()) url.searchParams.set("timeZone", params.timeZone.trim());
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const record = await this.getJson(userId, url);
      const items = Array.isArray(record.items) ? record.items : [];
      for (const item of items) {
        if (isJsonRecord(item)) events.push(toEventItem(item, calendarId, params.timeZone));
      }
      pageToken = jsonString(record.nextPageToken);
      if (!pageToken) return events;
    }
    throw new GoogleApiError("Calendar returned too many events for one window", {
      status: 413,
      code: "calendar_page_limit",
      noRetry: true,
    });
  }

  /**
   * Pairs of non-cancelled, busy, timed events whose half-open `[start, end)` ranges overlap.
   * All-day events are omitted here; free-slot search still treats them as busy.
   */
  detectConflicts(events: CalendarEventItem[]): CalendarConflict[] {
    const conflicts: CalendarConflict[] = [];
    for (let left = 0; left < events.length; left += 1) {
      const eventA = events[left];
      if (!eventA || !isBusyTimed(eventA)) continue;
      const intervalA = timedInterval(eventA);
      if (!intervalA) continue;
      for (let right = left + 1; right < events.length; right += 1) {
        const eventB = events[right];
        if (!eventB || !isBusyTimed(eventB)) continue;
        if (eventA.id && eventA.id === eventB.id) continue;
        const intervalB = timedInterval(eventB);
        if (!intervalB) continue;
        const overlap = overlapOf(intervalA, intervalB);
        if (!overlap) continue;
        const [first, second] = orderPair(eventA, eventB, intervalA, intervalB);
        conflicts.push({
          eventA: first,
          eventB: second,
          overlapStartIso: new Date(overlap.start).toISOString(),
          overlapEndIso: new Date(overlap.end).toISOString(),
          overlapMinutes: roundMinutes(overlap.end - overlap.start),
        });
      }
    }
    return conflicts;
  }

  /**
   * Open intervals inside the window that are at least `durationMinutes` long
   * and do not overlap a busy event, including busy all-day events.
   */
  proposeFreeSlots(
    events: CalendarEventItem[],
    options: { windowStartIso: string; windowEndIso: string; durationMinutes: number; maxSlots?: number },
  ): ProposedTimeSlot[] {
    const windowStart = Date.parse(options.windowStartIso);
    const windowEnd = Date.parse(options.windowEndIso);
    const durationMs = options.durationMinutes * 60_000;
    if (!Number.isFinite(windowStart) || !Number.isFinite(windowEnd) || windowEnd <= windowStart) return [];
    if (!Number.isFinite(durationMs) || durationMs <= 0) return [];
    if (options.maxSlots !== undefined && (!Number.isFinite(options.maxSlots) || options.maxSlots <= 0)) {
      return [];
    }
    const limit = options.maxSlots ?? Number.POSITIVE_INFINITY;

    const busy = events
      .filter(isBusy)
      .map(blockingInterval)
      .filter((interval): interval is Interval => interval !== null)
      .map((interval) => ({
        start: Math.max(interval.start, windowStart),
        end: Math.min(interval.end, windowEnd),
      }))
      .filter((interval) => interval.end > interval.start);
    const merged = mergeIntervals(busy);

    const slots: ProposedTimeSlot[] = [];
    let cursor = windowStart;
    for (const block of merged) {
      if (block.start - cursor >= durationMs) {
        slots.push(toSlot(cursor, block.start));
        if (slots.length >= limit) return slots;
      }
      if (block.end > cursor) cursor = block.end;
    }
    if (slots.length < limit && windowEnd - cursor >= durationMs) {
      slots.push(toSlot(cursor, windowEnd));
    }
    return slots;
  }

  async createApprovedEvent(
    userId: string,
    payload: CalendarCreateApprovalPayload,
  ): Promise<CalendarMutationResult> {
    const calendarId = requireId(payload.calendarId, "calendarId");
    if (!payload.startIso || !payload.endIso) {
      throw createGoogleApiError(400, "invalid_event_time", "Event start and end are required");
    }
    const record = await this.sendJson(
      userId,
      "POST",
      `${CALENDAR_API}/${encodeURIComponent(calendarId)}/events`,
      eventWriteBody(payload),
    );
    return toMutationResult(record, calendarId, payload);
  }

  async updateApprovedEvent(
    userId: string,
    payload: CalendarUpdateApprovalPayload,
  ): Promise<CalendarMutationResult> {
    const calendarId = requireId(payload.calendarId, "calendarId");
    const eventId = requireId(payload.eventId, "eventId");
    const body = eventWriteBody(payload);
    if (Object.keys(body).length === 0) {
      throw createGoogleApiError(400, "empty_event_patch", "Calendar update did not include any fields");
    }
    const record = await this.sendJson(
      userId,
      "PATCH",
      `${CALENDAR_API}/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
      body,
    );
    return toMutationResult(record, calendarId, payload);
  }

  async deleteApprovedEvent(
    userId: string,
    payload: CalendarDeleteApprovalPayload,
  ): Promise<CalendarDeleteResult> {
    const calendarId = requireId(payload.calendarId, "calendarId");
    const eventId = requireId(payload.eventId, "eventId");
    await this.oauth.authorizedJson(
      userId,
      `${CALENDAR_API}/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
      { method: "DELETE" },
      this.fetchImpl,
    );
    return { deleted: true, eventId, calendarId };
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

function toEventItem(
  record: Record<string, unknown>,
  calendarId: string,
  queryTimeZone?: string,
): CalendarEventItem {
  const start = isJsonRecord(record.start) ? record.start : {};
  const end = isJsonRecord(record.end) ? record.end : {};
  const startDateTime = jsonString(start.dateTime);
  const startDate = jsonString(start.date);
  const endDateTime = jsonString(end.dateTime);
  const endDate = jsonString(end.date);
  const allDay = !startDateTime && startDate.length > 0;
  const timeZone = jsonString(start.timeZone) || jsonString(end.timeZone) || queryTimeZone?.trim() || "";
  const description = jsonString(record.description);
  const location = jsonString(record.location);
  const htmlLink = jsonString(record.htmlLink);
  const transparency = jsonString(record.transparency);
  const attendees = attendeeEmails(record.attendees);
  return {
    id: jsonString(record.id),
    calendarId,
    summary: jsonString(record.summary) || "(No title)",
    ...(description ? { description } : {}),
    ...(location ? { location } : {}),
    startIso: allDay ? startDate : startDateTime,
    endIso: allDay ? endDate : endDateTime,
    allDay,
    status: jsonString(record.status) || "confirmed",
    ...(transparency ? { transparency } : {}),
    ...(htmlLink ? { htmlLink } : {}),
    ...(attendees ? { attendees } : {}),
    ...(timeZone ? { timeZone } : {}),
  };
}

function toMutationResult(
  record: Record<string, unknown>,
  calendarId: string,
  fallback: { summary?: string; startIso?: string; endIso?: string },
): CalendarMutationResult {
  const event = toEventItem(record, calendarId);
  if (!event.id) {
    throw createGoogleApiError(502, "invalid_event_response", "Calendar response was missing an event id");
  }
  return {
    eventId: event.id,
    calendarId,
    summary: event.summary === "(No title)" && fallback.summary ? fallback.summary : event.summary,
    ...(event.htmlLink ? { htmlLink: event.htmlLink } : {}),
    startIso: event.startIso || fallback.startIso || "",
    endIso: event.endIso || fallback.endIso || "",
    allDay: event.allDay,
    status: event.status,
  };
}

function eventWriteBody(payload: EventWrite): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (payload.summary !== undefined) body.summary = payload.summary;
  if (payload.description !== undefined) body.description = payload.description;
  if (payload.location !== undefined) body.location = payload.location;
  if (payload.startIso !== undefined) body.start = googleEventTime(payload.startIso, payload.timeZone);
  if (payload.endIso !== undefined) body.end = googleEventTime(payload.endIso, payload.timeZone);
  if (payload.attendees !== undefined) {
    body.attendees = payload.attendees.map((email) => ({ email }));
  }
  return body;
}

function googleEventTime(iso: string, timeZone?: string): Record<string, string> {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return { date: iso };
  const value: Record<string, string> = { dateTime: iso };
  if (timeZone?.trim()) value.timeZone = timeZone.trim();
  return value;
}

function attendeeEmails(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const emails: string[] = [];
  for (const item of value) {
    if (!isJsonRecord(item)) continue;
    const email = jsonString(item.email);
    if (email) emails.push(email);
  }
  return emails.length > 0 ? emails : undefined;
}

function isBusy(event: CalendarEventItem): boolean {
  return event.status.toLowerCase() !== "cancelled" && event.transparency?.toLowerCase() !== "transparent";
}

function isBusyTimed(event: CalendarEventItem): boolean {
  return isBusy(event) && !event.allDay;
}

function timedInterval(event: CalendarEventItem): Interval | null {
  const start = Date.parse(event.startIso);
  const end = Date.parse(event.endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { start, end };
}

function blockingInterval(event: CalendarEventItem): Interval | null {
  if (!event.allDay) return timedInterval(event);
  const start = dateOnlyToUtcMs(event.startIso, event.timeZone);
  const end = dateOnlyToUtcMs(event.endIso, event.timeZone);
  if (start === null || end === null || end <= start) return null;
  return { start, end };
}

function overlapOf(left: Interval, right: Interval): Interval | null {
  const start = Math.max(left.start, right.start);
  const end = Math.min(left.end, right.end);
  if (end <= start) return null;
  return { start, end };
}

function orderPair(
  left: CalendarEventItem,
  right: CalendarEventItem,
  leftInterval: Interval,
  rightInterval: Interval,
): [CalendarEventItem, CalendarEventItem] {
  if (leftInterval.start !== rightInterval.start) {
    return leftInterval.start < rightInterval.start ? [left, right] : [right, left];
  }
  if (leftInterval.end !== rightInterval.end) {
    return leftInterval.end < rightInterval.end ? [left, right] : [right, left];
  }
  return left.id <= right.id ? [left, right] : [right, left];
}

function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = [...intervals].sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: Interval[] = [];
  for (const interval of sorted) {
    const last = merged.at(-1);
    if (!last || interval.start > last.end) {
      merged.push({ start: interval.start, end: interval.end });
    } else if (interval.end > last.end) {
      last.end = interval.end;
    }
  }
  return merged;
}

function toSlot(start: number, end: number): ProposedTimeSlot {
  return {
    startIso: new Date(start).toISOString(),
    endIso: new Date(end).toISOString(),
    durationMinutes: Math.floor((end - start) / 60_000),
  };
}

function roundMinutes(ms: number): number {
  return Math.round((ms / 60_000) * 10) / 10;
}

function dateOnlyToUtcMs(value: string, timeZone: string | undefined): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (!timeZone) return Date.UTC(year, month - 1, day);
  return zonedDateTimeToUtcMs(year, month, day, timeZone);
}

function zonedDateTimeToUtcMs(year: number, month: number, day: number, timeZone: string): number | null {
  try {
    const utcGuess = Date.UTC(year, month - 1, day, 0, 0, 0);
    const firstOffset = timeZoneOffsetMs(utcGuess, timeZone);
    const corrected = utcGuess - timeZoneOffsetMs(utcGuess - firstOffset, timeZone);
    return Number.isFinite(corrected) ? corrected : null;
  } catch {
    return Date.UTC(year, month - 1, day);
  }
}

function timeZoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const bag = new Map<string, string>();
  for (const part of parts) {
    if (part.type !== "literal") bag.set(part.type, part.value);
  }
  const year = Number(bag.get("year"));
  const month = Number(bag.get("month"));
  const day = Number(bag.get("day"));
  let hour = Number(bag.get("hour"));
  const minute = Number(bag.get("minute"));
  const second = Number(bag.get("second"));
  if (![year, month, day, hour, minute, second].every((part) => Number.isFinite(part))) {
    throw new RangeError("Invalid time zone");
  }
  if (hour === 24) hour = 0;
  return Date.UTC(year, month - 1, day, hour, minute, second) - utcMs;
}

function requireId(value: string, name: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw createGoogleApiError(400, "invalid_id", `${name} is required`);
  return trimmed;
}
