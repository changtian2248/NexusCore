import { DesktopSettings, Performance, Sandbox } from "../control/System.js";
import { useEffect, useState } from "react";
import type { ThemeState } from "../../lib/theme.js";
import { M5_SETTINGS_TABS, type M5ToastFn } from "./logic.js";

type WorkspaceTabId = (typeof M5_SETTINGS_TABS)[number]["id"] | "ui-pack" | "diagnostics" | "security";
import { UiPackCenter } from "../packs/UiPackCenter.js";
import { AppearanceSettings } from "./Appearance.js";
import { AboutPanel } from "./panels/AboutPanel.js";
import { BackupPanel } from "./panels/BackupPanel.js";
import { BudgetPanel } from "./panels/BudgetPanel.js";
import { ExecutorsPanel } from "./panels/ExecutorsPanel.js";
import { ProfilesPanel } from "./panels/ProfilesPanel.js";
import { SlotsPanel } from "./panels/SlotsPanel.js";
import { DiagnosticsPanel } from "./panels/DiagnosticsPanel.js";
import { SecurityPanel } from "./panels/SecurityPanel.js";
import { useAppearance } from "./Appearance.js";
import { AccountsPanel, DefaultsPanel } from "./panels/AccountsPanel.js";
import { InstancesPanel } from "./panels/InstancesPanel.js";
import { ProvidersPanel } from "./panels/ProvidersPanel.js";
import { a5Api } from "./a5Api.js";
import { dynamicSearchEntries, searchSettings, type SettingsSearchEntry } from "./a5Logic.js";
import "./a5.css";
import { settingsChrome as sc } from "./chromeStrings.js";
import { fetchWithLocale } from "../../i18n/locale.js";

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
          fetchWithLocale("/api/v1/runtime", { method: "GET" }),
          fetchWithLocale("/api/v1/health", { method: "GET" })  // D13：以前请求的是不存在的 /health，系统信息卡一直报错,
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
    <div className="m5-card-head"><h4 className="m5-card-title">{sc.systemInfo}</h4><span className="m5-tag">{connectionLabel}</span></div>
    {info.loading && <p className="m5-muted" role="status">{sc.systemReading}</p>}
    {info.error !== null && <p className="m5-error" role="alert">{sc.systemFailed(info.error)}</p>}
    {!info.loading && info.error === null && <dl className="m5-kv"><div><dt>{sc.runtime}</dt><dd>{display(info.runtime)}</dd></div><div><dt>{sc.health}</dt><dd>{display(info.health)}</dd></div></dl>}
    <p className="m5-hint">{sc.systemHint}</p>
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
    { id: "diagnostics", label: sc.diagnosticsTab },
    { id: "security", label: sc.securityTab },
    { id: "ui-pack", label: sc.uiPackTab },
  ];
  return (
    <div className="m5-workspace" data-testid="m5-settings-workspace">
      <header className="m5-ws-header">
        <div className="m5-ws-header-main"><span className="m5-eyebrow">{sc.eyebrow}</span><h2 className="m5-ws-title">{sc.title}</h2><p className="m5-ws-subtitle">{sc.subtitle}</p></div>
        <div className="a5-search">
          <input className="m5-input" value={query} placeholder={sc.searchPlaceholder} aria-label={sc.searchLabel}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape") setQuery(""); }} />
          {query.trim() !== "" && (
            <div className="a5-search-results" role="listbox" aria-label={sc.searchResults}>
              {results.length === 0 && <span className="m5-hint">{sc.searchEmpty}</span>}
              {results.map((entry) => (
                <button key={`${entry.tab}-${entry.title}`} type="button" role="option" aria-selected="false"
                  onClick={() => { setTab(entry.tab as WorkspaceTabId); setFocus(entry.anchor ? { tab: entry.tab, id: entry.anchor } : null); setQuery(""); }}>
                  {entry.title}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="m5-ws-header-actions"><span className="m5-connection"><i aria-hidden="true" />{connectionLabel}</span><button type="button" className="btn btn-secondary btn-sm" onClick={refreshCurrent}>{sc.refreshCurrent}</button></div>
      </header>
      <nav className="m5-tabs" role="tablist" aria-label={sc.tabsLabel} onKeyDown={(event) => {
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
        {tab === "diagnostics" && <><Performance /><DiagnosticsPanel refreshNonce={refreshNonce} onToast={onToast} /></>}
        {tab === "security" && <><Sandbox /><SecurityPanel /></>}
        {tab === "about" && <AboutPanel />}
        {tab === "ui-pack" && <><DesktopSettings /><AppearanceSettings appearance={appearance} theme={theme} /><section className="m5-panel" aria-label={sc.uiPackTab}><div className="m5-panel-head"><div><h3 className="m5-panel-title">{sc.uiPackTab}</h3><p className="m5-hint">{sc.uiPackHint}</p></div></div><UiPackCenter /></section><SystemInfoCard connectionLabel={connectionLabel} /></>}
      </div>
    </div>
  );
}
