#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { testDesktop } from "./_theme-browser.mjs";

const out = path.resolve(process.env.NEXUSCORE_THEME_EVIDENCE);
const skin = process.env.NEXUSCORE_THEME || "abyss";
const setup = cli => {
  cli("theme", "set", skin);
  cli("preference","set","appearance","--value",'{"bootMode":"off","soundEnabled":false}');
};
export async function waitFrame(b, expression, timeout = 3000) {
  const end = Date.now() + timeout;
  do {
    if (await b.frame("Boolean(" + expression + ")")) return;
    await delay(24);
  } while (Date.now() < end);
  throw new Error("Missing in sandbox: " + expression);
}
async function starfield(b) {
  const layers = `Array.from(document.querySelectorAll('.abyss-stars'), e => e.getBoundingClientRect().left)`;
  const first = await b.frame(`[performance.now(),${layers}]`);
  await delay(1250);
  const last = await b.frame(`[performance.now(),${layers}]`);
  assert.equal(first[1].length, 3);
  const speed = first[1].map((x,i) => Math.round((x-last[1][i])*1000/(last[0]-first[0])));
  assert.ok(speed.every((s,i) => Math.abs(s - [4,9,16][i]) <= 1));
  const clouds = `Array.from(document.querySelectorAll('.abyss-nebula'), e => e.getBoundingClientRect().left)`;
  const before = await b.frame(clouds);
  assert.equal(before.length, 2);
  for (const [x,y] of [[20,50],[700,490],[1375,876]]) await b.send("Input.dispatchMouseEvent", { type:"mouseMoved", x, y });
  const after = await b.frame(clouds);
  assert.ok(before.every((x,i) => Math.abs(x-after[i]) <= 3), "Unexpected cloud displacement");
  console.log("PASS  3 layers px/s", speed, "cloud left edges after cross-window input", before, "→", after);
  if (!process.env.NEXUSCORE_METEOR_TIMING) return;
  await b.frame(`window.observed=[];
    new MutationObserver(() => {
      const count=document.querySelectorAll(".abyss-meteor").length;
      if(count>0)observed.push([performance.now(),count]);
    }).observe(document.querySelector(".abyss-sky"),{childList:true});true`);
  const intervals = [];
  for (let i=0; i<2; i++) {
    const expected = await b.frame("Number(document.querySelector('.abyss-sky').dataset.nextMeteorMs)");
    assert.ok(expected>=25000 && expected<=40000);
    const elapsed = await b.frame("performance.now()-(observed.at(-1)?.[0]||0)");
    await delay(Math.max(0,expected - elapsed - 350));
    await waitFrame(b, "observed.length>" + i, 4000);
    await b.shot(path.join(out, "meteor-" + (i+1) + ".png"));
    const marks = await b.frame("observed");
    const measured = Math.round(marks[i][0] - (marks[i-1]?.[0] ?? 0));
    intervals.push({expected, measured, simultaneous: marks[i][1]});
    assert.ok(measured >= 25000 && measured <= 40000);
    assert.ok(Math.abs(measured - expected) < (i ? 250 : 1500));
    assert.equal(marks[i][1], 1);
    await waitFrame(b, "!document.querySelector('.abyss-meteor')", 1500);
  }
  console.log("PASS  two real meteor intervals (ms), V8 seed 7319", intervals);
  fs.writeFileSync(path.join(out, "meteor-intervals.json"),JSON.stringify(intervals,null,2));
}

await testDesktop(async ({browser:b}) => {
  fs.mkdirSync(out,{recursive:true});
  if (skin === "abyss") await starfield(b);
  const staticSky = "document.documentElement.dataset.renderMode==='static'";
  const checkLevel = async (n,mode) => {
    await b.click('[data-motion-level="' + n + '"]');
    await waitFrame(b,`NexusUI.getContext().host.motionIntensity===${n} && document.documentElement.dataset.renderMode==='${mode}'`);
  };
  await b.eval(`window.switchLog=[];
    new MutationObserver(records => {
      for (const r of records) {
        const n=r.target;
        switchLog.push([n.dataset.transition||"done",performance.now(),n.getAnimations().map(a=>a.effect.getTiming().duration)]);
      }
    }).observe(document.documentElement,{attributes:true,subtree:true,attributeFilter:["data-transition"]});true`);
  await b.click('[data-ws="settings"]');
  if (skin !== "plain") {
    const effect = skin === "abyss" ? ".route-warp" : ".route-scan";
    await b.wait(`document.querySelector("${effect}")`);
    await delay(65);
    await b.shot(path.join(out, "transition.png"));
    await b.wait("!document.querySelector('.route-effect')");
    const history = await b.eval("switchLog");
    assert.deepEqual(history.map(e=>e[0]),["exit","enter","done"]);
    assert.deepEqual(history.slice(0,2).map(e=>e[2][0]),skin==="abyss"?[150,170]:[120,160]);
    console.log("PASS  live route animations", history);
  }
  await b.click("#m5-tab-ui-pack");
  await b.wait("document.querySelectorAll('[data-theme-id]').length===3");
  await b.settle();
  if (skin !== "plain") {
    if (skin === "abyss") {
      await b.click("[data-meteors]");
      await b.wait("!document.querySelector('[data-meteors]').checked");
      await waitFrame(b,"!NexusUI.getContext().host.meteors && !document.querySelector('.abyss-sky').dataset.nextMeteorMs");
      await b.click("[data-meteors]");
      await waitFrame(b,"document.querySelector('.abyss-sky').dataset.nextMeteorMs");
    }
    await checkLevel(0,"static");
    await checkLevel(1,"low");
    await checkLevel(2,"full");
    await checkLevel(3,"full");
    await b.click("[data-power-saver]");
    await waitFrame(b,"NexusUI.getContext().host.powerSaver && document.documentElement.dataset.renderMode==='low'");
    if (skin === "abyss") assert.deepEqual(await b.frame(`[document.querySelectorAll('.abyss-stars').length, document.querySelector('.abyss-stars').dataset.speed, document.querySelectorAll('.abyss-nebula,.abyss-meteor').length, !!document.querySelector('.abyss-sky').dataset.nextMeteorMs]`), [1,"2",0,false]);
    await b.click("[data-power-saver]");
    await waitFrame(b,"!NexusUI.getContext().host.powerSaver");
    console.log("PASS  0/1/2/3, power saver and return to full");
  }
  await b.send("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]});
  await b.wait("document.documentElement.dataset.reduceMotion==='true'");
  await waitFrame(b,"NexusUI.getContext().host.reduceMotion && NexusUI.getContext().host.motionIntensity===0");
  if (skin !== "plain") await waitFrame(b,staticSky);
  assert.deepEqual(await b.frame("[document.getAnimations().length,document.querySelectorAll('canvas,.abyss-stars,.abyss-nebula,.abyss-meteor').length]"),[0,0]);
  await b.click('[data-ws="desk"]');
  await b.wait("document.querySelector('#workspace-desk') && !document.querySelector('[data-transition]')");
  await b.settle();
  await b.shot(path.join(out, "reduced.png"));
  assert.equal(await b.eval("document.querySelectorAll('.route-effect, .theme-boot').length"),0);
  await b.send("Emulation.setEmulatedMedia",{features:[]});
  await b.key("5",2); await b.key("4",2); await b.key("6",2);
  await b.wait("document.querySelector('#workspace-settings') && !document.querySelector('[data-transition],.route-effect')");
  await delay(450);
  assert.equal(await b.eval("!!document.querySelector('#workspace-settings')"),true);
  assert.deepEqual(b.errors, []);
  console.log("PASS  OS reduced motion forces static, rapid route changes keep last choice");
}, { setup, flags: ["--js-flags=--random-seed=7319"] });
