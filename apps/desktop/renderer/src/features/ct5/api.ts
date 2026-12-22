/**
 * CT5 前端 REST 客户端（使命工作空间 / 统一记忆管理 / 通知中心 / 会话记忆设置）。
 *
 * - 只访问同源 `/api/v1/...`（开发期 Vite 代理注入 token；生产同源代理），不携带 Authorization 头；
 * - 底层 `ct5Request` 返回 `{ status, body }`，非 2xx 解析错误信封 `{ error: { code, message, hint } }` 并抛 `ApiError`；
 * - 上层方法用 `@nexuscore/contracts` 的 schema 做 safeParse 校验，响应不合契约时给出可读错误；
 * - 失败统一可用 `ct5ErrorMessage(error)` 显示为 `code: message`。
 */
import { apiErrors, apiLabel } from "../../i18n/apiLabels.js";
import {
  createDreamBodySchema,
  createMemoryScopeBodySchema,
  createMissionBodySchema,
  decisionRespondBodySchema,
  decisionRespondResponseSchema,
  decisionSchema,
  disposeReviewFindingBodySchema,
  disposeReviewFindingResponseSchema,
  forgetEntryBodySchema,
  grantMemoryScopeBodySchema,
  legacyImportBodySchema,
  legacyImportResultSchema,
  legacyScanBodySchema,
  legacyScanResultSchema,
  memoryAutomationSettingsPatchSchema,
  memoryDreamRunResponseSchema,
  memoryDreamRunSchema,
  memoryExportSchema,
  memoryForgetResultSchema,
  memoryImportBodySchema,
  memoryImportResponseSchema,
  memoryIndexSchema,
  memoryJobSchema,
  memoryReadResultSchema,
  memoryRuleProposalResponseSchema,
  memoryRuleProposalSchema,
  memoryScopeGrantSchema,
  memoryScopeSchema,
  memorySearchResultSchema,
  memorySettingsResponseSchema,
  memoryToolSearchInputSchema,
  missionActionBodySchema,
  missionBudgetViewSchema,
  missionDetailSchema,
  missionEventsPageSchema,
  missionInsightsResponseSchema,
  missionSchema,
  notificationListResponseSchema,
  notificationReadAllResponseSchema,
  notificationReadResponseSchema,
  nxmCreateMemoryEntryBodySchema,
  patchSessionMemorySettingsBodySchema,
  respondMemoryRuleProposalBodySchema,
  reviewFindingSchema,
  reviewRunSchema,
  sessionMemorySettingsResponseSchema,
  deleteSessionBodySchema,
  sessionDeletionPreviewSchema,
  sessionDeletionResultSchema,
  sessionForgetBodySchema,
  sessionRememberBodySchema,
  updateMemoryEntryBodySchema,
  upsertEntryResultSchema,
  wakeMissionBodySchema,
  wakeMissionResponseSchema,
  archiveMemoryEntriesResultSchema,
  memoryEconomySchema,
  memoryViewEditsResponseSchema,
} from "@nexuscore/contracts";
import type {
  CreateMemoryScopeBody,
  CreateMissionBody,
  Decision,
  DecisionRespondBody,
  DecisionStatus,
  DisposeReviewFindingBody,
  DisposeReviewFindingResponse,
  ForgetEntryBody,
  GrantMemoryScopeBody,
  LegacyImportItem,
  LegacyImportResult,
  LegacyScanResult,
  MemoryAutomationSettings,
  MemoryAutomationSettingsPatch,
  MemoryDreamRun,
  MemoryExport,
  MemoryForgetResult,
  MemoryImportBody,
  MemoryImportResponse,
  MemoryIndex,
  MemoryJob,
  MemoryJobKind,
  MemoryJobStatus,
  MemoryReadResult,
  MemoryRuleProposal,
  MemoryScope,
  MemoryScopeGrant,
  MemorySearchResult,
  Mission,
  MissionActionBody,
  MissionBudgetView,
  MissionDetail,
  MissionEventsPage,
  MissionInsights,
  MissionStatus,
  NotificationListResponse,
  NotificationView,
  NxmCreateMemoryEntryBody,
  PatchSessionMemorySettingsBody,
  ReviewFinding,
  ReviewRun,
  SessionMemorySettings,
  SessionDeletionPreview,
  SessionDeletionResult,
  SessionForgetBody,
  SessionRememberBody,
  UpdateMemoryEntryBody,
  UpsertEntryResult,
  WakeMissionBody,
  WakeMissionResponse,
  ArchiveMemoryEntriesResult,
  MemoryEconomy,
  MemoryViewEdit,
} from "@nexuscore/contracts";
import { commonText } from "../../i18n/common.js";
import { ApiError, parseErrorEnvelope, toApiError } from "../../lib/api.js";
import { fetchWithLocale } from "../../i18n/locale.js";

// ---------------------------------------------------------------------------
// 底层请求
// ---------------------------------------------------------------------------

/** 同源 fetch 类型（便于测试注入）。 */
export type Ct5Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const defaultFetch: Ct5Fetch = (input, init) => fetchWithLocale(input, init);

/** 底层封装返回值。 */
export interface Ct5Response<T = unknown> {
  readonly status: number;
  readonly body: T;
}

export interface Ct5RequestOptions {
  readonly method?: "GET" | "POST" | "PATCH" | "DELETE";
  readonly body?: unknown;
  readonly timeoutMs?: number;
}

/** 默认请求超时（毫秒）。 */
export const CT5_REQUEST_TIMEOUT_MS = 20_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ZodIssueLike {
  readonly path: ReadonlyArray<string | number>;
  readonly message: string;
}

/** 只依赖 safeParse 的结构化 schema 接口（避免在 renderer 直接依赖 zod 包）。 */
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

function timeoutError(): ApiError {
  return new ApiError({
    code: "NXC-CLIENT-TIMEOUT",
    message: apiLabel("请求超时"),
    hint: apiLabel("本地服务长时间没有响应，请稍后重试"),
    status: 0,
  });
}

/**
 * 同源 JSON 请求：
 * - 返回 `{ status, body }`（body 为 JSON.parse 后的原始响应）；
 * - 非 2xx 抛 ApiError（解析错误信封，502/504 映射为未连接到本地服务）；
 * - 网络错误 / 超时同样抛 ApiError，调用方不会遇到未捕获的裸异常。
 */
export async function ct5Request(
  fetchImpl: Ct5Fetch,
  path: string,
  options: Ct5RequestOptions = {},
  defaultTimeoutMs: number = CT5_REQUEST_TIMEOUT_MS,
): Promise<Ct5Response> {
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
export function ct5ErrorMessage(error: unknown): string {
  const apiError = toApiError(error);
  const hint = apiError.hint !== null && apiError.hint.length > 0 ? `${commonText.openParen}${apiError.hint}${commonText.closeParen}` : "";
  return `${apiError.code}: ${apiError.message}${hint}`;
}

/** 使命动作。 */
export type MissionAction = "start" | "pause" | "resume" | "wake" | "stop";

/** 通知列表查询参数。 */
export interface NotificationListParams {
  readonly unread?: "1" | "0" | "true" | "false";
  readonly mission_id?: string;
  readonly limit?: number;
}

/** 自动化任务列表查询参数。 */
export interface AutomationJobsParams {
  readonly kind?: MemoryJobKind;
  readonly status?: MemoryJobStatus;
  readonly scope_id?: string;
  readonly limit?: number;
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
// API 接口
// ---------------------------------------------------------------------------

export interface AutomationModelStatus {
  readonly configured: boolean;
  readonly harness: string | null;
  readonly model: string | null;
  readonly source: string;
}
export interface AutomationModels {
  readonly extract: AutomationModelStatus;
  readonly dream: AutomationModelStatus;
}

export interface Ct5Api {
  // 使命
  listMissions(params?: { readonly status?: MissionStatus; readonly limit?: number }): Promise<Mission[]>;
  createMission(body: CreateMissionBody): Promise<MissionDetail>;
  getMission(id: string): Promise<MissionDetail>;
  missionEvents(id: string, afterSeq?: number, limit?: number): Promise<MissionEventsPage>;
  missionBudget(id: string): Promise<MissionBudgetView>;
  listDecisions(id: string, status?: DecisionStatus): Promise<Decision[]>;
  respondDecision(id: string, decisionId: string, body: DecisionRespondBody): Promise<Decision>;
  missionAction(
    id: string,
    action: MissionAction,
    body?: MissionActionBody | WakeMissionBody,
  ): Promise<MissionDetail | WakeMissionResponse>;
  missionFreshEyes(id: string): Promise<ReviewRun[]>;
  reviewFindings(id: string, runId: string): Promise<ReviewFinding[]>;
  disposeFinding(
    id: string,
    runId: string,
    findingId: string,
    body: DisposeReviewFindingBody,
  ): Promise<DisposeReviewFindingResponse>;
  missionInsights(id: string): Promise<MissionInsights>;

  // 统一记忆
  listScopes(): Promise<MemoryScope[]>;
  createScope(body: CreateMemoryScopeBody): Promise<MemoryScope>;
  scopeIndex(scopeId: string, maxTokens?: number): Promise<MemoryIndex>;
  searchEntries(scopeId: string, query: string, limit?: number): Promise<MemorySearchResult>;
  getEntry(scopeId: string, entryId: string): Promise<MemoryReadResult>;
  createEntry(scopeId: string, body: NxmCreateMemoryEntryBody): Promise<UpsertEntryResult>;
  patchEntry(scopeId: string, entryId: string, body: UpdateMemoryEntryBody): Promise<UpsertEntryResult>;
  forgetEntry(scopeId: string, entryId: string, body: ForgetEntryBody): Promise<MemoryForgetResult>;
  exportScope(scopeId: string): Promise<MemoryExport>;
  importEntries(body: MemoryImportBody): Promise<MemoryImportResponse>;
  listRuleProposals(scopeId: string): Promise<MemoryRuleProposal[]>;
  respondRuleProposal(id: string, decision: "approve" | "reject"): Promise<MemoryRuleProposal>;
  listGrants(scopeId: string): Promise<MemoryScopeGrant[]>;
  grantScope(scopeId: string, body: GrantMemoryScopeBody): Promise<MemoryScopeGrant>;
  getAutomationSettings(): Promise<MemoryAutomationSettings>;
  patchAutomationSettings(patch: MemoryAutomationSettingsPatch): Promise<MemoryAutomationSettings>;
  getAutomationModels(): Promise<AutomationModels | null>;
  rollbackEntry(scopeId: string, entryId: string, revision: number, expectedRevision: number): Promise<UpsertEntryResult>;
  listViewEdits(scopeId: string): Promise<MemoryViewEdit[]>;
  resolveViewEdit(scopeId: string, entryId: string, action: "import" | "discard", expectedRevision?: number): Promise<void>;
  memoryEconomy(scopeId?: string): Promise<MemoryEconomy>;
  archiveEntries(scopeId: string, entryIds: string[]): Promise<ArchiveMemoryEntriesResult>;
  listAutomationJobs(params?: AutomationJobsParams): Promise<MemoryJob[]>;
  listDreams(scopeId: string, limit?: number): Promise<MemoryDreamRun[]>;
  requestDream(scopeId: string, reason?: string): Promise<MemoryDreamRun>;
  cancelDream(id: string): Promise<MemoryDreamRun>;
  rollbackDream(id: string): Promise<MemoryDreamRun>;
  scanLegacy(paths: string[]): Promise<LegacyScanResult>;
  importLegacy(scopeId: string, items: LegacyImportItem[]): Promise<LegacyImportResult>;

  // 通知中心
  listNotifications(params?: NotificationListParams): Promise<NotificationListResponse>;
  markNotificationRead(id: string): Promise<NotificationView>;
  markAllNotificationsRead(): Promise<{ readonly updated: number }>;

  // 会话记忆设置
  getSessionMemorySettings(sessionId: string): Promise<SessionMemorySettings>;
  patchSessionMemorySettings(
    sessionId: string,
    patch: PatchSessionMemorySettingsBody,
  ): Promise<SessionMemorySettings>;
  // C9 会话隐私：记住/忘记、删除预览与执行
  rememberInSession(sessionId: string, body: SessionRememberBody): Promise<UpsertEntryResult>;
  forgetInSession(sessionId: string, body: SessionForgetBody): Promise<MemoryForgetResult>;
  sessionDeletionPreview(sessionId: string): Promise<SessionDeletionPreview>;
  deleteSession(sessionId: string, deleteDerivedMemories: boolean): Promise<SessionDeletionResult>;
}

export interface CreateCt5ApiOptions {
  readonly timeoutMs?: number;
}

/** 创建 CT5 API 实例（默认使用全局 fetch 访问同源 /api/v1）。 */
export function createCt5Api(
  fetchImpl: Ct5Fetch = defaultFetch,
  options: CreateCt5ApiOptions = {},
): Ct5Api {
  const request = (path: string, requestOptions: Ct5RequestOptions = {}): Promise<Ct5Response> => {
    const merged: Ct5RequestOptions =
      options.timeoutMs !== undefined && requestOptions.timeoutMs === undefined
        ? { ...requestOptions, timeoutMs: options.timeoutMs }
        : requestOptions;
    return ct5Request(fetchImpl, path, merged);
  };

  const getArrayField = async <T>(
    path: string,
    schema: SchemaLike<T>,
    field: string,
    label: string,
  ): Promise<T[]> => {
    const res = await request(path);
    return parseArrayField(schema, res.body, field, label, res.status);
  };

  return {
    // ------------------------------ 使命 ------------------------------
    async listMissions(params = {}): Promise<Mission[]> {
      const query = buildQuery({ status: params.status, limit: params.limit });
      return getArrayField(`/api/v1/missions${query}`, missionSchema, "missions", apiLabel("使命列表"));
    },

    async createMission(body: CreateMissionBody): Promise<MissionDetail> {
      const validated = validateRequest(createMissionBodySchema, body, apiLabel("创建使命请求"));
      const res = await request("/api/v1/missions", { method: "POST", body: validated });
      return parseWith(missionDetailSchema, res.body, apiLabel("创建使命响应"), res.status);
    },

    async getMission(id: string): Promise<MissionDetail> {
      const res = await request(`/api/v1/missions/${seg(id)}`);
      return parseWith(missionDetailSchema, res.body, apiLabel("使命详情"), res.status);
    },

    async missionEvents(id: string, afterSeq = 0, limit = 200): Promise<MissionEventsPage> {
      const query = buildQuery({ after_seq: afterSeq, limit });
      const res = await request(`/api/v1/missions/${seg(id)}/events${query}`);
      return parseWith(missionEventsPageSchema, res.body, apiLabel("使命事件"), res.status);
    },

    async missionBudget(id: string): Promise<MissionBudgetView> {
      const res = await request(`/api/v1/missions/${seg(id)}/budget`);
      return parseWith(missionBudgetViewSchema, res.body, apiLabel("使命预算"), res.status);
    },

    async listDecisions(id: string, status?: DecisionStatus): Promise<Decision[]> {
      const query = buildQuery({ status });
      return getArrayField(
        `/api/v1/missions/${seg(id)}/decisions${query}`,
        decisionSchema,
        "decisions",
        apiLabel("决策列表"),
      );
    },

    async respondDecision(
      id: string,
      decisionId: string,
      body: DecisionRespondBody,
    ): Promise<Decision> {
      const validated = validateRequest(decisionRespondBodySchema, body, apiLabel("决策回复请求"));
      const res = await request(
        `/api/v1/missions/${seg(id)}/decisions/${seg(decisionId)}/respond`,
        { method: "POST", body: validated },
      );
      const parsed = parseWith(decisionRespondResponseSchema, res.body, apiLabel("决策回复响应"), res.status);
      return parsed.decision;
    },

    async missionAction(
      id: string,
      action: MissionAction,
      body?: MissionActionBody | WakeMissionBody,
    ): Promise<MissionDetail | WakeMissionResponse> {
      const base = `/api/v1/missions/${seg(id)}/${action}`;
      if (action === "wake") {
        const validated = validateRequest(wakeMissionBodySchema, body ?? {}, apiLabel("唤醒使命请求"));
        const res = await request(base, { method: "POST", body: validated });
        return parseWith(wakeMissionResponseSchema, res.body, apiLabel("唤醒使命响应"), res.status);
      }
      if (action !== "start" && action !== "pause" && action !== "resume" && action !== "stop") {
        throw clientValidationError(apiLabel("使命动作"), apiErrors.unknownAction(String(action)));
      }
      const validated = validateRequest(missionActionBodySchema, body ?? {}, apiLabel("使命动作请求"));
      const res = await request(base, { method: "POST", body: validated });
      return parseWith(missionDetailSchema, res.body, apiLabel("使命动作响应"), res.status);
    },

    async missionFreshEyes(id: string): Promise<ReviewRun[]> {
      return getArrayField(
        `/api/v1/missions/${seg(id)}/fresh-eyes`,
        reviewRunSchema,
        "review_runs",
        apiLabel("独立审查列表"),
      );
    },

    async reviewFindings(id: string, runId: string): Promise<ReviewFinding[]> {
      return getArrayField(
        `/api/v1/missions/${seg(id)}/fresh-eyes/${seg(runId)}/findings`,
        reviewFindingSchema,
        "findings",
        apiLabel("审查发现列表"),
      );
    },

    async disposeFinding(
      id: string,
      runId: string,
      findingId: string,
      body: DisposeReviewFindingBody,
    ): Promise<DisposeReviewFindingResponse> {
      const validated = validateRequest(disposeReviewFindingBodySchema, body, apiLabel("审查发现处置请求"));
      const res = await request(
        `/api/v1/missions/${seg(id)}/fresh-eyes/${seg(runId)}/findings/${seg(findingId)}/disposition`,
        { method: "POST", body: validated },
      );
      return parseWith(disposeReviewFindingResponseSchema, res.body, apiLabel("审查发现处置响应"), res.status);
    },

    async missionInsights(id: string): Promise<MissionInsights> {
      const res = await request(`/api/v1/missions/${seg(id)}/insights`);
      const parsed = parseWith(missionInsightsResponseSchema, res.body, apiLabel("使命洞察"), res.status);
      return parsed.insights;
    },

    // ------------------------------ 统一记忆 ------------------------------
    async listScopes(): Promise<MemoryScope[]> {
      return getArrayField("/api/v1/memory/scopes", memoryScopeSchema, "scopes", apiLabel("作用域列表"));
    },

    async createScope(body: CreateMemoryScopeBody): Promise<MemoryScope> {
      const validated = validateRequest(createMemoryScopeBodySchema, body, apiLabel("创建作用域请求"));
      const res = await request("/api/v1/memory/scopes", { method: "POST", body: validated });
      return parseField(memoryScopeSchema, res.body, "scope", apiLabel("创建作用域响应"), res.status);
    },

    async scopeIndex(scopeId: string, maxTokens?: number): Promise<MemoryIndex> {
      const query = buildQuery({ max_tokens: maxTokens });
      const res = await request(`/api/v1/memory/scopes/${seg(scopeId)}/index${query}`);
      return parseWith(memoryIndexSchema, res.body, apiLabel("作用域索引"), res.status);
    },

    async searchEntries(scopeId: string, query: string, limit = 10): Promise<MemorySearchResult> {
      const validated = validateRequest(
        memoryToolSearchInputSchema,
        { scope_id: scopeId, query, limit },
        apiLabel("记忆搜索请求"),
      );
      const body = {
        scope_id: validated.scope_id,
        query: validated.query,
        limit: validated.limit,
      };
      const res = await request("/api/v1/memory/tools/nexus_memory.search", {
        method: "POST",
        body,
      });
      return parseWith(memorySearchResultSchema, res.body, apiLabel("记忆搜索响应"), res.status);
    },

    async getEntry(scopeId: string, entryId: string): Promise<MemoryReadResult> {
      const res = await request(
        `/api/v1/memory/scopes/${seg(scopeId)}/entries/${seg(entryId)}`,
      );
      return parseWith(memoryReadResultSchema, res.body, apiLabel("记忆条目详情"), res.status);
    },

    async createEntry(scopeId: string, body: NxmCreateMemoryEntryBody): Promise<UpsertEntryResult> {
      const validated = validateRequest(nxmCreateMemoryEntryBodySchema, body, apiLabel("新建条目请求"));
      if (validated.scope_id !== scopeId) {
        throw clientValidationError(apiLabel("新建条目请求"), apiLabel("scope_id 必须与路径作用域一致"));
      }
      const res = await request(`/api/v1/memory/scopes/${seg(scopeId)}/entries`, {
        method: "POST",
        body: validated,
      });
      return parseWith(upsertEntryResultSchema, res.body, apiLabel("新建条目响应"), res.status);
    },

    async patchEntry(
      scopeId: string,
      entryId: string,
      body: UpdateMemoryEntryBody,
    ): Promise<UpsertEntryResult> {
      const validated = validateRequest(updateMemoryEntryBodySchema, body, apiLabel("更新条目请求"));
      const res = await request(
        `/api/v1/memory/scopes/${seg(scopeId)}/entries/${seg(entryId)}`,
        { method: "PATCH", body: validated },
      );
      return parseWith(upsertEntryResultSchema, res.body, apiLabel("更新条目响应"), res.status);
    },

    async forgetEntry(
      scopeId: string,
      entryId: string,
      body: ForgetEntryBody,
    ): Promise<MemoryForgetResult> {
      const validated = validateRequest(forgetEntryBodySchema, body, apiLabel("遗忘条目请求"));
      const res = await request(
        `/api/v1/memory/scopes/${seg(scopeId)}/entries/${seg(entryId)}/forget`,
        { method: "POST", body: validated },
      );
      return parseWith(memoryForgetResultSchema, res.body, apiLabel("遗忘条目响应"), res.status);
    },

    async exportScope(scopeId: string): Promise<MemoryExport> {
      const res = await request(`/api/v1/memory/scopes/${seg(scopeId)}/export`);
      return parseWith(memoryExportSchema, res.body, apiLabel("记忆导出包"), res.status);
    },

    async importEntries(body: MemoryImportBody): Promise<MemoryImportResponse> {
      const validated = validateRequest(memoryImportBodySchema, body, apiLabel("记忆导入请求"));
      const res = await request("/api/v1/memory/import", { method: "POST", body: validated });
      return parseWith(memoryImportResponseSchema, res.body, apiLabel("记忆导入响应"), res.status);
    },

    async listRuleProposals(scopeId: string): Promise<MemoryRuleProposal[]> {
      return getArrayField(
        `/api/v1/memory/scopes/${seg(scopeId)}/rule-proposals`,
        memoryRuleProposalSchema,
        "proposals",
        apiLabel("规则提案列表"),
      );
    },

    async respondRuleProposal(id: string, decision: "approve" | "reject"): Promise<MemoryRuleProposal> {
      const validated = validateRequest(
        respondMemoryRuleProposalBodySchema,
        { decision },
        apiLabel("规则提案处置请求"),
      );
      const res = await request(`/api/v1/memory/rule-proposals/${seg(id)}/respond`, {
        method: "POST",
        body: validated,
      });
      const parsed = parseWith(memoryRuleProposalResponseSchema, res.body, apiLabel("规则提案处置响应"), res.status);
      return parsed.proposal;
    },

    async listGrants(scopeId: string): Promise<MemoryScopeGrant[]> {
      return getArrayField(
        `/api/v1/memory/scopes/${seg(scopeId)}/grants`,
        memoryScopeGrantSchema,
        "grants",
        apiLabel("授权列表"),
      );
    },

    async grantScope(scopeId: string, body: GrantMemoryScopeBody): Promise<MemoryScopeGrant> {
      const validated = validateRequest(grantMemoryScopeBodySchema, body, apiLabel("作用域授权请求"));
      const res = await request(`/api/v1/memory/scopes/${seg(scopeId)}/grants`, {
        method: "POST",
        body: validated,
      });
      return parseField(memoryScopeGrantSchema, res.body, "grant", apiLabel("作用域授权响应"), res.status);
    },

    async getAutomationSettings(): Promise<MemoryAutomationSettings> {
      const res = await request("/api/v1/memory/automation/settings");
      const parsed = parseWith(memorySettingsResponseSchema, res.body, apiLabel("记忆自动化设置"), res.status);
      return parsed.settings;
    },

    async patchAutomationSettings(
      patch: MemoryAutomationSettingsPatch,
    ): Promise<MemoryAutomationSettings> {
      const validated = validateRequest(
        memoryAutomationSettingsPatchSchema,
        patch,
        apiLabel("记忆自动化设置补丁"),
      );
      const res = await request("/api/v1/memory/automation/settings", {
        method: "PATCH",
        body: validated,
      });
      const parsed = parseWith(memorySettingsResponseSchema, res.body, apiLabel("记忆自动化设置"), res.status);
      return parsed.settings;
    },

    async getAutomationModels(): Promise<AutomationModels | null> {
      const res = await request("/api/v1/memory/automation/settings");
      const parsed = parseWith(memorySettingsResponseSchema, res.body, apiLabel("记忆自动化设置"), res.status);
      return (parsed as { models?: AutomationModels }).models ?? null;
    },

    async rollbackEntry(scopeId, entryId, revision, expectedRevision): Promise<UpsertEntryResult> {
      const res = await request(`/api/v1/memory/scopes/${seg(scopeId)}/entries/${seg(entryId)}/rollback`, {
        method: "POST", body: { revision, expected_revision: expectedRevision },
      });
      return parseWith(upsertEntryResultSchema, res.body, apiLabel("回滚条目"), res.status);
    },

    async listViewEdits(scopeId): Promise<MemoryViewEdit[]> {
      const res = await request(`/api/v1/memory/scopes/${seg(scopeId)}/view-edits`);
      return parseWith(memoryViewEditsResponseSchema, res.body, apiLabel("视图手改"), res.status).edits;
    },

    async resolveViewEdit(scopeId, entryId, action, expectedRevision): Promise<void> {
      await request(`/api/v1/memory/scopes/${seg(scopeId)}/view-edits/${seg(entryId)}/resolve`, {
        method: "POST",
        body: { action, ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}) },
      });
    },

    async memoryEconomy(scopeId): Promise<MemoryEconomy> {
      const query = buildQuery({ scope_id: scopeId });
      const res = await request(`/api/v1/memory/economy${query}`);
      return parseWith(memoryEconomySchema, res.body, apiLabel("记忆经济账"), res.status);
    },

    async archiveEntries(scopeId, entryIds): Promise<ArchiveMemoryEntriesResult> {
      const res = await request("/api/v1/memory/entries/archive", {
        method: "POST", body: { scope_id: scopeId, entry_ids: entryIds },
      });
      return parseWith(archiveMemoryEntriesResultSchema, res.body, apiLabel("批量归档"), res.status);
    },

    async listAutomationJobs(params: AutomationJobsParams = {}): Promise<MemoryJob[]> {
      const query = buildQuery({
        kind: params.kind,
        status: params.status,
        scope_id: params.scope_id,
        limit: params.limit,
      });
      return getArrayField(
        `/api/v1/memory/automation/jobs${query}`,
        memoryJobSchema,
        "jobs",
        apiLabel("记忆后台任务列表"),
      );
    },

    async listDreams(scopeId: string, limit?: number): Promise<MemoryDreamRun[]> {
      const query = buildQuery({ limit });
      return getArrayField(
        `/api/v1/memory/scopes/${seg(scopeId)}/dreams${query}`,
        memoryDreamRunSchema,
        "dream_runs",
        apiLabel("AutoDream 运行列表"),
      );
    },

    async requestDream(scopeId: string, reason?: string): Promise<MemoryDreamRun> {
      const raw = reason !== undefined && reason.trim().length > 0 ? { reason: reason.trim() } : {};
      const validated = validateRequest(createDreamBodySchema, raw, apiLabel("手跑整理请求"));
      const res = await request(`/api/v1/memory/scopes/${seg(scopeId)}/dreams`, {
        method: "POST",
        body: validated,
      });
      const parsed = parseWith(memoryDreamRunResponseSchema, res.body, apiLabel("手跑整理响应"), res.status);
      return parsed.dream_run;
    },

    async cancelDream(id: string): Promise<MemoryDreamRun> {
      const res = await request(`/api/v1/memory/dreams/${seg(id)}/cancel`, { method: "POST" });
      const parsed = parseWith(memoryDreamRunResponseSchema, res.body, apiLabel("取消整理响应"), res.status);
      return parsed.dream_run;
    },

    async rollbackDream(id: string): Promise<MemoryDreamRun> {
      const res = await request(`/api/v1/memory/dreams/${seg(id)}/rollback`, { method: "POST" });
      const parsed = parseWith(memoryDreamRunResponseSchema, res.body, apiLabel("回滚整理响应"), res.status);
      return parsed.dream_run;
    },

    async scanLegacy(paths: string[]): Promise<LegacyScanResult> {
      const validated = validateRequest(legacyScanBodySchema, { paths }, apiLabel("旧记忆扫描请求"));
      const res = await request("/api/v1/memory/legacy/scan", { method: "POST", body: validated });
      return parseWith(legacyScanResultSchema, res.body, apiLabel("旧记忆扫描结果"), res.status);
    },

    async importLegacy(scopeId: string, items: LegacyImportItem[]): Promise<LegacyImportResult> {
      const validated = validateRequest(
        legacyImportBodySchema,
        { scope_id: scopeId, items },
        apiLabel("旧记忆导入请求"),
      );
      const res = await request("/api/v1/memory/legacy/import", {
        method: "POST",
        body: validated,
      });
      return parseWith(legacyImportResultSchema, res.body, apiLabel("旧记忆导入结果"), res.status);
    },

    // ------------------------------ 通知中心 ------------------------------
    async listNotifications(params: NotificationListParams = {}): Promise<NotificationListResponse> {
      const query = buildQuery({
        unread: params.unread,
        mission_id: params.mission_id,
        limit: params.limit,
      });
      const res = await request(`/api/v1/notifications${query}`);
      return parseWith(notificationListResponseSchema, res.body, apiLabel("通知列表"), res.status);
    },

    async markNotificationRead(id: string): Promise<NotificationView> {
      const res = await request(`/api/v1/notifications/${seg(id)}/read`, { method: "POST" });
      const parsed = parseWith(notificationReadResponseSchema, res.body, apiLabel("标记通知已读"), res.status);
      return parsed.notification;
    },

    async markAllNotificationsRead(): Promise<{ readonly updated: number }> {
      const res = await request("/api/v1/notifications/read-all", { method: "POST" });
      const parsed = parseWith(notificationReadAllResponseSchema, res.body, apiLabel("全部通知已读"), res.status);
      return { updated: parsed.updated };
    },

    // ------------------------------ 会话记忆设置 ------------------------------
    async getSessionMemorySettings(sessionId: string): Promise<SessionMemorySettings> {
      const res = await request(`/api/v1/sessions/${seg(sessionId)}/memory-settings`);
      const parsed = parseWith(sessionMemorySettingsResponseSchema, res.body, apiLabel("会话记忆设置"), res.status);
      return parsed.settings;
    },

    async patchSessionMemorySettings(
      sessionId: string,
      patch: PatchSessionMemorySettingsBody,
    ): Promise<SessionMemorySettings> {
      const validated = validateRequest(
        patchSessionMemorySettingsBodySchema,
        patch,
        apiLabel("会话记忆设置补丁"),
      );
      const res = await request(`/api/v1/sessions/${seg(sessionId)}/memory-settings`, {
        method: "PATCH",
        body: validated,
      });
      const parsed = parseWith(sessionMemorySettingsResponseSchema, res.body, apiLabel("会话记忆设置"), res.status);
      return parsed.settings;
    },

    async rememberInSession(sessionId: string, body: SessionRememberBody): Promise<UpsertEntryResult> {
      const res = await request(`/api/v1/sessions/${seg(sessionId)}/memory/remember`, {
        method: "POST",
        body: validateRequest(sessionRememberBodySchema, body, apiLabel("会话内记住")),
      });
      return parseWith(upsertEntryResultSchema, res.body, apiLabel("会话内记住"), res.status);
    },

    async forgetInSession(sessionId: string, body: SessionForgetBody): Promise<MemoryForgetResult> {
      const res = await request(`/api/v1/sessions/${seg(sessionId)}/memory/forget`, {
        method: "POST",
        body: validateRequest(sessionForgetBodySchema, body, apiLabel("会话内忘记")),
      });
      return parseWith(memoryForgetResultSchema, res.body, apiLabel("会话内忘记"), res.status);
    },

    async sessionDeletionPreview(sessionId: string): Promise<SessionDeletionPreview> {
      const res = await request(`/api/v1/sessions/${seg(sessionId)}/deletion-preview`);
      return parseWith(sessionDeletionPreviewSchema, res.body, apiLabel("删除会话预览"), res.status);
    },

    async deleteSession(sessionId: string, deleteDerivedMemories: boolean): Promise<SessionDeletionResult> {
      const res = await request(`/api/v1/sessions/${seg(sessionId)}`, {
        method: "DELETE",
        body: validateRequest(
          deleteSessionBodySchema,
          { delete_derived_memories: deleteDerivedMemories },
          apiLabel("删除会话"),
        ),
      });
      return parseWith(sessionDeletionResultSchema, res.body, apiLabel("删除会话"), res.status);
    },
  };
}

/** 浏览器默认使用的 CT5 API 单例。 */
export const ct5Api: Ct5Api = createCt5Api();
