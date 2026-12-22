#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { testDesktop } from "./_theme-browser.mjs";
import { observeMedia } from "./_observe-media.mjs";

const out = path.resolve(process.env.NEXUSCORE_THEME_EVIDENCE);
const skin = process.env.NEXUSCORE_THEME || "abyss";
const allowed = process.env.NEXUSCORE_AUTOPLAY === "allow";
const fullDuration = skin === "abyss" ? 6000 : 12000;
const shortDuration = skin === "abyss" ? 900 : 1200;
const setup = cli => cli("theme", "set", skin);
const beforeOpen = async (b) => {
  await observeMedia(b);
  await b.send("Page.addScriptToEvaluateOnNewDocument", {source:`
    if (window===top) {
      window.bootLog = [];
      new MutationObserver(() => {
        const intro = document.querySelector(".theme-boot");
        if (intro && !bootLog.length) bootLog.push({ variant: intro.dataset.variant, at:performance.now() });
        if (!intro && bootLog.length===1) bootLog.push({ at:performance.now() });
      }).observe(document,{childList:true,subtree:true});
    }`});
};
async function screenshotAt(b, ms, label) {
  if (skin === "ember") {
    // 以媒体时钟取样，软件解码的等待和截图开销不能算成影片内容。
    await b.wait(`document.querySelector(".ember-film video")?.currentTime >= ${ms/1000}`);
  } else {
    const left = await b.eval(`${ms}-(performance.now()-bootLog[0].at)`);
    if (left > 0) await delay(left);
  }
  await b.shot(path.join(out, label + ".png"));
}
async function verifyPlayback(b, short) {
  const variant = short ? "short" : "full";
  assert.equal(await b.eval("bootLog[0]?.variant"), variant);
  if (skin === "ember" && !short) assert.equal(await b.frame("document.documentElement.dataset.renderMode"), "static");
  if (short) await screenshotAt(b, 370, "short");
  else for (const ms of skin === "abyss" ? [650,1930,3140,3910,4600,5310,5790] : [650,2620,5930,8270,11400]) {
    await screenshotAt(b, ms, "full-" + ms);
  }
  await b.wait("bootLog.length===2", 19000);
  const log = await b.eval("({bootLog,mediaLog})");
  const elapsed = Math.round(log.bootLog[1].at - log.bootLog[0].at);
  fs.writeFileSync(path.join(out, variant + ".json"), JSON.stringify(log, null, 2));
  const { mediaLog } = log;
  const playing = mediaLog.filter(e => e.type === "playing");
  const rejected = mediaLog.some(e => e.type === "NotAllowedError");
  console.log(variant, elapsed + "ms", playing.map(e => e.file + (e.muted ? " (muted)" : "") + " at " + e.time.toFixed(2) + "s"), "policy denied", rejected);
  const target = short ? shortDuration : fullDuration;
  assert.ok(elapsed >= target - 120);
  if (skin !== "ember") assert.ok(elapsed < target + 1400);
  assert.ok(!allowed || playing.some(e => !e.muted && e.volume > 0), "No audible track at media element");
  assert.ok(playing.length || rejected);
  assert.ok(!mediaLog.some(e=>e.type==="error"), "Decode failed");
  if (skin === "ember") {
    const played = playing[0];
    assert.equal(played?.file, "Ember");
    assert.equal(played.width, 1920);
    assert.equal(played.startMs, short ? "10800" : "0");
    assert.ok(Math.abs(played.duration*1000 - target)<30);
    const ends = mediaLog.filter(e=>e.type==="ended");
    assert.equal(ends.length,1);
    const [end] = ends;
    const startupMs = Math.round(played.at-log.bootLog[0].at);
    const playbackMs = Math.round(end.at-played.at);
    const fadeMs = Math.round(log.bootLog[1].at-end.at);
    console.log("Ember", { startupMs, playbackMs, fadeMs, mediaSeconds:end.time,
      totalFrames:end.totalFrames, droppedFrames:end.droppedFrames, within1400msOverhead:elapsed < target+1400 });
    assert.ok(Math.abs(end.time*1000 - target)<30, "Video ended early");
    assert.ok(startupMs < 5000 && playbackMs >= target-120 && playbackMs < target*1.5+300, "Slow or truncated playback");
    assert.ok(fadeMs >= 360 && fadeMs < 1000, "Missing or stalled fade");
    const mode = await b.frame("navigator.hardwareConcurrency <= 2 ? 'low' : 'full'");
    assert.equal(await b.frame("document.documentElement.dataset.renderMode"),mode);
  }
  if (skin === "abyss" && playing.length) assert.equal(playing[0].file, short ? "boot.ogg" : "intro.ogg");
  assert.equal(await b.eval("!!document.querySelector('.host-workbench[inert]')"), false);
  assert.deepEqual(b.errors, []);
}
await testDesktop(async ({ browser: initial, restart, cli }) => {
  console.log("Startup policy", allowed ? "explicitly allowed for test browser" : "browser default");
  await verifyPlayback(initial, false);
  await delay(180);
  assert.ok(cli("preference","list").preferences.appearance.bootSeen.includes(skin));
  const b = await restart();
  await verifyPlayback(b, true);
  if (allowed) return;
  const settings = async mode => {
    await b.click('[data-ws="settings"]');
    await b.click("#m5-tab-ui-pack");
    await b.click('[data-boot-mode="' + mode + '"]');
    await delay(250);
    assert.equal(cli("preference","list").preferences.appearance.bootMode, mode);
  };
  const reload = async () => {
    const previous = await b.eval("performance.timeOrigin");
    await b.send("Page.reload", { ignoreCache:true });
    await b.wait(`performance.timeOrigin!==${previous} && document.querySelector('.app-shell[data-phase=ready]') && document.querySelector('.host-root[data-bridge-status=ready]') && !document.querySelector('.host-overlay')`);
  };
  await settings("always");
  for (const input of ["key", "pointer"]) {
    await reload();
    await b.wait("bootLog[0]?.variant==='full'");
    const before = performance.now();
    if (input === "key") await b.key("k",2);
    else await b.click(".theme-boot");
    await b.wait("!document.querySelector('.theme-boot')");
    const ms = Math.round(performance.now()-before);
    assert.ok(ms < 550, input + " skip delay " + ms);
    assert.equal(await b.eval("!!document.querySelector('dialog[open]')"), false);
    console.log("PASS ", input, "skip", ms+"ms", "no keyboard leak");
  }
  await settings("off");
  await reload();
  await delay(300);
  assert.deepEqual(await b.eval("bootLog"), []);
  assert.deepEqual(await b.eval("mediaLog"), []);
  assert.deepEqual(b.errors, []);
  console.log("PASS  startup disabled, no intro or media");
}, { setup, beforeOpen, flags: allowed ? ["--autoplay-policy=no-user-gesture-required"] : [] });
