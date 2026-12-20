# A11 干净 PATH 真实一键安装（2026-12-21 夜）

模拟干净机器：PATH 里只有 sh 和常用系统工具，没有 node、没有 npm，
数据目录全新。NexusCore 只靠随包 Node（官方布局，npm 在
node_modules/npm）和随包 npm 真连 registry.npmjs.org 装。

## 结果（全部真装、真校验、真探针）

| 家 | 版本 | 结果 | 槽位体积 | 校验 | 探针 |
|---|---|---|---|---|---|
| codex | 0.179.0 | succeeded，79 秒 | 432,935,943 B | package/entry/native_binary 过（原生包在兄弟目录 @openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl） | `codex-cli 0.179.0` |
| mcode | 0.8.9 | succeeded（第二次，见下） | 315,696,842 B | package/entry/native_binding 过（better-sqlite3 绑定在） | `0.8.9` |
| claude-code | 2.1.353 | succeeded | 648,960,790 B | package/entry（324,371,120 B）/native_binary/executable 过 | `2.1.353 (Claude Code)` |

## 真装撞出并修掉的问题

mcode 第一次装失败：它的 postinstall 是 `sh -c node
./verify-native-install.mjs`，直接调 PATH 上的 node。干净机器 PATH
里没有 node，退 127。修法是安装和探针子进程的 PATH 把随包 Node 的
目录排最前。这条假 npm 测试永远撞不出来。

## 还没验的

- DSH 没真装（1.2 GB，今夜跳过）；它的结构校验和探针在 A2 真实安装
  上过了（0.2.2-rc.5 和 0.3.0-rc.4 两版），见 real-installs 证据。
- 这不是干净 Windows/Ubuntu 虚拟机：系统工具还是这台机器的。
  Windows 一键安装、杀软拦截、中文用户名路径都还没在真机验。
- antigravity/cc-haha/Hermes 是官方安装器家，本来就不一键。
