# A2 零成本探针证据（2026-12-20）

七家 harness 的真实失败形态，逐家用**当前适配器要驱动的那条命令**录的。
没有一次付费模型调用：场景只有无凭据、假凭据、本机 mock 回的 401、坏参数、
坏目录、未安装、被杀、超时和 stdout 提前关闭。真厂商端点在这台云机上多半
不可达（DNS 失败），所以假 key 的真实结果往往是网络形态；结构化的 401 形状
靠把 base URL 指到本机 mock 拿，证据的 `note` 里都标清了服务端是 mock，
不冒充厂商响应。

结论和对契约 v2 的影响写在 `docs/HARNESS_SHAPES.md` 末尾的 A2 标注一节，
逐家错误分类初稿在同目录的 `ERROR_TAXONOMY.md`。这里只放证据本身和复跑方法。

## 装了什么

全部隔离安装在仓库外的一个 probe 根目录里，每个场景再给全新 HOME、数据
目录和工作目录，env 从白名单重建（不继承宿主凭据变量）。磁盘当时可用
149G，所以 dsh 三版都装了。

| 家 | 版本与来源 | 安装备注 |
|---|---|---|
| Claude Code | `@anthropic-ai/claude-code@2.1.353`，npm | 原生二进制，310M |
| Codex | `@openai/codex@0.179.0`，npm | `codex.js` 拉 linux-x64 原生包，413M |
| dsh | `@deepseek-ai/dsh` 0.1.7-rc.2 / 0.2.2-rc.5 / 0.3.0-rc.4，npm `--ignore-scripts` | 503M / 1.2G / 831M。0.3 要 node `^24.22.3`，本机 24.22.1 报 EBADENGINE，但实测能跑 |
| mcode | `@minimax-ai/code@0.8.9`，npm 两份 | `--ignore-scripts` 那份跑不了 exec（见下），正式探针用带脚本的那份 |
| Antigravity | `agy 1.6.1`，`antigravity.google/cli/install.sh --dir` | 单二进制 353M，脚本自己验了校验和 |
| Hermes | `hermes-agent v1.0.8`，`hermes-agent.nousresearch.com/install.sh --dir --hermes-home --skip-setup --skip-browser --skip-computer-use` | 装了 25 分钟，依赖绑在安装时的 home 里（见下） |
| cc-haha | `v0.9.6` Linux x64，`NanmiCoder/cc-haha` 官方 Releases 的 `.deb` | 只黑盒调用解包后的 sidecar 二进制。没克隆、没读源码、没反编译；语义判断只来自这里的黑盒行为、官方文档站公开说明、Claude Code 官方公开文档和 S1 已写明的必须语义 |

版本命令只对这批隔离安装自己的工具跑过，用户的真实目录一次没碰。

## 快照守卫

每个场景前后都对受保护路径（真实 HOME 下 `.claude`、`.codex`、`.gemini`、
`.hermes`、`.minimax`、`.dsh`、cc-haha 目录和 NexusCore 数据目录等）拍快照
比对。122 个场景全部 `snapshot_guard.clean: true`，每份证据里都有这个字段。
这台云机上那些目录本来就不存在，所以守卫在这里主要证明探针没新建它们；
守卫本身抓新增、删除、同大小改内容和符号链接改向的能力有单测覆盖。

## 复跑

```bash
A2_PROBE_BASE=/path/to/probe-env node scripts/probes/run-a2-probes.mjs            # 全部
A2_PROBE_BASE=/path/to/probe-env node scripts/probes/run-a2-probes.mjs codex      # 一家
A2_PROBE_BASE=/path/to/probe-env node scripts/probes/run-a2-probes.mjs codex:no-credentials
node --test "scripts/probes/*.test.mjs"                                            # 录制器+守卫单测
```

安装布局的期望路径写在 `run-a2-probes.mjs` 各 suite 开头。录制器
（`recorder.mjs`）脱敏后会再扫一遍残留，抹不干净就拒绝产出，所以证据目录里
出现的每一份都过了闸：假 key、Bearer/JWT 等凭据形态、OAuth 链接里的
`code_challenge`/`state`、用户名、邮箱和真实会话 UUID 都不在里面。

## 场景简表

退出码 -2 是 Node 在 Linux 上 spawn 失败的 close 码（`spawn_error.code` 才是
`ENOENT`）。stdout/stderr 是原始字节数。

| 家 | 场景 | 退出 | stdout | stderr | 耗时 ms |
|---|---|---|---|---|---|
| antigravity | bad-cwd | -2 | 0 | 0 | 13 |
| antigravity | bad-flag | 2 | 0 | 4302 | 410 |
| antigravity | effort-bogus | —/SIGKILL 超时 | 0 | 864 | 30044 |
| antigravity | fake-key-env | —/SIGKILL 超时 | 0 | 864 | 15047 |
| antigravity | flags-after-p | —/SIGKILL 超时 | 0 | 864 | 15062 |
| antigravity | help | 0 | 0 | 4247 | 352 |
| antigravity | killed | —/SIGKILL | 0 | 864 | 1003 |
| antigravity | models-no-credentials | 1 | 0 | 122 | 443 |
| antigravity | no-credentials | 1 | 292 | 939 | 60543 |
| antigravity | not-installed | -2 | 0 | 0 | 25 |
| antigravity | output-format-bogus | —/SIGKILL 超时 | 0 | 864 | 15038 |
| antigravity | output-format-text | —/SIGKILL 超时 | 0 | 864 | 15042 |
| antigravity | version | 0 | 6 | 0 | 389 |
| cc-haha | bad-cwd | -2 | 0 | 0 | 14 |
| cc-haha | bad-flag | 1 | 0 | 48 | 1107 |
| cc-haha | cli-help | 0 | 8923 | 0 | 1000 |
| cc-haha | cli-version | 0 | 28 | 0 | 726 |
| cc-haha | effort-auto | 1 | 0 | 136 | 1001 |
| cc-haha | fake-key-mock-401 | —/SIGKILL 超时 | 5354 | 0 | 45026 |
| cc-haha | killed | —/SIGKILL | 0 | 0 | 721 |
| cc-haha | no-credentials | 1 | 4818 | 0 | 1614 |
| cc-haha | not-installed | -2 | 0 | 0 | 22 |
| cc-haha | resume-spelling | 1 | 715 | 0 | 1432 |
| cc-haha | sidecar-help | 2 | 0 | 79 | 743 |
| claude-code | at-file-missing | 1 | 6253 | 0 | 2587 |
| claude-code | at-file-present | 1 | 6253 | 0 | 2415 |
| claude-code | bad-cwd | -2 | 0 | 0 | 16 |
| claude-code | bad-flag | 1 | 0 | 48 | 937 |
| claude-code | bad-output-format | 1 | 0 | 115 | 431 |
| claude-code | bad-permission-mode | 1 | 0 | 151 | 359 |
| claude-code | effort-auto | 1 | 6237 | 130 | 2470 |
| claude-code | effort-bogus | 1 | 6241 | 137 | 1690 |
| claude-code | effort-high | 1 | 6237 | 0 | 2894 |
| claude-code | fake-key-mock-401 | —/SIGKILL 超时 | 5932 | 0 | 60173 |
| claude-code | fake-key | —/SIGKILL 超时 | 5118 | 0 | 30093 |
| claude-code | help | 0 | 22829 | 0 | 314 |
| claude-code | killed | —/SIGKILL | 0 | 0 | 806 |
| claude-code | no-credentials | 1 | 6249 | 0 | 1669 |
| claude-code | not-installed | -2 | 0 | 0 | 92 |
| claude-code | permission-mode-default | 1 | 6286 | 0 | 1503 |
| claude-code | resume-unknown | 1 | 852 | 76 | 1691 |
| claude-code | stdout-closed-early | 0 | 0 | 0 | 677 |
| claude-code | version | 0 | 22 | 0 | 173 |
| codex | app-server-help | 0 | 3637 | 0 | 706 |
| codex | bad-cwd | -2 | 0 | 0 | 23 |
| codex | bad-flag | 2 | 0 | 141 | 505 |
| codex | codex-home-missing | 1 | 0 | 350 | 600 |
| codex | exec-no-credentials | 1 | 0 | 130 | 13544 |
| codex | fake-key-mock-401 | 0 | 5671 | 393 | 25838 |
| codex | fake-key | 0 | 5572 | 393 | 21633 |
| codex | help | 0 | 5620 | 0 | 498 |
| codex | killed-idle | —/SIGKILL | 0 | 0 | 1307 |
| codex | login-status | 1 | 0 | 14 | 1557 |
| codex | no-credentials | 0 | 5638 | 393 | 26200 |
| codex | not-installed | -2 | 0 | 0 | 101 |
| codex | rpc-malformed-json | 0 | 0 | 145 | 3986 |
| codex | rpc-thread-resume-unknown | 0 | 569 | 0 | 663 |
| codex | rpc-unknown-method | 0 | 5264 | 0 | 1618 |
| codex | stdout-closed-early | —/SIGKILL 超时 | 0 | 133 | 8035 |
| codex | version | 0 | 18 | 0 | 393 |
| dsh-0.1.7-rc.2 | headless-help | 0 | 863 | 0 | 3574 |
| dsh-0.1.7-rc.2 | no-credentials | 1 | 691 | 234 | 5239 |
| dsh-0.1.7-rc.2 | permission-mode | 1 | 64 | 0 | 1368 |
| dsh-0.1.7-rc.2 | version | 0 | 11 | 0 | 494 |
| dsh-0.2.2-rc.5 | bad-cwd | -2 | 0 | 0 | 19 |
| dsh-0.2.2-rc.5 | bad-flag | 1 | 0 | 48 | 3080 |
| dsh-0.2.2-rc.5 | empty-stdin | 1 | 103 | 77 | 30681 |
| dsh-0.2.2-rc.5 | fake-key | 1 | 661 | 219 | 70171 |
| dsh-0.2.2-rc.5 | headless-help | 0 | 1541 | 0 | 13311 |
| dsh-0.2.2-rc.5 | killed | —/SIGKILL | 0 | 0 | 1597 |
| dsh-0.2.2-rc.5 | model-flag | 1 | 54 | 0 | 2622 |
| dsh-0.2.2-rc.5 | no-credentials | 1 | 1037 | 234 | 3331 |
| dsh-0.2.2-rc.5 | not-installed | -2 | 0 | 0 | 174 |
| dsh-0.2.2-rc.5 | permission-mode-bogus | 1 | 129 | 103 | 63356 |
| dsh-0.2.2-rc.5 | permission-mode | 1 | 1038 | 234 | 63178 |
| dsh-0.2.2-rc.5 | session-id-unknown | 1 | 121 | 95 | 41844 |
| dsh-0.2.2-rc.5 | version | 0 | 11 | 0 | 2000 |
| dsh-0.3.0-rc.4 | no-credentials | 1 | 1037 | 234 | 6373 |
| dsh-0.3.0-rc.4 | permission-mode-bogus | 1 | 129 | 103 | 2695 |
| dsh-0.3.0-rc.4 | version | 0 | 11 | 0 | 913 |
| hermes | bad-cwd | -2 | 0 | 0 | 19 |
| hermes | bad-flag | 1 | 0 | 1151 | 1023 |
| hermes | bad-subcommand | 1 | 0 | 1151 | 931 |
| hermes | chat-help | 1 | 0 | 623 | 199 |
| hermes | chat-oneshot-no-credentials | 1 | 0 | 1151 | 1158 |
| hermes | fake-key | 1 | 0 | 1151 | 932 |
| hermes | help | 1 | 0 | 623 | 224 |
| hermes | installed-home-bad-flag | 2 | 0 | 599 | 2307 |
| hermes | installed-home-bad-subcommand | 2 | 0 | 103 | 5803 |
| hermes | installed-home-chat-help | 0 | 7261 | 0 | 2420 |
| hermes | installed-home-chat-oneshot | 1 | 337 | 0 | 19314 |
| hermes | installed-home-chat-q | 1 | 337 | 0 | 7325 |
| hermes | installed-home-doctor | —/SIGKILL 超时 | 5031 | 0 | 90040 |
| hermes | installed-home-fake-key | 1 | 840 | 0 | 7687 |
| hermes | installed-home-help | 0 | 15037 | 0 | 4978 |
| hermes | installed-home-oneshot | 2 | 372 | 0 | 26058 |
| hermes | installed-home-query | 2 | 0 | 107 | 5174 |
| hermes | installed-home-status | 0 | 644 | 0 | 3423 |
| hermes | installed-home-stream-json-mock-401 | 1 | 733 | 164 | 4821 |
| hermes | installed-home-stream-json | 1 | 1030 | 164 | 2843 |
| hermes | killed | 1 | 0 | 1151 | 1004 |
| hermes | not-installed | -2 | 0 | 0 | 59 |
| hermes | oneshot-flag | 1 | 0 | 1151 | 861 |
| hermes | query-flag | 1 | 0 | 1151 | 1014 |
| hermes | version | 0 | 159 | 0 | 785 |
| mcode | bad-cwd | -2 | 0 | 0 | 18 |
| mcode | bad-flag | 1 | 0 | 3804 | 837 |
| mcode | bad-input-json | 2 | 0 | 94 | 5794 |
| mcode | bad-output-format | 2 | 0 | 76 | 6546 |
| mcode | effort-bogus | 3 | 0 | 92 | 16098 |
| mcode | exec-help | 0 | 3755 | 0 | 1033 |
| mcode | fake-key | 3 | 0 | 92 | 24185 |
| mcode | help | 0 | 3741 | 0 | 941 |
| mcode | ignore-scripts-install | 4 | 0 | 1891 | 10184 |
| mcode | killed | —/SIGKILL | 0 | 0 | 987 |
| mcode | model-flag | 3 | 0 | 92 | 12710 |
| mcode | no-credentials | 3 | 0 | 92 | 22608 |
| mcode | not-installed | -2 | 0 | 0 | 24 |
| mcode | permission-ask | 2 | 0 | 117 | 5262 |
| mcode | session-unknown | 3 | 0 | 92 | 15490 |
| mcode | stdout-closed-early | 0 | 0 | 0 | 1687 |
| mcode | version | 0 | 6 | 0 | 1509 |
