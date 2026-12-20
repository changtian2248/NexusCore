# 后端工单报告：M2-BE-03b

- 状态：✅ 成功
- 开始时间：2026-12-17 21:54:15
- 耗时：206.8s
- 退出门码：0
- is_error：False
- 超时终止：False
- SessionId：740ed410-9738-42ca-ae90-4f9d9f14422a
- 模型：grok-4.7（cc-haha CLI / providerEnvOwner=grok-official）
- 思考档位：high；权限模式：bypassPermissions；resume：740ed410-9738-42ca-ae90-4f9d9f14422a
- 工单文件：`docs/workorders/M2-BE-03-followup.md`（1606 字符）
- 完整日志：`logs/backend/M2-BE-03b.log`（stream-json，本地保留，git 忽略）
- 清理告警：cleanup failed for nxc-grok47-settings-aeyna7zi.json: PermissionError

## 模型最终答复

测试两遍都是 87 过，编译也过了。起临时数据目录的冒烟服务。
  
  

```
Bash command: node -e "const fs=require('fs');const os=require('os');const p=require('path');const d=fs.mkdtempSync(p.join(os.tmpdir(),'nc-smoke-'));process.stdout.write(d)" description: Make a temp data dir for the smoke server
```
  
  

```
Bash command: node -e "const fs=require('fs');const p=process.env.USERPROFILE+'\\\\.nexuscore';console.log(fs.existsSync(p)?'CREATED':'ABSENT')" description: Check ~/.nexuscore before smoke
```
  
  

```
Bash command: NEXUSCORE_DATA_DIR="C:/Users/Administrator/AppData/Local/Temp/nc-smoke-placeholder" NEXUSCORE_PORT=43186 NEXUSCORE_AUTH_TOKEN=smoke-token node apps/server/dist/main.js description: Start smoke server on 43186 run_in_background: true
```
  
  

```
Bash command: DATA=$(node -e "const fs=require('fs');const os=require('os');const p=require('path');process.stdout.write(fs.mkdtempSync(p.join(os.tmpdir(),'nc-smoke-')).replace(/\\\\/g,'/'))") && echo "DATA=$DATA" && NEXUSCORE_DATA_DIR="$DATA" NEXUSCORE_PORT=43186 NEXUSCORE_AUTH_TOKEN=smoke-token node apps/server/dist/main.js description: Start smoke server with a fresh data dir run_in_background: true
```
  
  

```
Bash command: sleep 1; node -e "const http=require('http');const req=http.request({hostname:'127.0.0.1',port:43186,path:'/api/v1/harnesses',headers:{Authorization:'Bearer smoke-token'}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>{const j=JSON.parse(b);for(const h of j.harnesses) console.log([h.id,h.availability,h.auth_state,'installed='+h.installed,'version='+h.version].join(' | '));});});req.on('error',e=>{console.error('ERR',e.message);process.exit(1)});req.end();"; netstat -ano | grep ':43186' | head -5 description: Query harnesses and find the listener PID
```
  
  

```
Bash command: taskkill //PID 42932 //T //F; node -e "const fs=require('fs');const p=process.env.USERPROFILE+'\\\\.nexuscore';console.log(fs.existsSync(p)?'NEXUSCORE_HOME_CREATED':'NEXUSCORE_HOME_ABSENT')" description: Kill smoke server by PID and recheck home
```
  
  
M2-BE-03 补完了。测试 87 个，两遍都过；冒烟五条都在，服务按自己的 PID 杀掉了，没跑真实 agy。

**完成**
- `antigravity.test.ts`：describe 三态、argv 顺序、非法 mode/effort、超长 prompt、blocked 不 spawn、夹具解析（含 usage 合计）、403→`HARNESS_BLOCKED` 且脱敏、普通失败→`HARNESS_EXEC_FAILED`、取消抛 `AbortError`、createApp 集成 succeeded/failed、默认注册表 5 条
- `dsh.test.ts` / `mcode.test.ts` / `cc-haha.test.ts` 的注册表断言补上 antigravity
- README 补了 config.json、blocked 与申诉、模式/effort、argv 顺序、待真测

**改动文件**
- 新增：`apps/server/test/antigravity.test.ts`（适配器、夹具、index.ts 上一轮已在）
- 改：`test/cc-haha.test.ts`、`test/dsh.test.ts`、`test/mcode.test.ts`、`README.md`

**验收**
- typecheck：exit 0
- test：`tests 87 / pass 87 / fail 0`，连跑两遍一样（原 72 + 新增 15）
- build：exit 0
- 冒烟（临时数据目录，端口 43186）：`mock ready/configured`、`cc-haha not_configured`、`dsh not_configured`、`mcode not_installed`、`antigravity ready/unknown/installed=true/version=null`。`taskkill /PID 42932 /T /F`。`~/.nexuscore` 未创建

**未验证**
真实 agy 调用（含 `--version`）、事件字段与真实输出是否一致、自动 403 探测、模型目录（M5）。`TOS` / `banned` 是子串匹配，普通报错里撞上这两个词会误判成 blocked。

---

## 主控独立复核（2026-12-17，MCode 根会话）

1. **重跑验收**：`typecheck` exit 0；`test` → **87 tests / 87 pass / 0 fail**（原 72 + 新增 15；grok 连跑两遍一致）；`build` exit 0。
2. **写入范围核对**：仅改动 `apps/server/src/adapters/antigravity.ts`（新）、`adapters/index.ts`、`test/antigravity.test.ts`（新）、`test/fixtures/antigravity/*`（新）、`test/{cc-haha,dsh,mcode}.test.ts`（默认注册表断言补 antigravity）、`README.md`；未触碰契约、前端、锁文件、`docs/**`。
3. **独立只读冒烟**（两个临时数据目录，不执行真实 `agy.exe`、不碰 `~/.gemini`）：
   - 默认配置：`mock:ready, cc-haha:ready, dsh:not_configured, mcode:not_installed, antigravity:ready`；antigravity = installed=true、auth=unknown、version=null（规范禁跑 `--version`）、modes `[accept-edits, plan, auto]`、efforts `[none, low, medium, high, xhigh, max]`
   - `blocked:true` 配置：`antigravity:blocked`，reason 给出 403 TOS 说明与申诉入口 `antigravity.google.com/appeal`（不 500）
   - `~/.nexuscore` 未创建；服务进程均按 PID 精确结束。
4. **证据等级**：静态（旧 runtime 读码 + 规格）+ 假进程夹具 = 自动化测试通过；**真实 agy 调用 / 自动 403 探测 = 未验证**（D-016）。
5. **流程记录**：首轮提前结束属子代理回合截断；续作沿用同一 cc-haha 会话（`--resume`）补齐，未手改其代码。已知小风险：`TOS` / `banned` 为子串匹配，极端情况下普通报错可能被误判为 blocked（已记录，后续可收紧）。
