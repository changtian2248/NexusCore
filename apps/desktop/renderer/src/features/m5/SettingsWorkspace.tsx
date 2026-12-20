import { useState } from "react";
import { M5_SETTINGS_TABS, type M5ToastFn, type SettingsTabId } from "./logic.js";
import { AboutPanel } from "./panels/AboutPanel.js";
import { BackupPanel } from "./panels/BackupPanel.js";
import { BudgetPanel } from "./panels/BudgetPanel.js";
import { ExecutorsPanel } from "./panels/ExecutorsPanel.js";
import { ProfilesPanel } from "./panels/ProfilesPanel.js";
import { SlotsPanel } from "./panels/SlotsPanel.js";

export interface SettingsWorkspaceProps {
  readonly onToast?: M5ToastFn | undefined;
}

/**
 * 设置工作空间（标签页）：
 * 执行器 / 槽位 / 模型画像 / 额度与预算 / 备份与恢复 / 关于与帮助。
 * 只挂载当前标签页的面板，每页独立加载、独立错误展示，一页错误不阻塞其它页；顶部「刷新当前页」递增 refreshNonce。
 */
export function SettingsWorkspace({ onToast }: SettingsWorkspaceProps) {
  const [tab, setTab] = useState<SettingsTabId>("executors");
  const [refreshNonce, setRefreshNonce] = useState(0);

  const refreshCurrent = (): void => {
    setRefreshNonce((value) => value + 1);
  };

  return (
    <div className="m5-workspace" data-testid="m5-settings-workspace">
      <header className="m5-ws-header">
        <div className="m5-ws-header-main">
          <h2 className="m5-ws-title">设置</h2>
          <p className="m5-ws-subtitle">
            执行器、槽位、模型画像、额度与预算、备份与恢复与关于信息；所有编辑只写入 NexusCore 数据目录内，不读取凭据、不访问供应商额度接口。
          </p>
        </div>
        <div className="m5-ws-header-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={refreshCurrent}>
            刷新当前页
          </button>
        </div>
      </header>

      <nav className="m5-tabs" role="tablist" aria-label="设置分类">
        {M5_SETTINGS_TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={`m5-tab-${item.id}`}
            aria-selected={tab === item.id}
            aria-controls={`m5-tabpanel-${item.id}`}
            className={`m5-tab${tab === item.id ? " is-active" : ""}`}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>

      <div
        className="m5-tab-panel"
        role="tabpanel"
        id={`m5-tabpanel-${tab}`}
        aria-labelledby={`m5-tab-${tab}`}
      >
        {tab === "executors" && <ExecutorsPanel refreshNonce={refreshNonce} onToast={onToast} />}
        {tab === "slots" && <SlotsPanel refreshNonce={refreshNonce} onToast={onToast} />}
        {tab === "profiles" && <ProfilesPanel refreshNonce={refreshNonce} onToast={onToast} />}
        {tab === "budget" && <BudgetPanel refreshNonce={refreshNonce} onToast={onToast} />}
        {tab === "backup" && <BackupPanel refreshNonce={refreshNonce} onToast={onToast} />}
        {tab === "about" && <AboutPanel />}
      </div>
    </div>
  );
}
