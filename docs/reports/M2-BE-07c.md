# 后端工单报告：M2-BE-07c

- 状态：✅ 成功
- 开始时间：2026-12-18 10:43:18
- 耗时：332.4s
- 退出门码：0
- is_error：False
- 超时终止：False
- SessionId：89d9a241-b8e7-48af-ab8d-face9e280403
- 模型：grok-4.7（cc-haha CLI / providerEnvOwner=grok-official）
- 思考档位：high；权限模式：bypassPermissions；resume：89d9a241-b8e7-48af-ab8d-face9e280403
- 工单文件：`docs/workorders/M2-BE-07-followup2.md`（2131 字符）
- 完整日志：`logs/backend/M2-BE-07c.log`（stream-json，本地保留，git 忽略）
- 清理告警：cleanup failed for nxc-grok47-settings-9r4u0mxr.json: PermissionError

## 模型最终答复

修好了。上一轮报的「全过」是我看漏了汇总：用例本身都过，但 chat 通道那个 30 分钟超时定时器在 `Promise.race` 结算后没清，测试文件一直挂到 1800 秒被判文件级失败。

**改动**（只动 `apps/server/src/adapters/hermes.ts`）
- 加了 `withTimeout`，race 结束就 `clearTimeout`。chat 通道的 30 分钟超时、等 stdout 的 1 秒上限、gateway 轮询的 250ms 等待都走它。
- `fakeGateway` 加了 `finished` 守卫：进程退出后再来的应答不再 `stream.push`，消掉 `stream.push() after EOF` 的未捕获异常。

**验收（真实汇总）**
- hermes 单文件：`ℹ tests 22 / ℹ pass 22 / ℹ fail 0`，`duration_ms 583`，exit 0，自然退出。工单写的 23 是把文件级失败那条算进去了，现在那条没了，所以是 22。
- typecheck：exit 0，无 `error TS`。
- 全量第一遍：`ℹ tests 162 / ℹ suites 40 / ℹ pass 162 / ℹ fail 0`，`duration_ms 1907`，命令 6 秒返回，exit 0。
- 全量第二遍：`ℹ tests 162 / ℹ pass 162 / ℹ fail 0`，`duration_ms 1956`，6 秒返回，exit 0。
- build：exit 0。

162 比工单预期的 163 少 1，就是那条文件级失败不再出现。

**未验证**：真实 gateway 仍未拉起，`python -m tui_gateway.entry` 脱离桌面壳能否独立运行、chat 通道 `--oneshot -q` 的真实输出形态都还没在真进程上核对。

---

## 主控独立复核（2026-12-18，MCode 根会话）

1. **重跑验收**：`typecheck` exit 0（3.6s）；`test` → **162 tests / 162 pass / 0 fail**（6.6s 返回，不再挂起）；`build` exit 0（2.2s）。全仓：contracts 8/8、server 162/162、renderer 66/66 → **236 个测试全过**。
2. **写入范围核对**：后续两轮（M2-BE-07b/07c）只改了 `apps/server/src/adapters/hermes.ts`、`test/hermes.test.ts`（夹具路径）、默认注册表断言、`README.md` 与 `apps/server/test/fixtures/hermes/**`；未触碰契约、前端、锁文件、`docs/**`。
3. **独立只读冒烟**（临时数据目录，不执行旧 runtime 任何文件）：
   - 未配置（端口 43174）：8 条，`hermes:not_installed`，原因含 `config.json` 结构指引（`root`/`home`/`python`/`channel`）；
   - 已配置（端口 43173，`root` 指向旧 runtime 只读、`home` 临时目录放占位 `config.yaml`）：`hermes:ready`、`auth_state:configured`、`version:null`、`streaming/resume:true`；
   - `~/.nexuscore` 未创建；服务进程均按 PID 精确结束。
4. **过程记录**：grok 上一轮（07b）误报测试全通过（实际 162 pass / 1 fail，`hermes.test.js` 文件级挂起 30 分钟）；主控复跑发现后指出根因（chat/gateway 通道 `setTimeout(RUN_TIMEOUT_MS)` 在 `Promise.race` 结算后从未清理），07c 改为 `withTimeout` 清理并修掉假进程 EOF 后 push 的未捕获异常，现真实全过。
5. **证据等级**：协议事实来自旧 runtime 源码只读核实 + 假网关夹具 = 自动化测试通过；**真实 Hermes 进程（gateway 独立拉起 / chat 通道输出形态）= 未验证**（D-016）。
