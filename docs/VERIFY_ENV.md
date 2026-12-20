# VERIFY_ENV

> **本项目的验证守卫在 `scripts/probes/`**（A2，2026-12-20）：脱敏录制器
> `recorder.mjs`、受保护路径快照守卫 `snapshot-guard.mjs`（`snapshot` /
> `check` 两个子命令，有变化退出码 2 并作废这次验证）、零成本探针驱动
> `run-a2-probes.mjs`，证据在 `docs/evidence/a2-probes/`。下面整篇是旧
> 项目的原文，入口指向旧工作区、`snapshot_guard.py` 在本仓库不存在，只留
> 作历史，别按它跑。


用**真实 HTTP**（curl）实测前两路刚落地的后端代码，而不是只看单测：
在一个完全隔离的临时 `HERMES_HOME` 里把 web 后端起起来，探活、打四个端点、
生成脱敏报告，结束时杀掉自己起的进程。

- 入口脚本：`scripts/verify-env/run_verify.sh`（Git Bash / Windows）
- 产物目录：`scratch/verify-env/run-<时间戳>/`（本次记录见下文「实测结果」）
- 写入范围仅限 `scripts/verify-env/`、`scratch/verify-env/`、本文件

---

## 1. 一条命令跑完

```bash
cd /c/chang_tian_/Hermes改进
bash scripts/verify-env/run_verify.sh
```

可选环境变量：

| 变量 | 作用 |
| --- | --- |
| `VERIFY_PORT=47311` | 固定端口（默认由 `pick_port.py` 在 47100+ 找空闲高位端口） |
| `VERIFY_RUN_DIR=/c/tmp/x` | 指定产物目录（默认 `scratch/verify-env/run-<时间戳>`） |

退出码 = `analyze.py` 的结果（全部检查通过为 0）。脚本用 `trap cleanup EXIT INT TERM`
保证结束（含 Ctrl-C）时 `taskkill //PID <pid> //T //F` 杀掉自己起的进程，并把
「进程是否已死 / 端口是否已释放」写进 `kill-status.txt`。

## 2. 脚本清单

| 路径 | 作用 |
| --- | --- |
| `scripts/verify-env/run_verify.sh` | 编排：守卫快照 → 选端口 → 播种 → 起服务 → 探活 → curl → 杀进程 → 报告 |
| `scripts/verify-env/pick_port.py` | 在 127.0.0.1 上找空闲端口（先 connect 探测再 bind 验证），避开 8790/8791/18866/3456/7899/3000/9119/8080/8000 |
| `scripts/verify-env/seed_sessions.py` | 往临时 `HERMES_HOME` 播种：`state.db` 三条会话（dsh 锁定 / 无 config / codex）+ `tools/dsh/slots.json` 两个假槽位 + 假 `agy.cmd` |
| `scripts/verify-env/serve.py` | 起后端：`HERMES_HOME` 指向临时目录、**用户主目录一并重定向**、stdout/stderr 脱敏包装、写 `--pid-file` |
| `scripts/verify-env/redact.py` / `redact_lib.py` | 把 curl 抓到的响应体/响应头脱敏后写成 envelope，并**原地覆盖**原始抓取文件 |
| `scripts/verify-env/snapshot_guard.py` | 只读快照 + 比对受保护路径（证明本次运行没写用户运行态） |
| `scripts/verify-env/analyze.py` | 把 envelope 变成 23 条断言，写 `report.json` / `report.md` |

## 3. 隔离设计（以及为什么必须这样做）

1. `HERMES_HOME` → `scratch/verify-env/run-*/hermes-home`：所有 Hermes 状态（`state.db`、
   `tools/dsh/slots.json`、`models_dev_cache.json` 等）都落在这里。
2. **用户主目录一并重定向**：`HOME` / `USERPROFILE` / `HOMEDRIVE` / `HOMEPATH` /
   `APPDATA` / `LOCALAPPDATA` → `hermes-home/fake-user-home/`，`PATH` 收窄为
   `fake-user-home/bin` + `C:\Windows\system32` + `C:\Windows`。
   **起因是一次误判（2026-12-17 主控更正）**：第一次试跑（未重定向主目录）期间，
   `C:\Users\Administrator\.claude\cc-haha\external-token-usage.json` 的 mtime 被改写（16:50:05），
   当时被归因为「`coding_agents.detect_agent()` 跑 `<exe> --version` 时真实 cc-haha sidecar 写了 usage 文件」。
   **该归因不成立**：主控在**没有任何后端进程**的情况下复测，该文件 mtime 从 `17:00:05` 跳到 `17:05:05`，
   正好 5 分钟一个节拍 —— 写它的是本机既有的计划任务 `cc-haha Token Collector`（每 5 分钟扫描一次），
   与本次验证无关。当时「25 秒空转对照」太短，不足以排除 5 分钟节拍。
   主目录重定向仍保留，但它现在的定位是**防御性隔离 + 可复现**（顺带保证任何被测 CLI 的副作用不落用户目录），
   不是为了堵一个已被证伪的写入源。代价不变：真实 CLI 的「已安装 / 版本号」检测不到，卡片会显示未安装——
   本次验证的是**卡片形状与字段**，不是本机真实安装态（见「已知限制」）。
3. 鉴权：loopback 模式仍然要求临时会话令牌（`_SESSION_TOKEN`，请求头
   `X-Hermes-Session-Token`）。不带令牌实测返回 `401 {"detail":"Unauthorized"}`。
   脚本自己 `secrets.token_urlsafe(32)` 生成、经环境变量 `HERMES_DASHBOARD_SESSION_TOKEN`
   注入服务端、curl 带同名请求头；**令牌不写日志、不写产物**。
4. 端口：起服务前先 `netstat` + curl 双重确认空闲（预探测必须 `000`），结束后再确认无 `LISTENING`。
5. 进程：只杀自己起的 PID（`--pid-file` + `taskkill //T //F`），不按端口乱杀。

## 4. 怎么测（端点与断言）

`analyze.py` 的 23 条断言覆盖：

- `/api/harnesses`：HTTP 200；6 个 id 齐全；dsh 槽位信息；antigravity 卡片非 500
- `/api/coding-agents`：HTTP 200；含 `cc-haha` 与 `dsh`；dsh 卡片带 `slots`/`activeSlotId`/`profiles`；
  **其余 agent 全部 `slots: []`**（第二路 `setdefault`）
- `/api/sessions?limit=20`：HTTP 200；每行带 `harness`/`harness_locked`/`harness_slot`/`harness_profile`；
  `model_config` 已被剥掉；三条播种行的取值与播种值逐一相等
- `/api/sessions/search?q=verifytoken&limit=20`（路由来自 `web_routers/sessions.py::search_sessions`）：
  HTTP 200；FTS 命中 3 条；**每条结果都带 harness 四字段**（第二路修的死代码），且 dsh 命中取值正确
- 隔离守卫：受保护路径 0 改动
- 清理：进程已死 + 端口已释放

## 5. 实测结果（run-20261217-165839，端口 47100，23/23 通过）

服务确实起来了：`HERMES_BACKEND_READY port=47100` / `Hermes backend listening on 127.0.0.1:47100`；
四个端点全部 `200`（耗时 0.01–0.50 s）。进程 `pid=7192` 结束时 `KILLED`，端口 `PORT_FREE`
（`netstat` 只剩 curl 留下的 `TIME_WAIT`，无 `LISTENING`）。

### `/api/harnesses` → 200

6 个 id：`hermes, codex, claude-code, cc-haha, antigravity, dsh`。

```json
{"id":"dsh","label":"DeepSeek Harness (dsh)","installed":true,"ready":true,
 "loginState":"logged_in","loginDetail":"槽位 v0.3 · 0.3.0-rc.3","version":"0.3.0-rc.3",
 "path":"...\\hermes-home\\tools\\dsh\\slots\\v0.3\\runtime\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js",
 "configDir":"...\\hermes-home\\tools\\dsh\\slots\\v0.3\\dsh-home"}
{"id":"antigravity","installed":true,"ready":false,
 "loginState":"not_logged_in","loginDetail":"未登录","version":"","defaultModel":"gemini-4-hydrogen-high"}
```

> 注意：`/api/harnesses` 的 dsh 行**不带 `slots` 数组**，多版本槽位信息体现在
> `loginDetail`（`槽位 <id> · <version>`）与 `version`；完整槽位数组在 `/api/coding-agents`。
> `antigravity` 卡片（已安装但未登录）正常返回 200，不是 500。

### `/api/coding-agents` → 200（5 个 agent）

```json
{"id":"dsh","installed":true,"loginState":"logged_in","version":"0.3.0-rc.3",
 "slots":[{"id":"v0.3","version":"0.3.0-rc.3","installed":true,"defaultProfile":"headless",
           "profiles":[{"name":"headless","headlessCompatible":true,
                        "plugins":["@deepseek-ai/dsh-plugin-verify"],"bundleCount":1},
                       {"name":"interactive","headlessCompatible":false,"plugins":[],"bundleCount":0}],
           "supportsPermissionFlags":true,"hasCredentials":true},
          {"id":"v0.2","version":"0.2.2-rc.5","installed":true}],
 "activeSlotId":"v0.3",
 "profiles":[{"name":"headless",...},{"name":"interactive",...}]}
```

其余 agent 的 `slots` 实测：`claude-code: []`、`codex: []`、`antigravity: []`、`cc-haha: []`
（`setdefault("slots", [])` 生效）。`cc-haha` 与 `dsh` 都在列表里。

### `/api/sessions?limit=20` → 200（total=3）

```json
{"id":"verify-dsh-0001","harness":"dsh","harness_locked":true,"harness_slot":"v0.3","harness_profile":"headless"}
{"id":"verify-hermes-0002","harness":"hermes","harness_locked":false,"harness_slot":"","harness_profile":""}
{"id":"verify-codex-0003","harness":"codex","harness_locked":false,"harness_slot":"","harness_profile":""}
```

三行都**没有** `model_config` 键（`model_config` 已在投影后被剥掉）。播种时 dsh 行的
`model_config` 里故意放了一个假 key（`FAKE-VERIFY-ONLY-NOT-A-REAL-KEY`），
响应里既没有 `model_config` 也没有该假 key。

### `/api/sessions/search?q=verifytoken` → 200（results=3）

```json
{"id":"verify-dsh-0001","session_id":"verify-dsh-0001","harness":"dsh",
 "harness_locked":true,"harness_slot":"v0.3","harness_profile":"headless"}
```

三条命中全部带 harness 四字段（`hermes` / `codex` 行取默认值），死代码修复生效。

### 隔离守卫

`changed=[]`；未变更：`%APPDATA%\cn.org.hermesagent.desktop.teams`、
`%LOCALAPPDATA%\Hermes Agent CN Teams`、`~/.codex`、`~/.claude`、`~/.minimax`、
`C:\Users\Administrator\grok-proxy\mihomo.yaml`；本机不存在：`~/.dsh`、`~/.hermes`。

## 6. 已知限制 / 没验证的部分（如实）

1. **真实安装态未验证**：主目录被重定向后，`codex` / `claude-code` / `cc-haha` 卡片都是
   `installed:false`（本机真实安装情况没有被读）。想验证真实安装态可以用
   `serve.py --no-isolate-home`，但那会让被测 CLI 的副作用落进用户目录，本次没有再跑。
   （更正：此前这里写「已实测到 cc-haha 会写 `~/.claude/cc-haha/external-token-usage.json`」——
   实测证明写它的是本机计划任务 `cc-haha Token Collector` 的 5 分钟节拍，不是验证脚本；
   `detect_agent()` 的 `--version` 是否会写用户目录**至今未验证**。）
2. **antigravity「被封」态没有触发**：只验证了「未安装」（第一次跑）与「已安装但未登录」
   （播种假 `agy.cmd` 后，`loginState=not_logged_in` / `loginDetail=未登录`）两种卡片都返回 200。
   「被封 / blocked」这一具体分支未构造。
3. **dsh 槽位是播种的假槽位**（`v0.3` / `v0.2` + 假 `bin.js` / 假 profiles），验证的是
   「多槽位信息能穿过 HTTP 层」，不是真实 dsh 安装。
4. `/api/harnesses` 顶层还带 `firstRunPending: true` 与 `environment: {"nodeAvailable": false, "npmAvailable": false}`
   （PATH 被收窄导致），这会掩盖真实环境下的 npm 一键安装能力——未验证。
5. 只测了「有命中」的搜索路径；空 `q`、无命中、跨 profile 搜索未测。
6. `serve.py` 起的是 headless 后端（`HERMES_SERVE_HEADLESS=1`，不挂 SPA）；因此**没有**验证
   后端自带 UI 的挂载。
7. 截图不在本单范围；UI 槽静态服务命令见下节，**本次没有打开浏览器、没有验证渲染**。
8. 临时 `HERMES_HOME` 里会有服务端自己写的 `models_dev_cache.json`（隔离目录内，不进报告）。
9. 机器上另有 `python.exe` / `pythonw.exe` 进程在跑，**不是**本次脚本起的（脚本只按自己的
   `--pid-file` 杀进程），未做任何处理。

## 7. 起已打补丁的 UI 槽（静态服务，不开浏览器）

前端补丁入口与清单见 `scripts/frontend/README.md`（只改 `unpacked/installer/hermes-ui/`）。

```bash
cd /c/chang_tian_/Hermes改进

# 1) 幂等重放补丁（第二次执行应为 0 改动）
unpacked/runtime/python/python.exe scripts/frontend/apply_harness_workbench.py --verify

# 2) 把已打补丁的 UI 槽静态起服务（后台；端口从 bash_output 读；不开浏览器）
unpacked/runtime/python/python.exe -u -m http.server 0 --bind 127.0.0.1 \
  --directory unpacked/installer/hermes-ui
#   然后访问 http://127.0.0.1:<port>/   （需要看时再开浏览器；本次未打开）
#   结束：bash_kill / Ctrl-C
```

注意：静态服务只提供文件。UI 通过 `globalThis.__HERMES_API__` 调用**同源**后端 API，
而 headless 后端不挂 SPA，所以纯静态预览下 API 调用会 404；要联调需自行加反向代理或
改用后端自带的 `web_dist` 挂载（本单未验证）。

## 8. 产物位置

```
scratch/verify-env/run-<时间戳>/
  hermes-home/            临时 HERMES_HOME（state.db、tools/dsh、fake-user-home、models_dev_cache.json）
  logs/server.log         服务端日志（已脱敏包装）
  logs/seed.log           播种日志
  out/<name>.json         每个端点的脱敏 envelope（status / url / body / headers）
  out/*.body.raw          原始抓取文件（已被 redact.py 原地覆盖为脱敏内容）
  guard-before.json / guard-after.json / guard.json   隔离守卫快照与比对
  kill-status.txt         KILLED / STILL_ALIVE + PORT_FREE / PORT_STILL_BOUND
  report.json / report.md 23 条断言 + 脱敏片段
```
