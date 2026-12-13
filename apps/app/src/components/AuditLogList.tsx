import type { AuditLogEntry, AuditStatus } from "@personal-assistant/shared";
import { useMemo, useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { colors, radii, spacing } from "../theme";

const HIT_MIN = 44;

export type AuditLogListProps = {
  entries: AuditLogEntry[];
  emptyText?: string;
};

type PressState = { pressed: boolean; hovered?: boolean; focused?: boolean };

const monoFamily = Platform.select({
  ios: "Menlo",
  android: "monospace",
  web: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  default: "monospace",
});

export function AuditLogList({ entries, emptyText = "No activity yet." }: AuditLogListProps) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const ordered = useMemo(() => {
    return [...entries].sort((left, right) => {
      const leftTime = Date.parse(left.createdAt);
      const rightTime = Date.parse(right.createdAt);
      if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
        return rightTime - leftTime;
      }
      return 0;
    });
  }, [entries]);

  function toggle(id: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  if (ordered.length === 0) {
    return (
      <View style={styles.emptyWrap}>
        <Text style={styles.empty}>{emptyText}</Text>
      </View>
    );
  }

  return (
    <ScrollView style={styles.list} contentContainerStyle={styles.content}>
      {ordered.map((entry) => (
        <AuditRow
          key={entry.id}
          entry={entry}
          expanded={expanded.has(entry.id)}
          onToggle={() => toggle(entry.id)}
        />
      ))}
    </ScrollView>
  );
}

function AuditRow({
  entry,
  expanded,
  onToggle,
}: {
  entry: AuditLogEntry;
  expanded: boolean;
  onToggle: () => void;
}) {
  const status = statusTone(entry.status);
  const formatted = formatToolName(entry.toolName);
  const rawDiffers = formatted.toLowerCase() !== entry.toolName.toLowerCase();

  return (
    <View style={styles.row}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`${formatted}, ${status.label}, ${entry.mutated ? "Changed state" : "Read-only"}`}
        onPress={onToggle}
        android_ripple={{ color: colors.borderStrong }}
        style={(state) => [styles.rowButton, pressStyle(state)]}
      >
        <View style={styles.titleRow}>
          <Text style={styles.chevron}>{expanded ? "▾" : "▸"}</Text>
          <Text style={styles.toolName} numberOfLines={expanded ? undefined : 1}>
            {formatted}
          </Text>
          <Pill label={status.label} background={status.bg} color={status.text} />
        </View>
        <View style={styles.badgeRow}>
          <Pill
            label={entry.mutated ? "Changed state" : "Read-only"}
            background={entry.mutated ? colors.warningBg : colors.surfaceAlt}
            color={entry.mutated ? colors.warning : colors.textMuted}
            border={!entry.mutated}
          />
          <Text style={styles.metaText}>{`${Math.round(entry.durationMs)}ms`}</Text>
          <Text style={styles.metaText}>{formatStamp(entry.createdAt)}</Text>
        </View>
        {entry.resultSummary ? (
          <Text style={styles.summary} numberOfLines={expanded ? undefined : 2}>
            {entry.resultSummary}
          </Text>
        ) : null}
        {entry.approvalId ? (
          <View style={styles.approvalPill}>
            <Text style={styles.approvalText} selectable>
              {`Approval ${entry.approvalId}`}
            </Text>
          </View>
        ) : null}
        {entry.errorMessage ? (
          <View style={styles.errorBox}>
            <Text selectable style={styles.errorText}>
              {entry.errorMessage}
            </Text>
          </View>
        ) : null}
      </Pressable>
      {expanded ? (
        <View style={styles.expanded}>
          {rawDiffers ? (
            <Text selectable style={styles.rawName}>
              {entry.toolName}
            </Text>
          ) : null}
          <Text style={styles.sectionLabel}>Arguments</Text>
          <View style={styles.codeBox}>
            <Text selectable style={styles.code}>
              {formatJson(entry.argsRedacted)}
            </Text>
          </View>
          <Text style={styles.sectionLabel}>Result</Text>
          <View style={styles.codeBox}>
            <Text selectable style={styles.code}>
              {formatJson(entry.resultData)}
            </Text>
          </View>
          <Text selectable style={styles.auditId}>
            {`Audit ID: ${entry.id}`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function Pill({
  label,
  background,
  color,
  border = false,
}: {
  label: string;
  background: string;
  color: string;
  border?: boolean;
}) {
  return (
    <View
      style={[
        styles.pill,
        { backgroundColor: background },
        border ? styles.pillBorder : null,
      ]}
    >
      <Text style={[styles.pillText, { color }]} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

function statusTone(status: AuditStatus): { label: string; bg: string; text: string } {
  switch (status) {
    case "ok":
      return { label: "OK", bg: colors.successBg, text: colors.success };
    case "retried_ok":
      return { label: "Retried OK", bg: colors.infoBg, text: colors.info };
    case "error":
      return { label: "Error", bg: colors.dangerBg, text: colors.danger };
    case "blocked":
      return { label: "Blocked", bg: colors.warningBg, text: colors.warning };
    default: {
      const unexpected: never = status;
      return { label: String(unexpected), bg: colors.surfaceAlt, text: colors.textMuted };
    }
  }
}

function formatToolName(name: string): string {
  const words = name
    .replace(/[_./-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));
  return words.length > 0 ? words.join(" ") : name;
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

function formatJson(value: unknown): string {
  if (value === undefined) return "—";
  try {
    return JSON.stringify(value, null, 2) ?? "—";
  } catch {
    return "Unable to preview this value.";
  }
}

function pressStyle(state: { pressed: boolean }) {
  const { pressed, hovered, focused } = state as PressState;
  return {
    opacity: pressed ? 0.9 : 1,
    backgroundColor: hovered ? colors.surfaceAlt : colors.surface,
    ...(focused
      ? {
          outlineStyle: "solid" as const,
          outlineWidth: 2,
          outlineColor: colors.primary,
        }
      : null),
  };
}

const styles = StyleSheet.create({
  list: {
    flex: 1,
  },
  content: {
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  emptyWrap: {
    padding: spacing.lg,
  },
  empty: {
    color: colors.textMuted,
    fontSize: 15,
    lineHeight: 22,
  },
  row: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    overflow: "hidden",
  },
  rowButton: {
    minHeight: HIT_MIN,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    gap: spacing.xs,
    backgroundColor: colors.surface,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  chevron: {
    color: colors.textMuted,
    fontSize: 12,
    width: 12,
  },
  toolName: {
    flex: 1,
    minWidth: 0,
    color: colors.text,
    fontFamily: monoFamily,
    fontSize: 14,
    lineHeight: 20,
    fontWeight: "600",
  },
  badgeRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: spacing.xs,
    paddingLeft: 20,
  },
  pill: {
    borderRadius: radii.full,
    paddingVertical: 3,
    paddingHorizontal: spacing.sm,
    flexShrink: 0,
  },
  pillBorder: {
    borderWidth: 1,
    borderColor: colors.border,
  },
  pillText: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "700",
  },
  metaText: {
    color: colors.textMuted,
    fontSize: 12,
    lineHeight: 16,
  },
  summary: {
    color: colors.textSecondary,
    fontSize: 14,
    lineHeight: 20,
    paddingLeft: 20,
  },
  approvalPill: {
    alignSelf: "flex-start",
    marginLeft: 20,
    marginTop: 2,
    maxWidth: "100%",
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.infoBg,
    paddingVertical: 3,
    paddingHorizontal: spacing.sm,
  },
  approvalText: {
    color: colors.info,
    fontFamily: monoFamily,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "600",
  },
  errorBox: {
    marginLeft: 20,
    marginTop: 2,
    backgroundColor: colors.dangerBg,
    borderRadius: radii.sm,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
  },
  errorText: {
    color: colors.danger,
    fontSize: 13,
    lineHeight: 18,
  },
  expanded: {
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.md,
    paddingTop: spacing.sm,
    gap: spacing.xs,
    backgroundColor: colors.bg,
  },
  rawName: {
    color: colors.textMuted,
    fontFamily: monoFamily,
    fontSize: 12,
    lineHeight: 16,
  },
  sectionLabel: {
    marginTop: spacing.xs,
    color: colors.textMuted,
    fontSize: 11,
    lineHeight: 14,
    fontWeight: "700",
    letterSpacing: 0.5,
    textTransform: "uppercase",
  },
  codeBox: {
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    borderRadius: radii.sm,
    padding: spacing.sm,
  },
  code: {
    color: colors.text,
    fontFamily: monoFamily,
    fontSize: 12,
    lineHeight: 18,
  },
  auditId: {
    marginTop: spacing.xs,
    color: colors.text,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "600",
  },
});
