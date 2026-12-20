# 后端工单报告：M2-BE-07b

- 状态：✅ 成功
- 开始时间：2026-12-18 09:45:15
- 耗时：3282.6s
- 退出门码：0
- is_error：False
- 超时终止：False
- SessionId：89d9a241-b8e7-48af-ab8d-face9e280403
- 模型：grok-4.7（cc-haha CLI / providerEnvOwner=grok-official）
- 思考档位：high；权限模式：bypassPermissions；resume：89d9a241-b8e7-48af-ab8d-face9e280403
- 工单文件：`docs/workorders/M2-BE-07-followup.md`（2915 字符）
- 完整日志：`logs/backend/M2-BE-07b.log`（stream-json，本地保留，git 忽略）
- 清理告警：cleanup failed for nxc-grok47-settings-l7t38hyu.json: PermissionError

## 模型最终答复

完成。Hermes 适配器验收全过。

**失败原因**
上一轮挂住不是协议写错，是三处时序问题：
- 夹具路径写成 `import.meta.dirname/fixtures`，编译后从 `dist-test` 找不到文件（别的适配器都是 `../../test/fixtures`）。
- 失败路径只在 `finally` 里关子进程，生成器抛错后消费方不再往下拉，假进程就一直活着，测试进程退不掉。
- 假网关脚本跑完立刻退出，和最后一条 RPC 应答抢同一拍，`prompt.submit` 被当成「未返回响应」。

**改了什么**
- `test/hermes.test.ts`：夹具路径对齐其他测试。
- `adapters/hermes.ts`：出错立刻结束子进程；进程已退出时错误带上退出码和脱敏后的 stderr；`fakeGateway` 改成正常轮次等 stdin 关闭再退，指定 `exitCode` 的失败轮次先把应答排进队列再退；chat 通道等 stdout 流结束再读。

**验收**
- typecheck：exit 0
- test 两遍：都是 136 条 `it` 全过、0 失败、进程自己退出。原 114 条（工单里写的 140 和仓库实际对不上，按文件数的是 114）+ 新增 hermes 22 条。
- build：exit 0
- 冒烟 a（43175，未配置）：8 条，`hermes:not_installed`，原因含 `config.json` 及 `root`/`home`/`python`/`channel` 结构。PID 14960 已结束。
- 冒烟 b（43176，root 指向旧 runtime、home 放了占位 `config.yaml`，只 stat 未执行）：`hermes:ready`、`auth_state:configured`、`version:null`、`streaming/resume:true`。PID 13236 已结束。
- `~/.nexuscore` 不存在。

**未验证**
真实 gateway 从未拉起：`python -m tui_gateway.entry` 脱离桌面壳能否独立起来、`session.create` 缺供应商配置会不会直接失败、chat 通道 `--oneshot -q` 的 stdout 是否只有最终文本，都还没在真进程上核对。
