/**
 * B3 预算闸：全产品只有这一道，装在 runtime.postMessage 上。
 *
 * 旧世界的病很具体：五个模型调用入口只有团队任务事前过闸，使命池和
 * 团队池不连通——使命设 100 万硬上限，团队照样烧几千万，使命页还显示
 * 一切正常。这里的修法不是给每个入口各补一次检查（第六个入口出现时
 * 还会漏），而是让 postMessage 无条件过闸：归属从库里反查，池链
 * （订阅/全局 → 使命周期 → 团队 → 成员）在一个事务里逐层判、原子预留。
 *
 * 调用方可以先向同一道闸预留（团队任务要在建 attempt 之前就知道会不会
 * 被拦，记忆任务的可注入 runner 也未必走 runtime），然后把收据交给
 * postMessage 认领。认领不是免检：闸会复核收据还活着、只用一次、而且
 * 池子没在预留之后被调小。没带收据来的，闸当场自己预留。
 *
 * 说清做不到的：单次调用在第三方那头不可能精确截断。闸能保证的是
 * 「超限之后不再启动新调用」，加上运行中拿到 usage 事件就检查、超了
 * 就停这一轮；正在跑的那一次请求本身烧掉的量，收据会如实记
 * over_reserve，不承诺不可能的精确控制。
 */
import { randomUUID } from "node:crypto";
import {
  DEFAULT_ENTRY_RESERVE_TOKENS,
  DEFAULT_SOFT_RATIO,
  DEFAULT_TEAM_HARD_CAP_TOKENS,
  DEFAULT_UNKNOWN_RESERVE_TOKENS,
  ERROR_CODES,
  laneOfEntry,
  usageSemanticsOf,
  type BudgetDenial,
  type ModelCallEntry,
  type QuotaCallIdentity,
  type QuotaPool,
  type QuotaSupply,
} from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import {
  approvedIncreaseTokens,
  attributionOfSession,
  ensureMissionPeriod,
  ensureMissionPool,
  getReceipt,
  insertReceipt,
  listReceipts,
  missionIdOfTeam,
  periodWindow,
  receiptByAttempt,
  tagReceiptPool,
  updateReceipt,
  usageInScope,
  type ReceiptRow,
} from "./ledger.js";
import type { MergedUsage } from "./usage.js";
import { localized } from "../locale.js";
import { loc } from "@nexuscore/contracts";

/** 调用上下文。字段全可选：缺的归属闸会从会话反查，缺的估算按入口保守给。 */
export interface ModelCallContext {
  entry?: ModelCallEntry;
  /** 已向本闸预留的收据；postMessage 认领它而不是再预留一遍。 */
  receiptId?: string;
  estimatedTokens?: number;
  teamId?: string | null;
  memberId?: string | null;
  taskId?: string | null;
  attemptId?: string | null;
  missionId?: string | null;
  agentId?: string | null;
  cycleId?: string | null;
  memoryJobId?: string | null;
  /** 接缝3：后台记忆写到哪个作用域（C7 绑定算的），收据上留痕，账能按作用域查。 */
  memoryScopeId?: string | null;
  actorKind?: ReceiptRow["actor_kind"];
  instanceId?: string | null;
  providerId?: string | null;
  /** 会话还没建时（记忆自动化预留）先报执行器，认领时再绑会话。 */
  harness?: string | null;
  model?: string | null;
  /**
   * C10：记忆 canary 自己的回合。严格闸对它放行——不然没证明的家
   * 永远没机会证明。HTTP 路由不传 context，这个旗只有服务端内部能设。
   */
  takeoverCanary?: boolean;
}

export interface SoftLimitNotice {
  poolKind: BudgetDenial["pool_kind"];
  poolId: string;
  poolName: string;
  teamId: string | null;
  missionId: string | null;
  usedTokens: number;
  reservedTokens: number;
  softLimitTokens: number;
  hardLimitTokens: number | null;
}

export interface BudgetGateHooks {
  onSoftLimit?: (notice: SoftLimitNotice) => void;
  onMissionBlocked?: (missionId: string, denial: BudgetDenial) => void;
  onMissionResumed?: (missionId: string) => void;
}

export type AdmitResult =
  | { ok: true; receipt: ReceiptRow; softCrossed: SoftLimitNotice[] }
  | { ok: false; denial: BudgetDenial };

/** 闸拒绝的 HTTP 形态：409 + 结构化 denial，界面直接显示被哪道池拦下。 */
export class BudgetExceededError extends HttpError {
  constructor(readonly denial: BudgetDenial) {
    super(ERROR_CODES.BUDGET_EXCEEDED, denial.message, localized(loc("追加预算、等窗口重置，或改小这次调用", "Add budget, wait for the window to reset, or make this call smaller")), {
      denial: denial as unknown as Record<string, unknown>,
    });
    this.name = "BudgetExceededError";
  }
}

interface PoolCheck {
  kind: BudgetDenial["pool_kind"];
  id: string;
  name: string;
  windowKind: string | null;
  hard: number | null;
  soft: number | null;
  used: number;
  reserved: number;
  interactiveReserve: number;
  resetsAt: string | null;
  cost?: { limitMicros: number; usedMicros: number; estimatedMicros: number };
}

const GLOBAL_RESERVE_KV = "budget.global_interactive_reserve_tokens";

/**
 * 默认供给：只有全局兜底池（resource_pools 里 scope=global 的那行，
 * 以前只被查询、从未被创建，现在有配置路由了）。订阅账号和供应商池
 * 归 A4——他们实现 QuotaSupply 注入进来，闸这边不用改。
 */
export class GlobalPoolSupply implements QuotaSupply {
  constructor(private readonly store: Store) {}

  poolsForCall(_identity: QuotaCallIdentity, nowIso: string): QuotaPool[] {
    const row = this.store
      .listResourcePools({ scope: "global" })
      .find((pool) => pool.metric === "tokens");
    if (row === undefined) return [];
    const win = periodWindow(row.period, nowIso);
    const reserveRaw = Number(this.store.getKv(GLOBAL_RESERVE_KV) ?? "0");
    return [
      {
        id: row.id,
        kind: "global",
        name: row.name,
        provider_id: null,
        account_label: null,
        windows: [
          {
            kind: row.period,
            window_start: win.start,
            window_end: win.end,
            hard_limit_tokens: row.hard_limit,
            soft_limit_tokens:
              row.hard_limit !== null ? Math.floor(row.hard_limit * DEFAULT_SOFT_RATIO) : null,
            interactive_reserve_tokens:
              Number.isFinite(reserveRaw) && reserveRaw > 0 ? Math.trunc(reserveRaw) : 0,
            external_used_tokens: 0,
            external_used_source: "none",
          },
        ],
        hard_limit_cost_micros: null,
        cost_currency: null,
        subscription_usage: null,
      },
    ];
  }
}

export function setGlobalInteractiveReserve(store: Store, tokens: number, nowIso: string): void {
  store.setKv(GLOBAL_RESERVE_KV, String(Math.max(0, Math.trunc(tokens))), nowIso);
}

export class BudgetGate {
  private hooks: BudgetGateHooks = {};
  private readonly supply: QuotaSupply;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(
    private readonly store: Store,
    options: { supply?: QuotaSupply; now?: () => string; newId?: () => string } = {},
  ) {
    this.supply = options.supply ?? new GlobalPoolSupply(store);
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
  }

  /** 服务都建好之后再绑事件出口，避免构造循环。 */
  bindHooks(hooks: BudgetGateHooks): void {
    const previous = this.hooks;
    this.hooks = {
      onSoftLimit: (n) => { previous.onSoftLimit?.(n); hooks.onSoftLimit?.(n); },
      onMissionBlocked: (id, d) => { previous.onMissionBlocked?.(id, d); hooks.onMissionBlocked?.(id, d); },
      onMissionResumed: (id) => { previous.onMissionResumed?.(id); hooks.onMissionResumed?.(id); },
    };
  }

  /* ───────────────────────── 准入 ───────────────────────── */

  /**
   * 原子预留：池链检查和收据落库在同一个 SQLite 事务里。两个团队共用
   * 一个池并发预留，第二个看到的一定是第一个已提交的预留——DatabaseSync
   * 是同步的，事务里没有 await，这就是这里的原子性来源，别往里塞异步。
   */
  admit(sessionId: string | null, context: ModelCallContext = {}): AdmitResult {
    if (context.receiptId !== undefined) {
      const adopted = this.adopt(sessionId, context);
      if (adopted !== null) return adopted;
    }
    // 同一 attempt 重复预留（worker 重跑 tick 之类）：认领已有收据，不双记。
    if (context.attemptId) {
      const existing = receiptByAttempt(this.store, context.attemptId);
      if (existing !== undefined && existing.status === "reserved") {
        const adopted = this.adopt(sessionId, { ...context, receiptId: existing.id });
        if (adopted !== null) return adopted;
      }
      if (existing !== undefined && existing.status !== "reserved") {
        // attempt 已经核销过还想再跑：那是新 attempt 的事，不许复活旧收据。
        return {
          ok: false,
          denial: {
            pool_kind: "team",
            pool_id: existing.team_id ?? "",
            pool_name: localized(loc("预算账本", "Budget ledger")),
            window_kind: null,
            reason: "hard_limit",
            requested_tokens: 0,
            available_tokens: 0,
            hard_limit_tokens: null,
            resets_at: null,
            message: localized(loc("这个 attempt 已经核销过，重试请建新 attempt", "This attempt was already settled; create a new attempt to retry")),
          },
        };
      }
    }

    const resolved = this.resolve(sessionId, context);
    const estimate = this.estimateFor(resolved, context);
    const result = this.store.transaction<AdmitResult>(() => {
      const checks = this.poolChecks(resolved);
      const denial = this.firstDenial(checks, estimate, resolved.lane);
      if (denial !== null) return { ok: false, denial };
      const receipt = this.insertReceiptRow(resolved, estimate);
      return { ok: true, receipt, softCrossed: this.softCrossed(checks, estimate, resolved) };
    });
    this.afterAdmit(result, resolved.missionId);
    return result;
  }

  /** 只读预检（派单推荐用）：问同一道闸，不落收据。推荐面不许另算一本账。 */
  preview(sessionId: string | null, context: ModelCallContext = {}): BudgetDenial | null {
    const resolved = this.resolve(sessionId, context);
    return this.firstDenial(this.poolChecks(resolved), this.estimateFor(resolved, context), resolved.lane);
  }

  /** 认领预留收据：还活着、没被用过、池子没被调小到装不下它。 */
  private adopt(sessionId: string | null, context: ModelCallContext): AdmitResult | null {
    const receipt = getReceipt(this.store, context.receiptId as string);
    if (receipt === undefined) return null;
    if (receipt.status !== "reserved" || receipt.turn_id !== null) {
      // 收据已核销或已经绑了轮次：不许拿旧预留再跑一次调用。
      return {
        ok: false,
        denial: {
          pool_kind: "mission",
          pool_id: receipt.mission_id ?? "",
          pool_name: localized(loc("预算账本", "Budget ledger")),
          window_kind: null,
          reason: "hard_limit",
          requested_tokens: receipt.reserved_tokens,
          available_tokens: 0,
          hard_limit_tokens: null,
          resets_at: null,
          message: localized(loc("预算预留已经用过了，这次调用需要重新预留", "The budget reservation was already used, so this call needs a fresh reservation")),
        },
      };
    }
    const result = this.store.transaction<AdmitResult>(() => {
      const resolved = this.resolve(sessionId ?? receipt.session_id, {
        entry: receipt.entry as ModelCallEntry,
        teamId: receipt.team_id,
        memberId: receipt.member_id,
        taskId: receipt.task_id,
        attemptId: receipt.attempt_id,
        missionId: receipt.mission_id,
        agentId: receipt.agent_id,
        cycleId: receipt.cycle_id,
        memoryJobId: receipt.memory_job_id,
        memoryScopeId: context.memoryScopeId ?? receipt.memory_scope_id,
        instanceId: context.instanceId ?? receipt.instance_id,
        providerId: context.providerId ?? receipt.provider_id,
        harness: receipt.harness,
        model: receipt.model_requested,
      });
      // 排除自己再判一遍：预留之后用户把上限调小了，这次调用照样拦。
      const checks = this.poolChecks(resolved, receipt.id);
      const denial = this.firstDenial(checks, receipt.reserved_tokens, receipt.lane);
      if (denial !== null) {
        this.releaseInTransaction(receipt, "denied_on_adopt");
        return { ok: false, denial };
      }
      if (sessionId !== null && receipt.session_id === null) {
        const session = this.store.getSession(sessionId);
        updateReceipt(this.store, receipt.id, {
          session_id: sessionId,
          harness: receipt.harness ?? session?.harness ?? null,
          harness_slot: session?.harness_slot ?? receipt.harness_slot,
          harness_profile: session?.harness_profile ?? receipt.harness_profile,
          model_requested: receipt.model_requested ?? session?.model ?? null,
          instance_id: context.instanceId ?? receipt.instance_id,
          provider_id: context.providerId ?? receipt.provider_id,
          memory_scope_id: context.memoryScopeId ?? receipt.memory_scope_id,
          updated_at: this.now(),
        });
      }
      return {
        ok: true,
        receipt: getReceipt(this.store, receipt.id) ?? receipt,
        softCrossed: [],
      };
    });
    this.afterAdmit(result, receipt.mission_id);
    return result;
  }

  private afterAdmit(result: AdmitResult, missionId: string | null): void {
    if (result.ok) {
      for (const notice of result.softCrossed) this.hooks.onSoftLimit?.(notice);
    } else if (missionId !== null) {
      this.hooks.onMissionBlocked?.(missionId, result.denial);
    }
  }

  /** 把收据绑到轮次上。turn_id 唯一约束兜底：一轮一张收据。 */
  bindTurn(receiptId: string, turnId: string): void {
    updateReceipt(this.store, receiptId, { turn_id: turnId, updated_at: this.now() });
    const projection = this.store.getBudgetReservation(receiptId);
    if (projection !== undefined) {
      this.store.updateBudgetReservation(receiptId, { turn_id: turnId, updated_at: this.now() });
    }
  }

  /* ───────────────────────── 核销 ───────────────────────── */

  /**
   * 核销。幂等：重复结算、worker 和 runtime 都想结算同一张收据，
   * 先到的算数，后到的拿到已有结果。
   * 有计量按计量（部分的就标 partial，数字是下限）；真调用了但没计量，
   * 按预留额保守结算并标 unknown——未知不记零，消息轮次也不例外（B2-3）。
   */
  settle(
    receiptId: string,
    input: {
      merged?: MergedUsage | null;
      tokens?: number | null;
      source?: string;
      outcome?: string;
      toolCalls?: number | null;
      modelActual?: string | null;
      diagnostics?: unknown;
    } = {},
  ): ReceiptRow | undefined {
    return this.store.transaction(() => {
      const receipt = getReceipt(this.store, receiptId);
      if (receipt === undefined || receipt.status !== "reserved") return receipt;
      const ts = this.now();
      const merged = input.merged?.seen ? input.merged : null;
      const tokens =
        merged?.total_tokens ??
        (input.tokens !== undefined && input.tokens !== null && Number.isFinite(input.tokens) && input.tokens >= 0
          ? Math.trunc(input.tokens)
          : null);
      const settled = tokens ?? receipt.reserved_tokens;
      const source = merged?.usage_source ?? (tokens !== null ? (input.source ?? "unknown") : "unknown");
      const cost = this.costFor(receipt, merged);
      updateReceipt(this.store, receiptId, {
        status: "settled",
        settled_tokens: settled,
        ...(merged
          ? {
              input_tokens: merged.components.input_tokens,
              cache_read_tokens: merged.components.cache_read_tokens,
              cache_write_tokens: merged.components.cache_write_tokens,
              output_tokens: merged.components.output_tokens,
              reasoning_tokens: merged.components.reasoning_tokens,
              total_tokens: merged.total_tokens,
              total_source: merged.total_source,
              partial: merged.partial ? 1 : 0,
            }
          : { total_tokens: tokens, total_source: tokens !== null ? "provider" : "unknown" }),
        usage_source: source,
        cost_micros: cost?.micros ?? null,
        cost_currency: cost?.currency ?? null,
        pricing_version: cost?.version ?? null,
        tool_calls: input.toolCalls ?? receipt.tool_calls,
        model_actual: input.modelActual ?? receipt.model_actual,
        outcome: input.outcome ?? receipt.outcome,
        diagnostics_json: input.diagnostics === undefined ? receipt.diagnostics_json : JSON.stringify(input.diagnostics),
        updated_at: ts,
        settled_at: ts,
      });
      this.syncProjections(receiptId, "settled", settled, source, ts);
      return getReceipt(this.store, receiptId);
    });
  }

  /** 没真调用就取消/失败（未登录预检、会话忙之类）：释放预留，不计量。 */
  release(receiptId: string, outcome = "released", diagnostics?: unknown): ReceiptRow | undefined {
    return this.store.transaction(() => {
      const receipt = getReceipt(this.store, receiptId);
      if (receipt === undefined || receipt.status !== "reserved") return receipt;
      this.releaseInTransaction(receipt, outcome, diagnostics);
      return getReceipt(this.store, receiptId);
    });
  }

  private releaseInTransaction(receipt: ReceiptRow, outcome: string, diagnostics?: unknown): void {
    const ts = this.now();
    updateReceipt(this.store, receipt.id, {
      status: "released",
      settled_tokens: 0,
      outcome,
      diagnostics_json: diagnostics === undefined ? receipt.diagnostics_json : JSON.stringify(diagnostics),
      updated_at: ts,
      settled_at: ts,
    });
    this.syncProjections(receipt.id, "released", 0, receipt.usage_source, ts);
  }

  /**
   * 运行中检查：已计量部分加上池子其它用量，超了硬上限就报出来，
   * runtime 据此停这一轮（B3-2：超限不能只暂停团队、让在跑的成员继续烧）。
   */
  checkInFlight(receiptId: string, merged: MergedUsage): BudgetDenial | null {
    if (!merged.seen || merged.total_tokens === null) return null;
    const receipt = getReceipt(this.store, receiptId);
    if (receipt === undefined || receipt.status !== "reserved") return null;
    const resolved = this.resolve(receipt.session_id, {
      entry: receipt.entry as ModelCallEntry,
      teamId: receipt.team_id,
      memberId: receipt.member_id,
      taskId: receipt.task_id,
      attemptId: receipt.attempt_id,
      missionId: receipt.mission_id,
      agentId: receipt.agent_id,
      cycleId: receipt.cycle_id,
      memoryJobId: receipt.memory_job_id,
      instanceId: receipt.instance_id,
      providerId: receipt.provider_id,
      harness: receipt.harness,
      model: receipt.model_requested,
    });
    const checks = this.poolChecks(resolved, receipt.id);
    for (const check of checks) {
      if (check.hard === null) continue;
      if (check.used + check.reserved + merged.total_tokens > check.hard) {
        return this.denialOf(check, merged.total_tokens, "hard_limit",
          localized(loc(`运行中用量 ${merged.total_tokens} 已超过${check.name}硬上限（上限 ${check.hard}，其它已用加预留 ${check.used + check.reserved}），这一轮停在这里`, `Usage during the run (${merged.total_tokens}) exceeded the ${check.name} hard limit (limit ${check.hard}, other used plus reserved ${check.used + check.reserved}), so this turn stops here`)));
      }
    }
    return null;
  }

  /**
   * 启动恢复（B3-4/B3-6）：扫全量残留预留，不只扫 500 条。
   * 轮次/attempt 已落终态的按已有计量核销（没计量按预留额 unknown），
   * 压根没启动轮次的释放。记忆任务的预留同理：租约重跑会建新收据，
   * 旧的不能永久占着额度。
   */
  recoverAll(): { settled: number; released: number } {
    let settled = 0;
    let released = 0;
    for (const receipt of listReceipts(this.store, { status: "reserved", limit: 100_000 })) {
      const turn = receipt.turn_id ? this.store.getTurn(receipt.turn_id) : undefined;
      const attempt = receipt.attempt_id ? this.store.getTeamAttempt(receipt.attempt_id) : undefined;
      const turnDone = turn !== undefined && turn.status !== "running";
      const attemptDone =
        attempt !== undefined &&
        ["succeeded", "failed", "cancelled", "interrupted", "unknown"].includes(attempt.status);
      if (turnDone || attemptDone) {
        const usageJson = turn?.usage_json ?? attempt?.usage_json ?? null;
        const tokens = usageJson === null ? null : safeTotal(usageJson);
        this.settle(receipt.id, {
          tokens,
          source: tokens !== null ? "provider" : "unknown",
          outcome: "recovered",
        });
        settled += 1;
      } else if (turn === undefined && attempt === undefined) {
        this.release(receipt.id, "recovered_unstarted");
        released += 1;
      } else {
        // 轮次还标 running 说明恢复顺序错了（runtime.recover 应先跑）；保守核销。
        this.settle(receipt.id, { tokens: null, outcome: "recovered_interrupted" });
        settled += 1;
      }
    }
    return { settled, released };
  }

  /* ───────────────────────── 内部：归属与池链 ───────────────────────── */

  private resolve(sessionId: string | null, context: ModelCallContext) {
    const session = sessionId !== null ? this.store.getSession(sessionId) : undefined;
    const inferred = sessionId !== null ? attributionOfSession(this.store, sessionId) : null;
    // B5：lead 就是父会话本人。用户跟它闲聊（interactive、调用方没带
    // 团队上下文）不算团队的账，团队预算烧完也不能把聊天锁了；worker
    // 派的团队消息/任务都明带 teamId，照常进团队池。
    const interactiveLeadChat =
      context.teamId === undefined &&
      (context.entry === undefined || context.entry === "interactive") &&
      inferred?.memberRole === "lead" &&
      sessionId !== null &&
      this.store.currentTeamMemberForSession(sessionId)?.parent_session_id === sessionId;
    // 使命规划也别因为 lead 现在是成员行就进团队池：它进使命池，
    // 团队预算烧完不该锁死主控规划。团队消息/任务都明带 teamId。
    const noInferredTeam = interactiveLeadChat || context.entry === "mission_planning";
    const teamId = context.teamId ?? (noInferredTeam ? null : (inferred?.teamId ?? null));
    const memberId = context.memberId ?? (noInferredTeam ? null : (inferred?.memberId ?? null));
    // B11 接缝5：使命 lead 本人是 user_chat，用户跟它日常说话
    // （interactive、没带使命上下文）不算使命的账，使命预算烧完
    // 也不能把聊天锁了；规划/任务/审查都明带 missionId。还没建队
    // 时它不是团队成员，所以除了 interactiveLeadChat 还要认
    // 「user_chat + lead binding」。
    const leadChatInteractive =
      context.missionId === undefined &&
      (context.entry === undefined || context.entry === "interactive") &&
      (interactiveLeadChat ||
        ((session?.kind ?? "user_chat") === "user_chat" &&
          session?.mission_id != null &&
          sessionId !== null &&
          this.store.db
            .prepare(
              `SELECT 1 FROM agent_bindings b JOIN agents a ON a.id = b.agent_id
                WHERE b.session_id = ? AND b.status = 'active' AND a.role = 'lead' LIMIT 1`,
            )
            .get(sessionId) !== undefined));
    let missionId = context.missionId ?? (leadChatInteractive ? null : inferred?.missionId ?? null);
    if (missionId === null && teamId !== null) missionId = missionIdOfTeam(this.store, teamId);
    // C7：后台判据看 sessions.kind 字段，不看标题——用户起名「NexusMemory 笔记」
    // 的普通会话不能被塞进后台车道（B 线写的时候字段还不存在，合并时对齐）。
    const entry: ModelCallEntry =
      context.entry ??
      (inferred?.reviewMissionId
        ? "review"
        : (session?.kind ?? "user_chat") === "internal"
          ? "background_memory"
          : "interactive");
    const actorKind =
      context.actorKind ??
      (entry === "background_memory"
        ? "background"
        : entry === "review"
          ? "reviewer"
          : entry === "mission_planning" || inferred?.memberRole === "lead"
            ? "lead"
            : memberId !== null
              ? "team_member"
              : "user_session");
    return {
      sessionId,
      session,
      entry,
      lane: laneOfEntry(entry),
      teamId,
      memberId,
      missionId,
      taskId: context.taskId ?? null,
      attemptId: context.attemptId ?? null,
      agentId: context.agentId ?? null,
      cycleId: context.cycleId ?? null,
      memoryJobId: context.memoryJobId ?? null,
      memoryScopeId: context.memoryScopeId ?? null,
      actorKind,
      harness: context.harness ?? session?.harness ?? null,
      harnessSlot: session?.harness_slot ?? null,
      harnessProfile: session?.harness_profile ?? null,
      model: context.model ?? session?.model ?? null,
      instanceId: context.instanceId ?? null,
      providerId: context.providerId ?? null,
    };
  }

  private estimateFor(
    resolved: ReturnType<BudgetGate["resolve"]>,
    context: ModelCallContext,
  ): number {
    if (
      context.estimatedTokens !== undefined &&
      Number.isFinite(context.estimatedTokens) &&
      context.estimatedTokens > 0
    ) {
      return Math.max(1, Math.ceil(context.estimatedTokens));
    }
    if (resolved.entry === "team_task" && resolved.teamId !== null) {
      const base = this.store.getTeamBudget(resolved.teamId)?.unknown_reserve_tokens ??
        DEFAULT_UNKNOWN_RESERVE_TOKENS;
      // B12：任务有配额时预留不许超过配额本身，不然小配额任务
      // 第一轮就被自己的预留估算拦死，配额反而成了摆设。
      const cap = resolved.taskId === null ? null : this.store.getTeamTask(resolved.taskId)?.budget_tokens ?? null;
      return cap === null ? base : Math.min(base, cap);
    }
    return DEFAULT_ENTRY_RESERVE_TOKENS[resolved.entry];
  }

  private identityOf(resolved: ReturnType<BudgetGate["resolve"]>): QuotaCallIdentity {
    return {
      harness: resolved.harness,
      harness_slot: resolved.harnessSlot,
      harness_profile: resolved.harnessProfile,
      model: resolved.model,
      instance_id: resolved.instanceId,
      provider_id: resolved.providerId,
    };
  }

  /** 池链：订阅/全局（供给方）→ 使命周期 → 团队 → 成员。顺序就是报错时先说谁。 */
  private poolChecks(
    resolved: ReturnType<BudgetGate["resolve"]>,
    excludeReceiptId?: string,
  ): PoolCheck[] {
    const checks: PoolCheck[] = [];
    const nowIso = this.now();
    const pools = this.supply.poolsForCall(this.identityOf(resolved), nowIso);
    resolvedPools.set(resolved, pools);
    for (const pool of pools) {
      for (const window of pool.windows) {
        const usage = usageInScope(this.store, {
          pool: { id: pool.id, windowStart: window.window_start, windowEnd: window.window_end },
          ...(excludeReceiptId !== undefined ? { excludeReceiptId } : {}),
          legacy: pool.kind === "global" ? "global" : null,
        });
        const check: PoolCheck = {
          kind: "quota_pool",
          id: pool.id,
          name: pool.name,
          windowKind: window.kind,
          hard: window.hard_limit_tokens,
          soft: window.soft_limit_tokens,
          used: usage.used + window.external_used_tokens,
          reserved: usage.reserved,
          interactiveReserve: window.interactive_reserve_tokens,
          resetsAt: window.window_end.startsWith("9999") ? null : window.window_end,
        };
        if (pool.hard_limit_cost_micros !== null && usage.costMicros !== null) {
          check.cost = {
            limitMicros: pool.hard_limit_cost_micros,
            usedMicros: usage.costMicros,
            estimatedMicros: 0,
          };
        }
        checks.push(check);
      }
    }

    if (resolved.missionId !== null) {
      const mission = this.store.getMission(resolved.missionId);
      if (mission !== undefined) {
        const pool = ensureMissionPool(this.store, mission, this.now, this.newId);
        const period = ensureMissionPeriod(this.store, mission, pool, this.now, this.newId, (id) =>
          this.hooks.onMissionResumed?.(id),
        );
        resolvedPeriods.set(resolved, period.id);
        const usage = usageInScope(this.store, {
          missionId: resolved.missionId,
          missionPeriodId: period.id,
          ...(excludeReceiptId !== undefined ? { excludeReceiptId } : {}),
          legacy: "mission",
        });
        const extra = approvedIncreaseTokens(this.store, period.id);
        checks.push({
          kind: "mission",
          id: resolved.missionId,
          name: localized(loc("使命预算", "Mission budget")),
          windowKind: pool.period,
          hard: period.hard_limit_tokens === null ? null : period.hard_limit_tokens + extra,
          soft:
            period.hard_limit_tokens === null
              ? null
              : Math.floor((period.hard_limit_tokens + extra) * DEFAULT_SOFT_RATIO),
          used: usage.used,
          reserved: usage.reserved,
          interactiveReserve: 0,
          resetsAt: period.period_end.startsWith("9999") ? null : period.period_end,
        });
      }
    }

    if (resolved.teamId !== null) {
      const row = this.store.getTeamBudget(resolved.teamId);
      const hard = row ? row.hard_cap_tokens : DEFAULT_TEAM_HARD_CAP_TOKENS;
      const period = row?.period ?? "none";
      const win = period === "none" ? null : periodWindow(period, nowIso);
      const usage = usageInScope(this.store, {
        teamId: resolved.teamId,
        ...(win ? { from: win.start, to: win.end } : {}),
        ...(excludeReceiptId !== undefined ? { excludeReceiptId } : {}),
        legacy: "team",
      });
      checks.push({
        kind: "team",
        id: resolved.teamId,
        name: localized(loc("团队预算", "Team budget")),
        windowKind: period,
        hard,
        soft: row?.soft_cap_tokens ?? (hard !== null ? Math.floor(hard * DEFAULT_SOFT_RATIO) : null),
        used: usage.used,
        reserved: usage.reserved,
        interactiveReserve: 0,
        resetsAt: win?.end ?? null,
      });
      if (resolved.memberId !== null) {
        const cap = this.store.getTeamMemberBudget(resolved.memberId)?.hard_cap_tokens ?? null;
        if (cap !== null) {
          const memberUsage = usageInScope(this.store, {
            teamId: resolved.teamId,
            memberId: resolved.memberId,
            ...(win ? { from: win.start, to: win.end } : {}),
            ...(excludeReceiptId !== undefined ? { excludeReceiptId } : {}),
            legacy: "team",
          });
          const member = this.store.getTeamMember(resolved.memberId);
          checks.push({
            kind: "member",
            id: resolved.memberId,
            name: localized(loc(`成员 ${member?.name ?? resolved.memberId} 的预算`, `Member ${member?.name ?? resolved.memberId}'s budget`)),
            windowKind: period,
            hard: cap,
            soft: Math.floor(cap * DEFAULT_SOFT_RATIO),
            used: memberUsage.used,
            reserved: memberUsage.reserved,
            interactiveReserve: 0,
            resetsAt: win?.end ?? null,
          });
        }
      }
    }
    // B12：lead 分配的任务配额是硬的。以前「主 Agent 在周期额度内
    // 自由分配」没有可分配的东西，任务烧多少全看运气；现在配额
    // 写在任务上，唯一闸按账本里这个任务的收据真拦。
    if (resolved.taskId !== null) {
      const task = this.store.getTeamTask(resolved.taskId);
      const cap = task?.budget_tokens ?? null;
      if (cap !== null) {
        const taskUsage = usageInScope(this.store, {
          taskId: resolved.taskId,
          ...(excludeReceiptId !== undefined ? { excludeReceiptId } : {}),
        });
        checks.push({
          kind: "task",
          id: resolved.taskId,
          name: localized(loc(`任务「${task?.title ?? resolved.taskId}」的配额`, `The quota for task “${task?.title ?? resolved.taskId}”`)),
          windowKind: "task",
          hard: cap,
          soft: Math.floor(cap * DEFAULT_SOFT_RATIO),
          used: taskUsage.used,
          reserved: taskUsage.reserved,
          interactiveReserve: 0,
          resetsAt: null,
        });
      }
    }
    return checks;
  }

  private firstDenial(checks: PoolCheck[], estimate: number, lane: string): BudgetDenial | null {
    for (const check of checks) {
      if (check.cost !== undefined && check.cost.usedMicros >= check.cost.limitMicros) {
        return this.denialOf(check, estimate, "cost_limit",
          localized(loc(`${check.name}费用已达上限，不再启动新调用`, `The ${check.name} cost reached its limit, so no new calls start`)));
      }
      if (check.hard === null) continue;
      const total = check.used + check.reserved + estimate;
      if (total > check.hard) {
        return this.denialOf(check, estimate, "hard_limit",
          localized(loc(`预计预留 ${estimate} 后超过${check.name}硬上限（上限 ${check.hard}，已用 ${check.used}，已预留 ${check.reserved}，剩余 ${Math.max(0, check.hard - check.used - check.reserved)}）`, `Reserving an estimated ${estimate} would exceed the ${check.name} hard limit (limit ${check.hard}, used ${check.used}, reserved ${check.reserved}, remaining ${Math.max(0, check.hard - check.used - check.reserved)})`)));
      }
      if (lane === "background" && check.interactiveReserve > 0 && total > check.hard - check.interactiveReserve) {
        return this.denialOf(check, estimate, "interactive_reserve",
          localized(loc(`后台调用不能碰交互保留区：${check.name}最后 ${check.interactiveReserve} token 是留给用户本人的（已用加预留 ${check.used + check.reserved}，上限 ${check.hard}）`, `Background calls can't touch the interactive reserve: the last ${check.interactiveReserve} tokens of ${check.name} belong to you personally (used plus reserved ${check.used + check.reserved}, limit ${check.hard})`)));
      }
    }
    return null;
  }

  private denialOf(
    check: PoolCheck,
    requested: number,
    reason: BudgetDenial["reason"],
    message: string,
  ): BudgetDenial {
    return {
      pool_kind: check.kind,
      pool_id: check.id,
      pool_name: check.name,
      window_kind: check.windowKind,
      reason,
      requested_tokens: requested,
      available_tokens:
        check.hard === null ? 0 : Math.max(0, check.hard - check.used - check.reserved),
      hard_limit_tokens: check.hard,
      resets_at: check.resetsAt,
      message,
    };
  }

  private softCrossed(
    checks: PoolCheck[],
    estimate: number,
    resolved: ReturnType<BudgetGate["resolve"]>,
  ): SoftLimitNotice[] {
    const notices: SoftLimitNotice[] = [];
    for (const check of checks) {
      if (check.soft === null) continue;
      const before = check.used + check.reserved;
      if (before < check.soft && before + estimate >= check.soft) {
        notices.push({
          poolKind: check.kind,
          poolId: check.id,
          poolName: check.name,
          teamId: resolved.teamId,
          missionId: resolved.missionId,
          usedTokens: check.used,
          reservedTokens: check.reserved + estimate,
          softLimitTokens: check.soft,
          hardLimitTokens: check.hard,
        });
      }
    }
    return notices;
  }

  private insertReceiptRow(
    resolved: ReturnType<BudgetGate["resolve"]>,
    estimate: number,
  ): ReceiptRow {
    const ts = this.now();
    const id = this.newId();
    const periodId = resolvedPeriods.get(resolved) ?? null;
    const row: ReceiptRow = {
      id,
      entry: resolved.entry,
      lane: resolved.lane,
      status: "reserved",
      session_id: resolved.sessionId,
      turn_id: null,
      team_id: resolved.teamId,
      member_id: resolved.memberId,
      task_id: resolved.taskId,
      attempt_id: resolved.attemptId,
      mission_id: resolved.missionId,
      mission_period_id: periodId,
      agent_id: resolved.agentId,
      cycle_id: resolved.cycleId,
      memory_job_id: resolved.memoryJobId,
      memory_scope_id: resolved.memoryScopeId,
      actor_kind: resolved.actorKind,
      harness: resolved.harness,
      harness_slot: resolved.harnessSlot,
      harness_profile: resolved.harnessProfile,
      model_requested: resolved.model,
      model_actual: null,
      instance_id: resolved.instanceId,
      provider_id: resolved.providerId,
      // 有效配置快照：改了配置之后旧收据仍显示当时跑的是什么。
      config_snapshot_json: JSON.stringify({
        harness: resolved.harness,
        harness_slot: resolved.harnessSlot,
        harness_profile: resolved.harnessProfile,
        model: resolved.model,
        effort: resolved.session?.effort ?? null,
        permission_mode: resolved.session?.permission_mode ?? null,
        workspace_path: resolved.session?.workspace_path ?? null,
        instance_id: resolved.instanceId,
        provider_id: resolved.providerId,
        taken_at: ts,
      }),
      reserved_tokens: estimate,
      settled_tokens: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      output_tokens: null,
      reasoning_tokens: null,
      total_tokens: null,
      total_source: "unknown",
      usage_source: "unknown",
      partial: 0,
      cost_micros: null,
      cost_currency: null,
      pricing_version: null,
      tool_calls: null,
      outcome: null,
      denial_json: null,
      diagnostics_json: null,
      created_at: ts,
      updated_at: ts,
      settled_at: null,
    };
    insertReceipt(this.store, row);
    for (const pool of resolvedPools.get(resolved) ?? []) {
      for (const window of pool.windows) {
        tagReceiptPool(this.store, id, pool.id, window.kind, window.window_start, window.window_end);
      }
    }
    // 兼容投影（同 id，永不计数）：旧路由和旧测试读的还是那两张表。
    if (resolved.teamId !== null && resolved.memberId !== null) {
      this.store.insertBudgetReservation({
        id,
        team_id: resolved.teamId,
        member_id: resolved.memberId,
        task_id: resolved.taskId,
        attempt_id: resolved.attemptId,
        turn_id: null,
        reserved_tokens: estimate,
        settled_tokens: null,
        status: "reserved",
        created_at: ts,
        updated_at: ts,
      });
    }
    if (resolved.missionId !== null) {
      this.store.insertMissionUsageLedgerEntry({
        id,
        mission_id: resolved.missionId,
        period_id: periodId,
        agent_id: resolved.agentId,
        cycle_id: resolved.cycleId,
        task_id: resolved.taskId,
        metric: "tokens",
        kind: "reserve",
        reserved_amount: estimate,
        settled_amount: null,
        source: "unknown",
        status: "reserved",
        created_at: ts,
        updated_at: ts,
      });
    }
    return row;
  }

  private syncProjections(
    receiptId: string,
    status: string,
    settled: number,
    source: string,
    ts: string,
  ): void {
    if (this.store.getBudgetReservation(receiptId) !== undefined) {
      this.store.updateBudgetReservation(receiptId, {
        status,
        settled_tokens: settled,
        updated_at: ts,
      });
    }
    if (this.store.getMissionUsageLedgerEntry(receiptId) !== undefined) {
      this.store.updateMissionUsageLedgerEntry(receiptId, {
        status,
        settled_amount: settled,
        source: ["provider", "estimate", "simulated"].includes(source) ? source : "unknown",
        updated_at: ts,
      });
    }
  }

  /** 费用只在供给方给了可信价格、且分量真有数时才算。没价格就留空，不内置过期价格表。 */
  private costFor(
    receipt: ReceiptRow,
    merged: MergedUsage | null,
  ): { micros: number; currency: string; version: string } | null {
    if (merged === null || this.supply.pricingFor === undefined) return null;
    const pricing = this.supply.pricingFor({
      harness: receipt.harness,
      harness_slot: receipt.harness_slot,
      harness_profile: receipt.harness_profile,
      model: receipt.model_actual ?? receipt.model_requested,
      instance_id: receipt.instance_id,
      provider_id: receipt.provider_id,
    });
    if (pricing === null) return null;
    const c = merged.components;
    if (c.input_tokens === null && c.output_tokens === null) return null;
    const per = (tokens: number | null, price: number | null) =>
      tokens === null || price === null ? 0 : (tokens * price) / 1_000_000;
    // input 含缓存的家，先把缓存读扣出来再按各自单价算，不双收。
    const billableInput =
      usageSemanticsOf(receipt.harness).input_includes_cache === true && c.input_tokens !== null
        ? Math.max(0, c.input_tokens - (c.cache_read_tokens ?? 0))
        : c.input_tokens;
    const micros = Math.round(
      per(billableInput, pricing.input_micros_per_million) +
        per(c.cache_read_tokens, pricing.cache_read_micros_per_million) +
        per(c.cache_write_tokens, pricing.cache_write_micros_per_million) +
        per(c.output_tokens, pricing.output_micros_per_million),
    );
    return { micros, currency: pricing.currency, version: pricing.pricing_version };
  }
}

// resolve() 的附带结果（池标签、使命周期）挂在对象身份上，免得把
// 内部字段塞进归属类型里到处传。
const resolvedPools = new WeakMap<object, QuotaPool[]>();
const resolvedPeriods = new WeakMap<object, string>();

function safeTotal(usageJson: string): number | null {
  try {
    const parsed = JSON.parse(usageJson) as { total_tokens?: unknown };
    return typeof parsed.total_tokens === "number" && Number.isFinite(parsed.total_tokens)
      ? Math.trunc(parsed.total_tokens)
      : null;
  } catch {
    return null;
  }
}
