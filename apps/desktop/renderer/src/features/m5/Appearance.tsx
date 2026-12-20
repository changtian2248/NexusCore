import { useEffect, useState } from "react";
import { APPEARANCE_ACCENTS, APPEARANCE_DENSITIES, SHORTCUT_HELP } from "./strings.js";
import { fetchUiPreference, saveUiPreference } from "../../lib/ui-preferences.js";

export type AccentPreference = (typeof APPEARANCE_ACCENTS)[number]["id"];
export type DensityPreference = (typeof APPEARANCE_DENSITIES)[number]["id"];
export interface AppearancePreference {
  readonly accent: AccentPreference;
  readonly density: DensityPreference;
  readonly reduceMotion: boolean;
}

const STORAGE_KEY = "nexuscore.appearance";
const DEFAULT_PREFERENCE: AppearancePreference = {
  accent: "cyan",
  density: "comfortable",
  reduceMotion: false,
};

function isAccent(value: unknown): value is AccentPreference {
  return APPEARANCE_ACCENTS.some((item) => item.id === value);
}
function isDensity(value: unknown): value is DensityPreference {
  return APPEARANCE_DENSITIES.some((item) => item.id === value);
}
function readPreference(): AppearancePreference {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null");
    if (typeof raw !== "object" || raw === null) return DEFAULT_PREFERENCE;
    const value = raw as Record<string, unknown>;
    return {
      accent: isAccent(value["accent"]) ? value["accent"] : DEFAULT_PREFERENCE.accent,
      density: isDensity(value["density"]) ? value["density"] : DEFAULT_PREFERENCE.density,
      reduceMotion: typeof value["reduceMotion"] === "boolean" ? value["reduceMotion"] : false,
    };
  } catch {
    return DEFAULT_PREFERENCE;
  }
}
function applyPreference(value: AppearancePreference): void {
  const root = document.documentElement;
  root.dataset["accent"] = value.accent;
  root.dataset["density"] = value.density;
  root.dataset["reduceMotion"] = String(value.reduceMotion);
}

export function restoreAppearance(): void {
  applyPreference(readPreference());
}

export function useAppearance(): AppearancePreference & {
  readonly setAccent: (accent: AccentPreference) => void;
  readonly setDensity: (density: DensityPreference) => void;
  readonly setReduceMotion: (enabled: boolean) => void;
} {
  const [preference, setPreference] = useState<AppearancePreference>(() => readPreference());
  useEffect(() => {
    void fetchUiPreference<Record<string, unknown>>("appearance").then((value) => {
      if (value !== undefined) {
        setPreference({
          accent: isAccent(value["accent"]) ? value["accent"] : DEFAULT_PREFERENCE.accent,
          density: isDensity(value["density"]) ? value["density"] : DEFAULT_PREFERENCE.density,
          reduceMotion: typeof value["reduceMotion"] === "boolean" ? value["reduceMotion"] : false,
        });
      }
    });
  }, []);
  useEffect(() => {
    applyPreference(preference);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(preference));
    } catch {
      // 隐私模式或存储配额限制不应影响界面使用。
    }
  }, [preference]);
  const update = (patch: Partial<AppearancePreference>): void => {
    setPreference((current) => {
      const next = { ...current, ...patch };
      saveUiPreference("appearance", next);
      return next;
    });
  };
  return {
    ...preference,
    setAccent: (accent) => update({ accent }),
    setDensity: (density) => update({ density }),
    setReduceMotion: (reduceMotion) => update({ reduceMotion }),
  };
}

export function ShortcutHelp() {
  return (
    <section className="m5-panel" aria-label="快捷键帮助">
      <h3 className="m5-panel-title">快捷键</h3>
      <p className="m5-hint">输入焦点在可编辑控件中时，工作空间快捷键不会抢占输入。</p>
      <div className="m5-table-wrap">
        <table className="m5-table">
          <thead><tr><th scope="col">快捷键</th><th scope="col">作用</th></tr></thead>
          <tbody>{SHORTCUT_HELP.map((item) => <tr key={item.keys}><td className="m5-mono">{item.keys}</td><td>{item.label}</td></tr>)}</tbody>
        </table>
      </div>
    </section>
  );
}

export function AppearanceSettings({
  appearance,
  theme,
}: {
  readonly appearance: ReturnType<typeof useAppearance>;
  readonly theme: { readonly preference: string; readonly cycle: () => void };
}) {
  return (
    <section className="m5-panel" aria-label="界面外观与快捷键">
      <div className="m5-panel-head"><div><h3 className="m5-panel-title">界面外观</h3><p className="m5-hint">更改后立即应用，并保存在本机偏好中。</p></div></div>
      <div className="m5-card-grid">
        <article className="m5-card"><div className="m5-card-head"><h4 className="m5-card-title">强调色</h4></div><div className="m5-actions" role="group" aria-label="选择强调色">
          {APPEARANCE_ACCENTS.map((item) => <button key={item.id} type="button" className={`btn ${appearance.accent === item.id ? "btn-primary" : "btn-secondary"} btn-sm`} aria-pressed={appearance.accent === item.id} onClick={() => appearance.setAccent(item.id)}>{item.label}</button>)}
        </div></article>
        <article className="m5-card"><div className="m5-card-head"><h4 className="m5-card-title">显示密度</h4></div><div className="m5-actions" role="group" aria-label="选择显示密度">
          {APPEARANCE_DENSITIES.map((item) => <button key={item.id} type="button" className={`btn ${appearance.density === item.id ? "btn-primary" : "btn-secondary"} btn-sm`} aria-pressed={appearance.density === item.id} onClick={() => appearance.setDensity(item.id)}>{item.label}</button>)}
        </div></article>
        <article className="m5-card"><div className="m5-card-head"><h4 className="m5-card-title">主题模式</h4><span className="m5-tag">当前：{theme.preference}</span></div><p className="m5-hint">在跟随系统、浅色与深色之间循环。</p><button type="button" className="btn btn-secondary btn-sm" onClick={theme.cycle}>切换主题</button></article>
        <article className="m5-card"><div className="m5-card-head"><h4 className="m5-card-title">减少动效</h4><span className="m5-tag">{appearance.reduceMotion ? "已开启" : "已关闭"}</span></div><p className="m5-hint">减少界面过渡与动画效果。</p><button type="button" className="btn btn-secondary btn-sm" aria-pressed={appearance.reduceMotion} onClick={() => appearance.setReduceMotion(!appearance.reduceMotion)}>{appearance.reduceMotion ? "关闭减少动效" : "开启减少动效"}</button></article>
      </div>
      <ShortcutHelp />
    </section>
  );
}
