import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type UiPackActive } from "@nexuscore/contracts";
import type { useAppearance } from "../lib/appearance.js";
import { skinOf } from "../lib/themePack.js";
import { AbyssBoot } from "../themes/abyss/AbyssBoot.js";
import { EmberBoot } from "../themes/ember/EmberBoot.js";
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

// 桌面外壳只在数据目录尚不存在时给首次打开的主窗口这个提示。
// 有任何历史数据都等活动包和偏好，避免抢播到 Plain、静音或关闭动画的用户面前。
function freshWindow(): boolean {
  return (window as Window & { __NEXUSCORE_FRESH__?: boolean }).__NEXUSCORE_FRESH__ === true;
}

/** 每个宿主文档只做一次启动决定。CLI 激活、热重载和设置更新都不能重播。 */
export function useThemeBoot(active: UiPackActive | null, settings: Settings, blocked: boolean) {
  const decided = useRef(false);
  const [startup, setStartup] = useState<Startup | null>(() => {
    if (!freshWindow() || blocked) return null;
    if (!active || !settings.ready) return null;
    const initialSkin = skinOf(active);
    if (initialSkin !== "abyss" && initialSkin !== "ember") return null;
    const variant = introVariant(initialSkin, settings);
    if (!variant) return null;
    decided.current = true;
    return { id: active.id, skin: initialSkin, short: variant === "short" };
  });
  const [seen, setSeen] = useState<AnimatedSkin | null>(null);
  const skin = skinOf(active);
  useLayoutEffect(() => {
    if (!active || !settings.ready || decided.current) return;
    if (blocked) return;
    decided.current = true;
    if (skin !== "abyss" && skin !== "ember") return;
    const variant = introVariant(skin, settings);
    if (variant) setStartup({ skin, id: active.id, short: variant === "short" });
  }, [active, settings, skin, blocked]);
  useLayoutEffect(() => {
    if (startup && ((active && startup.id !== active.id) || !settings.intensity || blocked || settings.bootMode === "off")) {
      setStartup(null);
    }
  }, [startup, active, settings.intensity, blocked, settings.bootMode]);
  const { update, bootSeen, ready } = settings;
  // 用户可能在服务返回前已跳过。先保留决定，拿到真实偏好后再合并，防止覆盖已有设置。
  useEffect(() => {
    if (seen && active && ready && !bootSeen.includes(seen)) update({ bootSeen: [...bootSeen, seen] });
  }, [seen, active, ready, update, bootSeen]);
  const dismiss = useCallback(() => {
    if (startup) setSeen(startup.skin);
    setStartup(null);
  }, [startup]);
  return { startup, dismiss };
}

export function ThemeBoot({ startup, active, audio, ready, reveal, dismiss }: {
  startup: Startup; active: UiPackActive | null; audio: AudioEngine; ready: boolean; reveal: () => void; dismiss: () => void;
}) {
  const { skin, short } = startup;
  const fade = skin === "ember" ? 400 : short ? 160 : 400;
  const [ending, setEnding] = useState(false);
  const [held, setHeld] = useState(false);
  const dismissed = useRef(false);
  const done = useCallback(() => {
    if (dismissed.current) return;
    dismissed.current = true;
    audio.stopIntro();
    dismiss();
  }, [audio, dismiss]);
  const filmEnded = useCallback(() => { setEnding(true); setHeld(true); }, []);
  useLayoutEffect(() => {
    const skip = (e: KeyboardEvent) => {
      e.stopImmediatePropagation();
      e.preventDefault();
      done();
    };
    window.addEventListener("keydown", skip, true);
    return () => window.removeEventListener("keydown", skip, true);
  }, [done]);
  useEffect(() => {
    if (skin !== "abyss") return;
    const duration = short ? 900 : 6000;
    const m = active?.manifest;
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
  }, [active, skin, short, audio, fade]);
  useEffect(() => {
    if (!ending || !ready) return;
    reveal();
    const timer = setTimeout(done, fade);
    return () => clearTimeout(timer);
  }, [ending, ready, done, fade, reveal]);
  return <div className="theme-boot" role="dialog" aria-modal="true" aria-label={hostText.startup}
    data-variant={short ? "short" : "full"} data-intro={skin} data-fading={ending && ready}
    style={{ transitionDuration: fade + "ms" }} onClick={done}>
    {skin === "ember" ? <EmberBoot short={short} active={active} audio={audio} onEnd={filmEnded} /> : <AbyssBoot short={short}/>}
    {held && !ready && <p className="theme-hold" role="status">{hostText.loadingTheInterface}</p>}
    <button className="theme-skip" type="button" autoFocus>{hostText.skip}</button>
  </div>;
}
