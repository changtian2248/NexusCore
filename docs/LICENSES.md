# NexusCore 依赖与许可清单（v0.1.0）

> **项目自身许可证**：MIT + NO ANTHROPIC（见根目录 LICENSE，NO ANTHROPIC 为硬条款），完整条款见仓库根目录 `LICENSE`。
> 本清单为**人工整理**，用于说明 NexusCore 0.1.0 安装包/便携包中随附或使用的第三方组件及其许可证（第三方组件仍适用其各自许可证）。
> **以各包自身 `LICENSE` / `NOTICE` 原文为准**；发布前建议用 `license-checker`（npm）或 `cargo-about`/`cargo-deny`（Rust）对实际锁文件复核。
> 版本号取自当前 `pnpm-lock.yaml` 与 `apps/desktop/src-tauri/Cargo.toml` 口径（M6-BE-01）；许可证字段以各包 `package.json` / crate 元数据为准。

## 1. 随 Windows/Linux 包分发的组件

| 组件 | 版本（当前） | 用途 / 位置 | 许可证 | 备注 |
| --- | --- | --- | --- | --- |
| Node.js（`node.exe` / `node`） | 26.13.1（要求 ≥ 24） | 随包运行时 `resources/node/`，用于启动网关与本地运行时 | MIT，并包含其捆绑的第三方组件许可（V8：BSD-3-Clause；OpenSSL：Apache-2.0；ICU、zlib 等见 Node.js 发行包 `LICENSE`） | 复制自本机 `C:\Program Files\nodejs\node.exe`（可用 `-NodeExe` 覆盖）；分发时请随附 Node.js 的 LICENSE 文本（见 Node.js 官方发行包） |
| fastify | 5.12.10 | `@nexuscore/server` HTTP 服务（随 `resources/app/runtime/node_modules`） | MIT | 传递依赖（`@fastify/*`、`pino`、`light-my-request`、`avvio` 等）以各自 `LICENSE` 为准，多为 MIT / ISC / BSD-2-Clause |
| ws | 8.23.3 | `@nexuscore/server` WebSocket（随 runtime） | MIT | 可选原生加速模块（`bufferutil` / `utf-8-validate`）未安装、未随包 |
| zod | 3.25.76 | `@nexuscore/contracts` 运行时校验（随 runtime 内的 contracts 副本） | MIT | — |
| @nexuscore/contracts | 0.1.0 | 契约 v1（zod schema、类型、错误码） | 本项目私有（`private: true`，未声明开源许可证） | 工作区包；`pnpm deploy` 复制到 runtime 的 `node_modules/@nexuscore/contracts` |
| @nexuscore/server | 0.1.0 | 本地运行时（HTTP + WebSocket + SQLite） | 本项目私有 | 同上，编译产物 `dist/` + hoisted 生产依赖 |
| @nexuscore/renderer | 0.1.0 | 内置默认界面 + UI Host（`host.html` / `index.html` / `assets/*`） | 本项目私有 | 构建产物随包；React 已打包进静态资源 |
| react / react-dom | 19.3.1 | 默认界面与 UI Host | MIT | 已打包进 `resources/app/renderer/assets/*` |
| Tauri（`tauri` crate） | 2.11.1 | 桌面壳（`NexusCore.exe` / `NexusCore`） | MIT 或 Apache-2.0（双许可，使用者可选其一） | 静态链接进壳二进制 |
| `tauri-build` | 2.6.1 | 壳构建脚本（仅构建期） | MIT 或 Apache-2.0 | 不随包 |
| tao | 0.35.2 | Tauri 窗口/事件循环传递依赖 | MIT 或 Apache-2.0 | 静态链接进壳二进制 |
| wry | 0.55.1 | Tauri WebView 绑定传递依赖 | MIT 或 Apache-2.0 | 静态链接进壳二进制 |
| serde / serde_json | 1.x（按 `Cargo.lock`） | 壳内配置/JSON 处理 | MIT 或 Apache-2.0 | 静态链接进壳二进制 |
| tokio | 1.x（按 `Cargo.lock` 传递） | Tauri 异步运行时传递依赖 | MIT | 静态链接进壳二进制 |
| 其他 Rust 传递依赖 | 按 `apps/desktop/src-tauri/Cargo.lock` | Tauri/tao/wry 引入（`windows-*`、`webkit2gtk` 绑定、`http` 等） | 以各 crate `LICENSE` 为准（常见 MIT / Apache-2.0 / BSD-3-Clause / MPL-2.0） | 发布前建议用 `cargo about` 生成完整清单 |
| WebView2 Runtime | 系统自带（Microsoft Edge WebView2） | 渲染 WebView（Windows 10/11 通常已内置） | Microsoft 软件许可条款 / WebView2 分发条款 | 不随 NexusCore 安装包分发；由系统或用户另行安装 |

## 2. 仅构建期使用（不随包分发）

| 组件 | 版本（当前） | 用途 | 许可证 |
| --- | --- | --- | --- |
| pnpm | 12.26.0 | 依赖管理与 `pnpm deploy` | MIT |
| TypeScript | 5.9.3 | 类型检查 / 编译 | Apache-2.0 |
| Vite | 8.4.4 | 渲染界面构建 | MIT |
| @vitejs/plugin-react | 6.3.1 | React 构建插件 | MIT |
| Vitest | 5.1.2 | 单元测试 | MIT |
| @types/node、@types/react、@types/react-dom、@types/ws | 24.x / 19.x / 8.x | 类型声明（仅开发） | MIT |
| Rust / cargo 工具链 | 1.100.1（构建机） | 编译 Tauri 壳 | MIT / Apache-2.0（rustc 含 MIT/ Apache-2.0/BSD 等第三方许可） |
| NSIS（`makensis.exe`） | 3.13 | 生成 Windows 安装器（仅构建工具，**不随包**） | zlib/libpng 许可（`License.txt`；包含 bzip2、LZMA 等组件许可）。NSIS 官方允许自由使用与分发由其生成的安装程序 |
| appimagetool（可选） | CI/维护者自备 | 生成 Linux AppImage（仅构建工具） | MIT（AppImageKit） |

## 3. 说明与限制

- **WebView2**：Windows 10/11 通常已内置 Microsoft Edge WebView2 Runtime；NexusCore 不打包 WebView2 安装器，缺失时需用户自行安装。
- **NSIS 许可提示**：NSIS 本身采用 zlib/libpng 许可，生成的安装程序不受 NSIS 许可约束；本仓库的 `packaging/windows/nexuscore.nsi` 为本项目原创脚本。
- **字体 / 图标**：默认界面使用系统字体栈与内联 SVG 图标（见 `apps/desktop/renderer`），未随包分发第三方字体或图标库；桌面壳图标由本项目生成（`apps/desktop/src-tauri/icons/`）。
- **示例 UI 包**（`examples/ui-packs/hello-pack`）为项目原创示例，不随安装包分发。
- 本清单**未逐一核对**传递依赖的完整集合；如用于对外发布，请以锁文件为基础执行许可证扫描并补充完整第三方声明文件（如 `THIRD_PARTY_NOTICES`）。
- 真实 harness（`codex`、`cc-haha`、`dsh`、`mcode`、`claude-code`、`hermes`、`antigravity`）**不随包分发**，由用户在本机自行安装并遵守各自的许可与条款。
