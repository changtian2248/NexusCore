#!/usr/bin/env node
// 第六阶段真模型补验：MiniMax（Anthropic 兼容，国内端点）经
// Claude Code 官方二进制，一句愿景 intake 追问 → 确认契约（lead 是
// 谈契约那个会话本人）→ 手动唤醒周期（lead 自己派活）→ 反馈回流 →
// 盲审真跑。凭据从 env 文件直接导入加密库，明文不打印、不进证据、
// 结束后全目录扫。提示词短、预算小、周期少，省着用。
// 用法：先构建服务端，再 node scripts/tool-bridge/stage6-scheduling-real.mjs
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import http from "node:http";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROBE_ENV = process.env.NEXUSCORE_PROBE_ENV ?? join(homedir(), "workspace/nexuscore/probe-env-a2");
const EVIDENCE = join(ROOT, "docs/evidence/stage6-scheduling");
const BASE_URL = "https://api.minimaxi.com/anthropic";
const MODEL = "MiniMax-M3.1-Flash";
const SECRET_FILE = join(homedir(), ".nexuscore-secrets/minimax.env");

// 密钥只为两件事进本进程：脱敏扫描的针。注入走凭据库，不走这里。
const KEY = readFileSync(SECRET_FILE, "utf8")
  .split("\n").map((l) => l.match(/^\s*(?:export\s+)?MINIMAX_API_KEY\s*=\s*(.*)\s*$/))
  .find(Boolean)?.[1].replace(/^["']|["']$/g, "");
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

// 第二家：node scripts/tool-bridge/stage6-scheduling-real.mjs cc-haha
// cc-haha 只黑盒官方二进制（官方 .deb 的 Linux sidecar），没克隆没读源码。
const HARNESS = process.argv[2] ?? "claude-code";
if (!["claude-code", "cc-haha"].includes(HARNESS)) throw new Error("这条脚本只跑有工具桥且能用 MiniMax 实例凭据的家");
const dir = mkdtempSync(join(tmpdir(), "nexuscore-stage6-scheduling-"));
let adapter; let binaryNote;
if (HARNESS === "claude-code") {
  const { ClaudeCodeAdapter } = await import(join(ROOT, "apps/server/dist/adapters/claude-code.js"));
  const exe = join(PROBE_ENV, "installs/claude-code/node_modules/.bin/claude");
  if (!existsSync(exe)) throw new Error(`Claude 二进制不在 ${exe}`);
  adapter = new ClaudeCodeAdapter({ dataDir: dir, homeDir: join(dir, "home"), exePath: exe, isolatedConfigDir: join(dir, "claude-config") });
  binaryNote = "Claude Code 官方二进制";
} else {
  const { CcHahaAdapter } = await import(join(ROOT, "apps/server/dist/adapters/cc-haha.js"));
  const sidecar = join(PROBE_ENV, "installs/cc-haha/opt/Claude Code Haha/resources/app.asar.unpacked/src-tauri/binaries/claude-sidecar-x86_64-unknown-linux-gnu");
  if (!existsSync(sidecar)) throw new Error(`cc-haha sidecar 不在 ${sidecar}`);
  const ccHome = join(dir, "cc-home"); mkdirSync(ccHome, { recursive: true });
  // 适配器写死了 Windows sidecar 名；Linux 官方二进制软链过去（产品缺口另记）。
  symlinkSync(sidecar, join(ccHome, "claude-sidecar-x86_64-pc-windows-msvc.exe"));
  adapter = new CcHahaAdapter({ dataDir: dir, homeDir: join(dir, "home"), ccHome, isolatedConfigDir: join(dir, "harness/cc-haha/home") });
  binaryNote = "cc-haha v0.9.6 Linux sidecar（官方 .deb，纯黑盒）";
}
const app = await createApp(
  { NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "stage6-scheduling" },
  [adapter],
  {
    teams: { startWorker: false }, missions: { startWorker: false },
    nxmAutomation: { startWorker: false },
    a4: { credentials: { backend: "passphrase_vault" } },
  },
);

// 全新数据目录没跑过 canary，C10 严格闸会拦；这次验的是团队语义，
// 像用户逐家放宽那样显式切兼容并写进证据，不假装严格模式跑通的。
app.memoryTakeover.patchSettings({ default_mode: "compat" });
const steps = [{ step: "takeover_mode", mode: "compat", why: "全新目录无 canary 记录；接管证据在 docs/evidence/c10-takeover/" }];
app.credentials.initialize("stage6-scheduling-throwaway-passphrase");
const provider = app.providers.createProvider({
  name: "MiniMax 国内", protocol: "anthropic_compat", base_url: BASE_URL,
  auth_type: "api_key", default_model: MODEL,
  // 子进程环境是白名单的，服务端代理不会自动漏进去——这台云机出网要走
  // 代理，就按产品正门给供应商配代理（地址不进证据）。
  ...(forwarder.url ? { request_overrides: { proxy: forwarder.url } } : {}),
  models: [{ id: MODEL, label: MODEL, source: "user_entered", context_tokens: null, max_output_tokens: null, multimodal: null, efforts: [] }],
});
steps.push({ step: "create_provider", base_url: BASE_URL, credential_set: false });
const imported = app.providers.importProviderCredential(provider.id, {
  kind: "env_file", path: SECRET_FILE, variable: "MINIMAX_API_KEY",
});
steps.push({ step: "import_credential", set: imported.credential.set, backend: imported.credential.backend, warnings: imported.warnings });
const pool = app.providers.createQuotaPool("MiniMax 真测池", "缝合验证：收据要打池标签");
const instance = app.providers.createInstance({
  name: `${HARNESS} · MiniMax`, harness: HARNESS, provider_id: provider.id, quota_pool_id: pool.id,
});
steps.push({ step: "create_instance", harness: HARNESS, home_mode: instance.home.mode, quota_pool: pool.name });

const ws = join(dir, "workspace"); mkdirSync(ws);
writeFileSync(join(ws,"note-a.md"),"# 红石时钟\n中继器延迟可以做时钟。\n");
writeFileSync(join(ws,"note-b.md"),"# 活塞门\n粘性活塞推拉方块。\n");
const address = app.server.app.server.address();
const api = (method,path,body) => new Promise((resolve,reject) => {
  // undici 默认 300s headers 超时，盲审真跑能超过；用 http 不设这道闸
  const data = body===undefined?null:JSON.stringify(body);
  const req = http.request({host:"127.0.0.1",port:address.port,path,method,headers:{authorization:"Bearer stage6-scheduling",...(data?{"content-type":"application/json","content-length":Buffer.byteLength(data)}:{})}}, (res) => {
    let buf=""; res.on("data",c=>buf+=c); res.on("end",()=>resolve({status:res.statusCode,json:(()=>{try{return JSON.parse(buf)}catch{return null}})()}));
  });
  req.on("error",reject); if(data)req.write(data); req.end();
});

const started=Date.now();
// 使命直接创建（intake 已在 B11 真测），成员先由用户面加好，
// 契约把活说死：lead 第一周期就该派给现有成员，成员真写文件，
// 程序验收，第二周期 lead 看到结果。
const c=await api("POST","/api/v1/missions",{title:"笔记摘要使命",purpose:"整理笔记",objective:"工作区出现 summary.md，里面有一句话摘要并提到中继器",metrics:[{name:"摘要文件",baseline:"0",target:"1",unit:"个"}],deadline:null,review_interval:null,scope:["工作区"],non_goals:["不删原文"],wake_policy:{mode:"agent_decides",min_cooldown_seconds:60,interval_seconds:null,max_next_wake_days:30,timezone:"Asia/Shanghai"},completion_policy:{on_target:"complete",on_behind:"replan",on_deadline:"report"},decision_authority:"autonomous_operation",behavior_tendency:"independent_partner",resource_strategy:"lean",stop_conditions:["summary.md 完成"],autonomous_decisions:["派任务给现有成员"],must_ask_user:["删除文件"],max_team_members:3,lead:{mode:"lead_chat",instance_id:instance.id,workspace_path:ws},budget:{hard_limit_tokens:3000000,period:"weekly"}});
if(![200,201].includes(c.status)) throw new Error("create "+c.status+" "+JSON.stringify(c.json).slice(0,500));
const mission=c.json.mission; const mid=mission.id;
const teamId=app.store.getMission(mid).team_id;
const add=await api("POST",`/api/v1/teams/${teamId}/members`,{name:"整理员",harness_id:HARNESS,instance_id:instance.id,workspace_path:ws});
steps.push({step:"add_member",status:add.status,json:JSON.stringify(add.json).slice(0,300)});
const member=app.store.listTeamMembers(teamId).find(m=>m.name==="整理员");
await api("POST",`/api/v1/missions/${mid}/feedback`,{content:`第一周期请直接把唯一任务派给现有成员「整理员」（member_id=${member?.id}，用 assignee_member_id，不要新建成员，不要自己干）：读 note-a.md，在工作区根目录写 summary.md，一句话摘要并提到中继器，文件里带标记 CANARY-STAGE6。任务预算 400000。`,wake:false});
await api("POST",`/api/v1/missions/${mid}/start`,{});
const approvalDecisions=[];
function settleApprovals(){
  for(const item of app.runtime.approvals.list({status:"pending",limit:50})){
    if(item.kind!=="tool_approval") continue;
    const detail=JSON.stringify(item.detail??{});
    // 只批工作区内的文件写/读类工具；命令一律拒，程序验收不需要它跑命令
    const isCommand=item.action_kind==="command";
    try{ app.runtime.approvals.decide(item.id,{decision:isCommand?"deny":"allow_once",action_hash:item.action_hash,version:item.version,reason:isCommand?"真测不批命令":"真测：工作区文件操作"}); approvalDecisions.push({tool:item.tool_name,kind:item.action_kind,decision:isCommand?"deny":"allow",detail:detail.slice(0,200)});}catch(e){approvalDecisions.push({error:String(e).slice(0,200)});}
  }
}
async function waitTurns(max=600){ for(let j=0;j<max;j++){ settleApprovals(); const r=app.store.db.prepare("SELECT COUNT(*) c FROM turns WHERE status IN ('running','waiting_approval')").get().c; if(!r)break; await new Promise(r=>setTimeout(r,500)); } }
const approver=setInterval(()=>{try{settleApprovals()}catch{}},400);
const cycles=[];
for(let n=0;n<2;n++){
  if(n>0){ const st=app.store.getMission(mid); if(["sleeping","ready"].includes(st.status)) await api("POST",`/api/v1/missions/${mid}/wake`,{}); else {steps.push({step:"stop",status:st.status}); break;} }
  await app.missionWorker.tick(); await waitTurns();
  for(let k=0;k<4;k++){ await app.worker.tick().catch(e=>steps.push({step:"worker_error",error:String(e).slice(0,300)})); await waitTurns(); }
  const cs=app.store.db.prepare("SELECT cycle_no,status,summary FROM mission_cycles WHERE mission_id=? ORDER BY cycle_no").all(mid);
  cycles.push(cs[cs.length-1]??null);
  console.log("cycle",n+1,JSON.stringify(cs[cs.length-1]??null).slice(0,300),app.store.getMission(mid).status,
    JSON.stringify(app.store.listTeamTasks(teamId).map(t=>({title:t.title,status:t.status,assignee:t.assignee_member_id}))));
}
const tasks=app.store.listTeamTasks(teamId).map(t=>({title:t.title,status:t.status,assignee:t.assignee_member_id,result:(t.result_summary??"").slice(0,400),gate:t.gate_json?JSON.parse(t.gate_json):null,status_reason:t.status_reason}));
const attempts=app.store.db.prepare("SELECT status,attempt_no,substr(result_text,1,300) rt,error_json FROM team_attempts").all();
// summary.md 可能在隔离区或已合并回工作区，全目录找标记（凭据文件不在这里）
const canaryFiles=[]; const walkC=p=>{for(const e of readdirSync(p,{withFileTypes:true})){const f=join(p,e.name); if(e.isDirectory()){if(e.name!=="home")walkC(f);} else if(e.name==="summary.md"){canaryFiles.push({path:f.replace(dir,"<data>"),content:readFileSync(f,"utf8").slice(0,400)});}}}; walkC(dir);
const receipts=app.store.db.prepare("SELECT status,entry,input_tokens,output_tokens,total_tokens,model_actual FROM usage_receipts").all();
const hits=[]; const walk=p=>{for(const e of readdirSync(p,{withFileTypes:true})){const f=join(p,e.name); if(e.isDirectory())walk(f); else if(readFileSync(f).includes(Buffer.from(KEY)))hits.push(f.replace(dir,"<data>"))}}; walk(dir);
const totalOut=receipts.reduce((a,r)=>a+(r.output_tokens??0),0), totalIn=receipts.reduce((a,r)=>a+(r.input_tokens??0),0);
const memberTaskDone=tasks.some(t=>t.assignee===member?.id && ["succeeded","review"].includes(t.status));
const evidence={recorded_at:new Date().toISOString(),method:"真实付费调用（青柠授权，MiniMax 输出硬上限 8000 万）：使命 lead 规划派活给现有成员，成员经 Claude Code 官方二进制真执行，程序验收，第二周期回流。脚本只批文件类工具审批，命令一律拒。记忆接管 compat。",endpoint:BASE_URL,model:MODEL,harness:HARNESS,duration_ms:Date.now()-started,steps,mission:{id:mid,status:app.store.getMission(mid).status},member_id:member?.id,cycles,tasks,attempts,summary_files:canaryFiles,approval_decisions:approvalDecisions,receipts,total_output_tokens:totalOut,total_input_tokens:totalIn,key_scan_hits:hits,
 verdict: memberTaskDone && canaryFiles.some(f=>f.content.includes("CANARY-STAGE6")) && hits.length===0 ? "mission_member_task_e2e_verified" : "not_verified_see_evidence"};
mkdirSync(EVIDENCE,{recursive:true}); const ser=JSON.stringify(evidence,null,2); if(ser.includes(KEY))throw new Error("证据里有密钥");
writeFileSync(join(EVIDENCE,"stage6-mission-member-real.json"),ser+"\n");
console.log(JSON.stringify({verdict:evidence.verdict,cycles,tasks,summary_files:canaryFiles,output:totalOut,input:totalIn,key_hits:hits.length,approvals:approvalDecisions.length},null,2));
clearInterval(approver);
await app.close(); forwarder.close(); rmSync(dir,{recursive:true,force:true});
