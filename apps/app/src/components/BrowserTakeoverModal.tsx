import type { BrowserInputEvent, BrowserTakeoverReason, BrowserTakeoverSession } from "@personal-assistant/shared";
import { useCallback, useEffect, useRef, useState, type ComponentRef } from "react";
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
} from "react-native";
import type { ApiClient, ScreenshotPayload } from "../api/client";
import { DESKTOP_BREAKPOINT, colors, radii, spacing } from "../theme";

const HIT_MIN = 44;
const POLL_MS = 1500;

export type BrowserTakeoverModalProps = {
  visible: boolean;
  taskId: string;
  takeover: BrowserTakeoverSession | null;
  client: ApiClient;
  onComplete: (note?: string) => Promise<void>;
  onClose: () => void;
};

type PressState = { pressed: boolean; hovered?: boolean; focused?: boolean };

type DomRectLike = { left: number; top: number; width: number; height: number };

type PointEvent = {
  locationX?: number;
  locationY?: number;
  offsetX?: number;
  offsetY?: number;
  clientX?: number;
  clientY?: number;
  pageX?: number;
  pageY?: number;
  type?: string;
  target?: unknown;
  currentTarget?: unknown;
  changedTouches?: Array<{
    locationX?: number;
    locationY?: number;
    clientX?: number;
    clientY?: number;
    pageX?: number;
    pageY?: number;
  }>;
};

const REASON_LABEL: Record<BrowserTakeoverReason, string> = {
  two_factor: "2FA",
  captcha: "CAPTCHA",
  login_required: "Login",
  payment_or_confirmation: "Payment / Confirmation",
  site_blocked: "Site Blocked",
  manual: "Manual",
};

const QUICK_KEYS = [
  { label: "Enter", key: "Enter" },
  { label: "Tab", key: "Tab" },
  { label: "Backspace", key: "Backspace" },
] as const;

export function BrowserTakeoverModal({
  visible,
  taskId,
  takeover,
  client,
  onComplete,
  onClose,
}: BrowserTakeoverModalProps) {
  const { width, height } = useWindowDimensions();
  const desktop = width >= DESKTOP_BREAKPOINT;
  const stageMinHeight = Math.round(Math.max(240, Math.min(height * (desktop ? 0.5 : 0.38), 760)));

  const [shot, setShot] = useState<ScreenshotPayload | null>(null);
  const [urlDraft, setUrlDraft] = useState("");
  const [textDraft, setTextDraft] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [completeError, setCompleteError] = useState<string | null>(null);
  const [ripple, setRipple] = useState<{ x: number; y: number } | null>(null);
  const [trackedTaskId, setTrackedTaskId] = useState(taskId);
  const urlFocused = useRef(false);
  if (trackedTaskId !== taskId) {
    setTrackedTaskId(taskId);
    setShot(null);
    setTextDraft("");
    setPollError(null);
    setActionError(null);
    urlFocused.current = false;
  }

  const stageRef = useRef<ComponentRef<typeof Pressable>>(null);
  const layoutRef = useRef({ width: 0, height: 0 });
  const shotRef = useRef<ScreenshotPayload | null>(null);
  const inFlightRef = useRef(0);
  const pollToken = useRef(0);
  const visibleRef = useRef(visible);
  const rippleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  shotRef.current = shot;
  visibleRef.current = visible;

  const refreshShot = useCallback(async () => {
    if (inFlightRef.current > 0) return;
    const token = ++pollToken.current;
    try {
      const next = await client.getTakeoverScreenshot(taskId);
      if (!visibleRef.current || token !== pollToken.current || inFlightRef.current > 0) return;
      setShot(next);
      setPollError(null);
    } catch (error) {
      if (!visibleRef.current || token !== pollToken.current) return;
      setPollError(messageFrom(error, "Couldn’t refresh the page."));
    }
  }, [client, taskId]);

  useEffect(() => {
    if (visible) return;
    setShot(null);
    setRipple(null);
    setPollError(null);
    setActionError(null);
    setCompleteError(null);
    setTextDraft("");
    setNote("");
    setUrlDraft("");
    setCompleting(false);
    setBusy(false);
    urlFocused.current = false;
  }, [visible]);

  useEffect(() => {
    if (!visible || urlFocused.current) return;
    const nextUrl = shot?.url || takeover?.currentUrl;
    if (nextUrl) setUrlDraft(nextUrl);
  }, [visible, shot?.url, takeover?.currentUrl]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      if (cancelled) return;
      await refreshShot();
      if (!cancelled) timer = setTimeout(() => void tick(), POLL_MS);
    };

    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [visible, refreshShot]);

  useEffect(() => {
    if (!visible || Platform.OS !== "web" || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible, onClose]);

  useEffect(() => {
    return () => {
      if (rippleTimer.current) clearTimeout(rippleTimer.current);
    };
  }, []);

  async function runInput(input: BrowserInputEvent): Promise<boolean> {
    if (inFlightRef.current > 0) return false;
    inFlightRef.current += 1;
    setBusy(true);
    const token = ++pollToken.current;
    setActionError(null);
    try {
      const result: unknown = await client.sendTakeoverInput(taskId, input);
      const returned = asScreenshot(result);
      const next = returned ?? (await client.getTakeoverScreenshot(taskId));
      if (visibleRef.current && token === pollToken.current) {
        setShot(next);
        setPollError(null);
      }
      return true;
    } catch (error) {
      if (visibleRef.current && token === pollToken.current) {
        setActionError(messageFrom(error, "The browser didn’t accept that input."));
      }
      return false;
    } finally {
      inFlightRef.current = Math.max(0, inFlightRef.current - 1);
      setBusy(inFlightRef.current > 0);
    }
  }

  function showRipple(x: number, y: number) {
    setRipple({ x, y });
    if (rippleTimer.current) clearTimeout(rippleTimer.current);
    rippleTimer.current = setTimeout(() => setRipple(null), 450);
  }

  function onStagePress(event: GestureResponderEvent) {
    const nativeType = (event.nativeEvent as unknown as PointEvent).type;
    if (nativeType === "keydown" || nativeType === "keyup" || nativeType === "keypress") return;
    const current = shotRef.current;
    if (!current || inFlightRef.current > 0) return;
    const point = readTapPoint(event, stageRef.current, layoutRef.current);
    if (!point) return;
    const mapped = mapToViewport(
      point.x,
      point.y,
      point.width,
      point.height,
      current.viewportWidth,
      current.viewportHeight,
    );
    if (!mapped) return;
    showRipple(point.x, point.y);
    void runInput({ type: "click", x: mapped.x, y: mapped.y });
  }

  function goToUrl() {
    const url = toHttpUrl(urlDraft);
    if (!url) {
      setActionError("Enter an http or https address.");
      return;
    }
    setUrlDraft(url);
    void runInput({ type: "navigate", url });
  }

  function sendTypedText() {
    if (textDraft.length === 0 || inFlightRef.current > 0) return;
    const text = textDraft;
    void runInput({ type: "type", text }).then((ok) => {
      if (ok && visibleRef.current) setTextDraft("");
    });
  }

  function scrollBy(direction: 1 | -1) {
    const viewportHeight = shotRef.current?.viewportHeight ?? 800;
    const deltaY = direction * Math.max(160, Math.round(viewportHeight * 0.7));
    void runInput({ type: "scroll", deltaX: 0, deltaY });
  }

  async function finish() {
    if (completing) return;
    setCompleting(true);
    setCompleteError(null);
    const trimmed = note.trim();
    try {
      await onComplete(trimmed ? trimmed : undefined);
    } catch (error) {
      if (visibleRef.current) {
        setCompleteError(messageFrom(error, "Couldn’t hand control back. Try again."));
      }
    } finally {
      if (visibleRef.current) setCompleting(false);
    }
  }

  const instruction =
    takeover?.instruction?.trim() ||
    "Finish this step in the browser, then tap I'm done.";
  const reason = takeover ? REASON_LABEL[takeover.reason] : null;
  const topInset = Platform.OS === "android" ? (StatusBar.currentHeight ?? 0) : 0;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      onRequestClose={onClose}
      presentationStyle="fullScreen"
      statusBarTranslucent
      supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]}
    >
      <View style={[styles.screen, { paddingTop: topInset }]} accessibilityViewIsModal>
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={Platform.OS === "ios" ? "padding" : undefined}
        >
          <ScrollView
            style={styles.flex}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
          >
            <View style={[styles.column, desktop ? styles.columnDesktop : null]}>
              <View style={styles.topBar}>
                <View style={styles.titleWrap}>
                  <Text accessibilityRole="header" style={styles.title}>
                    Browser Takeover
                  </Text>
                  {reason ? (
                    <View
                      style={[
                        styles.reasonBadge,
                        takeover?.reason === "payment_or_confirmation" ? styles.reasonWarn : null,
                        takeover?.reason === "site_blocked" ? styles.reasonDanger : null,
                      ]}
                    >
                      <Text
                        style={[
                          styles.reasonText,
                          takeover?.reason === "payment_or_confirmation" ? styles.reasonWarnText : null,
                          takeover?.reason === "site_blocked" ? styles.reasonDangerText : null,
                        ]}
                      >
                        {reason}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Close"
                  onPress={onClose}
                  style={(state) => [styles.closeButton, pressStyle(state, "quiet")]}
                >
                  <Text style={styles.closeText}>Close</Text>
                </Pressable>
              </View>

              <View style={styles.instruction}>
                <Text selectable style={styles.instructionText}>
                  {instruction}
                </Text>
              </View>

              <View style={styles.nav}>
                <View style={styles.navButtons}>
                  <NavButton label="Back" disabled={busy} onPress={() => void runInput({ type: "back" })} />
                  <NavButton label="Reload" disabled={busy} onPress={() => void runInput({ type: "reload" })} />
                </View>
                <View style={styles.urlRow}>
                  <TextInput
                    value={urlDraft}
                    onChangeText={setUrlDraft}
                    onFocus={() => {
                      urlFocused.current = true;
                    }}
                    onBlur={() => {
                      urlFocused.current = false;
                    }}
                    onSubmitEditing={goToUrl}
                    placeholder="https://"
                    placeholderTextColor={colors.textMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    spellCheck={false}
                    keyboardType="url"
                    inputMode="url"
                    returnKeyType="go"
                    editable={!busy}
                    selectTextOnFocus
                    maxLength={4000}
                    style={styles.urlInput}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Go"
                    disabled={busy || urlDraft.trim().length === 0}
                    onPress={goToUrl}
                    style={(state) => [
                      styles.goButton,
                      busy || urlDraft.trim().length === 0 ? styles.disabled : null,
                      pressStyle(state, "fill"),
                    ]}
                  >
                    <Text style={styles.goText}>Go</Text>
                  </Pressable>
                </View>
              </View>

              {pollError && shot ? (
                <Text accessibilityLiveRegion="polite" style={styles.staleNote}>
                  Showing the last frame. {pollError}
                </Text>
              ) : null}

              <View style={[styles.stageFrame, { minHeight: stageMinHeight }]}>
                {shot ? (
                  <Pressable
                    ref={stageRef}
                    collapsable={false}
                    accessibilityRole="imagebutton"
                    accessibilityLabel={
                      shot.title
                        ? `Live browser page, ${shot.title}. Tap to click.`
                        : "Live browser page. Tap to click."
                    }
                    onLayout={(event) => {
                      const { width: laidOutWidth, height: laidOutHeight } = event.nativeEvent.layout;
                      layoutRef.current = { width: laidOutWidth, height: laidOutHeight };
                    }}
                    onPress={onStagePress}
                    style={styles.stage}
                  >
                    <Image
                      pointerEvents="none"
                      accessible={false}
                      resizeMode="contain"
                      style={StyleSheet.absoluteFill}
                      source={{ uri: screenshotUri(shot) }}
                    />
                    {ripple ? (
                      <View
                        pointerEvents="none"
                        style={[styles.ripple, { left: ripple.x - 11, top: ripple.y - 11 }]}
                      />
                    ) : null}
                  </Pressable>
                ) : (
                  <View style={[styles.stage, styles.stagePlaceholder]}>
                    {pollError ? null : <ActivityIndicator color={colors.primary} />}
                    <Text style={styles.placeholderText}>
                      {pollError ? pollError : "Loading the page…"}
                    </Text>
                    {pollError ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => void refreshShot()}
                        style={(state) => [styles.retryButton, pressStyle(state, "quiet")]}
                      >
                        <Text style={styles.retryText}>Retry</Text>
                      </Pressable>
                    ) : null}
                  </View>
                )}
                {busy ? (
                  <View pointerEvents="none" style={styles.updating}>
                    <View style={styles.updatingChip}>
                      <ActivityIndicator size="small" color={colors.primary} />
                      <Text style={styles.updatingText}>Updating</Text>
                    </View>
                  </View>
                ) : null}
              </View>

              <View style={styles.toolbar}>
                <View style={styles.typeRow}>
                  <TextInput
                    value={textDraft}
                    onChangeText={setTextDraft}
                    onSubmitEditing={sendTypedText}
                    placeholder="Type text (e.g. 2FA code, email, card)..."
                    placeholderTextColor={colors.textMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!busy}
                    returnKeyType="send"
                    maxLength={20_000}
                    style={styles.typeInput}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Type"
                    disabled={busy || textDraft.length === 0}
                    onPress={sendTypedText}
                    style={(state) => [
                      styles.typeButton,
                      busy || textDraft.length === 0 ? styles.disabled : null,
                      pressStyle(state, "fill"),
                    ]}
                  >
                    <Text style={styles.typeButtonText}>Type</Text>
                  </Pressable>
                </View>

                <View style={styles.pills}>
                  {QUICK_KEYS.map((item) => (
                    <QuickPill
                      key={item.key}
                      label={item.label}
                      disabled={busy}
                      onPress={() => void runInput({ type: "key", key: item.key })}
                    />
                  ))}
                  <QuickPill label="Scroll ↓" disabled={busy} onPress={() => scrollBy(1)} />
                  <QuickPill label="Scroll ↑" disabled={busy} onPress={() => scrollBy(-1)} />
                </View>

                <TextInput
                  value={note}
                  onChangeText={setNote}
                  placeholder="Optional note about what you finished"
                  placeholderTextColor={colors.textMuted}
                  multiline
                  maxLength={2000}
                  textAlignVertical="top"
                  style={styles.noteInput}
                />

                {actionError ? (
                  <Text accessibilityLiveRegion="polite" style={styles.errorText}>
                    {actionError}
                  </Text>
                ) : null}
                {completeError ? (
                  <Text accessibilityLiveRegion="polite" style={styles.errorText}>
                    {completeError}
                  </Text>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="I’m done — continue agent"
                  accessibilityState={{ disabled: completing, busy: completing }}
                  disabled={completing}
                  onPress={() => void finish()}
                  style={(state) => [
                    styles.doneButton,
                    completing ? styles.disabled : null,
                    pressStyle(state, "fill"),
                  ]}
                >
                  {completing ? (
                    <ActivityIndicator color={colors.primaryText} />
                  ) : (
                    <Text style={styles.doneText}>I'm done — continue agent</Text>
                  )}
                </Pressable>
              </View>
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

function NavButton({
  label,
  disabled,
  onPress,
}: {
  label: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={(state) => [
        styles.navButton,
        disabled ? styles.disabled : null,
        pressStyle(state, "quiet"),
      ]}
    >
      <Text style={styles.navButtonText}>{label}</Text>
    </Pressable>
  );
}

function QuickPill({
  label,
  disabled,
  onPress,
}: {
  label: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={(state) => [
        styles.pill,
        disabled ? styles.disabled : null,
        pressStyle(state, "quiet"),
      ]}
    >
      <Text style={styles.pillText}>{label}</Text>
    </Pressable>
  );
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

function screenshotUri(shot: ScreenshotPayload): string {
  if (shot.imageBase64.startsWith("data:")) return shot.imageBase64;
  const encoded = shot.imageBase64.replace(/\s/g, "");
  return `data:${shot.mimeType};base64,${encoded}`;
}

function asScreenshot(value: unknown): ScreenshotPayload | null {
  if (typeof value !== "object" || value === null) return null;
  const shot = value as Partial<ScreenshotPayload>;
  if (typeof shot.imageBase64 !== "string" || shot.imageBase64.length === 0) return null;
  if (typeof shot.mimeType !== "string") return null;
  if (typeof shot.viewportWidth !== "number" || typeof shot.viewportHeight !== "number") return null;
  return {
    imageBase64: shot.imageBase64,
    mimeType: shot.mimeType,
    url: typeof shot.url === "string" ? shot.url : "",
    title: typeof shot.title === "string" ? shot.title : "",
    viewportWidth: shot.viewportWidth,
    viewportHeight: shot.viewportHeight,
  };
}

function toHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function messageFrom(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return fallback;
}

/**
 * Map a tap inside the rendered (letterboxed) screenshot back to viewport pixels.
 * `resizeMode="contain"` centers the image, so clicks in the empty bars are ignored.
 */
function mapToViewport(
  tapX: number,
  tapY: number,
  boxWidth: number,
  boxHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number } | null {
  if (boxWidth <= 0 || boxHeight <= 0 || viewportWidth <= 0 || viewportHeight <= 0) return null;
  const imageAspect = viewportWidth / viewportHeight;
  const boxAspect = boxWidth / boxHeight;
  let renderedWidth: number;
  let renderedHeight: number;
  let originX: number;
  let originY: number;
  if (boxAspect > imageAspect) {
    renderedHeight = boxHeight;
    renderedWidth = boxHeight * imageAspect;
    originX = (boxWidth - renderedWidth) / 2;
    originY = 0;
  } else {
    renderedWidth = boxWidth;
    renderedHeight = boxWidth / imageAspect;
    originX = 0;
    originY = (boxHeight - renderedHeight) / 2;
  }
  const localX = tapX - originX;
  const localY = tapY - originY;
  if (localX < -0.5 || localY < -0.5 || localX > renderedWidth + 0.5 || localY > renderedHeight + 0.5) {
    return null;
  }
  const x = clamp(Math.round((localX / renderedWidth) * viewportWidth), 0, viewportWidth - 1);
  const y = clamp(Math.round((localY / renderedHeight) * viewportHeight), 0, viewportHeight - 1);
  return { x, y };
}

function readTapPoint(
  event: GestureResponderEvent,
  stage: unknown,
  layout: { width: number; height: number },
): { x: number; y: number; width: number; height: number } | null {
  const native = event.nativeEvent as unknown as PointEvent;
  const touch = native.changedTouches?.[0];

  if (Platform.OS !== "web") {
    const x = firstNumber(native.locationX, touch?.locationX);
    const y = firstNumber(native.locationY, touch?.locationY);
    if (x === null || y === null || layout.width <= 0 || layout.height <= 0) return null;
    return { x, y, width: layout.width, height: layout.height };
  }

  const node =
    resolveDomNode(stage) ??
    resolveDomNode(event.currentTarget) ??
    resolveDomNode(native.currentTarget) ??
    resolveDomNode(native.target);

  const clientX = firstNumber(native.clientX, touch?.clientX);
  const clientY = firstNumber(native.clientY, touch?.clientY);
  if (node && clientX !== null && clientY !== null) {
    const rect = node.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return {
        x: clientX - rect.left,
        y: clientY - rect.top,
        width: rect.width,
        height: rect.height,
      };
    }
  }

  const pageX = firstNumber(native.pageX, touch?.pageX);
  const pageY = firstNumber(native.pageY, touch?.pageY);
  if (node && pageX !== null && pageY !== null && typeof window !== "undefined") {
    const rect = node.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return {
        x: pageX - window.scrollX - rect.left,
        y: pageY - window.scrollY - rect.top,
        width: rect.width,
        height: rect.height,
      };
    }
  }

  if (typeof native.offsetX === "number" && typeof native.offsetY === "number") {
    const target = resolveDomNode(native.target);
    if (node && target) {
      const stageRect = node.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      if (stageRect.width > 0 && stageRect.height > 0) {
        return {
          x: native.offsetX + (targetRect.left - stageRect.left),
          y: native.offsetY + (targetRect.top - stageRect.top),
          width: stageRect.width,
          height: stageRect.height,
        };
      }
    }
    if (layout.width > 0 && layout.height > 0) {
      return { x: native.offsetX, y: native.offsetY, width: layout.width, height: layout.height };
    }
  }

  const locationX = firstNumber(native.locationX, touch?.locationX);
  const locationY = firstNumber(native.locationY, touch?.locationY);
  if (locationX === null || locationY === null || layout.width <= 0 || layout.height <= 0) return null;
  return { x: locationX, y: locationY, width: layout.width, height: layout.height };
}

function resolveDomNode(value: unknown): { getBoundingClientRect: () => DomRectLike } | null {
  if (isDomNode(value)) return value;
  if (typeof value === "object" && value !== null) {
    const host = (value as { _nativeNode?: unknown })._nativeNode;
    if (isDomNode(host)) return host;
  }
  return null;
}

function isDomNode(value: unknown): value is { getBoundingClientRect: () => DomRectLike } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { getBoundingClientRect?: unknown }).getBoundingClientRect === "function"
  );
}

function firstNumber(...values: Array<number | undefined>): number | null {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  flex: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
  },
  column: {
    flexGrow: 1,
    paddingHorizontal: spacing.sm,
    paddingBottom: spacing.md,
    gap: spacing.sm,
  },
  columnDesktop: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.lg,
    gap: spacing.md,
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.sm,
    paddingTop: spacing.sm,
  },
  titleWrap: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: spacing.sm,
  },
  title: {
    color: colors.text,
    fontSize: 20,
    lineHeight: 26,
    fontWeight: "700",
  },
  reasonBadge: {
    backgroundColor: colors.infoBg,
    borderRadius: radii.full,
    paddingVertical: 4,
    paddingHorizontal: spacing.sm,
  },
  reasonWarn: {
    backgroundColor: colors.warningBg,
  },
  reasonDanger: {
    backgroundColor: colors.dangerBg,
  },
  reasonText: {
    color: colors.info,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "700",
  },
  reasonWarnText: {
    color: colors.warning,
  },
  reasonDangerText: {
    color: colors.danger,
  },
  closeButton: {
    minHeight: HIT_MIN,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.surface,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  closeText: {
    color: colors.text,
    fontSize: 16,
    lineHeight: 20,
    fontWeight: "600",
  },
  instruction: {
    backgroundColor: colors.infoBg,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
  },
  instructionText: {
    color: colors.text,
    fontSize: 16,
    lineHeight: 22,
    fontWeight: "500",
  },
  nav: {
    gap: spacing.sm,
  },
  navButtons: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.sm,
  },
  navButton: {
    minHeight: HIT_MIN,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    alignItems: "center",
    justifyContent: "center",
  },
  navButtonText: {
    color: colors.text,
    fontSize: 15,
    lineHeight: 20,
    fontWeight: "600",
  },
  urlRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  urlInput: {
    flex: 1,
    minWidth: 0,
    minHeight: HIT_MIN,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    color: colors.text,
    fontSize: 16,
    paddingHorizontal: spacing.md,
  },
  goButton: {
    minHeight: HIT_MIN,
    minWidth: 64,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    backgroundColor: colors.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  goText: {
    color: colors.primaryText,
    fontSize: 16,
    lineHeight: 20,
    fontWeight: "700",
  },
  staleNote: {
    color: colors.textSecondary,
    fontSize: 13,
    lineHeight: 18,
  },
  stageFrame: {
    flexGrow: 1,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    overflow: "hidden",
    backgroundColor: colors.surfaceAlt,
    minHeight: 240,
  },
  stage: {
    flex: 1,
    minHeight: 240,
  },
  stagePlaceholder: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    padding: spacing.lg,
  },
  placeholderText: {
    color: colors.textSecondary,
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
  },
  retryButton: {
    minHeight: HIT_MIN,
    paddingHorizontal: spacing.lg,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.surface,
    alignItems: "center",
    justifyContent: "center",
  },
  retryText: {
    color: colors.text,
    fontSize: 15,
    fontWeight: "600",
  },
  ripple: {
    position: "absolute",
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: colors.primary,
    opacity: 0.45,
    borderWidth: 2,
    borderColor: colors.surface,
  },
  updating: {
    position: "absolute",
    top: spacing.sm,
    left: 0,
    right: 0,
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
    gap: spacing.xs,
  },
  updatingChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.full,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
  },
  updatingText: {
    color: colors.textSecondary,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "600",
  },
  toolbar: {
    gap: spacing.sm,
    paddingTop: spacing.xs,
  },
  typeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  typeInput: {
    flex: 1,
    minWidth: 0,
    minHeight: HIT_MIN,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    color: colors.text,
    fontSize: 16,
    paddingHorizontal: spacing.md,
  },
  typeButton: {
    minHeight: HIT_MIN,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    backgroundColor: colors.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  typeButtonText: {
    color: colors.primaryText,
    fontSize: 16,
    lineHeight: 20,
    fontWeight: "700",
  },
  pills: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.sm,
  },
  pill: {
    minHeight: HIT_MIN,
    paddingHorizontal: spacing.md,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    alignItems: "center",
    justifyContent: "center",
  },
  pillText: {
    color: colors.text,
    fontSize: 15,
    lineHeight: 20,
    fontWeight: "600",
  },
  noteInput: {
    minHeight: 72,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    color: colors.text,
    fontSize: 16,
    lineHeight: 22,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  errorText: {
    color: colors.danger,
    fontSize: 14,
    lineHeight: 20,
  },
  doneButton: {
    minHeight: HIT_MIN,
    borderRadius: radii.md,
    backgroundColor: colors.primary,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  doneText: {
    color: colors.primaryText,
    fontSize: 16,
    lineHeight: 22,
    fontWeight: "700",
    textAlign: "center",
  },
  disabled: {
    opacity: 0.5,
  },
});
