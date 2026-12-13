import { useEffect, useState } from "react";
import { ActivityIndicator, Modal, Pressable, StatusBar, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { BrowserTakeoverModal, TaskListPanel } from "./src/components";
import AuthScreen from "./src/screens/AuthScreen";
import ActivityScreen from "./src/screens/ActivityScreen";
import ChatScreen from "./src/screens/ChatScreen";
import PreferencesScreen from "./src/screens/PreferencesScreen";
import SettingsScreen from "./src/screens/SettingsScreen";
import { AppProvider, useApp } from "./src/state/AppContext";
import { colors, DESKTOP_BREAKPOINT, radii, spacing } from "./src/theme";

type AppTab = "chat" | "activity" | "preferences" | "settings";

const TABS: { id: AppTab; label: string }[] = [
  { id: "chat", label: "Chat" },
  { id: "activity", label: "Activity" },
  { id: "preferences", label: "Preferences" },
  { id: "settings", label: "Settings" },
];

export default function App() {
  return (
    <SafeAreaProvider style={styles.root}>
      <StatusBar barStyle="dark-content" />
      <AppProvider>
        <Root />
      </AppProvider>
    </SafeAreaProvider>
  );
}

function Root() {
  const { ready, user } = useApp();

  if (!ready) {
    return (
      <SafeAreaView style={styles.loading}>
        <ActivityIndicator color={colors.text} />
      </SafeAreaView>
    );
  }

  if (!user) {
    return (
      <SafeAreaView style={styles.root} edges={["top", "bottom", "left", "right"]}>
        <AuthScreen />
      </SafeAreaView>
    );
  }

  return <Shell />;
}

function Shell() {
  const { width } = useWindowDimensions();
  const isDesktop = width >= DESKTOP_BREAKPOINT;
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<AppTab>("chat");
  const [tasksOpen, setTasksOpen] = useState(false);
  const {
    tasks,
    activeTaskId,
    activeTaskDetail,
    selectTask,
    startNewTaskDraft,
    takeoverOpen,
    closeTakeoverModal,
    completeTakeover,
    client,
  } = useApp();

  const waitingCount = tasks.filter((task) => task.state === "waiting_for_you").length;
  const takeover =
    activeTaskDetail?.task.id === activeTaskId ? (activeTaskDetail?.takeover ?? null) : null;

  useEffect(() => {
    if (isDesktop) setTasksOpen(false);
  }, [isDesktop]);

  function openTask(taskId: string) {
    setTab("chat");
    setTasksOpen(false);
    void selectTask(taskId).catch(() => undefined);
  }

  function newTask() {
    startNewTaskDraft();
    setTab("chat");
    setTasksOpen(false);
  }

  return (
    <SafeAreaView
      style={styles.root}
      edges={isDesktop ? ["top", "right", "bottom", "left"] : ["top", "left", "right"]}
    >
      <View style={[styles.shell, isDesktop ? styles.shellDesktop : styles.shellMobile]}>
        {isDesktop ? (
          <View style={styles.sidebar}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Errand, home"
              onPress={() => setTab("chat")}
              style={styles.brand}
            >
              <Text accessibilityRole="header" style={styles.brandTitle}>
                Errand
              </Text>
            </Pressable>
            <View style={styles.nav}>
              {TABS.map((item) => (
                <NavButton
                  key={item.id}
                  label={item.label}
                  selected={tab === item.id}
                  badge={item.id === "chat" ? waitingCount : 0}
                  onPress={() => setTab(item.id)}
                />
              ))}
            </View>
            <View style={styles.taskSlot}>
              <TaskListPanel
                tasks={tasks}
                activeTaskId={activeTaskId}
                onSelectTask={openTask}
                onNewTask={newTask}
              />
            </View>
          </View>
        ) : null}

        <View style={styles.main}>{renderTab(tab, isDesktop, () => setTasksOpen(true), () => setTab("activity"))}</View>
      </View>

      {!isDesktop ? (
        <View style={[styles.tabBar, { paddingBottom: Math.max(insets.bottom, spacing.sm) }]}>
          {TABS.map((item) => (
            <Pressable
              key={item.id}
              accessibilityRole="tab"
              accessibilityState={{ selected: tab === item.id }}
              onPress={() => setTab(item.id)}
              style={styles.tab}
            >
              <View style={styles.tabLabelRow}>
                <Text style={[styles.tabLabel, tab === item.id && styles.tabLabelOn]}>{item.label}</Text>
                {item.id === "chat" && waitingCount > 0 ? <CountBadge count={waitingCount} /> : null}
              </View>
              {tab === item.id ? <View style={styles.tabMark} /> : <View style={styles.tabMarkSpacer} />}
            </Pressable>
          ))}
        </View>
      ) : null}

      {!isDesktop ? (
        <Modal
          animationType="fade"
          onRequestClose={() => setTasksOpen(false)}
          transparent
          visible={tasksOpen}
        >
          <View style={styles.drawerRoot}>
            <View
              style={[
                styles.drawer,
                { paddingTop: insets.top, paddingBottom: Math.max(insets.bottom, spacing.sm) },
              ]}
            >
              <View style={styles.drawerCloseRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setTasksOpen(false)}
                  style={({ pressed }) => [styles.closeButton, pressed && styles.pressed]}
                >
                  <Text style={styles.closeLabel}>Close</Text>
                </Pressable>
              </View>
              <View style={styles.taskSlot}>
                <TaskListPanel
                  tasks={tasks}
                  activeTaskId={activeTaskId}
                  onSelectTask={openTask}
                  onNewTask={newTask}
                />
              </View>
            </View>
            <Pressable
              accessibilityLabel="Close tasks"
              onPress={() => setTasksOpen(false)}
              style={styles.scrim}
            />
          </View>
        </Modal>
      ) : null}

      {takeoverOpen && activeTaskId ? (
        <BrowserTakeoverModal
          client={client}
          onClose={closeTakeoverModal}
          onComplete={completeTakeover}
          takeover={takeover}
          taskId={activeTaskId}
          visible
        />
      ) : null}
    </SafeAreaView>
  );
}

function renderTab(
  tab: AppTab,
  isDesktop: boolean,
  onOpenTasksDrawer: () => void,
  onOpenActivity: () => void,
) {
  if (tab === "activity") return <ActivityScreen />;
  if (tab === "preferences") return <PreferencesScreen />;
  if (tab === "settings") return <SettingsScreen />;
  return (
    <ChatScreen
      isDesktop={isDesktop}
      onOpenActivity={onOpenActivity}
      onOpenTasksDrawer={onOpenTasksDrawer}
    />
  );
}

function NavButton({
  label,
  selected,
  badge,
  onPress,
}: {
  label: string;
  selected: boolean;
  badge: number;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [styles.navButton, selected && styles.navButtonOn, pressed && styles.pressed]}
    >
      <Text style={[styles.navLabel, selected && styles.navLabelOn]}>{label}</Text>
      {badge > 0 ? <CountBadge count={badge} /> : null}
    </Pressable>
  );
}

function CountBadge({ count }: { count: number }) {
  return (
    <View style={styles.badge}>
      <Text style={styles.badgeText}>{count > 9 ? "9+" : String(count)}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  loading: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.bg,
  },
  shell: {
    flex: 1,
    minHeight: 0,
  },
  shellDesktop: {
    flexDirection: "row",
  },
  shellMobile: {
    flexDirection: "column",
  },
  sidebar: {
    width: 280,
    borderRightWidth: 1,
    borderRightColor: colors.border,
    backgroundColor: colors.surface,
  },
  brand: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.sm,
  },
  brandTitle: {
    fontSize: 24,
    fontWeight: "700",
    color: colors.text,
    letterSpacing: -0.4,
  },
  nav: {
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.sm,
    gap: spacing.xs,
  },
  navButton: {
    minHeight: 44,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  navButtonOn: {
    backgroundColor: colors.surfaceAlt,
  },
  navLabel: {
    fontSize: 15,
    fontWeight: "600",
    color: colors.textSecondary,
  },
  navLabelOn: {
    color: colors.text,
    fontWeight: "700",
  },
  taskSlot: {
    flex: 1,
    minHeight: 0,
  },
  main: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    backgroundColor: colors.bg,
  },
  tabBar: {
    minHeight: 56,
    flexDirection: "row",
    borderTopWidth: 1,
    borderTopColor: colors.border,
    backgroundColor: colors.surface,
    paddingTop: spacing.xs,
  },
  tab: {
    flex: 1,
    minHeight: 56,
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  tabLabelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  tabLabel: {
    fontSize: 12,
    fontWeight: "600",
    color: colors.textMuted,
  },
  tabLabelOn: {
    color: colors.text,
    fontWeight: "700",
  },
  tabMark: {
    width: 16,
    height: 3,
    borderRadius: radii.full,
    backgroundColor: colors.primary,
  },
  tabMarkSpacer: {
    width: 16,
    height: 3,
  },
  badge: {
    minWidth: 18,
    height: 18,
    paddingHorizontal: 5,
    borderRadius: radii.full,
    backgroundColor: colors.warning,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    color: colors.primaryText,
    fontSize: 11,
    fontWeight: "700",
  },
  drawerRoot: {
    flex: 1,
    flexDirection: "row",
  },
  drawer: {
    width: "86%",
    maxWidth: 360,
    backgroundColor: colors.surface,
  },
  drawerCloseRow: {
    alignItems: "flex-end",
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
  },
  closeButton: {
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  closeLabel: {
    fontSize: 15,
    fontWeight: "700",
    color: colors.text,
  },
  scrim: {
    flex: 1,
    backgroundColor: "rgba(22, 22, 20, 0.4)",
  },
  pressed: {
    opacity: 0.88,
  },
});
