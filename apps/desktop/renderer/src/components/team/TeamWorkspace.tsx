import { useState } from "react";
import { fmt, copy } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { formatRelativeTime } from "../../lib/format.js";
import { shortId, teamStatusLabel, teamStatusTone } from "../../lib/teamFormat.js";
import { useTeamWorkspace } from "../../lib/useTeamWorkspace.js";
import type { NexusHook } from "../../lib/useNexus.js";
import { TeamBudgetPanel } from "./TeamBudgetPanel.js";
import { TeamDispatchPanel } from "./TeamDispatchPanel.js";
import { TeamEventsPanel } from "./TeamEventsPanel.js";
import { TeamMembersPanel } from "./TeamMembersPanel.js";
import { TeamMessagesPanel } from "./TeamMessagesPanel.js";
import { TeamProfilesPanel } from "./TeamProfilesPanel.js";
import { TeamTasksPanel } from "./TeamTasksPanel.js";
import { TeamControlPanel } from "./TeamControlPanel.js";
import { commonText } from "../../i18n/common.js";

/**
 * 团队工作区外壳（M3-FE-02a）：头部（名称 / 状态 / 负责人 / 摘要 / 团队级操作）+ 标签页。
 * 任务 / 消息 / 事件三个标签页目前是占位面板，
 * **M3-FE-02b 会把这里的占位面板替换成真实面板**（标签页按钮与 testid 保持不变）。
 */

type TabKey = "members" | "tasks" | "messages" | "events" | "dispatch" | "profiles" | "budget" | "control";

const TABS: readonly TabKey[] = [
  "members",
  "tasks",
  "messages",
  "events",
  "dispatch",
  "profiles",
  "budget",
  "control",
];

export interface TeamWorkspaceProps {
  readonly teamId: string;
  readonly nexus: NexusHook;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onTeamArchived: () => void;
}

export function TeamWorkspace({ teamId, nexus, onOpenSession, onTeamArchived }: TeamWorkspaceProps) {
  const workspace = useTeamWorkspace(teamId, nexus);
  const [tab, setTab] = useState<TabKey>("members");
  const [confirmingArchive, setConfirmingArchive] = useState(false);

  const { detail, loading, error, reload, applyAction } = workspace;

  if (detail === null) {
    if (loading) {
      return (
        <div className="team-workspace" data-testid="team-loading">
          <div className="center-state" role="status">
            <div className="center-card">
              <span className="spinner" aria-hidden="true" />
              <p className="center-hint">{copy.team.workspace.loading}</p>
            </div>
          </div>
        </div>
      );
    }
    if (error !== null) {
      return (
        <div className="team-workspace" data-testid="team-error">
          <div className="center-state" role="alert">
            <div className="center-card">
              <p className="center-title">{copy.team.workspace.loadFailedTitle}</p>
              <p className="center-hint">{error}</p>
              <div className="center-retry-row">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void reload()}
                  data-testid="team-retry"
                >
                  {copy.team.workspace.retry}
                </button>
              </div>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div className="team-workspace" data-testid="team-empty">
        <p className="team-empty">{copy.team.workspace.empty}</p>
      </div>
    );
  }

  const { team, members, tasks } = detail;
  const tone = teamStatusTone(team.status);
  const lead = members.find((member) => member.id === team.lead_member_id) ?? null;
  const readOnly = team.status === "archived" || team.status === "completed";

  const handleArchiveConfirm = async (): Promise<void> => {
    const result = await applyAction(() => api.archiveTeam(teamId), copy.team.toasts.archived);
    setConfirmingArchive(false);
    if (result !== null) onTeamArchived();
  };

  return (
    <div className="team-workspace" data-testid="team-workspace">
      <header className="team-header">
        <div className="team-header-main">
          <div className="team-title-row">
            <h1 className="team-title" data-testid="team-title">
              {team.name}
            </h1>
            <span className={`team-badge team-badge-${tone}`} data-testid="team-status">
              {teamStatusLabel(team.status)}
            </span>
          </div>
          <p className="team-summary">
            {copy.team.workspace.leadLabel}{commonText.colon}{lead?.name ?? copy.usage.empty} ·{" "}
            {fmt(copy.team.workspace.summary, { members: members.length, tasks: tasks.length })}
          </p>
          <p className="team-meta">
            {copy.team.workspace.idLabel} {shortId(team.id)} · {copy.team.workspace.createdAtLabel}{" "}
            {formatRelativeTime(team.created_at)}
          </p>
        </div>

        <div className="team-actions">
          {team.status === "active" && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="team-pause"
              onClick={() => void applyAction(() => api.pauseTeam(teamId), copy.team.toasts.paused)}
            >
              {copy.team.workspace.pauseTeam}
            </button>
          )}
          {team.status === "paused" && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="team-resume"
              onClick={() => void applyAction(() => api.resumeTeam(teamId), copy.team.toasts.resumed)}
            >
              {copy.team.workspace.resumeTeam}
            </button>
          )}
          {!readOnly && !confirmingArchive && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              data-testid="team-archive"
              onClick={() => setConfirmingArchive(true)}
            >
              {copy.team.workspace.archiveTeam}
            </button>
          )}
        </div>
      </header>

      {confirmingArchive && !readOnly && (
        <div className="team-confirm" role="alert" data-testid="team-archive-confirm-box">
          <p className="team-confirm-text">{copy.team.workspace.archiveConfirmText}</p>
          <div className="team-confirm-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="team-archive-cancel"
              onClick={() => setConfirmingArchive(false)}
            >
              {copy.team.workspace.cancel}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              data-testid="team-archive-confirm"
              onClick={() => void handleArchiveConfirm()}
            >
              {copy.team.workspace.confirmArchive}
            </button>
          </div>
        </div>
      )}

      {team.status === "paused" && (
        <p className="team-hint" data-testid="team-paused-hint">
          {copy.team.workspace.pausedHint}
        </p>
      )}
      {team.status === "archived" && (
        <p className="team-hint" data-testid="team-archived-hint">
          {copy.team.workspace.archivedHint}
        </p>
      )}
      {team.status === "completed" && (
        <p className="team-hint" data-testid="team-completed-hint">
          {copy.team.workspace.completedHint}
        </p>
      )}

      <div className="team-tabs" role="tablist" aria-label={copy.team.sidebar.title}>
        {TABS.map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            className={`team-tab${tab === key ? " is-active" : ""}`}
            aria-selected={tab === key}
            data-testid={`team-tab-${key}`}
            onClick={() => setTab(key)}
          >
            {copy.team.tabs[key]}
          </button>
        ))}
      </div>

      {tab === "members" ? (
        <TeamMembersPanel
          teamId={teamId}
          detail={detail}
          harnesses={nexus.harnesses}
          onOpenSession={onOpenSession}
          applyAction={applyAction}
        />
      ) : tab === "tasks" ? (
        <TeamTasksPanel
          teamId={teamId}
          detail={detail}
          applyAction={applyAction}
          loadAttempts={workspace.loadAttempts}
          notify={(input) => nexus.pushToast(input)}
        />
      ) : tab === "messages" ? (
        <TeamMessagesPanel
          teamId={teamId}
          detail={detail}
          events={workspace.events}
          applyAction={applyAction}
          loadInbox={workspace.loadInbox}
          notify={(input) => nexus.pushToast(input)}
        />
      ) : tab === "dispatch" ? (
        <TeamDispatchPanel
          teamId={teamId}
          detail={detail}
          applyAction={applyAction}
          refresh={workspace.refresh}
          notify={(input) => nexus.pushToast(input)}
        />
      ) : tab === "profiles" ? (
        <TeamProfilesPanel notify={(input) => nexus.pushToast(input)} />
      ) : tab === "budget" ? (
        <TeamBudgetPanel
          teamId={teamId}
          detail={detail}
          notify={(input) => nexus.pushToast(input)}
        />
      ) : tab === "control" ? (
        <TeamControlPanel teamId={teamId} detail={detail} applyAction={applyAction} />
      ) : (
        <TeamEventsPanel events={workspace.events} onRefresh={workspace.refresh} />
      )}
    </div>
  );
}
