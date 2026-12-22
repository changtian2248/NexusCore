# CLI 覆盖盘点：UI 操作面 vs 命令面

> 这一份由 `scripts/cli-docs.mjs` 生成，别手改。命令那一侧读命令表，
> 路由那一侧现扫服务端源码，验证等级读 `apps/server/test/cli.test.ts` 里
> 真跑过的调用。所以它不会悄悄过期：服务端加了路由没加命令，下面立刻
> 多一行；命令没进测试，等级就是 C，装不出来。

## 先说结论

桌面 UI 本来就基本是壳。它在 `apps/desktop/renderer/src/lib/api.ts` 和
`features/m5/*`、`features/ct5/*` 等客户端里全走服务端 REST，没有发现
需要搬到共用层的大块私藏业务逻辑。真正缺的是命令面本身：这一刀之前，
仓库里唯一叫 CLI 的东西是 `apps/server/src/tool-bridge/cli.ts`，那是轮次内
工具桥，靠轮次 capability 提供 `list` / `call`，不是产品 CLI。

现在服务端有 **394 条 `/api/v1` 路由注册**，命令表有
**404 条命令**。CLI 不直连 SQLite，它和 UI 调同一套服务端
REST，所以预算闸、审批、记忆强制和单实例锁只有一份实现。服务端没起时
CLI 自己拉起一个；桌面开着时它读数据目录里的 `runtime/server.json` 接上
同一个实例。

| 等级 | 条数 | 意思 |
| --- | ---: | --- |
| A | 379 | 成功路径在测试里真跑过，进了命令手册 |
| B | 11 | 只测到服务端明确拒绝（退出码对、错误码对），没测到成功 |
| C | 14 | 命令在，证据不在 |

B 不冒充 A。执行器用的是 mock，供应商上游是本机小 HTTP 服务，审批用的是
脚本化适配器，所以 A 证明的是 CLI 到服务端的接线，不是任何一家真实执行器
的端到端。

## 没有命令的路由（4 条）

- `POST /api/v1/memory/tools/:tool`
- `POST /api/v1/ui-packs/:id/credential`
- `GET /api/v1/ui-packs/_sdk/nexus-ui.js`
- `GET /api/v1/ui-packs/:id/files/*`

`POST /api/v1/memory/tools/:tool` 是轮次内工具桥给执行器用的，靠轮次 capability 鉴权，人不该在终端里调它——人调的是 `memory` 那组命令。`POST /api/v1/ui-packs/:id/credential` 是宿主桥给 UI 包签短期凭据的口，凭据不该出现在终端输出和 shell 历史里，故意不做命令（确认能力有 `ui-pack confirm-capabilities`）。静态 UI 包文件、SDK 脚本和 WebSocket 同样没做成命令：前两个是给浏览器喂的资源，
事件走 REST 轮询（`nexuscore events`），脚本里反而更好用。

## 只属于界面的东西

主题、外观和置顶会话以前只在 UI 的 `localStorage` 里，备份带不走；现在
服务端为准（`preference list/set`），终端里也读写同一份。留在界面里的只有
语言选择本身和 UI 包自己的存储：CLI 跟随系统语言，`--lang` 能盖，每个
请求还盖上 Accept-Language，服务端文案跟同一门语言（docs/I18N.md）。

## 全部命令

| 命令 | 做什么 | 路由 | 等级 | 没真测的话卡在哪 |
| --- | --- | --- | --- | --- |
| `nexuscore version` | CLI 版本、数据目录，以及服务端在不在 | 本地 / 组合 | A |  |
| `nexuscore doctor` | 自检：Node、数据目录、服务端、执行器 | 本地 / 组合 | A |  |
| `nexuscore commands` | 全部命令清单（--json 给脚本和文档对账用） | 本地 / 组合 | A |  |
| `nexuscore server status` | 服务端在不在、哪个端口、谁拉起来的数据目录 | 本地 / 组合 | A |  |
| `nexuscore server start` | 拉起服务端（已经在跑就直说，不开第二个） | 本地 / 组合 | A |  |
| `nexuscore server stop` | 停掉这个数据目录的服务端 | 本地 / 组合 | A |  |
| `nexuscore health` | 服务端健康与 API 版本 | `GET /api/v1/health` | A |  |
| `nexuscore runtime` | 服务端进程信息：pid、端口、启动时间、后台执行器指派 | `GET /api/v1/runtime` | A |  |
| `nexuscore events` | 全局事件流（支持尾页、before_seq 倒序翻页与按会话过滤） | `GET /api/v1/events` | A |  |
| `nexuscore harness list` | 七家执行器的诚实状态：装没装、配没配、验证到哪一步 | `GET /api/v1/harnesses` | A |  |
| `nexuscore harness models` | 这家现在报得出来的模型 | `GET /api/v1/harnesses/{harness}/models` | A |  |
| `nexuscore harness model-catalog` | 统一模型目录，含来源和目录为什么可能不全 | `GET /api/v1/harnesses/{harness}/model-catalog` | A |  |
| `nexuscore harness capabilities` | 这家真实探到的能力（不是宣传页上的） | `GET /api/v1/harnesses/{harness}/capabilities` | A |  |
| `nexuscore harness permission-presets` | 权限预设在这家实际意味着什么，含降级说明 | `GET /api/v1/harnesses/{harness}/permission-presets` | A |  |
| `nexuscore harness auth-methods` | 这家支持哪些登录方式 | `GET /api/v1/harnesses/{harness}/auth-methods` | A |  |
| `nexuscore harness model-support` | 每家能配什么、模型目录的边界 | `GET /api/v1/model-support` | A |  |
| `nexuscore breaker list` | 断路器与预批准转移链 | `GET /api/v1/breakers` | A |  |
| `nexuscore breaker reset` | 手动闭合一个断路器（登录修好了不用等冷却） | `POST /api/v1/breakers/{key}/reset` | A |  |
| `nexuscore breaker failover-chain` | 登记这个实例出事时允许转去哪几个实例 | `PUT /api/v1/breakers/failover-chains/{instance-id}` | A |  |
| `nexuscore session list` | 会话列表 | `GET /api/v1/sessions` | A |  |
| `nexuscore session create` | 新建会话（直接指定执行器；用实例开见 instance session） | `POST /api/v1/sessions` | A |  |
| `nexuscore session show` | 一个会话的全部设置与状态 | `GET /api/v1/sessions/{session-id}` | A |  |
| `nexuscore session update` | 改会话设置（换执行器、模型、权限、工作区…） | `PATCH /api/v1/sessions/{session-id}` | A |  |
| `nexuscore session send` | 发一条消息，--wait 等这一轮跑完并把回复打出来 | 本地 / 组合 | A |  |
| `nexuscore session cancel` | 取消正在跑的这一轮 | `POST /api/v1/sessions/{session-id}/cancel` | A |  |
| `nexuscore session events` | 这个会话的事件（消息、工具调用、用量、审批） | 本地 / 组合 | A |  |
| `nexuscore session tool-audit` | 这个会话调过哪些 NexusCore 工具（参数已脱敏） | `GET /api/v1/sessions/{session-id}/tool-audit` | A |  |
| `nexuscore session deletion-preview` | 删这个会话会连带删掉什么 | `GET /api/v1/sessions/{session-id}/deletion-preview` | A |  |
| `nexuscore session delete` | 删会话，连带清理凭据、事件和派生关系 | `DELETE /api/v1/sessions/{session-id}` | A |  |
| `nexuscore session credential-revoke` | 吊销这个会话的旧凭据和轮次工具凭据 | `DELETE /api/v1/sessions/{session-id}/credential` | A |  |
| `nexuscore session instance` | 这个会话绑的执行器实例 | `GET /api/v1/sessions/{session-id}/instance` | A |  |
| `nexuscore session instance bind` | 把会话绑到一个实例（凭据和受管配置从实例来） | `PUT /api/v1/sessions/{session-id}/instance` | B | 要一家真执行器的会话和同家实例；测到跨家绑定的明确拒绝 |
| `nexuscore session instance unbind` | 解绑实例 | `DELETE /api/v1/sessions/{session-id}/instance` | A |  |
| `nexuscore session memory settings` | 这个会话的记忆模式 | `GET /api/v1/sessions/{session-id}/memory-settings` | A |  |
| `nexuscore session memory settings-set` | 改记忆模式：default / no_read / read_only / disabled | `PATCH /api/v1/sessions/{session-id}/memory-settings` | A |  |
| `nexuscore session memory binding` | 这个会话绑了哪些记忆作用域，以及为什么 | `GET /api/v1/sessions/{session-id}/memory-binding` | A |  |
| `nexuscore session memory injection` | 下一轮会注入什么记忆（关了读取时这里也会被服务端拒） | `GET /api/v1/sessions/{session-id}/memory-injection` | A |  |
| `nexuscore session memory remember` | 显式记住一条（你说的，不是模型猜的） | `POST /api/v1/sessions/{session-id}/memory/remember` | A |  |
| `nexuscore session memory forget` | 显式忘记一条记忆 | `POST /api/v1/sessions/{session-id}/memory/forget` | A |  |
| `nexuscore vault status` | 凭据后端是谁、锁没锁 | `GET /api/v1/credentials/vault` | A |  |
| `nexuscore vault init` | 给口令库设口令 | `POST /api/v1/credentials/vault/initialize` | A |  |
| `nexuscore vault unlock` | 解锁口令库 | `POST /api/v1/credentials/vault/unlock` | A |  |
| `nexuscore vault lock` | 锁上口令库 | `POST /api/v1/credentials/vault/lock` | A |  |
| `nexuscore provider support` | 每家能接哪种供应商、有哪些配置字段 | `GET /api/v1/provider-support` | A |  |
| `nexuscore provider list` | 供应商列表（密钥只显示设没设和末四位） | `GET /api/v1/providers` | A |  |
| `nexuscore provider create` | 新建供应商 | `POST /api/v1/providers` | A |  |
| `nexuscore provider show` | 一个供应商的全部配置 | `GET /api/v1/providers/{provider-id}` | A |  |
| `nexuscore provider update` | 改供应商，默认立刻重新生成引用它的实例配置 | `PATCH /api/v1/providers/{provider-id}` | A |  |
| `nexuscore provider impact` | 动它会影响哪些实例和会话 | `GET /api/v1/providers/{provider-id}/impact` | A |  |
| `nexuscore provider delete` | 删供应商 | `DELETE /api/v1/providers/{provider-id}` | A |  |
| `nexuscore provider credential set` | 写入或更换密钥（只进不出） | `PUT /api/v1/providers/{provider-id}/credential` | A |  |
| `nexuscore provider credential import` | 从环境变量、env 文件或纯文本文件导入密钥 | 本地 / 组合 | A |  |
| `nexuscore provider credential clear` | 清掉密钥 | `DELETE /api/v1/providers/{provider-id}/credential` | A |  |
| `nexuscore provider proxy-credential set` | 写入或更换代理认证凭据（username:password 或完整代理 URL，只进不出） | `PUT /api/v1/providers/{provider-id}/proxy-credential` | A |  |
| `nexuscore provider proxy-credential import` | 从环境变量或文件导入代理认证凭据（完整代理 URL 会自动剥离入库） | 本地 / 组合 | A |  |
| `nexuscore provider proxy-credential clear` | 清掉供应商代理认证凭据 | `DELETE /api/v1/providers/{provider-id}/proxy-credential` | A |  |
| `nexuscore provider models fetch` | 去上游拉模型目录（你点了才发请求，手填条目不被覆盖） | `POST /api/v1/providers/{provider-id}/models/fetch` | A |  |
| `nexuscore provider import cc-haha preview` | 只读探测 cc-haha 已有供应商，逐项预览（Key 只报有没有） | `POST /api/v1/providers/import/cc-haha/preview` | A |  |
| `nexuscore provider import cc-haha` | 把预览里点名的 cc-haha 供应商导进来，Key 直接进凭据库 | `POST /api/v1/providers/import/cc-haha` | A |  |
| `nexuscore instance list` | 执行器实例列表 | `GET /api/v1/instances` | A |  |
| `nexuscore instance create` | 新建实例：执行器 × 供应商 × 默认值，有自己的受管目录 | `POST /api/v1/instances` | A |  |
| `nexuscore instance show` | 一个实例的全部配置 | `GET /api/v1/instances/{instance-id}` | A |  |
| `nexuscore instance update` | 改实例（执行器本身不能换，要换就克隆） | `PATCH /api/v1/instances/{instance-id}` | A |  |
| `nexuscore instance clone` | 克隆实例（新 id、新受管目录，可以顺手换供应商） | `POST /api/v1/instances/{instance-id}/clone` | A |  |
| `nexuscore instance delete` | 删实例 | `DELETE /api/v1/instances/{instance-id}` | A |  |
| `nexuscore instance impact` | 动它会影响谁 | `GET /api/v1/instances/{instance-id}/impact` | A |  |
| `nexuscore instance quota-pool` | 它挂在哪个额度池上、池里还剩什么 | `GET /api/v1/instances/{instance-id}/quota-pool` | A |  |
| `nexuscore instance capabilities` | 按这个实例的真实配置探到的能力 | `GET /api/v1/instances/{instance-id}/capabilities` | A |  |
| `nexuscore instance model-catalog` | 这个实例能选的模型 | `GET /api/v1/instances/{instance-id}/model-catalog` | A |  |
| `nexuscore instance effective-config` | 最终生效的配置，以及每一项是哪一层定的 | `GET /api/v1/instances/{instance-id}/effective-config` | A |  |
| `nexuscore instance connection-test` | 连接测试三档：local / auth / real_call | `POST /api/v1/instances/{instance-id}/connection-test` | A |  |
| `nexuscore instance native-assets` | 这家原生目录里有什么（skills、命令、配置…） | `GET /api/v1/instances/{instance-id}/native-assets` | A |  |
| `nexuscore instance terminal-command` | 想直接在终端里跑这家原生 CLI 时该敲什么 | `GET /api/v1/instances/{instance-id}/terminal-command` | A |  |
| `nexuscore instance credential set` | 给实例单独的密钥（不给就用供应商那把） | `PUT /api/v1/instances/{instance-id}/credential` | A |  |
| `nexuscore instance credential import` | 从环境变量或文件导入实例密钥 | 本地 / 组合 | A |  |
| `nexuscore instance credential clear` | 清掉实例自己的密钥，回到供应商那把 | `DELETE /api/v1/instances/{instance-id}/credential` | A |  |
| `nexuscore instance proxy-credential set` | 给实例设置代理认证凭据（只进不出，运行子进程时注入 env） | `PUT /api/v1/instances/{instance-id}/proxy-credential` | A |  |
| `nexuscore instance proxy-credential import` | 从环境变量或文件导入实例代理认证凭据（完整 URL 自动剥离） | 本地 / 组合 | A |  |
| `nexuscore instance proxy-credential clear` | 清掉实例代理认证凭据 | `DELETE /api/v1/instances/{instance-id}/proxy-credential` | A |  |
| `nexuscore instance managed-config` | 受管配置的计划与漂移（谁在 NexusCore 外面改过） | `GET /api/v1/instances/{instance-id}/managed-config` | A |  |
| `nexuscore instance managed-config apply` | 把受管配置真写下去 | `POST /api/v1/instances/{instance-id}/managed-config/apply` | A |  |
| `nexuscore instance managed-config history` | 受管配置的历史版本 | `GET /api/v1/instances/{instance-id}/managed-config/history` | A |  |
| `nexuscore instance managed-config rollback` | 回滚受管配置 | `POST /api/v1/instances/{instance-id}/managed-config/rollback` | A |  |
| `nexuscore instance session` | 用这个实例开会话（凭据、模型、权限默认都从实例来） | `POST /api/v1/instances/{instance-id}/sessions` | B | 实例是 claude-code 的，这台机器没装那一家；测到服务端明确拒绝（退出 6） |
| `nexuscore instance auth-probe` | 探一下登录态（零成本，不发模型请求） | `GET /api/v1/instances/{instance-id}/auth-probe` | A |  |
| `nexuscore instance login` | 发起官方登录流程，返回一个 attempt 供轮询 | `POST /api/v1/instances/{instance-id}/login` | C | 要真账号登录，这条线不登录任何账号 |
| `nexuscore instance login-attempts` | 这个实例的登录尝试 | `GET /api/v1/instances/{instance-id}/login-attempts` | A |  |
| `nexuscore login-attempt show` | 一次登录尝试到哪一步了 | `GET /api/v1/login-attempts/{attempt-id}` | B | 要真账号登录，这条线不登录任何账号 |
| `nexuscore login-attempt cancel` | 取消登录尝试 | `POST /api/v1/login-attempts/{attempt-id}/cancel` | C | 要真账号登录，这条线不登录任何账号 |
| `nexuscore quota-pool list` | 额度池列表 | `GET /api/v1/quota-pools` | A |  |
| `nexuscore quota-pool create` | 新建额度池 | `POST /api/v1/quota-pools` | A |  |
| `nexuscore quota-pool show` | 一个额度池 | `GET /api/v1/quota-pools/{pool-id}` | A |  |
| `nexuscore quota-pool supply` | 池子现在供得起多少（订阅窗口、API 余额各算各的） | `GET /api/v1/quota-pools/{pool-id}/supply` | A |  |
| `nexuscore quota-pool delete` | 删额度池 | `DELETE /api/v1/quota-pools/{pool-id}` | A |  |
| `nexuscore account list` | 订阅账号列表（只有你登记的提示，没有凭据） | `GET /api/v1/subscription-accounts` | A |  |
| `nexuscore account create` | 登记一个订阅账号 | `POST /api/v1/subscription-accounts` | A |  |
| `nexuscore account update` | 改订阅账号登记 | `PATCH /api/v1/subscription-accounts/{account-id}` | A |  |
| `nexuscore account delete` | 删订阅账号登记（不动官方账号本身） | `DELETE /api/v1/subscription-accounts/{account-id}` | A |  |
| `nexuscore settings defaults` | 全局默认 | `GET /api/v1/settings/defaults` | A |  |
| `nexuscore settings defaults-set` | 改全局默认 | `PATCH /api/v1/settings/defaults` | A |  |
| `nexuscore approval list` | 统一审批收件箱：工具、预算、团队超授权、记忆规则都在这 | `GET /api/v1/approvals` | A |  |
| `nexuscore approval show` | 一条审批的细节：谁想干什么、风险在哪 | `GET /api/v1/approvals/{approval-id}` | A |  |
| `nexuscore approval decide` | 批或拒一条（CLI 会先取 action_hash 和 version，不用你抄） | 本地 / 组合 | A |  |
| `nexuscore approval decide-many` | 同一个决定批多条，每条单独回结果 | 本地 / 组合 | B | 测试里那条是写到工作区外的高风险条目，服务端不许批量批准，所以只测到拒绝和退出 6；批量批准低风险条目还没测 |
| `nexuscore budget ledger` | 全局账本汇总 | `GET /api/v1/budget/ledger` | A |  |
| `nexuscore budget receipts` | 预算收据：每一笔预留、结算、释放 | `GET /api/v1/budget/receipts` | A |  |
| `nexuscore budget global-pool-set` | 设全局预算池 | `PATCH /api/v1/budget/global-pool` | A |  |
| `nexuscore team list` | 团队列表 | `GET /api/v1/teams` | A |  |
| `nexuscore team create` | 建团队：一个 lead，加上任意个成员 | `POST /api/v1/teams` | A |  |
| `nexuscore team show` | 团队详情：成员、任务、状态 | `GET /api/v1/teams/{team-id}` | A |  |
| `nexuscore team update` | 改团队设置，或人工放行被轮次预算卡住的讨论 | `PATCH /api/v1/teams/{team-id}` | A |  |
| `nexuscore team pause` | 暂停团队 | `POST /api/v1/teams/{team-id}/pause` | A |  |
| `nexuscore team resume` | 恢复团队 | `POST /api/v1/teams/{team-id}/resume` | A |  |
| `nexuscore team archive` | 归档团队 | `POST /api/v1/teams/{team-id}/archive` | A |  |
| `nexuscore team complete` | 收尾团队 | `POST /api/v1/teams/{team-id}/complete` | A |  |
| `nexuscore team events` | 团队事件流（支持尾页与 before_seq） | `GET /api/v1/teams/{team-id}/events` | A |  |
| `nexuscore team policy` | 派单策略与隔离模式 | `GET /api/v1/teams/{team-id}/policy` | A |  |
| `nexuscore team policy-set` | 改派单策略 | `PATCH /api/v1/teams/{team-id}/policy` | A |  |
| `nexuscore team budget` | 团队预算状态 | `GET /api/v1/teams/{team-id}/budget` | A |  |
| `nexuscore team budget-set` | 改团队预算 | `PATCH /api/v1/teams/{team-id}/budget` | A |  |
| `nexuscore team reservations` | 团队的预算预留 | `GET /api/v1/teams/{team-id}/budget/reservations` | A |  |
| `nexuscore team approvals` | 这个团队的超授权请求 | `GET /api/v1/teams/{team-id}/approvals` | A |  |
| `nexuscore team approval approve` | 批准团队请求，服务端真把人建出来并投递 brief | `POST /api/v1/teams/{team-id}/approvals/{approval-id}/approve` | C | 要团队真跑出待审批的工具调用 |
| `nexuscore team approval reject` | 拒绝团队请求 | `POST /api/v1/teams/{team-id}/approvals/{approval-id}/reject` | C | 同上 |
| `nexuscore team member add` | 加一个成员 | `POST /api/v1/teams/{team-id}/members` | A |  |
| `nexuscore team member update` | 改成员配置 | `PATCH /api/v1/teams/{team-id}/members/{member-id}` | A |  |
| `nexuscore team member pause` | 暂停成员 | `POST /api/v1/teams/{team-id}/members/{member-id}/pause` | A |  |
| `nexuscore team member resume` | 恢复成员 | `POST /api/v1/teams/{team-id}/members/{member-id}/resume` | A |  |
| `nexuscore team member reset` | 重置成员会话（原生会话丢了的时候用） | `POST /api/v1/teams/{team-id}/members/{member-id}/reset` | B | 成员得先 failed/stopped，mock 跑不出这个状态 |
| `nexuscore team member remove` | 移出成员 | `POST /api/v1/teams/{team-id}/members/{member-id}/remove` | A |  |
| `nexuscore team member replace` | 换人，任务可以一起转过去 | `POST /api/v1/teams/{team-id}/members/{member-id}/replace` | A |  |
| `nexuscore team member inbox` | 成员收件箱：投递到哪一步了 | `GET /api/v1/teams/{team-id}/members/{member-id}/inbox` | A |  |
| `nexuscore team member inbox-repair` | 修收件箱里卡住的投递 | `POST /api/v1/teams/{team-id}/members/{member-id}/inbox/repair` | A |  |
| `nexuscore team member instance` | 成员引用的实例 | `GET /api/v1/team-members/{member-id}/instance` | A |  |
| `nexuscore team member instance bind` | 把成员绑到实例 | `PUT /api/v1/team-members/{member-id}/instance` | B | 同上，测到跨家拒绝 |
| `nexuscore team member instance unbind` | 解绑成员的实例 | `DELETE /api/v1/team-members/{member-id}/instance` | A |  |
| `nexuscore team task create` | 建任务 | `POST /api/v1/teams/{team-id}/tasks` | A |  |
| `nexuscore team task list` | 任务列表 | `GET /api/v1/teams/{team-id}/tasks` | A |  |
| `nexuscore team task update` | 改任务 | `PATCH /api/v1/teams/{team-id}/tasks/{task-id}` | A |  |
| `nexuscore team task cancel` | 取消任务 | `POST /api/v1/teams/{team-id}/tasks/{task-id}/cancel` | A |  |
| `nexuscore team task attempts` | 这个任务试过几次、每次怎么收的场 | `GET /api/v1/teams/{team-id}/tasks/{task-id}/attempts` | A |  |
| `nexuscore team task adjudicate` | 裁决卡住的任务：retry / reassign / abandon / accept | `POST /api/v1/teams/{team-id}/tasks/{task-id}/adjudicate` | C | 要两个成员真把同一任务跑出分歧 |
| `nexuscore team task reassign` | 重新派单，指定人或让派单器挑 | `POST /api/v1/teams/{team-id}/tasks/{task-id}/reassign` | A |  |
| `nexuscore team task isolations` | 任务的隔离区（worktree / 副本 / 写锁） | `GET /api/v1/teams/{team-id}/tasks/{task-id}/isolations` | A |  |
| `nexuscore team task merge` | 合并隔离区的改动 | `POST /api/v1/teams/{team-id}/tasks/{task-id}/merge` | B | 要真隔离工作区里的真改动 |
| `nexuscore team task rollback` | 回滚隔离区的改动 | `POST /api/v1/teams/{team-id}/tasks/{task-id}/rollback` | C | 同上 |
| `nexuscore team task diff` | 成员改了什么：真 diff 和冲突双方版本 | `GET /api/v1/teams/{team-id}/tasks/{task-id}/diff` | A |  |
| `nexuscore team task acceptance` | 程序验收账本：每条检查的真退出码和输出 | `GET /api/v1/teams/{team-id}/tasks/{task-id}/acceptance` | A |  |
| `nexuscore team task handoffs` | 这个任务的交接包 | `GET /api/v1/teams/{team-id}/tasks/{task-id}/handoffs` | A |  |
| `nexuscore team task handoff-update` | 改交接包的判断部分，或存档它（程序核实的事实改不了） | `PATCH /api/v1/teams/{team-id}/tasks/{task-id}/handoffs/{handoff-id}` | B | 要真跑完的任务才有交接包；测到不存在交接包的明确 404 |
| `nexuscore team acceptance-commands` | 这个项目记住的常用验收命令（你批过的才记住） | `GET /api/v1/teams/{team-id}/acceptance-commands` | A |  |
| `nexuscore team message` | 以某个成员的身份发团队消息（私信或广播） | `POST /api/v1/teams/{team-id}/messages` | A |  |
| `nexuscore team identity` | 查看团队自签发身份元数据（只显示指纹和作用域，不含明文令牌） | `GET /api/v1/teams/{team-id}/identity` | A |  |
| `nexuscore team identity-rotate` | 轮换团队 lead 或指定成员的自签发身份令牌（明文仅返回一次） | `POST /api/v1/teams/{team-id}/identity/rotate` | A |  |
| `nexuscore team message-verify` | 核验团队消息的身份来源、凭据归属和内容摘要 | `GET /api/v1/teams/{team-id}/messages/{message-id}/verify` | A |  |
| `nexuscore dispatch recommend` | 问派单器这个活该给谁，以及为什么 | `POST /api/v1/dispatch/recommend` | A |  |
| `nexuscore dispatch rules` | 列出全部可编辑的模型/harness 分工规则（按优先级降序） | `GET /api/v1/dispatch/rules` | A |  |
| `nexuscore dispatch rule-show` | 查看单条分工规则详情 | `GET /api/v1/dispatch/rules/{rule-id}` | A |  |
| `nexuscore dispatch rule-create` | 新增一条模型/harness 分工规则（按任务类型或文件路径） | `POST /api/v1/dispatch/rules` | A |  |
| `nexuscore dispatch rule-update` | 修改一条分工规则，下次派单立即生效 | `PATCH /api/v1/dispatch/rules/{rule-id}` | A |  |
| `nexuscore dispatch rule-delete` | 删除一条分工规则 | `DELETE /api/v1/dispatch/rules/{rule-id}` | A |  |
| `nexuscore dispatch rule-match` | 预览某个任务类型或文件路径会命中哪条分工规则 | `POST /api/v1/dispatch/rules/match` | A |  |
| `nexuscore mission list` | 使命列表 | `GET /api/v1/missions` | A |  |
| `nexuscore mission create` | 建使命。CLI 补上契约里必填但多半不用改的项，帮助里都写了默认值 | `POST /api/v1/missions` | A |  |
| `nexuscore mission show` | 使命详情与当前契约版本 | `GET /api/v1/missions/{mission-id}` | A |  |
| `nexuscore mission contract-set` | 修订契约（带 base_version，撞了服务端会拒） | `PATCH /api/v1/missions/{mission-id}/contract` | A |  |
| `nexuscore mission start` | 启动使命 | `POST /api/v1/missions/{mission-id}/start` | A |  |
| `nexuscore mission pause` | 暂停使命 | `POST /api/v1/missions/{mission-id}/pause` | A |  |
| `nexuscore mission resume` | 恢复使命 | `POST /api/v1/missions/{mission-id}/resume` | A |  |
| `nexuscore mission stop` | 停止使命 | `POST /api/v1/missions/{mission-id}/stop` | A |  |
| `nexuscore mission wake` | 现在就唤醒一轮（会花额度，预算闸照常拦） | `POST /api/v1/missions/{mission-id}/wake` | A |  |
| `nexuscore mission events` | 使命事件流（支持尾页与 before_seq） | `GET /api/v1/missions/{mission-id}/events` | A |  |
| `nexuscore mission insights` | 使命洞察：周期、任务、预算、记忆、审查、决策摘要 | `GET /api/v1/missions/{mission-id}/insights` | A |  |
| `nexuscore mission budget` | 使命预算 | `GET /api/v1/missions/{mission-id}/budget` | A |  |
| `nexuscore mission budget-set` | 改使命预算（daily/monthly 是真周期） | `PATCH /api/v1/missions/{mission-id}/budget` | A |  |
| `nexuscore mission budget-increase` | 申请增额，生成一条待你批的决策 | `POST /api/v1/missions/{mission-id}/budget/increase` | A |  |
| `nexuscore mission decisions` | 决策中心里这个使命的条目 | `GET /api/v1/missions/{mission-id}/decisions` | A |  |
| `nexuscore mission decision-create` | 手动建一条决策 | `POST /api/v1/missions/{mission-id}/decisions` | A |  |
| `nexuscore mission decision-respond` | 回应决策（预算增额可以只批一部分） | `POST /api/v1/missions/{mission-id}/decisions/{decision-id}/respond` | A |  |
| `nexuscore mission policy-evaluate` | 问策略引擎：这个动作在当前授权下能不能自己干 | 本地 / 组合 | A |  |
| `nexuscore mission fresh-eyes` | 零记忆审查的运行记录 | `GET /api/v1/missions/{mission-id}/fresh-eyes` | A |  |
| `nexuscore mission fresh-eyes-run` | 真跑一次盲审（C11 隔离核验不过就阻止） | `POST /api/v1/missions/{mission-id}/fresh-eyes/run` | A |  |
| `nexuscore mission fresh-eyes-findings` | 一次审查的发现项 | `GET /api/v1/missions/{mission-id}/fresh-eyes/{run-id}/findings` | A |  |
| `nexuscore mission intake-start` | 一句愿景开始对话建契约，lead 本人追问 | `POST /api/v1/mission-intakes` | A |  |
| `nexuscore mission intake-list` | 进行中的契约讨论 | `GET /api/v1/mission-intakes` | A |  |
| `nexuscore mission intake-show` | 追问、草稿和还缺什么 | `GET /api/v1/mission-intakes/{intake-id}` | A |  |
| `nexuscore mission intake-answer` | 回答追问 | `POST /api/v1/mission-intakes/{intake-id}/answer` | A |  |
| `nexuscore mission intake-confirm` | 确认契约建使命，默认 lead 是谈契约那个会话本人 | `POST /api/v1/mission-intakes/{intake-id}/confirm` | A |  |
| `nexuscore mission intake-abandon` | 放弃这次讨论 | `POST /api/v1/mission-intakes/{intake-id}/abandon` | A |  |
| `nexuscore mission feedback` | 中途说话或手动投喂，下一周期真读到 | `POST /api/v1/missions/{mission-id}/feedback` | A |  |
| `nexuscore mission feedback-list` | 反馈队列和消费记录 | `GET /api/v1/missions/{mission-id}/feedback` | A |  |
| `nexuscore memory scope list` | 记忆作用域 | `GET /api/v1/memory/scopes` | A |  |
| `nexuscore memory scope create` | 建作用域 | `POST /api/v1/memory/scopes` | A |  |
| `nexuscore memory scope index` | 作用域索引，就是会注入给模型的那份 | `GET /api/v1/memory/scopes/{scope-id}/index` | A |  |
| `nexuscore memory scope export` | 导出作用域（配 --json 存文件，memory import 能吃回去） | `GET /api/v1/memory/scopes/{scope-id}/export` | A |  |
| `nexuscore memory scope grants` | 谁能读、能写、能忘 | `GET /api/v1/memory/scopes/{scope-id}/grants` | A |  |
| `nexuscore memory scope grant` | 显式授权 | `POST /api/v1/memory/scopes/{scope-id}/grants` | A |  |
| `nexuscore memory scope revoke` | 撤销显式共享（自动授权归绑定器，从这里删会明确报错） | `DELETE /api/v1/memory/scopes/{scope-id}/grants/{principal-kind}/{principal-id}` | A |  |
| `nexuscore memory project-link` | 把工作区显式关联到已有项目（认不出来的 worktree 走这里） | `POST /api/v1/memory/projects/link` | A |  |
| `nexuscore memory search` | 搜记忆（和模型用的是同一个检索） | `POST /api/v1/memory/tools/nexus_memory.search` | A |  |
| `nexuscore memory entry add` | 写一条记忆 | `POST /api/v1/memory/scopes/{scope-id}/entries` | A |  |
| `nexuscore memory entry show` | 读一条记忆全文 | `GET /api/v1/memory/scopes/{scope-id}/entries/{entry-id}` | A |  |
| `nexuscore memory entry update` | 改一条（带 expected_revision，别人先改了会冲突） | `PATCH /api/v1/memory/scopes/{scope-id}/entries/{entry-id}` | A |  |
| `nexuscore memory entry forget` | 忘记一条 | `POST /api/v1/memory/scopes/{scope-id}/entries/{entry-id}/forget` | A |  |
| `nexuscore memory entry rollback` | 把一条记忆回滚到旧修订（写成新修订，历史不抹） | `POST /api/v1/memory/scopes/{scope-id}/entries/{entry-id}/rollback` | A |  |
| `nexuscore memory entry archive-batch` | 批量归档你点名的条目（可恢复，不是真删） | `POST /api/v1/memory/entries/archive` | A |  |
| `nexuscore memory view-edits` | 你手改过的 Markdown 视图（同步不会覆盖它们） | `GET /api/v1/memory/scopes/{scope-id}/view-edits` | A |  |
| `nexuscore memory view-edit-resolve` | 处置手改：import 写回库，discard 用库里版本覆盖文件 | `POST /api/v1/memory/scopes/{scope-id}/view-edits/{entry-id}/resolve` | A |  |
| `nexuscore memory economy` | 记忆经济账：逐家注入、缓存、检索延迟、后台成本、从没被读过的条目 | `GET /api/v1/memory/economy` | A |  |
| `nexuscore memory import` | 把导出的条目导入作用域 | `POST /api/v1/memory/import` | A |  |
| `nexuscore memory legacy-scan` | 只读扫描旧记忆文件（不改源文件、不写库） | `POST /api/v1/memory/legacy/scan` | A |  |
| `nexuscore memory legacy-import` | 逐项确认后导入旧记忆 | `POST /api/v1/memory/legacy/import` | A |  |
| `nexuscore memory rule-proposals` | 模型提议的规则，等你批 | `GET /api/v1/memory/scopes/{scope-id}/rule-proposals` | A |  |
| `nexuscore memory rule-proposal-respond` | 批或拒一条规则提案 | `POST /api/v1/memory/rule-proposals/{proposal-id}/respond` | C | 要先有真规则提案，mock 产生不了 |
| `nexuscore memory automation settings` | 自动提取与 AutoDream 的设置 | `GET /api/v1/memory/automation/settings` | A |  |
| `nexuscore memory automation settings-set` | 改自动化设置 | `PATCH /api/v1/memory/automation/settings` | A |  |
| `nexuscore memory automation jobs` | 自动化任务记录 | `GET /api/v1/memory/automation/jobs` | A |  |
| `nexuscore memory dream request` | 手跑一次 AutoDream（花额度，过预算闸） | `POST /api/v1/memory/scopes/{scope-id}/dreams` | A |  |
| `nexuscore memory dream list` | 这个作用域做过的梦 | `GET /api/v1/memory/scopes/{scope-id}/dreams` | A |  |
| `nexuscore memory dream show` | 一次梦的细节 | `GET /api/v1/memory/dreams/{dream-id}` | A |  |
| `nexuscore memory dream cancel` | 取消一次梦 | `POST /api/v1/memory/dreams/{dream-id}/cancel` | A |  |
| `nexuscore memory dream rollback` | 把一次梦的整理结果回滚 | `POST /api/v1/memory/dreams/{dream-id}/rollback` | B | 只有已完成的 AutoDream 能回滚；测试里那次取消了 |
| `nexuscore memory takeover` | 七家记忆接管状态（现推导，没有静态表可过期） | `GET /api/v1/memory/takeover` | A |  |
| `nexuscore memory takeover-set` | 改接管模式：strict 或 compat | `PATCH /api/v1/memory/takeover/settings` | A |  |
| `nexuscore memory takeover-verify` | 核验接管：zero_cost 不花钱，model_canary 真跑一轮 | `POST /api/v1/memory/takeover/{harness}/verify` | A |  |
| `nexuscore memory takeover-rules` | 这家的原生规则文件现在长什么样 | `GET /api/v1/memory/takeover/{harness}/rules` | A |  |
| `nexuscore memory injection-manifest` | 注入改过哪些真文件（回滚靠它） | `GET /api/v1/memory/injection-manifest` | A |  |
| `nexuscore memory injection-rollback` | 把一个文件恢复成注入前的样子 | `POST /api/v1/memory/injection-manifest/{entry-id}/rollback` | C | 要一次真注入留下的清单和真执行器目录 |
| `nexuscore backup list` | 备份列表 | `GET /api/v1/backups` | A |  |
| `nexuscore backup create` | 建备份，--wait 等它做完 | 本地 / 组合 | A |  |
| `nexuscore backup show` | 一个备份的清单 | `GET /api/v1/backups/{backup-id}` | A |  |
| `nexuscore backup export` | 把备份文件写到本地 | 本地 / 组合 | A |  |
| `nexuscore backup import` | 从本地路径导入备份（服务端自己读那个文件） | `POST /api/v1/backups/import` | A |  |
| `nexuscore backup restore-preview` | 恢复会覆盖什么，先看再说 | `POST /api/v1/backups/{backup-id}/restore/preview` | A |  |
| `nexuscore backup restore` | 恢复备份 | 本地 / 组合 | A |  |
| `nexuscore backup delete` | 删备份 | `DELETE /api/v1/backups/{backup-id}` | A |  |
| `nexuscore backup presets` | 内置预设和我的预设 | `GET /api/v1/backup/presets` | A |  |
| `nexuscore backup preset-save` | 存一个我的预设 | `POST /api/v1/backup/presets` | A |  |
| `nexuscore backup preset-delete` | 删我的预设（内置的删不了） | `DELETE /api/v1/backup/presets/{preset-id}` | A |  |
| `nexuscore backup jobs` | 备份与恢复任务 | `GET /api/v1/backup/jobs` | A |  |
| `nexuscore backup job` | 一个任务到哪一步了 | `GET /api/v1/backup/jobs/{job-id}` | A |  |
| `nexuscore install overview` | 每家装没装、能不能一键装、不能的话手动怎么办 | `GET /api/v1/install/overview` | A |  |
| `nexuscore install versions` | 这家在 registry 上有哪些版本（会联网） | `GET /api/v1/install/catalog/{harness}/versions` | B | 要联网查版本；测试只验了未知执行器的 404 |
| `nexuscore install job-create` | 装一个版本到槽位里（联网下载，异步任务） | `POST /api/v1/install/jobs` | C | 要联网真装一家执行器 |
| `nexuscore install jobs` | 安装任务 | `GET /api/v1/install/jobs` | A |  |
| `nexuscore install job` | 一个安装任务 | `GET /api/v1/install/jobs/{job-id}` | C | 没真装过就没有安装任务可查 |
| `nexuscore install job-cancel` | 取消安装任务 | `POST /api/v1/install/jobs/{job-id}/cancel` | C | 同上 |
| `nexuscore install slots` | 这家装了哪些槽位 | `GET /api/v1/slots` | A |  |
| `nexuscore install slot-delete` | 删槽位 | `DELETE /api/v1/slots/{harness}/{slot-id}` | C | 没真装过就没有槽位可删 |
| `nexuscore install diagnostics` | 环境诊断：随包 Node、每个槽位合不合得来、执行器怎么找到的 | `GET /api/v1/install/diagnostics` | A |  |
| `nexuscore install rescan` | 重新探测一遍执行器（装完官方版点它） | `POST /api/v1/install/rescan` | A |  |
| `nexuscore install manual-path` | 手选执行器路径，不用手写 JSON | `POST /api/v1/install/manual-path` | A |  |
| `nexuscore install updates` | 更新雷达：只报告新版本，升级永远是你的动作 | `GET /api/v1/install/updates` | C | 要联网查 registry；离线时它诚实报未知，但测试不该依赖网络在不在 |
| `nexuscore install slot-lock` | 锁定或解锁槽位版本（锁定的不提醒更新，也不能直接删） | `POST /api/v1/slots/{harness}/{slot-id}/lock` | B | 没真装过就没有槽位可锁；测到不存在槽位的明确 404 |
| `nexuscore preference list` | 界面偏好（主题、外观、置顶；服务端为准，所以进备份） | `GET /api/v1/ui-preferences` | A |  |
| `nexuscore preference set` | 写一条界面偏好，值是 JSON | `PUT /api/v1/ui-preferences/{name}` | A |  |
| `nexuscore onboarding` | 首次上手还差哪几步 | `GET /api/v1/onboarding` | A |  |
| `nexuscore onboarding dismiss` | 关掉上手向导 | `POST /api/v1/onboarding/dismiss` | A |  |
| `nexuscore profile list` | 能力画像：你打的分和实测到的，分开摆 | `GET /api/v1/profiles` | A |  |
| `nexuscore profile create` | 建能力画像 | `POST /api/v1/profiles` | A |  |
| `nexuscore profile update` | 改画像 | `PATCH /api/v1/profiles/{profile-id}` | A |  |
| `nexuscore profile reset` | 清掉实测数据，留你的评分 | `POST /api/v1/profiles/{profile-id}/reset` | A |  |
| `nexuscore notification list` | 通知 | `GET /api/v1/notifications` | A |  |
| `nexuscore notification read` | 标一条已读 | `POST /api/v1/notifications/{notification-id}/read` | A |  |
| `nexuscore notification read-all` | 全部已读 | `POST /api/v1/notifications/read-all` | A |  |
| `nexuscore proposal list` | 自我改进提案（只提案，批了也不会自动应用） | `GET /api/v1/improvement-proposals` | A |  |
| `nexuscore proposal create` | 建一条改进提案 | `POST /api/v1/improvement-proposals` | A |  |
| `nexuscore proposal respond` | 批或拒提案 | `POST /api/v1/improvement-proposals/{proposal-id}/respond` | A |  |
| `nexuscore agent show` | 使命 Agent 的身份与绑定 | `GET /api/v1/agents/{agent-id}` | A |  |
| `nexuscore agent binding-set` | 给 Agent 换执行器或模型 | `PATCH /api/v1/agents/{agent-id}/binding` | A |  |
| `nexuscore agent derive` | 派生 Agent（不复制权限、不自动启用） | `POST /api/v1/agents/{agent-id}/derive` | A |  |
| `nexuscore agent activate` | 启用派生 Agent 并真入队（可补绑定，不给就继承 lead） | `POST /api/v1/agents/{agent-id}/activate` | A |  |
| `nexuscore theme list` | 列出内置主题和当前选择 | `GET /api/v1/ui-packs` | A |  |
| `nexuscore theme current` | 查看当前主题或正在使用的其他界面包 | `GET /api/v1/ui-packs/active` | A |  |
| `nexuscore theme set` | 立即切换并记住内置主题 | `POST /api/v1/ui-packs/{pack-id}/activate` | A |  |
| `nexuscore ui-pack list` | 装了的 UI 包 | `GET /api/v1/ui-packs` | A |  |
| `nexuscore ui-pack active` | 现在桌面在用哪个 UI 包 | `GET /api/v1/ui-packs/active` | A |  |
| `nexuscore ui-pack import` | 导入 UI 包：ZIP 文件或本地目录 | 本地 / 组合 | A |  |
| `nexuscore ui-pack activate` | 切到这个 UI 包 | `POST /api/v1/ui-packs/{pack-id}/activate` | A |  |
| `nexuscore ui-pack reload` | 重新加载 UI 包 | `POST /api/v1/ui-packs/{pack-id}/reload` | A |  |
| `nexuscore ui-pack delete` | 删 UI 包 | `DELETE /api/v1/ui-packs/{pack-id}` | A |  |
| `nexuscore ui-pack capabilities` | UI 包能申请的全部能力（逐项含义和风险），和任何能力都给不了的事 | `GET /api/v1/ui-packs/capabilities` | A |  |
| `nexuscore ui-pack confirm-capabilities` | 确认这个包声明的能力（必须原样提交你看到的完整清单；没确认激活不了） | `POST /api/v1/ui-packs/{pack-id}/confirm-capabilities` | A |  |
| `nexuscore security stop status` | 紧急停止闸现在开没开，加上此刻在跑什么 | `GET /api/v1/security/emergency-stop` | A |  |
| `nexuscore security stop engage` | 按下紧急停止：取消全部在跑轮次，停派单停唤醒，重启后闸还在 | `POST /api/v1/security/emergency-stop/engage` | A |  |
| `nexuscore security stop release` | 解除紧急停止，派单和唤醒恢复 | `POST /api/v1/security/emergency-stop/release` | A |  |
| `nexuscore security running` | 此刻在跑的轮次、任务、周期和后台活 | `GET /api/v1/security/running` | A |  |
| `nexuscore security audit` | 统一安全审计：审批决定、身份拒绝、策略判定、秘密扫描、紧急停止 | `GET /api/v1/security/audit` | A |  |
| `nexuscore security secret-allowlist` | 秘密扫描的误报名单（只有指纹，没有原文） | `GET /api/v1/security/secret-scan/allowlist` | A |  |
| `nexuscore security secret-allowlist-remove` | 把一条误报移出名单，之后同一串会再拦 | `DELETE /api/v1/security/secret-scan/allowlist/{fingerprint}` | A |  |
| `nexuscore instance native-import-plan` | 计划导入原生资产（只看不动） | `POST /api/v1/instances/{instance-id}/native-assets/import/plan` | A |  |
| `nexuscore instance auth-import-plan` | 计划导入登录态（服务端不自己扫你的 home） | `POST /api/v1/instances/{instance-id}/auth-import/plan` | A |  |
| `nexuscore import-plan confirm-native` | 确认导入计划里勾中的原生资产 | `POST /api/v1/native-import/{plan-id}/confirm` | A |  |
| `nexuscore import-plan confirm-auth` | 确认导入登录态 | `POST /api/v1/auth-import/{plan-id}/confirm` | C | 会真搬登录态文件，测试不碰账号材料 |
| `nexuscore mission fresh-eyes-report` | 记录审查报告 | `POST /api/v1/missions/{mission-id}/fresh-eyes/{run-id}/report` | A |  |
| `nexuscore mission fresh-eyes-dispose` | 处置一条审查发现 | `POST /api/v1/missions/{mission-id}/fresh-eyes/{run-id}/findings/{finding-id}/disposition` | A |  |
| `nexuscore wake list` | 全部唤醒（使命/会话/系统），含下次触发、错过次数和「关窗会停」的如实口径 | `GET /api/v1/wakes` | A |  |
| `nexuscore wake create` | 排一个唤醒：一次性/定频/每天/每周/监控。普通会话必须带 --user-request（你的原话） | `POST /api/v1/wakes` | A |  |
| `nexuscore wake show` | 一条唤醒 | `GET /api/v1/wakes/{id}` | A |  |
| `nexuscore wake update` | 暂停/恢复/取消或改一条唤醒 | `PATCH /api/v1/wakes/{id}` | A |  |
| `nexuscore wake tick` | 立刻跑一轮唤醒调度（正常每 5 秒自己跑） | `POST /api/v1/wakes/tick` | A |  |
| `nexuscore runtime presence` | 后台在不在：关掉窗口使命会不会停，如实说 | `GET /api/v1/runtime/presence` | A |  |
| `nexuscore runtime desktop` | 托盘与桌面生命周期状态（隐藏到托盘偏好、单实例锁、自启开关与活跃数） | `GET /api/v1/runtime/desktop` | A |  |
| `nexuscore runtime desktop-set` | 调整关闭窗口行为（hide_to_tray/quit）与是否最小化启动 | `PATCH /api/v1/runtime/desktop` | A |  |
| `nexuscore runtime autostart` | 查看开机自启状态（默认关闭）及三平台后端明细 | `GET /api/v1/runtime/autostart` | A |  |
| `nexuscore runtime autostart-set` | 开关开机自启（Linux XDG autostart / macOS LaunchAgent / Windows 注册表） | `PUT /api/v1/runtime/autostart` | A |  |
| `nexuscore runtime tray-attach` | 桌面托盘宿主挂载/卸载登记（供 Tauri 托盘 UI 接入） | `POST /api/v1/runtime/tray/attach` | A |  |
| `nexuscore runtime window-event` | 上报窗口生命周期事件（close_requested/hidden_to_tray/restored/quit_requested）并获取裁决 | `POST /api/v1/runtime/window-event` | A |  |
| `nexuscore runtime quit` | 干净退出 runtime（先停后台 worker 再取消活跃子进程，不留孤儿） | `POST /api/v1/runtime/quit` | A |  |
| `nexuscore runtime pause-status` | 查看可恢复的全局暂停状态与覆盖范围（不取消在跑轮次） | `GET /api/v1/runtime/pause` | A |  |
| `nexuscore runtime pause` | 开启可恢复的全局暂停（冻结后台调度与自动续跑，不取消在跑轮次） | `POST /api/v1/runtime/pause` | A |  |
| `nexuscore runtime resume` | 解除全局暂停并恢复后台调度与自动续跑（不解除紧急停止） | `POST /api/v1/runtime/resume` | A |  |
| `nexuscore user-request record` | 记一条明确的用户请求（会话唤醒绑定用） | `POST /api/v1/user-requests` | A |  |
| `nexuscore extension list` | MCP/Skills/插件/规则统一清单，含内置工具桥和每家注入是否真接 | `GET /api/v1/extensions` | A |  |
| `nexuscore extension native-dirs` | 扫描已登记实例及可选工作区里的原生 skills/plugins 目录（只读元数据） | `GET /api/v1/extensions/native-dirs` | A |  |
| `nexuscore extension sync-native` | 把扫描到的原生 skills/plugins 幂等登记到受管扩展目录 | `POST /api/v1/extensions/sync-native` | A |  |
| `nexuscore extension create` | 加一个受管扩展（不改你的外部原配置） | `POST /api/v1/extensions` | A |  |
| `nexuscore extension show` | 一个扩展 | `GET /api/v1/extensions/{id}` | A |  |
| `nexuscore extension update` | 改扩展；MCP 改了命令要重新批 | `PATCH /api/v1/extensions/{id}` | A |  |
| `nexuscore extension remove` | 删受管扩展 | `DELETE /api/v1/extensions/{id}` | A |  |
| `nexuscore extension enable` | 启用。MCP 是任意命令执行面，进审批收件箱等你批 | `POST /api/v1/extensions/{id}/enable` | A |  |
| `nexuscore extension disable` | 停用 | `POST /api/v1/extensions/{id}/disable` | A |  |
| `nexuscore extension diagnose` | 真起进程做 MCP 握手，列工具；坏命令说清为什么 | `POST /api/v1/extensions/{id}/diagnose` | A |  |
| `nexuscore ops running` | 在跑清单：轮次、团队任务、使命周期、安装，含预留 token 和时长 | `GET /api/v1/ops/running` | A |  |
| `nexuscore ops emergency-stop` | 紧急停止：停派单停唤醒，取消全部在跑轮次。状态留着对账 | `POST /api/v1/ops/emergency-stop` | A |  |
| `nexuscore ops resume` | 解除紧急停止 | `POST /api/v1/ops/resume` | A |  |
| `nexuscore ops stop` | 单停在跑清单里的一项 | `POST /api/v1/ops/stop/{kind}/{id}` | A |  |
| `nexuscore ops digest` | 放学摘要：花了多少、推进了什么、卡在哪、等你拍什么、空转几次 | `GET /api/v1/ops/digest` | A |  |
| `nexuscore ops resource-budget` | 查看后台任务资源限流档位（团队运行时/CT 调度/AutoDream 并发与轮询预算） | `GET /api/v1/ops/resource-budget` | A |  |
| `nexuscore ops resource-budget-set` | 切换后台任务资源限流档位，立即同步团队运行时并发上限 | `PUT /api/v1/ops/resource-budget` | A |  |
| `nexuscore ops notification-prefs` | 通知节奏：分级和免打扰时段 | `GET /api/v1/ops/notification-prefs` | A |  |
| `nexuscore ops notification-prefs-set` | 改通知节奏 | `PUT /api/v1/ops/notification-prefs` | A |  |
| `nexuscore dispatch concurrency` | 并发上限（全局/每执行器/每额度池） | `GET /api/v1/dispatch/concurrency` | A |  |
| `nexuscore dispatch concurrency-set` | 改并发上限（含每额度池默认与逐池覆盖） | `PUT /api/v1/dispatch/concurrency` | A |  |
| `nexuscore team task-contract` | 给任务写结构化派单契约（类别/复杂度/工具/权限/上下文估计） | `PUT /api/v1/team-tasks/{id}/dispatch-contract` | A |  |
| `nexuscore session context` | 会话上下文窗口真实占用（基于收据与模型目录上限，未知不编数） | `GET /api/v1/sessions/{session-id}/context` | A |  |
| `nexuscore session preflight` | 发送前预飞：构成估算、池子余量、上轮实际做锚、超阈值选项 | `POST /api/v1/sessions/{session-id}/preflight` | A |  |
| `nexuscore session preflight-accuracy` | 预飞估算 vs 实际 usage 的误差 | `GET /api/v1/sessions/{session-id}/preflight-accuracy` | A |  |
| `nexuscore budget dashboard` | 预算仪表板：按天/执行器/供应商/模型/入口/使命/团队，含缓存命中率和燃烧速率 | `GET /api/v1/budget/dashboard` | A |  |
| `nexuscore budget waste-review` | 浪费复盘：重试、返工、缓存差，数字出收据可下钻 | `GET /api/v1/budget/waste-review` | A |  |
| `nexuscore budget export` | 导出账本 JSON（--format csv 出 CSV） | `GET /api/v1/budget/export` | A |  |
| `nexuscore quota status` | 额度中心总览：各供应商窗口用量（标官方/手填/推算/未知）、活跃冷却与倒计时 | `GET /api/v1/quota-center` | A |  |
| `nexuscore quota windows` | 列出全部额度窗口及来源标签 | `GET /api/v1/quota-center/windows` | A |  |
| `nexuscore quota window-set` | 手填或登记一个供应商额度窗口 | `POST /api/v1/quota-center/windows` | A |  |
| `nexuscore quota window-delete` | 删除一条手填或登记的额度窗口 | `DELETE /api/v1/quota-center/windows/{window-id}` | A |  |
| `nexuscore quota cooldowns` | 查看全部冷却记录与自动续跑结果 | `GET /api/v1/quota-center/cooldowns` | A |  |
| `nexuscore quota cooldown-start` | 登记账号/执行器进入冷却，并自动挂起受影响的排队任务 | `POST /api/v1/quota-center/cooldowns` | A |  |
| `nexuscore quota cooldown-clear` | 手动提前解除冷却并立刻续跑挂起的排队任务 | `POST /api/v1/quota-center/cooldowns/{cooldown-id}/clear` | A |  |
| `nexuscore quota tick` | 立即检查到期冷却并自动续跑排队任务 | `POST /api/v1/quota-center/tick` | A |  |
| `nexuscore project list` | 项目注册表（最近打开在前） | `GET /api/v1/projects` | A |  |
| `nexuscore project add` | 注册一个项目目录。坏目录当场拒；非 Git 会明说没有 diff 基线，不会替你 git init | `POST /api/v1/projects` | A |  |
| `nexuscore project show` | 一个项目：Git 状态、会话/团队/使命、用量、规则文件 | `GET /api/v1/projects/{project-id}` | A |  |
| `nexuscore project update` | 改名、默认执行器、验收命令，或归档/恢复项目 | `PATCH /api/v1/projects/{project-id}` | A |  |
| `nexuscore project remove` | 取消注册。只摘引用，磁盘目录和历史都不动 | `DELETE /api/v1/projects/{project-id}` | A |  |
| `nexuscore project files` | 只读文件树（有界，跳过 .git/node_modules 并明说截断） | `GET /api/v1/projects/{project-id}/files` | A |  |
| `nexuscore project git` | 现查 Git：分支、HEAD、脏文件带内容哈希 | `GET /api/v1/projects/{project-id}/git` | A |  |
| `nexuscore project terminal` | 在终端打开这个项目的确切命令（这一版没有内嵌终端） | `GET /api/v1/projects/{project-id}/terminal` | A |  |
| `nexuscore session last-selection` | 上次建会话选的执行器/项目/模型，和最近项目 | `GET /api/v1/sessions-last-selection` | A |  |
| `nexuscore input capabilities` | 每家怎么收附件（探针事实）和上限；五家都没有中途插话通道 | `GET /api/v1/input/capabilities` | A |  |
| `nexuscore session attach` | 上传一个附件，拿回 attachment id。zip 之类二进制会拒收并说清路 | 本地 / 组合 | A |  |
| `nexuscore session attachments` | 这个会话的附件 | `GET /api/v1/sessions/{session-id}/attachments` | A |  |
| `nexuscore session attachment-download` | 下载一个附件本体到文件 | 本地 / 组合 | A |  |
| `nexuscore session attachment-remove` | 删一个附件（本体一起删） | `DELETE /api/v1/sessions/{session-id}/attachments/{id}` | A |  |
| `nexuscore session draft` | 服务端草稿（切换、重启、崩溃后都还在） | `GET /api/v1/sessions/{session-id}/draft` | A |  |
| `nexuscore session draft-set` | 写草稿。多窗口以最后编辑为准，冲突会在响应里明说 | `PUT /api/v1/sessions/{session-id}/draft` | A |  |
| `nexuscore session draft-clear` | 清草稿 | `DELETE /api/v1/sessions/{session-id}/draft` | A |  |
| `nexuscore session queue` | 发送队列：顺序、状态、失败原因 | `GET /api/v1/sessions/{session-id}/queue` | A |  |
| `nexuscore session queue-add` | 显式排一条。带秘密的不收——队列要落库 | `POST /api/v1/sessions/{session-id}/queue` | A |  |
| `nexuscore session queue-update` | 改一条排队消息，或把失败的放回队列 | `PATCH /api/v1/sessions/{session-id}/queue/{id}` | A |  |
| `nexuscore session queue-remove` | 删一条排队消息 | `DELETE /api/v1/sessions/{session-id}/queue/{id}` | A |  |
| `nexuscore session queue-reorder` | 按给的 id 顺序重排 | `POST /api/v1/sessions/{session-id}/queue-reorder` | A |  |
| `nexuscore session queue-drain` | 显式续发队列（取消轮次后不会自己动；也可放开备份恢复后暂停的条目） | `POST /api/v1/sessions/{session-id}/queue-drain` | A |  |
| `nexuscore session retry` | 重试最近的失败/取消轮次，原输入和附件都保留 | `POST /api/v1/sessions/{session-id}/retry` | A |  |
| `nexuscore session continue` | 继续没做完的；是原生续接还是全新轮次会明说 | `POST /api/v1/sessions/{session-id}/continue` | A |  |
| `nexuscore session handoff-preview` | 预览交接包，不建会话 | `GET /api/v1/sessions/{session-id}/handoff-preview` | A |  |
| `nexuscore session handoff` | 显式交接给另一家：约束逐轮原话、最近回复、产物清单，新会话第一轮带着跑 | `POST /api/v1/sessions/{session-id}/handoff` | A |  |
| `nexuscore session handoffs` | 这个会话的交接关系（双向） | `GET /api/v1/sessions/{session-id}/handoffs` | A |  |
| `nexuscore session archive` | 归档。默认列表不再带它，搜索还找得到 | `POST /api/v1/sessions/{session-id}/archive` | A |  |
| `nexuscore session restore` | 从归档恢复，历史和原生上下文都回来 | `POST /api/v1/sessions/{session-id}/restore` | A |  |
| `nexuscore session export` | 导出会话：Markdown 没装 NexusCore 也能读，JSON 带轮次/用量/产物 | 本地 / 组合 | A |  |
| `nexuscore search` | 全文搜索会话。关了记忆的会话不进索引 | 本地 / 组合 | A |  |
| `nexuscore lifecycle show` | 磁盘占用现量：主库/记忆/附件/产物/隔离区/备份 | `GET /api/v1/lifecycle` | A |  |
| `nexuscore lifecycle retention` | 保留策略。只影响清理预览的默认勾选，不会在后台自己删 | `PUT /api/v1/lifecycle/retention` | A |  |
| `nexuscore lifecycle cleanup-preview` | 清理预览：会删什么、多少字节，什么永远不动 | `GET /api/v1/lifecycle/cleanup-preview` | A |  |
| `nexuscore lifecycle cleanup` | 按预览清理。必须先看预览再带类别回来 | `POST /api/v1/lifecycle/cleanup` | A |  |
| `nexuscore team delete` | 删团队记录。会话历史和用量账本留着；跑着的不许删 | `DELETE /api/v1/teams/{id}` | A |  |
| `nexuscore mission delete` | 删使命记录。成员会话只摘引用，不会漏进普通聊天列表 | `DELETE /api/v1/missions/{id}` | A |  |
| `nexuscore artifact list` | 产物：每轮改的文件和 diff，任务侧现算隔离/冲突/验收引用 | `GET /api/v1/artifacts` | A |  |
| `nexuscore artifact show` | 一个产物 | `GET /api/v1/artifacts/{id}` | A |  |
| `nexuscore artifact preview` | 预览：文本/Markdown/diff/图片；二进制如实说只能导出 | `GET /api/v1/artifacts/{id}/preview` | A |  |
| `nexuscore artifact export` | 把产物本体写到文件 | 本地 / 组合 | A |  |
| `nexuscore artifact reveal` | 绝对路径和在文件管理器里定位它的命令 | `GET /api/v1/artifacts/{id}/reveal` | A |  |
| `nexuscore session baseline` | 这一轮的运行前 Git 基线，和哪些用户脏文件没被动过 | `GET /api/v1/sessions/{session-id}/turns/{id}/baseline` | A |  |
| `nexuscore db check` | 离线看主库和记忆库：版本、完整性、外键问题、迁移快照。服务端起不来时也能用 | 本地 / 组合 | A |  |
| `nexuscore db snapshots` | 迁移前快照清单（每库留五份），含快照时的结构版本 | 本地 / 组合 | A |  |
| `nexuscore db restore-snapshot` | 把库回退到一份迁移快照。当前库改名保留不删，服务端在跑时拒绝 | 本地 / 组合 | A |  |
| `nexuscore diagnostics show` | 后台为什么没干活，一处看全：库健康、崩溃留下的 unknown、在跑的、worker 异常 | `GET /api/v1/diagnostics` | A |  |
| `nexuscore diagnostics export` | 导出脱敏诊断包。只含 id 和健康状态，没有会话正文、记忆或凭据 | `POST /api/v1/diagnostics/export` | A |  |
| `nexuscore security execution-policy` | 执行策略：外部配置写入、安装、备份恢复、扩展启用、清理、导出、注册项目、上传附件，各自允许/要确认/关掉 | `GET /api/v1/security/execution-policy` | A |  |
| `nexuscore security execution-policy-set` | 收紧或放开执行策略（支持外部配置/安装/恢复/扩展/清理/导出/项目注册/附件上传）。关掉的动作自动路径也过不去 | `PUT /api/v1/security/execution-policy` | A |  |
| `nexuscore security sandbox` | 探测本机 OS 级进程沙箱能力（Linux bubblewrap：file_view / clean_profile / network / pid） | `GET /api/v1/security/sandbox` | A |  |
| `nexuscore security sandbox-verify` | 执行内核级金丝雀验证（宿主数据目录不可见、只读工作区拒写、空 clean_profile HOME、断网） | `POST /api/v1/security/sandbox/verify` | A |  |
| `nexuscore mission policy` | 使命策略：预设三件套、逐动作覆盖项和修订历史 | `GET /api/v1/missions/{id}/policy` | A |  |
| `nexuscore mission policy-overrides` | 逐动作细调使命策略。永远要审批的动作设不了 allow，契约那层就挡 | `PUT /api/v1/missions/{id}/policy/overrides` | A |  |
