# C10 七家注入与原生关闭证据

2026-12-20，云端隔离环境（A2 的官方隔离安装）。三类证据别互相借光：
零成本探针证明开关拼写和默认值，模型 canary 证明原生记忆真没进上下文，
没跑成的就写没跑成。

| 文件 | 证明了什么 | 没证明什么 |
|---|---|---|
| `claude-code-model-canary.json` | 真 canary 四项全过：预植在原生落点的暗号模型答不出来（它自己查了统一记忆，两个作用域都是空的），让它记的跨会话事实只进了 NexusMemory、原生文件里没有，作用域 id 报得出来，resume 第二轮协议还在且首轮写入读回来了。Claude Code 2.1.353 + MiniMax-M3.1-Flash 实例 | compaction、原生子代理私有记忆。短回合触发不了，状态页里单独挂着 |
| `cc-haha-model-canary.json` | 同上四项全过。cc-haha v0.9.6 官方 Linux sidecar，纯黑盒（没克隆没读源码） | 原生提取子代理/AutoDream 长程触发；这家 describe 报不出版本号，升级自动失效对它不生效（已知缺口） |
| `mcode-model-canary.json` | canary 回合 404 没跑成，记录如实是 blocked。MiniMax 的 OpenAI 兼容端点形态没验通 | 双写到底多严重。原生记忆关不掉这条不依赖这次失败，旗表探针已经坐实 |
| `zero-cost-probes.json` | 六家官方二进制零成本读数（见下） | 任何模型行为 |

## 探针定性的几件事

- **Codex 0.179.0**：`memories` 默认就是 false，但
  `external_agent_memory_import` 默认 **true**——旧代码只关前者，外部
  记忆导入一直开着。`memories.use_memories/generate_memories` 是真键，
  反证是未知键 `-c` 直接报错。带全旗表后两个 feature 都是 false。
- **Claude Code 2.1.353**：`--settings` 是正式旗。开关名和 cc-haha
  同族，效果靠 canary 证明，不靠名字猜。C10 之前这家一个开关都没带。
- **DSH 三槽**（0.1.7-rc.2 / 0.2.2-rc.5 / 0.3.0-rc.4）：headless
  `--dump-config` 都没有记忆插件。这家不是关掉，是本来没有、别让
  插件带进来。
- **Hermes**：官方配置示例核过 `memory.memory_enabled` 等键名层级；
  探针环境的 venv 缺 ruamel 起不来，真回合没跑。
- **mcode 0.8.9**：exec/acp/app-server 三个入口都没有关原生记忆的旗。
  exec 有正式的 `--append-system-prompt-file`；lightweight 是砍工具的
  轻量模式，不拿它假装成功。
- **agy 1.6.1**：`--disable-slash-commands` 能堵 /learn 展开，没有
  隔离或自动回忆开关。

## 账

MiniMax 输出硬上限 8000 万 token。本次真调用：Claude canary 输出 1739、
输入 20220（两回合，账本收据 settled）；cc-haha 输出 2407、输入 54405；
mcode 404 没产生用量。逐轮明细在各证据的 `ledger_receipts`。

## 怎么复核

```bash
pnpm --filter @nexuscore/server build
node scripts/memory/c10-zero-cost-probes.mjs        # 零成本
node scripts/memory/c10-real-canary.mjs claude-code # 真花钱，约两千输出 token
```

canary 脚本走产品自己的 verify 端点，不另写测试逻辑；钥匙只在轮次
子进程环境，证据落盘前全目录扫过。cc-haha 适配器把 sidecar 名字写死了
Windows 形态，脚本用软链补 Linux 官方二进制——产品在 Linux 上找不到
cc-haha 是个真缺口，不在这包范围里，但别忘了。
