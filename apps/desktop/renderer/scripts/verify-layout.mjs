#!/usr/bin/env node
// NEXUSCORE_THEME_EVIDENCE 指向仓库外。可选 NEXUSCORE_AXE 指向本地 axe.min.js。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { testDesktop } from "./_theme-browser.mjs";

const out = path.resolve(process.env.NEXUSCORE_THEME_EVIDENCE);
const skin = process.env.NEXUSCORE_THEME || "plain";
const audit = process.env.NEXUSCORE_AXE;
const report = {};
const failures = new Set();
const seed = (cli) => {
  cli("theme", "set", skin);
  cli("preference", "set", "appearance", "--value", JSON.stringify({ bootMode: "off" }));
  const s = cli("session", "create", "--harness", "mock", "--title", "Release notes").session;
  cli("session", "send", s.id, "--wait", "Review the keyboard shortcuts before release.");
  cli("team", "create", "--name", "Design review", "--parent-session", s.id,
    "--lead-name", "Alex", "--lead-harness", "mock", "--member", JSON.stringify({ name: "Robin", harness_id: "mock" }));
  cli("mission", "create", "--title", "Accessibility review", "--purpose", "Check keyboard navigation", "--objective", "Verify all workspaces");
  console.log("Seeded disposable data using CLI and the offline mock harness");
};

function geometry() {
  const layout = [];
  for (const e of document.querySelectorAll(".host-workbench *")) {
    if (!e.clientWidth || !e.clientHeight || !(e instanceof HTMLElement) || e.matches("textarea,input,select,option,pre,code,.sr-only")) continue;
    if (e.scrollWidth > e.clientWidth + 1 && e.textContent.trim()) {
      layout.push([e.tagName + "." + e.className, e.scrollWidth - e.clientWidth, e.textContent.slice(0, 55)]);
    }
    if (e.scrollHeight > e.clientHeight + 1 && getComputedStyle(e).overflowY === "hidden" && e.textContent.trim()) {
      layout.push(["Y " + e.tagName + "." + e.className, e.scrollHeight - e.clientHeight, e.textContent.slice(0, 55)]);
    }
  }
  return layout;
}
await testDesktop(async ({ browser: b }) => {
  if (await b.eval("!!document.querySelector('.theme-boot')")) await b.key("Escape");
  await b.wait("!document.querySelector('.theme-boot')");
  const shot = async (id) => {
    await delay(skin === "plain" ? 260 : 530);
    await b.settle();
    await b.shot(path.join(out, id + ".png"));
    const layout = await b.eval("(" + geometry + ")()");
    const result = { layout };
    for (const line of layout) failures.add(line[0]);
    if (audit) {
      if (!await b.eval("typeof axe !== 'undefined'")) await b.eval(fs.readFileSync(audit, "utf8") + "\ntrue");
      const contrast = await b.eval(`axe.run(document.querySelector(".host-workbench"), {
        runOnly: ["color-contrast"], iframes:false
      }).then(x => ({ pass: x.passes[0]?.nodes.length ?? 0, incomplete: x.incomplete.flatMap(y => y.nodes.map(n => [n.target, n.failureSummary])),
        failed: x.violations.flatMap(y => y.nodes.map(n => [n.target, n.failureSummary])) }))`);
      if (contrast.failed.length) failures.add("contrast");
      result.contrast = contrast;
    }
    if (skin === "plain") {
      assert.deepEqual(await b.frame("[document.getAnimations().length,document.querySelectorAll('canvas').length]"), [0, 0]);
      const loops = await b.eval("document.getAnimations().filter(a=>a.effect.getTiming().iterations===Infinity).map(a=>a.animationName)");
      if (loops.length) throw new Error("Unexpected idle animation: " + loops);
    }
    report[id] = result;
    fs.writeFileSync(path.join(out, "layout.json"), JSON.stringify(report, null, 2));
    console.log(id, layout.length, "layout warnings", result.contrast ? "contrast failures " + result.contrast.failed.length : "");
  };
  const pages = async (locale, scheme, width) => {
    await b.viewport(width);
    const id = [skin, scheme, locale, width].join("-") + "-";
    await b.click('[data-ws="desk"]');
    await b.click('[data-desk="overview"]');
    await shot(id + "overview");
    await b.click('[data-desk="inbox"]');
    await shot(id + "inbox");
    await b.click(".session-item");
    await b.wait("document.querySelector('.session-view')");
    assert.ok(await b.eval("document.querySelector('.session-view').clientHeight > 360"), "Session has no usable height");
    assert.ok(await b.eval("document.querySelector('.timeline-wrap').clientHeight > 130"), "Message timeline too short");
    assert.equal(await b.eval(`Array.from(document.querySelectorAll(".ct5-strip-select")).every(s => {
      const sample = document.createElement("span");
      sample.style.cssText = "position:fixed;visibility:hidden;white-space:pre";
      sample.style.font = getComputedStyle(s).font;
      sample.textContent = s.selectedOptions[0]?.textContent;
      document.body.append(sample);
      const size = sample.getBoundingClientRect().width;
      sample.remove();
      return size + 22 < s.clientWidth;
    })`), true, "Select truncates the active option");
    await shot(id + "sessions");
    await b.click(".team-item");
    await b.wait("document.querySelector('.team-workspace')");
    await shot(id + "team");
    for (const ws of ["missions", "memory", "evolution", "settings"]) {
      await b.click('[data-ws="' + ws + '"]');
      await b.wait('document.getElementById("workspace-' + ws + '")');
      if (ws === "settings") {
        await b.click("#m5-tab-ui-pack");
        await b.wait("document.querySelectorAll('[data-theme-id]').length===3");
      }
      await shot(id + ws);
    }
  };
  capture: for (const scheme of skin === "plain" ? ["light", "dark"] : ["dark"]) {
    await b.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
    await b.wait(`document.documentElement.dataset.theme==="${scheme}"`);
    for (const locale of ["zh-CN", "en"]) {
      if (await b.eval("document.documentElement.lang") !== locale) {
        await b.click('[data-locale="' + locale + '"]');
        await b.wait(`document.documentElement.lang==="${locale}"`);
      }
      for (const width of [1280, 1440]) {
        await pages(locale, scheme, width);
        if (process.env.NEXUSCORE_QUICK) break capture;
      }
    }
  }
  assert.deepEqual(b.errors, []);
  assert.deepEqual([...failures], [], "Review layout.json");
  console.log("PASS", Object.keys(report).length, "screens, no HTTP or JS errors");
}, { setup: seed });
