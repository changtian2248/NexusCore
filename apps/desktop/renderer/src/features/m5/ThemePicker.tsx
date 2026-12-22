import { useContext, useEffect, useState } from "react";
import {
  UI_PACK_PREVIEW_TOKENS, UI_PACK_THEME_IDS, uiPackActivateResponseSchema,
  uiPackListResponseSchema, type UiPackListResponse, type UiPackView,
} from "@nexuscore/contracts";
import { fetchWithLocale } from "../../i18n/locale.js";
import { ActivePack, refreshHost } from "../../lib/themePack.js";
import { settingsChrome as sc } from "./chromeStrings.js";
import "./ThemePicker.css";

function previewCopy(id: string) {
  if (id === UI_PACK_THEME_IDS.ember) return [sc.ember, sc.emberHint];
  if (id === UI_PACK_THEME_IDS.abyss) return [sc.abyss, sc.abyssHint];
  return [sc.plain, sc.plainHint];
}

function Palette({ pack }: { pack: UiPackView }) {
  const colors = UI_PACK_PREVIEW_TOKENS.map((key) => pack.theme?.tokens?.[key]);
  const [background, accent, end, ink] = colors;
  return <span className="theme-palette" style={{ backgroundColor: background, color: ink }} aria-hidden="true">
    <span className="theme-palette-nav"><i style={{ backgroundColor: accent }} /><i /><i /></span>
    <span className="theme-palette-content">
      <i style={{ backgroundColor: end }} /><i /><i />
      <span>{colors.map((color, i) => <b key={i} style={{ backgroundColor: color }} />)}</span>
    </span>
  </span>;
}

export function ThemePicker() {
  const active = useContext(ActivePack);
  const [list, setList] = useState<UiPackListResponse | null>(null);
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void fetchWithLocale("/api/v1/ui-packs", { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = uiPackListResponseSchema.parse(await res.json());
        if (!controller.signal.aborted) {
          setList(data);
          setError("");
        }
      }).catch(() => { if (!controller.signal.aborted) setError(sc.loadThemesFailed); });
    return () => controller.abort();
  }, [active?.id]);
  const activate = async (pack: UiPackView) => {
    setError("");
    setPending(pack.id);
    try {
      const response = await fetchWithLocale(`/api/v1/ui-packs/${encodeURIComponent(pack.id)}/activate`, { method: "POST" });
      if (!response.ok || uiPackActivateResponseSchema.parse(await response.json()).active.id !== pack.id) {
        throw new Error(sc.themeFailed);
      }
      refreshHost();
    } catch { setError(sc.themeFailed); }
    finally { setPending(undefined); }
  };
  return <section className="theme-picker" aria-label={sc.themes}>
    <h4 className="m5-card-title">{sc.themes}</h4>
    <div className="theme-options" role="group" aria-label={sc.themes} aria-busy={!!pending || (!list && !error)}>
      {!list && !error && Object.values(UI_PACK_THEME_IDS).map(id => {
        const [title, hint] = previewCopy(id);
        return <span className="theme-option" key={id} aria-hidden="true">
          <span className="theme-palette" />
          <span className="theme-option-title">{title}</span>
          <span className="theme-hint">{hint}</span>
        </span>;
      })}
      {list?.packs.filter((pack) => pack.builtin && pack.theme_role === "theme").map((pack) => {
        const selected = (active?.id ?? list.active_id) === pack.id;
        const [title, hint] = previewCopy(pack.id);
        return <button key={pack.id} type="button" className="theme-option" data-theme-id={pack.id}
          aria-pressed={selected} aria-disabled={!!pending} onClick={() => { if (!pending && !selected) void activate(pack); }}>
          <Palette pack={pack} />
          <span className="theme-option-title">{title}
            {selected && <span className="theme-check" aria-hidden="true">✓</span>}
          </span>
          <span className="theme-hint">{hint}</span>
        </button>;
      })}
    </div>
    {error && <p role="alert" className="m5-error">{error}</p>}
  </section>;
}
