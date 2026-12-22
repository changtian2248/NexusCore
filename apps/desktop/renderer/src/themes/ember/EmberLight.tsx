import { useEffect, useRef } from "react";
import type { Motion } from "../runtime.js";
import { atmosphere, dotReach, fieldPlan, follow, gridOrigin, proximity, words } from "./atmosphere.js";

type Plan = ReturnType<typeof fieldPlan>;
const surface = (canvas: HTMLCanvasElement, w: number, h: number) => {
  const dpr = Math.min(devicePixelRatio || 1, 2);
  canvas.width = Math.ceil(w*dpr);
  canvas.height = Math.ceil(h*dpr);
  canvas.style.width = w + "px";
  canvas.style.height = h + "px";
  const ctx = canvas.getContext("2d");
  ctx?.scale(dpr, dpr);
  return ctx;
};

/** 指针与侧栏尺寸只在可信工作台内使用。外层 Canvas 覆盖包帧，包收不到鼠标或键盘事件。 */
function followMouse(halo: HTMLCanvasElement, dots: HTMLCanvasElement, plan: Plan) {
  const { halo: radius, spacing } = plan;
  const pad = dotReach + spacing;
  const ctx = surface(dots, pad*2, pad*2);
  const glow = surface(halo, radius*2, radius*2);
  if (!ctx || !glow) return;
  const light = () => atmosphere(new Date());
  let current = light();
  const paintGlow = () => {
    const g = glow.createRadialGradient(radius,radius,0,radius,radius,radius);
    g.addColorStop(0,`rgba(255,${current.green},41,.18)`);
    g.addColorStop(.42,`rgba(255,${current.green},41,.089)`);
    g.addColorStop(1,"rgba(255,86,21,0)");
    glow.clearRect(0,0,2*radius,2*radius);
    glow.fillStyle = g;
    glow.fillRect(0,0,2*radius,2*radius);
  };
  let x = 0, y = 0, tx = 0, ty = 0, alpha = 0, target = 0;
  let last = 0, raf = 0, settle = 0;
  paintGlow();
  const draw = (now: number) => {
    raf = 0;
    const delta = last ? now-last : 16;
    last = now;
    const speed = follow(delta);
    x += (tx-x)*speed;
    y += (ty-y)*speed;
    alpha += (target-alpha)*speed;
    const moving = Math.abs(tx-x) + Math.abs(ty-y) > .3 || Math.abs(alpha-target) > .005;
    if (!moving) { x=tx; y=ty; alpha=target; last=0; }
    halo.style.transform = `translate3d(${x-radius}px,${y-radius}px,0)`;
    halo.style.opacity = String(alpha * current.strength);
    halo.hidden = !alpha;
    // 画布只走网格的整数倍，点的中心始终同底图对齐。
    const left = Math.floor((x-dotReach-gridOrigin)/spacing)*spacing + gridOrigin;
    const top = Math.floor((y-dotReach-gridOrigin)/spacing)*spacing + gridOrigin;
    dots.style.transform = `translate3d(${left}px,${top}px,0)`;
    ctx.clearRect(0,0,2*pad,2*pad);
    const cx = x-left, cy = y-top;
    for (let i=0; i<=2*pad; i+=spacing) {
      for (let j=0; j<=2*pad; j+=spacing) {
        const s = proximity(Math.hypot(i-cx,j-cy));
        if (!s) continue;
        const a = s*alpha;
        ctx.globalAlpha = (.6-current.dots)*a/(1-current.dots);
        ctx.fillStyle = `rgb(${Math.round(168+87*a)},${Math.round(162+(current.green-162)*a)},${Math.round(155-114*a)})`;
        ctx.beginPath();
        ctx.arc(i,j,1.25+.25*a,0,Math.PI*2);
        ctx.fill();
      }
    }
    if (moving) raf = requestAnimationFrame(draw);
  };
  const request = () => { if (!raf) raf = requestAnimationFrame(draw); };
  const move = (event: PointerEvent) => {
    if (event.pointerType !== "mouse" || document.hidden) return;
    tx = event.clientX; ty = event.clientY;
    if (!alpha) { x=tx; y=ty; }
    target = 1;
    window.clearTimeout(settle);
    // 停留阅读时缓慢收光，停稳后不再申请帧。
    settle = window.setTimeout(() => { target = 0; request(); }, 2400);
    request();
  };
  const leave = () => {
    window.clearTimeout(settle);
    target = 0;
    request();
  };
  const refreshTime = () => {
    if (document.hidden) return;
    const next = light();
    if (next.name === current.name && next.mix === current.mix) return;
    current = next;
    paintGlow();
    if (alpha) request();
  };
  const visibility = () => {
    if (document.hidden) {
      cancelAnimationFrame(raf);
      window.clearTimeout(settle);
      alpha = target = last = raf = 0;
      halo.style.opacity = "0";
      halo.hidden = true;
      ctx.clearRect(0,0,2*pad,2*pad);
    } else refreshTime();
  };
  const clock = window.setInterval(refreshTime,15000);
  window.addEventListener("pointermove", move, { passive: true });
  window.addEventListener("resize", refreshTime);
  window.addEventListener("blur", leave);
  document.documentElement.addEventListener("pointerleave",leave);
  document.addEventListener("visibilitychange",visibility);
  return () => {
    cancelAnimationFrame(raf);
    window.clearTimeout(settle);
    window.clearInterval(clock);
    window.removeEventListener("pointermove",move);
    window.removeEventListener("resize",refreshTime);
    window.removeEventListener("blur",leave);
    document.documentElement.removeEventListener("pointerleave",leave);
    document.removeEventListener("visibilitychange",visibility);
  };
}

function scanWords(horizontal: HTMLCanvasElement, vertical: HTMLCanvasElement, alpha: number) {
  const sidebar = document.querySelector(".sidebar");
  const nav = document.querySelector(".ct5-workspace-bar");
  if (!sidebar || !nav) return;
  let width = 0, height = 0, start = 0, top = 0, elapsed = 0, last = performance.now();
  let stopped = false, timer = 0;
  let speed = atmosphere(new Date()).speed;
  function band(canvas: HTMLCanvasElement, span: number, cross: number, upright: boolean) {
    const ctx = surface(canvas, upright ? cross : span*2, upright ? span*2 : cross);
    if (!ctx) return;
    if (upright) { ctx.translate(cross,0); ctx.rotate(Math.PI/2); }
    ctx.font = '400 10px "JetBrains Mono", monospace';
    ctx.letterSpacing = ".8px";
    ctx.fillStyle = "#ffbd82";
    ctx.globalAlpha = alpha;
    for (let pass=0; pass<2; pass++) {
      for (let i=0; i<Math.floor(span/105); i++) {
        const word = words[(3*i+(upright ? 2 : 0))%words.length]!;
        ctx.fillText(word, pass*span+12+i*105, upright ? 11 : i%2 ? 36 : 14);
      }
    }
  }
  const paint = () => {
    if (stopped) return;
    speed = atmosphere(new Date()).speed;
    start = Math.round(sidebar.getBoundingClientRect().right);
    top = Math.round(nav.getBoundingClientRect().bottom);
    width = Math.max(1, innerWidth-start);
    height = Math.max(1,innerHeight-top);
    band(horizontal,width,48,false);
    band(vertical,height,14,true);
    // 分开裁切两条窄带，避免合成器把相交的变动区域合并成整窗。
    const row = horizontal.parentElement!, column = vertical.parentElement!;
    row.style.left = start+"px"; row.style.top = top+"px";
    column.style.left = (start+2)+"px"; column.style.top = top+"px";
    translate();
  };
  const translate = () => {
    const phase = elapsed % 40000 / 40000;
    horizontal.style.transform = "translate3d("+(-Math.round(phase*width))+"px,0,0)";
    vertical.style.transform = "translate3d(0,"+Math.round((phase-1)*height)+"px,0)";
  };
  const step = () => {
    const now = performance.now();
    elapsed += (now-last)*speed;
    last = now;
    translate();
  };
  const clock = window.setInterval(() => { speed = atmosphere(new Date()).speed; },15000);
  const toggle = () => {
    window.clearInterval(timer);
    if (!document.hidden) {
      speed = atmosphere(new Date()).speed;
      last = performance.now();
      timer = window.setInterval(step, 66);
    }
  };
  const observer = new ResizeObserver(paint);
  observer.observe(sidebar);
  observer.observe(nav);
  void document.fonts.load('10px "JetBrains Mono"').then(paint, paint);
  document.addEventListener("visibilitychange",toggle);
  toggle();
  return () => {
    stopped = true;
    window.clearInterval(timer);
    window.clearInterval(clock);
    observer.disconnect();
    document.removeEventListener("visibilitychange",toggle);
  };
}

export function EmberLight({ reduceMotion, motionIntensity, powerSaver }: Motion) {
  const ref = useRef<HTMLDivElement>(null);
  const plan = fieldPlan({ reduceMotion, motionIntensity, powerSaver }, navigator.hardwareConcurrency);
  const { halo, spacing, wordsAlpha } = plan;
  useEffect(() => {
    const root = ref.current;
    if (!root || !halo) return;
    const canvas = (name: string) => root.querySelector<HTMLCanvasElement>("."+name)!;
    const stop = followMouse(canvas("ember-halo"),canvas("ember-dots"),plan);
    const cancel = scanWords(canvas("ember-words-x"),canvas("ember-words-y"),wordsAlpha);
    return () => { stop?.(); cancel?.(); };
  }, [halo, spacing, wordsAlpha]);
  if (!halo) return null;
  return <div className="ember-light" aria-hidden="true" ref={ref}>
    <canvas className="ember-dots" />
    <canvas className="ember-halo" hidden />
    <div className="ember-words ember-row"><canvas className="ember-words-x" /></div>
    <div className="ember-words ember-column"><canvas className="ember-words-y" /></div>
  </div>;
}
