import type { Motion } from "../runtime.js";
import { atmosphere, fieldPlan, gridOrigin } from "./atmosphere.js";

type Light = ReturnType<typeof atmosphere>;
type Plan = ReturnType<typeof fieldPlan>;
type Point = readonly [number, number];
type Curve = readonly [Point, Point, Point, Point];

// 保持中部的文字区安静，将多数曲线安排在题头和左右边缘。
const routes: Curve[] = [
  [[.44,.02],[.74,.25],[.81,.09],[1.08,.15]],
  [[.15,.86],[.24,.62],[.15,.22],[.35,.03]],
  [[.55,1.06],[.7,.79],[.88,.99],[1.04,.67]],
  [[.55,-.1],[.72,.11],[.84,.12],[1.02,.14]],
  [[.96,-.04],[.8,.35],[1.08,.5],[.96,.94]],
  [[.25,-.06],[.58,.31],[.78,.06],[1.08,.13]],
  [[-.04,.61],[.36,.74],[.32,1.16],[.86,.88]],
  [[.75,-.12],[.75,.23],[.96,.02],[1.04,.34]],
  [[-.08,.31],[.18,.56],[.22,.23],[.44,.18]],
  [[.52,1.05],[.59,.62],[1,.76],[1.06,.22]],
  [[.33,.02],[.52,.24],[.91,.09],[1.11,.12]],
  [[.11,1.02],[.3,.83],[.15,.34],[.24,.07]],
];

function drawPath(ctx: CanvasRenderingContext2D, [a,b,c,d]: Curve) {
  ctx.beginPath();
  ctx.moveTo(...a);
  ctx.bezierCurveTo(...b, ...c, ...d);
  ctx.stroke();
}

// 等弧长查找表让光段的速度不因控制点密度出现突变。
function measure([a,b,c,d]: Curve) {
  const points: { x: number; y: number; distance: number }[] = [];
  let length = 0;
  for (let i=0; i<=100; i++) {
    const t = i / 100, u = 1-t;
    const bezier = (axis: 0 | 1) => u**3*a[axis] + 3*u*u*t*b[axis] + 3*u*t*t*c[axis] + t**3*d[axis];
    const x = bezier(0), y = bezier(1);
    const prev = points[i-1];
    if (prev) length += Math.hypot(x-prev.x, y-prev.y);
    points.push({ x, y, distance:length });
  }
  const at = (distance: number) => {
    let lo = 1, hi = 100;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (points[mid]!.distance < distance) lo = mid + 1;
      else hi = mid;
    }
    const p = points[lo-1]!, q = points[lo]!;
    const f = (distance-p.distance) / Math.max(.01,q.distance-p.distance);
    return { x: p.x+(q.x-p.x)*f, y: p.y+(q.y-p.y)*f };
  };
  return { at, length };
}

function signal(curve: Curve, i: number, low: boolean, dpr: number) {
  const { at, length } = measure(curve);
  const phase = Math.random();
  const period = 3500 + Math.random() * 2500;
  const tail = (low ? 48 : 72) + i % 3 * 9;
  const edge = tail + 28;
  // 只重绘短光段覆盖的小画布，不在循环中清屏或读回像素。
  const canvas = document.createElement("canvas");
  canvas.className = "ember-signal";
  canvas.width = canvas.height = Math.round(edge*dpr);
  canvas.style.width = canvas.style.height = edge+"px";
  canvas.dataset["period"] = String(Math.round(period));
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setLineDash([tail, length+tail]);
  ctx.lineWidth = 1.5;
  let lastLeft = Number.NaN, lastTop = Number.NaN, hadContent = false;
  let lastGreen = -1, midStop = "";
  const draw = (elapsed: number, light: Light) => {
    const progress = (phase + elapsed/period) % 1;
    const alpha = Math.min(1, progress*8, (1-progress)*8) * light.strength * (low ? .42 : .66);
    if (alpha <= .004) {
      if (hadContent) {
        ctx.setTransform(dpr,0,0,dpr,0,0);
        ctx.clearRect(0,0,edge,edge);
        hadContent = false;
      }
      return;
    }
    const distance = progress * (length + tail);
    const lead = at(distance), start = at(distance-tail);
    const left = Math.round((start.x + lead.x - edge) / 2);
    const top = Math.round((start.y + lead.y - edge) / 2);
    if (left !== lastLeft || top !== lastTop) {
      lastLeft = left;
      lastTop = top;
      canvas.style.transform = `translate3d(${left}px,${top}px,0)`;
    }
    ctx.setTransform(dpr,0,0,dpr,0,0);
    if (hadContent) ctx.clearRect(0,0,edge,edge);
    hadContent = true;
    ctx.translate(-left,-top);
    if (light.green !== lastGreen) {
      lastGreen = light.green;
      midStop = `rgba(255,${light.green},41,.58)`;
    }
    const g = ctx.createLinearGradient(start.x,start.y,lead.x,lead.y);
    g.addColorStop(0, "rgba(255,98,20,0)");
    g.addColorStop(.74, midStop);
    g.addColorStop(1, "#ffc24d");
    ctx.globalAlpha = alpha;
    ctx.lineDashOffset = tail-distance;
    ctx.strokeStyle = g;
    drawPath(ctx, curve);
    if (low || distance > length) return;
    const glow = ctx.createRadialGradient(lead.x,lead.y,0,lead.x,lead.y,10);
    glow.addColorStop(0,"#ffe0a9");
    glow.addColorStop(.16,"#ff994963");
    glow.addColorStop(1,"#ff6a1000");
    ctx.fillStyle = glow;
    ctx.fillRect(lead.x-10,lead.y-10,20,20);
  };
  return { canvas, draw };
}

function backdrop(ctx: CanvasRenderingContext2D, plan: Plan, curves: Curve[], light: Light) {
  const { spacing } = plan;
  const w = innerWidth, h = innerHeight;
  const channel = Math.round(255*light.brightness);
  ctx.fillStyle = `rgb(${10+channel},${11+channel},${13+channel})`;
  ctx.fillRect(0,0,w,h);
  const haze = (x: number, y: number, width: number, height: number, peak: number) => {
    ctx.save();
    ctx.translate(x*w, y*h);
    ctx.scale(width*w,height*h);
    const g = ctx.createRadialGradient(0,0,0,0,0,1);
    const alpha = light.strength * peak;
    g.addColorStop(0,`rgba(255,${light.green},41,${alpha})`);
    g.addColorStop(.5,`rgba(228,75,16,${alpha*.37})`);
    g.addColorStop(1,"rgba(204,49,9,0)");
    ctx.fillStyle = g;
    ctx.fillRect(-1,-1,2,2);
    ctx.restore();
  };
  haze(.84,.13,.42,.37,.22);
  haze(.3,.96,.37,.51,.086);
  ctx.fillStyle = `rgba(168,162,155,${light.dots})`;
  ctx.beginPath();
  for (let x=gridOrigin; x<w; x+=spacing) {
    for (let y=gridOrigin; y<h; y+=spacing) {
      ctx.moveTo(x+1.25,y);
      ctx.arc(x,y,1.25,0,2*Math.PI);
    }
  }
  ctx.fill();
  ctx.lineWidth = 1.5;
  for (const curve of curves) {
    const g = ctx.createLinearGradient(...curve[0], ...curve[3]);
    g.addColorStop(0,"#ff792900");
    g.addColorStop(.67,`rgba(255,${light.green},41,${light.strength*.11})`);
    g.addColorStop(1,`rgba(255,194,77,${light.strength*.05})`);
    ctx.strokeStyle = g;
    drawPath(ctx,curve);
  }
}

export function renderField(motion: Motion) {
  const plan = fieldPlan(motion,navigator.hardwareConcurrency);
  const root = document.documentElement;
  root.dataset["renderMode"] = plan.mode;
  if (plan.mode === "static") return () => {};
  const layer = document.createElement("div");
  layer.className = "ember-field";
  layer.ariaHidden = "true";
  const base = document.createElement("canvas");
  base.className = "ember-base";
  base.dataset["spacing"] = String(plan.spacing);
  const ctx = base.getContext("2d", { alpha:false });
  if (!ctx) return () => {};
  document.body.append(layer);
  const low = plan.mode === "low";
  let time = 0, previous = 0, timer = 0, clock = 0, raf = 0;
  let light: Light;
  let curves: Curve[];
  let beams: NonNullable<ReturnType<typeof signal>>[] = [];
  const paint = () => {
    light = atmosphere(new Date());
    layer.dataset["time"] = light.name;
    layer.dataset["speed"] = String(light.speed);
    layer.dataset["opacity"] = String(light.dots);
    backdrop(ctx,plan,curves,light);
  };
  function resize() {
    const dpr = Math.min(devicePixelRatio || 1, low ? 1 : 2);
    base.width = Math.round(innerWidth*dpr);
    base.height = Math.round(innerHeight*dpr);
    ctx!.setTransform(dpr,0,0,dpr,0,0);
    const scale = ([x,y]: Point): Point => [x*innerWidth, y*innerHeight];
    curves = routes.slice(0,plan.tracks).map(([a,b,c,d]) => [scale(a),scale(b),scale(c),scale(d)]);
    beams = curves.map((curve,i) => signal(curve,i,low,dpr)).filter(item => item !== undefined);
    layer.replaceChildren(base,...beams.map(b=>b.canvas));
    paint();
  }
  const frame = (now: number) => {
    if (document.hidden) return;
    if (previous) time += (now-previous) * light.speed;
    previous = now;
    for (const beam of beams) beam.draw(time,light);
    if (low) {
      // 双核/省电低频模式保持原有 ~124ms（108ms 定时 + 16ms 帧等待）视觉节奏，
      // 改为单次定时以消除 setTimeout + rAF 双重唤醒。
      timer = window.setTimeout(() => frame(performance.now()), 124);
    } else {
      timer = window.setTimeout(() => { raf = requestAnimationFrame(frame); }, 28);
    }
  };
  const pause = () => {
    window.clearTimeout(timer);
    window.clearInterval(clock);
    cancelAnimationFrame(raf);
    previous = 0;
  };
  const refreshTime = () => {
    const next = atmosphere(new Date());
    if (light.mix !== next.mix || light.name !== next.name) paint();
  };
  const resume = () => {
    pause();
    if (document.hidden) return;
    refreshTime();
    clock = window.setInterval(refreshTime, 15000);
    if (beams.length) raf = requestAnimationFrame(frame);
  };
  resize();
  resume();
  window.addEventListener("resize",resize);
  document.addEventListener("visibilitychange",resume);
  return () => {
    pause();
    window.removeEventListener("resize",resize);
    document.removeEventListener("visibilitychange",resume);
    layer.remove();
  };
}
