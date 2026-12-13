import { useEffect, useRef, useState } from "react";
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
import type { StoredCredentialMeta } from "@personal-assistant/shared";
import { useApp } from "../state/AppContext";
import { colors, radii, spacing } from "../theme";

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return "Something went wrong.";
}

function normalizeServerUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export default function SettingsScreen() {
  const {
    user,
    connectionState,
    signout,
    serverUrl,
    setServerUrl,
    pushStatus,
    googleStatus,
    refreshGoogleStatus,
    connectGoogle,
    disconnectGoogle,
    credentials,
    refreshCredentials,
    addCredential,
    removeCredential,
  } = useApp();

  const [serverDraft, setServerDraft] = useState(serverUrl);
  const [serverMessage, setServerMessage] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [updatingServer, setUpdatingServer] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [googleBusy, setGoogleBusy] = useState(false);
  const [googleError, setGoogleError] = useState<string | null>(null);
  const [domain, setDomain] = useState("");
  const [label, setLabel] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [credentialError, setCredentialError] = useState<string | null>(null);
  const [credentialMessage, setCredentialMessage] = useState<string | null>(null);
  const [savingCredential, setSavingCredential] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const refreshGoogleStatusRef = useRef(refreshGoogleStatus);
  const refreshCredentialsRef = useRef(refreshCredentials);
  refreshGoogleStatusRef.current = refreshGoogleStatus;
  refreshCredentialsRef.current = refreshCredentials;

  useEffect(() => {
    void refreshGoogleStatusRef.current();
    void refreshCredentialsRef.current();
  }, []);

  useEffect(() => {
    setServerDraft(serverUrl);
  }, [serverUrl]);

  const connectedEmail = googleStatus?.email ?? user?.googleEmail ?? null;
  const googleConnected = googleStatus?.connected ?? Boolean(user?.googleConnected);
  const connectionLabel =
    connectionState === "connected"
      ? "Live"
      : connectionState === "reconnecting"
        ? "Reconnecting"
        : "Offline";

  async function updateServer() {
    const next = normalizeServerUrl(serverDraft);
    if (!next || !/^https?:\/\//i.test(next)) {
      setServerError("Server URL should start with http:// or https://.");
      setServerMessage(null);
      return;
    }
    setUpdatingServer(true);
    setServerError(null);
    setServerMessage(null);
    try {
      await setServerUrl(next);
      setServerMessage("Server URL updated.");
    } catch (error) {
      setServerError(errorText(error));
    } finally {
      setUpdatingServer(false);
    }
  }

  async function onSignOut() {
    setSigningOut(true);
    setAccountError(null);
    try {
      await signout();
    } catch (error) {
      setAccountError(errorText(error));
      setSigningOut(false);
    }
  }

  async function onConnectGoogle() {
    setGoogleBusy(true);
    setGoogleError(null);
    try {
      await connectGoogle();
    } catch (error) {
      setGoogleError(errorText(error));
    } finally {
      setGoogleBusy(false);
    }
  }

  async function onDisconnectGoogle() {
    setGoogleBusy(true);
    setGoogleError(null);
    try {
      await disconnectGoogle();
    } catch (error) {
      setGoogleError(errorText(error));
    } finally {
      setGoogleBusy(false);
    }
  }

  async function onAddCredential() {
    const next = {
      domain: domain.trim(),
      label: label.trim(),
      username: username.trim(),
      password,
    };
    if (!next.domain || !next.label || !next.username || !next.password) {
      setCredentialError("Domain, label, username, and password are required.");
      setCredentialMessage(null);
      return;
    }
    setSavingCredential(true);
    setCredentialError(null);
    setCredentialMessage(null);
    try {
      await addCredential(next);
      setDomain("");
      setLabel("");
      setUsername("");
      setPassword("");
      setCredentialMessage("Credential saved.");
    } catch (error) {
      setCredentialError(errorText(error));
    } finally {
      setSavingCredential(false);
    }
  }

  async function onDeleteCredential(id: string) {
    setDeletingId(id);
    setCredentialError(null);
    try {
      await removeCredential(id);
    } catch (error) {
      setCredentialError(errorText(error));
    } finally {
      setDeletingId(null);
    }
  }

  const pushCopy = describePush(pushStatus);

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        <View style={styles.column}>
          <Text accessibilityRole="header" style={styles.pageTitle}>
            Settings
          </Text>

          <View style={styles.card}>
            <Text style={styles.cardTitle}>Account</Text>
            <Text style={styles.name}>{user?.name || "Signed in"}</Text>
            <Text style={styles.muted}>{user?.email}</Text>
            <View style={styles.pillRow}>
              <Text style={styles.fieldLabel}>Connection</Text>
              <View
                style={[
                  styles.pill,
                  connectionState === "connected" && styles.pillLive,
                  connectionState === "reconnecting" && styles.pillReconnect,
                  connectionState === "offline" && styles.pillOffline,
                ]}
              >
                <Text
                  style={[
                    styles.pillText,
                    connectionState === "connected" && styles.pillTextLive,
                    connectionState === "reconnecting" && styles.pillTextReconnect,
                    connectionState === "offline" && styles.pillTextOffline,
                  ]}
                >
                  {connectionLabel}
                </Text>
              </View>
            </View>
            {accountError ? <ErrorBox message={accountError} /> : null}
            <Pressable
              accessibilityRole="button"
              disabled={signingOut}
              onPress={() => {
                void onSignOut();
              }}
              style={({ pressed }) => [styles.dangerButton, pressed && styles.pressed, signingOut && styles.disabled]}
            >
              {signingOut ? <ActivityIndicator color={colors.danger} /> : null}
              <Text style={styles.dangerLabel}>Sign out</Text>
            </Pressable>
          </View>

          <View style={styles.card}>
            <Text style={styles.cardTitle}>Google (Gmail & Calendar)</Text>
            <Text style={styles.body}>
              {googleConnected
                ? connectedEmail
                  ? `Connected as ${connectedEmail}`
                  : "Connected"
                : "Not connected"}
            </Text>
            {googleStatus?.configured === false ? (
              <View style={styles.hintBox}>
                <Text style={styles.hintText}>
                  Google is not configured on the server. Set GOOGLE_CLIENT_ID and
                  GOOGLE_CLIENT_SECRET in the server .env, then restart the server.
                </Text>
              </View>
            ) : null}
            {googleError ? <ErrorBox message={googleError} /> : null}
            {googleConnected ? (
              <Pressable
                accessibilityRole="button"
                disabled={googleBusy}
                onPress={() => {
                  void onDisconnectGoogle();
                }}
                style={({ pressed }) => [styles.dangerButton, pressed && styles.pressed, googleBusy && styles.disabled]}
              >
                {googleBusy ? <ActivityIndicator color={colors.danger} /> : null}
                <Text style={styles.dangerLabel}>Disconnect Google</Text>
              </Pressable>
            ) : (
              <Pressable
                accessibilityRole="button"
                disabled={googleBusy || googleStatus?.configured === false}
                onPress={() => {
                  void onConnectGoogle();
                }}
                style={({ pressed }) => [
                  styles.primaryButton,
                  pressed && styles.pressed,
                  (googleBusy || googleStatus?.configured === false) && styles.disabled,
                ]}
              >
                {googleBusy ? <ActivityIndicator color={colors.primaryText} /> : null}
                <Text style={styles.primaryLabel}>Connect Google</Text>
              </Pressable>
            )}
          </View>

          <View style={styles.card}>
            <Text style={styles.cardTitle}>Saved Site Credentials (Playwright Vault)</Text>
            <Text style={styles.body}>
              Filled directly in the server browser outside the AI prompt. Passwords are encrypted
              and never shown to the model.
            </Text>
            {credentials.length === 0 ? (
              <Text style={styles.muted}>No saved credentials yet.</Text>
            ) : (
              credentials.map((credential) => (
                <CredentialRow
                  key={credential.id}
                  credential={credential}
                  deleting={deletingId === credential.id}
                  onDelete={() => {
                    void onDeleteCredential(credential.id);
                  }}
                />
              ))
            )}
            {credentialMessage ? (
              <View style={styles.successBox}>
                <Text style={styles.successText}>{credentialMessage}</Text>
              </View>
            ) : null}
            {credentialError ? <ErrorBox message={credentialError} /> : null}
            <Text style={styles.formHeading}>Add a credential</Text>
            <Field label="Domain" value={domain} onChangeText={setDomain} autoCapitalize="none" placeholder="airline.example" />
            <Field label="Label" value={label} onChangeText={setLabel} placeholder="Airline account" />
            <Field
              label="Username"
              value={username}
              onChangeText={setUsername}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="you@email.com"
            />
            <Field
              label="Password"
              value={password}
              onChangeText={setPassword}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
              placeholder="Password"
            />
            <Pressable
              accessibilityRole="button"
              disabled={savingCredential}
              onPress={() => {
                void onAddCredential();
              }}
              style={({ pressed }) => [styles.primaryButton, pressed && styles.pressed, savingCredential && styles.disabled]}
            >
              {savingCredential ? <ActivityIndicator color={colors.primaryText} /> : null}
              <Text style={styles.primaryLabel}>Save credential</Text>
            </Pressable>
          </View>

          <View style={styles.card}>
            <Text style={styles.cardTitle}>Server & Notifications</Text>
            <Text style={styles.fieldLabel}>Server URL</Text>
            <TextInput
              accessibilityLabel="Server URL"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              onChangeText={(value) => {
                setServerDraft(value);
                setServerError(null);
                setServerMessage(null);
              }}
              placeholder="http://192.168.x.x:3001"
              placeholderTextColor={colors.textMuted}
              style={styles.input}
              value={serverDraft}
            />
            {serverMessage ? (
              <View style={styles.successBox}>
                <Text style={styles.successText}>{serverMessage}</Text>
              </View>
            ) : null}
            {serverError ? <ErrorBox message={serverError} /> : null}
            <Pressable
              accessibilityRole="button"
              disabled={updatingServer}
              onPress={() => {
                void updateServer();
              }}
              style={({ pressed }) => [styles.primaryButton, pressed && styles.pressed, updatingServer && styles.disabled]}
            >
              {updatingServer ? <ActivityIndicator color={colors.primaryText} /> : null}
              <Text style={styles.primaryLabel}>Update</Text>
            </Pressable>
            <Text style={styles.formHeading}>Push notifications</Text>
            <Text style={styles.body}>{pushCopy}</Text>
          </View>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function describePush(
  push: { status: "registered" | "unsupported" | "denied" | "error"; token?: string; message?: string } | null,
): string {
  if (!push) return "Push registration has not run yet.";
  const title =
    push.status === "registered"
      ? "Registered"
      : push.status === "unsupported"
        ? "Unsupported on this device"
        : push.status === "denied"
          ? "Permission denied"
          : "Registration error";
  return push.message ? `${title}. ${push.message}` : `${title}.`;
}

function CredentialRow({
  credential,
  deleting,
  onDelete,
}: {
  credential: StoredCredentialMeta;
  deleting: boolean;
  onDelete: () => void;
}) {
  return (
    <View style={styles.credential}>
      <View style={styles.credentialCopy}>
        <Text style={styles.credentialLabel}>{credential.label}</Text>
        <Text style={styles.muted}>{credential.domain}</Text>
        <Text style={styles.muted}>{credential.usernameHint}</Text>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Delete ${credential.label}`}
        disabled={deleting}
        onPress={onDelete}
        style={({ pressed }) => [styles.deleteButton, pressed && styles.pressed, deleting && styles.disabled]}
      >
        {deleting ? <ActivityIndicator color={colors.danger} size="small" /> : <Text style={styles.deleteLabel}>Delete</Text>}
      </Pressable>
    </View>
  );
}

function Field({
  label,
  value,
  onChangeText,
  placeholder,
  secureTextEntry,
  autoCapitalize = "sentences",
  autoCorrect = true,
}: {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  placeholder?: string;
  secureTextEntry?: boolean;
  autoCapitalize?: "none" | "sentences" | "words";
  autoCorrect?: boolean;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        autoCapitalize={autoCapitalize}
        autoCorrect={autoCorrect}
        onChangeText={onChangeText}
        placeholder={placeholder ?? label}
        placeholderTextColor={colors.textMuted}
        secureTextEntry={secureTextEntry}
        style={styles.input}
        value={value}
      />
    </View>
  );
}

function ErrorBox({ message }: { message: string }) {
  return (
    <View style={styles.errorBox}>
      <Text style={styles.errorText}>{message}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  content: {
    padding: spacing.lg,
    alignItems: "center",
  },
  column: {
    width: "100%",
    maxWidth: 720,
    gap: spacing.lg,
  },
  pageTitle: {
    fontSize: 28,
    fontWeight: "700",
    color: colors.text,
    letterSpacing: -0.4,
  },
  card: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.lg,
    padding: spacing.lg,
    gap: spacing.md,
  },
  cardTitle: {
    fontSize: 18,
    fontWeight: "700",
    color: colors.text,
  },
  name: {
    fontSize: 16,
    fontWeight: "600",
    color: colors.text,
  },
  body: {
    fontSize: 15,
    lineHeight: 21,
    color: colors.textSecondary,
  },
  muted: {
    fontSize: 14,
    lineHeight: 20,
    color: colors.textMuted,
  },
  pillRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  pill: {
    minHeight: 28,
    paddingHorizontal: spacing.md,
    borderRadius: radii.full,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
  },
  pillLive: {
    backgroundColor: colors.successBg,
    borderColor: colors.success,
  },
  pillReconnect: {
    backgroundColor: colors.warningBg,
    borderColor: colors.warning,
  },
  pillOffline: {
    backgroundColor: colors.surfaceAlt,
    borderColor: colors.borderStrong,
  },
  pillText: {
    fontSize: 13,
    fontWeight: "700",
  },
  pillTextLive: {
    color: colors.success,
  },
  pillTextReconnect: {
    color: colors.warning,
  },
  pillTextOffline: {
    color: colors.textSecondary,
  },
  hintBox: {
    padding: spacing.md,
    borderRadius: radii.md,
    backgroundColor: colors.infoBg,
    borderWidth: 1,
    borderColor: colors.info,
  },
  hintText: {
    fontSize: 14,
    lineHeight: 20,
    color: colors.info,
  },
  credential: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
  },
  credentialCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  credentialLabel: {
    fontSize: 15,
    fontWeight: "700",
    color: colors.text,
  },
  formHeading: {
    marginTop: spacing.sm,
    fontSize: 15,
    fontWeight: "700",
    color: colors.text,
  },
  field: {
    gap: spacing.xs,
  },
  fieldLabel: {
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
  primaryButton: {
    minHeight: 44,
    borderRadius: radii.md,
    backgroundColor: colors.primary,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
  },
  primaryLabel: {
    fontSize: 15,
    fontWeight: "700",
    color: colors.primaryText,
  },
  dangerButton: {
    minHeight: 44,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.danger,
    backgroundColor: colors.dangerBg,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
  },
  dangerLabel: {
    fontSize: 15,
    fontWeight: "700",
    color: colors.danger,
  },
  deleteButton: {
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.danger,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.surface,
  },
  deleteLabel: {
    fontSize: 14,
    fontWeight: "700",
    color: colors.danger,
  },
  errorBox: {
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
  successBox: {
    padding: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.success,
    backgroundColor: colors.successBg,
  },
  successText: {
    fontSize: 14,
    fontWeight: "600",
    color: colors.success,
  },
  pressed: {
    opacity: 0.88,
  },
  disabled: {
    opacity: 0.55,
  },
});
