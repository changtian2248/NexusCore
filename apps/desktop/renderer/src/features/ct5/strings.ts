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
export const MEMORY_MODE_LABELS: Record<SessionMemoryMode, string> = {
  default: "默认",
  read_only: "本次不读取",
  disabled: "完全无记忆",
};

/** 会话记忆模式 → 中文标签。 */
export function memoryModeLabel(mode: SessionMemoryMode | string): string {
  return MEMORY_MODE_LABELS[mode as SessionMemoryMode] ?? `未知模式（${mode}）`;
}

/** 已知通知类型标签（后端 CT5 事件钩子产生的 kind）。 */
export const NOTIFICATION_KIND_LABELS: Record<string, string> = {
  "decision.requested": "待你决策",
  "budget.exhausted": "预算已用尽",
  "budget.increase_requested": "预算增额申请",
  "mission.completed": "使命完成",
  "review.completed": "独立审查完成",
  "mission.paused": "使命已暂停",
  "mission.failed": "使命失败",
};

/** 通知类型 → 中文标签（未知类型回退为「系统通知：<kind>」）。 */
export function notificationKindLabel(kind: string): string {
  const known = NOTIFICATION_KIND_LABELS[kind];
  if (known !== undefined) return known;
  const trimmed = kind.trim();
  return trimmed.length > 0 ? `系统通知：${trimmed}` : "系统通知";
}

/** 通知状态标签。 */
export const NOTIFICATION_STATUS_LABELS: Record<NotificationStatus, string> = {
  pending: "待发送",
  sent: "已发送",
  read: "已读",
  failed: "发送失败",
};

/** 通知状态 → 中文标签。 */
export function notificationStatusLabel(status: NotificationStatus | string): string {
  return NOTIFICATION_STATUS_LABELS[status as NotificationStatus] ?? `未知状态（${status}）`;
}

/** 规则提案状态标签。 */
export const RULE_PROPOSAL_STATUS_LABELS: Record<RuleProposalStatusKey, string> = {
  pending_approval: "待审批",
  approved: "已批准",
  rejected: "已拒绝",
};

/** 规则提案状态 → 中文标签。 */
export function ruleProposalStatusLabel(status: RuleProposalStatusKey | string): string {
  return RULE_PROPOSAL_STATUS_LABELS[status as RuleProposalStatusKey] ?? `未知状态（${status}）`;
}

// ---------------------------------------------------------------------------
// 使命 / 决策 / 唤醒 / 预设
// ---------------------------------------------------------------------------

/** 使命状态标签。 */
export const MISSION_STATUS_LABELS: Record<MissionStatus, string> = {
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
};

/** 使命状态 → 中文标签。 */
export function missionStatusLabel(status: MissionStatus | string): string {
  return MISSION_STATUS_LABELS[status as MissionStatus] ?? `未知状态（${status}）`;
}

/** 使命操作 → 中文标签。 */
export const MISSION_ACTION_LABELS: Record<MissionActionKey, string> = {
  start: "启动",
  pause: "暂停",
  resume: "恢复",
  wake: "唤醒",
  stop: "停止并归档",
};

/** 使命操作 → 中文标签。 */
export function missionActionLabel(action: MissionActionKey | string): string {
  return MISSION_ACTION_LABELS[action as MissionActionKey] ?? action;
}

/** 唤醒模式标签。 */
export const WAKE_MODE_LABELS: Record<WakePolicyMode, string> = {
  agent_decides: "由主 Agent 决定",
  interval: "固定间隔唤醒",
  manual_only: "仅手动唤醒",
};

/** 唤醒模式 → 中文标签。 */
export function wakeModeLabel(mode: WakePolicyMode | string): string {
  return WAKE_MODE_LABELS[mode as WakePolicyMode] ?? `未知模式（${mode}）`;
}

/** 决策权限预设标签（枚举以 contracts ct/presets.ts 为准）。 */
export const DECISION_AUTHORITY_LABELS: Record<DecisionAuthorityPreset, string> = {
  strict_supervision: "严格监督",
  collaborative_delegation: "协作托管",
  autonomous_operation: "自主运营",
  free_evolution: "自由演化",
};

/** 决策权限预设 → 中文标签。 */
export function decisionAuthorityLabel(preset: DecisionAuthorityPreset | string): string {
  return DECISION_AUTHORITY_LABELS[preset as DecisionAuthorityPreset] ?? `未知档位（${preset}）`;
}

/** 行为倾向标签。 */
export const BEHAVIOR_TENDENCY_LABELS: Record<BehaviorTendency, string> = {
  faithful_executor: "忠实执行者",
  independent_partner: "独立伙伴",
  critical_expert: "批判专家",
  creative_explorer: "创意探索者",
};

/** 行为倾向 → 中文标签。 */
export function behaviorTendencyLabel(tendency: BehaviorTendency | string): string {
  return BEHAVIOR_TENDENCY_LABELS[tendency as BehaviorTendency] ?? `未知倾向（${tendency}）`;
}

/** 资源策略标签。 */
export const RESOURCE_STRATEGY_LABELS: Record<ResourceStrategy, string> = {
  frontier: "极限探索",
  lean: "精简节约",
};

/** 资源策略 → 中文标签。 */
export function resourceStrategyLabel(strategy: ResourceStrategy | string): string {
  return RESOURCE_STRATEGY_LABELS[strategy as ResourceStrategy] ?? `未知策略（${strategy}）`;
}

/** 资源策略说明（D-039 / D-046）。 */
export function resourceStrategyHint(strategy: ResourceStrategy | string): string {
  if (strategy === "frontier") return "不设人为资源上限，上游额度用完即进入预算阻塞";
  return "按手填预算与硬上限控制，未知用量保守预留";
}

/** 决策类型标签。 */
export const DECISION_KIND_LABELS: Record<DecisionKind, string> = {
  approval: "审批请求",
  budget_increase: "预算增额",
  contract_change: "契约变更",
  policy_change: "策略变更",
  release: "发布审批",
  other: "其他",
};

/** 决策类型 → 中文标签。 */
export function decisionKindLabel(kind: DecisionKind | string): string {
  return DECISION_KIND_LABELS[kind as DecisionKind] ?? `未知类型（${kind}）`;
}

/** 决策状态标签。 */
export const DECISION_STATUS_LABELS: Record<DecisionStatus, string> = {
  proposed: "已提议",
  pending: "待处理",
  approved: "已批准",
  rejected: "已拒绝",
  deferred: "已暂缓",
  expired: "已过期",
  canceled: "已取消",
  executed: "已执行",
};

/** 决策状态 → 中文标签。 */
export function decisionStatusLabel(status: DecisionStatus | string): string {
  return DECISION_STATUS_LABELS[status as DecisionStatus] ?? `未知状态（${status}）`;
}

/** 决策可逆性标签。 */
export const DECISION_REVERSIBILITY_LABELS: Record<DecisionReversibility, string> = {
  reversible: "可逆",
  partial: "部分可逆",
  irreversible: "不可逆",
  unknown: "未知",
};

/** 决策可逆性 → 中文标签。 */
export function decisionReversibilityLabel(value: DecisionReversibility | string): string {
  return DECISION_REVERSIBILITY_LABELS[value as DecisionReversibility] ?? `未知可逆性（${value}）`;
}

// ---------------------------------------------------------------------------
// 独立审查（Fresh-Eyes）
// ---------------------------------------------------------------------------

/** 评审运行状态标签。 */
export const REVIEW_RUN_STATUS_LABELS: Record<ReviewRunStatusKey, string> = {
  pending: "待运行",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

/** 评审运行状态 → 中文标签。 */
export function reviewRunStatusLabel(status: ReviewRunStatusKey | string): string {
  return REVIEW_RUN_STATUS_LABELS[status as ReviewRunStatusKey] ?? `未知状态（${status}）`;
}

/** 评审严重度标签。 */
export const REVIEW_SEVERITY_LABELS: Record<ReviewSeverityKey, string> = {
  info: "信息",
  low: "低",
  medium: "中",
  high: "高",
  critical: "严重",
};

/** 评审严重度 → 中文标签。 */
export function reviewSeverityLabel(severity: ReviewSeverityKey | string): string {
  return REVIEW_SEVERITY_LABELS[severity as ReviewSeverityKey] ?? `未知严重度（${severity}）`;
}

/** 评审结论处置标签。 */
export const DISPOSITION_LABELS: Record<FindingDispositionLabelKey, string> = {
  unreviewed: "未处置",
  adopt: "采纳",
  trial: "试用观察",
  defer: "暂缓",
  reject: "拒绝",
  user_decision: "交用户决定",
};

/** 评审结论处置 → 中文标签。 */
export function dispositionLabel(disposition: FindingDispositionLabelKey | string): string {
  return DISPOSITION_LABELS[disposition as FindingDispositionLabelKey] ?? `未知处置（${disposition}）`;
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
export const MEMORY_ENTRY_TYPE_LABELS: Record<MemoryEntryType, string> = {
  user: "用户记忆",
  feedback: "反馈经验",
  project: "项目记忆",
  reference: "参考资料",
};

/** 记忆条目类型 → 中文标签。 */
export function memoryEntryTypeLabel(type: MemoryEntryType | string): string {
  return MEMORY_ENTRY_TYPE_LABELS[type as MemoryEntryType] ?? `未知类型（${type}）`;
}

/** 记忆条目状态标签。 */
export const MEMORY_ENTRY_STATUS_LABELS: Record<MemoryEntryStatus, string> = {
  active: "生效中",
  archived: "已归档",
  superseded: "已被取代",
};

/** 记忆条目状态 → 中文标签。 */
export function memoryEntryStatusLabel(status: MemoryEntryStatus | string): string {
  return MEMORY_ENTRY_STATUS_LABELS[status as MemoryEntryStatus] ?? `未知状态（${status}）`;
}

/** 经验验证状态标签。 */
export const NXM_VALIDATION_STATUS_LABELS: Record<NxmValidationStatus, string> = {
  unverified: "未验证",
  observed: "已观察",
  verified: "已验证",
  disputed: "有争议",
};

/** 经验验证状态 → 中文标签。 */
export function nxmValidationStatusLabel(status: NxmValidationStatus | string): string {
  return NXM_VALIDATION_STATUS_LABELS[status as NxmValidationStatus] ?? `未知状态（${status}）`;
}

/** 作用域种类标签。 */
export const SCOPE_KIND_LABELS: Record<MemoryScopeKind, string> = {
  user: "用户",
  project: "项目",
  team: "团队",
  agent: "智能体",
  mission: "使命",
};

/** 作用域种类 → 中文标签。 */
export function scopeKindLabel(kind: MemoryScopeKind | string): string {
  return SCOPE_KIND_LABELS[kind as MemoryScopeKind] ?? `未知种类（${kind}）`;
}

/** 作用域访问策略标签。 */
export const SCOPE_ACCESS_POLICY_LABELS: Record<MemoryScopeAccessPolicy, string> = {
  owner_only: "仅所有者",
  granted: "按授权访问",
  shared: "共享",
};

/** 作用域访问策略 → 中文标签。 */
export function scopeAccessPolicyLabel(policy: MemoryScopeAccessPolicy | string): string {
  return SCOPE_ACCESS_POLICY_LABELS[policy as MemoryScopeAccessPolicy] ?? `未知策略（${policy}）`;
}

/** 授权主体种类标签。 */
export const PRINCIPAL_KIND_LABELS: Record<PrincipalKindKey, string> = {
  owner: "所有者",
  session: "会话",
  agent: "智能体",
  team: "团队",
  mission: "使命",
};

/** 授权主体种类 → 中文标签。 */
export function principalKindLabel(kind: PrincipalKindKey | string): string {
  return PRINCIPAL_KIND_LABELS[kind as PrincipalKindKey] ?? `未知主体（${kind}）`;
}

/** 记忆后台任务类型标签。 */
export const MEMORY_JOB_KIND_LABELS: Record<MemoryJobKind, string> = {
  extract: "自动提取",
  dream: "周期整理（AutoDream）",
};

/** 记忆后台任务类型 → 中文标签。 */
export function memoryJobKindLabel(kind: MemoryJobKind | string): string {
  return MEMORY_JOB_KIND_LABELS[kind as MemoryJobKind] ?? `未知任务（${kind}）`;
}

/** 记忆后台任务状态标签。 */
export const MEMORY_JOB_STATUS_LABELS: Record<MemoryJobStatus, string> = {
  pending: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  skipped: "已跳过",
};

/** 记忆后台任务状态 → 中文标签。 */
export function memoryJobStatusLabel(status: MemoryJobStatus | string): string {
  return MEMORY_JOB_STATUS_LABELS[status as MemoryJobStatus] ?? `未知状态（${status}）`;
}

/** AutoDream 运行状态标签。 */
export const MEMORY_DREAM_STATUS_LABELS: Record<MemoryDreamRunStatus, string> = {
  pending: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

/** AutoDream 运行状态 → 中文标签。 */
export function memoryDreamStatusLabel(status: MemoryDreamRunStatus | string): string {
  return MEMORY_DREAM_STATUS_LABELS[status as MemoryDreamRunStatus] ?? `未知状态（${status}）`;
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
// 接管状态矩阵（静态诚实展示；由 docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md 维护）
// ---------------------------------------------------------------------------

export interface TakeoverRow {
  readonly harness: string;
  readonly mechanism: string;
  readonly status: string;
  readonly tone: "ok" | "warn" | "muted";
}

/** 七家 harness 接管状态摘要（不虚报完全接管）。 */
export const MEMORY_TAKEOVER_MATRIX: readonly TakeoverRow[] = [
  {
    harness: "cc-haha",
    mechanism: "记忆注入 + 原生记忆关闭开关 + 隔离 canary 实测",
    status: "limited（受限接管）",
    tone: "ok",
  },
  {
    harness: "codex",
    mechanism: "记忆注入 + 原生记忆关闭开关 + 隔离 canary 实测",
    status: "limited（受限接管）",
    tone: "ok",
  },
  {
    harness: "claude-code",
    mechanism: "隔离代码已接入，尚未真测",
    status: "未实测",
    tone: "warn",
  },
  {
    harness: "mcode（MiniMax Code）",
    mechanism: "隔离代码已接入，尚未真测",
    status: "未实测",
    tone: "warn",
  },
  {
    harness: "dsh",
    mechanism: "经配置 DSH_HOME 受管 home 隔离",
    status: "经配置 home（未真测）",
    tone: "warn",
  },
  {
    harness: "hermes",
    mechanism: "经配置受管 home 隔离",
    status: "经配置 home（未真测）",
    tone: "warn",
  },
  {
    harness: "antigravity",
    mechanism: "隔离方案待定",
    status: "pending",
    tone: "muted",
  },
  {
    harness: "MCP / CLI 工具桥",
    mechanism: "统一记忆工具协议桥",
    status: "未接入",
    tone: "muted",
  },
];

/** 接管状态页脚说明。 */
export const TAKEOVER_FOOTER_NOTE =
  "能力矩阵由 docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md 维护；无法证明完全接管时不宣称「单一记忆」，未实测项如实标注。";

/** D-044 自动化默认说明。 */
export const AUTOMATION_POLICY_NOTE =
  "依据 D-044：自动提取与 AutoDream 默认开启、不设额外单次/每日限额；其模型调用计入所属使命/团队预算，受预算硬上限、停止/暂停策略与用户设置约束。";
