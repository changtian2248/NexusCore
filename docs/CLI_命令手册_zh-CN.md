# NexusCore 命令手册

桌面 UI 只是壳。终端里敲的 `nexuscore` 和桌面调的是同一个服务端、
同一份数据，预算闸、审批和记忆强制都只有一份实现，所以两边不会各说各话。

这一份只写**在测试里真跑通过**的命令（379 条）。命令在、
证据还不在的那些在 [CLI_COVERAGE.md](CLI_COVERAGE.md) 里，并且写清了卡在哪。
手册由 `scripts/cli-docs.mjs` 从命令表生成，所以它和 `nexuscore --help`
永远是同一份说法。

## 先跑起来

```sh
nexuscore --help
nexuscore session create --harness mock --title "第一条"
nexuscore session send <会话 id> --wait 你好
```

服务端不用你先开。CLI 先看数据目录里的 `runtime/server.json`：桌面开着，
它就接上那个实例；没人开着，它自己在后台拉起一个，日志写在
`<数据目录>/runtime/cli-server.log`。不想让它自作主张就加 `--no-start`，
那它会明确失败，而不是假装连上了。

数据目录的顺序是 `--data-dir`、`NEXUSCORE_DATA_DIR`、`~/.nexuscore`，
和桌面一致。显式给了 `--server` 时 CLI 绝不会在本地另开一个冒充它，
令牌只从 `NEXUSCORE_AUTH_TOKEN` 读。

## 装完桌面，终端里就有

- **Linux .deb**：`/usr/bin/nexuscore` 是 CLI，桌面是 `nexuscore-desktop`。
  免 root 的装法跑 `/opt/nexuscore/install-cli.sh`，它把 shim 放进
  `~/.local/bin`，PATH 没配好时会告诉你该加哪一行，不偷偷改你的 shell 配置。
  AppImage 没法往 PATH 里装东西，从 `./NexusCore.AppImage cli session list` 进。
- **Windows**：安装器把 `<安装目录>\bin` 写进当前用户 PATH。进 PATH 的不是
  安装根目录，因为根目录里有 `NexusCore.exe`，PATHEXT 会让它永远盖住 CLI。
  已经开着的终端不会自动认新 PATH，关掉重开即可。卸载会把那一段摘干净。

CLI 用随包的 Node 跑，你机器上有没有 Node 都无所谓。

## 语言

顺序是 `--lang`、`NEXUSCORE_LANG`、`LC_ALL`、`LC_MESSAGES`、`LANG`、
`LANGUAGE`、系统 locale。`zh*` 用中文，其余用英文，不猜第三种。

服务端也跟这门语言走：CLI 每个请求都盖 Accept-Language，错误
`message` / `hint`、能力矩阵和诊断按它出中英。给模型看的提示词、交接包
和写进库的历史不跟界面语言走，CLI 原样透传。脚本还是请认稳定的
`error.code`，别认文案。

## 脚本里怎么用

`--json` 才是脚本契约，它原样透传服务端的 JSON。给人看的表格会遮盖
token、secret 这类字段，但形状不保证稳定，别去解析它。

| 退出码 | 意思 |
| ---: | --- |
| 0 | 成功 |
| 1 | 服务端内部错误，或者你等的那一轮失败了 |
| 2 | 用法错了：命令、选项或必填项 |
| 3 | 没授权 |
| 4 | 找不到 |
| 5 | 服务端不可达、拉不起来，或者等超时 |
| 6 | 状态冲突（比如审批已经批过了） |
| 7 | 服务端校验没过 |

结构化请求支持 `--body`、`--body-file` 和 stdin，合并顺序是命令默认值、
文件、显式选项、路径参数。必填项在合并后才检查，所以 body 文件可以满足
必填项。

密钥不收命令行明文——命令行会进 shell 历史和进程列表。用
`--secret-env NAME` 或 `--secret-stdin`；导入凭据文件时是服务端自己读文件。

破坏性操作在交互终端会先问，非交互必须带 `--yes`。

## 命令

### version

#### `nexuscore version`

CLI 版本、数据目录，以及服务端在不在。

不拉起服务端。服务端没跑时 server_version 是 null，这不是错误。

```sh
nexuscore version
```

```sh
nexuscore version
```


### doctor

#### `nexuscore doctor`

自检：Node、数据目录、服务端、执行器。

只看不动，服务端没跑也不会为了自检把它拉起来——它会直说没跑，下一条真命令会自动拉。执行器为什么没找到、槽位合不合得来，查 install diagnostics，那份是服务端实测的。

```sh
nexuscore doctor
```

```sh
nexuscore doctor
```


### commands

#### `nexuscore commands`

全部命令清单（--json 给脚本和文档对账用）。

```sh
nexuscore commands
```

```sh
nexuscore commands --json
```


### server

#### `nexuscore server status`

服务端在不在、哪个端口、谁拉起来的数据目录。

在跑退出 0，没跑退出 5，脚本可以直接拿退出码判断。

```sh
nexuscore server status
```

```sh
nexuscore server status
```

#### `nexuscore server start`

拉起服务端（已经在跑就直说，不开第二个）。

平常不用手动跑：任何一条命令发现服务端没在，都会自己拉。日志在 <数据目录>/runtime/cli-server.log。

```sh
nexuscore server start
```

```sh
nexuscore server start
```

#### `nexuscore server stop`

停掉这个数据目录的服务端。

桌面和 CLI 共用一个服务端，停它会让开着的桌面断线。先核对 pid 确实是 server.json 里那个，再发终止信号。

```sh
nexuscore server stop
```

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore server stop --yes
```


### health

#### `nexuscore health`

服务端健康与 API 版本。

```sh
nexuscore health
```

```sh
nexuscore health --json
```


### runtime

#### `nexuscore runtime`

服务端进程信息：pid、端口、启动时间、后台执行器指派。

```sh
nexuscore runtime
```

```sh
nexuscore runtime
```


### events

#### `nexuscore events`

全局事件流（支持尾页、before_seq 倒序翻页与按会话过滤）。

```sh
nexuscore events [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--after-seq <number>` |  | 只看这个序号之后的事件 |
| `--before-seq <number>` |  | 取这个序号之前的事件 |
| `--tail <boolean>` |  | 直接取最新尾页 |
| `--limit <number>` |  | 最多回几条（1..1000） |
| `--session <string>` |  | 只看这个会话 |

```sh
nexuscore events --tail true --limit 20
```


### harness

#### `nexuscore harness list`

七家执行器的诚实状态：装没装、配没配、验证到哪一步。

没真跑过的就是未验证，这里不会因为装了就说它能用。mock 是离线模拟执行器，单独标 simulated。

```sh
nexuscore harness list
```

```sh
nexuscore harness list
```

#### `nexuscore harness models`

这家现在报得出来的模型。

```sh
nexuscore harness models <harness>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <harness> | 必填 | 执行器 id（harness list 里看） |

```sh
nexuscore harness models claude-code
```

#### `nexuscore harness model-catalog`

统一模型目录，含来源和目录为什么可能不全。

```sh
nexuscore harness model-catalog <harness>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <harness> | 必填 | 执行器 id（harness list 里看） |

```sh
nexuscore harness model-catalog codex
```

#### `nexuscore harness capabilities`

这家真实探到的能力（不是宣传页上的）。

```sh
nexuscore harness capabilities <harness> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <harness> | 必填 | 执行器 id（harness list 里看） |
| `--slot <string>` |  | 看某个安装槽位 |

```sh
nexuscore harness capabilities claude-code
```

#### `nexuscore harness permission-presets`

权限预设在这家实际意味着什么，含降级说明。

```sh
nexuscore harness permission-presets <harness>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <harness> | 必填 | 执行器 id（harness list 里看） |

```sh
nexuscore harness permission-presets codex
```

#### `nexuscore harness auth-methods`

这家支持哪些登录方式。

```sh
nexuscore harness auth-methods <harness>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <harness> | 必填 | 执行器 id（harness list 里看） |

```sh
nexuscore harness auth-methods claude-code
```

#### `nexuscore harness model-support`

每家能配什么、模型目录的边界。

```sh
nexuscore harness model-support
```

```sh
nexuscore harness model-support --json
```


### breaker

#### `nexuscore breaker list`

断路器与预批准转移链。

```sh
nexuscore breaker list
```

```sh
nexuscore breaker list
```

#### `nexuscore breaker reset`

手动闭合一个断路器（登录修好了不用等冷却）。

```sh
nexuscore breaker reset <key>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <key> | 必填 | breaker list 里的 key |

```sh
nexuscore breaker reset <key>
```

#### `nexuscore breaker failover-chain`

登记这个实例出事时允许转去哪几个实例。

默认是空的：没登记就停下来等你，不会自己挑一个接着跑。给 --approved 空字符串可以清掉。

```sh
nexuscore breaker failover-chain <instance-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |
| `--approved <csv>` | 必填 | 允许转去的实例 id，逗号分隔 |

```sh
nexuscore breaker failover-chain <instance-id> --approved <other-id>
```


### session

#### `nexuscore session list`

会话列表。

```sh
nexuscore session list [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--archived <string>` |  | 1=只看归档，all=全带（缺省不带归档） |
| `--project <string>` |  | 只看这个项目 |
| `--include-mission` |  | 连使命内部会话一起列 |

```sh
nexuscore session list
```

#### `nexuscore session create`

新建会话（直接指定执行器；用实例开见 instance session）。

```sh
nexuscore session create [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--harness <string>` | 必填 | 执行器 id |
| `--title <string>` |  | 标题 |
| `--model <string>` |  | 模型 id |
| `--effort <string>` |  | 推理强度 |
| `--permission-mode <string>` |  | 权限预设（read_only/workspace/ask/full_access）或这家的原生模式 |
| `--confirm-full-access` |  | 选了完全放行时必须带上，服务端不认顺手点过去 |
| `--workspace <string>` |  | 工作区路径 |
| `--project <string>` |  | 项目 id（给了就以项目目录为准） |
| `--slot <string>` |  | 执行器安装槽位 |
| `--profile <string>` |  | 执行器配置档 |

```sh
nexuscore session create --harness mock --title hello
```

#### `nexuscore session show`

一个会话的全部设置与状态。

```sh
nexuscore session show <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session show <session-id>
```

#### `nexuscore session update`

改会话设置（换执行器、模型、权限、工作区…）。

```sh
nexuscore session update <session-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| `--harness <string>` |  | 执行器 id |
| `--title <string>` |  | 标题 |
| `--model <string>` |  | 模型 id |
| `--effort <string>` |  | 推理强度 |
| `--permission-mode <string>` |  | 权限预设（read_only/workspace/ask/full_access）或这家的原生模式 |
| `--confirm-full-access` |  | 选了完全放行时必须带上，服务端不认顺手点过去 |
| `--workspace <string>` |  | 工作区路径 |
| `--project <string>` |  | 项目 id（给了就以项目目录为准） |
| `--slot <string>` |  | 执行器安装槽位 |
| `--profile <string>` |  | 执行器配置档 |

```sh
nexuscore session update <session-id> --title 'new name'
```

#### `nexuscore session send`

发一条消息，--wait 等这一轮跑完并把回复打出来。

不带 --wait 立刻回 turn_id，轮次在服务端接着跑，关掉终端也不断。带 --wait 时这一轮失败退出码是 1，等超时是 5，轮次本身不会被取消。

```sh
nexuscore session send <session-id> <text...> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| <text> | 必填 | 要发的话；剩下的参数都会拼进来，- 表示读 stdin |
| `--wait` |  | 等这一轮结束 |
| `--wait-timeout <number>` | = 1800 | 最多等多少秒 |
| `--allow-secret <csv>` |  | 放行被秘密扫描拦下的指纹（逗号分隔；报错里会给你指纹） |
| `--file <string>` |  | 附件文件，可重复（图片或 UTF-8 文本，先上传再发） |
| `--attachment <csv>` |  | 已有附件 id，逗号分隔 |
| `--confirm` |  | 执行策略要求确认时带上（上传 --file 附件时用） |
| `--no-queue` |  | 会话忙就直接报错，别排队（缺省进队列，轮次结束按序自动发） |
| `--remember-secret` |  | 把这次放行记成误报，以后同一串不再拦 |

```sh
nexuscore session send <session-id> --wait 'explain this repo'
```

#### `nexuscore session cancel`

取消正在跑的这一轮。

```sh
nexuscore session cancel <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session cancel <session-id>
```

#### `nexuscore session events`

这个会话的事件（消息、工具调用、用量、审批）。

```sh
nexuscore session events <session-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| `--after-seq <number>` |  | 只看这个序号之后的事件 |
| `--limit <number>` |  | 最多回几条（1..1000） |

```sh
nexuscore session events <session-id> --limit 50
```

#### `nexuscore session tool-audit`

这个会话调过哪些 NexusCore 工具（参数已脱敏）。

```sh
nexuscore session tool-audit <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session tool-audit <session-id>
```

#### `nexuscore session deletion-preview`

删这个会话会连带删掉什么。

```sh
nexuscore session deletion-preview <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session deletion-preview <session-id>
```

#### `nexuscore session delete`

删会话，连带清理凭据、事件和派生关系。

```sh
nexuscore session delete <session-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| `--delete-derived-memories` |  | 连从这个会话提炼出的记忆条目一起真删（默认只摘来源） |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore session delete <session-id> --yes
```

#### `nexuscore session credential-revoke`

吊销这个会话的旧凭据和轮次工具凭据。

```sh
nexuscore session credential-revoke <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session credential-revoke <session-id>
```

#### `nexuscore session instance`

这个会话绑的执行器实例。

```sh
nexuscore session instance <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session instance <session-id>
```

#### `nexuscore session instance unbind`

解绑实例。

```sh
nexuscore session instance unbind <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session instance unbind <session-id>
```

#### `nexuscore session memory settings`

这个会话的记忆模式。

```sh
nexuscore session memory settings <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session memory settings <session-id>
```

#### `nexuscore session memory settings-set`

改记忆模式：default / no_read / read_only / disabled。

服务端强制，不是界面上藏起来：关了读取就真不注入、真查不到，关了生成就真不提取。

```sh
nexuscore session memory settings-set <session-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| `--mode <string>` | default \| no_read \| read_only \| disabled | 记忆模式 |
| `--extract-enabled <boolean>` |  | 是否自动提取记忆 |
| `--private <boolean>` |  | 私有会话（默认不进备份） |

```sh
nexuscore session memory settings-set <session-id> --mode disabled
```

#### `nexuscore session memory binding`

这个会话绑了哪些记忆作用域，以及为什么。

```sh
nexuscore session memory binding <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session memory binding <session-id>
```

#### `nexuscore session memory injection`

下一轮会注入什么记忆（关了读取时这里也会被服务端拒）。

```sh
nexuscore session memory injection <session-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| `--mode <string>` | default \| no_read \| read_only \| disabled | 按这个模式预览形状 |

```sh
nexuscore session memory injection <session-id>
```

#### `nexuscore session memory remember`

显式记住一条（你说的，不是模型猜的）。

```sh
nexuscore session memory remember <session-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| `--title <string>` | 必填 | 标题 |
| `--content <string>` | 必填 | 内容 |
| `--scope <string>` |  | 作用域 id，缺省用会话绑定的 |
| `--type <string>` | user \| feedback \| project \| reference | 条目类型 |
| `--tags <csv>` |  | 标签，逗号分隔 |

```sh
nexuscore session memory remember <session-id> --title 'build' --content 'pnpm check'
```

#### `nexuscore session memory forget`

显式忘记一条记忆。

```sh
nexuscore session memory forget <session-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| `--scope <string>` | 必填 | 作用域 id |
| `--entry <string>` | 必填 | 条目 id |
| `--reason <string>` |  | 为什么忘 |
| `--mode <string>` | archive \| delete | archive 留痕，delete 真删 |

```sh
nexuscore session memory forget <session-id> --scope <scope-id> --entry <entry-id>
```


### vault

#### `nexuscore vault status`

凭据后端是谁、锁没锁。

Windows 走 DPAPI，Linux 有 Secret Service 就用它，没有才退到口令库。后三条命令只对口令库有意义。

```sh
nexuscore vault status
```

```sh
nexuscore vault status
```

#### `nexuscore vault init`

给口令库设口令。

```sh
nexuscore vault init
```

```sh
nexuscore vault init --secret-env NXC_VAULT_PASSPHRASE
```

#### `nexuscore vault unlock`

解锁口令库。

```sh
nexuscore vault unlock
```

```sh
nexuscore vault unlock --secret-stdin
```

#### `nexuscore vault lock`

锁上口令库。

```sh
nexuscore vault lock
```

```sh
nexuscore vault lock
```


### provider

#### `nexuscore provider support`

每家能接哪种供应商、有哪些配置字段。

```sh
nexuscore provider support
```

```sh
nexuscore provider support --json
```

#### `nexuscore provider list`

供应商列表（密钥只显示设没设和末四位）。

```sh
nexuscore provider list
```

```sh
nexuscore provider list
```

#### `nexuscore provider create`

新建供应商。

密钥可以顺手带上，但只能走 --secret-env 或 --secret-stdin。命令行里写明文会进 shell 历史，CLI 不收。

```sh
nexuscore provider create [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--name <string>` | 必填 | 名字 |
| `--protocol <string>` | 必填 openai_compat \| anthropic_compat \| local | 协议 |
| `--base-url <string>` |  | Base URL |
| `--auth-type <string>` | api_key \| none | api_key 或 none |
| `--default-model <string>` |  | 默认模型 |
| `--harness-scope <csv>` |  | 只给这几家用，逗号分隔 |
| `--models <json>` |  | 手填模型目录，JSON 数组 |

```sh
nexuscore provider create --name relay --protocol openai_compat --base-url https://example.com/v1 --secret-env RELAY_KEY
```

#### `nexuscore provider show`

一个供应商的全部配置。

```sh
nexuscore provider show <provider-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <provider-id> | 必填 | 供应商 id |

```sh
nexuscore provider show <provider-id>
```

#### `nexuscore provider update`

改供应商，默认立刻重新生成引用它的实例配置。

```sh
nexuscore provider update <provider-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <provider-id> | 必填 | 供应商 id |
| `--name <string>` |  | 名字 |
| `--protocol <string>` | openai_compat \| anthropic_compat \| local | 协议 |
| `--base-url <string>` |  | Base URL |
| `--auth-type <string>` | api_key \| none | api_key 或 none |
| `--default-model <string>` |  | 默认模型 |
| `--harness-scope <csv>` |  | 只给这几家用，逗号分隔 |
| `--models <json>` |  | 模型目录，JSON 数组 |
| `--apply-managed-config <boolean>` |  | 改完要不要立刻生效到实例 |

```sh
nexuscore provider update <provider-id> --default-model gpt-x
```

#### `nexuscore provider impact`

动它会影响哪些实例和会话。

```sh
nexuscore provider impact <provider-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <provider-id> | 必填 | 供应商 id |

```sh
nexuscore provider impact <provider-id>
```

#### `nexuscore provider delete`

删供应商。

```sh
nexuscore provider delete <provider-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <provider-id> | 必填 | 供应商 id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore provider delete <provider-id> --yes
```

#### `nexuscore provider credential set`

写入或更换密钥（只进不出）。

```sh
nexuscore provider credential set <provider-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <provider-id> | 必填 | 供应商 id |

```sh
nexuscore provider credential set <provider-id> --secret-env RELAY_KEY
```

#### `nexuscore provider credential import`

从环境变量、env 文件或纯文本文件导入密钥。

服务端自己去读那个文件，密钥不经过 CLI，更不经过终端。

```sh
nexuscore provider credential import <provider-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <provider-id> | 必填 | 供应商 id |
| `--env <string>` |  | 服务端进程环境里的变量名 |
| `--env-file <string>` |  | env 文件路径（要配 --variable） |
| `--variable <string>` |  | env 文件里的变量名 |
| `--raw-file <string>` |  | 只装密钥的文件路径 |

```sh
nexuscore provider credential import <provider-id> --raw-file ~/.config/relay.key
```

#### `nexuscore provider credential clear`

清掉密钥。

```sh
nexuscore provider credential clear <provider-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <provider-id> | 必填 | 供应商 id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore provider credential clear <provider-id> --yes
```

#### `nexuscore provider proxy-credential set`

写入或更换代理认证凭据（username:password 或完整代理 URL，只进不出）。

```sh
nexuscore provider proxy-credential set <provider-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <provider-id> | 必填 | 供应商 id |

```sh
nexuscore provider proxy-credential set <provider-id> --secret-env HTTPS_PROXY
```

#### `nexuscore provider proxy-credential import`

从环境变量或文件导入代理认证凭据（完整代理 URL 会自动剥离入库）。

```sh
nexuscore provider proxy-credential import <provider-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <provider-id> | 必填 | 供应商 id |
| `--env <string>` |  | 服务端进程环境里的变量名 |
| `--env-file <string>` |  | env 文件路径（要配 --variable） |
| `--variable <string>` |  | env 文件里的变量名 |
| `--raw-file <string>` |  | 装代理凭据或代理 URL 的文件路径 |

```sh
nexuscore provider proxy-credential import <provider-id> --env HTTPS_PROXY
```

#### `nexuscore provider proxy-credential clear`

清掉供应商代理认证凭据。

```sh
nexuscore provider proxy-credential clear <provider-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <provider-id> | 必填 | 供应商 id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore provider proxy-credential clear <provider-id> --yes
```

#### `nexuscore provider models fetch`

去上游拉模型目录（你点了才发请求，手填条目不被覆盖）。

```sh
nexuscore provider models fetch <provider-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <provider-id> | 必填 | 供应商 id |

```sh
nexuscore provider models fetch <provider-id>
```

#### `nexuscore provider import cc-haha preview`

只读探测 cc-haha 已有供应商，逐项预览（Key 只报有没有）。

默认读 ~/.claude/cc-haha/providers.json。认不出的条目会明说认不出，不猜着导。

```sh
nexuscore provider import cc-haha preview [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--path <string>` |  | providers.json 路径 |

```sh
nexuscore provider import cc-haha preview
```

#### `nexuscore provider import cc-haha`

把预览里点名的 cc-haha 供应商导进来，Key 直接进凭据库。

```sh
nexuscore provider import cc-haha [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--path <string>` |  | providers.json 路径 |
| `--source-ids <csv>` |  | 预览里的 source_id，逗号分隔；不给就是全部可导入的 |
| `--include-keys <boolean>` |  | Key 一起导入（默认是） |

```sh
nexuscore provider import cc-haha --source-ids minimax,deepseek
```


### instance

#### `nexuscore instance list`

执行器实例列表。

```sh
nexuscore instance list
```

```sh
nexuscore instance list
```

#### `nexuscore instance create`

新建实例：执行器 × 供应商 × 默认值，有自己的受管目录。

```sh
nexuscore instance create [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--name <string>` | 必填 | 名字 |
| `--harness <string>` | 必填 | 执行器 id |
| `--provider <string>` | 必填 | 供应商 id |
| `--slot <string>` |  | 安装槽位 |
| `--profile <string>` |  | 配置档 |
| `--model <string>` |  | 默认模型 |
| `--effort <string>` |  | 默认推理强度 |
| `--permission-preset <string>` |  | 默认权限预设（read_only/workspace/ask/full_access） |
| `--quota-pool <string>` |  | 额度池 id |
| `--subscription-account <string>` |  | 订阅账号 id |
| `--enabled <boolean>` |  | 是否启用 |

```sh
nexuscore instance create --name cc-relay --harness claude-code --provider <provider-id>
```

#### `nexuscore instance show`

一个实例的全部配置。

```sh
nexuscore instance show <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

```sh
nexuscore instance show <instance-id>
```

#### `nexuscore instance update`

改实例（执行器本身不能换，要换就克隆）。

```sh
nexuscore instance update <instance-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |
| `--name <string>` |  | 名字 |
| `--provider <string>` |  | 供应商 id |
| `--slot <string>` |  | 安装槽位 |
| `--profile <string>` |  | 配置档 |
| `--model <string>` |  | 默认模型 |
| `--effort <string>` |  | 默认推理强度 |
| `--permission-preset <string>` |  | 默认权限预设 |
| `--quota-pool <string>` |  | 额度池 id |
| `--enabled <boolean>` |  | 是否启用 |
| `--apply-managed-config <boolean>` |  | 改完要不要立刻写受管配置 |

```sh
nexuscore instance update <instance-id> --model gpt-x
```

#### `nexuscore instance clone`

克隆实例（新 id、新受管目录，可以顺手换供应商）。

```sh
nexuscore instance clone <instance-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |
| `--name <string>` | 必填 | 新名字 |
| `--provider <string>` |  | 换成这个供应商 |

```sh
nexuscore instance clone <instance-id> --name cc-relay-2
```

#### `nexuscore instance delete`

删实例。

```sh
nexuscore instance delete <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore instance delete <instance-id> --yes
```

#### `nexuscore instance impact`

动它会影响谁。

```sh
nexuscore instance impact <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

```sh
nexuscore instance impact <instance-id>
```

#### `nexuscore instance quota-pool`

它挂在哪个额度池上、池里还剩什么。

```sh
nexuscore instance quota-pool <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

```sh
nexuscore instance quota-pool <instance-id>
```

#### `nexuscore instance capabilities`

按这个实例的真实配置探到的能力。

```sh
nexuscore instance capabilities <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

```sh
nexuscore instance capabilities <instance-id>
```

#### `nexuscore instance model-catalog`

这个实例能选的模型。

```sh
nexuscore instance model-catalog <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

```sh
nexuscore instance model-catalog <instance-id>
```

#### `nexuscore instance effective-config`

最终生效的配置，以及每一项是哪一层定的。

```sh
nexuscore instance effective-config <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

```sh
nexuscore instance effective-config <instance-id>
```

#### `nexuscore instance connection-test`

连接测试三档：local / auth / real_call。

real_call 会真花额度。没带 --confirm-real-call 时服务端只回费用说明，不跑。

```sh
nexuscore instance connection-test <instance-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |
| `--tier <string>` | 必填 local \| auth \| real_call | 测试档位 |
| `--confirm-real-call` |  | 我知道这要花钱 |
| `--model <string>` |  | 真实调用用的模型 |

```sh
nexuscore instance connection-test <instance-id> --tier local
```

#### `nexuscore instance native-assets`

这家原生目录里有什么（skills、命令、配置…）。

```sh
nexuscore instance native-assets <instance-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |
| `--workspace <string>` |  | 顺带看这个工作区的项目级资产 |

```sh
nexuscore instance native-assets <instance-id>
```

#### `nexuscore instance terminal-command`

想直接在终端里跑这家原生 CLI 时该敲什么。

```sh
nexuscore instance terminal-command <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

```sh
nexuscore instance terminal-command <instance-id>
```

#### `nexuscore instance credential set`

给实例单独的密钥（不给就用供应商那把）。

```sh
nexuscore instance credential set <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

```sh
nexuscore instance credential set <instance-id> --secret-env KEY
```

#### `nexuscore instance credential import`

从环境变量或文件导入实例密钥。

```sh
nexuscore instance credential import <instance-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |
| `--env <string>` |  | 服务端进程环境里的变量名 |
| `--env-file <string>` |  | env 文件路径（要配 --variable） |
| `--variable <string>` |  | env 文件里的变量名 |
| `--raw-file <string>` |  | 只装密钥的文件路径 |

```sh
nexuscore instance credential import <instance-id> --raw-file ~/.config/key
```

#### `nexuscore instance credential clear`

清掉实例自己的密钥，回到供应商那把。

```sh
nexuscore instance credential clear <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore instance credential clear <instance-id> --yes
```

#### `nexuscore instance proxy-credential set`

给实例设置代理认证凭据（只进不出，运行子进程时注入 env）。

```sh
nexuscore instance proxy-credential set <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

```sh
nexuscore instance proxy-credential set <instance-id> --secret-env HTTPS_PROXY
```

#### `nexuscore instance proxy-credential import`

从环境变量或文件导入实例代理认证凭据（完整 URL 自动剥离）。

```sh
nexuscore instance proxy-credential import <instance-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |
| `--env <string>` |  | 服务端进程环境里的变量名 |
| `--env-file <string>` |  | env 文件路径（要配 --variable） |
| `--variable <string>` |  | env 文件里的变量名 |
| `--raw-file <string>` |  | 装代理凭据或代理 URL 的文件路径 |

```sh
nexuscore instance proxy-credential import <instance-id> --env HTTPS_PROXY
```

#### `nexuscore instance proxy-credential clear`

清掉实例代理认证凭据。

```sh
nexuscore instance proxy-credential clear <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore instance proxy-credential clear <instance-id> --yes
```

#### `nexuscore instance managed-config`

受管配置的计划与漂移（谁在 NexusCore 外面改过）。

```sh
nexuscore instance managed-config <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

```sh
nexuscore instance managed-config <instance-id>
```

#### `nexuscore instance managed-config apply`

把受管配置真写下去。

```sh
nexuscore instance managed-config apply <instance-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |
| `--drift-resolution <string>` | accept_external \| restore_managed \| manual_merge | 撞上外部改动时怎么办 |

```sh
nexuscore instance managed-config apply <instance-id>
```

#### `nexuscore instance managed-config history`

受管配置的历史版本。

```sh
nexuscore instance managed-config history <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

```sh
nexuscore instance managed-config history <instance-id>
```

#### `nexuscore instance managed-config rollback`

回滚受管配置。

```sh
nexuscore instance managed-config rollback <instance-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |
| `--version <number>` |  | 回滚到哪一版 |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore instance managed-config rollback <instance-id> --yes
```

#### `nexuscore instance auth-probe`

探一下登录态（零成本，不发模型请求）。

```sh
nexuscore instance auth-probe <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

```sh
nexuscore instance auth-probe <instance-id>
```

#### `nexuscore instance login-attempts`

这个实例的登录尝试。

```sh
nexuscore instance login-attempts <instance-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |

```sh
nexuscore instance login-attempts <instance-id>
```


### quota-pool

#### `nexuscore quota-pool list`

额度池列表。

```sh
nexuscore quota-pool list
```

```sh
nexuscore quota-pool list
```

#### `nexuscore quota-pool create`

新建额度池。

```sh
nexuscore quota-pool create [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--name <string>` | 必填 | 名字 |
| `--note <string>` |  | 备注 |

```sh
nexuscore quota-pool create --name main
```

#### `nexuscore quota-pool show`

一个额度池。

```sh
nexuscore quota-pool show <pool-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <pool-id> | 必填 | 额度池 id |

```sh
nexuscore quota-pool show <pool-id>
```

#### `nexuscore quota-pool supply`

池子现在供得起多少（订阅窗口、API 余额各算各的）。

```sh
nexuscore quota-pool supply <pool-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <pool-id> | 必填 | 额度池 id |

```sh
nexuscore quota-pool supply <pool-id>
```

#### `nexuscore quota-pool delete`

删额度池。

```sh
nexuscore quota-pool delete <pool-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <pool-id> | 必填 | 额度池 id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore quota-pool delete <pool-id> --yes
```


### account

#### `nexuscore account list`

订阅账号列表（只有你登记的提示，没有凭据）。

```sh
nexuscore account list
```

```sh
nexuscore account list
```

#### `nexuscore account create`

登记一个订阅账号。

```sh
nexuscore account create [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--name <string>` | 必填 | 名字 |
| `--harness <string>` | 必填 | 执行器 id |
| `--account-hint <string>` |  | 账号提示（别写密码） |
| `--plan <string>` |  | 套餐 |
| `--quota-pool <string>` |  | 额度池 id |
| `--windows <json>` |  | 额度窗口，JSON 数组 |

```sh
nexuscore account create --name cc-max --harness claude-code
```

#### `nexuscore account update`

改订阅账号登记。

```sh
nexuscore account update <account-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <account-id> | 必填 | 账号 id |
| `--name <string>` |  | 名字 |
| `--account-hint <string>` |  | 账号提示 |
| `--plan <string>` |  | 套餐 |
| `--quota-pool <string>` |  | 额度池 id |
| `--windows <json>` |  | 额度窗口，JSON 数组 |

```sh
nexuscore account update <account-id> --plan max
```

#### `nexuscore account delete`

删订阅账号登记（不动官方账号本身）。

```sh
nexuscore account delete <account-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <account-id> | 必填 | 账号 id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore account delete <account-id> --yes
```


### settings

#### `nexuscore settings defaults`

全局默认。

```sh
nexuscore settings defaults
```

```sh
nexuscore settings defaults
```

#### `nexuscore settings defaults-set`

改全局默认。

```sh
nexuscore settings defaults-set [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--default-instance <string>` |  | 新建会话预选的实例 id |
| `--config-history-keep <number>` |  | 受管配置历史保留几版（1..200） |
| `--config-history-in-backup <boolean>` |  | 配置历史进不进备份 |

```sh
nexuscore settings defaults-set --config-history-keep 30
```


### approval

#### `nexuscore approval list`

统一审批收件箱：工具、预算、团队超授权、记忆规则都在这。

```sh
nexuscore approval list [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--status <string>` | pending \| approved \| denied \| expired \| cancelled | 状态 |
| `--kind <string>` |  | 种类 |
| `--session <string>` |  | 只看这个会话 |
| `--limit <number>` |  | 最多回几条（1..500） |

```sh
nexuscore approval list --status pending
```

#### `nexuscore approval show`

一条审批的细节：谁想干什么、风险在哪。

```sh
nexuscore approval show <approval-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <approval-id> | 必填 | 审批条目 id |

```sh
nexuscore approval show <approval-id>
```

#### `nexuscore approval decide`

批或拒一条（CLI 会先取 action_hash 和 version，不用你抄）。

先取再批不是偷懒：action_hash 是服务端对「你看到的那个动作」的凭据，条目在你看和你批之间变了，服务端会拒，退出码 6。智能体碰不到这条命令背后的端点，自批不了。

```sh
nexuscore approval decide <approval-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <approval-id> | 必填 | 审批条目 id |
| `--decision <string>` | 必填 allow_once \| allow_session \| allow_modified \| deny | 决定 |
| `--reason <string>` |  | 理由，会记进审计 |
| `--modified-input <json>` |  | allow_modified 时的整份新参数，JSON 对象 |

```sh
nexuscore approval decide <approval-id> --decision allow_once
```


### budget

#### `nexuscore budget ledger`

全局账本汇总。

用量来源分开算：官方报的、估算的、模拟的不会混成一个数字。

```sh
nexuscore budget ledger [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--from <string>` |  | 起始时间 ISO |
| `--to <string>` |  | 结束时间 ISO |

```sh
nexuscore budget ledger
```

#### `nexuscore budget receipts`

预算收据：每一笔预留、结算、释放。

```sh
nexuscore budget receipts [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--status <string>` |  | 状态 |
| `--entry <string>` |  | 入口（会话/团队/使命…） |
| `--mission <string>` |  | 使命 id |
| `--team <string>` |  | 团队 id |
| `--session <string>` |  | 会话 id |
| `--limit <number>` |  | 最多回几条（1..500） |

```sh
nexuscore budget receipts --limit 20
```

#### `nexuscore budget global-pool-set`

设全局预算池。

唯一预算闸在服务端，CLI 只是改它的配置。交互保留额是留给你自己对话的，后台任务吃不掉。

```sh
nexuscore budget global-pool-set [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--hard-limit-tokens <number>` |  | 硬上限 token 数 |
| `--period <string>` | none \| daily \| weekly \| monthly | 周期 |
| `--interactive-reserve-tokens <number>` |  | 给交互对话留多少 |

```sh
nexuscore budget global-pool-set --hard-limit-tokens 5000000 --period monthly
```


### team

#### `nexuscore team list`

团队列表。

```sh
nexuscore team list [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--parent-session <string>` |  | 只看这个会话开的团队 |

```sh
nexuscore team list
```

#### `nexuscore team create`

建团队：一个 lead，加上任意个成员。

成员用可重复的 --member 传 JSON，或者建完再 team member add。--body-file 也行，整份请求体从文件读。

```sh
nexuscore team create [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--name <string>` | 必填 | 团队名字 |
| `--parent-session <string>` | 必填 | 父会话 id |
| `--lead-name <string>` | 必填 | 成员名字 |
| `--lead-harness <string>` | 必填 | 执行器 id |
| `--lead-instance <string>` |  | 执行器实例 id（供应商从这里进） |
| `--lead-model <string>` |  | 模型 |
| `--lead-effort <string>` |  | 推理强度 |
| `--lead-permission-mode <string>` |  | 权限预设或原生模式 |
| `--lead-slot <string>` |  | 安装槽位 |
| `--lead-profile <string>` |  | 配置档 |
| `--lead-writable-scope <csv>` |  | 可写范围，逗号分隔的路径 |
| `--lead-workspace <string>` |  | 成员自己的项目目录，不写继承团队 |
| `--member <json>` |  | 一个成员，JSON 对象（name/harness_id/…），可重复 |
| `--max-messages <number>` |  | 消息上限 |
| `--max-members <number>` |  | 人数上限 |
| `--discussion-turn-budget <number>` |  | 一段讨论最多跑几轮 |
| `--workspace <string>` |  | 项目目录；不写继承父会话。没项目目录的团队只能纯讨论 |

```sh
nexuscore team create --name squad --parent-session <session-id> --lead-name lead --lead-harness mock
```

#### `nexuscore team show`

团队详情：成员、任务、状态。

```sh
nexuscore team show <team-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |

```sh
nexuscore team show <team-id>
```

#### `nexuscore team update`

改团队设置，或人工放行被轮次预算卡住的讨论。

```sh
nexuscore team update <team-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| `--name <string>` |  | 名字 |
| `--max-messages <number>` |  | 消息上限 |
| `--max-members <number>` |  | 人数上限 |
| `--discussion-turn-budget <number>` |  | 讨论轮次预算 |
| `--broadcast-cooldown-seconds <number>` |  | 广播冷却秒数 |
| `--release-discussion` |  | 把本段讨论计数清零，pending 投递继续 |

```sh
nexuscore team update <team-id> --release-discussion
```

#### `nexuscore team pause`

暂停团队。

```sh
nexuscore team pause <team-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |

```sh
nexuscore team pause <team-id>
```

#### `nexuscore team resume`

恢复团队。

```sh
nexuscore team resume <team-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |

```sh
nexuscore team resume <team-id>
```

#### `nexuscore team archive`

归档团队。

```sh
nexuscore team archive <team-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore team archive <team-id> --yes
```

#### `nexuscore team complete`

收尾团队。

```sh
nexuscore team complete <team-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| `--summary <string>` |  | 收尾总结 |
| `--force` |  | 还有没完的任务也强行收 |

```sh
nexuscore team complete <team-id> --summary done
```

#### `nexuscore team events`

团队事件流（支持尾页与 before_seq）。

```sh
nexuscore team events <team-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| `--after-seq <number>` |  | 只看这个序号之后的事件 |
| `--before-seq <number>` |  | 取这个序号之前的事件 |
| `--tail <boolean>` |  | 直接取最新尾页 |
| `--limit <number>` |  | 最多回几条（1..1000） |

```sh
nexuscore team events <team-id> --tail true --limit 50
```

#### `nexuscore team policy`

派单策略与隔离模式。

```sh
nexuscore team policy <team-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |

```sh
nexuscore team policy <team-id>
```

#### `nexuscore team policy-set`

改派单策略。

```sh
nexuscore team policy-set <team-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| `--strategy <string>` | balanced \| quality \| budget \| reserve_flagship | 派单策略 |
| `--weights <json>` |  | 权重，JSON 对象 |
| `--default-auto-dispatch <boolean>` |  | 新任务默认自动派 |
| `--isolation-mode <string>` | auto \| worktree \| copy \| write-lock \| shared | 隔离模式 |
| `--auto-merge <boolean>` |  | 隔离区自动合并 |
| `--no-isolation-ack` |  | 选 shared 时必填：你知道所有成员直接写主工作区 |

```sh
nexuscore team policy-set <team-id> --strategy quality
```

#### `nexuscore team budget`

团队预算状态。

```sh
nexuscore team budget <team-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |

```sh
nexuscore team budget <team-id>
```

#### `nexuscore team budget-set`

改团队预算。

```sh
nexuscore team budget-set <team-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| `--hard-cap-tokens <number>` |  | 硬上限 |
| `--soft-cap-tokens <number>` |  | 软上限 |
| `--unknown-reserve-tokens <number>` |  | 用量未知时先预留多少 |
| `--period <string>` | none \| daily \| weekly \| monthly | 周期 |
| `--member-caps <json>` |  | 每人上限，JSON 对象（成员 id → token） |

```sh
nexuscore team budget-set <team-id> --hard-cap-tokens 1000000
```

#### `nexuscore team reservations`

团队的预算预留。

```sh
nexuscore team reservations <team-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| `--status <string>` |  | reserved / settled / released |
| `--limit <number>` |  | 最多回几条（1..500） |

```sh
nexuscore team reservations <team-id>
```

#### `nexuscore team approvals`

这个团队的超授权请求。

```sh
nexuscore team approvals <team-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |

```sh
nexuscore team approvals <team-id>
```

#### `nexuscore team member add`

加一个成员。

```sh
nexuscore team member add <team-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| `--name <string>` | 必填 | 成员名字 |
| `--harness <string>` | 必填 | 执行器 id |
| `--instance <string>` |  | 执行器实例 id（供应商从这里进） |
| `--model <string>` |  | 模型 |
| `--effort <string>` |  | 推理强度 |
| `--permission-mode <string>` |  | 权限预设或原生模式 |
| `--slot <string>` |  | 安装槽位 |
| `--profile <string>` |  | 配置档 |
| `--writable-scope <csv>` |  | 可写范围，逗号分隔的路径 |
| `--workspace <string>` |  | 成员自己的项目目录，不写继承团队 |

```sh
nexuscore team member add <team-id> --name scout --harness mock
```

#### `nexuscore team member update`

改成员配置。

```sh
nexuscore team member update <team-id> <member-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <member-id> | 必填 | 成员 id |
| `--name <string>` |  | 成员名字 |
| `--harness <string>` |  | 执行器 id |
| `--model <string>` |  | 模型 |
| `--effort <string>` |  | 推理强度 |
| `--permission-mode <string>` |  | 权限预设或原生模式 |
| `--slot <string>` |  | 安装槽位 |
| `--profile <string>` |  | 配置档 |
| `--writable-scope <csv>` |  | 可写范围，逗号分隔的路径 |
| `--workspace <string>` |  | 成员自己的项目目录，不写继承团队 |

```sh
nexuscore team member update <team-id> <member-id> --model gpt-x
```

#### `nexuscore team member pause`

暂停成员。

```sh
nexuscore team member pause <team-id> <member-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <member-id> | 必填 | 成员 id |

```sh
nexuscore team member pause <team-id> <member-id>
```

#### `nexuscore team member resume`

恢复成员。

```sh
nexuscore team member resume <team-id> <member-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <member-id> | 必填 | 成员 id |

```sh
nexuscore team member resume <team-id> <member-id>
```

#### `nexuscore team member remove`

移出成员。

```sh
nexuscore team member remove <team-id> <member-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <member-id> | 必填 | 成员 id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore team member remove <team-id> <member-id> --yes
```

#### `nexuscore team member replace`

换人，任务可以一起转过去。

```sh
nexuscore team member replace <team-id> <member-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <member-id> | 必填 | 成员 id |
| `--member-name <string>` | 必填 | 成员名字 |
| `--member-harness <string>` | 必填 | 执行器 id |
| `--member-instance <string>` |  | 执行器实例 id（供应商从这里进） |
| `--member-model <string>` |  | 模型 |
| `--member-effort <string>` |  | 推理强度 |
| `--member-permission-mode <string>` |  | 权限预设或原生模式 |
| `--member-slot <string>` |  | 安装槽位 |
| `--member-profile <string>` |  | 配置档 |
| `--member-writable-scope <csv>` |  | 可写范围，逗号分隔的路径 |
| `--member-workspace <string>` |  | 成员自己的项目目录，不写继承团队 |
| `--transfer-tasks <boolean>` |  | 任务转给新人 |

```sh
nexuscore team member replace <team-id> <member-id> --member-name scout2 --member-harness mock
```

#### `nexuscore team member inbox`

成员收件箱：投递到哪一步了。

```sh
nexuscore team member inbox <team-id> <member-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <member-id> | 必填 | 成员 id |
| `--status <string>` |  | pending / claimed / delivered / quarantined / failed |

```sh
nexuscore team member inbox <team-id> <member-id>
```

#### `nexuscore team member inbox-repair`

修收件箱里卡住的投递。

```sh
nexuscore team member inbox-repair <team-id> <member-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <member-id> | 必填 | 成员 id |

```sh
nexuscore team member inbox-repair <team-id> <member-id>
```

#### `nexuscore team member instance`

成员引用的实例。

```sh
nexuscore team member instance <member-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <member-id> | 必填 | 成员 id |

```sh
nexuscore team member instance <member-id>
```

#### `nexuscore team member instance unbind`

解绑成员的实例。

```sh
nexuscore team member instance unbind <member-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <member-id> | 必填 | 成员 id |

```sh
nexuscore team member instance unbind <member-id>
```

#### `nexuscore team task create`

建任务。

```sh
nexuscore team task create <team-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| `--title <string>` | 必填 | 标题 |
| `--description <string>` | 必填 | 要干什么 |
| `--acceptance <string>` |  | 验收标准 |
| `--assignee <string>` |  | 指派给谁 |
| `--priority <number>` |  | 优先级 0..1000 |
| `--depends-on <csv>` |  | 依赖的任务 id，逗号分隔 |
| `--writable-scope <csv>` |  | 可写路径，逗号分隔 |
| `--max-attempts <number>` |  | 最多试几次 |
| `--auto-dispatch <boolean>` |  | 自动派单 |
| `--task-kind <string>` | work \| exploration | work / exploration（探索走轻门，但轻门也是门） |
| `--acceptance-checks <json>` |  | 程序验收，JSON 数组：[{kind:'command',command:'pnpm test'}] / file_exists / artifact |
| `--include-dirty-workspace` |  | 把未提交修改带进隔离区（默认不带） |

```sh
nexuscore team task create <team-id> --title fix --description 'fix the parser' --auto-dispatch false
```

#### `nexuscore team task list`

任务列表。

```sh
nexuscore team task list <team-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |

```sh
nexuscore team task list <team-id>
```

#### `nexuscore team task update`

改任务。

```sh
nexuscore team task update <team-id> <task-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <task-id> | 必填 | 任务 id |
| `--title <string>` |  | 标题 |
| `--description <string>` |  | 要干什么 |
| `--acceptance <string>` |  | 验收标准 |
| `--assignee <string>` |  | 指派给谁 |
| `--priority <number>` |  | 优先级 |
| `--depends-on <csv>` |  | 依赖，逗号分隔 |
| `--writable-scope <csv>` |  | 可写路径 |
| `--max-attempts <number>` |  | 最多试几次 |
| `--auto-dispatch <boolean>` |  | 自动派单 |
| `--task-kind <string>` | work \| exploration | work / exploration（探索走轻门，但轻门也是门） |
| `--acceptance-checks <json>` |  | 程序验收，JSON 数组：[{kind:'command',command:'pnpm test'}] / file_exists / artifact |
| `--include-dirty-workspace` |  | 把未提交修改带进隔离区（默认不带） |

```sh
nexuscore team task update <team-id> <task-id> --priority 10
```

#### `nexuscore team task cancel`

取消任务。

```sh
nexuscore team task cancel <team-id> <task-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <task-id> | 必填 | 任务 id |

```sh
nexuscore team task cancel <team-id> <task-id>
```

#### `nexuscore team task attempts`

这个任务试过几次、每次怎么收的场。

```sh
nexuscore team task attempts <team-id> <task-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <task-id> | 必填 | 任务 id |

```sh
nexuscore team task attempts <team-id> <task-id>
```

#### `nexuscore team task reassign`

重新派单，指定人或让派单器挑。

```sh
nexuscore team task reassign <team-id> <task-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <task-id> | 必填 | 任务 id |
| `--member <string>` |  | 成员 id |
| `--auto` |  | 让派单器挑 |
| `--strategy <string>` | balanced \| quality \| budget \| reserve_flagship | 策略 |

```sh
nexuscore team task reassign <team-id> <task-id> --auto
```

#### `nexuscore team task isolations`

任务的隔离区（worktree / 副本 / 写锁）。

```sh
nexuscore team task isolations <team-id> <task-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <task-id> | 必填 | 任务 id |

```sh
nexuscore team task isolations <team-id> <task-id>
```

#### `nexuscore team task diff`

成员改了什么：真 diff 和冲突双方版本。

```sh
nexuscore team task diff <team-id> <task-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <task-id> | 必填 | 任务 id |
| `--isolation <string>` |  | 隔离 id |

```sh
nexuscore team task diff <team-id> <task-id>
```

#### `nexuscore team task acceptance`

程序验收账本：每条检查的真退出码和输出。

```sh
nexuscore team task acceptance <team-id> <task-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <task-id> | 必填 | 任务 id |

```sh
nexuscore team task acceptance <team-id> <task-id>
```

#### `nexuscore team task handoffs`

这个任务的交接包。

```sh
nexuscore team task handoffs <team-id> <task-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <task-id> | 必填 | 任务 id |

```sh
nexuscore team task handoffs <team-id> <task-id>
```

#### `nexuscore team acceptance-commands`

这个项目记住的常用验收命令（你批过的才记住）。

```sh
nexuscore team acceptance-commands <team-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |

```sh
nexuscore team acceptance-commands <team-id>
```

#### `nexuscore team message`

以某个成员的身份发团队消息（私信或广播）。

这是主人面的代发。成员自己发消息走轮次里的工具桥，身份由服务端签，冒充不了。

```sh
nexuscore team message <team-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| `--from <string>` | 必填 | 发件成员 id |
| `--kind <string>` | 必填 dm \| broadcast | dm 或 broadcast |
| `--to <string>` |  | 私信收件人 |
| `--body-text <string>` | 必填 | 正文 |
| `--client-message-id <string>` |  | 幂等键 |
| `--in-reply-to <string>` |  | 回复哪条 |

```sh
nexuscore team message <team-id> --from <lead-id> --kind broadcast --body-text 'standup in five'
```

#### `nexuscore team identity`

查看团队自签发身份元数据（只显示指纹和作用域，不含明文令牌）。

```sh
nexuscore team identity <team-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |

```sh
nexuscore team identity <team-id>
```

#### `nexuscore team identity-rotate`

轮换团队 lead 或指定成员的自签发身份令牌（明文仅返回一次）。

```sh
nexuscore team identity-rotate <team-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| `--member <string>` |  | 成员 id；不写轮换 lead |

```sh
nexuscore team identity-rotate <team-id>
```

#### `nexuscore team message-verify`

核验团队消息的身份来源、凭据归属和内容摘要。

```sh
nexuscore team message-verify <team-id> <message-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <team-id> | 必填 | 团队 id |
| <message-id> | 必填 | 消息 id |

```sh
nexuscore team message-verify <team-id> <message-id>
```


### dispatch

#### `nexuscore dispatch recommend`

问派单器这个活该给谁，以及为什么。

未验证的能力默认不算满足要求。你显式放行它才会放，放行了也带警告。

```sh
nexuscore dispatch recommend [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--team <string>` | 必填 | 团队 id |
| `--task <string>` |  | 任务 id |
| `--strategy <string>` | balanced \| quality \| budget \| reserve_flagship | 策略 |
| `--task-kind <string>` |  | 任务种类 |
| `--paths <csv>` |  | 涉及文件路径，逗号分隔（匹配分工规则） |
| `--exclude <csv>` |  | 排除的成员，逗号分隔 |
| `--required-capabilities <csv>` |  | 必须具备的能力，逗号分隔 |
| `--allow-unverified-capabilities` |  | 未验证能力也算数（带警告） |

```sh
nexuscore dispatch recommend --team <team-id>
```

#### `nexuscore dispatch rules`

列出全部可编辑的模型/harness 分工规则（按优先级降序）。

```sh
nexuscore dispatch rules
```

```sh
nexuscore dispatch rules
```

#### `nexuscore dispatch rule-show`

查看单条分工规则详情。

```sh
nexuscore dispatch rule-show <rule-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <rule-id> | 必填 | 规则 id |

```sh
nexuscore dispatch rule-show <rule-id>
```

#### `nexuscore dispatch rule-create`

新增一条模型/harness 分工规则（按任务类型或文件路径）。

```sh
nexuscore dispatch rule-create [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--name <string>` | 必填 | 规则名称 |
| `--enabled <boolean>` |  | 是否启用（默认 true） |
| `--priority <number>` |  | 优先级（数值越大越先命中，默认 100） |
| `--task-kind <string>` |  | 任务类型（如 ui/backend/docs/*） |
| `--path-globs <csv>` |  | 路径 glob，逗号分隔（如 apps/desktop/renderer/**） |
| `--target-harness <string>` |  | 目标执行器 id |
| `--target-model <string>` |  | 目标模型 id |
| `--target-member <string>` |  | 目标成员名 |
| `--reason <string>` |  | 备注原因 |

```sh
nexuscore dispatch rule-create --name ui-to-codex --path-globs 'apps/desktop/renderer/**' --target-harness codex
```

#### `nexuscore dispatch rule-update`

修改一条分工规则，下次派单立即生效。

```sh
nexuscore dispatch rule-update <rule-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <rule-id> | 必填 | 规则 id |
| `--name <string>` |  | 规则名称 |
| `--enabled <boolean>` |  | 是否启用 |
| `--priority <number>` |  | 优先级 |
| `--task-kind <string>` |  | 任务类型 |
| `--path-globs <csv>` |  | 路径 glob，逗号分隔 |
| `--target-harness <string>` |  | 目标执行器 id |
| `--target-model <string>` |  | 目标模型 id |
| `--target-member <string>` |  | 目标成员名 |
| `--reason <string>` |  | 备注原因 |

```sh
nexuscore dispatch rule-update <rule-id> --enabled false
```

#### `nexuscore dispatch rule-delete`

删除一条分工规则。

```sh
nexuscore dispatch rule-delete <rule-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <rule-id> | 必填 | 规则 id |

```sh
nexuscore dispatch rule-delete <rule-id>
```

#### `nexuscore dispatch rule-match`

预览某个任务类型或文件路径会命中哪条分工规则。

```sh
nexuscore dispatch rule-match [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--task-kind <string>` |  | 任务类型 |
| `--paths <csv>` |  | 文件路径，逗号分隔 |

```sh
nexuscore dispatch rule-match --paths apps/server/src/db.ts
```


### mission

#### `nexuscore mission list`

使命列表。

```sh
nexuscore mission list [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--status <string>` |  | 状态 |
| `--limit <number>` |  | 最多回几条（1..200） |

```sh
nexuscore mission list
```

#### `nexuscore mission create`

建使命。CLI 补上契约里必填但多半不用改的项，帮助里都写了默认值。

指标、资源、唤醒策略这类结构化的东西，用 --body-file 给整份契约最省事。选项会盖掉文件里的同名字段。

```sh
nexuscore mission create [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--title <string>` | 必填 | 标题 |
| `--purpose <string>` | 必填 | 为什么做 |
| `--objective <string>` | 必填 | 做到什么算成 |
| `--deadline <string>` |  | 截止时间 ISO |
| `--review-interval <string>` |  | 复盘间隔 |
| `--scope <csv>` |  | 范围，逗号分隔 |
| `--non-goals <csv>` |  | 明确不做的，逗号分隔 |
| `--decision-authority <string>` | strict_supervision \| collaborative_delegation \| autonomous_operation \| free_evolution | 决策授权预设 |
| `--behavior-tendency <string>` | faithful_executor \| independent_partner \| critical_expert \| creative_explorer | 行为倾向 |
| `--resource-strategy <string>` | frontier \| lean | frontier 或 lean |
| `--metrics <json>` |  | 指标，JSON 数组 |
| `--wake-policy <json>` |  | 唤醒策略，JSON 对象 |
| `--completion-policy <json>` |  | 完成策略，JSON 对象 |
| `--lead <json>` |  | lead 选择，JSON：{mode:parent_session|lead_chat|derived,session_id/instance_id/harness_id,rehearsal} |
| `--budget <json>` |  | 预算，JSON：{hard_limit_tokens,period} |
| `--stop-conditions <csv>` |  | 停止条件，逗号分隔 |
| `--autonomous-decisions <csv>` |  | 能自己决定的，逗号分隔 |
| `--must-ask-user <csv>` |  | 必须问你的，逗号分隔 |
| `--max-team-members <number>` |  | 成员上限含 lead |
| `--fresh-eyes-every-cycles <number>` |  | 每几周期盲审 |

```sh
nexuscore mission create --title 'keep CI green' --purpose 'stop silent breakage' --objective 'both gates green for a month'
```

#### `nexuscore mission show`

使命详情与当前契约版本。

```sh
nexuscore mission show <mission-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |

```sh
nexuscore mission show <mission-id>
```

#### `nexuscore mission contract-set`

修订契约（带 base_version，撞了服务端会拒）。

整份契约从 --body-file 读最稳：先 mission show --json 存下来改。

```sh
nexuscore mission contract-set <mission-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| `--base-version <number>` | 必填 | 你改的是哪一版 |
| `--contract <json>` | 必填 | 整份契约，JSON 对象 |
| `--change-summary <string>` |  | 改了什么 |

```sh
nexuscore mission contract-set <mission-id> --body-file contract.json
```

#### `nexuscore mission start`

启动使命。

```sh
nexuscore mission start <mission-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| `--reason <string>` |  | 理由，会进使命事件 |

```sh
nexuscore mission start <mission-id>
```

#### `nexuscore mission pause`

暂停使命。

```sh
nexuscore mission pause <mission-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| `--reason <string>` |  | 理由，会进使命事件 |
| `--finish-current-turn <boolean>` |  | 让在跑轮次跑完这轮再停（默认立刻取消） |

```sh
nexuscore mission pause <mission-id>
```

#### `nexuscore mission resume`

恢复使命。

```sh
nexuscore mission resume <mission-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| `--reason <string>` |  | 理由，会进使命事件 |

```sh
nexuscore mission resume <mission-id>
```

#### `nexuscore mission stop`

停止使命。

```sh
nexuscore mission stop <mission-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| `--reason <string>` |  | 理由，会进使命事件 |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore mission stop <mission-id> --yes
```

#### `nexuscore mission wake`

现在就唤醒一轮（会花额度，预算闸照常拦）。

```sh
nexuscore mission wake <mission-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| `--reason <string>` |  | 为什么现在唤醒 |
| `--client-request-id <string>` |  | 幂等键 |

```sh
nexuscore mission wake <mission-id>
```

#### `nexuscore mission events`

使命事件流（支持尾页与 before_seq）。

```sh
nexuscore mission events <mission-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| `--after-seq <number>` |  | 只看这个序号之后的事件 |
| `--before-seq <number>` |  | 取这个序号之前的事件 |
| `--tail <boolean>` |  | 直接取最新尾页 |
| `--limit <number>` |  | 最多回几条（1..500） |

```sh
nexuscore mission events <mission-id> --tail true --limit 50
```

#### `nexuscore mission insights`

使命洞察：周期、任务、预算、记忆、审查、决策摘要。

```sh
nexuscore mission insights <mission-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |

```sh
nexuscore mission insights <mission-id>
```

#### `nexuscore mission budget`

使命预算。

```sh
nexuscore mission budget <mission-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |

```sh
nexuscore mission budget <mission-id>
```

#### `nexuscore mission budget-set`

改使命预算（daily/monthly 是真周期）。

```sh
nexuscore mission budget-set <mission-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| `--hard-limit-tokens <number>` |  | 硬上限；0 表示不给额度 |
| `--period <string>` | daily \| weekly \| monthly \| mission_total \| none | 周期 |

```sh
nexuscore mission budget-set <mission-id> --hard-limit-tokens 2000000 --period monthly
```

#### `nexuscore mission budget-increase`

申请增额，生成一条待你批的决策。

```sh
nexuscore mission budget-increase <mission-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| `--amount-tokens <number>` | 必填 | 要多少 |
| `--reason <string>` | 必填 | 为什么 |
| `--purpose <string>` |  | 拿去干什么 |
| `--expected-benefit <string>` |  | 预期收益 |
| `--evidence <string>` |  | 证据 |
| `--alternative-if-rejected <string>` |  | 不批的话怎么办 |

```sh
nexuscore mission budget-increase <mission-id> --amount-tokens 500000 --reason 'release week'
```

#### `nexuscore mission decisions`

决策中心里这个使命的条目。

```sh
nexuscore mission decisions <mission-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| `--status <string>` |  | 状态 |

```sh
nexuscore mission decisions <mission-id>
```

#### `nexuscore mission decision-create`

手动建一条决策。

```sh
nexuscore mission decision-create <mission-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| `--kind <string>` | 必填 approval \| budget_increase \| contract_change \| policy_change \| release \| other | 种类 |
| `--title <string>` | 必填 | 标题 |
| `--background <string>` |  | 背景 |
| `--why-now <string>` |  | 为什么现在 |
| `--options <json>` |  | 选项，JSON 数组 |
| `--risks <csv>` |  | 风险，逗号分隔 |
| `--cost-impact-tokens <number>` |  | 成本影响 |

```sh
nexuscore mission decision-create <mission-id> --kind other --title 'pick a name'
```

#### `nexuscore mission decision-respond`

回应决策（预算增额可以只批一部分）。

```sh
nexuscore mission decision-respond <mission-id> <decision-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| <decision-id> | 必填 | 决策 id |
| `--response <string>` | 必填 approve \| reject \| defer \| request_more_info \| modify | 回应 |
| `--option <string>` |  | 选哪个选项 |
| `--conditions <string>` |  | 附加条件 |
| `--approved-amount-tokens <number>` |  | 只批这么多 |

```sh
nexuscore mission decision-respond <mission-id> <decision-id> --response approve
```

#### `nexuscore mission policy-evaluate`

问策略引擎：这个动作在当前授权下能不能自己干。

```sh
nexuscore mission policy-evaluate <mission-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| `--request <json>` | 必填 | 策略请求，JSON 对象（mission_id CLI 会补） |

```sh
nexuscore mission policy-evaluate <mission-id> --body-file action.json
```

#### `nexuscore mission fresh-eyes`

零记忆审查的运行记录。

```sh
nexuscore mission fresh-eyes <mission-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |

```sh
nexuscore mission fresh-eyes <mission-id>
```

#### `nexuscore mission fresh-eyes-run`

真跑一次盲审（C11 隔离核验不过就阻止）。

```sh
nexuscore mission fresh-eyes-run <mission-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| `--harness <string>` |  | 执行器 id |
| `--instance <string>` |  | 实例 id（优先） |
| `--model <string>` |  | 模型 |
| `--effort <string>` |  | 推理强度 |
| `--focus <string>` |  | 这轮重点 |
| `--allow-downgrade <boolean>` |  | 隔离不过也看，标普通复核 |
| `--prepare-only <boolean>` |  | 只建审查会话不跑 |

```sh
nexuscore mission fresh-eyes-run <mission-id> --instance <instance-id>
```

#### `nexuscore mission fresh-eyes-findings`

一次审查的发现项。

```sh
nexuscore mission fresh-eyes-findings <mission-id> <run-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| <run-id> | 必填 | 审查运行 id |

```sh
nexuscore mission fresh-eyes-findings <mission-id> <run-id>
```

#### `nexuscore mission intake-start`

一句愿景开始对话建契约，lead 本人追问。

```sh
nexuscore mission intake-start [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--vision <string>` | 必填 | 愿景 |
| `--session <string>` |  | 在已有普通会话里谈，它就是 lead 本人 |
| `--instance <string>` |  | 实例 id |
| `--harness <string>` |  | 执行器 id |
| `--model <string>` |  | 模型 |
| `--workspace <string>` |  | 工作区 |
| `--rehearsal <boolean>` |  | mock 演练要明写 true |
| `--timezone <string>` |  | IANA 时区 |

```sh
nexuscore mission intake-start --vision 'keep CI green long term' --instance <instance-id>
```

#### `nexuscore mission intake-list`

进行中的契约讨论。

```sh
nexuscore mission intake-list
```

```sh
nexuscore mission intake-list
```

#### `nexuscore mission intake-show`

追问、草稿和还缺什么。

```sh
nexuscore mission intake-show <intake-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <intake-id> | 必填 | intake id |

```sh
nexuscore mission intake-show <intake-id>
```

#### `nexuscore mission intake-answer`

回答追问。

```sh
nexuscore mission intake-answer <intake-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <intake-id> | 必填 | intake id |
| `--text <string>` | 必填 | 回答 |

```sh
nexuscore mission intake-answer <intake-id> --text 'weekly budget five million'
```

#### `nexuscore mission intake-confirm`

确认契约建使命，默认 lead 是谈契约那个会话本人。

```sh
nexuscore mission intake-confirm <intake-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <intake-id> | 必填 | intake id |
| `--contract <json>` |  | 编辑后的契约 JSON |
| `--budget <json>` |  | 预算 JSON |
| `--lead <json>` |  | 改 lead 才给，JSON |
| `--start <boolean>` |  | 建好就启动 |

```sh
nexuscore mission intake-confirm <intake-id> --start true
```

#### `nexuscore mission intake-abandon`

放弃这次讨论。

```sh
nexuscore mission intake-abandon <intake-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <intake-id> | 必填 | intake id |

```sh
nexuscore mission intake-abandon <intake-id>
```

#### `nexuscore mission feedback`

中途说话或手动投喂，下一周期真读到。

```sh
nexuscore mission feedback <mission-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| `--content <string>` | 必填 | 内容 |
| `--source <string>` | user \| manual | user 或 manual |
| `--wake <boolean>` |  | 顺手唤醒一轮 |

```sh
nexuscore mission feedback <mission-id> --content 'prioritize the redstone note' --wake true
```

#### `nexuscore mission feedback-list`

反馈队列和消费记录。

```sh
nexuscore mission feedback-list <mission-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |

```sh
nexuscore mission feedback-list <mission-id>
```


### memory

#### `nexuscore memory scope list`

记忆作用域。

```sh
nexuscore memory scope list
```

```sh
nexuscore memory scope list
```

#### `nexuscore memory scope create`

建作用域。

```sh
nexuscore memory scope create [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--kind <string>` | 必填 user \| project \| team \| agent \| mission | 种类 |
| `--owner <string>` | 必填 | 归属标识 |
| `--name <string>` | 必填 | 名字 |
| `--access-policy <string>` | owner_only \| granted | owner_only 或 granted |

```sh
nexuscore memory scope create --kind project --owner my-repo --name 'my repo'
```

#### `nexuscore memory scope index`

作用域索引，就是会注入给模型的那份。

```sh
nexuscore memory scope index <scope-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |
| `--max-tokens <number>` |  | 索引预算 100..8000 |

```sh
nexuscore memory scope index <scope-id>
```

#### `nexuscore memory scope export`

导出作用域（配 --json 存文件，memory import 能吃回去）。

```sh
nexuscore memory scope export <scope-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |

```sh
nexuscore memory scope export <scope-id> --json > scope.json
```

#### `nexuscore memory scope grants`

谁能读、能写、能忘。

```sh
nexuscore memory scope grants <scope-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |

```sh
nexuscore memory scope grants <scope-id>
```

#### `nexuscore memory scope grant`

显式授权。

```sh
nexuscore memory scope grant <scope-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |
| `--principal-kind <string>` | 必填 owner \| session \| agent \| team \| mission | 主体种类 |
| `--principal <string>` | 必填 | 主体 id |
| `--can-read <boolean>` |  | 能读 |
| `--can-write <boolean>` |  | 能写 |
| `--can-forget <boolean>` |  | 能忘 |

```sh
nexuscore memory scope grant <scope-id> --principal-kind session --principal <session-id> --can-read true
```

#### `nexuscore memory scope revoke`

撤销显式共享（自动授权归绑定器，从这里删会明确报错）。

```sh
nexuscore memory scope revoke <scope-id> <principal-kind> <principal-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |
| <principal-kind> | 必填 | 主体种类 |
| <principal-id> | 必填 | 主体 id |

```sh
nexuscore memory scope revoke <scope-id> session <session-id>
```

#### `nexuscore memory project-link`

把工作区显式关联到已有项目（认不出来的 worktree 走这里）。

```sh
nexuscore memory project-link [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--workspace <string>` | 必填 | 工作区路径 |
| `--project <string>` |  | 项目 id |
| `--scope <string>` |  | 或直接给作用域 id |

```sh
nexuscore memory project-link --workspace . --scope <scope-id>
```

#### `nexuscore memory search`

搜记忆（和模型用的是同一个检索）。

```sh
nexuscore memory search [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--scope <string>` | 必填 | 作用域 id |
| `--query <string>` | 必填 | 搜什么 |
| `--limit <number>` |  | 最多几条 |
| `--type <string>` | user \| feedback \| project \| reference | 条目类型 |
| `--tag <string>` |  | 标签 |

```sh
nexuscore memory search --scope <scope-id> --query build
```

#### `nexuscore memory entry add`

写一条记忆。

```sh
nexuscore memory entry add <scope-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |
| `--type <string>` | 必填 user \| feedback \| project \| reference | 类型 |
| `--title <string>` | 必填 | 标题 |
| `--body-md <string>` | 必填 | 正文（Markdown） |
| `--summary <string>` |  | 一句话摘要，进索引的就是它 |
| `--tags <csv>` |  | 标签，逗号分隔 |
| `--source-refs <csv>` |  | 来源引用，逗号分隔 |
| `--confidence <number>` |  | 置信度 0..1 |
| `--expires-at <string>` |  | 过期时间 ISO |
| `--change-reason <string>` |  | 为什么写 |
| `--confirm-previously-forgotten <boolean>` |  | 这条之前真删过，你本人确认要重新记住才给 true |

```sh
nexuscore memory entry add <scope-id> --type project --title build --body-md 'pnpm check runs everything'
```

#### `nexuscore memory entry show`

读一条记忆全文。

```sh
nexuscore memory entry show <scope-id> <entry-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |
| <entry-id> | 必填 | 条目 id |

```sh
nexuscore memory entry show <scope-id> <entry-id>
```

#### `nexuscore memory entry update`

改一条（带 expected_revision，别人先改了会冲突）。

```sh
nexuscore memory entry update <scope-id> <entry-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |
| <entry-id> | 必填 | 条目 id |
| `--expected-revision <number>` | 必填 | 你读到的修订号 |
| `--title <string>` |  | 标题 |
| `--summary <string>` |  | 摘要 |
| `--body-md <string>` |  | 正文 |
| `--type <string>` | user \| feedback \| project \| reference | 类型 |
| `--tags <csv>` |  | 标签 |
| `--confidence <number>` |  | 置信度 |
| `--status <string>` | active \| archived \| superseded | active / archived / superseded |
| `--change-reason <string>` |  | 为什么改 |

```sh
nexuscore memory entry update <scope-id> <entry-id> --expected-revision 1 --summary 'better'
```

#### `nexuscore memory entry forget`

忘记一条。

```sh
nexuscore memory entry forget <scope-id> <entry-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |
| <entry-id> | 必填 | 条目 id |
| `--reason <string>` | 必填 | 为什么忘 |
| `--mode <string>` | archive \| delete | archive 留痕，delete 真删 |

```sh
nexuscore memory entry forget <scope-id> <entry-id> --reason stale
```

#### `nexuscore memory entry rollback`

把一条记忆回滚到旧修订（写成新修订，历史不抹）。

```sh
nexuscore memory entry rollback <scope-id> <entry-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |
| <entry-id> | 必填 | 条目 id |
| `--revision <number>` | 必填 | 要回到的修订号 |
| `--expected-revision <number>` | 必填 | 你读到的当前修订号 |

```sh
nexuscore memory entry rollback <scope-id> <entry-id> --revision 1 --expected-revision 2
```

#### `nexuscore memory entry archive-batch`

批量归档你点名的条目（可恢复，不是真删）。

经济账只列从没被读过的候选，归档哪些由你这条命令说了算，跳过的逐条给理由。

```sh
nexuscore memory entry archive-batch [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--scope <string>` | 必填 | 作用域 id |
| `--entries <csv>` | 必填 | 条目 id，逗号分隔 |
| `--reason <string>` |  | 为什么归档 |

```sh
nexuscore memory entry archive-batch --scope <scope-id> --entries <id>,<id> --reason unused
```

#### `nexuscore memory view-edits`

你手改过的 Markdown 视图（同步不会覆盖它们）。

```sh
nexuscore memory view-edits <scope-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |

```sh
nexuscore memory view-edits <scope-id>
```

#### `nexuscore memory view-edit-resolve`

处置手改：import 写回库，discard 用库里版本覆盖文件。

```sh
nexuscore memory view-edit-resolve <scope-id> <entry-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |
| <entry-id> | 必填 | 条目 id |
| `--action <string>` | 必填 import \| discard | import 或 discard |
| `--expected-revision <number>` |  | import 时你看 diff 时库里的修订号 |

```sh
nexuscore memory view-edit-resolve <scope-id> <entry-id> --action import --expected-revision 3
```

#### `nexuscore memory economy`

记忆经济账：逐家注入、缓存、检索延迟、后台成本、从没被读过的条目。

注入 Token 是按家校准的估计，字段和说明都标着；后台成本与缓存来自预算账本收据，是真数。

```sh
nexuscore memory economy [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--since <string>` |  | 只算这个 ISO 时刻之后 |
| `--scope <string>` |  | 只看这个作用域的条目 |

```sh
nexuscore memory economy --json
```

#### `nexuscore memory import`

把导出的条目导入作用域。

条目是数组，--body-file 最省事。

```sh
nexuscore memory import [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--target-scope <string>` | 必填 | 目标作用域 |
| `--entries <json>` | 必填 | 条目，JSON 数组 |

```sh
nexuscore memory import --body-file scope.json
```

#### `nexuscore memory legacy-scan`

只读扫描旧记忆文件（不改源文件、不写库）。

```sh
nexuscore memory legacy-scan [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--paths <csv>` | 必填 | 路径，逗号分隔 |

```sh
nexuscore memory legacy-scan --paths ~/.claude/projects
```

#### `nexuscore memory legacy-import`

逐项确认后导入旧记忆。

每项的 kind 决定去向：rule 进规则审批，memory 进记忆库。扫描标 unsure 的块要你自己定，别默默当记忆。

```sh
nexuscore memory legacy-import [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--scope <string>` | 必填 | 作用域 id |
| `--items <json>` | 必填 | 条目，JSON 数组 |

```sh
nexuscore memory legacy-import --body-file legacy.json
```

#### `nexuscore memory rule-proposals`

模型提议的规则，等你批。

```sh
nexuscore memory rule-proposals <scope-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |

```sh
nexuscore memory rule-proposals <scope-id>
```

#### `nexuscore memory automation settings`

自动提取与 AutoDream 的设置。

```sh
nexuscore memory automation settings
```

```sh
nexuscore memory automation settings
```

#### `nexuscore memory automation settings-set`

改自动化设置。

```sh
nexuscore memory automation settings-set [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--extract-enabled <boolean>` |  | 自动提取 |
| `--dream-enabled <boolean>` |  | AutoDream |
| `--dream-min-interval-hours <number>` |  | 两次梦最少隔几小时 |
| `--dream-min-sessions <number>` |  | 攒够几个会话才梦 |
| `--extract-harness <string>` |  | 提取用的执行器 |
| `--extract-model <string>` |  | 提取用的模型 |
| `--dream-harness <string>` |  | 做梦用的执行器 |
| `--dream-model <string>` |  | 做梦用的模型 |
| `--extract-reserve-tokens <number>` |  | 提取的预算预留 |
| `--dream-reserve-tokens <number>` |  | 做梦的预算预留 |
| `--extract-min-chars <number>` |  | 没关键词的回合攒够多少字才提取 |
| `--extract-raw-retention-hours <number>` |  | 提取原文保留几小时，0 是完成即清 |

```sh
nexuscore memory automation settings-set --dream-enabled false
```

#### `nexuscore memory automation jobs`

自动化任务记录。

```sh
nexuscore memory automation jobs [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--kind <string>` |  | extract 或 dream |
| `--status <string>` |  | 状态 |
| `--scope <string>` |  | 作用域 |
| `--limit <number>` |  | 最多回几条（1..200） |

```sh
nexuscore memory automation jobs
```

#### `nexuscore memory dream request`

手跑一次 AutoDream（花额度，过预算闸）。

```sh
nexuscore memory dream request <scope-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |
| `--reason <string>` |  | 为什么现在跑 |

```sh
nexuscore memory dream request <scope-id>
```

#### `nexuscore memory dream list`

这个作用域做过的梦。

```sh
nexuscore memory dream list <scope-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <scope-id> | 必填 | 记忆作用域 id |
| `--limit <number>` |  | 最多回几条（1..100） |

```sh
nexuscore memory dream list <scope-id>
```

#### `nexuscore memory dream show`

一次梦的细节。

```sh
nexuscore memory dream show <dream-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <dream-id> | 必填 | 梦 id |

```sh
nexuscore memory dream show <dream-id>
```

#### `nexuscore memory dream cancel`

取消一次梦。

```sh
nexuscore memory dream cancel <dream-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <dream-id> | 必填 | 梦 id |

```sh
nexuscore memory dream cancel <dream-id>
```

#### `nexuscore memory takeover`

七家记忆接管状态（现推导，没有静态表可过期）。

```sh
nexuscore memory takeover
```

```sh
nexuscore memory takeover
```

#### `nexuscore memory takeover-set`

改接管模式：strict 或 compat。

strict 下没证明记忆真被接管的执行器不启动。放宽是你逐家做的决定，CLI 不替你放。

```sh
nexuscore memory takeover-set [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--default-mode <string>` | strict \| compat | 默认模式 |
| `--per-harness <json>` |  | 逐家设置，JSON 对象（值 null 表示回默认） |
| `--outage-policy <string>` | block \| degrade | 记忆不可用时 block 还是 degrade |

```sh
nexuscore memory takeover-set --default-mode strict
```

#### `nexuscore memory takeover-verify`

核验接管：zero_cost 不花钱，model_canary 真跑一轮。

```sh
nexuscore memory takeover-verify <harness> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <harness> | 必填 | 执行器 id |
| `--kind <string>` | 必填 zero_cost \| model_canary | zero_cost 或 model_canary |
| `--instance <string>` |  | 绑哪个实例跑 |
| `--slot <string>` |  | 安装槽位 |
| `--model <string>` |  | 模型 |

```sh
nexuscore memory takeover-verify claude-code --kind zero_cost
```

#### `nexuscore memory takeover-rules`

这家的原生规则文件现在长什么样。

```sh
nexuscore memory takeover-rules <harness> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <harness> | 必填 | 执行器 id |
| `--workspace <string>` |  | 工作区 |
| `--slot <string>` |  | 槽位 |

```sh
nexuscore memory takeover-rules claude-code
```

#### `nexuscore memory injection-manifest`

注入改过哪些真文件（回滚靠它）。

```sh
nexuscore memory injection-manifest
```

```sh
nexuscore memory injection-manifest
```


### backup

#### `nexuscore backup list`

备份列表。

```sh
nexuscore backup list
```

```sh
nexuscore backup list
```

#### `nexuscore backup create`

建备份，--wait 等它做完。

私有和关了记忆的会话默认不进备份，要进得显式 --include-private-sessions。密码只能走 --secret-env / --secret-stdin。

```sh
nexuscore backup create [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--preset <string>` | 必填 settings \| standard \| full \| custom | settings / standard / full / custom |
| `--harnesses <csv>` |  | 只备这几家，逗号分隔；不给就是全部 |
| `--custom-categories <csv>` |  | custom 时的类别：settings/prompts/skills/memory/plugins/secrets/app_settings/sessions/database |
| `--user-preset <string>` |  | 我的预设 id |
| `--include-sessions <boolean>` |  | 含会话 |
| `--include-private-sessions` |  | 连私有会话一起 |
| `--wait` |  | 等任务结束 |

```sh
nexuscore backup create --preset standard --wait
```

#### `nexuscore backup show`

一个备份的清单。

```sh
nexuscore backup show <backup-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <backup-id> | 必填 | 备份 id |

```sh
nexuscore backup show <backup-id>
```

#### `nexuscore backup export`

把备份文件写到本地。

```sh
nexuscore backup export <backup-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <backup-id> | 必填 | 备份 id |
| `--out <string>` |  | 写到哪（缺省用服务端给的文件名，当前目录） |

```sh
nexuscore backup export <backup-id> --out backup.zip
```

#### `nexuscore backup import`

从本地路径导入备份（服务端自己读那个文件）。

```sh
nexuscore backup import [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--path <string>` | 必填 | 备份文件路径 |

```sh
nexuscore backup import --path ./backup.zip
```

#### `nexuscore backup restore-preview`

恢复会覆盖什么，先看再说。

签名验不过的包只能隔离预览，应用不了；陌生签名者先核对源机器指纹再 --trust-signer-fingerprint。

```sh
nexuscore backup restore-preview <backup-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <backup-id> | 必填 | 备份 id |
| `--trust-signer-fingerprint <string>` |  | 你核对过的签名者指纹（换机恢复） |
| `--acknowledge-unverified` |  | 我知道风险：未验签包只看结构 |

```sh
nexuscore backup restore-preview <backup-id>
```

#### `nexuscore backup restore`

恢复备份。

```sh
nexuscore backup restore <backup-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <backup-id> | 必填 | 备份 id |
| `--wait` |  | 等任务结束 |
| `--strategy <string>` | replace \| merge | 数据库策略：replace / merge（不给按包定） |
| `--trust-signer-fingerprint <string>` |  | 你核对过的签名者指纹（换机恢复） |
| `--acknowledge-unverified` |  | 我知道风险（只有旧 .nxcbackup 用得上，可执行指向会全剥掉） |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore backup restore <backup-id> --yes --wait
```

#### `nexuscore backup delete`

删备份。

```sh
nexuscore backup delete <backup-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <backup-id> | 必填 | 备份 id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore backup delete <backup-id> --yes
```

#### `nexuscore backup presets`

内置预设和我的预设。

```sh
nexuscore backup presets
```

```sh
nexuscore backup presets
```

#### `nexuscore backup preset-save`

存一个我的预设。

```sh
nexuscore backup preset-save [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--name <string>` | 必填 | 名字 |
| `--categories <csv>` | 必填 | 类别，逗号分隔：settings/prompts/skills/memory/plugins/secrets/app_settings/sessions/database |
| `--id <string>` |  | 改已有预设时给它的 id |

```sh
nexuscore backup preset-save --name light --categories settings,memory
```

#### `nexuscore backup preset-delete`

删我的预设（内置的删不了）。

```sh
nexuscore backup preset-delete <preset-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <preset-id> | 必填 | 预设 id |

```sh
nexuscore backup preset-delete <preset-id>
```

#### `nexuscore backup jobs`

备份与恢复任务。

```sh
nexuscore backup jobs
```

```sh
nexuscore backup jobs
```

#### `nexuscore backup job`

一个任务到哪一步了。

```sh
nexuscore backup job <job-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <job-id> | 必填 | 任务 id |

```sh
nexuscore backup job <job-id>
```


### install

#### `nexuscore install overview`

每家装没装、能不能一键装、不能的话手动怎么办。

```sh
nexuscore install overview
```

```sh
nexuscore install overview
```

#### `nexuscore install jobs`

安装任务。

```sh
nexuscore install jobs
```

```sh
nexuscore install jobs
```

#### `nexuscore install slots`

这家装了哪些槽位。

```sh
nexuscore install slots [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--harness <string>` | 必填 | 执行器 id |

```sh
nexuscore install slots --harness claude-code
```

#### `nexuscore install diagnostics`

环境诊断：随包 Node、每个槽位合不合得来、执行器怎么找到的。

```sh
nexuscore install diagnostics
```

```sh
nexuscore install diagnostics
```

#### `nexuscore install rescan`

重新探测一遍执行器（装完官方版点它）。

```sh
nexuscore install rescan
```

```sh
nexuscore install rescan
```

#### `nexuscore install manual-path`

手选执行器路径，不用手写 JSON。

```sh
nexuscore install manual-path [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--harness <string>` | 必填 | 执行器 id |
| `--path <string>` | 必填 | 可执行文件或安装目录（按这家的规矩） |
| `--allow-external-home` |  | 明确同意数据目录指回真实用户目录（默认拒绝） |

```sh
nexuscore install manual-path --harness hermes --path ~/.local/bin/hermes
```


### preference

#### `nexuscore preference list`

界面偏好（主题、外观、置顶；服务端为准，所以进备份）。

```sh
nexuscore preference list
```

```sh
nexuscore preference list
```

#### `nexuscore preference set`

写一条界面偏好，值是 JSON。

```sh
nexuscore preference set <name> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <name> | 必填 | 偏好名（theme / appearance / pinned_sessions） |
| `--value <json>` | 必填 | JSON 值 |

```sh
nexuscore preference set theme --value '"dark"'
```


### onboarding

#### `nexuscore onboarding`

首次上手还差哪几步。

```sh
nexuscore onboarding
```

```sh
nexuscore onboarding
```

#### `nexuscore onboarding dismiss`

关掉上手向导。

```sh
nexuscore onboarding dismiss
```

```sh
nexuscore onboarding dismiss
```


### profile

#### `nexuscore profile list`

能力画像：你打的分和实测到的，分开摆。

```sh
nexuscore profile list [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--harness <string>` |  | 只看这家 |
| `--include-observed <boolean>` |  | 带实测数据 |

```sh
nexuscore profile list
```

#### `nexuscore profile create`

建能力画像。

```sh
nexuscore profile create [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--harness <string>` | 必填 | 执行器 id |
| `--label <string>` | 必填 | 名字 |
| `--model <string>` |  | 模型 |
| `--provider <string>` |  | 供应商 |
| `--effort <string>` |  | 推理强度 |
| `--subjective <json>` | 必填 | 主观评分，JSON 对象（ratings/strengths/weaknesses/best_for/notes/flagship） |

```sh
nexuscore profile create --body-file profile.json
```

#### `nexuscore profile update`

改画像。

```sh
nexuscore profile update <profile-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <profile-id> | 必填 | 画像 id |
| `--label <string>` |  | 名字 |
| `--ratings <json>` |  | 评分，JSON 对象 |
| `--strengths <csv>` |  | 长处，逗号分隔 |
| `--weaknesses <csv>` |  | 短板，逗号分隔 |
| `--best-for <csv>` |  | 最适合干什么，逗号分隔 |
| `--notes <string>` |  | 备注 |
| `--flagship <boolean>` |  | 当旗舰留着 |

```sh
nexuscore profile update <profile-id> --notes 'fast'
```

#### `nexuscore profile reset`

清掉实测数据，留你的评分。

```sh
nexuscore profile reset <profile-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <profile-id> | 必填 | 画像 id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore profile reset <profile-id> --yes
```


### notification

#### `nexuscore notification list`

通知。

```sh
nexuscore notification list [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--unread <boolean>` |  | 只看未读 |
| `--mission <string>` |  | 使命 id |
| `--kind <string>` |  | 按通知类型精确或前缀过滤（如 team. / quota.） |
| `--limit <number>` |  | 最多回几条（1..200） |

```sh
nexuscore notification list --unread true
```

#### `nexuscore notification read`

标一条已读。

```sh
nexuscore notification read <notification-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <notification-id> | 必填 | 通知 id |

```sh
nexuscore notification read <notification-id>
```

#### `nexuscore notification read-all`

全部已读。

```sh
nexuscore notification read-all
```

```sh
nexuscore notification read-all
```


### proposal

#### `nexuscore proposal list`

自我改进提案（只提案，批了也不会自动应用）。

```sh
nexuscore proposal list [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--status <string>` |  | 状态 |
| `--layer <string>` |  | skill / workflow / plugin / system |
| `--mission <string>` |  | 使命 id |
| `--limit <number>` |  | 最多回几条（1..200） |

```sh
nexuscore proposal list
```

#### `nexuscore proposal create`

建一条改进提案。

```sh
nexuscore proposal create [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--layer <string>` | 必填 skill \| workflow \| plugin \| system | 层级 |
| `--title <string>` | 必填 | 标题 |
| `--rationale <string>` | 必填 | 为什么 |
| `--proposal <json>` | 必填 | 提案内容，JSON 对象 |
| `--mission <string>` |  | 使命 id |
| `--agent <string>` |  | Agent id |

```sh
nexuscore proposal create --layer workflow --title t --rationale r --proposal '{}'
```

#### `nexuscore proposal respond`

批或拒提案。

```sh
nexuscore proposal respond <proposal-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <proposal-id> | 必填 | 提案 id |
| `--decision <string>` | 必填 approve \| reject | approve 或 reject |
| `--note <string>` |  | 备注 |

```sh
nexuscore proposal respond <proposal-id> --decision reject
```


### agent

#### `nexuscore agent show`

使命 Agent 的身份与绑定。

```sh
nexuscore agent show <agent-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <agent-id> | 必填 | Agent id |

```sh
nexuscore agent show <agent-id>
```

#### `nexuscore agent binding-set`

给 Agent 换执行器或模型。

```sh
nexuscore agent binding-set <agent-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <agent-id> | 必填 | Agent id |
| `--harness <string>` | 必填 | 执行器 id |
| `--model <string>` |  | 模型 |
| `--effort <string>` |  | 推理强度 |
| `--permission-mode <string>` |  | 权限 |
| `--workspace <string>` |  | 工作区 |
| `--reason <string>` |  | 为什么换 |

```sh
nexuscore agent binding-set <agent-id> --harness mock
```

#### `nexuscore agent derive`

派生 Agent（不复制权限、不自动启用）。

```sh
nexuscore agent derive <agent-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <agent-id> | 必填 | Agent id |
| `--mission <string>` | 必填 | 使命 id |
| `--name <string>` | 必填 | 名字 |
| `--behavior-tendency <string>` | faithful_executor \| independent_partner \| critical_expert \| creative_explorer | 行为倾向 |
| `--memory-scope <string>` | mission \| agent \| none | mission / agent / none |
| `--inherit-entry-ids <csv>` |  | 显式继承的记忆条目，逗号分隔 |
| `--note <string>` |  | 备注 |
| `--instance <string>` |  | 激活时用的实例 id（不给就继承 lead） |
| `--harness <string>` |  | 激活时用的执行器 id |
| `--model <string>` |  | 模型 |
| `--effort <string>` |  | 推理强度 |
| `--permission-mode <string>` |  | 权限 |

```sh
nexuscore agent derive <agent-id> --mission <mission-id> --name scout
```

#### `nexuscore agent activate`

启用派生 Agent 并真入队（可补绑定，不给就继承 lead）。

```sh
nexuscore agent activate <agent-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <agent-id> | 必填 | Agent id |
| `--instance <string>` |  | 实例 id |
| `--harness <string>` |  | 执行器 id |
| `--model <string>` |  | 模型 |
| `--effort <string>` |  | 推理强度 |
| `--permission-mode <string>` |  | 权限 |

```sh
nexuscore agent activate <agent-id> --instance <instance-id>
```


### theme

#### `nexuscore theme list`

列出内置主题和当前选择。

```sh
nexuscore theme list
```

```sh
nexuscore theme list
```

#### `nexuscore theme current`

查看当前主题或正在使用的其他界面包。

```sh
nexuscore theme current
```

```sh
nexuscore theme current
```

#### `nexuscore theme set`

立即切换并记住内置主题。

```sh
nexuscore theme set <theme>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <theme> | 必填 | 主题名，选 ember、plain 或 abyss |

```sh
nexuscore theme set plain
```


### ui-pack

#### `nexuscore ui-pack list`

装了的 UI 包。

```sh
nexuscore ui-pack list
```

```sh
nexuscore ui-pack list
```

#### `nexuscore ui-pack active`

现在桌面在用哪个 UI 包。

```sh
nexuscore ui-pack active
```

```sh
nexuscore ui-pack active
```

#### `nexuscore ui-pack import`

导入 UI 包：ZIP 文件或本地目录。

```sh
nexuscore ui-pack import [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--zip <string>` |  | ZIP 文件路径（CLI 上传字节） |
| `--directory <string>` |  | 目录路径（服务端自己读） |

```sh
nexuscore ui-pack import --zip ./pack.zip
```

#### `nexuscore ui-pack activate`

切到这个 UI 包。

```sh
nexuscore ui-pack activate <pack-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <pack-id> | 必填 | UI 包 id |

```sh
nexuscore ui-pack activate <pack-id>
```

#### `nexuscore ui-pack reload`

重新加载 UI 包。

```sh
nexuscore ui-pack reload <pack-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <pack-id> | 必填 | UI 包 id |

```sh
nexuscore ui-pack reload <pack-id>
```

#### `nexuscore ui-pack delete`

删 UI 包。

```sh
nexuscore ui-pack delete <pack-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <pack-id> | 必填 | UI 包 id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore ui-pack delete <pack-id> --yes
```

#### `nexuscore ui-pack capabilities`

UI 包能申请的全部能力（逐项含义和风险），和任何能力都给不了的事。

```sh
nexuscore ui-pack capabilities
```

```sh
nexuscore ui-pack capabilities
```

#### `nexuscore ui-pack confirm-capabilities`

确认这个包声明的能力（必须原样提交你看到的完整清单；没确认激活不了）。

```sh
nexuscore ui-pack confirm-capabilities <pack-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <pack-id> | 必填 | UI 包 id |
| `--capabilities <csv>` | 必填 | 能力，逗号分隔 |

```sh
nexuscore ui-pack confirm-capabilities <pack-id> --capabilities read-sessions,storage
```


### security

#### `nexuscore security stop status`

紧急停止闸现在开没开，加上此刻在跑什么。

```sh
nexuscore security stop status
```

```sh
nexuscore security stop status
```

#### `nexuscore security stop engage`

按下紧急停止：取消全部在跑轮次，停派单停唤醒，重启后闸还在。

```sh
nexuscore security stop engage [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--reason <string>` |  | 为什么停（进审计） |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore security stop engage --reason 'something looks wrong' --yes
```

#### `nexuscore security stop release`

解除紧急停止，派单和唤醒恢复。

```sh
nexuscore security stop release
```

```sh
nexuscore security stop release
```

#### `nexuscore security running`

此刻在跑的轮次、任务、周期和后台活。

```sh
nexuscore security running
```

```sh
nexuscore security running
```

#### `nexuscore security audit`

统一安全审计：审批决定、身份拒绝、策略判定、秘密扫描、紧急停止。

```sh
nexuscore security audit [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--limit <number>` |  | 最多几条 1..500 |
| `--actor <string>` |  | 按行动者筛 |
| `--action <string>` |  | 按动作筛 |
| `--result <string>` |  | 按结果筛 |
| `--object <string>` |  | 按对象 id 筛 |

```sh
nexuscore security audit --limit 50
```

#### `nexuscore security secret-allowlist`

秘密扫描的误报名单（只有指纹，没有原文）。

```sh
nexuscore security secret-allowlist
```

```sh
nexuscore security secret-allowlist
```

#### `nexuscore security secret-allowlist-remove`

把一条误报移出名单，之后同一串会再拦。

```sh
nexuscore security secret-allowlist-remove <fingerprint>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <fingerprint> | 必填 | 指纹 |

```sh
nexuscore security secret-allowlist-remove <fingerprint>
```


### instance

#### `nexuscore instance native-import-plan`

计划导入原生资产（只看不动）。

```sh
nexuscore instance native-import-plan <instance-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |
| `--source <string>` | 必填 | 你显式给的原生目录 |

```sh
nexuscore instance native-import-plan <instance-id> --source ~/.claude
```

#### `nexuscore instance auth-import-plan`

计划导入登录态（服务端不自己扫你的 home）。

```sh
nexuscore instance auth-import-plan <instance-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <instance-id> | 必填 | 实例 id |
| `--source <string>` | 必填 | 你显式给的原生目录 |

```sh
nexuscore instance auth-import-plan <instance-id> --source ~/.codex
```


### import-plan

#### `nexuscore import-plan confirm-native`

确认导入计划里勾中的原生资产。

```sh
nexuscore import-plan confirm-native <plan-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <plan-id> | 必填 | 计划 id |
| `--paths <csv>` | 必填 | 相对路径，逗号分隔 |
| `--overwrite` |  | 覆盖已有的 |

```sh
nexuscore import-plan confirm-native <plan-id> --paths skills/a.md
```


### mission

#### `nexuscore mission fresh-eyes-report`

记录审查报告。

```sh
nexuscore mission fresh-eyes-report <mission-id> <run-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| <run-id> | 必填 | 审查运行 id |
| `--summary <string>` | 必填 | 总结 |
| `--findings <json>` |  | 发现项，JSON 数组 |

```sh
nexuscore mission fresh-eyes-report <mission-id> <run-id> --summary 'looks fine'
```

#### `nexuscore mission fresh-eyes-dispose`

处置一条审查发现。

```sh
nexuscore mission fresh-eyes-dispose <mission-id> <run-id> <finding-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <mission-id> | 必填 | 使命 id |
| <run-id> | 必填 | 审查运行 id |
| <finding-id> | 必填 | 发现项 id |
| `--disposition <string>` | 必填 | 处置 |
| `--reason <string>` |  | 理由 |
| `--sediment-to-memory` |  | 沉淀到使命记忆 |
| `--confirm-previously-forgotten` |  | 要沉淀的记忆之前被真删过时，你本人确认重新记住 |

```sh
nexuscore mission fresh-eyes-dispose <mission-id> <run-id> <finding-id> --disposition adopt
```


### wake

#### `nexuscore wake list`

全部唤醒（使命/会话/系统），含下次触发、错过次数和「关窗会停」的如实口径。

```sh
nexuscore wake list [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--owner-kind <string>` |  | mission/session/system |
| `--owner-id <string>` |  | 所有者 id |
| `--status <string>` |  | active/paused/cancelled/fired |

```sh
nexuscore wake list
```

#### `nexuscore wake create`

排一个唤醒：一次性/定频/每天/每周/监控。普通会话必须带 --user-request（你的原话）。

```sh
nexuscore wake create [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--owner-kind <string>` | 必填 mission \| session \| system | mission/session/system |
| `--owner-id <string>` | 必填 | 使命或会话 id |
| `--kind <string>` | 必填 once \| interval \| daily \| weekly \| monitor | once/interval/daily/weekly/monitor |
| `--timezone <string>` |  | IANA 时区，默认 UTC |
| `--at <string>` |  | 一次性时刻 ISO |
| `--interval-seconds <number>` |  | 定频间隔秒 |
| `--time-of-day <string>` |  | HH:MM |
| `--weekday <number>` |  | 0=周日..6=周六 |
| `--monitor <json>` |  | 监控 JSON，如 {"check":"file_exists","path":"/x"} |
| `--prompt <string>` |  | 醒来时说的话 |
| `--reason <string>` |  | 为什么排 |
| `--catchup <string>` | once \| skip | once=错过只补一次，skip=不补 |
| `--user-request <string>` |  | 你的明确请求原话（普通会话必填） |

```sh
nexuscore wake create --owner-kind session --owner-id <id> --kind daily --time-of-day 09:00 --timezone Asia/Shanghai --user-request '明早九点提醒我看结果'
```

#### `nexuscore wake show`

一条唤醒。

```sh
nexuscore wake show <id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |

```sh
nexuscore wake show <id>
```

#### `nexuscore wake update`

暂停/恢复/取消或改一条唤醒。

```sh
nexuscore wake update <id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |
| `--status <string>` | active \| paused \| cancelled | active/paused/cancelled |
| `--prompt <string>` |  | 醒来时说的话 |
| `--at <string>` |  | 新时刻 |
| `--catchup <string>` |  | once/skip |

```sh
nexuscore wake update <id> --status paused
```

#### `nexuscore wake tick`

立刻跑一轮唤醒调度（正常每 5 秒自己跑）。

```sh
nexuscore wake tick
```

```sh
nexuscore wake tick
```


### runtime

#### `nexuscore runtime presence`

后台在不在：关掉窗口使命会不会停，如实说。

```sh
nexuscore runtime presence
```

```sh
nexuscore runtime presence
```

#### `nexuscore runtime desktop`

托盘与桌面生命周期状态（隐藏到托盘偏好、单实例锁、自启开关与活跃数）。

```sh
nexuscore runtime desktop
```

```sh
nexuscore runtime desktop
```

#### `nexuscore runtime desktop-set`

调整关闭窗口行为（hide_to_tray/quit）与是否最小化启动。

```sh
nexuscore runtime desktop-set [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--close-behavior <string>` | hide_to_tray \| quit | 关闭窗口行为：hide_to_tray/quit |
| `--start-minimized <boolean>` |  | 是否最小化启动（true/false） |

```sh
nexuscore runtime desktop-set --close-behavior hide_to_tray
```

#### `nexuscore runtime autostart`

查看开机自启状态（默认关闭）及三平台后端明细。

```sh
nexuscore runtime autostart
```

```sh
nexuscore runtime autostart
```

#### `nexuscore runtime autostart-set`

开关开机自启（Linux XDG autostart / macOS LaunchAgent / Windows 注册表）。

```sh
nexuscore runtime autostart-set [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--enabled <boolean>` | 必填 | 是否开启开机自启（默认关闭） |
| `--executable <string>` |  | 桌面可执行文件路径（缺省自动探测） |
| `--start-minimized <boolean>` |  | 开机自启是否最小化启动（true/false） |

```sh
nexuscore runtime autostart-set --enabled false
```

#### `nexuscore runtime tray-attach`

桌面托盘宿主挂载/卸载登记（供 Tauri 托盘 UI 接入）。

```sh
nexuscore runtime tray-attach [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--attached <boolean>` | 必填 | 是否已挂载（true/false） |
| `--tray-available <boolean>` |  | 系统托盘是否可用（true/false） |
| `--platform <string>` |  | 宿主平台 |
| `--version <string>` |  | 宿主版本 |
| `--pid <number>` |  | 宿主进程 PID |

```sh
nexuscore runtime tray-attach --attached false
```

#### `nexuscore runtime window-event`

上报窗口生命周期事件（close_requested/hidden_to_tray/restored/quit_requested）并获取裁决。

```sh
nexuscore runtime window-event [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--event <string>` | 必填 close_requested \| hidden_to_tray \| restored \| quit_requested | 事件类型 |
| `--execute <boolean>` |  | quit_requested 时是否立即执行退出（true/false） |
| `--reason <string>` |  | 原因说明 |

```sh
nexuscore runtime window-event --event close_requested
```

#### `nexuscore runtime quit`

干净退出 runtime（先停后台 worker 再取消活跃子进程，不留孤儿）。

```sh
nexuscore runtime quit [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--reason <string>` |  | 退出原因 |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore runtime quit --yes --reason owner_cli
```

#### `nexuscore runtime pause-status`

查看可恢复的全局暂停状态与覆盖范围（不取消在跑轮次）。

```sh
nexuscore runtime pause-status
```

```sh
nexuscore runtime pause-status
```

#### `nexuscore runtime pause`

开启可恢复的全局暂停（冻结后台调度与自动续跑，不取消在跑轮次）。

```sh
nexuscore runtime pause [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--reason <string>` |  | 暂停原因 |

```sh
nexuscore runtime pause --reason review
```

#### `nexuscore runtime resume`

解除全局暂停并恢复后台调度与自动续跑（不解除紧急停止）。

```sh
nexuscore runtime resume
```

```sh
nexuscore runtime resume
```


### user-request

#### `nexuscore user-request record`

记一条明确的用户请求（会话唤醒绑定用）。

```sh
nexuscore user-request record [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--session-id <string>` |  | 会话 id |
| `--text <string>` | 必填 | 原话 |

```sh
nexuscore user-request record --text '明早九点提醒我'
```


### extension

#### `nexuscore extension list`

MCP/Skills/插件/规则统一清单，含内置工具桥和每家注入是否真接。

```sh
nexuscore extension list [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--kind <string>` |  | mcp/skill/plugin/rule |
| `--harness <string>` |  | 执行器 |

```sh
nexuscore extension list
```

#### `nexuscore extension native-dirs`

扫描已登记实例及可选工作区里的原生 skills/plugins 目录（只读元数据）。

```sh
nexuscore extension native-dirs [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--workspace <string>` |  | 可选工作区路径 |

```sh
nexuscore extension native-dirs
```

#### `nexuscore extension sync-native`

把扫描到的原生 skills/plugins 幂等登记到受管扩展目录。

```sh
nexuscore extension sync-native [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--workspace <string>` |  | 可选工作区路径 |

```sh
nexuscore extension sync-native
```

#### `nexuscore extension create`

加一个受管扩展（不改你的外部原配置）。

```sh
nexuscore extension create [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--kind <string>` | 必填 mcp \| skill \| plugin \| rule | mcp/skill/plugin/rule |
| `--name <string>` | 必填 | 名字 |
| `--harness <string>` |  | 只给这家，缺省全部 |
| `--workspace-path <string>` |  | 项目级：只在这个工作目录生效 |
| `--config <json>` |  | 配置 JSON（MCP 要 command） |
| `--content <string>` |  | 规则/技能正文 |
| `--priority <number>` |  | 规则优先级，小的先 |

```sh
nexuscore extension create --kind mcp --name fs --config '{"command":"node","args":["server.mjs"]}'
```

#### `nexuscore extension show`

一个扩展。

```sh
nexuscore extension show <id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |

```sh
nexuscore extension show <id>
```

#### `nexuscore extension update`

改扩展；MCP 改了命令要重新批。

```sh
nexuscore extension update <id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |
| `--config <json>` |  | 配置 JSON |
| `--content <string>` |  | 正文 |
| `--priority <number>` |  | 优先级 |

```sh
nexuscore extension update <id> --priority 10
```

#### `nexuscore extension remove`

删受管扩展。

```sh
nexuscore extension remove <id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore extension remove <id> --yes
```

#### `nexuscore extension enable`

启用。MCP 是任意命令执行面，进审批收件箱等你批。

```sh
nexuscore extension enable <id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |

```sh
nexuscore extension enable <id>
```

#### `nexuscore extension disable`

停用。

```sh
nexuscore extension disable <id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |

```sh
nexuscore extension disable <id>
```

#### `nexuscore extension diagnose`

真起进程做 MCP 握手，列工具；坏命令说清为什么。

```sh
nexuscore extension diagnose <id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |

```sh
nexuscore extension diagnose <id>
```


### ops

#### `nexuscore ops running`

在跑清单：轮次、团队任务、使命周期、安装，含预留 token 和时长。

```sh
nexuscore ops running
```

```sh
nexuscore ops running
```

#### `nexuscore ops emergency-stop`

紧急停止：停派单停唤醒，取消全部在跑轮次。状态留着对账。

```sh
nexuscore ops emergency-stop [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--reason <string>` |  | 为什么停 |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore ops emergency-stop --yes
```

#### `nexuscore ops resume`

解除紧急停止。

```sh
nexuscore ops resume
```

```sh
nexuscore ops resume
```

#### `nexuscore ops stop`

单停在跑清单里的一项。

```sh
nexuscore ops stop <kind> <id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <kind> | 必填 | turn/team_task/mission_cycle |
| <id> | 必填 | id |

```sh
nexuscore ops stop team_task <attempt-id>
```

#### `nexuscore ops digest`

放学摘要：花了多少、推进了什么、卡在哪、等你拍什么、空转几次。

```sh
nexuscore ops digest [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--hours <number>` |  | 回看几小时 |

```sh
nexuscore ops digest --hours 12
```

#### `nexuscore ops resource-budget`

查看后台任务资源限流档位（团队运行时/CT 调度/AutoDream 并发与轮询预算）。

```sh
nexuscore ops resource-budget
```

```sh
nexuscore ops resource-budget
```

#### `nexuscore ops resource-budget-set`

切换后台任务资源限流档位，立即同步团队运行时并发上限。

```sh
nexuscore ops resource-budget-set [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--profile <string>` | 必填 auto \| low_spec \| balanced \| performance | 档位：auto/low_spec/balanced/performance |

```sh
nexuscore ops resource-budget-set --profile low_spec
```

#### `nexuscore ops notification-prefs`

通知节奏：分级和免打扰时段。

```sh
nexuscore ops notification-prefs
```

```sh
nexuscore ops notification-prefs
```

#### `nexuscore ops notification-prefs-set`

改通知节奏。

```sh
nexuscore ops notification-prefs-set [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--default-level <string>` |  | immediate/batched/digest_only |
| `--quiet-hours <json>` |  | JSON {start,end,timezone} 或 null |
| `--levels <json>` |  | 按类别覆盖 JSON |

```sh
nexuscore ops notification-prefs-set --quiet-hours '{"start":"23:00","end":"07:00","timezone":"Asia/Shanghai"}'
```


### dispatch

#### `nexuscore dispatch concurrency`

并发上限（全局/每执行器/每额度池）。

```sh
nexuscore dispatch concurrency
```

```sh
nexuscore dispatch concurrency
```

#### `nexuscore dispatch concurrency-set`

改并发上限（含每额度池默认与逐池覆盖）。

```sh
nexuscore dispatch concurrency-set [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--global <number>` |  | 全局同时在跑的任务数 |
| `--per-harness <number>` |  | 每家上限 |
| `--per-pool-default <number>` |  | 每额度池默认上限 |
| `--per-pool <json>` |  | 逐额度池上限 JSON（如 {"pool_a":2}） |

```sh
nexuscore dispatch concurrency-set --global 4 --per-harness 2 --per-pool-default 2
```


### team

#### `nexuscore team task-contract`

给任务写结构化派单契约（类别/复杂度/工具/权限/上下文估计）。

```sh
nexuscore team task-contract <id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |
| `--category <string>` |  | 类别，如 coding/research |
| `--complexity <number>` |  | 1..5 |
| `--required-tools <csv>` |  | 所需工具，逗号分隔 |
| `--permission <string>` |  | 权限要求 |
| `--context-estimate-tokens <number>` |  | 上下文估计 |

```sh
nexuscore team task-contract <task-id> --category coding --complexity 4
```


### session

#### `nexuscore session context`

会话上下文窗口真实占用（基于收据与模型目录上限，未知不编数）。

```sh
nexuscore session context <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session context <session-id>
```

#### `nexuscore session preflight`

发送前预飞：构成估算、池子余量、上轮实际做锚、超阈值选项。

```sh
nexuscore session preflight <session-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| `--draft <string>` |  | 准备发的话 |
| `--reduce-memory` |  | 按减记忆估 |
| `--threshold-tokens <number>` |  | 提醒阈值 |
| `--attachment-ids <csv>` |  | 这条要带的附件 id，逗号分隔（文本按本体估，图片按固定额度） |

```sh
nexuscore session preflight <session-id> --draft '继续'
```

#### `nexuscore session preflight-accuracy`

预飞估算 vs 实际 usage 的误差。

```sh
nexuscore session preflight-accuracy <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session preflight-accuracy <session-id>
```


### budget

#### `nexuscore budget dashboard`

预算仪表板：按天/执行器/供应商/模型/入口/使命/团队，含缓存命中率和燃烧速率。

```sh
nexuscore budget dashboard [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--days <number>` |  | 几天 |

```sh
nexuscore budget dashboard --days 7
```

#### `nexuscore budget waste-review`

浪费复盘：重试、返工、缓存差，数字出收据可下钻。

```sh
nexuscore budget waste-review [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--days <number>` |  | 几天 |

```sh
nexuscore budget waste-review
```

#### `nexuscore budget export`

导出账本 JSON（--format csv 出 CSV）。

```sh
nexuscore budget export [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--format <string>` |  | json/csv |
| `--days <number>` |  | 几天 |

```sh
nexuscore budget export --days 30
```


### quota

#### `nexuscore quota status`

额度中心总览：各供应商窗口用量（标官方/手填/推算/未知）、活跃冷却与倒计时。

```sh
nexuscore quota status
```

```sh
nexuscore quota status
```

#### `nexuscore quota windows`

列出全部额度窗口及来源标签。

```sh
nexuscore quota windows
```

```sh
nexuscore quota windows
```

#### `nexuscore quota window-set`

手填或登记一个供应商额度窗口。

```sh
nexuscore quota window-set [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--id <string>` |  | 已有窗口 id（更新时传） |
| `--provider <string>` | 必填 | 供应商 id |
| `--harness <string>` |  | 执行器 id |
| `--account <string>` |  | 订阅账号 id |
| `--instance <string>` |  | 实例 id |
| `--label <string>` |  | 显示名称 |
| `--window-kind <string>` | 必填 five_hours \| day \| week \| month \| custom | 窗口类型：five_hours/day/week/month/custom |
| `--custom-minutes <number>` |  | custom 窗口分钟数 |
| `--unit <string>` | 必填 tokens \| requests \| percent \| usd \| credits | 单位：tokens/requests/percent/usd/credits |
| `--limit <number>` |  | 窗口总量（未知可省略） |
| `--used <number>` |  | 已用量（省略时 tokens 单位按账本推算） |
| `--source <string>` | official \| manual \| estimated \| unknown | 来源：official/manual/estimated/unknown |
| `--source-detail <string>` |  | 来源说明 |
| `--resets-at <string>` |  | 重置时间 ISO |

```sh
nexuscore quota window-set --provider openai-codex --harness codex --window-kind five_hours --unit percent --limit 100 --used 100 --source manual
```

#### `nexuscore quota window-delete`

删除一条手填或登记的额度窗口。

```sh
nexuscore quota window-delete <window-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <window-id> | 必填 | 额度窗口 id |

```sh
nexuscore quota window-delete <window-id>
```

#### `nexuscore quota cooldowns`

查看全部冷却记录与自动续跑结果。

```sh
nexuscore quota cooldowns
```

```sh
nexuscore quota cooldowns
```

#### `nexuscore quota cooldown-start`

登记账号/执行器进入冷却，并自动挂起受影响的排队任务。

```sh
nexuscore quota cooldown-start [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--harness <string>` | 必填 | 执行器 id |
| `--instance <string>` |  | 实例 id |
| `--provider <string>` |  | 供应商 id |
| `--source <string>` | official \| manual \| estimated \| unknown | 来源：official/manual/estimated/unknown |
| `--reason <string>` |  | 冷却原因 |
| `--until-at <string>` |  | 冷却截止时间 ISO |
| `--duration-seconds <number>` |  | 冷却持续秒数 |
| `--auto-resume <boolean>` |  | 到期自动续跑（默认 true） |

```sh
nexuscore quota cooldown-start --harness codex --duration-seconds 18000 --source manual --reason 'Plus 5h window'
```

#### `nexuscore quota cooldown-clear`

手动提前解除冷却并立刻续跑挂起的排队任务。

```sh
nexuscore quota cooldown-clear <cooldown-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <cooldown-id> | 必填 | 冷却记录 id |

```sh
nexuscore quota cooldown-clear <cooldown-id>
```

#### `nexuscore quota tick`

立即检查到期冷却并自动续跑排队任务。

```sh
nexuscore quota tick
```

```sh
nexuscore quota tick
```


### project

#### `nexuscore project list`

项目注册表（最近打开在前）。

```sh
nexuscore project list [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--archived <string>` |  | 1 时连归档项目一起 |

```sh
nexuscore project list
```

#### `nexuscore project add`

注册一个项目目录。坏目录当场拒；非 Git 会明说没有 diff 基线，不会替你 git init。

```sh
nexuscore project add <path> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <path> | 必填 | 目录路径 |
| `--name <string>` |  | 显示名 |
| `--default-harness <string>` |  | 默认执行器 |
| `--default-instance-id <string>` |  | 默认实例 |
| `--confirm` |  | 执行策略要求确认时带上 |

```sh
nexuscore project add ~/code/nexuscore
```

#### `nexuscore project show`

一个项目：Git 状态、会话/团队/使命、用量、规则文件。

```sh
nexuscore project show <project-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <project-id> | 必填 | 项目 id |

```sh
nexuscore project show <project-id>
```

#### `nexuscore project update`

改名、默认执行器、验收命令，或归档/恢复项目。

```sh
nexuscore project update <project-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <project-id> | 必填 | 项目 id |
| `--name <string>` |  | 新名字 |
| `--default-harness <string>` |  | 默认执行器 |
| `--acceptance-commands <json>` |  | 验收命令 JSON 数组 |
| `--archived <boolean>` |  | true/false |

```sh
nexuscore project update <project-id> --archived true
```

#### `nexuscore project remove`

取消注册。只摘引用，磁盘目录和历史都不动。

```sh
nexuscore project remove <project-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <project-id> | 必填 | 项目 id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore project remove <project-id> --yes
```

#### `nexuscore project files`

只读文件树（有界，跳过 .git/node_modules 并明说截断）。

```sh
nexuscore project files <project-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <project-id> | 必填 | 项目 id |
| `--path <string>` |  | 子目录 |
| `--depth <number>` |  | 深度 |

```sh
nexuscore project files <project-id> --depth 2
```

#### `nexuscore project git`

现查 Git：分支、HEAD、脏文件带内容哈希。

```sh
nexuscore project git <project-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <project-id> | 必填 | 项目 id |

```sh
nexuscore project git <project-id>
```

#### `nexuscore project terminal`

在终端打开这个项目的确切命令（这一版没有内嵌终端）。

```sh
nexuscore project terminal <project-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <project-id> | 必填 | 项目 id |

```sh
nexuscore project terminal <project-id>
```


### session

#### `nexuscore session last-selection`

上次建会话选的执行器/项目/模型，和最近项目。

```sh
nexuscore session last-selection
```

```sh
nexuscore session last-selection
```


### input

#### `nexuscore input capabilities`

每家怎么收附件（探针事实）和上限；五家都没有中途插话通道。

```sh
nexuscore input capabilities [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--harness <string>` |  | 只看一家 |

```sh
nexuscore input capabilities
```


### session

#### `nexuscore session attach`

上传一个附件，拿回 attachment id。zip 之类二进制会拒收并说清路。

```sh
nexuscore session attach <session-id> <file> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| <file> | 必填 | 文件路径（图片或 UTF-8 文本） |
| `--confirm` |  | 执行策略要求确认时带上 |

```sh
nexuscore session attach <session-id> ./截图.png
```

#### `nexuscore session attachments`

这个会话的附件。

```sh
nexuscore session attachments <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session attachments <session-id>
```

#### `nexuscore session attachment-download`

下载一个附件本体到文件。

```sh
nexuscore session attachment-download <id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |
| `--out <string>` |  | 写到这个文件 |
| `--confirm` |  | 执行策略要求确认时带上 |

```sh
nexuscore session attachment-download <id> --out 截图.png
```

#### `nexuscore session attachment-remove`

删一个附件（本体一起删）。

```sh
nexuscore session attachment-remove <session-id> <id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| <id> | 必填 | id |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore session attachment-remove <session-id> <id> --yes
```

#### `nexuscore session draft`

服务端草稿（切换、重启、崩溃后都还在）。

```sh
nexuscore session draft <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session draft <session-id>
```

#### `nexuscore session draft-set`

写草稿。多窗口以最后编辑为准，冲突会在响应里明说。

```sh
nexuscore session draft-set <session-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| `--text <string>` | 必填 | 草稿正文 |
| `--attachment-ids <csv>` |  | 附件 id，逗号分隔 |
| `--base-version <number>` |  | 你基于的版本号 |

```sh
nexuscore session draft-set <session-id> --text '没写完的话'
```

#### `nexuscore session draft-clear`

清草稿。

```sh
nexuscore session draft-clear <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session draft-clear <session-id>
```

#### `nexuscore session queue`

发送队列：顺序、状态、失败原因。

```sh
nexuscore session queue <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session queue <session-id>
```

#### `nexuscore session queue-add`

显式排一条。带秘密的不收——队列要落库。

```sh
nexuscore session queue-add <session-id> <text...> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| <text> | 必填 | 要排队的话 |
| `--attachment-ids <csv>` |  | 附件 id，逗号分隔 |

```sh
nexuscore session queue-add <session-id> '跑完再跑测试'
```

#### `nexuscore session queue-update`

改一条排队消息，或把失败的放回队列。

```sh
nexuscore session queue-update <session-id> <id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| <id> | 必填 | id |
| `--text <string>` |  | 新文本 |
| `--attachment-ids <csv>` |  | 附件 id |
| `--retry` |  | 失败的重新排 |

```sh
nexuscore session queue-update <session-id> <id> --text '改过的话'
```

#### `nexuscore session queue-remove`

删一条排队消息。

```sh
nexuscore session queue-remove <session-id> <id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| <id> | 必填 | id |

```sh
nexuscore session queue-remove <session-id> <id>
```

#### `nexuscore session queue-reorder`

按给的 id 顺序重排。

```sh
nexuscore session queue-reorder <session-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| `--ids <csv>` | 必填 | 条目 id，逗号分隔 |

```sh
nexuscore session queue-reorder <session-id> --ids <a>,<b>
```

#### `nexuscore session queue-drain`

显式续发队列（取消轮次后不会自己动；也可放开备份恢复后暂停的条目）。

```sh
nexuscore session queue-drain <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session queue-drain <session-id>
```

#### `nexuscore session retry`

重试最近的失败/取消轮次，原输入和附件都保留。

```sh
nexuscore session retry <session-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| `--turn-id <string>` |  | 指定轮次 |

```sh
nexuscore session retry <session-id>
```

#### `nexuscore session continue`

继续没做完的；是原生续接还是全新轮次会明说。

```sh
nexuscore session continue <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session continue <session-id>
```

#### `nexuscore session handoff-preview`

预览交接包，不建会话。

```sh
nexuscore session handoff-preview <session-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| `--note <string>` |  | 交接时补的话 |

```sh
nexuscore session handoff-preview <session-id>
```

#### `nexuscore session handoff`

显式交接给另一家：约束逐轮原话、最近回复、产物清单，新会话第一轮带着跑。

```sh
nexuscore session handoff <session-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| `--harness <string>` | 必填 | 目标执行器 |
| `--instance-id <string>` |  | 目标实例 |
| `--model <string>` |  | 模型 |
| `--note <string>` |  | 补的话 |
| `--title <string>` |  | 新会话标题 |

```sh
nexuscore session handoff <session-id> --harness mcode --note '接着把测试补完'
```

#### `nexuscore session handoffs`

这个会话的交接关系（双向）。

```sh
nexuscore session handoffs <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session handoffs <session-id>
```

#### `nexuscore session archive`

归档。默认列表不再带它，搜索还找得到。

```sh
nexuscore session archive <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session archive <session-id>
```

#### `nexuscore session restore`

从归档恢复，历史和原生上下文都回来。

```sh
nexuscore session restore <session-id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |

```sh
nexuscore session restore <session-id>
```

#### `nexuscore session export`

导出会话：Markdown 没装 NexusCore 也能读，JSON 带轮次/用量/产物。

```sh
nexuscore session export <session-id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| `--format <string>` | md \| json | md/json |
| `--out <string>` |  | 写到这个文件 |
| `--confirm` |  | 执行策略要求确认时带上 |

```sh
nexuscore session export <session-id> --format md --out 对话.md
```


### search

#### `nexuscore search`

全文搜索会话。关了记忆的会话不进索引。

```sh
nexuscore search <q...> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <q> | 必填 | 要找的话（中文也行，两个字也行） |
| `--limit <number>` |  | 最多几条 |

```sh
nexuscore search 红石比较器
```


### lifecycle

#### `nexuscore lifecycle show`

磁盘占用现量：主库/记忆/附件/产物/隔离区/备份。

```sh
nexuscore lifecycle show
```

```sh
nexuscore lifecycle show
```

#### `nexuscore lifecycle retention`

保留策略。只影响清理预览的默认勾选，不会在后台自己删。

```sh
nexuscore lifecycle retention [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--orphan-days <number>` |  | 孤儿附件几天算旧 |
| `--tmp-days <number>` |  | 临时文件几天 |

```sh
nexuscore lifecycle retention --orphan-days 30
```

#### `nexuscore lifecycle cleanup-preview`

清理预览：会删什么、多少字节，什么永远不动。

```sh
nexuscore lifecycle cleanup-preview
```

```sh
nexuscore lifecycle cleanup-preview
```

#### `nexuscore lifecycle cleanup`

按预览清理。必须先看预览再带类别回来。

```sh
nexuscore lifecycle cleanup [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--kinds <csv>` | 必填 | orphan_attachments/tmp/failed_queue/empty_drafts，逗号分隔 |
| `--confirm` | 必填 | 确认执行 |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore lifecycle cleanup --kinds orphan_attachments --confirm --yes
```


### team

#### `nexuscore team delete`

删团队记录。会话历史和用量账本留着；跑着的不许删。

```sh
nexuscore team delete <id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |
| `--confirm <string>` |  | 执行策略要求确认时给 1 |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore team delete <id> --yes
```


### mission

#### `nexuscore mission delete`

删使命记录。成员会话只摘引用，不会漏进普通聊天列表。

```sh
nexuscore mission delete <id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |
| `--confirm <string>` |  | 执行策略要求确认时给 1 |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore mission delete <id> --yes
```


### artifact

#### `nexuscore artifact list`

产物：每轮改的文件和 diff，任务侧现算隔离/冲突/验收引用。

```sh
nexuscore artifact list [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--session-id <string>` |  | 会话 |
| `--project-id <string>` |  | 项目 |
| `--task-id <string>` |  | 任务 |
| `--mission-id <string>` |  | 使命 |
| `--kind <string>` |  | file/diff |
| `--limit <number>` |  | 最多几条 |

```sh
nexuscore artifact list --session-id <session-id>
```

#### `nexuscore artifact show`

一个产物。

```sh
nexuscore artifact show <id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |

```sh
nexuscore artifact show <id>
```

#### `nexuscore artifact preview`

预览：文本/Markdown/diff/图片；二进制如实说只能导出。

```sh
nexuscore artifact preview <id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |

```sh
nexuscore artifact preview <id>
```

#### `nexuscore artifact export`

把产物本体写到文件。

```sh
nexuscore artifact export <id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |
| `--out <string>` |  | 写到这个文件 |
| `--confirm` |  | 执行策略要求确认时带上 |

```sh
nexuscore artifact export <id> --out 本轮.diff
```

#### `nexuscore artifact reveal`

绝对路径和在文件管理器里定位它的命令。

```sh
nexuscore artifact reveal <id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | id |

```sh
nexuscore artifact reveal <id>
```


### session

#### `nexuscore session baseline`

这一轮的运行前 Git 基线，和哪些用户脏文件没被动过。

```sh
nexuscore session baseline <session-id> <id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <session-id> | 必填 | 会话 id |
| <id> | 必填 | 轮次 id |

```sh
nexuscore session baseline <session-id> <turn-id>
```


### db

#### `nexuscore db check`

离线看主库和记忆库：版本、完整性、外键问题、迁移快照。服务端起不来时也能用。

```sh
nexuscore db check
```

```sh
nexuscore db check
```

#### `nexuscore db snapshots`

迁移前快照清单（每库留五份），含快照时的结构版本。

```sh
nexuscore db snapshots
```

```sh
nexuscore db snapshots
```

#### `nexuscore db restore-snapshot`

把库回退到一份迁移快照。当前库改名保留不删，服务端在跑时拒绝。

回退前先验快照完整性；快照本身也保留，回退错了还能再选。这是降级和坏库的正路，别手动改库文件。

```sh
nexuscore db restore-snapshot <snapshot> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <snapshot> | 必填 | 快照文件名或路径（db snapshots 里列的） |
| `--database <string>` | main \| memory | main 或 memory，缺省按快照名认 |

会删东西或改状态，非交互要 `--yes`。

```sh
nexuscore db restore-snapshot nexuscore.db.v18.2026-12-21T00-00-00-000Z.pre-migration.sqlite3 --yes
```


### diagnostics

#### `nexuscore diagnostics show`

后台为什么没干活，一处看全：库健康、崩溃留下的 unknown、在跑的、worker 异常。

```sh
nexuscore diagnostics show [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--full <string>` |  | 1 跑完整 integrity_check（大库慢） |

```sh
nexuscore diagnostics show
```

#### `nexuscore diagnostics export`

导出脱敏诊断包。只含 id 和健康状态，没有会话正文、记忆或凭据。

```sh
nexuscore diagnostics export
```

```sh
nexuscore diagnostics export
```


### security

#### `nexuscore security execution-policy`

执行策略：外部配置写入、安装、备份恢复、扩展启用、清理、导出、注册项目、上传附件，各自允许/要确认/关掉。

```sh
nexuscore security execution-policy
```

```sh
nexuscore security execution-policy
```

#### `nexuscore security execution-policy-set`

收紧或放开执行策略（支持外部配置/安装/恢复/扩展/清理/导出/项目注册/附件上传）。关掉的动作自动路径也过不去。

```sh
nexuscore security execution-policy-set [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| `--actions <json>` | 必填 | JSON，如 {"tool_install":"confirm","data_export":"confirm"} |

```sh
nexuscore security execution-policy-set --actions '{"backup_restore":"confirm","tool_install":"deny"}'
```

#### `nexuscore security sandbox`

探测本机 OS 级进程沙箱能力（Linux bubblewrap：file_view / clean_profile / network / pid）。

```sh
nexuscore security sandbox
```

```sh
nexuscore security sandbox
```

#### `nexuscore security sandbox-verify`

执行内核级金丝雀验证（宿主数据目录不可见、只读工作区拒写、空 clean_profile HOME、断网）。

```sh
nexuscore security sandbox-verify
```

```sh
nexuscore security sandbox-verify
```


### mission

#### `nexuscore mission policy`

使命策略：预设三件套、逐动作覆盖项和修订历史。

```sh
nexuscore mission policy <id>
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | 使命 id |

```sh
nexuscore mission policy <id>
```

#### `nexuscore mission policy-overrides`

逐动作细调使命策略。永远要审批的动作设不了 allow，契约那层就挡。

```sh
nexuscore mission policy-overrides <id> [options]
```

| 选项 | 取值 | 说明 |
| --- | --- | --- |
| <id> | 必填 | 使命 id |
| `--overrides <json>` | 必填 | JSON，如 {"memory_write":"deny","task_create":null}。null 清掉一条回预设 |

```sh
nexuscore mission policy-overrides <id> --overrides '{"memory_write":"requires_approval"}'
```
