/**
 * Signed-in session, task thread, and account data for the Expo app.
 * Token, server URL, and the open task are restored from AsyncStorage.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import type {
  AuditLogEntry,
  AuthResponse,
  ChannelOutboundEvent,
  PreferencesDocument,
  ReminderRecord,
  StoredCredentialMeta,
  Task,
  TaskDetailResponse,
  UserPublic,
} from "@personal-assistant/shared";
import * as Linking from "expo-linking";
import * as WebBrowser from "expo-web-browser";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Platform } from "react-native";
import { ApiClient, ApiError, getDefaultServerUrl, type GoogleStatus } from "../api/client";
import { subscribeToEvents, type ConnectionState } from "../api/events";
import { registerDeviceForPushNotifications, type PushRegistrationResult } from "../api/push";

const STORAGE_TOKEN = "errand.token";
const STORAGE_SERVER_URL = "errand.serverUrl";
const STORAGE_ACTIVE_TASK = "errand.activeTaskId";
const POLL_INTERVAL_MS = 4000;

export interface AppContextValue {
  ready: boolean;
  user: UserPublic | null;
  token: string | null;
  serverUrl: string;
  setServerUrl: (url: string) => Promise<void>;
  connectionState: ConnectionState;
  pushStatus: PushRegistrationResult | null;
  client: ApiClient;
  signup: (input: { email: string; password: string; name: string }) => Promise<void>;
  signin: (input: { email: string; password: string }) => Promise<void>;
  signout: () => Promise<void>;
  refreshUser: () => Promise<void>;
  tasks: Task[];
  activeTaskId: string | null;
  activeTaskDetail: TaskDetailResponse | null;
  streamingText: string;
  sending: boolean;
  selectTask: (taskId: string) => Promise<void>;
  startNewTaskDraft: () => void;
  sendMessage: (text: string) => Promise<void>;
  refreshTasks: () => Promise<void>;
  refreshActiveTask: () => Promise<void>;
  decideApproval: (approvalId: string, decision: "approved" | "rejected", note?: string) => Promise<void>;
  takeoverOpen: boolean;
  openTakeoverModal: () => void;
  closeTakeoverModal: () => void;
  manualOpenTakeover: (url?: string) => Promise<void>;
  completeTakeover: (note?: string) => Promise<void>;
  auditEntries: AuditLogEntry[];
  refreshAudit: (taskId?: string) => Promise<void>;
  preferences: PreferencesDocument | null;
  refreshPreferences: () => Promise<void>;
  savePreferences: (content: string) => Promise<void>;
  googleStatus: GoogleStatus | null;
  refreshGoogleStatus: () => Promise<void>;
  connectGoogle: () => Promise<void>;
  disconnectGoogle: () => Promise<void>;
  credentials: StoredCredentialMeta[];
  refreshCredentials: () => Promise<void>;
  addCredential: (input: { domain: string; label: string; username: string; password: string }) => Promise<void>;
  removeCredential: (id: string) => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const clientRef = useRef<ApiClient | null>(null);
  if (!clientRef.current) clientRef.current = new ApiClient(getDefaultServerUrl(), null);
  const client = clientRef.current;

  const [ready, setReady] = useState(false);
  const [user, setUser] = useState<UserPublic | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [serverUrl, setServerUrlState] = useState(client.getBaseUrl());
  const [connectionState, setConnectionState] = useState<ConnectionState>("offline");
  const [pushStatus, setPushStatus] = useState<PushRegistrationResult | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [activeTaskDetail, setActiveTaskDetail] = useState<TaskDetailResponse | null>(null);
  const [streamingText, setStreamingText] = useState("");
  const [sending, setSending] = useState(false);
  const [takeoverOpen, setTakeoverOpen] = useState(false);
  const [auditEntries, setAuditEntries] = useState<AuditLogEntry[]>([]);
  const [preferences, setPreferences] = useState<PreferencesDocument | null>(null);
  const [googleStatus, setGoogleStatus] = useState<GoogleStatus | null>(null);
  const [credentials, setCredentials] = useState<StoredCredentialMeta[]>([]);
  const [streamLive, setStreamLive] = useState(false);

  const sessionGenRef = useRef(0);
  const activeTaskIdRef = useRef<string | null>(null);
  const activeDetailReadyRef = useRef(false);
  const sendingRef = useRef(false);
  const streamLiveRef = useRef(false);
  const streamByTaskRef = useRef<Map<string, string>>(new Map());
  const holdsRef = useRef<Map<string, ChannelOutboundEvent[][]>>(new Map());
  const pendingCreateRef = useRef<ChannelOutboundEvent[] | null>(null);
  const loadSeqRef = useRef<Map<string, number>>(new Map());
  const auditFilterRef = useRef<string | undefined>(undefined);
  const applyLiveRef = useRef<(event: ChannelOutboundEvent) => void>(() => {});
  const refreshActiveTaskRef = useRef<() => Promise<void>>(async () => {});
  const refreshTasksRef = useRef<() => Promise<void>>(async () => {});

  const isCurrentSession = useCallback((generation: number) => generation === sessionGenRef.current, []);

  const clearStream = useCallback((taskId: string) => {
    streamByTaskRef.current.delete(taskId);
    if (activeTaskIdRef.current === taskId) setStreamingText("");
  }, []);

  const publishDetail = useCallback((taskId: string, detail: TaskDetailResponse) => {
    const last = detail.messages[detail.messages.length - 1];
    if (last?.role === "assistant") clearStream(taskId);
    activeTaskIdRef.current = taskId;
    activeDetailReadyRef.current = true;
    setActiveTaskId(taskId);
    setActiveTaskDetail(detail);
    setTasks((current) => upsertTask(current, detail.task));
    setStreamingText(streamByTaskRef.current.get(taskId) ?? "");
  }, [clearStream]);

  applyLiveRef.current = (event) => {
    if (pendingCreateRef.current) {
      pendingCreateRef.current.push(event);
      return;
    }
    const taskId = eventTaskId(event);
    if (!taskId) return;
    const stack = holdsRef.current.get(taskId);
    const hold = stack?.[stack.length - 1];
    if (hold) {
      hold.push(event);
      return;
    }
    if (event.type === "message_created" && event.message.role === "assistant") clearStream(taskId);
    if (activeTaskIdRef.current === taskId && activeDetailReadyRef.current) {
      setActiveTaskDetail((current) =>
        current && current.task.id === taskId ? applyDetailEvent(current, event) : current,
      );
    }
  };

  const handleEvent = useCallback((event: ChannelOutboundEvent) => {
    if (!streamLiveRef.current) {
      streamLiveRef.current = true;
      setStreamLive(true);
    }
    if (event.type === "assistant_delta") {
      const next = (streamByTaskRef.current.get(event.taskId) ?? "") + event.delta;
      streamByTaskRef.current.set(event.taskId, next);
      if (activeTaskIdRef.current === event.taskId) setStreamingText(next);
      return;
    }
    if (event.type === "task_updated") setTasks((current) => upsertTask(current, event.task));
    if (event.type === "audit_logged") {
      const filter = auditFilterRef.current;
      if (!filter || filter === event.entry.taskId) {
        setAuditEntries((current) => prependById(current, event.entry));
      }
    }
    applyLiveRef.current(event);
  }, []);

  const beginLoad = useCallback((taskId: string) => {
    const seq = (loadSeqRef.current.get(taskId) ?? 0) + 1;
    loadSeqRef.current.set(taskId, seq);
    const bucket: ChannelOutboundEvent[] = [];
    const stack = holdsRef.current.get(taskId) ?? [];
    stack.push(bucket);
    holdsRef.current.set(taskId, stack);
    let released = false;
    return {
      isCurrent: () => loadSeqRef.current.get(taskId) === seq && activeTaskIdRef.current === taskId,
      release: (): ChannelOutboundEvent[] => {
        if (released) return bucket.slice();
        released = true;
        const current = holdsRef.current.get(taskId);
        if (current) {
          const index = current.lastIndexOf(bucket);
          if (index >= 0) current.splice(index, 1);
          if (current.length === 0) holdsRef.current.delete(taskId);
        }
        return bucket.slice();
      },
    };
  }, []);

  const replay = useCallback((events: ChannelOutboundEvent[]) => {
    for (const event of events) applyLiveRef.current(event);
  }, []);

  const signout = useCallback(async () => {
    const generation = ++sessionGenRef.current;
    const existing = client.getToken();
    client.setToken(null);
    activeTaskIdRef.current = null;
    activeDetailReadyRef.current = false;
    sendingRef.current = false;
    pendingCreateRef.current = null;
    holdsRef.current.clear();
    streamByTaskRef.current.clear();
    auditFilterRef.current = undefined;
    setToken(null);
    setUser(null);
    setTasks([]);
    setActiveTaskId(null);
    setActiveTaskDetail(null);
    setStreamingText("");
    setSending(false);
    setTakeoverOpen(false);
    setAuditEntries([]);
    setPreferences(null);
    setGoogleStatus(null);
    setCredentials([]);
    setPushStatus(null);
    setConnectionState("offline");
    streamLiveRef.current = false;
    setStreamLive(false);
    if (existing) {
      try {
        client.setToken(existing);
        await client.signout();
      } catch {
        // The local session is cleared even when the server cannot be reached.
      } finally {
        if (client.getToken() === existing) client.setToken(null);
      }
    }
    if (generation !== sessionGenRef.current) return;
    await AsyncStorage.multiRemove([STORAGE_TOKEN, STORAGE_ACTIVE_TASK]);
  }, [client]);

  const guard = useCallback(
    async <T,>(work: () => Promise<T>): Promise<T> => {
      try {
        return await work();
      } catch (error) {
        if (error instanceof ApiError && error.status === 401 && client.getToken()) await signout();
        throw error;
      }
    },
    [client, signout],
  );

  const refreshTasks = useCallback(async () => {
    const generation = sessionGenRef.current;
    const { tasks: next } = await guard(() => client.listTasks());
    if (!isCurrentSession(generation)) return;
    setTasks(next);
  }, [client, guard, isCurrentSession]);

  const refreshActiveTask = useCallback(async () => {
    const taskId = activeTaskIdRef.current;
    if (!taskId) return;
    const generation = sessionGenRef.current;
    const load = beginLoad(taskId);
    try {
      const snapshot = await guard(() => client.getTaskDetail(taskId));
      const events = load.release();
      if (!isCurrentSession(generation) || !load.isCurrent()) return;
      publishDetail(taskId, absorb(snapshot, events, clearStream));
    } catch (error) {
      const events = load.release();
      if (isCurrentSession(generation) && load.isCurrent()) replay(events);
      throw error;
    }
  }, [beginLoad, clearStream, client, guard, isCurrentSession, publishDetail, replay]);

  const refreshUser = useCallback(async () => {
    const generation = sessionGenRef.current;
    const { user: next } = await guard(() => client.me());
    if (!isCurrentSession(generation)) return;
    setUser(next);
  }, [client, guard, isCurrentSession]);

  const adoptSession = useCallback(
    async (session: AuthResponse) => {
      const generation = ++sessionGenRef.current;
      client.setToken(session.token);
      activeTaskIdRef.current = null;
      activeDetailReadyRef.current = false;
      streamByTaskRef.current.clear();
      auditFilterRef.current = undefined;
      setToken(session.token);
      setUser(session.user);
      setActiveTaskId(null);
      setActiveTaskDetail(null);
      setStreamingText("");
      setTakeoverOpen(false);
      setTasks([]);
      setAuditEntries([]);
      await AsyncStorage.multiSet([
        [STORAGE_TOKEN, session.token],
        [STORAGE_SERVER_URL, client.getBaseUrl()],
      ]);
      await AsyncStorage.removeItem(STORAGE_ACTIVE_TASK);
      if (!isCurrentSession(generation)) return;
      const { tasks: next } = await client.listTasks();
      if (!isCurrentSession(generation)) return;
      setTasks(next);
    },
    [client, isCurrentSession],
  );

  const signup = useCallback(
    async (input: { email: string; password: string; name: string }) => {
      const session = await client.signup(input);
      await adoptSession(session);
    },
    [adoptSession, client],
  );

  const signin = useCallback(
    async (input: { email: string; password: string }) => {
      const session = await client.signin(input);
      await adoptSession(session);
    },
    [adoptSession, client],
  );

  const setServerUrl = useCallback(
    async (url: string) => {
      const normalized = url.trim().replace(/\/+$/, "");
      if (!normalized) throw new Error("Server URL is required.");
      const generation = sessionGenRef.current;
      client.setBaseUrl(normalized);
      setServerUrlState(client.getBaseUrl());
      await AsyncStorage.setItem(STORAGE_SERVER_URL, client.getBaseUrl());
      if (!client.getToken() || !isCurrentSession(generation)) return;
      await refreshUser();
      await refreshTasks();
      if (activeTaskIdRef.current) await refreshActiveTask();
    },
    [client, isCurrentSession, refreshActiveTask, refreshTasks, refreshUser],
  );

  const selectTask = useCallback(
    async (taskId: string) => {
      const generation = sessionGenRef.current;
      activeTaskIdRef.current = taskId;
      activeDetailReadyRef.current = false;
      const load = beginLoad(taskId);
      setActiveTaskId(taskId);
      setActiveTaskDetail(null);
      setStreamingText(streamByTaskRef.current.get(taskId) ?? "");
      setTakeoverOpen(false);
      try {
        await AsyncStorage.setItem(STORAGE_ACTIVE_TASK, taskId);
        const snapshot = await guard(() => client.getTaskDetail(taskId));
        const events = load.release();
        if (!isCurrentSession(generation) || !load.isCurrent()) return;
        publishDetail(taskId, absorb(snapshot, events, clearStream));
      } catch (error) {
        const events = load.release();
        if (isCurrentSession(generation) && load.isCurrent()) replay(events);
        throw error;
      }
    },
    [beginLoad, clearStream, client, guard, isCurrentSession, publishDetail, replay],
  );

  const startNewTaskDraft = useCallback(() => {
    activeTaskIdRef.current = null;
    activeDetailReadyRef.current = false;
    setActiveTaskId(null);
    setActiveTaskDetail(null);
    setStreamingText("");
    setTakeoverOpen(false);
    void AsyncStorage.removeItem(STORAGE_ACTIVE_TASK);
  }, []);

  const sendMessage = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || sendingRef.current) return;
      const generation = sessionGenRef.current;
      sendingRef.current = true;
      setSending(true);
      const existingTaskId = activeTaskIdRef.current;
      if (existingTaskId) clearStream(existingTaskId);
      else setStreamingText("");

      try {
        if (!existingTaskId) {
          const buffered: ChannelOutboundEvent[] = [];
          pendingCreateRef.current = buffered;
          let created: Awaited<ReturnType<ApiClient["createTask"]>>;
          try {
            created = await guard(() => client.createTask(trimmed));
          } catch (error) {
            if (pendingCreateRef.current === buffered) pendingCreateRef.current = null;
            if (isCurrentSession(generation)) replay(buffered);
            throw error;
          } finally {
            if (pendingCreateRef.current === buffered) pendingCreateRef.current = null;
          }
          if (!isCurrentSession(generation)) return;
          setTasks((current) => upsertTask(current, created.task));
          if (activeTaskIdRef.current !== null) {
            replay(buffered);
            return;
          }

          activeTaskIdRef.current = created.task.id;
          const load = beginLoad(created.task.id);
          try {
            await AsyncStorage.setItem(STORAGE_ACTIVE_TASK, created.task.id);
            const extra = load.release();
            const stillSelected = isCurrentSession(generation) && activeTaskIdRef.current === created.task.id && load.isCurrent();
            if (!stillSelected) {
              if (!isCurrentSession(generation) && activeTaskIdRef.current === created.task.id) {
                activeTaskIdRef.current = null;
                activeDetailReadyRef.current = false;
              }
              return;
            }
            const relevant: ChannelOutboundEvent[] = [];
            const leftovers: ChannelOutboundEvent[] = [];
            for (const event of [...buffered, ...extra]) {
              if (eventTaskId(event) === created.task.id) relevant.push(event);
              else leftovers.push(event);
            }
            const detail = absorb(
              {
                task: created.task,
                messages: [created.userMessage],
                approvals: [],
                auditLog: [],
                takeover: null,
                reminders: [],
              },
              relevant,
              clearStream,
            );
            publishDetail(created.task.id, detail);
            replay(leftovers);
          } catch (error) {
            const extra = load.release();
            if (activeTaskIdRef.current === created.task.id) {
              activeTaskIdRef.current = null;
              activeDetailReadyRef.current = false;
            }
            if (isCurrentSession(generation)) replay(extra);
            throw error;
          }
          return;
        }

        await guard(() => client.sendTaskMessage(existingTaskId, trimmed));
        if (!isCurrentSession(generation) || activeTaskIdRef.current !== existingTaskId) return;
        await refreshActiveTask();
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
    },
    [beginLoad, clearStream, client, guard, isCurrentSession, publishDetail, refreshActiveTask, replay],
  );

  const decideApproval = useCallback(
    async (approvalId: string, decision: "approved" | "rejected", note?: string) => {
      const generation = sessionGenRef.current;
      const result = await guard(() => client.decideApproval(approvalId, decision, note));
      if (!isCurrentSession(generation)) return;
      setTasks((current) => upsertTask(current, result.task));
      setActiveTaskDetail((current) => {
        if (!current || current.task.id !== result.task.id) return current;
        return {
          ...current,
          task: result.task,
          approvals: upsertById(current.approvals, result.approval),
          auditLog: result.auditEntry ? upsertById(current.auditLog, result.auditEntry) : current.auditLog,
        };
      });
      if (result.auditEntry) {
        const entry = result.auditEntry;
        setAuditEntries((current) => {
          const filter = auditFilterRef.current;
          if (filter && filter !== entry.taskId) return current;
          return prependById(current, entry);
        });
      }
    },
    [client, guard, isCurrentSession],
  );

  const openTakeoverModal = useCallback(() => {
    setTakeoverOpen(true);
  }, []);

  const closeTakeoverModal = useCallback(() => {
    setTakeoverOpen(false);
  }, []);

  const manualOpenTakeover = useCallback(
    async (url?: string) => {
      const taskId = activeTaskIdRef.current;
      if (!taskId) throw new Error("Select a task before opening the browser.");
      const generation = sessionGenRef.current;
      const result = await guard(() => client.openTakeover(taskId, url ? { url } : undefined));
      if (!isCurrentSession(generation)) return;
      setActiveTaskDetail((current) =>
        current && current.task.id === taskId ? { ...current, takeover: result.takeover } : current,
      );
      setTakeoverOpen(true);
    },
    [client, guard, isCurrentSession],
  );

  const completeTakeover = useCallback(
    async (note?: string) => {
      const taskId = activeTaskIdRef.current;
      if (!taskId) throw new Error("Select a task before completing the browser takeover.");
      const generation = sessionGenRef.current;
      const result = await guard(() => client.completeTakeover(taskId, note));
      if (!isCurrentSession(generation)) return;
      setTasks((current) => upsertTask(current, result.task));
      setActiveTaskDetail((current) => (current && current.task.id === taskId ? { ...current, task: result.task, takeover: null } : current));
      setTakeoverOpen(false);
      await refreshActiveTask();
    },
    [client, guard, isCurrentSession, refreshActiveTask],
  );

  const refreshAudit = useCallback(
    async (taskId?: string) => {
      const generation = sessionGenRef.current;
      auditFilterRef.current = taskId;
      const { entries } = await guard(() => client.listAudit(taskId));
      if (!isCurrentSession(generation) || auditFilterRef.current !== taskId) return;
      setAuditEntries(entries);
    },
    [client, guard, isCurrentSession],
  );

  const refreshPreferences = useCallback(async () => {
    const generation = sessionGenRef.current;
    const document = await guard(() => client.getPreferences());
    if (!isCurrentSession(generation)) return;
    setPreferences(document);
  }, [client, guard, isCurrentSession]);

  const savePreferences = useCallback(
    async (content: string) => {
      const generation = sessionGenRef.current;
      const document = await guard(() => client.savePreferences(content));
      if (!isCurrentSession(generation)) return;
      setPreferences(document);
    },
    [client, guard, isCurrentSession],
  );

  const refreshGoogleStatus = useCallback(async () => {
    const generation = sessionGenRef.current;
    const status = await guard(() => client.getGoogleStatus());
    if (!isCurrentSession(generation)) return;
    setGoogleStatus(status);
  }, [client, guard, isCurrentSession]);

  const connectGoogle = useCallback(async () => {
    if (Platform.OS === "web") {
      if (typeof window === "undefined") throw new Error("Google connect is unavailable.");
      const { authUrl } = await guard(() => client.startGoogleConnect(window.location.origin));
      window.location.href = authUrl;
      return;
    }
    const redirectTarget = Linking.createURL("google-connected");
    const { authUrl } = await guard(() => client.startGoogleConnect(redirectTarget));
    await WebBrowser.openAuthSessionAsync(authUrl, redirectTarget);
    await refreshGoogleStatus();
    await refreshUser();
  }, [client, guard, refreshGoogleStatus, refreshUser]);

  const disconnectGoogle = useCallback(async () => {
    await guard(() => client.disconnectGoogle());
    await refreshGoogleStatus();
    await refreshUser();
  }, [client, guard, refreshGoogleStatus, refreshUser]);

  const refreshCredentials = useCallback(async () => {
    const generation = sessionGenRef.current;
    const { credentials: next } = await guard(() => client.listCredentials());
    if (!isCurrentSession(generation)) return;
    setCredentials(next);
  }, [client, guard, isCurrentSession]);

  const addCredential = useCallback(
    async (input: { domain: string; label: string; username: string; password: string }) => {
      const generation = sessionGenRef.current;
      const { credential } = await guard(() => client.saveCredential(input));
      if (!isCurrentSession(generation)) return;
      setCredentials((current) => [credential, ...current.filter((item) => item.id !== credential.id)]);
    },
    [client, guard, isCurrentSession],
  );

  const removeCredential = useCallback(
    async (id: string) => {
      const generation = sessionGenRef.current;
      await guard(() => client.deleteCredential(id));
      if (!isCurrentSession(generation)) return;
      setCredentials((current) => current.filter((item) => item.id !== id));
    },
    [client, guard, isCurrentSession],
  );

  useEffect(() => {
    refreshActiveTaskRef.current = refreshActiveTask;
  }, [refreshActiveTask]);

  useEffect(() => {
    refreshTasksRef.current = refreshTasks;
  }, [refreshTasks]);

  useEffect(() => {
    let cancelled = false;
    const generation = sessionGenRef.current;

    const hydrate = async (): Promise<void> => {
      try {
        const stored = await AsyncStorage.multiGet([STORAGE_TOKEN, STORAGE_SERVER_URL, STORAGE_ACTIVE_TASK]);
        if (cancelled || !isCurrentSession(generation)) return;
        const storedToken = storedValue(stored, STORAGE_TOKEN);
        const storedUrl = storedValue(stored, STORAGE_SERVER_URL);
        const storedTaskId = storedValue(stored, STORAGE_ACTIVE_TASK);

        if (storedUrl) {
          client.setBaseUrl(storedUrl);
          setServerUrlState(client.getBaseUrl());
        }

        if (!storedToken) return;
        client.setToken(storedToken);

        try {
          const { user: restored } = await client.me();
          if (cancelled || !isCurrentSession(generation)) return;
          const { tasks: restoredTasks } = await client.listTasks();
          if (cancelled || !isCurrentSession(generation)) return;

          let detail: TaskDetailResponse | null = null;
          if (storedTaskId && restoredTasks.some((task) => task.id === storedTaskId)) {
            try {
              detail = await client.getTaskDetail(storedTaskId);
            } catch (error) {
              if (!(error instanceof ApiError) || error.status !== 404) throw error;
              await AsyncStorage.removeItem(STORAGE_ACTIVE_TASK);
            }
          } else if (storedTaskId) {
            await AsyncStorage.removeItem(STORAGE_ACTIVE_TASK);
          }
          if (cancelled || !isCurrentSession(generation)) return;

          setUser(restored);
          setTasks(restoredTasks);
          if (detail && storedTaskId) publishDetail(storedTaskId, detail);
          setToken(storedToken);
        } catch (error) {
          if (error instanceof ApiError && error.status === 401) {
            client.setToken(null);
            if (!cancelled && isCurrentSession(generation)) {
              setToken(null);
              setUser(null);
            }
            await AsyncStorage.removeItem(STORAGE_TOKEN);
          } else if (!cancelled && isCurrentSession(generation)) {
            setToken(storedToken);
          }
        }
      } finally {
        if (!cancelled && isCurrentSession(generation)) setReady(true);
      }
    };

    void hydrate();
    return () => {
      cancelled = true;
    };
  }, [client, isCurrentSession, publishDetail]);

  useEffect(() => {
    if (!token) {
      setConnectionState("offline");
      streamLiveRef.current = false;
      setStreamLive(false);
      return;
    }

    streamLiveRef.current = false;
    setStreamLive(false);
    return subscribeToEvents(client.getBaseUrl(), token, handleEvent, (state) => {
      setConnectionState(state);
      if (state !== "connected") {
        if (streamLiveRef.current) {
          streamLiveRef.current = false;
          setStreamLive(false);
        }
        return;
      }
      void refreshTasksRef.current().catch(() => undefined);
      void refreshActiveTaskRef.current().catch(() => undefined);
    });
  }, [client, handleEvent, token, serverUrl]);

  useEffect(() => {
    if (!ready || !token) return;
    let cancelled = false;
    const generation = sessionGenRef.current;
    void registerDeviceForPushNotifications(client).then((result) => {
      if (!cancelled && isCurrentSession(generation)) setPushStatus(result);
    });
    return () => {
      cancelled = true;
    };
  }, [client, isCurrentSession, ready, serverUrl, token]);

  useEffect(() => {
    if (!ready || !token) return;
    const generation = sessionGenRef.current;
    let cancelled = false;
    void (async () => {
      const [preferencesResult, googleResult, credentialsResult, auditResult] = await Promise.allSettled([
        client.getPreferences(),
        client.getGoogleStatus(),
        client.listCredentials(),
        client.listAudit(),
      ]);
      if (cancelled || !isCurrentSession(generation)) return;
      if (preferencesResult.status === "fulfilled") setPreferences(preferencesResult.value);
      if (googleResult.status === "fulfilled") setGoogleStatus(googleResult.value);
      if (credentialsResult.status === "fulfilled") setCredentials(credentialsResult.value.credentials);
      if (auditResult.status === "fulfilled") {
        auditFilterRef.current = undefined;
        setAuditEntries(auditResult.value.entries);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, isCurrentSession, ready, serverUrl, token]);

  useEffect(() => {
    if (Platform.OS === "web" || streamLive || !token || !activeTaskId) return;
    const state = activeTaskDetail?.task.id === activeTaskId ? activeTaskDetail.task.state : null;
    if (state !== "planning" && state !== "running") return;

    let polling = false;
    const timer = setInterval(() => {
      if (polling || streamLiveRef.current) return;
      polling = true;
      void Promise.allSettled([refreshTasksRef.current(), refreshActiveTaskRef.current()]).finally(() => {
        polling = false;
      });
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [activeTaskDetail?.task.id, activeTaskDetail?.task.state, activeTaskId, streamLive, token]);

  const value = useMemo<AppContextValue>(
    () => ({
      ready,
      user,
      token,
      serverUrl,
      setServerUrl,
      connectionState,
      pushStatus,
      client,
      signup,
      signin,
      signout,
      refreshUser,
      tasks,
      activeTaskId,
      activeTaskDetail,
      streamingText,
      sending,
      selectTask,
      startNewTaskDraft,
      sendMessage,
      refreshTasks,
      refreshActiveTask,
      decideApproval,
      takeoverOpen,
      openTakeoverModal,
      closeTakeoverModal,
      manualOpenTakeover,
      completeTakeover,
      auditEntries,
      refreshAudit,
      preferences,
      refreshPreferences,
      savePreferences,
      googleStatus,
      refreshGoogleStatus,
      connectGoogle,
      disconnectGoogle,
      credentials,
      refreshCredentials,
      addCredential,
      removeCredential,
    }),
    [
      activeTaskDetail,
      activeTaskId,
      addCredential,
      auditEntries,
      client,
      closeTakeoverModal,
      completeTakeover,
      connectGoogle,
      connectionState,
      credentials,
      decideApproval,
      disconnectGoogle,
      googleStatus,
      manualOpenTakeover,
      openTakeoverModal,
      preferences,
      pushStatus,
      ready,
      refreshActiveTask,
      refreshAudit,
      refreshCredentials,
      refreshGoogleStatus,
      refreshPreferences,
      refreshTasks,
      refreshUser,
      removeCredential,
      savePreferences,
      selectTask,
      sendMessage,
      sending,
      serverUrl,
      setServerUrl,
      signin,
      signout,
      signup,
      startNewTaskDraft,
      streamingText,
      takeoverOpen,
      tasks,
      token,
      user,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error("useApp must be used within AppProvider");
  return value;
}

function absorb(
  detail: TaskDetailResponse,
  events: ChannelOutboundEvent[],
  clearStream: (taskId: string) => void,
): TaskDetailResponse {
  let next = detail;
  for (const event of events) {
    if (event.type === "message_created" && event.message.role === "assistant") {
      clearStream(event.message.taskId);
    }
    next = applyDetailEvent(next, event);
  }
  return next;
}

function applyDetailEvent(detail: TaskDetailResponse, event: ChannelOutboundEvent): TaskDetailResponse {
  switch (event.type) {
    case "task_updated":
      return event.task.id === detail.task.id ? { ...detail, task: event.task } : detail;
    case "message_created":
      return event.message.taskId === detail.task.id
        ? { ...detail, messages: upsertById(detail.messages, event.message) }
        : detail;
    case "assistant_delta":
      return detail;
    case "approval_created":
    case "approval_updated":
      return event.approval.taskId === detail.task.id
        ? { ...detail, approvals: upsertById(detail.approvals, event.approval) }
        : detail;
    case "audit_logged":
      return event.entry.taskId === detail.task.id
        ? { ...detail, auditLog: upsertById(detail.auditLog, event.entry) }
        : detail;
    case "takeover_updated":
      return event.takeover.taskId === detail.task.id ? { ...detail, takeover: event.takeover } : detail;
    case "reminder_fired":
      if (event.reminder.taskId !== detail.task.id) return detail;
      return {
        ...detail,
        messages: upsertById(detail.messages, event.message),
        reminders: upsertById(detail.reminders, event.reminder).sort(compareReminders),
      };
    default: {
      const neverEvent: never = event;
      return neverEvent;
    }
  }
}

function eventTaskId(event: ChannelOutboundEvent): string | null {
  switch (event.type) {
    case "task_updated":
      return event.task.id;
    case "message_created":
      return event.message.taskId;
    case "assistant_delta":
      return event.taskId;
    case "approval_created":
    case "approval_updated":
      return event.approval.taskId;
    case "audit_logged":
      return event.entry.taskId;
    case "takeover_updated":
      return event.takeover.taskId;
    case "reminder_fired":
      return event.reminder.taskId;
    default: {
      const neverEvent: never = event;
      return neverEvent;
    }
  }
}

function upsertTask(tasks: Task[], task: Task): Task[] {
  const next = tasks.filter((item) => item.id !== task.id);
  next.push(task);
  next.sort(compareTasks);
  return next;
}

function compareTasks(left: Task, right: Task): number {
  if (left.updatedAt !== right.updatedAt) return left.updatedAt < right.updatedAt ? 1 : -1;
  if (left.id !== right.id) return left.id < right.id ? 1 : -1;
  return 0;
}

function upsertById<T extends { id: string }>(items: T[], item: T): T[] {
  const index = items.findIndex((entry) => entry.id === item.id);
  if (index === -1) return [...items, item];
  const next = items.slice();
  next[index] = item;
  return next;
}

function prependById(entries: AuditLogEntry[], entry: AuditLogEntry): AuditLogEntry[] {
  return [entry, ...entries.filter((item) => item.id !== entry.id)];
}

function compareReminders(left: ReminderRecord, right: ReminderRecord): number {
  if (left.fireAt !== right.fireAt) return left.fireAt < right.fireAt ? -1 : 1;
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;
  return 0;
}

function storedValue(pairs: readonly (readonly [string, string | null])[], key: string): string | null {
  const match = pairs.find((pair) => pair[0] === key);
  const value = match?.[1]?.trim();
  return value ? value : null;
}
