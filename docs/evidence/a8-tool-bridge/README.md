# A8 工具桥证据

2026-12-20。三份证据对应三句话，别互相借光：

| 文件 | 证明了什么 | 没证明什么 |
|---|---|---|
| `claude-code-mcp-init.json` / `cc-haha-mcp-init.json` | 官方二进制（Claude Code 2.1.353、cc-haha v0.9.6 sidecar 纯黑盒）拿着适配器同形的 `--mcp-config` 真连上了本轮桥，`system/init` 里 `nexuscore` 是 connected，7 个工具一个不少。API 指向本机 mock 401，零成本 | 模型会不会调、调得对不对。mock 只回认证失败，没有任何生成 |
| `claude-code-real-call.json` | 真实付费调用：MiniMax-M3.1-Flash（国内端点 `api.minimaxi.com/anthropic`（主控真验定性，文档写的 minimax.cn 不作数））经 NexusCore 运行时真会话，模型自己调了 `nexus_status_session` 和 `nexus_memory_upsert`，桥审计两行 ok，记忆库里条目真在（独立复核，不采信模型自述） | 续聊、取消、审批、cc-haha 的模型调用、其余五家。这些都没测，能力矩阵只抬了 Claude Code 的 `tool_bridge` 一项 |
| `mcp-forms.json` | 七家官方二进制的 `mcp --help` 形态：谁吃启动参数、谁吃配置文件、谁根本没有子命令 | 没接通的那几家能不能真注入。help 有 ≠ 跑得通 |

## 真链路的账

青柠给的输出硬上限 8000 万 token。证据里这次花了输出 785 token
（最小请求 15 + 真会话 770），输入 16688，缓存读 50560。逐轮明细在
`claude-code-real-call.json` 的 `usage_ledger`。（端点定性纠正前还跑过
一轮同形验证，输出 762 token，一并算进总消耗约 1547。）

顺带定性的三件事：国内端点是 minimaxi.com 不是文档写的 minimax.cn；口头名
`M3.1flash` 服务端不认（400 unknown model），官方 ID
`MiniMax-M3.1-Flash` 不带 `[1m]` 就能跑，所以适配器的模型名校验
不用为方括号开口子；Claude Code 会先用 ToolSearch 拉 MCP 工具
schema 再调用，`--allowedTools` 逐个放行之后权限层没拦。

## 怎么复核

```bash
pnpm --filter @nexuscore/server build
node scripts/tool-bridge/verify-mcp-zero-cost.mjs   # 零成本，随便跑
node scripts/tool-bridge/probe-mcp-forms.mjs        # 零成本
node scripts/tool-bridge/real-call.mjs              # 真花钱，约几百输出 token
```

真链路脚本先拿真密钥自检脱敏器，挡不住就退出；密钥只进子进程环境。
回归测试 `apps/server/test/a8-tool-bridge.test.ts` 里有一条对着
`claude-code-real-call.json` 的回放断言——它验的是「证据里的工具名、
审计形状还和当前注册表对得上」，是回放，不是又跑了一次真链路。
