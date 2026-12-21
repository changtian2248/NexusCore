/**
 * AboutPanel.tsx 的界面文案，中英双版。i18n 第二刀从组件硬编码里收过来的，
 * 术语对 docs/I18N_GLOSSARY.md；新文案直接写这里，别写回组件（齐全性测试会扫到）。
 * 带参数的写成函数，参数顺序就是调用处原来的插值顺序。
 */
import { localized } from "../../../i18n/locale.js";

export const aboutText = localized(
  "m5.about",
  {
    aboutHelp: "关于与帮助",
    versionInformationTheDataDirectory: "版本信息、数据目录、已知限制、快捷键与性能测量记录。",
    aLocalFirstDesktopApp: "本地优先的多执行器协作桌面应用（Tauri 2 桌面壳 + React 19 界面 + 本地 Fastify 服务 + 统一记忆引擎 NexusMemory）。",
    repositoryHttpsGithubComChangtian: "仓库：https://github.com/changtian2248/NexusCore · 许可证：MIT + NO ANTHROPIC",
    theseDocumentPathsArePlain: "本文档路径仅为文字说明，不打开外部链接：docs/ROADMAP.md、docs/PRODUCT_DECISIONS.md、docs/BACKUP_SPEC.md。",
    dataDirectory: "数据目录",
    theSettingsWorkspaceShowsLocal: "设置工作空间只读展示本机探测结果与公开路径；Profile / 槽位 / 备份 / 预算的编辑都只写入 NexusCore 数据目录内。",
    capabilityMatrixAndKnownLimitations: "能力矩阵与已知限制摘要",
    maintenanceDocumentsPlainTextPaths: "维护文档（文字路径，不外链）：docs/DSH_VERSION_MATRIX.md、docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md、 docs/VERIFICATION_M2.5.md、docs/VERIFICATION_CT5.md。",
    keyboardShortcuts: "快捷键",
    ctrlCmd15Switches: "Ctrl/Cmd+1..6 切换工作空间，Ctrl/Cmd+K 打开命令面板；焦点在可编辑控件内时不会抢占输入。",
    whatItDoes: "作用",
    themeSwitching: "主题切换",
    buildLine: (commit: unknown, builtAt: unknown, platform: unknown) => `构建：commit ${commit} · ${builtAt} · ${platform}。报问题时带上这个 commit，就能对齐你装的是哪份代码。`,
    buildDirty: "（工作区带着未提交改动打的包）",
    buildDev: "开发构建：没有打包信息，所以没有 commit 可报。正式安装包这里会显示构建 commit。",
    closeWindowStops: "关掉这个窗口，服务端和正在跑的使命就停了。NexusCore 现在不驻留托盘、不开机自启；想让任务在关窗口后继续跑，可以在终端里用 nexuscore 命令拉起服务端。",
  },
  {
    aboutHelp: "About & help",
    versionInformationTheDataDirectory: "Version information, the data directory, known limitations, keyboard shortcuts, and the performance measurements.",
    aLocalFirstDesktopApp: "A local-first desktop app for working with several executors together (Tauri 2 desktop shell + React 19 UI + a local Fastify service + the NexusMemory unified memory engine).",
    repositoryHttpsGithubComChangtian: "Repository: https://github.com/changtian2248/NexusCore · License: MIT + NO ANTHROPIC",
    theseDocumentPathsArePlain: "These document paths are plain text, not external links: docs/ROADMAP.md, docs/PRODUCT_DECISIONS.md, docs/BACKUP_SPEC.md.",
    dataDirectory: "Data directory",
    theSettingsWorkspaceShowsLocal: "The Settings workspace shows local probe results and public paths read-only; edits to profiles, slots, backups, and budgets only ever write inside the NexusCore data directory.",
    capabilityMatrixAndKnownLimitations: "Capability matrix and known limitations, in short",
    maintenanceDocumentsPlainTextPaths: "Maintenance documents (plain-text paths, not links): docs/DSH_VERSION_MATRIX.md, docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md, docs/VERIFICATION_M2.5.md, docs/VERIFICATION_CT5.md.",
    keyboardShortcuts: "Keyboard shortcuts",
    ctrlCmd15Switches: "Ctrl/Cmd+1..6 switches workspaces and Ctrl/Cmd+K opens the command palette; neither steals input while focus is in an editable control.",
    whatItDoes: "What it does",
    themeSwitching: "Theme switching",
    buildLine: (commit: unknown, builtAt: unknown, platform: unknown) => `Build: commit ${commit} · ${builtAt} · ${platform}. Include this commit in a bug report and we can tell exactly which code you are running.`,
    buildDirty: " (packaged with uncommitted changes in the working tree)",
    buildDev: "Development build: there is no packaging info, so there is no commit to report. A real installer shows its build commit here.",
    closeWindowStops: "Closing this window stops the server and any running missions. NexusCore does not sit in the tray or start with your computer right now; to keep work running after closing the window, start the server from a terminal with the nexuscore command.",
  },
);
