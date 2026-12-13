import { TaskStateMeta, type TaskState } from "@personal-assistant/shared";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { colors, radii, spacing, stateColors } from "../theme";

const HIT_MIN = 44;

export type TaskStateBadgeProps = {
  state: TaskState;
  compact?: boolean;
};

export type BlockedBannerProps = {
  reason: string;
  onAction?: () => void;
  actionLabel?: string;
};

type PressState = { pressed: boolean; hovered?: boolean; focused?: boolean };

/** `TaskStateMeta` values are labels; tolerate a `{ label }` shape if the shared type gains one. */
export function taskStateLabel(state: TaskState): string {
  const meta = TaskStateMeta[state] as string | { label: string };
  return typeof meta === "string" ? meta : meta.label;
}

export function TaskStateBadge({ state, compact = false }: TaskStateBadgeProps) {
  const tone = stateColors[state];
  const label = taskStateLabel(state);

  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={label}
      style={[
        styles.badge,
        compact ? styles.badgeCompact : null,
        { backgroundColor: tone.bg },
      ]}
    >
      <View
        style={[
          styles.dot,
          compact ? styles.dotCompact : null,
          { backgroundColor: tone.dot },
        ]}
      />
      <Text
        style={[
          styles.badgeText,
          compact ? styles.badgeTextCompact : null,
          { color: tone.text },
        ]}
        numberOfLines={1}
      >
        {label}
      </Text>
    </View>
  );
}

export function BlockedBanner({ reason, onAction, actionLabel }: BlockedBannerProps) {
  const label = actionLabel?.trim() || "Continue";

  return (
    <View accessibilityRole="alert" style={styles.banner}>
      <Text style={styles.bannerTitle}>Blocked — one thing needed</Text>
      <Text selectable style={styles.bannerReason}>
        {`“${reason}”`}
      </Text>
      {onAction ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          onPress={onAction}
          style={(state) => [
            styles.bannerButton,
            pressStyle(state),
          ]}
        >
          <Text style={styles.bannerButtonText}>{label}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function pressStyle(state: { pressed: boolean }) {
  const { pressed, hovered, focused } = state as PressState;
  return {
    opacity: pressed ? 0.82 : hovered ? 0.94 : 1,
    backgroundColor: hovered ? colors.surface : colors.dangerBg,
    ...(focused
      ? {
          outlineStyle: "solid" as const,
          outlineWidth: 2,
          outlineColor: colors.danger,
        }
      : null),
  };
}

const styles = StyleSheet.create({
  badge: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.full,
    maxWidth: "100%",
  },
  badgeCompact: {
    paddingVertical: 3,
    paddingHorizontal: spacing.sm,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: radii.full,
  },
  dotCompact: {
    width: 6,
    height: 6,
  },
  badgeText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "600",
    flexShrink: 1,
  },
  badgeTextCompact: {
    fontSize: 12,
    lineHeight: 16,
  },
  banner: {
    backgroundColor: colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.danger,
    borderRadius: radii.lg,
    padding: spacing.md,
    gap: spacing.sm,
  },
  bannerTitle: {
    color: colors.danger,
    fontSize: 16,
    lineHeight: 22,
    fontWeight: "700",
  },
  bannerReason: {
    color: colors.text,
    fontSize: 16,
    lineHeight: 23,
  },
  bannerButton: {
    alignSelf: "flex-start",
    minHeight: HIT_MIN,
    paddingHorizontal: spacing.lg,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.danger,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.dangerBg,
  },
  bannerButtonText: {
    color: colors.danger,
    fontSize: 16,
    lineHeight: 20,
    fontWeight: "600",
  },
});
