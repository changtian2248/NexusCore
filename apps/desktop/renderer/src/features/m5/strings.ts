/**
 * M5 设置工作空间 / 首次上手向导：枚举 → 中文标签与固定说明文案。
 * 只放常量与纯函数，不依赖 React / DOM，便于组件复用与单测。
 */
import type {
  AuthState,
  Availability,
  BackupCategory,
  BackupJobStatus,
  BackupPresetId,
  BudgetReservationStatus,
  DetectedVia,
  InstallJobPhase,
  InstallJobStatus,
  InstallableKind,
  ProfileSource,
  SlotStatus,
} from "@nexuscore/contracts";
import type { AppearancePreference } from "../../lib/appearance.js";
import { commonText, unknownLabel } from "../../i18n/common.js";
import { localized } from "../../i18n/locale.js";
import { m5En } from "./strings.en.js";

/** 设置工作空间标签页。 */
export const M5_SETTINGS_TABS = localized("m5.M5_SETTINGS_TABS", [
  // A5：实例是设置的主组织方式，放最前；旧的执行器页降回它本来的身份——安装中心。
  { id: "instances", label: "执行器实例" },
  { id: "providers", label: "供应商与凭据" },
  { id: "accounts", label: "账号与额度池" },
  { id: "executors", label: "安装中心" },
  { id: "slots", label: "槽位" },
  { id: "profiles", label: "模型画像" },
  { id: "budget", label: "额度与预算" },
  { id: "backup", label: "备份与恢复" },
  { id: "defaults", label: "全局默认" },
  { id: "about", label: "关于与帮助" },
] as const, m5En.M5_SETTINGS_TABS);

export const APPEARANCE_ACCENTS = localized<readonly { id: AppearancePreference["accent"]; label: string }[]>("m5.APPEARANCE_ACCENTS", [
  { id: "cyan", label: "青蓝" },
  { id: "violet", label: "紫色" },
  { id: "emerald", label: "翠绿" },
  { id: "amber", label: "琥珀" },
] as const, m5En.APPEARANCE_ACCENTS);

export const APPEARANCE_DENSITIES = localized<readonly { id: AppearancePreference["density"]; label: string }[]>("m5.APPEARANCE_DENSITIES", [
  { id: "comfortable", label: "舒适" },
  { id: "compact", label: "紧凑" },
] as const, m5En.APPEARANCE_DENSITIES);

export const SHORTCUT_HELP = localized("m5.SHORTCUT_HELP", [
  { keys: "Ctrl/Cmd+K", label: "打开命令面板" },
  { keys: "Ctrl/Cmd+1", label: "工作台" },
  { keys: "Ctrl/Cmd+2", label: "会话工作空间" },
  { keys: "Ctrl/Cmd+3", label: "使命工作空间" },
  { keys: "Ctrl/Cmd+4", label: "记忆工作空间" },
  { keys: "Ctrl/Cmd+5", label: "演化工作空间" },
  { keys: "Ctrl/Cmd+6", label: "设置工作空间" },
  { keys: "Ctrl+Shift+U", label: "打开或关闭宿主管理器（宿主窗口）" },
  { keys: "?", label: "打开快捷键帮助" },
  { keys: "Enter", label: "发送当前输入" },
  { keys: "Shift+Enter", label: "在输入框中换行" },
] as const, m5En.SHORTCUT_HELP);

export type SettingsTabId = (typeof M5_SETTINGS_TABS)[number]["id"];

/** 轻量 toast 回调种类（与 App pushToast 的 kind 对齐）。 */
export type M5ToastKind = "success" | "error" | "info" | "warning";

export type M5ToastFn = (kind: M5ToastKind, message: string) => void;

// ---------------------------------------------------------------------------
// 安装中心 / 执行器扫描
// ---------------------------------------------------------------------------

/** 可用性（contracts AVAILABILITIES 的真实取值）。 */
export const AVAILABILITY_LABELS: Record<Availability, string> = localized("m5.AVAILABILITY_LABELS", {
  ready: "就绪（已真测）",
  unverified: "未验证",
  probe_passed: "探针通过·未真测",
  simulated: "模拟",
  not_installed: "未安装",
  not_configured: "未配置/未登录",
  blocked: "受限/被阻塞",
  unsupported: "暂不支持",
}, m5En.AVAILABILITY_LABELS);

/** 验证轴（A1）。安装中心和向导都要把这条轴摆出来，装了不等于验过。 */
export function verificationLabel(item: {
  kind?: string | undefined;
  verification?: { level: string; verified_at: string | null; harness_version: string | null } | undefined;
}): string {
  if (item.kind === "simulated") return m5Notes.simulatedVerification;
  const verification = item.verification;
  if (verification === undefined || verification.level === "unverified") return m5Notes.unverified;
  const base = verification.level === "probe_passed" ? m5Notes.probePassed : m5Notes.e2eVerified;
  const details = [verification.verified_at, verification.harness_version]
    .filter((part): part is string => part !== null && part !== "")
    .join(" · ");
  return details === "" ? base : `${base}（${details}）`;
}

export function installStateLabel(value: string | undefined, authState: string): string {
  switch (value) {
    case "not_installed":
      return m5Notes.notInstalled;
    case "installed_unconfigured":
      return authState === "unknown" ? m5Notes.installedUnconfiguredUnknownAuth : m5Notes.installedUnconfigured;
    case "configured":
      return m5Notes.configured;
    case "blocked":
      return m5Notes.blocked;
    case "unsupported":
      return m5Notes.incompatible;
    default:
      return m5Notes.unknown;
  }
}

export function availabilityLabel(value: string): string {
  return AVAILABILITY_LABELS[value as Availability] ?? commonText.unknownBare(value);
}

/** 登录/配置状态（contracts AUTH_STATES 的真实取值）。 */
export const AUTH_STATE_LABELS: Record<AuthState, string> = localized("m5.AUTH_STATE_LABELS", {
  configured: "已配置",
  missing: "未配置/未登录",
  blocked: "受限",
  unknown: "未知",
}, m5En.AUTH_STATE_LABELS);

export function authStateLabel(value: string): string {
  return AUTH_STATE_LABELS[value as AuthState] ?? commonText.unknownBare(value);
}

/** 检测途径（contracts DETECTED_VIAS 的真实取值）。 */
export const DETECTED_VIA_LABELS: Record<DetectedVia, string> = localized("m5.DETECTED_VIA_LABELS", {
  builtin: "内置",
  config: "配置文件",
  slot: "托管槽位",
  global_npm: "全局 npm",
  path: "PATH",
  default_location: "官方默认位置",
  none: "未检测到",
}, m5En.DETECTED_VIA_LABELS);

export function detectedViaLabel(value: string): string {
  return DETECTED_VIA_LABELS[value as DetectedVia] ?? commonText.unknownBare(value);
}

/** 安装方式（contracts INSTALLABLE_KINDS 的真实取值）。 */
export const INSTALLABLE_LABELS: Record<InstallableKind, string> = localized("m5.INSTALLABLE_LABELS", {
  one_click: "可一键安装",
  manual: "需手动安装",
  builtin: "内置",
  blocked: "暂不可用",
}, m5En.INSTALLABLE_LABELS);

export function installableLabel(value: string): string {
  return INSTALLABLE_LABELS[value as InstallableKind] ?? commonText.unknownBare(value);
}

/** 安装任务状态。 */
export const INSTALL_JOB_STATUS_LABELS: Record<InstallJobStatus, string> = localized("m5.INSTALL_JOB_STATUS_LABELS", {
  queued: "排队中",
  running: "安装中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
}, m5En.INSTALL_JOB_STATUS_LABELS);

export function installJobStatusLabel(status: string): string {
  return INSTALL_JOB_STATUS_LABELS[status as InstallJobStatus] ?? unknownLabel("status", status);
}

/** 安装任务阶段。 */
export const INSTALL_JOB_PHASE_LABELS: Record<InstallJobPhase, string> = localized("m5.INSTALL_JOB_PHASE_LABELS", {
  preparing: "准备中",
  downloading: "下载中",
  verifying: "校验中",
  registering: "注册中",
  done: "完成",
}, m5En.INSTALL_JOB_PHASE_LABELS);

export function installJobPhaseLabel(phase: string): string {
  return INSTALL_JOB_PHASE_LABELS[phase as InstallJobPhase] ?? unknownLabel("phase", phase);
}

/** 槽位状态。 */
export const SLOT_STATUS_LABELS: Record<SlotStatus, string> = localized("m5.SLOT_STATUS_LABELS", {
  ready: "就绪",
  unusable: "不可用",
  unknown: "未知",
}, m5En.SLOT_STATUS_LABELS);

export function slotStatusLabel(status: string): string {
  return SLOT_STATUS_LABELS[status as SlotStatus] ?? unknownLabel("status", status);
}


// ---------------------------------------------------------------------------
// 模型画像
// ---------------------------------------------------------------------------

export const PROFILE_SOURCE_LABELS: Record<ProfileSource, string> = localized("m5.PROFILE_SOURCE_LABELS", {
  seed: "种子",
  default: "默认",
  user: "用户",
}, m5En.PROFILE_SOURCE_LABELS);

export function profileSourceLabel(source: string): string {
  return PROFILE_SOURCE_LABELS[source as ProfileSource] ?? unknownLabel("source", source);
}

// ---------------------------------------------------------------------------
// 额度与预算
// ---------------------------------------------------------------------------

/** 预留记录状态。 */
export const RESERVATION_STATUS_LABELS: Record<BudgetReservationStatus, string> = localized("m5.RESERVATION_STATUS_LABELS", {
  reserved: "预留中",
  settled: "已结算",
  released: "已释放",
}, m5En.RESERVATION_STATUS_LABELS);

export function reservationStatusLabel(status: string): string {
  return RESERVATION_STATUS_LABELS[status as BudgetReservationStatus] ?? unknownLabel("status", status);
}


// ---------------------------------------------------------------------------
// 备份与恢复
// ---------------------------------------------------------------------------

/** 备份内容类别中文标签（与 contracts BACKUP_CATEGORIES 一一对应）。 */
export const BACKUP_CATEGORY_LABELS: Record<BackupCategory, string> = localized("m5.BACKUP_CATEGORY_LABELS", {
  settings: "设置",
  prompts: "提示词",
  skills: "技能",
  memory: "记忆",
  plugins: "插件",
  secrets: "密钥/凭据",
  app_settings: "应用设置",
  sessions: "会话",
  database: "整库（团队使命记忆账本）",
}, m5En.BACKUP_CATEGORY_LABELS);

export function backupCategoryLabel(category: string): string {
  return BACKUP_CATEGORY_LABELS[category as BackupCategory] ?? unknownLabel("category", category);
}

export const BACKUP_PRESET_LABELS: Record<BackupPresetId, string> = localized("m5.BACKUP_PRESET_LABELS", {
  settings: "轻量备份（仅设置）",
  standard: "标准备份（设置 + 技能 + 记忆）",
  full: "无损换机迁移（整库 + 各家设置 + 密钥）",
  custom: "自定义备份",
}, m5En.BACKUP_PRESET_LABELS);

export function backupPresetLabel(preset: string): string {
  return BACKUP_PRESET_LABELS[preset as BackupPresetId] ?? unknownLabel("preset", preset);
}

export const BACKUP_JOB_KIND_LABELS: Record<string, string> = localized("m5.BACKUP_JOB_KIND_LABELS", {
  backup: "备份",
  restore: "恢复",
}, m5En.BACKUP_JOB_KIND_LABELS);

export function backupJobKindLabel(kind: string): string {
  return BACKUP_JOB_KIND_LABELS[kind] ?? kind;
}

export const BACKUP_JOB_STATUS_LABELS: Record<BackupJobStatus, string> = localized("m5.BACKUP_JOB_STATUS_LABELS", {
  queued: "排队中",
  running: "运行中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
}, m5En.BACKUP_JOB_STATUS_LABELS);

export function backupJobStatusLabel(status: string): string {
  return BACKUP_JOB_STATUS_LABELS[status as BackupJobStatus] ?? unknownLabel("status", status);
}



// ---------------------------------------------------------------------------
// 关于与帮助
// ---------------------------------------------------------------------------

export const ABOUT_VERSION = "0.1.0";


export const ABOUT_SHORTCUTS: readonly { readonly keys: string; readonly label: string }[] = SHORTCUT_HELP;


/** 固定说明文案。字符串常量切不了语言，所以收进字典，组件读 m5Notes.xxx。 */
export const m5Notes = localized(
  "m5.notes",
  {
    simulatedVerification: "不参与验证（模拟）",
    unverified: "未验证",
    probePassed: "零成本探针通过",
    e2eVerified: "真实端到端通过",
    notInstalled: "未安装",
    installedUnconfigured: "已安装，未配置",
    installedUnconfiguredUnknownAuth: "已安装，未配置（登录状态未知）",
    configured: "已配置",
    blocked: "已封禁",
    incompatible: "不兼容",
    unknown: "未知",
    installNotice: "不静默安装：真实 npm 安装受网络与权限影响，失败请看错误信息；只有你点击并确认后才会创建安装任务。",
    slotIsolation: "DSH 多版本槽位隔离：每个槽位拥有独立的 home 与插件目录，互不污染；0.1.x 部分版本只读成员限制见文档 docs/DSH_VERSION_MATRIX.md。",
    budgetNotice: "额度来自本地台账与手填配置 + 本机只读探测；不访问供应商额度接口，不读取任何凭据。来源标签按台账拆分如实标注官方用量、本地估算、模拟数字、未知、手填预算与批准增额；没拆分就说未拆分，不默认挂官方。",
    backupPasswordWarning: "忘记密码将永久无法恢复：NexusCore 不保存口令，也不提供找回或后门密钥。",
    backupSessions: "包含会话记录会增大归档体积。私有会话和关了记忆的会话默认不进备份，除非你在下面显式勾选。",
    backupSecrets: "带 API Key 必须设密码，整包加密。OAuth 登录态永远不进包，恢复后走官方登录。无损换机迁移是当前按推荐默认推进的覆盖面，还待青柠最终点头。",
    backupRestoreConfirm: "确认恢复该备份？恢复前会自动快照，失败整体回滚；使命和唤醒恢复后一律暂停",
    aboutTheme: "主题模式可在设置的界面与 UI 包页切换；强调色、舒适/紧凑密度与减少动效会即时应用并独立保存在本机。",
    aboutDataDir: "数据目录默认是 ~/.nexuscore（可通过环境变量 NEXUSCORE_DATA_DIR 覆盖）；会话、使命、团队、记忆、备份与运行期文件都保存在该目录内。",
    knownLimits: [
      "真实 npm 联网安装与真实 registry 拉取、真实 harness 槽位启动仍待联网与授权验证（见 docs/VERIFICATION_M2.5.md）。",
      "统一记忆接管仅 cc-haha / codex 做过隔离 canary 实测；claude-code、mcode、dsh、hermes 仅接入隔离代码未真测，antigravity 待定；MCP/CLI 记忆工具桥尚未接入（见 docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md）。",
      "额度面板只读展示本机探测结果 + 本地台账/手填预算，不访问任何供应商额度接口，也不读取凭据。",
      "备份是带 Ed25519 签名的 ZIP；dsh 插件只给出重装清单，不自动联网安装。OAuth 登录态不进包，恢复后要重新登录。",
      "首次向导仅在你点击并确认后创建安装任务，不静默安装任何东西。",
    ],
  },
  {
    simulatedVerification: "Not part of verification (simulated)",
    unverified: "Unverified",
    probePassed: "Zero-cost probes passed",
    e2eVerified: "Verified end to end",
    notInstalled: "Not installed",
    installedUnconfigured: "Installed, not configured",
    installedUnconfiguredUnknownAuth: "Installed, not configured (sign-in state unknown)",
    configured: "Configured",
    blocked: "Blocked",
    incompatible: "Incompatible",
    unknown: "Unknown",
    installNotice: "Nothing installs silently. Real npm installs depend on your network and permissions, so check the error if one fails; an install job only exists after you click and confirm.",
    slotIsolation: "DSH slots keep versions apart: each slot has its own home and plugin directory, so they can't pollute each other. Some 0.1.x versions limit members to read-only — see docs/DSH_VERSION_MATRIX.md.",
    budgetNotice: "Quota figures come from the local ledger, what you enter by hand, and read-only local probes. NexusCore doesn't call provider quota APIs and doesn't read credentials. Source labels follow the ledger breakdown exactly — provider-reported, local estimate, simulated, unknown, manual budget, approved increases — and when there's no breakdown, it says so instead of claiming provider numbers.",
    backupPasswordWarning: "Forget the password and the backup is gone for good. NexusCore doesn't store it, and there's no recovery or backdoor key.",
    backupSessions: "Including sessions makes the archive bigger. Private sessions and sessions with memory off stay out by default, unless you tick them in below.",
    backupSecrets: "Anything carrying API keys needs a password, and the whole archive gets encrypted. OAuth sign-ins never go into the package — after a restore you sign in again through the official flow. Lossless machine-to-machine migration is the recommended scope we built to; it still awaits Qingning's final sign-off.",
    backupRestoreConfirm: "Restore this backup? NexusCore snapshots the current state first and rolls everything back if the restore fails; missions and wake-ups always come back paused",
    aboutTheme: "Switch the theme under Settings → Interface & UI packs. Accent color, comfortable/compact density, and reduced motion apply immediately and stay saved on this machine.",
    aboutDataDir: "The data directory defaults to ~/.nexuscore (override it with NEXUSCORE_DATA_DIR). Sessions, missions, teams, memory, backups, and runtime files all live there.",
    knownLimits: [
      "Real npm installs over the network, real registry fetches, and launching real executor slots still need networked, authorized verification (see docs/VERIFICATION_M2.5.md).",
      "Memory takeover has isolation canaries only for cc-haha and codex. claude-code, mcode, dsh, and hermes have isolation code that hasn't been run for real, antigravity is still pending, and the MCP/CLI memory tool bridge isn't wired up yet (see docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md).",
      "The quota panel only shows local probes plus the local ledger and budgets you enter. It doesn't call any provider quota API and doesn't read credentials.",
      "Backups are ZIP archives with an Ed25519 signature. dsh plugins come back as a reinstall list, not an automatic network install, and OAuth sign-ins aren't in the package, so you sign in again after a restore.",
      "The setup wizard creates install jobs only after you click and confirm. It never installs anything silently.",
    ],
  },
);
