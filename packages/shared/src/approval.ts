/**
 * Approval helpers that run in both Node and the browser.
 * Canonicalization is pure JSON — no Node `crypto`.
 */
import type { ApprovalAction } from "./types.js";

type Expect<T extends true> = T;

/**
 * Stable JSON string for an approval payload.
 * Object keys are sorted by UTF-16 code unit at every level; array order is preserved.
 * `undefined` object entries are omitted, matching `JSON.stringify`.
 */
export function canonicalizeApprovalPayload(payload: unknown): string {
  const serialized = JSON.stringify(sortKeys(payload, new WeakSet()));
  if (serialized === undefined) {
    throw new TypeError("Approval payload is not JSON-serializable");
  }
  return serialized;
}

export const APPROVAL_REQUIRED_ACTIONS = [
  "gmail_send_email",
  "calendar_create_event",
  "calendar_update_event",
  "calendar_delete_event",
  "browser_submit_confirmation",
  "delete_resource",
] as const satisfies readonly ApprovalAction[];

type _ApprovalActionsAreExhaustive = Expect<
  Exclude<ApprovalAction, (typeof APPROVAL_REQUIRED_ACTIONS)[number]> extends never ? true : false
>;

const approvalRequiredActionSet: ReadonlySet<string> = new Set(APPROVAL_REQUIRED_ACTIONS);

export function isApprovalRequiredAction(action: string): action is ApprovalAction {
  return approvalRequiredActionSet.has(action);
}

function sortKeys(value: unknown, seen: WeakSet<object>): unknown {
  if (Array.isArray(value)) {
    return mapCollection(value, seen, () => value.map((item) => sortKeys(item, seen)));
  }

  if (value instanceof Date) {
    return value;
  }

  if (value !== null && typeof value === "object") {
    return mapCollection(value, seen, () => {
      const record = value as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      const keys = Object.keys(record).sort((left, right) =>
        left < right ? -1 : left > right ? 1 : 0,
      );
      for (const key of keys) {
        const child = record[key];
        if (child !== undefined) {
          sorted[key] = sortKeys(child, seen);
        }
      }
      return sorted;
    });
  }

  return value;
}

function mapCollection<T extends object, R>(value: T, seen: WeakSet<object>, map: () => R): R {
  if (seen.has(value)) {
    throw new TypeError("Approval payload contains a circular reference");
  }
  seen.add(value);
  try {
    return map();
  } finally {
    seen.delete(value);
  }
}
