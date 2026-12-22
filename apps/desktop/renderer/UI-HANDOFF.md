# 桌面视图交接 · 2026-12-22

基线 af4d03b。只改 renderer、Tauri 窗口和托盘视图。未修改服务端、网关、共享契约。

## 接口与遗留

- 工作台的预算、调度分别读取 quota-center、dispatch/rules。团队成员和消息页使用 identity、identity/rotate、messages/:mid/verify。设置的安全、诊断、界面与 UI 包分别接入 security/sandbox、ops/resource-budget、runtime/desktop 与 runtime/autostart。接口以 PROGRESS-gemini.md 列出的后端交接版本为准。基线缺少新路由，须合入对应服务和配套 contracts 后一起构建。旧版 contracts 会拒绝新版供应商数据中的代理凭据状态字段，影响登录向导和实例列表。
- 托盘菜单“暂停全部”保留禁用。未找到可恢复的全局暂停接口，需后端提供暂停、恢复和当前状态，明确覆盖范围。紧急停止会取消工作，不能替代暂停。
- 系统托盘使用原生菜单和四种图形。WebView 在托盘创建后向 runtime/tray/attach 登记，按实际 effective_close_behavior 决定隐藏或退出。没有可用托盘时关闭会退出。退出复用宿主清理网关的原有流程。需在有系统托盘的桌面验证图标、关窗、恢复、退出以及操作系统自启注册和登录后最小化。此次未修改真实自启项。
- 宽度不超过 680 CSS 像素时显示只读视图。此布局不授予远程访问，也不改变服务权限。首次向导复用实例登录、主题选择与新建会话。未使用个人账号进行第三方登录或真实推理。

## 验收

- renderer 类型检查、生产构建、34 文件 334 项测试及三主题冒烟通过。Tauri cargo check --locked --offline 通过。托盘 WebView 状态脚本有模拟测试，原生菜单未做系统实机验收。
- Chrome 159，1440 × 900，省电档，scripts/measure-themes.mjs 测得 Plain、Ember、Abyss 的空闲单核 CPU 分别为 1.8%、6.5%、3.6%，最低每秒 rAF 均为 60。满足项目 8% 和 30 Hz 门槛。热切换 304–489 ms。未覆盖原生托盘进程开销。
- 截图联调用本地后端工作树 4c37e9f 的构建及配套 contracts，renderer 使用本次源码。临时目录内录入手动及估算窗口、冷却、规则、模拟会话与团队。检查首次打开、实例加载、规则命中与编辑、默认自启关闭、关窗选项、390 × 844 只读布局、团队身份。未执行真实令牌轮换。
- 合并构建后在 renderer 目录设置 NEXUSCORE_BROWSER 和 NEXUSCORE_THEME_EVIDENCE，前台执行 node scripts/preview-control.mjs。跨工作树可用 NEXUSCORE_TEST_RUNTIME_DIR 指定 apps/server，NEXUSCORE_TEST_RENDERER_DIR 指定配套 renderer 产物目录。脚本使用临时服务、网关与浏览器配置，结束时关闭。
