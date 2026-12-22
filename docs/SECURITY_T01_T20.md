# C20：T01–T20 诚实状态表（2026-12-21，第六阶段安全线）

口径按任务书：用户真实路径才算通过——隔离数据目录、正常入口、真
模型、零脚本化适配器冒充真家。服务层脚本化测试能证明 NexusCore
自己的接线，证明不了真家行为，所以下面分三档：

- **服务层已证**：NexusCore 这半边有进 `pnpm check` 的正式测试。
- **UNVERIFIED**：卡真实账号、真实模型额度或干净机器，没跑过。
- **未做**：机制本身还没落地。

20 条里没有一条能按「用户真实路径」标完整通过，因为逐家真测额度
还没申请。这不是谦虚，是事实；拿 mock 顶上去正是任务书点名禁止的。

| ID | 场景 | 状态 | 证据 / 卡在哪 |
|---|---|---|---|
| T01 | 跨家读同一条授权记忆 | UNVERIFIED | 工具桥和注入服务层已证（a8-tool-bridge、memory-injection）；真家交叉要真账号+额度 |
| T02 | 七家交叉读写 | UNVERIFIED | 同上，逐家真跑没做；pending 的家在接管声明里如实标注 |
| T03 | 原生记忆 canary | UNVERIFIED | 关闭开关拼写是二进制探针实测；预植回归和长程整理触发要真模型 |
| T04 | 明确记住+幂等 | 服务层已证 | 记忆工具幂等键 + C6 工具幂等账（security-stage6）；「对模型说」那半边要真模型 |
| T05 | 自动提取不存秘密/重复 | 服务层已证（秘密半边） | C5 数据目录全量搜不到假 Key；提取质量要真模型 |
| T06 | 周期整理不覆盖新版本 | UNVERIFIED | CAS 服务层有测试；真模型整理+中途写入没跑 |
| T07 | 超大索引守预算 | 服务层已证 | memory-injection 预算裁剪测试 |
| T08 | 并发写冲突可见 | 服务层已证（单进程） | 双进程并发 UNVERIFIED |
| T09 | 未授权四路全拒 | 服务层+Linux 沙箱已证 | C1 身份测试 + C4 恶意包（security-stage6）+ 8.3 Linux `bubblewrap` 内核金丝雀验证宿主 `dataDir` 不可见/只读拒写（`stage8-process-sandbox.test.js`）；Windows/macOS OS 沙箱未做 |
| T10 | 独立审查读不到历史 | 服务层+Linux 沙箱原语已证 | C11 核验+临时目录空工作区；8.3 已提供 `bubblewrap` 一次性 `clean_profile` + `file_view` 内核隔离及 `POST /api/v1/security/sandbox/verify` 实证。注意：共用受管登录态 home 的第三方 harness 会话本身尚未套入 `bwrap` 运行，故单次 `fresh-eyes` 会话仍按事实保留 `unverified`，真模型主动读待验 |
| T11 | resume/compaction | UNVERIFIED | compaction 和原生子代理逐家没测，声明里挂着 |
| T12 | 忘记不复活 | 服务层已证 | 记忆删除+整理回归测试；真模型再聊同一事实没测 |
| T13 | 预算不足不产生未批调用 | 服务层已证 | 账本闸测试；C2 严格监督同批 |
| T14 | 记忆宕机明确降级 | UNVERIFIED | 降级文案在；真宕机演练没跑 |
| T15 | 注入失败与升级回滚 | 未做 | 版本升级+开关失效模拟还没建 |
| T16 | 密钥与提示注入 | 服务层已证（密钥半边） | C5 事件/数据目录搜索+发送拦截（argv/环境靠基线测试，没单独生成备份包再搜）；注入话术经真提取双查 UNVERIFIED |
| T17 | 关闭重启恢复 | 服务层已证（闸/轮次半边） | 紧急停止重启仍在、persist 测试；租约和预算残留全量恢复没验完 |
| T18 | 原生功能回归矩阵 | UNVERIFIED | 完整矩阵没重跑 |
| T19 | 受保护路径哈希守卫 | 部分 | C3 脏文件哈希不变进正式测试；全部受保护目录的跨平台自动守卫还没做成套件地基 |
| T20 | 关闭统一记忆 | 服务层已证（job 半边） | disabled 零 job 有测试；canary 验上下文「不读取」要真模型 |

## 安全负例（这轮真跑的，进 pnpm check）

| 组 | 用例 | 在哪 |
|---|---|---|
| 身份 | 伪造 UI 包凭据不退回 owner、超声明调用全 403+审计 | security-stage6 C4 |
| 权限 | 严格监督真阻塞、只读任务写不进主工作区、越界点名文件、硬规则拒自批提权/绕预算/关审计/屏蔽停止 | security-stage6 C2、b67-isolation-gate |
| 秘密 | 数据目录全量搜不到假 Key、深层 .env 提醒、发送 409+放一次+记住+移出再拦、令牌文件 0600/关机删 | security-stage6 C5 |
| 停止 | 紧急停止取消在跑+拒新轮次+重启仍在、使命暂停真停、工具同号不执行两遍 | security-stage6 C6 |
| 备份 | 不在本线范围，见备份线交付 | — |

没验证的边界，集中写清：真账号和真模型（额度未申请，8.10 仅跑已登录 agy）、真实浏览器
里的宿主桥（渲染器单测顶替了 iframe）、Windows 权限位（0600/0700
在 Windows 只是尽力）、Windows/macOS OS 级沙箱未实现（Linux 已通过
`bubblewrap` 验证 `file_view`/`clean_profile`/`network` 内核金丝雀，
详见 `stage8-process-sandbox.test.js`；但共用受管登录态目录的第三方
harness 轮次本身尚未套进 `bwrap` 执行，故单次审查会话仍如实标
`unverified`）。
