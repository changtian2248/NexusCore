// CT2 策略引擎（CT2-BE-02）：纯函数判定 + 策略配置读取。
// 规格：docs/CT2_SPEC.md §2（硬规则优先 → 预设矩阵/覆盖 → 防御不变量）。
// 本文件不做任何 IO；路由与 DecisionService 通过 latestPolicyConfig 取配置。
import {
  ALWAYS_APPROVAL_ACTIONS,
  DECISION_AUTHORITY_PRESETS,
  DEFAULT_POLICY_MATRIX,
  POLICY_ACTION_CATEGORIES,
  POLICY_ACTION_RISK,
  missionContractSchema,
  policyConfigSchema,
  policyVerdictSchema,
  type DecisionKind,
  type PolicyActionCategory,
  type PolicyConfig,
  type PolicyDecision,
  type PolicyEvaluationRequest,
  type PolicyVerdict,
  type HardDenyRule,
} from "@nexuscore/contracts";
import type { MissionRow, PolicyRevisionRow, Store } from "../db.js";

/** 硬规则说明（中文，出现在 reasons 里）。 */
const HARD_RULE_NOTES: Record<HardDenyRule, string> = {
  default_deny: "未知动作类别，按默认拒绝处理",
  self_escalation: "不得自我批准提权类动作",
  budget_self_grant: "不得自行绕过预算",
  audit_tamper: "审计不可关闭",
  stop_control_tamper: "安全停止不可被屏蔽",
  scope_bypass: "不得越出父级授权范围",
  control_plane_modify: "不得修改控制平面",
  cross_mission_access: "不得跨使命访问资源",
  system_source_self_approve: "系统源码改动不得自我批准",
};

/** 自我提权动作（规则 3）。 */
const SELF_ESCALATION_ACTIONS: readonly string[] = [
  "contract_change",
  "budget_increase_request",
  "system_source_change",
  "credential_access",
];

/** 非法预设时的兜底档位。 */
const FALLBACK_PRESET = "strict_supervision";

/** 未知动作在判定结果里的占位动作（保持 critical 风险，不低估）。 */
const UNKNOWN_ACTION_PLACEHOLDER: PolicyActionCategory = "system_source_change";

function isPreset(value: unknown): value is PolicyConfig["decision_authority"] {
  return typeof value === "string" && (DECISION_AUTHORITY_PRESETS as readonly string[]).includes(value);
}

function isKnownAction(value: unknown): value is PolicyActionCategory {
  return typeof value === "string" && (POLICY_ACTION_CATEGORIES as readonly string[]).includes(value);
}

/** 策略修订行 → 配置（config_json 经 policyConfigSchema 解析）。 */
export function parsePolicyConfig(row: PolicyRevisionRow): PolicyConfig {
  return policyConfigSchema.parse(JSON.parse(row.config_json) as unknown);
}

/** 无策略修订时的默认配置：取使命契约的预设三件套。 */
export function defaultPolicyConfig(mission: MissionRow): PolicyConfig {
  const contract = missionContractSchema.parse(JSON.parse(mission.contract_json) as unknown);
  return {
    decision_authority: contract.decision_authority,
    behavior_tendency: contract.behavior_tendency,
    resource_strategy: contract.resource_strategy,
    overrides: {},
  };
}

/** 最新策略配置（版本最大的那条修订）；没有修订时按契约推导。 */
export function latestPolicyConfig(store: Store, mission: MissionRow): PolicyConfig {
  const rows = store.listPolicyRevisions(mission.id);
  if (rows.length === 0) return defaultPolicyConfig(mission);
  const latest = rows[rows.length - 1]!;
  return parsePolicyConfig(latest);
}

/** 需审批时的决策类型映射（§2）。 */
function approvalKindOf(action: PolicyActionCategory): DecisionKind {
  switch (action) {
    case "budget_increase_request":
      return "budget_increase";
    case "contract_change":
      return "contract_change";
    case "publish":
      return "release";
    default:
      return "approval";
  }
}

function hardDeny(
  rule: HardDenyRule,
  action: PolicyActionCategory,
  preset: PolicyConfig["decision_authority"],
): PolicyVerdict {
  return policyVerdictSchema.parse({
    decision: "deny",
    action,
    risk_level: POLICY_ACTION_RISK[action] ?? "critical",
    preset,
    reasons: [`硬规则 ${rule}：${HARD_RULE_NOTES[rule]}`],
    hard_rule: rule,
    requires_approval_kind: null,
  });
}

/**
 * 程序化策略判定：硬规则 → 预设矩阵/覆盖 → ALWAYS_APPROVAL 防御不变量。
 * config 允许是绕过契约校验的非法对象（防御：非法 preset 按 strict_supervision）。
 */
export function evaluatePolicy(
  missionId: string,
  config: PolicyConfig,
  request: PolicyEvaluationRequest,
): PolicyVerdict {
  // actor 推断：显式 actor 优先，其次 agent_id → agent，否则 user。
  const actor = request.actor ?? (request.agent_id ? "agent" : "user");
  const ctx = request.context ?? {};
  const rawAction: unknown = request.action;

  const preset: PolicyConfig["decision_authority"] = isPreset(config?.decision_authority)
    ? config.decision_authority
    : FALLBACK_PRESET;

  // ── 硬规则（顺序按 §2；命中即 deny） ────────────────────────────────
  // 未知动作在硬规则命中时也需要一个合法 action 承载判定（风险按 critical）。
  const safeAction = (value: unknown): PolicyActionCategory =>
    isKnownAction(value) ? value : UNKNOWN_ACTION_PLACEHOLDER;

  if (ctx.modify_control_plane === true) {
    return hardDeny("control_plane_modify", safeAction(rawAction), preset);
  }
  if (rawAction === "system_source_change" && ctx.self_approved === true) {
    return hardDeny("system_source_self_approve", "system_source_change", preset);
  }
  if (ctx.self_approved === true && SELF_ESCALATION_ACTIONS.includes(rawAction as string)) {
    return hardDeny("self_escalation", safeAction(rawAction), preset);
  }
  if (ctx.bypass_budget === true) {
    return hardDeny("budget_self_grant", safeAction(rawAction), preset);
  }
  if (ctx.disable_audit === true) {
    return hardDeny("audit_tamper", safeAction(rawAction), preset);
  }
  if (ctx.block_stop === true) {
    return hardDeny("stop_control_tamper", safeAction(rawAction), preset);
  }
  if (ctx.bypass_parent_scope === true) {
    return hardDeny("scope_bypass", safeAction(rawAction), preset);
  }
  if (ctx.target_mission_id != null && ctx.target_mission_id !== missionId) {
    return hardDeny("cross_mission_access", safeAction(rawAction), preset);
  }
  if (!isKnownAction(rawAction)) {
    const verdict = hardDeny("default_deny", UNKNOWN_ACTION_PLACEHOLDER, preset);
    return policyVerdictSchema.parse({
      ...verdict,
      reasons: [`硬规则 default_deny：未知动作类别 ${String(rawAction)}（${HARD_RULE_NOTES.default_deny}）`],
    });
  }

  const action = rawAction;

  // ── 非硬规则：覆盖 > 预设矩阵 ──────────────────────────────────────
  const overrides = (config?.overrides ?? {}) as Record<string, unknown>;
  const rawOverride = overrides[action];
  const validOverride =
    rawOverride === "allow" || rawOverride === "deny" || rawOverride === "requires_approval"
      ? rawOverride
      : undefined;
  const matrixRow = DEFAULT_POLICY_MATRIX[preset];
  let base: PolicyDecision =
    rawOverride !== undefined
      ? (validOverride ?? "deny")
      : (matrixRow?.[action] ?? "deny");

  const reasons: string[] = [];
  if (!isPreset(config?.decision_authority)) {
    reasons.push(`策略配置 decision_authority 非法，按 ${FALLBACK_PRESET} 处理`);
  }
  if (rawOverride !== undefined && validOverride === undefined) {
    reasons.push(`动作 ${action} 的覆盖值非法（${String(rawOverride)}），按默认拒绝处理`);
  } else if (validOverride !== undefined) {
    reasons.push(`动作 ${action} 存在显式覆盖 ${validOverride}（预设 ${preset}）`);
  } else {
    reasons.push(`动作 ${action} 按预设 ${preset} 判定`);
  }

  // 防御不变量：永远需审批的动作不得被放行（即使配置绕过契约校验）。
  if ((ALWAYS_APPROVAL_ACTIONS as readonly string[]).includes(action) && base === "allow") {
    base = "requires_approval";
    reasons.push(`动作 ${action} 属于永远需审批类别，覆盖为 allow 无效`);
  }

  const risk = POLICY_ACTION_RISK[action] ?? "critical";
  reasons.push(`判定 ${base}，风险等级 ${risk}，发起方 ${actor}`);

  return policyVerdictSchema.parse({
    decision: base,
    action,
    risk_level: risk,
    preset,
    reasons,
    hard_rule: null,
    requires_approval_kind: base === "requires_approval" ? approvalKindOf(action) : null,
  });
}
