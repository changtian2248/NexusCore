import { useEffect, useRef } from "react";
import { copy } from "../../i18n/index.js";
import { starRandom } from "./sky.js";
import "./boot.css";

const tau = 2 * Math.PI;
const unit = (t: number) => Math.max(0, Math.min(1,t));
const out = (t: number) => 1 - (1 - unit(t)) ** 3;
const random = starRandom(8703);
const dust = Array.from({ length: 40 }, (_, i) => ({
  a: tau * (i + random()) / 40, reach: 142 + random() * 146, r: .9 + random() * 1.6,
  lag: random() * .18, shine: .54 + random() * .46,
}));

function draw(ctx: CanvasRenderingContext2D, t: number, short: boolean) {
  ctx.clearRect(-340, -310, 680, 540);
  const halo = (x: number, y: number, size: number, opacity: number) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, size);
    g.addColorStop(0, `rgba(190,198,255,${opacity})`);
    g.addColorStop(.26, `rgba(122,130,255,${opacity * .44})`);
    g.addColorStop(1, "rgba(82,63,213,0)");
    ctx.fillStyle = g;
    ctx.fillRect(x-size, y-size, 2*size, 2*size);
  };
  const ring = (radius: number, from = -Math.PI / 2, length = tau) => {
    ctx.beginPath();
    ctx.arc(0,0,radius, from, from + length);
    ctx.stroke();
  };
  const progress = short ? 1 : out((t - 1) / 1.2);
  const visible = short ? 1 : unit((t - 2.58) / 1.3);
  const sweep = short ? unit(t / .75) : unit((t - 4) / .8);
  const radius = 140 * progress;
  const light = ctx.createLinearGradient(-90,-90,90,90);
  light.addColorStop(0, "#caadff");
  light.addColorStop(.5, "#727fff");
  light.addColorStop(1, "#81caff");
  ctx.save();
  if (!short && t < 1.6) {
    ctx.globalAlpha = unit(t * 2) * (1 - unit((t - 1) / .6));
    halo(0,0,54, .7);
    ctx.beginPath();
    ctx.arc(0,0,2,0,tau); ctx.fillStyle = "#f6eeff"; ctx.fill();
  }
  ctx.globalAlpha = progress;
  if (progress > 0) {
    halo(0,0,212,.1);
    ctx.lineWidth = 1.25; ctx.strokeStyle = light;
    ctx.shadowBlur = 14; ctx.shadowColor = "#7972fc";
    ring(radius, -Math.PI / 2, progress * tau);
    ctx.shadowBlur = 0;
    ctx.lineWidth = .7;
    ctx.strokeStyle = "rgba(192,202,255,.23)";
    ring(radius + 7, .24, 2.03); ring(radius + 7, 3.38, 2.03);
    ctx.setLineDash([1,7]);
    ring(radius + 15, .12, 5.85);
    ctx.setLineDash([]);
    for (let i = 0; i < 4; i++) {
      ctx.rotate(Math.PI/2);
      ctx.fillStyle = "#d8d7ff";
      ctx.fillRect(-1.5,radius-1.5,3,3);
    }
  }
  if (!short && t >= 1 && t < 3.78) {
    for (const p of dust) {
      const expansion = out((t-1-p.lag)/(1.5-p.lag));
      const returnToRing = unit((t-2.5-p.lag)/1.0) ** 2;
      const distance = p.reach * expansion * (1-returnToRing) + 32 * returnToRing;
      const theta = p.a + .14 * expansion - .6 * returnToRing;
      const x = Math.cos(theta) * distance;
      const y = Math.sin(theta) * distance;
      ctx.globalAlpha = p.shine * unit(expansion * 5) * (1 - .7 * expansion + returnToRing) * (1 - unit((returnToRing-.7)/.3));
      if (ctx.globalAlpha < .01) continue;
      halo(x,y,p.r*6,.46);
      ctx.beginPath();
      ctx.arc(x,y,p.r,0,tau); ctx.fillStyle = "#e1e6ff"; ctx.fill();
    }
  }
  if (visible > 0) {
    ctx.globalAlpha = visible;
    halo(0,0,138,.16);
    ctx.save();
    ctx.beginPath(); ctx.rect(-70, -62, 140*visible, 124); ctx.clip();
    // 对应原片定版 N 的两条斜柱和中间色带，先描边，再填色。
    const pieces = [
      [-62,46,-47,-32,-28,-46,-16,-46,-31,46],
      [5,46,30,-46,62,-46,47,32,29,46],
      [-28,-46,1,-46,29,46,0,46],
    ];
    pieces.forEach((coords, index) => {
      ctx.beginPath();
      for (let i=0; i<coords.length; i+=2) ctx.lineTo(coords[i]!,coords[i+1]!);
      ctx.closePath();
      ctx.strokeStyle = "#cfd8ff"; ctx.lineWidth = 1;
      ctx.stroke();
      ctx.globalAlpha = out((visible-.38)/.62);
      ctx.fillStyle = index === 2 ? light : "#f0f2ff";
      ctx.fill(); ctx.globalAlpha = visible;
    });
    ctx.restore();
  }
  if (sweep > 0 && sweep < 1) {
    const a = -.75 * Math.PI + sweep * tau;
    ctx.shadowBlur = 15; ctx.shadowColor = "#899dff";
    ctx.strokeStyle = light; ctx.lineWidth = 2.8;
    for (let i = 0; i < 36; i++) {
      ctx.globalAlpha = (1-i/36) * Math.sin(Math.PI * sweep);
      ring(140, a-i*.042,.046);
    }
    ctx.globalAlpha = Math.sin(Math.PI * sweep);
    halo(140*Math.cos(a),140*Math.sin(a),35,.94);
  }
  ctx.restore();
}

export function AbyssBoot({ short }: { short: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    const dpr = Math.min(window.devicePixelRatio, 2);
    el.width = 680*dpr; el.height = 540*dpr;
    ctx.setTransform(dpr,0,0,dpr,340*dpr,310*dpr);
    const start = performance.now();
    let raf: number;
    const frame = (now: number) => {
      const t = (now-start)/1000;
      draw(ctx,t,short);
      if (t < (short ? .78 : 4.83)) raf = requestAnimationFrame(frame);
    };
    frame(start);
    return () => cancelAnimationFrame(raf);
  }, [short]);
  return <div className="abyss-intro" aria-hidden="true">
    <canvas ref={canvas} />
    <div className="abyss-title"><strong>{copy.app.name}</strong><span>{copy.app.tagline}</span></div>
  </div>;
}
