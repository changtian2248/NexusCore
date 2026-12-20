# 给云端 Agent 的任务提示词模板（复制后按需修改方括号内容）

> 使用方法：把 `ui-pack-cloud-bundle` 整个文件夹（或 zip）连同下面这段提示词一起交给云端 Agent。提示词中已声明它**没有 NexusCore 源码**，只能依据随附手册与规范完成。

---

你是前端架构师兼实现者。请为 **NexusCore 0.1.0 的可替换 UI 包系统（UI Pack SDK / Protocol v1）** 制作一个完整的 UI 包（一整套前端界面应用，而不是主题皮肤）。你**没有 NexusCore 源码仓库的访问权限**，必须完全依据随附文档实现：

- `UI_PACK_CLOUD_AGENT_HANDBOOK.md`：**主文档（必读全文）**——包格式、清单校验、SDK、宿主协议、REST API 速查、示例、自检与排错。
- `UI_PACK_SPEC.md`：宿主规范原文（补充细节）。
- `hello-pack/`：可直接导入的官方参考示例源码（含清单、入口、启动动画、路由、动态模块、样式、图标），请以它为起点复制改造。

## 你的任务目标

[在这里填写你想要的界面/产品方向，例如：]
- 做一个全新的「工作台」界面框架：左侧主导航 + 顶部状态栏 + 主内容区，包含：会话（列表/详情/新建/发送消息/流式事件展示）、使命（列表/新建/契约/进度/预算/决策审批/审查发现）、团队（列表/成员/任务/消息）、记忆（作用域/条目/搜索/索引/授权）、通知中心、设置（执行器概览/槽位/画像/额度/关于）。
- 视觉风格：[例如：深色科技感 / 浅色极简 / 自定义品牌色 #xxxxxx]；需要完整的启动动画（Splash）与响应式布局（最小 960×640，支持到 1920×1080）。
- 技术要求：[例如：使用原生 HTML/CSS/ES Modules / 或 Vite + React；必须离线可用、不依赖外网 CDN]。

## 硬性约束（违反即无法被 NexusCore 导入或运行）

1. 交付目录根必须有 `nexus-ui-pack.json`，且满足 `UI_PACK_CLOUD_AGENT_HANDBOOK.md` §3：`schema_version: 1`、`ui_protocol: 1`、合法唯一 `id`（不是 `nexus-default`）、`version` 语义化版本、`entry` 指向真实存在的 `.html`、**不得有未知字段**。
2. 入口 HTML 必须在业务脚本之前引入 `<script src="/api/v1/ui-packs/_sdk/nexus-ui.js"></script>`，业务脚本先 `const ctx = await NexusUI.ready()`（带错误处理与启动失败画面），启动动画完成后调用 `NexusUI.markReady({ title })`。
3. 所有资源用**相对路径**（`./...`），不写 `/assets/...`、不写 `http://localhost:...`、不依赖外部 CDN/CDN 字体。
4. 包运行在不透明源沙箱 iframe 中：
   - 访问后端只能用 `NexusUI.request/get/post/patch/put/del`；
   - **禁止**直接 `fetch`/`XMLHttpRequest`/`WebSocket` 访问宿主或后端；
   - **禁止**访问 `window.parent`/`top` 的 DOM、宿主 `localStorage`/`sessionStorage`/`cookie`；
   - **禁止**调用 `/api/v1/ui-packs/**` 管理端点（打开管理器只能用 `NexusUI.openManager()`）；
   - 包级持久化只能用 `NexusUI.storage`；
   - 实时事件只能用 `NexusUI.events.subscribe(["session","team","mission"], handler)`。
5. 包内容限制：条目 ≤ 2000、单文件 ≤ 25 MiB、总解压 ≤ 100 MiB、ZIP ≤ 100 MiB；禁止 `.exe .dll .com .bat .cmd .ps1 .psm1 .sh .bash .zsh .vbs .jse .wsf .msi .scr .so .dylib .jar .node`；禁止符号链接；路径不得含 `..`/绝对路径/反斜杠/盘符（`nexus-ui-pack.json` 清单内路径始终用 `/`；若用 Windows 工具打 ZIP，宿主会把条目里的 `\` 规范化为 `/` 再做安全校验）。
6. 只能调用 `UI_PACK_CLOUD_AGENT_HANDBOOK.md` §8 列出的 REST API；每个调用检查 `{ status, body }`，非 2xx 时读取 `body.error.code/message/hint` 并展示可读错误；`NexusUIError` 全部捕获。
7. 不要猜测不存在的接口或字段；写操作如返回 400，按错误提示修正请求体并记录在自测说明里。

## 交付物（请全部给出）

1. **完整源码目录**（构建后的静态产物目录即可，含 `nexus-ui-pack.json`、`index.html`、所需 CSS/JS/资源/图标）。
2. **同内容 ZIP**：zip 根直接包含 `nexus-ui-pack.json` 与 `index.html`（不要把多余顶层目录套在最外面）。
3. **自测记录**（Markdown，≤ 1 页）：对照 `UI_PACK_CLOUD_AGENT_HANDBOOK.md` §13.1 的每一项自检结果；若使用构建工具，写明构建命令与 `base: "./"` 配置；列出你实际调用的 API 清单与路由列表；列出已知限制/未完成项（如实写，不要虚报）。
4. 若环境允许运行浏览器/静态服务器：附上你用 mock 宿主（手册 §13.3）自测的步骤与结果；若无法运行，写明仅做了静态检查。

## 工作步骤建议

1. 通读 `UI_PACK_CLOUD_AGENT_HANDBOOK.md`（尤其 §3、§4、§6、§8、§13）。
2. 复制 `hello-pack/` 作为骨架，先改 `nexus-ui-pack.json`（换唯一 `id`/名称/版本）与 `index.html`。
3. 按「先路由与布局 → 再数据层封装（统一错误处理/加载态/空态）→ 再各页面 → 最后启动动画与主题适配」的顺序实现。
4. 按 §11 打包 ZIP，按 §13.1 自检并输出自测记录。

请开始执行；完成后按「交付物」逐项给出文件与说明。
