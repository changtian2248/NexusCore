#!/usr/bin/env node
// 生产网关上的 Ember 验收。只改变测试浏览器的时区与窗口大小，记录真实画布与合成帧。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { testDesktop } from "./_theme-browser.mjs";

const out = path.resolve(process.env.NEXUSCORE_THEME_EVIDENCE);
const setup = cli => cli("preference","set","appearance","--value",'{"bootMode":"off","soundEnabled":false}');
const save = (name, data) => fs.writeFileSync(path.join(out,name+".json"), JSON.stringify(data,null,2));
const move = (b,x,y) => b.send("Input.dispatchMouseEvent", { type:"mouseMoved",x,y });
const inspect = b => b.frame(`(() => {
  const layer=document.querySelector(".ember-field");
  return {
    mode:document.documentElement.dataset.renderMode, time:layer?.dataset.time,
    speed:Number(layer?.dataset.speed), opacity:Number(layer?.dataset.opacity), hour:new Date().getHours(),
    spacing:document.querySelector(".ember-base")?.dataset.spacing,
    periods:Array.from(document.querySelectorAll(".ember-signal"),c=>Number(c.dataset.period)),
    pixels:document.querySelector(".ember-base")?.getContext("2d").getImageData(1080,123,1,1).data.join(",")
  };
})()`);
async function readCycle(b) {
  const seconds = await b.eval(`(async () => {
    const node = document.querySelector(".ember-words-x");
    const sample = () => [performance.now(), node.getBoundingClientRect().left];
    const [t0, x0] = sample();
    await new Promise(resolve => setTimeout(resolve,1800));
    const [t1, x1] = sample();
    const span = node.getBoundingClientRect().width / 2;
    const distance = (x0 - x1 + span) % span;
    return (t1-t0)*span/distance/1000;
  })()`);
  console.log("Horizontal code band cycle, seconds (estimated)",seconds.toFixed(2));
  return seconds;
}
async function dayParts(b) {
  const data = {};
  const hour = await b.eval("new Date().getUTCHours()");
  for (const [key, target, alpha] of [["dawn",6,.06],["dusk",19,.08],["night",2,.04],["day",12,.10]]) {
    const offset = ((target-hour+36)%24)-12;
    const timezoneId = offset===0 ? "UTC" : "Etc/GMT"+(offset>0?"-":"+")+Math.abs(offset);
    await b.send("Emulation.setTimezoneOverride",{timezoneId});
    if (b.frameSession && await b.frame("new Date().getHours()")!==target) {
      await b.send("Emulation.setTimezoneOverride",{timezoneId},10000,b.frameSession);
    }
    await b.viewport(key==="night" || key==="dawn" ? 1439 : 1440);
    await delay(240);
    const result = await inspect(b);
    console.log("Local",key,"→",result.time,result.hour,result.opacity,result.speed,"RGB",result.pixels);
    assert.equal(result.time,key);
    assert.ok(Math.abs(result.opacity-alpha)<1e-6);
    assert.equal(result.speed,key==="night"?.6:1);
    assert.equal(result.periods.length,8);
    assert.ok(result.periods.every(t=>t>=3500 && t<=6000));
    assert.equal(result.spacing,"28");
    if (key==="day" || key==="night") {
      result.cycle = await readCycle(b);
      assert.ok(Math.abs(result.cycle*result.speed-40)<6);
    }
    data[key] = result;
    await b.shot(path.join(out,key+".png"));
  }
  assert.equal(new Set(Object.values(data).map(d=>d.pixels)).size,4);
  save("times",data);
}
async function pointer(b) {
  await b.wait("document.querySelector('.ember-halo')");
  const bands = await b.eval(`(() => {
    const q = s=>document.querySelector(s).getBoundingClientRect();
    return [q(".sidebar").right, q(".ct5-workspace-bar").bottom, q(".ember-row").top, q(".ember-row").height, q(".ember-column").left, q(".ember-column").width];
  })()`);
  assert.deepEqual(bands.slice(2),[Math.round(bands[1]),48,Math.round(bands[0])+2,14]);
  await move(b,450,360);
  await delay(750);
  console.log("Code bands",bands);
  await b.eval(`window.track=[];
    addEventListener("pointermove",e=>{
      const began=performance.now();
      const read=()=>{
        const halo=document.querySelector(".ember-halo"), r=halo.getBoundingClientRect();
        track.push({ms:performance.now()-began,x:r.left+r.width/2,y:r.top+r.height/2,alpha:Number(halo.style.opacity)});
        if(performance.now()-began<1060)requestAnimationFrame(read);
      };
      requestAnimationFrame(read);
    },{once:true});true`);
  await move(b,1162,798);
  await delay(1150);
  const points=await b.eval("track");
  save("pointer",points);
  const first = points[0], last = points.at(-1);
  const nearest = points.reduce((a,c)=>Math.abs(c.ms-120)<Math.abs(a.ms-120)?c:a);
  console.log("Pointer follow", first, nearest, last);
  assert.ok(first.x<850 && nearest.x>675 && nearest.x<1080);
  assert.ok(Math.abs(last.x-1162)<1 && Math.abs(last.y-798)<1);
  const light = await b.eval(`(() => {
    const dots=document.querySelector(".ember-dots"), glow=document.querySelector(".ember-halo");
    const point = (c,x,y) => Array.from(c.getContext("2d").getImageData(x,y,1,1).data);
    const r=dots.getBoundingClientRect();
    return { radius:glow.width/2,blend:getComputedStyle(glow).mixBlendMode,peak:point(glow,260,260),
      grid:[0,112,224].map(d=>point(dots,1162+d-r.left,798-r.top)) };
  })()`);
  console.log("Pointer pixels",light);
  save("pixels",light);
  assert.equal(light.radius,260);
  assert.equal(light.blend,"screen");
  assert.ok(Math.abs(light.peak[3]-46)<3 && light.grid[0][3]>124 && light.grid[1][3]<85 && light.grid[2][3]===0);
  await b.shot(path.join(out,"pointer.png"));
  await b.wait("document.querySelector('.ember-halo').hidden",4500);
}
async function captureScan(b) {
  const frames=[];
  const stop = b.on("Page.screencastFrame", ({ data,sessionId,metadata }) => {
    frames.push({ data, timestamp:metadata.timestamp });
    void b.send("Page.screencastFrameAck",{sessionId});
  });
  await b.send("Page.startScreencast",{format:"jpeg",quality:95,maxWidth:1440,maxHeight:900,everyNthFrame:1});
  await delay(120);
  await b.eval(`window.record=[];
    const start=performance.now();
    function inspect(){
      const n=document.querySelector(".route-scan");
      if(n){
        const style=getComputedStyle(n, "::before");
        record.push({ms:performance.now()-start,at:performance.timeOrigin+performance.now(),transform:style.transform,
          opacity:Number(style.opacity),size:[n.offsetTop,n.offsetWidth,n.offsetHeight],fragments:[...n.children].map(c=>[c.textContent,c.style.animationDuration,getComputedStyle(c).opacity])});
      }
      if(performance.now()-start<1000) requestAnimationFrame(inspect);
    }
    requestAnimationFrame(inspect);true`);
  await b.key("6",2);
  await b.wait("document.querySelector('#workspace-settings') && !document.querySelector('.route-effect')");
  await delay(420);
  await b.send("Page.stopScreencast");
  stop();
  const records=await b.eval("record");
  fs.mkdirSync(path.join(out,"scan"),{recursive:true});
  frames.forEach(({data},i)=>fs.writeFileSync(path.join(out,"scan",String(i).padStart(3,"0")+".jpg"),Buffer.from(data,"base64")));
  save("scan",{records,timestamps:frames.map(f=>f.timestamp)});
  console.log("Captured",frames.length,"frames,",records.length,"scan samples",records.map(r=>r.transform).slice(0,8));
  assert.ok(frames.length>=3 && records.some(r=>r.opacity>.5));
  assert.ok(records.every(r=>r.fragments.length>=3 && r.fragments.length<=5 && r.fragments.every(([,ms])=>parseFloat(ms)>=60 && parseFloat(ms)<=90)));
}
async function levels(b) {
  await b.click("#m5-tab-ui-pack");
  const data={};
  for (const [id,count,size] of [[1,0,0],[2,8,260],[3,12,340],[0,0,0],[3,12,340]]) {
    await b.click('[data-motion-level="'+id+'"]');
    await delay(250);
    const result = await inspect(b);
    const light = await b.eval("document.querySelector('.ember-halo')?.offsetWidth || parseFloat(document.querySelector('.ember-halo')?.style.width || '0')");
    assert.equal(result.periods.length,count);
    assert.equal(light,size*2);
    if (id<2) assert.equal(await b.eval("document.querySelectorAll('.ember-light canvas').length"),0);
    data[id] = {result, light};
  }
  await b.key("1",2);
  await b.wait("document.querySelector('.desk-head') && !document.querySelector('.route-effect')");
  await move(b,1106,742);
  await delay(720);
  await b.shot(path.join(out,"vivid.png"));
  save("levels",data);
  console.log("PASS  level 0/1/2/3 at 4 cores, vivid 12 tracks and 340px radius");
}
await testDesktop(async ({browser:b})=>{
  await dayParts(b);
  await pointer(b);
  await captureScan(b);
  await levels(b);
  assert.deepEqual(b.errors,[]);
},{setup});
