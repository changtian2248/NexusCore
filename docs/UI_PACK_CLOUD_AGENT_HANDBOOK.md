# NexusCore UI 包制作手册（云端 Agent 自包含版）

> 文档版本：v1.0（2026-12-20 整理）
> 对应宿主：NexusCore 0.1.0 · UI Host / UI Pack SDK v1 · 桥协议 Protocol 1 · 清单 `schema_version: 1`
> **读者**：没有 NexusCore 源码仓库访问权限的云端 Agent / 前端工程师。
> **目标**：仅凭本手册即可做出**可被 NexusCore 导入、激活、运行、热重载**的完整 UI 包（ZIP 或目录）。
> **配套文件**（在同一交付包内）：`UI_PACK_SPEC.md`（宿主侧规范原文）、`hello-pack/`（完整参考示例源码，可直接复制修改）、`TASK_PROMPT_TEMPLATE.md`（可直接粘贴给云端 Agent 的任务说明）。

---

## 0. 先看这里：30 秒摘要

1. **UI 包是一整套前端应用**（不是主题皮肤）：它拥有整个窗口画面、自己的启动动画、自己的路由/布局/组件体系/状态管理，框架不限（原生 HTML/JS、React、Vue、Svelte、Preact、Canvas/WebGL 均可），最终只需是一组**自包含静态文件**。
2. 一个 UI 包 = 一个文件夹（或把它压缩成 `.zip`），**根目录必须有 `nexus-ui-pack.json`**，并有一个入口 `.html`（默认 `index.html`）。
3. 入口 HTML 的 `<body>` 里用一行 `<script src="/api/v1/ui-packs/_sdk/nexus-ui.js"></script>` 引入宿主提供的官方 SDK，然后在自己的 JS 里 `const ctx = await NexusUI.ready()` 即完成与宿主握手；整个页面（全屏）由你的包控制。
4. 要访问 NexusCore 后端（会话、使命、团队、记忆、通知、预算、备份……）**不能直接 `fetch`**（包运行在不透明源沙箱里，也没有令牌），必须走 SDK：`await NexusUI.get("/api/v1/sessions")` / `post` / `patch` / `put` / `del`。宿主会代你带上认证凭据。
5. 实时数据用 `NexusUI.events.subscribe(["session","team","mission"], handler)` 订阅；包内私有偏好用 `NexusUI.storage.get/set`（按包隔离）。
6. 包放在宿主的沙箱 `iframe` 里：**无法访问宿主 DOM / localStorage / Cookie / 令牌**，**不能调用 `/api/v1/ui-packs/**` 管理端点**（用 `NexusUI.openManager()` 请用户操作管理器）。
7. 所有包内资源必须用**相对路径**（相对入口 HTML 所在目录），例如 `./styles.css`、`./assets/app.js`、`import("./views/dynamic.js")`；不要写 `/assets/...`、不要写 `http://localhost:...`。
8. 交付前按 §14 自检清单检查一遍；最终把目录或 ZIP 交给用户，在 NexusCore 的 UI 包管理器（`host.html?manager=1` 或 `Ctrl+Shift+U`）里导入、激活即可，约 1.5 秒内热切换，无需重启应用。

---

## 1. 概念、能力边界与总体结构

```
窗口 / WebView
└─ UI Host（宿主加载器，不属于你的包）
   ├─ 加载当前激活的 UI 包到铺满窗口的沙箱 iframe
   ├─ 提供 Bridge：代发 REST、转发实时事件、包级存储、窗口标题、通知、外链
   ├─ 1.5 秒轮询 active（id / generation 变化即热切换或热重载）
   └─ UI 包管理器（导入 ZIP / 按本地目录导入 / 激活 / 重载 / 删除 / 恢复默认）
        ▲ postMessage（Protocol 1）
        ▼
   你的 UI 包（iframe 内，不透明源沙箱）
   ├─ 自己渲染启动动画 → 主界面
   ├─ 自己的路由（推荐 hash 路由）/ 布局 / 组件 / 样式
   └─ 通过 window.NexusUI 调用宿主能力
        │
        ▼ 宿主同源 /api/v1/**（宿主代带令牌）
   NexusCore 本地/远程 Runtime（会话 / 使命 / 团队 / 记忆 / 通知 / 预算 / 备份…）
```

**UI 包可以做**

- 完全接管视口：自定义顶栏/侧栏/多面板/工作区/导航/路由（hash 路由或内存路由均可）。
- 启动动画（Splash/Boot）：CSS/Canvas/WebGL/SVG/视频/Web Animations 均可；完成后调用 `NexusUI.markReady()`。
- 动态加载：原生 `import()`、`<script type="module">` 按需加载分包与资源。
- 通过宿主桥调用全部 `/api/v1/**` 后端能力（见 §8）。
- 订阅实时事件：`session` / `team` / `mission` 三个通道。
- 包级持久化存储（按包 id 隔离）、设置窗口标题、请求系统通知、打开外部 http/https 链接、打开 UI 包管理器、请求重载当前包。

**UI 包不能做（安全边界，硬限制）**

- 不能读写宿主页面 DOM、宿主 `localStorage`/`sessionStorage`/Cookie，也拿不到认证令牌。
- 不能直接 `fetch` 宿主 `/api/v1/**`（沙箱为不透明源，且请求没有令牌；请用 `NexusUI.request`）。
- 不能调用 `/api/v1/ui-packs/**` 下的任何管理/文件端点（桥会拒绝 `path` 以 `/api/v1/ui-packs` 开头的请求）。
- 不能加载包目录之外的本地文件；不能包含可执行/脚本宿主文件（见 §4）。
- 不能做顶部导航/跳出 iframe（`allow-top-navigation` 未开启）；打开外部链接用 `NexusUI.openExternal(url)`。
- 跨源请求（CORS / 外部 API / CDN）不保证可用且不应依赖：请把所有 JS/CSS/字体/图片打包进包里。

---

## 2. 交付物结构

最小交付物：

```
my-pack/
├─ nexus-ui-pack.json     ← 必需：清单（必须与入口同一层/包根）
├─ index.html             ← 必需：入口 HTML（entry 指定，扩展名必须 .html）
└─ （任意静态资源：js/css/图片/字体/wasm/模块分包/…）
```

两种交付形态（后端校验口径完全一致）：

1. **目录**：文件夹根目录直接含 `nexus-ui-pack.json`（在 NexusCore 管理器中「按本地目录路径导入」时使用；目录里不能有符号链接）。
2. **ZIP**：把目录压缩为 `.zip`（无密码；仅 store/deflate；不支持 ZIP64/分卷/加密）。ZIP 根目录直接含 `nexus-ui-pack.json`，**或者**只有一个顶层文件夹且清单在该文件夹内（此时所有文件都必须在那个顶层文件夹之下）。

> 推荐给云端 Agent 的交付：**一个可直接解压运行的目录 + 同内容的 ZIP**；ZIP 内清单位于根（不套多余顶层目录）最稳妥。

---

## 3. 清单文件 `nexus-ui-pack.json`

- UTF-8 编码，**严格 JSON**（不能有注释、尾逗号），**不允许未知字段**（写错字段名会被拒绝）。
- 校验规则（宿主按此精确校验，不符即整包拒绝）：

| 字段 | 必填 | 类型 / 校验规则 | 说明 |
|---|---|---|---|
| `schema_version` | 是 | 字面量 `1` | 清单格式版本 |
| `id` | 是 | 字符串，正则 `^[a-z0-9][a-z0-9._-]{1,63}$` | 全局唯一包 id（小写字母/数字开头，2–64 字符）；**不能是 `nexus-default`**（内置保留） |
| `name` | 是 | 1–80 字符 | 显示名 |
| `version` | 是 | 语义化版本 `^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$` | 如 `1.0.0`、`0.2.0-beta.1` |
| `description` | 否 | ≤ 300 字符 | 简介 |
| `author` | 否 | ≤ 120 字符 | 作者 |
| `entry` | 是 | 安全相对路径（≤ 200 字符，`/` 分隔，无 `..`/`.` 段/绝对路径/反斜杠/盘符/NUL），**必须以 `.html` 结尾** | 入口页面，且该文件必须真实存在于包内且非空 |
| `icon` | 否 | 安全相对路径（同上） | 若声明，该文件必须真实存在（建议 `.svg`/`.png`） |
| `ui_protocol` | 是 | 字面量 `1` | 宿主↔包桥协议版本 |
| `min_host_version` | 否 | 语义化版本字符串 | 仅兼容提示（当前宿主 0.1.0） |
| `capabilities` | 否 | 数组，元素 ∈ `"api"\|"events"\|"storage"\|"notifications"\|"external-links"`，最多 5 项 | 省略=全部；v1 宿主对导入包全部提供 |
| `boot` | 否 | 严格对象 `{ timeout_ms?: 整数 1000..120000, background?: 字符串 ≤100 }` | `timeout_ms` 默认 `15000`（宿主等待 `nexus:hello` 的看门狗）；`background` 为宿主加载遮罩底色（CSS 颜色） |
| `start_path` | 否 | 字符串 ≤ 300 | 追加到入口 URL 的初始 hash/路径（如 `#/home`），宿主拼成 `entry_url?gen=N#/home` |
| `theme` | 否 | 严格对象 `{ tokens?: Record<string, string>`（每个值 ≤100 字符）`}` | 可选元数据；**不要依赖宿主应用它**，用 `ctx.host.theme` + `onTheme` 自行适配 |
| `meta` | 否 | 任意 JSON 对象，序列化后 ≤ 32768 字符 | 作者自定义元数据 |

- `theme` 里只能有 `tokens` 一个键；`boot` 里只能有 `timeout_ms`、`background` 两个键；清单顶层出现表外字段一律报错。
- 典型清单（可直接改）：

```json
{
  "schema_version": 1,
  "id": "com.example.myframework",
  "name": "My Framework UI",
  "version": "1.0.0",
  "description": "一整套自定义界面框架",
  "author": "cloud-agent",
  "entry": "index.html",
  "icon": "icon.svg",
  "ui_protocol": 1,
  "min_host_version": "0.1.0",
  "capabilities": ["api", "events", "storage", "notifications", "external-links"],
  "boot": { "timeout_ms": 15000, "background": "#0b0f14" },
  "start_path": "#/home"
}
```

---

## 4. 包内容规则与限制（会被宿主校验器强制执行）

- **安全相对路径**：所有条目名/清单路径必须是 `/` 分隔的相对路径；禁止：以 `/` 开头、反斜杠 `\`、NUL、盘符（`C:` 等）、空段、`.` 段、`..` 段。违反任一条 → 整包拒绝（不会落盘半成品）。
  - 兼容说明：Windows 打包工具（资源管理器「压缩为 ZIP」/ PowerShell `Compress-Archive`）生成的 ZIP 条目名可能用 `\` 分隔，宿主读取 ZIP 时会先规范化为 `/` 再做安全校验（`..`、绝对路径、盘符、NUL 仍会被拒绝）；但 `nexus-ui-pack.json` 清单中写的路径（`entry`/`icon`/文件列表）必须始终使用 `/`。
- **禁止的可执行/脚本宿主扩展名**（大小写不敏感，出现在任意文件即拒绝整包）：
  `.exe .dll .com .bat .cmd .ps1 .psm1 .sh .bash .zsh .vbs .jse .wsf .msi .scr .so .dylib .jar .node`
  （扩展名判断会先去掉末尾的 `.` 和空格，防止 `a.exe.` 绕过。）
- **允许的内容**：任意 Web 静态文件。宿主内置按扩展名的 MIME 映射（未知扩展名回退 `application/octet-stream`）：
  `.html .htm .js .mjs .cjs .css .json .map .svg .png .jpg .jpeg .gif .webp .avif .ico .woff .woff2 .ttf .otf .eot .wasm .txt .md .xml .webmanifest .mp3 .mp4 .webm .ogg .wav .glsl .vert .frag`
  > 注意：未列出的扩展名会按 `application/octet-stream` 返回，浏览器可能不执行/不渲染（例如 `.ts`、`.jsx`、`.vue`、`.scss` 等**源码**不要直接放进去——请先构建成 `.js`/`.css`/静态资源）。字体/图片/视频优先用上表扩展名。
- **数量与大小上限**：
  - 文件条目 ≤ **2000** 个（目录条目不算）；
  - 单文件解压后 ≤ **25 MiB**；
  - 总解压体积 ≤ **100 MiB**；
  - ZIP 文件本身 ≤ **100 MiB**。
- **ZIP 细节**：
  - 仅支持 store（method 0）与 deflate（method 8）；不支持加密 ZIP、ZIP64、分卷 ZIP；
  - 不支持符号链接/其它非普通文件（UNIX 文件模式会被检查）；
  - 条目名按 UTF-8 解析；条目不能重复（同名文件出现两次 → 拒绝）；
  - 声明的解压大小必须与实际解压大小一致；解压采用有界解压防 zip bomb；
  - 自动忽略系统垃圾文件：任意目录下的 `.DS_Store` 与 `__MACOSX/` 目录内容（忽略而非报错）。
- **包根与清单定位**：
  - 若文件根目录有 `nexus-ui-pack.json` → 包根=根目录（可含任意子目录）；
  - 否则若**恰好一个** `X/nexus-ui-pack.json`（唯一顶层目录）→ 包根=`X/`，并且**所有文件都必须在 `X/` 之下**（根下混入其它文件会报错）；多于一个候选清单 → 拒绝；
  - 无清单 → 拒绝。
- **存在性校验**：`entry` 指向的文件必须存在且非空（必须是 `.html`）；声明的 `icon` 必须存在；`id` 不能为 `nexus-default`；包不能为空。
- **目录导入额外规则**：源目录不能是符号链接，目录树内不能含任何符号链接/非普通文件；按相同大小/条目数/扩展名限制。
- **没被禁止不代表推荐**：`node_modules/`、`.git/`、源映射 `.map`、未压缩大图/视频、Base64 内嵌巨量资源都会让包变大变慢，尽量清理后再交付。

---

## 5. 宿主加载流程与生命周期

1. 宿主启动 → `GET /api/v1/ui-packs/active` 取当前激活包。
2. 宿主显示自己的中性加载遮罩（用 `boot.background` 或默认 `#0b0f14`），创建 iframe：
   - 外部包：`src = entry_url`（形如 `/api/v1/ui-packs/<id>/files/index.html?gen=<generation>`，若 `start_path` 存在且 URL 中无 `#` 则追加 `start_path`，如 `...#/home`）；
   - 沙箱属性：`sandbox="allow-scripts allow-forms allow-popups allow-modals"`（**没有** `allow-same-origin`、`allow-top-navigation`）。
3. 包内 SDK 脚本一执行就向 `window.parent` 发送 `nexus:hello`（协议版本 1），并在未收到 `nexus:init` 时按 300ms / 1000ms / 2500ms 补发；宿主回 `nexus:init`（含 `HostContext`）。**握手超时 15 秒** → SDK 的 `ready()` 以 `NXC-UI_PACK-HOST_TIMEOUT` 拒绝。
4. 宿主在 iframe `load` 后隐藏自己的加载遮罩（不遮挡包的启动动画），并启动**看门狗**：若在 `boot.timeout_ms`（默认 15000ms，范围 1000..120000）内没有收到 `nexus:hello` 或 `nexus:ready`，窗口底部出现非阻塞恢复条（打开 UI 管理器 / 恢复默认界面），**不会**摧毁包的画面。
5. 包渲染自己的启动动画 → 隐藏/移除动画、显示主界面 → 调 `NexusUI.markReady({ title })`（宿主清除看门狗；可重复调用更新标题）。
6. **热切换 / 热重载**：宿主每 1.5 秒（以及窗口 `focus`、可见性变为可见时）轮询 `active`。若 `id` 或 `generation` 变化：旧 iframe 收到 `nexus:deactivate` / `nexus:pack-reload` 后销毁，新包（或新 generation 的同一包）重新按上述流程加载。窗口在管理器里点「激活」「重载」「删除」会立即触发检查。
7. **重载语义**：`POST /api/v1/ui-packs/:id/reload` 令 generation+1；若包是「按本地目录导入」的（有 `source_path`），服务端会重新读取该目录再加载（适合边改边看）；ZIP 包则需重新导入同名 id（id 相同即覆盖，generation+1）。
8. 包内可用 `NexusUI.onDeactivate(cb)` 在 iframe 被销毁前清理定时器/连接（之后 `pending RPC/storage` 会以 `NXC-UI_PACK-DISCONNECTED` 拒绝）。
9. 宿主可随时通过 `NexusUI.reload()`（请求宿主本地刷新当前 iframe，不重启应用）或管理器「重载」重新加载包。状态如需跨重载保留，请用 `NexusUI.storage`。

**HostContext（`NexusUI.ready()` 返回值）字段**

```json
{
  "protocol": 1,
  "pack": { "id": "com.example.x", "name": "X", "version": "1.0.0", "capabilities": ["api","events","storage","notifications","external-links"] },
  "host": { "version": "0.1.0", "locale": "zh-CN", "theme": "dark", "themeTokens": null },
  "generation": 1,
  "entryUrl": "/api/v1/ui-packs/com.example.x/files/index.html?gen=1",
  "startPath": "#/home"
}
```
- `host.theme` 为 `"light"` 或 `"dark"`；`host.themeTokens` 为 `Record<string,string>` 或 `null`（当前宿主为 `null`）。
- `host.locale` 例如 `"zh-CN"`。

---

## 6. SDK 完整参考（`window.NexusUI`）

引入方式（放在入口 HTML 的 `<head>` 或 `<body>` 中，**在调用任何 NexusUI API 之前**）：

```html
<script src="/api/v1/ui-packs/_sdk/nexus-ui.js"></script>
```

SDK 是宿主原样提供的零依赖原生 JS，**无需也不要把 SDK 文件打包进 UI 包**（直接引用上面的绝对路径即可；该路径免令牌、CORS `*`、`Cache-Control: no-store`）。SDK 暴露 `window.NexusUI`，属性：

- `NexusUI.protocol` → `1`
- `NexusUI.version` → `"0.1.0"`
- `NexusUI.NexusUIError` → 错误类（见 §6.1）

### 6.1 错误对象

SDK 抛出的错误是 `NexusUIError`，带 `name === "NexusUIError"`、`code`、`message`。可能出现的 `code`：

| code | 触发场景 |
|---|---|
| `NXC-UI_PACK-HOST_TIMEOUT` | 15 秒内未收到宿主 `nexus:init`（握手超时） |
| `NXC-UI_PACK-BRIDGE_REJECTED` | 宿主桥拒绝请求（非法路径/方法/头、请求体超 2 MiB、响应超 8 MiB、重复 RPC id、响应不可序列化等） |
| `NXC-UI_PACK-NETWORK` | 宿主代发请求时网络/传输失败 |
| `NXC-UI_PACK-TIMEOUT` | SDK 侧等待 `NexusUI.request` 超过 `timeoutMs`（默认 60 秒）；宿主侧也有 60 秒上限，超时回 `NXC-UI_PACK-TIMEOUT` |
| `NXC-UI_PACK-DISCONNECTED` | 请求/存储进行中包被停用或重载，宿主取消在途请求 |
| `NXC-UI_PACK-STORAGE` | 存储操作失败（key 非法/值不可序列化等，SDK 侧多为 `TypeError`） |

> **重要**：`NexusUI.request` / `get` 等方法在 HTTP 4xx/5xx 时**不会抛错**——它们正常 resolve 为 `{ status, body }`（`body` 是解析后的 JSON 或文本）；只有宿主拒绝、网络错误、超时、断开等才 reject 为 `NexusUIError`。请始终检查 `status` 与 `body.error`。

### 6.2 API 一览

| API | 签名 | 说明 |
|---|---|---|
| `ready` | `NexusUI.ready(): Promise<HostContext>` | 等待握手完成，返回上下文（`nexus:init`）。握手前调用其它需要发送消息的 API 会自动排队，握手后按顺序发出。 |
| `markReady` | `NexusUI.markReady(meta?: { title?: string }): void` | 告诉宿主启动完成（清除看门狗）；可选上报窗口标题（≤200 字符）。可多次调用覆盖。 |
| `request` | `NexusUI.request(method, path, options?: { body?: unknown; headers?: Record<string,string>; timeoutMs?: number }): Promise<{ status: number; body: any }>` | 经宿主桥调用后端 REST。`method` ∈ `GET/POST/PATCH/PUT/DELETE`；`path` 见 §6.3；`body` 必须可 JSON 序列化 ≤ 2 MiB；默认 `timeoutMs = 60000`。 |
| `get` | `NexusUI.get(path, options?)` | 等价 `request("GET", path, options)` |
| `post` | `NexusUI.post(path, body?, options?)` | 等价 `request("POST", path, { ...options, body })` |
| `patch` | `NexusUI.patch(path, body?, options?)` | 同上（PATCH） |
| `put` | `NexusUI.put(path, body?, options?)` | 同上（PUT） |
| `del` | `NexusUI.del(path, options?)` | 等价 `request("DELETE", path, options)` |
| `events.subscribe` | `channels: Array<"session"\|"team"\|"mission">, handler: ({ channel, event }) => void): () => void` | 订阅实时事件；可多次调用叠加订阅；返回退订函数（退订最后一个同通道订阅后宿主停止转发该通道）。`handler` 抛错会被 SDK 吞掉，不影响其它监听者。 |
| `events.on` | `NexusUI.events.on(channel, handler): () => void` | 单通道订阅的便捷封装。 |
| `storage.get` | `NexusUI.storage.get(key: string, fallback?: any): Promise<any>` | 读取包级存储；不存在返回 `fallback`（`undefined` 即 `fallback`）。`key` 必须是非空字符串。 |
| `storage.set` | `NexusUI.storage.set(key: string, value: any): Promise<void>` | 写入；`value` 必须可 `JSON.stringify`（函数/`undefined`/循环引用会被拒绝）。 |
| `storage.remove` | `NexusUI.storage.remove(key: string): Promise<void>` | 删除单键。 |
| `storage.clear` | `NexusUI.storage.clear(): Promise<void>` | 清空**本包**所有键（不影响其它包）。 |
| `openManager` | `NexusUI.openManager(): void` | 请宿主打开 UI 包管理器覆盖层。 |
| `reload` | `NexusUI.reload(): void` | 请宿主本地刷新当前包 iframe（不重启应用）。 |
| `setTitle` | `NexusUI.setTitle(title: string): void` | 设置窗口标题（≤200 字符，超出忽略）。 |
| `notify` | `NexusUI.notify(title: string, body?: string): void` | 请求系统通知：`title` 必填 ≤200 字符，`body` 可选 ≤1000 字符；宿主代理浏览器 `Notification`，不可用/未授权时静默忽略（可能弹出权限请求）。 |
| `openExternal` | `NexusUI.openExternal(url: string): void` | 打开外部链接；仅 `http:`/`https:` 且 ≤4000 字符，否则宿主忽略并记日志。 |
| `log` | `NexusUI.log(level, ...args): void` | level ∈ `"debug"\|"info"\|"warn"\|"error"`（其它值按 `info`）；拼成一条 ≤2000 字符的日志发到宿主控制台（前缀 `[ui-pack <id>]`）。 |
| `onTheme` | `NexusUI.onTheme((theme: "light"\|"dark", tokens: Record<string,string>\|null) => void): () => void` | 监听主题变化；返回取消函数。 |
| `onLocale` | `NexusUI.onLocale((locale: string) => void): () => void` | 监听语言变化；返回取消函数。 |
| `onDeactivate` | `NexusUI.onDeactivate((msg) => void): () => void` | 包即将被停用/重载/切换或收到 `nexus:pack-reload` 时回调；返回取消函数。 |
| `getContext` | `NexusUI.getContext(): HostContext \| null` | 同步获取最近一次握手上下文（未握手为 `null`）。 |

- `onTheme` / `onLocale` / `onDeactivate` 的注册函数在 `window.NexusUI` 加载后即可调用（无需先 `await ready()`）。
- 所有同步 API（`openManager`/`reload`/`setTitle`/`notify`/`openExternal`/`log`/`markReady`）在握手完成前调用会被 SDK 排队，握手后自动发出。
- 重复加载 SDK 脚本是安全的（`if (window.NexusUI) return;`）。

### 6.3 `request` 的路径、方法、请求头与上限（宿主桥会逐条校验）

- `method` 只允许 `GET`、`POST`、`PATCH`、`PUT`、`DELETE`（大写；其它一律拒绝）。
- `path` 规则：
  - 必须以 `/api/v1/` 开头（如 `/api/v1/sessions`、`/api/v1/sessions?include_mission=1`，允许带 query）；
  - 不得包含 `..`、编码的点 `%2e`（不区分大小写）、反斜杠 `\`、`#`、ASCII 控制字符（`\u0000-\u001f`、`\u007f`）；
  - **不得以 `/api/v1/ui-packs` 开头**（包不能管理、枚举或直接拉取 UI 包端点；请用 `NexusUI.openManager()`）。
- `headers`（可选）：普通对象；名称必须匹配 `^[A-Za-z0-9!#$%&'*+.^_`|~-]+$` 且 ≤200 字符；值必须是字符串 ≤2000 字符且不含控制字符；**禁止透传 `Authorization` 与 `Cookie`**（大小写不敏感，出现即拒绝）；`Content-Type` 由宿主按 JSON 自动设置，一般无需自定义头。
- `id`/在途限制（SDK 自动生成，无需关心，仅供手写协议者参考）：`rpc id` 1–120 字符且同一时刻不能重复；同一 id 在途重复会被拒绝。
- 请求体：`JSON.stringify(body).length ≤ 2 * 1024 * 1024`（2 MiB）；响应体 JSON 文本 `≤ 8 * 1024 * 1024`（8 MiB），超出由宿主回 `NXC-UI_PACK-BRIDGE_REJECTED`（"响应过大（超过 8 MiB 上限）"）。
- 超时：宿主 60 秒强制超时（回 `NXC-UI_PACK-TIMEOUT`）；SDK 默认 60 秒（可通过 `options.timeoutMs` 调整，但宿主仍会在 60 秒截止）。
- 存储 key：1–200 字符；value 可 JSON 序列化；宿主用 localStorage 命名空间 `nexuscore.uipack.<packId>.<key>` 保存（包不可直接访问关键存储，一律经 `NexusUI.storage`；值实际占用受浏览器 localStorage 配额限制，建议只存小偏好/缓存，不要存大列表或正文）。

---

## 7. 原始 `postMessage` 协议（Protocol 1，仅在不使用 SDK 时需要）

若你坚持手写桥（不推荐，除非使用非浏览器运行时/特殊框架），消息都是可结构化克隆的普通对象（JSON 兼容），经 `window.parent.postMessage(msg, "*")` 发送。宿主只接受 `event.source === iframe.contentWindow` 且 `source === "nexus-pack"` 的消息；包只接受 `event.source === window.parent` 且 `data.source === "nexus-host"` 的消息。

### 7.1 包 → 宿主

| `type` | 载荷字段 | 说明 |
|---|---|---|
| `nexus:hello` | `{ source:"nexus-pack", type:"nexus:hello", protocol:1 }` | 请求握手（协议必须为 `1`） |
| `nexus:ready` | `{ source:"nexus-pack", type:"nexus:ready", app?: { title?: string } }` | 启动完成 |
| `nexus:rpc` | `{ source:"nexus-pack", type:"nexus:rpc", id, method, path, body?, headers? }` | REST 代理 |
| `nexus:subscribe` | `{ source:"nexus-pack", type:"nexus:subscribe", channels: string[] }` | **全量覆盖**当前订阅通道（`[]` 取消全部；未知通道导致整条消息被忽略） |
| `nexus:storage` | `{ source:"nexus-pack", type:"nexus:storage", id, op:"get"\|"set"\|"remove"\|"clear", key?, value? }` | `key` 对 get/set/remove 必填（1..200 字符）；`value` 仅 set 用 |
| `nexus:set-title` | `{ source:"nexus-pack", type:"nexus:set-title", title }` | ≤200 字符 |
| `nexus:open-manager` | `{ source:"nexus-pack", type:"nexus:open-manager" }` | 打开管理器 |
| `nexus:reload` | `{ source:"nexus-pack", type:"nexus:reload" }` | 本地刷新当前包 iframe |
| `nexus:notify` | `{ source:"nexus-pack", type:"nexus:notify", title, body? }` | title 1..200、body ≤1000 字符串 |
| `nexus:open-external` | `{ source:"nexus-pack", type:"nexus:open-external", url }` | 仅 http/https、≤4000 字符 |
| `nexus:log` | `{ source:"nexus-pack", type:"nexus:log", level, message }` | level 默认 `info`；message 字符串 ≤2000 字符 |

### 7.2 宿主 → 包

| `type` | 载荷 | 说明 |
|---|---|---|
| `nexus:init` | `{ source:"nexus-host", type:"nexus:init", protocol:1, context: HostContext }` | 对 `nexus:hello` 的响应（每次 hello 都回） |
| `nexus:rpc:result` | `{ source:"nexus-host", type:"nexus:rpc:result", id, ok:true, status, body }` 或 `{ ..., id, ok:false, error:{ code, message } }` | HTTP 4xx/5xx 仍为 `ok:true` + 实际 `status/body` |
| `nexus:event` | `{ source:"nexus-host", type:"nexus:event", channel:"session"\|"team"\|"mission", event }` | 仅转发已订阅通道；`ready` 状态之后才发 |
| `nexus:storage:result` | `{ source:"nexus-host", type:"nexus:storage:result", id, ok:true, value? }` 或 `{ ..., id, ok:false, error:{ code, message } }` | 对应 `nexus:storage` |
| `nexus:theme` | `{ source:"nexus-host", type:"nexus:theme", theme:"light"\|"dark", tokens }` | 主题变化（tokens 可为 null） |
| `nexus:locale` | `{ source:"nexus-host", type:"nexus:locale", locale }` | 语言变化 |
| `nexus:pack-reload` | `{ source:"nexus-host", type:"nexus:pack-reload", generation }` | 宿主即将/已经重载（SDK 会同时触发 `onDeactivate` 回调并拒绝在途请求） |
| `nexus:deactivate` | `{ source:"nexus-host", type:"nexus:deactivate" }` | 即将卸载/切换（iframe 随后销毁） |

宿主会忽略未知 `type`；不是 `nexus-host` 来源或不是当前 iframe 发来的消息一律忽略。`nexus:rpc` 的 `id` 必须是 1..120 字符且同一时刻不重复（重复会立刻收到 `BRIDGE_REJECTED`）；宿主对响应体超 8 MiB 或不可 JSON 序列化也会回 `ok:false`。

---

## 8. 后端 REST API 速查（通过 `NexusUI` 调用）

### 8.0 通用约定

- 所有路径以 `/api/v1/` 开头；宿主代理时自动附加 `Authorization: Bearer <token>`（包永远看不到令牌），并设置 JSON `Content-Type`。
- 成功响应直接是业务 JSON（不包一层 data）；错误响应统一信封：

```json
{ "error": { "code": "NXC-...", "message": "可读中文说明", "hint": "可选建议或 null", "details": {} } }
```

- 列表/分页：多数列表返回 `{ items: [...] }` 或具名数组（如 `{ sessions: [...] }`、`{ missions: [...] }`、`{ teams: [...] }`、`{ notifications: [...] }`、`{ events: [...] }`）；事件分页返回 `{ events, last_seq, head_seq, has_more }`。
- 时间均为 ISO 8601 字符串（UTC，如 `2026-12-20T02:00:00.000Z`）；id 为字符串（多数 UUID/前缀串，不要依赖格式，只当不透明 string）。
- 常见 HTTP 状态：200/201/202 成功；400 校验失败（`NXC-VALIDATION-INVALID_REQUEST` 等）；401 缺少/错误令牌（经桥不会出现，除非宿主自身未认证）；403 权限不足；404 资源不存在；409 冲突/状态不允许（如流程状态不对、版本冲突）。
- 路径参数请用 `encodeURIComponent` 拼接；query 字符串请用 `URLSearchParams` 构造。
- **`/api/v1/ui-packs/**` 一律不可经桥调用**（会被宿主拒绝）。

### 8.1 常用端点分组

#### 健康 / 运行时 / 执行器

| 方法与路径 | 说明 / 响应要点 |
|---|---|
| `GET /api/v1/health` | `{ status:"ok", api_version, server_version, server_time }` |
| `GET /api/v1/runtime` | 运行时信息 `{ name:"nexuscore-runtime", server_version, api_version, adapter_protocol_version, pid, host, port, started_at, ws_path:"/ws" }` |
| `GET /api/v1/harnesses` | `{ harnesses: HarnessDescriptor[] }`；描述符字段：`id, name, description, installed, version, auth_state, availability, unavailable_reason, capabilities, models` |
| `GET /api/v1/harnesses/:id/models` | 该执行器的模型列表（字段以响应为准：通常 `{ harness_id, models: [...] }`） |

#### 会话（普通会话；默认不返回使命内部会话）

| 方法与路径 | 请求体 / 查询 | 响应要点 |
|---|---|---|
| `GET /api/v1/sessions` | 可选 `?include_mission=1` 才包含使命内部会话 | `{ sessions: SessionView[] }` |
| `POST /api/v1/sessions` | `{ harness: string（必填）, title?, model?, effort?, permission_mode?, workspace_path?, harness_slot?, harness_profile? }` | 201 `{ session }` |
| `GET /api/v1/sessions/:id` | — | `{ session }` |
| `PATCH /api/v1/sessions/:id` | 可改字段（标题/模型/effort/permission_mode 等，至少一项） | `{ session }` |
| `POST /api/v1/sessions/:id/messages` | `{ text: string }` | 202 `{ ... }`（异步开始一轮执行；事件经 `session` 通道推送） |
| `POST /api/v1/sessions/:id/cancel` | 无/`{}` | 202 `{ ... }` |
| `GET /api/v1/events` | 查询 `after_seq`（≥0，默认 0）、`limit`（1..1000）、可选 `session_id` | `{ events, last_seq, head_seq, has_more }`（轮询/恢复用） |
| `GET /api/v1/sessions/:id/memory-settings` | — | `{ settings: { session_id, mode: "default"\|"read_only"\|"disabled", extract_enabled: boolean, updated_at } }` |
| `PATCH /api/v1/sessions/:id/memory-settings` | `{ mode?, extract_enabled? }`（至少一项，严格无其它字段） | `{ settings }`（`read_only`=本次不读取；`disabled`=完全无记忆；`extract_enabled:false`=本次不生成） |
| `GET /api/v1/sessions/:id/memory-injection` | 可选 `?mode=` 覆盖 | 当前会话记忆注入预览（`memory_enabled`、`read_only`、`degradation_labels`、`index_text`、`token_estimate` 等） |

`SessionView` 字段：`id, title, harness, harness_locked, harness_session_id, harness_slot, harness_profile, model, effort, permission_mode, workspace_path, status, adapter_protocol_version, created_at, updated_at, last_seq, mission_id`。

#### 使命（持续思考模式）

| 方法与路径 | 请求体 / 查询 | 响应要点 |
|---|---|---|
| `POST /api/v1/missions` | `{ title(必填), purpose(必填), objective(必填), metrics?, deadline?, review_interval?, scope?, non_goals?, resource_refs?, wake_policy?, completion_policy?, decision_authority?, behavior_tendency?, resource_strategy? }` | 201 `{ mission, agents, schedules, active_cycle, latest_cycle }`（MissionDetail） |
| `GET /api/v1/missions` | `?status=&limit=` | `{ missions: Mission[] }` |
| `GET /api/v1/missions/:id` | — | MissionDetail：`{ mission, agents, schedules, active_cycle, latest_cycle }` |
| `PATCH /api/v1/missions/:id/contract` | `{ base_version, contract, change_summary?, approved_by? }` | 修订契约（版本冲突 409） |
| `POST /api/v1/missions/:id/start` | `{ reason? }`（可空对象） | 启动（MissionDetail/响应） |
| `POST /api/v1/missions/:id/wake` | `{ reason?, client_request_id? }` | 202 唤醒响应 |
| `POST /api/v1/missions/:id/pause` / `resume` / `stop` | `{ reason? }` | 动作响应 |
| `GET /api/v1/missions/:id/events` | `?after_seq=&limit=`（limit 1..500） | `{ events, last_seq, head_seq, has_more }` |
| `GET /api/v1/missions/:id/insights` | — | `{ insights: MissionInsights }`（周期/任务计数、预算摘要、记忆条目数、审查运行/发现数、待处理决策数、最近周期摘要） |
| `POST /api/v1/missions/:id/policy/evaluate` | 请求体按策略上下文（可选 actor/context） | 策略评估结果 |
| `GET /api/v1/missions/:id/decisions` | `?status=`（`proposed/pending/approved/rejected/deferred/expired/canceled/executed`） | `{ decisions: Decision[] }` |
| `POST /api/v1/missions/:id/decisions` | `{ kind: "approval"\|"budget_increase"\|"contract_change"\|"policy_change"\|"release"\|"other", title(必填), background?, why_now?, options?: [{id,label,description?,estimated_impact?}], recommended_option_id?, risks?, reversibility?: "reversible"\|"partial"\|"irreversible"\|"unknown", cost_impact_tokens?, requested_by_agent_id?, expires_at? }` | 201 `{ decision }`（初始 `status:"pending"`） |
| `POST /api/v1/missions/:id/decisions/:decisionId/respond` | `{ response: "approve"\|"reject"\|"defer"\|"request_more_info"\|"modify", option_id?, conditions?, base_version? }` | `{ decision }`（批准→`approved` 等） |
| `GET /api/v1/missions/:id/budget` | — | `{ ...missionBudgetView }` 或直接视图（字段：`mission_id, strategy, pool, current_period, hard_limit_tokens, soft_limit_tokens, used_tokens, reserved_tokens, available_tokens, soft_limit_reached, hard_limit_reached, granted_extra_tokens, unknown_usage_tokens, global_pool, updated_at`；`frontier` 时 `hard_limit_tokens/available_tokens` 为 `null`） |
| `PATCH /api/v1/missions/:id/budget` | 按 `patchMissionBudgetBodySchema`（严格字段） | 更新后的预算视图 |
| `POST /api/v1/missions/:id/budget/increase` | `{ amount_tokens: 正整数, reason: string }` | 发起增额申请（生成决策/事件） |
| `POST /api/v1/missions/:id/fresh-eyes/run` | `{ harness_id?, model?, effort?, workspace_path? }` | 201 审查运行准备结果 |
| `POST /api/v1/missions/:id/fresh-eyes/:reviewRunId/report` | `{ summary, findings: [...] }` | 记录审查报告 |
| `GET /api/v1/missions/:id/fresh-eyes` | — | `{ review_runs: ReviewRun[] }` |
| `GET /api/v1/missions/:id/fresh-eyes/:reviewRunId/findings` | — | `{ findings: ReviewFinding[] }` |
| `POST /api/v1/missions/:id/fresh-eyes/:reviewRunId/findings/:findingId/disposition` | `{ disposition, disposition_reason?, sediment_to_memory? }` | 处置 finding（可选沉淀到使命记忆） |

`Mission` 字段：`id, owner_id, title, status, current_version, contract, lead_agent_id, team_id, next_wake_at, created_at, updated_at, archived_at`。
`MissionStatus`：`draft, ready, running, sleeping, waiting_approval, budget_blocked, recovering, paused, completed, archived`。
`Decision` 字段：`id, mission_id, cycle_id, kind, version, title, status, background, why_now, options, recommended_option_id, risks, reversibility, cost_impact_tokens, requested_by_agent_id, expires_at, created_at, updated_at, resolved_at`。
`Agent` 字段：`id, mission_id, role, name, status, behavior_tendency, memory_scope, current_binding_id, created_at, updated_at`。
`GET /api/v1/agents/:id` → `{ agent, binding?, ... }`（详情）；`PATCH /api/v1/agents/:id/binding`；`POST /api/v1/agents/:agentId/derive`（`{ mission_id, name, behavior_tendency?, memory_scope?, inherit_entry_ids?, note? }` → 201 `{ agent, inheritance }`，派生成员默认 `status:"suspended"`）与 `POST /api/v1/agents/:agentId/activate`（显式启用）。

#### 团队、成员、任务、消息与预算

| 方法与路径 | 请求体 / 说明 |
|---|---|
| `GET /api/v1/teams` | `{ teams: Team[] }`；可选 `?parent_session_id=` 过滤 |
| `POST /api/v1/teams` | `{ name, parent_session_id, lead: { name, harness_id, ... }, members: [{ name, harness_id, ... }], max_messages? }` → 201 `{ team, members }` |
| `GET /api/v1/teams/:id` | `{ team, members, tasks }` |
| `POST /api/v1/teams/:id/pause` / `resume` / `archive` | `{ team }` |
| `POST /api/v1/teams/:id/members` | 新增成员（`{ name, harness_id, ... }`，严格字段按校验）→ 201 |
| `GET /api/v1/teams/:id/members/:mid` | 成员详情 |
| `PATCH /api/v1/teams/:id/members/:mid` | 修改成员（model/effort 等） |
| `POST .../members/:mid/pause` / `resume` / `reset` | 成员控制 |
| `GET .../members/:mid/inbox`；`POST .../inbox/repair` | 成员信箱查看/修复 |
| `GET/POST /api/v1/teams/:id/tasks` | 任务列表/创建：`{ title, description?, acceptance?, assignee_member_id?, priority?, depends_on?, writable_scope?, max_attempts?, artifacts?, auto_dispatch? }` |
| `GET/PATCH /api/v1/teams/:id/tasks/:tid` | 任务详情/更新（PATCH 字段按校验） |
| `POST /api/v1/teams/:id/tasks/:tid/cancel` | 取消任务 |
| `GET /api/v1/teams/:id/tasks/:tid/attempts` | 尝试列表 |
| `POST /api/v1/teams/:id/tasks/:tid/reassign` | 改派（`{ member_id, reason? }` 等） |
| `POST /api/v1/teams/:id/tasks/:tid/isolations`；`POST .../merge`；`POST .../rollback` | 并行写入隔离（创建/合并/回滚） |
| `POST /api/v1/teams/:id/messages` | 发送团队消息：`{ from_member_id, kind, body, to_member_id?, ... }` |
| `GET /api/v1/teams/:id/events` | 团队事件分页（`after_seq`/`limit`） |
| `GET/PATCH /api/v1/teams/:id/policy` | 团队策略查看/修改 |
| `GET/PATCH /api/v1/teams/:id/budget` | 团队预算：字段 `team_id, hard_cap_tokens, soft_cap_tokens, unknown_reserve_tokens, used_tokens, reserved_tokens, available_tokens, soft_limit_reached, hard_limit_reached, members[], updated_at`；PATCH 支持 `hard_cap_tokens?/soft_cap_tokens?/unknown_reserve_tokens?/member_caps?`（至少一项） |
| `GET /api/v1/teams/:id/budget/reservations` | `?status=reserved\|settled\|released&limit=1..500` → `{ reservations: [...] }` |
| `POST /api/v1/dispatch/recommend` | 派单推荐（请求体按校验） |

`Team`：`id, name, parent_session_id, status, lead_member_id, max_messages, created_at, updated_at`。
`TeamMember`：`id, team_id, name, role, harness_id, harness_slot, harness_profile, model, effort, permission_mode, writable_scope, status, session_id, last_error, created_at, updated_at`。
`TeamTask`：`id, team_id, title, description, acceptance, assignee_member_id, status, priority, depends_on, writable_scope, artifacts, max_attempts, attempt_count, result_summary, created_by_member_id, created_at, updated_at, started_at, ended_at, auto_dispatch, dispatch`。

#### 能力画像与隔离

- `GET /api/v1/profiles?harness_id=&include_observed=` → `{ profiles: CapabilityProfile[] }`；`POST /api/v1/profiles`（`{ harness_id, harness_slot?, harness_profile?, provider?, model?, effort?, label, subjective }`）；`PATCH /api/v1/profiles/:id`（`label?/ratings?/strengths?/weaknesses?/best_for?/notes?/flagship?` 至少一项）；`POST /api/v1/profiles/:id/reset`。
- `CapabilityProfile`：`id, key, harness_id, harness_slot, harness_profile, provider, model, effort, label, subjective{ ratings{quality,speed,cost}, strengths[], weaknesses[], best_for[], notes, flagship }, observed{ sample_count, success_count, failure_count, avg_tokens, p90_tokens, avg_duration_ms, avg_tool_calls, retries, last_used_at, versions[], updated_at }, source, user_overridden, created_at, updated_at`。

#### 统一记忆（NexusMemory）

| 方法与路径 | 请求 / 查询 | 响应 |
|---|---|---|
| `GET /api/v1/memory/scopes` | — | `{ scopes: MemoryScope[] }`（含默认 `scope_user_default`） |
| `POST /api/v1/memory/scopes` | `{ kind, owner, name, access_policy }` | 201 scope |
| `GET /api/v1/memory/scopes/:scopeId/grants` | — | `{ grants: [{ id, scope_id, principal_kind, principal_id, can_read, can_write, can_forget, ... }] }` |
| `POST /api/v1/memory/scopes/:scopeId/grants` | `{ principal_kind: "owner"\|"session"\|"agent"\|"team"\|"mission", principal_id, can_read, can_write, can_forget }` | 授权结果 |
| `GET /api/v1/memory/scopes/:scopeId/index` | 可选 `?max_tokens=` | MemoryIndex：`{ scope_id, kind, content, truncated, token_estimate, entry_count, generated_at }` |
| `GET /api/v1/memory/scopes/:scopeId/entries` | 可选过滤参数 | 条目列表 |
| `POST /api/v1/memory/scopes/:scopeId/entries` | `{ scope_id(必须与路径一致), type: "user"\|"feedback"\|"project"\|"reference", title, summary?, body_md, tags?, source_refs?, confidence?, expires_at?, experience?, idempotency_key?, change_reason? }` | 201 upsert 结果 |
| `GET /api/v1/memory/scopes/:scopeId/entries/:entryId` | 可选 `?revisions=1` | 条目详情（含 revisions） |
| `PATCH /api/v1/memory/scopes/:scopeId/entries/:entryId` | `{ expected_revision, title?, summary?, body_md?, type?, tags?, source_refs?, confidence?, verified_at?, expires_at?, experience?, status?, change_reason?, idempotency_key? }`（至少一个非 expected_revision 字段） | upsert 结果（乐观锁冲突 409） |
| `POST /api/v1/memory/scopes/:scopeId/entries/:entryId/forget` | `{ mode: "archive"\|"delete", reason }` 等（按校验） | 遗忘结果 |
| `GET /api/v1/memory/scopes/:scopeId/export` | — | `{ schema_version: 1, exported_at, scope, entries: MemoryEntry[] }` |
| `POST /api/v1/memory/import` | `{ target_scope_id, entries: [可写字段条目 ≤500] }` | `{ created, updated, skipped, entries }`（逐条容错，敏感/冲突计入 skipped） |
| `GET /api/v1/memory/scopes/:scopeId/rule-proposals` | — | `{ proposals: MemoryRuleProposal[] }` |
| `POST /api/v1/memory/rule-proposals/:proposalId/respond` | `{ decision: "approve"\|"reject" }` | `{ proposal }` |
| `POST /api/v1/memory/tools/:tool` | `tool ∈ nexus_memory.index\|nexus_memory.search\|nexus_memory.read\|nexus_memory.upsert\|nexus_memory.forget\|nexus_memory.propose_rule`；请求体按工具参数（可选 `x-nexus-session-id`/`x-nexus-reviewer-id` 头） | 工具结果；**搜索最常用**：`POST /api/v1/memory/tools/nexus_memory.search` body `{ scope_id, query, limit? }` |
| `POST /api/v1/memory/legacy/scan` | `{ paths: string[] }` | `{ candidates, scanned_files, skipped }`（只读扫描本机旧记忆/规则候选） |
| `POST /api/v1/memory/legacy/import` | `{ scope_id, items: [...] }` | 导入结果 |
| `GET/PATCH /api/v1/memory/automation/settings` | 读取 / 部分更新（`extract_enabled?/dream_enabled?/dream_min_interval_hours?/dream_min_sessions?/extract_harness?/extract_model?/dream_harness?/dream_model?/extract_reserve_tokens?/dream_reserve_tokens?` 等至少一项） | `{ settings: MemoryAutomationSettings }`（含 `extract_enabled, dream_enabled, dream_min_interval_hours, dream_min_sessions, dream_paused_scopes, ...`） |
| `GET /api/v1/memory/automation/jobs` | `?kind=&status=&scope_id=&limit=` | 后台任务列表 |
| `POST /api/v1/memory/scopes/:scopeId/dreams` | `{ reason? }` | 202 `{ dream_run }`（手跑整理） |
| `GET /api/v1/memory/scopes/:scopeId/dreams` | `?limit=1..100`（默认 20） | 整理运行列表 |
| `GET /api/v1/memory/dreams/:dreamId` | — | `{ dream_run }` |
| `POST /api/v1/memory/dreams/:dreamId/cancel` / `rollback` | `{}` | `{ dream_run }`（取消/回滚） |

`MemoryScope`：`id, kind, owner, name, access_policy, created_at, updated_at`。
`MemoryEntry`（`nxmEntrySchema`）：`id, scope_id, type, title, summary, body_md, status, revision, tags, source_refs, confidence, verified_at, expires_at, experience, created_at, updated_at`。
`ReviewRun`：`id, mission_id, cycle_id, reviewer_agent_id, reviewer_session_id, harness_id, model, status, isolation, report_artifact_id, report_summary, started_at, ended_at, created_at`。
`ReviewFinding`：`id, review_run_id, mission_id, finding_no, title, category, severity, observation, evidence, impact, suggestion, estimated_cost, confidence, disposition, disposition_reason, created_at, updated_at`。

#### 通知中心（软件内通知，D-046 ①）

- `GET /api/v1/notifications?unread=1&mission_id=&limit=1..200` → `{ notifications: NotificationView[], unread_count }`
- `POST /api/v1/notifications/:id/read` → `{ notification }`
- `POST /api/v1/notifications/read-all` → `{ updated: number }`
- `NotificationView`：`id, mission_id, kind, target, payload, status("pending"\|"sent"\|"read"\|"failed"), attempts, created_at, updated_at, sent_at`；常见 `kind`：`decision.requested`、`budget.exhausted`、`budget.increase_requested`、`mission.completed`、`review.completed`。

#### 改进提案 / 安装中心 / 备份 / 画像与其它

- 改进提案：`POST /api/v1/improvement-proposals`（`{ mission_id?, agent_id?, layer: "skill"\|"workflow"\|"plugin"\|"system", title, rationale, proposal: object }`）→ 201 `{ proposal }`；`GET /api/v1/improvement-proposals?status=&mission_id=&layer=&limit=` → `{ proposals }`；`POST /api/v1/improvement-proposals/:proposalId/respond`（`{ decision: "approve"\|"reject", note? }`）→ `{ proposal }`（仅记录审批，不自动应用）。
- 安装中心：`GET /api/v1/install/overview` → `{ harnesses: InstallOverviewItem[], onboarding: { first_run, dismissed } }`；`GET /api/v1/onboarding`；`POST /api/v1/onboarding/dismiss`；`GET /api/v1/install/catalog/:harness/versions` → `{ harness_id, package, dist_tags, versions }`；`POST /api/v1/install/jobs`（`{ harness, version, slot_id? }`）→ 202 `{ job }`；`GET /api/v1/install/jobs` → `{ jobs }`；`GET /api/v1/install/jobs/:id` → `{ job }`；`POST /api/v1/install/jobs/:id/cancel` → `{ job }`；`GET /api/v1/slots?harness=` → `{ slots: SlotInfo[] }`；`DELETE /api/v1/slots/:harness/:id`（body `{ purge?: boolean }`）。
- 备份中心：`GET /api/v1/backup/presets` → `{ builtin: [{ id, label, categories }], user: UserBackupPreset[] }`；`POST /api/v1/backup/presets`（`{ id?, name, categories }`）；`DELETE /api/v1/backup/presets/:id`；`GET /api/v1/backups` → `{ backups: BackupSummary[] }`；`POST /api/v1/backups`（`{ scope: { mode:"all" } | { mode:"harnesses", harnesses:[...] }, preset: "settings"\|"standard"\|"full"\|"custom", custom_categories?, user_preset_id?, include_sessions?, password? }`）→ 202 `{ job }`；`GET /api/v1/backups/:id` → `{ backup }`；`DELETE /api/v1/backups/:id`；`GET /api/v1/backups/:id/export`（二进制下载，经桥不适用——桥只回 JSON；导出请让用户用管理器/宿主界面）；`POST /api/v1/backups/import`（`{ path }`）；`POST /api/v1/backups/:id/restore/preview`（`{ password? }`）→ RestorePreview；`POST /api/v1/backups/:id/restore`（`{ password?, confirm: true }`）→ 202 `{ job }`；`GET /api/v1/backup/jobs` → `{ jobs }`；`GET /api/v1/backup/jobs/:id` → `{ job }`。

> 说明：本手册的端点为 NexusCore 0.1.0 实际注册集合的常用部分（完整契约以 `UI_PACK_SPEC.md` §9 与宿主运行时为准）；对于表中未展开全部字段的写操作，如果响应是 400，请读取 `error.message`/`error.hint` 与 `details.issues`，按其提示修正请求体。**不要猜测未列出的字段**；保持请求体精简、只传需要的字段。`GET /api/v1/backups/:id/export` 返回二进制归档（`DELETE /api/v1/slots/:harness/:id` 等路径按其校验为准）；桥拒绝 `/api/v1/ui-packs` 自身。**经桥主要拿到 JSON 响应；二进制下载类端点返回的不是 JSON，不建议在包内调用。**

---

## 9. 实时事件（`NexusUI.events`）

- 通道只有 3 个：`"session"`、`"team"`、`"mission"`。
- 订阅：`const off = NexusUI.events.subscribe(["session"], ({ channel, event }) => { ... })`；`off()` 退订；页面卸载/停用时 SDK 会自然失效，无需特意退订，但建议在 `pagehide` 或 `onDeactivate` 里清理定时器。
- 宿主只在包已握手（`ready`）后转发；`subscribe` 发出的通道集合**全量覆盖**（SDK 内部根据所有活跃 handler 聚合后自动重发 `nexus:subscribe`）。
- 事件对象就是后端推送帧：
  - `session`：`{ seq, type, session_id, ... }` 等（如 `turn.completed`、`item.text.delta`、`item.tool_call`、`turn.failed` 等；`turn.completed` 常带 `turn_id`；完整类型以实际事件为准，建议对未知 `type` 宽容忽略）；
  - `team`：团队事件 `{ id, team_id, seq?, type, ... }`，`type` 枚举：`team.created, team.updated, team.paused, team.resumed, team.archived, team.limit, member.created, member.updated, member.status, task.created, task.updated, task.status, attempt.created, attempt.status, message.created, delivery.updated, mailbox.quarantined, mailbox.repaired, dispatch.assigned, dispatch.blocked, dispatch.reassigned, team.budget, isolation.created, isolation.updated, isolation.merged, isolation.conflict, isolation.rolled_back`；
  - `mission`：使命事件 `{ id, mission_id, seq, type, data, created_at }`，`type` 枚举：`mission.created, mission.contract_updated, mission.started, mission.paused, mission.resumed, mission.stopped, mission.completed, mission.archived, cycle.started, cycle.completed, cycle.failed, cycle.cancelled, cycle.checkpointed, wake.scheduled, wake.triggered, wake.skipped, task.assigned, review.started, review.completed, decision.requested, decision.responded, budget.reserved, budget.settled, budget.exhausted, budget.increase_requested, budget.increase_granted, memory.updated, policy.updated, schedule.created, recovery.started, recovery.completed, policy.denied`。
- 事件可能乱序/重复（重连重放），请以 `seq`/id 去重并在收到事件后按需重新拉取列表做最终一致性；**不要把事件当作唯一数据源**。

---

## 10. 启动动画、路由、状态与性能实践

- **握手早于一切**：入口 HTML 中先放 `<script src="/api/v1/ui-packs/_sdk/nexus-ui.js"></script>`，业务脚本用 `<script type="module">`；顶层 `const ctx = await NexusUI.ready()` 再启动。若 SDK 握手失败（`catch` 到错误），在你自己的启动画面里显示可读错误信息（不要白屏），例如「与 NexusCore 握手失败：…（请确认在 NexusCore UI Host 中运行）」。
- **启动动画**：先渲染全屏 Splash（纯 CSS 动画最稳，尊重 `prefers-reduced-motion`：减少动效时直接跳过等待）；可并行预取 `NexusUI.storage` / 少量 `NexusUI.get`；动画完成后隐藏/移除 Splash、显示主界面，调用 `NexusUI.markReady({ title: "..." })`。**务必在 `boot.timeout_ms` 内发出 `nexus:hello`**（SDK 脚本加载即发，一般不会超时；除非你的入口脚本阻塞主线程过久或把 SDK 放到异步加载之后）。
- **路由**：推荐 hash 路由（`#/home`、`#/sessions/:id`），无服务器回退问题；`manifest.start_path` 设为默认 hash；监听 `hashchange`。宿主 URL 形如 `/api/v1/ui-packs/<id>/files/index.html?gen=3#/home`，`location.hash` 由你的包解析。
- **整框架**：宿主不提供任何顶栏/侧栏/CSS 变量/字体，全屏由你掌控；做一个响应式布局（窗口最小约 960×640，实际可大可小）；窗口缩放用 CSS Grid/Flex/媒体查询自适应。
- **动态加载**：原生 `import("./views/xxx.js")`；使用构建工具时把资源 `base` 设为 `./`（相对），代码分割 chunk 都用相对导入；**不要**在产物中保留 `/src/...`、`http://localhost:5173` 等开发路径；不要依赖外部 CDN（离线/内网环境会失败）。
- **沙箱注意**：
  - 外部包的 origin 是**不透明源**（`window.origin === "null"`）：`localStorage`/`sessionStorage`/`indexedDB` 访问会抛 `SecurityError`；Cookie 不可用；`fetch` 同源相对路径也不会带令牌。**统一用 `NexusUI.storage` 与 `NexusUI.request`**。
  - iframe 允许：脚本、表单、弹窗（`window.open`/`alert`/`confirm` 可用）、模态；不允许：同源、顶部导航。
  - 若需在独立浏览器标签页里自测 UI（无宿主），请为 `window.NexusUI` 写一个 mock（见 §13.3）或检测 `window.parent === window` 时进入「演示模式」。
- **性能**：首屏只渲染必要骨架；重列表用分页（`limit`）与虚拟滚动；大 JSON 避免频繁全量拉取；事件触发刷新要节流/合并；资源体积尽量小（总包 ≤100 MiB，尽量 < 10 MiB）；图片/字体用压缩格式（`woff2`/`webp`/`avif`）。
- **清理**：定时器/事件订阅/轮询在 `onDeactivate` 或 `pagehide` 清理；`onDeactivate` 后不要再发起新请求（包即将销毁）。

---

## 11. 构建与打包指南

- **不用框架**：直接把手写 HTML/CSS/JS（ES Modules）放入目录即可交付，无需构建步骤。
- **用 Vite / Rollup / Webpack / esbuild 等**：
  - Vite：`export default { base: "./", build: { outDir: "dist", assetsDir: "assets", target: "es2022" } }`；把 `nexus-ui-pack.json` 与 `icon.svg` 放在 `public/`（会被复制到 dist 根）或构建后手动复制进 dist；入口 HTML 放在 `dist/index.html`；
  - 资源引用保持相对（`./assets/...`）；若产物 HTML 生成了 `<script type="module" crossorigin src="/assets/...">` 这种绝对路径，请把 `base` 设为 `"./"` 重新构建；
  - 不要把服务端代码、Node 内置模块、`fs`/`path` 引入浏览器包；
  - 不需要也不应把 `node_modules` 或源码一起放进交付包（只交付构建产物 + 清单 + 资源）。
- **ZIP 打包**：
  - 进入包目录后把**目录内容**压缩到 zip 根（而不是把目录本身作为唯一顶层文件夹也可，但根直接含清单最稳）；不要包含 `__MACOSX/`（会被忽略）或 `.DS_Store`；不要用加密 ZIP / ZIP64 / 7z 的非常规方法；普通 `zip -r -X my-pack.zip . -x "*.DS_Store" "__MACOSX/*"`、PowerShell `Compress-Archive -Path .\my-pack\* -DestinationPath my-pack.zip`、macOS「压缩」均可；
  - 压缩后确认 zip 根里能看到 `nexus-ui-pack.json` 与 `index.html`。

---

## 12. 导入、激活、热重载（用户侧流程）

1. 打开 NexusCore 界面：默认入口是 UI Host（`host.html`）——若当前是内置界面，管理器快捷键 `Ctrl+Shift+U` 可用；或直接打开宿主页 `host.html?manager=1`。
2. UI 包管理器里：
   - 「导入 ZIP」：选择你的 `.zip` 上传（或把 zip 二进制 POST 到 `POST /api/v1/ui-packs/import`，`Content-Type: application/zip`）；
   - 「按本地目录导入」：填入本机包目录绝对路径（POST JSON `{ "source_path": "..." }`）；
   - 导入成功后列表出现你的包（名称/版本/来源/大小/generation）；
   - 点「激活」→ 窗口约 1.5 秒内热切换到你的包（无需重启 NexusCore）；`GET /api/v1/ui-packs/active` 可核对 `active.id` 与 `generation`。
3. 迭代：
   - 目录导入的包：改完源码后管理器点「重载」（或 `POST /api/v1/ui-packs/:id/reload`），服务端重新复制目录、generation+1，窗口内自动刷新；
   - ZIP 包：重新压缩后再次导入（同 `id` 覆盖，`replaced:true`，generation+1），窗口自动切换；必要时点「重载」。
4. 恢复：管理器「恢复默认界面」（激活内置 `nexus-default`）；即使包写坏了，`host.html?manager=1` 仍可打开管理器。
5. 导入失败：管理器会显示后端错误信息（如 `NXC-UI_PACK-INVALID: 清单不合法: ...`）；当前正在运行的包不受影响。

> 云端 Agent 没有 NexusCore 运行环境时：请按 §13 的静态自检 + mock host 自测来保证可运行，交付时附上你的自测记录；最终由用户在本机导入验证。

---

## 13. 自测清单与本地 mock

### 13.1 交付前静态自检（逐条确认）

- [ ] `nexus-ui-pack.json` 是严格 JSON；`schema_version:1`、`ui_protocol:1`；`id` 匹配 `^[a-z0-9][a-z0-9._-]{1,63}$` 且不是 `nexus-default`；`version` 为 x.y.z；`name` 1–80 字符；**没有任何表外字段**。
- [ ] `entry` 指向的 `.html` 文件存在于包根相对路径且非空；若有 `icon`，文件存在；资源均相对路径。
- [ ] 目录里没有 `.exe/.dll/.bat/.cmd/.ps1/.sh/...` 等禁止扩展名文件，没有符号链接，没有 `node_modules`/`.git`。
- [ ] 条目数 ≤ 2000，单文件 ≤ 25 MiB，总大小 ≤ 100 MiB，ZIP ≤ 100 MiB（且非加密、非 ZIP64）。
- [ ] 入口 HTML 引入了 `<script src="/api/v1/ui-packs/_sdk/nexus-ui.js"></script>`（且业务脚本在其后）。
- [ ] 没有直接 `fetch("/api/v1/...")`、`XMLHttpRequest`、`WebSocket` 直连；没有访问 `window.parent.document`、`top.document`、宿主 `localStorage`；没有调用 `/api/v1/ui-packs/**`。
- [ ] 没有硬编码 `http://localhost:5173`、`/src/`、绝对 `/assets/` 路径或外网 CDN 依赖（除非明确不可避免且有降级）。
- [ ] `await NexusUI.ready()` 有 `try/catch`；失败时启动画面展示可读错误；启动动画结束后调用 `NexusUI.markReady()`。
- [ ] 实时事件处理对未知 `event.type` 宽容；刷新操作有错误态/空态/加载态；长列表分页。
- [ ] 所有 API 调用检查 `status` 并在非 2xx 时读取 `body.error.code/message/hint` 展示；`NexusUIError` 被捕获。
- [ ] 包级存储值可 JSON 序列化且很小；未存敏感信息（令牌/密码/私钥/完整会话正文等）。
- [ ] `prefers-reduced-motion` 下尊重减少动效；窗口 960×640 到 1920×1080 布局不破。

### 13.2 哈希/清单快速校验（在任意有 Node 或 Python 的机器上）

```bash
# 1) 清单严格 JSON + 字段检查（示例，按需扩展）
node -e '
const m = JSON.parse(require("fs").readFileSync("dist/nexus-ui-pack.json","utf8"));
const allowed = new Set(["schema_version","id","name","version","description","author","entry","icon","ui_protocol","min_host_version","capabilities","boot","start_path","theme","meta"]);
const extra = Object.keys(m).filter(k => !allowed.has(k));
if (extra.length) throw new Error("未知字段: " + extra);
if (m.schema_version !== 1 || m.ui_protocol !== 1) throw new Error("版本字段错误");
if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(m.id) || m.id === "nexus-default") throw new Error("id 非法");
if (!require("fs").existsSync("dist/" + m.entry)) throw new Error("entry 不存在");
console.log("manifest ok", m.id, m.version);
'
# 2) 列出文件与总大小，确认无禁用扩展名
find dist -type f -print0 | xargs -0 du -ch | tail -1
find dist -type f | grep -Ei '\.(exe|dll|com|bat|cmd|ps1|psm1|sh|bash|zsh|vbs|jse|wsf|msi|scr|so|dylib|jar|node)$' && echo "发现禁用文件!" || echo "no forbidden"
```

### 13.3 用 mock 宿主在普通浏览器里自测（可选但推荐）

云端环境若能用无头浏览器/静态服务器，可写一个最小 `mock-host.html` 模拟宿主协议（验证握手、请求、存储、启动流程不报错）：

```html
<!doctype html><meta charset="utf-8" />
<iframe id="pack" sandbox="allow-scripts allow-forms allow-popups allow-modals" src="./dist/index.html" style="position:fixed;inset:0;width:100vw;height:100vh;border:0"></iframe>
<script>
  const frame = document.getElementById("pack");
  const store = new Map(); // 模拟包级存储
  window.addEventListener("message", (e) => {
    if (e.source !== frame.contentWindow) return;
    const m = e.data;
    if (!m || m.source !== "nexus-pack") return;
    const post = (msg) => frame.contentWindow.postMessage({ source: "nexus-host", ...msg }, "*");
    if (m.type === "nexus:hello") {
      post({ type: "nexus:init", protocol: 1, context: {
        protocol: 1,
        pack: { id: "com.example.mock", name: "Mock", version: "1.0.0", capabilities: ["api","events","storage","notifications","external-links"] },
        host: { version: "0.1.0", locale: "zh-CN", theme: "dark", themeTokens: null },
        generation: 1, entryUrl: "./dist/index.html?gen=1", startPath: "#/home"
      }});
    } else if (m.type === "nexus:rpc") {
      // 最小假后端：按需替换为你的 mock 数据
      let status = 200, body = {};
      if (m.path.startsWith("/api/v1/sessions")) body = { sessions: [{ id: "s1", title: "Mock 会话", harness: "mock", status: "idle" }] };
      else if (m.path.startsWith("/api/v1/missions")) body = { missions: [] };
      else { status = 404; body = { error: { code: "NXC-NOT_FOUND-ROUTE", message: "mock 未实现: " + m.path } }; }
      post({ type: "nexus:rpc:result", id: m.id, ok: true, status, body });
    } else if (m.type === "nexus:storage") {
      let value;
      if (m.op === "get") value = store.get(m.key);
      else if (m.op === "set") store.set(m.key, m.value);
      else if (m.op === "remove") store.delete(m.key);
      else if (m.op === "clear") store.clear();
      post({ type: "nexus:storage:result", id: m.id, ok: true, value });
    } else if (m.type === "nexus:subscribe") {
      // 可定时 post({ type: "nexus:event", channel: "session", event: { type: "turn.completed", turn_id: "t1", seq: 1 } })
      window.__channels = m.channels;
    } else if (m.type === "nexus:log") {
      console.log("[pack]", m.level, m.message);
    }
  });
</script>
```

> 注意：mock 只验证界面/握手/基础交互；最终仍需在真实 NexusCore UI Host 中导入验证（真实宿主有真实的数据与沙箱限制）。

---

## 14. 常见错误与排查

| 现象/错误 | 可能原因与修复 |
|---|---|
| 导入 400 `NXC-UI_PACK-INVALID`「清单不合法: xxx: ...」 | 清单字段错误：未知字段（严格模式）、`schema_version`/`ui_protocol` 不是 1、`id` 正则不符或用了 `nexus-default`、`version` 非语义化版本、`entry` 不是 `.html`/含 `..`/绝对路径、`boot.timeout_ms` 超出 1000..120000 等。按 `details.issues` 修正。 |
| 「入口文件不存在」/「入口文件为空」 | `entry` 与实际文件名大小写/层级不一致，或 HTML 为空文件。 |
| 「清单声明的 icon 文件不存在」 | 写了 `icon` 但文件没打进包（或路径不对）；删掉 `icon` 或补上文件。 |
| 「包含禁止的可执行/脚本文件」 | 包里有 `.exe/.bat/.sh/...` 等（见 §4），删除；扩展名判断忽略大小写和尾随 `.`/空格。 |
| 「缺少清单文件」/「发现多个清单文件」/「顶层包装目录之外存在文件」 | ZIP 目录结构问题：把 `nexus-ui-pack.json` 放在 zip 根，或确保所有文件都在唯一顶层文件夹内。 |
| 「ZIP 不合法/不支持: zip_encrypted / zip64_unsupported / zip_unsupported_method ...」 | 重新用标准 zip 工具以 Deflate/Store 打包，不加密、不启用 ZIP64（通常文件 < 4GB 默认不会 ZIP64；避免某些工具强制）。 |
| 「文件条目数超过限制 / 单文件超过 25 MiB / 总大小超过限制 / ZIP 体积超过限制」 | 精简资源、压缩图片/字体、删除无用文件与 sourcemap；总解压 ≤ 100 MiB，zip 本身 ≤ 100 MiB。 |
| 「源目录包含符号链接」 | 目录导入时移除符号链接（改用 ZIP 也可能因 zip_symlink 被拒）。 |
| 包加载后白屏 / 宿主底部出现恢复条 | 入口脚本报错或没引入 SDK：检查控制台（宿主日志前缀 `[ui-pack <id>]`）；确认 `<script src="/api/v1/ui-packs/_sdk/nexus-ui.js"></script>` 在业务脚本之前且路径完全一致；确认 `boot.timeout_ms` 内完成 SDK 加载与握手。 |
| `NexusUI.ready()` 拒绝 `NXC-UI_PACK-HOST_TIMEOUT` | 不在 NexusCore UI Host 中打开（如直接用 file:// 或普通静态服务器打开），或宿主未回 `nexus:init`；检查是否在 iframe 中运行（`window.parent !== window`）。 |
| `NXC-UI_PACK-BRIDGE_REJECTED`「path 必须... / 包不得访问 UI 包管理端点」 | `path` 必须以 `/api/v1/` 开头，不能含 `..`/`%2e`/`\`/`#`/控制字符，不能以 `/api/v1/ui-packs` 开头；`method` 只用那 5 个；`headers` 不能带 `Authorization`/`Cookie`；请求体超 2 MiB 或响应超 8 MiB 也会被拒。 |
| 直接 `fetch("/api/v1/...")` 401 / 网络错误 | 沙箱禁止直连；改用 `NexusUI.get/post/...`。 |
| `localStorage` 报 `SecurityError` | 外部包是不透明源沙箱；改用 `NexusUI.storage`。 |
| 资源 404（样式/脚本/图片/动态 import 失败） | 用了绝对路径（`/assets/...`）或错误的相对层级；改为相对入口 HTML 的 `./...`；构建工具 `base` 改为 `./`。 |
| 改了代码窗口没更新 | 目录导入的包需点「重载」/调 reload 让服务端重新复制；ZIP 包要重新导入同名 id；宿主每 1.5 秒轮询 active，稍等或点管理器「重载」。 |
| 页面能显示但 API 数据为空/404 | 检查 `status` 与 `body.error.code`；确认调用的路径/方法在 §8 中；注意使命内部会话默认不出现在 `GET /sessions`（需 `?include_mission=1`）；用错 id/作用域会 404。 |
| 系统通知没出现 | 浏览器 `Notification` 权限未授予/环境不支持时宿主静默忽略（可能只弹权限请求）；不要把通知当关键路径。 |
| 外部链接没打开 | `openExternal` 仅接受 `http:`/`https:` 且 ≤4000 字符；相对路径/`javascript:` 会被忽略。 |

**错误码速查**：`NXC-UI_PACK-INVALID`(400 导入/清单/zip 校验)、`NXC-UI_PACK-NOT_FOUND`(404 包/文件不存在)、`NXC-UI_PACK-CONFLICT`(409 预留)；SDK/桥侧：`NXC-UI_PACK-HOST_TIMEOUT`、`NXC-UI_PACK-BRIDGE_REJECTED`、`NXC-UI_PACK-NETWORK`、`NXC-UI_PACK-TIMEOUT`、`NXC-UI_PACK-DISCONNECTED`、`NXC-UI_PACK-STORAGE`；后端通用：`NXC-VALIDATION-INVALID_REQUEST`(400)、`NXC-NOT_FOUND-ROUTE`(404)、`NXC-MISSION-NOT_FOUND`、`NXC-MEMORY-SCOPE-NOT_FOUND` 等（以 `error.code` 为准做分支）。

---

## 15. 完整参考示例 `hello-pack`（随附 `hello-pack/` 目录，可直接导入）

目录：

```
hello-pack/
├─ nexus-ui-pack.json     清单（id: com.nexuscore.example.hello）
├─ index.html             入口：全屏启动动画 + 顶栏/路由导航 + SDK 引入
├─ app.js                 握手 → 启动动画 → 显示主界面 → hash 路由（#/home / #/sessions / #/dynamic）→ 事件订阅 → 存储 → 主题/语言监听
├─ styles.css             完整视觉样式（深色 + prefers-reduced-motion；此处不重复全文，见随附文件）
├─ icon.svg               包图标
└─ views/
   └─ dynamic.js          动态 import() 按需加载模块
```

关键文件（与随附文件一致；`styles.css` 见随附目录）：

`nexus-ui-pack.json`

```json
{
  "schema_version": 1,
  "id": "com.nexuscore.example.hello",
  "name": "Hello Pack",
  "version": "1.0.0",
  "description": "官方示例 UI 包：启动动画 + 自有路由 + 动态加载 + Bridge API",
  "author": "NexusCore",
  "entry": "index.html",
  "icon": "icon.svg",
  "ui_protocol": 1,
  "min_host_version": "0.1.0",
  "capabilities": ["api", "events", "storage", "notifications", "external-links"],
  "boot": { "timeout_ms": 10000, "background": "#0b0f14" },
  "start_path": "#/home"
}
```

`index.html`

```html
<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="dark light" />
  <title>Hello Pack</title>
  <link rel="icon" type="image/svg+xml" href="./icon.svg" />
  <link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <!-- 全屏启动动画：由 UI 包自己掌控，宿主不会覆盖 -->
  <div id="boot" class="boot" role="status" aria-live="polite">
    <div class="logo" aria-hidden="true">N</div>
    <div class="bar" aria-hidden="true"><i></i></div>
    <p class="tip">正在载入 Hello Pack…</p>
  </div>

  <div id="app" class="app" hidden>
    <header class="topbar">
      <a class="brand" href="#/home" aria-label="Hello Pack 首页">
        <span class="brand-mark" aria-hidden="true">N</span>
        <strong>Hello Pack</strong>
      </a>
      <nav class="nav" aria-label="主导航">
        <a href="#/home" data-route="home">首页</a>
        <a href="#/sessions" data-route="sessions">会话</a>
        <a href="#/dynamic" data-route="dynamic">动态模块</a>
      </nav>
      <button id="open-manager" class="btn" type="button">UI 管理器</button>
    </header>

    <main id="view" class="view"></main>

    <footer class="footer">
      <span id="last-event">最近事件：尚未收到会话事件</span>
      <span id="last-turn">最近完成轮次：—</span>
    </footer>
  </div>

  <!-- 官方 SDK（由宿主提供，免令牌） -->
  <script src="/api/v1/ui-packs/_sdk/nexus-ui.js"></script>
  <script type="module" src="./app.js"></script>
</body>
</html>
```

`app.js`（要点：握手、启动动画、hash 路由、Bridge REST、事件、storage、主题/语言、错误处理；完整源码见随附 `hello-pack/app.js`，共约 12KB）

```js
const boot = document.getElementById("boot");
const app = document.getElementById("app");
const view = document.getElementById("view");
let context = null;
let renderSeq = 0;
let lastTurnId = null;
let unsubscribeEvents = null;
const ROUTES = ["home", "sessions", "dynamic"];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const escapeHtml = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function renderHome(seq) {
  const prev = Number(await NexusUI.storage.get("visits", 0));
  const visits = (Number.isFinite(prev) && prev >= 0 ? Math.floor(prev) : 0) + 1;
  await NexusUI.storage.set("visits", visits);
  if (seq !== renderSeq) return;
  const { pack, host, generation } = context;
  view.innerHTML = `<section class="hero"><h2>欢迎使用 Hello Pack</h2><p class="lead">这是一个可直接导入并运行的 UI 包：界面框架、启动动画、hash 路由、动态加载、包级存储与后端 API 全部由本包自己掌控。</p></section>
    <section class="card-grid"><article class="card"><h3>包信息</h3><dl class="kv"><div><dt>包 ID</dt><dd>${escapeHtml(pack.id)}</dd></div><div><dt>名称 / 版本</dt><dd>${escapeHtml(pack.name)} · v${escapeHtml(pack.version)}</dd></div><div><dt>generation</dt><dd>${escapeHtml(generation)}</dd></div></dl></article>
    <article class="card"><h3>宿主环境</h3><dl class="kv"><div><dt>主题</dt><dd id="theme-value">${escapeHtml(host.theme)}</dd></div><div><dt>语言</dt><dd id="locale-value">${escapeHtml(host.locale)}</dd></div><div><dt>宿主版本</dt><dd>${escapeHtml(host.version)}</dd></div></dl></article>
    <article class="card"><h3>包级存储</h3><dl class="kv"><div><dt>访问次数</dt><dd>第 ${visits} 次</dd></div><div><dt>最近完成轮次</dt><dd id="home-last-turn">${lastTurnId ? escapeHtml(lastTurnId) : "—"}</dd></div></dl></article></section>`;
}

async function renderSessions(seq) {
  view.innerHTML = `<section class="section"><h2>会话</h2><p class="muted">正在加载会话…</p></section>`;
  const { status, body } = await NexusUI.get("/api/v1/sessions");
  if (seq !== renderSeq) return;
  if (status !== 200) { view.innerHTML = `<section class="section"><h2>会话</h2><div class="card error-card"><p>加载失败：HTTP ${status}</p></div></section>`; return; }
  const sessions = Array.isArray(body && body.sessions) ? body.sessions : [];
  view.innerHTML = `<section class="section"><h2>会话（${sessions.length}）</h2><ul class="session-list">${sessions.map((s) => `<li class="session-item"><strong>${escapeHtml(s.title || "（未命名）")}</strong> <span class="pill">${escapeHtml(s.harness)}</span></li>`).join("")}</ul></section>`;
}

async function renderDynamic(seq) {
  view.innerHTML = `<section class="section"><h2>动态模块</h2><p class="muted">正在加载动态模块…</p></section>`;
  const mod = await import("./views/dynamic.js"); // 运行时按需加载
  if (seq !== renderSeq) return;
  view.replaceChildren(mod.render());
}

async function renderRoute() {
  if (context === null) return;
  const seq = ++renderSeq;
  const route = (location.hash || "#/home").replace(/^#\/?/, "").replace(/\/+$/, "").toLowerCase();
  const r = ROUTES.includes(route) ? route : "home";
  if (r === "sessions") await renderSessions(seq);
  else if (r === "dynamic") await renderDynamic(seq);
  else await renderHome(seq);
}

async function main() {
  if (typeof window.NexusUI === "undefined") { boot?.querySelector(".tip") && (boot.querySelector(".tip").textContent = "未加载官方 SDK"); return; }
  try { context = await NexusUI.ready(); } catch (e) { boot?.querySelector(".tip") && (boot.querySelector(".tip").textContent = "握手失败：" + (e && e.message)); return; }
  NexusUI.log("info", "hello-pack ready", context.pack.id, "gen", context.generation);
  const stored = await NexusUI.storage.get("lastTurn", null);
  if (typeof stored === "string" && stored) lastTurnId = stored;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!reduce) await wait(900);
  boot?.classList.add("boot-done");
  boot && setTimeout(() => boot.remove(), reduce ? 0 : 420);
  app.hidden = false;
  NexusUI.markReady({ title: "Hello Pack" });
  unsubscribeEvents = NexusUI.events.subscribe(["session"], ({ event }) => {
    if (event && event.type === "turn.completed" && event.turn_id) { lastTurnId = String(event.turn_id); void NexusUI.storage.set("lastTurn", lastTurnId); }
  });
  document.getElementById("open-manager")?.addEventListener("click", () => NexusUI.openManager());
  addEventListener("hashchange", () => void renderRoute());
  NexusUI.onTheme((theme) => { if (context) context.host.theme = theme; const el = document.getElementById("theme-value"); if (el) el.textContent = theme; });
  NexusUI.onLocale((locale) => { if (context) context.host.locale = locale; const el = document.getElementById("locale-value"); if (el) el.textContent = locale; });
  await renderRoute();
}
main().catch((e) => NexusUI.log("error", "hello-pack fatal", String(e?.message ?? e)));
```

> 上面是精简示意；**随附的 `hello-pack/app.js` 是完整可运行版本**（包含更完整的错误态/空态/刷新/启动失败提示/路由守卫等），请以随附文件为准复制改造。

`views/dynamic.js`

```js
export function render() {
  const section = document.createElement("section");
  section.className = "section dynamic-view";
  const title = document.createElement("h2");
  title.textContent = "动态加载的模块";
  const lead = document.createElement("p");
  lead.className = "muted";
  lead.textContent = "本模块不在入口脚本首次执行时加载，而是在进入 #/dynamic 路由后通过原生 import() 按需加载。";
  const card = document.createElement("div");
  card.className = "card";
  const time = document.createElement("p");
  time.textContent = `模块加载时间：${new Date().toLocaleString()}`;
  const hash = document.createElement("p");
  hash.className = "muted small";
  hash.textContent = `当前路由：${location.hash || "#/home"}`;
  card.append(time, hash);
  section.append(title, lead, card);
  return section;
}
```

`icon.svg`

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" role="img" aria-label="Hello Pack">
  <defs><linearGradient id="hello-pack-gradient" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6b9bff" /><stop offset="1" stop-color="#9d7bff" /></linearGradient></defs>
  <rect x="2" y="2" width="60" height="60" rx="16" fill="#0b0f14" />
  <rect x="2" y="2" width="60" height="60" rx="16" fill="none" stroke="url(#hello-pack-gradient)" stroke-width="3" />
  <path d="M19 45V19h6.2L38 36.6V19h6v26h-6.2L25 27.4V45z" fill="url(#hello-pack-gradient)" />
  <circle cx="47" cy="17" r="4" fill="#3ddc97" />
</svg>
```

`styles.css`：完整文件见随附 `hello-pack/styles.css`（约 9.6KB；包含 `.boot` 全屏启动动画、`.boot-done` 淡出、顶栏/导航/卡片/会话列表/响应式与 `prefers-reduced-motion` 规则，可作为设计起点直接改）。

---

## 16. 实现一个「整套界面」的建议（给云端 Agent 的架构指导）

如果你的目标是把 NexusCore 做成一个全新框架的界面（而不是 demo），建议按以下顺序设计：

1. **先画路由表**：例如 `#/sessions`（会话列表 + 当前会话对话区）、`#/sessions/:id`、`#/missions`（使命列表 + 契约/进度/预算/决策/审查）、`#/teams`、`#/memory`（作用域/条目/索引/搜索/授权/规则提案/AutoDream）、`#/notifications`、`#/settings`（执行器/槽位/画像/额度/备份/关于）。把这些页面都通过 `NexusUI.request` 对接 §8 的 API。
2. **建立数据层**：封装 `api.get/post/patch`，统一处理 `{status, body}` 与错误信封；做请求去重/取消/节流；对列表做分页与缓存；用 `NexusUI.events` 在收到 `session`/`team`/`mission` 事件时使对应查询失效或增量更新。
3. **状态持久化**：主题偏好、侧栏折叠、最近路由、草稿可用 `NexusUI.storage` 保存（注意体积小、可 JSON 序列化；不要存完整会话正文/凭据）。
4. **宿主适配**：读取 `ctx.host.theme` / `ctx.host.locale` 设置 `data-theme`、语言与日期格式；订阅 `onTheme`/`onLocale`/`onDeactivate`；窗口标题用 `NexusUI.setTitle` / `markReady({title})`；危险操作（发送消息、批准决策、停止使命）遵循 NexusCore 控制平面：决策审批应走 `respond` 接口并尊重 409/状态机约束，不要试图绕过策略/预算。
5. **启动与错误体验**：启动动画期间并行加载关键数据；握手失败/接口 401/离线（宿主会返回 502 错误信封 `NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE`）时展示可读提示和「重试」按钮；不要向外层抛未捕获异常（控制台会有日志）。
6. **响应式与可访问性**：语义化标签、按钮 `type="button"`、键盘可达、对比度、`prefers-reduced-motion`、焦点样式；不使用外部 CDN 字体/图标（用内联 SVG 或本地字体）。
7. **构建产物**：用你偏好的框架构建为静态目录（`base: "./"`），放入清单与图标，按 §11 打包成 ZIP；不要包含 `node_modules`、`.git`、禁止扩展名文件。

---

## 17. 版本兼容与支持

- **本手册面向**：`schema_version: 1`、`ui_protocol: 1` 的 NexusCore 0.1.0 UI Host。宿主对 `ui_protocol !== 1` 的包会拒绝握手/加载（`hello` 被忽略，看门狗会触发恢复条）。
- `min_host_version` 仅作提示，不影响加载；当前宿主版本为 `0.1.0`。
- `capabilities` 是声明式能力（v1 宿主实现全部 5 项：`api`、`events`、`storage`、`notifications`、`external-links`）；未来版本可能按声明细化授权，请如实声明你实际使用的能力。
- 宿主内部实现（文件路径、索引、API 内部字段）可能演进；**请只依赖本手册与 `UI_PACK_SPEC.md` 描述的对外契约**（清单、SDK、协议消息、`/api/v1/**` 业务响应）。
- 本手册附带的 `hello-pack` 是官方参考实现（来源：NexusCore 仓库 `examples/ui-packs/hello-pack/`，已通过真实浏览器端到端验证：导入 → 激活 → 1.5s 内热切换 → 沙箱握手 → 启动动画 → 自有路由 → Bridge 调 `/api/v1/sessions` → 动态 `import()` → `NexusUI.openManager()` → reload gen+1 → 切回内置包）。

---

**交付检查一句话**：`nexus-ui-pack.json` 合法 + 入口 HTML 先引 SDK 再跑 `await NexusUI.ready()` + 全相对路径 + 资源大小合规 + 无禁用文件/直连请求/宿主存储访问 = 可在 NexusCore 中导入并运行。
