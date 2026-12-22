#!/usr/bin/env node
// Linux 上的可选音频验证。前台进程独占一个临时 PulseAudio 空接收器。
// 只录制临时回环，绝不访问桌面上的默认音频服务或麦克风。
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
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
const base = fs.mkdtempSync(path.join(os.tmpdir(), "nxc-pulse-"));
const socket = path.join(base,"audio");
const sink = "nexus_test";
const modules = process.env.NEXUSCORE_PULSE_MODULES;
const serverEnv = { ...process.env, HOME:base, XDG_RUNTIME_DIR:base, PULSE_RUNTIME_PATH:base,
  PULSE_STATE_PATH:base, PULSE_SERVER:"unix:"+socket };
const service = spawn("pulseaudio", [
  "--daemonize=no","--exit-idle-time=-1","--use-pid-file=no","--disable-shm=yes","--log-level=error",
  "--realtime=no","--high-priority=no","-n", ...(modules?["-p",modules]:[]),
  "-L","module-native-protocol-unix socket="+socket+" auth-cookie-enabled=0 auth-anonymous=1",
  "-L","module-null-sink sink_name="+sink+" rate=48000 channels=2",
],{env:serverEnv,stdio:["ignore","ignore","inherit"]});
let serviceError = null;
service.on("error", (err) => { serviceError = err; });
const result = {};
let closeRecorder;
async function close(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited=once(child,"exit");
  child.kill("SIGTERM");
  await exited;
}
async function capture(key) {
  const blocks=[];
  const recorder = spawn("parec",["--device="+sink+".monitor","--rate=48000","--format=s16le",
    "--channels=2","--raw","--latency-msec=30"],{env:serverEnv,stdio:["ignore","pipe","inherit"]});
  recorder.stdout.on("data",data=>blocks.push(data));
  closeRecorder=()=>close(recorder);
  for (let i=0;!blocks.length;i++) {
    if (i>100 || recorder.exitCode!==null) throw new Error("No monitor data");
    await delay(50);
  }
  blocks.length=0;
  return async () => {
    await delay(520);
    await close(recorder);
    closeRecorder=undefined;
    const pcm=Buffer.concat(blocks);
    const samples = new Int16Array(pcm.buffer,pcm.byteOffset,pcm.byteLength/2);
    let peak=0, sum=0, above=0;
    for (const sample of samples) {
      peak=Math.max(peak,Math.abs(sample));
      sum+=sample**2;
      if(Math.abs(sample)>16) above++;
    }
    const db = n=>n?Math.round(200*Math.log10(n/32768))/10:null;
    const wave = { samples:samples.length, peak, dBFS:db(peak), rmsDBFS:db(Math.sqrt(sum/samples.length)), above };
    result[key] = wave;
    console.log(key,JSON.stringify(wave));
    fs.writeFileSync(path.join(out,"levels.json"),JSON.stringify(result,null,2));
    execFileSync("ffmpeg",["-v","error","-y","-nostdin","-f","s16le","-ar","48000","-ac","2","-i","pipe:0",path.join(out,key+".wav")],{input:pcm});
    assert.ok(samples.length>12000);
    assert.ok(peak<32767,"Clipping: "+key);
    if(key==="muted") assert.equal(peak,0);
    else assert.ok(peak>32 && above>60,"No audio output: "+key);
  };
}

try {
  for(let i=0;!fs.existsSync(socket);i++){
    if(serviceError || i>120 || service.exitCode!==null)throw new Error("PulseAudio failed" + (serviceError ? ": " + serviceError.message : ""));
    await delay(30);
  }
  process.env.PULSE_SERVER=serverEnv.PULSE_SERVER;
  let end;
  const beforeOpen = async b => {
    await observeMedia(b);
    end = await capture("film");
  };
  await testDesktop(async ({browser:b})=>{
    await b.wait("!document.querySelector('.theme-boot')",20000);
    await end();
    const log=await b.eval("mediaLog.splice(0)");
    assert.equal(log.filter(e=>e.type==="playing"&&!e.muted).length,1);
    await b.click('[data-ws="settings"]');
    await b.click("#m5-tab-ui-pack");
    await b.click("[data-sound-settings] input[type=checkbox]");
    await delay(850);
    const keys = ["boot","click","hover","notify","success","error","tab-switch"];
    for(const key of keys){
      await b.eval("mediaLog.length=0");
      const finish=await capture(key);
      await b.frame(`NexusUI.playSound("${key}")`);
      await b.wait("mediaLog.some(e=>e.type==='ended')",4000);
      await finish();
    }
    await b.click("[data-sound-settings] [role=switch]");
    await delay(600);
    const finish=await capture("muted");
    for(const key of keys)await b.frame(`NexusUI.playSound("${key}")`);
    await delay(1300);
    await finish();
    assert.deepEqual(b.errors,[]);
    console.log("PASS  test browser with autoplay explicitly enabled → isolated monitor, seven sounds and silent control");
  },{beforeOpen,flags:["--autoplay-policy=no-user-gesture-required"]});
} finally {
  try { await closeRecorder?.(); } finally { await close(service); fs.rmSync(base,{force:true,recursive:true}); }
}
