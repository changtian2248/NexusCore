# 安全边界（C2–C6、C11）

第六阶段安全线的落地说明。测试在 `apps/server/test/security-stage6.test.ts`
（C3 在 `b67-isolation-gate.test.ts`，桥那层在渲染器 `bridge.test.ts`），
都进 `pnpm check`。T01–T20 的诚实状态在 `docs/SECURITY_T01_T20.md`。

## C4 UI 包：逐项只读能力，两层都验

以前能力声明只存不执行，清单没写还默认全套，一个主题包就能建最高
权限会话。现在：

- 十项能力逐项定义，契约 `UI_PACK_CAPABILITY_ROUTES` 是唯一 REST
  白名单，全部 GET。建会话、发消息、备份、记忆正文、凭据、审批、
  安装、设置写入、安全审计、紧急停止和一切写操作不在表里。
- 没写能力就是零能力。有能力的包未经确认不能激活也签不出凭据；
  更新改了能力必须重新确认，旧凭据立刻作废。旧 `api` 被丢掉并点名。
- 宿主桥拦一道，服务端凭宿主持有的短期 ui-pack 凭据再验一道。
  包看不到凭据；凭据无效或越界一律 403 并落审计，绝不退回 owner。

代价明说：第三方包只能做展示、看板和主题，做不了整套替代界面。
恢复它需要单独设计写能力的逐项授权，等青柠拍板。

## C6 紧急停止、统一审计、工具幂等

- 闸存在 `app_kv`，重启后还在，直到手动解除。按下时先落闸再取消
  全部在跑轮次；`postMessage` 最前面和三个 worker 的 tick 都查闸，
  所以交互、团队唤醒、使命 lead、记忆自动化一视同仁。安装和备份
  不是模型调用，不在闸内；已经发到上游的请求没法保证上游没计费。
- 使命暂停/停止先落状态，再真取消 lead、成员和审查员的在跑轮次。
- `security_audit` 收审批决定、身份拒绝、策略判定、秘密扫描、紧急
  停止和 UI 包拒绝，入库前脱敏。记忆访问记录在独立记忆库，合并
  查询的响应明说没并进来。
- 副作用工具带 `call_id` 进幂等账：同号同参回第一次结果，同号
  不同参拒，失败或结果未知不自动重做。

入口：设置页「安全与紧急停止」，或 CLI `nexuscore security stop
engage|release|status`、`security running`、`security audit`。

## C2 策略进使命计划，父子权限

使命计划的记忆、建成员、建任务都走 `evaluatePolicy()`（预设加
覆盖项）。要审批的进统一收件箱，批准后按原参数真执行，批哪件动
哪件；拒绝和待批都会回流给下一周期 lead，并明说没新证据别原样
重提。批量批准同样真执行。

父子权限把等级和路径一起判，工具 spawn 和使命计划共用：子成员
等级超过父会话进审批，完全放行永远问，工作区在团队之外进审批，
凭据目录（`.ssh`/`.aws`/`.gnupg`）和数据目录直接拒。没指定权限
的成员继承 lead 的，不落到默认 workspace。

本轮真接通的范围就这三处加两个真洞。外部配置、安装、备份恢复等
更广执行点还没接策略，不冒充完成。

## C5 秘密：入库前脱敏，发送前拦

- 事件、轮次原文、团队和使命事件都在入库前整棵脱敏，落库和广播
  是同一份。成员读了 `.env`，假 Key 在事件库、事件流和整个数据
  目录里都搜不到（测试真搜）。
- 用户消息命中疑似秘密先拦 409，只给类型和指纹；可以只放一次，
  也可以记住误报。内部生成的提示词没人在旁边应答，命中就脱敏后
  继续。工作区凭据文件有界深扫（深度 4），只看名字；没有操作系统
  沙箱，所以是醒目提醒加脱敏兜底，不假装真排除。
- 主人令牌拆出 `server.json`：独立 `runtime/owner-token`（0600，
  目录 0700），正常关机删除，CLI、网关、开发代理和冒烟脚本都改读
  新文件。**残余风险**：同用户 shell 仍可能读到令牌文件。只存内存
  的硬方案要桌面和 CLI 换一条下发通道，等青柠点头。

## C11 盲审

审查空工作区建在系统临时目录，cwd 不再泄漏数据目录路径。审查员
没有一次性干净 profile，它用所选实例的受管 home，所以核验里
`clean_profile` 如实挂 `unverified`，和 `file_view` 一样。记忆
通道本身验过了，但 independent 的含义不含「全局规则也没进」。

## C3 隔离

B6 的主体本来就在。这轮把负例断言加硬：越界合并点名文件、整轮后
用户脏文件哈希不变、只读任务的写进不了主工作区。`file_view` 的
unverified 保留。

---

# Security boundaries (C2–C6, C11) — English

Tests live in `apps/server/test/security-stage6.test.ts` (C3 in
`b67-isolation-gate.test.ts`, the bridge layer in the renderer's
`bridge.test.ts`) and run in `pnpm check`. Honest T01–T20 status is in
`docs/SECURITY_T01_T20.md`.

- **C4 UI packs.** Ten per-item capabilities; the contract's route table
  is the only REST allowlist and it's all GETs. Sessions, backups, memory
  text, credentials, approvals, installs and every write stay closed no
  matter what a pack declares. Unconfirmed packs can't activate or get a
  credential, capability changes on update need re-confirmation, and both
  the host bridge and the server check every call. The trade-off is real:
  third-party packs can present and theme, but they can't be a full
  replacement interface until write capabilities get their own design.
- **C6 emergency stop.** The gate persists across restarts until you
  release it. Engaging cancels every running turn and halts dispatch and
  wake-ups; mission pause really cancels turns too. One audit table holds
  approval decisions, identity denials, policy calls, secret scans and
  stops, redacted before storage. Side-effecting tools carry a `call_id`
  into an idempotency ledger, so a lost response never means a double run.
- **C2 policy in mission plans.** Memory writes, member creation and task
  creation all go through `evaluatePolicy()`; approvals land in the unified
  inbox and execute for real when approved, one item at a time. Child
  permissions check level and path together — a read-only lead can't spawn
  a writing member, and credential directories are refused outright.
  Broader execution points (external config, installs, backup restore)
  aren't wired to policy yet, and this document won't pretend otherwise.
- **C5 secrets.** Events are redacted before storage, user messages with
  likely secrets pause for your call (release once or remember the false
  alarm), and the owner token lives in its own 0600 file instead of
  `server.json`. Residual risk: a same-user shell can still read that file.
  An in-memory-only design needs the user's go-ahead.
- **C11 blind review.** The empty review workspace sits in the system temp
  directory, and `clean_profile` stays honestly `unverified` because the
  reviewer shares the instance's managed home.
