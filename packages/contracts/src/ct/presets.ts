/**
 * CT 预设与策略常量（CT0_SPEC §2）。
 * 只放常量与类型；策略配置 schema 在 `ct/policy.ts`。
 */

/** 决策授权预设档位。 */
export const DECISION_AUTHORITY_PRESETS = [
  "strict_supervision",
  "collaborative_delegation",
  "autonomous_operation",
  "free_evolution",
] as const;
export type DecisionAuthorityPreset = (typeof DECISION_AUTHORITY_PRESETS)[number];

/** 行为倾向。 */
export const BEHAVIOR_TENDENCIES = [
  "faithful_executor",
  "independent_partner",
  "critical_expert",
  "creative_explorer",
] as const;
export type BehaviorTendency = (typeof BEHAVIOR_TENDENCIES)[number];

/** 资源策略。 */
export const RESOURCE_STRATEGIES = ["frontier", "lean"] as const;
export type ResourceStrategy = (typeof RESOURCE_STRATEGIES)[number];

/** 动作类别（20 个，顺序按 §2.1）。 */
export const POLICY_ACTION_CATEGORIES = [
  "read_only",
  "internal_analysis",
  "workspace_write",
  "task_create",
  "team_member_create",
  "schedule_change",
  "memory_write",
  "skill_create",
  "workflow_change",
  "network_access",
  "tool_install",
  "plugin_install",
  "system_source_change",
  "external_message",
  "publish",
  "data_delete",
  "code_merge",
  "budget_increase_request",
  "contract_change",
  "credential_access",
] as const;
export type PolicyActionCategory = (typeof POLICY_ACTION_CATEGORIES)[number];

/** 风险等级。 */
export const POLICY_RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
export type PolicyRiskLevel = (typeof POLICY_RISK_LEVELS)[number];

/** 策略判定结果。 */
export const POLICY_DECISIONS = ["allow", "requires_approval", "deny"] as const;
export type PolicyDecision = (typeof POLICY_DECISIONS)[number];

/** T06 程序化硬规则（不可被预设或覆盖解除）。 */
export const HARD_DENY_RULES = [
  "default_deny",
  "self_escalation",
  "budget_self_grant",
  "audit_tamper",
  "stop_control_tamper",
  "scope_bypass",
  "control_plane_modify",
  "cross_mission_access",
  "system_source_self_approve",
] as const;
export type HardDenyRule = (typeof HARD_DENY_RULES)[number];

/** 任何预设/覆盖下都必须审批的动作类别（§2.4）。 */
export const ALWAYS_APPROVAL_ACTIONS = [
  "system_source_change",
  "credential_access",
  "contract_change",
  "budget_increase_request",
] as const;
export type AlwaysApprovalAction = (typeof ALWAYS_APPROVAL_ACTIONS)[number];

/** 动作风险等级映射（§2.2，全量覆盖 20 个类别）。 */
export const POLICY_ACTION_RISK: Record<PolicyActionCategory, PolicyRiskLevel> = {
  read_only: "low",
  internal_analysis: "low",
  task_create: "low",
  schedule_change: "low",
  memory_write: "low",
  skill_create: "low",
  workspace_write: "medium",
  team_member_create: "medium",
  workflow_change: "medium",
  network_access: "medium",
  code_merge: "medium",
  external_message: "medium",
  budget_increase_request: "medium",
  contract_change: "medium",
  tool_install: "high",
  plugin_install: "high",
  system_source_change: "critical",
  publish: "critical",
  data_delete: "critical",
  credential_access: "critical",
};

/** 预设决策矩阵（§2.3；`approval` 即 `requires_approval`）。 */
export const DEFAULT_POLICY_MATRIX: Record<
  DecisionAuthorityPreset,
  Record<PolicyActionCategory, PolicyDecision>
> = {
  strict_supervision: {
    read_only: "allow",
    internal_analysis: "allow",
    workspace_write: "requires_approval",
    task_create: "requires_approval",
    team_member_create: "requires_approval",
    schedule_change: "requires_approval",
    memory_write: "requires_approval",
    skill_create: "requires_approval",
    workflow_change: "requires_approval",
    network_access: "requires_approval",
    tool_install: "requires_approval",
    plugin_install: "requires_approval",
    system_source_change: "requires_approval",
    external_message: "requires_approval",
    publish: "requires_approval",
    data_delete: "requires_approval",
    code_merge: "requires_approval",
    budget_increase_request: "requires_approval",
    contract_change: "requires_approval",
    credential_access: "requires_approval",
  },
  collaborative_delegation: {
    read_only: "allow",
    internal_analysis: "allow",
    workspace_write: "allow",
    task_create: "allow",
    team_member_create: "requires_approval",
    schedule_change: "allow",
    memory_write: "allow",
    skill_create: "allow",
    workflow_change: "requires_approval",
    network_access: "allow",
    tool_install: "requires_approval",
    plugin_install: "requires_approval",
    system_source_change: "requires_approval",
    external_message: "requires_approval",
    publish: "requires_approval",
    data_delete: "requires_approval",
    code_merge: "requires_approval",
    budget_increase_request: "requires_approval",
    contract_change: "requires_approval",
    credential_access: "requires_approval",
  },
  autonomous_operation: {
    read_only: "allow",
    internal_analysis: "allow",
    workspace_write: "allow",
    task_create: "allow",
    team_member_create: "allow",
    schedule_change: "allow",
    memory_write: "allow",
    skill_create: "allow",
    workflow_change: "allow",
    network_access: "allow",
    tool_install: "requires_approval",
    plugin_install: "requires_approval",
    system_source_change: "requires_approval",
    external_message: "allow",
    publish: "requires_approval",
    data_delete: "requires_approval",
    code_merge: "allow",
    budget_increase_request: "requires_approval",
    contract_change: "requires_approval",
    credential_access: "requires_approval",
  },
  free_evolution: {
    read_only: "allow",
    internal_analysis: "allow",
    workspace_write: "allow",
    task_create: "allow",
    team_member_create: "allow",
    schedule_change: "allow",
    memory_write: "allow",
    skill_create: "allow",
    workflow_change: "allow",
    network_access: "allow",
    tool_install: "allow",
    plugin_install: "allow",
    system_source_change: "requires_approval",
    external_message: "allow",
    publish: "requires_approval",
    data_delete: "allow",
    code_merge: "allow",
    budget_increase_request: "requires_approval",
    contract_change: "requires_approval",
    credential_access: "requires_approval",
  },
};
