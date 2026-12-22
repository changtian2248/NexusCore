import { deskRequest } from "../desk/api.js";
import { lazy } from "../../i18n/locale.js";
import { ct } from "./strings.js";
import { useEffect, useState } from "react";
import { Card, PanelState, useLoad } from "../desk/ui.js";
import { usePanel, read } from "./shared.js";
const profiles: Record<string, string> = lazy(() => ({
  auto: ct.automatic,
  low_spec: ct.lowSpec,
  balanced: ct.balanced,
  performance: ct.performance,
}));
type Resources = {
  hardware: { cpu_cores: number; total_memory_mb: number };
  profile_mode: string;
  effective_profile: string;
  limits: Record<string, number>;
};
export function Performance() {
  const { load, data, busy, error, save } = usePanel<Resources>("ops/resource-budget");
  return (
    <Card title={ct.backgroundResources}>
      <PanelState load={load}>
        {data && (
          <div className="nc-control">
            <div className="nc-line">
              <select
                aria-label={ct.resourceProfile}
                value={data.profile_mode}
                disabled={busy}
                onChange={(e) => void save("PUT", { profile: e.target.value })}
              >
                {Object.entries(profiles).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
              {ct.effective + " "}
              {profiles[data.effective_profile]}　{data.hardware.cpu_cores} {" " + ct.cores}{" "}
              {(data.hardware.total_memory_mb / 1024).toFixed(1)} GB
            </div>
            <p>
              {ct.parallelTasks + " "}
              {data.limits.max_parallel_background_tasks} {" " + ct.teamConcurrency}{" "}
              {data.limits.team_global_concurrency} {" " + ct.perExecutor + " "}
              {data.limits.team_per_harness_concurrency} {" " + ct.cpuBudget + " "}
              {data.limits.cpu_duty_budget_pct}%
            </p>
            <small>
              {ct.pollingIntervalTeam + " "}
              {data.limits.team_poll_interval_ms} {" " + ct.msMission} {data.limits.mission_poll_interval_ms}{" "}
              ms　AutoDream {data.limits.autodream_poll_interval_ms} ms
            </small>
            {error}
          </div>
        )}
      </PanelState>
    </Card>
  );
}
type Desktop = {
  tray: boolean;
  close_behavior: string;
  effective_close_behavior: string;
  autostart: boolean;
  autostart_status: string;
  autostart_detail: { start_minimized: boolean; note: string };
};
export function DesktopSettings() {
  const presence = useLoad(() => read<{ tray_backend_ready?: boolean }>("runtime/presence"));
  return (
    <>
      <GlobalPauseCard />
      <PanelState load={presence}>
        {presence.data?.tray_backend_ready ? (
          <DesktopControls />
        ) : (
          <Card title={ct.systemTrayAndStartup}>
            <p className="m5-hint">{ct.trayUnavailable}</p>
          </Card>
        )}
      </PanelState>
    </>
  );
}
export type GlobalPauseView = {
  paused: boolean;
  paused_at: string | null;
  reason: string | null;
  in_flight_turns: number;
  emergency_stop_engaged: boolean;
  note: string;
};
function GlobalPauseCard() {
  const load = useLoad(() => read<GlobalPauseView>("runtime/pause"), []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const onChanged = () => void load.reload();
    window.addEventListener("nc-global-pause-changed", onChanged);
    return () => window.removeEventListener("nc-global-pause-changed", onChanged);
  }, [load.reload]);
  async function toggle(currentlyPaused: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await deskRequest(currentlyPaused ? "/api/v1/runtime/resume" : "/api/v1/runtime/pause", {
        method: "POST",
        body: currentlyPaused ? {} : { reason: "desktop_settings" },
      });
      await load.reload();
      window.dispatchEvent(new Event("nc-tray-refresh"));
      window.dispatchEvent(new Event("nc-global-pause-changed"));
    } catch (e) {
      setError(e instanceof Error ? e.message : ct.actionFailed);
    } finally {
      setBusy(false);
    }
  }
  const data = load.data;
  return (
    <Card title={ct.globalPauseTitle}>
      <PanelState load={load}>
        {data && (
          <div className="nc-control">
            <div className="nc-line">
              <b>{data.paused ? ct.globalPausePaused : ct.globalPauseRunning}</b>
              <button
                type="button"
                data-testid="global-pause-toggle"
                disabled={busy}
                onClick={() => void toggle(data.paused)}
              >
                {data.paused ? ct.globalResumeAction : ct.globalPauseAction}
              </button>
              {data.in_flight_turns > 0 && (
                <small>
                  {ct.globalPauseInFlight}
                  {data.in_flight_turns}
                </small>
              )}
            </div>
            <small>{ct.globalPauseScopeHint}</small>
            {data.emergency_stop_engaged && (
              <p role="alert" className="desk-error">
                {ct.globalPauseEstopWarning}
              </p>
            )}
            {error && (
              <p role="alert" className="desk-error">
                {error}
              </p>
            )}
          </div>
        )}
      </PanelState>
    </Card>
  );
}
function DesktopControls() {
  const { load, data, busy, error, save } = usePanel<Desktop>("runtime/desktop");
  const auto = useAutostart();
  return (
    <Card title={ct.systemTrayAndStartup}>
      <PanelState load={load}>
        {data && (
          <div className="nc-control">
            <div className="nc-line">
              <label>
                {ct.closeMainWindow + " "}
                <select
                  value={data.close_behavior}
                  disabled={busy}
                  onChange={(e) =>
                    void save("PATCH", { close_behavior: e.target.value }, "", () =>
                      window.dispatchEvent(new Event("nc-tray-refresh")),
                    )
                  }
                >
                  <option value="hide_to_tray">{ct.hideToTray}</option>
                  <option value="quit">{ct.quit}</option>
                </select>
              </label>
              <small>
                {data.tray ? ct.trayConnected : ct.trayUnavailable} {" " + ct.closingWill + " "}
                {data.effective_close_behavior === "quit" ? ct.quit : ct.hide}
              </small>
            </div>
            <div className="nc-line">
              <label>
                <input
                  type="checkbox"
                  checked={data.autostart}
                  disabled={auto.busy}
                  onChange={(e) =>
                    void auto.update(e.target.checked, data.autostart_detail.start_minimized, load.reload)
                  }
                />{" "}
                {ct.launchAtLoginOffByDefault}
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={data.autostart_detail.start_minimized}
                  disabled={auto.busy}
                  onChange={(e) => void auto.update(data.autostart, e.target.checked, load.reload)}
                />{" "}
                {ct.startMinimizedAtLogin}
              </label>
            </div>
            <small>
              {data.autostart_status === "enabled"
                ? ct.registered
                : data.autostart_status === "disabled"
                  ? ct.notRegistered
                  : ct.notYetApplied}{" "}
              · {data.autostart_detail.note}
            </small>
            {error}
            {auto.error && <p role="alert">{auto.error}</p>}
          </div>
        )}
      </PanelState>
    </Card>
  );
}
function useAutostart() {
  const [busy, set] = useState(false),
    [error, fail] = useState("");
  return {
    busy,
    error,
    async update(enabled: boolean, start_minimized: boolean, reload: () => Promise<void>) {
      set(true);
      fail("");
      try {
        const result = await deskRequest<{ applied: boolean; error?: string }>("/api/v1/runtime/autostart", {
          method: "PUT",
          body: { enabled, start_minimized },
        });
        if (result.applied === false) fail(result.error ?? ct.notYetApplied);
        await reload();
      } catch (e) {
        fail(String(e));
      } finally {
        set(false);
      }
    },
  };
}
const caps: Record<string, string> = lazy(() => ({
  file_view_isolation: ct.fileView,
  clean_profile_isolation: ct.cleanProfile,
  network_isolation: ct.network,
  pid_isolation: ct.process,
}));
export function Sandbox() {
  const { load, data, busy, error, save } = usePanel<{
    backend: string;
    reason: string;
    supported: boolean;
    capabilities: Record<string, boolean>;
  }>("security/sandbox");
  const [result, show] = useState("");
  return (
    <Card title={ct.processSandbox}>
      <PanelState load={load}>
        {data && (
          <div className="nc-control">
            <div className="nc-line">
              <b>
                {data.backend} · {data.supported ? ct.available : ct.unavailable}
              </b>
              {Object.entries(data.capabilities).map(([k, v]) => (
                <span key={k}>
                  {caps[k] ?? k} {v ? "✓" : "×"}
                </span>
              ))}
            </div>
            <small>{data.reason}</small>
            <button
              disabled={busy}
              onClick={() => {
                show("");
                void save("POST", {}, "/verify", (r) =>
                  show((r as { verified: boolean }).verified ? ct.verified : ct.notVerifiedLabel),
                );
              }}
            >
              {ct.runSandboxCanary}
            </button>
            <p role="status">{result}</p>
            {error}
          </div>
        )}
      </PanelState>
    </Card>
  );
}
