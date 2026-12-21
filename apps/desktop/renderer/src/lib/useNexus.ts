import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type {
  CreateSessionBody,
  HarnessDescriptor,
  NexusEvent,
  PatchSessionBody,
  SessionView,
  TeamEvent,
} from "@nexuscore/contracts";
import { copy } from "../i18n/index.js";
import { useLocale } from "../i18n/locale.js";
import { api, toApiError } from "./api.js";
import {
  createInitialEventState,
  eventStoreReducer,
  sortSessionViews,
  type EventStoreState,
} from "./eventStore.js";
import { NexusSocket, type ConnectionStatus } from "./ws.js";

/** 首次连接失败后的自动重试间隔（每 2s 轮询一次）。 */
export const BOOTSTRAP_RETRY_MS = 2000;
const PAGE_LIMIT = 500;
const MAX_PAGES = 100_000;
const PING_INTERVAL_MS = 25_000;

export type Phase = "booting" | "offline" | "ready";

export interface ToastItem {
  readonly id: number;
  readonly kind: "error" | "warning" | "success" | "info";
  readonly title: string | null;
  readonly message: string;
  readonly hint: string | null;
  readonly code: string | null;
}

export interface ToastInput {
  readonly kind: ToastItem["kind"];
  readonly title?: string | null;
  readonly message: string;
  readonly hint?: string | null;
  readonly code?: string | null;
}

export interface NexusHook {
  readonly store: EventStoreState;
  readonly phase: Phase;
  readonly wsStatus: ConnectionStatus;
  readonly hasConnectedOnce: boolean;
  readonly harnesses: readonly HarnessDescriptor[];
  readonly harnessesLoading: boolean;
  readonly harnessesError: string | null;
  readonly selectedSessionId: string | null;
  readonly toasts: readonly ToastItem[];
  readonly selectSession: (id: string | null) => void;
  /** C9：服务端删完会话后把本地状态也清掉，别让已删会话还挂在侧栏。 */
  readonly forgetSessionLocally: (id: string) => void;
  readonly pushToast: (input: ToastInput) => void;
  readonly dismissToast: (id: number) => void;
  readonly retryConnect: () => void;
  readonly refreshHarnesses: () => Promise<void>;
  readonly createSession: (body: CreateSessionBody) => Promise<SessionView>;
  /** A5：经实例端点建好的会话收进列表并选中（创建本身在面板里走实例 API）。 */
  readonly adoptSession: (session: SessionView) => void;
  readonly patchSession: (
    id: string,
    patch: PatchSessionBody,
    failureTitle?: string,
  ) => Promise<boolean>;
  readonly sendMessage: (id: string, text: string, attachmentIds?: readonly string[]) => Promise<boolean>;
  readonly cancelTurn: (id: string) => Promise<boolean>;
  /** 订阅团队事件；返回取消订阅函数。 */
  readonly onTeamEvent: (listener: (event: TeamEvent) => void) => () => void;
  /** D13：按需拉一个会话的历史（分屏的另一半也走它）。已拉过就不重拉。 */
  readonly ensureHistory: (sessionId: string) => void;
  /** 历史状态：loading / error 文案。空会话和没读成必须分得开。 */
  readonly historyState: Readonly<Record<string, "loading" | "loaded" | string>>;
}

export function useNexus(): NexusHook {
  const [store, dispatch] = useReducer(eventStoreReducer, undefined, createInitialEventState);
  const storeRef = useRef(store);
  storeRef.current = store;

  const [phase, setPhase] = useState<Phase>("booting");
  const [wsStatus, setWsStatus] = useState<ConnectionStatus>("disconnected");
  const [hasConnectedOnce, setHasConnectedOnce] = useState(false);
  const [harnesses, setHarnesses] = useState<readonly HarnessDescriptor[]>([]);
  const [harnessesLoading, setHarnessesLoading] = useState(true);
  const [harnessesError, setHarnessesError] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  const [toasts, setToasts] = useState<readonly ToastItem[]>([]);
  const toastSeqRef = useRef(0);
  const [retryNonce, setRetryNonce] = useState(0);
  const teamListenersRef = useRef<Set<(event: TeamEvent) => void>>(new Set());
  // D13：历史按会话懒加载。拉历史期间到达的实时事件先攒着，
  // 拉完和历史一起按 seq 去重重建，不然半条轮次会重复或丢增量。
  const historyRef = useRef(new Map<string, { status: "loading" | "loaded"; buffered: NexusEvent[] }>());
  const [historyState, setHistoryState] = useState<Record<string, string>>({});
  const markHistory = useCallback((id: string, value: string) => {
    setHistoryState((h) => (h[id] === value ? h : { ...h, [id]: value }));
  }, []);
  const ensureHistory = useCallback((sessionId: string) => {
    if (historyRef.current.has(sessionId)) return;
    const entry = { status: "loading" as const, buffered: [] as NexusEvent[] };
    historyRef.current.set(sessionId, entry);
    markHistory(sessionId, "loading");
    void (async () => {
      try {
        const events: NexusEvent[] = [];
        let after = 0;
        for (let page = 0; page < MAX_PAGES; page += 1) {
          const result = await api.listEvents(after, 1000, sessionId);
          events.push(...result.events);
          if (!result.has_more || result.events.length === 0) break;
          after = result.last_seq;
        }
        // 同步收口：取缓冲和 dispatch 之间没有 await，WS 事件插不进来。
        const buffered = historyRef.current.get(sessionId)?.buffered ?? [];
        historyRef.current.set(sessionId, { status: "loaded", buffered: [] });
        dispatch({ type: "session.history", sessionId, events: [...events, ...buffered] });
        markHistory(sessionId, "loaded");
      } catch (error) {
        // 失败要能重试，也不能显示成空会话。
        historyRef.current.delete(sessionId);
        markHistory(sessionId, toApiError(error).message);
      }
    })();
  }, [markHistory]);
  // 选中的会话自动拉历史；其余会话只占侧栏一行摘要。
  useEffect(() => {
    if (selectedSessionId !== null && phase === "ready") ensureHistory(selectedSessionId);
  }, [selectedSessionId, phase, ensureHistory]);

  const onTeamEvent = useCallback((listener: (event: TeamEvent) => void) => {
    teamListenersRef.current.add(listener);
    return () => {
      teamListenersRef.current.delete(listener);
    };
  }, []);

  const selectSession = useCallback((id: string | null) => {
    selectedIdRef.current = id;
    setSelectedSessionId(id);
  }, []);

  const forgetSessionLocally = useCallback(
    (id: string) => {
      historyRef.current.delete(id);
      dispatch({ type: "session.remove", sessionId: id });
      if (selectedIdRef.current === id) selectSession(null);
    },
    [selectSession],
  );

  const dismissToast = useCallback((id: number) => {
    setToasts((previous) => previous.filter((toast) => toast.id !== id));
  }, []);

  const pushToast = useCallback((input: ToastInput) => {
    toastSeqRef.current += 1;
    const toast: ToastItem = {
      id: toastSeqRef.current,
      kind: input.kind,
      title: input.title ?? null,
      message: input.message,
      hint: input.hint ?? null,
      code: input.code ?? null,
    };
    setToasts((previous) => [...previous.slice(-3), toast]);
  }, []);

  const reportError = useCallback(
    (error: unknown, title: string) => {
      const apiError = toApiError(error);
      pushToast({
        kind: "error",
        title,
        message: apiError.message,
        hint: apiError.hint,
        code: apiError.code,
      });
    },
    [pushToast],
  );

  const retryConnect = useCallback(() => {
    setPhase("booting");
    setRetryNonce((value) => value + 1);
  }, []);

  // 连接生命周期：初始化（REST 快照 + 事件历史分页）→ WebSocket → 断线重连 + ready 校准。
  useEffect(() => {
    let disposed = false;
    let socket: NexusSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let cursor = storeRef.current.lastSeq;
    let resyncInFlight = false;

    const clearTimers = (): void => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (pingTimer !== null) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
    };

    const applyEvents = (events: readonly NexusEvent[]): void => {
      if (events.length === 0) return;
      for (const event of events) {
        if (event.seq > cursor) cursor = event.seq;
      }
      // 正在拉历史的会话：实时事件先攒着，别让半条轮次先进时间线。
      const live: NexusEvent[] = [];
      for (const event of events) {
        const entry = historyRef.current.get(event.session_id);
        if (entry?.status === "loading") entry.buffered.push(event);
        else live.push(event);
      }
      if (live.length > 0) dispatch({ type: "events", events: live });
      // 全被攒住时游标也要推进，不然重连会把它们再拉一遍。
      else dispatch({ type: "cursor", lastSeq: cursor });
    };

    // D13：流式事件按帧合并。模型一秒能吐几十个增量，逐个 dispatch 就是
    // 几十次整树渲染；攒到下一帧一次进 reducer，眼睛看不出区别，CPU 差一个量级。
    let frameQueue: NexusEvent[] = [];
    let frameHandle: number | null = null;
    const flushFrame = (): void => {
      frameHandle = null;
      const queued = frameQueue;
      frameQueue = [];
      applyEvents(queued);
    };
    const applyLive = (event: NexusEvent): void => {
      frameQueue.push(event);
      if (frameHandle !== null) return;
      frameHandle = typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(flushFrame)
        : (setTimeout(flushFrame, 16) as unknown as number);
    };

    const fetchHistory = async (): Promise<void> => {
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = await api.listEvents(cursor, PAGE_LIMIT);
        if (disposed) return;
        applyEvents(result.events);
        if (result.events.length === 0 || !result.has_more) return;
      }
    };

    const chooseDefaultSelection = (sessions: readonly SessionView[]): void => {
      if (selectedIdRef.current !== null) return;
      const first = sortSessionViews(sessions)[0];
      if (first !== undefined) {
        selectedIdRef.current = first.id;
        setSelectedSessionId(first.id);
      }
    };

    const refreshHarnessesSilently = async (): Promise<void> => {
      try {
        const list = await api.listHarnesses();
        if (!disposed) {
          setHarnesses(list);
          setHarnessesError(null);
        }
      } catch {
        /* 静默失败：保留旧列表；手动刷新会提示错误 */
      }
    };

    const resyncAfterReady = async (headSeq: number): Promise<void> => {
      if (disposed || resyncInFlight) return;
      resyncInFlight = true;
      try {
        const sessions = await api.listSessions();
        if (disposed) return;
        dispatch({ type: "sessions.snapshot", sessions });
        chooseDefaultSelection(sessions);
        // 兜底：若服务端 head_seq 仍高于本地游标（例如重放与连接之间的间隙），补拉缺失事件。
        if (headSeq > cursor) {
          flushFrame();
          await fetchHistory();
        }
        void refreshHarnessesSilently();
      } catch {
        /* 校准失败不致命：WS 仍会推送；下次重连或手动刷新会再校准 */
      } finally {
        resyncInFlight = false;
      }
    };

    const scheduleBootstrapRetry = (): void => {
      if (disposed || retryTimer !== null) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void bootstrap();
      }, BOOTSTRAP_RETRY_MS);
    };

    const bootstrap = async (): Promise<void> => {
      if (disposed) return;
      try {
        // 1. 并行拉取执行器描述与会话快照
        const [harnessList, sessions] = await Promise.all([
          api.listHarnesses(),
          api.listSessions(),
        ]);
        if (disposed) return;
        setHarnesses(harnessList);
        setHarnessesError(null);
        setHarnessesLoading(false);
        dispatch({ type: "sessions.snapshot", sessions });
        chooseDefaultSelection(sessions);

        // 2. D13：只问头在哪。以前这里分页回放全部会话的全部事件才进 ready，
        //    用得越久冷启动越慢，而且只有选中的会话真需要时间线。
        //    现在列表是摘要，历史在打开会话时按会话拉（ensureHistory）。
        if (cursor === 0 && storeRef.current.lastSeq === 0) {
          const head = await api.listEvents(0, 1);
          if (disposed) return;
          cursor = head.head_seq;
          dispatch({ type: "cursor", lastSeq: cursor });
        } else {
          // 重连：游标之后是增量，量小，照常补。
          cursor = Math.max(cursor, storeRef.current.lastSeq);
          await fetchHistory();
          if (disposed) return;
        }

        // 3. 建立 WebSocket：after_seq = 已应用的最大 seq，之后只补增量
        setPhase("ready");
        const link = new NexusSocket({
          getLastSeq: () => Math.max(storeRef.current.lastSeq, cursor),
          onEvent: (event) => applyLive(event),
          onReady: (info) => {
            setHasConnectedOnce(true);
            void resyncAfterReady(info.head_seq);
          },
          onStatus: (status) => {
            if (!disposed) setWsStatus(status);
          },
          onTeamEvent: (event) => {
            for (const listener of teamListenersRef.current) {
              try {
                listener(event);
              } catch {
                /* 订阅者异常不影响 WS */
              }
            }
          },
        });
        socket = link;
        link.start();
        pingTimer = setInterval(() => link.sendPing(), PING_INTERVAL_MS);
      } catch (error) {
        if (disposed) return;
        // 后端未启动 / server.json 不存在（代理 502）等：进入离线态并每 2s 重试
        setPhase("offline");
        setHarnessesLoading(false);
        setHarnessesError(toApiError(error).message);
        scheduleBootstrapRetry();
      }
    };

    void bootstrap();

    return () => {
      disposed = true;
      if (frameHandle !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frameHandle);
      clearTimers();
      if (socket !== null) {
        socket.stop();
        socket = null;
      }
    };
  }, [retryNonce]);

  // 执行器列表带着服务端文案（不可用原因、能力矩阵、运行警告），
  // 语言变了就静默重拉一次，不然侧边栏会一直说旧语言。
  // 其余面板的数据等下次导航，见 docs/I18N.md。
  const { locale } = useLocale();
  const firstLocale = useRef(true);
  useEffect(() => {
    if (firstLocale.current) { firstLocale.current = false; return; }
    let disposed = false;
    void api.listHarnesses().then((list) => {
      if (!disposed) { setHarnesses(list); setHarnessesError(null); }
    }).catch(() => { /* 保留旧列表，手动刷新会报 */ });
    return () => { disposed = true; };
  }, [locale]);

  const refreshHarnesses = useCallback(async () => {
    setHarnessesLoading(true);
    setHarnessesError(null);
    try {
      const list = await api.listHarnesses();
      setHarnesses(list);
      setHarnessesError(null);
    } catch (error) {
      setHarnessesError(toApiError(error).message);
      reportError(error, copy.toasts.harnessRefreshFailed);
    } finally {
      setHarnessesLoading(false);
    }
  }, [reportError]);

  const createSession = useCallback(async (body: CreateSessionBody): Promise<SessionView> => {
    const session = await api.createSession(body);
    dispatch({ type: "session.upsert", session });
    selectedIdRef.current = session.id;
    setSelectedSessionId(session.id);
    return session;
  }, []);

  const adoptSession = useCallback((session: SessionView): void => {
    dispatch({ type: "session.upsert", session });
    selectedIdRef.current = session.id;
    setSelectedSessionId(session.id);
  }, []);

  const patchSession = useCallback(
    async (id: string, patch: PatchSessionBody, failureTitle?: string): Promise<boolean> => {
      try {
        const session = await api.patchSession(id, patch);
        dispatch({ type: "session.upsert", session });
        return true;
      } catch (error) {
        reportError(error, failureTitle ?? copy.toasts.patchFailed);
        return false;
      }
    },
    [reportError],
  );

  const sendMessage = useCallback(
    async (id: string, text: string, attachmentIds?: readonly string[]): Promise<boolean> => {
      try {
        const result = await api.postMessage(id, text, undefined, attachmentIds);
        dispatch({ type: "session.upsert", session: result.session });
        return true;
      } catch (error) {
        // C5：秘密扫描拦下了。问你本人：只放这一次，还是记住误报。
        const apiError = toApiError(error);
        const findings = apiError.details["findings"];
        if (apiError.code === "NXC-RUNTIME-SECRET_SCAN_BLOCKED" && Array.isArray(findings)) {
          const kinds = [...new Set(findings.map((f) => String((f as Record<string, unknown>)["kind"])))].join(", ");
          if (!window.confirm(copy.toasts.secretBlocked(kinds))) return false;
          const remember = window.confirm(copy.toasts.secretRemember);
          try {
            const result = await api.postMessage(id, text, {
              allow_fingerprints: findings.map((f) => String((f as Record<string, unknown>)["fingerprint"])),
              remember,
            }, attachmentIds);
            dispatch({ type: "session.upsert", session: result.session });
            return true;
          } catch (retryError) {
            reportError(retryError, copy.toasts.sendFailed);
            return false;
          }
        }
        reportError(error, copy.toasts.sendFailed);
        return false;
      }
    },
    [reportError],
  );

  const cancelTurn = useCallback(
    async (id: string): Promise<boolean> => {
      try {
        await api.cancelSession(id);
        return true;
      } catch (error) {
        reportError(error, copy.toasts.cancelFailed);
        return false;
      }
    },
    [reportError],
  );

  return {
    store,
    phase,
    wsStatus,
    hasConnectedOnce,
    harnesses,
    harnessesLoading,
    harnessesError,
    selectedSessionId,
    toasts,
    selectSession,
    forgetSessionLocally,
    pushToast,
    dismissToast,
    retryConnect,
    refreshHarnesses,
    createSession,
    adoptSession,
    patchSession,
    sendMessage,
    cancelTurn,
    onTeamEvent,
    ensureHistory,
    historyState,
  };
}
