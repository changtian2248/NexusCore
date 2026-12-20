# M2 验证记录（统一事件模型 + 多 harness 同屏 + 全部适配器接入）

> 日期：2026-12-17 晚 — 2026-12-18 上午 · 主控（MCode 根会话）独立复核
> 状态：**M2 工程闭环 ✅ 通过主控复核**（8 个执行器适配器全部接入、前端能力驱动 + 真实浏览器交互测试）；真实 harness 端到端按 D-016 待用户指定账号/模型或亲测，不阻塞进入 M2.5。

---

## 1. 工单与交付总览

| 工单 | 内容 | 关键结果 | 报告 |
|---|---|---|---|
| M2-BE-01 | dsh 适配器（槽位、`--json` 事件流、权限门控、夹具） | 服务端 54 测试；0.1/0.2/0.3 三版只读复核 | `docs/reports/M2-BE-01.md` |
| M2-BE-02 | minimax-code（mcode exec）适配器 | 源字段核实 + 夹具；72 测试 | `docs/reports/M2-BE-02.md` |
| M2-BE-03 / 03b | antigravity（agy）适配器（403/封禁优雅处理） | 首轮截断 → 同会话续作补全；87 测试 | `docs/reports/M2-BE-03b.md` |
| M2-BE-04 | claude-code 适配器（`.cmd`/`.exe` 差异、防 cmd 注入） | 106 测试 | `docs/reports/M2-BE-04.md` |
| M2-BE-05 | **dsh 多版本兼容矩阵 + 按包内特征自动识别** | 55 个 dsh 版本全量静态普查 → 3 个兼容组；121 测试 | `docs/reports/M2-BE-05.md`、`docs/DSH_VERSION_MATRIX.md` |
| M2-BE-06 | codex 适配器（app-server JSON-RPC） | 旧客户端只读核实 + 假 app-server 夹具；140 测试 | `docs/reports/M2-BE-06.md` |
| M2-BE-07 / 07b / 07c | hermes 适配器（tui_gateway stdio JSON-RPC 优先 + chat 通道） | 首轮因关机中断 → 续作修夹具/时序 → 主控发现 30 分钟定时器泄漏 → 再修至 162 测试全过且 6.6s 返回 | `docs/reports/M2-BE-07c.md` |
| M2-FE-01 | 前端能力驱动 UI + 执行器详情面板 + 真实浏览器交互测试 | 前端 66 测试；interact 59 项全过 | `docs/reports/M2-FE-01.md` |

**最终默认适配器注册表（8 条）**：`mock`、`cc-haha`、`dsh`、`mcode`、`antigravity`、`claude-code`、`codex`、`hermes`。

## 2. 主控最终复核（2026-12-18 上午，全仓）

| 项 | 结果 |
|---|---|
| `pnpm -r typecheck` | exit 0 |
| `pnpm -r test` | contracts **8/8**、server **162/162**（6.6s 返回）、renderer **66/66** → **236 个测试全过，0 失败** |
| `pnpm --filter @nexuscore/server build` | exit 0（2.2s） |
| `pnpm --filter @nexuscore/renderer build` | exit 0 |
| 只读冒烟 `/api/v1/harnesses`（临时数据目录） | 8 条：`mock:ready(1.0.0)`、`cc-haha:ready`、`dsh:not_configured`（未配槽位）、`mcode:not_installed`、`antigravity:ready`、`claude-code:not_installed`、`codex:ready(0.177.4, configured)`、`hermes:not_installed`（未配置）；按配置/槽位/假 exe 注入的满足场景均已单独冒烟（见各报告） |
| 受保护路径 | `~/.nexuscore` 始终未创建；测试/冒烟全部临时数据目录；零真实模型调用（D-016） |

## 3. 能力与已知限制（如实）

| 执行器 | 探测 | 调用形态（static/夹具验证） | 明确限制 / 待真测 |
|---|---|---|---|
| `mock` | 内置 | 离线模拟（`[slow]` `[fail]` `[notool]` `[new-session]`） | 无 |
| `cc-haha` | 文件存在 + oauth/providers 存在性 | sidecar `cli --app-root … -p … --model/--effort/--permission-mode --output-format stream-json` | `--resume` 拼写、`stream_event` 细节、provider 注入留 M5；真实调用待真测 |
| `dsh` | 读 `slots.json` + 包内特征（`--json` 等旗） | `node bin.js --profile <p> --json [--session-id] [--permission-mode] -`，prompt 仅 stdin，`DSH_HOME` 隔离 | **55 个版本 3 个兼容组**（K0 无头不可用 21 个 / K1 无权限旗 18 个 / K2 权限齐 16 个，权限旗实为 0.2.2-alpha.2 起）；usage 全 camelCase；真实进程待真测 |
| `mcode` | config.json / 全局 npm 包 + `auth.json` 或 `apiKey:` 键存在性 | `mcode exec --input - --input-format json --output-format stream-json --permission smart|full|off …` | `--model` 是否被 exec 接受、usage 真实键名、`--session` 续接待真测 |
| `antigravity` | exe 存在；config 可标 `blocked` | `agy --output-format stream-json --mode … --print-timeout 840s … -p <prompt>`（旗全在 `-p` 前） | 自动 403 探测待真测；`TOS/banned` 子串匹配可能误判；模型目录 M5 |
| `claude-code` | config.exe / PATH 严格 `claude.exe|.cmd`（不误认 cc-haha shim）+ `.credentials.json` | `-p [@file] --verbose --output-format stream-json --include-partial-messages …`；`.cmd` 走 `cmd.exe` + `@文件` | 本机未安装官方 claude；真实调用待真测 |
| `codex` | config.exe / 全局 npm 包原生 exe / PATH + `auth.json` | `codex app-server`（换行 JSON-RPC 2.0）：`initialize` → `thread/start|resume` → `turn/start`；`turn/interrupt` 取消 | 审批请求默认拒绝并发警告（审批交互留后）；`model_reasoning_effort` 取值待真测；`permission_modes` 暂空 |
| `hermes` | config.json（root/home/python/channel）+ `home/config.yaml` 存在性 | 首选 `python -m tui_gateway.entry` stdio JSON-RPC（`gateway.ready` → 建会话 → 提交 → 事件）；可配 `chat` 纯文本通道 | 真实 gateway 能否独立拉起、chat 输出形态待真测；权限模式不支持（capabilities 为空并拒绝） |

## 4. 负向场景与安全核对

- 未安装/未配置/被封（antigravity config blocked）/非法参数/超长 prompt/注入字符（claude-code 白名单）：均有明确错误码与不启动进程的测试。
- 取消语义：各适配器取消均抛 `AbortError` 使 runtime 落成 `cancelled`；Windows 用 `taskkill /PID <pid> /T /F`；协议红线禁止按镜像名批量杀进程。
- 凭据：登录态只做存在性/键名判断，不读值、不打印；stderr/错误文本统一脱敏（`sk-`、`Bearer`、≥32 位 hex）。
- 诊断过程教训：子代理报告的“已验证”不可信——M2-BE-07b 自报全过但实际 162 pass / 1 fail（文件级挂起 30 分钟），主控复跑发现并定位定时器泄漏后才真正通过（见 07c 报告）。

## 5. 未覆盖 / 下一步

- **真实 harness 端到端**：全部 8 家（除 mock）均只做了静态 + 假进程夹具；等用户查看各账号剩余额度后指定账号/模型或亲自测试（D-016），测试任务要完整真实（如开发小游戏）。
- 审批交互、权限/沙箱映射（codex/antigravity/hermes）、provider 注入与完整模型目录 → M5 及真测后补齐。
- **下一步 M2.5（后端）**：按 `docs/BACKUP_SPEC.md` 与 D-023～D-030 实现①安装中心（首次上手只读检测、通用多版本槽位、一键安装任务）②备份中心（三预设 + 自定义/我的预设、会话独立开关、dsh 插件清单+联网重装、含密钥强制加密）；界面在 M5 接入。
