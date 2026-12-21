import { useContext } from "react";
import { UI_PACK_SOUND_KEYS } from "@nexuscore/contracts";
import { useInterfaceSound } from "../../lib/interfaceSounds.js";
import { APPEARANCE_ACCENTS, APPEARANCE_DENSITIES, SHORTCUT_HELP } from "./strings.js";
import { useLocale, type LocalePreference } from "../../i18n/locale.js";
import { settingsChrome as sc } from "./chromeStrings.js";
import { ActivePack, useSkin } from "../../lib/themePack.js";
import { ThemePicker } from "./ThemePicker.js";
import { forSkin, useAppearance } from "../../lib/appearance.js";
export { useAppearance, restoreAppearance } from "../../lib/appearance.js";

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

function SoundSettings({ settings }: { readonly settings: ReturnType<typeof useAppearance> }) {
  const skin = useSkin();
  const plain = skin === "plain";
  const appearance = forSkin(settings, skin);
  const play = useInterfaceSound();
  const manifest = useContext(ActivePack)?.manifest;
  const bindings = manifest?.schema_version === 2 ? manifest.audio?.bindings : undefined;
  const previews = UI_PACK_SOUND_KEYS.filter((key) => bindings?.[key]);
  const enabled = appearance.soundEnabled;
  return <article className="m5-card" data-sound-settings>
    <div className="m5-card-head">
      <h4 className="m5-card-title">{sc.sound}</h4>
      <button type="button" className="btn btn-secondary btn-sm" role="switch" aria-checked={enabled}
        aria-label={sc.sound} disabled={plain && !settings.soundEnabled}
        onClick={() => settings.update(plain ? { plainSoundEnabled: !enabled } : { soundEnabled: !enabled })}>
        {enabled ? sc.on : sc.off}
      </button>
    </div>
    {plain && <p className="m5-hint">{sc.plainAudio}</p>}
    {plain && !settings.soundEnabled && <button type="button" className="btn btn-secondary btn-sm"
      onClick={() => settings.update({ soundEnabled: true })}>{sc.unmuteAll}</button>}
    <label className="m5-volume">{sc.volume}
      <input type="range" min="0" max="100" value={Math.round(100 * settings.soundVolume)} disabled={!enabled}
        aria-label={sc.volume} onChange={(event) => settings.update({ soundVolume: Number(event.target.value) / 100 })} />
      <output>{Math.round(100 * settings.soundVolume)}%</output>
    </label>
    {!plain && <label className="m5-appearance-check">
      <input type="checkbox" checked={settings.hoverSound} disabled={!enabled}
        onChange={(event) => settings.update({ hoverSound: event.target.checked })} />{sc.hoverSound}
    </label>}
    {previews.length > 0 && <div role="group" className="m5-actions" aria-label={sc.soundPreview}>
      <span className="m5-hint">{sc.soundPreview}</span>
      {previews.map((key) => <button type="button" className="btn btn-secondary btn-sm" key={key}
        data-play-sound={key} disabled={!enabled || settings.soundVolume === 0 || (key === "hover" && !settings.hoverSound)}
        onClick={() => play(key)}>{sc.sounds[key]}</button>)}
    </div>}
  </article>;
}

export function AppearanceSettings({
  appearance: settings,
  theme,
}: {
  readonly appearance: ReturnType<typeof useAppearance>;
  readonly theme: { readonly preference: string; readonly cycle: () => void };
}) {
  const skin = useSkin();
  const appearance = forSkin(settings, skin);
  const { preference, locale, setPreference } = useLocale();
  const languageOptions: readonly { readonly id: LocalePreference; readonly label: string }[] = [
    { id: "system", label: sc.languageSystem },
    { id: "zh-CN", label: sc.languageZh },
    { id: "en", label: sc.languageEn },
  ];
  return (
    <section className="m5-panel" aria-label={sc.appearanceAria}>
      <div className="m5-panel-head"><div><h3 className="m5-panel-title">{sc.appearance}</h3><p className="m5-hint">{sc.appearanceHint}</p></div></div>
      <ThemePicker />
      <div className="m5-card-grid">
        <article className="m5-card"><div className="m5-card-head"><h4 className="m5-card-title">{sc.language}</h4><span className="m5-tag">{sc.languageCurrent(locale === "zh-CN" ? sc.languageZh : sc.languageEn)}</span></div><p className="m5-hint">{sc.languageHint}</p><div className="m5-actions" role="group" aria-label={sc.languageGroup}>
          {languageOptions.map((item) => <button key={item.id} type="button" data-locale={item.id} className={`btn ${preference === item.id ? "btn-primary" : "btn-secondary"} btn-sm`} aria-pressed={preference === item.id} onClick={() => setPreference(item.id)}>{item.label}</button>)}
        </div></article>
        {!skin && <article className="m5-card"><div className="m5-card-head"><h4 className="m5-card-title">{sc.accent}</h4></div><div className="m5-actions" role="group" aria-label={sc.accentGroup}>
          {APPEARANCE_ACCENTS.map((item) => <button key={item.id} type="button" className={`btn ${appearance.accent === item.id ? "btn-primary" : "btn-secondary"} btn-sm`} aria-pressed={appearance.accent === item.id} onClick={() => appearance.update({ accent: item.id })}>{item.label}</button>)}
        </div></article>}
        <article className="m5-card"><div className="m5-card-head"><h4 className="m5-card-title">{sc.density}</h4></div><div className="m5-actions" role="group" aria-label={sc.densityGroup}>
          {APPEARANCE_DENSITIES.map((item) => <button key={item.id} type="button" className={`btn ${appearance.density === item.id ? "btn-primary" : "btn-secondary"} btn-sm`} aria-pressed={appearance.density === item.id} onClick={() => appearance.update(skin === "plain" ? { plainDensity: item.id } : { density: item.id })}>{item.label}</button>)}
        </div></article>
        {(!skin || skin === "plain") && <article className="m5-card"><div className="m5-card-head"><h4 className="m5-card-title">{sc.themeMode}</h4><span className="m5-tag">{sc.themeCurrent(sc.modes[theme.preference === "dark" || theme.preference === "light" ? theme.preference : "system"])}</span></div><p className="m5-hint">{sc.themeHint}</p><button type="button" className="btn btn-secondary btn-sm" onClick={theme.cycle}>{sc.themeSwitch}</button></article>}
        <article className="m5-card"><div className="m5-card-head"><h4 className="m5-card-title">{sc.reduceMotion}</h4><span className="m5-tag">{appearance.reduceMotion ? sc.on : sc.off}</span></div><p className="m5-hint">{sc.reduceMotionHint}</p><button type="button" className="btn btn-secondary btn-sm" aria-pressed={appearance.reduceMotion} onClick={() => appearance.update({ reduceMotion: !appearance.reduceMotion })}>{appearance.reduceMotion ? sc.reduceMotionOff : sc.reduceMotionOn}</button></article>
        <SoundSettings settings={settings} />
        {skin !== "plain" && <article className="m5-card">
          <h4 className="m5-card-title">{sc.motion}</h4>
          <div className="m5-actions" role="group" aria-label={sc.motion}>
            {([0, 1, 2, 3] as const).map((n) => (
              <button type="button" className={`btn btn-sm ${appearance.intensity === n ? "btn-primary" : "btn-secondary"}`}
                key={n} data-motion-level={n} aria-pressed={appearance.intensity === n} disabled={appearance.reduced}
                onClick={() => appearance.update({ motionIntensity: n })}>{sc.motionLevels[n]}</button>
            ))}
          </div>
          <p className="m5-hint">{appearance.reduced ? sc.forcedStatic : sc.motionHint}</p>
          <label className="m5-appearance-check"><input type="checkbox" data-power-saver checked={appearance.powerSaver}
            onChange={(event) => appearance.update({ powerSaver: event.target.checked })} />{sc.powerSaver}</label>
          {skin === "abyss" && <label className="m5-appearance-check">
            <input type="checkbox" data-meteors checked={appearance.meteors}
              disabled={appearance.intensity < 2 || appearance.powerSaver}
              onChange={(event) => appearance.update({ meteors: event.target.checked })} />{sc.meteors}
          </label>}
        </article>}
        {(skin === "abyss" || skin === "ember") && <article className="m5-card">
          <h4 className="m5-card-title">{sc.boot}</h4>
          <div className="m5-actions" role="group" aria-label={sc.boot}>
            {(["first", "always", "off"] as const).map(mode =>
              <button type="button" key={mode} data-boot-mode={mode} aria-pressed={appearance.bootMode === mode}
                className={`btn btn-sm ${appearance.bootMode === mode ? "btn-primary" : "btn-secondary"}`}
                onClick={() => appearance.update({ bootMode: mode })}>{sc.bootModes[mode]}</button>)}
          </div>
          <p className="m5-hint">{sc.bootHint}</p>
        </article>}
      </div>
      <ShortcutHelp />
    </section>
  );
}
