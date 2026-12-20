/**
 * CT5 前端展示文案与枚举 → 中文标签映射。
 * 只放常量与纯函数，不依赖 React / DOM，便于组件复用与单测覆盖全部枚举值。
 */
import type {
  BehaviorTendency,
  DecisionAuthorityPreset,
  DecisionKind,
  DecisionReversibility,
  DecisionStatus,
  MemoryDreamRunStatus,
  MemoryEntryStatus,
  MemoryEntryType,
  MemoryJobKind,
  MemoryJobStatus,
  MemoryScopeAccessPolicy,
  MemoryScopeKind,
  MissionStatus,
  NxmValidationStatus,
  ResourceStrategy,
  SessionMemoryMode,
  WakePolicyMode,
} from "@nexuscore/contracts";
import type { NotificationStatus } from "@nexuscore/contracts";
import { commonText, unknownLabel } from "../../i18n/common.js";
import { localized } from "../../i18n/locale.js";
import { ct5En } from "./strings.en.js";

/** 评审结论处置（与 contracts FINDING_DISPOSITIONS 对齐）。 */
export type FindingDispositionLabelKey =
  | "unreviewed"
  | "adopt"
  | "trial"
  | "defer"
  | "reject"
  | "user_decision";

/** 评审运行状态。 */
export type ReviewRunStatusKey = "pending" | "running" | "completed" | "failed" | "cancelled";

/** 评审严重度。 */
export type ReviewSeverityKey = "info" | "low" | "medium" | "high" | "critical";

/** 作用域授权主体种类。 */
export type PrincipalKindKey = "owner" | "session" | "agent" | "team" | "mission";

/** 规则提案状态。 */
export type RuleProposalStatusKey = "pending_approval" | "approved" | "rejected";

/** 使命操作。 */
export type MissionActionKey = "start" | "pause" | "resume" | "wake" | "stop";

// ---------------------------------------------------------------------------
// 会话记忆 / 通知 / 规则提案
// ---------------------------------------------------------------------------

/** 会话记忆模式标签。 */
export const MEMORY_MODE_LABELS: Record<SessionMemoryMode, string> = localized("ct5.MEMORY_MODE_LABELS", {
  default: "默认",
  no_read: "本次不读取",
  read_only: "本次不生成",
  disabled: "完全无记忆",
}, ct5En.MEMORY_MODE_LABELS);

/** 会话记忆模式 → 中文标签。 */
export function memoryModeLabel(mode: SessionMemoryMode | string): string {
  return MEMORY_MODE_LABELS[mode as SessionMemoryMode] ?? unknownLabel("mode", mode);
}

/** 已知通知类型标签（后端 CT5 事件钩子产生的 kind）。 */
export const NOTIFICATION_KIND_LABELS: Record<string, string> = localized("ct5.NOTIFICATION_KIND_LABELS", {
  "decision.requested": "待你决策",
  "budget.exhausted": "预算已用尽",
  "budget.increase_requested": "预算增额申请",
  "mission.completed": "使命完成",
  "review.completed": "独立审查完成",
  "mission.paused": "使命已暂停",
  "mission.failed": "使命失败",
}, ct5En.NOTIFICATION_KIND_LABELS);

/** 通知类型 → 中文标签（未知类型回退为「系统通知：<kind>」）。 */
export function notificationKindLabel(kind: string): string {
  const known = NOTIFICATION_KIND_LABELS[kind];
  if (known !== undefined) return known;
  const trimmed = kind.trim();
  return trimmed.length > 0 ? commonText.systemNotificationOf(trimmed) : commonText.systemNotification;
}

/** 通知状态标签。 */
export const NOTIFICATION_STATUS_LABELS: Record<NotificationStatus, string> = localized("ct5.NOTIFICATION_STATUS_LABELS", {
  pending: "待发送",
  sent: "已发送",
  read: "已读",
  failed: "发送失败",
}, ct5En.NOTIFICATION_STATUS_LABELS);

/** 通知状态 → 中文标签。 */
export function notificationStatusLabel(status: NotificationStatus | string): string {
  return NOTIFICATION_STATUS_LABELS[status as NotificationStatus] ?? unknownLabel("status", status);
}

/** 规则提案状态标签。 */
export const RULE_PROPOSAL_STATUS_LABELS: Record<RuleProposalStatusKey, string> = localized("ct5.RULE_PROPOSAL_STATUS_LABELS", {
  pending_approval: "待审批",
  approved: "已批准",
  rejected: "已拒绝",
}, ct5En.RULE_PROPOSAL_STATUS_LABELS);

/** 规则提案状态 → 中文标签。 */
export function ruleProposalStatusLabel(status: RuleProposalStatusKey | string): string {
  return RULE_PROPOSAL_STATUS_LABELS[status as RuleProposalStatusKey] ?? unknownLabel("status", status);
}

// ---------------------------------------------------------------------------
// 使命 / 决策 / 唤醒 / 预设
// ---------------------------------------------------------------------------

/** 使命状态标签。 */
export const MISSION_STATUS_LABELS: Record<MissionStatus, string> = localized("ct5.MISSION_STATUS_LABELS", {
  draft: "草稿",
  ready: "就绪",
  running: "运行中",
  sleeping: "休眠中",
  waiting_approval: "等待审批",
  budget_blocked: "预算阻塞",
  recovering: "恢复中",
  paused: "已暂停",
  completed: "已完成",
  archived: "已归档",
}, ct5En.MISSION_STATUS_LABELS);

/** 使命状态 → 中文标签。 */
export function missionStatusLabel(status: MissionStatus | string): string {
  return MISSION_STATUS_LABELS[status as MissionStatus] ?? unknownLabel("status", status);
}

/** 使命操作 → 中文标签。 */
export const MISSION_ACTION_LABELS: Record<MissionActionKey, string> = localized("ct5.MISSION_ACTION_LABELS", {
  start: "启动",
  pause: "暂停",
  resume: "恢复",
  wake: "唤醒",
  stop: "停止并归档",
}, ct5En.MISSION_ACTION_LABELS);

/** 使命操作 → 中文标签。 */
export function missionActionLabel(action: MissionActionKey | string): string {
  return MISSION_ACTION_LABELS[action as MissionActionKey] ?? action;
}

/** 唤醒模式标签。 */
export const WAKE_MODE_LABELS: Record<WakePolicyMode, string> = localized("ct5.WAKE_MODE_LABELS", {
  agent_decides: "由主 Agent 决定",
  interval: "固定间隔唤醒",
  manual_only: "仅手动唤醒",
}, ct5En.WAKE_MODE_LABELS);

/** 唤醒模式 → 中文标签。 */
export function wakeModeLabel(mode: WakePolicyMode | string): string {
  return WAKE_MODE_LABELS[mode as WakePolicyMode] ?? unknownLabel("mode", mode);
}

/** 决策权限预设标签（枚举以 contracts ct/presets.ts 为准）。 */
export const DECISION_AUTHORITY_LABELS: Record<DecisionAuthorityPreset, string> = localized("ct5.DECISION_AUTHORITY_LABELS", {
  strict_supervision: "严格监督",
  collaborative_delegation: "协作托管",
  autonomous_operation: "自主运营",
  free_evolution: "自由演化",
}, ct5En.DECISION_AUTHORITY_LABELS);

/** 决策权限预设 → 中文标签。 */
export function decisionAuthorityLabel(preset: DecisionAuthorityPreset | string): string {
  return DECISION_AUTHORITY_LABELS[preset as DecisionAuthorityPreset] ?? unknownLabel("level", preset);
}

/** 行为倾向标签。 */
export const BEHAVIOR_TENDENCY_LABELS: Record<BehaviorTendency, string> = localized("ct5.BEHAVIOR_TENDENCY_LABELS", {
  faithful_executor: "忠实执行者",
  independent_partner: "独立伙伴",
  critical_expert: "批判专家",
  creative_explorer: "创意探索者",
}, ct5En.BEHAVIOR_TENDENCY_LABELS);

/** 行为倾向 → 中文标签。 */
export function behaviorTendencyLabel(tendency: BehaviorTendency | string): string {
  return BEHAVIOR_TENDENCY_LABELS[tendency as BehaviorTendency] ?? unknownLabel("tendency", tendency);
}

/** 资源策略标签。 */
export const RESOURCE_STRATEGY_LABELS: Record<ResourceStrategy, string> = localized("ct5.RESOURCE_STRATEGY_LABELS", {
  frontier: "极限探索",
  lean: "精简节约",
}, ct5En.RESOURCE_STRATEGY_LABELS);

/** 资源策略 → 中文标签。 */
export function resourceStrategyLabel(strategy: ResourceStrategy | string): string {
  return RESOURCE_STRATEGY_LABELS[strategy as ResourceStrategy] ?? unknownLabel("strategy", strategy);
}

/** 资源策略说明（D-039 / D-046）。 */
export function resourceStrategyHint(strategy: ResourceStrategy | string): string {
  return strategy === "frontier" ? ct5Notes.frontierHint : ct5Notes.leanHint;
}

/** 决策类型标签。 */
export const DECISION_KIND_LABELS: Record<DecisionKind, string> = localized("ct5.DECISION_KIND_LABELS", {
  approval: "审批请求",
  budget_increase: "预算增额",
  contract_change: "契约变更",
  policy_change: "策略变更",
  release: "发布审批",
  other: "其他",
}, ct5En.DECISION_KIND_LABELS);

/** 决策类型 → 中文标签。 */
export function decisionKindLabel(kind: DecisionKind | string): string {
  return DECISION_KIND_LABELS[kind as DecisionKind] ?? unknownLabel("kind", kind);
}

/** 决策状态标签。 */
export const DECISION_STATUS_LABELS: Record<DecisionStatus, string> = localized("ct5.DECISION_STATUS_LABELS", {
  proposed: "已提议",
  pending: "待处理",
  approved: "已批准",
  rejected: "已拒绝",
  deferred: "已暂缓",
  expired: "已过期",
  canceled: "已取消",
  executed: "已执行",
}, ct5En.DECISION_STATUS_LABELS);

/** 决策状态 → 中文标签。 */
export function decisionStatusLabel(status: DecisionStatus | string): string {
  return DECISION_STATUS_LABELS[status as DecisionStatus] ?? unknownLabel("status", status);
}

/** 决策可逆性标签。 */
export const DECISION_REVERSIBILITY_LABELS: Record<DecisionReversibility, string> = localized("ct5.DECISION_REVERSIBILITY_LABELS", {
  reversible: "可逆",
  partial: "部分可逆",
  irreversible: "不可逆",
  unknown: "未知",
}, ct5En.DECISION_REVERSIBILITY_LABELS);

/** 决策可逆性 → 中文标签。 */
export function decisionReversibilityLabel(value: DecisionReversibility | string): string {
  return DECISION_REVERSIBILITY_LABELS[value as DecisionReversibility] ?? unknownLabel("reversibility", value);
}

// ---------------------------------------------------------------------------
// 独立审查（Fresh-Eyes）
// ---------------------------------------------------------------------------

/** 评审运行状态标签。 */
export const REVIEW_RUN_STATUS_LABELS: Record<ReviewRunStatusKey, string> = localized("ct5.REVIEW_RUN_STATUS_LABELS", {
  pending: "待运行",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
}, ct5En.REVIEW_RUN_STATUS_LABELS);

/** 评审运行状态 → 中文标签。 */
export function reviewRunStatusLabel(status: ReviewRunStatusKey | string): string {
  return REVIEW_RUN_STATUS_LABELS[status as ReviewRunStatusKey] ?? unknownLabel("status", status);
}

/** 评审严重度标签。 */
export const REVIEW_SEVERITY_LABELS: Record<ReviewSeverityKey, string> = localized("ct5.REVIEW_SEVERITY_LABELS", {
  info: "信息",
  low: "低",
  medium: "中",
  high: "高",
  critical: "严重",
}, ct5En.REVIEW_SEVERITY_LABELS);

/** 评审严重度 → 中文标签。 */
export function reviewSeverityLabel(severity: ReviewSeverityKey | string): string {
  return REVIEW_SEVERITY_LABELS[severity as ReviewSeverityKey] ?? unknownLabel("severity", severity);
}

/** 评审结论处置标签。 */
export const DISPOSITION_LABELS: Record<FindingDispositionLabelKey, string> = localized("ct5.DISPOSITION_LABELS", {
  unreviewed: "未处置",
  adopt: "采纳",
  trial: "试用观察",
  defer: "暂缓",
  reject: "拒绝",
  user_decision: "交用户决定",
}, ct5En.DISPOSITION_LABELS);

/** 评审结论处置 → 中文标签。 */
export function dispositionLabel(disposition: FindingDispositionLabelKey | string): string {
  return DISPOSITION_LABELS[disposition as FindingDispositionLabelKey] ?? unknownLabel("disposition", disposition);
}

/** 可选的处置动作（不含 unreviewed）。 */
export const DISPOSITION_ACTIONS: readonly FindingDispositionLabelKey[] = [
  "adopt",
  "trial",
  "defer",
  "reject",
  "user_decision",
];

// ---------------------------------------------------------------------------
// 统一记忆（NexusMemory）
// ---------------------------------------------------------------------------

/** 记忆条目类型标签。 */
export const MEMORY_ENTRY_TYPE_LABELS: Record<MemoryEntryType, string> = localized("ct5.MEMORY_ENTRY_TYPE_LABELS", {
  user: "用户记忆",
  feedback: "反馈经验",
  project: "项目记忆",
  reference: "参考资料",
}, ct5En.MEMORY_ENTRY_TYPE_LABELS);

/** 记忆条目类型 → 中文标签。 */
export function memoryEntryTypeLabel(type: MemoryEntryType | string): string {
  return MEMORY_ENTRY_TYPE_LABELS[type as MemoryEntryType] ?? unknownLabel("kind", type);
}

/** 记忆条目状态标签。 */
export const MEMORY_ENTRY_STATUS_LABELS: Record<MemoryEntryStatus, string> = localized("ct5.MEMORY_ENTRY_STATUS_LABELS", {
  active: "生效中",
  archived: "已归档",
  superseded: "已被取代",
}, ct5En.MEMORY_ENTRY_STATUS_LABELS);

/** 记忆条目状态 → 中文标签。 */
export function memoryEntryStatusLabel(status: MemoryEntryStatus | string): string {
  return MEMORY_ENTRY_STATUS_LABELS[status as MemoryEntryStatus] ?? unknownLabel("status", status);
}

/** 经验验证状态标签。 */
export const NXM_VALIDATION_STATUS_LABELS: Record<NxmValidationStatus, string> = localized("ct5.NXM_VALIDATION_STATUS_LABELS", {
  unverified: "未验证",
  observed: "已观察",
  verified: "已验证",
  disputed: "有争议",
}, ct5En.NXM_VALIDATION_STATUS_LABELS);

/** 经验验证状态 → 中文标签。 */
export function nxmValidationStatusLabel(status: NxmValidationStatus | string): string {
  return NXM_VALIDATION_STATUS_LABELS[status as NxmValidationStatus] ?? unknownLabel("status", status);
}

/** 作用域种类标签。 */
export const SCOPE_KIND_LABELS: Record<MemoryScopeKind, string> = localized("ct5.SCOPE_KIND_LABELS", {
  user: "用户",
  project: "项目",
  team: "团队",
  agent: "智能体",
  mission: "使命",
}, ct5En.SCOPE_KIND_LABELS);

/** 作用域种类 → 中文标签。 */
export function scopeKindLabel(kind: MemoryScopeKind | string): string {
  return SCOPE_KIND_LABELS[kind as MemoryScopeKind] ?? unknownLabel("scopeKind", kind);
}

/** 作用域访问策略标签。 */
export const SCOPE_ACCESS_POLICY_LABELS: Record<MemoryScopeAccessPolicy, string> = localized("ct5.SCOPE_ACCESS_POLICY_LABELS", {
  owner_only: "仅所有者",
  granted: "按授权访问",
}, ct5En.SCOPE_ACCESS_POLICY_LABELS);

/** 作用域访问策略 → 中文标签。 */
export function scopeAccessPolicyLabel(policy: MemoryScopeAccessPolicy | string): string {
  return SCOPE_ACCESS_POLICY_LABELS[policy as MemoryScopeAccessPolicy] ?? unknownLabel("strategy", policy);
}

/** 授权主体种类标签。 */
export const PRINCIPAL_KIND_LABELS: Record<PrincipalKindKey, string> = localized("ct5.PRINCIPAL_KIND_LABELS", {
  owner: "所有者",
  session: "会话",
  agent: "智能体",
  team: "团队",
  mission: "使命",
}, ct5En.PRINCIPAL_KIND_LABELS);

/** 授权主体种类 → 中文标签。 */
export function principalKindLabel(kind: PrincipalKindKey | string): string {
  return PRINCIPAL_KIND_LABELS[kind as PrincipalKindKey] ?? unknownLabel("principal", kind);
}

/** 记忆后台任务类型标签。 */
export const MEMORY_JOB_KIND_LABELS: Record<MemoryJobKind, string> = localized("ct5.MEMORY_JOB_KIND_LABELS", {
  extract: "自动提取",
  dream: "周期整理（AutoDream）",
}, ct5En.MEMORY_JOB_KIND_LABELS);

/** 记忆后台任务类型 → 中文标签。 */
export function memoryJobKindLabel(kind: MemoryJobKind | string): string {
  return MEMORY_JOB_KIND_LABELS[kind as MemoryJobKind] ?? unknownLabel("job", kind);
}

/** 记忆后台任务状态标签。 */
export const MEMORY_JOB_STATUS_LABELS: Record<MemoryJobStatus, string> = localized("ct5.MEMORY_JOB_STATUS_LABELS", {
  pending: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  skipped: "已跳过",
}, ct5En.MEMORY_JOB_STATUS_LABELS);

/** 记忆后台任务状态 → 中文标签。 */
export function memoryJobStatusLabel(status: MemoryJobStatus | string): string {
  return MEMORY_JOB_STATUS_LABELS[status as MemoryJobStatus] ?? unknownLabel("status", status);
}

/** AutoDream 运行状态标签。 */
export const MEMORY_DREAM_STATUS_LABELS: Record<MemoryDreamRunStatus, string> = localized("ct5.MEMORY_DREAM_STATUS_LABELS", {
  pending: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
}, ct5En.MEMORY_DREAM_STATUS_LABELS);

/** AutoDream 运行状态 → 中文标签。 */
export function memoryDreamStatusLabel(status: MemoryDreamRunStatus | string): string {
  return MEMORY_DREAM_STATUS_LABELS[status as MemoryDreamRunStatus] ?? unknownLabel("status", status);
}

/** 记忆作用域显示名：`name (kind:id)`。 */
export function scopeDisplayName(scope: {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
}): string {
  return `${scope.name} (${scope.kind}:${scope.id})`;
}

// ---------------------------------------------------------------------------
// 接管状态：C10 起是活数据（/api/v1/memory/takeover，见 TakeoverTab.tsx）。
// 这里原来有一张静态矩阵，写着「隔离 canary 实测」「MCP 未接入」这类早过时
// 的话，版本怎么变都纹丝不动——删了，别再加回来。
// ---------------------------------------------------------------------------

export const ui = localized("ct5.ui", {
  refresh: "刷新", retry: "重试", loading: "加载中…", cancel: "取消", close: "关闭", dismiss: "关闭提示",
  title: "标题", save: "保存", saving: "保存中…", submitting: "提交中…", processing: "处理中…", creating: "创建中…",
  approve: "批准", reject: "拒绝", defer: "暂缓", reset: "重置", search: "搜索", created: "创建：", updated: "更新：",
  empty: "—", count: (n: number) => `${n} 条`, items: (n: number) => `${n} 个`,
}, ct5En.ui);

export const missionText = localized("ct5.missionText", {
  title: "使命工作空间", subtitle: "持续思考模式：自主唤醒、动态策略循环、独立审查与异步决策审批（与普通会话分离）。",
  list: "使命列表", refreshList: "刷新列表", search: "搜索使命名称或 ID", filter: "筛选使命状态", all: "全部状态",
  noMatch: "没有符合条件的使命。", empty: "暂无使命。点击「新建使命」创建第一个使命。", select: "请选择左侧使命查看详情，或新建一个使命。",
  detailLoading: "正在加载使命详情…", missing: "未找到该使命。", next: "下次唤醒：", create: "新建使命", collapse: "收起新建表单", submit: "创建使命",
  example: "例如：每周竞品简报", purpose: "使命目的", purposeHint: "为什么做这件事", objective: "使命目标", objectiveHint: "可验证的预期结果",
  mode: "唤醒模式", interval: "唤醒间隔（秒）", intervalHint: "例如 3600", authority: "决策权限", behavior: "行为倾向", strategy: "资源策略",
  created: (title: string) => `已创建使命「${title}」`, stopConfirm: (label: string) => `确定要「${label}」该使命吗？停止并归档后将不再自动唤醒。`,
  stopReason: "用户在工作空间手动停止并归档", actionDone: (label: string) => `使命已${label}`,
  contractVersion: "契约 v", contract: "使命契约", goal: "目标", why: "目的", scope: "范围", excluded: "非目标", completion: "完成策略", wake: "唤醒策略",
  completionSummary: (target: string, behind: string, deadline: string) => `达标：${target} · 落后：${behind} · 到期：${deadline}`,
  wakeSummary: (mode: string, cooldown: number, days: number, zone: string, interval: number | null) =>
    `${mode} · 最小冷却 ${cooldown} 秒 · 最长 ${days} 天 · ${zone}${interval === null ? "" : ` · 定频间隔 ${interval} 秒`}`,
  insights: "洞察与进度", cycles: "周期总数", completed: "周期完成", failed: "周期失败", running: "周期运行中", tasks: "任务总数", succeeded: "任务成功", taskFailed: "任务失败",
  pending: "待处理决策", memory: "记忆条目", reviewCount: "审查运行 / 发现", summary: "最近周期摘要：", noSummary: "暂无周期摘要",
  budget: "预算与额度", sources: "用量来源", used: "已用", reserved: "预留", available: "可用", hard: "硬上限", unknown: "未知估算", granted: "用户批准增额",
  usage: "已用与预留占比", softWarning: "已触及软提醒阈值（硬上限的 80%）。", hardWarning: "已达到硬上限：新的工作会暂停，需用户在决策中心决定追加预算。",
  events: "周期与事件", latest: "最近周期 #", noEvents: "暂无事件。", eventCount: (n: number, max: number) => `最新 ${n} 条（最多 ${max} 条，倒序）`,
  decisions: "决策中心", decisionCount: (pending: number, n: number) => `待处理 ${pending} 条 / 共 ${n} 条`, noDecisions: "暂无决策请求。",
  whyNow: "为何现在：", reversibility: "可逆性：", cost: "成本影响：", expires: "过期时间：", recommended: "推荐", impact: "影响：", risks: "风险：",
  conditions: "可选：拒绝/批准条件（conditions）", resolved: "已解决", decisionDone: (title: string, status: string) => `决策「${title}」已${status}`,
  reviews: "独立审查（Fresh-Eyes）", reviewTotal: (n: number) => `${n} 次审查`, noRuns: "暂无审查运行。", noReport: "（暂无摘要）", findings: "审查发现",
  noFindings: "该次审查没有发现项。", suggestion: "建议：", current: "当前处置：", explanation: "说明：", disposition: "处置方式", reason: "处置说明（可选）", sediment: "同时沉淀到记忆",
  submitSediment: "处置并沉淀到记忆", dispose: "提交处置", disposed: (title: string, id?: string) => `已处置「${title}」${id ? `并沉淀到记忆（${id}）` : ""}`,
}, ct5En.missionText);

export const completionLabels: Record<string, string> = localized("ct5.completionLabels", {
  maintain: "维持达标状态", expand_or_complete: "扩展或完成", complete: "完成", replan: "重新规划", request_budget: "申请预算", report: "汇报", request_extension: "申请延期",
}, ct5En.completionLabels);

export const memoryTabLabels: Record<"entries" | "index" | "automation" | "grants" | "proposals" | "legacy" | "economy" | "takeover", string> = localized("ct5.memoryTabLabels", {
  entries: "条目", index: "索引", automation: "自动提取 / AutoDream", grants: "权限", proposals: "规则提案", legacy: "旧记忆扫描导入", economy: "经济账 / 手改", takeover: "接管状态",
}, ct5En.memoryTabLabels);

export const memoryText = localized("ct5.memoryText", {
  title: "统一记忆管理", subtitle: "NexusMemory：所有 Harness 共用一套长期记忆（作用域 / 条目 / 索引 / 自动整理 / 权限 / 规则提案 / 旧记忆导入）。",
  refreshScopes: "刷新作用域", scope: "当前作用域", searchScope: "搜索作用域名称、类型或 ID", noMatch: "没有匹配的作用域", noScopes: "（暂无可选作用域）",
  newScope: "新建作用域", collapseScope: "收起新建作用域", policy: "访问策略：", owner: "所有者：", loadingScopes: "正在加载作用域…",
  emptyScopes: "暂无可选作用域。点击「新建作用域」创建一个（例如用户默认作用域 scope_user_default 由系统初始化）。",
  scopeKind: "作用域种类", name: "名称", example: "例如：项目 Alpha 记忆", scopeHint: "新作用域所有者固定为 owner，访问策略固定为「按授权访问（granted）」。",
  createScope: "创建作用域", io: "导出 / 导入", target: "目标作用域：", export: "导出 JSON", exporting: "导出中…", import: "导入 JSON", importing: "导入中…",
  generated: (name: string) => `已生成 ${name}（若未自动下载，可复制下方文本）`, copied: "已复制", copy: "复制 JSON", exportLabel: "导出 JSON 文本框（可手动复制）",
  importLabel: "导入 JSON（粘贴导出包或 { entries: [...] }；导入到当前作用域）", importHint: '{"entries":[{"type":"user","title":"标题","body_md":"正文"}]}', importHere: "导入到当前作用域", clear: "清空",
  preview: "Markdown 预览", tabs: "记忆管理分区", entries: "条目", index: "索引", automation: "自动提取 / AutoDream", grants: "权限", proposals: "规则提案", legacy: "旧记忆扫描导入", economy: "经济账 / 手改", takeover: "接管状态",
  search: "搜索当前作用域条目（留空列出最近生效条目）", currentSearch: "当前搜索：", collapse: "收起新建", newEntry: "新建条目", newHint: "写入后自动进入当前作用域与索引",
  type: "类型", shortTitle: "简短标题", optionalSummary: "摘要（可选，≤600 字）", shortSummary: "一句话摘要", body: "正文（Markdown）", bodyHint: "记忆正文内容", tagsLabel: "标签（逗号分隔）", tagsHint: "例如：偏好, 工作流",
  saveEntry: "保存条目", list: "条目列表", total: (total: number, size: number) => `共 ${total} 条（显示 ${size} 条）`, searching: "搜索中…", empty: "暂无条目。", loading: "正在加载条目详情…",
  select: "点击左侧条目查看正文、标签、来源引用与修订记录。", edit: "编辑", archive: "归档", delete: "删除", verified: "验证：", summaryLabel: "摘要（≤600 字）", saveChanges: "保存修改", summary: "摘要：",
  deleteHint: "删除会写入遗忘墓碑（防止复活），且不可恢复。", archiveHint: "归档后条目将不再出现在默认搜索与索引中（可通过导出查看）。", reason: "请填写归档/删除原因（必填）", confirmDelete: "确认删除", confirmArchive: "确认归档",
  tags: "标签", noTags: "无标签", sources: "来源引用", noSources: "无来源引用", revisions: "修订记录", noRevisions: "暂无修订记录。", noReason: "（无说明）",
}, ct5En.memoryText);

export const notificationText = localized("ct5.notificationText", {
  title: "通知中心", bell: "通知", unread: "未读", read: "已读", mark: "标记已读", all: "全部已读", open: "查看使命", empty: "暂无通知。", status: "状态：", mission: "· 使命",
  label: (n: number) => n > 0 ? `通知中心（${n} 条未读）` : "通知中心",
  relative: (seconds: number) => seconds < 60 ? "刚刚" : seconds < 3600 ? `${Math.floor(seconds / 60)} 分钟前` : seconds < 86400 ? `${Math.floor(seconds / 3600)} 小时前` : `${Math.floor(seconds / 86400)} 天前`,
}, ct5En.notificationText);

export const stripText = localized("ct5.stripText", {
  title: "会话记忆", mode: "会话记忆模式", current: "当前：", noExtract: " · 自动提取已关", priv: " · 私有",
  unloaded: "未加载", toggle: "只关回合后的自动提取；手动记住和模型写入不受影响",
  skip: "关自动提取", privateLabel: "私有会话", privateTitle: "私有会话默认不进备份",
  open: "打开记忆管理", remember: "记住…", titleLabel: "要记住的标题",
  content: "内容", contentLabel: "要记住的内容", scopeLabel: "作用域", typeLabel: "类型",
  scopeAuto: "按会话自动选", reason: "会话内显式记住",
  saved: (title: string) => `已记住（${title}）`, enabled: "已恢复本会话自动提取", stopped: "本会话不再自动提取",
  default: "已恢复默认：可读可写，回合后可自动提取",
  no_read: "本次不读取：不注入记忆索引，也没给检索工具；写入还开着",
  read_only: "本次不生成：还能读记忆，但不提取、也没给写入工具",
  disabled: "完全无记忆：不读取、不提取、记忆工具全关",
  privateOn: "已设为私有会话，默认不进备份", privateOff: "已取消私有",
  forget: "忘记…", forgetHint: "搜要忘记的条目", forgetSearch: "查找", forgetArchive: "归档", forgetDelete: "真删",
  forgetEmpty: "没搜到条目", forgotten: (title: string) => `已忘记（${title}）`,
  deleteSession: "删除会话", deletePreview: "删除这个会话会连带清掉：",
  deleteDerived: "连这个会话派生的记忆条目一起删（不勾就只摘来源引用）",
  deleteConfirm: "确认删除，不可恢复", deleteCancel: "取消", deleteRetained: "删完还会留下的：",
  writeOff: "当前模式不允许写入，先切回默认或「本次不读取」再记住。",
}, ct5En.stripText);

const ct5Notes = localized(
  "ct5.notes",
  {
    frontierHint: "探索优先，但仍受你设的硬上限约束；没设上限就是真没护栏，上游额度用完才停",
    leanHint: "按手填预算与硬上限控制，未知用量保守预留",
    automationPolicy: "依据 D-044：自动提取与 AutoDream 默认开启、不设额外单次/每日限额；其模型调用计入所属使命/团队预算，受预算硬上限、停止/暂停策略与用户设置约束。",
  },
  {
    frontierHint: "Exploration first, but your hard cap still binds. With no cap there's genuinely no guardrail — it stops when the upstream quota runs out.",
    leanHint: "Controlled by the budget you enter and the hard cap, with unknown usage reserved conservatively.",
    automationPolicy: "Per D-044, automatic extraction and AutoDream are on by default with no extra per-run or daily limits. Their model calls count against the owning mission or team budget, so hard caps, stop/pause policy, and your settings all apply.",
  },
);

/** D-044 自动化默认说明。字符串常量切不了语言，所以是函数。 */
export function automationPolicyNote(): string {
  return ct5Notes.automationPolicy;
}
