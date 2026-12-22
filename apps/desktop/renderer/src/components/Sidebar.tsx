import { useState } from "react";
import type { HarnessDescriptor, SessionView, Team } from "@nexuscore/contracts";
import { deskText } from "../features/desk/strings.js";
import { fmt, copy } from "../i18n/index.js";
import { availabilityLabel, formatRelativeTime, harnessTone, sessionStatusLabel } from "../lib/format.js";
import { honestStateOf, installAxisLabel, isRunnable, verificationAxisLabel, visibleHarnesses } from "../lib/honestState.js";
import { teamStatusLabel, teamStatusTone } from "../lib/teamFormat.js";
import type { ThemeState } from "../lib/theme.js";
import { LogoMark, MonitorIcon, MoonIcon, PlusIcon, RefreshIcon, ShellPanelIcon, ShellSearchIcon, SunIcon } from "./Icons.js";
import { SessionPin, SidebarFilter, TeamMemberCount, useSidebarLists } from "./shell/SidebarFrame.js";
import { commonText } from "../i18n/common.js";

export interface ConnectionIndicator { readonly label: string; readonly tone: "ok" | "warn" | "bad"; }
export interface SidebarProps {
  readonly sessions: readonly SessionView[];
  readonly selectedSessionId: string | null;
  readonly onSelectSession: (id: string) => void;
  readonly onNewSession: () => void;
  readonly harnesses: readonly HarnessDescriptor[];
  readonly harnessesLoading: boolean;
  /** 列表没加载成功的原因。空列表 + 有错误不许说「暂无已注册」：那是没查到，不是查到了没有。 */
  readonly harnessesError?: string | null;
  readonly onRefreshHarnesses: () => void;
  readonly onOpenHarnessDetails: () => void;
  readonly connection: ConnectionIndicator;
  readonly theme: ThemeState;
  readonly nowMs: number;
  readonly teams?: readonly Team[];
  readonly teamsLoading?: boolean;
  readonly selectedTeamId?: string | null;
  readonly onSelectTeam?: (id: string) => void;
  readonly onNewTeam?: () => void;
  readonly collapsed?: boolean;
  readonly onToggleCollapsed?: () => void;
  readonly onOpenCommands?: () => void;
}

export function Sidebar({ sessions, selectedSessionId, onSelectSession, onNewSession, harnesses, harnessesLoading, harnessesError = null,
  onRefreshHarnesses, onOpenHarnessDetails, connection, theme, nowMs, teams = [], teamsLoading = false,
  selectedTeamId = null, onSelectTeam, onNewTeam, collapsed = false, onToggleCollapsed, onOpenCommands }: SidebarProps) {
  const { filter, setFilter, filtering, filteredSessions, filteredTeams, pins, togglePin } = useSidebarLists(sessions, teams);
  // D13：五百个会话不全进 DOM。筛选仍然搜全部，只是渲染开窗口。
  const [sessionWindow, setSessionWindow] = useState(80);
  const visibleSessions = filteredSessions.slice(0, sessionWindow);
  const visibleTeams = filteredTeams.slice(0, 40);
  const themeModeLabel = copy.theme[theme.preference];
  const themeSwitchLabel = fmt(copy.theme.switchLabel, { mode: themeModeLabel });
  return (
    <aside className={`sidebar${collapsed ? " nc-sidebar-collapsed" : ""}`} aria-label={copy.app.fullName}>
      <header className="brand">
        <span className="brand-logo"><span className="brand-logo-inner" aria-hidden="true"><LogoMark size={25} /></span></span>
        {!collapsed && <span className="brand-text"><b>{copy.app.name}</b><i>·</i><span>{copy.app.tagline}</span></span>}
        <button type="button" className="nc-brand-search" title={copy.shell.shortcutHint} aria-label={copy.shell.palette} onClick={onOpenCommands}><ShellSearchIcon size={15} /></button>
        {!theme.fixed && <button type="button" className="icon-btn theme-btn" onClick={theme.cycle} aria-label={themeSwitchLabel} title={themeSwitchLabel}><ThemeIcon preference={theme.preference} /></button>}
      </header>
      {!collapsed && <>
        <button type="button" className="new-session-btn btn btn-primary" onClick={onNewSession}><PlusIcon size={16} />{copy.sidebar.newSession}</button>
        <SidebarFilter value={filter} onChange={setFilter} />
        <header className="section-head"><span className="section-title">{copy.sidebar.sessions}</span><span className="section-count">{filteredSessions.length}</span></header>
        <nav className="session-nav" aria-label={copy.sidebar.sessionsAria}>
          {filteredSessions.length ? <ul className="session-list">{visibleSessions.map((session) => {
            const status = session.status;
            const selected = session.id === selectedSessionId;
            const pinned = pins.has(session.id);
            return (
              <li key={session.id} className={`nc-session-row${pinned ? " is-pinned" : ""}`}>
                <button type="button" className={`session-item${selected ? " is-active" : ""}`} onClick={() => onSelectSession(session.id)} aria-current={selected ? "true" : undefined} title={session.title}>
                  <span className={`status-dot status-dot-${status}`} aria-hidden="true" />
                  <span className="session-item-main">
                    <span className="session-item-title-row">
                      <span className="session-item-title">{session.title || copy.header.untitled}</span>
                      {status === "running" && <span className="run-bars" aria-hidden="true"><i /><i /><i /></span>}
                      <span className="sr-only">{sessionStatusLabel(status)}</span>
                    </span>
                    <span className="session-item-meta">
                      <span className={`harness-badge tone-${harnessTone(session.harness)}`}>{session.harness}</span>
                      <span className="session-item-model" title={session.model ?? undefined}>{session.model ?? "—"}</span>
                      <span className="session-item-time">{formatRelativeTime(session.updated_at, nowMs)}</span>
                    </span>
                  </span>
                </button>
                <SessionPin pinned={pinned} onToggle={() => togglePin(session.id)} />
              </li>
            );
          })}</ul> : filtering ? <p className="nc-filter-empty">{copy.shell.noSessions}</p> : (
            <div className="sidebar-empty"><p className="sidebar-empty-title">{copy.sidebar.emptyTitle}</p><p className="sidebar-empty-hint">{copy.sidebar.emptyHint}</p></div>
          )}
          {filteredSessions.length > visibleSessions.length && (
            <button type="button" className="text-btn" onClick={() => setSessionWindow((n) => n + 160)}>
              {deskText.common.more(String(filteredSessions.length - visibleSessions.length))}
            </button>
          )}
        </nav>
        <section className="team-sidebar" aria-label={copy.team.sidebar.aria}>
          <div className="section-head section-head-tight">
            <span className="section-title">{copy.team.sidebar.title}</span>
            <span className="section-count">{filteredTeams.length}</span>
            <button type="button" className="text-btn" onClick={onNewTeam}>{copy.team.sidebar.newTeam}</button>
          </div>
          {!filteredTeams.length ? (
            <p className="team-empty">{teamsLoading ? copy.team.sidebar.loading : filtering ? copy.shell.noTeams : copy.team.sidebar.emptyTitle}</p>
          ) : <ul className="team-list">{visibleTeams.map((team) => {
            const selected = team.id === selectedTeamId;
            return (
              <li key={team.id}>
                <button type="button" className={`team-item${selected ? " is-active" : ""}`} onClick={() => onSelectTeam?.(team.id)} aria-current={selected ? "true" : undefined}>
                  <span className={`status-dot team-dot-${teamStatusTone(team.status)}`} aria-hidden="true" />
                  <span className="team-item-main">
                    <span className="team-item-title">{team.name}</span>
                    <span className="team-item-status">{teamStatusLabel(team.status)} · <TeamMemberCount team={team} /></span>
                  </span>
                </button>
              </li>
            );
          })}</ul>}
        </section>
        <footer className="sidebar-footer"><section className="harness-panel"><div className="section-head section-head-tight"><span className="section-title">{copy.sidebar.harnesses}</span><span className="section-head-actions"><button type="button" className="text-btn" onClick={onOpenHarnessDetails}>{copy.sidebar.harnessDetails}</button><button type="button" className="icon-btn" onClick={onRefreshHarnesses} disabled={harnessesLoading} aria-label={copy.sidebar.refreshHarnesses}><RefreshIcon className={harnessesLoading ? "spin" : undefined} size={14} /></button></span></div>
          {/* A1：正式列表不含模拟执行器；每行同时给安装/配置和验证两条轴，未验证不打绿点。 */}
          {visibleHarnesses(harnesses, false).length ? <ul className="harness-list">
            {visibleHarnesses(harnesses, false).map((harness) => {
              const verified = honestStateOf(harness).verification.level === "e2e_verified";
              const available = isRunnable(harness);
              const axes = <>{installAxisLabel(harness)} · {verificationAxisLabel(harness)}</>;
              return <li key={harness.id} className={`harness-row${available ? "" : " is-unavailable"}`}>
                <div className="harness-row-main">
                  <span className={`status-dot ${verified && available ? "status-dot-idle" : "status-dot-error"}`} />
                  <span className="harness-name">{harness.name}</span>
                  <span className={`harness-state state-${harness.availability}`}>{availabilityLabel(harness.availability)}</span>
                </div>
                {!available && harness.unavailable_reason
                  ? <details className="harness-reason"><summary>{axes}</summary><p>{harness.unavailable_reason}</p></details>
                  : <p className="harness-reason">{axes}</p>}
              </li>;
            })}
          </ul> : harnessesLoading ? <p className="harness-empty">{copy.newSession.harnessesLoading}</p> : harnessesError !== null ? <p className="harness-empty harness-load-error" role="alert">{copy.sidebar.harnessLoadFailed}{commonText.colon}{harnessesError}</p> : <p className="harness-empty">{copy.sidebar.noHarness}</p>}
          {visibleHarnesses(harnesses, false).length > 0 && harnessesError !== null && !harnessesLoading && <p className="harness-empty harness-load-error" role="alert">{copy.sidebar.harnessLoadFailedStale}{commonText.colon}{harnessesError}</p>}
        </section><div className="sidebar-service"><span className={`conn-dot conn-${connection.tone}`} /><span>{copy.sidebar.service} · {connection.label}</span><button type="button" className="icon-btn" onClick={onToggleCollapsed} aria-label={copy.shell.collapse} title={copy.shell.collapse}><ShellPanelIcon size={16} /></button></div></footer>
      </>}
      {collapsed && <button className="nc-collapsed-open" type="button" title={copy.shell.expand} aria-label={copy.shell.expand} onClick={onToggleCollapsed}><ShellPanelIcon size={16} /></button>}
    </aside>
  );
}

function ThemeIcon({ preference }: { readonly preference: ThemeState["preference"] }) {
  if (preference === "light") return <SunIcon size={15} />;
  if (preference === "dark") return <MoonIcon size={15} />;
  return <MonitorIcon size={15} />;
}
