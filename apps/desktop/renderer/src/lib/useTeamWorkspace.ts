import { useCallback, useEffect, useRef, useState } from "react";
import type { TeamAttempt, TeamDelivery, TeamDeliveryStatus, TeamEvent } from "@nexuscore/contracts";
import { copy } from "../i18n/index.js";
import { api, toApiError } from "./api.js";
import {
  applyTeamEventToDetail,
  appendTeamEvent,
  fetchAllTeamEvents,
  mergeTeamEvents,
  type TeamDetail,
} from "./teamState.js";
import type { NexusHook } from "./useNexus.js";

/** 事件分页大小（与 teamState.MAX_TEAM_EVENTS 一致）。 */
const EVENT_PAGE = 300;
/** reload 全量回补的页数上限（异常兜底，避免无限循环）。 */
const RELOAD_MAX_PAGES = 100;
/** refresh 增量追平的页数上限。 */
const REFRESH_MAX_PAGES = 50;

export interface TeamWorkspaceHook {
  readonly detail: TeamDetail | null;
  readonly events: readonly TeamEvent[];
  readonly loading: boolean;
  readonly error: string | null;
  /** 重拉 detail + 从当前最大 seq 续拉事件。 */
  readonly refresh: () => Promise<void>;
  /** 清空并从 0 重拉 detail + 事件（切团队 / 重连校准用）。 */
  readonly reload: () => Promise<void>;
  /** 统一包装写操作：失败弹 Toast，成功可选提示并自动 refresh()。 */
  readonly applyAction: <T>(fn: () => Promise<T>, okMessage?: string) => Promise<T | null>;
  readonly loadAttempts: (taskId: string) => Promise<TeamAttempt[] | null>;
  readonly loadInbox: (
    memberId: string,
    status?: TeamDeliveryStatus,
  ) => Promise<{ deliveries: TeamDelivery[]; cursor: number } | null>;
}

export function useTeamWorkspace(teamId: string | null, nexus: NexusHook): TeamWorkspaceHook {
  const { onTeamEvent, pushToast, wsStatus } = nexus;
  const [detail, setDetail] = useState<TeamDetail | null>(null);
  const [events, setEvents] = useState<readonly TeamEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const teamIdRef = useRef<string | null>(teamId);
  teamIdRef.current = teamId;
  /** 当前已加载事件的最大 seq（避免闭包过期）。 */
  const lastEventSeqRef = useRef(0);
  /** 请求代次：并发 reload/refresh 时，旧代次的响应一律丢弃。 */
  const generationRef = useRef(0);

  const reportError = useCallback(
    (cause: unknown): void => {
      const apiError = toApiError(cause);
      pushToast({
        kind: "error",
        title: copy.team.toasts.actionFailed,
        message: apiError.message,
        hint: apiError.hint,
        code: apiError.code,
      });
    },
    [pushToast],
  );

  const reload = useCallback(async (): Promise<void> => {
    const id = teamIdRef.current;
    if (id === null) {
      setDetail(null);
      setEvents([]);
      setLoading(false);
      return;
    }
    const generation = ++generationRef.current;
    const isStale = (): boolean => teamIdRef.current !== id || generationRef.current !== generation;
    setLoading(true);
    try {
      const [nextDetail, backfill] = await Promise.all([
        api.getTeamDetail(id),
        // 分页拉取全量事件：服务端按 seq ASC 分页，单页 300 条会漏项
        fetchAllTeamEvents(
          (after, limit) => api.listTeamEvents(id, after, limit),
          0,
          EVENT_PAGE,
          RELOAD_MAX_PAGES,
        ),
      ]);
      if (isStale()) return;
      setDetail(nextDetail);
      // 与请求期间到达的实时事件合并而非覆盖（extra = previous，含更高 seq）
      setEvents((previous) => mergeTeamEvents(backfill.events, previous));
      lastEventSeqRef.current = Math.max(backfill.lastSeq, lastEventSeqRef.current);
      setError(null);
    } catch (cause) {
      if (isStale()) return;
      setError(toApiError(cause).message);
    } finally {
      if (!isStale()) setLoading(false);
    }
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    const id = teamIdRef.current;
    if (id === null) return;
    const generation = generationRef.current;
    const isStale = (): boolean => teamIdRef.current !== id || generationRef.current !== generation;
    try {
      const [nextDetail, delta] = await Promise.all([
        api.getTeamDetail(id),
        // 从当前游标起循环分页追平增量（>300 条增量也能补齐）
        fetchAllTeamEvents(
          (after, limit) => api.listTeamEvents(id, after, limit),
          lastEventSeqRef.current,
          EVENT_PAGE,
          REFRESH_MAX_PAGES,
        ),
      ]);
      if (isStale()) return;
      setDetail(nextDetail);
      setEvents((previous) => mergeTeamEvents(delta.events, previous));
      lastEventSeqRef.current = Math.max(delta.lastSeq, lastEventSeqRef.current);
      setError(null);
    } catch {
      /* 静默：refresh 只是校准，失败不打断主流程 */
    }
  }, []);

  const applyAction = useCallback(
    async <T>(fn: () => Promise<T>, okMessage?: string): Promise<T | null> => {
      try {
        const result = await fn();
        if (okMessage !== undefined && okMessage.length > 0) {
          pushToast({ kind: "success", message: okMessage });
        }
        try {
          await refresh();
        } catch {
          /* 静默吞 refresh 失败 */
        }
        return result;
      } catch (cause) {
        reportError(cause);
        return null;
      }
    },
    [pushToast, refresh, reportError],
  );

  const loadAttempts = useCallback(
    async (taskId: string): Promise<TeamAttempt[] | null> => {
      const id = teamIdRef.current;
      if (id === null) return null;
      try {
        return await api.listTeamAttempts(id, taskId);
      } catch (cause) {
        reportError(cause);
        return null;
      }
    },
    [reportError],
  );

  const loadInbox = useCallback(
    async (
      memberId: string,
      status?: TeamDeliveryStatus,
    ): Promise<{ deliveries: TeamDelivery[]; cursor: number } | null> => {
      const id = teamIdRef.current;
      if (id === null) return null;
      try {
        return await api.getInbox(id, memberId, status);
      } catch (cause) {
        reportError(cause);
        return null;
      }
    },
    [reportError],
  );

  // 切团队：先清空旧状态再整体重拉
  useEffect(() => {
    lastEventSeqRef.current = 0;
    setDetail(null);
    setEvents([]);
    setError(null);
    if (teamId === null) {
      setLoading(false);
      return;
    }
    void reload();
  }, [teamId, reload]);

  // 团队事件 → detail / events 归并
  useEffect(() => {
    if (teamId === null) return;
    return onTeamEvent((event) => {
      if (event.team_id !== teamId) return;
      lastEventSeqRef.current = Math.max(lastEventSeqRef.current, event.seq);
      setDetail((previous) => applyTeamEventToDetail(previous, event));
      setEvents((previous) => appendTeamEvent(previous, event));
      if (event.type === "team.limit") {
        pushToast({ kind: "warning", message: copy.team.toasts.limitReached });
      }
    });
  }, [teamId, onTeamEvent, pushToast]);

  // 重连校准：wsStatus 变为 connected 时静默 reload（首次挂载不算）
  const prevWsRef = useRef<string | null>(null);
  useEffect(() => {
    const previous = prevWsRef.current;
    prevWsRef.current = wsStatus;
    if (previous === null) return;
    if (wsStatus === "connected" && previous !== "connected" && teamId !== null) {
      void reload();
    }
  }, [wsStatus, teamId, reload]);

  return { detail, events, loading, error, refresh, reload, applyAction, loadAttempts, loadInbox };
}
