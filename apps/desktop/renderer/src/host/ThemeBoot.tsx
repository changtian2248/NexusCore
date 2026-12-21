import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { UiPackActive } from "@nexuscore/contracts";
import type { useAppearance } from "../lib/appearance.js";
import { skinOf } from "../lib/themePack.js";
import { AbyssBoot } from "../themes/abyss/AbyssBoot.js";
import type { AudioEngine } from "./AudioEngine.js";
import { hostText } from "./HostApp.strings.js";
import "./ThemeBoot.css";

type Settings = ReturnType<typeof useAppearance>;
type Startup = { id: string; skin: "abyss" | "ember"; short: boolean };
type AnimatedSkin = Startup["skin"];

export function introVariant(skin: AnimatedSkin, settings: Pick<Settings, "bootMode" | "bootSeen" | "intensity">) {
  if (settings.bootMode === "off" || settings.intensity === 0) return null;
  return settings.bootMode === "first" && settings.bootSeen.includes(skin) ? "short" : "full";
}

/** 每个宿主文档只做一次启动决定。CLI 激活、热重载和设置更新都不能重播。 */
export function useThemeBoot(active: UiPackActive | null, settings: Settings, blocked: boolean) {
  const decided = useRef(false);
  const [startup, setStartup] = useState<Startup | null>(null);
  const skin = skinOf(active);
  useLayoutEffect(() => {
    if (!active || !settings.ready || decided.current) return;
    decided.current = true;
    if (blocked || skin !== "abyss") return;
    const variant = introVariant(skin, settings);
    if (variant) setStartup({ skin, id: active.id, short: variant === "short" });
  }, [active, settings, skin, blocked]);
  useLayoutEffect(() => {
    if (startup && (startup.id !== active?.id || !settings.intensity || blocked || settings.bootMode === "off")) {
      setStartup(null);
    }
  }, [startup, active, settings.intensity, blocked, settings.bootMode]);
  const { update, bootSeen } = settings;
  const dismiss = useCallback(() => {
    if (startup && !bootSeen.includes(startup.skin)) update({ bootSeen: [...bootSeen, startup.skin] });
    setStartup(null);
  }, [startup, update, bootSeen]);
  return { startup, dismiss };
}

export function ThemeBoot({ startup, active, audio, ready, dismiss }: {
  startup: Startup; active: UiPackActive; audio: AudioEngine; ready: boolean; dismiss: () => void;
}) {
  const { skin, short } = startup;
  const duration = short ? 900 : 6000;
  const fade = short ? 160 : 400;
  const [ending, setEnding] = useState(false);
  const [held, setHeld] = useState(false);
  const dismissed = useRef(false);
  const done = useCallback(() => {
    if (dismissed.current) return;
    dismissed.current = true;
    audio.stopIntro();
    dismiss();
  }, [audio, dismiss]);
  useLayoutEffect(() => {
    const skip = (e: KeyboardEvent) => {
      e.stopImmediatePropagation();
      e.preventDefault();
      done();
    };
    window.addEventListener("keydown", skip, true);
    const timeout = setTimeout(done, active.manifest?.boot?.timeout_ms ?? 9000);
    return () => {
      window.removeEventListener("keydown", skip, true);
      clearTimeout(timeout);
    };
  }, [done, active]);
  useEffect(() => {
    const m = active.manifest;
    const sound = m?.schema_version === 2 && m.boot?.sound;
    const play = setTimeout(() => {
      if (short) audio.play("boot");
      else if (sound) audio.playIntro(sound);
    }, 0);
    const end = setTimeout(() => setEnding(true), duration - fade);
    const hold = setTimeout(() => setHeld(true), duration);
    return () => {
      clearTimeout(play); clearTimeout(end); clearTimeout(hold);
      audio.stopIntro();
    };
  }, [active, short, audio, duration, fade]);
  useEffect(() => {
    if (!ending || !ready) return;
    const timer = setTimeout(done, fade);
    return () => clearTimeout(timer);
  }, [ending, ready, done, fade]);
  return <div className="theme-boot" role="dialog" aria-modal="true" aria-label={hostText.startup}
    data-variant={short ? "short" : "full"} data-intro={skin} data-fading={ending && ready}
    style={{ transitionDuration: fade + "ms" }} onClick={done}>
    <AbyssBoot short={short}/>
    {held && !ready && <p className="theme-hold" role="status">{hostText.loadingTheInterface}</p>}
    <button className="theme-skip" type="button" autoFocus>{hostText.skip}</button>
  </div>;
}
