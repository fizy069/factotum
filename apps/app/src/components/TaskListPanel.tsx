import { TaskStateMeta, type Task, type TaskState } from "@personal-assistant/shared";
import { useMemo } from "react";
import {
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { DESKTOP_BREAKPOINT, colors, radii, spacing } from "../theme";
import { TaskStateBadge } from "./TaskStateBadge";

const HIT_MIN = 44;

export type TaskListPanelProps = {
  tasks: Task[];
  activeTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  onNewTask: () => void;
};

type PressState = { pressed: boolean; hovered?: boolean; focused?: boolean };

function stateLabel(state: TaskState): string {
  const meta = TaskStateMeta[state] as string | { label: string };
  return typeof meta === "string" ? meta : meta.label;
}

function formatUpdated(iso: string): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const deltaSec = Math.round((Date.now() - then) / 1000);
  if (deltaSec < 45) return "Just now";
  if (deltaSec < 3600) return `${Math.max(1, Math.round(deltaSec / 60))}m ago`;
  if (deltaSec < 86_400) return `${Math.max(1, Math.round(deltaSec / 3600))}h ago`;
  if (deltaSec < 604_800) return `${Math.max(1, Math.round(deltaSec / 86_400))}d ago`;
  return new Date(then).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function TaskListPanel({
  tasks,
  activeTaskId,
  onSelectTask,
  onNewTask,
}: TaskListPanelProps) {
  const { width } = useWindowDimensions();
  const desktop = width >= DESKTOP_BREAKPOINT;
  const listHeaderGap = useMemo(() => (desktop ? spacing.lg : spacing.md), [desktop]);

  return (
    <View style={styles.panel}>
      <View style={[styles.header, { padding: listHeaderGap }]}>
        <Text accessibilityRole="header" style={styles.heading}>
          Tasks
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="New task"
          onPress={onNewTask}
          style={(state) => [styles.newButton, pressStyle(state, "fill")]}
        >
          <Text style={styles.newButtonText}>+ New task</Text>
        </Pressable>
      </View>
      <FlatList
        data={tasks}
        keyExtractor={(task) => task.id}
        extraData={activeTaskId}
        style={styles.list}
        contentContainerStyle={[
          styles.listContent,
          { paddingHorizontal: listHeaderGap },
          tasks.length === 0 ? styles.emptyContent : null,
        ]}
        ListEmptyComponent={<Text style={styles.empty}>No tasks yet</Text>}
        renderItem={({ item }) => (
          <TaskRow
            task={item}
            active={item.id === activeTaskId}
            onPress={() => onSelectTask(item.id)}
          />
        )}
      />
    </View>
  );
}

function TaskRow({
  task,
  active,
  onPress,
}: {
  task: Task;
  active: boolean;
  onPress: () => void;
}) {
  const updated = formatUpdated(task.updatedAt);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      accessibilityLabel={`${task.title}, ${stateLabel(task.state)}${updated ? `, updated ${updated}` : ""}`}
      onPress={onPress}
      android_ripple={{ color: colors.borderStrong }}
      style={(state) => [
        styles.row,
        active ? styles.rowActive : null,
        pressStyle(state, "row"),
      ]}
    >
      <Text style={styles.title} numberOfLines={2}>
        {task.title}
      </Text>
      <View style={styles.meta}>
        <TaskStateBadge state={task.state} compact />
        {updated ? <Text style={styles.time}>{updated}</Text> : null}
      </View>
    </Pressable>
  );
}

function pressStyle(state: { pressed: boolean }, tone: "fill" | "row") {
  const { pressed, hovered, focused } = state as PressState;
  return {
    opacity: pressed ? 0.86 : 1,
    ...(tone === "row" && hovered ? { backgroundColor: colors.surfaceAlt } : null),
    ...(tone === "fill" && hovered ? { opacity: pressed ? 0.86 : 0.92 } : null),
    ...(focused
      ? {
          borderColor: colors.primary,
          outlineStyle: "solid" as const,
          outlineWidth: 2,
          outlineColor: colors.primary,
        }
      : null),
  };
}

const styles = StyleSheet.create({
  panel: {
    flex: 1,
    backgroundColor: colors.bg,
    minWidth: 0,
  },
  header: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  heading: {
    color: colors.text,
    fontSize: 22,
    lineHeight: 28,
    fontWeight: "700",
    flexShrink: 1,
  },
  newButton: {
    minHeight: HIT_MIN,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    backgroundColor: colors.primary,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  newButtonText: {
    color: colors.primaryText,
    fontSize: 16,
    lineHeight: 20,
    fontWeight: "700",
  },
  list: {
    flex: 1,
  },
  listContent: {
    paddingTop: spacing.sm,
    paddingBottom: spacing.lg,
    gap: spacing.sm,
  },
  emptyContent: {
    flexGrow: 1,
    justifyContent: "center",
  },
  empty: {
    textAlign: "center",
    color: colors.textMuted,
    fontSize: 15,
    lineHeight: 22,
    padding: spacing.lg,
  },
  row: {
    minHeight: HIT_MIN,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    gap: spacing.sm,
  },
  rowActive: {
    backgroundColor: colors.surfaceAlt,
    borderColor: colors.primary,
  },
  title: {
    color: colors.text,
    fontSize: 16,
    lineHeight: 22,
    fontWeight: "600",
  },
  meta: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.sm,
  },
  time: {
    color: colors.textMuted,
    fontSize: 13,
    lineHeight: 18,
    marginLeft: "auto",
  },
});
