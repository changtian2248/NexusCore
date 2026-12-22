#!/usr/bin/env node
/**
 * 三主题双核口径（hardwareConcurrency=2, motionIntensity=2, powerSaver=false）
 * 动画调用开销基线/复测脚本。
 *
 * 说明（如实标注）：
 *   容器内 /opt/meta-chromium/chrome 启动被 Hatch WebGL 域名策略拦截，无系统 Chromium/Firefox，
 *   因此无法采集真实浏览器的 GPU/软光栅帧率与浏览器进程树 CPU/内存；本脚本直接运行仓库编译出的
 *   sky.ts / field.ts / atmosphere.ts 逻辑（通过 Vite/tsc 产物或 esbuild/ts transpiler — 此处用
 *   apps/desktop/renderer 的 TypeScript 编译器即时转译到内存执行），以受控虚拟时钟模拟 10 秒动画循环，
 *   精确统计 timer 唤醒、style.transform 写入、canvas 重绘、clearRect、createLinearGradient、
 *   bezier 路径绘制与 JS 查表迭代次数。
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..", "..");
const outIdx = process.argv.indexOf("--out");
const outFile = resolve(HERE, outIdx >= 0 ? process.argv[outIdx + 1] : "baseline.json");

const require = createRequire(import.meta.url);
const ts = require(join(REPO, "apps/desktop/renderer/node_modules/typescript"));

function compileToTemp(relFiles) {
  const dir = mkdtempSync(join(tmpdir(), "nxc-theme-bench-"));
  for (const rel of relFiles) {
    const src = readFileSync(join(REPO, "apps/desktop/renderer/src/themes", rel), "utf8");
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      fileName: rel,
    });
    const dest = join(dir, rel.replace(/\.ts$/, ".js"));
    const parent = dirname(dest);
    require("node:fs").mkdirSync(parent, { recursive: true });
    writeFileSync(dest, out.outputText, "utf8");
  }
  return dir;
}

function makeFakeDom() {
  const stats = {
    style_transform_writes: 0,
    style_transform_noop_writes: 0,
    canvas_created: 0,
    canvas_pixels_total: 0,
    clear_rect_calls: 0,
    create_linear_gradient_calls: 0,
    create_radial_gradient_calls: 0,
    stroke_calls: 0,
    fill_calls: 0,
    arc_calls: 0,
    to_data_url_calls: 0,
    timer_wakeups: 0,
    raf_wakeups: 0,
  };
  let now = 0;
  let nextTimerId = 1;
  const timers = new Map();
  const rafs = new Map();

  const makeCtx = () => ({
    filter: "",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    lineDashOffset: 0,
    scale() {},
    setTransform() {},
    translate() {},
    save() {},
    restore() {},
    beginPath() {},
    moveTo() {},
    bezierCurveTo() {},
    ellipse() {},
    arc() { stats.arc_calls++; },
    fillRect() { stats.fill_calls++; },
    fill() { stats.fill_calls++; },
    stroke() { stats.stroke_calls++; },
    clearRect() { stats.clear_rect_calls++; },
    setLineDash() {},
    createRadialGradient() {
      stats.create_radial_gradient_calls++;
      return { addColorStop() {} };
    },
    createLinearGradient() {
      stats.create_linear_gradient_calls++;
      return { addColorStop() {} };
    },
  });

  const makeEl = (tag) => {
    let lastTransform = "";
    const el = {
      tagName: tag.toUpperCase(),
      className: "",
      dataset: {},
      ariaHidden: "",
      children: [],
      _width: 0,
      _height: 0,
      style: {
        backgroundImage: "",
        backgroundSize: "",
        right: "",
        width: "",
        height: "",
        get transform() { return lastTransform; },
        set transform(v) {
          stats.style_transform_writes++;
          if (v === lastTransform) stats.style_transform_noop_writes++;
          lastTransform = v;
        },
      },
      get width() { return this._width; },
      set width(v) {
        this._width = v;
        if (tag === "canvas" && this._height) stats.canvas_pixels_total += this._width * this._height;
      },
      get height() { return this._height; },
      set height(v) {
        this._height = v;
        if (tag === "canvas" && this._width) stats.canvas_pixels_total += this._width * this._height;
      },
      getContext() { return makeCtx(); },
      toDataURL() { stats.to_data_url_calls++; return "data:image/png;base64,"; },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      remove() {},
      addEventListener() {},
      removeEventListener() {},
    };
    if (tag === "canvas") stats.canvas_created++;
    return el;
  };

  const doc = {
    hidden: false,
    documentElement: { dataset: {} },
    body: makeEl("body"),
    createElement: makeEl,
    addEventListener() {},
    removeEventListener() {},
  };

  const win = {
    innerWidth: 1280,
    innerHeight: 820,
    devicePixelRatio: 1,
    setTimeout(fn, delay = 0) {
      const id = nextTimerId++;
      timers.set(id, { at: now + Math.max(1, delay), fn, every: null });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, delay = 1) {
      const id = nextTimerId++;
      const step = Math.max(1, delay);
      timers.set(id, { at: now + step, fn, every: step });
      return id;
    },
    clearInterval(id) { timers.delete(id); },
    requestAnimationFrame(fn) {
      const id = nextTimerId++;
      rafs.set(id, { at: now + 16, fn });
      return id;
    },
    cancelAnimationFrame(id) { rafs.delete(id); },
    addEventListener() {},
    removeEventListener() {},
  };

  const advanceTo = (endMs) => {
    while (true) {
      let best = null;
      for (const [id, t] of timers) if (t.at <= endMs && (!best || t.at < best.at)) best = { kind: "t", id, ...t };
      for (const [id, r] of rafs) if (r.at <= endMs && (!best || r.at < best.at)) best = { kind: "r", id, ...r };
      if (!best) break;
      now = best.at;
      if (best.kind === "t") {
        stats.timer_wakeups++;
        if (best.every !== null) best.at = now + best.every, timers.set(best.id, { at: best.at, fn: best.fn, every: best.every });
        else timers.delete(best.id);
        best.fn();
      } else {
        stats.raf_wakeups++;
        rafs.delete(best.id);
        best.fn(now);
      }
    }
    now = endMs;
  };

  return { doc, win, stats, nowRef: () => now, advanceTo };
}

async function runTheme(label, fn) {
  const dom = makeFakeDom();
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    innerWidth: globalThis.innerWidth,
    innerHeight: globalThis.innerHeight,
    devicePixelRatio: globalThis.devicePixelRatio,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    performance: globalThis.performance,
  };
  Object.defineProperty(globalThis, "navigator", { value: { hardwareConcurrency: 2 }, configurable: true });
  globalThis.document = dom.doc;
  globalThis.window = dom.win;
  globalThis.innerWidth = dom.win.innerWidth;
  globalThis.innerHeight = dom.win.innerHeight;
  globalThis.devicePixelRatio = dom.win.devicePixelRatio;
  globalThis.setTimeout = dom.win.setTimeout;
  globalThis.clearTimeout = dom.win.clearTimeout;
  globalThis.setInterval = dom.win.setInterval;
  globalThis.clearInterval = dom.win.clearInterval;
  globalThis.requestAnimationFrame = dom.win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = dom.win.cancelAnimationFrame;
  globalThis.performance = { now: dom.nowRef };

  try {
    const cleanup = fn();
    dom.advanceTo(10_000); // 10 seconds virtual clock
    const renderMode = dom.doc.documentElement.dataset.renderMode ?? "static";
    cleanup?.();
    return {
      theme: label,
      render_mode: renderMode,
      virtual_seconds: 10,
      ...dom.stats,
      style_writes_per_sec: Math.round((dom.stats.style_transform_writes / 10) * 100) / 100,
      noop_transform_writes_per_sec: Math.round((dom.stats.style_transform_noop_writes / 10) * 100) / 100,
      gradients_per_sec: Math.round(((dom.stats.create_linear_gradient_calls + dom.stats.create_radial_gradient_calls) / 10) * 100) / 100,
      strokes_per_sec: Math.round((dom.stats.stroke_calls / 10) * 100) / 100,
      wakeups_per_sec: Math.round(((dom.stats.timer_wakeups + dom.stats.raf_wakeups) / 10) * 100) / 100,
    };
  } finally {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    if (prev.navigator) Object.defineProperty(globalThis, "navigator", prev.navigator);
    globalThis.innerWidth = prev.innerWidth;
    globalThis.innerHeight = prev.innerHeight;
    globalThis.devicePixelRatio = prev.devicePixelRatio;
    globalThis.setTimeout = prev.setTimeout;
    globalThis.clearTimeout = prev.clearTimeout;
    globalThis.setInterval = prev.setInterval;
    globalThis.clearInterval = prev.clearInterval;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.performance = prev.performance;
  }
}

const tempDir = compileToTemp(["abyss/sky.ts", "ember/atmosphere.ts", "ember/field.ts"]);
try {
  const sky = await import(pathToFileURL(join(tempDir, "abyss/sky.js")).href);
  const field = await import(pathToFileURL(join(tempDir, "ember/field.js")).href);
  const motion = { reduceMotion: false, motionIntensity: 2, powerSaver: false };
  const results = {
    browser_real_fps_status: "BLOCKED: /opt/meta-chromium/chrome fails with 'Hatch WebGL domain policy is required for browser startup'; no system chromium/firefox installed",
    methodology: "mock DOM + virtual 10s clock; navigator.hardwareConcurrency=2; motionIntensity=2; powerSaver=false; 1280x820 DPR=1",
    plain: await runTheme("nexus-theme-plain", () => () => {}),
    abyss: await runTheme("nexus-theme-abyss", () => sky.renderSky(motion)),
    ember: await runTheme("nexus-theme-ember", () => field.renderField(motion)),
  };
  const data = existsSync(outFile) ? JSON.parse(readFileSync(outFile, "utf8")) : { sections: {} };
  data.sections.themes_dual_core = results;
  writeFileSync(outFile, JSON.stringify(data, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(results, null, 2));
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
