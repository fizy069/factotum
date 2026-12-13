import { useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import type { ApprovalRecord, ChatMessage } from "@personal-assistant/shared";
import { ApprovalCard, BlockedBanner, TaskStateBadge } from "../components";
import { useApp } from "../state/AppContext";
import { colors, radii, spacing } from "../theme";

export interface ChatScreenProps {
  onOpenTasksDrawer?: () => void;
  onOpenActivity?: () => void;
  isDesktop: boolean;
}

const STARTERS = [
  "What conflicts do I have Thursday, and draft a note to move the afternoon meeting.",
  "Find three flights home next Friday under $400 and hold the best one at the payment step.",
  "I forwarded a receipt. Draft the return email and wait for me to send it.",
] as const;

type StreamItem =
  | { kind: "message"; id: string; createdAt: string; message: ChatMessage }
  | { kind: "approval"; id: string; createdAt: string; approval: ApprovalRecord };

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return "Could not send that message.";
}

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export default function ChatScreen({ onOpenTasksDrawer, onOpenActivity, isDesktop }: ChatScreenProps) {
  const {
    user,
    tasks,
    activeTaskId,
    activeTaskDetail,
    streamingText,
    sending,
    sendMessage,
    googleStatus,
    openTakeoverModal,
    manualOpenTakeover,
    decideApproval,
  } = useApp();

  const detail = activeTaskDetail?.task.id === activeTaskId ? activeTaskDetail : null;
  const task = detail?.task ?? tasks.find((item) => item.id === activeTaskId) ?? null;
  const title = task?.title?.trim() || "New errand";
  const takeover = detail?.takeover?.active ? detail.takeover : null;
  const blockedReason = detail?.task.state === "blocked" ? detail.task.blockedReason : null;
  const showWorking =
    detail !== null &&
    streamingText.length === 0 &&
    (detail.task.state === "planning" || detail.task.state === "running");
  const googleConnected = googleStatus ? googleStatus.connected : Boolean(user?.googleConnected);

  const items = useMemo(() => {
    const merged: StreamItem[] = [
      ...(detail?.messages ?? []).map((message) => ({
        kind: "message" as const,
        id: message.id,
        createdAt: message.createdAt,
        message,
      })),
      ...(detail?.approvals ?? []).map((approval) => ({
        kind: "approval" as const,
        id: approval.id,
        createdAt: approval.createdAt,
        approval,
      })),
    ];
    merged.sort((left, right) => {
      if (left.createdAt < right.createdAt) return -1;
      if (left.createdAt > right.createdAt) return 1;
      if (left.id < right.id) return -1;
      if (left.id > right.id) return 1;
      return 0;
    });
    return merged;
  }, [detail]);

  const showEmpty = items.length === 0 && streamingText.length === 0 && (!activeTaskId || detail !== null);
  const loadingTask = Boolean(activeTaskId) && detail === null && streamingText.length === 0;

  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [browserError, setBrowserError] = useState<string | null>(null);
  const [openingBrowser, setOpeningBrowser] = useState(false);

  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const draftRef = useRef(draft);
  const inFlight = useRef(false);
  const submitRef = useRef<() => void>(() => {});
  const didScroll = useRef(false);
  draftRef.current = draft;
  const busy = sending || submitting;

  async function submitFrom(raw: string, clearDraft = false) {
    const text = raw.trim();
    if (!text || inFlight.current || sending) return;
    inFlight.current = true;
    setSubmitting(true);
    setSendError(null);
    if (clearDraft) setDraft("");
    try {
      await sendMessage(text);
    } catch (error) {
      if (clearDraft) setDraft(text);
      setSendError(errorText(error));
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  submitRef.current = () => {
    void submitFrom(draftRef.current, true);
  };

  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      const target = event.target;
      if (!(target instanceof Element) || target.id !== "errand-composer") return;
      event.preventDefault();
      submitRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const scrollKey = `${activeTaskId ?? ""}:${items.length}:${streamingText}:${showWorking}`;
  useEffect(() => {
    const animated = didScroll.current;
    didScroll.current = true;
    const frame = requestAnimationFrame(() => {
      scrollRef.current?.scrollToEnd({ animated });
    });
    return () => cancelAnimationFrame(frame);
  }, [scrollKey]);

  async function onBrowserPress() {
    if (!activeTaskId || openingBrowser) return;
    setBrowserError(null);
    if (takeover) {
      openTakeoverModal();
      return;
    }
    setOpeningBrowser(true);
    try {
      await manualOpenTakeover();
      openTakeoverModal();
    } catch (error) {
      setBrowserError(errorText(error));
    } finally {
      setOpeningBrowser(false);
    }
  }

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <View style={styles.header}>
        {!isDesktop ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Tasks, ${tasks.length}`}
            onPress={onOpenTasksDrawer}
            style={({ pressed }) => [styles.headerButton, pressed && styles.pressed]}
          >
            <Text style={styles.headerButtonText}>Tasks ({tasks.length})</Text>
          </Pressable>
        ) : null}

        <View style={styles.headerTitle}>
          <Text numberOfLines={1} style={styles.title}>
            {title}
          </Text>
          {task ? <TaskStateBadge compact={!isDesktop} state={task.state} /> : null}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={takeover ? "Browser waiting for you" : "Open browser"}
          disabled={!activeTaskId || openingBrowser}
          onPress={() => {
            void onBrowserPress();
          }}
          style={({ pressed }) => [
            styles.headerButton,
            takeover ? styles.browserLive : null,
            (!activeTaskId || openingBrowser) && styles.disabled,
            pressed && styles.pressed,
          ]}
        >
          {openingBrowser ? (
            <ActivityIndicator color={takeover ? colors.warning : colors.text} size="small" />
          ) : (
            <Text style={[styles.headerButtonText, takeover ? styles.browserLiveText : null]}>
              Browser
            </Text>
          )}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Activity log"
          onPress={onOpenActivity}
          style={({ pressed }) => [styles.headerButton, pressed && styles.pressed]}
        >
          <Text style={styles.headerButtonText}>Log</Text>
        </Pressable>
      </View>

      {browserError ? (
        <View style={[styles.inlineError, styles.browserError]}>
          <Text style={styles.inlineErrorText}>{browserError}</Text>
        </View>
      ) : null}

      {blockedReason ? (
        <View style={styles.bannerSlot}>
          <BlockedBanner reason={blockedReason} />
        </View>
      ) : null}

      {takeover ? (
        <View style={styles.takeoverBanner}>
          <Text style={styles.takeoverText}>Browser waiting for you: {takeover.instruction}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={openTakeoverModal}
            style={({ pressed }) => [styles.takeoverButton, pressed && styles.pressed]}
          >
            <Text style={styles.takeoverButtonText}>Take over browser</Text>
          </Pressable>
        </View>
      ) : null}

      <ScrollView
        ref={scrollRef}
        contentContainerStyle={[styles.stream, showEmpty && styles.streamEmpty]}
        keyboardShouldPersistTaps="handled"
        style={styles.streamWrap}
      >
        <View style={styles.column}>
          {loadingTask ? (
            <View style={styles.centered}>
              <ActivityIndicator color={colors.textMuted} />
            </View>
          ) : null}

          {showEmpty ? (
            <View style={styles.empty}>
              <Text style={styles.emptyTitle}>What should I finish for you?</Text>
              <Text style={styles.emptyCopy}>
                Describe an errand below, or start from one of these.
              </Text>
              {STARTERS.map((prompt) => (
                <Pressable
                  key={prompt}
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => {
                    void submitFrom(prompt);
                  }}
                  style={({ pressed }) => [styles.starter, pressed && styles.pressed, busy && styles.disabled]}
                >
                  <Text style={styles.starterText}>{prompt}</Text>
                </Pressable>
              ))}
              {!googleConnected ? (
                <View style={styles.googleReminder}>
                  <Text style={styles.googleReminderText}>
                    Connect Google in Settings to use Gmail & Calendar
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}

          {items.map((item) =>
            item.kind === "message" ? (
              <MessageBubble key={`message:${item.id}`} message={item.message} />
            ) : (
              <View key={`approval:${item.id}`} style={styles.approvalSlot}>
                <ApprovalCard approval={item.approval} onDecide={decideApproval} />
              </View>
            ),
          )}

          {streamingText ? (
            <View style={styles.assistantCard}>
              <Text selectable style={styles.assistantText}>
                {streamingText}
              </Text>
            </View>
          ) : null}

          {showWorking ? (
            <View style={styles.working}>
              <ActivityIndicator color={colors.textMuted} size="small" />
              <Text style={styles.workingText}>Working...</Text>
            </View>
          ) : null}
        </View>
      </ScrollView>

      <View style={styles.composerWrap}>
        <View style={styles.column}>
          {sendError ? (
            <View style={styles.inlineError}>
              <Text style={styles.inlineErrorText}>{sendError}</Text>
            </View>
          ) : null}
          <View style={styles.composer}>
            <TextInput
              accessibilityLabel="Describe an errand"
              editable={!busy}
              multiline
              nativeID="errand-composer"
              onChangeText={setDraft}
              placeholder="Describe an errand..."
              placeholderTextColor={colors.textMuted}
              style={styles.composerInput}
              value={draft}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Send"
              disabled={busy || draft.trim().length === 0}
              onPress={() => {
                void submitFrom(draft, true);
              }}
              style={({ pressed }) => [
                styles.send,
                (busy || draft.trim().length === 0) && styles.disabled,
                pressed && styles.pressed,
              ]}
            >
              {busy ? (
                <ActivityIndicator color={colors.primaryText} />
              ) : (
                <Text style={styles.sendLabel}>Send</Text>
              )}
            </Pressable>
          </View>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

function MessageBubble({ message }: { message: ChatMessage }) {
  if (message.role === "user") {
    return (
      <View style={styles.userRow}>
        <View style={styles.userBubble}>
          <Text selectable style={styles.userText}>
            {message.content}
          </Text>
        </View>
      </View>
    );
  }

  if (message.role === "assistant") {
    return (
      <View style={styles.assistantCard}>
        <Text selectable style={styles.assistantText}>
          {message.content}
        </Text>
      </View>
    );
  }

  if (message.role === "reminder") {
    return (
      <View style={styles.reminderCard}>
        <View style={styles.reminderHead}>
          <Text style={styles.reminderLabel}>Reminder</Text>
          <Text style={styles.reminderTime}>{formatWhen(message.createdAt)}</Text>
        </View>
        <Text selectable style={styles.reminderText}>
          {message.content}
        </Text>
      </View>
    );
  }

  return (
    <Text selectable style={styles.systemNote}>
      {message.content}
    </Text>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  header: {
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    backgroundColor: colors.surface,
  },
  headerTitle: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  title: {
    fontSize: 16,
    fontWeight: "700",
    color: colors.text,
  },
  headerButton: {
    minHeight: 40,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  headerButtonText: {
    fontSize: 14,
    fontWeight: "700",
    color: colors.text,
  },
  browserLive: {
    backgroundColor: colors.warningBg,
    borderColor: colors.warning,
  },
  browserLiveText: {
    color: colors.warning,
  },
  bannerSlot: {
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
  },
  takeoverBanner: {
    marginHorizontal: spacing.md,
    marginTop: spacing.md,
    padding: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.warning,
    backgroundColor: colors.warningBg,
    gap: spacing.md,
  },
  takeoverText: {
    fontSize: 16,
    lineHeight: 22,
    fontWeight: "600",
    color: colors.text,
  },
  takeoverButton: {
    minHeight: 48,
    borderRadius: radii.md,
    backgroundColor: colors.primary,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.lg,
  },
  takeoverButtonText: {
    fontSize: 16,
    fontWeight: "700",
    color: colors.primaryText,
  },
  streamWrap: {
    flex: 1,
  },
  stream: {
    padding: spacing.md,
    flexGrow: 1,
  },
  streamEmpty: {
    justifyContent: "center",
  },
  column: {
    width: "100%",
    maxWidth: 760,
    alignSelf: "center",
  },
  centered: {
    paddingVertical: spacing.xl,
    alignItems: "center",
  },
  empty: {
    gap: spacing.sm,
  },
  emptyTitle: {
    fontSize: 22,
    fontWeight: "700",
    color: colors.text,
  },
  emptyCopy: {
    fontSize: 15,
    lineHeight: 21,
    color: colors.textSecondary,
    marginBottom: spacing.sm,
  },
  starter: {
    minHeight: 48,
    justifyContent: "center",
    padding: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  starterText: {
    fontSize: 15,
    lineHeight: 21,
    color: colors.text,
  },
  googleReminder: {
    marginTop: spacing.sm,
    padding: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.reminderBorder,
    backgroundColor: colors.reminderBg,
  },
  googleReminderText: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: "600",
    color: colors.text,
  },
  userRow: {
    alignItems: "flex-end",
    marginBottom: spacing.md,
  },
  userBubble: {
    maxWidth: "85%",
    backgroundColor: colors.userBubble,
    borderRadius: radii.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  userText: {
    fontSize: 16,
    lineHeight: 22,
    color: colors.userBubbleText,
  },
  assistantCard: {
    alignSelf: "stretch",
    marginBottom: spacing.md,
    backgroundColor: colors.assistantBubble,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  assistantText: {
    fontSize: 16,
    lineHeight: 23,
    color: colors.text,
  },
  reminderCard: {
    marginBottom: spacing.md,
    backgroundColor: colors.reminderBg,
    borderWidth: 1,
    borderColor: colors.reminderBorder,
    borderRadius: radii.lg,
    padding: spacing.md,
    gap: spacing.sm,
  },
  reminderHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.sm,
  },
  reminderLabel: {
    fontSize: 13,
    fontWeight: "700",
    color: colors.warning,
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  reminderTime: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  reminderText: {
    fontSize: 16,
    lineHeight: 22,
    color: colors.text,
  },
  systemNote: {
    marginBottom: spacing.md,
    textAlign: "center",
    fontSize: 13,
    lineHeight: 18,
    color: colors.textMuted,
    paddingHorizontal: spacing.lg,
  },
  approvalSlot: {
    marginBottom: spacing.md,
  },
  working: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingVertical: spacing.sm,
  },
  workingText: {
    fontSize: 14,
    color: colors.textMuted,
  },
  composerWrap: {
    borderTopWidth: 1,
    borderTopColor: colors.border,
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  composer: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: spacing.sm,
  },
  composerInput: {
    flex: 1,
    minHeight: 44,
    maxHeight: 120,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    fontSize: 16,
    color: colors.text,
    backgroundColor: colors.bg,
  },
  send: {
    minHeight: 44,
    minWidth: 76,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    backgroundColor: colors.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  sendLabel: {
    fontSize: 16,
    fontWeight: "700",
    color: colors.primaryText,
  },
  browserError: {
    marginHorizontal: spacing.md,
    marginTop: spacing.md,
  },
  inlineError: {
    marginBottom: spacing.sm,
    padding: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.danger,
    backgroundColor: colors.dangerBg,
  },
  inlineErrorText: {
    fontSize: 14,
    lineHeight: 20,
    color: colors.danger,
  },
  pressed: {
    opacity: 0.88,
  },
  disabled: {
    opacity: 0.55,
  },
});
