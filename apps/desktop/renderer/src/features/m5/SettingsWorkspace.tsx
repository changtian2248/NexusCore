import { useEffect, useState } from "react";
import type { ThemeState } from "../../lib/theme.js";
import { M5_SETTINGS_TABS, type M5ToastFn } from "./logic.js";

type WorkspaceTabId = (typeof M5_SETTINGS_TABS)[number]["id"] | "ui-pack" | "diagnostics";
import { UiPackCenter } from "../packs/UiPackCenter.js";
import { AppearanceSettings } from "./Appearance.js";
import { AboutPanel } from "./panels/AboutPanel.js";
import { BackupPanel } from "./panels/BackupPanel.js";
import { BudgetPanel } from "./panels/BudgetPanel.js";
import { ExecutorsPanel } from "./panels/ExecutorsPanel.js";
import { ProfilesPanel } from "./panels/ProfilesPanel.js";
import { SlotsPanel } from "./panels/SlotsPanel.js";
import { DiagnosticsPanel } from "./panels/DiagnosticsPanel.js";
import { useAppearance } from "./Appearance.js";
import { AccountsPanel, DefaultsPanel } from "./panels/AccountsPanel.js";
import { InstancesPanel } from "./panels/InstancesPanel.js";
import { ProvidersPanel } from "./panels/ProvidersPanel.js";
import { a5Api } from "./a5Api.js";
import { dynamicSearchEntries, searchSettings, type SettingsSearchEntry } from "./a5Logic.js";
import "./a5.css";

export interface SettingsWorkspaceProps {
  readonly theme: ThemeState;
  readonly connectionLabel: string;
  readonly onToast?: M5ToastFn | undefined;
}

interface SystemInfoState {
  readonly loading: boolean;
  readonly runtime: unknown;
  readonly health: unknown;
  readonly error: string | null;
}

function SystemInfoCard({ connectionLabel }: { readonly connectionLabel: string }) {
  const [info, setInfo] = useState<SystemInfoState>({ loading: true, runtime: null, health: null, error: null });
  useEffect(() => {
    let alive = true;
    const load = async (): Promise<void> => {
      setInfo({ loading: true, runtime: null, health: null, error: null });
      try {
        const [runtimeResponse, healthResponse] = await Promise.all([
          fetch("/api/v1/runtime", { method: "GET" }),
          fetch("/health", { method: "GET" }),
        ]);
        if (!runtimeResponse.ok || !healthResponse.ok) throw new Error(`HTTP ${runtimeResponse.status}/${healthResponse.status}`);
        const [runtime, health] = await Promise.all([runtimeResponse.json(), healthResponse.json()]);
        if (alive) setInfo({ loading: false, runtime, health, error: null });
      } catch (cause) {
        if (alive) setInfo({ loading: false, runtime: null, health: null, error: cause instanceof Error ? cause.message : String(cause) });
      }
    };
    void load();
    return () => { alive = false; };
  }, []);
  const display = (value: unknown): string => {
    if (value === null) return "—";
    if (typeof value === "string") return value;
    try { return JSON.stringify(value) ?? "—"; } catch { return String(value); }
  };
  return <article className="m5-card">
    <div className="m5-card-head"><h4 className="m5-card-title">系统信息</h4><span className="m5-tag">{connectionLabel}</span></div>
    {info.loading && <p className="m5-muted" role="status">正在读取本机运行状态…</p>}
    {info.error !== null && <p className="m5-error" role="alert">读取运行状态失败：{info.error}</p>}
    {!info.loading && info.error === null && <dl className="m5-kv"><div><dt>运行时</dt><dd>{display(info.runtime)}</dd></div><div><dt>健康检查</dt><dd>{display(info.health)}</dd></div></dl>}
    <p className="m5-hint">只读取同源本机服务状态；请求不携带 Authorization。</p>
  </article>;
}

export function SettingsWorkspace({ theme, connectionLabel, onToast }: SettingsWorkspaceProps) {
  const [tab, setTab] = useState<WorkspaceTabId>("instances");
  const [focus, setFocus] = useState<{ tab: string; id: string } | null>(null);
  const [query, setQuery] = useState("");
  const [dynamic, setDynamic] = useState<readonly SettingsSearchEntry[]>([]);
  useEffect(() => {
    // 搜索索引带上实例和供应商名字；拉不到就只有静态索引，不挡设置页本身。
    let alive = true;
    Promise.all([a5Api.listInstances(), a5Api.listProviders()])
      .then(([instances, providers]) => { if (alive) setDynamic(dynamicSearchEntries(instances, providers)); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);
  const results = searchSettings(query, dynamic).slice(0, 12);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const appearance = useAppearance();
  const refreshCurrent = (): void => setRefreshNonce((value) => value + 1);
  const tabs: readonly { readonly id: WorkspaceTabId; readonly label: string }[] = [
    ...M5_SETTINGS_TABS,
    { id: "diagnostics", label: "环境诊断" },
    { id: "ui-pack", label: "界面与 UI 包" },
  ];
  return (
    <div className="m5-workspace" data-testid="m5-settings-workspace">
      <header className="m5-ws-header">
        <div className="m5-ws-header-main"><span className="m5-eyebrow">NEXUSCORE · PREFERENCES</span><h2 className="m5-ws-title">设置</h2><p className="m5-ws-subtitle">管理本机执行器、模型资源、预算、安全备份与界面偏好。</p></div>
        <div className="a5-search">
          <input className="m5-input" value={query} placeholder="搜设置：模型、Key、登录、skills…" aria-label="搜设置"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape") setQuery(""); }} />
          {query.trim() !== "" && (
            <div className="a5-search-results" role="listbox" aria-label="设置搜索结果">
              {results.length === 0 && <span className="m5-hint">没搜到。试试「模型」「登录」「备份」。</span>}
              {results.map((entry) => (
                <button key={`${entry.tab}-${entry.title}`} type="button" role="option" aria-selected="false"
                  onClick={() => { setTab(entry.tab as WorkspaceTabId); setFocus(entry.anchor ? { tab: entry.tab, id: entry.anchor } : null); setQuery(""); }}>
                  {entry.title}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="m5-ws-header-actions"><span className="m5-connection"><i aria-hidden="true" />{connectionLabel}</span><button type="button" className="btn btn-secondary btn-sm" onClick={refreshCurrent}>刷新当前页</button></div>
      </header>
      <nav className="m5-tabs" role="tablist" aria-label="设置分类" onKeyDown={(event) => {
        const index = tabs.findIndex((item) => item.id === tab);
        const next = event.key === "ArrowRight" ? (index + 1) % tabs.length
          : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
          : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
        const target = tabs[next];
        if (!target) return;
        event.preventDefault();
        setTab(target.id);
        event.currentTarget.querySelector<HTMLButtonElement>(`#m5-tab-${target.id}`)?.focus();
      }}>
        {tabs.map((item, index) => <button key={item.id} type="button" role="tab" id={`m5-tab-${item.id}`} aria-selected={tab === item.id} aria-controls={`m5-tabpanel-${item.id}`} tabIndex={tab === item.id ? 0 : -1} className={`m5-tab${tab === item.id ? " is-active" : ""}`} onClick={() => setTab(item.id)}>{item.label}<span aria-hidden="true" className="m5-tab-index">{String(index + 1).padStart(2, "0")}</span></button>)}
      </nav>
      <div className="m5-tab-panel" role="tabpanel" id={`m5-tabpanel-${tab}`} aria-labelledby={`m5-tab-${tab}`} tabIndex={0}>
        {tab === "instances" && <InstancesPanel refreshNonce={refreshNonce} onToast={onToast} focusId={focus?.tab === "instances" ? focus.id : null} onGoProviders={() => setTab("providers")} />}
        {tab === "providers" && <ProvidersPanel refreshNonce={refreshNonce} onToast={onToast} focusId={focus?.tab === "providers" ? focus.id : null} />}
        {tab === "accounts" && <AccountsPanel refreshNonce={refreshNonce} onToast={onToast} />}
        {tab === "defaults" && <DefaultsPanel refreshNonce={refreshNonce} />}
        {tab === "executors" && <ExecutorsPanel refreshNonce={refreshNonce} onToast={onToast} />}
        {tab === "slots" && <SlotsPanel refreshNonce={refreshNonce} onToast={onToast} />}
        {tab === "profiles" && <ProfilesPanel refreshNonce={refreshNonce} onToast={onToast} />}
        {tab === "budget" && <BudgetPanel refreshNonce={refreshNonce} onToast={onToast} />}
        {tab === "backup" && <BackupPanel refreshNonce={refreshNonce} onToast={onToast} />}
        {tab === "diagnostics" && <DiagnosticsPanel refreshNonce={refreshNonce} onToast={onToast} />}
        {tab === "about" && <AboutPanel />}
        {tab === "ui-pack" && <><section className="m5-panel" aria-label="界面与 UI 包"><div className="m5-panel-head"><div><h3 className="m5-panel-title">界面与 UI 包</h3><p className="m5-hint">探索并管理可用的界面扩展包。</p></div></div><UiPackCenter /></section><AppearanceSettings appearance={appearance} theme={theme} /><SystemInfoCard connectionLabel={connectionLabel} /></>}
      </div>
    </div>
  );
}
