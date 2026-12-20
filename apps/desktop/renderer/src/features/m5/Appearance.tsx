import { useEffect, useState } from "react";
import { APPEARANCE_ACCENTS, APPEARANCE_DENSITIES, SHORTCUT_HELP } from "./strings.js";
import { useLocale, type LocalePreference } from "../../i18n/locale.js";
import { settingsChrome as sc } from "./chromeStrings.js";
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
    <section className="m5-panel" aria-label={sc.shortcutsAria}>
      <h3 className="m5-panel-title">{sc.shortcuts}</h3>
      <p className="m5-hint">{sc.shortcutsHint}</p>
      <div className="m5-table-wrap">
        <table className="m5-table">
          <thead><tr><th scope="col">{sc.shortcutKeys}</th><th scope="col">{sc.shortcutAction}</th></tr></thead>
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
  const { preference, locale, setPreference } = useLocale();
  const languageOptions: readonly { readonly id: LocalePreference; readonly label: string }[] = [
    { id: "system", label: sc.languageSystem },
    { id: "zh-CN", label: sc.languageZh },
    { id: "en", label: sc.languageEn },
  ];
  return (
    <section className="m5-panel" aria-label={sc.appearanceAria}>
      <div className="m5-panel-head"><div><h3 className="m5-panel-title">{sc.appearance}</h3><p className="m5-hint">{sc.appearanceHint}</p></div></div>
      <div className="m5-card-grid">
        <article className="m5-card"><div className="m5-card-head"><h4 className="m5-card-title">{sc.language}</h4><span className="m5-tag">{sc.languageCurrent(locale === "zh-CN" ? sc.languageZh : sc.languageEn)}</span></div><p className="m5-hint">{sc.languageHint}</p><div className="m5-actions" role="group" aria-label={sc.languageGroup}>
          {languageOptions.map((item) => <button key={item.id} type="button" className={`btn ${preference === item.id ? "btn-primary" : "btn-secondary"} btn-sm`} aria-pressed={preference === item.id} onClick={() => setPreference(item.id)}>{item.label}</button>)}
        </div></article>
        <article className="m5-card"><div className="m5-card-head"><h4 className="m5-card-title">{sc.accent}</h4></div><div className="m5-actions" role="group" aria-label={sc.accentGroup}>
          {APPEARANCE_ACCENTS.map((item) => <button key={item.id} type="button" className={`btn ${appearance.accent === item.id ? "btn-primary" : "btn-secondary"} btn-sm`} aria-pressed={appearance.accent === item.id} onClick={() => appearance.setAccent(item.id)}>{item.label}</button>)}
        </div></article>
        <article className="m5-card"><div className="m5-card-head"><h4 className="m5-card-title">{sc.density}</h4></div><div className="m5-actions" role="group" aria-label={sc.densityGroup}>
          {APPEARANCE_DENSITIES.map((item) => <button key={item.id} type="button" className={`btn ${appearance.density === item.id ? "btn-primary" : "btn-secondary"} btn-sm`} aria-pressed={appearance.density === item.id} onClick={() => appearance.setDensity(item.id)}>{item.label}</button>)}
        </div></article>
        <article className="m5-card"><div className="m5-card-head"><h4 className="m5-card-title">{sc.themeMode}</h4><span className="m5-tag">{sc.themeCurrent(theme.preference)}</span></div><p className="m5-hint">{sc.themeHint}</p><button type="button" className="btn btn-secondary btn-sm" onClick={theme.cycle}>{sc.themeSwitch}</button></article>
        <article className="m5-card"><div className="m5-card-head"><h4 className="m5-card-title">{sc.reduceMotion}</h4><span className="m5-tag">{appearance.reduceMotion ? sc.on : sc.off}</span></div><p className="m5-hint">{sc.reduceMotionHint}</p><button type="button" className="btn btn-secondary btn-sm" aria-pressed={appearance.reduceMotion} onClick={() => appearance.setReduceMotion(!appearance.reduceMotion)}>{appearance.reduceMotion ? sc.reduceMotionOff : sc.reduceMotionOn}</button></article>
      </div>
      <ShortcutHelp />
    </section>
  );
}
