#!/usr/bin/env node
// 第二阶段缝合真会话：全新数据目录里把五条线一次跑通。
//
// A4 建 MiniMax 供应商（anthropic 兼容端点）→ 凭据从
// ~/.nexuscore-secrets/minimax.env 直接导入口令加密库（明文不经过
// 本脚本、不进环境、不打印）→ Claude Code 实例 → 绑会话（C7 自动
// 绑作用域，零手工授权）→ 真会话经 A8 MCP 桥调 C8 记忆工具 →
// 查三处：记忆条目、B 账本收据、工具审计。
//
// 和 A8 real-call 的区别正是这次要验的：钥匙不是脚本塞进环境的，
// 是实例运行准备从凭据库取的；作用域不是手工 grant 的；用量不只
// 记在证据里，B 的收据表里得有同一笔。
//
// 用法：先 pnpm --filter @nexuscore/server build，再
//   node scripts/tool-bridge/b45-team-real.mjs
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROBE_ENV = process.env.NEXUSCORE_PROBE_ENV ?? join(homedir(), "workspace/nexuscore/probe-env-a2");
const EVIDENCE = join(ROOT, "docs/evidence/b45-team");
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

// 第二家：node scripts/tool-bridge/b45-team-real.mjs cc-haha
// cc-haha 只黑盒官方二进制（官方 .deb 的 Linux sidecar），没克隆没读源码。
const HARNESS = process.argv[2] ?? "claude-code";
if (!["claude-code", "cc-haha"].includes(HARNESS)) throw new Error("这条脚本只跑有工具桥且能用 MiniMax 实例凭据的家");
const dir = mkdtempSync(join(tmpdir(), "nexuscore-b45-team-"));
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
  { NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "b45-team" },
  [adapter],
  {
    teams: {}, missions: { startWorker: false },
    nxmAutomation: { startWorker: false },
    a4: { credentials: { backend: "passphrase_vault" } },
  },
);

// 全新数据目录没跑过 canary，C10 严格闸会拦；这次验的是团队语义，
// 像用户逐家放宽那样显式切兼容并写进证据，不假装严格模式跑通的。
app.memoryTakeover.patchSettings({ default_mode: "compat" });
const steps = [{ step: "takeover_mode", mode: "compat", why: "全新目录无 canary 记录；接管证据在 docs/evidence/c10-takeover/" }];
app.credentials.initialize("b45-team-throwaway-passphrase");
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
// 用实例开会话走产品 HTTP 端点：未登录的官方目录不该挡住实例会话。
const address = app.server.app.server.address();
const created = await fetch(`http://127.0.0.1:${address.port}/api/v1/instances/${instance.id}/sessions`, {
  method: "POST",
  headers: { authorization: "Bearer b45-team", "content-type": "application/json" },
  body: JSON.stringify({ title: "B45 团队真测", workspace_path: ws }),
});
const createdBody = await created.json();
if (created.status !== 201) throw new Error(`实例会话没建起来 ${created.status}: ${JSON.stringify(createdBody).slice(0, 300)}`);
const session = createdBody.session;
const binding = app.memoryScopeBinder.bindSession(session.id);
steps.push({
  step: "bind_session", kind: binding?.kind,
  scopes: binding?.scopes.map((s) => ({ scope_id: s.scope_id, kind: s.kind, reason: s.reason })),
  manual_grants: 0,
});
const projectScope = binding.scopes.find((s) => s.kind === "project")?.scope_id;


const SECRET = "青柠暗号-" + Math.random().toString(36).slice(2,10).toUpperCase();
const PROMPT = `这是 NexusCore B4/B5 的真实团队验证，用户只给你目标，组队和派活必须由你自己调用团队工具完成。不要用 Bash 或文件工具，不要只口头答应。

目标：验证持久成员能多跳讨论。你要在同一轮依次完成：
1. 用 nexus_team_create_team 建团队「真模型暗号队」，discussion_turn_budget=20。你就是父会话本人 lead。
2. 用 nexus_team_spawn_member 加成员「阿甲」。brief 必须自包含并写明：暗号是 ${SECRET}；这是只有阿甲该保管的信息；收到 brief 的这一轮只记下，绝不调用任何工具、绝不主动发消息；以后阿乙问暗号时，阿甲必须先用 nexus_team_send_message 私信 lead 问“暗号原样给阿乙吗？”，这一轮不要直接告诉阿乙；等 lead 回复确认后，再用 nexus_team_send_message 把暗号原样私信阿乙。
3. 再加成员「阿乙」，不要给 brief，更不能把暗号写给阿乙。
4. 用 nexus_team_create_task 给阿乙派任务「问到暗号并交付」。描述绝不能包含暗号本身；要写清：暗号只在阿甲的上下文里；阿乙必须先用 nexus_team_send_message 私信阿甲询问暗号，然后立刻用 nexus_team_wait_for_reply 挂起本任务并结束这一轮，绝不能猜；收到阿甲回复后，用 nexus_team_submit_result 提交，summary 必须原样包含暗号，evidence 写“阿甲私信”。
5. 建完后只简短报告团队和任务已经启动，不要在报告里复述暗号，不要完成团队。之后系统或成员消息会唤醒你；阿甲若问你是否原样给，你要用团队消息工具回复确认，不要把暗号发给阿乙，也不要在普通回复里复述暗号。`;
const started=Date.now();
const turn=await app.runtime.postMessage(session.id,PROMPT);
let team;
for(let i=0;i<960;i++){
  team=app.store.listTeams(session.id)[0];
  if(team){
    const tasks=app.store.listTeamTasks(team.id);
    if(tasks.length && tasks.every(t=>["succeeded","failed","cancelled","review"].includes(t.status))) {
      // 等终态通知可能唤醒 lead 的那一轮自然结束，避免证据截断
      for(let j=0;j<240;j++){const running=app.store.db.prepare("SELECT COUNT(*) c FROM turns WHERE status='running'").get().c; if(!running)break; await new Promise(r=>setTimeout(r,500));}
      break;
    }
  }
  if(i%20===0) console.log("等待",i/2,"s",team?app.store.listTeamTasks(team.id).map(t=>t.status).join(","):"还没建队",team?`消息${app.store.listTeamMessages(team.id).length}`:"");
  await new Promise(r=>setTimeout(r,500));
}
if(!team) throw new Error("lead 没建出团队");
const members=app.store.listTeamMembers(team.id);
const tasks=app.store.listTeamTasks(team.id);
const messages=app.store.listTeamMessages(team.id);
const deliveries=app.store.listTeamDeliveries(team.id,{});
const receipts=app.store.db.prepare("SELECT * FROM usage_receipts ORDER BY created_at").all();
const turns=app.store.db.prepare("SELECT id,session_id,ordinal,status,harness_session_id,usage_json,error_json,started_at,ended_at FROM turns ORDER BY started_at").all();
const audit=app.toolBridge.store.listAudit({limit:500});
const sessions=members.map(m=>{const s=app.store.getSession(m.session_id);return {member:m.name,role:m.role,session_id:m.session_id,kind:s?.kind,harness:s?.harness,native_session_id:s?.harness_session_id??s?.native_session_id??null}});
const nameOf=id=>members.find(m=>m.id===id)?.name??id;
const chain=messages.map(m=>({from:m.sender_kind==="system"?"system":nameOf(m.from_member_id),to:m.kind==="broadcast"?"广播":nameOf(m.to_member_id),kind:m.kind,sender_kind:m.sender_kind,body:m.body,created_at:m.created_at,auto_reply:m.auto_reply}));
const hits=[]; const walk=p=>{for(const e of readdirSync(p,{withFileTypes:true})){const f=join(p,e.name); if(e.isDirectory())walk(f); else if(readFileSync(f).includes(Buffer.from(KEY)))hits.push(f.replace(dir,"<data>"))}}; walk(dir);
const lead=members.find(m=>m.role==="lead");
const bTask=tasks[0];
const memberChain=chain.filter(m=>m.sender_kind==="member"||!m.sender_kind);
const has=(f,t)=>memberChain.some(m=>m.from===f&&m.to===t);
const nativeBySession={}; for(const t of turns){if(t.harness_session_id){(nativeBySession[t.session_id]??=new Set()).add(t.harness_session_id)}}
const nativeStable=Object.values(nativeBySession).every(s=>s.size===1);
const ok=lead?.session_id===session.id && tasks.some(t=>t.status==="succeeded"&&(t.result_summary??"").includes(SECRET)) && has("阿乙","阿甲") && has("阿甲","lead") && has("lead","阿甲") && has("阿甲","阿乙") && messages.every(m=>m.auto_reply===0) && nativeStable && hits.length===0;
const usage=receipts.map(r=>({entry:r.entry,status:r.status,session_id:r.session_id,team_id:r.team_id,input:r.input_tokens,output:r.output_tokens,total:r.total_tokens,settled:r.settled_tokens,source:r.usage_source,model:r.model_actual??r.model_requested}));
const evidence={recorded_at:new Date().toISOString(),method:"真实付费调用（青柠授权，输出硬上限 8000 万 token）：全新数据目录，A4 MiniMax 供应商+凭据库导入，"+binaryNote+"经 MCP 工具桥；用户只给父会话一句目标，lead 自己建队加人派活。脚本环境无模型钥匙，结束后全目录扫过。",endpoint:BASE_URL,model:MODEL,harness:HARNESS,binary:binaryNote,secret_for_this_test:SECRET,duration_ms:Date.now()-started,steps,parent_session_id:session.id,lead_session_id:lead?.session_id,team,members,sessions,tasks,message_chain:chain,deliveries,turns:turns.map(t=>({...t,usage:t.usage_json?JSON.parse(t.usage_json):null,error:t.error_json?JSON.parse(t.error_json):null,usage_json:undefined,error_json:undefined})),bridge_audit:audit,receipts:usage,total_output_tokens:usage.reduce((a,r)=>a+(r.output??0),0),total_input_tokens:usage.reduce((a,r)=>a+(r.input??0),0),native_ids_by_session:Object.fromEntries(Object.entries(nativeBySession).map(([k,v])=>[k,[...v]])),key_scan_hits:hits,verdict:ok?`b45_real_multi_hop_verified_${HARNESS}`:"not_verified_see_evidence"};
mkdirSync(EVIDENCE,{recursive:true}); const ser=JSON.stringify(evidence,null,2); if(ser.includes(KEY))throw new Error("证据里有密钥");
writeFileSync(join(EVIDENCE,`${HARNESS}-b45-real.json`),ser+"\n");
console.log(JSON.stringify({verdict:evidence.verdict,chain:chain.map(m=>`${m.from}→${m.to}`),tasks:tasks.map(t=>({title:t.title,status:t.status,summary:t.result_summary})),lead_is_parent:lead?.session_id===session.id,nativeStable,output:evidence.total_output_tokens,input:evidence.total_input_tokens,receipts:usage.length,audit:audit.length,key_hits:hits.length},null,2));
await app.close(); forwarder.close(); rmSync(dir,{recursive:true,force:true}); if(!ok)process.exitCode=2;
