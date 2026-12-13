/**
 * Registers this install with Expo push and the API.
 * Web and other platforms report unsupported. Simulator and missing
 * project id failures stay inside the result instead of throwing.
 */
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import type { ApiClient } from "./client";

export type PushRegistrationResult = {
  status: "registered" | "unsupported" | "denied" | "error";
  token?: string;
  message?: string;
};

const WEB_UNSUPPORTED_MESSAGE = "Push notifications are active on iOS and Android devices.";

export async function registerDeviceForPushNotifications(
  client: ApiClient,
): Promise<PushRegistrationResult> {
  if (Platform.OS === "web") {
    return { status: "unsupported", message: WEB_UNSUPPORTED_MESSAGE };
  }
  if (Platform.OS !== "ios" && Platform.OS !== "android") {
    return { status: "unsupported", message: WEB_UNSUPPORTED_MESSAGE };
  }

  const platform = Platform.OS;

  try {
    const current = await Notifications.getPermissionsAsync();
    let granted = isPermissionGranted(current);
    if (!granted) {
      const requested = await Notifications.requestPermissionsAsync();
      granted = isPermissionGranted(requested);
    }
    if (!granted) {
      return { status: "denied", message: "Notification permission was not granted." };
    }

    const projectId = readExpoProjectId();
    const expoToken = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined);
    const token = expoToken.data;
    if (!token) {
      return { status: "error", message: "Expo did not return a push token." };
    }

    await client.registerPushToken(token, platform);
    return { status: "registered", token };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not register for push notifications.";
    return { status: "error", message };
  }
}

function isPermissionGranted(permission: Notifications.NotificationPermissionsStatus): boolean {
  return (
    permission.granted ||
    permission.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL ||
    permission.ios?.status === Notifications.IosAuthorizationStatus.AUTHORIZED ||
    permission.ios?.status === Notifications.IosAuthorizationStatus.EPHEMERAL
  );
}

function readExpoProjectId(): string | undefined {
  const fromExtra = Constants.expoConfig?.extra?.eas?.projectId;
  if (typeof fromExtra === "string" && fromExtra.trim()) return fromExtra.trim();
  const fromEas = Constants.easConfig?.projectId;
  if (typeof fromEas === "string" && fromEas.trim()) return fromEas.trim();
  return undefined;
}
