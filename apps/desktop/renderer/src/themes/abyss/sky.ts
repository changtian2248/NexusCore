import type { Motion } from "../runtime.js";

export const TILE = 1000;
export const layers = [
  { count: 80, size: 1, speed: 4 },
  { count: 50, size: 1.5, speed: 9 },
  { count: 25, size: 2, speed: 16 },
] as const;
export function skyMode(motion: Motion, cores: number) {
  if (motion.reduceMotion || !motion.motionIntensity) return "static";
  return motion.powerSaver || cores <= 2 || motion.motionIntensity === 1 ? "low" : "full";
}

export function starRandom(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}
export const meteorDelay = (random = Math.random) => 25000 + Math.floor(random() * 15001);

function starTile(layer: typeof layers[number], depth: number) {
  const canvas = document.createElement("canvas");
  const scale = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = canvas.height = TILE * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  ctx.scale(scale, scale);
  const random = starRandom(7319 + depth * 367);
  for (let i = 0; i < layer.count; i++) {
    const x = 10 + random() * (TILE - 20);
    const y = 10 + random() * (TILE - 20);
    const r = (layer.size + random()) / 2;
    const a = .25 + random() * .5 + depth * .06;
    if (depth > 0 && i % 3 === 0) {
      const halo = ctx.createRadialGradient(x, y, 0, x, y, 6 * r);
      halo.addColorStop(0, "rgba(160,171,255,.33)");
      halo.addColorStop(.38, "rgba(140,155,255,.12)");
      halo.addColorStop(1, "rgba(106,122,255,0)");
      ctx.fillStyle = halo;
      ctx.fillRect(x - 6 * r, y - 6 * r, 12 * r, 12 * r);
    }
    if (depth === 2 && i % 5 === 0) {
      ctx.fillStyle = "rgba(184,195,255,.36)";
      ctx.fillRect(x - 5, y - .35, 10, .7);
      ctx.fillRect(x - .35, y - 6, .7, 12);
    }
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 2 * Math.PI);
    ctx.fillStyle = i % 4 === 0 ? `rgba(193,164,255,${a})` : `rgba(219,232,255,${a})`;
    ctx.fill();
  }
  return canvas.toDataURL();
}

// 以 1/8 尺度生成一次雾化贴图。合成时移动成品，不让软件渲染器每帧模糊两块大图。
function cloudTile(type: string): string {
  const tile = document.createElement("canvas");
  tile.width = 180; tile.height = 140;
  const ctx = tile.getContext("2d");
  if (!ctx) return "";
  const indigo = type === "indigo";
  const hue = indigo ? "81,85,255" : "201,96,255";
  if ("filter" in ctx && typeof ctx.filter === "string") {
    ctx.filter = "blur(" + (indigo ? 140 / 8 : 164 / 8) + "px)";
    ctx.fillStyle = "rgb(" + hue + ")";
  } else {
    const halo = ctx.createRadialGradient(90,70,0,90,70,70);
    halo.addColorStop(0, "rgba(" + hue + ",.9)");
    halo.addColorStop(1, "rgba(" + hue + ",0)");
    ctx.fillStyle = halo;
  }
  ctx.beginPath();
  ctx.ellipse(90,70,54,28,0,0,Math.PI * 2);
  ctx.fill();
  return tile.toDataURL();
}

function meteors(sky: HTMLElement) {
  let timer: number | undefined;
  let star: HTMLElement | undefined;
  const schedule = () => {
    clearTimeout(timer);
    if (document.hidden) return;
    const delay = meteorDelay();
    sky.dataset["nextMeteorMs"] = String(delay);
    timer = window.setTimeout(() => {
      star?.remove();
      star = document.createElement("i");
      star.className = "abyss-meteor";
      star.style.left = (40 + Math.random() * 50) + "%";
      star.style.top = (Math.random() * 42) + "%";
      star.addEventListener("animationend", () => star?.remove(), { once: true });
      sky.append(star);
      schedule();
    }, delay);
  };
  schedule();
  document.addEventListener("visibilitychange", schedule);
  return () => {
    clearTimeout(timer);
    star?.remove();
    document.removeEventListener("visibilitychange", schedule);
  };
}

/** 每层只绘制一次星图。没有指针监听，不会从工作台接收交互信息。 */
export function renderSky(motion: Motion): () => void {
  const mode = skyMode(motion, navigator.hardwareConcurrency);
  const root = document.documentElement;
  root.dataset["renderMode"] = mode;
  const sky = document.createElement("div");
  sky.className = "abyss-sky";
  document.body.append(sky);
  const cleanups: (() => void)[] = [];
  if (mode === "full") {
    const clouds: HTMLElement[] = [];
    for (const type of ["indigo", "violet"]) {
      const cloud = document.createElement("div");
      cloud.className = "abyss-nebula is-" + type;
      cloud.style.backgroundImage = `url("${cloudTile(type)}")`;
      sky.append(cloud);
      clouds.push(cloud);
    }
    // 星云 93/106 秒一圈。只在位移积累到整像素且真正变化时更新，避免重采样整屏透明渐变。
    const start = performance.now();
    const lastCloud = clouds.map(() => "");
    const wander = setInterval(() => {
      if (document.hidden) return;
      const now = performance.now() - start;
      clouds.forEach((cloud, i) => {
        const angle = now / (i ? 93000 : 106000) * Math.PI * 2;
        const next = `translate(${Math.round(-65 * Math.sin(angle))}px, ${Math.round(42 * (1-Math.cos(angle)))}px)`;
        if (next !== lastCloud[i]) {
          lastCloud[i] = next;
          cloud.style.transform = next;
        }
      });
    }, 500);
    cleanups.push(() => clearInterval(wander));
    if (motion.meteors !== false) cleanups.push(meteors(sky));
  }
  if (mode !== "static") {
    const sprites: { el: HTMLElement; speed: number; lastX: number }[] = [];
    for (const [i, layer] of layers.entries()) {
      if (i && mode === "low") break;
      const el = document.createElement("div");
      el.className = "abyss-stars";
      el.style.backgroundImage = `url("${starTile(layer, i)}")`;
      el.style.backgroundSize = TILE + "px " + TILE + "px";
      el.style.right = -TILE + "px";
      sky.append(el);
      const speed = mode === "full" ? layer.speed : layer.speed / 2;
      el.dataset["speed"] = String(speed);
      sprites.push({ el, speed, lastX: -1 });
    }
    // 合并三层的合成请求。位移量按真实时钟算，不用回调次数累加；
    // 最快的一层每移动一个物理像素才需提交下一帧，较慢层坐标未变时跳过 style 写入。
    const start = performance.now();
    const scale = Math.min(2, Math.max(1, window.devicePixelRatio));
    const tick = 1000 / (sprites.at(-1)!.speed * scale);
    let timer: number;
    const drift = () => {
      if (document.hidden) return;
      const elapsed = performance.now() - start;
      for (const sprite of sprites) {
        const x = Math.round(elapsed * sprite.speed * scale / 1000) / scale % TILE;
        if (x !== sprite.lastX) {
          sprite.lastX = x;
          sprite.el.style.transform = `translateX(-${x}px)`;
        }
      }
      timer = window.setTimeout(drift, tick - elapsed % tick + 1);
    };
    const visibility = () => { clearTimeout(timer); drift(); };
    drift();
    document.addEventListener("visibilitychange", visibility);
    cleanups.push(() => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
    });
  }
  return () => {
    cleanups.forEach(stop => stop());
    sky.remove();
    delete root.dataset["renderMode"];
  };
}
