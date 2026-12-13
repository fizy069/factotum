import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useApp } from "../state/AppContext";
import { colors, radii, spacing } from "../theme";

const PLACEHOLDER = `# Preferences

- Party size:
- Dietary limits:
- Home city:
- Usual airlines:
- Notes:
`;

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return "Could not save preferences.";
}

function formatWhen(iso: string | null | undefined): string {
  if (!iso) return "Not saved yet";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export default function PreferencesScreen() {
  const { preferences, refreshPreferences, savePreferences } = useApp();
  const serverContent = preferences?.content ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const value = draft ?? serverContent;
  const dirty = value !== serverContent;
  const refreshPreferencesRef = useRef(refreshPreferences);
  refreshPreferencesRef.current = refreshPreferences;

  useEffect(() => {
    void refreshPreferencesRef.current();
  }, []);

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 3000);
    return () => clearTimeout(timer);
  }, [saved]);

  function revert() {
    setDraft(null);
    setSaved(false);
    setError(null);
  }

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await savePreferences(value);
      setDraft(null);
      setSaved(true);
    } catch (caught) {
      setError(errorText(caught));
      setSaved(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <View style={styles.header}>
        <Text accessibilityRole="header" style={styles.title}>
          Preferences
        </Text>
        <Text style={styles.subtitle}>Stored as preferences.md and loaded into your next task.</Text>
        <View style={styles.metaRow}>
          <Text style={styles.meta}>
            {preferences ? `Last saved ${formatWhen(preferences.updatedAt)}` : "Loading preferences…"}
          </Text>
          {dirty ? (
            <View style={styles.unsaved}>
              <Text style={styles.unsavedText}>Unsaved changes</Text>
            </View>
          ) : null}
        </View>
      </View>

      <View style={styles.editorWrap}>
        <TextInput
          accessibilityLabel="preferences.md"
          autoCapitalize="sentences"
          editable={!saving}
          multiline
          onChangeText={(text) => {
            setDraft(text);
            setSaved(false);
            setError(null);
          }}
          placeholder={PLACEHOLDER}
          placeholderTextColor={colors.textMuted}
          scrollEnabled
          style={styles.editor}
          textAlignVertical="top"
          value={value}
        />
      </View>

      {saved ? (
        <View style={styles.savedBanner}>
          <Text style={styles.savedText}>Saved preferences.md</Text>
        </View>
      ) : null}
      {error ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}

      <View style={styles.actions}>
        <Pressable
          accessibilityRole="button"
          disabled={!dirty || saving}
          onPress={revert}
          style={({ pressed }) => [
            styles.secondary,
            (!dirty || saving) && styles.disabled,
            pressed && styles.pressed,
          ]}
        >
          <Text style={styles.secondaryLabel}>Revert</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={!dirty || saving}
          onPress={() => {
            void save();
          }}
          style={({ pressed }) => [
            styles.primary,
            (!dirty || saving) && styles.disabled,
            pressed && styles.pressed,
          ]}
        >
          {saving ? <ActivityIndicator color={colors.primaryText} /> : null}
          <Text style={styles.primaryLabel}>Save preferences.md</Text>
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  );
}

const mono = Platform.select({
  ios: "Menlo",
  android: "monospace",
  web: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  default: "monospace",
});

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  header: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.md,
    gap: spacing.xs,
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
  metaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  meta: {
    fontSize: 13,
    color: colors.textMuted,
  },
  unsaved: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderRadius: radii.full,
    backgroundColor: colors.warningBg,
    borderWidth: 1,
    borderColor: colors.warning,
  },
  unsavedText: {
    fontSize: 12,
    fontWeight: "700",
    color: colors.warning,
  },
  editorWrap: {
    flex: 1,
    minHeight: 240,
    marginHorizontal: spacing.lg,
    marginBottom: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.lg,
    backgroundColor: colors.surface,
    overflow: "hidden",
  },
  editor: {
    flex: 1,
    padding: spacing.md,
    fontSize: 15,
    lineHeight: 22,
    color: colors.text,
    fontFamily: mono,
    textAlignVertical: "top",
  },
  savedBanner: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    padding: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.success,
    backgroundColor: colors.successBg,
  },
  savedText: {
    fontSize: 14,
    fontWeight: "700",
    color: colors.success,
  },
  errorBanner: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    padding: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.danger,
    backgroundColor: colors.dangerBg,
  },
  errorText: {
    fontSize: 14,
    lineHeight: 20,
    color: colors.danger,
  },
  actions: {
    flexDirection: "row",
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    backgroundColor: colors.surface,
  },
  secondary: {
    minHeight: 44,
    paddingHorizontal: spacing.lg,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.surface,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryLabel: {
    fontSize: 15,
    fontWeight: "700",
    color: colors.text,
  },
  primary: {
    flex: 1,
    minHeight: 44,
    paddingHorizontal: spacing.lg,
    borderRadius: radii.md,
    backgroundColor: colors.primary,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
  },
  primaryLabel: {
    fontSize: 15,
    fontWeight: "700",
    color: colors.primaryText,
  },
  pressed: {
    opacity: 0.88,
  },
  disabled: {
    opacity: 0.5,
  },
});
