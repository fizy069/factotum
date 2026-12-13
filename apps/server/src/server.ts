/**
 * Composes the API process: SQLite, auth, channels, connectors, and Fastify.
 */
import cors from "@fastify/cors";
import type { Channel } from "@personal-assistant/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { TaskAgentRunner, type PiSessionFactory } from "./agent/index.js";
import { registerApiRoutes } from "./api/routes.js";
import { ApprovalService } from "./approvals/service.js";
import { AuditLogger } from "./audit/logger.js";
import { AuthService } from "./auth/service.js";
import { BrowserManager, type CredentialVaultProvider, type TakeoverStore } from "./browser/index.js";
import { AppChannel, ChannelHub } from "./channel/app-channel.js";
import { loadConfig, type ServerConfig } from "./config.js";
import { openDatabase } from "./db/database.js";
import { AppStore } from "./db/store.js";
import {
  CalendarClient,
  GmailClient,
  GoogleOAuthService,
  type GoogleOAuthConfig,
  type GoogleTokenStore,
} from "./google/index.js";
import { PreferencesStore } from "./memory/preferences.js";
import { ExpoPushService, ReminderScheduler, type ReminderStore } from "./reminders/index.js";

export interface CreateAppServerOptions {
  config?: Partial<ServerConfig>;
  sessionFactory?: PiSessionFactory;
  fetchImpl?: typeof fetch;
  /** When false, the reminder poll loop is left stopped for tests. */
  startReminderScheduler?: boolean;
}

export interface AppServerContext {
  fastify: FastifyInstance;
  config: ServerConfig;
  store: AppStore;
  auth: AuthService;
  preferences: PreferencesStore;
  appChannel: AppChannel;
  channelHub: ChannelHub;
  auditLogger: AuditLogger;
  approvalService: ApprovalService;
  googleOAuth: GoogleOAuthService;
  gmail: GmailClient;
  calendar: CalendarClient;
  browser: BrowserManager;
  pushService: ExpoPushService;
  reminders: ReminderScheduler;
  runner: TaskAgentRunner;
}

export async function createAppServer(options?: CreateAppServerOptions): Promise<AppServerContext> {
  const config: ServerConfig = { ...loadConfig(), ...options?.config };
  const db = openDatabase(config.dbPath);
  const store = new AppStore(db, config.encryptionKey);
  const auth = new AuthService(store);
  const preferences = new PreferencesStore(config.dataDir);
  const appChannel = new AppChannel();
  const channelHub = new ChannelHub();
  channelHub.register(appChannel);
  const channel = hubChannel(channelHub, appChannel);

  const auditLogger = new AuditLogger(store, channel);
  const approvalService = new ApprovalService(store, channel);
  const googleConfig: GoogleOAuthConfig = {
    clientId: config.googleClientId,
    clientSecret: config.googleClientSecret,
    redirectUri: config.googleRedirectUri,
  };
  const fetchImpl = options?.fetchImpl;
  const googleOAuth = new GoogleOAuthService(googleConfig, asGoogleTokenStore(store), fetchImpl);
  const gmail = new GmailClient(googleOAuth, fetchImpl);
  const calendar = new CalendarClient(googleOAuth, fetchImpl);
  const browser = new BrowserManager({
    config: {
      dataDir: config.dataDir,
      headless: config.playwrightHeadless,
    },
    credentialVault: store satisfies CredentialVaultProvider,
    takeoverStore: asTakeoverStore(store),
    onTakeoverUpdated: async (userId, takeover) => {
      await channel.emit(userId, { type: "takeover_updated", takeover });
    },
  });
  const pushService = new ExpoPushService({
    ...(config.expoAccessToken ? { accessToken: config.expoAccessToken } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    onInvalidToken: (token) => {
      store.deletePushToken(token);
    },
  });
  const reminders = new ReminderScheduler({
    store: asReminderStore(store),
    channel,
    pushService,
  });
  const runner = new TaskAgentRunner({
    config,
    store,
    channel,
    approvalService,
    auditLogger,
    preferencesStore: preferences,
    gmail,
    calendar,
    browser,
    reminders,
    sessionFactory: options?.sessionFactory,
  });
  // Constructor binds immediately. Calling again is idempotent and keeps shutdown paired with the hub.
  runner.bindChannel();

  const fastify = Fastify({
    logger: false,
    forceCloseConnections: true,
    requestTimeout: 0,
  });

  const context: AppServerContext = {
    fastify,
    config,
    store,
    auth,
    preferences,
    appChannel,
    channelHub,
    auditLogger,
    approvalService,
    googleOAuth,
    gmail,
    calendar,
    browser,
    pushService,
    reminders,
    runner,
  };

  try {
    await fastify.register(cors, {
      origin: true,
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    });
    registerApiRoutes(fastify, {
      config,
      auth,
      store,
      preferences,
      appChannel,
      googleOAuth,
      browser,
      runner,
    });
    fastify.addHook("onClose", async () => {
      reminders.stop();
      try {
        await browser.closeAll();
      } catch (closeError) {
        console.error("Failed to close browsers", closeError);
      }
      channelHub.unregister(appChannel.id);
      db.close();
    });
    await fastify.ready();
    if (options?.startReminderScheduler !== false) reminders.start();
    return context;
  } catch (error) {
    reminders.stop();
    await browser.closeAll().catch((closeError: unknown) => {
      console.error("Failed to close browsers during startup", closeError);
    });
    channelHub.unregister(appChannel.id);
    db.close();
    throw error;
  }
}

/** Broadcasts through the hub while still satisfying the Channel contract (`id` stays `app`). */
function hubChannel(hub: ChannelHub, appChannel: AppChannel): Channel {
  return {
    id: appChannel.id,
    kind: appChannel.kind,
    emit(userId, event) {
      return hub.emit(userId, event);
    },
    sendMessage(userId, taskId, message) {
      return hub.sendMessage(userId, taskId, message);
    },
    sendApprovalRequest(userId, taskId, approval) {
      return hub.sendApprovalRequest(userId, taskId, approval);
    },
    sendTaskState(userId, task) {
      return hub.sendTaskState(userId, task);
    },
    sendReminder(userId, taskId, reminder, message) {
      return hub.sendReminder(userId, taskId, reminder, message);
    },
    onInbound(handler) {
      return hub.onInbound(handler);
    },
  };
}

function asGoogleTokenStore(store: AppStore): GoogleTokenStore {
  return {
    saveOAuthState(record) {
      store.saveOAuthState(record);
    },
    consumeOAuthState(state) {
      return store.consumeOAuthState(state);
    },
    saveGoogleTokens(tokens) {
      store.saveGoogleTokens(tokens);
    },
    getGoogleTokens(userId) {
      return store.getGoogleTokens(userId);
    },
    deleteGoogleTokens(userId) {
      store.deleteGoogleTokens(userId);
    },
  };
}

function asTakeoverStore(store: AppStore): TakeoverStore {
  return {
    upsertTakeover(session) {
      return store.upsertTakeover({
        id: session.id,
        taskId: session.taskId,
        userId: session.userId,
        reason: session.reason,
        instruction: session.instruction,
        currentUrl: session.currentUrl,
        pageTitle: session.pageTitle,
        viewportWidth: session.viewportWidth,
        viewportHeight: session.viewportHeight,
      });
    },
    getActiveTakeover(taskId) {
      return store.getActiveTakeover(taskId);
    },
    deactivateTakeover(taskId) {
      store.deactivateTakeover(taskId);
    },
  };
}

function asReminderStore(store: AppStore): ReminderStore {
  return {
    createReminder(input) {
      return store.createReminder(input);
    },
    listDueReminders(nowIso) {
      return store.listDueReminders(nowIso);
    },
    markReminderSent(id, sentAt) {
      return store.markReminderSent(id, sentAt);
    },
    markReminderFailed(id) {
      store.markReminderFailed(id);
    },
    listPushTokens(userId) {
      return store.listPushTokens(userId);
    },
    createMessage(input) {
      return store.createMessage(input);
    },
  };
}
