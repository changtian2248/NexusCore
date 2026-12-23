/**
 * 手机操控授权骨架契约 v1（阶段 4：协议层）。
 *
 * 严格遵循方案书 §5、§6、§7、§9：
 * 1. 三类权限显式分层：Agent/Harness 工作权限 ≠ 系统桥能力权限 ≠ 手机操控任务授权。
 *    前两者均不能跳过手机 App 内针对当前任务的显式授权。
 * 2. 长期设备配对信任 ≠ 单次任务操控授权：每个会话绑定已配对节点、目标手机与 task_id，
 *    终止态不可复活，不得把「批准一次」解释为永久开启手机控制。
 * 3. 悬浮窗停止语义为协议硬约束：未获悬浮窗权限或悬浮窗不可见不得开始操控；
 *    悬浮窗“×”按钮点击后手机端优先终止，服务端原子取消队列并拒绝后续动作。
 * 4. 应用禁用名单与金融/支付类硬禁：金融/支付类即使用户表示允许也不得放行。
 * 5. 对外发送聊天消息/发布内容等动作必须单独二次确认。
 */
import { z } from "zod";
import { NODE_PROTOCOL_VERSION } from "./nodes.js";

export const PHONE_CONTROL_PROTOCOL_VERSION = NODE_PROTOCOL_VERSION;

/** 三层权限模型（§5.4）。 */
export const AUTHORIZATION_LAYERS = [
  "harness_workspace",
  "system_bridge",
  "phone_control_task",
] as const;
export type AuthorizationLayer = (typeof AUTHORIZATION_LAYERS)[number];

/** 任务级手机操控授权状态机（§5.2 / §7）。 */
export const PHONE_CONTROL_SESSION_STATUSES = [
  "requested",
  "awaiting_auth",
  "authorized",
  "executing",
  "awaiting_external_confirm",
  "completed",
  "denied",
  "timed_out",
  "stopped",
  "interrupted",
] as const;
export type PhoneControlSessionStatus = (typeof PHONE_CONTROL_SESSION_STATUSES)[number];

export const PHONE_CONTROL_TERMINAL_STATUSES = [
  "completed",
  "denied",
  "timed_out",
  "stopped",
  "interrupted",
] as const;
export type PhoneControlTerminalStatus = (typeof PHONE_CONTROL_TERMINAL_STATUSES)[number];

const TERMINAL_SET: ReadonlySet<PhoneControlSessionStatus> = new Set(PHONE_CONTROL_TERMINAL_STATUSES);

export function isPhoneControlTerminalStatus(status: PhoneControlSessionStatus): boolean {
  return TERMINAL_SET.has(status);
}

/** 合法状态转移表。终止态不可向任何状态转移（杜绝授权复活）。 */
export const PHONE_CONTROL_ALLOWED_TRANSITIONS: Record<
  PhoneControlSessionStatus,
  readonly PhoneControlSessionStatus[]
> = {
  requested: ["awaiting_auth", "denied", "timed_out", "stopped", "interrupted"],
  awaiting_auth: ["authorized", "denied", "timed_out", "stopped", "interrupted"],
  authorized: ["executing", "awaiting_external_confirm", "completed", "stopped", "interrupted"],
  executing: ["executing", "awaiting_external_confirm", "completed", "stopped", "interrupted"],
  awaiting_external_confirm: ["executing", "completed", "stopped", "interrupted"],
  completed: [],
  denied: [],
  timed_out: [],
  stopped: [],
  interrupted: [],
};

export function isValidPhoneControlTransition(
  from: PhoneControlSessionStatus,
  to: PhoneControlSessionStatus,
): boolean {
  return PHONE_CONTROL_ALLOWED_TRANSITIONS[from].includes(to);
}

/** 操控停止来源（用于审计与协议回传）。 */
export const PHONE_CONTROL_STOP_SOURCES = [
  "agent_completed",
  "overlay_stop_button",
  "overlay_permission_revoked",
  "user_in_app_stop",
  "remote_stop",
  "bridge_disconnected",
  "peer_disconnected",
  "peer_trust_revoked",
  "auth_timeout",
  "emergency_stop",
  "system_error",
] as const;
export type PhoneControlStopSource = (typeof PHONE_CONTROL_STOP_SOURCES)[number];

/**
 * 停止来源优先级（数值越大越优先）。
 * 手机端悬浮窗“×”与全局紧急停止优先级高于远端停止或 Agent 正常完成；
 * 即使会话已处于低优先级终止态（如 remote_stop / agent_completed），
 * 迟到的高优先级强停仍会覆盖记录 stop_source 并写入审计，但绝不复活会话为活跃态。
 */
export const PHONE_CONTROL_STOP_SOURCE_PRIORITY: Record<PhoneControlStopSource, number> = {
  emergency_stop: 100,
  overlay_stop_button: 95,
  overlay_permission_revoked: 90,
  peer_trust_revoked: 85,
  user_in_app_stop: 80,
  remote_stop: 50,
  peer_disconnected: 40,
  bridge_disconnected: 40,
  system_error: 30,
  auth_timeout: 20,
  agent_completed: 10,
};

export function getPhoneControlStopPriority(source: PhoneControlStopSource | null | undefined): number {
  if (!source) return 0;
  return PHONE_CONTROL_STOP_SOURCE_PRIORITY[source] ?? 0;
}

export function shouldOverridePhoneControlStopSource(
  existing: PhoneControlStopSource | null | undefined,
  incoming: PhoneControlStopSource,
): boolean {
  return getPhoneControlStopPriority(incoming) > getPhoneControlStopPriority(existing);
}

/** 手机操作动作类型。 */
export const PHONE_CONTROL_ACTION_KINDS = [
  "tap",
  "long_press",
  "swipe",
  "input_text",
  "key_event",
  "launch_app",
  "open_url",
  "screenshot",
  "read_ui_tree",
  "send_message",
  "post_content",
  "system_shell",
  "app_freeze",
  "app_unfreeze",
  "wait",
] as const;
export type PhoneControlActionKind = (typeof PHONE_CONTROL_ACTION_KINDS)[number];

/** 对外产生内容的动作：即便在已授权会话内，每次执行前仍须单独用户确认。 */
export const EXTERNAL_CONTENT_ACTION_KINDS = ["send_message", "post_content"] as const;
const EXTERNAL_ACTION_SET: ReadonlySet<string> = new Set(EXTERNAL_CONTENT_ACTION_KINDS);

export function requiresExternalContentConfirm(kind: PhoneControlActionKind): boolean {
  return EXTERNAL_ACTION_SET.has(kind);
}

/** 需要依赖 Shizuku / ADB 系统桥的动作。 */
export const SYSTEM_BRIDGE_REQUIRED_CAPABILITY_BY_ACTION: Partial<
  Record<PhoneControlActionKind, SystemBridgeCapability>
> = {
  system_shell: "shell_exec",
  app_freeze: "freeze_app",
  app_unfreeze: "unfreeze_app",
};

export const PHONE_CONTROL_ACTION_STATUSES = [
  "queued",
  "awaiting_external_confirm",
  "dispatched",
  "succeeded",
  "failed",
  "rejected",
  "cancelled",
] as const;
export type PhoneControlActionStatus = (typeof PHONE_CONTROL_ACTION_STATUSES)[number];

export const PHONE_CONTROL_EXTERNAL_CONFIRM_STATUSES = [
  "not_required",
  "pending",
  "approved",
  "denied",
] as const;
export type PhoneControlExternalConfirmStatus = (typeof PHONE_CONTROL_EXTERNAL_CONFIRM_STATUSES)[number];

export const PHONE_CONTROL_REJECT_REASONS = [
  "session_not_authorized",
  "session_stopped",
  "session_expired",
  "overlay_unavailable",
  "overlay_permission_missing",
  "blocklisted_app",
  "financial_payment_hard_banned",
  "external_confirm_required",
  "external_confirm_denied",
  "bridge_unavailable",
  "capability_not_supported",
  "peer_untrusted",
  "sequence_conflict",
  "emergency_stop_active",
] as const;
export type PhoneControlRejectReason = (typeof PHONE_CONTROL_REJECT_REASONS)[number];

/* ----------------------------------------------------- 金融/支付硬禁与禁用名单 */

/**
 * 金融与支付类 App 硬性禁止包名清单。
 * 即使用户显式请求放行也不能覆盖；微信本体属聊天应用（发送消息另有二次确认），
 * 其钱包/支付界面通过 component 规则单独硬禁。
 */
export const FINANCIAL_PAYMENT_HARD_BAN_PACKAGES: readonly string[] = [
  "com.eg.android.AlipayGphone",
  "com.eg.android.AlipayGphoneRC",
  "com.unionpay",
  "com.unionpay.tsmservice",
  "com.icbc",
  "com.chinamworld.main",
  "com.chinamworld.bocmbci",
  "com.android.bankabc",
  "com.bankcomm.Bankcomm",
  "cmb.pb",
  "com.pingan.paces.ccms",
  "com.cib.cibmb",
  "com.spdb.spdbapp",
  "com.cebbank.mobile.cemb",
  "com.citicbank.mobile",
  "com.hxb.mobile.client",
  "com.cmbc.cc.mbank",
  "com.tencent.wallet",
  "com.jd.jrapp",
  "com.baidu.wallet",
  "com.suning.mobile.epa",
  "com.hexin.plat.android",
  "com.eastmoney.android.berlin",
  "com.google.android.apps.walletnfcrel",
  "com.paypal.android.p2pmobile",
  "com.venmo",
  "com.squareup.cash",
  "com.revolut.revolut",
  "com.coinbase.android",
  "com.binance.dev",
  "com.okinc.okex.gp",
  "io.metamask",
  "com.metamask",
];

const HARD_BAN_PACKAGE_SET = new Set(FINANCIAL_PAYMENT_HARD_BAN_PACKAGES.map((p) => p.toLowerCase()));

/** 敏感支付组件片段（例如聊天应用内嵌的钱包/支付页）。 */
export const FINANCIAL_PAYMENT_COMPONENT_PATTERNS: readonly RegExp[] = [
  /\.plugin\.wallet/i,
  /\.plugin\.remittance/i,
  /\.plugin\.luckymoney/i,
  /\.plugin\.offline/i,
  /\.wallet\./i,
  /\.pay\./i,
  /cashier/i,
  /checkout/i,
];

/** 包名关键词兜底（用分隔符边界避免误伤正常应用）。 */
export const FINANCIAL_PAYMENT_PACKAGE_PATTERN =
  /(^|[._-])(alipay|unionpay|wechatpay|tenpay|paypal|venmo|cashapp|revolut|icbc|ccb|bocmbci|bankabc|bankcomm|spdb|cebbank|citicbank|coinbase|binance|okex|metamask|bank|banking|wallet|payment|payments|ebank|mbank|securities|brokerage|crypto|walletpay)([._-]|$)/i;

/** 应用展示名关键词兜底。 */
export const FINANCIAL_PAYMENT_LABEL_PATTERN =
  /(银行|支付|钱包|证券|理财|借贷|信用卡|支付宝|云闪付|网银|交易所|比特币|crypto|wallet|banking|paypal)/i;

export interface PhoneAppTarget {
  package_name: string | null | undefined;
  app_label?: string | null | undefined;
  component_name?: string | null | undefined;
  category?: string | null | undefined;
}

export interface HardBanCheckResult {
  banned: boolean;
  matched_rule: string | null;
  reason: string | null;
}

/** 金融/支付类硬禁检查（与 Android Kotlin 端 FinancialHardBan 保持同口径）。 */
export function isHardBannedFinancialApp(target: PhoneAppTarget): HardBanCheckResult {
  const pkg = (target.package_name ?? "").trim().toLowerCase();
  const component = (target.component_name ?? "").trim();
  const label = (target.app_label ?? "").trim();
  const category = (target.category ?? "").trim().toLowerCase();

  if (category === "finance" || category === "banking" || category === "payment") {
    return {
      banned: true,
      matched_rule: `category:${category}`,
      reason: "金融与支付类应用属于硬性禁止范围，即使用户表示允许也不得由 Agent 操作",
    };
  }
  if (pkg !== "" && HARD_BAN_PACKAGE_SET.has(pkg)) {
    return {
      banned: true,
      matched_rule: `package:${pkg}`,
      reason: `应用 ${pkg} 属于金融与支付类硬性禁止清单，拒绝执行`,
    };
  }
  if (pkg !== "" && FINANCIAL_PAYMENT_PACKAGE_PATTERN.test(pkg)) {
    return {
      banned: true,
      matched_rule: "package_pattern:financial_payment",
      reason: `应用包名 ${pkg} 命中金融/支付类硬性禁止规则，拒绝执行`,
    };
  }
  if (component !== "") {
    for (const pattern of FINANCIAL_PAYMENT_COMPONENT_PATTERNS) {
      if (pattern.test(component)) {
        return {
          banned: true,
          matched_rule: `component_pattern:${pattern.source}`,
          reason: `目标页面 ${component} 属于支付/钱包敏感组件，已硬性禁止操作`,
        };
      }
    }
  }
  if (label !== "" && FINANCIAL_PAYMENT_LABEL_PATTERN.test(label)) {
    return {
      banned: true,
      matched_rule: "label_pattern:financial_payment",
      reason: `应用「${label}」命中金融/支付类硬性禁止规则，拒绝执行`,
    };
  }
  return { banned: false, matched_rule: null, reason: null };
}

export interface AppAccessEvaluation {
  allowed: boolean;
  reject_reason: PhoneControlRejectReason | null;
  matched_rule: string | null;
  hard_banned: boolean;
  blocklisted: boolean;
  reason: string | null;
}

/** 匹配用户禁用名单条目（支持大小写无关的精确包名或 pkg.* 前缀通配）。 */
export function matchesBlocklistPattern(packageName: string, pattern: string): boolean {
  const pkg = packageName.trim().toLowerCase();
  const pat = pattern.trim().toLowerCase();
  if (pkg === "" || pat === "") return false;
  if (pat.endsWith(".*")) {
    const prefix = pat.slice(0, -1); // 保留结尾的 '.'
    return pkg.startsWith(prefix) || pkg === pat.slice(0, -2);
  }
  return pkg === pat;
}

/**
 * 统一目标应用准入检查：
 * 1. 先检查金融/支付硬禁（不可被任何配置覆盖）。
 * 2. 再检查用户自定义禁用名单。
 */
export function evaluatePhoneAppAccess(
  target: PhoneAppTarget,
  userBlocklist: readonly string[],
): AppAccessEvaluation {
  const hard = isHardBannedFinancialApp(target);
  if (hard.banned) {
    return {
      allowed: false,
      reject_reason: "financial_payment_hard_banned",
      matched_rule: hard.matched_rule,
      hard_banned: true,
      blocklisted: false,
      reason: hard.reason,
    };
  }
  const pkg = (target.package_name ?? "").trim();
  if (pkg !== "") {
    for (const pattern of userBlocklist) {
      if (matchesBlocklistPattern(pkg, pattern)) {
        return {
          allowed: false,
          reject_reason: "blocklisted_app",
          matched_rule: `blocklist:${pattern}`,
          hard_banned: false,
          blocklisted: true,
          reason: `应用 ${pkg} 位于用户「禁止 AI 操作」禁用名单（规则：${pattern}）`,
        };
      }
    }
  }
  return {
    allowed: true,
    reject_reason: null,
    matched_rule: null,
    hard_banned: false,
    blocklisted: false,
    reason: null,
  };
}

export const phoneBlocklistRuleSchema = z
  .object({
    package_pattern: z.string().min(1).max(200),
    app_label: z.string().nullable(),
    reason: z.string().nullable(),
    added_by: z.string(),
    created_at: z.string(),
  })
  .strict();
export type PhoneBlocklistRule = z.infer<typeof phoneBlocklistRuleSchema>;

export const addBlocklistRuleBodySchema = z
  .object({
    package_pattern: z
      .string()
      .trim()
      .min(2)
      .max(200)
      .regex(/^[a-zA-Z0-9._-]+(\.\*)?$/, "包名规则仅支持字母、数字、点、下划线、连字符及可选结尾 .*"),
    app_label: z.string().trim().max(120).optional(),
    reason: z.string().trim().max(300).optional(),
    /** 显式拒绝任何试图把规则设成 allow/放行的参数。 */
    effect: z.literal("deny").default("deny"),
  })
  .strict();
export type AddBlocklistRuleBody = z.infer<typeof addBlocklistRuleBodySchema>;

/* ----------------------------------------------------- 悬浮窗与系统桥状态 */

export const OVERLAY_PERMISSION_STATES = ["granted", "denied", "unknown"] as const;
export type OverlayPermissionState = (typeof OVERLAY_PERMISSION_STATES)[number];

export const overlayStateSchema = z
  .object({
    permission: z.enum(OVERLAY_PERMISSION_STATES),
    visible: z.boolean(),
    draggable: z.boolean().default(true),
    showing_stop_button: z.boolean().default(false),
    active_session_id: z.string().nullable().default(null),
    x: z.number().int().nullable().default(null),
    y: z.number().int().nullable().default(null),
    reason: z.string().nullable().default(null),
    updated_at: z.string(),
  })
  .strict();
export type OverlayState = z.infer<typeof overlayStateSchema>;

export const reportOverlayStateBodySchema = z
  .object({
    permission: z.enum(OVERLAY_PERMISSION_STATES),
    visible: z.boolean(),
    draggable: z.boolean().default(true),
    showing_stop_button: z.boolean().default(false),
    active_session_id: z.string().nullable().optional(),
    x: z.number().int().nullable().optional(),
    y: z.number().int().nullable().optional(),
    reason: z.string().max(300).nullable().optional(),
  })
  .strict();
export type ReportOverlayStateBody = z.infer<typeof reportOverlayStateBodySchema>;

export const SYSTEM_BRIDGE_MODES = ["shizuku", "adb_pc", "adb_wireless", "none"] as const;
export type SystemBridgeMode = (typeof SYSTEM_BRIDGE_MODES)[number];

export const SYSTEM_BRIDGE_STATES = [
  "connected",
  "disconnected",
  "recovering",
  "needs_reactivation",
  "unsupported",
  "permission_denied",
] as const;
export type SystemBridgeState = (typeof SYSTEM_BRIDGE_STATES)[number];

export const SYSTEM_BRIDGE_CAPABILITIES = [
  "shell_exec",
  "list_processes",
  "freeze_app",
  "unfreeze_app",
  "input_inject",
  "ui_accessibility",
  "screenshot",
] as const;
export type SystemBridgeCapability = (typeof SYSTEM_BRIDGE_CAPABILITIES)[number];

export const systemBridgeStatusSchema = z
  .object({
    mode: z.enum(SYSTEM_BRIDGE_MODES),
    state: z.enum(SYSTEM_BRIDGE_STATES),
    capabilities: z.array(z.enum(SYSTEM_BRIDGE_CAPABILITIES)).default([]),
    unsupported_capabilities: z.array(z.enum(SYSTEM_BRIDGE_CAPABILITIES)).default([]),
    auto_recover_attempt: z.number().int().min(0).default(0),
    error_reason: z.string().nullable().default(null),
    updated_at: z.string(),
  })
  .strict();
export type SystemBridgeStatus = z.infer<typeof systemBridgeStatusSchema>;

export const reportBridgeStateBodySchema = z
  .object({
    mode: z.enum(SYSTEM_BRIDGE_MODES),
    state: z.enum(SYSTEM_BRIDGE_STATES),
    capabilities: z.array(z.enum(SYSTEM_BRIDGE_CAPABILITIES)).default([]),
    unsupported_capabilities: z.array(z.enum(SYSTEM_BRIDGE_CAPABILITIES)).default([]),
    auto_recover_attempt: z.number().int().min(0).max(100).default(0),
    error_reason: z.string().max(500).nullable().optional(),
  })
  .strict();
export type ReportBridgeStateBody = z.infer<typeof reportBridgeStateBodySchema>;

/* ----------------------------------------------------- 会话与动作契约 */

export const phoneControlSessionSchema = z
  .object({
    id: z.string().min(1),
    task_id: z.string().min(1),
    initiating_node_id: z.string().min(1),
    peer_id: z.string().min(1),
    target_node_id: z.string().min(1),
    purpose: z.string().min(1),
    status: z.enum(PHONE_CONTROL_SESSION_STATUSES),
    version: z.number().int().min(1),
    auth_request_hash: z.string().min(1),
    overlay_required: z.literal(true),
    overlay_permission: z.enum(OVERLAY_PERMISSION_STATES),
    overlay_visible: z.boolean(),
    /** 记录发起方当时的 Harness 预设；即便为 full_access 也不能跳过手机端授权。 */
    harness_permission_preset: z.string().nullable(),
    stop_source: z.enum(PHONE_CONTROL_STOP_SOURCES).nullable(),
    stop_reason: z.string().nullable(),
    failure_reason: z.string().nullable(),
    cancelled_action_count: z.number().int().min(0),
    requested_at: z.string(),
    authorized_at: z.string().nullable(),
    started_at: z.string().nullable(),
    ended_at: z.string().nullable(),
    expires_at: z.string(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
export type PhoneControlSession = z.infer<typeof phoneControlSessionSchema>;

export const phoneControlActionSchema = z
  .object({
    id: z.string().min(1),
    session_id: z.string().min(1),
    seq: z.number().int().min(1),
    kind: z.enum(PHONE_CONTROL_ACTION_KINDS),
    target_package: z.string().nullable(),
    target_app_label: z.string().nullable(),
    target_component: z.string().nullable(),
    target_category: z.string().nullable(),
    params: z.record(z.unknown()),
    requires_external_confirm: z.boolean(),
    external_confirm_status: z.enum(PHONE_CONTROL_EXTERNAL_CONFIRM_STATUSES),
    external_confirm_decided_by: z.string().nullable(),
    external_confirm_decided_at: z.string().nullable(),
    status: z.enum(PHONE_CONTROL_ACTION_STATUSES),
    reject_reason: z.enum(PHONE_CONTROL_REJECT_REASONS).nullable(),
    error_message: z.string().nullable(),
    result: z.record(z.unknown()).nullable(),
    idempotency_key: z.string().nullable(),
    created_at: z.string(),
    dispatched_at: z.string().nullable(),
    ended_at: z.string().nullable(),
  })
  .strict();
export type PhoneControlAction = z.infer<typeof phoneControlActionSchema>;

export const createPhoneControlSessionBodySchema = z
  .object({
    peer_id: z.string().trim().min(1).max(128),
    task_id: z.string().trim().min(1).max(128),
    purpose: z.string().trim().min(1).max(500),
    harness_permission_preset: z.string().trim().max(64).optional(),
    auth_ttl_seconds: z.number().int().min(15).max(900).default(180),
  })
  .strict();
export type CreatePhoneControlSessionBody = z.infer<typeof createPhoneControlSessionBodySchema>;

export const decidePhoneControlAuthBodySchema = z
  .object({
    decision: z.enum(["approve", "deny", "timeout"]),
    auth_request_hash: z.string().min(1),
    version: z.number().int().min(1),
    overlay_permission: z.enum(OVERLAY_PERMISSION_STATES).optional(),
    overlay_visible: z.boolean().optional(),
    reason: z.string().trim().max(300).optional(),
  })
  .strict();
export type DecidePhoneControlAuthBody = z.infer<typeof decidePhoneControlAuthBodySchema>;

export const submitPhoneControlActionBodySchema = z
  .object({
    seq: z.number().int().min(1).optional(),
    kind: z.enum(PHONE_CONTROL_ACTION_KINDS),
    target_package: z.string().trim().max(200).optional(),
    target_app_label: z.string().trim().max(120).optional(),
    target_component: z.string().trim().max(300).optional(),
    target_category: z.string().trim().max(64).optional(),
    params: z.record(z.unknown()).default({}),
    idempotency_key: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type SubmitPhoneControlActionBody = z.infer<typeof submitPhoneControlActionBodySchema>;

export const confirmExternalActionBodySchema = z
  .object({
    decision: z.enum(["approve", "deny"]),
    reason: z.string().trim().max(300).optional(),
  })
  .strict();
export type ConfirmExternalActionBody = z.infer<typeof confirmExternalActionBodySchema>;

export const stopPhoneControlSessionBodySchema = z
  .object({
    stop_source: z.enum(PHONE_CONTROL_STOP_SOURCES).default("user_in_app_stop"),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();
export type StopPhoneControlSessionBody = z.infer<typeof stopPhoneControlSessionBodySchema>;

export const completePhoneControlSessionBodySchema = z
  .object({
    summary: z.string().trim().max(500).optional(),
  })
  .strict();
export type CompletePhoneControlSessionBody = z.infer<typeof completePhoneControlSessionBodySchema>;

export const reportPhoneControlActionResultBodySchema = z
  .object({
    session_id: z.string().min(1),
    action_id: z.string().min(1),
    status: z.enum(["succeeded", "failed", "rejected", "cancelled"]),
    reject_reason: z.enum(PHONE_CONTROL_REJECT_REASONS).optional(),
    error_message: z.string().max(500).optional(),
    result: z.record(z.unknown()).optional(),
  })
  .strict();
export type ReportPhoneControlActionResultBody = z.infer<typeof reportPhoneControlActionResultBodySchema>;

/** 手机操控策略快照（下发给手机端或供前端只读展示）。 */
export const phoneControlPolicySnapshotSchema = z
  .object({
    protocol_version: z.literal(PHONE_CONTROL_PROTOCOL_VERSION),
    authorization_layers: z.array(z.enum(AUTHORIZATION_LAYERS)),
    overlay_required: z.literal(true),
    external_content_action_kinds: z.array(z.enum(EXTERNAL_CONTENT_ACTION_KINDS)),
    financial_hard_ban_packages: z.array(z.string()),
    financial_hard_ban_note: z.string(),
    user_blocklist: z.array(phoneBlocklistRuleSchema),
    harness_can_override_phone_auth: z.literal(false),
    bridge_can_override_phone_auth: z.literal(false),
    pairing_implies_phone_control: z.literal(false),
  })
  .strict();
export type PhoneControlPolicySnapshot = z.infer<typeof phoneControlPolicySnapshotSchema>;

/** 手机操控审计条目视图（覆盖 §7 必记字段）。 */
export const phoneControlAuditEntrySchema = z
  .object({
    session_id: z.string(),
    task_id: z.string(),
    initiating_node_id: z.string(),
    peer_id: z.string(),
    target_node_id: z.string(),
    status: z.enum(PHONE_CONTROL_SESSION_STATUSES),
    auth_outcome: z.enum(["pending", "approved", "denied", "timed_out", "stopped_before_auth"]),
    requested_at: z.string(),
    started_at: z.string().nullable(),
    ended_at: z.string().nullable(),
    failure_reason: z.string().nullable(),
    stop_source: z.enum(PHONE_CONTROL_STOP_SOURCES).nullable(),
    cancelled_action_count: z.number().int().min(0),
  })
  .strict();
export type PhoneControlAuditEntry = z.infer<typeof phoneControlAuditEntrySchema>;
