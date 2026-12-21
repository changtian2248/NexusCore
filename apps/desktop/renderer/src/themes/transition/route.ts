import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useSkin } from "../../lib/themePack.js";
import { useInterfaceSound } from "../../lib/interfaceSounds.js";
import { words } from "../ember/atmosphere.js";
import "./route.css";

type Plan = {
  duration: number; exit: number;
  old: Keyframe; next: Keyframe;
  effect?: "warp" | "scan";
};
export function routePlan(skin: ReturnType<typeof useSkin>, level: number): Plan | undefined {
  if (skin === "ember") {
    if (!level) return { duration: 120, exit: 60, old: {}, next: {} };
    const edge = { transform: "scale(.98)", filter: "blur(2px)" };
    return { duration: 280, exit: 120, old: edge, next: edge, ...(level > 1 ? { effect: "scan" } as const : {}) };
  }
  if (skin === "abyss") {
    if (!level) return { duration: 150, exit: 75, old: {}, next: {} };
    return {
      duration: 320, exit: 150, old: { transform:"scale(1.04)" }, next: { transform:"scale(.97)" },
      ...(level > 1 ? { effect: "warp" } as const : {}),
    };
  }
  return undefined;
}

function decorate(node: HTMLElement, plan: Plan) {
  if (!plan.effect || !node.parentElement) return;
  const overlay = document.createElement("div");
  overlay.className = "route-effect route-" + plan.effect;
  overlay.ariaHidden = "true";
  overlay.style.cssText = `left:${node.offsetLeft}px;top:${node.offsetTop}px;width:${node.clientWidth}px;height:${node.clientHeight}px`;
  if (plan.effect === "scan") {
    const count = 3 + Math.floor(Math.random()*3);
    const offset = Math.floor(Math.random()*words.length);
    for (let i=0; i<count; i++) {
      const piece = document.createElement("span");
      const start = Math.round(29 + i*150/(count-1) + Math.random()*19);
      const duration = 60 + Math.floor(Math.random()*31);
      piece.textContent = words[(offset+i*7)%words.length]!;
      piece.style.cssText = `left:${9+Math.random()*74}%;top:${Math.round(start*1.4)}px;animation-delay:${start}ms;animation-duration:${duration}ms`;
      overlay.append(piece);
    }
  }
  node.parentElement.append(overlay);
  return overlay;
}

/** 只在旧视图退出后提交一次路由，保留真实的焦点与 DOM。
 * 连续按键会取消上次动画和装饰，不会稍后跳回旧的目标。 */
export function useThemedRoute<T extends string>(initial: T) {
  const [route, setRoute] = useState(initial);
  const panel = useRef<HTMLDivElement>(null);
  const skin = useSkin();
  const play = useInterfaceSound();
  const active = useRef<{ stop: () => void; enter?: () => void } | null>(null);
  useLayoutEffect(() => () => active.current?.stop(), [skin]);
  useLayoutEffect(() => { active.current?.enter?.(); }, [route]);

  const navigate = useCallback((next: T) => {
    active.current?.stop();
    if (next === route) return;
    play("tab-switch");
    const node = panel.current;
    if (!node?.animate || document.hidden) { setRoute(next); return; }
    const level = Number(document.documentElement.style.getPropertyValue("--motion-intensity"));
    const plan = routePlan(skin, level);
    if (!plan) { setRoute(next); return; }

    const started = performance.now();
    const overlay = decorate(node, plan);
    const base = { opacity: 1, transform: "none", filter: "none" };
    const timing = { easing: "cubic-bezier(.44,0,.74,.62)", duration:plan.exit, fill:"forwards" } as const;
    let animation = node.animate([base, { ...base, opacity: 0, ...plan.old }], timing);
    node.dataset["transition"] = "exit";
    let timer: number;
    const stop = () => {
      window.clearTimeout(timer);
      animation.cancel();
      overlay?.remove();
      delete node.dataset["transition"];
      active.current = null;
    };
    const state: NonNullable<typeof active.current> = { stop };
    active.current = state;
    // 浏览器忙于合成时 finish 事件可能推迟多帧。两段共用时间轴，
    // 避免把路由装载耗时或一次迟到的绘制累加到总时长里。
    timer = window.setTimeout(() => {
      state.enter = () => {
        delete state.enter;
        animation.cancel();
        node.dataset["transition"] = "enter";
        animation = node.animate([{ ...base, opacity: 0, ...plan.next }, base], {
          easing: "cubic-bezier(.18,.78,.24,1)", duration: plan.duration - plan.exit,
        });
        const elapsed = performance.now() - started;
        animation.currentTime = Math.max(0, elapsed - plan.exit);
        timer = window.setTimeout(stop, Math.max(0, plan.duration - elapsed));
      };
      setRoute(next);
    }, plan.exit);
  }, [play, route, skin]);
  return [route, navigate, panel] as const;
}
