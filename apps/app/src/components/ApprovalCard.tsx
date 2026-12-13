import type {
  ApprovalRecord,
  ApprovalStatus,
  BrowserConfirmApprovalPayload,
  CalendarCreateApprovalPayload,
  CalendarDeleteApprovalPayload,
  CalendarUpdateApprovalPayload,
  DeleteResourceApprovalPayload,
  SendEmailApprovalPayload,
} from "@personal-assistant/shared";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { DESKTOP_BREAKPOINT, colors, radii, spacing } from "../theme";

const HIT_MIN = 44;

export type ApprovalCardProps = {
  approval: ApprovalRecord;
  onDecide: (
    approvalId: string,
    decision: "approved" | "rejected",
    note?: string,
  ) => Promise<void>;
};

type PressState = { pressed: boolean; hovered?: boolean; focused?: boolean };
type Decision = "approved" | "rejected";

const ACTION_LABEL: Record<ApprovalRecord["action"], string> = {
  gmail_send_email: "Send Email",
  calendar_create_event: "Create Event",
  calendar_update_event: "Reschedule Event",
  calendar_delete_event: "Delete Event",
  browser_submit_confirmation: "Confirm Booking",
  delete_resource: "Delete",
};

export function ApprovalCard({ approval, onDecide }: ApprovalCardProps) {
  const { width } = useWindowDimensions();
  const desktop = width >= DESKTOP_BREAKPOINT;
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState<Decision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const decideLock = useRef(false);
  const status = statusTone(approval.status);
  const pending = approval.status === "pending";

  useEffect(() => {
    setNoteOpen(false);
    setNote("");
    setSubmitting(null);
    setError(null);
  }, [approval.id]);

  async function decide(decision: Decision) {
    if (decideLock.current) return;
    decideLock.current = true;
    setSubmitting(decision);
    setError(null);
    Keyboard.dismiss();
    const trimmed = note.trim();
    try {
      await onDecide(approval.id, decision, trimmed ? trimmed : undefined);
    } catch (caught) {
      setError(messageFrom(caught, "Couldn’t save that decision. Try again."));
    } finally {
      decideLock.current = false;
      setSubmitting(null);
    }
  }

  return (
    <View style={[styles.card, desktop ? styles.cardDesktop : null]}>
      <View style={styles.header}>
        <View style={styles.actionTag}>
          <Text style={styles.actionTagText}>{ACTION_LABEL[approval.action]}</Text>
        </View>
        <View style={[styles.statusPill, { backgroundColor: status.bg }]}>
          <Text style={[styles.statusText, { color: status.text }]}>{status.label}</Text>
        </View>
      </View>

      <Text selectable style={styles.title}>
        {approval.title}
      </Text>
      {approval.summary ? (
        <Text selectable style={styles.summary}>
          {approval.summary}
        </Text>
      ) : null}

      <View style={styles.payload}>
        <PayloadDetails approval={approval} sideBySide={desktop} />
      </View>

      {pending ? (
        <View style={styles.decide}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: noteOpen }}
            onPress={() => setNoteOpen((open) => !open)}
            style={(state) => [styles.noteToggle, pressStyle(state, "quiet")]}
          >
            <Text style={styles.noteToggleText}>{noteOpen ? "Hide note" : "Add note"}</Text>
          </Pressable>
          {noteOpen ? (
            <TextInput
              value={note}
              onChangeText={setNote}
              placeholder="Optional note for the audit log"
              placeholderTextColor={colors.textMuted}
              multiline
              maxLength={2000}
              textAlignVertical="top"
              style={styles.noteInput}
            />
          ) : null}
          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Reject"
              accessibilityState={{ disabled: submitting !== null, busy: submitting === "rejected" }}
              disabled={submitting !== null}
              onPress={() => void decide("rejected")}
              style={(state) => [
                styles.actionButton,
                styles.rejectButton,
                submitting !== null ? styles.disabled : null,
                pressStyle(state, "quiet"),
              ]}
            >
              {submitting === "rejected" ? (
                <ActivityIndicator color={colors.danger} />
              ) : (
                <Text style={styles.rejectText}>Reject</Text>
              )}
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Approve"
              accessibilityState={{ disabled: submitting !== null, busy: submitting === "approved" }}
              disabled={submitting !== null}
              onPress={() => void decide("approved")}
              style={(state) => [
                styles.actionButton,
                styles.approveButton,
                submitting !== null ? styles.disabled : null,
                pressStyle(state, "fill"),
              ]}
            >
              {submitting === "approved" ? (
                <ActivityIndicator color={colors.primaryText} />
              ) : (
                <Text style={styles.approveText}>Approve</Text>
              )}
            </Pressable>
          </View>
          {error ? (
            <Text accessibilityLiveRegion="polite" style={styles.error}>
              {error}
            </Text>
          ) : null}
        </View>
      ) : (
        <DecisionFooter approval={approval} />
      )}
    </View>
  );
}

function DecisionFooter({ approval }: { approval: ApprovalRecord }) {
  const when =
    approval.status === "executed"
      ? approval.executedAt ?? approval.decidedAt
      : approval.decidedAt ?? approval.executedAt;
  const whenLabel =
    approval.status === "executed"
      ? "Executed"
      : approval.status === "approved"
        ? "Approved"
        : approval.status === "rejected"
          ? "Rejected"
          : approval.status === "failed"
            ? "Failed"
            : "Updated";

  return (
    <View style={styles.footer}>
      {when ? (
        <Text style={styles.footerTime}>
          {whenLabel} · {formatStamp(when)}
        </Text>
      ) : (
        <Text style={styles.footerTime}>{whenLabel}</Text>
      )}
      {approval.decisionNote ? (
        <Text selectable style={styles.footerNote}>
          {approval.decisionNote}
        </Text>
      ) : null}
      {approval.status === "executed" && approval.auditLogId ? (
        <Text selectable style={styles.auditId}>
          {`Audit ID: ${approval.auditLogId}`}
        </Text>
      ) : null}
    </View>
  );
}

function PayloadDetails({
  approval,
  sideBySide,
}: {
  approval: ApprovalRecord;
  sideBySide: boolean;
}) {
  switch (approval.action) {
    case "gmail_send_email":
      return <EmailDetails payload={approval.payload as SendEmailApprovalPayload} />;
    case "calendar_create_event":
      return <CalendarCreateDetails payload={approval.payload as CalendarCreateApprovalPayload} />;
    case "calendar_update_event":
      return (
        <CalendarUpdateDetails
          payload={approval.payload as CalendarUpdateApprovalPayload}
          sideBySide={sideBySide}
        />
      );
    case "calendar_delete_event":
      return <CalendarDeleteDetails payload={approval.payload as CalendarDeleteApprovalPayload} />;
    case "browser_submit_confirmation":
      return <BrowserConfirmDetails payload={approval.payload as BrowserConfirmApprovalPayload} />;
    case "delete_resource":
      return <DeleteDetails payload={approval.payload as DeleteResourceApprovalPayload} />;
    default: {
      const unexpected: never = approval.action;
      return <Text selectable>{JSON.stringify(unexpected)}</Text>;
    }
  }
}

function EmailDetails({ payload }: { payload: SendEmailApprovalPayload }) {
  return (
    <View style={styles.stack}>
      <Field label="To" value={joinPeople(payload.to)} />
      {payload.cc && payload.cc.length > 0 ? <Field label="Cc" value={joinPeople(payload.cc)} /> : null}
      {payload.bcc && payload.bcc.length > 0 ? (
        <Field label="Bcc" value={joinPeople(payload.bcc)} />
      ) : null}
      <Field label="Subject" value={payload.subject} />
      <View style={styles.field}>
        <Text style={styles.kicker}>Body</Text>
        <View style={styles.bodyBox}>
          <Text selectable style={styles.bodyText}>
            {payload.body}
          </Text>
        </View>
      </View>
    </View>
  );
}

function CalendarCreateDetails({ payload }: { payload: CalendarCreateApprovalPayload }) {
  return (
    <View style={styles.stack}>
      <Field label="Event" value={payload.summary} />
      <Field label="Start – End" value={formatRange(payload.startIso, payload.endIso, payload.timeZone)} />
      <Field label="Location" value={payload.location?.trim() || "—"} />
      <Field label="Attendees" value={payload.attendees?.length ? joinPeople(payload.attendees) : "None"} />
      <Field label="Description" value={payload.description?.trim() || "—"} />
    </View>
  );
}

function CalendarUpdateDetails({
  payload,
  sideBySide,
}: {
  payload: CalendarUpdateApprovalPayload;
  sideBySide: boolean;
}) {
  const proposed = proposedRange(payload);
  const summaryChanged =
    payload.summary !== undefined &&
    payload.originalSummary !== undefined &&
    payload.summary !== payload.originalSummary;
  const eventName = payload.originalSummary || payload.summary;

  return (
    <View style={styles.stack}>
      {eventName ? <Field label="Event" value={eventName} /> : null}
      <View style={[styles.compare, sideBySide ? styles.compareRow : null]}>
        <View style={styles.compareCol}>
          <Text style={styles.kicker}>Current</Text>
          <Text selectable style={styles.currentValue}>
            {formatRange(payload.originalStartIso, payload.originalEndIso, payload.timeZone)}
          </Text>
        </View>
        <Text style={styles.arrow} accessibilityLabel="to">
          →
        </Text>
        <View style={styles.compareCol}>
          <Text style={[styles.kicker, proposed.changed ? styles.kickerProposed : null]}>
            Proposed
          </Text>
          <Text
            selectable
            style={[styles.proposedValue, proposed.changed ? styles.proposedChanged : null]}
          >
            {proposed.text}
          </Text>
        </View>
      </View>
      {summaryChanged ? (
        <Field label="Title" value={`${payload.originalSummary} → ${payload.summary}`} />
      ) : null}
      {payload.location !== undefined ? (
        <Field label="Location" value={payload.location.trim() || "—"} />
      ) : null}
      {payload.attendees ? (
        <Field
          label="Attendees"
          value={payload.attendees.length ? joinPeople(payload.attendees) : "None"}
        />
      ) : null}
      {payload.description !== undefined ? (
        <Field label="Description" value={payload.description.trim() || "—"} />
      ) : null}
      {payload.timeZone ? <Field label="Time zone" value={payload.timeZone} /> : null}
      <Text selectable style={styles.metaId}>
        {`Event ID: ${payload.eventId}`}
      </Text>
    </View>
  );
}

function CalendarDeleteDetails({ payload }: { payload: CalendarDeleteApprovalPayload }) {
  return (
    <View style={styles.stack}>
      <Field label="Event" value={payload.summary?.trim() || "Untitled event"} />
      <Field label="When" value={payload.startIso ? formatEventWhen(payload.startIso) : "Time not specified"} />
      <Text selectable style={styles.metaId}>
        {`Event ID: ${payload.eventId}`}
      </Text>
    </View>
  );
}

function BrowserConfirmDetails({ payload }: { payload: BrowserConfirmApprovalPayload }) {
  const details = Object.entries(payload.details);
  return (
    <View style={styles.stack}>
      <Field label="Site" value={payload.siteName} />
      <Field label="URL" value={payload.url} />
      {details.length === 0 ? (
        <Field label="Details" value="No extra details" />
      ) : (
        details.map(([key, value]) => <Field key={key} label={key} value={value} />)
      )}
      {payload.isPaymentStep ? (
        <View style={styles.warning}>
          <Text style={styles.warningText}>
            Payment steps are handed off in the browser takeover — the agent never pays.
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function DeleteDetails({ payload }: { payload: DeleteResourceApprovalPayload }) {
  return (
    <View style={styles.stack}>
      <Field label="Resource type" value={payload.resourceType} />
      <Field label="Description" value={payload.description} />
      <Text selectable style={styles.metaId}>
        {`Id: ${payload.resourceId}`}
      </Text>
    </View>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.field}>
      <Text style={styles.kicker}>{label}</Text>
      <Text selectable style={styles.value}>
        {value}
      </Text>
    </View>
  );
}

function proposedRange(payload: CalendarUpdateApprovalPayload): { text: string; changed: boolean } {
  if (payload.startIso === undefined && payload.endIso === undefined) {
    return { text: "Unchanged", changed: false };
  }
  const start = payload.startIso ?? payload.originalStartIso;
  const end = payload.endIso ?? payload.originalEndIso;
  const changed =
    (payload.startIso !== undefined && payload.startIso !== payload.originalStartIso) ||
    (payload.endIso !== undefined && payload.endIso !== payload.originalEndIso);
  return { text: formatRange(start, end, payload.timeZone), changed };
}

function formatRange(start?: string, end?: string, timeZone?: string): string {
  if (!start && !end) return "—";
  if (start && end) return `${formatEventWhen(start, timeZone)} – ${formatEventWhen(end, timeZone)}`;
  return formatEventWhen(start ?? end, timeZone);
}

function formatEventWhen(iso: string | undefined, timeZone?: string): string {
  if (!iso) return "—";
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const [year, month, day] = iso.split("-").map((part) => Number(part));
    if (!year || !month || !day) return iso;
    return new Date(year, month - 1, day).toLocaleDateString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const options: Intl.DateTimeFormatOptions = {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  };
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat(undefined, {
        ...options,
        timeZone,
        timeZoneName: "short",
      }).format(date);
    } catch {
      return date.toLocaleString(undefined, options);
    }
  }
  return date.toLocaleString(undefined, options);
}

function formatStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function joinPeople(values: string[]): string {
  const people = values.map((value) => value.trim()).filter(Boolean);
  return people.length > 0 ? people.join(", ") : "—";
}

function statusTone(status: ApprovalStatus): { label: string; bg: string; text: string } {
  switch (status) {
    case "pending":
      return { label: "Pending", bg: colors.warningBg, text: colors.warning };
    case "approved":
      return { label: "Approved", bg: colors.successBg, text: colors.success };
    case "executed":
      return { label: "Executed", bg: colors.infoBg, text: colors.info };
    case "rejected":
      return { label: "Rejected", bg: colors.dangerBg, text: colors.danger };
    case "failed":
      return { label: "Failed", bg: colors.dangerBg, text: colors.danger };
    default: {
      const unexpected: never = status;
      return { label: String(unexpected), bg: colors.surfaceAlt, text: colors.textMuted };
    }
  }
}

function pressStyle(state: { pressed: boolean }, tone: "fill" | "quiet") {
  const { pressed, hovered, focused } = state as PressState;
  return {
    opacity: pressed ? 0.84 : hovered && tone === "fill" ? 0.92 : 1,
    ...(tone === "quiet" && hovered ? { backgroundColor: colors.surfaceAlt } : null),
    ...(focused
      ? {
          outlineStyle: "solid" as const,
          outlineWidth: 2,
          outlineColor: colors.primary,
        }
      : null),
  };
}

function messageFrom(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return fallback;
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.lg,
    padding: spacing.md,
    gap: spacing.sm,
    width: "100%",
  },
  cardDesktop: {
    padding: spacing.lg,
  },
  header: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.sm,
  },
  actionTag: {
    backgroundColor: colors.surfaceAlt,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.full,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
  },
  actionTagText: {
    color: colors.textSecondary,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "700",
    letterSpacing: 0.3,
  },
  statusPill: {
    borderRadius: radii.full,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
  },
  statusText: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "700",
  },
  title: {
    color: colors.text,
    fontSize: 18,
    lineHeight: 24,
    fontWeight: "700",
  },
  summary: {
    color: colors.textSecondary,
    fontSize: 15,
    lineHeight: 22,
  },
  payload: {
    marginTop: spacing.xs,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceAlt,
    borderRadius: radii.md,
    padding: spacing.md,
  },
  stack: {
    gap: spacing.sm,
  },
  field: {
    gap: 2,
  },
  kicker: {
    color: colors.textMuted,
    fontSize: 11,
    lineHeight: 14,
    fontWeight: "700",
    letterSpacing: 0.5,
    textTransform: "uppercase",
  },
  kickerProposed: {
    color: colors.primary,
  },
  value: {
    color: colors.text,
    fontSize: 15,
    lineHeight: 22,
  },
  bodyBox: {
    marginTop: spacing.xs,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radii.md,
    padding: spacing.md,
  },
  bodyText: {
    color: colors.text,
    fontSize: 15,
    lineHeight: 22,
  },
  compare: {
    gap: spacing.sm,
  },
  compareRow: {
    flexDirection: "row",
    alignItems: "stretch",
  },
  compareCol: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  arrow: {
    color: colors.textMuted,
    fontSize: 18,
    lineHeight: 24,
    alignSelf: "center",
    paddingHorizontal: spacing.xs,
  },
  currentValue: {
    color: colors.textSecondary,
    fontSize: 15,
    lineHeight: 22,
  },
  proposedValue: {
    color: colors.text,
    fontSize: 15,
    lineHeight: 22,
  },
  proposedChanged: {
    fontWeight: "700",
  },
  metaId: {
    color: colors.textMuted,
    fontSize: 12,
    lineHeight: 18,
  },
  warning: {
    backgroundColor: colors.warningBg,
    borderWidth: 1,
    borderColor: colors.warning,
    borderRadius: radii.md,
    padding: spacing.sm,
  },
  warningText: {
    color: colors.text,
    fontSize: 14,
    lineHeight: 20,
    fontWeight: "600",
  },
  decide: {
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  noteToggle: {
    alignSelf: "flex-start",
    minHeight: HIT_MIN,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.md,
    alignItems: "center",
    justifyContent: "center",
  },
  noteToggleText: {
    color: colors.primary,
    fontSize: 15,
    lineHeight: 20,
    fontWeight: "600",
  },
  noteInput: {
    minHeight: 72,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    color: colors.text,
    fontSize: 16,
    lineHeight: 22,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  actions: {
    flexDirection: "row",
    gap: spacing.sm,
  },
  actionButton: {
    flex: 1,
    minHeight: HIT_MIN,
    borderRadius: radii.md,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.sm,
  },
  rejectButton: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.danger,
  },
  approveButton: {
    backgroundColor: colors.success,
    borderWidth: 1,
    borderColor: colors.success,
  },
  rejectText: {
    color: colors.danger,
    fontSize: 16,
    lineHeight: 20,
    fontWeight: "700",
  },
  approveText: {
    color: colors.primaryText,
    fontSize: 16,
    lineHeight: 20,
    fontWeight: "700",
  },
  disabled: {
    opacity: 0.55,
  },
  error: {
    color: colors.danger,
    fontSize: 14,
    lineHeight: 20,
  },
  footer: {
    gap: spacing.xs,
    marginTop: spacing.xs,
    paddingTop: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  footerTime: {
    color: colors.textSecondary,
    fontSize: 14,
    lineHeight: 20,
    fontWeight: "600",
  },
  footerNote: {
    color: colors.text,
    fontSize: 15,
    lineHeight: 22,
  },
  auditId: {
    color: colors.text,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "600",
  },
});
