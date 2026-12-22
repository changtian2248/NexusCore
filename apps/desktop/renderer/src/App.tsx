import { Mobile, useNarrow } from "./features/control/Mobile.js";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useThemedRoute } from "./themes/transition/route.js";
import type { SessionView } from "@nexuscore/contracts";
import { HarnessDetailPanel } from "./components/HarnessDetailPanel.js";
import { NewSessionPanel } from "./components/NewSessionPanel.js";
import { Sidebar, type ConnectionIndicator } from "./components/Sidebar.js";
import { SessionView as SessionViewComponent } from "./components/SessionView.js";
import { Toasts } from "./components/Toasts.js";
import { TeamCreatePanel } from "./components/team/TeamCreatePanel.js";
import { TeamWorkspace } from "./components/team/TeamWorkspace.js";
import { CommandPalette } from "./components/shell/CommandPalette.js";
import { ShellDialog } from "./components/shell/ShellDialog.js";
import { WelcomeView } from "./components/shell/WelcomeView.js";
import { WorkspaceBar, pages, useShellShortcuts, type Overlay, type Workspace } from "./components/shell/WorkspaceBar.js";
import { LogoMark, RefreshIcon, ServerIcon } from "./components/Icons.js";
import { copy, fmt, useLocale } from "./i18n/index.js";
import { inline } from "./i18n/inline.js";
import { toApiError } from "./lib/api.js";
import { selectOrderedSessions } from "./lib/eventStore.js";
import { useTheme, type ThemeState } from "./lib/theme.js";
import { useNexus } from "./lib/useNexus.js";
import { useTeams } from "./lib/useTeams.js";
import { useNow } from "./lib/useNow.js";
import { MemoryWorkspace } from "./features/ct5/MemoryWorkspace.js";
import { MissionWorkspace } from "./features/ct5/MissionWorkspace.js";
import { NotificationsPanel } from "./features/ct5/NotificationsPanel.js";
import { SessionMemoryStrip } from "./features/ct5/SessionMemoryStrip.js";
import { OnboardingWizard } from "./features/m5/OnboardingWizard.js";
import { SettingsWorkspace } from "./features/m5/SettingsWorkspace.js";
import { EvolutionWorkspace } from "./features/evolution/EvolutionWorkspace.js";
import { UiPackCenter, openManager } from "./features/packs/UiPackCenter.js";
import { DeskWorkspace, DESK_TABS } from "./features/desk/DeskWorkspace.js";
import type { DeskTab } from "./features/desk/context.js";

/**
 * 深链：#desk/budget、#sessions、#settings。没有深链时冷启动还是工作台总览
 * （D12），深链是用户或脚本明确点名去哪，不算布局记忆抢第一屏。
 */
function initialRoute(): { workspace: Workspace; deskTab: DeskTab } {
  if (typeof window === "undefined") return { workspace: "desk", deskTab: "overview" };
  const [head, tail] = window.location.hash.replace(/^#\/?/, "").split("/");
  const workspace = pages.some((p) => p.id === head) ? head as Workspace : "desk";
  return { workspace, deskTab: DESK_TABS.includes(tail as DeskTab) ? tail as DeskTab : "overview" };
}
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { SplitPicker, SplitSession } from "./components/SplitSession.js";
import { fetchUiPreference, saveUiPreference } from "./lib/ui-preferences.js";
import "./features/ct5/ct5.css";
import "./features/m5/m5.css";

function BootingView() {
  return (
    <div className="center-state" role="status">
      <div className="center-card">
        <span className="center-card-icon" aria-hidden="true">
          <LogoMark size={34} />
        </span>
        <p className="center-title">{copy.connection.bootingTitle}</p>
        <p className="center-hint">{copy.connection.bootingHint}</p>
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
        <p className="center-title">{copy.connection.offlineTitle}</p>
        <p className="center-hint">{copy.connection.offlineHint}</p>
        <div className="center-retry-row">
          <span className="spinner spinner-sm" aria-hidden="true" />
          <span className="center-retrying">{copy.connection.retrying}</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>
            <RefreshIcon size={13} />
            {copy.connection.retryNow}
          </button>
        </div>
      </div>
    </div>
  );
}

function ShortcutHelp() {
  const t = copy.shell;
  return (
    <dl className="m5-kv">
      {pages.map(({ id }, index) => (
        <div key={id}>
          <dt>{t.pages[id]}</dt>
          <dd><kbd>{fmt(t.wsShortcut, { n: index + 1 })}</kbd></dd>
        </div>
      ))}
      <div><dt>{t.palette}</dt><dd><kbd>{t.shortcutHint}</kbd></dd></div>
      <div><dt>{t.help}</dt><dd><kbd>?</kbd></dd></div>
      <div><dt>{t.close}</dt><dd><kbd>{t.escape}</kbd></dd></div>
    </dl>
  );
}

function ReconnectBanner() {
  return (
    <div className="reconnect-banner" role="status">
      <span className="spinner spinner-xs" aria-hidden="true" />
      <span>{copy.connection.reconnectingBanner}</span>
    </div>
  );
}

export function App() {
  const theme = useTheme();
  return <Workbench theme={theme} />;
}

export function Workbench({ theme, onReadyChange }: { theme: ThemeState; onReadyChange?: (ready: boolean) => void }) {
  const narrow = useNarrow();
  const nexus = useNexus();
  useEffect(() => { onReadyChange?.(nexus.phase === "ready"); }, [nexus.phase, onReadyChange]);
  // 订阅语言：切换时整树重渲染，文案活代理随即落到新字典，不刷新页面。
  const { locale } = useLocale();
  const nowMs = useNow(30_000);
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [harnessDetailsOpen, setHarnessDetailsOpen] = useState(false);
  // D12：冷启动第一屏是工作台总览，不是上次停的会话。
  const [route] = useState(initialRoute);
  const [workspace, setWorkspace, workspaceRef] = useThemedRoute<Workspace>(route.workspace);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [missionFocusId, setMissionFocusId] = useState<string | null>(null);
  const [missionCreateRequest, setMissionCreateRequest] = useState(0);
  /** 团队视图：某个团队 / 创建面板 / null（沿用会话视图）。 */
  const [teamView, setTeamView] = useState<{ kind: "team"; teamId: string } | { kind: "create" } | null>(
    null,
  );
  const teamsState = useTeams(nexus);
  const [splitId, setSplitId] = useState<string | null>(null);
  const setSplit = (id: string | null) => {
    setSplitId(id);
    saveUiPreference("split_session_id", id);
    if (id) nexus.ensureHistory(id);
  };
  useEffect(() => {
    void fetchUiPreference<string | null>("split_session_id").then((v) => {
      if (typeof v === "string") setSplitId(v);
    });
  }, []);
  // D15：侧栏折叠进服务端偏好（进备份），换机恢复后还在。
  useEffect(() => {
    void fetchUiPreference<boolean>("sidebar_collapsed").then((v) => {
      if (typeof v === "boolean") setSidebarCollapsed(v);
    });
  }, []);
  const toggleSidebar = () => setSidebarCollapsed((c) => { saveUiPreference("sidebar_collapsed", !c); return !c; });

  const sessions: SessionView[] = useMemo(
    () => selectOrderedSessions(nexus.store),
    [nexus.store],
  );

  const selectedSessionState =
    nexus.selectedSessionId !== null ? nexus.store.sessions[nexus.selectedSessionId] : undefined;
  const selectedView = selectedSessionState?.view ?? null;
  const splitView = splitId !== null && splitId !== nexus.selectedSessionId
    ? nexus.store.sessions[splitId]?.view ?? null : null;
  useEffect(() => {
    if (splitView !== null && nexus.phase === "ready") nexus.ensureHistory(splitView.id);
  }, [splitView?.id, nexus.phase]);

  const connection: ConnectionIndicator = useMemo(() => {
    if (nexus.phase === "ready" && nexus.wsStatus === "connected") {
      return { label: copy.sidebar.serviceConnected, tone: "ok" };
    }
    if (
      nexus.phase === "booting" ||
      (nexus.phase === "ready" && nexus.wsStatus === "connecting" && !nexus.hasConnectedOnce)
    ) {
      return { label: copy.sidebar.serviceConnecting, tone: "warn" };
    }
    return { label: copy.sidebar.serviceDisconnected, tone: "bad" };
    // locale 在依赖里：文案是活代理，useMemo 不重算就一直是旧语言。
  }, [nexus.phase, nexus.wsStatus, nexus.hasConnectedOnce, locale]);

  const showReconnectBanner =
    nexus.phase === "ready" &&
    (nexus.wsStatus === "disconnected" ||
      (nexus.hasConnectedOnce && nexus.wsStatus !== "connected"));

  const navigate = useCallback((next: Workspace) => {
    setNotificationsOpen(false);
    // 离开使命页后不在下次挂载时重放创建请求。
    if (next !== "missions") setMissionCreateRequest(0);
    setWorkspace(next);
  }, [setWorkspace]);
  const openOverlay = useCallback((next: Overlay) => {
    setNotificationsOpen(false);
    setOverlay(next);
  }, []);
  useShellShortcuts({ onNavigate: navigate, onOverlay: openOverlay });

  const closeOverlay = () => setOverlay(null);
  const openCommands = () => openOverlay("commands");
  const openSession = (id: string) => {
    navigate("sessions");
    setTeamView(null);
    nexus.selectSession(id);
  };
  const openNewSession = () => {
    navigate("sessions");
    setTeamView(null);
    setNewSessionOpen(true);
  };
  const closeNewSession = () => setNewSessionOpen(false);
  const openTeam = (teamId: string) => {
    navigate("sessions");
    setTeamView({ kind: "team", teamId });
  };
  const openNewTeam = () => {
    navigate("sessions");
    setTeamView({ kind: "create" });
  };
  const openMission = (id: string) => {
    navigate("missions");
    setMissionFocusId(id);
  };
  const openNewMission = () => {
    navigate("missions");
    setMissionFocusId(null);
    setMissionCreateRequest((request) => request + 1);
  };
  // 使命页自行维护选中项；消费后允许再次跳转到同一个 ID。
  useEffect(() => {
    if (missionFocusId !== null && workspace === "missions") setMissionFocusId(null);
  }, [missionFocusId, workspace]);

  if (narrow) return <Mobile sessions={sessions} ready={connection.tone === "ok"} />;
  return (
    <div className="app-shell" data-phase={nexus.phase}>
      <Sidebar
        sessions={sessions}
        selectedSessionId={teamView === null ? nexus.selectedSessionId : null}
        onSelectSession={openSession}
        onNewSession={openNewSession}
        collapsed={sidebarCollapsed}
        onToggleCollapsed={toggleSidebar}
        onOpenCommands={openCommands}
        harnesses={nexus.harnesses}
        harnessesLoading={nexus.harnessesLoading}
        harnessesError={nexus.harnessesError}
        onRefreshHarnesses={() => void nexus.refreshHarnesses()}
        onOpenHarnessDetails={() => setHarnessDetailsOpen(true)}
        connection={connection}
        theme={theme}
        nowMs={nowMs}
        teams={teamsState.teams}
        teamsLoading={teamsState.loading}
        selectedTeamId={teamView?.kind === "team" ? teamView.teamId : null}
        onSelectTeam={openTeam}
        onNewTeam={openNewTeam}
      />

      <main className="main-area">
        {showReconnectBanner && <ReconnectBanner />}
        <WorkspaceBar workspace={workspace} onNavigate={navigate} onOverlay={openOverlay}>
          <button
            type="button"
            className="nc-tool"
            aria-label={copy.shell.help}
            aria-haspopup="dialog"
            title={`${copy.shell.help} · ?`}
            onClick={() => openOverlay("help")}
          >
            ?
          </button>
          <NotificationsPanel
            open={notificationsOpen}
            onOpenChange={setNotificationsOpen}
            onOpenMission={openMission}
          />
        </WorkspaceBar>
        <div
          className="main-area"
          ref={workspaceRef}
          id={`workspace-${workspace}`}
          role="tabpanel"
          aria-label={copy.shell.pages[workspace]}
          tabIndex={0}
        >
         <ErrorBoundary key={workspace} label={copy.shell.pages[workspace]}>
          {workspace === "desk" ? (
            nexus.phase === "booting" ? <BootingView />
            : nexus.phase === "offline" ? <OfflineView onRetry={nexus.retryConnect} />
            : (
              <DeskWorkspace initialTab={route.deskTab} ctx={{
                sessions, teams: teamsState.teams, harnesses: nexus.harnesses,
                harnessesError: nexus.harnessesError,
                openSession, openTeam, openMission, newSession: openNewSession,
                openSettings: () => navigate("settings"),
                toast: (kind, message) => nexus.pushToast({ kind, message }),
              }} />
            )
          ) : workspace === "settings" ? (
            <SettingsWorkspace
              theme={theme}
              connectionLabel={connection.label}
              onToast={(kind, message) => nexus.pushToast({ kind, message })}
            />
          ) : workspace === "evolution" ? (
            <EvolutionWorkspace />
          ) : workspace === "missions" ? (
            <MissionWorkspace
              focusMissionId={missionFocusId}
              createRequest={missionCreateRequest}
              onToast={(kind, message) => nexus.pushToast({ kind, message })}
            />
          ) : workspace === "memory" ? (
            <MemoryWorkspace />
          ) : nexus.phase === "booting" ? (
            <BootingView />
          ) : nexus.phase === "offline" ? (
            <OfflineView onRetry={nexus.retryConnect} />
          ) : teamView?.kind === "create" ? (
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
                  message: fmt(copy.team.create.success, { name: team.name }),
                });
              }}
              onError={(error) => {
                const apiError = toApiError(error);
                nexus.pushToast({
                  kind: "error",
                  title: copy.team.toasts.actionFailed,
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
              onOpenSession={openSession}
              onTeamArchived={() => {
                /* 留在该团队页显示只读归档态 */
              }}
            />
          ) : selectedView !== null ? (
            <div className={splitView ? "session-split" : "ct5-session-wrap"}>
             <div className="ct5-session-wrap">
              <div className="desk-toolbar" style={{ padding: "6px 14px 0" }}>
                <span className="desk-push" />
                {!splitView && <SplitPicker sessions={sessions} currentId={selectedView.id} onPick={setSplit} />}
              </div>
              <SessionMemoryStrip
                sessionId={selectedView.id}
                onOpenMemory={() => navigate("memory")}
                onDeleted={(id) => nexus.forgetSessionLocally(id)}
              />
              <SessionViewComponent
                key={selectedView.id}
                session={selectedView}
                sessionState={selectedSessionState}
                harnesses={nexus.harnesses}
                onPatch={(patch, failureTitle) =>
                  nexus.patchSession(selectedView.id, patch, failureTitle)
                }
                onSend={(text, attachmentIds) => nexus.sendMessage(selectedView.id, text, attachmentIds)}
                onCancel={() => nexus.cancelTurn(selectedView.id)}
                history={nexus.historyState[selectedView.id]}
              />
             </div>
             {splitView && (
               <SplitSession session={splitView} sessionState={nexus.store.sessions[splitView.id]}
                 history={nexus.historyState[splitView.id]}
                 onClose={() => setSplit(null)}
                 onSwitch={() => { const id = splitView.id; setSplit(null); openSession(id); }} />
             )}
            </div>
          ) : (
            <WelcomeView
              onNewSession={openNewSession}
              onNewTeam={openNewTeam}
              onNewMission={openNewMission}
              onNavigate={navigate}
              onCommands={openCommands}
            />
          )}
         </ErrorBoundary>
        </div>
      </main>

      {overlay !== null && (
        <ShellDialog key={overlay} kind={overlay} onClose={closeOverlay}>
          {overlay === "commands" ? (
            <CommandPalette
              sessions={sessions}
              teams={teamsState.teams}
              onNavigate={navigate}
              onSession={openSession}
              onTeam={openTeam}
              onMission={openMission}
              onNewSession={openNewSession}
              onNewTeam={openNewTeam}
              onNewMission={openNewMission}
              onTheme={theme.fixed ? undefined : theme.cycle}
              onPacks={() => openOverlay("packs")}
              onManager={() => {
                try {
                  openManager();
                } catch (error) {
                  nexus.pushToast({
                    kind: "error",
                    title: copy.shell.managerError,
                    message: toApiError(error).message,
                  });
                }
              }}
              onClose={closeOverlay}
            />
          ) : overlay === "packs" ? (
            <UiPackCenter />
          ) : (
            <ShortcutHelp />
          )}
        </ShellDialog>
      )}

      <Toasts toasts={nexus.toasts} onDismiss={nexus.dismissToast} />

      {newSessionOpen && (
        <NewSessionPanel
          harnesses={nexus.harnesses}
          harnessesLoading={nexus.harnessesLoading}
          preferredHarnessId={selectedView?.harness ?? null}
          onClose={closeNewSession}
          onCreate={nexus.createSession}
          onAdopt={nexus.adoptSession}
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
          onSession={(session) => { nexus.adoptSession(session); openSession(session.id); }}
          onDone={(dismissError) => {
            if (dismissError !== null) {
              nexus.pushToast({ kind: "error", title: inline.misc.setupWizard, message: dismissError });
            }
          }}
        />
      )}
    </div>
  );
}
