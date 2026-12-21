#!/usr/bin/env node
// 第六阶段 A12/A14/A15 真验收 + A16/A18 零成本探针。
// mcode/DSH/Hermes 走 MiniMax 真链路（产品正门）；Codex 拉官方目录；agy 跑登录探针。没登录任何账号。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import http from "node:http";
import { spawn as nodeSpawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROBE_ENV = process.env.NEXUSCORE_PROBE_ENV ?? join(homedir(), "workspace/nexuscore/probe-env-a2");
const EVIDENCE = join(ROOT, "docs/evidence/stage6-adapters");
const BASE_URL = "https://api.minimaxi.com/anthropic";
const MODEL = "MiniMax-M3.1-Flash";
const SECRET_FILE = join(homedir(), ".nexuscore-secrets/minimax.env");
const KEY = readFileSync(SECRET_FILE, "utf8").split("\n").map((l) => l.match(/^\s*(?:export\s+)?MINIMAX_API_KEY\s*=\s*(.*)\s*$/)).find(Boolean)?.[1].replace(/^["']|["']$/g, "");
if (!KEY) throw new Error("密钥文件里没有 MINIMAX_API_KEY");
for (const k of Object.keys(process.env)) if (k.startsWith("ANTHROPIC_") || k.startsWith("MINIMAX_")) delete process.env[k];
process.env.DISABLE_TELEMETRY = "1";
process.env.DISABLE_AUTOUPDATER = "1";
process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";

// 这台云机的出网代理带认证，产品明确不支持把带密码的代理 URL 存进库
// （checkUrl 当场拒，这是对的，半截记在报告里）。测试侧起一个只活
// 本次运行的 loopback CONNECT 转发，供应商配的是无认证的本地代理——
// 产品链路（供应商代理 → 子进程 env）照样真跑，密码不进库不进证据。
async function localProxyForwarder() {
  const upstream = process.env.https_proxy || process.env.HTTPS_PROXY;
  if (!upstream) return { url: null, close: () => undefined };
  const u = new URL(upstream);
  if (!u.username) return { url: upstream, close: () => undefined };
  const auth = Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64");
  const server = net.createServer((client) => {
    let buf = Buffer.alloc(0);
    client.once("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const head = buf.toString("latin1");
      const m = head.match(/^CONNECT ([^ ]+) HTTP\/1\.[01]\r\n/);
      if (!m) { client.destroy(); return; }
      const upstreamSocket = net.connect(Number(u.port), u.hostname, () => {
        upstreamSocket.write(`CONNECT ${m[1]} HTTP/1.1\r\nHost: ${m[1]}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
      });
      let upBuf = Buffer.alloc(0);
      const onData = (d) => {
        upBuf = Buffer.concat([upBuf, d]);
        const idx = upBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        upstreamSocket.off("data", onData);
        const status = upBuf.toString("latin1", 0, idx).split("\r\n")[0];
        if (!/ 200 /.test(status)) { client.destroy(); upstreamSocket.destroy(); return; }
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        const rest = upBuf.subarray(idx + 4);
        if (rest.length) client.write(rest);
        const clientRest = buf.subarray(head.indexOf("\r\n\r\n") + 4);
        if (clientRest.length) upstreamSocket.write(clientRest);
        client.pipe(upstreamSocket); upstreamSocket.pipe(client);
      };
      upstreamSocket.on("data", onData);
      upstreamSocket.on("error", () => client.destroy());
      client.on("error", () => upstreamSocket.destroy());
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
const forwarder = await localProxyForwarder();



const { createApp } = await import(join(ROOT, "apps/server/dist/app.js"));
const { McodeAdapter } = await import(join(ROOT, "apps/server/dist/adapters/mcode.js"));
const { DshAdapter } = await import(join(ROOT, "apps/server/dist/adapters/dsh.js"));
const { HermesAdapter } = await import(join(ROOT, "apps/server/dist/adapters/hermes.js"));
const { CodexAdapter } = await import(join(ROOT, "apps/server/dist/adapters/codex.js"));
const { AntigravityAdapter } = await import(join(ROOT, "apps/server/dist/adapters/antigravity.js"));
const dir = process.env.STAGE6_DIR ?? mkdtempSync(join(tmpdir(), "nexuscore-stage6-"));
mkdirSync(dir,{recursive:true});
const home=join(dir,"home"); mkdirSync(home,{recursive:true});
// 槽位/入口登记：和安装中心落盘的形状一致
mkdirSync(join(dir,"harness/mcode"),{recursive:true});
writeFileSync(join(dir,"harness/mcode/config.json"),JSON.stringify({root:join(PROBE_ENV,"installs/mcode-full")}));
mkdirSync(join(dir,"harness/dsh"),{recursive:true});
writeFileSync(join(dir,"harness/dsh/slots.json"),JSON.stringify({slots:[{id:"rc5",root:join(PROBE_ENV,"installs/dsh-0.2.2-rc.5"),dsh_home:join(dir,"harness/dsh/home-rc5"),default_profile:"headless"}]}));
mkdirSync(join(dir,"harness/hermes"),{recursive:true});
writeFileSync(join(dir,"harness/hermes/config.json"),JSON.stringify({exe:join(PROBE_ENV,"installs/hermes-user-home/.local/bin/hermes")}));
const adapters=()=>[
 new McodeAdapter({dataDir:dir,homeDir:home,isolatedDataDir:join(dir,"harness/mcode/home")}),
 new DshAdapter({dataDir:dir,homeDir:home}),
 new HermesAdapter({dataDir:dir,homeDir:join(PROBE_ENV,"installs/hermes-user-home")}),
 new CodexAdapter({dataDir:dir,homeDir:home,exePath:join(PROBE_ENV,"installs/codex/node_modules/.bin/codex"),isolatedHome:join(dir,"harness/codex/home")}),
 new AntigravityAdapter({dataDir:dir,homeDir:home,exePath:join(PROBE_ENV,"installs/antigravity/agy")}),
];
const open=()=>createApp({NEXUSCORE_DATA_DIR:dir,NEXUSCORE_PORT:"0",NEXUSCORE_AUTH_TOKEN:"stage6-real"},adapters(),{teams:{startWorker:false},missions:{startWorker:false},nxmAutomation:{startWorker:false},a4:{credentials:{backend:"passphrase_vault"}}});
let app=await open();
app.memoryTakeover.patchSettings({default_mode:"compat"});
app.credentials.initialize("stage6-throwaway-passphrase");
const steps=[];
const mkProvider=(name,protocol,url)=>{const p=app.providers.createProvider({name,protocol,base_url:url,auth_type:"api_key",default_model:MODEL,...(forwarder.url?{request_overrides:{proxy:forwarder.url}}:{}),models:[{id:MODEL,label:MODEL,source:"user_entered",context_tokens:512000,max_output_tokens:16384,multimodal:null,efforts:["low","medium","high","max"]}]});app.providers.importProviderCredential(p.id,{kind:"env_file",path:SECRET_FILE,variable:"MINIMAX_API_KEY"});return p};
const anth=mkProvider("MiniMax Anthropic","anthropic_compat","https://api.minimaxi.com/anthropic");
const oai=mkProvider("MiniMax OpenAI","openai_compat","https://api.minimaxi.com/v1");
async function httpCall(method,path,body){const a=app.server.app.server.address();const r=await fetch(`http://127.0.0.1:${a.port}${path}`,{method,headers:{authorization:"Bearer stage6-real","content-type":"application/json"},...(body?{body:JSON.stringify(body)}:{})});return{status:r.status,json:await r.json()}}
async function newSession(id,title,ws){const c=await httpCall("POST",`/api/v1/instances/${id}/sessions`,{title,workspace_path:ws});if(c.status!==201)throw new Error(`会话 ${c.status} ${JSON.stringify(c.json).slice(0,400)}`);return c.json.session}
async function runTurn(sid,prompt,{cancelAfterMs=null,timeoutMs=420000}={}){
 const turn=await app.runtime.postMessage(sid,prompt);const started=Date.now();let cancelled=false;
 while(Date.now()-started<timeoutMs){const row=app.store.getTurn(turn.turn_id);if(row&&!["running","waiting_approval"].includes(row.status))break;
  if(cancelAfterMs!==null&&!cancelled&&Date.now()-started>cancelAfterMs){cancelled=true;await app.runtime.cancel(sid)}
  const inbox=await httpCall("GET",`/api/v1/approvals?status=pending&session_id=${sid}`);
  for(const item of inbox.json.items??[])await httpCall("POST",`/api/v1/approvals/${item.id}/decide`,{decision:"allow_once",action_hash:item.action_hash,version:item.version,reason:null});
  await new Promise(r=>setTimeout(r,400))}
 const row=app.store.getTurn(turn.turn_id);const events=app.runtime.eventsPage(0,4000,sid).events.filter(e=>e.turn_id===turn.turn_id);
 return{turn_id:turn.turn_id,status:row.status,duration_ms:Date.now()-started,native_session_id:app.store.getSession(sid)?.harness_session_id??null,usage:row.usage_json?JSON.parse(row.usage_json):null,error:row.error_json?JSON.parse(row.error_json):null,text_deltas:events.filter(e=>e.type==="item.text.delta").length,tool_calls:events.filter(e=>e.type==="item.tool_call").map(e=>({tool:e.data.tool,input:e.data.input})),tool_results:events.filter(e=>e.type==="item.tool_result").length,warnings:events.filter(e=>e.type==="adapter.warning").map(e=>e.data),assistant_text:events.filter(e=>e.type==="item.text.delta").map(e=>e.data.delta??"").join("").slice(0,2000),assistant_chars:events.filter(e=>e.type==="item.text.delta").map(e=>e.data.delta??"").join("").length};
}
const ONLY=(process.env.STAGE6_ONLY??"mcode,dsh,hermes").split(",");
const results={};
for(const [name,harness,provider] of [["mcode","mcode",anth],["dsh","dsh",anth],["hermes","hermes",oai]]){
 if(!ONLY.includes(name))continue;
 const SECRET="暗号-"+Math.random().toString(36).slice(2,10).toUpperCase();
 const inst=app.providers.createInstance({name:`${name} · MiniMax`,harness,provider_id:provider.id,...(name==="dsh"?{slot:"rc5"}:{})});
 const ws=join(dir,`ws-${name}`);mkdirSync(ws,{recursive:true});
 writeFileSync(join(ws,"input.txt"),`这份文件里的暗号是 ${SECRET}，数字是 41。\n`);
 const s=await newSession(inst.id,`${name} 骨架`,ws);
 results[name]={session:s.id,ws,SECRET,instance:inst.id,home:inst.home_path};
 const bridge=name==="hermes"?"":`另外调用一次 nexuscore MCP 的状态工具（名字含 nexus_status），把回来的 harness 名写进报告。`;
 const c1=await runTurn(s.id,`授权测试，临时沙箱。请用工具读 input.txt，再用工具把 output.txt 写成一行：暗号原样 + 空格 + 文件里的数字加一的结果。${bridge}最后简短报告，不要派子代理。`);
 steps.push({step:`${name}_first`,...c1,output_file:existsSync(join(ws,"output.txt"))?readFileSync(join(ws,"output.txt"),"utf8").slice(0,200):null,secret:SECRET});
 console.log(name,"first",c1.status,c1.error?.message?.slice(0,300),c1.tool_calls.map(t=>t.tool),steps.at(-1).output_file);
 if(c1.status!=="succeeded")continue;
 const c2=await runTurn(s.id,"不用工具。只回答：上一轮文件里的暗号是什么？原样给出。");
 steps.push({step:`${name}_resume`,...c2,secret_in_reply:c2.assistant_text.includes(SECRET),native_stable:c1.native_session_id===c2.native_session_id});
 console.log(name,"resume",c2.status,steps.at(-1).secret_in_reply,c2.native_session_id);
 if(name==="dsh"){
  const c3=await runTurn(s.id,"不用工具。输出一段至少 12000 个汉字的连续文本（可以重复讲红石电路），最后单独一行写 LONG-END-"+SECRET.slice(3)+"。必须真的写够长。",{timeoutMs:600000});
  steps.push({step:"dsh_long_answer",...c3,tail_reached:c3.assistant_text.includes("LONG-END")||c3.assistant_chars>8000});
  console.log("dsh long",c3.status,c3.assistant_chars);
 }
 const c4=await runTurn(s.id,"请用 shell/bash 工具运行 sleep 60，跑完再报告。不要提前结束。",{cancelAfterMs:15000,timeoutMs:180000});
 steps.push({step:`${name}_cancel`,...c4}); console.log(name,"cancel",c4.status,c4.duration_ms);
}
// Codex 官方目录（零成本）+ agy 登录探针
const codex=adapters()[3]; const catalog=await codex.official_model_catalog();
steps.push({step:"codex_official_catalog",count:catalog.entries.length,first:catalog.entries.slice(0,5),unavailable_reason:catalog.unavailable_reason});
console.log("codex catalog",catalog.entries.length,catalog.entries[0]);
const {spawnSync}=await import("node:child_process");
const agyHome=join(dir,"agy-home");mkdirSync(agyHome,{recursive:true});
const agy=spawnSync(join(PROBE_ENV,"installs/antigravity/agy"),["login","--status"],{env:{PATH:process.env.PATH,HOME:agyHome},encoding:"utf8",timeout:30000});
steps.push({step:"agy_login_status",code:agy.status,stdout:(agy.stdout??"").slice(0,300),stderr:(agy.stderr??"").slice(0,300)});
const cx=spawnSync(join(PROBE_ENV,"installs/codex/node_modules/.bin/codex"),["login","status"],{env:{PATH:process.env.PATH,HOME:home,CODEX_HOME:join(dir,"harness/codex/home")},encoding:"utf8",timeout:30000});
steps.push({step:"codex_login_status",code:cx.status,stdout:(cx.stdout??"").slice(0,300),stderr:(cx.stderr??"").slice(0,300)});
// 重启恢复
await app.close(); app=await open(); app.credentials.unlock("stage6-throwaway-passphrase");
for(const name of Object.keys(results)){
 const r=results[name]; const c=await runTurn(r.session,"服务端刚重启过。不用工具，只回答你还记得的暗号，原样给出。");
 steps.push({step:`restart_${name}`,...c,secret_in_reply:c.assistant_text.includes(r.SECRET)}); console.log("restart",name,c.status,steps.at(-1).secret_in_reply);
}
const receipts=app.store.db.prepare("SELECT entry,status,input_tokens,output_tokens,total_tokens,usage_source,model_actual,model_requested FROM usage_receipts ORDER BY created_at").all();
const bridgeAudit=(()=>{try{return app.store.db.prepare("SELECT harness,tool,result,transport FROM tool_bridge_audit").all()}catch{return[]}})();
const hits=[];const walk=(p)=>{for(const e of readdirSync(p,{withFileTypes:true})){const f=join(p,e.name);if(e.isSymbolicLink())continue;if(e.isDirectory())walk(f);else{try{if(readFileSync(f).includes(Buffer.from(KEY)))hits.push(f.replace(dir,"<data>"))}catch{}}}};
walk(dir);
const out={recorded_at:new Date().toISOString(),method:"真实付费调用 MiniMax 国内端点；全新数据目录，产品正门建供应商/实例/会话；没登录任何账号。mcode 0.8.9、DSH 0.2.2-rc.5、Hermes 官方安装、Codex 0.179.0 目录、agy 1.6.1 登录探针。",model:MODEL,steps,receipts,bridge_audit:bridgeAudit,total_output_tokens:receipts.reduce((a,r)=>a+(r.output_tokens??0),0),key_scan_hits:hits,data_dir:dir};
mkdirSync(EVIDENCE,{recursive:true});const ser=JSON.stringify(out,null,2);if(ser.includes(KEY))throw new Error("证据里有密钥");
writeFileSync(join(EVIDENCE,"stage6-real.json"),ser+"\n");
console.log(JSON.stringify({steps:steps.map(s=>({step:s.step,status:s.status,secret:s.secret_in_reply,tools:s.tool_calls?.map(t=>t.tool),err:s.error?.code,out:s.usage?.output_tokens,count:s.count,code:s.code,chars:s.assistant_chars})),total_output:out.total_output_tokens,receipts:receipts.length,bridge:bridgeAudit,key_hits:hits},null,2));
await app.close();forwarder.close();
console.log("dir",dir);
