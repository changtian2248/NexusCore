# A3 契约冻结结论（2026-12-21，第七阶段线三）

先说结论：**冻的是已经被五家真跑证明的语义和已经落地的形状，
不是那份没人实现的 `HarnessAdapterV2` 接口。** 硬冻一个零实现的
接口只会让下一家适配器在假接口和真运行时之间二选一，然后打特例
补丁——草案文件头上自己写着不许这么干。

真实接口在 `packages/contracts/src/adapter.ts`（v1 增量）。它在
第二到第六阶段陆续长出了实例运行上下文、工具通道句柄、审批回调、
权限解析、供应商事实。Claude Code、cc-haha、mcode、DSH、Hermes
都用这份形状真跑过读+写、续接、重启（证据格子见
`apps/server/src/conformance/cells.ts`，套件机器对账）。这份形状
从现在起是冻结面：改它要走版本和迁移，不再随手加可选字段绕过
语义讨论。

## 逐条款对账

| 草案条款 | 结论 | 证据或例外 |
|---|---|---|
| 错误分类枚举（18 类）+ 两条硬规则 | **冻结**。已从 index 导出，分类器在用 | A2 122 份原始录制回放（`a19-conformance`）；回放抓到 DSH 会话不存在和坏预设两个漏认，已修。限流/额度/封禁/模型撤销仍是 `pending_real_call`，位置冻结、形状未实测，如实标着 |
| 能力声明三态（supported/unsupported/unknown+解锁） | **语义冻结，形状以矩阵为准** | 矩阵等级 + `CONFORMANCE_UNKNOWNS` 的解锁条件实现了这个语义；`Capability<T>` 泛型本身没人用，不冻 |
| 工具通道句柄（轮次级 capability、0600、不进 argv） | **冻结（adapter.ts 的落地版）** | 五家里四家真模型调通 MCP 桥。例外：Hermes 故意不接（常驻 gateway 缓存旧环境），agy 没账号 |
| 审批回调 + 权限降级必须明说 | **冻结** | Claude 真审批回流（a7）；Codex RPC 协议级。例外：cc-haha/DSH/mcode 只有事前档位，Hermes 连档位都没有——降级说明每轮可见，这正是契约要求的行为，不是违规 |
| 会话身份（kind 是服务端事实） | **冻结** | `session.ts` 唯一来源，C7 落库。草案的 `sessionIdentitySchema` 没落地，归属关系在各表里，不冻那份聚合形状 |
| 受管配置流水线（预览/漂移/回滚） | **语义冻结，形状以 providers.ts 为准** | A4 真落地且多家真跑；草案 `ManagedConfigPlan` 和真实形状不一致，退役 |
| 供应商/实例/模型目录 | **形状以 providers.ts 为准** | `modelCatalogEntrySchema` 真在用（冻结）；草案 provider/instance schema 退役，providers.ts 头上早写了这个判断 |
| 有效配置快照（四级解析） | **未冻结** | 设置解析在服务端内部，没形成跨适配器契约。真需要时另开版本 |
| 附件 | **未冻结** | A2 推翻了 @ 展开假设，但附件真路径还没做。冻一个没人走的形状没意义 |
| v2 新增事件（compacted/model.replaced/unknown_event 等） | **部分** | approval 两条已是服务端事件。`model.replaced`、`context.compacted`、`adapter.unknown_event` 没落地——mcode 换模型目前只进诊断文本。这是已知缺口，列在下面 |
| 健康检查三档 | **语义冻结** | `ok` 不是 ready：展示状态由安装/配置轴 + 验证轴推导，honest-state 收口。健康检查端点本身没按三档做，不冻形状 |
| `HarnessAdapterV2` 整接口 | **退役** | 零实现。config_schema/auth_methods/health_check 这些面在服务端服务层长成了别的样子（providers/auth/install），硬拉回适配器接口是重构不是冻结 |

## 五家例外清单（冻结不掩盖这些）

- **cc-haha**：没有逐动作审批；取消没真测；真账号登录和 Grok 通道没账号。只黑盒观察，没读过源码。
- **DSH**：DeepSeek 官方路由没真 Key，自定义供应商真通；槽位一键安装的包能不能跑没真测。
- **mcode**：取消那轮 sleep 被它自己的权限确认拦下，取消没验成，矩阵 limited。自定义供应商还要 MiniMax 登录或官方 Key 打底。
- **Hermes**：取消只停客户端，常驻 gateway 还在；工具桥故意不接；没有权限模式；证据没记版本号，版本失效对它不生效。
- **Claude Code**：官方账号登录没跑，API Key 链路全通。
- **Codex / agy**：整家 unknown。Codex 免登录拉到 12 个模型、协议级审批测试过，真链路等补验线（青柠已本人登录，线三没碰账号）；agy 只真探测未登录，输出格式本身还没核。解锁条件在 `CONFORMANCE_UNKNOWNS`，它们不挡语义冻结，也没人许把它们说成通的。

## 冻结之后怎么改

1. 冻结面（adapter.ts、错误枚举、事件、矩阵等级语义）改形状要升
   `ADAPTER_PROTOCOL_VERSION` 并写迁移说明；加可选字段也要在本文
   记一笔为什么它不是语义变更。
2. 真实脱敏样本进契约测试，手写夹具只补负例（任务书规矩 1）。
   成功路径夹具还剩一些在 `apps/server/test/fixtures/`，真档每跑
   一家就退役一批，不一次性删光断回归。
3. `contract-v2.ts` 保留作历史和仍在用的几份 schema（错误枚举、
   模型目录条目），文件头已改成冻结结论指针。新代码不许再往里
   加草案形状。

已知缺口，排给后续：`model.replaced` / `adapter.unknown_event`
事件、附件真路径、限流/额度类错误的真样本、Hermes 版本记录、
旁路表（供应商/设置/工具桥的 `CREATE TABLE IF NOT EXISTS` 不在
迁移版本里，快照覆盖数据但结构变化没版本号）。
