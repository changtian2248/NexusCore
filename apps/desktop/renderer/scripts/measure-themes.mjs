#!/usr/bin/env node
// 前台 Linux 示例：taskset -c 0,1 node scripts/measure-themes.mjs
// 10 秒空闲 CPU（不用 rAF 探针），另录 10 秒 Performance 轨迹和 rAF 节拍。
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { testDesktop } from "./_theme-browser.mjs";

const out = path.resolve(process.env.NEXUSCORE_THEME_EVIDENCE);
const skin = process.env.NEXUSCORE_THEME || "plain";
// auto 用真实的双核亲和性触发自动降级，不勾选省电。
const tier = process.env.NEXUSCORE_TIER || "B";
const saver = tier !== "A" && tier !== "auto";
const setup = (cli) => {
  cli("theme", "set", skin);
  cli("preference", "set", "appearance", "--value", JSON.stringify({ bootMode: "off", powerSaver: saver }));
};
const round = n => Math.round(n * 100) / 100;
const sample = async (target) => {
  const metrics = await target.send("Performance.getMetrics");
  return Object.fromEntries(metrics.metrics.map(m => [m.name, m.value]));
};
async function profile(browser) {
  const { webSocketDebuggerUrl } = await (await fetch(browser.cdpUrl + "/json/version")).json();
  const socket = new WebSocket(webSocketDebuggerUrl);
  await once(socket, "open");
  let id = 0;
  const get = async (method) => {
    const received = once(socket, "message");
    socket.send(JSON.stringify({ method, id: ++id }));
    const [message] = await received;
    const reply = JSON.parse(message.data);
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  };
  try {
    const { gpu } = await get("SystemInfo.getInfo");
    const renderer = gpu.auxAttributes?.glRenderer ?? gpu.devices?.[0]?.deviceString;
    await browser.send("Performance.enable");
    const begin = await sample(browser);
    const before = (await get("SystemInfo.getProcessInfo")).processInfo;
    const start = performance.now();
    await delay(10000);
    const after = (await get("SystemInfo.getProcessInfo")).processInfo;
    const seconds = (performance.now() - start) / 1000;
    const end = await sample(browser);
    const cpu = {};
    for (const proc of after) {
      const match = before.find(item => item.id === proc.id);
      if (match) cpu[proc.type] = (cpu[proc.type] ?? 0) + (proc.cpuTime - match.cpuTime) * 100 / seconds;
    }
    const total = Object.values(cpu).reduce((sum, n) => sum + n, 0);
    return {
      renderer, seconds: round(seconds), browserCpuPercentOneCore: round(total),
      cpu: Object.fromEntries(Object.entries(cpu).map(([k,v]) => [k,round(v)])),
      pageTaskPercent: round((end.TaskDuration - begin.TaskDuration) * 100 / seconds),
      pageLayouts: end.LayoutCount - begin.LayoutCount, styleRecalculations: end.RecalcStyleCount - begin.RecalcStyleCount,
    };
  } finally { socket.close(); }
}
async function trace(browser) {
  const events = [];
  const remove = browser.on("Tracing.dataCollected", ({value}) => events.push(...value));
  const complete = new Promise(resolve => browser.on("Tracing.tracingComplete", resolve));
  await browser.send("Tracing.start", {
    categories: "devtools.timeline,disabled-by-default-devtools.timeline.frame,blink.user_timing",
    transferMode: "ReportEvents",
  });
  // 静态页面在 Chromium 中会降低空 rAF 频率。仅在这一段添加可见标记，
  // 每帧提交一次位移，测有画面变化时的合成能力，不把探针计入空闲 CPU。
  const sample = await browser.eval(`new Promise(resolve => {
    const marker = document.createElement("i");
    marker.style.cssText = "position:fixed;z-index:9999;left:0;top:0;background:var(--accent);width:6px;height:6px;will-change:transform";
    document.body.appendChild(marker);
    const times = [];
    const frame = t => {
      times.push(t);
      marker.style.transform = "translateX(" + ((t - times[0])/10) + "px)";
      if (t - times[0] < 10000) requestAnimationFrame(frame);
      else { marker.remove(); resolve(times); }
    };
    requestAnimationFrame(frame);
  })`);
  await browser.send("Tracing.end");
  await complete;
  remove();
  fs.writeFileSync(path.join(out, "trace.json.gz"), gzipSync(JSON.stringify({ traceEvents: events })));
  const span = (sample.at(-1) - sample[0]) / 1000;
  const gaps = sample.slice(1).map((n,i) => n - sample[i]).sort((a,b) => a-b);
  const perSecond = Array.from({length:10}, (_,i) => sample.filter(t => Math.floor((t - sample[0])/1000) === i).length);
  return { marker: "6px transform", samples: sample.length, seconds: round(span), pageRafHz: round((sample.length-1)/span),
    minOneSecondHz: Math.min(...perSecond), p95Ms: round(gaps[Math.floor(.95*gaps.length)]), maxMs: round(gaps.at(-1)),
    timelineDrawFrames: events.filter(e => e.name === "DrawFrame").length,
  };
}
await testDesktop(async ({ browser: b }) => {
  fs.mkdirSync(out, {recursive:true});
  await b.wait("!document.querySelector('.theme-boot')");
  await delay(2000);
  const info = {
    skin, saver, width: await b.eval("innerWidth"), height: await b.eval("innerHeight"),
    browser: (await b.send("Browser.getVersion")).product,
    hardwareConcurrency: await b.frame("navigator.hardwareConcurrency"),
    background: await b.frame(`({ canvas:document.querySelectorAll("canvas").length,
      animations:document.getAnimations().length, mode:document.documentElement.dataset.renderMode })`),
  };
  const idle = await profile(b);
  const cadence = await trace(b);
  const results = { ...info, idle, cadence };
  // 独立于 CPU 和合成探针，旁听一条真实光轨的位置变化。
  if (skin === "ember") {
    results.signals = await b.frame(`new Promise(resolve => {
      const nodes = document.querySelectorAll(".ember-signal");
      const begin = performance.now();
      let changes = 0;
      const observer = new MutationObserver(() => changes++);
      observer.observe(nodes[0], { attributes: true, attributeFilter: ["style"] });
      setTimeout(() => {
        observer.disconnect();
        const seconds = (performance.now()-begin)/1000;
        resolve({ count:nodes.length, changes, seconds, updatesPerSecond:changes/seconds,
          spacing:document.querySelector(".ember-base").dataset.spacing });
      },5000);
    })`);
    results.pointerLayers = await b.eval("document.querySelectorAll('.ember-light canvas').length");
  }
  console.log(JSON.stringify(results, null, 2));
  fs.writeFileSync(path.join(out, "metrics.json"), JSON.stringify(results, null, 2));
  await b.shot(path.join(out, "idle.png"));
  assert.deepEqual(b.errors, []);
  if (tier === "auto") assert.ok(info.hardwareConcurrency <= 2, "Bind the browser to two CPUs for automatic mode");
  if (saver || tier === "auto") {
    if (skin === "ember") {
      assert.equal(info.background.mode,"low");
      assert.equal(results.signals.count,3);
      assert.equal(results.signals.spacing,"48");
      assert.equal(results.pointerLayers,0);
      assert.ok(results.signals.updatesPerSecond > 0 && results.signals.updatesPerSecond <= 30);
    }
    assert.ok(idle.browserCpuPercentOneCore <= 8, "Above the 8% single-core idle CPU target");
    assert.ok(cadence.minOneSecondHz >= 30, "Page rAF cadence below 30 Hz");
  }
}, { setup });
