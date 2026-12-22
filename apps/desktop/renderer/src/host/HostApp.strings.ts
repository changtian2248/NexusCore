/**
 * HostApp.tsx 的界面文案，中英双版。i18n 第二刀从组件硬编码里收过来的，
 * 术语对 docs/I18N_GLOSSARY.md；新文案直接写这里，别写回组件（齐全性测试会扫到）。
 * 带参数的写成函数，参数顺序就是调用处原来的插值顺序。
 */
import { localized } from "../i18n/locale.js";

export const hostText = localized(
  "host.app",
  {
    theActiveUiPackResponse: "活动 UI 包响应格式不合法",
    theStoredValueCanT: "存储值无法 JSON 序列化",
    uiPackHostEventSource: "[ui-pack host] 事件源启动失败",
    startup: "启动 NexusCore",
    skip: "跳过",
    loadingTheInterface: "正在加载界面…",
    canTReachTheNexusCore: "无法连接 NexusCore 服务",
    makeSureTheLocalService: "请确认本地服务已启动；界面会自动重试，也可以打开 UI 包管理器恢复。",
    retry: "重试",
    openTheUiManager: "打开 UI 管理器",
    theCurrentInterfacePackDidn: "当前界面包未响应握手（可能未接入 NexusUI SDK 或已损坏）",
    restoreTheDefaultInterface: "恢复默认界面",
    interfaceManager: "界面管理器",
    closeTheManager: "关闭管理器",
    close: "关闭",
  },
  {
    theActiveUiPackResponse: "The active UI pack response isn't in a valid shape",
    theStoredValueCanT: "The stored value can't be serialized to JSON",
    uiPackHostEventSource: "[ui-pack host] event source failed to start",
    startup: "Starting NexusCore",
    skip: "Skip",
    loadingTheInterface: "Loading the interface…",
    canTReachTheNexusCore: "Can't reach the NexusCore service",
    makeSureTheLocalService: "Make sure the local service is running; the interface retries on its own, and you can also open the UI pack manager to recover.",
    retry: "Retry",
    openTheUiManager: "Open the UI manager",
    theCurrentInterfacePackDidn: "The current interface pack didn't answer the handshake (it may not use the NexusUI SDK, or it may be broken)",
    restoreTheDefaultInterface: "Restore the default interface",
    interfaceManager: "Interface manager",
    closeTheManager: "Close the manager",
    close: "Close",
  },
);
