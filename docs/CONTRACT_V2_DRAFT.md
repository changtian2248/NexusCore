# 适配器契约 v2 草案（A3，未冻结）

状态：草案。冻结条件在最后一节，在那之前发现接口不够用就直接改这里和
`packages/contracts/src/contract-v2.ts`，不许在外围打特例补丁。

路线按任务书推荐默认走：契约重定，状态机和骨架复用。同槽多供应商允许。
这两个默认青柠还没逐条拍过，他要是选增量，这一包要重排，所以草案先不
碰 v1 运行时，类型放在新文件里，也没从 contracts 的 index 导出。

依据分三档，每条结论都标：**探针**（A2 在 2026-12-20 真跑过这条命令，
证据在 `docs/evidence/a2-probes/`）、**文档**（官方公开文档，没真跑）、
**待真实调用**（要真凭据或额度）。A2 推翻的几件事直接决定了下面的设计，
先列出来，免得有人把旧假设写回来：

- Claude `-p @文件` 不展开，`@…` 被当普通文本发出去。所以契约里附件和
  长 prompt 不许假设 `@` 展开，适配器走 stdin 或自家的真路径。
- `--effort auto` 两家都非法。官方静默忽略用默认值，cc-haha 硬错误退出。
  effort 合法值必须逐家按探针填进模型目录，UI 拦在前面。
- Claude 的 `result` 可以 `subtype:"success"` 同时 `is_error:true`。终局
  判定不许只看 subtype，这条写进公共运行时的契约测试。
- Codex app-server 握手不查登录，无凭据照样建线程连 WebSocket 重试；
  凭据变量是 `CODEX_API_KEY` 不是 `OPENAI_API_KEY`。agy 无登录不快速
  失败，弹 OAuth 链接等满 60 秒。这两家 spawn 前的登录态探测是必需。
- Hermes 有 `chat -q --format stream-json` 的 NDJSON，比 gateway JSON-RPC
  轻得多；但依赖绑在安装时的 home 里，隔离不能只改 `HERMES_HOME`。
- mcode `--ignore-scripts` 装出的包跑不了 exec，缺 better-sqlite3 原生
  绑定。安装方式是契约声明的一部分，不是安装中心的私事。
- 未安装和 cwd 不存在在 spawn 层同是 ENOENT。适配器 spawn 前必须自己
  stat，否则这两类永远分不开。

## 1. 适配器接口 v2

类型在 `contract-v2.ts` 的 `HarnessAdapterV2`。v1 只有 `describe/run`，
配置、认证、审批、工具通道全没位置，这就是七家同一张卡片脸的根子。

可选接口一律用 `Capability<T>` 显式声明，三种状态分开：`supported`、
`unsupported`（必须带原因和合法替代路径）、`unknown`（必须带解锁条件）。
UI 上「官方不支持」和「我们还没测」是两种话，混在一起就是说谎。

- **配置面**：`config_schema()` 给字段、类型、是否秘密、默认值、生效时机。
  秘密字段机器可读，备份的密码闸直接用这份声明判包里实际有没有 Key，
  不再信用户选没选类别。`plan_managed_config()` 产出要写的原生文件、
  遮盖过的 diff、基线哈希和漂移状态；写入流水线（校验→预览→原子写→
  回滚）归 A4，契约只定产物形状。`probe_external_config()` 默认只报存在
  和路径，内容要用户显式选择导入才读。
- **认证面**：`auth_methods()` 列官方 OAuth、API Key、本地无认证等，每种
  带证据等级、登录态探测命令、拉起官方登录的命令规格。探测只判存在，
  绝不读凭据值（BUG-A4-1 那种读整份 config.yaml 扫正则的做法在契约层
  就禁止）。
- **模型面**：`model_catalog()` 每条带来源（官方接口/包内/供应商
  `/models`/手填）、上下文、输出限制、多模态和这家真接受的 effort。
  拉不到就明说原因并允许手填，目录为空不许把自定义模型一起禁用
  （BUG-A5-1）。
- **运行面**：`run()` 的输入带会话身份、有效配置快照、凭据引用（明文经
  `inject_credential` 在拉起子进程那一刻取）、审批回调、工具通道句柄、
  附件、记忆注入和原生记忆开关。权限预设到原生旗标的映射由
  `permission_mappings()` 声明，表达不了的预设要写清降级，不许静默换。
- **健康与错误**：三档连接测试（本地/认证/真实调用），真实调用只许用户
  显式触发、事先说明费用、结果进账本。超时按家声明——dsh 和 mcode 冷
  启动能到几十秒（探针），全局秒级超时会误判。错误分类用 A2 税目的
  枚举，结构化字段优先、文本匹配兜底，每条错误记判据来源方便查误判；
  没看到终局事件就退出是独立一类。
- **描述面还没定形状，别把 A1 的两条轴弄丢**（合并时补记）：草案里没有
  v1 的 `describe()`，`health_check` 的 `ok: boolean` 也只是一次探测的
  结果，它不等于「可用」。A1 已经把展示状态收成安装/配置轴 + 验证轴
  （`packages/contracts/src/harness.ts` 的 `deriveAvailability`，验证轴
  由能力矩阵说了算、适配器无权自报），v2 冻结前必须给描述面定形状并
  原样接上这两条轴：适配器只报探测得到的事实，`ready`/推荐仍由服务端
  推导，未验证能跑但必须带警告，模拟永远是 `simulated`。谁要是拿
  `health_check.ok` 直接当 ready，就是把 A1 修掉的「exe 存在即就绪」
  换个名字写回来。

## 2. 执行器实例模型

青柠管的是十几个「Harness+槽位+供应商+凭据」的实例，不是七张卡片。
`ExecutorInstance` 就是这个对象：稳定 ID、名字、Harness、槽位（可空）、
供应商引用（订阅家是「官方订阅」这个特殊供应商）、凭据引用、Profile、
默认模型/effort/权限预设、额度池归属、启用状态、受管 home 选择。

唯一性只在 ID 上。同一 Harness 同一槽位挂多个供应商实例并存是正常用法，
克隆实例改供应商不许影响原实例和它的账本。会话、成员、画像、预算、
冷却、备份全部引用实例 ID；画像的 combo key 改引用实例，那三处
`provider: null` 写死随之消失。版本进运行快照，升级前后的样本不混。

受管 home 每实例自己的，共享必须显式选 `shared_with`，用已有原生配置是
`external`。隔离方式由适配器声明（`env_home`/`install_per_home`/
`data_dir`/`unsupported`），因为 Hermes 只改 env 会装坏，实例层不能
假装七家一样。

**旧会话迁移**：按现有散字段合成实例（`origin:"legacy_synthesized"`，
同组合的会话共享一个合成实例）；合成不了的——比如槽位已经删了、Harness
不在了——会话保留、`instance_id` 为 null，UI 明说「遗留会话、配置不
完整」并给修复入口。不许静默丢，也不许猜一个实例塞进去。散字段在迁移
验证完之前保留只读，删列是单独一步。

## 3. 配置继承与有效值

四级：全局默认 → 实例 → 项目/工作区 → 会话。每级可重置，任何一处都能查
当前有效值、来自哪一级、何时生效（下次运行/需新会话/需重启）——
`EffectiveValue` 就是这个形状，生效时机来自配置 schema 的字段声明。

运行中的轮次锁配置，现在做对了，保留：轮次开始时拍
`EffectiveConfigSnapshot`（带逐字段来源和 Harness 版本），整轮只认快照。

首轮之后改槽位/Profile/供应商必须走显式迁移：新原生会话加交接（交接
内容是受管摘要，不是假装上下文还在），迁移本身进事件史。迁移落地之前，
服务端先拒绝——BUG-A3-3 已经按这个口径修了，见第 8 节。

## 4. 事件模型补全

新增事件在 `eventDataSchemasV2Additions`，v1 的事件表不动：

| 事件 | 为什么 |
|---|---|
| `approval.requested` / `approval.decided` | A7 的审批通道要有账，谁批的、按什么预设批的都记 |
| `context.compacted` | 压缩发生了用户得知道，别以为模型失忆是 bug |
| `model.replaced` | mcode 上游换模型（S1A-违4），请求的和实际的都记 |
| `harness.session_replaced` | BUG-A3-1 的结构化版，旧原生 ID 进历史 |
| `adapter.unknown_event` | 未知事件不再静默进 rawTail。协议对不上时用户至少看到诊断，我们也有样本 |
| `memory.access` | 记忆读写低干扰事件，默认折叠 |
| `turn.error` | 结构化错误，替掉全挤进 `HARNESS_EXEC_FAILED` |

脱敏是服务端的闸，不是适配器的自觉：工具入参、输出、未知事件片段进库
之前统一过脱敏（复用 A2 录制器的那套扫描），抹不干净就截断并标记。
现在智能体读一次 `.env` 密钥就进数据库，这个口子在契约层堵死。

## 5. 身份位置与凭据下发通道

会话 kind 是服务端写的事实（`user_chat`/`team_member`/`mission_member`/
`internal`），不再靠标题前缀识别内部会话。父会话主模型就是 lead 本人：
团队使命不另开 lead 会话，父会话保持 `user_chat`，归属里多一个使命
引用和 `mission_role:"lead"`。这样上下文天然连续，不需要交接摘要——
B-01 说的「lead 不是和用户交接的主模型」在契约层就没法再犯。成员会话
是独立会话，带 `parent_session_id` 指回父会话。

### 凭据通道的决定

C1 已经签发每会话 `nxs_` 凭据（库里只存哈希，scope 目前只有
`memory:tools`），但明文怎么到模型手边的工具桥没定。先说清威胁模型，
不然设计会跑偏：模型有 shell，凡是进了 Harness 的 env、配置或工作区的
东西，模型都读得到。所以目标不是「藏住不让模型看」，那做不到；目标是
模型读到的东西**只能调它本来就有权的本会话工具、轮次结束就失效、不进
日志和事件、不跨会话**。

决定：**`nxs_` 长效凭据永远不出 NexusCore 服务端进程。**

1. 服务端为每个在跑轮次起一个轮次级工具桥。首选进程内 HTTP MCP
   （loopback、随机端口）；只认 stdio 的家用 shim，shim 是我们自己的
   小程序，只做 stdio 到 loopback 的转发，本身不持有 `nxs_`。无 MCP 的
   家走受控 CLI，同一服务、同一身份。
2. 适配器拿到的只是 `ToolChannelHandle`：端点加一个单轮次、单会话的
   随机 capability（在 URL 路径段里，或 shim 的参数里）。桥在内存里把
   capability 映射到会话身份，调服务端工具时由服务端自己验 `nxs_`。
   capability 不是凭据的副本，它只在这一轮、这一个会话上有效。
3. capability 只许进受限权限的临时配置（0600，Windows 上受限 ACL）或
   Harness 的临时 env，轮次结束删文件并吊销映射。适配器不许把它写进
   日志、事件或持久配置；脱敏扫描的模式表要加上 capability 的形态，
   模型就算把它 echo 出来也进不了库。
4. 工具调用的发送者身份只从桥的映射来。请求里自报的会话 id、scope、
   请求头一律不认——C1 已经把「无头时按 owner」堵了，桥不能把洞开回来。
5. 轮次异常结束（被杀、超时、服务端重启）时 capability 跟着桥一起死，
   不需要单独的撤销名单。`nxs_` 本身的轮换还是 C1 的「再签一次」。

这样 C1 那句「明文不落盘、不进日志、argv 或子进程环境」完整保住，
下发的是一个本来就设计成可丢弃的轮次级能力。代价是每轮起桥的开销和
stdio shim 要单独打包，这两样归 A8，契约只定句柄形状。

## 6. 版本化与兼容

协议版本号和 registry 隔离不兼容版的机制保留。迁移期 v1 适配器明确标
「旧协议、功能有限」，UI 上和 v2 不是一张脸；不许半新半旧标一样。
`tested_versions` 逐家声明测过哪些版本和形状差异——dsh 0.1.7 的
`final` 没 `reason`、0.2.2 起才有权限旗（探针），这种差异写在声明里，
不散在解析器的 if 里。契约测试用 A2 录制的真实脱敏样本加手写负例，
手写夹具只许补负例，不许再当成功路径的证据。

## 7. 七家映射表

证据等级：● 探针测过，◐ 官方文档，○ 待真实调用。空格子不许拿读码凑。

### Claude Code 2.1.353

| 面 | 映射 |
|---|---|
| 配置 | ● 临时 settings + env；`ANTHROPIC_BASE_URL` 指 mock 拿到了结构化 401，供应商链路形状成立 |
| 认证 | ● API Key（env）；◐ 官方 OAuth。`system/init` 的 `apiKeySource` 是登录信号，但要真跑一轮才有，spawn 前探测靠凭据存在性 |
| 模型 | ● `--model`；effort 是 `low/medium/high/xhigh/max`，auto 非法且静默降级，UI 必须拦 |
| 运行 | ● `-p --output-format stream-json`，prompt 走 stdin（@文件不展开）；权限模式 `acceptEdits/auto/bypassPermissions/manual/dontAsk/plan`，适配器的 `default` 是别名，缺 auto/manual 要补。◐ MCP 和 `--permission-prompt-tool` 审批 |
| 错误 | ● 结构化程度最高：`authentication_failed`、`api_retry.error_status` 分 401 和网络；401 也重试满 10 次，适配器见不可重试状态就杀进程。`result success + is_error` 见开头 |
| 待真实调用 | ○ 成功轮次、工具调用、partial messages、审批回调真跑、限流/额度 |

### cc-haha v0.9.6（黑盒，语义只来自官方文档和黑盒行为）

| 面 | 映射 |
|---|---|
| 配置 | ● sidecar `cli --app-root <目录>`；临时 settings 形状同族。版本命令回 `999.0.0-local`，读文件元数据 |
| 认证 | ● API Key 路径形状同 Claude；◐ 订阅登录按官方文档 |
| 模型 | ● effort 是 `low/medium/high/xhigh/max/ultracode` 或整数，auto 硬错误 |
| 运行 | ● stream-json 的 init/assistant/result；`--resume` 拼写为真。没有 `terminal_reason` 字段，解析假设不能和官方共用 |
| 错误 | ● 未登录/401/会话不存在都有探针 |
| 待真实调用 | ○ stream_event、usage、工具调用、MCP/审批是否同族（黑盒验，不假设） |

### Codex 0.179.0

| 面 | 映射 |
|---|---|
| 配置 | ● `CODEX_HOME` 必须预先存在，mkdir 是必需；`OPENAI_BASE_URL` 不被 app-server 吃，供应商要走它配置里的 provider（◐） |
| 认证 | ● `codex login status` 是 spawn 前必需探测；凭据变量 `CODEX_API_KEY`。◐ ChatGPT 订阅 OAuth |
| 模型 | ◐ 官方目录；effort 要补 `max`（历史真测用过，UI 里没有） |
| 运行 | ● app-server JSON-RPC 握手形状在证据里，未知方法报错附全部合法方法名。审批现在写死 `approvalPolicy:"never"`，A7 接回 |
| 错误 | ● 网络是 `error` 通知带 `willRetry`；坏 JSON 输入只打 stderr、进程不死，等响应一方要自己超时。stdout 被关打 Broken pipe 后继续活着，得靠我们杀 |
| 待真实调用 | ○ 401、工具事件、审批请求、usage |

### dsh 0.1.7 / 0.2.2 / 0.3.0

| 面 | 映射 |
|---|---|
| 配置 | ● 没有 `--model/--effort/--resume`，模型和 effort 只能走配置 patch，写法待真实调用验证。槽位是这家的真概念，实例的 slot 主要为它存在 |
| 认证 | ● 无凭据是结构化 `MISSING_CREDENTIAL`，七家最干净 |
| 模型 | ● 假 key 时先拉模型列表、失败回退内置目录——目录来源要如实标 `bundled` 还是 `provider_models` |
| 运行 | ● 权限预设 `read-only/workspace-write/danger-full-access`（没有 plan-mode），0.1.7 没权限旗；`--approval-policy` 是 ask/never。冷启动几十秒 |
| 错误 | ● 机器可读 code；0.1.7 的错误码在 `turn_end.reason`，0.2.2 起在 `final` |
| 待真实调用 | ○ usage 键名、tool 事件、配置 patch 写法、真 401（云机到 api.deepseek.com 不通） |

### mcode 0.8.9

| 面 | 映射 |
|---|---|
| 配置 | ● `MINIMAX_DATA_DIR` 生效；安装不许 `--ignore-scripts`。登录态只判键存在，不读值 |
| 认证 | ● 未登录退出码 3，stderr 一行人话 |
| 模型 | ● `--model <provider/model>` 是 exec 正式选项，`omit_model_flag` 逃生门可退役；上下文等字段 S1 测到过，进目录 |
| 运行 | ● exec 旗表基本全对，`--permission ask` 在 exec 里直接抛——审批对这家大概率是 unsupported 加替代路径，等真实调用确认 |
| 错误 | ● 退出码分语义（1/2/3/4），但失败时 stream-json 一条事件都不发，解析器必须盯 stderr |
| 待真实调用 | ○ usage、未知会话和坏 effort 的真实形态（都先撞未登录）、`model.replaced` |

### Antigravity agy 1.6.1

| 面 | 映射 |
|---|---|
| 配置 | ● `--settings` 存在（M0 没记）；`GEMINI_API_KEY`/`GOOGLE_API_KEY` 不被吃，API Key 认证是 unsupported，替代路径是 Google OAuth |
| 认证 | ● 只认 Google 账号。`agy models` 无登录立刻退出，是便宜探针；运行中一看到 stderr 的 OAuth 链接就杀进程报未登录，别等 60 秒 |
| 模型 | ● effort `none/low/medium/high/xhigh/max`；目录要登录后 `agy models` |
| 运行 | ● `--output-format text/json/stream-json` 都真，但事件是 `{"event":"result","result":{…}}` 包一层，解析器按证据重核。还有 `--input-format stream-json` 和 `acp` 子命令没探 |
| 错误 | ● 认证在一切校验之前，没登录时坏参数测不出来 |
| 待真实调用 | ○ 事件流全貌、封禁 403、限流。这一家要青柠自己登录一次，他的账号之前被 403 过 |

### Hermes v1.0.8

| 面 | 映射 |
|---|---|
| 配置 | ● `--provider custom --base-url --api-key` 实测通，mock 401 回结构化错误——多供应商链路这家形状最完整 |
| 认证 | ● `hermes status` 无凭据退出码 0，可当探针；`doctor` 90 秒没跑完，不进健康检查 |
| 模型 | ● `--model/--provider/--reasoning` 都在 chat 旗表里 |
| 运行 | ● `chat -q --format stream-json` 发 NDJSON，`result` 带 session_id/tokens/error；gateway JSON-RPC 那条重路可能根本不需要 |
| 隔离 | ● `install_per_home`：依赖绑在安装 home，只改 `HERMES_HOME` 直接 `ModuleNotFoundError`。安装要 25 分钟，实例创建成本 UI 要明说 |
| 待真实调用 | ○ stream-json 的工具/增量事件、审批（`--yolo/--safe-mode` 的真实语义） |

## 8. BUG-A3-1..4 的处置

四个都不用等实例模型，已经在 v1 运行时修了，回归测试在
`apps/server/test/a3-session-binding.test.ts`：

- **A3-1 原生 ID 静默覆写**：ID 被换时先发 `NATIVE_SESSION_REPLACED`
  降级警告（旧 ID 留在事件史），再更新。结构化的历史表等 v2 的
  `harness.session_replaced` 事件落地。
- **A3-2 草稿切家带槽位**：换家默认清槽位/Profile/effort/权限，本次
  patch 显式给的按新家声明校验、非法当场拒。v1 描述符不列槽位 ID 清单，
  槽位归属校验只能查支不支持，真归属等实例模型（A4/A5）。
- **A3-3 首轮后改槽位**：已有原生会话时改槽位/Profile 直接 409 并指路。
  显式迁移（新原生会话加交接）是 v2 的事，落地前拒绝就是正确行为。
- **A3-4 首轮失败锁死**：锁的时机从发送改到拿到原生 ID 或有一轮成功。
  首轮因未登录失败的会话还能换执行器。旧测试里「发送即锁」的断言是
  bug 行为，已经改掉并注明。

## 9. 冻结条件清单

草案步和冻结步分开，下面全打勾才许宣布 v2 冻结：

- [ ] 一家主力用 v2 接口走通「声明配置 schema → 设置里填供应商 → 保存 →
      子进程真的用新供应商 → 重启仍生效」，不改业务模块代码（A4/A5 首家）
- [ ] 实例克隆改供应商，原实例和历史账本不受影响；旧会话迁移在真实数据
      副本上验过，遗留会话有修复入口
- [ ] 首家的登录、审批、工具通道都在真实链路上跑过（A6–A8），capability
      桥验过轮次结束即失效、跨会话调不通
- [ ] 首家成功轮次的真实脱敏样本进了契约测试，手写夹具只剩负例
- [ ] 第二家（形状不同的，比如一家 stream-json、一家 JSON-RPC 或 dsh）
      按同一接口落地没被迫打特例补丁——只验一家，接口很容易长成那家的形状
- [ ] 限流/额度/封禁/模型撤销里至少实测到能实测的，剩下的在枚举里标明
      仍是预留位
- [ ] 描述面定了形状，并接上 A1 的安装/配置轴 + 验证轴（见第 1 节末条）；
      `health_check.ok` 没被任何一层当成 ready
- [ ] 青柠拍过两个默认：重定还是增量、同槽多供应商

### 真测要青柠给什么

零成本部分到此为止，剩下的阻塞全在真凭据这一层。首家建议 **Claude
Code 走他的 API 平台**，理由很实际：mock 401 已经证明 base URL 链路
形状成立，MCP 和审批有官方文档，结构化程度最高、最好验契约；cc-haha
同族紧随其后，dsh 等配置 patch 写法和网络可达性确认了再上。任务书
建议的是 DSH 或 cc-haha，这一点草案和任务书不同，理由摆在这，他拍板。

需要他给的，按顺序：

1. API 平台地址和一把**限额的** Key（走安全录入，不进聊天），并指定
   用哪个便宜模型真测、总预算上限多少。首家全链路大概十几轮短调用
   加几次工具调用，他定上限，我们按上限收。
2. dsh 要测的话：DeepSeek 或中转的凭据和可达地址（云机直连
   api.deepseek.com 不通）。
3. Codex：订阅登录还是 `CODEX_API_KEY`，二选一告诉我们。
4. mcode 和 agy 都要他本人登录一次；agy 的账号之前被 403 过，这家可能
   长期停在「待真实账号」，UI 如实标，不凑数。
