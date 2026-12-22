# CI 门禁与测试接线（D17，2026-12-20）

红灯有人看见，这是这一页的全部目的。D17 之前 CI 只有两个只构建的 workflow，
所以三处问题全没人发现：server 在 Linux 上红着（750/752）、7 条 renderer 组件测试
被 vitest 的 include 挡在门外从没跑过、gateway 13 条不在 workspace 里
`pnpm -r test` 根本不跑它。

## 一条命令

```bash
pnpm install --frozen-lockfile
pnpm check          # typecheck -> 四套包内测试 + 探针测试 -> 构建，任一步红就停
pnpm check -- --smoke   # 最后再加跨平台 smoke
pnpm smoke          # 单独跑 smoke（真实后端 + Vite 代理 + 离线兜底）
```

本地一条命令跑全部；CI 跑的是同一批东西，只是切成了逐套、逐片的步
（2026-12-21 起，见下面「CI 拆步」），不存在「CI 上跑的和本地不一样」。
干净副本（无任何 `dist/`、`dist-test/`、`node_modules/`）直接跑就行：根脚本用
`--workspace-concurrency=1` 按拓扑串行，各包的 `pre*` 钩子保证前置齐——
renderer/server 先构建 contracts（它的 dist 是两边的类型来源），gateway 的
pretest 先构建 renderer（第 8 条验真实 `renderer/dist`，dist 缺了直接红，不再 skip）。
单独跑某个包也一样，前置钩子都在包自己身上。

串行是故意的。并行时 renderer 和 server 会抢 contracts 的 dist，旧的
`pnpm -r typecheck` 在干净副本上就是这么挂的（renderer 一片 TS2307）。

## CI 跑什么

`.github/workflows/ci.yml`：push（所有分支）和 PR 触发，`ubuntu-22.04` 和
`windows-latest` 两个 runner 都跑完整检查加两条 smoke，`fail-fast: false`
（一边红了也要看另一边，平台差异正是要抓的）。两个打包 workflow
（build-linux / build-windows）也先过 `pnpm check` 才打包，红代码不许打成安装包。

### CI 拆步（2026-12-21）

第四阶段合并后（cabd994）Windows job 跑满 45 分钟被取消，`pnpm check`
是一整步，状态只说「没跑完」，卡在哪一套、是真慢还是挂死都没证据。
现在每一套是一步，server 再分九片：`cli`（两百多个真子进程）、
`isolation`（真 git 和验收命令）、`backup`（ZIP 和恢复换库）、
`install`（探测外部工具）、`process`（真进程和工具桥），剩下按文件名
连续切 `rest-1/4` 到 `rest-4/4`，两条 smoke 也各一步。每步带自己的
超时，一步红了或超时其余照跑（`if: !cancelled()`），job 仍是 45 分钟
兜底、没往上调。分片逻辑在 `scripts/ci-server-tests.mjs`，CI 里有一
步真跑它的 `--list` 自检覆盖，漏文件或重叠直接红。

拆步时顺手查出并修了几处 Windows 上真会挂住的子进程收口：验收命令
超时以前只杀 cmd.exe，shell 拉起的 node 握着 stdout，`close` 永远不来
（现在整树杀加宽限掐管道，有回归测试）；探针录制器、官方登录和槽位
探针同款；诊断里 npm/node/python 的版本因为写在中英两个模板串里，
一次诊断真跑四遍/两遍，现在各探一次；CLI 剧本中途红了也会收掉它拉起
的分离服务端。

拆步后第一轮（230777c，run 50670936473）状态就把问题指清了：Linux
全步绿、4.8 分钟；Windows 14.8 分钟收口，rest-1/4 正好卡满 6 分钟
超时，isolation/process/rest-2/rest-3/探针红，其余全绿——两条
Windows smoke 这是第一次真跑到并绿了，浏览器校验在 Windows runner
上不再是未实测。CLI 剧本、备份换库、安装探测都没挂，早先对它们的
怀疑划掉。

临时诊断 workflow 把红片和挂片拆成一文件一步（run 50672582435，
没拉日志）：挂死的就是 `a4-run-chain.test.js`，单跑也卡满 181 秒；
`a5-settings`、`cc-haha`、`harness-memory-control`、
`harness-isolation-remaining`、`native-session-retry` 红；process
五件单跑全绿，所以那片在主 CI 里的红还没定性，别急着加重试。

挂点的根源不在产品代码里。假 sidecar 是宿主文件系统上的
`claude-sidecar-...exe`，测试却硬注入 `platform: "linux"`，Windows
上 chmod 设不上可执行位，探测按 linux 规则找不到它；a4 首条用例
重启前的断言又不在 try 里，红一次就留一个监听着端口的服务端，
测试进程永远退不出去，45 分钟就是这么挂的。现在真 spawn 或读宿主
文件系统的测试都用宿主平台（纯逻辑的假 spawn 测试照旧注入平台验
各平台选项），断言在哪一步红都会关应用。产品里顺手修了一个真
bug：Windows 宿主拼写常是 `Path`，展开成普通对象后 `env["PATH"]`
是 undefined，`assembleChildEnv` 现在按白名单规范拼写、
`detectionEnv` 补规范 PATH，免得 PATH 探测静默失效报未安装。
`native-session-retry` 改成先关 SQLite 再删目录，Windows 删不掉
开着的库文件。

修复后六个文件在 Windows 上复跑全绿（run 50674313251，
a4-run-chain 5 秒），临时诊断 workflow 已删。

删掉诊断后那一轮（ec0e701，run 50674536085）Linux 全步绿，Windows
只剩 process 一片红，其余包括两条 smoke 全绿。临时分支
`ci-diag-process` 上把五文件各起一个进程并发跑了八轮、只记退出码，
判定步状态指名：红的只有 `a6-auth`，八轮红四轮，原样合跑两次也都
红（run 50676068002）；另外四件八轮全绿，ws 不背这个锅。没拉日志，
所以红的是 a6 里的哪一条断言没有直接证据。代码里对得上这个形态的
是登录收口挂在子进程 `exit` 上：exit 只说进程没了，管道里的数据
可能还没递到，复探收口后迟到的数据要么丢、要么把刚清掉的 OAuth
链接回填进库——这是产品 bug，不是测试的事，官方探测的输出捕获同款。
两处都改成等 `close`，终态之后迟到的数据一律不收，并加了「刷屏
256KB 后立刻退出，收尾不丢、链接不回填」的回归。同轮还把 a6 等
终态的期限从 5 秒改成 60 秒、把 ws 测试「只等未来消息」的竞态
（turn.completed 可能在挂监听前就递完了）修成先查已收；三个改动
没分开验，所以别写成「已证明只有 exit 竞态一个原因」。带修复的
诊断复跑全绿：原样合跑两次加并发八轮，26 步全绿（run
50677355138）。修复推上主线后主 CI 双绿（94001f6，run
50677966538：Ubuntu 4 分 57 秒、Windows 13 分 10 秒，两边 28 步全绿，
两条 smoke 都含真浏览器）。

### 分支保护已开并验收过（2026-12-21）

workflow 只是「会亮红灯」，「红了不许合并」靠 GitHub 的分支保护。
D17 时没仓库写权限，一直拖到 CI 真双绿之后才开，顺序没反。

`main` 现在的保护（GitHub API 读回确认）：

- 必需 check 两个，名字和 ci.yml 的 job 名一字不差：
  `门禁 (ubuntu-22.04)`、`门禁 (windows-latest)`；
- Require branches to be up to date（strict）开着；
- 管理员也受约束（enforce_admins），不然青柠自己就是管理员，
  这道门对唯一会合并的人等于没装；禁止 force push 和删分支；
- 没开必需 review：单人仓库开它只会把人卡死，要多人协作了再说。

验收真做了：从双绿的 94001f6 拉临时分支，加一条故意失败的
contracts 测试，开 PR #1 进 main。PR 的 CI（run 50679466235）两边
都只有 contracts 那一步红、其余全绿，两个必需 check 都 failure，
PR 的 mergeable_state 是 blocked——没冲突，纯粹被门禁挡住。验收后
PR 已关（没合并）、临时分支和诊断分支都删了，main 还停在 a2261c4。

要知道的副作用：以后把 nexuscore-real-product 合进 main，必须走 PR
且两个 check 绿、分支跟 main 同步，直接 push main 会被拒。真要绕过，
只能在仓库设置里先关保护，那应该是青柠自己拍板的事。

## 各套测试管什么（别只报总数）

测试数量不是质量证据。验证文档报测试结果时，按下面各套分别报，注明平台和
skip 数；只写一个「全仓 N 条全绿」的，直接打回。

| 套件 | 覆盖领域 | 负例 / 边界在哪 |
|---|---|---|
| contracts（`packages/contracts/test`） | 全部 Zod 契约：会话/团队/使命/记忆/M4/CT2/CT4/CT5/CT6/UI 包/错误码分区 | 每个 schema 都有「合法样本过 + 缺字段/未知字段/越界值被拒」，`.strict()` 不是摆设 |
| server（`apps/server/test`，70 个文件） | 七家适配器（夹具）、团队运行时、使命生命周期与 worker、预算/决策/授权、记忆全链、安装槽位、备份、UI 包、隔离、WS/事件分页、独立进程重启恢复 | 401/404/409/403、幂等键、唯一约束、租约过期、迁移版本、路径穿越（ZIP）、审批拒绝都有用例；但适配器对端是手写夹具，这套绿不等于真 CLI 能跑（那是 D18） |
| renderer（vitest，逻辑 + 组件） | API 客户端、事件存储、格式化、团队/使命/记忆逻辑、宿主桥；`workspaces.test.tsx` 用 SSR 真渲染 5 个工作空间和设置 7 个标签 | 损坏的本地偏好回退、分页边界、断线重连；没有 DOM 交互覆盖，点按钮那层靠 smoke/interact |
| gateway（`apps/desktop/gateway`，C1 后 12 条） | 静态服务与缓存头、`/api` 与 `/ws` 代理注入、子进程托管、真实 renderer/dist、桌面凭据鉴权 | 路径穿越/越界符号链接、server.json 缺失或损坏 → 502、无凭据的 API/静态/WS 全 401、伪造 Host 与跨站 Origin 带凭据也 403、一次性引导令牌用完作废、远程信号任一出现就拒绝启动 |
| probes（`scripts/probes`，20 条） | A2 脱敏录制器与快照守卫本身：四处抹秘密、凭据形态模式、交互会话、非 UTF-8、守卫抓新增/删除/同大小改内容/链接改向 | 全部用本机 node 造的假进程，不碰真实 harness、不联网；它不在 workspace 包里，是第一阶段合并时单独接进 `scripts/check.mjs` 的。win32 没符号链接权限时那一条明确 skip 并写原因 |

## smoke 与 interact 的真实状态

- `smoke.mjs` / `smoke-offline.mjs`：已跨平台，进 CI。平台差异收在
  `apps/desktop/renderer/scripts/_e2e-helpers.mjs`（进程组终止、不用 shell 起
  Vite、PATH 找浏览器、端口可用 `NEXUSCORE_VITE_PORT` 换）。没装浏览器时浏览器
  校验明确打印 SKIP，其余照跑；CI 上没找到浏览器直接红，不许再静默跳过
  （第一阶段一直 SKIP，过期断言和一个离线真 bug 就一起躲到了第一次 CI 真跑）。
- `interact.mjs` / `interact-teams.mjs` / `interact-m4.mjs`：**手动脚本，
  不计自动化覆盖。** 平台代码已经换成共享 helper，但还没在 Linux 或 CI 上
  真跑过（D17 的机器上没浏览器）。谁在有浏览器的机器上把它们跑绿了，
  就把对应脚本加进 `scripts/smoke-all.mjs` 和这一页；跑绿之前不许在任何
  验证文档里把它们算进「自动化覆盖」。这三条同时是 D20 手动清单的输入。

## D17 修掉的竞态（没有加重试）

- 使命 wake 撞 409：`mission-lifecycle.test.ts` 只关了 team worker，后台
  mission worker 还在跑，慢机器上它抢先消费 trigger/建周期，测试再手动
  wake 就撞状态冲突。现在 team / mission / 记忆自动化三个 worker 全关，
  这个文件完全手动驱动生命周期。
- codex 的 win32 taskkill：测试在 Linux 上真 spawn 了 taskkill，异步 ENOENT
  变成 uncaughtException 拖垮整个测试文件；真在 Windows 上跑还会去杀假
  pid 4747。现在 `CodexAdapter` 可注入 `taskkillSpawn`，测试注入假 spawn
  并断言命令和参数（`taskkill /PID 4747 /T /F`），两个平台都真验这条逻辑。
  顺带修了生产代码同处一个真 bug：spawn 的异步 `error` 事件之前没监听器，
  taskkill 不在 PATH 时会崩掉整个 server；现在失败回退到 `child.kill()`。
  其余六家适配器有同一模式（`antigravity/cc-haha/claude-code/dsh/hermes/mcode`
  的 killTree 都没挂 error 监听器），归 D9 一并收，D17 没动它们。

- 时间戳毫秒分辨率：D17 限单核复跑新抓到一条——`team-tasks.test.ts` 断言
  `updated_at` 变了，但创建和更新落在同一毫秒时 ISO 时间戳一模一样。改成注入
  可控时钟并断言精确值。notifications / session-memory-settings 同模式的两处
  本来就是推进式假时钟，不受影响。

## 已知没解决的

- `apps/server/test/support.ts` 的 `boot()` 三个后台 worker 全开，有些端到端
  用例确实靠 worker 自动推进，所以没全局关。以后再出现 flaky，先查是不是
  这类用例和 worker 抢状态，别加重试。
- Windows runner 上 smoke 的浏览器校验还没实测到：第一次 CI 真跑（2026-12-20，
  run 50615515706）Ubuntu 四套测试全绿、挂浏览器 smoke 三条，Windows 挂在探针
  两条上、根本没走到 smoke。那五条已经修了（离线侧栏把「列表加载失败」说成
  「暂无已注册」是真 UI bug；其余是 A1/UI 改版后的过期断言，加上 ENOENT 的
  libuv errno 在 Linux 是 -2、Windows 是 -4058，和测试按 "/" 切 Windows 路径），
  但 Windows 那边要等下一次 GitHub CI 才是最终证据，本地 Linux 绿不算数。
  顺带修了快照守卫 CLI 的入口判断：`file://${process.argv[1]}` 在 Windows 上
  永远对不上 import.meta.url，CLI 在那边静默什么都不做还退 0。

## 4088991 的真跑结果（2026-12-20，run 50622939959）

Ubuntu 22.04 全绿：contracts 157、server 868、gateway 12、探针 20、
renderer 23 个文件，smoke 含无头浏览器也过了。Windows 红，server 868
条里挂 7 条，smoke 因此没跑到。七条的定性：

- 五条是测试把 POSIX 语义写死了。NTFS 不实现模式位，0600 在 Windows
  上 stat 恒回 0666（三处）；`chmod 600` 的权限警告同理不产生；
  Secret Service 的后端读 `process.platform` 而不是注入的平台，
  Windows 上注入 linux 也说「只有 Linux 上有」。前四条改成只在
  POSIX 上断言并写清原因，最后一条是真接线问题，平台现在真注入。
- 一条是 a4-run-chain 先 `JSON.stringify` 再正则拆报告，Windows 路径
  的反斜杠被转义两层。改成直接拿 delta 原文。
- 一条是真 bug：C7 的 Git worktree 认亲在 Windows 上把同一仓库的
  worktree 分进两个项目。同一目录在那边有 8.3 短名、长名和 git 回
  的正斜杠三种写法，路径键现在先落 `realpathSync.native`。

这七条的修复在 `stage3-a9`，还没推，所以 Windows 绿没绿没有证据。
分支保护也还没开：`main` 和 `nexuscore-real-product` 都没有保护、
没有 rulesets（2026-12-20 查 GitHub API）。顺序不能反——先推修复、
看 Windows check 真绿，再按上面的设置开保护并开一个故意红的 PR
验收。在红着的时候硬开，只会把合并堵死在一个没人验证过的 check 上。
