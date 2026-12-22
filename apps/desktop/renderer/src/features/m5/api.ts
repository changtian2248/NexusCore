/**
 * M5 设置工作空间 REST 客户端（安装中心 / 槽位 / 模型画像 / 额度预算 / 备份恢复 / 执行器）。
 *
 * - 只访问同源 `/api/v1/...`（开发期 Vite 代理注入 token；生产同源代理），不携带 Authorization 头；
 * - 非 2xx 解析错误信封 `{ error: { code, message, hint } }` 并抛 `ApiError`；
 * - 响应以 `@nexuscore/contracts` 的 schema safeParse 校验；请求体同样经 schema 校验；
 * - 响应包装字段以 `apps/server/src/routes.ts` 实际返回为准（`{ job }` / `{ jobs }` / `{ budget }` 等）。
 */
import { apiErrors, apiLabel } from "../../i18n/apiLabels.js";
import {
  BACKUP_CATEGORIES,
  backupJobSchema,
  backupSummarySchema,
  budgetReservationSchema,
  capabilityProfileSchema,
  createBackupBodySchema,
  createInstallJobBodySchema,
  createProfileBodySchema,
  createRestoreBodySchema,
  deleteSlotBodySchema,
  harnessDescriptorSchema,
  harnessModelSchema,
  importBackupBodySchema,
  installJobSchema,
  installOverviewSchema,
  installVersionsSchema,
  missionBudgetViewSchema,
  missionSchema,
  onboardingStateSchema,
  patchMissionBudgetBodySchema,
  patchProfileBodySchema,
  patchTeamBudgetBodySchema,
  restorePreviewBodySchema,
  restorePreviewSchema,
  saveUserPresetBodySchema,
  slotInfoSchema,
  teamBudgetStatusSchema,
  teamSchema,
  userBackupPresetSchema,
} from "@nexuscore/contracts";
import type {
  BackupCategory,
  BackupJob,
  BackupSummary,
  BudgetReservation,
  BudgetReservationStatus,
  CapabilityProfile,
  CreateBackupBody,
  CreateInstallJobBody,
  CreateProfileBody,
  CreateRestoreBody,
  HarnessDescriptor,
  HarnessModel,
  ImportBackupBody,
  InstallJob,
  InstallOverview,
  InstallVersions,
  Mission,
  MissionBudgetView,
  OnboardingState,
  PatchMissionBudgetBody,
  PatchProfileBody,
  PatchTeamBudgetBody,
  RestorePreview,
  RestorePreviewBody,
  SaveUserPresetBody,
  SlotInfo,
  Team,
  TeamBudgetStatus,
  UserBackupPreset,
} from "@nexuscore/contracts";
import { ApiError, parseErrorEnvelope, toApiError } from "../../lib/api.js";
import { commonText } from "../../i18n/common.js";
import { fetchWithLocale } from "../../i18n/locale.js";

// ---------------------------------------------------------------------------
// 底层请求（风格同 features/ct5/api.ts，额外支持 DELETE 与无 body 的 POST）
// ---------------------------------------------------------------------------

export type M5Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const defaultFetch: M5Fetch = (input, init) => fetchWithLocale(input, init);

export interface M5Response<T = unknown> {
  readonly status: number;
  readonly body: T;
}

export interface M5RequestOptions {
  readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  readonly body?: unknown;
  readonly timeoutMs?: number;
}

/** 默认请求超时（毫秒）。 */
export const M5_REQUEST_TIMEOUT_MS = 20_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ZodIssueLike {
  readonly path: ReadonlyArray<string | number>;
  readonly message: string;
}

interface SchemaLike<T> {
  safeParse(input: unknown):
    | { readonly success: true; readonly data: T }
    | {
        readonly success: false;
        readonly error: {
          readonly issues: ReadonlyArray<ZodIssueLike>;
        };
      };
}

function issuesToText(issues: ReadonlyArray<ZodIssueLike>): string {
  return issues
    .slice(0, 3)
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`)
    .join(commonText.semi);
}

function badResponseError(label: string, detail: string, status: number): ApiError {
  return new ApiError({
    code: "NXC-CLIENT-BAD_RESPONSE",
    message: apiErrors.badContract(label, detail),
    hint: apiLabel("请确认前端与后端契约版本一致（packages/contracts）"),
    status,
  });
}

function clientValidationError(label: string, detail: string): ApiError {
  return new ApiError({
    code: "NXC-CLIENT-INVALID_REQUEST",
    message: apiErrors.invalid(label, detail),
    hint: apiLabel("请检查输入后重试"),
    status: 0,
  });
}

function parseWith<T>(schema: SchemaLike<T>, raw: unknown, label: string, status: number): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw badResponseError(label, issuesToText(result.error.issues), status);
  return result.data;
}

function validateRequest<T>(schema: SchemaLike<T>, raw: unknown, label: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw clientValidationError(label, issuesToText(result.error.issues));
  return result.data;
}

function parseField<T>(
  schema: SchemaLike<T>,
  raw: unknown,
  field: string,
  label: string,
  status: number,
): T {
  if (!isRecord(raw)) throw badResponseError(label, apiLabel("响应顶层应为对象"), status);
  return parseWith(schema, raw[field], `${label}.${field}`, status);
}

function parseArrayField<T>(
  schema: SchemaLike<T>,
  raw: unknown,
  field: string,
  label: string,
  status: number,
): T[] {
  if (!isRecord(raw)) throw badResponseError(label, apiLabel("响应顶层应为对象"), status);
  const list = raw[field];
  if (!Array.isArray(list)) throw badResponseError(label, apiErrors.missingArray(field), status);
  return list.map((item, index) => parseWith(schema, item, `${label}.${field}[${index}]`, status));
}

function parseRemoved(raw: unknown, label: string, status: number): { readonly removed: boolean } {
  if (!isRecord(raw) || typeof raw["removed"] !== "boolean") {
    throw badResponseError(label, apiLabel("缺少 removed 布尔字段"), status);
  }
  return { removed: raw["removed"] };
}

function timeoutError(): ApiError {
  return new ApiError({
    code: "NXC-CLIENT-TIMEOUT",
    message: apiLabel("请求超时"),
    hint: apiLabel("本地服务长时间没有响应，请稍后重试"),
    status: 0,
  });
}

/** 同源 JSON 请求：逻辑同 ct5Request，另支持 DELETE 与可选 body。 */
export async function m5Request(
  fetchImpl: M5Fetch,
  path: string,
  options: M5RequestOptions = {},
  defaultTimeoutMs: number = M5_REQUEST_TIMEOUT_MS,
): Promise<M5Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  const init: RequestInit = { method: options.method ?? "GET", headers };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  const controller = new AbortController();
  init.signal = controller.signal;
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const timer = setTimeout(() => {
    try {
      controller.abort();
    } catch {
      /* 忽略 */
    }
  }, Math.max(1, timeoutMs));

  let response: Response;
  let text = "";
  try {
    try {
      response = await fetchImpl(path, init);
    } catch {
      if (controller.signal.aborted) throw timeoutError();
      throw new ApiError(parseErrorEnvelope(undefined, 0));
    }
    try {
      text = await response.text();
    } catch {
      if (controller.signal.aborted) throw timeoutError();
      text = "";
    }
  } finally {
    clearTimeout(timer);
  }

  let parsed: unknown = undefined;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = undefined;
    }
  }
  if (!response.ok) {
    throw new ApiError(parseErrorEnvelope(parsed, response.status));
  }
  if (parsed === undefined) {
    throw badResponseError(apiLabel("服务响应"), apiLabel("响应不是合法 JSON"), response.status);
  }
  return { status: response.status, body: parsed };
}

/** 把任意异常归一为 `code: message（hint）` 的可读错误文本。 */
export function m5ErrorMessage(error: unknown): string {
  const apiError = toApiError(error);
  const hint = apiError.hint !== null && apiError.hint.length > 0 ? `${commonText.openParen}${apiError.hint}${commonText.closeParen}` : "";
  return `${apiError.code}: ${apiError.message}${hint}`;
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const text = search.toString();
  return text.length > 0 ? `?${text}` : "";
}

function seg(value: string): string {
  return encodeURIComponent(value);
}

// ---------------------------------------------------------------------------
// 响应类型（按 routes.ts 实际包装）
// ---------------------------------------------------------------------------

export interface BuiltinBackupPreset {
  readonly id: "settings" | "standard" | "full";
  readonly label: string;
  readonly categories: readonly BackupCategory[];
}

export interface BackupPresetsView {
  readonly builtin: readonly BuiltinBackupPreset[];
  readonly user: readonly UserBackupPreset[];
}

export interface DeleteSlotResult {
  readonly removed: boolean;
  readonly purged: boolean;
}

function parseBackupPresets(raw: unknown, status: number): BackupPresetsView {
  const label = apiLabel("备份预设列表");
  if (!isRecord(raw)) throw badResponseError(label, apiLabel("响应顶层应为对象"), status);
  const builtinRaw = raw["builtin"];
  if (!Array.isArray(builtinRaw)) throw badResponseError(label, apiLabel("缺少 builtin 数组"), status);
  const builtin: BuiltinBackupPreset[] = [];
  for (let i = 0; i < builtinRaw.length; i += 1) {
    const item = builtinRaw[i];
    if (!isRecord(item) || typeof item["label"] !== "string" || !Array.isArray(item["categories"])) {
      throw badResponseError(label, apiErrors.badItem(`builtin[${i}]`), status);
    }
    const id = item["id"];
    if (id !== "settings" && id !== "standard" && id !== "full") {
      throw badResponseError(label, apiErrors.badId(`builtin[${i}]`), status);
    }
    const categories: BackupCategory[] = [];
    for (const category of item["categories"]) {
      if (typeof category !== "string" || !(BACKUP_CATEGORIES as readonly string[]).includes(category)) {
        throw badResponseError(label, apiErrors.badCategories(`builtin[${i}]`), status);
      }
      categories.push(category as BackupCategory);
    }
    builtin.push({ id, label: item["label"], categories });
  }
  const userRaw = raw["user"];
  if (!Array.isArray(userRaw)) throw badResponseError(label, apiLabel("缺少 user 数组"), status);
  const user = userRaw.map((item, index) =>
    parseWith(userBackupPresetSchema, item, `${label}.user[${index}]`, status),
  );
  return { builtin, user };
}

export interface ListProfilesParams {
  readonly harness_id?: string;
  readonly include_observed?: boolean;
}

export interface ListReservationsParams {
  readonly status?: BudgetReservationStatus;
  readonly limit?: number;
}

// ---------------------------------------------------------------------------
// API 接口
// ---------------------------------------------------------------------------

export interface M5Api {
  // Install
  installOverview(): Promise<InstallOverview>;
  onboarding(): Promise<OnboardingState>;
  dismissOnboarding(): Promise<OnboardingState>;
  installVersions(harness: string): Promise<InstallVersions>;
  createInstallJob(body: CreateInstallJobBody): Promise<InstallJob>;
  listInstallJobs(): Promise<InstallJob[]>;
  getInstallJob(id: string): Promise<InstallJob>;
  cancelInstallJob(id: string): Promise<InstallJob>;
  listSlots(harness: string): Promise<SlotInfo[]>;
  deleteSlot(harness: string, id: string, body: { readonly purge?: boolean }): Promise<DeleteSlotResult>;

  // Harness
  listHarnesses(): Promise<HarnessDescriptor[]>;
  harnessModels(id: string): Promise<HarnessModel[]>;

  // Profiles
  listProfiles(params?: ListProfilesParams): Promise<CapabilityProfile[]>;
  createProfile(body: CreateProfileBody): Promise<CapabilityProfile>;
  patchProfile(id: string, body: PatchProfileBody): Promise<CapabilityProfile>;
  resetProfile(id: string): Promise<CapabilityProfile>;

  // Teams / Budget
  listTeams(): Promise<Team[]>;
  getTeamBudget(teamId: string): Promise<TeamBudgetStatus>;
  patchTeamBudget(teamId: string, body: PatchTeamBudgetBody): Promise<TeamBudgetStatus>;
  listReservations(teamId: string, params?: ListReservationsParams): Promise<BudgetReservation[]>;
  listMissions(): Promise<Mission[]>;
  getMissionBudget(id: string): Promise<MissionBudgetView>;
  patchMissionBudget(id: string, body: PatchMissionBudgetBody): Promise<MissionBudgetView>;

  // Backup
  listBackupPresets(): Promise<BackupPresetsView>;
  saveBackupPreset(body: SaveUserPresetBody): Promise<UserBackupPreset>;
  deleteBackupPreset(id: string): Promise<{ readonly removed: boolean }>;
  listBackups(): Promise<BackupSummary[]>;
  createBackup(body: CreateBackupBody): Promise<BackupJob>;
  getBackup(id: string): Promise<BackupSummary>;
  deleteBackup(id: string): Promise<{ readonly removed: boolean }>;
  importBackup(path: string): Promise<BackupSummary>;
  backupExportUrl(id: string): string;
  previewRestore(id: string, body: RestorePreviewBody): Promise<RestorePreview>;
  createRestore(id: string, body: CreateRestoreBody): Promise<BackupJob>;
  listBackupJobs(): Promise<BackupJob[]>;
  getBackupJob(id: string): Promise<BackupJob>;
}

export interface CreateM5ApiOptions {
  readonly timeoutMs?: number;
}

/** 创建 M5 API 实例（默认使用全局 fetch 访问同源 /api/v1）。 */
export function createM5Api(
  fetchImpl: M5Fetch = defaultFetch,
  options: CreateM5ApiOptions = {},
): M5Api {
  const request = (path: string, requestOptions: M5RequestOptions = {}): Promise<M5Response> => {
    const merged: M5RequestOptions =
      options.timeoutMs !== undefined && requestOptions.timeoutMs === undefined
        ? { ...requestOptions, timeoutMs: options.timeoutMs }
        : requestOptions;
    return m5Request(fetchImpl, path, merged);
  };

  return {
    // ------------------------------ Install ------------------------------
    async installOverview(): Promise<InstallOverview> {
      const res = await request("/api/v1/install/overview");
      return parseWith(installOverviewSchema, res.body, apiLabel("安装总览"), res.status);
    },

    async onboarding(): Promise<OnboardingState> {
      const res = await request("/api/v1/onboarding");
      return parseWith(onboardingStateSchema, res.body, apiLabel("首次向导状态"), res.status);
    },

    async dismissOnboarding(): Promise<OnboardingState> {
      const res = await request("/api/v1/onboarding/dismiss", { method: "POST" });
      return parseWith(onboardingStateSchema, res.body, apiLabel("关闭首次向导响应"), res.status);
    },

    async installVersions(harness: string): Promise<InstallVersions> {
      const res = await request(`/api/v1/install/catalog/${seg(harness)}/versions`);
      return parseWith(installVersionsSchema, res.body, apiLabel("安装版本目录"), res.status);
    },

    async createInstallJob(body: CreateInstallJobBody): Promise<InstallJob> {
      const validated = validateRequest(createInstallJobBodySchema, body, apiLabel("安装任务请求"));
      const res = await request("/api/v1/install/jobs", { method: "POST", body: validated });
      return parseField(installJobSchema, res.body, "job", apiLabel("创建安装任务响应"), res.status);
    },

    async listInstallJobs(): Promise<InstallJob[]> {
      const res = await request("/api/v1/install/jobs");
      return parseArrayField(installJobSchema, res.body, "jobs", apiLabel("安装任务列表"), res.status);
    },

    async getInstallJob(id: string): Promise<InstallJob> {
      const res = await request(`/api/v1/install/jobs/${seg(id)}`);
      return parseField(installJobSchema, res.body, "job", apiLabel("安装任务详情"), res.status);
    },

    async cancelInstallJob(id: string): Promise<InstallJob> {
      const res = await request(`/api/v1/install/jobs/${seg(id)}/cancel`, { method: "POST" });
      return parseField(installJobSchema, res.body, "job", apiLabel("取消安装任务响应"), res.status);
    },

    async listSlots(harness: string): Promise<SlotInfo[]> {
      // 后端 /api/v1/slots 强制要求 harness 查询参数（缺省返回校验错误）。
      const res = await request(`/api/v1/slots${buildQuery({ harness })}`);
      return parseArrayField(slotInfoSchema, res.body, "slots", apiLabel("槽位列表"), res.status);
    },

    async deleteSlot(
      harness: string,
      id: string,
      body: { readonly purge?: boolean },
    ): Promise<DeleteSlotResult> {
      const validated = validateRequest(deleteSlotBodySchema, body, apiLabel("删除槽位请求"));
      const res = await request(`/api/v1/slots/${seg(harness)}/${seg(id)}`, {
        method: "DELETE",
        body: validated,
      });
      if (!isRecord(res.body)) throw badResponseError(apiLabel("删除槽位响应"), apiLabel("响应顶层应为对象"), res.status);
      return {
        removed: res.body["removed"] === true,
        purged: res.body["purged"] === true,
      };
    },

    // ------------------------------ Harness ------------------------------
    async listHarnesses(): Promise<HarnessDescriptor[]> {
      const res = await request("/api/v1/harnesses");
      return parseArrayField(harnessDescriptorSchema, res.body, "harnesses", apiLabel("执行器列表"), res.status);
    },

    async harnessModels(id: string): Promise<HarnessModel[]> {
      const res = await request(`/api/v1/harnesses/${seg(id)}/models`);
      return parseArrayField(harnessModelSchema, res.body, "models", apiLabel("执行器模型列表"), res.status);
    },

    // ------------------------------ Profiles ------------------------------
    async listProfiles(params: ListProfilesParams = {}): Promise<CapabilityProfile[]> {
      const includeObserved = params.include_observed === false ? "0" : undefined;
      const query = buildQuery({ harness_id: params.harness_id, include_observed: includeObserved });
      const res = await request(`/api/v1/profiles${query}`);
      return parseArrayField(capabilityProfileSchema, res.body, "profiles", apiLabel("模型画像列表"), res.status);
    },

    async createProfile(body: CreateProfileBody): Promise<CapabilityProfile> {
      const validated = validateRequest(createProfileBodySchema, body, apiLabel("新建画像请求"));
      const res = await request("/api/v1/profiles", { method: "POST", body: validated });
      return parseField(capabilityProfileSchema, res.body, "profile", apiLabel("新建画像响应"), res.status);
    },

    async patchProfile(id: string, body: PatchProfileBody): Promise<CapabilityProfile> {
      const validated = validateRequest(patchProfileBodySchema, body, apiLabel("修改画像请求"));
      const res = await request(`/api/v1/profiles/${seg(id)}`, {
        method: "PATCH",
        body: validated,
      });
      return parseField(capabilityProfileSchema, res.body, "profile", apiLabel("修改画像响应"), res.status);
    },

    async resetProfile(id: string): Promise<CapabilityProfile> {
      const res = await request(`/api/v1/profiles/${seg(id)}/reset`, { method: "POST" });
      return parseField(capabilityProfileSchema, res.body, "profile", apiLabel("重置画像响应"), res.status);
    },

    // ------------------------------ Teams / Budget ------------------------------
    async listTeams(): Promise<Team[]> {
      const res = await request("/api/v1/teams");
      return parseArrayField(teamSchema, res.body, "teams", apiLabel("团队列表"), res.status);
    },

    async getTeamBudget(teamId: string): Promise<TeamBudgetStatus> {
      const res = await request(`/api/v1/teams/${seg(teamId)}/budget`);
      return parseField(teamBudgetStatusSchema, res.body, "budget", apiLabel("团队预算"), res.status);
    },

    async patchTeamBudget(teamId: string, body: PatchTeamBudgetBody): Promise<TeamBudgetStatus> {
      const validated = validateRequest(patchTeamBudgetBodySchema, body, apiLabel("团队预算修改请求"));
      const res = await request(`/api/v1/teams/${seg(teamId)}/budget`, {
        method: "PATCH",
        body: validated,
      });
      return parseField(teamBudgetStatusSchema, res.body, "budget", apiLabel("团队预算修改响应"), res.status);
    },

    async listReservations(
      teamId: string,
      params: ListReservationsParams = {},
    ): Promise<BudgetReservation[]> {
      const query = buildQuery({ status: params.status, limit: params.limit });
      const res = await request(`/api/v1/teams/${seg(teamId)}/budget/reservations${query}`);
      return parseArrayField(
        budgetReservationSchema,
        res.body,
        "reservations",
        apiLabel("预算预留记录"),
        res.status,
      );
    },

    async listMissions(): Promise<Mission[]> {
      const res = await request("/api/v1/missions");
      return parseArrayField(missionSchema, res.body, "missions", apiLabel("使命列表"), res.status);
    },

    async getMissionBudget(id: string): Promise<MissionBudgetView> {
      const res = await request(`/api/v1/missions/${seg(id)}/budget`);
      return parseWith(missionBudgetViewSchema, res.body, apiLabel("使命预算"), res.status);
    },

    async patchMissionBudget(id: string, body: PatchMissionBudgetBody): Promise<MissionBudgetView> {
      const validated = validateRequest(patchMissionBudgetBodySchema, body, apiLabel("使命预算修改请求"));
      const res = await request(`/api/v1/missions/${seg(id)}/budget`, {
        method: "PATCH",
        body: validated,
      });
      return parseWith(missionBudgetViewSchema, res.body, apiLabel("使命预算修改响应"), res.status);
    },

    // ------------------------------ Backup ------------------------------
    async listBackupPresets(): Promise<BackupPresetsView> {
      const res = await request("/api/v1/backup/presets");
      return parseBackupPresets(res.body, res.status);
    },

    async saveBackupPreset(body: SaveUserPresetBody): Promise<UserBackupPreset> {
      const validated = validateRequest(saveUserPresetBodySchema, body, apiLabel("保存我的预设请求"));
      const res = await request("/api/v1/backup/presets", { method: "POST", body: validated });
      return parseField(userBackupPresetSchema, res.body, "preset", apiLabel("保存我的预设响应"), res.status);
    },

    async deleteBackupPreset(id: string): Promise<{ readonly removed: boolean }> {
      const res = await request(`/api/v1/backup/presets/${seg(id)}`, { method: "DELETE" });
      return parseRemoved(res.body, apiLabel("删除我的预设响应"), res.status);
    },

    async listBackups(): Promise<BackupSummary[]> {
      const res = await request("/api/v1/backups");
      return parseArrayField(backupSummarySchema, res.body, "backups", apiLabel("备份列表"), res.status);
    },

    async createBackup(body: CreateBackupBody): Promise<BackupJob> {
      const validated = validateRequest(createBackupBodySchema, body, apiLabel("新建备份请求"));
      const res = await request("/api/v1/backups", { method: "POST", body: validated });
      return parseField(backupJobSchema, res.body, "job", apiLabel("新建备份响应"), res.status);
    },

    async getBackup(id: string): Promise<BackupSummary> {
      const res = await request(`/api/v1/backups/${seg(id)}`);
      return parseField(backupSummarySchema, res.body, "backup", apiLabel("备份详情"), res.status);
    },

    async deleteBackup(id: string): Promise<{ readonly removed: boolean }> {
      const res = await request(`/api/v1/backups/${seg(id)}`, { method: "DELETE" });
      return parseRemoved(res.body, apiLabel("删除备份响应"), res.status);
    },

    async importBackup(path: string): Promise<BackupSummary> {
      const body: ImportBackupBody = { path };
      const validated = validateRequest(importBackupBodySchema, body, apiLabel("导入备份请求"));
      const res = await request("/api/v1/backups/import", { method: "POST", body: validated });
      return parseField(backupSummarySchema, res.body, "backup", apiLabel("导入备份响应"), res.status);
    },

    backupExportUrl(id: string): string {
      return `/api/v1/backups/${seg(id)}/export`;
    },

    async previewRestore(id: string, body: RestorePreviewBody): Promise<RestorePreview> {
      const validated = validateRequest(restorePreviewBodySchema, body, apiLabel("恢复预览请求"));
      const res = await request(`/api/v1/backups/${seg(id)}/restore/preview`, {
        method: "POST",
        body: validated,
      });
      return parseWith(restorePreviewSchema, res.body, apiLabel("恢复预览"), res.status);
    },

    async createRestore(id: string, body: CreateRestoreBody): Promise<BackupJob> {
      const validated = validateRequest(createRestoreBodySchema, body, apiLabel("确认恢复请求"));
      const res = await request(`/api/v1/backups/${seg(id)}/restore`, {
        method: "POST",
        body: validated,
      });
      return parseField(backupJobSchema, res.body, "job", apiLabel("确认恢复响应"), res.status);
    },

    async listBackupJobs(): Promise<BackupJob[]> {
      const res = await request("/api/v1/backup/jobs");
      return parseArrayField(backupJobSchema, res.body, "jobs", apiLabel("备份任务列表"), res.status);
    },

    async getBackupJob(id: string): Promise<BackupJob> {
      const res = await request(`/api/v1/backup/jobs/${seg(id)}`);
      return parseField(backupJobSchema, res.body, "job", apiLabel("备份任务详情"), res.status);
    },
  };
}

/** 浏览器默认使用的 M5 API 单例。 */
export const m5Api: M5Api = createM5Api();
