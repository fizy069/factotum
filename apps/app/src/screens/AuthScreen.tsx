import { useState } from "react";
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
import { colors, radii, spacing } from "../theme";
import { useApp } from "../state/AppContext";

type AuthMode = "signin" | "signup";

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return "Something went wrong. Check the server URL and try again.";
}

function normalizeServerUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export default function AuthScreen() {
  const { serverUrl, setServerUrl, signin, signup } = useApp();
  const [mode, setMode] = useState<AuthMode>("signin");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [serverDraft, setServerDraft] = useState(serverUrl);
  const [showServer, setShowServer] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function switchMode(next: AuthMode) {
    setMode(next);
    setError(null);
  }

  async function submit() {
    const trimmedEmail = email.trim();
    const trimmedName = name.trim();
    const nextServer = normalizeServerUrl(serverDraft);

    if (mode === "signup" && !trimmedName) {
      setError("Enter your name.");
      return;
    }
    if (!trimmedEmail) {
      setError("Enter your email.");
      return;
    }
    if (!password) {
      setError("Enter your password.");
      return;
    }
    if (!nextServer) {
      setShowServer(true);
      setError("Enter a server URL.");
      return;
    }
    if (!/^https?:\/\//i.test(nextServer)) {
      setShowServer(true);
      setError("Server URL should start with http:// or https://.");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      if (nextServer !== serverUrl) await setServerUrl(nextServer);
      if (mode === "signup") {
        await signup({ email: trimmedEmail, password, name: trimmedName });
      } else {
        await signin({ email: trimmedEmail, password });
      }
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <ScrollView
        contentContainerStyle={styles.scroll}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        <View style={styles.card}>
          <Text accessibilityRole="header" style={styles.title}>
            Errand
          </Text>
          <Text style={styles.subtitle}>
            Personal agent that finishes ordinary errands — and asks before it acts.
          </Text>

          <View style={styles.segment}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: mode === "signin" }}
              onPress={() => switchMode("signin")}
              style={[styles.segmentItem, mode === "signin" && styles.segmentItemOn]}
            >
              <Text style={[styles.segmentLabel, mode === "signin" && styles.segmentLabelOn]}>
                Sign in
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: mode === "signup" }}
              onPress={() => switchMode("signup")}
              style={[styles.segmentItem, mode === "signup" && styles.segmentItemOn]}
            >
              <Text style={[styles.segmentLabel, mode === "signup" && styles.segmentLabelOn]}>
                Create account
              </Text>
            </Pressable>
          </View>

          {mode === "signup" ? (
            <Field
              label="Name"
              value={name}
              onChangeText={(value) => {
                setName(value);
                setError(null);
              }}
              autoCapitalize="words"
              autoComplete="name"
              textContentType="name"
            />
          ) : null}

          <Field
            label="Email"
            value={email}
            onChangeText={(value) => {
              setEmail(value);
              setError(null);
            }}
            autoCapitalize="none"
            autoComplete="email"
            autoCorrect={false}
            keyboardType="email-address"
            textContentType="emailAddress"
          />

          <Field
            label="Password"
            value={password}
            onChangeText={(value) => {
              setPassword(value);
              setError(null);
            }}
            autoCapitalize="none"
            autoComplete={mode === "signup" ? "password-new" : "password"}
            autoCorrect={false}
            secureTextEntry
            textContentType={mode === "signup" ? "newPassword" : "password"}
          />

          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: showServer }}
            onPress={() => setShowServer((open) => !open)}
            style={styles.advancedToggle}
          >
            <Text style={styles.advancedLabel}>Server URL</Text>
            <Text style={styles.advancedHint}>{showServer ? "Hide" : "Show"}</Text>
          </Pressable>
          {showServer ? (
            <View style={styles.advancedBody}>
              <Text style={styles.advancedHelp}>
                On a phone, point this at your computer's LAN address, for example
                http://192.168.x.x:3001.
              </Text>
              <TextInput
                accessibilityLabel="Server URL"
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                onChangeText={(value) => {
                  setServerDraft(value);
                  setError(null);
                }}
                placeholder="http://192.168.x.x:3001"
                placeholderTextColor={colors.textMuted}
                style={styles.input}
                value={serverDraft}
              />
            </View>
          ) : (
            <Text numberOfLines={1} style={styles.serverPreview}>
              {normalizeServerUrl(serverDraft) || "No server URL set"}
            </Text>
          )}

          {error ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{error}</Text>
            </View>
          ) : null}

          <Pressable
            accessibilityRole="button"
            disabled={submitting}
            onPress={() => {
              void submit();
            }}
            style={({ pressed }) => [
              styles.submit,
              pressed && styles.pressed,
              submitting && styles.disabled,
            ]}
          >
            {submitting ? <ActivityIndicator color={colors.primaryText} /> : null}
            <Text style={styles.submitLabel}>
              {submitting
                ? mode === "signup"
                  ? "Creating account…"
                  : "Signing in…"
                : mode === "signup"
                  ? "Create account"
                  : "Sign in"}
            </Text>
          </Pressable>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Field({
  label,
  value,
  onChangeText,
  secureTextEntry,
  ...rest
}: {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  secureTextEntry?: boolean;
  autoCapitalize?: "none" | "words" | "sentences";
  autoComplete?: "name" | "email" | "password" | "password-new";
  autoCorrect?: boolean;
  keyboardType?: "email-address" | "url" | "default";
  textContentType?: "name" | "emailAddress" | "password" | "newPassword";
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        onChangeText={onChangeText}
        placeholder={label}
        placeholderTextColor={colors.textMuted}
        secureTextEntry={secureTextEntry}
        style={styles.input}
        value={value}
        {...rest}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  scroll: {
    flexGrow: 1,
    justifyContent: "center",
    padding: spacing.lg,
  },
  card: {
    width: "100%",
    maxWidth: 420,
    alignSelf: "center",
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.lg,
    padding: spacing.xl,
  },
  title: {
    fontSize: 32,
    fontWeight: "700",
    color: colors.text,
    letterSpacing: -0.5,
  },
  subtitle: {
    marginTop: spacing.sm,
    fontSize: 16,
    lineHeight: 22,
    color: colors.textSecondary,
  },
  segment: {
    flexDirection: "row",
    marginTop: spacing.xl,
    padding: 4,
    borderRadius: radii.md,
    backgroundColor: colors.surfaceAlt,
  },
  segmentItem: {
    flex: 1,
    minHeight: 40,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
  },
  segmentItemOn: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  segmentLabel: {
    fontSize: 15,
    fontWeight: "600",
    color: colors.textSecondary,
  },
  segmentLabelOn: {
    color: colors.text,
  },
  field: {
    marginTop: spacing.md,
  },
  fieldLabel: {
    marginBottom: spacing.xs,
    fontSize: 13,
    fontWeight: "600",
    color: colors.textSecondary,
  },
  input: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    fontSize: 16,
    color: colors.text,
    backgroundColor: colors.surface,
  },
  advancedToggle: {
    marginTop: spacing.lg,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  advancedLabel: {
    fontSize: 15,
    fontWeight: "600",
    color: colors.text,
  },
  advancedHint: {
    fontSize: 14,
    fontWeight: "600",
    color: colors.textSecondary,
  },
  advancedBody: {
    gap: spacing.sm,
  },
  advancedHelp: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textMuted,
  },
  serverPreview: {
    fontSize: 13,
    color: colors.textMuted,
  },
  errorBox: {
    marginTop: spacing.md,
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
  submit: {
    marginTop: spacing.lg,
    minHeight: 48,
    borderRadius: radii.md,
    backgroundColor: colors.primary,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
  },
  submitLabel: {
    fontSize: 16,
    fontWeight: "700",
    color: colors.primaryText,
  },
  pressed: {
    opacity: 0.88,
  },
  disabled: {
    opacity: 0.7,
  },
});
