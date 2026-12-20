#!/usr/bin/env node
// B11/B12 真模型使命验证：MiniMax（Anthropic 兼容，国内端点）经
// Claude Code 官方二进制，一句愿景 intake 追问 → 确认契约（lead 是
// 谈契约那个会话本人）→ 手动唤醒周期（lead 自己派活）→ 反馈回流 →
// 盲审真跑。凭据从 env 文件直接导入加密库，明文不打印、不进证据、
// 结束后全目录扫。提示词短、预算小、周期少，省着用。
// 用法：先构建服务端，再 node scripts/tool-bridge/b1112-mission-real.mjs
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import http from "node:http";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROBE_ENV = process.env.NEXUSCORE_PROBE_ENV ?? join(homedir(), "workspace/nexuscore/probe-env-a2");
const EVIDENCE = join(ROOT, "docs/evidence/b1112-mission");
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

// 第二家：node scripts/tool-bridge/b1112-mission-real.mjs cc-haha
// cc-haha 只黑盒官方二进制（官方 .deb 的 Linux sidecar），没克隆没读源码。
const HARNESS = process.argv[2] ?? "claude-code";
if (!["claude-code", "cc-haha"].includes(HARNESS)) throw new Error("这条脚本只跑有工具桥且能用 MiniMax 实例凭据的家");
const dir = mkdtempSync(join(tmpdir(), "nexuscore-b1112-mission-"));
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
  { NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "b1112-mission" },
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
app.credentials.initialize("b1112-mission-throwaway-passphrase");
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
  const req = http.request({host:"127.0.0.1",port:address.port,path,method,headers:{authorization:"Bearer b1112-mission",...(data?{"content-type":"application/json","content-length":Buffer.byteLength(data)}:{})}}, (res) => {
    let buf=""; res.on("data",c=>buf+=c); res.on("end",()=>resolve({status:res.statusCode,json:(()=>{try{return JSON.parse(buf)}catch{return null}})()}));
  });
  req.on("error",reject); if(data)req.write(data); req.end();
});
const started=Date.now();
// 1 intake：愿景带齐关键事实，模型追问一轮我们答一轮
let intakeRes = await api("POST","/api/v1/mission-intakes",{vision:"长期把工作区里的 Minecraft 笔记整理成册：每篇补一句话摘要。范围只限这个工作区，不删原文、不改观点。",instance_id:instance.id,workspace_path:ws,timezone:"Asia/Shanghai"});
if(intakeRes.status!==201) throw new Error("intake "+intakeRes.status+" "+JSON.stringify(intakeRes.json).slice(0,400));
let intake=intakeRes.json.intake;
steps.push({step:"intake_start",status:intake.status,questions:intake.questions,missing:intake.missing,has_draft:!!intake.draft});
if(!intake.draft || intake.missing.length){
  const a=await api("POST",`/api/v1/mission-intakes/${intake.id}/answer`,{text:"指标：完成摘要的篇数，基线0，目标2，单位篇。非目标：不删原文、不改观点、不碰工作区外文件。范围：工作区两篇笔记。停止条件：两篇都有摘要就完成。能自己决定：派任务、摘要措辞、加一个成员。必须问我：删除任何文件、超预算。预算：每周硬上限300万tokens。唤醒：agent_decides，最小冷却60秒，时区Asia/Shanghai。完成策略：达标就complete，落后replan。决策权限autonomous_operation，行为independent_partner，资源lean。成员上限3。请现在给出完整契约草稿，不要再问。"});
  if(a.status!==200) throw new Error("answer "+a.status+" "+JSON.stringify(a.json).slice(0,400));
  intake=a.json.intake; steps.push({step:"intake_answer",status:intake.status,missing:intake.missing,has_draft:!!intake.draft,suggested_budget:intake.suggested_budget});
}
let mission;
if(intake.draft){
  // 用户编辑权：只把节奏/冷却钉到真测可控值，其余用模型草稿
  const contract={...intake.draft,wake_policy:{...intake.draft.wake_policy,mode:"agent_decides",min_cooldown_seconds:60,interval_seconds:null,timezone:"Asia/Shanghai"},max_team_members:Math.min(intake.draft.max_team_members??3,3)};
  const c=await api("POST",`/api/v1/mission-intakes/${intake.id}/confirm`,{contract,budget:{hard_limit_tokens:3000000,period:"weekly"},start:true});
  if(c.status!==201) throw new Error("confirm "+c.status+" "+JSON.stringify(c.json).slice(0,500));
  mission=c.json.mission; steps.push({step:"confirm",lead_mode:mission.lead_mode,lead_is_intake_session:mission.lead_session_id===intake.session_id,status:mission.status});
} else {
  steps.push({step:"intake_no_draft",note:"模型没给出可解析草稿，如实记；改走直接创建验证闭环"});
  const c=await api("POST","/api/v1/missions",{title:"笔记整理真测",purpose:"整理笔记",objective:"两篇都有摘要",metrics:[{name:"完成篇数",baseline:"0",target:"2",unit:"篇"}],deadline:null,review_interval:null,scope:["工作区"],non_goals:["不删原文"],wake_policy:{mode:"agent_decides",min_cooldown_seconds:60,interval_seconds:null,max_next_wake_days:30,timezone:"Asia/Shanghai"},completion_policy:{on_target:"complete",on_behind:"replan",on_deadline:"report"},decision_authority:"autonomous_operation",behavior_tendency:"independent_partner",resource_strategy:"lean",stop_conditions:["两篇完成"],autonomous_decisions:["派任务"],must_ask_user:["删除文件"],max_team_members:3,lead:{mode:"lead_chat",instance_id:instance.id,workspace_path:ws},budget:{hard_limit_tokens:3000000,period:"weekly"}});
  if(![200,201].includes(c.status)) throw new Error("create "+c.status+" "+JSON.stringify(c.json).slice(0,500));
  mission=c.json.mission; await api("POST",`/api/v1/missions/${mission.id}/start`,{});
  steps.push({step:"direct_create",lead_mode:mission.lead_mode});
}
const mid=mission.id;
const cycles=[];
for(let n=0;n<3;n++){
  if(n===1){ const fb=await api("POST",`/api/v1/missions/${mid}/feedback`,{content:"优先红石时钟那篇，摘要里提中继器。CANARY-FEEDBACK-B1112",wake:true}); steps.push({step:"feedback",status:fb.status}); }
  if(n>0){ const st=app.store.getMission(mid); if(["sleeping","ready"].includes(st.status)) await api("POST",`/api/v1/missions/${mid}/wake`,{}); if(["completed","archived","waiting_approval","budget_blocked"].includes(st.status)){steps.push({step:"stop_cycles",status:st.status});break;} }
  await app.missionWorker.tick();
  await app.worker.tick().catch(()=>{});
  // 等任务轮次落定
  for(let j=0;j<360;j++){const running=app.store.db.prepare("SELECT COUNT(*) c FROM turns WHERE status='running'").get().c; if(!running)break; await new Promise(r=>setTimeout(r,500));}
  const cs=app.store.db.prepare("SELECT cycle_no,status,summary FROM mission_cycles WHERE mission_id=? ORDER BY cycle_no").all(mid);
  cycles.push(cs[cs.length-1]??null);
  console.log("cycle",n+1,JSON.stringify(cs[cs.length-1]??null).slice(0,300),app.store.getMission(mid).status);
}
// 盲审真跑
const fe=await api("POST",`/api/v1/missions/${mid}/fresh-eyes/run`,{instance_id:instance.id,focus:"进度证据是否真实"});
steps.push({step:"fresh_eyes",http:fe.status,run_status:fe.json?.review_run?.status,independent:fe.json?.review_run?.isolation?.independent,checks:fe.json?.review_run?.isolation?.checks,summary:fe.json?.review_run?.report_summary,error:fe.json?.error});
const findings=fe.json?.review_run ? app.store.db.prepare("SELECT title,severity,observation FROM review_findings WHERE review_run_id=?").all(fe.json.review_run.id) : [];
const detail=app.store.getMission(mid);
const team=detail.team_id?{members:app.store.listTeamMembers(detail.team_id).map(m=>({name:m.name,role:m.role,session_id:m.session_id})),tasks:app.store.listTeamTasks(detail.team_id).map(t=>({title:t.title,status:t.status,result:(t.result_summary??"").slice(0,300)}))}:null;
const receipts=app.store.db.prepare("SELECT status,input_tokens,output_tokens,total_tokens,usage_source,model_actual,model_requested FROM usage_receipts").all();
const fbRows=app.store.db.prepare("SELECT source,status,consumed_cycle_id FROM feedback_items WHERE mission_id=?").all(mid);
const hits=[]; const walk=p=>{for(const e of readdirSync(p,{withFileTypes:true})){const f=join(p,e.name); if(e.isDirectory())walk(f); else if(readFileSync(f).includes(Buffer.from(KEY)))hits.push(f.replace(dir,"<data>"))}}; walk(dir);
const totalOut=receipts.reduce((a,r)=>a+(r.output_tokens??0),0), totalIn=receipts.reduce((a,r)=>a+(r.input_tokens??0),0);
const okCycles=cycles.filter(c=>c&&c.status==="completed").length;
const evidence={recorded_at:new Date().toISOString(),method:"真实付费调用（青柠授权，MiniMax 输出硬上限 8000 万）：全新数据目录，凭据库导入，Claude Code 官方二进制；intake→周期→反馈→盲审。记忆接管 compat（全新目录无 canary），不假装严格模式。",endpoint:BASE_URL,model:MODEL,harness:HARNESS,duration_ms:Date.now()-started,steps,mission:{id:mid,status:detail.status,lead_mode:detail.lead_mode,rehearsal:detail.rehearsal},cycles,team,feedback:fbRows,findings,receipts,total_output_tokens:totalOut,total_input_tokens:totalIn,key_scan_hits:hits,
 verdict: okCycles>0 && hits.length===0 ? "b1112_real_cycles_ran_see_steps" : "not_verified_see_evidence"};
mkdirSync(EVIDENCE,{recursive:true}); const ser=JSON.stringify(evidence,null,2); if(ser.includes(KEY))throw new Error("证据里有密钥");
writeFileSync(join(EVIDENCE,"b1112-mission-real.json"),ser+"\n");
console.log(JSON.stringify({verdict:evidence.verdict,cycles,mission_status:detail.status,team,feedback:fbRows,fresh_eyes:steps.find(s=>s.step==="fresh_eyes"),findings:findings.length,output:totalOut,input:totalIn,key_hits:hits.length},null,2));
await app.close(); forwarder.close(); rmSync(dir,{recursive:true,force:true});
