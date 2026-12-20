import { useEffect, useMemo, useState } from "react";
import type { SessionView } from "@nexuscore/contracts";
import { HarnessDetailPanel } from "./components/HarnessDetailPanel.js";
import { NewSessionPanel } from "./components/NewSessionPanel.js";
import { Sidebar, type ConnectionIndicator } from "./components/Sidebar.js";
import { SessionView as SessionViewComponent } from "./components/SessionView.js";
import { Toasts } from "./components/Toasts.js";
import { TeamCreatePanel } from "./components/team/TeamCreatePanel.js";
import { TeamWorkspace } from "./components/team/TeamWorkspace.js";
import { LogoMark, PlusIcon, RefreshIcon, ServerIcon } from "./components/Icons.js";
import { fmt, zhCN } from "./i18n/zh-CN.js";
import { toApiError } from "./lib/api.js";
import { selectOrderedSessions } from "./lib/eventStore.js";
import { useTheme } from "./lib/theme.js";
import { useNexus } from "./lib/useNexus.js";
import { useTeams } from "./lib/useTeams.js";
import { useNow } from "./lib/useNow.js";
import { MemoryWorkspace } from "./features/ct5/MemoryWorkspace.js";
import { MissionWorkspace } from "./features/ct5/MissionWorkspace.js";
import { NotificationsPanel } from "./features/ct5/NotificationsPanel.js";
import { SessionMemoryStrip } from "./features/ct5/SessionMemoryStrip.js";
import { OnboardingWizard } from "./features/m5/OnboardingWizard.js";
import { SettingsWorkspace } from "./features/m5/SettingsWorkspace.js";
import { shortcutWorkspace } from "./features/m5/logic.js";
import "./features/ct5/ct5.css";
import "./features/m5/m5.css";

function BootingView() {
  return (
    <div className="center-state" role="status">
      <div className="center-card">
        <span className="center-card-icon" aria-hidden="true">
          <LogoMark size={34} />
        </span>
        <p className="center-title">{zhCN.connection.bootingTitle}</p>
        <p className="center-hint">{zhCN.connection.bootingHint}</p>
        <span className="spinner" aria-hidden="true" />
      </div>
    </div>
  );
}

function OfflineView({ onRetry }: { readonly onRetry: () => void }) {
  return (
    <div className="center-state" role="alert">
      <div className="center-card center-card-offline">
        <span className="center-card-icon center-card-icon-warn" aria-hidden="true">
          <ServerIcon size={28} />
        </span>
        <p className="center-title">{zhCN.connection.offlineTitle}</p>
        <p className="center-hint">{zhCN.connection.offlineHint}</p>
        <div className="center-retry-row">
          <span className="spinner spinner-sm" aria-hidden="true" />
          <span className="center-retrying">{zhCN.connection.retrying}</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>
            <RefreshIcon size={13} />
            {zhCN.connection.retryNow}
          </button>
        </div>
      </div>
    </div>
  );
}

function WelcomeView({ onNewSession }: { readonly onNewSession: () => void }) {
  return (
    <div className="welcome">
      <div className="welcome-inner">
        <span className="welcome-logo" aria-hidden="true">
          <LogoMark size={44} />
        </span>
        <h1 className="welcome-title">{zhCN.app.welcomeTitle}</h1>
        <p className="welcome-subtitle">{zhCN.app.welcomeSubtitle}</p>
        <div className="welcome-actions">
          <button type="button" className="btn btn-primary btn-lg" onClick={onNewSession}>
            <PlusIcon size={16} />
            {zhCN.app.welcomeNewSession}
          </button>
        </div>
        <p className="welcome-hint">{zhCN.app.welcomeSelectHint}</p>
      </div>
    </div>
  );
}

function ReconnectBanner() {
  return (
    <div className="reconnect-banner" role="status">
      <span className="spinner spinner-xs" aria-hidden="true" />
      <span>{zhCN.connection.reconnectingBanner}</span>
    </div>
  );
}

export function App() {
  const nexus = useNexus();
  const theme = useTheme();
  const nowMs = useNow(30_000);
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [harnessDetailsOpen, setHarnessDetailsOpen] = useState(false);
  /** CT5/M5：顶部工作空间切换（默认会话；使命、记忆与设置为独立工作空间）。 */
  const [workspace, setWorkspace] = useState<"sessions" | "missions" | "memory" | "settings">("sessions");
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  /** 通知跳转到使命时聚焦的使命 ID（null 表示未指定）。 */
  const [missionFocusId, setMissionFocusId] = useState<string | null>(null);
  /** 团队视图：某个团队 / 创建面板 / null（沿用会话视图）。 */
  const [teamView, setTeamView] = useState<{ kind: "team"; teamId: string } | { kind: "create" } | null>(
    null,
  );
  const teamsState = useTeams(nexus);

  const sessions: SessionView[] = useMemo(
    () => selectOrderedSessions(nexus.store),
    [nexus.store],
  );

  const selectedSessionState =
    nexus.selectedSessionId !== null ? nexus.store.sessions[nexus.selectedSessionId] : undefined;
  const selectedView = selectedSessionState?.view ?? null;

  const connection: ConnectionIndicator = useMemo(() => {
    if (nexus.phase === "ready" && nexus.wsStatus === "connected") {
      return { label: zhCN.sidebar.serviceConnected, tone: "ok" };
    }
    if (
      nexus.phase === "booting" ||
      (nexus.phase === "ready" && nexus.wsStatus === "connecting" && !nexus.hasConnectedOnce)
    ) {
      return { label: zhCN.sidebar.serviceConnecting, tone: "warn" };
    }
    return { label: zhCN.sidebar.serviceDisconnected, tone: "bad" };
  }, [nexus.phase, nexus.wsStatus, nexus.hasConnectedOnce]);

  const showReconnectBanner =
    nexus.phase === "ready" &&
    (nexus.wsStatus === "disconnected" ||
      (nexus.hasConnectedOnce && nexus.wsStatus !== "connected"));

  const openNewSession = (): void => setNewSessionOpen(true);
  const closeNewSession = (): void => setNewSessionOpen(false);

  // M5：全局快捷键 Ctrl/Cmd+1..4 切换工作空间；输入类元素内不触发（判定见 shortcutWorkspace 纯函数）。
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      const target = event.target;
      let targetInfo: string | { tagName?: string; isContentEditable?: boolean } | null = null;
      if (target instanceof HTMLElement) {
        targetInfo = { tagName: target.tagName, isContentEditable: target.isContentEditable };
      } else if (target instanceof Element) {
        targetInfo = target.tagName;
      }
      const next = shortcutWorkspace(event.key, event.ctrlKey || event.metaKey, targetInfo);
      if (next === null) return;
      event.preventDefault();
      setWorkspace(next);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  return (
    <div className="app-shell">
      <Sidebar
        sessions={sessions}
        selectedSessionId={nexus.selectedSessionId}
        onSelectSession={(id) => {
          setTeamView(null);
          nexus.selectSession(id);
        }}
        onNewSession={() => {
          setTeamView(null);
          openNewSession();
        }}
        harnesses={nexus.harnesses}
        harnessesLoading={nexus.harnessesLoading}
        onRefreshHarnesses={() => void nexus.refreshHarnesses()}
        onOpenHarnessDetails={() => setHarnessDetailsOpen(true)}
        connection={connection}
        theme={theme}
        nowMs={nowMs}
        teams={teamsState.teams}
        teamsLoading={teamsState.loading}
        selectedTeamId={teamView?.kind === "team" ? teamView.teamId : null}
        onSelectTeam={(id) => setTeamView({ kind: "team", teamId: id })}
        onNewTeam={() => setTeamView({ kind: "create" })}
      />

      <main className="main-area">
        {showReconnectBanner && <ReconnectBanner />}
        <nav className="ct5-workspace-bar" aria-label="工作空间">
          <div className="ct5-workspace-tabs" role="tablist" aria-label="工作空间切换">
            <button
              type="button"
              role="tab"
              aria-selected={workspace === "sessions"}
              className={`ct5-workspace-tab${workspace === "sessions" ? " is-active" : ""}`}
              onClick={() => setWorkspace("sessions")}
            >
              会话
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={workspace === "missions"}
              className={`ct5-workspace-tab${workspace === "missions" ? " is-active" : ""}`}
              onClick={() => setWorkspace("missions")}
            >
              使命
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={workspace === "memory"}
              className={`ct5-workspace-tab${workspace === "memory" ? " is-active" : ""}`}
              onClick={() => setWorkspace("memory")}
            >
              记忆
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={workspace === "settings"}
              className={`ct5-workspace-tab${workspace === "settings" ? " is-active" : ""}`}
              onClick={() => setWorkspace("settings")}
            >
              设置
            </button>
          </div>
          <NotificationsPanel
            open={notificationsOpen}
            onOpenChange={setNotificationsOpen}
            onOpenMission={(id) => {
              setWorkspace("missions");
              setMissionFocusId(id);
              setNotificationsOpen(false);
            }}
          />
        </nav>
        {workspace === "settings" ? (
          <SettingsWorkspace onToast={(kind, message) => nexus.pushToast({ kind, message })} />
        ) : workspace === "missions" ? (
          <MissionWorkspace
            focusMissionId={missionFocusId}
            onToast={(kind, message) => nexus.pushToast({ kind, message })}
          />
        ) : workspace === "memory" ? (
          <MemoryWorkspace />
        ) : (
          <>
            {nexus.phase === "booting" && <BootingView />}
            {nexus.phase === "offline" && <OfflineView onRetry={nexus.retryConnect} />}
            {nexus.phase === "ready" &&
              (teamView?.kind === "create" ? (
                <TeamCreatePanel
                  harnesses={nexus.harnesses}
                  sessions={sessions}
                  defaultParentSessionId={nexus.selectedSessionId ?? sessions[0]?.id ?? null}
                  onClose={() => setTeamView(null)}
                  onCreated={async (team) => {
                    teamsState.upsertLocal(team);
                    setTeamView({ kind: "team", teamId: team.id });
                    nexus.pushToast({
                      kind: "success",
                      message: fmt(zhCN.team.create.success, { name: team.name }),
                    });
                  }}
                  onError={(error) => {
                    const apiError = toApiError(error);
                    nexus.pushToast({
                      kind: "error",
                      title: zhCN.team.toasts.actionFailed,
                      message: apiError.message,
                      hint: apiError.hint,
                      code: apiError.code,
                    });
                  }}
                />
              ) : teamView?.kind === "team" ? (
                <TeamWorkspace
                  key={teamView.teamId}
                  teamId={teamView.teamId}
                  nexus={nexus}
                  onOpenSession={(sessionId) => {
                    setTeamView(null);
                    nexus.selectSession(sessionId);
                  }}
                  onTeamArchived={() => {
                    /* 留在该团队页显示只读归档态 */
                  }}
                />
              ) : selectedView !== null ? (
                <div className="ct5-session-wrap">
                  <SessionMemoryStrip
                    sessionId={selectedView.id}
                    onOpenMemory={() => setWorkspace("memory")}
                  />
                  <SessionViewComponent
                    key={selectedView.id}
                    session={selectedView}
                    sessionState={selectedSessionState}
                    harnesses={nexus.harnesses}
                    onPatch={(patch, failureTitle) =>
                      nexus.patchSession(selectedView.id, patch, failureTitle)
                    }
                    onSend={(text) => nexus.sendMessage(selectedView.id, text)}
                    onCancel={() => nexus.cancelTurn(selectedView.id)}
                  />
                </div>
              ) : (
                <WelcomeView onNewSession={openNewSession} />
              ))}
          </>
        )}
      </main>

      <Toasts toasts={nexus.toasts} onDismiss={nexus.dismissToast} />

      {newSessionOpen && (
        <NewSessionPanel
          harnesses={nexus.harnesses}
          harnessesLoading={nexus.harnessesLoading}
          preferredHarnessId={selectedView?.harness ?? null}
          onClose={closeNewSession}
          onCreate={nexus.createSession}
        />
      )}

      {harnessDetailsOpen && (
        <HarnessDetailPanel
          harnesses={nexus.harnesses}
          loading={nexus.harnessesLoading}
          error={nexus.harnessesError}
          onRefresh={() => void nexus.refreshHarnesses()}
          onClose={() => setHarnessDetailsOpen(false)}
        />
      )}

      {nexus.phase === "ready" && (
        <OnboardingWizard
          onDone={(dismissError) => {
            if (dismissError !== null) {
              nexus.pushToast({ kind: "error", title: "首次上手向导", message: dismissError });
            }
          }}
        />
      )}
    </div>
  );
}
