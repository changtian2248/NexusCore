# A19+D18 一致性套件

三档，贵的那档永远显式触发。

## 离线档（进 `pnpm check`，秒级）

`apps/server/test/a19-conformance.test.ts`，三件事：

1. **录制回放**。A2 的 122 份原始 stdout/stderr 全量喂真错误分类器，
   关键失败形状钉死：被杀、超时（Claude 401 会自己重试到超时）、
   会话不存在、坏旗是我们自己的 bug、没登录、安装坏了。第一轮
   回放就抓到两个真 bug：DSH 的 `session "..." does not exist`
   被引号里的 id 隔开了正则，坏权限预设没认成用法错误。
2. **证据对账**。`src/conformance/cells.ts` 把每个 verified 格子
   钉到证据文件的具体步骤和状态。矩阵里任何 verified 没格子，
   套件红；步骤状态对不上，套件红。负例在套件里：把 DSH 取消
   步骤改成 succeeded，对账必须红——mcode 的取消正是这个形状，
   所以它只能 limited。
3. **版本失效**。verified 只对验过的执行器版本成立。本机版本
   对不上时 honest-state 把格子降回 `implemented_unverified`
   并写清验过的是哪版。版本探测不到不乱降；Hermes 证据没记
   版本号，套件点名但不假装能判。

阶段五/六的证据 JSON 是步骤摘要，不是原始 NDJSON。套件拿它对账
格子和状态，不冒充解析回放——解析回放只有 A2 原始录制算数。

## 真档（显式触发，先报额度）

入口 `scripts/conformance/real.mjs`。默认只打印计划不花钱；真跑要带
`--run --budget-output-tokens <上限>`（可选 `--only=a,b`），现已接入：

1. 凭据库 `passphrase_vault` + 认证代理正式通道；
2. **真实中途输出上限熔断**（超出即中止后续家/步骤）；
3. 脱敏原始 NDJSON 夹具自动录制到 `docs/evidence/d18-fixtures/`；
4. 显式记录各家版本（含 Hermes `pyproject.toml` 版本），并拒绝运行约定跳过的 Codex。

2026-12-21 实跑记录：`docs/evidence/d18-fixtures/conformance-real-2026-12-21.json`
（MiniMax 输出 9,479 token、`agy` 输出 232 token、零密钥泄露）：
- `mcode 0.8.9` 在 `permission_mode=full` 隔离沙箱下真跑起 `sleep 60` 并真取消，`cancel` 升 `verified`；
- `antigravity 1.6.1` 经认证代理通道解卡，`streaming`/`resume`/`cancel` 升 `verified`，`tool_bridge` 如实标 `limited`；
- `cc-haha 0.9.6` 的 `#` 注释触发安全拒执行，`cancel` 保持 `implemented_unverified`；
- `hermes 1.0.6` 实测对生成的自定义供应商名报 `Unknown provider`，捕获真实版本回归；
- `claude-code 2.1.353` 捕获 `system/thinking_tokens` 协议漂移及取消瞬间 `sleep_process_alive=true` 待排查项；
- `codex` 按约定跳过（额度留给 Ember）。

## 矩阵怎么保持诚实

UI 读 API，API 过 honest-state：矩阵等级 ∩ 当前实例事实 ∩ 版本
失效，只许降不许升。套件保证矩阵的 verified 都有证据格子，
版本失效保证升级执行器不继承旧信任。手写矩阵剩下的自由度是
limited/unsupported 的判断和理由，那部分本来就是人的判断。

没做的，如实说：`fakeProcess` 还在生产适配器里（公共假进程在
`adapters/common/fake.ts`）。搬它要动七家适配器的注入点，正和
补验线撞面，这条线没搬，排给合并后的清理。成功路径手写夹具
也还在，真档每跑一家退役一批。
