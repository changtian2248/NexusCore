# NexusCore 可替换 UI 包规范与制作指南（UI Pack SDK / Protocol v1）

> 版本：v1.0（2026-12-19，D-045）· 适用：NexusCore 可替换式 UI 包系统
> 本文档面向 UI 包作者，说明 **UI 包能做什么、包的文件格式与清单、与宿主通信的协议与 SDK、启动动画/动态加载/整框架替换的做法、安全边界与导入流程**。实现位置：`packages/contracts/src/ui-pack.ts`、`apps/server/src/ui-packs/{zip,service,sdk-source}.ts`、`apps/desktop/renderer/host.html`、`apps/desktop/renderer/src/host/`、示例包 `examples/ui-packs/hello-pack/`；后端接口细节另见 `docs/contracts/API_v1.md` 的「v1 追加：可替换 UI 包与 UI Host（UI Pack SDK v1）」。
> 面向没有源码的云端 Agent / 外部作者的完全自包含手册（含 REST API 速查与完整示例）：`docs/UI_PACK_CLOUD_AGENT_HANDBOOK.md`（配套云端制作包见 `dist-docs/ui-pack-cloud-bundle/`）。

---

## 1. 这是什么（能力边界）

NexusCore 的窗口界面由 **UI Host（宿主加载器）** 和 **UI Pack（界面包）** 组成：

- **Host** 只做四件事：加载当前激活的 UI 包到铺满窗口的沙箱 `iframe`、在宿主侧安全转发后端能力（不把本地令牌交给包）、提供运行时热切换/重载、提供一个始终可用的包管理器（导入/激活/重载/删除/恢复默认）。
- **UI Pack 是一整套前端应用**：它自己决定页面结构、布局、导航/路由、视觉风格、组件体系、状态管理，甚至使用什么框架（原生 HTML/JS、React、Vue、Svelte、Preact……随便你，只要构建成一个自包含的静态站点）。它**不是**只给现有界面换主题或换按钮样式的皮肤插件。

UI 包可以做：

- **替换整个显示框架**：全屏接管自己的 DOM、布局、侧栏/顶栏/工作区结构、自己的路由（hash 路由或内存路由都行）、多窗口/多面板布局；宿主不会强加任何固定页面结构。
- **启动动画（Splash / Boot）**：包自己的 `index.html` 可以先渲染任意启动动画（CSS/Canvas/WebGL/SVG/视频/Web Animations 等），动画结束后再进入主界面；并可通过 `NexusUI.markReady()` 通知宿主。
- **动态加载**：包内可使用原生 `import()` / `<script type="module">` 按需加载代码分割产物与资源；宿主侧支持**不重启应用**地切换激活包、替换包、递增 generation 进行热重载（`POST /api/v1/ui-packs/:id/reload`）。
- **逐项授权的只读后端能力（C4，2026-12-21 起）**：包在清单里逐项声明能力（`read-sessions` / `read-teams` / `read-missions` / `read-usage` / `read-harnesses` / `read-notifications` / `events` / `storage` / `notifications` / `external-links`），用户看清含义并确认后才能激活。宿主桥按契约能力表拦一道，服务端凭宿主持有的短期 ui-pack 凭据再验一道——包本身看不到凭据，桥被改也没用。REST 白名单全部是 GET。
- **实时的宿主通信**：主题/语言变更、包重载/停用通知。

UI 包不能做（安全边界）：不能接触宿主 DOM、不能读取宿主内存里的 Bearer 令牌、不能直接操作宿主的 `localStorage`/`sessionStorage`/Cookie、不能访问包目录以外的本机文件或管理其他 UI 包。所有后端访问都必须经过宿主桥（见 §6）。

**任何能力都给不了的事**：建会话、发消息、备份、记忆正文、凭据与供应商、审批、安装、设置写入、安全审计、紧急停止，以及一切写操作。这些端点不在能力表里，声明什么都解锁不了，越界调用会在桥和服务端两层被拒并落安全审计。

这条取舍要明说：第三方包现在只能做展示、看板和主题，做不了整套替代界面。以前它能，是因为能力声明只存不执行、清单没写还默认全套——一个只想换主题的包顺手就能建最高权限会话、导备份。恢复「整套替代界面」需要单独设计写能力的逐项授权（比如只许在用户当场确认后发一条消息），这事等青柠拍板，不在这版里假装解决。旧清单里的 `api` 能力会被丢掉并在导入结果里点名，不会替作者翻译成一组新授权。

---

## 2. 总体结构

```
┌──────────────────────────── 窗口 / 浏览器 ────────────────────────────┐
│  UI Host (host.html)                                                  │
│   ├─ 极薄加载器（loading overlay、切换、watchdog、热重载轮询）           │
│   ├─ UI 包管理器（导入/激活/重载/删除/恢复默认；?manager=1 或快捷键）      │
│   ├─ 桥接 Bridge（postMessage 双向；REST 代理、事件、存储、宿主能力）     │
│   └─ <iframe sandbox>  ── 当前激活的 UI 包（自带完整框架/路由/启动动画）   │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ 同源 /api/v1（宿主代为携带令牌）
┌───────────────────────────────▼──────────────────────────────────────┐
│  NexusCore 本地服务 (apps/server)                                      │
│   ├─ /api/v1/ui-packs/**        包管理（列表/导入/激活/重载/删除）       │
│   ├─ /api/v1/ui-packs/:id/files/*  包静态资源（免令牌、只读、CORS *）    │
│   ├─ /api/v1/ui-packs/_sdk/nexus-ui.js  官方 SDK（免令牌）              │
│   └─ 其余 /api/v1/** 与 /ws      会话/使命/团队/记忆/自动化/事件流…      │
└──────────────────────────────────────────────────────────────────────┘
```

默认内置界面（现有 renderer，`/index.html`）就是内置包 **`nexus-default`**：它是可信的同源内置包，直接由宿主以 `iframe` 加载（`allow-same-origin`），行为与之前完全一致。外部导入的包一律以**不透明源（opaque origin）沙箱**运行：`sandbox="allow-scripts allow-forms allow-popups allow-modals"`（无 `allow-same-origin`、无 `allow-top-navigation`）。包与宿主之间只能通过 `window.postMessage` 通信。

文件系统布局（后端数据目录 `<dataDir>`）：

```
<dataDir>/ui-packs/
  ├─ index.json                 包索引：active_id、已安装包记录、generation、source_path 等
  └─ packs/<pack-id>/<gen>/     解包后的包静态文件（entry 与资源）
```

---

## 3. UI 包格式

### 3.1 两种交付形态

1. **目录**：一个文件夹，根目录（或唯一的顶层包装目录）含 `nexus-ui-pack.json`。
2. **ZIP**：把上述目录压缩为 `.zip`（无密码；支持 store/deflate）。ZIP 根可直接含 `nexus-ui-pack.json`，或只有一个顶层文件夹且清单在其内。

### 3.2 清单文件 `nexus-ui-pack.json`

必须放在包根目录（由 `entry` 引用的页面与清单同根）。UTF-8，严格 JSON（不允许未知字段）。

```json
{
  "schema_version": 1,
  "id": "com.example.hello",
  "name": "Hello Pack",
  "version": "1.0.0",
  "description": "一个演示启动动画与自有路由的 UI 包",
  "author": "your-name",
  "entry": "index.html",
  "icon": "icon.svg",
  "ui_protocol": 1,
  "min_host_version": "0.1.0",
  "capabilities": ["read-sessions", "events", "storage"],
  "boot": { "timeout_ms": 15000, "background": "#0b0f14" },
  "start_path": "#/home",
  "theme": { "tokens": { "--nx-accent": "#6b9bff" } },
  "meta": {}
}
```

| 字段 | 必填 | 说明与校验 |
|---|---|---|
| `schema_version` | 是 | 必须为字面量 `1`（包格式版本） |
| `id` | 是 | 包唯一标识：`^[a-z0-9][a-z0-9._-]{1,63}$`（小写字母/数字开头，2–64 字符）；`nexus-default` 保留给内置包 |
| `name` | 是 | 显示名，1–80 字符 |
| `version` | 是 | `^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$`（语义化版本） |
| `description` / `author` | 否 | 字符串（各 ≤ 300 / 120 字符） |
| `entry` | 是 | 入口 HTML 相对路径（≤ 200 字符，安全相对路径，`/` 分隔，不允许 `..`、绝对路径、反斜杠、盘符；扩展名 `.html`） |
| `icon` | 否 | 包列表图标相对路径（可选；`.svg/.png/.jpg/.webp/.ico`） |
| `ui_protocol` | 是 | 必须为字面量 `1`（宿主↔包桥协议版本；不匹配会被拒绝加载） |
| `min_host_version` | 否 | 语义化版本字符串；仅作兼容提示（默认宿主版本 `0.1.0`） |
| `capabilities` | 否 | 逐项能力（见上十项）。**没写就是零能力**（纯主题包，导入即确认）；有能力的包未经用户确认不能激活，更新改了能力必须重新确认。旧 `api` 会被丢掉并点名 |
| `boot` | 否 | `{ timeout_ms?: 1000..120000（默认 15000，宿主等待包 `nexus:hello` 的看门狗时长）, background?: CSS 颜色（宿主加载遮罩底色） }` |
| `start_path` | 否 | 可选初始 hash/路径（如 `#/home`），宿主会追加到 iframe URL（`entry_url?gen=N#/home`）；包自己的路由自行解析 |
| `theme` | 否 | `{ tokens?: Record<string,string> }` 可选主题覆盖 token；宿主在 `nexus:init` 中告诉包当前明暗，包可完全无视 |
| `meta` | 否 | 任意 JSON 对象（作者自定义元数据，≤ 32KB） |

### 3.3 目录 / ZIP 内容规则与限制

- 包内可包含任意 Web 静态文件：`.html .htm .js .mjs .cjs .css .json .map .svg .png .jpg .jpeg .gif .webp .avif .ico .woff .woff2 .ttf .otf .eot .wasm .txt .md .xml .webmanifest .mp3 .mp4 .webm .ogg .wav .glsl .vert .frag` 等；**禁止**可执行/脚本宿主文件：`.exe .dll .com .bat .cmd .ps1 .psm1 .sh .bash .zsh .vbs .jse .wsf .msi .scr .so .dylib .jar .node`（存在任意一个即拒绝导入）。
- **大小限制**（防止误操作与 zip bomb）：文件条目 ≤ 2000；单文件解压后 ≤ 25 MiB；总解压体积 ≤ 100 MiB；ZIP 本身 ≤ 100 MiB；目录导入同样适用。
- **路径安全**：条目必须是相对路径，`/` 分隔，禁止 `..` 段、绝对路径（`/` 开头或盘符 `C:`）、反斜杠、NUL、符号链接/硬链接。违反任一条 → 整包拒绝，不落盘半成品。兼容说明：Windows 打包工具（资源管理器「压缩为 ZIP」/ PowerShell `Compress-Archive` 等）生成的 ZIP 条目名可能用 `\` 分隔，服务端读取 ZIP 时先将其规范化为 `/` 再做上述安全校验（`..`、绝对路径、盘符、NUL 仍会被拒绝）；`nexus-ui-pack.json` 清单内的路径（`entry`/`icon`/文件列表）仍必须使用 `/`。
- ZIP 解析支持 store（method 0）与 deflate（method 8）；不支持加密 ZIP。解压后校验声明大小与实际大小一致。
- 入口 HTML 必须存在于包内且属于允许的 `.html` 文件。
- 导入时使用临时目录解包/校验，全部通过后才原子移动到 `packs/<id>/<generation>/` 并更新 `index.json`；失败不会破坏已安装版本。
- **不要求**固定框架、固定目录结构、固定路由或固定样式；只有 `nexus-ui-pack.json` 与 `entry` 是必需的。可在包内任意组织 `assets/`、`chunks/`、`views/` 等。
- 包内所有资源必须使用**相对路径**（相对 `entry` 所在目录）或宿主提供的绝对 API 路径（`/api/v1/...`）。不要硬编码 `http://localhost:5173` 等地址。

### 3.4 最小示例（目录树）

```
hello-pack/
├─ nexus-ui-pack.json
├─ index.html            ← 入口（含启动动画 + 自有路由；引 SDK）
├─ icon.svg
├─ styles.css
└─ views/
   └─ dynamic.js          ← 动态 import() 的按需模块
```

---

## 4. 入口页面与 SDK 接入

### 4.1 引入官方 SDK（推荐）

在 `entry`（如 `index.html`）的 `<head>` 或 `<body>` 顶部用普通脚本引入：

```html
<script src="/api/v1/ui-packs/_sdk/nexus-ui.js"></script>
```

SDK 是免依赖的原生 JS（不到 10KB），在 `window.NexusUI` 上提供 §5 的 API，并自动完成与宿主的握手。SDK 脚本无需打包进 UI 包（也可复制进包内使用，但推荐引用宿主提供的路径）。你也可以不使用 SDK，按 §6 的原始 `postMessage` 协议手写（协议版本 1）。

### 4.2 启动动画

包完全掌控自己的启动画面：在 `index.html` 内先渲染全屏 Splash（任意 CSS/Canvas/SVG 动画），动画完成后隐藏 Splash 并进入主界面，随后调用 `NexusUI.markReady({ title: "..." })`。例如：

```html
<div id="boot" class="splash"><div class="spinner"></div><p>正在启动 NexusCore UI…</p></div>
<div id="app" hidden></div>
<script src="/api/v1/ui-packs/_sdk/nexus-ui.js"></script>
<script type="module">
  await NexusUI.ready();                 // 握手完成（拿到宿主上下文）
  // …可并行预取数据…
  const boot = document.getElementById("boot");
  boot.classList.add("done");            // CSS 播放退出动画
  setTimeout(() => boot.remove(), 420);
  document.getElementById("app").hidden = false;
  NexusUI.markReady({ title: "Hello Pack" });
</script>
```

宿主在 iframe `load` 后即隐藏自己的中性加载遮罩（不覆盖包的启动动画），并记录 `hello` 是否在 `boot.timeout_ms` 内到达；若超时未握手，会在窗口底部显示非阻塞的恢复提示条（打开 UI 管理器 / 恢复默认界面），不会强行删掉包的画面。

### 4.3 路由与完整框架

- 包自行实现路由（推荐 hash 路由，如 `#/sessions/:id`，无需服务器回退；宿主加载的 URL 形如 `/api/v1/ui-packs/<id>/files/index.html?gen=3#/home`）。`manifest.start_path` 可声明默认 hash。
- 宿主不会注入任何顶栏/侧栏/页面骨架；整个视口属于包。
- 建议响应式布局适配窗口缩放；所有资源路径相对入口。

### 4.4 动态加载

- 使用原生 ES Modules 与 `import("./views/dynamic.js")`、`<link rel="modulepreload">` 等；Vite/Rollup/Webpack 的代码分割产物可直接放入包内（确保产物中的 `base` 为相对路径 `./` 或 `""`）。
- 宿主文件服务对每个包资源返回 `Cache-Control: no-store` 与 `Access-Control-Allow-Origin: *`，支持 `?gen=N` 缓存失效。
- 运行时替换/热重载：见 §7。

---

## 5. SDK API（`window.NexusUI`）

> 所有异步 API 在握手完成前调用会自动排队；握手失败/超时（默认 15 秒）抛 `NexusUIError("NXC-UI_PACK-HOST_TIMEOUT")`。协议版本常量 `NexusUI.protocol === 1`。

| API | 说明 |
|---|---|
| `NexusUI.ready(): Promise<HostContext>` | 等待握手完成，返回 `HostContext`：`{ protocol, pack: { id, name, version, capabilities }, host: { version, locale, theme: "light"\|"dark", themeTokens?: Record<string,string> }, generation, entryUrl, startPath }` |
| `NexusUI.markReady(meta?: { title?: string }): void` | 告诉宿主包已完成启动（清看门狗、可选上报标题）。可多次调用（覆盖标题） |
| `NexusUI.request(method, path, options?: { body?: unknown; headers?: Record<string,string>; timeoutMs?: number }): Promise<{ status: number; body: any }>` | 经宿主桥调用后端 REST。**只放行你已确认能力对应的只读 GET**（契约 `UI_PACK_CAPABILITY_ROUTES` 是唯一白名单，桥和服务端共用）；写操作和未声明端点在桥就被拒。包不能自带 Authorization/Cookie/UI 包凭据头。默认超时 60s |
| `NexusUI.get(path, options?)` / `post(path, body?, options?)` / `patch(path, body?, options?)` / `put(path, body?, options?)` / `del(path, options?)` | `request` 的便捷封装 |
| `NexusUI.events.subscribe(channels, handler): () => void` | 订阅宿主转发的 WebSocket 事件。`channels` 为 `"session"｜"team"｜"mission"` 数组；`handler({ channel, event })`；返回退订函数（最后一次退订后通知宿主取消对应通道的转发）。`NexusUI.events.on(channel, handler)` 同理 |
| `NexusUI.storage.get(key, fallback?) : Promise<any>` / `set(key, value): Promise<void>` / `remove(key): Promise<void>` / `clear(): Promise<void>` | 按包隔离的持久化存储（宿主 `localStorage` 命名空间 `nexuscore.uipack.<packId>.*`；value 必须可 JSON 序列化；与其它包互不可见） |
| `NexusUI.openManager(): void` | 请宿主打开 UI 包管理器（覆盖层） |
| `NexusUI.reload(): void` | 请宿主重新加载当前包（等价于本地刷新 iframe，不重启应用） |
| `NexusUI.setTitle(title: string): void` | 设置窗口标题（宿主 `document.title`；也用于包管理器显示） |
| `NexusUI.notify(title: string, body?: string): void` | 发送系统通知（宿主代理 `Notification`，不可用/未授权时静默降级并 `log`） |
| `NexusUI.openExternal(url: string): void` | 打开外部链接（仅 `http:`/`https:`；宿主 `window.open(url, "_blank", "noopener,noreferrer")`） |
| `NexusUI.log(level, ...args)` | 记录日志到宿主控制台（`level ∈ debug/info/warn/error`） |
| `NexusUI.onTheme(cb): () => void` / `NexusUI.onLocale(cb): () => void` | 监听宿主主题（明/暗）或语言变化；`HostContext` 中已有初始值。回调参数：`onTheme((theme, themeTokens) => …)`、`onLocale((locale) => …)` |
| `NexusUI.onDeactivate(cb): () => void` | 宿主即将卸载/切换当前包时回调（可清理定时器；iframe 随即销毁） |
| `NexusUI.getContext(): HostContext \| null` | 同步获取最近一次握手上下文（未就绪为 null） |

### 5.1 常见调用示例

```js
// 列出会话并订阅实时事件
const { status, body } = await NexusUI.get("/api/v1/sessions");
if (status === 200) renderSessions(body.sessions);

const off = NexusUI.events.subscribe(["session", "team", "mission"], ({ channel, event }) => {
  if (channel === "session" && event.type === "item.text.delta") appendDelta(event);
  if (channel === "team") refreshTeam(event.team_id);
});

// 保存自己的界面偏好（只对本包可见）
await NexusUI.storage.set("layout", { sidebar: "collapsed" });
const layout = await NexusUI.storage.get("layout", { sidebar: "expanded" });

// 注意：发消息、建会话这类写操作对 UI 包一律关闭，任何能力都解锁不了。
// 需要用户操作时，用 openManager 或提示用户回内置界面。
```

### 5.2 常见错误

- `NexusUIError.code`：`NXC-UI_PACK-HOST_TIMEOUT`（宿主未响应握手）、`NXC-UI_PACK-BRIDGE_REJECTED`（路径/方法被宿主拒绝）、`NXC-UI_PACK-TIMEOUT`（请求超时）、`NXC-UI_PACK-DISCONNECTED`（iframe 被卸载/切换）。`message` 为可读说明。

---

## 6. 原始消息协议（Protocol v1，不使用 SDK 时）

所有消息均为可结构化克隆的普通对象（JSON 兼容），通过 `window.postMessage(msg, "*")` 发送。宿主只处理 `source === iframe.contentWindow` 发来的消息；包只处理 `e.source === window.parent` 且 `e.data.source === "nexus-host"` 的消息。

### 6.1 包 → 宿主

| `type` | 载荷 | 说明 |
|---|---|---|
| `nexus:hello` | `{ source:"nexus-pack", type:"nexus:hello", protocol:1 }` | 包声明自己已运行，请求握手；SDK 加载时自动发送 |
| `nexus:ready` | `{ source:"nexus-pack", type:"nexus:ready", app?: { title?: string } }` | 包完成启动/启动动画；宿主清除看门狗 |
| `nexus:rpc` | `{ source:"nexus-pack", type:"nexus:rpc", id: string, method, path, body?, headers? }` | 发起 REST 代理请求（限制见 §5 `request`）；`id` 由包生成，用于匹配响应 |
| `nexus:subscribe` | `{ source:"nexus-pack", type:"nexus:subscribe", channels: ["session","team","mission"] }` | 设置当前订阅的事件通道（全量覆盖；空数组=取消全部） |
| `nexus:storage` | `{ source:"nexus-pack", type:"nexus:storage", id, op:"get"\|"set"\|"remove"\|"clear", key?, value? }` | 包级存储操作 |
| `nexus:set-title` | `{ source:"nexus-pack", type:"nexus:set-title", title }` | 设置窗口标题 |
| `nexus:open-manager` | `{ source:"nexus-pack", type:"nexus:open-manager" }` | 打开管理器 |
| `nexus:reload` | `{ source:"nexus-pack", type:"nexus:reload" }` | 重新加载当前包 |
| `nexus:notify` | `{ source:"nexus-pack", type:"nexus:notify", title, body? }` | 系统通知 |
| `nexus:open-external` | `{ source:"nexus-pack", type:"nexus:open-external", url }` | 打开外部 http/https 链接 |
| `nexus:log` | `{ source:"nexus-pack", type:"nexus:log", level, message }` | 日志 |

### 6.2 宿主 → 包

| `type` | 载荷 | 说明 |
|---|---|---|
| `nexus:init` | `{ source:"nexus-host", type:"nexus:init", protocol:1, context: HostContext }` | 对 `nexus:hello` 的响应；包含包信息、宿主版本、locale/theme、generation、entryUrl、startPath |
| `nexus:rpc:result` | `{ source:"nexus-host", type:"nexus:rpc:result", id, ok, status?, body?, error?: { code, message, hint? } }` | 对应 `nexus:rpc`；`ok=false` 表示被宿主拒绝/网络错误（HTTP 4xx/5xx 仍 `ok=true` 并带 `status`/`body`） |
| `nexus:event` | `{ source:"nexus-host", type:"nexus:event", channel:"session"\|"team"\|"mission", event }` | 已订阅通道的实时事件（`session` = 现有 `/ws` 的 `event` 帧；`team` = `team.event` 帧；`mission` = `mission.event` 帧） |
| `nexus:storage:result` | `{ source:"nexus-host", type:"nexus:storage:result", id, ok, value?, error? }` | 对应 `nexus:storage` |
| `nexus:theme` | `{ source:"nexus-host", type:"nexus:theme", theme:"light"\|"dark", tokens? }` | 主题变化 |
| `nexus:locale` | `{ source:"nexus-host", type:"nexus:locale", locale }` | 语言变化 |
| `nexus:pack-reload` | `{ source:"nexus-host", type:"nexus:pack-reload", generation }` | 宿主即将/已经重载（随后 iframe 会重新加载；作为提示） |
| `nexus:deactivate` | `{ source:"nexus-host", type:"nexus:deactivate" }` | 当前包即将被卸载/切换；包可在此清理定时器（iframe 随即销毁） |

### 6.3 限制

- 单条 `nexus:rpc` 请求体 ≤ 2 MiB；响应体 ≤ 8 MiB（超出按 JSON 文本截断并附错误，或返回 `NXC-UI_PACK-BRIDGE_REJECTED`）。
- `path` 必须匹配 `^/api/v1/`，禁止包含 `..`、`%2e`、编码斜杠、反斜杠、`#`、控制字符。方法+路径还必须命中契约能力表的只读白名单，且对应能力已声明并经用户确认；路径正则锚定整段，子路径进不来。服务端凭短期 ui-pack 凭据再验一遍，拒绝落安全审计。
- 宿主对同一 `id` 只接受一个在途请求（重复即拒绝）；超时 60 秒自动回 `TIMEOUT`。
- 非 `nexus-host` / 非宿主来源的消息一律忽略；未知 `type` 忽略。
- 包发来的所有字符串字段需符合长度上限（如 `title` ≤ 200、`message` ≤ 2000）。

---

## 7. 加载、切换、热重载与热重载开发

### 7.1 启动

1. Host 启动 → `GET /api/v1/ui-packs/active` 获取当前激活包描述（内置包或已安装包）。
2. 显示宿主加载遮罩（使用 manifest `boot.background` 或默认深色），创建 iframe：
   - 内置包 `nexus-default`：`src="/index.html"`，`sandbox="allow-scripts allow-forms allow-popups allow-modals allow-same-origin"`（可信内置）；
   - 外部包：`src = entry_url`（含 `?gen=<generation>`），`sandbox="allow-scripts allow-forms allow-popups allow-modals"`。
3. 外部包 `load` 后隐藏宿主遮罩；等待 `nexus:hello`（超时 `boot.timeout_ms` 默认 15000 → 底部出现恢复条：打开管理器 / 恢复默认界面，不遮挡包画面）。
4. Host 收到 `nexus:hello` → 回 `nexus:init`。
5. 包渲染自己的启动动画 → 完成后 `NexusUI.markReady()`。

### 7.2 热切换与动态重载（无需重启应用）

- Host 每隔约 1.5 秒（且窗口 `focus` 时）轮询 `GET /api/v1/ui-packs/active`。若 `id` 或 `generation` 变化：
  - 旧 iframe 收到 `nexus:deactivate` 后被销毁；
  - 新包（或新 generation 的同一包）按 §7.1 重新加载；
  - 加载遮罩重新出现；期间旧包不保留状态（如需状态，用 `NexusUI.storage` 持久化）。
- 用户在包管理器里点击「激活」「重载」「删除」会立即触发一次 active 检查/切换，不等轮询。
- `POST /api/v1/ui-packs/:id/reload`：`generation += 1`；若该包由本地目录导入（有 `source_path`）会**重新读取目录**（方便边改边看）；否则仅递增 generation 让宿主带新 `?gen=` 重新加载。已打开页面在下一次轮询（≤1.5s）内自动刷新。
- 包内可按需动态加载任意代码分块（原生 `import()`）；宿主资源路由使用 `Cache-Control: no-store`，无需担心旧缓存。

### 7.3 开发循环建议

1. 在任意目录开发（Vite/原生/手写都行），构建产出（或直接源码目录）含 `nexus-ui-pack.json` + `index.html`。
2. 通过管理器「按本地目录导入」或 `POST /api/v1/ui-packs/import` `{ "source_path": "...绝对目录..." }` 安装（服务端复制入 `ui-packs/packs/<id>/<gen>/` 并记录 `source_path`）。
3. 改代码后：
   - 目录导入的包：调 `POST /api/v1/ui-packs/:id/reload`（或管理器「重载」），服务端重新复制并递增 generation，窗口内自动刷新；
   - ZIP 导入的包：重新打包上传覆盖同名 `id`，再 `activate` 或 `reload`。
4. 也可以在包内用 Vite/Webpack dev server 自测，但最终交付以自包含静态目录/ZIP 为准（不能依赖外部 dev server）。

---

## 8. 包管理器

宿主提供的极薄管理界面（不属于任何 UI 包），始终可用：

- 打开方式：`host.html?manager=1`、URL hash `#manager`、快捷键 **Ctrl+Shift+U**（宿主或内置界面聚焦时；外部包聚焦时请用包内调用 `NexusUI.openManager()`）、SDK `NexusUI.openManager()`。
- 功能：列出内置包与已安装包（名称/版本/来源/大小/active 标记/错误信息）、**导入 ZIP**（`<input type=file accept=".zip">` 读为 ArrayBuffer 上传）、**按本地目录路径导入**、**激活**、**重载**、**删除**（非内置）、查看清单 JSON、**恢复默认界面**（激活 `nexus-default`）。
- 导入失败会显示后端错误信息（`NXC-UI_PACK-INVALID` 等），不影响当前正在运行的包。

---

## 9. 后端管理 API（供宿主/工具调用，需 Bearer 令牌；包内请用 `NexusUI`）

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/ui-packs` | 列表：`{ active_id, packs: UiPackView[] }`（含内置包 `nexus-default`） |
| `GET /api/v1/ui-packs/active` | 当前激活包：`{ active: { id, builtin, name, version, description, entry_url, generation, capabilities, boot, start_path, source, size_bytes, updated_at, manifest } }` |
| `POST /api/v1/ui-packs/import` | 导入：`Content-Type: application/zip`（或 `application/octet-stream`）请求体为 ZIP 二进制；或 JSON `{ "source_path": "<本机绝对目录>" }`。成功 201（新建）/200（覆盖同名 id）`{ pack: UiPackView, replaced: boolean }`；失败 400 `NXC-UI_PACK-INVALID` / 404（目录不存在） |
| `POST /api/v1/ui-packs/:id/activate` | 激活指定包（内置或已安装）→ 200 `{ active }`；不存在 404 `NXC-UI_PACK-NOT_FOUND` |
| `POST /api/v1/ui-packs/:id/reload` | 重载（generation+1；目录来源重新复制）→ 200 `{ pack }`；不存在 404 |
| `DELETE /api/v1/ui-packs/:id` | 删除已安装包（内置不可删 400 `NXC-UI_PACK-INVALID`）；若删除的是 active 则回退 `nexus-default` → 200 `{ deleted: true, active_id }` |
| `GET /api/v1/ui-packs/:id/files/<相对路径>` | **免 Bearer**（iframe 资源加载），只读、仅限该包目录、防目录穿越、`Access-Control-Allow-Origin: *`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；404 不存在 |
| `GET /api/v1/ui-packs/_sdk/nexus-ui.js` | **免 Bearer**，官方 SDK 脚本（`Content-Type: text/javascript; charset=utf-8`，CORS `*`） |

新增错误码：`NXC-UI_PACK-NOT_FOUND`(404)、`NXC-UI_PACK-INVALID`(400)、`NXC-UI_PACK-CONFLICT`(409，契约已定义，作为后续包冲突场景预留；当前管理端点未直接抛出)。内置包常量：`id:"nexus-default"`、`name:"默认界面（内置）"`、`version:"0.1.0"`、`entry_url:"/index.html"`、`generation:1`、`builtin:true`。

**鉴权豁免**：仅 `GET /api/v1/ui-packs/_sdk/nexus-ui.js` 与 `GET /api/v1/ui-packs/:id/files/*` 不需要 `Authorization: Bearer`（iframe/脚本加载无法带令牌）；其余 `/api/v1/ui-packs/**` 管理端点仍要求 Bearer。资源路由仅返回已安装包目录内文件（拒绝 `..`、绝对路径、反斜杠、NUL、builtin 文件路径），响应带 `Cache-Control: no-store`、`Access-Control-Allow-Origin: *`、`Cross-Origin-Resource-Policy: cross-origin`、`X-Content-Type-Options: nosniff`。

---

## 10. 完整示例：`hello-pack`

仓库提供可导入的示例：`examples/ui-packs/hello-pack/`（含清单、启动动画、hash 路由、动态 `import()`、REST 调用、事件订阅、包级存储）。核心片段：

`nexus-ui-pack.json`：

```json
{
  "schema_version": 1,
  "id": "com.nexuscore.example.hello",
  "name": "Hello Pack",
  "version": "1.0.0",
  "description": "官方示例 UI 包：启动动画 + 自有路由 + 动态加载 + Bridge API",
  "entry": "index.html",
  "icon": "icon.svg",
  "ui_protocol": 1,
  "min_host_version": "0.1.0",
  "capabilities": ["read-sessions", "events", "storage"],
  "boot": { "timeout_ms": 10000, "background": "#0b0f14" },
  "start_path": "#/home"
}
```

`index.html`：

```html
<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Hello Pack</title>
  <link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <div id="boot" class="boot">
    <div class="logo">N</div>
    <div class="bar"><i></i></div>
    <p class="tip">正在载入 Hello Pack…</p>
  </div>

  <div id="app" hidden>
    <header class="topbar">
      <strong>Hello Pack</strong>
      <nav>
        <a href="#/home" data-route="home">首页</a>
        <a href="#/sessions" data-route="sessions">会话</a>
        <a href="#/dynamic" data-route="dynamic">动态模块</a>
      </nav>
      <button id="open-manager" type="button">UI 管理器</button>
    </header>
    <main id="view"></main>
  </div>

  <script src="/api/v1/ui-packs/_sdk/nexus-ui.js"></script>
  <script type="module" src="./app.js"></script>
</body>
</html>
```

`app.js`：

```js
const ctx = await NexusUI.ready();
NexusUI.log("info", "hello-pack ready", ctx.pack.id, "gen", ctx.generation);

// 启动动画 → 主界面
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
if (!reduce) await wait(900);
document.getElementById("boot").classList.add("boot-done");
setTimeout(() => document.getElementById("boot").remove(), 400);
document.getElementById("app").hidden = false;
NexusUI.markReady({ title: "Hello Pack" });

// 自有 hash 路由
const view = document.getElementById("view");
async function render() {
  const route = (location.hash || "#/home").replace(/^#\/?/, "") || "home";
  if (route === "sessions") {
    view.textContent = "加载会话…";
    const { status, body } = await NexusUI.get("/api/v1/sessions");
    view.innerHTML =
      status === 200
        ? `<h2>会话（${body.sessions.length}）</h2><ul>${body.sessions
            .map((s) => `<li>${escapeHtml(s.title)} · ${escapeHtml(s.status)}</li>`)
            .join("")}</ul>`
        : `<p>加载失败：HTTP ${status}</p>`;
  } else if (route === "dynamic") {
    view.textContent = "加载动态模块…";
    const mod = await import("./views/dynamic.js"); // 运行时按需加载
    view.replaceChildren(mod.render());
  } else {
    view.innerHTML = `<h2>欢迎使用可替换 UI 包</h2>
      <p>这是完全由 UI 包控制的界面框架。主题：${ctx.host.theme}</p>`;
  }
  document.querySelectorAll("nav a").forEach((a) => a.classList.toggle("active", a.dataset.route === route));
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

addEventListener("hashchange", render);
document.getElementById("open-manager").addEventListener("click", () => NexusUI.openManager());
off = NexusUI.events.subscribe(["session"], ({ event }) => {
  if (event.type === "turn.completed") NexusUI.storage.set("lastTurn", event.turn_id);
});
// 注意：页面卸载时无需手动退订；如需切换路由/视图时清理可调用 off()。
await render();
```

`views/dynamic.js`：

```js
export function render() {
  const el = document.createElement("section");
  el.innerHTML = "<h2>动态加载的模块</h2><p>本模块通过 import() 按需加载。</p>";
  return el;
}
```

样式（`styles.css`）自由发挥：全屏启动动画 `.boot`、`.boot-done` 淡出即可。

---

## 11. 制作与发布清单（Checklist）

1. `nexus-ui-pack.json`：`schema_version:1`、`ui_protocol:1`、唯一 `id`、`version`、`entry` 指向真实 HTML。
2. 资源全部相对路径；构建工具 `base` 设为相对路径；不要把开发服务器地址/绝对路径写进产物。
3. 入口引入 SDK（或按 §6 手写协议）；握手后尽早渲染启动动画；动画结束调用 `NexusUI.markReady()`。
4. 全屏布局、自适应窗口；不要假设宿主提供任何导航栏/样式。
5. 后端调用只用已声明能力的只读 GET；写操作、备份、记忆、审批对包一律关闭，越界会被拒并落审计。
6. 需要实时数据时 `NexusUI.events.subscribe([...])`，并在不再需要时退订。
7. 打包 ZIP：根目录含清单（或唯一顶层目录含清单）；不含可执行文件与符号链接；体积在限制内。
8. 在 UI 管理器中导入并激活；确认 `GET /api/v1/ui-packs/active` 已切换、窗口内自动加载；在管理器里测试「重载」与「恢复默认界面」。
9. 自测：`curl`/工具直接调 `GET /api/v1/ui-packs` 检查 `generation`；用 `?manager=1` 验证坏包也能恢复。
10. 文档化你的包：说明它提供的路由、快捷键、依赖的 API 权限（`capabilities`）。

---

## 12. 常见问题（FAQ）

- **为什么我的包在 iframe 里读不到 `localStorage`？** 外部包运行在不透明源沙箱里（安全要求），请使用 `NexusUI.storage`。
- **能否在包里直接 `fetch("/api/v1/...")`？** 不行（没有 Bearer 令牌且被沙箱限制）；必须通过 `NexusUI.request` 由宿主代发。
- **能否使用绝对根路径 `/static/...` 引用包内资源？** 不行；包资源位于 `/api/v1/ui-packs/<id>/files/` 下，请用相对路径（`./assets/app.js`）。
- **启动动画最长能多久？** 包自己的动画不受硬性限制；宿主只在 `boot.timeout_ms` 内没收到 SDK 握手（`nexus:hello`）时显示恢复提示条，不会挡住动画。
- **如何让改动立即生效？** 目录导入的包调用 `POST /api/v1/ui-packs/:id/reload`（或管理器重载）；ZIP 包重新导入同名 `id` 并点击重载/激活；宿主在 1.5 秒内自动切换，无需重启 NexusCore。
- **如何恢复内置界面？** 管理器「恢复默认界面」或 `POST /api/v1/ui-packs/nexus-default/activate`；即使当前包崩溃，仍可通过 `host.html?manager=1` 或快捷键 `Ctrl+Shift+U`（宿主/内置聚焦）打开管理器。
- **支持哪些框架？** 任何能产出静态 HTML/JS/CSS 的框架，或纯原生 JS/Canvas/WebGL；宿主不关心包内部实现。

---

## 13. 实现与验证摘要（2026-12-19）

- 契约：`packages/contracts/src/ui-pack.ts`（manifest/视图/管理 API/桥上下文 schema）+ 错误分区 `UI_PACK`（3 码）；contracts 测试 **131**（含 `ui-pack-schema.test.ts` 18 条）。
- 后端：`apps/server/src/ui-packs/{zip,service,sdk-source}.ts` + 路由（`ui-pack-service.test.ts` 20 条、`ui-pack-api.test.ts` 12 条、`ui-pack-example.test.ts` 4 条）；server 测试 **693**，连续两遍全绿。
- 宿主与 SDK：`host.html` + `src/host/{HostApp,bridge,events,host.css}.tsx/ts/css`（`bridge.test.ts` 27 条），renderer 测试 **156**，`vite build` 同时产出 `dist/index.html` 与 `dist/host.html`。
- 真实浏览器冒烟（无头 Edge/Chrome + Vite dev + 真实后端，脚本 `.dispatch/verify/ui-pack-browser-smoke.mjs`，结果 `ui-pack-browser-smoke-out.txt`）：**19 PASS / 0 FAIL**——Host 加载内置包 → API 导入/激活 `hello-pack` 后约 1.5s 内热切换（无需重启）→ 沙箱内 SDK 握手、启动动画结束显示 home、包级 storage 访问计数、自有 hash 路由 `#/sessions` 经 Bridge 调 `/api/v1/sessions`、`#/dynamic` 动态 `import()`、`NexusUI.openManager()` 打开宿主管理器并关闭、`reload` 后 generation=2 自动重载、切回内置包并重新渲染。
- 示例包：`examples/ui-packs/hello-pack/`（清单 + 启动动画 + 自带 hash 路由 + 动态模块 + SDK 使用），可直接在管理器中按目录导入，或用任意 ZIP 工具打包后上传导入。
- 说明：`notify`/`openExternal`/`log`/`setTitle` 已在宿主桥与 SDK 实现并有单测；真实浏览器冒烟未逐一触发系统通知与外部弹窗；`notifyTheme/notifyLocale` 提供于桥接口但宿主当前没有手动切换主题/语言的 UI 触发点（由后续 M5/CT5 设置界面接入）。
- 2026-12-20 最终全仓回归时 UI 包相关后端/宿主/示例测试仍全绿（contracts 150 / server 751 / renderer 216，`.dispatch/verify/FINAL-all-tests.txt`；另有网关测试 13 条全过），UI 包规范本身未变更。

---

## 14. 主题扩展（schema v2 / 音频 / `theme_role`）· Theme Extensions (W5)

### 14.1 中文说明

自 W0–W4 合入主线起，UI 包清单升至 `schema_version: 2`（向下兼容既有 `schema_version: 1` 安装包与激活索引；索引版本 `UI_PACK_INDEX_VERSION` 独立维持 `1`）：

1. **三套内置主题包与安全兜底**：
   - `nexus-theme-ember`（枢核 · Ember，新用户默认旗舰主题，含视频启动片、时段光轨、指针跟随、扫描转场与七音 `.ogg`/`.mp3` 回退）
   - `nexus-theme-plain`（素 · Plain，明暗紧凑布局与可选双提示音）
   - `nexus-theme-abyss`（深空 · Abyss，星场、流星、跃迁转场与空间音效）
   - `nexus-default` 继续保留为独立安全恢复内置包；多内置包场景下全部内置包均禁止删除。
2. **`theme_role` 与主题令牌**：清单支持 `theme_role`（`"theme"` 等）与 `theme.tokens`（如 `--bg-app`、`--accent`、`--accent-end`、`--text-primary`）；宿主不强制覆盖主题自身视觉令牌。
3. **受控音频（`audio`）**：
   - 7 个标准事件绑定键：`boot`、`click`、`hover`、`notify`、`success`、`error`、`tab-switch`。
   - 字段包含 `assets`（主音频，仅限 `.mp3`/`.ogg`/`.wav`）、`fallbacks`（备选格式）、`bindings`（事件到资源 ID 映射）与 `skip_auto_boot`。
   - **安全与体积硬限**：单包最多 **10** 个音频资源、单文件 ≤ **2 MiB**、总计 ≤ **8 MiB**；路径必须满足安全相对路径规则并拒绝控制字符、`:`、`%`、`?`、`#` 与尾部点/空格；未命中绑定键、超大或坏格式一律拒收。
4. **动效与音效桥协议**：
   - `HostContext` 携带 `reduceMotion`、`motionIntensity`（`0..3`）、`soundEnabled` 等外观偏好（与 `uiAppearanceSchema` 一致，持久化在服务端）。
   - 包通过 `nexus:play-sound` 请求宿主 `AudioEngine` 播放（受并发上限、频率限流、音量硬顶 `0..1` 与静音/hover 开关约束），通过 `nexus:motion` 同步动效状态。
5. **静态媒体 `Range` 支持**：`GET/HEAD /api/v1/ui-packs/:id/files/*` 与桌面网关均支持单区间 `Range`、`206 Partial Content`、`416 Range Not Satisfiable`、`If-Range` 与媒体 MIME（含 `.mp4`/`.m4v`/`.mov`/`.ogg`/`.opus`/`.mp3`/`.m4a`/`.aac`/`.flac`），同时保持 `Cache-Control: no-store`。
6. **CLI 主题别名命令**：`nexuscore theme list`、`nexuscore theme current`、`nexuscore theme set <ember|plain|abyss|pack-id>`（复用 UI 包 REST 接口）。

### 14.2 English Summary

Starting with the W0–W4 theme merge, the UI pack manifest uses `schema_version: 2` while staying backward-compatible with `schema_version: 1` packs and keeping `UI_PACK_INDEX_VERSION = 1` independent so existing installs and selections are never dropped:

1. **Built-in Themes & Safe Fallback**: `nexus-theme-ember` (default flagship with video boot, time-of-day light rail, pointer tracking, scan transition, and seven-sound `.ogg`/`.mp3` assets), `nexus-theme-plain` (clean light/dark compact layout with optional dual chimes), and `nexus-theme-abyss` (starfield, meteors, warp transition, spatial audio). `nexus-default` remains a separate recovery builtin; deleting any builtin pack is rejected.
2. **`theme_role` & Tokens**: Manifests declare `theme_role` and `theme.tokens` (`--bg-app`, `--accent`, `--accent-end`, `--text-primary`) without host overrides.
3. **Controlled Audio (`audio`)**: Seven standard keys (`boot`, `click`, `hover`, `notify`, `success`, `error`, `tab-switch`) mapped through `assets`, `fallbacks`, and `bindings` (plus `skip_auto_boot`). Hard limits: **10** audio assets per pack, **2 MiB** per file, **8 MiB** total; only `.mp3`/`.ogg`/`.wav` at safe relative paths (no control chars, `:`, `%`, `?`, `#`, or trailing dot/space). Missing binding targets, oversize assets, and invalid formats are rejected.
4. **Motion & Sound Bridge**: `HostContext` exposes `reduceMotion`, `motionIntensity` (`0..3`), and `soundEnabled` (persisted via `uiAppearanceSchema`). Packs request sound via `nexus:play-sound` through the host `AudioEngine` (rate-limited, concurrency-capped, volume-capped `0..1`, mute/hover-gated) and coordinate motion via `nexus:motion`.
5. **Single-Range Media Streaming**: `GET/HEAD /api/v1/ui-packs/:id/files/*` and the desktop gateway serve single-range `206`/`416`, `If-Range`, and full media MIME types (`.mp4`, `.m4v`, `.mov`, `.ogg`, `.opus`, `.mp3`, `.m4a`, `.aac`, `.flac`) with consistent `Cache-Control: no-store`.
6. **CLI Theme Aliases**: `nexuscore theme list`, `nexuscore theme current`, and `nexuscore theme set <ember|plain|abyss|pack-id>` delegate to the UI pack REST endpoints.

### 14.3 合并后三主题真跑冒烟（2026-12-22）

使用 Chrome for Testing `159.0.8154.112` 在隔离数据目录执行 `apps/desktop/renderer/scripts/smoke-themes.mjs`（exit `0`）：默认打开 Ember、不透明源沙箱隔离验证通过、`plain → abyss → ember → plain` 热切换 **299–525 ms**（工作台实例保持不变）、`CLI theme set abyss` 实时切换桌面、重启网关+服务端+浏览器后保持 Abyss。

