/**
 * M5 设置工作空间 / 首次上手向导 / 快捷键：纯逻辑模块（不依赖 React / DOM / fetch）。
 * 请求体形状以 `@nexuscore/contracts` 为准；展示标签统一来自 strings.ts。
 */
import {
  BACKUP_CATEGORIES,
  BACKUP_PRESET_IDS,
  createBackupBodySchema,
  createInstallJobBodySchema,
  createProfileBodySchema,
  onboardingStateSchema,
  patchMissionBudgetBodySchema,
  patchProfileBodySchema,
  patchTeamBudgetBodySchema,
} from "@nexuscore/contracts";
import type {
  BackupCategory,
  BackupPresetId,
  BackupSummary,
  CapabilityProfile,
  CreateBackupBody,
  CreateInstallJobBody,
  CreateProfileBody,
  InstallJob,
  InstallJobPhase,
  InstallOverview,
  InstallOverviewItem,
  InstallVersions,
  MissionBudgetView,
  OnboardingState,
  PatchMissionBudgetBody,
  PatchProfileBody,
  PatchTeamBudgetBody,
  SlotInfo,
  SlotSource,
  TeamBudgetStatus,
} from "@nexuscore/contracts";
import {
  budgetAvailableLabel,
  budgetHardLabel,
  describeBudget,
  formatTokenCount,
  resourceStrategyLabel,
} from "../ct5/logic.js";
import {
  authStateLabel,
  availabilityLabel,
  backupPresetLabel,
  detectedViaLabel,
  installJobPhaseLabel,
  installJobStatusLabel,
  installStateLabel,
  installableLabel,
  slotStatusLabel,
  verificationLabel,
} from "./strings.js";
import { m5LogicText } from "./logic.strings.js";
import { commonText } from "../../i18n/common.js";
import { lazy } from "../../i18n/locale.js";

export {
  ABOUT_SHORTCUTS,
  ABOUT_VERSION,
  AUTH_STATE_LABELS,
  AVAILABILITY_LABELS,
  BACKUP_CATEGORY_LABELS,
  BACKUP_JOB_KIND_LABELS,
  BACKUP_JOB_STATUS_LABELS,
  BACKUP_PRESET_LABELS,
  DETECTED_VIA_LABELS,
  INSTALLABLE_LABELS,
  INSTALL_JOB_PHASE_LABELS,
  INSTALL_JOB_STATUS_LABELS,
  M5_SETTINGS_TABS,
  m5Notes,
  PROFILE_SOURCE_LABELS,
  RESERVATION_STATUS_LABELS,
  SLOT_STATUS_LABELS,
  authStateLabel,
  availabilityLabel,
  backupCategoryLabel,
  backupJobKindLabel,
  backupJobStatusLabel,
  backupPresetLabel,
  detectedViaLabel,
  installJobPhaseLabel,
  installJobStatusLabel,
  installableLabel,
  profileSourceLabel,
  reservationStatusLabel,
  installStateLabel,
  slotStatusLabel,
  verificationLabel,
} from "./strings.js";
export type { M5ToastFn, M5ToastKind, SettingsTabId } from "./strings.js";
export { formatTokenCount, resourceStrategyLabel };

// ---------------------------------------------------------------------------
// 通用结果与校验工具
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

function isBackupCategory(value: unknown): value is BackupCategory {
  return includesValue(BACKUP_CATEGORIES, value);
}

function trimFixed(value: number, digits: number): string {
  const fixed = value.toFixed(digits);
  return fixed.includes(".") ? fixed.replace(/\.?0+$/, "") : fixed;
}

// ---------------------------------------------------------------------------
// 格式化工具
// ---------------------------------------------------------------------------

/**
 * 字节数 → 可读文本：null / 非有限数 / 0 / 负数 → 「—」；1023 B / 1 KB / 1.5 MB / 3 GB ...
 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${trimFixed(value, digits)} ${units[unit] ?? "B"}`;
}

/** 0..1 比例 → 整数百分比文本；非法值 → 「—」，越界夹取到 0%..100%。 */
export function formatPercent(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "—";
  const clamped = Math.min(1, Math.max(0, ratio));
  return `${Math.round(clamped * 100)}%`;
}

/** ISO 时间 → 本地 `YYYY-MM-DD HH:mm:ss`；null / 空串 / 非法日期 → 「—」。 */
export function formatDateTime(iso: string | null | undefined): string {
  if (iso === null || iso === undefined) return "—";
  const trimmed = iso.trim();
  if (trimmed.length === 0) return "—";
  const ts = Date.parse(trimmed);
  if (!Number.isFinite(ts)) return "—";
  const date = new Date(ts);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// ---------------------------------------------------------------------------
// 安装中心 / 槽位
// ---------------------------------------------------------------------------

/** 安装阶段 → 进度百分比。 */
export const INSTALL_PHASE_PERCENT: Record<InstallJobPhase, number> = {
  preparing: 10,
  downloading: 35,
  verifying: 65,
  registering: 85,
  done: 100,
};

export interface InstallJobDescription {
  readonly percent: number;
  readonly phaseLabel: string;
  readonly statusLabel: string;
  readonly canCancel: boolean;
  readonly isActive: boolean;
  readonly summary: string;
}

/**
 * 描述安装任务：
 * - queued → 0%；其它状态按 phase（preparing 10 / downloading 35 / verifying 65 / registering 85 / done 100）；
 * - failed / cancelled 保留已到阶段的百分比；succeeded 且 phase 缺失时按 100%；
 * - canCancel = status 为 queued 或 running；isActive 与 canCancel 同义。
 */
export function describeInstallJob(
  job: Pick<
    InstallJob,
    "harness_id" | "version" | "slot_id" | "status" | "phase" | "progress_message" | "error"
  >,
): InstallJobDescription {
  const statusLabel = installJobStatusLabel(job.status);
  const phaseLabel =
    job.phase !== null
      ? installJobPhaseLabel(job.phase)
      : job.status === "queued"
        ? m5LogicText.queued
        : job.status === "succeeded"
          ? m5LogicText.done
          : "—";
  let percent: number;
  if (job.status === "queued") {
    percent = 0;
  } else if (job.phase !== null) {
    percent = INSTALL_PHASE_PERCENT[job.phase] ?? 0;
  } else {
    percent = job.status === "succeeded" ? 100 : 0;
  }
  const canCancel = job.status === "queued" || job.status === "running";
  const slotLabel = job.slot_id.trim().length > 0 ? job.slot_id : m5LogicText.assignedAutomatically;
  const parts: string[] = [
    `${job.harness_id}@${job.version}`,
    m5LogicText.slot(slotLabel),
    `${phaseLabel}${commonText.openParen}${percent}%${commonText.closeParen}`,
  ];
  if (job.status === "failed") {
    parts.push(job.error !== null ? `${job.error.code}: ${job.error.message}` : m5LogicText.installFailed);
  } else if (job.status === "cancelled") {
    parts.push(m5LogicText.canceled);
  } else if (job.status === "succeeded") {
    parts.push(m5LogicText.installComplete);
  } else if (job.progress_message !== null && job.progress_message.trim().length > 0) {
    parts.push(job.progress_message.trim());
  }
  return {
    percent,
    phaseLabel,
    statusLabel,
    canCancel,
    isActive: canCancel,
    summary: parts.join(" · "),
  };
}

/** 构造 `POST /api/v1/install/jobs` 请求体：harness/version 非空；slot_id 为空串则省略。 */
export function buildInstallJobBody(
  harness: string,
  version: string,
  slotId?: string,
): LogicResult<CreateInstallJobBody> {
  const errors: string[] = [];
  const harnessId = harness.trim();
  const versionText = version.trim();
  if (harnessId.length === 0) errors.push(m5LogicText.theExecutorHarnessCanT);
  if (versionText.length === 0) errors.push(m5LogicText.theVersionCanTBe);
  if (errors.length > 0) return { ok: false, errors };
  const body: Record<string, unknown> = { harness: harnessId, version: versionText };
  const slot = slotId === undefined ? "" : slotId.trim();
  if (slot.length > 0) body["slot_id"] = slot;
  const checked = validateWithSchema(createInstallJobBodySchema, body, m5LogicText.invalidInstallJobRequestBody);
  if (!checked.ok) return { ok: false, errors: checked.errors };
  return { ok: true, body: checked.data, errors: [] };
}

export interface InstallVersionOption {
  readonly value: string;
  readonly label: string;
  readonly tags: readonly string[];
  readonly isLatest: boolean;
  readonly isPreferred: boolean;
}

/**
 * 从 `InstallVersions` 的 dist_tags / versions 生成下拉选项：
 * - latest 优先，其次 preferredTag 解析出的版本，再按 versions 原顺序、其它 dist_tag 目标版本；
 * - 去重；每个选项标注 dist_tag 别名（latest 排最前）；无版本时返回空数组。
 */
export function selectInstallVersions(
  view: InstallVersions | null | undefined,
  preferredTag?: string,
): InstallVersionOption[] {
  if (view === null || view === undefined) return [];
  const distTags: Readonly<Record<string, string>> = view.dist_tags ?? {};
  const tagMap = new Map<string, string[]>();
  for (const [tag, rawVersion] of Object.entries(distTags)) {
    if (typeof rawVersion !== "string") continue;
    const version = rawVersion.trim();
    if (version.length === 0) continue;
    const list = tagMap.get(version) ?? [];
    if (!list.includes(tag)) list.push(tag);
    tagMap.set(version, list);
  }

  const latestRaw = distTags["latest"];
  const latest =
    typeof latestRaw === "string" && latestRaw.trim().length > 0 ? latestRaw.trim() : undefined;
  const preferredRaw = preferredTag === undefined ? "" : preferredTag.trim();
  let preferredVersion: string | undefined;
  if (preferredRaw.length > 0) {
    const byTag = distTags[preferredRaw];
    if (typeof byTag === "string" && byTag.trim().length > 0) preferredVersion = byTag.trim();
    else if (view.versions.includes(preferredRaw)) preferredVersion = preferredRaw;
  }

  const ordered: string[] = [];
  const add = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    const value = raw.trim();
    if (value.length === 0 || ordered.includes(value)) return;
    ordered.push(value);
  };
  add(latest);
  add(preferredVersion);
  for (const version of view.versions) add(version);
  for (const version of tagMap.keys()) add(version);

  return ordered.map((version) => {
    const tags = [...(tagMap.get(version) ?? [])];
    tags.sort((a, b) => {
      if (a === b) return 0;
      if (a === "latest") return -1;
      if (b === "latest") return 1;
      return a.localeCompare(b);
    });
    const isLatest = latest !== undefined && version === latest;
    const isPreferred = preferredVersion !== undefined && version === preferredVersion;
    const label = tags.length > 0 ? `${version}${commonText.openParen}${tags.join(" / ")}${commonText.closeParen}` : version;
    return { value: version, label, tags, isLatest, isPreferred };
  });
}

/** 槽位来源中文标签：npm → `npm: <package>@<spec>`；manual → 手动登记；local → 本地目录。 */
export function describeSlotSource(source: SlotSource | null | undefined): string {
  if (source === null || source === undefined) return m5LogicText.unknownSource;
  if (source.kind === "npm") {
    const pkg = source.package !== null && source.package !== undefined && source.package.length > 0
      ? source.package
      : m5LogicText.unknownPackage;
    const spec = source.spec !== null && source.spec !== undefined && source.spec.length > 0
      ? source.spec
      : "latest";
    return `npm: ${pkg}@${spec}`;
  }
  if (source.kind === "manual") return m5LogicText.registeredByHand;
  return m5LogicText.localDirectory;
}

export type BadgeTone = "ok" | "warn" | "bad" | "muted";

export interface SlotDescription {
  readonly sizeLabel: string;
  readonly sourceLabel: string;
  readonly statusLabel: string;
  readonly statusTone: BadgeTone;
}

/** 描述槽位：大小（0/未知 → —）、来源、状态标签与色调。 */
export function describeSlot(
  slot: Pick<SlotInfo, "size_bytes" | "source" | "status">,
): SlotDescription {
  const statusTone: BadgeTone =
    slot.status === "ready" ? "ok" : slot.status === "unusable" ? "bad" : "muted";
  return {
    sizeLabel: formatBytes(slot.size_bytes),
    sourceLabel: describeSlotSource(slot.source),
    statusLabel: slotStatusLabel(slot.status),
    statusTone,
  };
}

// ---------------------------------------------------------------------------
// 模型画像表单
// ---------------------------------------------------------------------------

/** 画像新建 / 编辑表单输入（字符串来自表单控件，逻辑层做校验与归一化）。 */
export interface ProfileFormInput {
  readonly harness_id: string;
  readonly harness_slot?: string;
  readonly harness_profile?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly label: string;
  readonly quality: number;
  readonly speed: number;
  readonly cost: number;
  readonly strengths?: string | readonly string[];
  readonly weaknesses?: string | readonly string[];
  readonly best_for?: string | readonly string[];
  readonly notes?: string;
  readonly flagship?: boolean;
}

/** 新建画像表单默认值（主观评分默认 3/3/3）。 */
export function profileFormDefaults(harnessId?: string): ProfileFormInput {
  return {
    harness_id: harnessId ?? "",
    harness_slot: "",
    harness_profile: "",
    provider: "",
    model: "",
    effort: "",
    label: "",
    quality: 3,
    speed: 3,
    cost: 3,
    strengths: "",
    weaknesses: "",
    best_for: "",
    notes: "",
    flagship: false,
  };
}

/** 由已有画像生成编辑表单初值。 */
export function profileToForm(profile: CapabilityProfile): ProfileFormInput {
  const subjective = profile.subjective;
  return {
    harness_id: profile.harness_id,
    harness_slot: profile.harness_slot ?? "",
    harness_profile: profile.harness_profile ?? "",
    provider: profile.provider ?? "",
    model: profile.model ?? "",
    effort: profile.effort ?? "",
    label: profile.label,
    quality: subjective.ratings.quality,
    speed: subjective.ratings.speed,
    cost: subjective.ratings.cost,
    strengths: subjective.strengths.join(", "),
    weaknesses: subjective.weaknesses.join(", "),
    best_for: subjective.best_for.join(", "),
    notes: subjective.notes,
    flagship: subjective.flagship,
  };
}

/** 逗号（英文/中文）或换行分隔的标签：去空白、去重、保序。 */
export function splitTags(input: string | readonly string[] | null | undefined): string[] {
  if (input === null || input === undefined) return [];
  const parts = typeof input === "string" ? input.split(/[,，\n]+/) : input;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    if (typeof part !== "string") continue;
    const tag = part.trim();
    if (tag.length === 0 || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

function sameTagSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  for (let i = 0; i < sortedA.length; i += 1) {
    if (sortedA[i] !== sortedB[i]) return false;
  }
  return true;
}

function validateRatings(
  quality: number,
  speed: number,
  cost: number,
  errors: string[],
): void {
  const pairs: readonly (readonly [string, number])[] = [
    [m5LogicText.quality, quality],
    [m5LogicText.speed, speed],
    [m5LogicText.cost, cost],
  ];
  for (const [label, value] of pairs) {
    if (!Number.isInteger(value) || value < 1 || value > 5) {
      errors.push(m5LogicText.theRatingMustBeAn(label));
    }
  }
}

/** 构造新建画像请求体：label 非空、ratings 1..5；空的可选 combo 字段省略。 */
export function buildCreateProfileBody(form: ProfileFormInput): LogicResult<CreateProfileBody> {
  const errors: string[] = [];
  const harnessId = form.harness_id.trim();
  if (harnessId.length === 0) errors.push(m5LogicText.theExecutorCanTBe);
  const label = form.label.trim();
  if (label.length === 0) errors.push(m5LogicText.theProfileNameCanT);
  else if (label.length > 80) errors.push(m5LogicText.theProfileNameCanTExceed80);
  validateRatings(form.quality, form.speed, form.cost, errors);
  if (errors.length > 0) return { ok: false, errors };

  const body: Record<string, unknown> = {
    harness_id: harnessId,
    label,
    subjective: {
      ratings: { quality: form.quality, speed: form.speed, cost: form.cost },
      strengths: splitTags(form.strengths),
      weaknesses: splitTags(form.weaknesses),
      best_for: splitTags(form.best_for),
      notes: (form.notes ?? "").trim(),
      flagship: form.flagship === true,
    },
  };
  const optionalKeys = ["harness_slot", "harness_profile", "provider", "model", "effort"] as const;
  for (const key of optionalKeys) {
    const raw = form[key];
    const value = raw === undefined ? "" : raw.trim();
    if (value.length > 0) body[key] = value;
  }
  const checked = validateWithSchema(createProfileBodySchema, body, m5LogicText.invalidProfileRequestBody);
  if (!checked.ok) return { ok: false, errors: checked.errors };
  return { ok: true, body: checked.data, errors: [] };
}

export type ProfilePatchTarget = Pick<CapabilityProfile, "label" | "subjective">;

/**
 * 构造画像修改请求体：
 * - 只输出与当前画像不同的字段（标签集合按集合比较，仅重排不算变更）；
 * - label 非空、ratings 1..5；无任何变更时返回错误。
 */
export function buildPatchProfileBody(
  profile: ProfilePatchTarget,
  form: ProfileFormInput,
): LogicResult<PatchProfileBody> {
  const errors: string[] = [];
  const label = form.label.trim();
  if (label.length === 0) errors.push(m5LogicText.theProfileNameCanT);
  else if (label.length > 80) errors.push(m5LogicText.theProfileNameCanTExceed80);
  validateRatings(form.quality, form.speed, form.cost, errors);
  if (errors.length > 0) return { ok: false, errors };

  const patch: Record<string, unknown> = {};
  if (label !== profile.label) patch["label"] = label;

  const current = profile.subjective;
  const ratingsPatch: Record<string, number> = {};
  if (form.quality !== current.ratings.quality) ratingsPatch["quality"] = form.quality;
  if (form.speed !== current.ratings.speed) ratingsPatch["speed"] = form.speed;
  if (form.cost !== current.ratings.cost) ratingsPatch["cost"] = form.cost;
  if (Object.keys(ratingsPatch).length > 0) patch["ratings"] = ratingsPatch;

  const tagFields: readonly (readonly ["strengths" | "weaknesses" | "best_for", string | readonly string[] | undefined])[] = [
    ["strengths", form.strengths],
    ["weaknesses", form.weaknesses],
    ["best_for", form.best_for],
  ];
  for (const [field, raw] of tagFields) {
    const next = splitTags(raw);
    if (!sameTagSet(next, current[field])) patch[field] = next;
  }

  const notes = (form.notes ?? "").trim();
  if (notes !== current.notes) patch["notes"] = notes;

  const flagship = form.flagship === true;
  if (flagship !== current.flagship) patch["flagship"] = flagship;

  if (Object.keys(patch).length === 0) return { ok: false, errors: [m5LogicText.thereAreNoChangesTo] };
  const checked = validateWithSchema(patchProfileBodySchema, patch, m5LogicText.invalidProfileUpdateRequestBody);
  if (!checked.ok) return { ok: false, errors: checked.errors };
  return { ok: true, body: checked.data, errors: [] };
}

// ---------------------------------------------------------------------------
// 备份表单
// ---------------------------------------------------------------------------

/** 新建备份表单输入。 */
export interface BackupFormInput {
  readonly scopeMode: "all" | "harnesses" | string;
  readonly harnesses?: readonly string[];
  readonly preset: BackupPresetId | string;
  readonly customCategories?: readonly string[];
  /** 选择「我的预设」时传其 id（配合 preset="custom"）。 */
  readonly userPresetId?: string | null;
  /** 我的预设的类别（用于判断是否含 secrets；不带进请求体）。 */
  readonly userPresetCategories?: readonly string[];
  readonly includeSessions?: boolean;
  /** C9：默认 false，私有/关了记忆的会话不进备份。 */
  readonly includePrivateSessions?: boolean;
  readonly password?: string;
  readonly passwordConfirm?: string;
}

const PRESET_DEFAULT_CATEGORIES: Record<"settings" | "standard" | "full", readonly BackupCategory[]> = {
  settings: ["settings", "prompts"],
  standard: ["settings", "prompts", "skills", "memory"],
  full: ["settings", "prompts", "skills", "memory", "plugins", "secrets"],
};

/** 求本次备份生效的类别（用于密钥判断与界面提示），只保留 BACKUP_CATEGORIES 中的合法值。 */
export function effectiveBackupCategories(
  form: Pick<BackupFormInput, "preset" | "customCategories" | "userPresetId" | "userPresetCategories">,
): BackupCategory[] {
  const userId = form.userPresetId === undefined || form.userPresetId === null ? "" : form.userPresetId.trim();
  let raw: readonly string[];
  if (userId.length > 0) {
    raw = form.userPresetCategories ?? [];
  } else if (form.preset === "settings" || form.preset === "standard" || form.preset === "full") {
    raw = PRESET_DEFAULT_CATEGORIES[form.preset];
  } else {
    raw = form.customCategories ?? [];
  }
  const out: BackupCategory[] = [];
  for (const category of raw) {
    if (isBackupCategory(category) && !out.includes(category)) out.push(category);
  }
  return out;
}

/**
 * 构造 `POST /api/v1/backups` 请求体：
 * - 范围：all 或 harnesses（至少选 1 个，去空去重）；
 * - 预设：settings / standard / full / custom；custom 必须 custom_categories 非空且来自 BACKUP_CATEGORIES；
 * - 选择我的预设：preset="custom" + user_preset_id（此时不传 custom_categories）；
 * - 密码：仅当含 secrets 类别或用户填写时传出（非空）；含密钥必须设密码；填写时至少 8 个字符且两次一致；
 * - include_sessions 布尔；user_preset_id 仅选择我的预设时传出。
 */
export function buildBackupBody(form: BackupFormInput): LogicResult<CreateBackupBody> {
  const errors: string[] = [];

  // 范围
  let scope: CreateBackupBody["scope"] | null = null;
  if (form.scopeMode === "all") {
    scope = { mode: "all" };
  } else if (form.scopeMode === "harnesses") {
    const list: string[] = [];
    for (const raw of form.harnesses ?? []) {
      if (typeof raw !== "string") continue;
      const id = raw.trim();
      if (id.length > 0 && !list.includes(id)) list.push(id);
    }
    if (list.length === 0) errors.push(m5LogicText.pickAtLeastOneExecutor);
    else scope = { mode: "harnesses", harnesses: list };
  } else {
    errors.push(m5LogicText.invalidBackupScopeExpectedAll);
  }

  // 预设
  const presetRaw = form.preset;
  let preset: BackupPresetId | null = null;
  if (includesValue(BACKUP_PRESET_IDS, presetRaw)) preset = presetRaw;
  else errors.push(m5LogicText.invalidBackupPresetExpectedSettings);

  const userIdRaw = form.userPresetId;
  const userId = userIdRaw === undefined || userIdRaw === null ? "" : userIdRaw.trim();
  if (userId.length > 0 && preset !== null && preset !== "custom") {
    errors.push(m5LogicText.presetMustBeCustomWhen);
  }

  let customCategories: BackupCategory[] | null = null;
  if (userId.length === 0 && preset === "custom") {
    const cats: BackupCategory[] = [];
    const invalid: string[] = [];
    for (const raw of form.customCategories ?? []) {
      if (isBackupCategory(raw)) {
        if (!cats.includes(raw)) cats.push(raw);
      } else {
        invalid.push(String(raw));
      }
    }
    if (invalid.length > 0) errors.push(m5LogicText.invalidCustomCategories(invalid.join(commonText.listSep)));
    if (cats.length === 0) errors.push(m5LogicText.selectAtLeastOneContent);
    customCategories = cats;
  }

  // 密码规则（按生效类别判断是否含 secrets）
  const categories = effectiveBackupCategories(form);
  const containsSecrets = categories.includes("secrets");
  const password = form.password ?? "";
  const passwordConfirm = form.passwordConfirm;
  const hasPassword = password.length > 0;
  if (containsSecrets && !hasPassword) {
    errors.push(m5LogicText.thisBackupContainsSecretsSo);
  }
  if (hasPassword) {
    if (Array.from(password).length < 8) errors.push(m5LogicText.thePasswordNeedsAtLeast);
    if (passwordConfirm !== undefined && passwordConfirm !== password) {
      errors.push(m5LogicText.theTwoPasswordsDonT);
    }
  }

  if (errors.length > 0 || scope === null || preset === null) return { ok: false, errors };

  const body: Record<string, unknown> = {
    scope,
    preset,
    include_sessions: form.includeSessions === true,
    // 没勾会话时这个开关没意义，别把 true 漏出去。
    include_private_sessions: form.includeSessions === true && form.includePrivateSessions === true,
  };
  if (customCategories !== null) body["custom_categories"] = customCategories;
  if (userId.length > 0) body["user_preset_id"] = userId;
  if (hasPassword) body["password"] = password;

  const checked = validateWithSchema(createBackupBodySchema, body, m5LogicText.invalidBackupRequestBody);
  if (!checked.ok) return { ok: false, errors: checked.errors };
  return { ok: true, body: checked.data, errors: [] };
}

export interface BackupDescription {
  readonly title: string;
  readonly timeLabel: string;
  readonly sizeLabel: string;
  readonly presetLabel: string;
  readonly scopeLabel: string;
  readonly secretsLabel: string;
  readonly sessionsLabel: string;
  readonly encryptedLabel: string;
  readonly importedLabel: string;
  readonly summary: string;
  readonly tags: readonly string[];
}

/** 描述一条备份摘要：时间 / 大小 / 预设 / 范围 / 是否含密钥 / 是否含会话 / 加密 / 导入标记。 */
export function describeBackup(backup: BackupSummary, index?: number): BackupDescription {
  const title = index === undefined ? m5LogicText.backup(backup.id.slice(0, 8)) : m5LogicText.backup2(index + 1);
  const timeLabel = formatDateTime(backup.created_at);
  const sizeLabel = formatBytes(backup.size_bytes);
  let presetLabel: string;
  if (backup.preset_label !== null && backup.preset_label.length > 0) {
    presetLabel = backup.preset_label;
  } else if (backup.preset_id !== null) {
    presetLabel = backupPresetLabel(backup.preset_id);
  } else {
    presetLabel = backup.imported ? m5LogicText.importedBackup : m5LogicText.unknownPreset;
  }
  let scopeLabel: string;
  if (backup.scope === null) {
    scopeLabel = m5LogicText.scopeUnknown;
  } else if (backup.scope.mode === "all") {
    scopeLabel = m5LogicText.everything;
  } else {
    scopeLabel = m5LogicText.namedExecutors(backup.scope.harnesses.join(commonText.listSep));
  }
  const secretsLabel =
    backup.contains_secrets === true ? m5LogicText.containsSecrets : backup.contains_secrets === false ? m5LogicText.noSecrets : m5LogicText.secretsUnknown;
  const sessionsLabel =
    backup.include_sessions === true ? m5LogicText.containsSessions : backup.include_sessions === false ? m5LogicText.noSessions : m5LogicText.sessionsUnknown;
  const encryptedLabel = backup.encrypted ? m5LogicText.encrypted : m5LogicText.notEncrypted;
  const importedLabel = backup.imported ? m5LogicText.import : "";

  const tags: string[] = [];
  if (backup.imported) tags.push(m5LogicText.import);
  if (backup.encrypted) tags.push(m5LogicText.encrypted);
  if (backup.contains_secrets === true) tags.push(m5LogicText.containsSecrets);
  if (backup.include_sessions === true) tags.push(m5LogicText.containsSessions);
  if (backup.auto !== null) tags.push(m5LogicText.safetyBackupTakenBeforeA);

  const summaryParts: string[] = [
    timeLabel,
    scopeLabel,
    presetLabel,
    sizeLabel,
    secretsLabel,
    sessionsLabel,
    encryptedLabel,
  ];
  if (backup.imported) summaryParts.push(m5LogicText.import);

  return {
    title,
    timeLabel,
    sizeLabel,
    presetLabel,
    scopeLabel,
    secretsLabel,
    sessionsLabel,
    encryptedLabel,
    importedLabel,
    summary: summaryParts.join(" · "),
    tags,
  };
}

// ---------------------------------------------------------------------------
// 额度与预算
// ---------------------------------------------------------------------------

export interface BudgetLedgerDescription {
  readonly kind: "team" | "mission";
  readonly hard: number | null;
  readonly soft: number | null;
  readonly used: number;
  readonly reserved: number;
  readonly available: number | null;
  readonly unknown: number;
  readonly granted: number;
  readonly hardLabel: string;
  readonly softLabel: string;
  readonly usedLabel: string;
  readonly reservedLabel: string;
  readonly availableLabel: string;
  readonly hardReached: boolean;
  readonly softReached: boolean;
  readonly sourceLabels: readonly string[];
  readonly flags: readonly string[];
}

/**
 * 描述团队 / 使命预算台账（D-046 ③）：
 * - 团队：本地台账 + 手填上限（hard_cap / soft_cap / used / reserved / available / 是否触达软硬上限）；
 * - 使命：复用 ct5 `describeBudget`（frontier 无上限 available=null），来源标签追加「本地台账」。
 */
export function describeBudgetLedger(view: TeamBudgetStatus, kind: "team"): BudgetLedgerDescription;
export function describeBudgetLedger(view: MissionBudgetView, kind: "mission"): BudgetLedgerDescription;
export function describeBudgetLedger(
  view: TeamBudgetStatus | MissionBudgetView,
  kind: "team" | "mission",
): BudgetLedgerDescription {
  if (kind === "team") {
    const team = view as TeamBudgetStatus;
    const hard = team.hard_cap_tokens;
    const soft = team.soft_cap_tokens;
    const flags: string[] = [];
    if (team.soft_limit_reached) flags.push(m5LogicText.softCapReached);
    if (team.hard_limit_reached) flags.push(m5LogicText.hardCapReached);
    return {
      kind,
      hard,
      soft,
      used: team.used_tokens,
      reserved: team.reserved_tokens,
      available: team.available_tokens,
      unknown: 0,
      granted: 0,
      hardLabel: hard === null ? m5LogicText.noCap : formatTokenCount(hard),
      softLabel: soft === null ? m5LogicText.notSet : formatTokenCount(soft),
      usedLabel: formatTokenCount(team.used_tokens),
      reservedLabel: formatTokenCount(team.reserved_tokens),
      availableLabel: team.available_tokens === null ? m5LogicText.noCap : formatTokenCount(team.available_tokens),
      hardReached: team.hard_limit_reached,
      softReached: team.soft_limit_reached,
      // A1：团队台账还没按来源拆分，就老实说未拆分；没上限不标手填预算。
      sourceLabels: [
        team.used_tokens > 0 ? m5LogicText.localLedgerSourcesNotBroken : m5LogicText.noSettledUsageYet,
        ...(hard === null ? [] : [m5LogicText.handEnteredBudget]),
      ],
      flags,
    };
  }

  const mission = view as MissionBudgetView;
  const desc = describeBudget(mission);
  const flags: string[] = [...desc.flags];
  if (mission.soft_limit_reached) flags.push(m5LogicText.softCapReached);
  if (mission.hard_limit_reached) flags.push(m5LogicText.hardCapReached);
  return {
    kind,
    hard: desc.hard,
    soft: mission.soft_limit_tokens,
    used: desc.used,
    reserved: desc.reserved,
    available: desc.available,
    unknown: desc.unknown,
    granted: desc.granted,
    hardLabel: budgetHardLabel(desc),
    softLabel: mission.soft_limit_tokens === null ? m5LogicText.notSet : formatTokenCount(mission.soft_limit_tokens),
    usedLabel: formatTokenCount(desc.used),
    reservedLabel: formatTokenCount(desc.reserved),
    availableLabel: budgetAvailableLabel(desc),
    hardReached: mission.hard_limit_reached,
    softReached: mission.soft_limit_reached,
    sourceLabels: desc.sourceLabels,
    flags,
  };
}

/** 空串 → null；纯数字且 ≥1 → 正整数；其它 → "invalid"。 */
export function parseNullablePositiveInt(raw: string): number | null | "invalid" {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) return "invalid";
  return value;
}

/** 必须为正整数，否则 "invalid"。 */
export function parsePositiveInt(raw: string): number | "invalid" {
  const parsed = parseNullablePositiveInt(raw);
  return parsed === null ? "invalid" : parsed;
}

export interface TeamBudgetFormInput {
  readonly hardCap: string;
  readonly softCap: string;
  readonly unknownReserve: string;
  readonly memberCaps: Readonly<Record<string, string>>;
}

/**
 * 由团队预算表单构造 PATCH 请求体：只输出与当前值不同的字段（member_caps 仅含变更成员）。
 * 空串的 hard/soft/member cap 表示「无上限（null）」；未知预留必须为正整数；无变更返回错误。
 */
export function buildTeamBudgetPatch(
  current: TeamBudgetStatus,
  form: TeamBudgetFormInput,
): LogicResult<PatchTeamBudgetBody> {
  const errors: string[] = [];
  const patch: {
    hard_cap_tokens?: number | null;
    soft_cap_tokens?: number | null;
    unknown_reserve_tokens?: number;
    member_caps?: Record<string, number | null>;
  } = {};

  const hard = parseNullablePositiveInt(form.hardCap);
  if (hard === "invalid") errors.push(m5LogicText.theHardCapMustBe);
  else if (hard !== current.hard_cap_tokens) patch.hard_cap_tokens = hard;

  const soft = parseNullablePositiveInt(form.softCap);
  if (soft === "invalid") errors.push(m5LogicText.theSoftCapMustBe);
  else if (soft !== current.soft_cap_tokens) patch.soft_cap_tokens = soft;

  const reserve = parsePositiveInt(form.unknownReserve);
  if (reserve === "invalid") errors.push(m5LogicText.theUnknownUsageReserveMust);
  else if (reserve !== current.unknown_reserve_tokens) patch.unknown_reserve_tokens = reserve;

  const memberPatch: Record<string, number | null> = {};
  for (const member of current.members) {
    if (!(member.member_id in form.memberCaps)) continue;
    const parsed = parseNullablePositiveInt(form.memberCaps[member.member_id] ?? "");
    if (parsed === "invalid") {
      errors.push(m5LogicText.memberSBudgetMustBe(member.member_id));
    } else if (parsed !== member.hard_cap_tokens) {
      memberPatch[member.member_id] = parsed;
    }
  }
  if (Object.keys(memberPatch).length > 0) patch.member_caps = memberPatch;

  if (errors.length > 0) return { ok: false, errors };
  if (Object.keys(patch).length === 0) return { ok: false, errors: [m5LogicText.thereAreNoChangesTo] };
  const checked = validateWithSchema(patchTeamBudgetBodySchema, patch, m5LogicText.invalidTeamBudgetUpdateBody);
  if (!checked.ok) return { ok: false, errors: checked.errors };
  return { ok: true, body: checked.data, errors: [] };
}

export type MissionBudgetPeriodChoice = "" | "weekly" | "mission_total" | "none";

export interface MissionBudgetFormInput {
  readonly hardLimit: string;
  readonly period: MissionBudgetPeriodChoice;
}

/**
 * 由使命预算表单构造 PATCH 请求体（`patchMissionBudgetBodySchema` 仅支持 hard_limit_tokens 与 period）：
 * - hardLimit 空串 → null（取消上限）；0 合法；与当前值相同不传；
 * - period 空串 → 不修改；与当前 pool.period 相同不传；无变更返回错误。
 */
export function buildMissionBudgetPatch(
  current: MissionBudgetView,
  form: MissionBudgetFormInput,
): LogicResult<PatchMissionBudgetBody> {
  const errors: string[] = [];
  const patch: { hard_limit_tokens?: number | null; period?: "weekly" | "mission_total" | "none" } = {};

  const trimmed = form.hardLimit.trim();
  let parsedHard: number | null | "invalid";
  if (trimmed.length === 0) {
    parsedHard = null;
  } else if (/^\d+$/.test(trimmed)) {
    const value = Number(trimmed);
    parsedHard = Number.isSafeInteger(value) && value >= 0 ? value : "invalid";
  } else {
    parsedHard = "invalid";
  }
  if (parsedHard === "invalid") errors.push(m5LogicText.theHardCapMustBeEmptyCap);
  else if (parsedHard !== current.hard_limit_tokens) patch.hard_limit_tokens = parsedHard;

  if (form.period !== "") {
    if (form.period !== "weekly" && form.period !== "mission_total" && form.period !== "none") {
      errors.push(m5LogicText.invalidBudgetPeriodExpectedWeekly);
    } else if (form.period !== current.pool?.period) {
      patch.period = form.period;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  if (Object.keys(patch).length === 0) return { ok: false, errors: [m5LogicText.thereAreNoChangesTo] };
  const checked = validateWithSchema(patchMissionBudgetBodySchema, patch, m5LogicText.invalidMissionBudgetUpdateBody);
  if (!checked.ok) return { ok: false, errors: checked.errors };
  return { ok: true, body: checked.data, errors: [] };
}

// ---------------------------------------------------------------------------
// 首次上手向导
// ---------------------------------------------------------------------------

export type OnboardingStatusKey =
  | "installed"
  | "builtin"
  | "one_click"
  | "manual"
  | "blocked";

export interface OnboardingItem {
  readonly harness_id: string;
  readonly name: string;
  readonly installed: boolean;
  readonly status: OnboardingStatusKey;
  readonly statusLabel: string;
  readonly availabilityLabel: string;
  readonly authLabel: string;
  readonly detectedViaLabel: string;
  readonly installableLabel: string;
  readonly version: string | null;
  readonly detectedVia: string;
  readonly manualHint: string | null;
  readonly canOneClick: boolean;
  /** A1：推荐只许给真实端到端通过的家，装了不算推荐。 */
  readonly isRecommendedStarter: boolean;
  readonly recommended: boolean;
  readonly installAxisLabel: string;
  readonly verificationLabel: string;
  readonly runWarning: string | null;
}

export interface OnboardingPlan {
  readonly items: readonly OnboardingItem[];
  readonly recommended: readonly OnboardingItem[];
  readonly installedCount: number;
  readonly oneClickCount: number;
  readonly manualCount: number;
  readonly blockedCount: number;
  readonly hasUsableHarness: boolean;
  /** 已安装的真实执行器（含未验证的），和「推荐」分开摆。 */
  readonly installed: readonly OnboardingItem[];
  readonly steps: readonly string[];
}

function onboardingStatus(item: InstallOverviewItem): { status: OnboardingStatusKey; statusLabel: string } {
  if (item.installed) return { status: "installed", statusLabel: m5LogicText.installed };
  if (item.installable === "builtin") return { status: "builtin", statusLabel: m5LogicText.builtIn };
  if (item.installable === "one_click") return { status: "one_click", statusLabel: m5LogicText.oneClickInstallable };
  if (item.installable === "manual") return { status: "manual", statusLabel: m5LogicText.needsAManualInstall };
  return { status: "blocked", statusLabel: m5LogicText.unavailableForNow };
}

/** 推荐的固定上手步骤（无网络请求）。 */
export const ONBOARDING_STEPS: readonly string[] = lazy(() => ([
  m5LogicText.createASessionInThe,
  m5LogicText.createATeamInThe,
  m5LogicText.inSettingsExecutorsCheckVersions,
  m5LogicText.inSettingsQuotaBudgetSet,
]));

/**
 * 从 `InstallOverview` 生成首次向导条目：
 * - 状态：已安装 / 内置 / 可一键安装 / 需手动安装 / 暂不可用（严格按 installed 与 installable 真实取值）；
 * - availability / auth_state / detected_via / installable 用真实枚举映射中文，未知值回退「未知（原值）」；
 * - oneClick 仅对 `installable === "one_click"` 且未安装项为 true；
 * - A1：模拟执行器不进向导；推荐只认服务端 recommended（真实端到端通过），
 *   已安装但未验证的单独列，不许混成推荐起步。
 */
export function onboardingPlan(overview: InstallOverview | null | undefined): OnboardingPlan {
  if (overview === null || overview === undefined) {
    return {
      items: [],
      recommended: [],
      installedCount: 0,
      oneClickCount: 0,
      manualCount: 0,
      blockedCount: 0,
      hasUsableHarness: false,
      installed: [],
      steps: ONBOARDING_STEPS,
    };
  }
  const items: OnboardingItem[] = overview.harnesses
    .filter((item) => item.kind !== "simulated" && item.harness_id !== "mock")
    .map((item) => {
    const state = onboardingStatus(item);
    const isRecommendedStarter = item.recommended;
    return {
      harness_id: item.harness_id,
      name: item.name,
      installed: item.installed,
      status: state.status,
      statusLabel: state.statusLabel,
      availabilityLabel: availabilityLabel(item.availability),
      authLabel: authStateLabel(item.auth_state),
      detectedViaLabel: detectedViaLabel(item.detected_via),
      installableLabel: installableLabel(item.installable),
      version: item.version,
      detectedVia: item.detected_via,
      manualHint: item.manual_hint,
      canOneClick: item.installable === "one_click" && !item.installed,
      isRecommendedStarter,
      recommended: item.recommended,
      installAxisLabel: installStateLabel(item.install_state, item.auth_state),
      verificationLabel: verificationLabel(item),
      runWarning: item.run_warning ?? null,
    };
    });
  return {
    items,
    recommended: items.filter((item) => item.isRecommendedStarter),
    installedCount: items.filter((item) => item.installed).length,
    oneClickCount: items.filter((item) => item.canOneClick).length,
    manualCount: items.filter((item) => item.status === "manual").length,
    blockedCount: items.filter((item) => item.status === "blocked").length,
    hasUsableHarness: items.some((item) => item.installed),
    installed: items.filter((item) => item.installed),
    steps: ONBOARDING_STEPS,
  };
}

/** 解析 `onboarding/dismiss` 响应 `{ first_run, dismissed }`；不合契约返回 null（不阻塞关闭）。 */
export function parseDismiss(raw: unknown): OnboardingState | null {
  const parsed = onboardingStateSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

// ---------------------------------------------------------------------------
// 全局快捷键
// ---------------------------------------------------------------------------

/** 和 WorkspaceBar 的 pages 同序。改导航必须一起改，测试里对着。 */
export type WorkspaceKey = "desk" | "sessions" | "missions" | "memory" | "evolution" | "settings";

/** 快捷键触发目标：标签名，或带 tagName / isContentEditable 的元素信息。 */
export type ShortcutTarget =
  | string
  | { readonly tagName?: string; readonly isContentEditable?: boolean }
  | null
  | undefined;

export const SHORTCUT_WORKSPACES: readonly WorkspaceKey[] = [
  "desk", "sessions", "missions", "memory", "evolution", "settings",
];

function isEditableTarget(target: ShortcutTarget): boolean {
  if (target === null || target === undefined) return false;
  if (typeof target === "string") {
    const upper = target.trim().toUpperCase();
    return upper === "INPUT" || upper === "TEXTAREA" || upper === "SELECT" || upper === "CONTENTEDITABLE";
  }
  const tag = (target.tagName ?? "").trim().toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable === true;
}

/**
 * 全局快捷键映射：Ctrl/Cmd+1..6 按导航顺序（工作台占 1）。
 * 非 Ctrl 组合、超出导航、或焦点在输入类元素中时返回 null。
 * 真正的键盘监听在 WorkspaceBar，这里是同一份顺序的纯函数版。
 */
export function shortcutWorkspace(key: string, ctrl: boolean, target?: ShortcutTarget): WorkspaceKey | null {
  if (!ctrl) return null;
  const next = /^[1-9]$/.test(key.trim()) ? SHORTCUT_WORKSPACES[Number(key.trim()) - 1] : undefined;
  if (next === undefined) return null;
  if (isEditableTarget(target)) return null;
  return next;
}
