import type { HarnessDescriptor, SessionView, Team } from "@nexuscore/contracts";
import { fmt, zhCN } from "../i18n/zh-CN.js";
import {
  availabilityLabel,
  formatRelativeTime,
  harnessTone,
  sessionStatusLabel,
} from "../lib/format.js";
import { teamStatusLabel, teamStatusTone } from "../lib/teamFormat.js";
import type { ThemeState } from "../lib/theme.js";
import {
  LogoMark,
  MessageSquareIcon,
  MonitorIcon,
  MoonIcon,
  PlusIcon,
  RefreshIcon,
  SunIcon,
} from "./Icons.js";

export interface ConnectionIndicator {
  readonly label: string;
  readonly tone: "ok" | "warn" | "bad";
}

export interface SidebarProps {
  readonly sessions: readonly SessionView[];
  readonly selectedSessionId: string | null;
  readonly onSelectSession: (id: string) => void;
  readonly onNewSession: () => void;
  readonly harnesses: readonly HarnessDescriptor[];
  readonly harnessesLoading: boolean;
  readonly onRefreshHarnesses: () => void;
  readonly onOpenHarnessDetails: () => void;
  readonly connection: ConnectionIndicator;
  readonly theme: ThemeState;
  readonly nowMs: number;
  // ---- 团队区（M3-FE-02a，全部可选以兼容旧调用）----
  readonly teams?: readonly Team[];
  readonly teamsLoading?: boolean;
  readonly selectedTeamId?: string | null;
  readonly onSelectTeam?: (id: string) => void;
  readonly onNewTeam?: () => void;
}

function ThemeIcon({ preference }: { readonly preference: ThemeState["preference"] }) {
  if (preference === "light") return <SunIcon size={15} />;
  if (preference === "dark") return <MoonIcon size={15} />;
  return <MonitorIcon size={15} />;
}

function SessionItem({
  session,
  selected,
  nowMs,
  onSelect,
}: {
  readonly session: SessionView;
  readonly selected: boolean;
  readonly nowMs: number;
  readonly onSelect: (id: string) => void;
}) {
  const status = session.status;
  const tone = harnessTone(session.harness);
  const statusLabel = sessionStatusLabel(status);
  return (
    <li>
      <button
        type="button"
        className={`session-item${selected ? " is-active" : ""}`}
        onClick={() => onSelect(session.id)}
        aria-current={selected ? "true" : undefined}
        title={session.title}
      >
        <span className={`status-dot status-dot-${status}`} aria-hidden="true">
          {status === "running" && <span className="status-dot-pulse" />}
        </span>
        <span className="session-item-main">
          <span className="session-item-title-row">
            <span className="session-item-title">{session.title || zhCN.header.untitled}</span>
            {status === "running" && (
              <span className="run-bars" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            )}
            <span className="sr-only">{statusLabel}</span>
          </span>
          <span className="session-item-meta">
            <span className={`harness-badge tone-${tone}`}>{session.harness}</span>
            <span className="session-item-model" title={session.model ?? undefined}>
              {session.model ?? "—"}
            </span>
            <span className="session-item-time">{formatRelativeTime(session.updated_at, nowMs)}</span>
          </span>
        </span>
      </button>
    </li>
  );
}

export function Sidebar({
  sessions,
  selectedSessionId,
  onSelectSession,
  onNewSession,
  harnesses,
  harnessesLoading,
  onRefreshHarnesses,
  onOpenHarnessDetails,
  connection,
  theme,
  nowMs,
  teams = [],
  teamsLoading = false,
  selectedTeamId = null,
  onSelectTeam,
  onNewTeam,
}: SidebarProps) {
  const themeModeLabel = zhCN.theme[theme.preference];
  const themeSwitchLabel = fmt(zhCN.theme.switchLabel, { mode: themeModeLabel });

  return (
    <aside className="sidebar" aria-label={zhCN.app.fullName}>
      <header className="brand">
        <span className="brand-logo" aria-hidden="true">
          <LogoMark size={26} />
        </span>
        <span className="brand-text">
          <span className="brand-name">{zhCN.app.name}</span>
          <span className="brand-sep" aria-hidden="true">
            ·
          </span>
          <span className="brand-sub">{zhCN.app.tagline}</span>
        </span>
        <button
          type="button"
          className="icon-btn theme-btn"
          onClick={theme.cycle}
          aria-label={themeSwitchLabel}
          title={themeSwitchLabel}
        >
          <ThemeIcon preference={theme.preference} />
        </button>
      </header>

      <button type="button" className="new-session-btn" onClick={onNewSession}>
        <PlusIcon size={15} />
        <span>{zhCN.sidebar.newSession}</span>
      </button>

      <div className="section-head">
        <span className="section-title">{zhCN.sidebar.sessions}</span>
        <span className="section-count" aria-hidden="true">
          {sessions.length}
        </span>
      </div>

      <nav className="session-nav" aria-label={zhCN.sidebar.sessionsAria}>
        {sessions.length === 0 ? (
          <div className="sidebar-empty">
            <span className="sidebar-empty-icon" aria-hidden="true">
              <MessageSquareIcon size={20} />
            </span>
            <p className="sidebar-empty-title">{zhCN.sidebar.emptyTitle}</p>
            <p className="sidebar-empty-hint">{zhCN.sidebar.emptyHint}</p>
          </div>
        ) : (
          <ul className="session-list">
            {sessions.map((session) => (
              <SessionItem
                key={session.id}
                session={session}
                selected={session.id === selectedSessionId}
                nowMs={nowMs}
                onSelect={onSelectSession}
              />
            ))}
          </ul>
        )}
      </nav>

      {/* 团队区（M3-FE-02a）：位于「会话」区与底部 footer 之间，不改动既有会话/执行器结构 */}
      <section className="team-sidebar" aria-label={zhCN.team.sidebar.aria}>
        <div className="section-head section-head-tight">
          <span className="section-title">{zhCN.team.sidebar.title}</span>
          <span className="section-count" aria-hidden="true">
            {teams.length}
          </span>
          <span className="section-head-actions">
            <button
              type="button"
              className="text-btn"
              onClick={() => onNewTeam?.()}
              data-testid="sidebar-new-team"
              title={zhCN.team.sidebar.newTeam}
            >
              {zhCN.team.sidebar.newTeam}
            </button>
          </span>
        </div>
        {teams.length === 0 ? (
          <p className="team-empty">
            {teamsLoading ? zhCN.team.sidebar.loading : zhCN.team.sidebar.emptyTitle}
            <span className="team-empty-hint">{zhCN.team.sidebar.emptyHint}</span>
          </p>
        ) : (
          <ul className="team-list">
            {teams.map((team) => {
              const selected = team.id === selectedTeamId;
              return (
                <li key={team.id}>
                  <button
                    type="button"
                    className={`team-item${selected ? " is-active" : ""}`}
                    onClick={() => onSelectTeam?.(team.id)}
                    aria-current={selected ? "true" : undefined}
                    data-testid={`sidebar-team-${team.id}`}
                    title={team.name}
                  >
                    <span
                      className={`status-dot team-dot-${teamStatusTone(team.status)}`}
                      aria-hidden="true"
                    />
                    <span className="team-item-main">
                      <span className="team-item-title">{team.name}</span>
                      <span className="team-item-status">{teamStatusLabel(team.status)}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <footer className="sidebar-footer">
        <section className="harness-panel" aria-label={zhCN.sidebar.harnesses}>
          <div className="section-head section-head-tight">
            <span className="section-title">{zhCN.sidebar.harnesses}</span>
            <span className="section-head-actions">
              <button
                type="button"
                className="text-btn"
                onClick={onOpenHarnessDetails}
                data-testid="harness-details-open"
                title={zhCN.sidebar.harnessDetails}
              >
                {zhCN.sidebar.harnessDetails}
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={onRefreshHarnesses}
                disabled={harnessesLoading}
                aria-label={zhCN.sidebar.refreshHarnesses}
                title={zhCN.sidebar.refreshHarnesses}
              >
                <RefreshIcon size={14} className={harnessesLoading ? "spin" : undefined} />
              </button>
            </span>
          </div>
          {harnesses.length === 0 ? (
            <p className="harness-empty">
              {harnessesLoading
                ? zhCN.newSession.harnessesLoading
                : connection.tone === "bad"
                  ? zhCN.sidebar.harnessLoadFailed
                  : zhCN.sidebar.noHarness}
            </p>
          ) : (
            <ul className="harness-list">
              {harnesses.map((harness) => {
                const ready = harness.availability === "ready";
                return (
                  <li
                    key={harness.id}
                    className={`harness-row${ready ? "" : " is-unavailable"}`}
                  >
                    <div className="harness-row-main">
                      <span
                        className={`status-dot ${ready ? "status-dot-idle" : "status-dot-error"}`}
                        aria-hidden="true"
                      />
                      <span className="harness-name" title={`${harness.name}（${harness.id}）`}>
                        {harness.name}
                      </span>
                      <span className={`harness-state state-${harness.availability}`}>
                        {availabilityLabel(harness.availability)}
                      </span>
                    </div>
                    {!ready && (
                      <p
                        className="harness-reason"
                        title={harness.unavailable_reason ?? availabilityLabel(harness.availability)}
                      >
                        {harness.unavailable_reason ?? availabilityLabel(harness.availability)}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <div className="sidebar-service">
          <span className={`conn-dot conn-${connection.tone}`} aria-hidden="true" />
          <span className="sidebar-service-text">
            {zhCN.sidebar.service} · {connection.label}
          </span>
        </div>
      </footer>
    </aside>
  );
}
