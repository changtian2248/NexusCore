/**
 * CT5 前端纯逻辑模块（不依赖 React / DOM / fetch，供组件与单测复用）。
 * 校验规则与请求体形状以 `@nexuscore/contracts`（ct5/ct6/nxm/ct）为准。
 */
import {
  BEHAVIOR_TENDENCIES,
  DECISION_AUTHORITY_PRESETS,
  MEMORY_ENTRY_TYPES,
  MEMORY_SCOPE_PRINCIPAL_KINDS,
  RESOURCE_STRATEGIES,
  WAKE_POLICY_MODES,
  createMissionBodySchema,
  grantMemoryScopeBodySchema,
  legacyImportItemSchema,
  memoryImportBodySchema,
  nxmCreateMemoryEntryBodySchema,
  updateMemoryEntryBodySchema,
} from "@nexuscore/contracts";
import type {
  BehaviorTendency,
  CreateMissionBody,
  DecisionAuthorityPreset,
  GrantMemoryScopeBody,
  LegacyCandidate,
  LegacyImportItem,
  MemoryEntryType,
  MemoryExport,
  MemoryImportBody,
  MissionBudgetView,
  NxmCreateMemoryEntryBody,
  NxmEntry,
  ResourceStrategy,
  UpdateMemoryEntryBody,
  WakePolicyMode,
} from "@nexuscore/contracts";

import { compactTokens } from "../../i18n/common.js";
import { getLocale } from "../../i18n/locale.js";
import { ct5LogicText } from "./logic.strings.js";
import { commonText } from "../../i18n/common.js";

// 展示映射统一从 strings.ts 再导出，组件与单测只依赖 logic.ts 即可。
export {
  automationPolicyNote,
  BEHAVIOR_TENDENCY_LABELS,
  DECISION_AUTHORITY_LABELS,
  DECISION_KIND_LABELS,
  DECISION_REVERSIBILITY_LABELS,
  DECISION_STATUS_LABELS,
  DISPOSITION_ACTIONS,
  DISPOSITION_LABELS,
  MEMORY_DREAM_STATUS_LABELS,
  MEMORY_ENTRY_STATUS_LABELS,
  MEMORY_ENTRY_TYPE_LABELS,
  MEMORY_JOB_KIND_LABELS,
  MEMORY_JOB_STATUS_LABELS,
  MEMORY_MODE_LABELS,
  MISSION_ACTION_LABELS,
  MISSION_STATUS_LABELS,
  NOTIFICATION_KIND_LABELS,
  NOTIFICATION_STATUS_LABELS,
  NXM_VALIDATION_STATUS_LABELS,
  PRINCIPAL_KIND_LABELS,
  RESOURCE_STRATEGY_LABELS,
  REVIEW_RUN_STATUS_LABELS,
  REVIEW_SEVERITY_LABELS,
  RULE_PROPOSAL_STATUS_LABELS,
  SCOPE_ACCESS_POLICY_LABELS,
  SCOPE_KIND_LABELS,
  WAKE_MODE_LABELS,
  behaviorTendencyLabel,
  decisionAuthorityLabel,
  decisionKindLabel,
  decisionReversibilityLabel,
  decisionStatusLabel,
  dispositionLabel,
  memoryDreamStatusLabel,
  memoryEntryStatusLabel,
  memoryEntryTypeLabel,
  memoryJobKindLabel,
  memoryJobStatusLabel,
  memoryModeLabel,
  missionActionLabel,
  missionStatusLabel,
  notificationKindLabel,
  notificationStatusLabel,
  nxmValidationStatusLabel,
  principalKindLabel,
  resourceStrategyHint,
  resourceStrategyLabel,
  reviewRunStatusLabel,
  reviewSeverityLabel,
  ruleProposalStatusLabel,
  scopeAccessPolicyLabel,
  scopeDisplayName,
  scopeKindLabel,
  wakeModeLabel,
} from "./strings.js";
export type {
  FindingDispositionLabelKey,
  MissionActionKey,
  PrincipalKindKey,
  ReviewRunStatusKey,
  ReviewSeverityKey,
  RuleProposalStatusKey,
} from "./strings.js";

/** 作用域授权主体种类（contracts 未单独导出该类型别名，由枚举数组推导）。 */
export type MemoryScopePrincipalKind = (typeof MEMORY_SCOPE_PRINCIPAL_KINDS)[number];

// ---------------------------------------------------------------------------
// 通用结果类型与工具
// ---------------------------------------------------------------------------

/** 逻辑函数统一返回：成功带 body；失败带 errors。 */
export type LogicResult<T> =
  | { readonly ok: true; readonly body: T; readonly errors: readonly string[] }
  | { readonly ok: false; readonly errors: readonly string[] };

type SchemaLike<T> = {
  safeParse(input: unknown):
    | { readonly success: true; readonly data: T }
    | {
        readonly success: false;
        readonly error: {
          readonly issues: ReadonlyArray<{
            readonly path: ReadonlyArray<string | number>;
            readonly message: string;
          }>;
        };
      };
};

function formatIssues(
  issues: ReadonlyArray<{ readonly path: ReadonlyArray<string | number>; readonly message: string }>,
): string {
  return issues
    .slice(0, 5)
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`)
    .join(commonText.semi);
}

/** 用契约 schema 做最终校验，给出可读错误列表。 */
function validateWithSchema<T>(
  schema: SchemaLike<T>,
  value: unknown,
  label: string,
): { readonly ok: true; readonly data: T } | { readonly ok: false; readonly errors: string[] } {
  const parsed = schema.safeParse(value);
  if (parsed.success) return { ok: true, data: parsed.data };
  return { ok: false, errors: [`${label}${commonText.colon}${formatIssues(parsed.error.issues)}`] };
}

function includesValue<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

function clampPositiveInt(value: number, fallbackMax = 2_147_483_647): number {
  const truncated = Math.trunc(value);
  if (truncated < 1) return 1;
  return Math.min(truncated, fallbackMax);
}

/** 按字符（Unicode 码点）截断并追加省略号；不超过 maxChars。 */
export function truncateWithEllipsis(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

/** 把任意 JSON 值压成单行摘要并截断（事件/任务结果展示用）。 */
export function summarizeJson(value: unknown, maxChars = 140): string {
  if (maxChars <= 0) return "";
  let text: string;
  if (value === undefined) {
    text = "undefined";
  } else if (typeof value === "string") {
    text = value;
  } else {
    try {
      const out = JSON.stringify(value);
      text = out === undefined ? String(value) : out;
    } catch {
      text = String(value);
    }
  }
  return truncateWithEllipsis(text.replace(/\s+/g, " ").trim(), maxChars);
}

// ---------------------------------------------------------------------------
// 使命
// ---------------------------------------------------------------------------

/** 新建使命表单输入（字符串来自表单控件，逻辑层做校验与归一化）。 */
export interface MissionFormInput {
  readonly title: string;
  readonly purpose: string;
  readonly objective: string;
  readonly intervalSeconds: string | number;
  readonly wakeMode: WakePolicyMode | string;
  readonly decisionAuthority: DecisionAuthorityPreset | string;
  readonly behaviorTendency: BehaviorTendency | string;
  readonly resourceStrategy: ResourceStrategy | string;
  /** B11：系统 IANA 时区；不写死 UTC。 */
  readonly timezone?: string;
}

const MISSION_TITLE_MAX = 200;

/**
 * 由表单构造合法 `CreateMissionBody`：
 * - metrics/deadline/review_interval/scope/non_goals/resource_refs 按工单固定为空；
 * - wake_policy 默认冷却 3600 秒、时区取系统时区（B11 前写死 0/UTC，周期能连轴转还对不上用户时间），
 *   interval_seconds 仅在 interval 模式下为正整数，其余模式为 null；
 * - completion_policy 固定 maintain / replan / report；
 * - 预设枚举校验以 contracts ct/presets.ts 为准。
 */
export function buildMissionBody(form: MissionFormInput, _now?: string): LogicResult<CreateMissionBody> {
  void _now; // 预留给未来时间相关默认值；当前契约无需 now
  const errors: string[] = [];

  const title = form.title.trim();
  if (title.length === 0) errors.push(ct5LogicText.theTitleCanTBe);
  else if (title.length > MISSION_TITLE_MAX) errors.push(ct5LogicText.theTitleCanTExceed(MISSION_TITLE_MAX));

  const purpose = form.purpose.trim();
  if (purpose.length === 0) errors.push(ct5LogicText.theMissionPurposeCanT);

  const objective = form.objective.trim();
  if (objective.length === 0) errors.push(ct5LogicText.theMissionObjectiveCanT);

  if (!includesValue(WAKE_POLICY_MODES, form.wakeMode)) {
    errors.push(ct5LogicText.invalidWakeUpModeExpected);
  }
  if (!includesValue(DECISION_AUTHORITY_PRESETS, form.decisionAuthority)) {
    errors.push(ct5LogicText.invalidDecisionAuthorityPreset);
  }
  if (!includesValue(BEHAVIOR_TENDENCIES, form.behaviorTendency)) {
    errors.push(ct5LogicText.invalidBehaviorTendency);
  }
  if (!includesValue(RESOURCE_STRATEGIES, form.resourceStrategy)) {
    errors.push(ct5LogicText.invalidResourceStrategy);
  }

  let intervalSeconds: number | null = null;
  if (form.wakeMode === "interval") {
    const raw = typeof form.intervalSeconds === "number" ? form.intervalSeconds : form.intervalSeconds.trim();
    const parsed = typeof raw === "number" ? raw : raw.length > 0 && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
      errors.push(ct5LogicText.theWakeUpIntervalIn);
    } else {
      intervalSeconds = clampPositiveInt(parsed);
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  const body = {
    title,
    purpose,
    objective,
    metrics: [],
    deadline: null,
    review_interval: null,
    scope: [],
    non_goals: [],
    resource_refs: [],
    wake_policy: {
      mode: form.wakeMode as WakePolicyMode,
      min_cooldown_seconds: 3600,
      interval_seconds: intervalSeconds,
      max_next_wake_days: 30,
      timezone: form.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    },
    completion_policy: {
      on_target: "maintain",
      on_behind: "replan",
      on_deadline: "report",
    },
    decision_authority: form.decisionAuthority as DecisionAuthorityPreset,
    behavior_tendency: form.behaviorTendency as BehaviorTendency,
    resource_strategy: form.resourceStrategy as ResourceStrategy,
  };
  const checked = validateWithSchema(createMissionBodySchema, body, ct5LogicText.invalidMissionContract);
  if (!checked.ok) return { ok: false, errors: checked.errors };
  return { ok: true, body: checked.data, errors: [] };
}

/** `describeBudget` 所需的最小预算字段集合（完整 MissionBudgetView 直接满足）。 */
export type BudgetViewInput = Pick<
  MissionBudgetView,
  | "strategy"
  | "hard_limit_tokens"
  | "used_tokens"
  | "reserved_tokens"
  | "available_tokens"
  | "unknown_usage_tokens"
  | "granted_extra_tokens"
  | "usage_by_source"
>;

/** 预算展示结构（D-046 本地台账口径）。 */
export interface BudgetDescription {
  readonly used: number;
  readonly reserved: number;
  /** hard 为 null 时恒为 null（UI 展示「无上限（未设护栏）」）。 */
  readonly available: number | null;
  readonly hard: number | null;
  readonly unknown: number;
  readonly granted: number;
  /** 来源标签，按服务端台账拆分如实给：官方用量 / 本地估算 / 模拟数字 / 未知 / 手填预算 / 批准增额。 */
  readonly sourceLabels: readonly string[];
  /** 标记：含未知估算 / 含用户批准增额。 */
  readonly flags: readonly string[];
}

function nonNegativeInt(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

/**
 * 描述使命预算：
 * - 没填硬上限才无上限（极限探索也认上限，S2-05）；
 * - lean 且有硬上限：available 优先取服务端计算值，缺失时按 hard-used-reserved 估算；
 * - 来源标签只认 `usage_by_source` 台账拆分（BUG-A1-3）：哪种来源真有已结算用量才标哪种。
 *   服务端没给拆分时不猜来源，只说「来源未拆分」；用量为零时说「暂无已结算用量」。
 *   手填预算（有硬上限）和批准增额是预算侧的事实，单独标。
 */
export function describeBudget(view: BudgetViewInput): BudgetDescription {
  const used = nonNegativeInt(view.used_tokens);
  const reserved = nonNegativeInt(view.reserved_tokens);
  const unknown = nonNegativeInt(view.unknown_usage_tokens);
  const granted = nonNegativeInt(view.granted_extra_tokens);
  const hard =
    typeof view.hard_limit_tokens === "number" && Number.isFinite(view.hard_limit_tokens)
      ? Math.max(0, Math.trunc(view.hard_limit_tokens))
      : null;
  // S2-05：极限探索仍受硬上限约束。用户填了上限就按上限显示，
  // 策略名不许把真上限盖成「无上限」；没填才是真没护栏，照实说。
  const unlimited = hard === null;
  let available: number | null;
  if (unlimited) {
    available = null;
  } else if (typeof view.available_tokens === "number" && Number.isFinite(view.available_tokens)) {
    available = Math.max(0, Math.trunc(view.available_tokens));
  } else {
    available = Math.max(0, hard - used - reserved);
  }

  const sourceLabels: string[] = [];
  const bySource = view.usage_by_source;
  if (bySource === undefined) {
    if (used > 0) sourceLabels.push(ct5LogicText.localLedgerSourcesNotBroken);
  } else {
    if (bySource.provider > 0) sourceLabels.push(ct5LogicText.providerReportedUsageProvider);
    if (bySource.estimate > 0) sourceLabels.push(ct5LogicText.localEstimate);
    if (bySource.simulated > 0) sourceLabels.push(ct5LogicText.simulatedNumbersMock);
    if (bySource.unknown > 0) sourceLabels.push(ct5LogicText.unknownSettledConservativelyAtThe);
  }
  if (sourceLabels.length === 0) sourceLabels.push(ct5LogicText.noSettledUsageYet);
  if (hard !== null) sourceLabels.push(ct5LogicText.handEnteredBudget);
  if (granted > 0) sourceLabels.push(ct5LogicText.approvedTopUp);

  const flags: string[] = [];
  if (unknown > 0) flags.push(ct5LogicText.includesUnknownUsageSettledAt);
  if (bySource !== undefined && bySource.simulated > 0) flags.push(ct5LogicText.includesSimulatedNumbers);
  if (granted > 0) flags.push(ct5LogicText.includesATopUpYou);

  return { used, reserved, available, hard, unknown, granted, sourceLabels, flags };
}

/** 可用额度展示文本（null → 无上限（极限探索））。 */
export function budgetAvailableLabel(description: BudgetDescription): string {
  if (description.available === null) return ct5LogicText.noCapNoGuardrailSet;
  return formatTokenCount(description.available);
}

/** 硬上限展示文本。 */
export function budgetHardLabel(description: BudgetDescription): string {
  if (description.hard === null) return ct5LogicText.noCap;
  return formatTokenCount(description.hard);
}

// ---------------------------------------------------------------------------
// 格式化工具
// ---------------------------------------------------------------------------

function trimFixed(value: number, digits: number): string {
  const fixed = value.toFixed(digits);
  if (!fixed.includes(".")) return fixed;
  return fixed.replace(/\.?0+$/, "");
}

/**
 * token 数量的中文可读格式：
 * null / 非有限数 / 负数 → 「—」；0 → 「0」；≥1 亿 → x 亿；≥1 万 → x 万；其余千分位整数。
 */
export function formatTokenCount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n < 0) return "—";
  if (n === 0) return "0";
  return compactTokens(n);
}

/**
 * 时长格式化：null / 非有限数 / 负数 → 「—」；0 → 「0 秒」；
 * <1s → 毫秒；<1min → 秒；<1h → 分秒；<1d → 时分；否则天/小时。
 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  const total = Math.round(ms);
  if (getLocale() === "en") {
    if (total === 0) return "0s";
    if (total < 1000) return `${total}ms`;
    if (total < 60_000) return `${trimFixed(total / 1000, 1)}s`;
    if (total < 3_600_000) { const m = Math.floor(total / 60_000); const sec = Math.floor((total % 60_000) / 1000); return sec > 0 ? `${m}m ${sec}s` : `${m}m`; }
    if (total < 86_400_000) { const h = Math.floor(total / 3_600_000); const m = Math.floor((total % 3_600_000) / 60_000); return m > 0 ? `${h}h ${m}m` : `${h}h`; }
    const d = Math.floor(total / 86_400_000); const h = Math.floor((total % 86_400_000) / 3_600_000);
    return h > 0 ? `${d}d ${h}h` : `${d}d`;
  }
  if (total === 0) return "0 秒";
  if (total < 1000) return `${total} 毫秒`;
  if (total < 60_000) return `${trimFixed(total / 1000, 1)} 秒`;
  if (total < 3_600_000) {
    const minutes = Math.floor(total / 60_000);
    const seconds = Math.floor((total % 60_000) / 1000);
    return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
  }
  if (total < 86_400_000) {
    const hours = Math.floor(total / 3_600_000);
    const minutes = Math.floor((total % 3_600_000) / 60_000);
    return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  }
  const days = Math.floor(total / 86_400_000);
  const hours = Math.floor((total % 86_400_000) / 3_600_000);
  return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
}

/**
 * ISO 时间 → 本地 `YYYY-MM-DD HH:mm`；null / 空串 / 非法日期 → 「—」。
 */
export function formatTime(iso: string | null | undefined): string {
  if (iso === null || iso === undefined) return "—";
  const trimmed = iso.trim();
  if (trimmed.length === 0) return "—";
  const ts = Date.parse(trimmed);
  if (!Number.isFinite(ts)) return "—";
  const date = new Date(ts);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// 记忆条目：新建 / 编辑 / 授权
// ---------------------------------------------------------------------------

const ENTRY_TITLE_MAX = 200;
const ENTRY_SUMMARY_MAX = 600;

/** 解析逗号（英文/中文）或换行分隔的标签；去空白、去重、保序。 */
export function parseTagsInput(input: string | readonly string[] | null | undefined): string[] {
  if (input === null || input === undefined) return [];
  const parts = typeof input === "string" ? input.split(/[,，\n]+/) : input;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of parts) {
    if (typeof part !== "string") continue;
    const tag = part.trim();
    if (tag.length === 0 || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
  }
  return result;
}

/** 标签按集合比较（顺序不同不算修改；调用前已去重）。 */
function sameTagSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  for (let i = 0; i < sortedA.length; i += 1) {
    if (sortedA[i] !== sortedB[i]) return false;
  }
  return true;
}

/** 新建记忆条目表单输入。 */
export interface EntryCreateFormInput {
  readonly type: MemoryEntryType | string;
  readonly title: string;
  readonly summary?: string;
  readonly body_md: string;
  readonly tags?: string | readonly string[];
  readonly idempotency_key?: string;
  readonly change_reason?: string;
}

/**
 * 构造新建条目请求体：
 * - title/body_md 非空，title ≤200；tags 支持英文/中文逗号或换行分隔；
 * - summary 截断 ≤600；scope_id 固定为入参 scopeId。
 */
export function buildEntryCreateBody(
  scopeId: string,
  form: EntryCreateFormInput,
): LogicResult<NxmCreateMemoryEntryBody> {
  const errors: string[] = [];
  const scope = scopeId.trim();
  if (scope.length === 0) errors.push(ct5LogicText.theScopeIdCanT);
  if (!includesValue(MEMORY_ENTRY_TYPES, form.type)) {
    errors.push(ct5LogicText.invalidEntryTypeExpectedUser);
  }
  const title = form.title.trim();
  if (title.length === 0) errors.push(ct5LogicText.theTitleCanTBe);
  else if (title.length > ENTRY_TITLE_MAX) errors.push(ct5LogicText.theTitleCanTExceed(ENTRY_TITLE_MAX));
  if (form.body_md.trim().length === 0) errors.push(ct5LogicText.theBodyBodyMdCan);

  if (errors.length > 0) return { ok: false, errors };

  const summary = (form.summary ?? "").trim().slice(0, ENTRY_SUMMARY_MAX);
  const body: Record<string, unknown> = {
    scope_id: scope,
    type: form.type,
    title,
    summary,
    body_md: form.body_md,
    tags: parseTagsInput(form.tags),
  };
  const idempotencyKey = form.idempotency_key?.trim();
  if (idempotencyKey !== undefined && idempotencyKey.length > 0) body["idempotency_key"] = idempotencyKey;
  const changeReason = form.change_reason?.trim();
  if (changeReason !== undefined && changeReason.length > 0) body["change_reason"] = changeReason;

  const checked = validateWithSchema(nxmCreateMemoryEntryBodySchema, body, ct5LogicText.invalidEntryRequestBody);
  if (!checked.ok) return { ok: false, errors: checked.errors };
  return { ok: true, body: checked.data, errors: [] };
}

/** 编辑记忆条目表单输入。 */
export interface EntryPatchFormInput {
  readonly type: MemoryEntryType | string;
  readonly title: string;
  readonly summary?: string;
  readonly body_md: string;
  readonly tags?: string | readonly string[];
}

/**
 * 构造更新条目请求体：
 * - 带 `expected_revision: entry.revision`；
 * - 仅输出与当前条目不同的字段；无改动时返回错误（提示用户）。
 */
export function buildEntryPatchBody(
  entry: Pick<NxmEntry, "type" | "title" | "summary" | "body_md" | "tags" | "revision">,
  form: EntryPatchFormInput,
): LogicResult<UpdateMemoryEntryBody> {
  const errors: string[] = [];
  if (!includesValue(MEMORY_ENTRY_TYPES, form.type)) {
    errors.push(ct5LogicText.invalidEntryTypeExpectedUser);
  }
  const title = form.title.trim();
  if (title.length === 0) errors.push(ct5LogicText.theTitleCanTBe);
  else if (title.length > ENTRY_TITLE_MAX) errors.push(ct5LogicText.theTitleCanTExceed(ENTRY_TITLE_MAX));
  const bodyMd = form.body_md;
  if (bodyMd.trim().length === 0) errors.push(ct5LogicText.theBodyBodyMdCan);
  if (errors.length > 0) return { ok: false, errors };

  const summary = (form.summary ?? "").trim().slice(0, ENTRY_SUMMARY_MAX);
  const tags = parseTagsInput(form.tags !== undefined ? form.tags : entry.tags);

  const patch: Record<string, unknown> = { expected_revision: entry.revision };
  if (title !== entry.title) patch["title"] = title;
  if (summary !== entry.summary) patch["summary"] = summary;
  if (bodyMd !== entry.body_md) patch["body_md"] = bodyMd;
  if (form.type !== entry.type) patch["type"] = form.type;
  if (!sameTagSet(tags, entry.tags)) patch["tags"] = tags;

  if (Object.keys(patch).length <= 1) {
    return { ok: false, errors: [ct5LogicText.nothingChangedSoThereS] };
  }
  const checked = validateWithSchema(updateMemoryEntryBodySchema, patch, ct5LogicText.invalidUpdateRequestBody);
  if (!checked.ok) return { ok: false, errors: checked.errors };
  return { ok: true, body: checked.data, errors: [] };
}

/** 新增作用域授权表单输入。 */
export interface GrantFormInput {
  readonly principal_kind: MemoryScopePrincipalKind | string;
  readonly principal_id: string;
  readonly can_read: boolean;
  readonly can_write: boolean;
  readonly can_forget: boolean;
}

/** 构造作用域授权请求体：principal_kind ∈ owner/session/agent/team/mission，principal_id 非空。 */
export function buildGrantBody(form: GrantFormInput): LogicResult<GrantMemoryScopeBody> {
  const errors: string[] = [];
  if (!includesValue(MEMORY_SCOPE_PRINCIPAL_KINDS, form.principal_kind)) {
    errors.push(ct5LogicText.invalidGrantPrincipalKindExpected);
  }
  const principalId = form.principal_id.trim();
  if (principalId.length === 0) errors.push(ct5LogicText.theGrantPrincipalIdCan);
  else if (principalId.length > 120) errors.push(ct5LogicText.theGrantPrincipalIdCanTExceed);
  if (errors.length > 0) return { ok: false, errors };

  const body = {
    principal_kind: form.principal_kind as MemoryScopePrincipalKind,
    principal_id: principalId,
    can_read: form.can_read === true,
    can_write: form.can_write === true,
    can_forget: form.can_forget === true,
  };
  const checked = validateWithSchema(grantMemoryScopeBodySchema, body, ct5LogicText.invalidGrantRequestBody);
  if (!checked.ok) return { ok: false, errors: checked.errors };
  return { ok: true, body: checked.data, errors: [] };
}

// ---------------------------------------------------------------------------
// 导出 / 导入 / 旧记忆导入
// ---------------------------------------------------------------------------

/** 导出下载内容。 */
export interface ExportDownload {
  readonly filename: string;
  readonly text: string;
}

function sanitizeFilenamePart(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return (cleaned.length > 0 ? cleaned : "scope").slice(0, 60);
}

/** 由导出包构造下载文件名与 JSON 文本（text 恒可 JSON.parse）。 */
export function buildExportDownload(exportJson: MemoryExport): ExportDownload {
  const scopeId = sanitizeFilenamePart(exportJson.scope.id);
  const exportedAt =
    typeof exportJson.exported_at === "string" && Number.isFinite(Date.parse(exportJson.exported_at))
      ? exportJson.exported_at
      : new Date().toISOString();
  const stamp = exportedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").slice(0, 15);
  let text: string;
  try {
    text = JSON.stringify(exportJson, null, 2);
  } catch {
    text = "{}";
  }
  return { filename: `nexus-memory-${scopeId}-${stamp}.json`, text };
}

/** `parseImportJson` 返回值（失败时 body 为 null）。 */
export type ImportParseResult =
  | { readonly ok: true; readonly body: MemoryImportBody; readonly errors: readonly string[] }
  | { readonly ok: false; readonly body: null; readonly errors: readonly string[] };

/** 导入时允许透传的可写字段（只读字段 id/status/revision/created_at/updated_at/verified_at 等一律剔除）。 */
const IMPORTABLE_ENTRY_KEYS = [
  "type",
  "title",
  "summary",
  "body_md",
  "tags",
  "source_refs",
  "confidence",
  "expires_at",
  "idempotency_key",
  "change_reason",
  "experience",
] as const;

const IMPORT_MAX_ENTRIES = 500;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 解析要导入的 JSON 文本：
 * - 支持 `memoryExportSchema` 导出包格式，或 `{ entries: [...] }`；
 * - 每条只保留可写字段，`scope_id` 一律改为 targetScopeId，保留 `idempotency_key`；
 * - 非法 JSON / 缺 entries / 空 entries / 超过 500 条 / 任一条校验失败 → `{ ok:false, body:null, errors }`。
 */
export function parseImportJson(text: string, targetScopeId: string): ImportParseResult {
  const errors: string[] = [];
  const target = targetScopeId.trim();
  if (target.length === 0) errors.push(ct5LogicText.theTargetScopeIdCan);
  if (text.trim().length === 0) {
    errors.push(ct5LogicText.pasteTheJsonTextTo);
    return { ok: false, body: null, errors };
  }
  if (errors.length > 0) return { ok: false, body: null, errors };

  let root: unknown;
  try {
    root = JSON.parse(text) as unknown;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return { ok: false, body: null, errors: [ct5LogicText.jsonParsingFailed(message)] };
  }
  if (!isPlainRecord(root)) {
    return { ok: false, body: null, errors: [ct5LogicText.theTopLevelOfThe] };
  }
  const rawEntries = root["entries"];
  if (!Array.isArray(rawEntries)) {
    return { ok: false, body: null, errors: [ct5LogicText.theImportJsonIsMissing] };
  }
  if (rawEntries.length === 0) {
    return { ok: false, body: null, errors: [ct5LogicText.entriesIsEmptyThereS] };
  }
  if (rawEntries.length > IMPORT_MAX_ENTRIES) {
    return {
      ok: false,
      body: null,
      errors: [ct5LogicText.atMostEntriesPerImport(IMPORT_MAX_ENTRIES, rawEntries.length)],
    };
  }

  const entries: NxmCreateMemoryEntryBody[] = [];
  for (let index = 0; index < rawEntries.length; index += 1) {
    const raw: unknown = rawEntries[index];
    if (!isPlainRecord(raw)) {
      errors.push(ct5LogicText.entryIsnTAnObject(index + 1));
      continue;
    }
    const picked: Record<string, unknown> = { scope_id: target };
    for (const key of IMPORTABLE_ENTRY_KEYS) {
      if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined) {
        picked[key] = raw[key];
      }
    }
    const checked = nxmCreateMemoryEntryBodySchema.safeParse(picked);
    if (!checked.success) {
      errors.push(ct5LogicText.entryFailedValidation(index + 1, formatIssues(checked.error.issues)));
      continue;
    }
    entries.push(checked.data);
  }
  if (errors.length > 0) return { ok: false, body: null, errors };

  const bodyChecked = validateWithSchema(
    memoryImportBodySchema,
    { target_scope_id: target, entries },
    ct5LogicText.invalidImportRequestBody,
  );
  if (!bodyChecked.ok) return { ok: false, body: null, errors: bodyChecked.errors };
  return { ok: true, body: bodyChecked.data, errors: [] };
}

/** 旧记忆候选导入的可覆盖字段（可选 UI 修正）。 */
export interface LegacyImportOverrides {
  readonly type?: MemoryEntryType;
  readonly title?: string;
  readonly summary?: string;
  readonly body_md?: string;
  readonly tags?: readonly string[];
  readonly idempotency_key?: string;
  readonly kind?: "rule" | "memory";
}

/**
 * 旧记忆扫描候选 → `LegacyImportItem`。
 *
 * 注意：`legacyImportItemSchema` 是 strict 结构，只接受
 * `{ candidate_id, source_path, type, title, summary, body_md, tags, idempotency_key }`；
 * `scope_id` 在 `POST /api/v1/memory/legacy/import` 顶层传入，`source_refs: [source_path]`
 * 与 `change_reason: "legacy import"` 由后端 `importLegacy` 统一补齐（避免 strict 校验拒绝额外字段）。
 */
export function legacyCandidateToImportItem(
  candidate: LegacyCandidate,
  scopeId: string,
  overrides?: LegacyImportOverrides,
): LegacyImportItem {
  void scopeId; // 作用域在 legacyImport 请求体顶层传递（契约 strict 不接受 item.scope_id）
  const excerpt = typeof candidate.excerpt === "string" ? candidate.excerpt : "";
  const firstLine =
    excerpt
      .split(/\r?\n/)
      .map((line) => line.replace(/^[\s#>*-]+/, "").trim())
      .find((line) => line.length > 0) ?? "";
  const fallbackTitle = candidate.title.trim() || (firstLine.length > 0 ? firstLine : ct5LogicText.legacyMemory(candidate.candidate_id));
  const title = truncateWithEllipsis((overrides?.title ?? fallbackTitle).trim() || fallbackTitle, 80);
  const summarySource = excerpt.replace(/\s+/g, " ").trim();
  const summary = truncateWithEllipsis(overrides?.summary ?? summarySource, 280);
  const bodySource = candidate.body_md.trim().length > 0 ? candidate.body_md : excerpt.trim().length > 0 ? excerpt : title;
  const bodyMd = overrides?.body_md ?? bodySource;
  const tags =
    overrides?.tags !== undefined
      ? parseTagsInput(overrides.tags)
      : ["legacy"];
  const idempotencyKey = (overrides?.idempotency_key ?? candidate.candidate_id).slice(0, 120);

  const item: LegacyImportItem = {
    candidate_id: candidate.candidate_id,
    source_path: candidate.source_path,
    type: overrides?.type ?? candidate.suggested_type,
    title,
    summary,
    body_md: bodyMd.trim().length > 0 ? bodyMd : title,
    tags: tags.length > 0 ? tags : ["legacy"],
    idempotency_key: idempotencyKey,
    ...(overrides?.kind !== undefined ? { kind: overrides.kind } : candidate.kind !== "unsure" ? { kind: candidate.kind } : {}),
  };
  // 构造结果必须满足契约；若外部传入不合法 override 导致失败，回退最小合法映射。
  const checked = legacyImportItemSchema.safeParse(item);
  if (checked.success) return checked.data;
  return {
    candidate_id: candidate.candidate_id,
    source_path: candidate.source_path,
    type: candidate.suggested_type,
    title: fallbackTitle.slice(0, 80),
    summary: summarySource.slice(0, 280),
    body_md: excerpt.trim().length > 0 ? excerpt : fallbackTitle,
    tags: ["legacy"],
    idempotency_key: candidate.candidate_id.slice(0, 120),
  };
}

/** 旧记忆候选的展示标题（与导入映射一致）。 */
export function legacyCandidateDisplayTitle(candidate: LegacyCandidate): string {
  return legacyCandidateToImportItem(candidate, "").title;
}

// ---------------------------------------------------------------------------
// 通知摘要
// ---------------------------------------------------------------------------

const DIGEST_MAX = 96;

/**
 * 把通知 payload 压成简短中文摘要（用于通知列表单行展示）。
 * 只取摘要字段（title/message/reason/decision_id/amount_tokens/review_run_id/findings_count），
 * 不展示记忆正文。
 */
export function notificationDigest(payload: Record<string, unknown> | null | undefined): string {
  if (payload === null || payload === undefined) return ct5LogicText.noSummary;
  const parts: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === "string" && value.trim().length > 0) parts.push(value.trim());
  };
  if (typeof payload["title"] === "string" && payload["title"].trim().length > 0) {
    push(payload["title"]);
  }
  push(payload["message"]);
  if (typeof payload["amount_tokens"] === "number" && Number.isFinite(payload["amount_tokens"])) {
    parts.push(ct5LogicText.topUpRequestOfTokens(formatTokenCount(payload["amount_tokens"])));
  }
  if (typeof payload["decision_id"] === "string" && payload["decision_id"].trim().length > 0) {
    parts.push(ct5LogicText.decision(payload["decision_id"].trim()));
  }
  if (typeof payload["findings_count"] === "number" && Number.isFinite(payload["findings_count"])) {
    parts.push(ct5LogicText.reviewFindings(Math.trunc(payload["findings_count"])));
  }
  if (typeof payload["review_run_id"] === "string" && payload["review_run_id"].trim().length > 0) {
    parts.push(ct5LogicText.review(payload["review_run_id"].trim()));
  }
  push(payload["reason"]);
  if (parts.length === 0) {
    const compact = summarizeJson(payload, DIGEST_MAX);
    return compact.length > 0 && compact !== "{}" ? compact : ct5LogicText.noSummary;
  }
  return truncateWithEllipsis(parts.join(" · "), DIGEST_MAX);
}
