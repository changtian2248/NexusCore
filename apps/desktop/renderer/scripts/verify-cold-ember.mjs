#!/usr/bin/env node
// 网关和本地服务都是生产实现。在 Chrome 加载与 Tauri 相同的首次窗口脚本。
// 服务延迟至播放结束后，验证定版、跳过和就绪探测。没有替换任何请求或媒体。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { testDesktop } from "./_theme-browser.mjs";
import { observeMedia } from "./_observe-media.mjs";

const evidenceDir = process.env.NEXUSCORE_THEME_EVIDENCE;
if (!evidenceDir) {
  console.error("Missing NEXUSCORE_THEME_EVIDENCE");
  process.exit(2);
}
const out = path.resolve(evidenceDir);
fs.mkdirSync(out, { recursive: true });
const beforeOpen = async b => {
  await b.send("Page.addScriptToEvaluateOnNewDocument", {
    source: fs.readFileSync(new URL("../../src-tauri/src/first-window.js", import.meta.url),"utf8"),
  });
  await observeMedia(b);
};
const beforeService = async b => {
  await b.wait("document.querySelector('.ember-film[data-state=playing]')");
  await b.wait("document.querySelector('video').currentTime > 3");
  await b.shot(path.join(out,"startup-without-service.png"));
  await b.wait("document.querySelector('.theme-hold') && document.querySelector('video')?.ended", 16500);
  await delay(3350);
  const status = await b.eval(`(() => {
    const media = document.querySelector(".ember-film");
    const img = media?.querySelector("img");
    return { state:media?.dataset.state, frame:img?.naturalWidth, opacity:img && getComputedStyle(img).opacity,
      plays:mediaLog.filter(e=>e.type==="playing").length, service:!!document.querySelector(".app-shell"), time:performance.now() };
  })()`);
  assert.equal(status.state,"hold");
  assert.equal(status.frame,1920);
  assert.equal(status.opacity,"1");
  assert.equal(status.service,false);
  assert.equal(status.plays,1);
  await b.shot(path.join(out,"hold.png"));
  console.log("PASS  single play, reached end and held at",status);
};
await testDesktop(async ({ browser:b, cli })=>{
  await b.wait("!document.querySelector('.theme-boot,.host-fatal')");
  await b.shot(path.join(out,"ready.png"));
  const log = await b.eval("mediaLog");
  const errors = b.errors;
  fs.writeFileSync(path.join(out, "startup.json"), JSON.stringify({ log,errors },null,2));
  assert.equal(log.filter(e=>e.type==="playing").length,1);
  assert.ok(errors.length && errors.every(e=>Array.isArray(e) && e[0]===502),JSON.stringify(errors));
  assert.ok(cli("preference","list").preferences.appearance.bootSeen.includes("ember"));
  console.log("PASS  recovered after",errors.length,"real 502 responses, workspace ready, did not replay, remembered intro");
},{beforeOpen, beforeService});
