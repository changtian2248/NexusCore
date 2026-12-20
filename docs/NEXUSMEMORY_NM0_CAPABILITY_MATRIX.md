# NexusMemory NM0：Harness 注入与原生记忆接管能力矩阵

> 日期：2026-12-19 · 主控（MCode 根会话）依据 `docs/NEXUSMEMORY_SPEC.md` v0.1 §10/§11、`docs/CT_ADAPTER_CAPABILITY_MATRIX.md` 与现有适配器源码整理；2026-12-19 傍晚按真实 canary 结果更新首批两家。
> 状态定义：**verified** = 当前版本端到端实测（含原生记忆关闭证明）；**documented** = 公开文档存在支持依据但未在本机实测；**pending** = 尚需验证/机制未知。首批 `cc-haha` 与 `codex` 已由主控在 2026-12-19 傍晚完成真实小额度 canary（CT3-BE-06；注入 + 原生记忆关闭开关 + 续聊 + 受管隔离目录，证据见 `docs/VERIFICATION_CT3.md`），**仅在下列限定范围内标 `verified`**；其余 5 家仍为 `documented`/`pending`。未授权/未实测项一律保持 `documented`/`pending`，不得写成已实现。
> 安全红线：不修改签名二进制、不绕过安全/计费/认证、不伪造客户端、不拦截会员 Token、不关闭厂商强制管理策略；默认不改用户全局目录（需用户显式选择并展示影响范围、备份、可回滚）；不复制 Refresh Token/cookie；不复制 CC-Haha/Claude Code 泄露源码或专有实现（仅依据公开说明与黑盒测试原创实现）。

## 1. 七家矩阵（规范 §10 对照）

| Harness | 公开机制 / 候选接入点 | NexusCore 受管接管方案（候选） | 原生记忆禁用候选（需实测证明） | 状态 | 备注（本机事实/限制） |
|---|---|---|---|---|---|
| **cc-haha** | 项目自动记忆、用户规则、后台整合（AutoDream）、公开设置项；sidecar `cli --app-root …`，已有临时 `--settings` 注入经验（M4-BE-07）；`CLAUDE_CONFIG_DIR` 重定位数据目录 | 受管临时 `--settings` 注入模板+索引前缀；`memory_injection` 存在时追加 `autoMemoryEnabled:false`/`autoDreamEnabled:false`/`env.CLAUDE_CODE_DISABLE_AUTO_MEMORY="1"`；受管 `CLAUDE_CONFIG_DIR=<dataDir>/harness/cc-haha/home`（D-042）；`GROK_OAUTH_FILE` 仅路径引用；manifest 见 `<dataDir>/memory/injection-manifest.json` | 已注入三开关并在真实 canary 中生效（manifest `disabled_switches` 3 项；隔离目录两轮后无 `projects/*/memory`/`MEMORY.md`）；AutoDream 长程后台触发与原生提取子代理是否完全不触发未单独回归 | **verified（限定范围）**：新会话注入、resume 续聊、原生记忆关闭开关、隔离目录实测通过（2026-12-19，小额度） | 真实 canary：token_estimate 297；turn1 7.1s / resume 6.1s 均原样答出 canary 记忆标题；隔离 home 4 个文件（projects/*.jsonl 等），用户默认目录未写；**待验证**：MCP/工具桥（跨 harness 真实读写）、CLAUDE.md 等原生项目指令加载、自动提取子代理长程行为 |
| **codex** | `AGENTS.md`、追加 developer instructions、`CODEX_HOME`、memory feature 配置（`[features] memories`）、`--disable memories` | 受管启动参数 `app-server --disable memories -c features.memories=false` + `thread/start`/`thread/resume` 的 `developerInstructions`（不设 `baseInstructions`、不改用户消息）；受管 `CODEX_HOME=<dataDir>/harness/codex/home`（D-042；`describe()` 只 stat 受管 home 的 `auth.json`，不复制凭据，用户在受管 home 走一次官方 `codex login`）；旧线程/历史按未验证项保留 | 已注入 `--disable memories` 与 `-c features.memories=false`（0.177.4 启动成功且真实回合正常）；`memories.use_memories`/`memories.generate_memories` 未单独传 `-c`（feature 关闭后应不生效，未单独断言）；预植原生记忆不进入新会话的回归未做 | **verified（限定范围）**：developerInstructions 注入、resume 续聊、受管 `CODEX_HOME` 隔离实测通过（2026-12-19，小额度；用户一次官方登录在隔离 home） | 真实 canary：token_estimate 316；turn1 21.3s / resume 7.1s 均原样答出 canary 代号；受管 CODEX_HOME 产生 114 个会话/状态文件，用户 `~/.codex/sessions` mtime **未变**；**待验证**：预植原生记忆 canary、`codex features list` 在旗标下确认 memories=false、MCP/工具桥、AGENTS.md 自动加载 |
| **claude-code** | `CLAUDE.md`/版本支持的 `AGENTS.md`、追加系统指令（`--append-system-prompt`）、AutoMemory 配置 | 受管 profile 关闭自动记忆，优先受支持 `--append-system-prompt`/用户规则；通过受支持 MCP 接入；另测原生子代理私有自动记忆与后台整理是否关闭 | AutoMemory 配置关闭 + 环境变量/设置核验（按版本） | documented（当前版本待测） | 本机未安装官方 claude（`not_installed`）；仅静态/夹具（M2） |
| **hermes** | `MEMORY.md`/`USER.md`、外部记忆 provider、profile（`HERMES_HOME`） | 受管配置关闭 `memory.memory_enabled` 与 `memory.user_profile_enabled`（准确层级按版本核验），移除其它自动记忆 provider；通过统一 provider/MCP 接入；原生 session search 不得绕过授权 | `HERMES_HOME` 隔离 profile + 配置关闭 + provider 移除核验 | documented（实际 profile/provider 待测） | 本机未配置（`not_installed`/未配置）；tui_gateway 优先通道（M2 夹具） |
| **dsh** | `DSH_HOME`、用户 `AGENTS.md`、插件化上下文（context 插件/指令加载插件） | 每个版本槽位配置同一 NexusMemory 插件/桥接；不加载其它持久记忆插件及未授权历史检索；保留无关插件与项目规则；旧版本无扩展点时先用户规则 + 工具桥接再验证隔离 | 按槽位/版本隔离 `DSH_HOME` 并禁用其它记忆插件；floating tags 按版本实测 | documented（各版本分别验证；55 版本 3 兼容组，见 `DSH_VERSION_MATRIX.md`） | 本机无 dsh 槽位（`not_configured`）；K0 21 个版本无头不可用、K1 18 个无权限旗需降级标注 |
| **mcode**（MiniMax Code） | 独立 profile（`--profile`/`MINIMAX_PROFILE`）、项目规则、自定义指令、多种运行入口；文档表明存在原生记忆上下文 | 优先隔离 profile；验证 headless/ACP/app-server 的指令与 MCP 注入及关闭原生记忆的精确机制；**普通 `--system-prompt` 不是关闭记忆的证明**；不能用牺牲全部本地工具的轻量模式假装成功 | 隔离 profile + 按入口（exec/ACP/app-server）分别验证；完全接管机制 **pending** | 部分 documented；完全接管 pending | 本机 `mcode` 不在 PATH（`not_installed`）；仅夹具（M2） |
| **antigravity** | 全局/工作区规则、CLI/插件配置、`/learn` 知识固化行为 | 使用官方支持的规则注入与 MCP；避免用 `/learn` 写入额外规则/skills；测试是否可隔离相关规则、插件及自动回忆；无凭据/封禁/地区或年龄不符合时停用执行，不绕过限制 | 规则隔离 + 禁用自动回忆候选（机制未知） | 部分 documented；完全接管 pending；本机不可用 | 本机账号曾被 403 TOS 封禁（`HANDOVER_接力.md`）；仅静态/夹具 |

## 2. 注入工程与回滚要求（规范 §11，摘要）

1. **降级顺序**：① 原生配置/启动参数/官方扩展接口/MCP/插件；② NexusCore 独立数据目录中的受管 Profile/全局规则覆盖/临时配置文件与注册表述（不改系统注册表或权限策略除非单独授权）；③ 在明确授权、许可证允许且无更安全接口时，修改受管副本的普通配置/规则文件或自有适配插件（可审计、可回滚、版本固定）。
2. **每次注入生成 manifest**：adapter、version、profile、目标路径、原始哈希、生成哈希、注入方式、恢复操作、时间；原子写入；版本变化重新验证；回滚不覆盖用户新修改、不恢复已轮换凭据。
3. **启动核验**：验证实际加载的指令、原生记忆开关、工具注册与作用域；使用测试 profile 与无敏感 canary（不使用真实用户记忆验证）；独立审查必须强隔离，无法实现即阻止启动/如实降级。
4. **认证与隔离**：受管 profile 需要独立登录时走官方登录流程；不复制 Refresh Token/cookie；不为禁用记忆而整套禁用必要能力。
5. **接管状态展示**：完整接管 / 有限接入（存在未验证项）/ 原生记忆冲突 / 不支持 / 未授权；完整接管必须满足规范 §15.2 相关验收；有限接入不得悄悄双写，严格统一模式下阻止启动或醒目标注。

## 3. 首批真测计划（按 D-041：cc-haha + codex，小额度 canary，主控执行）

- 在隔离 profile/临时数据目录（不触碰用户真实全局配置）验证：
  - **canary 隔离**：在临时受管 profile 预植原生记忆 canary 文件/条目，启动新会话，确认 canary 不进入上下文、新会话不写原生记忆/不触发原生整理；
  - **NexusMemory 读写**：同一授权 scope 经统一工具桥写入后，另一家新会话（不同 harness）查询得到同一条记忆及版本（T01/T02 已接入家）；
  - **关闭统一记忆（T20）**：禁用 NexusMemory 后受管环境不读不写记忆；外部独立运行的 Harness 不受影响；
  - **受保护路径守卫（T19）**：运行前后对真实用户目录做哈希/元数据快照对比，除明确授权文件外无非预期变化。
- 证据记录脱敏后写入 `docs/VERIFICATION_CT3.md`；未通过/未实测项保持 `documented`/`pending`，不得升级为 `verified`。

### 执行结果（2026-12-19 18:49–18:54，主控真实小额度 canary，数据目录 `.dispatch/real-test/ct3-canary-data`）

- **cc-haha**：`/api/v1/sessions` 创建会话 + 授权 `scope_user_default` read；`/memory-injection` 含 1 个 scope（约 297 tokens、含 canary）；第 1 轮 7.1s、resume 第 2 轮 6.1s 均 `succeeded` 并原样答出 canary 记忆标题/代号；隔离 home `<dataDir>/harness/cc-haha/home` 生成 4 个文件（`projects/.../*.jsonl`、`.claude.json`、`repo-maps`、`backups`），无 `memory`/`MEMORY.md`；manifest 两条 `managed_temp_settings+prompt_prefix`，`isolation=managed_config_dir`，`disabled_switches=["autoMemoryEnabled=false","autoDreamEnabled=false","CLAUDE_CODE_DISABLE_AUTO_MEMORY=1"]`，`global_config_touched=false`。证据：`ct3-canary-result-1797677380425.json`。
- **codex**：用户在隔离 home 完成一次官方 `codex login`（凭据只存受管目录，未复制 `~/.codex`）；`/api/v1/harnesses` 报 `ready`；`/memory-injection` 含 1 个 scope（约 316 tokens、含 canary）；第 1 轮 21.3s、resume 第 2 轮 7.1s 均 `succeeded` 并原样答出 canary 代号；受管 `CODEX_HOME=<dataDir>/harness/codex/home` 生成 114 个文件，用户 `~/.codex/sessions` 目录 mtime 运行前后一致（`userDefaultSessionsMtimeChanged=false`）；manifest 两条 `managed_launch_flags+developer_instructions`，`isolation=managed_home`，`disabled_switches=["--disable memories","-c features.memories=false"]`，`global_config_touched=false`。证据：`ct3-canary-result-1797677652841.json`。
- **未声称完成**：T01/T02 的「模型经统一工具桥跨 harness 真实写入并读取」未做（HTTP 工具桥已可用，但 MCP/CLI 进程桥未接入 harness）；T03 预植原生记忆 canary 回归未做；T15/T19/T20 的完整真实验收未做（T19/T20 由自动化测试与"未写用户默认目录"证据部分覆盖）；其余 5 家未实测/未全部隔离。
