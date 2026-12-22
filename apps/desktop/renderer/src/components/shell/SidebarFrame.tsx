import { useEffect, useMemo, useRef, useState } from "react";
import type { Team } from "@nexuscore/contracts";
import { lazy, fmt, copy  } from "../../i18n/index.js";
import { useLocale } from "../../i18n/locale.js";
import { api } from "../../lib/api.js";
import { sessionStatusLabel } from "../../lib/format.js";
import { teamStatusLabel } from "../../lib/teamFormat.js";
import { fetchUiPreference, saveUiPreference } from "../../lib/ui-preferences.js";
import { ShellPinIcon, ShellSearchIcon, XIcon } from "../Icons.js";
import type { SidebarProps } from "../Sidebar.js";

const PIN_STORAGE_KEY = "nexuscore.pinnedSessions";
const t = lazy(() => copy.shell); // 模块级抄会冻住语言

function readPins(): Set<string> {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(PIN_STORAGE_KEY) ?? "[]");
    if (Array.isArray(stored)) {
      return new Set(stored.filter((id): id is string => typeof id === "string" && id.length > 0));
    }
  } catch {
    // 存储不可用或数据损坏时，仍允许在当前窗口置顶。
  }
  return new Set();
}

export function useSidebarLists(sessions: SidebarProps["sessions"], teams: readonly Team[]) {
  const { locale } = useLocale(); // 搜索文本含状态标签，语言变了要重算
  const [filter, setFilter] = useState("");
  const [pins, setPins] = useState(readPins);
  const userToggledPinRef = useRef(false);
  const query = filter.trim().toLowerCase();
  useEffect(() => {
    let alive = true;
    void fetchUiPreference<unknown>("pinned_sessions")
      .then((value) => {
        if (!alive || userToggledPinRef.current) return;
        if (Array.isArray(value)) setPins(new Set(value.filter((id): id is string => typeof id === "string")));
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);

  function togglePin(id: string) {
    userToggledPinRef.current = true;
    const next = new Set(pins);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPins(next);
    void saveUiPreference("pinned_sessions", [...next]).catch(() => undefined);
    try {
      window.localStorage.setItem(PIN_STORAGE_KEY, JSON.stringify([...next]));
    } catch {
      // 写入失败不回滚当前窗口的置顶状态。
    }
  }

  const filteredSessions = useMemo(() => {
    const pinned = [];
    const others = [];
    for (const session of sessions) {
      if (query) {
        const title = session.title || copy.header.untitled;
        const text = `${title} ${session.harness} ${session.model ?? ""} ${sessionStatusLabel(session.status)}`;
        if (!text.toLowerCase().includes(query)) continue;
      }
      if (pins.has(session.id)) pinned.push(session);
      else others.push(session);
    }
    return [...pinned, ...others];
  }, [sessions, query, pins, locale]);

  const filteredTeams = useMemo(() => query
    ? teams.filter((team) => `${team.name} ${teamStatusLabel(team.status)}`.toLowerCase().includes(query))
    : teams, [teams, query, locale]);

  return { filter, setFilter, filtering: !!query, filteredSessions, filteredTeams, pins, togglePin };
}

export function SidebarFilter({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  function clear() {
    onChange("");
    input.current?.focus();
  }
  return (
    <div className="nc-sidebar-filter">
      <ShellSearchIcon size={15} />
      <input ref={input} value={value} placeholder={t.filter} aria-label={t.filter}
        onChange={(event) => onChange(event.target.value)} />
      {value && <button type="button" title={t.clear} aria-label={t.clear} onClick={clear}><XIcon size={14} /></button>}
    </div>
  );
}

export function SessionPin({ pinned, onToggle }: { pinned: boolean; onToggle: () => void }) {
  const label = pinned ? t.unpin : t.pin;
  return (
    <button type="button" className={`nc-pin${pinned ? " is-pinned" : ""}`} title={label}
      aria-label={label} aria-pressed={pinned} onClick={onToggle}>
      <ShellPinIcon size={14} />
    </button>
  );
}

/**
 * D13：人数没有汇总端点（记在 docs/STAGE7_UI.md 的服务端缺口里），
 * 所以这里能做的是缓存加去重：同一个团队同一个 updated_at 只拉一次，
 * 侧栏也只渲染窗口内的团队。以前每次挂载每个团队都发一遍。
 */
const memberCountCache = new Map<string, Promise<number>>();
export function TeamMemberCount({ team }: { team: Team }) {
  const [count, setCount] = useState<number | null | undefined>(team.member_count);
  useEffect(() => {
    // 接缝后列表摘要带人数；只有旧服务端没给时才走缓存详情那条路。
    if (team.member_count !== undefined) { setCount(team.member_count); return; }
    let active = true;
    const key = `${team.id}@${team.updated_at}`;
    let pending = memberCountCache.get(key);
    if (!pending) {
      pending = api.getTeamDetail(team.id).then(({ members }) => members.length);
      memberCountCache.set(key, pending);
      // 失败不缓存，下次还能试。
      pending.catch(() => memberCountCache.delete(key));
    }
    void pending.then((n) => { if (active) setCount(n); })
      .catch(() => { if (active) setCount(null); });
    return () => { active = false; };
  }, [team.id, team.updated_at, team.member_count]);

  if (count === undefined) return <>{t.membersPending}</>;
  if (count === null) return <>{t.membersUnknown}</>;
  return <>{fmt(t.members, { count })}</>;
}
