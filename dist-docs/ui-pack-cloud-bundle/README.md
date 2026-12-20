# NexusCore UI 包云端制作包（UI Pack Cloud Bundle v1.0）

本文件夹用于交给**没有 NexusCore 源码**的云端 Agent / 外部前端开发者，用来制作可被 NexusCore 导入的 UI 包。

## 内容

| 文件/目录 | 说明 |
|---|---|
| `UI_PACK_CLOUD_AGENT_HANDBOOK.md` | **主文档（自包含）**：清单校验规则、包/ZIP 限制、宿主加载生命周期、SDK 完整参考、postMessage 协议、REST API 速查、事件、沙箱限制、构建打包、自检清单、排错、完整示例、架构建议 |
| `UI_PACK_SPEC.md` | NexusCore 原始规范（与主文档一致，提供更详细背景） |
| `TASK_PROMPT_TEMPLATE.md` | 可直接复制发给云端 Agent 的任务提示词模板（填空方括号内容即可） |
| `hello-pack/` | 官方参考示例 UI 包完整源码（清单/入口/启动动画/自有路由/动态 import/包级存储/事件订阅/SDK 调用/样式/图标） |

## 怎么用（给用户）

1. 把本文件夹（或它的 zip）与 `TASK_PROMPT_TEMPLATE.md` 中填好需求的那段提示词一起发给云端 Agent。
2. 云端 Agent 按主文档交付：源码目录 + ZIP + 自测记录。
3. 回到 NexusCore：打开 UI 包管理器（`host.html?manager=1`，内置界面聚焦时也可按 `Ctrl+Shift+U`）→「导入 ZIP」或「按本地目录导入」→ 点「激活」→ 约 1.5 秒内窗口热切换到新界面，无需重启。
4. 改完代码：目录导入的包点「重载」（或 `POST /api/v1/ui-packs/:id/reload`）；ZIP 包重新导入同名 `id` 覆盖。
5. 想恢复默认界面：管理器里点「恢复默认界面」（激活 `nexus-default`）。

## 版本

- 适用：NexusCore 0.1.0 桌面端（Windows / Linux）/ 浏览器 UI Host
- 清单 `schema_version: 1` · 桥协议 `ui_protocol: 1` · SDK/Protocol v1
- 生成时间：2026-12-20
