# dsh 版本兼容矩阵（静态普查）

> 数据来源：npm registry，查询时间 **2026-12-17**。
> `npm view @deepseek-ai/dsh versions --json` → **55 个版本**（`0.0.1-rc.1` … `0.3.0-rc.4`）。
> `npm view @deepseek-ai/dsh-headless versions --json` → **56 个版本**，多出来的只有 `0.0.1-rc.3`（没有同版本号的 `@deepseek-ai/dsh`，单独解包核对过）。
> dist-tags：`@deepseek-ai/dsh` 为 `latest=0.3.0-rc.3`、`next=0.3.0-rc.4`、`alpha=0.3.0-alpha.1`。
> `@deepseek-ai/dsh-headless` 的 dist-tags 不同：`latest=0.0.1-rc.1`、`next=0.3.0-rc.4`、`alpha=0.3.0-alpha.1`。headless 的 `latest` 停在最早的版本上，不能拿它当「当前版本」。
>
> 方法：每个版本 `npm pack` 两个包的 tarball，`tar -xf` 后只读文件。**没有执行任何 `bin.js` / `--version` / `--help`。** 55 + 1 个包全部 pack 成功，0 失败。
> 证据：`.probe/dsh-matrix/<version>/dsh/package/` 与 `.probe/dsh-matrix/<version>/headless/package/`，汇总在 `.probe/dsh-matrix/fingerprints.json`。

旗名按**独立参数**匹配（`--session` 不会误中 `--session-id`）。`--resume` 只出现在 launcher 的注释里（说明别的 profile 会收到它），**不是 launcher 自己的旗**，下表不列。

## 图例

headless 旗：`J` = `--json`，`S` = `--session-id`，`P` = `--permission-mode`，`A` = `--approval-policy`，`D` = `--add-dir`。

事件类型：`session` `status` `thinking` `text` `tool_call` `tool_result` `final` `error`。`error` 写在 `lib/index.js` 与 `lib/startup.js`（`type: "error"`），不在 `json-stream-*.js` 里。

## 全量版本表

| 版本 | 版本线 | dist-tag | engines.node | headless 旗 | 事件类型 | usage | 组 |
|---|---|---|---|---|---|---|---|
| 0.0.1-rc.1 | 0.0.x | | 无 | — | 无事件流 | — | K0 |
| 0.0.1-rc.2 | 0.0.x | | 无 | — | 无事件流 | — | K0 |
| 0.0.1-rc.5 | 0.0.x | | 无 | — | 无事件流 | — | K0 |
| 0.1.0-rc.2 | 0.1.0 | | 无 | — | 无事件流 | — | K0 |
| 0.1.0-rc.3 | 0.1.0 | | 无 | — | 无事件流 | — | K0 |
| 0.1.0-rc.6 | 0.1.0 | | 无 | — | 无事件流 | — | K0 |
| 0.1.0-rc.7 | 0.1.0 | | 无 | — | 无事件流 | — | K0 |
| 0.1.0-rc.8 | 0.1.0 | | 无 | — | 无事件流 | — | K0 |
| 0.1.1-rc.1 | 0.1.1 | | 无 | — | 无事件流 | — | K0 |
| 0.1.1-rc.2 | 0.1.1 | | 无 | — | 无事件流 | — | K0 |
| 0.1.2-alpha.2 | 0.1.2 | | 无 | — | 无事件流 | — | K0 |
| 0.1.2-alpha.3 | 0.1.2 | | 无 | — | 无事件流 | — | K0 |
| 0.1.2-alpha.4 | 0.1.2 | | 无 | — | 无事件流 | — | K0 |
| 0.1.2-alpha.5 | 0.1.2 | | 无 | — | 无事件流 | — | K0 |
| 0.1.2-rc.1 | 0.1.2 | | 无 | — | 无事件流 | — | K0 |
| 0.1.3-alpha.2 | 0.1.3 | | 无 | — | 无事件流 | — | K0 |
| 0.1.5-alpha.1 | 0.1.5 | | 无 | — | 无事件流 | — | K0 |
| 0.1.5-alpha.2 | 0.1.5 | | 无 | — | 无事件流 | — | K0 |
| 0.1.5-rc.1 | 0.1.5 | | 无 | — | 无事件流 | — | K0 |
| 0.1.5-rc.2 | 0.1.5 | | 无 | — | 无事件流 | — | K0 |
| 0.1.5-rc.3 | 0.1.5 | | 无 | — | 无事件流 | — | K0 |
| 0.1.6-alpha.1 | 0.1.6 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.1.6-alpha.2 | 0.1.6 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.1.7-alpha.1 | 0.1.7 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.1.7-alpha.2 | 0.1.7 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.1.7-rc.1 | 0.1.7 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.1.7-rc.2 | 0.1.7 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.2.0-rc.1 | 0.2.0 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.2.0-rc.2 | 0.2.0 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.2.1-alpha.1 | 0.2.1 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.2.1-alpha.2 | 0.2.1 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.2.1-alpha.3 | 0.2.1 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.2.1-alpha.4 | 0.2.1 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.2.1-alpha.5 | 0.2.1 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.2.1-rc.1 | 0.2.1 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.2.1-rc.2 | 0.2.1 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.2.1-rc.3 | 0.2.1 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.2.1-rc.4 | 0.2.1 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.2.1-rc.5 | 0.2.1 | | 无 | `J S` | 全部 8 个 | camelCase | K1 |
| 0.2.2-alpha.2 | 0.2.2 | | `>=24.9.0` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.2.2-alpha.3 | 0.2.2 | | `>=24.9.0` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.2.2-rc.1 | 0.2.2 | | `>=24.9.0` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.2.2-rc.2 | 0.2.2 | | `>=24.9.0` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.2.2-rc.3 | 0.2.2 | | `>=24.9.0` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.2.2-rc.4 | 0.2.2 | | `>=24.9.0` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.2.2-rc.5 | 0.2.2 | | `>=24.9.0` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.2.3-alpha.1 | 0.2.3 | | `>=24.9.0` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.2.3-alpha.2 | 0.2.3 | | `^24.22.3 \|\| >=26.13.1` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.2.3-alpha.3 | 0.2.3 | | `^24.22.3 \|\| >=26.13.1` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.2.3-alpha.4 | 0.2.3 | | `^24.22.3 \|\| >=26.13.1` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.3.0-alpha.1 | 0.3.0 | alpha | `^24.22.3 \|\| >=26.13.1` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.3.0-rc.1 | 0.3.0 | | `^24.22.3 \|\| >=26.13.1` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.3.0-rc.2 | 0.3.0 | | `^24.22.3 \|\| >=26.13.1` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.3.0-rc.3 | 0.3.0 | latest | `^24.22.3 \|\| >=26.13.1` | `J S P A D` | 全部 8 个 | camelCase | K2 |
| 0.3.0-rc.4 | 0.3.0 | next | `^24.22.3 \|\| >=26.13.1` | `J S P A D` | 全部 8 个 | camelCase | K2 |

`@deepseek-ai/dsh-headless@0.0.1-rc.3`（无对应 dsh）：startup.js 1918 字节，与 `0.0.1-rc.5` 同形态，无 `--json`，归 K0。

## launcher 旗（`@deepseek-ai/dsh` 的 `lib/`）

`bin.dsh` 全部 55 个版本都是 `lib/bin.js`。

| 范围 | launcher 旗 | 备注 |
|---|---|---|
| 0.0.1-rc.1 … 0.1.3-alpha.2（16） | `--profile` `--patch` `--dump-config` `--dump-default-config` `-V/--version` | |
| 0.1.5-alpha.1 … 0.1.6-alpha.2（7） | 上面再加 `--from-default-profile` | |
| 0.1.7-alpha.1 … 0.2.2-rc.1（19） | 再加 `--dump-config-schema` | 0.1.7-rc.1 起 `lib/` 里另有 `--accept-risk`、`--dsh-version` |
| 0.2.2-rc.2 … 0.3.0-rc.4（13） | 旗集合不变 | `lib/bin.js` 缩成 1182 字节的转发壳，真正的解析在 `lib/bin-*.js` |

`--resume` 在全部 55 个版本的 launcher 注释里都出现，但不是 launcher 自己注册的旗，是它转交给内层 profile 的例子。

## 兼容组

### K0：无无头事件流（21 个，0.0.1-rc.1 … 0.1.5-rc.3）

- headless 只有 `--profile`（写在 help 文本里）和 `--help`，**没有 `--json`**，也没有 `json-stream-*.js`。
- startup.js 三份：2056 字节（0.0.1-rc.1、rc.2）、1918 字节（0.0.1-rc.5 … 0.1.1-rc.2，共 8 个）、1946 字节（0.1.2-alpha.2 … 0.1.5-rc.3，共 11 个）。差的是任务参数怎么交给 cordis，旗面没变。
- 适配器：这种槽位**不能无头运行**。`describe()` 跳过并在 description 里写明；`run()` 直接抛 `HARNESS_NOT_SUPPORTED`，不启动进程。

### K1：有事件流，没有权限旗（18 个，0.1.6-alpha.1 … 0.2.1-rc.5）

- headless 旗：`--json`、`--session-id`。**没有** `--permission-mode` / `--approval-policy` / `--add-dir`。
- 事件 8 个齐全，`status.phase` 为 `turn_start` / `step_start` / `step_end` / `turn_end`。
- usage 只有 camelCase：`inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`reasoningTokens`、`totalTokens`。55 个版本里 **0 次** `input_tokens`。
- `tool_call` / `tool_result` 字段名未变：`callId`、`tool`、`input`、`result`、`status`、`error`。
- startup.js 两份，**只差 import 的文件名**：`json-stream-Bh4BGGk9.js`（0.1.6-alpha.1、alpha.2）与 `json-stream-BA-F3lfb.js`（0.1.7-alpha.1 … 0.2.1-rc.5）。
- **0.2.0-rc.1、0.2.0-rc.2、全部 0.2.1 都在这一组。** 旧适配器用 `version >= 0.2.0` 判断权限，会把这 12 个版本错判成有 `--permission-mode`。
- 适配器：可以无头运行；请求 `permission_mode` 时拒绝且不启动进程；不开放 4 个权限模式。

### K2：有事件流，也有权限旗（16 个，0.2.2-alpha.2 … 0.3.0-rc.4）

- headless 旗：K1 的两个再加 `--permission-mode`、`--approval-policy`、`--add-dir`。
- 事件、phase、usage、tool 字段与 K1 **完全一致**。
- `lib/startup.js` 从 0.2.2-alpha.2 到 0.3.0-rc.4 共 16 个版本**字节相同**（sha256 `b1974e90a138…`，5949 字节）。0.3 相对 0.2.2 的 headless 参数面没有任何新增。
- engines 在组内变过一次：`0.2.2-alpha.2` … `0.2.3-alpha.1` 是 `node >=24.9.0`（8 个）；`0.2.3-alpha.2` 起收紧为 `node ^24.22.3 || >=26.13.1`（8 个）。
- 适配器：无头运行，开放 `read-only` / `workspace-write` / `danger-full-access` / `plan-mode`。

## 版本边界

| 变化 | 第一处出现 | 说明 |
|---|---|---|
| `--json` + `--session-id` + NDJSON 事件流 | **0.1.6-alpha.1** | 此前全部没有 |
| launcher `--from-default-profile` | 0.1.5-alpha.1 | |
| launcher `--dump-config-schema` | 0.1.7-alpha.1 | |
| `--permission-mode` / `--approval-policy` / `--add-dir` | **0.2.2-alpha.2** | 不是 0.2.0 |
| `engines.node` 首次出现 | 0.2.2-alpha.2（`>=24.9.0`） | |
| `lib/bin.js` 变成转发壳 | 0.2.2-rc.2 | 旗本身没变，只是挪到 `lib/bin-*.js` |
| engines 收紧 | 0.2.3-alpha.2 | `^24.22.3 \|\| >=26.13.1` |

没有发现「某 rc 临时丢了旗、下个版本又加回来」的情况。三组内部的旗面都是单调的。

## 与 `HARNESS_SHAPES.md` 的出入

`HARNESS_SHAPES.md` 只核对了 0.1.7-rc.2、0.2.2-rc.5、0.3.0-rc.3，这三个版本的结论与本次普查一致：

- 0.1.7-rc.2 只有 `--json`、`--session-id`。
- 0.2.2-rc.5 与 0.3.0-rc.3 的 `startup.js` 字节相同（5949），多 `--permission-mode`、`--approval-policy`、`--add-dir`。
- 事件 type 集合一致，usage 是 camelCase。

需要修正的是它没有覆盖到的部分：

1. **权限旗不是从 0.2.0 开始。** 0.2.0 全线（rc.1、rc.2）和 0.2.1 全线（5 个 alpha + 5 个 rc）与 0.1.7 相同，没有权限旗。第一处是 `0.2.2-alpha.2`。适配器已改为读包内特征，不再用 `>= 0.2.0`。
2. **0.1.5 及更早根本没有 `--json`。** 共 21 个版本，不能当作「0.1.x 只是没有权限旗」。
3. **0.2.2-rc.2 起 `lib/bin.js` 只是转发壳**（1182 字节），旗在 `lib/bin-<hash>.js`。只扫 `bin.js` 会得出「launcher 没有旗」的错结论。
4. headless 的 `latest` dist-tag 是 `0.0.1-rc.1`，和 dsh 的 `latest`（0.3.0-rc.3）不是一回事。

## README 里的 headless 调用示例

K1 / K2 的 headless README 都写：

- `dsh --profile headless "run the tests"`
- `dsh --profile headless --json`
- `dsh --profile headless --json --session-id <id>`

K0 的 README 只有位置参数示例，没有 `--json`。

## 适配器怎么用这张表

能力以槽位里**实际安装的 headless 包**为准（`detectDshCapabilities`），不靠版本号：

- 无 `--json` → 槽位不可用（K0）。
- 有 `--permission-mode` → 开放 4 个权限模式（K2），否则拒绝权限请求（K1）。
- 有 `harness_session_id` 但包里没有 `--session-id` → 拒绝。
- usage 的 camelCase 与 snake_case 都解析，按检测到的风格决定优先哪一种。
- 读不到 headless 包时退回版本号：`>= 0.2.2` 才假定有权限旗（不再是 `>= 0.2.0`），并在 description 里注明「按版本号保守推断」。
- 版本不在上表（未来的 rc）照样按包内特征识别，description 追加「未列入兼容矩阵」。

## 已知未验证

- 全部结论来自静态读文件。NDJSON 的真实字节、退出码、`--permission-mode` 的四个取值是否都被接受，都还没跑过进程。
- K0 没有 `--json` 只说明源码里没有这个旗，没有真跑过确认它会怎么报错。
- `0.2.3-alpha.2` 起 engines 要求 Node `^24.22.3 || >=26.13.1`，本机能否拉起取决于运行时，不在本次范围内。
