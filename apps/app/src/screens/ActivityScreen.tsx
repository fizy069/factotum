import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { AuditLogList } from "../components";
import { useApp } from "../state/AppContext";
import { colors, radii, spacing } from "../theme";

type AuditScope = "current" | "all";

export default function ActivityScreen() {
  const { activeTaskId, auditEntries, refreshAudit } = useApp();
  const [scope, setScope] = useState<AuditScope>(activeTaskId ? "current" : "all");
  const [refreshing, setRefreshing] = useState(false);
  const refreshAuditRef = useRef(refreshAudit);
  refreshAuditRef.current = refreshAudit;

  useEffect(() => {
    if (scope === "current" && !activeTaskId) {
      setScope("all");
    }
  }, [scope, activeTaskId]);

  useEffect(() => {
    const taskId = scope === "current" ? activeTaskId ?? undefined : undefined;
    if (scope === "current" && !taskId) return;
    let cancelled = false;
    setRefreshing(true);
    void refreshAuditRef.current(taskId).finally(() => {
      if (!cancelled) setRefreshing(false);
    });
    return () => {
      cancelled = true;
    };
  }, [scope, activeTaskId]);

  const displayedEntries =
    scope === "current" && activeTaskId
      ? auditEntries.filter((entry) => entry.taskId === activeTaskId)
      : auditEntries;

  function refresh() {
    const taskId = scope === "current" ? activeTaskId ?? undefined : undefined;
    setRefreshing(true);
    void refreshAudit(taskId).finally(() => setRefreshing(false));
  }

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Text accessibilityRole="header" style={styles.title}>
          Activity Log
        </Text>
        <Text style={styles.subtitle}>
          Every tool call: what ran, the result, and whether it changed anything.
        </Text>
        <View style={styles.filters}>
          {activeTaskId ? (
            <FilterPill
              label="Current task"
              selected={scope === "current"}
              onPress={() => setScope("current")}
            />
          ) : null}
          <FilterPill label="All tasks" selected={scope === "all"} onPress={() => setScope("all")} />
          <Pressable
            accessibilityRole="button"
            disabled={refreshing}
            onPress={refresh}
            style={({ pressed }) => [styles.refresh, pressed && styles.pressed, refreshing && styles.disabled]}
          >
            {refreshing ? <ActivityIndicator color={colors.text} size="small" /> : null}
            <Text style={styles.refreshLabel}>Refresh</Text>
          </Pressable>
        </View>
      </View>
      <View style={styles.list}>
        <AuditLogList
          entries={displayedEntries}
          emptyText={
            scope === "current" ? "No activity for this task yet." : "No activity yet."
          }
        />
      </View>
    </View>
  );
}

function FilterPill({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={[styles.pill, selected && styles.pillOn]}
    >
      <Text style={[styles.pillLabel, selected && styles.pillLabelOn]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  header: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.md,
    gap: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    backgroundColor: colors.surface,
  },
  title: {
    fontSize: 28,
    fontWeight: "700",
    color: colors.text,
    letterSpacing: -0.4,
  },
  subtitle: {
    fontSize: 15,
    lineHeight: 21,
    color: colors.textSecondary,
  },
  filters: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  pill: {
    minHeight: 40,
    paddingHorizontal: spacing.md,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  pillOn: {
    backgroundColor: colors.primary,
    borderColor: colors.primary,
  },
  pillLabel: {
    fontSize: 14,
    fontWeight: "700",
    color: colors.text,
  },
  pillLabelOn: {
    color: colors.primaryText,
  },
  refresh: {
    minHeight: 40,
    paddingHorizontal: spacing.md,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.surface,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.xs,
  },
  refreshLabel: {
    fontSize: 14,
    fontWeight: "700",
    color: colors.text,
  },
  list: {
    flex: 1,
    minHeight: 0,
  },
  pressed: {
    opacity: 0.88,
  },
  disabled: {
    opacity: 0.6,
  },
});
