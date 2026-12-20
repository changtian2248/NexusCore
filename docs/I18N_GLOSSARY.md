# NexusCore 术语表 / Terminology Glossary

> 界面、README、命令手册和 CLI 帮助共用这一份对照。新文案先查这里；这里没有的
> 概念先补进表再写文案，别在各处各译一份。命令手册双版（CLI 线）直接引用本表。
>
> The UI, both READMEs, the command manual, and CLI help all share this table.
> Check here before writing new copy; if a concept isn't listed, add it here
> first instead of inventing a translation in place.

## 核心概念 / Core concepts

| 中文 | English | 说明 / Notes |
|---|---|---|
| 执行器 | executor (harness) | 界面里用 **executor**；技术文档首次出现可写 executor (harness)，之后统一 executor。代码标识符仍是 `harness`，不翻译。UI copy says **executor**; code identifiers stay `harness`. |
| 供应商 | provider | 模型 API 的提供方（地址、协议、凭据）。The model API vendor: endpoint, protocol, credentials. |
| 执行器实例 | executor instance | 简称「实例 / instance」：一家执行器 × 一份受管配置 × 一组凭据引用。One executor with one managed configuration and credential reference. |
| 凭据 | credential | API Key、登录令牌等。永不回显明文，只显示遮盖形式。Never shown in plain text. |
| 账号与额度池 | accounts & quota pools | |
| 槽位 | slot | 一份托管安装（某个版本的执行器 + 独立 home）。A managed installation of one executor version with its own home. |
| Profile | profile | 不翻译，英文小写 profile，句首大写。 |
| 模型目录 | model catalog | |
| 模型画像 | model profile | 能力评分，不是配置 Profile；英文用 model profile 避免和 profile 混。Capability ratings, not a config profile. |
| 能力画像 | capability profile | 团队派单用的那份评分。The ratings team dispatch scores against. |
| 会话 | session | |
| 轮次 | turn | 一次发送到结束。One send-to-finish cycle. |
| 草稿会话 | draft session | 首轮成功前还能换执行器。 |
| 原生上下文 | native context | 执行器自己那边的会话状态；建立后执行器锁定。The executor's own session state; once it exists, the executor is locked. |
| 团队 | team | |
| 负责人 | lead | 团队里指 lead 成员；任务的「负责人」是 assignee，别混。The team lead. A task's owner is the **assignee**. |
| 成员 | member | |
| 任务 | task | |
| 派单 | dispatch | 自动派单 = auto-dispatch；重派 = reassign。 |
| 信箱 / 收件箱 | mailbox / inbox | |
| 写入隔离 | write isolation | worktree / 隔离副本 (isolated copy) / 写锁 (write lock) / 共享 (shared)。 |
| 使命 | mission | 长期目标 + 周期唤醒。A long-running goal with scheduled wake-ups. |
| 周期 | cycle | 使命的一次唤醒执行。One wake-up run of a mission. |
| 唤醒 | wake-up（名词）/ wake（动词） | |
| 记忆 | memory | NexusMemory 是产品名，不翻译。 |
| 作用域（记忆域） | scope | 界面旧文案有「记忆域」，英文统一 scope。 |
| 条目 | entry | 记忆条目 = memory entry。 |
| 接管 | takeover | NexusCore 接管执行器的原生记忆。NexusCore taking over an executor's native memory. |
| 注入 | injection | 把记忆索引放进提示词。 |
| 演化 | evolution | Agent 派生与改进提案的工作空间。 |
| 派生 | derive / derived | |
| 换绑 | rebinding | 保留身份换执行器/模型。 |
| 工作空间 | workspace | 界面顶层的五个区。会话的「工作目录」是 working directory，别混。The five top-level areas. A session's folder is its **working directory**. |
| UI 包 | UI pack | 宿主管理器 = host manager。 |

## 权限、审批与预算 / Permissions, approvals, budget

| 中文 | English | 说明 / Notes |
|---|---|---|
| 审批 | approval | 审批收件箱 = approval inbox；待审批 = awaiting approval / pending approval。 |
| 批准 / 拒绝 | approve / reject | 决策中心里也用 approve / reject，不用 allow/deny 混指。 |
| 决策 | decision | 使命向用户提的问题。决策中心 = decision center。 |
| 权限模式 | permission mode | 预设 = preset；完全放行 = full access。 |
| 推理强度 | reasoning effort | 界面短标签可用 Effort。 |
| 预算 | budget | 硬上限 = hard cap；软上限/软提醒 = soft cap / soft warning。 |
| 额度 | quota | 供应商那边的量；本地记的账是账本 ledger。 |
| 账本 | ledger | 唯一预算闸 = the single budget gate。 |
| 预留 / 结算 / 释放 | reserve / settle / release | 名词：reservation / settlement。未知用量预留 = unknown-usage reserve。 |
| 用量 | usage | 官方用量 = provider-reported usage；本地估算 = local estimate；模拟数字 = simulated numbers。 |
| 工具桥 | tool bridge | MCP/CLI 工具通道。轮次级凭据 = per-turn credential。 |
| 受管配置 | managed configuration | NexusCore 生成并维护的执行器配置。 |
| 备份 / 恢复 | backup / restore | 预设 = preset；归档 = archive（备份文件）/ archive（动词，团队归档）。 |

## 诚实状态 / Honest status

这组词是产品的立场，翻译时不许软化。These terms carry the product's stance;
don't soften them in translation.

| 中文 | English | 说明 / Notes |
|---|---|---|
| 未验证 | unverified | 没在真实链路上跑过。Never run end to end for real. |
| 零成本探针通过 | zero-cost probes passed | 短标签：探针通过·未真测 = probes passed · not yet run for real。 |
| 真实端到端通过 | verified end to end | 只有这个等级能显示「就绪 / ready」和「推荐 / recommended」。 |
| 就绪（已真测） | ready (verified) | |
| 模拟 | simulated | 模拟执行器 = simulated executor；mock 只出现在代码和技术文档里。 |
| 历史记录（不算验证） | historical record (not verification) | 旧路径跑过但证据没入库。 |
| 已实现·未验证 | implemented · unverified | |
| 受限 | limited | |
| 不支持 / 不兼容 | unsupported / incompatible | 能力没有 = unsupported；版本对不上 = incompatible。 |
| 未安装 / 未配置 / 已封禁 | not installed / not configured / blocked | |
| 证据 | evidence | 入库的真测记录。Committed records of real runs. |
| 夹具 | fixture | 假进程测试，只算回归。Fake-process tests; regression only. |

## 通用界面词 / Common UI words

| 中文 | English |
|---|---|
| 设置 | Settings |
| 新建… | New …（按钮）/ Create …（对话框标题也用 New …） |
| 保存 / 取消 / 关闭 / 刷新 / 重试 | Save / Cancel / Close / Refresh / Retry |
| 加载中… / 正在读取… | Loading… / Reading… |
| 暂无数据 | No data yet |
| 操作失败 | Something went wrong（带具体原因时写清哪步失败） |
| 本地服务 | local service |
| 跟随系统 | Match system |
| 主题 / 浅色 / 深色 | Theme / Light / Dark |
| 语言 | Language |
| 快捷键 | Keyboard shortcuts |
| 命令面板 | Command palette |
| 首次上手向导 | Setup wizard |
| 安装中心 | Install center |
| 一键安装 | One-click install |
| 只读 | read-only |
| 已暂停 / 恢复 | Paused / Resume |
| 未知 | Unknown |
| 不指定 | Not specified（下拉里表示「用默认」时写 Executor default 之类具体话） |

## 写法约定 / Style rules

- 英文给真用户看：短句、主动语态、说清后果（「装了不等于验过」→
  "Installed doesn't mean verified."），不逐字对译中文的语序。
- English copy is for real users: short sentences, active voice, plain
  consequences. Don't mirror Chinese word order.
- 数字和单位：`4 亿 token` → `400M tokens`；token 在英文里可数（tokens），
  中文文案保持 token。占位符 `{count}` 两边必须同名，齐全性测试会查。
- 产品名和代码标识符不翻译：NexusCore、NexusMemory、`cc-haha`、`dsh`、
  错误码（`NXC-…`）、环境变量、文件路径。
- 枢核是中文品牌名，英文版不硬译：标题用 NexusCore，助手名也用 NexusCore。
  枢核 is the Chinese brand name; the English UI just says NexusCore.
- 省略号统一 `…`，破折号英文用 `—` 且不加空格也可以，全仓现有文案带空格，
  跟随现有。引号：中文「」，英文 “ ” 或直接不用。
- 不虚报：没验证的功能在两种语言里都要标未验证，英文版不许比中文版乐观。
  The English version must never sound more finished than the Chinese one.
