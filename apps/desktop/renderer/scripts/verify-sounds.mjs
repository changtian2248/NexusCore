#!/usr/bin/env node
import assert from "node:assert/strict";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { testDesktop } from "./_theme-browser.mjs";
import { observeMedia } from "./_observe-media.mjs";

const skin = process.env.NEXUSCORE_THEME || "plain";
const out = process.env.NEXUSCORE_THEME_EVIDENCE;
const soundToggle = "[data-sound-settings] [role=switch]";
const keys = ["boot", "click", "hover", "notify", "success", "error", "tab-switch"];
const bound = skin === "plain" ? ["notify", "error"] : keys;
const setup = (cli) => {
  cli("theme", "set", skin);
  if (skin !== "plain") cli("preference", "set", "appearance", "--value", '{"bootMode":"off"}');
};
await testDesktop(async ({ browser: b, cli }) => {
  const focus = async (selector) => {
    for (let i = 0; i < 65; i++) {
      if (await b.eval(`document.activeElement.matches(${JSON.stringify(selector)})`)) {
        const style = await b.eval(`(() => {
          const s = getComputedStyle(document.activeElement);
          const r = document.activeElement.getBoundingClientRect();
          return [document.activeElement.matches(":focus-visible"),s.outlineStyle,parseFloat(s.outlineWidth),r.y,r.bottom,innerHeight]
        })()`);
        assert.ok(style[0] && style[1] !== "none" && style[2] >= 2 && style[3] >= 0 && style[4] <= style[5],
          "Missing focus ring: " + selector + " " + style);
        return;
      }
      await b.key("Tab");
    }
    throw new Error("Cannot reach " + selector);
  };
  const play = async (key) => {
    await b.frame(`NexusUI.playSound("${key}")`);
    await b.wait("mediaLog.some(e=>e.type==='ended')");
    const events = await b.eval("mediaLog.splice(0)");
    const played = events.filter(e => e.type === "playing");
    assert.equal(played.length, 1, JSON.stringify(events));
    const { volume, duration, muted, file } = played[0];
    const cap = key === "hover" ? .1 : ["tab-switch","click"].includes(key) ? .35 : .7;
    assert.equal(muted, false);
    assert.ok(volume > 0 && volume <= cap && duration > 0 && duration < 2);
    assert.ok(file.startsWith(key + "."));
    console.log("PASS ", key, "playing → ended", file, Math.round((events.find(e=>e.type==="ended")?.time ?? duration) * 1000) + "ms", "volume", volume.toFixed(3));
  };
  if (skin === "plain") {
    assert.equal(await b.eval("document.documentElement.dataset.density"), "compact");
    assert.equal(await b.eval("document.querySelectorAll('.theme-boot,video,canvas').length"), 0);
    assert.equal(await b.frame("NexusUI.getContext().host.soundEnabled"), false);
    for (const key of keys) await b.frame(`NexusUI.playSound("${key}")`);
    await delay(150);
    assert.deepEqual(await b.eval("mediaLog"), []);
    console.log("PASS  Plain opens without animation, compact, silent for seven events");
  }
  for (const [i, name] of ["desk", "sessions", "missions", "memory", "evolution", "settings"].entries()) {
    await b.key(String(i + 1), 2);
    await b.wait(`document.querySelector("#workspace-${name}")`);
    await delay(skin === "plain" ? 75 : 360);
  }
  await focus(".m5-tab");
  await b.key("End");
  await b.wait("document.querySelector('#m5-tab-ui-pack[aria-selected=true]')");
  await b.wait("document.querySelectorAll('[data-theme-id]').length === 3");
  await focus('[data-theme-id="nexus-theme-' + skin + '"]');
  if (out) await b.shot(path.join(out, "keyboard.png"));
  await focus(soundToggle);
  console.log("PASS  keyboard Ctrl+1…6, Tab, End, focus ring at theme and sound controls");
  if (skin === "plain") {
    await b.key(" ");
    await b.wait("document.querySelector('[data-sound-settings] [aria-checked=true]')");
    for (const key of keys.filter(key => !bound.includes(key))) await b.frame(`NexusUI.playSound("${key}")`);
  } else {
    await b.eval("mediaLog.length=0");
    await b.frame("NexusUI.playSound('hover')");
  }
  await delay(170);
  assert.equal(await b.eval("mediaLog.filter(e=>e.type==='play').length"), 0, "Silent events");
  if (skin !== "plain") await b.click("[data-sound-settings] input[type=checkbox]");
  await delay(250);
  await b.eval("mediaLog.length=0");
  for (const key of bound) await play(key);
  await b.click(soundToggle);
  await delay(300);
  await b.eval("mediaLog.length=0");
  for (const key of keys) await b.frame(`NexusUI.playSound("${key}")`);
  await delay(175);
  assert.deepEqual(await b.eval("mediaLog"), []);
  const stored = cli("preference", "list").preferences.appearance;
  assert.equal(skin === "plain" ? stored.plainSoundEnabled : stored.soundEnabled, false);
  assert.deepEqual(b.errors, []);
  console.log("PASS  persisted mute blocks all keys");
}, { setup, beforeOpen: observeMedia });
