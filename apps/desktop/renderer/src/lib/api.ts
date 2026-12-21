import { inline } from "../i18n/inline.js";
import type {
  ApprovalDecideBody,
  ApprovalItem,
  AddTeamMemberBody,
  BudgetReservation,
  BudgetReservationStatus,
  CapabilityProfile,
  CreateProfileBody,
  CreateSessionBody,
  CreateTeamBody,
  CreateTeamTaskBody,
  DispatchDecision,
  DispatchRecommendBody,
  EventsPage,
  HarnessDescriptor,
  NexusEvent,
  PatchProfileBody,
  PatchSessionBody,
  PatchTeamBudgetBody,
  PatchTeamMemberBody,
  PatchTeamPolicyBody,
  PatchTeamTaskBody,
  PatchTeamBody,
  AdjudicateTeamTaskBody,
  CompleteTeamBody,
  ReassignTeamTaskBody,
  SendTeamMessageBody,
  SessionView,
  TaskIsolation,
  Team,
  TeamAttempt,
  TeamBudgetStatus,
  TeamDelivery,
  TeamDeliveryStatus,
  TeamEvent,
  TeamMember,
  TeamMessage,
  TeamPolicy,
  TeamTask,
} from "@nexuscore/contracts";
import { fmt, copy } from "../i18n/index.js";
import { fetchWithLocale } from "../i18n/locale.js";

/**
 * REST 客户端：只访问同源 `/api/v1/...`（开发期由 Vite 代理注入 token）。
 * 所有非 2xx 响应解析为错误信封 → ApiError { code, message, hint, status }；
 * 网络错误 / 代理 502 / 504 给出中文可读提示。
 */

export interface ApiErrorInit {
  readonly code: string;
  readonly message: string;
  readonly hint: string | null;
  readonly status: number;
  readonly details?: Record<string, unknown>;
}

export class ApiError extends Error {
  readonly code: string;
  readonly hint: string | null;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(init: ApiErrorInit) {
    super(init.message);
    this.name = "ApiError";
    this.code = init.code;
    this.hint = init.hint;
    this.status = init.status;
    this.details = init.details ?? {};
  }

  /** 是否属于「连不上本地服务」（网络错误或代理返回的 502/504）。 */
  get isConnectivityError(): boolean {
    return this.status === 0 || this.status === 502 || this.status === 504;
  }
}

export interface ApiErrorShape {
  readonly code: string;
  readonly message: string;
  readonly hint: string | null;
  readonly status: number;
  readonly details?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 把响应体 + HTTP 状态解析成错误形状：
 *  - 合法错误信封 `{ error: { code, message, hint, details } }` 原样取出；
 *  - 502 / 504 且无信封（如代理在后端未启动时的响应）→ 未连接到本地服务；
 *  - 其它 → 通用 HTTP 错误。
 */
export function parseErrorEnvelope(body: unknown, status: number): ApiErrorShape {
  if (isRecord(body) && isRecord(body["error"])) {
    const error = body["error"];
    const rawCode = error["code"];
    const rawMessage = error["message"];
    const rawHint = error["hint"];
    const rawDetails = error["details"];
    const code = typeof rawCode === "string" && rawCode.length > 0 ? rawCode : "NXC-UNKNOWN";
    const message =
      typeof rawMessage === "string" && rawMessage.length > 0
        ? rawMessage
        : fmt(copy.errors.httpGeneric, { status });
    const hint = typeof rawHint === "string" && rawHint.length > 0 ? rawHint : null;
    if (isRecord(rawDetails)) {
      return { code, message, hint, status, details: rawDetails };
    }
    return { code, message, hint, status };
  }

  if (status === 502 || status === 504) {
    return {
      code: "NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE",
      message: copy.errors.unavailable,
      hint: copy.errors.unavailableHint,
      status,
    };
  }

  if (status === 0) {
    return {
      code: "NXC-CLIENT-NETWORK",
      message: copy.errors.network,
      hint: copy.errors.networkHint,
      status: 0,
    };
  }

  return {
    code: `NXC-CLIENT-HTTP_${status}`,
    message: fmt(copy.errors.httpGeneric, { status }),
    hint: null,
    status,
  };
}

function badResponseError(): ApiError {
  return new ApiError({
    code: "NXC-CLIENT-BAD_RESPONSE",
    message: copy.errors.badResponse,
    hint: copy.errors.badResponseHint,
    status: 200,
  });
}

/** 把任意异常归一为 ApiError（未知错误回退为网络错误文案）。 */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  return new ApiError(parseErrorEnvelope(undefined, 0));
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const defaultFetch: FetchLike = (input, init) => fetchWithLocale(input, init);

export interface RequestOptions {
  readonly method?: "GET" | "POST" | "PATCH" | "DELETE";
  readonly body?: unknown;
  /** 单次请求超时（毫秒）；缺省用 createApi 传入值或 DEFAULT_REQUEST_TIMEOUT_MS。 */
  readonly timeoutMs?: number;
}

/** 默认 REST 请求超时：15s 内未完成（含 fetch 与读取响应体）即按超时失败。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

function isAbortError(cause: unknown): boolean {
  return cause instanceof Error && cause.name === "AbortError";
}

/** 超时归一化错误：与网络错误区分，供 UI 提示「请求超时」。 */
function timeoutError(): ApiError {
  return new ApiError({
    code: "NXC-CLIENT-TIMEOUT",
    message: inline.api.timeout,
    hint: inline.api.timeoutHint,
    status: 0,
  });
}

async function requestJson(
  fetchImpl: FetchLike,
  path: string,
  options: RequestOptions = {},
  defaultTimeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<unknown> {
  const headers: Record<string, string> = { Accept: "application/json" };
  const init: RequestInit = { method: options.method ?? "GET", headers };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }

  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const controller = new AbortController();
  init.signal = controller.signal;
  let timedOut = false;
  let rejectTimeout: ((reason: unknown) => void) | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  // 避免 race 已结束后定时器触发导致的未处理 rejection。
  void timeoutPromise.catch(() => undefined);
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      controller.abort();
    } catch {
      /* 忽略 */
    }
    rejectTimeout?.(timeoutError());
  }, timeoutMs);

  let response: Response;
  let text = "";
  try {
    try {
      response = await Promise.race([fetchImpl(path, init), timeoutPromise]);
    } catch (cause) {
      if (timedOut || cause instanceof ApiError || isAbortError(cause)) throw timeoutError();
      throw new ApiError(parseErrorEnvelope(undefined, 0));
    }

    try {
      text = await Promise.race([response.text(), timeoutPromise]);
    } catch (cause) {
      if (timedOut || cause instanceof ApiError || isAbortError(cause)) throw timeoutError();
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
    throw badResponseError();
  }
  return parsed;
}

function readSessionsPage(raw: unknown): SessionView[] {
  if (!isRecord(raw) || !Array.isArray(raw["sessions"])) throw badResponseError();
  return raw["sessions"] as SessionView[];
}

function readSession(raw: unknown): SessionView {
  if (!isRecord(raw) || !isRecord(raw["session"])) throw badResponseError();
  return raw["session"] as unknown as SessionView;
}

function readEventsPage(raw: unknown): EventsPage {
  if (!isRecord(raw) || !Array.isArray(raw["events"])) throw badResponseError();
  const events = raw["events"] as NexusEvent[];
  const lastSeq = typeof raw["last_seq"] === "number" ? raw["last_seq"] : 0;
  const headSeq = typeof raw["head_seq"] === "number" ? raw["head_seq"] : lastSeq;
  const hasMore = raw["has_more"] === true;
  return { events, last_seq: lastSeq, head_seq: headSeq, has_more: hasMore };
}

function readTeam(raw: unknown): Team {
  if (!isRecord(raw) || !isRecord(raw["team"])) throw badResponseError();
  return raw["team"] as unknown as Team;
}

function readTeams(raw: unknown): Team[] {
  if (!isRecord(raw) || !Array.isArray(raw["teams"])) throw badResponseError();
  return raw["teams"] as Team[];
}

function readTeamMember(raw: unknown): TeamMember {
  if (!isRecord(raw) || !isRecord(raw["member"])) throw badResponseError();
  return raw["member"] as unknown as TeamMember;
}

function readTeamTask(raw: unknown): TeamTask {
  if (!isRecord(raw) || !isRecord(raw["task"])) throw badResponseError();
  return raw["task"] as unknown as TeamTask;
}

function readTeamTasks(raw: unknown): TeamTask[] {
  if (!isRecord(raw) || !Array.isArray(raw["tasks"])) throw badResponseError();
  return raw["tasks"] as TeamTask[];
}

function readTeamAttempts(raw: unknown): TeamAttempt[] {
  if (!isRecord(raw) || !Array.isArray(raw["attempts"])) throw badResponseError();
  return raw["attempts"] as TeamAttempt[];
}

function readInbox(raw: unknown): { deliveries: TeamDelivery[]; cursor: number } {
  if (!isRecord(raw) || !Array.isArray(raw["deliveries"])) throw badResponseError();
  const deliveries = raw["deliveries"] as TeamDelivery[];
  const cursor = typeof raw["cursor"] === "number" ? raw["cursor"] : 0;
  return { deliveries, cursor };
}

function readTeamEventsPage(raw: unknown): {
  events: TeamEvent[];
  last_seq: number;
  head_seq: number;
  has_more: boolean;
} {
  if (!isRecord(raw) || !Array.isArray(raw["events"])) throw badResponseError();
  const events = raw["events"] as TeamEvent[];
  const lastSeq = typeof raw["last_seq"] === "number" ? raw["last_seq"] : 0;
  const headSeq = typeof raw["head_seq"] === "number" ? raw["head_seq"] : 0;
  const hasMore = raw["has_more"] === true;
  return { events, last_seq: lastSeq, head_seq: headSeq, has_more: hasMore };
}

function readTeamDetail(raw: unknown): { team: Team; members: TeamMember[]; tasks: TeamTask[] } {
  if (
    !isRecord(raw) ||
    !isRecord(raw["team"]) ||
    !Array.isArray(raw["members"]) ||
    !Array.isArray(raw["tasks"])
  ) {
    throw badResponseError();
  }
  return {
    team: raw["team"] as unknown as Team,
    members: raw["members"] as TeamMember[],
    tasks: raw["tasks"] as TeamTask[],
  };
}

// ---- M4：画像 / 派单 / 策略 / 预算 / 隔离 ----

function readProfile(raw: unknown): CapabilityProfile {
  if (!isRecord(raw) || !isRecord(raw["profile"])) throw badResponseError();
  return raw["profile"] as unknown as CapabilityProfile;
}

function readProfiles(raw: unknown): CapabilityProfile[] {
  if (!isRecord(raw) || !Array.isArray(raw["profiles"])) throw badResponseError();
  return raw["profiles"] as CapabilityProfile[];
}

function isDispatchDecision(value: unknown): value is DispatchDecision {
  if (!isRecord(value)) return false;
  return (
    Array.isArray(value["candidates"]) &&
    Array.isArray(value["excluded"]) &&
    isRecord(value["budget"]) &&
    typeof value["strategy"] === "string" &&
    (typeof value["recommended_member_id"] === "string" ||
      value["recommended_member_id"] === null)
  );
}

function readDispatchDecision(raw: unknown): DispatchDecision {
  if (!isRecord(raw) || !isDispatchDecision(raw["decision"])) throw badResponseError();
  return raw["decision"];
}

function readTeamPolicy(raw: unknown): TeamPolicy {
  if (!isRecord(raw) || !isRecord(raw["policy"])) throw badResponseError();
  const policy = raw["policy"];
  if (typeof policy["team_id"] !== "string" || typeof policy["strategy"] !== "string") {
    throw badResponseError();
  }
  return policy as unknown as TeamPolicy;
}

function readTeamBudget(raw: unknown): TeamBudgetStatus {
  if (!isRecord(raw) || !isRecord(raw["budget"])) throw badResponseError();
  const budget = raw["budget"];
  if (
    typeof budget["team_id"] !== "string" ||
    typeof budget["used_tokens"] !== "number" ||
    typeof budget["reserved_tokens"] !== "number"
  ) {
    throw badResponseError();
  }
  return budget as unknown as TeamBudgetStatus;
}

function readBudgetReservations(raw: unknown): BudgetReservation[] {
  if (!isRecord(raw) || !Array.isArray(raw["reservations"])) throw badResponseError();
  return raw["reservations"] as BudgetReservation[];
}

function readTaskIsolation(raw: unknown): TaskIsolation {
  if (!isRecord(raw)) throw badResponseError();
  const isolation = raw["isolation"];
  if (!isRecord(isolation)) throw badResponseError();
  if (
    typeof isolation["id"] !== "string" ||
    typeof isolation["team_id"] !== "string" ||
    typeof isolation["task_id"] !== "string" ||
    typeof isolation["status"] !== "string"
  ) {
    throw badResponseError();
  }
  return isolation as unknown as TaskIsolation;
}

function readTaskIsolations(raw: unknown): TaskIsolation[] {
  if (!isRecord(raw) || !Array.isArray(raw["isolations"])) throw badResponseError();
  return raw["isolations"] as TaskIsolation[];
}

function readReassignResult(raw: unknown): {
  task: TeamTask;
  decision: DispatchDecision | null;
} {
  if (!isRecord(raw) || !isRecord(raw["task"])) throw badResponseError();
  const decision = raw["decision"];
  if (decision !== null && !isDispatchDecision(decision)) throw badResponseError();
  return {
    task: raw["task"] as unknown as TeamTask,
    decision: decision === null ? null : (decision as DispatchDecision),
  };
}

function readMergeResult(raw: unknown): { isolation: TaskIsolation; task: TeamTask } {
  if (!isRecord(raw) || !isRecord(raw["task"])) throw badResponseError();
  return {
    isolation: readTaskIsolation(raw),
    task: raw["task"] as unknown as TeamTask,
  };
}

function readRollbackResult(raw: unknown): {
  isolation: TaskIsolation;
  rolled_back_files: string[];
} {
  if (!isRecord(raw) || !Array.isArray(raw["rolled_back_files"])) throw badResponseError();
  const files = raw["rolled_back_files"];
  if (!files.every((item) => typeof item === "string")) throw badResponseError();
  return {
    isolation: readTaskIsolation(raw),
    rolled_back_files: files as string[],
  };
}

export interface HealthInfo {
  readonly status: string;
  readonly api_version: string;
  readonly server_version: string;
  readonly server_time: string;
}

export interface PostMessageResult {
  /** 排队时没有轮次，turn_id 为 null——别把排队当坏响应。 */
  readonly turn_id: string | null;
  readonly user_item_id: string | null;
  readonly queued: boolean;
  readonly session: SessionView;
}

export interface CancelResult {
  readonly turn_id: string;
}

export interface PermissionPresetsInfo {
  harness: string;
  default_preset: string;
  approval_channel: string;
  presets: { preset: string; label: string; degradation: string | null; unsupported: string | null }[];
}

export interface NexusApi {
  health(): Promise<HealthInfo>;
  listHarnesses(): Promise<HarnessDescriptor[]>;
  listSessions(): Promise<SessionView[]>;
  createSession(body: CreateSessionBody): Promise<SessionView>;
  patchSession(id: string, body: PatchSessionBody): Promise<SessionView>;
  postMessage(id: string, text: string, secretScan?: { allow_fingerprints: string[]; remember?: boolean }, attachmentIds?: readonly string[]): Promise<PostMessageResult>;
  cancelSession(id: string): Promise<CancelResult>;
  listEvents(afterSeq: number, limit?: number, sessionId?: string): Promise<EventsPage>;
  // ---- A7 审批收件箱 ----
  listApprovals(opts?: { status?: string; sessionId?: string }): Promise<ApprovalItem[]>;
  decideApproval(id: string, body: ApprovalDecideBody): Promise<ApprovalItem>;
  permissionPresets(harness: string): Promise<PermissionPresetsInfo>;
  // ---- 团队（M3）----
  listTeams(parentSessionId?: string): Promise<Team[]>;
  createTeam(body: CreateTeamBody): Promise<{ team: Team; members: TeamMember[] }>;
  getTeamDetail(teamId: string): Promise<{ team: Team; members: TeamMember[]; tasks: TeamTask[] }>;
  pauseTeam(teamId: string): Promise<Team>;
  resumeTeam(teamId: string): Promise<Team>;
  archiveTeam(teamId: string): Promise<Team>;
  patchTeam(teamId: string, body: PatchTeamBody): Promise<Team>;
  completeTeam(teamId: string, body: CompleteTeamBody): Promise<{ team: Team; closeout: Record<string, unknown> }>;
  adjudicateTeamTask(teamId: string, taskId: string, body: AdjudicateTeamTaskBody): Promise<TeamTask>;
  removeTeamMember(teamId: string, memberId: string): Promise<TeamMember>;
  listTeamApprovals(teamId: string): Promise<Array<Record<string, unknown>>>;
  resolveTeamApproval(teamId: string, approvalId: string, approve: boolean): Promise<Record<string, unknown>>;
  addTeamMember(teamId: string, body: AddTeamMemberBody): Promise<TeamMember>;
  patchTeamMember(
    teamId: string,
    memberId: string,
    body: PatchTeamMemberBody,
  ): Promise<TeamMember>;
  pauseTeamMember(teamId: string, memberId: string): Promise<TeamMember>;
  resumeTeamMember(teamId: string, memberId: string): Promise<TeamMember>;
  resetTeamMember(teamId: string, memberId: string): Promise<TeamMember>;
  getInbox(
    teamId: string,
    memberId: string,
    status?: TeamDeliveryStatus,
  ): Promise<{ deliveries: TeamDelivery[]; cursor: number }>;
  repairInbox(teamId: string, memberId: string): Promise<{ repaired: number; remaining: number }>;
  createTeamTask(teamId: string, body: CreateTeamTaskBody): Promise<TeamTask>;
  listTeamTasks(teamId: string): Promise<TeamTask[]>;
  updateTeamTask(teamId: string, taskId: string, body: PatchTeamTaskBody): Promise<TeamTask>;
  cancelTeamTask(teamId: string, taskId: string): Promise<TeamTask>;
  listTeamAttempts(teamId: string, taskId: string): Promise<TeamAttempt[]>;
  sendTeamMessage(
    teamId: string,
    body: SendTeamMessageBody,
  ): Promise<{ message: TeamMessage; deliveries: TeamDelivery[]; deduped: boolean }>;
  listTeamEvents(
    teamId: string,
    afterSeq: number,
    limit?: number,
  ): Promise<{ events: TeamEvent[]; last_seq: number; head_seq: number; has_more: boolean }>;
  // ---- M4：画像 / 派单 / 策略 / 预算 / 隔离 ----
  listProfiles(opts?: {
    harnessId?: string;
    includeObserved?: boolean;
  }): Promise<CapabilityProfile[]>;
  createProfile(body: CreateProfileBody): Promise<CapabilityProfile>;
  patchProfile(id: string, body: PatchProfileBody): Promise<CapabilityProfile>;
  resetProfile(id: string): Promise<CapabilityProfile>;
  recommendDispatch(body: DispatchRecommendBody): Promise<DispatchDecision>;
  getTeamPolicy(teamId: string): Promise<TeamPolicy>;
  patchTeamPolicy(teamId: string, body: PatchTeamPolicyBody): Promise<TeamPolicy>;
  reassignTeamTask(
    teamId: string,
    taskId: string,
    body: ReassignTeamTaskBody,
  ): Promise<{ task: TeamTask; decision: DispatchDecision | null }>;
  getTeamBudget(teamId: string): Promise<TeamBudgetStatus>;
  patchTeamBudget(teamId: string, body: PatchTeamBudgetBody): Promise<TeamBudgetStatus>;
  listBudgetReservations(
    teamId: string,
    opts?: { status?: BudgetReservationStatus; limit?: number },
  ): Promise<BudgetReservation[]>;
  listTaskIsolations(teamId: string, taskId: string): Promise<TaskIsolation[]>;
  mergeIsolation(
    teamId: string,
    taskId: string,
    body?: { isolation_id?: string },
  ): Promise<{ isolation: TaskIsolation; task: TeamTask }>;
  rollbackIsolation(
    teamId: string,
    taskId: string,
    body?: { isolation_id?: string },
  ): Promise<{ isolation: TaskIsolation; rolled_back_files: string[] }>;
  getTaskDiff(teamId: string, taskId: string): Promise<Record<string, unknown>>;
  listTaskAcceptance(teamId: string, taskId: string): Promise<Array<Record<string, unknown>>>;
  listTaskHandoffs(teamId: string, taskId: string): Promise<Array<Record<string, unknown>>>;
}

export interface CreateApiOptions {
  /** 所有请求的默认超时（毫秒）。 */
  readonly timeoutMs?: number;
}

export function createApi(fetchImpl: FetchLike = defaultFetch, options: CreateApiOptions = {}): NexusApi {
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const request = (path: string, requestOptions: RequestOptions = {}): Promise<unknown> =>
    requestJson(fetchImpl, path, requestOptions, defaultTimeoutMs);
  return {
    async health(): Promise<HealthInfo> {
      const raw = await request("/api/v1/health");
      if (!isRecord(raw) || raw["status"] !== "ok") throw badResponseError();
      return {
        status: String(raw["status"]),
        api_version: typeof raw["api_version"] === "string" ? raw["api_version"] : "",
        server_version: typeof raw["server_version"] === "string" ? raw["server_version"] : "",
        server_time: typeof raw["server_time"] === "string" ? raw["server_time"] : "",
      };
    },

    async listHarnesses(): Promise<HarnessDescriptor[]> {
      const raw = await request("/api/v1/harnesses");
      if (!isRecord(raw) || !Array.isArray(raw["harnesses"])) throw badResponseError();
      return raw["harnesses"] as HarnessDescriptor[];
    },

    async listSessions(): Promise<SessionView[]> {
      const raw = await request("/api/v1/sessions");
      return readSessionsPage(raw);
    },

    async createSession(body: CreateSessionBody): Promise<SessionView> {
      const raw = await request("/api/v1/sessions", {
        method: "POST",
        body,
      });
      return readSession(raw);
    },

    async patchSession(id: string, body: PatchSessionBody): Promise<SessionView> {
      const raw = await request(
        `/api/v1/sessions/${encodeURIComponent(id)}`,
        { method: "PATCH", body },
      );
      return readSession(raw);
    },

    async postMessage(id: string, text: string, secretScan?: { allow_fingerprints: string[]; remember?: boolean }, attachmentIds?: readonly string[]): Promise<PostMessageResult> {
      const raw = await request(
        `/api/v1/sessions/${encodeURIComponent(id)}/messages`,
        { method: "POST", body: { text, ...(attachmentIds?.length ? { attachment_ids: [...attachmentIds] } : {}), ...(secretScan ? { secret_scan: secretScan } : {}) } },
      );
      if (!isRecord(raw) || !isRecord(raw["session"])) throw badResponseError();
      const queued = raw["queued"] === true;
      if (!queued && (typeof raw["turn_id"] !== "string" || typeof raw["user_item_id"] !== "string")) {
        throw badResponseError();
      }
      return {
        turn_id: typeof raw["turn_id"] === "string" ? raw["turn_id"] : null,
        user_item_id: typeof raw["user_item_id"] === "string" ? raw["user_item_id"] : null,
        queued,
        session: raw["session"] as unknown as SessionView,
      };
    },

    async cancelSession(id: string): Promise<CancelResult> {
      const raw = await request(
        `/api/v1/sessions/${encodeURIComponent(id)}/cancel`,
        { method: "POST", body: {} },
      );
      if (!isRecord(raw) || typeof raw["turn_id"] !== "string") throw badResponseError();
      return { turn_id: raw["turn_id"] };
    },

    async listEvents(afterSeq: number, limit = 500, sessionId?: string): Promise<EventsPage> {
      const params = new URLSearchParams({
        after_seq: String(Math.max(0, Math.trunc(afterSeq))),
        limit: String(limit),
        // D13：服务端一直支持 session_id，界面之前没用，冷启动把所有会话全拉了。
        ...(sessionId ? { session_id: sessionId } : {}),
      });
      const raw = await request(`/api/v1/events?${params.toString()}`);
      return readEventsPage(raw);
    },

    async listApprovals(opts: { status?: string; sessionId?: string } = {}): Promise<ApprovalItem[]> {
      const params = new URLSearchParams();
      if (opts.status) params.set("status", opts.status);
      if (opts.sessionId) params.set("session_id", opts.sessionId);
      const raw = await request(`/api/v1/approvals?${params.toString()}`);
      if (!isRecord(raw) || !Array.isArray(raw["items"])) throw badResponseError();
      return raw["items"] as ApprovalItem[];
    },

    async decideApproval(id: string, body: ApprovalDecideBody): Promise<ApprovalItem> {
      const raw = await request(`/api/v1/approvals/${encodeURIComponent(id)}/decide`, {
        method: "POST",
        body,
      });
      if (!isRecord(raw) || !isRecord(raw["item"])) throw badResponseError();
      return raw["item"] as unknown as ApprovalItem;
    },

    async permissionPresets(harness: string): Promise<PermissionPresetsInfo> {
      const raw = await request(`/api/v1/harnesses/${encodeURIComponent(harness)}/permission-presets`);
      if (!isRecord(raw) || !Array.isArray(raw["presets"])) throw badResponseError();
      return raw as unknown as PermissionPresetsInfo;
    },

    // ---- 团队（M3）----

    async listTeams(parentSessionId?: string): Promise<Team[]> {
      let path = "/api/v1/teams";
      if (parentSessionId !== undefined) {
        const params = new URLSearchParams({ parent_session_id: parentSessionId });
        path = `${path}?${params.toString()}`;
      }
      const raw = await request(path);
      return readTeams(raw);
    },

    async createTeam(body: CreateTeamBody): Promise<{ team: Team; members: TeamMember[] }> {
      const raw = await request("/api/v1/teams", { method: "POST", body });
      if (
        !isRecord(raw) ||
        !isRecord(raw["team"]) ||
        !Array.isArray(raw["members"])
      ) {
        throw badResponseError();
      }
      return {
        team: raw["team"] as unknown as Team,
        members: raw["members"] as TeamMember[],
      };
    },

    async getTeamDetail(
      teamId: string,
    ): Promise<{ team: Team; members: TeamMember[]; tasks: TeamTask[] }> {
      const raw = await request(`/api/v1/teams/${encodeURIComponent(teamId)}`);
      return readTeamDetail(raw);
    },

    async pauseTeam(teamId: string): Promise<Team> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/pause`,
        { method: "POST", body: {} },
      );
      return readTeam(raw);
    },

    async resumeTeam(teamId: string): Promise<Team> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/resume`,
        { method: "POST", body: {} },
      );
      return readTeam(raw);
    },

    async archiveTeam(teamId: string): Promise<Team> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/archive`,
        { method: "POST", body: {} },
      );
      return readTeam(raw);
    },

    async patchTeam(teamId: string, body: PatchTeamBody): Promise<Team> {
      return readTeam(await request(`/api/v1/teams/${encodeURIComponent(teamId)}`, { method: "PATCH", body }));
    },
    async completeTeam(teamId: string, body: CompleteTeamBody) {
      const raw = await request(`/api/v1/teams/${encodeURIComponent(teamId)}/complete`, { method: "POST", body });
      if (!isRecord(raw) || !isRecord(raw["team"])) throw badResponseError();
      return { team: raw["team"] as unknown as Team, closeout: (raw["closeout"] ?? {}) as Record<string, unknown> };
    },
    async adjudicateTeamTask(teamId: string, taskId: string, body: AdjudicateTeamTaskBody): Promise<TeamTask> {
      const raw = await request(`/api/v1/teams/${encodeURIComponent(teamId)}/tasks/${encodeURIComponent(taskId)}/adjudicate`, { method: "POST", body });
      if (!isRecord(raw) || !isRecord(raw["task"])) throw badResponseError();
      return raw["task"] as unknown as TeamTask;
    },
    async removeTeamMember(teamId: string, memberId: string): Promise<TeamMember> {
      return readTeamMember(await request(`/api/v1/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}/remove`, { method: "POST", body: {} }));
    },
    async listTeamApprovals(teamId: string) {
      const raw = await request(`/api/v1/teams/${encodeURIComponent(teamId)}/approvals`);
      return isRecord(raw) && Array.isArray(raw["approvals"]) ? raw["approvals"] as Array<Record<string, unknown>> : [];
    },
    async resolveTeamApproval(teamId: string, approvalId: string, approve: boolean) {
      const raw = await request(`/api/v1/teams/${encodeURIComponent(teamId)}/approvals/${encodeURIComponent(approvalId)}/${approve ? "approve" : "reject"}`, { method: "POST", body: {} });
      return isRecord(raw) ? raw : {};
    },

    async addTeamMember(teamId: string, body: AddTeamMemberBody): Promise<TeamMember> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/members`,
        { method: "POST", body },
      );
      return readTeamMember(raw);
    },

    async patchTeamMember(
      teamId: string,
      memberId: string,
      body: PatchTeamMemberBody,
    ): Promise<TeamMember> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}`,
        { method: "PATCH", body },
      );
      return readTeamMember(raw);
    },

    async pauseTeamMember(teamId: string, memberId: string): Promise<TeamMember> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}/pause`,
        { method: "POST", body: {} },
      );
      return readTeamMember(raw);
    },

    async resumeTeamMember(teamId: string, memberId: string): Promise<TeamMember> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}/resume`,
        { method: "POST", body: {} },
      );
      return readTeamMember(raw);
    },

    async resetTeamMember(teamId: string, memberId: string): Promise<TeamMember> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}/reset`,
        { method: "POST", body: {} },
      );
      return readTeamMember(raw);
    },

    async getInbox(
      teamId: string,
      memberId: string,
      status?: TeamDeliveryStatus,
    ): Promise<{ deliveries: TeamDelivery[]; cursor: number }> {
      const base = `/api/v1/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}/inbox`;
      let path = base;
      if (status !== undefined) {
        const params = new URLSearchParams({ status });
        path = `${base}?${params.toString()}`;
      }
      const raw = await request(path);
      return readInbox(raw);
    },

    async repairInbox(
      teamId: string,
      memberId: string,
    ): Promise<{ repaired: number; remaining: number }> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}/inbox/repair`,
        { method: "POST", body: {} },
      );
      if (!isRecord(raw)) throw badResponseError();
      return {
        repaired: typeof raw["repaired"] === "number" ? raw["repaired"] : 0,
        remaining: typeof raw["remaining"] === "number" ? raw["remaining"] : 0,
      };
    },

    async createTeamTask(teamId: string, body: CreateTeamTaskBody): Promise<TeamTask> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/tasks`,
        { method: "POST", body },
      );
      return readTeamTask(raw);
    },

    async listTeamTasks(teamId: string): Promise<TeamTask[]> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/tasks`,
      );
      return readTeamTasks(raw);
    },

    async updateTeamTask(
      teamId: string,
      taskId: string,
      body: PatchTeamTaskBody,
    ): Promise<TeamTask> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/tasks/${encodeURIComponent(taskId)}`,
        { method: "PATCH", body },
      );
      return readTeamTask(raw);
    },

    async cancelTeamTask(teamId: string, taskId: string): Promise<TeamTask> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/tasks/${encodeURIComponent(taskId)}/cancel`,
        { method: "POST", body: {} },
      );
      return readTeamTask(raw);
    },

    async listTeamAttempts(teamId: string, taskId: string): Promise<TeamAttempt[]> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/tasks/${encodeURIComponent(taskId)}/attempts`,
      );
      return readTeamAttempts(raw);
    },

    async sendTeamMessage(
      teamId: string,
      body: SendTeamMessageBody,
    ): Promise<{ message: TeamMessage; deliveries: TeamDelivery[]; deduped: boolean }> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/messages`,
        { method: "POST", body },
      );
      if (
        !isRecord(raw) ||
        !isRecord(raw["message"]) ||
        !Array.isArray(raw["deliveries"])
      ) {
        throw badResponseError();
      }
      return {
        message: raw["message"] as unknown as TeamMessage,
        deliveries: raw["deliveries"] as TeamDelivery[],
        deduped: raw["deduped"] === true,
      };
    },

    async listTeamEvents(
      teamId: string,
      afterSeq: number,
      limit = 200,
    ): Promise<{ events: TeamEvent[]; last_seq: number; head_seq: number; has_more: boolean }> {
      const params = new URLSearchParams({
        after_seq: String(Math.max(0, Math.trunc(afterSeq))),
        limit: String(limit),
      });
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/events?${params.toString()}`,
      );
      return readTeamEventsPage(raw);
    },

    // ---- M4：画像 / 派单 / 策略 / 预算 / 隔离 ----

    async listProfiles(
      opts: { harnessId?: string; includeObserved?: boolean } = {},
    ): Promise<CapabilityProfile[]> {
      const params = new URLSearchParams();
      if (opts.harnessId !== undefined && opts.harnessId.length > 0) {
        params.set("harness_id", opts.harnessId);
      }
      // 仅在显式关闭时下发 include_observed=0；其余情况交给服务端默认值。
      if (opts.includeObserved === false) {
        params.set("include_observed", "0");
      }
      const query = params.toString();
      const raw = await request(query.length > 0 ? `/api/v1/profiles?${query}` : "/api/v1/profiles");
      return readProfiles(raw);
    },

    async createProfile(body: CreateProfileBody): Promise<CapabilityProfile> {
      const raw = await request("/api/v1/profiles", { method: "POST", body });
      return readProfile(raw);
    },

    async patchProfile(id: string, body: PatchProfileBody): Promise<CapabilityProfile> {
      const raw = await request(`/api/v1/profiles/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body,
      });
      return readProfile(raw);
    },

    async resetProfile(id: string): Promise<CapabilityProfile> {
      const raw = await request(`/api/v1/profiles/${encodeURIComponent(id)}/reset`, {
        method: "POST",
        body: {},
      });
      return readProfile(raw);
    },

    async recommendDispatch(body: DispatchRecommendBody): Promise<DispatchDecision> {
      const raw = await request("/api/v1/dispatch/recommend", { method: "POST", body });
      return readDispatchDecision(raw);
    },

    async getTeamPolicy(teamId: string): Promise<TeamPolicy> {
      const raw = await request(`/api/v1/teams/${encodeURIComponent(teamId)}/policy`);
      return readTeamPolicy(raw);
    },

    async patchTeamPolicy(
      teamId: string,
      body: PatchTeamPolicyBody,
    ): Promise<TeamPolicy> {
      const raw = await request(`/api/v1/teams/${encodeURIComponent(teamId)}/policy`, {
        method: "PATCH",
        body,
      });
      return readTeamPolicy(raw);
    },

    async reassignTeamTask(
      teamId: string,
      taskId: string,
      body: ReassignTeamTaskBody,
    ): Promise<{ task: TeamTask; decision: DispatchDecision | null }> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/tasks/${encodeURIComponent(taskId)}/reassign`,
        { method: "POST", body },
      );
      return readReassignResult(raw);
    },

    async getTeamBudget(teamId: string): Promise<TeamBudgetStatus> {
      const raw = await request(`/api/v1/teams/${encodeURIComponent(teamId)}/budget`);
      return readTeamBudget(raw);
    },

    async patchTeamBudget(
      teamId: string,
      body: PatchTeamBudgetBody,
    ): Promise<TeamBudgetStatus> {
      const raw = await request(`/api/v1/teams/${encodeURIComponent(teamId)}/budget`, {
        method: "PATCH",
        body,
      });
      return readTeamBudget(raw);
    },

    async listBudgetReservations(
      teamId: string,
      opts: { status?: BudgetReservationStatus; limit?: number } = {},
    ): Promise<BudgetReservation[]> {
      const params = new URLSearchParams();
      if (opts.status !== undefined) params.set("status", opts.status);
      if (opts.limit !== undefined) params.set("limit", String(opts.limit));
      const query = params.toString();
      const base = `/api/v1/teams/${encodeURIComponent(teamId)}/budget/reservations`;
      const raw = await request(query.length > 0 ? `${base}?${query}` : base);
      return readBudgetReservations(raw);
    },

    async listTaskIsolations(teamId: string, taskId: string): Promise<TaskIsolation[]> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/tasks/${encodeURIComponent(taskId)}/isolations`,
      );
      return readTaskIsolations(raw);
    },

    async mergeIsolation(
      teamId: string,
      taskId: string,
      body?: { isolation_id?: string },
    ): Promise<{ isolation: TaskIsolation; task: TeamTask }> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/tasks/${encodeURIComponent(taskId)}/merge`,
        { method: "POST", body: body ?? {} },
      );
      return readMergeResult(raw);
    },

    async rollbackIsolation(
      teamId: string,
      taskId: string,
      body?: { isolation_id?: string },
    ): Promise<{ isolation: TaskIsolation; rolled_back_files: string[] }> {
      const raw = await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/tasks/${encodeURIComponent(taskId)}/rollback`,
        { method: "POST", body: body ?? {} },
      );
      return readRollbackResult(raw);
    },
    async getTaskDiff(teamId: string, taskId: string): Promise<Record<string, unknown>> {
      return (await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/tasks/${encodeURIComponent(taskId)}/diff`,
      )) as Record<string, unknown>;
    },
    async listTaskAcceptance(teamId: string, taskId: string): Promise<Array<Record<string, unknown>>> {
      const raw = (await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/tasks/${encodeURIComponent(taskId)}/acceptance`,
      )) as { runs?: Array<Record<string, unknown>> };
      return raw.runs ?? [];
    },
    async listTaskHandoffs(teamId: string, taskId: string): Promise<Array<Record<string, unknown>>> {
      const raw = (await request(
        `/api/v1/teams/${encodeURIComponent(teamId)}/tasks/${encodeURIComponent(taskId)}/handoffs`,
      )) as { handoffs?: Array<Record<string, unknown>> };
      return raw.handoffs ?? [];
    },
  };
}

/** 浏览器默认使用的单例（同源相对路径，走 Vite 代理）。 */
export const api: NexusApi = createApi();
