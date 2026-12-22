import { useCallback, useEffect, useRef, useState } from "react";
import type { Team } from "@nexuscore/contracts";
import { api, toApiError } from "./api.js";
import { mergeTeamList, sortTeamsForList } from "./teamState.js";
import type { NexusHook } from "./useNexus.js";

/**
 * 团队列表 hook（M3-FE-02a）：
 *  - phase ready 时首次拉取 api.listTeams()，失败只记录 error（静默，不弹 Toast）；
 *  - 订阅 team.created / updated / paused / resumed / archived 事件做本地不可变归并；
 *  - WS 重连（wsStatus 变为 connected）后静默 refresh() 校准一次。
 */

const TEAM_LIST_EVENTS = new Set([
  "team.created",
  "team.updated",
  "team.paused",
  "team.resumed",
  "team.archived",
]);

export interface TeamsListState {
  readonly teams: readonly Team[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly refresh: () => Promise<void>;
  readonly upsertLocal: (team: Team) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 按 id 替换或追加团队（不可变），再按列表顺序重排。 */
function upsertTeam(teams: readonly Team[], team: Team): Team[] {
  const index = teams.findIndex((item) => item.id === team.id);
  const next = teams.slice();
  if (index < 0) next.push(team);
  else next[index] = team;
  return sortTeamsForList(next);
}

export function useTeams(nexus: NexusHook): TeamsListState {
  const { phase, wsStatus, onTeamEvent } = nexus;
  const [teams, setTeams] = useState<readonly Team[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadedRef = useRef(false);
  /** refresh 请求代次：只采纳最新一次请求的响应。 */
  const requestSeqRef = useRef(0);
  /** 请求期间到达的实时事件缓冲（按 id 保留最新值），合并进响应后再清空。 */
  const pendingEventsRef = useRef<Map<string, Team>>(new Map());

  const refresh = useCallback(async (): Promise<void> => {
    const seq = ++requestSeqRef.current;
    // 只保留本次请求在飞期间到达的实时事件，避免更早的历史事件回盖更新的 HTTP 响应。
    pendingEventsRef.current.clear();
    setLoading(true);
    try {
      const list = await api.listTeams();
      if (seq !== requestSeqRef.current) return;
      // 响应可能是旧快照：以请求期间到达的事件为准覆盖，避免实时事件被旧响应回滚。
      const merged = mergeTeamList(list, pendingEventsRef.current);
      pendingEventsRef.current.clear();
      setTeams(merged);
      setError(null);
    } catch (cause) {
      if (seq !== requestSeqRef.current) return;
      setError(toApiError(cause).message);
    } finally {
      if (seq === requestSeqRef.current) setLoading(false);
    }
  }, []);

  const upsertLocal = useCallback((team: Team): void => {
    pendingEventsRef.current.set(team.id, team);
    setTeams((previous) => upsertTeam(previous, team));
  }, []);

  // 首次加载：phase ready 后只拉一次
  useEffect(() => {
    if (phase !== "ready") return;
    if (loadedRef.current) return;
    loadedRef.current = true;
    void refresh();
  }, [phase, refresh]);

  // 团队事件 → 本地归并
  useEffect(() => {
    return onTeamEvent((event) => {
      if (!TEAM_LIST_EVENTS.has(event.type)) return;
      const team = event.data["team"];
      if (!isRecord(team) || typeof team["id"] !== "string") return;
      upsertLocal(team as unknown as Team);
    });
  }, [onTeamEvent, upsertLocal]);

  // 重连校准：wsStatus 变为 connected 时静默刷新一次（首次挂载不算）
  const prevWsRef = useRef<string | null>(null);
  useEffect(() => {
    const previous = prevWsRef.current;
    prevWsRef.current = wsStatus;
    if (previous === null) return;
    if (wsStatus === "connected" && previous !== "connected" && phase === "ready") {
      void refresh();
    }
  }, [wsStatus, phase, refresh]);

  return { teams, loading, error, refresh, upsertLocal };
}
