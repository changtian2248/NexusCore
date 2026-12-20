/**
 * CT4 NexusMemory NM3：自动提取 + AutoDream 周期整理 + 预算预留/结算/重试/取消/回滚 + 后台 worker。
 * 设计依据：docs/CT4_SPEC.md §2.6、§5（5.1–5.4）、§6；工单 CT4-BE-04。
 *
 * 双存储约定：
 * - 主库 `store`（MemoryAutomationServiceOptions.store）保存会话/轮次/事件/使命/Agent/审查记录；
 * - 记忆库 `memory.store`（MemoryStore）保存 memory_jobs / memory_dream_runs / memory_settings / 条目 / 审计。
 */
import { createHash, randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  MEMORY_AUTOMATION_DEFAULTS,
  memoryAutomationSettingsPatchSchema,
  memoryAutomationSettingsSchema,
  memoryDreamPlanSchema,
  memoryDreamReportSchema,
  memoryDreamRunSchema,
  memoryExtractResultSchema,
  memoryJobSchema,
  type MemoryAutomationSettings,
  type MemoryAutomationSettingsPatch,
  type MemoryDreamReport,
  type MemoryDreamRun,
  type MemoryJob,
  type NxmCreateMemoryEntryBody,
} from "@nexuscore/contracts";
import { BudgetGate } from "../budget/gate.js";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import type { MissionBudgetService } from "../missions/budget.js";
import type { MissionService } from "../missions/service.js";
import type { MemoryModelRequest, MemoryModelRunner } from "./model-runner.js";
import type { MemoryService } from "./service.js";
import type {
  MemoryDreamRunRow,
  MemoryEntryRow,
  MemoryJobRow,
  MemoryStore,
} from "./store.js";
import { loc } from "@nexuscore/contracts";

/** 自动化服务构造选项（CT4_SPEC §5.2）。 */
export interface MemoryAutomationServiceOptions {
  store: Store;
  memory: MemoryService;
  budget?: MissionBudgetService | null;
  /** 可选：使命事件写入（memory.updated）；app 传入已构造的 MissionService。 */
  missions?: MissionService | null;
  runner: MemoryModelRunner;
  settings?: Partial<MemoryAutomationSettings>;
  now?: () => string;
  newId?: () => string;
  leaseOwner?: string;
  leaseMs?: number;
  extractReserveTokens?: number;
  dreamReserveTokens?: number;
  /** 没配置就是 null。任务还能用设置里的执行器或来源会话/使命主控的执行器，全没有就失败得明明白白。 */
  defaultHarness?: string | null;
  turnTimeoutMs?: number;
  pollIntervalMs?: number;
}

/** 任务列表过滤（limit 可选，缺省由 MemoryStore 取 50）。 */
export interface MemoryJobsFilter {
  kind?: string | undefined;
  status?: string | undefined;
  scope_id?: string | undefined;
  limit?: number | undefined;
}

/** 自动提取价值关键词（与 CT4_SPEC §5.2 一致）。 */
const EXTRACT_KEYWORDS =
  /记住|记一下|偏好|喜欢|习惯|决策|约定|规则|教训|经验|反馈|以后都|不要再|务必|必须|remember|prefer|decision|convention|lesson|never again|always/i;

const EXTRACT_SYSTEM_PROMPT =
  '你是 NexusCore 的 NexusMemory 自动提取器。只输出一个 JSON 对象：{"candidates":[{"type":"user|feedback|project|reference","title":"...","summary":"...","body_md":"...","tags":["..."],"experience":{...}|null}]}。只保留对未来有明确价值、有证据、与目标作用域相关的信息；不要输出密钥、令牌、密码、OAuth 凭据或无关个人数据。不确定就不提取。';

const DREAM_SYSTEM_PROMPT =
  '你是 NexusCore 的 AutoDream 记忆整理器。只输出一个 JSON 对象：{"summary":"...","merged":[{"source_entry_ids":["id1","id2"],"type":"...","title":"...","summary":"...","body_md":"...","tags":[]}],"archived":[{"entry_id":"...","reason":"..."}],"conflicts":[{"entry_ids":["..."],"note":"..."}]}。合并重复、标记冲突、可归档过时条目；不要覆盖更新的事实；不要输出密钥或敏感信息。';

/** 单个 tick 最多处理的 job 数（防饿死）。 */
const MAX_JOBS_PER_TICK = 8;
/** 快照前条目数量上限与正文截断长度（prompt 预算）。 */
const DREAM_ENTRY_LIMIT = 100;
const DREAM_BODY_LIMIT = 2000;

/** 快照中恢复条目所需的原始字段（存原始 JSON 字符串，回滚直接写回）。 */
interface DreamSnapshotBefore {
  type: string;
  title: string;
  summary: string;
  body_md: string;
  tags_json: string;
  source_refs_json: string;
  confidence: number | null;
  verified_at: string | null;
  expires_at: string | null;
  experience_json: string | null;
  idempotency_key: string | null;
}

/** Dream 变更快照项（用于回滚）。 */
interface DreamSnapshotChange {
  entry_id: string;
  action: "created" | "updated" | "archived";
  before: DreamSnapshotBefore | null;
  after_revision: number | null;
}

function clampScopeName(name: string): string {
  return name.length > 120 ? name.slice(0, 120) : name;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(raw: string | null): Record<string, unknown> | null {
  if (raw === null || raw === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** error_json 主要存原始错误文本；若历史上被 JSON.stringify 过则还原。 */
function parseErrorText(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "string") return parsed;
    } catch {
      // 落回原始文本。
    }
  }
  return raw;
}

/** 从模型输出提取 JSON：取最后一个 ```json 代码块；无代码块则整段 trim。 */
function parseJsonObjectFromModel(text: string): unknown {
  const trimmed = text.trim();
  let candidate = trimmed;
  const fenced = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  if (fenced.length > 0) {
    const last = fenced[fenced.length - 1];
    candidate = (last?.[1] ?? "").trim();
  }
  return JSON.parse(candidate);
}

function normalizeUsage(result: {
  usageTokens: number | null;
  usageSource: "provider" | "estimate" | "unknown";
}): { tokens: number | null; source: "provider" | "estimate" | "unknown" } {
  const tokens =
    typeof result.usageTokens === "number" && Number.isFinite(result.usageTokens)
      ? Math.trunc(result.usageTokens)
      : null;
  if (tokens === null) return { tokens: null, source: "unknown" };
  const source =
    result.usageSource === "provider" || result.usageSource === "estimate"
      ? result.usageSource
      : "unknown";
  return { tokens, source };
}

function snapshotBefore(row: MemoryEntryRow): DreamSnapshotBefore {
  return {
    type: row.type,
    title: row.title,
    summary: row.summary,
    body_md: row.body_md,
    tags_json: row.tags_json,
    source_refs_json: row.source_refs_json,
    confidence: row.confidence ?? null,
    verified_at: row.verified_at ?? null,
    expires_at: row.expires_at ?? null,
    experience_json: row.experience_json ?? null,
    idempotency_key: row.idempotency_key ?? null,
  };
}

function parseSnapshotChange(raw: unknown): DreamSnapshotChange | null {
  if (!isPlainRecord(raw)) return null;
  const entryId = raw["entry_id"];
  const action = raw["action"];
  if (
    typeof entryId !== "string" ||
    (action !== "created" && action !== "updated" && action !== "archived")
  ) {
    return null;
  }
  const afterRaw = raw["after_revision"];
  const afterRevision =
    typeof afterRaw === "number" && Number.isFinite(afterRaw) ? afterRaw : null;
  const beforeRaw = isPlainRecord(raw["before"]) ? raw["before"] : null;
  let before: DreamSnapshotBefore | null = null;
  if (beforeRaw !== null && action !== "created") {
    if (
      typeof beforeRaw["type"] !== "string" ||
      typeof beforeRaw["title"] !== "string" ||
      typeof beforeRaw["summary"] !== "string" ||
      typeof beforeRaw["body_md"] !== "string"
    ) {
      return null;
    }
    before = {
      type: beforeRaw["type"],
      title: beforeRaw["title"],
      summary: beforeRaw["summary"],
      body_md: beforeRaw["body_md"],
      tags_json: typeof beforeRaw["tags_json"] === "string" ? beforeRaw["tags_json"] : "[]",
      source_refs_json:
        typeof beforeRaw["source_refs_json"] === "string" ? beforeRaw["source_refs_json"] : "[]",
      confidence: typeof beforeRaw["confidence"] === "number" ? beforeRaw["confidence"] : null,
      verified_at: typeof beforeRaw["verified_at"] === "string" ? beforeRaw["verified_at"] : null,
      expires_at: typeof beforeRaw["expires_at"] === "string" ? beforeRaw["expires_at"] : null,
      experience_json:
        typeof beforeRaw["experience_json"] === "string" ? beforeRaw["experience_json"] : null,
      idempotency_key:
        typeof beforeRaw["idempotency_key"] === "string" ? beforeRaw["idempotency_key"] : null,
    };
  }
  return { entry_id: entryId, action, before, after_revision: afterRevision };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** NM3 自动化服务：自动提取入队、AutoDream 调度/执行/取消/回滚、设置与任务列表。 */
export class MemoryAutomationService {
  private readonly store: Store;
  private readonly memory: MemoryService;
  private readonly memoryStore: MemoryStore;
  private readonly budget: MissionBudgetService | null;
  private readonly missions: MissionService | null;
  private readonly runner: MemoryModelRunner;
  private readonly initialSettings: Partial<MemoryAutomationSettings>;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly leaseOwner: string;
  private readonly leaseMs: number;
  private readonly defaultHarness: string | null;
  /** 服务内防重入（并发 tick 直接返回）。 */
  private ticking = false;

  constructor(options: MemoryAutomationServiceOptions) {
    this.store = options.store;
    this.memory = options.memory;
    this.memoryStore = options.memory.store;
    this.budget = options.budget ?? null;
    this.missions = options.missions ?? null;
    this.runner = options.runner;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
    this.leaseOwner = options.leaseOwner ?? `pid:${process.pid}:${randomUUID()}`;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.defaultHarness = options.defaultHarness || null;
    const initial: Partial<MemoryAutomationSettings> = {};
    if (options.extractReserveTokens !== undefined) {
      initial.extract_reserve_tokens = options.extractReserveTokens;
    }
    if (options.dreamReserveTokens !== undefined) {
      initial.dream_reserve_tokens = options.dreamReserveTokens;
    }
    this.initialSettings = { ...initial, ...(options.settings ?? {}) };
  }

  // ---------- 设置 ----------

  private mergeSettings(
    base: MemoryAutomationSettings,
    overlay: { [K in keyof MemoryAutomationSettings]?: MemoryAutomationSettings[K] | undefined } | undefined,
  ): MemoryAutomationSettings {
    const merged: Record<string, unknown> = { ...base };
    if (overlay !== undefined) {
      for (const [key, value] of Object.entries(overlay)) {
        if (value !== undefined) merged[key] = value;
      }
    }
    return memoryAutomationSettingsSchema.parse(merged);
  }

  /** 有效设置：默认值 ← 构造 options.settings ← 库中 memory_settings.automation。 */
  getSettings(): MemoryAutomationSettings {
    const base = this.mergeSettings(
      {
        ...MEMORY_AUTOMATION_DEFAULTS,
        dream_paused_scopes: [...MEMORY_AUTOMATION_DEFAULTS.dream_paused_scopes],
      },
      this.initialSettings,
    );
    const raw = this.memoryStore.getMemorySetting("automation");
    if (raw !== null) {
      try {
        const parsed: unknown = JSON.parse(raw);
        const stored = memoryAutomationSettingsPatchSchema.safeParse(parsed);
        if (stored.success) return this.mergeSettings(base, stored.data);
      } catch {
        // 存储损坏时回退到初始值。
      }
    }
    return base;
  }

  /** 合并保存设置补丁并返回最新设置。 */
  patchSettings(patch: MemoryAutomationSettingsPatch): MemoryAutomationSettings {
    const parsedPatch = memoryAutomationSettingsPatchSchema.parse(patch);
    const current = this.getSettings();
    const next = memoryAutomationSettingsSchema.parse({ ...current, ...parsedPatch });
    this.memoryStore.setMemorySetting("automation", JSON.stringify(next), this.now());
    return next;
  }

  // ---------- 自动提取判定与入队 ----------

  /** 确定性判定该回合是否值得自动提取（CT4_SPEC §5.2）。 */
  shouldExtract(userText: string, assistantText: string): boolean {
    const settings = this.getSettings();
    if (settings.extract_enabled === false) return false;
    const text = `${userText}\n${assistantText}`;
    if (text.trim().length < 80) return false;
    const userLower = userText.toLowerCase();
    if (
      userLower.includes("[noextract]") ||
      userText.includes("本次不提取") ||
      userText.includes("不要记")
    ) {
      return false;
    }
    if (EXTRACT_KEYWORDS.test(text)) return true;
    return text.length >= 800;
  }

  private findAgentIdForSession(sessionId: string, missionId: string | null): string | null {
    const agents = missionId !== null ? this.store.listAgents(missionId) : this.store.listAgents();
    for (const agent of agents) {
      if (agent.status !== "active") continue;
      const bindings = this.store.listAgentBindings(agent.id);
      if (bindings.some((binding) => binding.status === "active" && binding.session_id === sessionId)) {
        return agent.id;
      }
    }
    return null;
  }

  /** 回合成功完成后入队自动提取 job（幂等键 extract:turn:<turnId>；不立即调模型）。 */
  enqueueExtractForTurn(input: {
    sessionId: string;
    turnId: string;
    userText: string;
    assistantText: string;
    turnStatus: string;
  }): MemoryJob | null {
    if (input.turnStatus !== "succeeded") return null;
    if (input.assistantText.trim().length === 0) return null;
    if (!this.shouldExtract(input.userText, input.assistantText)) return null;
    const session = this.store.getSession(input.sessionId);
    if (session === undefined) return null;
    // C9：mode 和 extract_enabled 都看——「完全无记忆」没单独关提取也绝不入队。
    if (!this.memory.sessionExtractionAllowed(input.sessionId)) return null;
    if (this.store.findReviewRunByReviewerSession(input.sessionId) !== undefined) return null;
    // C7/S3-11：跳过判据看 kind 和归属，不看标题。用户把普通会话起名
    // 「NexusMemory 笔记」照常提取；真正的提取/整理内部会话是 internal。
    // 使命主控的周期计划自己直写使命记忆，再提取一遍只会重复花预算，
    // 所以 lead 会话跳过——认的是 agent binding 的角色，不是标题。
    const binding = this.memory.bindingForSession(input.sessionId);
    if ((binding?.kind ?? session.kind ?? "user_chat") === "internal") return null;
    if (binding?.scopes.some((scope) => scope.reason === "mission_lead")) return null;

    const idempotencyKey = `extract:turn:${input.turnId}`;
    const existing = this.memoryStore.findMemoryJobByIdempotencyKey(idempotencyKey);
    if (existing !== undefined) return this.jobView(existing);

    // C7：落点按绑定决定（使命>团队>项目>用户），不再「普通会话一律
    // 用户作用域」。mission_id 跟着绑定走，预算预留因此自然进使命账——
    // 以前使命成员 mission_id 是空的，提取既写错地方又不进使命预算。
    // 接缝3：job 的 scope/mission 在 processJob 进 B 账本收据（memory_scope_id）。
    const fresh = this.store.getSession(input.sessionId) ?? session;
    const missionId = binding?.mission_id ?? fresh.mission_id ?? null;
    let scopeId = binding?.extraction_scope_id ?? "scope_user_default";
    if (binding === null && missionId !== null) {
      scopeId = `scope_mission_${missionId}`;
      const mission = this.store.getMission(missionId);
      this.memory.ensureScopeById(scopeId, {
        kind: "mission",
        owner: "owner",
        name: clampScopeName(`使命：${mission?.title ?? missionId}`),
        access_policy: "granted",
      });
    }
    const agentId = this.findAgentIdForSession(input.sessionId, missionId);
    const ts = this.now();
    const payload = {
      session_id: input.sessionId,
      turn_id: input.turnId,
      mission_id: missionId,
      agent_id: agentId,
      scope_id: scopeId,
      user_text: input.userText.slice(0, 8000),
      assistant_text: input.assistantText.slice(0, 8000),
    };
    const row: MemoryJobRow = {
      id: this.newId(),
      kind: "extract",
      scope_id: scopeId,
      mission_id: missionId,
      agent_id: agentId,
      cycle_id: null,
      status: "pending",
      idempotency_key: idempotencyKey,
      payload_json: JSON.stringify(payload),
      result_json: null,
      error_json: null,
      attempts: 0,
      max_attempts: 2,
      lease_owner: null,
      lease_expires_at: null,
      budget_entry_id: null,
      created_at: ts,
      updated_at: ts,
      started_at: null,
      ended_at: null,
    };
    this.memoryStore.insertMemoryJob(row);
    return this.jobView(this.memoryStore.getMemoryJob(row.id) ?? row);
  }

  /** 收集会话事件中某轮次的助手文本（item.text.delta）。 */
  private collectAssistantText(sessionId: string, turnId: string): string {
    let text = "";
    let afterSeq = 0;
    for (let guard = 0; guard < 10_000; guard += 1) {
      const rows = this.store.listEvents(afterSeq, 1000, sessionId);
      if (rows.length === 0) break;
      for (const row of rows) {
        afterSeq = Math.max(afterSeq, row.seq);
        if (row.turn_id !== turnId || row.type !== "item.text.delta") continue;
        try {
          const data = JSON.parse(row.data_json) as { delta?: unknown };
          if (typeof data.delta === "string") text += data.delta;
        } catch {
          // 忽略损坏事件。
        }
      }
      if (rows.length < 1000) break;
    }
    return text;
  }

  /** 收集某轮次用户文本：优先 turns.user_text，回退最后一条 user.message 事件。 */
  private collectUserText(sessionId: string, turnId: string): string {
    const turn = this.store.getTurn(turnId);
    if (turn !== undefined && turn.session_id === sessionId) return turn.user_text;
    let text = "";
    let afterSeq = 0;
    for (let guard = 0; guard < 10_000; guard += 1) {
      const rows = this.store.listEvents(afterSeq, 1000, sessionId);
      if (rows.length === 0) break;
      for (const row of rows) {
        afterSeq = Math.max(afterSeq, row.seq);
        if (row.type !== "user.message") continue;
        try {
          const data = JSON.parse(row.data_json) as { text?: unknown };
          if (typeof data.text === "string") text = data.text;
        } catch {
          // 忽略损坏事件。
        }
      }
      if (rows.length < 1000) break;
    }
    return text;
  }

  /** 供 app runtime 订阅调用：turn.completed 且 succeeded 时入队自动提取；异常吞掉不外抛。 */
  async handleTurnCompleted(sessionId: string, turnId: string, status: string): Promise<void> {
    try {
      if (status !== "succeeded") return;
      if (this.store.getSession(sessionId) === undefined) return;
      const userText = this.collectUserText(sessionId, turnId);
      const assistantText = this.collectAssistantText(sessionId, turnId);
      this.enqueueExtractForTurn({
        sessionId,
        turnId,
        userText,
        assistantText,
        turnStatus: status,
      });
    } catch {
      // 自动提取失败不影响主流程；后台 worker 会继续处理已入队任务。
    }
  }

  // ---------- AutoDream 调度与手动触发 ----------

  private insertPendingDreamRun(jobId: string, scopeId: string, ts: string): MemoryDreamRunRow {
    const runId = this.newId();
    const row: MemoryDreamRunRow = {
      id: runId,
      scope_id: scopeId,
      job_id: jobId,
      status: "pending",
      report_json: null,
      snapshot_json: null,
      created_at: ts,
      started_at: null,
      ended_at: null,
      rolled_back_at: null,
    };
    this.memoryStore.insertMemoryDreamRun(row);
    return this.memoryStore.getMemoryDreamRun(runId) ?? row;
  }

  private createDreamJob(
    scopeId: string,
    payload: Record<string, unknown>,
    idempotencyKey: string,
  ): { job: MemoryJobRow; run: MemoryDreamRunRow } {
    const existing = this.memoryStore.findMemoryJobByIdempotencyKey(idempotencyKey);
    if (existing !== undefined) {
      const run =
        this.memoryStore.findMemoryDreamRunByJobId(existing.id) ??
        this.insertPendingDreamRun(existing.id, scopeId, this.now());
      return { job: existing, run };
    }
    const ts = this.now();
    const missionId = scopeId.startsWith("scope_mission_")
      ? scopeId.slice("scope_mission_".length)
      : null;
    const jobId = this.newId();
    const row: MemoryJobRow = {
      id: jobId,
      kind: "dream",
      scope_id: scopeId,
      mission_id: missionId,
      agent_id: null,
      cycle_id: null,
      status: "pending",
      idempotency_key: idempotencyKey,
      payload_json: JSON.stringify(payload),
      result_json: null,
      error_json: null,
      attempts: 0,
      max_attempts: 2,
      lease_owner: null,
      lease_expires_at: null,
      budget_entry_id: null,
      created_at: ts,
      updated_at: ts,
      started_at: null,
      ended_at: null,
    };
    this.memoryStore.insertMemoryJob(row);
    const run = this.insertPendingDreamRun(jobId, scopeId, ts);
    return { job: this.memoryStore.getMemoryJob(jobId) ?? row, run };
  }

  /** 按阈值调度 AutoDream（每次 tick 开始调用）。 */
  maybeScheduleDreams(): void {
    const settings = this.getSettings();
    if (settings.dream_enabled === false) return;
    const nowIso = this.now();
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) return;
    const paused = new Set(settings.dream_paused_scopes);
    for (const scope of this.memory.listScopes({ kind: "owner" })) {
      if (paused.has(scope.id)) continue;
      if (this.memoryStore.findActiveDreamJob(scope.id) !== undefined) continue;

      // 最近一次 completed 的 dream run 作为门槛起点；否则用 scope 创建时间。
      const runs = this.memoryStore.listMemoryDreamRuns(scope.id, 100);
      let last: MemoryDreamRunRow | undefined;
      let lastTime = "";
      for (const run of runs) {
        if (run.status !== "completed") continue;
        const ended = run.ended_at ?? run.created_at;
        if (last === undefined || ended > lastTime) {
          last = run;
          lastTime = ended;
        }
      }
      const since = last !== undefined ? (last.ended_at ?? last.created_at) : scope.created_at;

      const events = this.memoryStore.listMemoryAccessEvents({ scopeId: scope.id, limit: 500 });
      const actors = new Set<string>();
      for (const event of events) {
        if (event.actor_kind === "session" && event.created_at > since) {
          actors.add(event.actor_id);
        }
      }
      if (actors.size < settings.dream_min_sessions) continue;
      const sinceMs = Date.parse(since);
      if (!Number.isFinite(sinceMs)) continue;
      const hours = (nowMs - sinceMs) / 3_600_000;
      if (hours < settings.dream_min_interval_hours) continue;

      const idempotencyKey = `dream:${scope.id}:${since}`;
      if (this.memoryStore.findMemoryJobByIdempotencyKey(idempotencyKey) !== undefined) continue;
      this.createDreamJob(scope.id, { scope_id: scope.id, trigger: "threshold" }, idempotencyKey);
    }
  }

  /** 用户手动触发 AutoDream：scope 必须存在；已有 active dream job 时返回既有 run。 */
  requestDream(scopeId: string, input?: { reason?: string | undefined }): MemoryDreamRun {
    if (this.memoryStore.getMemoryScope(scopeId) === undefined) {
      throw new HttpError(ERROR_CODES.MEMORY_SCOPE_NOT_FOUND, loc(`记忆作用域不存在: ${scopeId}`, `Memory scope doesn't exist: ${scopeId}`));
    }
    const active = this.memoryStore.findActiveDreamJob(scopeId);
    if (active !== undefined) {
      const existingRun =
        this.memoryStore.findMemoryDreamRunByJobId(active.id) ??
        this.insertPendingDreamRun(active.id, scopeId, this.now());
      return this.dreamRunView(existingRun);
    }
    const idempotencyKey = `dream:manual:${this.newId()}`;
    const { run } = this.createDreamJob(
      scopeId,
      { scope_id: scopeId, trigger: "manual", reason: input?.reason ?? null },
      idempotencyKey,
    );
    return this.dreamRunView(run);
  }

  // ---------- 执行 ----------

  private activeRunForJob(job: MemoryJobRow): MemoryDreamRunRow | undefined {
    return job.kind === "dream"
      ? this.memoryStore.findMemoryDreamRunByJobId(job.id)
      : undefined;
  }

  private wasCancelled(jobId: string, run: MemoryDreamRunRow | undefined): boolean {
    const latestJob = this.memoryStore.getMemoryJob(jobId);
    if (latestJob === undefined || latestJob.status === "cancelled") return true;
    if (run !== undefined) {
      const latestRun = this.memoryStore.getMemoryDreamRun(run.id);
      if (latestRun === undefined || latestRun.status === "cancelled") return true;
    }
    return false;
  }

  private settleBudget(
    missionId: string | null,
    budgetEntryId: string | null,
    tokens: number | null,
    source: "provider" | "estimate" | "unknown",
  ): void {
    if (budgetEntryId === null) return;
    if (missionId === null || this.budget === null) {
      (this.budget?.gate ?? new BudgetGate(this.store, { now: this.now })).settle(budgetEntryId, {
        tokens,
        source: tokens !== null ? source : "unknown",
      });
      return;
    }
    try {
      if (tokens !== null) {
        this.budget.settle(missionId, budgetEntryId, { tokens, source });
      } else {
        // 未知用量按预留额保守结算（source 保持 unknown，不得记 0）。
        this.budget.settle(missionId, budgetEntryId, { source: "unknown" });
      }
    } catch {
      // 预算台账可能已被外部处理；不阻塞任务状态更新。
    }
  }

  private handleJobFailure(
    job: MemoryJobRow,
    run: MemoryDreamRunRow | undefined,
    missionId: string | null,
    budgetEntryId: string | null,
    called: boolean,
    attempts: number,
    message: string,
  ): void {
    const ts = this.now();
    if (budgetEntryId !== null) {
      try {
        if (missionId !== null && this.budget !== null) {
          if (called) this.budget.settle(missionId, budgetEntryId, { source: "unknown" });
          else this.budget.release(missionId, budgetEntryId);
        } else {
          const gate = this.budget?.gate ?? new BudgetGate(this.store, { now: this.now });
          if (called) gate.settle(budgetEntryId, { tokens: null });
          else gate.release(budgetEntryId);
        }
      } catch {
        // 同上：预算处理失败不阻塞任务状态落库。
      }
    }
    if (attempts < Number(job.max_attempts)) {
      this.memoryStore.updateMemoryJob(job.id, {
        status: "pending",
        lease_owner: null,
        lease_expires_at: null,
        error_json: message,
        ended_at: null,
        updated_at: ts,
      });
    } else {
      this.memoryStore.updateMemoryJob(job.id, {
        status: "failed",
        lease_owner: null,
        lease_expires_at: null,
        error_json: message,
        ended_at: ts,
        updated_at: ts,
      });
    }
    if (run !== undefined) {
      this.memoryStore.updateMemoryDreamRun(run.id, {
        status: "failed",
        ended_at: ts,
        report_json: null,
      });
    }
  }

  private findLeadHarness(missionId: string): string | null {
    for (const agent of this.store.listAgents(missionId)) {
      if (agent.role !== "lead") continue;
      for (const binding of this.store.listAgentBindings(agent.id)) {
        if (binding.status === "active" && binding.harness_id !== "") return binding.harness_id;
      }
    }
    return null;
  }

  private async processJob(job: MemoryJobRow): Promise<void> {
    const settings = this.getSettings();
    const payload = parseJsonRecord(job.payload_json) ?? {};
    const missionId = job.mission_id;
    const scopeId =
      typeof payload["scope_id"] === "string" ? payload["scope_id"] : job.scope_id;

    // 使命暂停/归档：不调用模型、不预留预算；dream run 置 cancelled。
    if (missionId !== null) {
      const mission = this.store.getMission(missionId);
      if (mission !== undefined && (mission.status === "paused" || mission.status === "archived")) {
        const reason = mission.status === "paused" ? "mission_paused" : "mission_archived";
        const ts = this.now();
        this.memoryStore.updateMemoryJob(job.id, {
          status: "skipped",
          error_json: reason,
          lease_owner: null,
          lease_expires_at: null,
          ended_at: ts,
          updated_at: ts,
        });
        if (job.kind === "dream") {
          const run = this.activeRunForJob(job);
          if (run !== undefined && (run.status === "pending" || run.status === "running")) {
            this.memoryStore.updateMemoryDreamRun(run.id, {
              status: "cancelled",
              ended_at: ts,
              report_json: null,
            });
          }
        }
        return;
      }
    }

    // 取消检查：claim 之后可能被 cancelDream 置为 cancelled。
    const afterClaim = this.memoryStore.getMemoryJob(job.id);
    if (afterClaim === undefined || afterClaim.status === "cancelled") return;
    // C9：入队后用户才关记忆也得停。执行前复查会话设置，不许就把任务标 skipped，
    // payload 里的原文一并抹掉——留着它等于关了记忆还存着一份对话。
    if (job.kind === "extract") {
      const sourceSessionId =
        typeof payload["session_id"] === "string" ? payload["session_id"] : null;
      if (sourceSessionId !== null && !this.memory.sessionExtractionAllowed(sourceSessionId)) {
        const ts = this.now();
        this.memoryStore.updateMemoryJob(job.id, {
          status: "skipped",
          error_json: "session_memory_disabled",
          payload_json: JSON.stringify({ session_id: sourceSessionId, redacted: true }),
          lease_owner: null,
          lease_expires_at: null,
          ended_at: ts,
          updated_at: ts,
        });
        return;
      }
    }
    if (job.kind === "dream") {
      const preRun = this.activeRunForJob(job);
      if (preRun !== undefined && preRun.status === "cancelled") {
        const ts = this.now();
        this.memoryStore.updateMemoryJob(job.id, {
          status: "cancelled",
          lease_owner: null,
          lease_expires_at: null,
          ended_at: ts,
          updated_at: ts,
        });
        return;
      }
    }

    // B3：后台记忆全部进预算，挂不挂使命都一样。旧版只有使命作用域
    // 预留，普通会话的自动提取和 AutoDream 完全账外。每次重试都是新
    // 收据，上一试的已经核销或释放，不会永久占额度。
    let budgetEntryId: string | null = null;
    {
      const reserveTokens =
        job.kind === "extract" ? settings.extract_reserve_tokens : settings.dream_reserve_tokens;
      if (reserveTokens > 0) {
        const reserved =
          missionId !== null && this.budget !== null
            ? (() => {
                const r = this.budget.reserve(missionId, {
                  tokens: reserveTokens,
                  agentId: job.agent_id,
                  cycleId: job.cycle_id,
                  source: "unknown",
                  entry: "background_memory",
                  memoryJobId: job.id,
                  // 接缝3：C7 绑定算出的 scope 进收据，mission 已由 job 带上。
                  memoryScopeId: scopeId,
                });
                return r.ok ? { ok: true as const, entry: r.entry } : { ok: false as const };
              })()
            : (() => {
                const gate = this.budget?.gate ?? new BudgetGate(this.store, { now: this.now });
                const r = gate.admit(null, {
                  entry: "background_memory",
                  estimatedTokens: reserveTokens,
                  missionId,
                  agentId: job.agent_id,
                  cycleId: job.cycle_id,
                  memoryJobId: job.id,
                  memoryScopeId: scopeId,
                });
                return r.ok ? { ok: true as const, entry: { id: r.receipt.id } } : { ok: false as const };
              })();
        if (!reserved.ok) {
          // B3：预算不够是排队，不是失败。回 pending 等窗口重置，
          // error_json 说清原因；旧版直接 failed，记忆整理就永远丢了。
          const ts = this.now();
          this.memoryStore.updateMemoryJob(job.id, {
            status: "pending",
            error_json: "budget_exceeded",
            lease_owner: null,
            lease_expires_at: null,
            updated_at: ts,
          });
          return;
        }
        budgetEntryId = reserved.entry.id;
        this.memoryStore.updateMemoryJob(job.id, {
          budget_entry_id: budgetEntryId,
          updated_at: this.now(),
        });
      }
    }

    // 进入执行：attempts+1、续租、running；dream run 同步 running。
    const startedAtNow = this.now();
    const attempts = Number(job.attempts) + 1;
    const leaseExpiresAt = new Date(Date.parse(startedAtNow) + this.leaseMs).toISOString();
    this.memoryStore.updateMemoryJob(job.id, {
      status: "running",
      attempts,
      lease_owner: this.leaseOwner,
      lease_expires_at: leaseExpiresAt,
      started_at: job.started_at ?? startedAtNow,
      updated_at: startedAtNow,
    });
    let run: MemoryDreamRunRow | undefined;
    if (job.kind === "dream") {
      run = this.activeRunForJob(job) ?? this.insertPendingDreamRun(job.id, scopeId ?? "", startedAtNow);
      if (run.status === "cancelled") {
        this.memoryStore.updateMemoryJob(job.id, {
          status: "cancelled",
          lease_owner: null,
          lease_expires_at: null,
          ended_at: startedAtNow,
          updated_at: startedAtNow,
        });
        if (budgetEntryId !== null) {
          try {
            if (missionId !== null && this.budget !== null) this.budget.release(missionId, budgetEntryId);
            else (this.budget?.gate ?? new BudgetGate(this.store, { now: this.now })).release(budgetEntryId);
          } catch {
            // 忽略释放异常。
          }
        }
        return;
      }
      this.memoryStore.updateMemoryDreamRun(run.id, {
        status: "running",
        started_at: run.started_at ?? startedAtNow,
      });
    }

    let called = false;
    try {
      if (scopeId === null || scopeId === "") {
        throw new Error("memory job missing scope_id");
      }
      if (job.kind === "extract") {
        const sessionId = typeof payload["session_id"] === "string" ? payload["session_id"] : null;
        const turnId = typeof payload["turn_id"] === "string" ? payload["turn_id"] : null;
        const userText = typeof payload["user_text"] === "string" ? payload["user_text"] : "";
        const assistantText =
          typeof payload["assistant_text"] === "string" ? payload["assistant_text"] : "";
        const sourceSession = sessionId !== null ? this.store.getSession(sessionId) : undefined;
        const harnessId =
          settings.extract_harness ?? sourceSession?.harness ?? this.defaultHarness;
        const systemPrompt = EXTRACT_SYSTEM_PROMPT;
        const userPrompt = [
          "NEXUSCORE_MEMORY_EXTRACT_V1",
          `目标 scope: ${scopeId}`,
          "用户消息:",
          userText,
          "",
          "助手回复:",
          assistantText,
        ].join("\n");
        const req: MemoryModelRequest = {
          kind: "extract",
          systemPrompt,
          userPrompt,
          missionId,
          agentId: job.agent_id,
          cycleId: null,
          harnessId,
          model: settings.extract_model,
          jobId: job.id,
          scopeId,
          budgetReceiptId: budgetEntryId,
        };
        called = true;
        const res = await this.runner.run(req);
        const usage = normalizeUsage(res);
        if (this.wasCancelled(job.id, run)) {
          this.settleBudget(missionId, budgetEntryId, null, "unknown");
          return;
        }
        const parsed = memoryExtractResultSchema.parse(parseJsonObjectFromModel(res.text));
        let created = 0;
        let updated = 0;
        let skipped = 0;
        const entryIds: string[] = [];
        for (let i = 0; i < parsed.candidates.length; i += 1) {
          const candidate = parsed.candidates[i];
          if (candidate === null || candidate === undefined) {
            skipped += 1;
            continue;
          }
          try {
            const body: NxmCreateMemoryEntryBody = {
              scope_id: scopeId,
              type: candidate.type,
              title: candidate.title,
              summary: candidate.summary,
              body_md: candidate.body_md,
              tags: candidate.tags,
              idempotency_key: `extract:${job.id}:${i}`,
              change_reason: "auto extract",
              source_refs: [`session:${sessionId ?? ""}`, `turn:${turnId ?? ""}`],
            };
            if (candidate.experience !== undefined) body.experience = candidate.experience;
            const upsert = this.memory.upsertEntry({ kind: "owner" }, body);
            if (upsert.created) created += 1;
            else updated += 1;
            entryIds.push(upsert.entry.id);
          } catch (error) {
            if (
              error instanceof HttpError &&
              (error.code === ERROR_CODES.MEMORY_SENSITIVE_CONTENT ||
                error.code === ERROR_CODES.MEMORY_CONFLICT)
            ) {
              skipped += 1;
              continue;
            }
            throw error;
          }
        }
        const result = { created, updated, skipped, entry_ids: entryIds };
        if (missionId !== null && this.missions !== null) {
          this.missions.appendEvent(missionId, "memory.updated", {
            source: "auto_extract",
            job_id: job.id,
            scope_id: scopeId,
            entry_ids: entryIds,
            created,
            updated,
          });
        }
        this.settleBudget(missionId, budgetEntryId, usage.tokens, usage.source);
        const ts = this.now();
        this.memoryStore.updateMemoryJob(job.id, {
          status: "completed",
          result_json: JSON.stringify(result),
          error_json: null,
          lease_owner: null,
          lease_expires_at: null,
          ended_at: ts,
          updated_at: ts,
        });
        return;
      }

      // dream：读取活跃条目快照 → 调模型 → 解析计划 → CAS 校验后应用。
      const entries = this.memoryStore
        .listMemoryEntries(scopeId, { status: "active" })
        .slice(0, DREAM_ENTRY_LIMIT);
      const before = new Map(entries.map((row) => [row.id, row]));
      const leadHarness = missionId !== null ? this.findLeadHarness(missionId) : null;
      const harnessId = settings.dream_harness ?? leadHarness ?? this.defaultHarness;
      const systemPrompt = DREAM_SYSTEM_PROMPT;
      const entryLines = entries.map(
        (row) =>
          `- [${row.id}] (${row.type}) ${row.title} | ${row.summary} | ${row.body_md.slice(0, DREAM_BODY_LIMIT)}`,
      );
      const userPrompt = [
        "NEXUSCORE_MEMORY_DREAM_V1",
        `scope: ${scopeId}`,
        "条目:",
        ...entryLines,
      ].join("\n");
      const req: MemoryModelRequest = {
        kind: "dream",
        systemPrompt,
        userPrompt,
        missionId,
        agentId: job.agent_id,
        cycleId: null,
        harnessId,
        model: settings.dream_model,
        jobId: job.id,
        scopeId,
        budgetReceiptId: budgetEntryId,
      };
      called = true;
      const res = await this.runner.run(req);
      const usage = normalizeUsage(res);
      if (this.wasCancelled(job.id, run)) {
        this.settleBudget(missionId, budgetEntryId, null, "unknown");
        return;
      }
      const plan = memoryDreamPlanSchema.parse(parseJsonObjectFromModel(res.text));
      const ts = this.now();
      const changes: DreamSnapshotChange[] = [];
      const createdIds: string[] = [];
      const archivedIds: string[] = [];
      const conflicts = plan.conflicts.map((item) => ({
        entry_ids: [...item.entry_ids],
        note: item.note,
      }));
      const skipped: string[] = [];
      const runId = run?.id ?? job.id;

      for (let i = 0; i < plan.merged.length; i += 1) {
        const merged = plan.merged[i];
        if (merged === undefined) continue;
        const sourceIds = merged.source_entry_ids;
        const snapshots: MemoryEntryRow[] = [];
        let valid = true;
        for (const sourceId of sourceIds) {
          const row = this.memoryStore.getMemoryEntry(sourceId);
          const snap = before.get(sourceId);
          if (
            row === undefined ||
            row.scope_id !== scopeId ||
            row.status !== "active" ||
            snap === undefined ||
            Number(row.revision) !== Number(snap.revision)
          ) {
            valid = false;
            break;
          }
          snapshots.push(snap);
        }
        if (!valid) {
          conflicts.push({ entry_ids: [...sourceIds], note: "revision_changed_or_missing" });
          continue;
        }
        let createdId: string;
        let createdRevision: number;
        try {
          const upsert = this.memory.upsertEntry(
            { kind: "owner" },
            {
              scope_id: scopeId,
              type: merged.type,
              title: merged.title,
              summary: merged.summary,
              body_md: merged.body_md,
              tags: merged.tags,
              idempotency_key: `dream:${runId}:merge:${i}`,
              change_reason: "autodream merge",
              source_refs: [`dream:${runId}`, ...sourceIds],
            },
          );
          createdId = upsert.entry.id;
          createdRevision = Number(upsert.entry.revision);
        } catch (error) {
          if (
            error instanceof HttpError &&
            (error.code === ERROR_CODES.MEMORY_SENSITIVE_CONTENT ||
              error.code === ERROR_CODES.MEMORY_CONFLICT)
          ) {
            conflicts.push({ entry_ids: [...sourceIds], note: "merge_rejected" });
            continue;
          }
          throw error;
        }
        createdIds.push(createdId);
        changes.push({
          entry_id: createdId,
          action: "created",
          before: null,
          after_revision: createdRevision,
        });
        for (const snap of snapshots) {
          this.memory.forget({ kind: "owner" }, scopeId, snap.id, {
            reason: "AutoDream merge",
            mode: "archive",
          });
          const afterRow = this.memoryStore.getMemoryEntry(snap.id);
          changes.push({
            entry_id: snap.id,
            action: "archived",
            before: snapshotBefore(snap),
            after_revision:
              afterRow !== undefined ? Number(afterRow.revision) : Number(snap.revision) + 1,
          });
          archivedIds.push(snap.id);
        }
      }

      for (const item of plan.archived) {
        const row = this.memoryStore.getMemoryEntry(item.entry_id);
        const snap = before.get(item.entry_id);
        if (
          row === undefined ||
          row.scope_id !== scopeId ||
          row.status !== "active" ||
          snap === undefined ||
          Number(row.revision) !== Number(snap.revision)
        ) {
          conflicts.push({ entry_ids: [item.entry_id], note: "revision_changed_or_missing" });
          continue;
        }
        this.memory.forget({ kind: "owner" }, scopeId, item.entry_id, {
          reason: item.reason,
          mode: "archive",
        });
        const afterRow = this.memoryStore.getMemoryEntry(item.entry_id);
        changes.push({
          entry_id: item.entry_id,
          action: "archived",
          before: snapshotBefore(snap),
          after_revision:
            afterRow !== undefined ? Number(afterRow.revision) : Number(snap.revision) + 1,
        });
        archivedIds.push(item.entry_id);
      }

      const report: MemoryDreamReport = memoryDreamReportSchema.parse({
        summary: plan.summary,
        created_entry_ids: createdIds,
        archived_entry_ids: archivedIds,
        conflicts,
        skipped,
        tokens: usage.tokens,
        usage_source: usage.tokens !== null ? usage.source : null,
        rollback: null,
      });
      this.settleBudget(missionId, budgetEntryId, usage.tokens, usage.source);
      const endTs = this.now();
      if (run !== undefined) {
        this.memoryStore.updateMemoryDreamRun(run.id, {
          status: "completed",
          report_json: JSON.stringify(report),
          snapshot_json: JSON.stringify({ changes }),
          ended_at: endTs,
        });
      }
      this.memoryStore.updateMemoryJob(job.id, {
        status: "completed",
        result_json: JSON.stringify(report),
        error_json: null,
        lease_owner: null,
        lease_expires_at: null,
        ended_at: endTs,
        updated_at: endTs,
      });
      if (missionId !== null && this.missions !== null) {
        this.missions.appendEvent(missionId, "memory.updated", {
          source: "autodream",
          dream_id: run?.id ?? null,
          scope_id: scopeId,
          created_entry_ids: createdIds,
          archived_entry_ids: archivedIds,
          conflicts_count: conflicts.length,
        });
      }
    } catch (error) {
      this.handleJobFailure(
        job,
        run,
        missionId,
        budgetEntryId,
        called,
        attempts,
        errorMessage(error),
      );
    }
  }

  /** 调度 + 领取并执行任务（最多 8 个/次）；服务内防重入，不向外抛任务级异常。 */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.maybeScheduleDreams();
      const processed = new Set<string>();
      for (let i = 0; i < MAX_JOBS_PER_TICK; i += 1) {
        // 已处理的不再领：B3 后预算不足是回 pending 排队，队头那个
        // 穷 job 要是每 tick 都把本轮吃掉，后面的任务永远轮不到。
        const claimed = this.memoryStore.claimNextMemoryJob(
          this.leaseOwner,
          this.leaseMs,
          this.now(),
          [...processed],
        );
        if (claimed === null) break;
        processed.add(claimed.id);
        await this.processJob(claimed);
      }
    } finally {
      this.ticking = false;
    }
  }

  // ---------- 取消 / 回滚 / 查询 / 恢复 ----------

  cancelDream(dreamId: string): MemoryDreamRun {
    const run = this.memoryStore.getMemoryDreamRun(dreamId);
    if (run === undefined) {
      throw new HttpError(ERROR_CODES.MEMORY_NOT_FOUND, loc(`AutoDream 运行不存在: ${dreamId}`, `AutoDream run doesn't exist: ${dreamId}`));
    }
    if (run.status !== "pending" && run.status !== "running") {
      throw new HttpError(ERROR_CODES.MEMORY_CONFLICT, loc("AutoDream 运行已结束，不能取消", "The AutoDream run has already ended and can't be canceled"));
    }
    const ts = this.now();
    this.memoryStore.updateMemoryDreamRun(run.id, { status: "cancelled", ended_at: ts });
    const job = this.memoryStore.getMemoryJob(run.job_id);
    if (job !== undefined && (job.status === "pending" || job.status === "running")) {
      this.memoryStore.updateMemoryJob(job.id, {
        status: "cancelled",
        lease_owner: null,
        lease_expires_at: null,
        ended_at: ts,
        updated_at: ts,
      });
    }
    const latest = this.memoryStore.getMemoryDreamRun(run.id) ?? {
      ...run,
      status: "cancelled",
      ended_at: ts,
    };
    return this.dreamRunView(latest);
  }

  rollbackDream(dreamId: string): MemoryDreamRun {
    const run = this.memoryStore.getMemoryDreamRun(dreamId);
    if (run === undefined) {
      throw new HttpError(ERROR_CODES.MEMORY_NOT_FOUND, loc(`AutoDream 运行不存在: ${dreamId}`, `AutoDream run doesn't exist: ${dreamId}`));
    }
    if (run.status !== "completed" || run.rolled_back_at !== null) {
      throw new HttpError(ERROR_CODES.MEMORY_CONFLICT, loc("仅已完成且未回滚的 AutoDream 运行可回滚", "Only a completed, not-yet-rolled-back AutoDream run can roll back"));
    }
    const snapshot = parseJsonRecord(run.snapshot_json);
    const rawChanges = snapshot?.["changes"];
    if (!Array.isArray(rawChanges)) {
      throw new HttpError(ERROR_CODES.MEMORY_CONFLICT, loc("AutoDream 运行缺少可回滚快照", "The AutoDream run is missing a snapshot to roll back to"));
    }
    const changes: DreamSnapshotChange[] = [];
    for (const raw of rawChanges) {
      const change = parseSnapshotChange(raw);
      if (change !== null) changes.push(change);
    }
    const ts = this.now();
    const restored: string[] = [];
    const archived: string[] = [];
    const skipped: string[] = [];

    // 逆序处理：先恢复被归档/更新的条目，再撤销合并新建的条目。
    for (const change of [...changes].reverse()) {
      if (change.action === "created") {
        const row = this.memoryStore.getMemoryEntry(change.entry_id);
        if (
          row !== undefined &&
          row.scope_id === run.scope_id &&
          row.status === "active" &&
          change.after_revision !== null &&
          Number(row.revision) === Number(change.after_revision)
        ) {
          this.memory.forget({ kind: "owner" }, run.scope_id, change.entry_id, {
            reason: "AutoDream rollback",
            mode: "archive",
          });
          archived.push(change.entry_id);
        } else {
          skipped.push(change.entry_id);
        }
        continue;
      }
      if (change.action === "archived" || change.action === "updated") {
        const row = this.memoryStore.getMemoryEntry(change.entry_id);
        const before = change.before;
        if (
          row !== undefined &&
          row.scope_id === run.scope_id &&
          before !== null &&
          change.after_revision !== null &&
          Number(row.revision) === Number(change.after_revision)
        ) {
          const newRevision = Number(row.revision) + 1;
          this.memoryStore.updateMemoryEntry(change.entry_id, {
            type: before.type,
            title: before.title,
            summary: before.summary,
            body_md: before.body_md,
            status: "active",
            revision: newRevision,
            tags_json: before.tags_json,
            source_refs_json: before.source_refs_json,
            confidence: before.confidence,
            verified_at: before.verified_at,
            expires_at: before.expires_at,
            experience_json: before.experience_json,
            idempotency_key: before.idempotency_key,
            updated_at: ts,
          });
          this.memoryStore.insertMemoryRevision({
            id: this.newId(),
            entry_id: change.entry_id,
            revision: newRevision,
            change_reason: "dream rollback",
            changed_by: "owner",
            content_hash: sha256Hex(
              JSON.stringify({
                type: before.type,
                title: before.title,
                summary: before.summary,
                body_md: before.body_md,
              }),
            ),
            created_at: ts,
          });
          this.memoryStore.insertMemoryAccessEvent({
            id: this.newId(),
            actor_kind: "owner",
            actor_id: "owner",
            action: "manage",
            scope_id: run.scope_id,
            entry_id: change.entry_id,
            result: "allowed",
            detail: "dream_rollback",
            created_at: ts,
          });
          this.memory.rebuildViews(run.scope_id);
          restored.push(change.entry_id);
        } else {
          skipped.push(change.entry_id);
        }
        continue;
      }
      skipped.push(change.entry_id);
    }

    let reportRecord: Record<string, unknown> = {
      summary: "",
      created_entry_ids: [],
      archived_entry_ids: [],
      conflicts: [],
      skipped: [],
      tokens: null,
      usage_source: null,
      rollback: null,
    };
    if (run.report_json !== null) {
      const parsed = parseJsonRecord(run.report_json);
      if (parsed !== null) reportRecord = parsed;
    }
    reportRecord["rollback"] = { at: ts, restored, archived, skipped };
    const report = memoryDreamReportSchema.parse(reportRecord);
    this.memoryStore.updateMemoryDreamRun(run.id, {
      report_json: JSON.stringify(report),
      rolled_back_at: ts,
    });
    const latest = this.memoryStore.getMemoryDreamRun(run.id) ?? {
      ...run,
      report_json: JSON.stringify(report),
      rolled_back_at: ts,
    };
    return this.dreamRunView(latest);
  }

  listJobs(filter?: MemoryJobsFilter): MemoryJob[] {
    const storeFilter: { status?: string; kind?: string; scopeId?: string; limit?: number } = {};
    if (filter?.kind !== undefined) storeFilter.kind = filter.kind;
    if (filter?.status !== undefined) storeFilter.status = filter.status;
    if (filter?.scope_id !== undefined) storeFilter.scopeId = filter.scope_id;
    if (filter?.limit !== undefined) storeFilter.limit = filter.limit;
    return this.memoryStore.listMemoryJobs(storeFilter).map((row) => this.jobView(row));
  }

  listDreams(scopeId: string, limit = 20): MemoryDreamRun[] {
    if (this.memoryStore.getMemoryScope(scopeId) === undefined) {
      throw new HttpError(ERROR_CODES.MEMORY_SCOPE_NOT_FOUND, loc(`记忆作用域不存在: ${scopeId}`, `Memory scope doesn't exist: ${scopeId}`));
    }
    return this.memoryStore.listMemoryDreamRuns(scopeId, limit).map((row) => this.dreamRunView(row));
  }

  getDream(dreamId: string): MemoryDreamRun {
    const run = this.memoryStore.getMemoryDreamRun(dreamId);
    if (run === undefined) {
      throw new HttpError(ERROR_CODES.MEMORY_NOT_FOUND, loc(`AutoDream 运行不存在: ${dreamId}`, `AutoDream run doesn't exist: ${dreamId}`));
    }
    return this.dreamRunView(run);
  }

  /** 启动恢复：租约过期的 running job 回 pending 或 failed；同步对应的未完成 dream run。 */
  recover(): void {
    const ts = this.now();
    const recovered = this.memoryStore.recoverStaleMemoryJobs(ts);
    for (const job of recovered) {
      if (job.kind !== "dream") continue;
      const run = this.memoryStore.findMemoryDreamRunByJobId(job.id);
      if (run === undefined) continue;
      if (job.status === "failed") {
        if (run.status === "pending" || run.status === "running") {
          this.memoryStore.updateMemoryDreamRun(run.id, {
            status: "failed",
            ended_at: ts,
            report_json: null,
          });
        }
      } else if (job.status === "pending") {
        if (run.status === "running" || run.status === "failed") {
          this.memoryStore.updateMemoryDreamRun(run.id, {
            status: "pending",
            ended_at: null,
          });
        }
      }
    }
  }

  // ---------- 视图 ----------

  private jobView(row: MemoryJobRow): MemoryJob {
    return memoryJobSchema.parse({
      id: row.id,
      kind: row.kind,
      scope_id: row.scope_id ?? null,
      mission_id: row.mission_id ?? null,
      agent_id: row.agent_id ?? null,
      cycle_id: row.cycle_id ?? null,
      status: row.status,
      idempotency_key: row.idempotency_key,
      attempts: Number(row.attempts),
      max_attempts: Number(row.max_attempts),
      budget_entry_id: row.budget_entry_id ?? null,
      result: parseJsonRecord(row.result_json),
      error: parseErrorText(row.error_json),
      created_at: row.created_at,
      updated_at: row.updated_at,
      started_at: row.started_at ?? null,
      ended_at: row.ended_at ?? null,
    });
  }

  private dreamRunView(row: MemoryDreamRunRow): MemoryDreamRun {
    let report: MemoryDreamReport | null = null;
    if (row.report_json !== null && row.report_json !== "") {
      const parsed: unknown = JSON.parse(row.report_json);
      report = memoryDreamReportSchema.parse(parsed);
    }
    return memoryDreamRunSchema.parse({
      id: row.id,
      scope_id: row.scope_id,
      job_id: row.job_id,
      status: row.status,
      report,
      created_at: row.created_at,
      started_at: row.started_at ?? null,
      ended_at: row.ended_at ?? null,
      rolled_back_at: row.rolled_back_at ?? null,
    });
  }
}

/** 后台 worker：定时调用 service.tick()，带重入保护与 unref 计时器。 */
export class MemoryAutomationWorker {
  private readonly service: MemoryAutomationService;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(options: { service: MemoryAutomationService; intervalMs?: number }) {
    this.service = options.service;
    this.intervalMs = options.intervalMs ?? 5000;
  }

  /** 启动定时器并返回停止函数（幂等；timer 尽量 unref 避免阻止进程退出）。 */
  start(): () => void {
    if (this.timer !== null) return () => this.stop();
    const timer = setInterval(() => {
      if (this.ticking) return;
      this.ticking = true;
      void this.service
        .tick()
        .catch(() => {})
        .finally(() => {
          this.ticking = false;
        });
    }, this.intervalMs);
    const maybe = timer as unknown as { unref?: () => void };
    if (typeof maybe.unref === "function") maybe.unref();
    this.timer = timer;
    return () => this.stop();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
