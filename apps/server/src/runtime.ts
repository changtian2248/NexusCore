import { randomUUID } from "node:crypto";
import {
  ADAPTER_PROTOCOL_VERSION,
  ERROR_CODES,
  NxcError,
  eventDataSchemas,
  honestStateOf,
  type AdapterEvent,
  type EventDataMap,
  type EventType,
  type HarnessDescriptor,
  type InstanceRunContext,
  type MemoryInjection,
  type NexusEvent,
  type SessionKind,
  type SessionView,
  type TurnError,
  type Usage,
} from "@nexuscore/contracts";
import { BudgetExceededError, BudgetGate, type ModelCallContext } from "./budget/gate.js";
import { CircuitBreakers, type BreakerKey, type BreakerState } from "./adapters/common/breaker.js";
import { retryActionOf, runRetriesOf } from "./adapters/common/errors.js";
import { preRunSecretScan, scanPromptSecrets, secretScanWarning } from "./adapters/common/secret-scan.js";
import { SecurityAudit } from "./security/audit.js";
import { UsageAccumulator } from "./budget/usage.js";
import type { SessionRow, Store, TurnRow } from "./db.js";
import { HttpError, unavailableError } from "./errors.js";
import type { AdapterRegistry, RegisteredAdapter } from "./registry.js";
import type { PreparedTurnChannel, ToolBridgeService } from "./tool-bridge/service.js";
import { OUTAGE_TEMPLATE, OUTAGE_WARNING, type MemoryTakeoverService } from "./memory/takeover.js";
import { ApprovalService } from "./approvals/service.js";
import { managedRulesText } from "./scheduling/extensions.js";
import { isFullAccessChoice, resolvePermission } from "./approvals/permissions.js";
import { nativeRequestFromPrompt, promptReplyOf } from "./approvals/prompt.js";
import { validateSelection } from "./settings/selection.js";
import { buildNativeReplacementHandoff } from "./session-handoff.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "./locale.js";
import { estimateTokens } from "./memory/content.js";
import { EmergencyStop } from "./security/emergency-stop.js";
import { GlobalPause } from "./desktop/global-pause.js";
import { redactDeep, redactText } from "./tool-bridge/redact.js";
import { captureBaseline, recordTurnArtifacts } from "./work/artifacts.js";
import {
  assertAttachmentsSendable, enqueue, getAttachments, listQueue, prepareAttachments, queueView,
  type AttachmentRow,
} from "./work/input.js";
import { ensureProject, getProjectRow, touchProject, type MemoryProjectFn } from "./work/projects.js";
import { indexTurn } from "./work/search.js";

/** A8：注入 provider 拿到的本轮工具事实（null = 这家没接通工具桥）。 */
export interface TurnToolFacts {
  tools: readonly string[] | null;
  note?: string;
}

export interface CreateSessionInput {
  harness: string;
  title?: string | undefined;
  model?: string | null | undefined;
  effort?: string | null | undefined;
  permission_mode?: string | null | undefined;
  /** A7：完全放行要显式确认（预设和原生 bypass/danger 都算）。 */
  confirm_full_access?: boolean | undefined;
  workspace_path?: string | null | undefined;
  project_id?: string | null | undefined;
  harness_slot?: string | null | undefined;
  harness_profile?: string | null | undefined;
}

export type PatchSessionInput = {
  [K in keyof CreateSessionInput]?: CreateSessionInput[K] | undefined;
};

type LiveTurn = {
  turnId: string;
  sessionId: string;
  cancel: () => Promise<void>;
  abort: AbortController;
  /** B3：这轮的预算收据和用量累加器。没有收据就没有轮次。 */
  receiptId: string;
  usage: UsageAccumulator;
  toolCalls: number;
  modelActual: string | null;
  budgetStopped: string | null;
  /** A9：断路器键、诊断警告和注入构成，终态一起进收据。 */
  breakerKey: BreakerKey;
  startedAt: number;
  warnings: { code: string; message: string }[];
  injection: { delivery: string; tools: number; has_memory: boolean };
  /** 这轮开跑时库里的原生 ID。替换判据认它，不认中途可能被改的库。 */
  nativeAtStart: string | null;
  /**
   * 执行器这轮报来的、和旧 ID 不一样的新 ID。先暂存不落库：cc-haha
   * 真测里续接失败的轮次照样先发一条 init 带全新 ID，立刻覆写就把
   * 唯一能恢复的旧 ID 毁了，之后每轮都拿着一个从来不存在的 ID 去
   * 续接。真成功了才认它。
   */
  pendingNativeId: string | null;
  /** 实例/供应商的重试次数（没设走默认）。续接连败到这个数才降级。 */
  runRetries: number;
  /** 这轮投出去的交接。成功才算送到，失败了下一轮还要再带。 */
  handoffText: string | null;
};

/** 没真调用到模型就失败的错误：预留释放，不按 unknown 保守记一笔假账。
 * HARNESS_BLOCKED 不在里面——上游配额耗尽也报这个码，调用是真发出去的。 */
const NO_CALL_ERROR_CODES = new Set<string>([
  ERROR_CODES.HARNESS_NOT_INSTALLED,
  ERROR_CODES.HARNESS_NOT_LOGGED_IN,
  ERROR_CODES.HARNESS_NOT_SUPPORTED,
  // A9 分类后这些也分得清了：没真花到 token 就失败，释放预留，
  // 别拿 unknown 保守记一笔假账（401/429 上游根本没生成）。
  ERROR_CODES.HARNESS_AUTH_REJECTED,
  ERROR_CODES.HARNESS_AUTH_EXPIRED,
  ERROR_CODES.HARNESS_RATE_LIMITED,
  ERROR_CODES.HARNESS_QUOTA_EXHAUSTED,
  ERROR_CODES.HARNESS_MODEL_REVOKED,
  ERROR_CODES.HARNESS_BAD_WORKSPACE,
  ERROR_CODES.HARNESS_USAGE_ERROR,
  ERROR_CODES.HARNESS_RUNTIME_BROKEN,
  ERROR_CODES.HARNESS_CIRCUIT_OPEN,
]);

const USAGE_KEYS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "reasoning_tokens",
  "total_tokens",
] as const;

/** 缺字段补 null；source 只认已知四种，认不出来一律 unknown，绝不默认官方。 */
export function normalizeUsage(raw: unknown): Usage {
  const source = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const key of USAGE_KEYS) {
    const value = source[key];
    out[key] = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
  }
  out["source"] = ["provider", "estimate", "simulated"].includes(source["source"] as string)
    ? source["source"]
    : "unknown";
  out["final"] = source["final"] === true;
  out["event_id"] = typeof source["event_id"] === "string" ? source["event_id"] : null;
  return out as Usage;
}

function toView(row: SessionRow, lastSeq: number): SessionView {
  return {
    id: row.id,
    title: row.title,
    harness: row.harness,
    harness_locked: row.harness_locked === 1,
    harness_session_id: row.harness_session_id,
    harness_slot: row.harness_slot,
    harness_profile: row.harness_profile,
    model: row.model,
    effort: row.effort,
    permission_mode: row.permission_mode,
    workspace_path: row.workspace_path,
    status: row.status,
    adapter_protocol_version: row.adapter_protocol_version,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_seq: lastSeq,
    mission_id: row.mission_id ?? null,
    kind: (row.kind ?? "user_chat") as SessionKind,
    project_id: row.project_id ?? null,
    archived_at: row.archived_at ?? null,
  };
}

/** 服务端内部建会话时能写的归属。公开 HTTP 创建体没有这些字段。 */
export interface InternalSessionOrigin {
  missionId?: string;
  kind?: SessionKind;
  /** A4/B：内部路径（自动化借用未配置执行器时）跳过 runnable 预检，失败留给真调用报错。 */
  allowNotConfigured?: boolean;
}


/**
 * B6-4：事件落库有界。工具输出能有几 MB，以前整段进 SQLite，
 * 一次 cat 大文件就把事件表撑爆，界面翻页也跟着慢。单个字符串
 * 留头尾各一半并标明原长——判案够用，原文在执行器自己的会话里。
 */
export const EVENT_STRING_CAP = 65_536;
export function capEventData(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    if (value.length <= EVENT_STRING_CAP) return value;
    const half = Math.floor(EVENT_STRING_CAP / 2);
    return `${value.slice(0, half)}\n…（NexusCore 截断了中间 ${value.length - EVENT_STRING_CAP} 个字符，原文共 ${value.length} 字符，在执行器原生会话里）…\n${value.slice(-half)}`;
  }
  if (depth > 6 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 500).map((v) => capEventData(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, capEventData(v, depth + 1)]),
  );
}

export class SessionRuntime {
  readonly breakers: CircuitBreakers;
  private onBreakerOpened: ((state: BreakerState) => void) | null = null;
  private readonly live = new Map<string, LiveTurn>();
  /** 正在做异步预检/启动预留的会话 id（postMessage 的 await 区间互斥）。 */
  private readonly posting = new Set<string>();
  private readonly listeners = new Set<(event: NexusEvent) => void>();

  constructor(
    private readonly store: Store,
    private readonly registry: AdapterRegistry,
    /**
     * CT3-BE-06：运行时记忆注入 provider；不传 = 既有行为（memory_injection 为 null）。
     * A8：toolBridge 在场时，每轮先起桥再建注入，模板列的工具就是桥上真注册的。
     */
    private readonly options?: {
      memoryInjection?: (session: SessionRow, tools?: TurnToolFacts) => MemoryInjection | null;
      toolBridge?: ToolBridgeService;
      /**
       * A4：会话绑了实例时，轮次开始前由供应商服务备好运行上下文
       * （漂移闸、凭据、受管 home）。dispose 在轮次结束时必调，
       * mcode 物化的凭据靠它 scrub。
       */
      instanceRuns?: {
        isBound: (sessionId: string) => boolean;
        prepare: (sessionId: string) => { context: InstanceRunContext; dispose(): void } | null;
      };
      budgetGate?: BudgetGate;
      /** A7 审批服务；不传就自己建（闸不是可选配件，审批也不是）。 */
      approvals?: ApprovalService;
      /** C7：会话一落库就绑记忆作用域，别等第一次注入才有钥匙。 */
      onSessionCreated?: (session: SessionRow) => void;
      /**
       * C10：记忆接管闸。严格模式下没证明原生记忆关闭的家在这里被拦下
       * （轮次压根不建）；兼容模式放行但发醒目警告。没接这根线的裸建
       * runtime（单测）保持旧行为，app 永远接。
       */
      takeover?: MemoryTakeoverService;
      /** D5：记忆绑定器发的项目 id/作用域。项目注册表认同一套，不另发。 */
      memoryProject?: MemoryProjectFn;
      /** D2：私有/关记忆的会话不进全文索引。 */
      privateSessionIds?: () => Set<string>;
    },
  ) {
    // 没注入就自己建：闸不是可选配件，单测里裸建 runtime 也照样过闸。
    this.budgetGate = options?.budgetGate ?? new BudgetGate(store);
    this.breakers = new CircuitBreakers(store);
    this.approvals = options?.approvals ?? new ApprovalService(store);
  }

  /** 9.1：断路器打开（限流/额度耗尽）时通知额度中心挂起受影响队列。 */
  setBreakerOpenedHook(fn: (state: BreakerState) => void): void {
    this.onBreakerOpened = fn;
    // A7：审批条目的事件和轮次状态由 runtime 收口，服务只管判定和等待。
    this.approvals.attachHooks({
      onRequested: (item) => {
        if (item.session_id !== null) {
          this.emit(item.session_id, item.turn_id, "approval.requested", { item });
        }
      },
      onDecided: (item, outcome) => {
        if (item.session_id !== null) {
          this.emit(item.session_id, item.turn_id, "approval.decided", { item, outcome });
        }
      },
      onWaitingChange: (_sessionId, turnId, waiting) => {
        // 只动还活着的轮次：终态轮次不许被迟到的审批收尾改回去。
        const turn = this.store.getTurn(turnId);
        if (turn === undefined) return;
        if (waiting && turn.status === "running") {
          this.store.updateTurn(turnId, { status: "waiting_approval" });
        } else if (!waiting && turn.status === "waiting_approval") {
          this.store.updateTurn(turnId, { status: "running" });
        }
      },
    });
  }

  readonly budgetGate: BudgetGate;
  readonly approvals: ApprovalService;

  subscribe(listener: (event: NexusEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * 启动恢复：running/waiting_approval 的轮次标 unknown，会话回 idle，不重跑。
   *
   * D10 以前标 interrupted——那个词暗示「我们知道它没做完」。崩溃时
   * Harness 那边工具动没动、文件写没写、请求计没计费，一概不知道。
   * unknown 才是事实，团队那条路据此把写任务送 review 而不是自动
   * 重跑。旧库里的 interrupted 行不回头改，恢复路径两样都认。
   */
  recover(): NexusEvent[] {
    const emitted: NexusEvent[] = [];
    for (const turn of this.store.runningTurns()) {
      const error: TurnError = {
        code: ERROR_CODES.SESSION_INTERRUPTED,
        message: "服务崩溃或重启时这一轮正跑着，结果未知（工具可能已经动过文件或发过请求）",
        hint: "先看这一轮已有的事件和工作区状态，确认没重复副作用再重发",
      };
      const now = new Date().toISOString();
      this.store.transaction(() => {
        this.store.updateTurn(turn.id, {
          status: "unknown",
          error_json: JSON.stringify(error),
          ended_at: now,
        });
        this.store.updateSession(turn.session_id, { status: "idle", updated_at: now });
      });
      emitted.push(
        this.emit(
          turn.session_id,
          turn.id,
          "turn.completed",
          {
            turn_id: turn.id,
            status: "unknown",
            error,
          },
          now,
        ),
      );
      emitted.push(this.emitSession(turn.session_id));
    }
    // 残留预留跟着轮次一起恢复，不等谁想起来再扫（B3-4）。
    this.budgetGate.recoverAll();
    // D10：工具幂等账里还标 running 的，上个进程崩在中途，结果未知。
    // 以前它们永远停在 running——清理只删终态，用户也看不见，重调
    // 只会得到一句「还在执行或结果未知」。现在如实标 unknown 并留
    // 时间，诊断能列出来，调用方也分得清「真在跑」和「崩过」。
    try {
      this.store.db
        .prepare("UPDATE tool_call_log SET status='unknown', finished_at=? WHERE status='running'")
        .run(new Date().toISOString());
    } catch { /* 老库没这张表时不挡恢复 */ }
    // A7：上个进程挂着的审批作废。等待的进程没了，批准了也没人执行，
    // 留着 pending 只会骗用户去批一个空壳。
    this.approvals.recover();
    return emitted;
  }

  async listHarnesses(): Promise<HarnessDescriptor[]> {
    return this.registry.describeAll();
  }

  async harnessModels(
    id: string,
  ): Promise<{ models: HarnessDescriptor["models"]; source: "adapter" }> {
    const entry = this.requireAdapter(id);
    const descriptor = await this.registry.describe(entry);
    return { models: descriptor.models, source: "adapter" };
  }

  listSessions(opts: { archived?: boolean; projectId?: string } = {}): SessionView[] {
    const rows = this.store.listSessions()
      .filter((row) => opts.archived === true ? Boolean(row.archived_at) : opts.archived === false || opts.archived === undefined ? !row.archived_at : true)
      .filter((row) => opts.projectId === undefined || row.project_id === opts.projectId);
    if (rows.length === 0) return [];
    const seqs = this.store.lastSeqBySession();
    return rows.map((row) => toView(row, seqs.get(row.id) ?? 0));
  }

  /** 含归档的普通会话（生命周期中心和搜索对账用）。 */
  listSessionsIncludingArchived(): SessionView[] {
    const rows = this.store.listSessions();
    if (rows.length === 0) return [];
    const seqs = this.store.lastSeqBySession();
    return rows.map((row) => toView(row, seqs.get(row.id) ?? 0));
  }

  /** 全部会话（含使命内部会话）。 */
  listAllSessions(): SessionView[] {
    const rows = this.store.listAllSessions();
    if (rows.length === 0) return [];
    const seqs = this.store.lastSeqBySession();
    return rows.map((row) => toView(row, seqs.get(row.id) ?? 0));
  }

  /** C9 删除前检查：有活回合或正在启动回合就不能删。 */
  isSessionBusy(id: string): boolean {
    return this.live.has(id) || this.posting.has(id);
  }

  getSession(id: string): SessionView {
    return this.viewOf(this.requireSession(id));
  }

  /**
   * 创建会话。`internal` 仅供服务端内部调用（使命/团队/自动化/审查），
   * 公开 HTTP 创建体不含 mission_id 和 kind——用户建的永远是 user_chat，
   * 起什么标题都一样。
   */
  async createSession(
    input: CreateSessionInput,
    internal?: InternalSessionOrigin,
  ): Promise<SessionView> {
    // A7：完全放行可以选，但要显式确认。内部路径（团队成员/使命绑定）
    // 的配置是用户在成员配置里显式定的，不在这里再拦一次。
    if (internal?.kind === undefined && internal?.missionId === undefined) {
      assertFullAccessConfirmed(input.permission_mode, input.confirm_full_access);
    }
    const entry = this.requireAdapter(input.harness);
    const descriptor = await this.registry.describe(entry);
    // A5（CFG-08）：模型/effort/权限/槽位当场验，槽位权限按那个槽位的包内
    // 特征收窄。以前这里什么都不查，写错要等发消息时子进程炸。手填模型
    // 不查目录——目录不完整是常态，手填是本来能用的路。顺序也要对：先说
    // 清选错了哪一项，再说这家还没登录，不然用户修完登录才发现组合是错的。
    validateSelection(descriptor, entry.adapter, input);
    this.assertRunnable(descriptor, internal?.allowNotConfigured === true);
    // D5：项目一等引用。给了 project_id 就以项目目录为准；只给了
    // 路径就按路径归到同一个项目（目录真存在才归，内部路径不因为
    // 一个临时目录没了就建不出来）。workspace_path 保留为兼容字段。
    let projectId: string | null = null;
    let workspacePath = input.workspace_path ?? null;
    if (input.project_id) {
      const project = getProjectRow(this.store, input.project_id);
      projectId = project.id;
      workspacePath = project.path;
      touchProject(this.store, project.id);
    } else if (workspacePath) {
      const project = ensureProject(this.store, workspacePath, this.options?.memoryProject ?? null);
      if (project) projectId = project.id; // 路径原样留：worktree 认亲到同一项目，但会话得真在那个 worktree 里跑
    }
    const now = new Date().toISOString();
    const row: SessionRow = {
      id: randomUUID(),
      title: input.title ?? "新会话",
      harness: input.harness,
      harness_locked: 0,
      harness_session_id: null,
      harness_slot: input.harness_slot ?? null,
      harness_profile: input.harness_profile ?? null,
      model: input.model === undefined ? defaultModel(descriptor) : input.model,
      effort: input.effort ?? null,
      permission_mode: input.permission_mode ?? null,
      workspace_path: workspacePath,
      project_id: projectId,
      status: "draft",
      adapter_protocol_version: ADAPTER_PROTOCOL_VERSION,
      created_at: now,
      updated_at: now,
      mission_id: internal?.missionId ?? null,
      // 【接缝5·B11 已定，待青柠确认】带 missionId 又没明说 kind 的
      // 会话仍归 mission_member（成员/派生 lead/存量）；lead 本人
      // （parent_session/lead_chat）由使命服务显式传 user_chat，
      // scope-binding 按 missions.lead_mode 认它，不会被对账抬走。
      kind: internal?.kind ?? (internal?.missionId !== undefined ? "mission_member" : "user_chat"),
    };
    this.store.insertSession(row);
    // D1：记住上次选择，新建会话预填。只记普通会话，内部会话的配置
    // 不是用户的偏好。
    if ((row.kind ?? "user_chat") === "user_chat") {
      this.store.setKv("d1.last_selection", JSON.stringify({
        harness: row.harness, project_id: projectId, workspace_path: workspacePath,
        model: row.model, effort: row.effort, permission_mode: row.permission_mode,
      }), now);
    }
    // C7：绑定失败不该让会话建不出来（记忆库抖一下不等于产品不能用），
    // 下一次记忆访问前对账会补上；但也别静默——注入降级标签会看得见。
    try {
      this.options?.onSessionCreated?.(row);
    } catch {
      // 对账是幂等的，访问时重试。
    }
    this.emitSession(row.id);
    return this.viewOf(row);
  }

  async patchSession(id: string, patch: PatchSessionInput): Promise<SessionView> {
    const row = this.requireSession(id);
    if (row.status === "running" || this.live.has(id) || this.posting.has(id)) {
      throw new HttpError(ERROR_CODES.SESSION_BUSY, loc("会话正在运行，不能修改", "The session is running and can't be modified"), loc("等本轮结束或取消后再改", "Wait for this turn to end or cancel it, then change it"));
    }
    if (patch.permission_mode !== undefined && patch.permission_mode !== row.permission_mode) {
      assertFullAccessConfirmed(patch.permission_mode, patch.confirm_full_access);
    }

    const next: Partial<SessionRow> = { updated_at: new Date().toISOString() };
    if (patch.harness !== undefined && patch.harness !== row.harness) {
      if (row.harness_locked === 1) {
        throw new HttpError(
          ERROR_CODES.SESSION_HARNESS_LOCKED,
          loc("会话已有原生上下文或成功轮次，不能更换执行器", "The session already has native context or a successful turn, so the executor can't change"),
          loc("用显式交接换到别的执行器（交接包带约束和进度），或者新建会话", "Hand off explicitly to another executor (the package carries constraints and progress), or create a new session"),
        );
      }
      const entry = this.requireAdapter(patch.harness);
      const descriptor = await this.registry.describe(entry);
      next.harness = patch.harness;
      next.harness_session_id = null;
      if (patch.model === undefined) next.model = defaultModel(descriptor);
      // BUG-A3-2：槽位/Profile/effort/权限都属于旧家，四家都声明 slots:true
      // 也不代表 DSH 的槽位 ID 对 codex 有意义。换家时默认全清；本次 patch
      // 显式给的按新家的声明校验，不合法当场拒，别等子进程炸。v1 描述符不列
      // 槽位 ID 清单，所以槽位/Profile 只能查「支不支持」，归属校验等实例模型。
      next.harness_slot = null;
      next.harness_profile = null;
      next.effort = null;
      next.permission_mode = null;
      // A5：校验和建会话共用一份，槽位归属现在也真查（dsh 有包内特征清单），
      // 不再是 A3 时的「只能查支不支持」。
      validateSelection(descriptor, entry.adapter, patch);
      this.assertRunnable(descriptor);
    } else if (row.harness_session_id !== null || row.harness_locked === 1) {
      // BUG-A3-3 + D1 复核：首轮成立后实例/槽位/Profile 一并锁。以前只看
      // 原生 ID——有的家成功轮次不回 ID，上下文照样在，槽位却还能随便
      // 换。换执行环境走显式交接（POST /sessions/:id/handoff）。
      const slotChanged =
        patch.harness_slot !== undefined && patch.harness_slot !== row.harness_slot;
      const profileChanged =
        patch.harness_profile !== undefined && patch.harness_profile !== row.harness_profile;
      if (slotChanged || profileChanged) {
        throw new HttpError(
          ERROR_CODES.SESSION_HARNESS_LOCKED,
          loc("会话已有原生上下文，不能直接换槽位或 Profile", "The session already has native context, so the slot or profile can't just be swapped"),
          loc("用显式交接开新会话（交接包会带上约束和进度），或者直接新建", "Use an explicit handoff to open a new session (the package carries constraints and progress), or just start fresh"),
        );
      }
    }

    if (
      (patch.harness === undefined || patch.harness === row.harness) &&
      ["model", "effort", "permission_mode", "harness_slot", "harness_profile"].some(
        (key) => patch[key as keyof PatchSessionInput] !== undefined,
      )
    ) {
      // A5：没换家也验。以前只有换家那条路有校验，日常改权限/槽位全裸奔。
      // 槽位当上下文带上（权限合不合法取决于槽位），其余只验这次真改的字段，
      // 免得存量非法值把一次无关的修改也堵死。
      const entry = this.requireAdapter(row.harness);
      const descriptor = await this.registry.describe(entry);
      validateSelection(descriptor, entry.adapter, {
        ...patch,
        harness_slot: patch.harness_slot !== undefined ? patch.harness_slot : row.harness_slot,
      });
    }

    if (patch.title !== undefined) next.title = patch.title;
    if (patch.model !== undefined) next.model = patch.model;
    if (patch.effort !== undefined) next.effort = patch.effort;
    if (patch.permission_mode !== undefined) next.permission_mode = patch.permission_mode;
    if (patch.workspace_path !== undefined) next.workspace_path = patch.workspace_path;
    if (patch.harness_slot !== undefined) next.harness_slot = patch.harness_slot;
    if (patch.harness_profile !== undefined) next.harness_profile = patch.harness_profile;
    // D5/D1：改项目就以项目目录为准；只改路径也重新归组。工作目录
    // 可以改，但按目录索引会话的家（Claude 族）可能续不上——改动
    // 落事件并明说，不悄悄发生。
    if (patch.project_id !== undefined) {
      if (patch.project_id === null) { next.project_id = null; }
      else {
        const project = getProjectRow(this.store, patch.project_id);
        next.project_id = project.id;
        next.workspace_path = project.path;
        touchProject(this.store, project.id);
      }
    } else if (patch.workspace_path) {
      const project = ensureProject(this.store, patch.workspace_path, this.options?.memoryProject ?? null);
      if (project) next.project_id = project.id; // 同上：隔离临时切的 worktree 不能被项目主路径盖掉
    }
    const workspaceChanged = next.workspace_path !== undefined && next.workspace_path !== row.workspace_path;

    this.store.updateSession(id, next);
    if (workspaceChanged && row.harness_session_id !== null) {
      this.emit(id, null, "adapter.warning", {
        code: "WORKSPACE_CHANGED_AFTER_NATIVE",
        message: localized(loc(
          `工作目录从 ${row.workspace_path ?? "（无）"} 改成了 ${next.workspace_path ?? "（无）"}。这个会话已经有原生上下文，按目录索引会话的执行器可能续不上旧会话；续不上时 NexusCore 会带结构化交接新建，并明说，不会假装恢复了`,
          `The workspace changed from ${row.workspace_path ?? "(none)"} to ${next.workspace_path ?? "(none)"}. This session already has native context, and executors that index sessions by directory may not resume it. If that happens, NexusCore starts fresh with a structured handoff and says so`,
        )),
      });
    }
    // B4：成员会话不是没锁的门。用户直接改成员会话的模型/槽位/权限，
    // 写回当前成员行——派单读的和执行读的必须是同一份。工作区不回写
    // 成员行（隔离会临时切它），成员行本来也没这个字段。
    const member = this.store.currentTeamMemberForSession(id);
    if (member !== undefined) {
      const fresh = this.requireSession(id);
      this.store.updateTeamMember(member.id, {
        harness_id: fresh.harness,
        harness_slot: fresh.harness_slot,
        harness_profile: fresh.harness_profile,
        model: fresh.model,
        effort: fresh.effort,
        permission_mode: fresh.permission_mode,
        updated_at: new Date().toISOString(),
      });
    }
    this.emitSession(id);
    return this.getSession(id);
  }

  /**
   * 唯一模型调用入口，预算闸就装在这里（B3）。五个入口（普通会话、团队
   * 消息、团队任务、使命规划、后台记忆）加盲审全部汇到这一处，归属从
   * 库里反查，调用方忘了带上下文也漏不掉。超限直接抛 BUDGET_EXCEEDED，
   * 轮次压根不建。
   */
  async postMessage(
    id: string,
    text: string,
    context: ModelCallContext = {},
    opts: { turnId?: string; secretScanAllow?: readonly string[]; secretScanRemember?: boolean; attachmentIds?: readonly string[] } = {},
  ): Promise<{ turn_id: string; user_item_id: string; session: SessionView; budget_receipt_id: string }> {
    // C6：所有模型调用都从这里过，紧急停止的闸就装在最前面——
    // 交互、团队唤醒、使命 lead、记忆自动化、canary 一视同仁，
    // 闸关着连轮次都不建，不占预算预留。
    new EmergencyStop(this.store).assertClear("这一轮模型调用");
    // C5 发送前扫描，在建轮次/占预算之前。用户自己发的命中就拦下
    // 来问（409 带指纹，放行了再发）；内部提示词没人在旁边应答，
    // 命中就脱敏后继续——秘密不借自动化转手，团队也不卡死。
    {
      const findings = scanPromptSecrets(text);
      if (findings.length > 0) {
        const remembered = new Set(
          (this.store.db.prepare("SELECT fingerprint FROM secret_scan_allowlist").all() as unknown as { fingerprint: string }[])
            .map((r) => r.fingerprint),
        );
        const allowed = new Set([...remembered, ...(opts.secretScanAllow ?? [])]);
        const blocked = findings.filter((f) => !allowed.has(f.fingerprint));
        const interactive = context.entry === undefined || context.entry === "interactive";
        if (blocked.length > 0 && interactive) {
          new SecurityAudit(this.store).record({
            actor: "owner", action: "secret_scan.blocked", objectKind: "session", objectId: id,
            result: "denied", authorization: "awaiting_user_confirmation",
            detail: { kinds: blocked.map((f) => f.kind) },
          });
          throw new HttpError(
            ERROR_CODES.RUNTIME_SECRET_SCAN_BLOCKED,
            loc(
              `这条消息里有疑似秘密（${[...new Set(blocked.map((f) => f.kind))].join("、")}），发出去就会到上游模型那里，先拦下来问你`,
              `This message contains something that looks like a secret (${[...new Set(blocked.map((f) => f.kind))].join(", ")}). Sending it would hand it to the upstream model, so it's paused for your call`,
            ),
            loc(
              "确实要发就确认放行（可以只放这一次，也可以记住这个值以后不再拦）；是误粘贴就改掉再发。事件库里存的始终是脱敏版",
              "If you really mean to send it, confirm the release (just this once, or remember this value). If it was a stray paste, edit it out. The event store only ever keeps the redacted version",
            ),
            { findings: blocked },
          );
        }
        if (blocked.length > 0 && !interactive) {
          text = redactText(text);
          new SecurityAudit(this.store).record({
            actor: `system:${context.entry}`, action: "secret_scan.redacted_internal", objectKind: "session", objectId: id,
            result: "executed", detail: { kinds: blocked.map((f) => f.kind) },
          });
        }
        if (interactive && opts.secretScanRemember === true) {
          for (const finding of findings) {
            if (!(opts.secretScanAllow ?? []).includes(finding.fingerprint)) continue;
            this.store.db
              .prepare("INSERT OR IGNORE INTO secret_scan_allowlist (fingerprint, kind, note, created_at) VALUES (?, ?, NULL, ?)")
              .run(finding.fingerprint, finding.kind, new Date().toISOString());
          }
        }
        if (interactive && (opts.secretScanAllow ?? []).length > 0) {
          new SecurityAudit(this.store).record({
            actor: "owner", action: "secret_scan.released", objectKind: "session", objectId: id,
            result: "approved", authorization: opts.secretScanRemember ? "user_release_remembered" : "user_release_once",
            detail: { kinds: findings.map((f) => f.kind) },
          });
        }
      }
    }
    const row = this.requireSession(id);
    // D3：附件在建轮次之前全验完（归属、大小、这家的探针能力、文本
    // 里的秘密）。不支持图片就当场拦，不许悄悄丢掉附件只发文本。
    const attachmentRows: AttachmentRow[] =
      opts.attachmentIds && opts.attachmentIds.length > 0 ? getAttachments(this.store, id, opts.attachmentIds) : [];
    if (attachmentRows.length > 0) assertAttachmentsSendable(this.store, row, attachmentRows, opts.secretScanAllow ?? []);
    // B4：团队暂停/归档后成员会话不许照常跑。lead 例外——它就是父会话
    // 本人，团队暂停了用户照样要跟它聊天商量。worker 只处理 active
    // 团队，所以这里拦的主要是用户/API 的直接介入。
    if (context.entry === undefined || context.entry === "interactive") {
      const member = this.store.currentTeamMemberForSession(id);
      if (member !== undefined && member.role !== "lead" && member.team_status !== "active") {
        throw new HttpError(
          ERROR_CODES.TEAM_INVALID_STATE,
          loc(`团队「${member.team_name}」当前是 ${member.team_status}，成员会话不能单独开跑`, `Team “${member.team_name}” is currently ${member.team_status}, so a member session can't start on its own`),
          loc("先恢复团队，或者去父会话跟 lead 说", "Resume the team first, or talk to the lead in the parent session"),
        );
      }
      if (member === undefined && (row.kind === "team_member" || row.kind === "mission_member")) {
        // 团队已归档/完成或成员被移除的旧成员会话：看历史可以，开新轮不行。
        const anyMember = this.store.db
          .prepare("SELECT m.role FROM team_members m WHERE m.session_id = ? LIMIT 1")
          .get(id) as { role: string } | undefined;
        if (anyMember !== undefined && anyMember.role !== "lead" && row.mission_id == null) {
          throw new HttpError(
            ERROR_CODES.TEAM_INVALID_STATE,
            loc("这个成员的团队已经结束或成员已被移除，会话只供查看", "This member's team has ended or the member was removed; the session is for viewing only"),
            loc("去父会话继续，或者建新团队", "Continue in the parent session, or create a new team"),
          );
        }
      }
    }
    if (row.status === "running" || this.live.has(id) || this.posting.has(id)) {
      throw new HttpError(ERROR_CODES.SESSION_BUSY, loc("会话正在运行", "The session is running"), loc("等本轮结束或取消后再发", "Wait for this turn to end or cancel it, then send again"));
    }
    const entry = this.requireAdapter(row.harness);
    // await 预检期间占位，避免两个并发请求同时通过上面的检查。
    this.posting.add(id);
    let prepared: { context: InstanceRunContext; dispose(): void } | null = null;
    let handedOff = false;
    let turnInserted = false;
    let insertedTurnId = "";
    let startError: unknown = null;
    let admittedReceiptId: string | null = null;
    let startedChannel: PreparedTurnChannel | null = null;
    try {
      const descriptor = await this.requireRunnable(
        entry,
        this.options?.instanceRuns?.isBound(id) === true,
      );
      // C10 启动闸：在备凭据、过预算、建轮次之前问。严格模式拦下的回合
      // 不占预留、不留 running 轮次，错误里直接写清差什么、怎么放宽。
      let takeoverWarning: string | null = null;
      let takeoverWarningCode: string | null = null;
      if (this.options?.takeover !== undefined && this.options.memoryInjection !== undefined) {
        const decision = this.options.takeover.gate({
          harness: row.harness,
          descriptor,
          instanceBound: this.options.instanceRuns?.isBound(id) === true,
          slot: row.harness_slot,
          canary: context.takeoverCanary === true,
        });
        if (decision.action === "block") {
          throw new HttpError(ERROR_CODES[decision.code], decision.message, decision.hint);
        }
        takeoverWarning = decision.warning;
        takeoverWarningCode = decision.warning_code;
      }

      // 预检后重新读一次会话：await 期间可能被并发修改/启动，或紧急停止被拉下。
      new EmergencyStop(this.store).assertClear("这一轮模型调用");
      const fresh = this.requireSession(id);
      if (fresh.status === "running" || this.live.has(id)) {
        throw new HttpError(ERROR_CODES.SESSION_BUSY, loc("会话正在运行", "The session is running"), loc("等本轮结束或取消后再发", "Wait for this turn to end or cancel it, then send again"));
      }

      // A4：建轮次之前先备运行上下文。漂移、库锁着、没钥匙都在这里
      // 当场报错，不留一个跑不起来的 running 轮次。顺序有讲究：先备上下文
      // 再过预算闸，备不出来就不占预留；过闸被拒时 finally 会 dispose
      // 已物化的凭据，两边都不漏。
      // A7：权限在建轮次之前解析。表达不了的预设（Hermes 只读之类）
      // 当场拒绝，不留一个跑起来才发现没闸的轮次；没指定权限落到
      // 推荐默认「工作区内自动、工作区外和网络要批」，不再是各适配器
      // 自己藏的默认值。
      const permission = resolvePermission(fresh.harness, fresh.permission_mode, fresh.workspace_path);
      prepared = this.options?.instanceRuns?.prepare(id) ?? null;
      // A9 断路器：这个实例/供应商在冷却就停派，原因和预计恢复直接
      // 给出来。requireRunnable 已经过了不花钱的本地检查，冷却到点
      // 后这一轮就是试探轮，成功闭合、失败重新冷却。
      const breakerKey: BreakerKey = {
        harness: fresh.harness,
        instance_id: context.instanceId ?? prepared?.context.instance_id ?? null,
        provider_id: context.providerId ?? prepared?.context.provider_id ?? null,
      };
      const open = fresh.harness === "mock" ? null : this.breakers.check(breakerKey);
      if (open) {
        throw new HttpError(
          ERROR_CODES.HARNESS_CIRCUIT_OPEN,
          loc(`${fresh.harness} 这个实例在冷却（${open.last_class}，连续 ${open.consecutive_failures} 次）：${open.reason ?? ""}`, `This ${fresh.harness} instance is cooling down (${open.last_class}, ${open.consecutive_failures} times in a row): ${open.reason ?? ""}`),
          loc(`预计 ${open.recover_at ?? "稍后"} 自动探测恢复；认证类先去设置里重新登录或换 Key，修好了可以手动闭合断路器`, `It should probe for recovery around ${open.recover_at ?? "later"}. For authentication failures, log in again or change the key in Settings first; once it's fixed you can close the circuit breaker by hand`),
          // 团队 worker 靠 recover_at 把唤醒排到冷却到点，不每 tick 白试。
          { recover_at: open.recover_at, last_class: open.last_class, breaker_key: open.key },
        );
      }
      // 接缝4：这轮真跑的实例/供应商进闸，额度池才找得到；调用方明说的优先。
      const admission = this.budgetGate.admit(id, {
        ...context,
        instanceId: context.instanceId ?? prepared?.context.instance_id ?? null,
        providerId: context.providerId ?? prepared?.context.provider_id ?? null,
        model: context.model ?? prepared?.context.model ?? fresh.model,
      });
      if (!admission.ok) throw new BudgetExceededError(admission.denial);
      const receiptId = admission.receipt.id;
      admittedReceiptId = receiptId;
      const now = new Date().toISOString();
      const turnId = opts.turnId ?? randomUUID();
      const userItemId = `${turnId}:user:0`;
      const ordinal = this.store.nextOrdinal(id);

      // BUG-A3-4：发送不锁。干净环境里首轮最容易因未登录/槽位不存在失败，
      // 那时原生 ID 从没拿到，会话必须还能换执行器。锁的时机是拿到原生会话
      // ID 或有一轮真成功（见 applyAdapterEvent / finishTurn）。
      this.store.transaction(() => {
        this.store.updateSession(id, {
          status: "running",
          updated_at: now,
        });
        this.store.insertTurn({
          id: turnId,
          session_id: id,
          ordinal,
          user_item_id: userItemId,
          // C5：存的文本脱敏，这一轮发给模型的还是原文（用户放行过的）。
          // 交接和记忆提取读的都是这份，秘密不会被它们再转手一遍。
          user_text: redactText(text),
          status: "running",
          harness_session_id: fresh.harness_session_id,
          error_json: null,
          usage_json: null,
          started_at: now,
          ended_at: null,
          adapter_protocol_version: ADAPTER_PROTOCOL_VERSION,
        });
      });
      turnInserted = true;
      insertedTurnId = turnId;

      this.budgetGate.bindTurn(receiptId, turnId);
      // D5：运行前 Git 基线（分支/HEAD/脏文件哈希）。跑完靠它判产物
      // 和「用户的脏文件没被动」。
      captureBaseline(this.store, fresh, turnId);
      const preparedAttachments = attachmentRows.length > 0 ? prepareAttachments(this.store, fresh, attachmentRows) : null;
      if (preparedAttachments) {
        for (const d of preparedAttachments.deliveries) {
          this.store.db.prepare("INSERT OR REPLACE INTO turn_attachments (turn_id,attachment_id,delivery) VALUES (?,?,?)")
            .run(turnId, d.attachment_id, d.delivery);
          this.store.db.prepare("UPDATE attachments SET turn_id = ? WHERE id = ?").run(turnId, d.attachment_id);
        }
      }
      const session = this.viewOf(this.requireSession(id));
      // C5：事件库里存的始终是脱敏版，即使交互放行发给模型的是原文。
      this.emit(id, null, "user.message", { item_id: userItemId, text: redactText(text),
        ...(preparedAttachments ? { attachments: preparedAttachments.views } : {}) }, now);
      this.emit(
        id,
        turnId,
        "turn.started",
        {
          turn_id: turnId,
          ordinal,
          harness: fresh.harness,
          model: prepared?.context.model ?? fresh.model,
          effort: fresh.effort,
          permission_mode: fresh.permission_mode,
        },
        now,
      );
      this.emitSession(id);
      if (takeoverWarning !== null) {
        // 兼容/降级标注进会话事件流，界面照着它醒目展示，不是日志里一行。
        this.emit(id, turnId, "adapter.warning", {
          code: takeoverWarningCode ?? "MEMORY_TAKEOVER_COMPAT",
          message: takeoverWarning,
        });
      }
      // A7：这家表达不了预设的哪部分、或者这轮是完全放行，每轮明说。
      // 用户看到的应该是「这个预设在这家实际意味着什么」。
      if (permission.degradation !== null) {
        this.emit(id, turnId, "adapter.warning", {
          code: "PERMISSION_LIMITED",
          message: permission.degradation,
        });
      }
      if (permission.preset === "full_access" || isFullAccessChoice(permission.legacy_native_mode)) {
        this.emit(id, turnId, "adapter.warning", {
          code: "PERMISSION_FULL_ACCESS",
          message: localized(loc("这一轮是完全放行：模型能写任何文件、跑任何命令，NexusCore 不会逐个问你", "This turn runs with full access: the model can write any file and run any command, and NexusCore won't ask you one by one")),
        });
      }
      const approvalContext = {
        session_id: id,
        turn_id: turnId,
        harness: fresh.harness,
        instance_id: prepared?.context.instance_id ?? null,
        mission_id: fresh.mission_id ?? null,
        workspace_path: fresh.workspace_path,
      };
      const approvalCallback =
        permission.approval_channel === "none"
          ? null
          : (request: Parameters<ApprovalService["requestToolApproval"]>[1]) =>
              this.approvals.requestToolApproval(approvalContext, request);

      const abort = new AbortController();
      // A8：先起桥（签轮次 capability），再按真清单建注入。桥起不来不拖垮
      // 轮次，但模板会明说工具不可用，并发一条警告让用户看见。
      const bridge = this.options?.toolBridge;
      const channelKind = entry.adapter.tool_channel ?? "none";
      let channel: PreparedTurnChannel | null = null;
      if (bridge !== undefined && channelKind !== "none") {
        try {
          channel = await bridge.prepareTurn(
            fresh,
            turnId,
            channelKind,
            prepared?.context.instance_id ?? null,
            // A7：Claude 的权限系统经桥上的权限工具来问，决定从收件箱
            // 回流到这个 promise，原生进程在这期间真阻塞着。
            permission.approval_channel === "permission_prompt_tool" && approvalCallback !== null
              ? async (args) => {
                  const request = nativeRequestFromPrompt(args);
                  const outcome = await approvalCallback(request);
                  return promptReplyOf(outcome, request.params);
                }
              : undefined,
            permission.preset,
          );
          startedChannel = channel;
        } catch {
          this.emit(id, turnId, "adapter.warning", {
            code: "TOOL_BRIDGE_UNAVAILABLE",
            message:
              permission.approval_channel === "permission_prompt_tool"
                ? localized(loc("本轮工具桥没起来，模型调不了 NexusCore 工具；需要审批的动作会被原生自动拒绝（不会偷偷放行）", "The tool bridge didn't come up this turn, so the model can't call NexusCore tools. Actions that need approval get refused by the tool itself; nothing slips through quietly"))
                : localized(loc("本轮工具桥没起来，模型这一轮调不了 NexusCore 工具（记忆写入不会生效）", "The tool bridge didn't come up this turn, so the model can't call NexusCore tools this turn (memory writes won't take effect)")),
          });
        }
      }
      const toolFacts: TurnToolFacts | undefined =
        bridge === undefined
          ? undefined
          : channel === null
            ? { tools: null }
            : {
                tools: channel.handle.tools,
                note:
                  channelKind === "controlled_cli"
                    ? "这些工具经 NexusCore 受控 CLI 调用（适配器已把命令放进环境），清单已按本会话授权裁剪。"
                    : "这些工具由 NexusCore 的 MCP server `nexuscore` 提供（名字可能带 mcp__nexuscore__ 前缀），清单已按本会话授权裁剪，清单外的工具不要尝试。",
              };
      const rawInjection = this.memoryInjectionFor(id, fresh, toolFacts);
      if (rawInjection?.degradation_labels.includes("memory_unavailable") && takeoverWarning === null) {
        this.emit(id, turnId, "adapter.warning", {
          code: "MEMORY_UNAVAILABLE_DEGRADED",
          message: localized(OUTAGE_WARNING),
        });
      }
      const planned =
        bridge !== undefined
          ? bridge.planInjection(fresh, rawInjection)
          : { injection: rawInjection, delivery: "full" as const, commit: () => undefined };
      // C16：这轮真投了什么进会话事件。没投（缓存命中）也记——用户
      // 问「这轮它读了我的记忆吗」，答案不能靠猜。索引文本原样带上，
      // 界面点开看的就是模型看到的那份。
      if (rawInjection !== null && (rawInjection.injected.length > 0 || rawInjection.degradation_labels.length > 0)) {
        const deliveredText =
          planned.delivery === "none"
            ? ""
            : planned.injection?.index_text || planned.injection?.instruction_template || "";
        this.emit(id, turnId, "memory.injected", {
          delivery: planned.delivery,
          harness: fresh.harness,
          scopes: rawInjection.injected.map((scope) => ({
            ...scope,
            name: rawInjection.scopes.find((item) => item.id === scope.scope_id)?.name ?? scope.scope_id,
          })),
          index_text: deliveredText,
          injected_bytes: Buffer.byteLength(deliveredText, "utf8"),
          token_estimate: estimateTokens(deliveredText, fresh.harness),
          degradation_labels: rawInjection.degradation_labels,
        });
      }
      // C5：prompt 本身在入口已经拦/脱敏过了，这里剩工作区暴露面
      // 提醒（有界深扫）。没有操作系统沙箱，提醒不假装是隔离。
      const scan = preRunSecretScan(text, fresh.workspace_path);
      const scanNote = secretScanWarning(scan);
      if (scanNote) {
        this.emit(id, turnId, "adapter.warning", { code: "SECRET_SCAN", message: scanNote });
      }
      // B4：原生续接失败的交接投这一次。存的 user_text 保持原样，
      // 只有执行器看到的文本前面多一份交接。
      // 清 pending 挪到轮次真成功时（finishTurn）：以前开跑前就清，
      // 带着交接的这一轮要是撞网络失败了，交接就没了，下一轮的
      // 全新会话照样什么都不知道。
      const handoff = fresh.pending_handoff ?? null;
      // B9：受管规则真进运行（首轮和交接轮），优先级在配置面可配。
      // 接缝：盲审和内部会话不注入。用户的全局规则进了审查员的
      // 上下文，C11 核验里 clean_profile 的 unverified 就又多一条
      // 真泄漏；记忆提取也不该被聊天风格规则改写。
      const rulesHeld = (fresh.kind ?? "user_chat") === "internal"
        || this.store.findReviewRunByReviewerSession(fresh.id) !== undefined;
      const rules = !rulesHeld && (ordinal === 1 || handoff !== null) ? managedRulesText(this.store, fresh.workspace_path) : "";
      // await bridge.prepareTurn 期间若触发了紧急停止，拒绝继续启动适配器。
      new EmergencyStop(this.store).assertClear("这一轮模型调用");
      const run = entry.adapter.run({
        session_id: id,
        turn_id: turnId,
        ordinal,
        text: [rules, handoff, text + (preparedAttachments?.promptSuffix ?? "")].filter((x) => x).join("\n\n---\n\n"),
        ...(preparedAttachments && preparedAttachments.native.length > 0 ? { attachments: preparedAttachments.native } : {}),
        harness_session_id: fresh.harness_session_id,
        // 实例层算好的模型优先（mcode 要 slug/model，cc-haha 不能落到写死的 grok）。
        model: prepared?.context.model ?? fresh.model,
        effort: fresh.effort,
        permission_mode: fresh.permission_mode,
        workspace_path: fresh.workspace_path,
        harness_slot: fresh.harness_slot,
        harness_profile: fresh.harness_profile,
        signal: abort.signal,
        memory_injection: planned.injection,
        instance_run: prepared?.context ?? null,
        tool_channel: channel?.handle ?? null,
        injection_delivery: planned.delivery,
        permission,
        approval: approvalCallback,
        approval_waiting: () => this.approvals.isWaiting(turnId),
      });
      this.live.set(id, {
        turnId,
        sessionId: id,
        cancel: () => run.cancel(),
        abort,
        receiptId,
        usage: new UsageAccumulator(fresh.harness),
        toolCalls: 0,
        modelActual: null,
        budgetStopped: null,
        breakerKey,
        startedAt: Date.now(),
        warnings: scanNote ? [{ code: "SECRET_SCAN", message: scanNote }] : [],
        injection: {
          delivery: planned.delivery,
          tools: channel?.handle.tools.length ?? 0,
          has_memory: planned.injection !== null,
        },
        nativeAtStart: fresh.harness_session_id,
        pendingNativeId: null,
        runRetries: runRetriesOf(prepared?.context.run_retries),
        handoffText: handoff,
      });
      handedOff = true;
      const toDispose = prepared;
      void this.drive(turnId, id, run.events, {
        channel,
        commitInjection: planned.commit,
      }).finally(() => toDispose?.dispose());

      return { turn_id: turnId, user_item_id: userItemId, session, budget_receipt_id: receiptId };
    } catch (error) {
      startError = error;
      throw error;
    } finally {
      if (!handedOff) {
        if (turnInserted) {
          try {
            this.finishTurn(id, insertedTurnId, "failed", toTurnError(startError), undefined);
          } catch {
            try {
              const failedAt = new Date().toISOString();
              this.store.updateTurn(insertedTurnId, { status: "failed", ended_at: failedAt });
              this.store.updateSession(id, { status: "idle", updated_at: failedAt });
            } catch {
              // 兜底失败不掩盖原始错误。
            }
          }
        }
        prepared?.dispose();
        // 过了闸但轮次没真启动（adapter.run 抛等）：预留当场释放，别等启动恢复扫。
        if (admittedReceiptId !== null) this.budgetGate.release(admittedReceiptId, "turn_start_failed");
        // 桥起来了但轮次没启动：capability 当场吊销，不留活凭据。
        void startedChannel?.close().catch(() => undefined);
      }
      this.posting.delete(id);
    }
  }

  /**
   * D3 消息队列（同时关掉 B1 的父会话排队）：交互消息撞上正在跑的
   * 轮次不再硬拒，进队列，轮次结束按序自动发。内部入口（团队唤醒、
   * 使命、记忆）照旧拿 SESSION_BUSY——它们的重试和退避靠这个信号，
   * 悄悄替它们排队会把两套状态机搅在一起。
   *
   * steer 如实标：五家在 NexusCore 的运行方式里都没有中途插话通道
   * （探针证据在 docs/evidence/stage7-attachments/），所以这里只有
   * 排队，不假装插进去了。
   */
  async sendMessage(
    id: string,
    text: string,
    opts: { attachmentIds?: readonly string[]; queue?: boolean; secretScanAllow?: readonly string[]; secretScanRemember?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const row = this.requireSession(id);
    if (row.archived_at) {
      throw new HttpError(ERROR_CODES.SESSION_BUSY,
        loc("这个会话归档了，先恢复再发", "This session is archived; restore it before sending"),
        loc("归档不是删除，恢复后历史和原生上下文都还在", "Archiving isn't deleting — history and native context come back with it"));
    }
    const busy = row.status === "running" || this.live.has(id) || this.posting.has(id);
    if (busy && opts.queue !== false) {
      // 排队前照样全验：附件不支持、文本里有秘密，现在就说，别等
      // 半小时后自动发送时才失败给空气看。秘密扫描的文本半边借
      // postMessage 的规则——这里只拦附件和明显的文本命中。
      const findings = scanPromptSecrets(text);
      const remembered = new Set(
        (this.store.db.prepare("SELECT fingerprint FROM secret_scan_allowlist").all() as unknown as { fingerprint: string }[]).map((r) => r.fingerprint),
      );
      const blocked = findings.filter((f) => !remembered.has(f.fingerprint) && !(opts.secretScanAllow ?? []).includes(f.fingerprint));
      if (findings.length > 0 && blocked.length === 0) {
        // 放行过的秘密也不能进队列：队列要落库等轮次，秘密不许在
        // 库里躺着。等会话空了直接发，事件库里存的始终是脱敏版。
        throw new HttpError(ERROR_CODES.SESSION_BUSY,
          loc("这条消息里有你放行过的秘密，不能进队列落库", "This message holds a secret you released, so it can't sit in the queue on disk"),
          loc("等本轮结束直接发；或者把秘密拿掉再排队", "Send it directly once this turn ends, or take the secret out and queue it"));
      }
      if (blocked.length > 0) {
        throw new HttpError(ERROR_CODES.RUNTIME_SECRET_SCAN_BLOCKED,
          loc("这条要排队的消息里有疑似秘密，先拦下来问你", "This message you wanted to queue contains something that looks like a secret, so it's paused for your call"),
          loc("确认放行后重新发送", "Confirm the release, then send again"), { findings: blocked });
      }
      if (opts.attachmentIds && opts.attachmentIds.length > 0) {
        assertAttachmentsSendable(this.store, row, getAttachments(this.store, id, opts.attachmentIds), opts.secretScanAllow ?? []);
      }
      const item = enqueue(this.store, id, text, opts.attachmentIds ?? []);
      return {
        queued: true, queue_item: queueView(item),
        queue: listQueue(this.store, id).map(queueView),
        session: this.getSession(id),
        note: localized(loc(
          "会话正在跑，这条进了队列。轮次结束会按序自动发；这家没有中途插话通道，所以它不会插进正在跑的轮次里",
          "The session is running, so this joined the queue. It goes out in order when the turn ends; this executor has no mid-turn channel, so it won't slip into the running turn",
        )),
      };
    }
    const result = await this.postMessage(id, text, {}, {
      ...(opts.attachmentIds ? { attachmentIds: opts.attachmentIds } : {}),
      ...(opts.secretScanAllow ? { secretScanAllow: opts.secretScanAllow } : {}),
      ...(opts.secretScanRemember !== undefined ? { secretScanRemember: opts.secretScanRemember } : {}),
    });
    return { queued: false, ...result };
  }

  /**
   * 轮次结束后排空队列。取消的轮次不自动续发（用户按取消多半是想
   * 停下来看看，队列留着，界面上有「继续发送」）；紧急停止期间整
   * 队冻结。发送失败的那条标 failed 并停下，不跳过去发后面的——
   * 顺序就是用户说话的顺序。
   */
  async drainQueue(id: string, opts: { explicit?: boolean } = {}): Promise<{ sent: string | null; reason?: string }> {
    if (new EmergencyStop(this.store).engaged()) return { sent: null, reason: "emergency_stop" };
    if (new GlobalPause(this.store).paused() && opts.explicit !== true) return { sent: null, reason: "global_paused" };
    if (this.live.has(id) || this.posting.has(id)) return { sent: null, reason: "busy" };
    // 队首说了算。以前这里 find(queued) 会跳过失败的队首去发后面
    // 的，和上面那句「顺序就是用户说话的顺序」正好反着，接缝测试抓的。
    // held 是备份恢复带过来的：自动路径不碰，用户在新机器上点了
    // 「继续发送」（explicit）才把这个会话的 held 一起放开。
    const head = listQueue(this.store, id)[0];
    if (!head) return { sent: null, reason: "empty" };
    if (head.status === "failed") return { sent: null, reason: "failed_head" };
    if (head.status === "held" && opts.explicit !== true) return { sent: null, reason: "held" };
    if (opts.explicit === true) {
      this.store.db.prepare("UPDATE session_queue SET status='queued', last_error=NULL, updated_at=? WHERE session_id=? AND status='held'")
        .run(new Date().toISOString(), id);
    }
    const next = listQueue(this.store, id)[0];
    if (!next || next.status !== "queued") return { sent: null, reason: next?.status ?? "empty" };
    try {
      const result = await this.postMessage(id, next.text, {}, {
        attachmentIds: JSON.parse(next.attachment_ids_json) as string[],
      });
      this.store.db.prepare("DELETE FROM session_queue WHERE id = ?").run(next.id);
      return { sent: result.turn_id };
    } catch (error) {
      if (error instanceof HttpError && error.code === ERROR_CODES.SESSION_BUSY) return { sent: null, reason: "busy" };
      this.store.db.prepare("UPDATE session_queue SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
        .run(error instanceof Error ? error.message.slice(0, 500) : String(error), new Date().toISOString(), next.id);
      return { sent: null, reason: "failed" };
    }
  }

  /**
   * C6：取消全部在跑轮次（紧急停止和使命暂停共用）。逐轮尽力取消，
   * 一轮失败不挡其余的；进程树清理在各适配器的 cancel 里（POSIX
   * 进程组 / Windows taskkill，公共运行时已有）。审批等待中的轮次
   * 也在 live 里，cancel 会先作废它的审批。
   */
  async cancelAll(sessionIds?: readonly string[]): Promise<{
    cancelled: { session_id: string; turn_id: string }[];
    failed: { session_id: string; error: string }[];
  }> {
    const targets = [...this.live.keys()].filter(
      (id) => sessionIds === undefined || sessionIds.includes(id),
    );
    const cancelled: { session_id: string; turn_id: string }[] = [];
    const failed: { session_id: string; error: string }[] = [];
    for (const id of targets) {
      try {
        const result = await this.cancel(id);
        cancelled.push({ session_id: id, turn_id: result.turn_id });
      } catch (error) {
        // 刚好自己跑完的不算失败。
        if (error instanceof HttpError && error.code === ERROR_CODES.SESSION_NOT_RUNNING) continue;
        failed.push({ session_id: id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { cancelled, failed };
  }

  /** 在跑轮次的会话 id（紧急停止/暂停对账用）。 */
  liveSessionIds(): string[] {
    return [...this.live.keys()];
  }

  async cancel(id: string): Promise<{ turn_id: string }> {
    const live = this.live.get(id);
    if (!live) {
      throw new HttpError(ERROR_CODES.SESSION_NOT_RUNNING, loc("没有正在运行的轮次", "No turn is running"), loc("先发送消息", "Send a message first"));
    }
    // A7：先作废挂着的审批（promise 以拒绝解开），原生进程才不会
    // 在取消后还等一个永远不来的决定。
    this.approvals.cancelTurn(live.turnId, "轮次被取消，审批作废");
    try {
      await live.cancel();
    } finally {
      live.abort.abort();
    }
    return { turn_id: live.turnId };
  }

  eventsPage(
    afterSeq: number,
    limit: number,
    sessionId?: string,
    opts?: { beforeSeq?: number; tail?: boolean },
  ): { events: NexusEvent[]; last_seq: number; first_seq: number | null; head_seq: number; has_more: boolean } {
    const head = this.store.headSeq();
    if (opts?.beforeSeq !== undefined || opts?.tail === true) {
      const before = opts.beforeSeq ?? null;
      const rows = this.store.listEventsBefore(before, limit, sessionId);
      const events = rows.map(decodeEvent);
      const first = events.length === 0 ? null : events[0]!.seq;
      const last = events.length === 0 ? (before ?? head) : events[events.length - 1]!.seq;
      const hasMore = first !== null && this.store.countEventsBefore(first, sessionId) > 0;
      return { events, last_seq: last, first_seq: first, head_seq: head, has_more: hasMore };
    }
    const rows = this.store.listEvents(afterSeq, limit, sessionId);
    const events = rows.map(decodeEvent);
    const first = events.length === 0 ? null : events[0]!.seq;
    const last = events.length === 0 ? afterSeq : events[events.length - 1]!.seq;
    const hasMore = this.store.countEventsAfter(last, sessionId) > 0;
    return { events, last_seq: last, first_seq: first, head_seq: head, has_more: hasMore };
  }

  private async drive(
    turnId: string,
    sessionId: string,
    events: AsyncIterable<AdapterEvent>,
    turnHooks?: { channel: PreparedTurnChannel | null; commitInjection: () => void },
  ): Promise<void> {
    const live = this.live.get(sessionId);
    let failed: TurnError | null = null;
    let sawTerminal = false;
    try {
      for await (const event of events) {
        if (this.live.get(sessionId)?.turnId !== turnId) {
          await turnHooks?.channel?.close().catch(() => undefined);
          return;
        }
        this.applyAdapterEvent(sessionId, turnId, event);
        if (live?.budgetStopped) break;
      }
    } catch (error) {
      if (isClosed(error)) {
        await turnHooks?.channel?.close().catch(() => undefined);
        return;
      }
      if (live?.budgetStopped) {
        // 闸停的轮次：适配器被取消后抛什么都一样，终态按预算超限记。
      } else if (isAbort(error)) {
        sawTerminal = true;
        this.finishTurn(sessionId, turnId, "cancelled", null, live);
      } else {
        failed = toTurnError(error);
      }
    } finally {
      if (this.live.get(sessionId)?.turnId === turnId) {
        this.live.delete(sessionId);
      }
    }

    // A8：轮次不管怎么结束，capability 都跟着桥一起死。注入状态只在
    // 真成功时记——首轮撞 401 失败了，下一轮还得投全份。
    const succeeded = !sawTerminal && failed === null && !live?.budgetStopped;
    try {
      if (!sawTerminal && live?.budgetStopped) {
        this.finishTurn(sessionId, turnId, "failed", {
          code: ERROR_CODES.BUDGET_EXCEEDED,
          message: live.budgetStopped,
          hint: "已计量部分照常入账；追加预算或等窗口重置后再继续",
        }, live);
      } else if (!sawTerminal) {
        this.finishTurn(sessionId, turnId, failed ? "failed" : "succeeded", failed, live);
      }
      if (succeeded) turnHooks?.commitInjection();
    } catch (error) {
      if (!isClosed(error)) throw error;
    } finally {
      this.approvals.cancelTurn(turnId);
      await turnHooks?.channel?.close().catch(() => undefined);
    }
    // D7/D2/D3：产物回填、全文索引、队列续发。都放在终态和桥关闭
    // 之后；取消的轮次不自动续发队列（见 drainQueue）。
    try {
      recordTurnArtifacts(this.store, sessionId, turnId);
      indexTurn(this.store, sessionId, turnId, this.options?.privateSessionIds);
    } catch { /* 派生数据失败不拖垮轮次 */ }
    const finalStatus = this.store.getTurn(turnId)?.status;
    if (finalStatus === "succeeded" || finalStatus === "failed") {
      void this.drainQueue(sessionId).catch(() => undefined);
    }
  }

  private applyAdapterEvent(sessionId: string, turnId: string, event: AdapterEvent): void {
    if (event.type === "harness.session") {
      const harnessSessionId = (event.data as { harness_session_id: string }).harness_session_id;
      const now = new Date().toISOString();
      const live = this.live.get(sessionId);
      const previous =
        live !== undefined && live.turnId === turnId
          ? live.nativeAtStart
          : (this.store.getSession(sessionId)?.harness_session_id ?? null);
      if (harnessSessionId === previous) return;
      if (previous !== null && live !== undefined && live.turnId === turnId) {
        // 续接这一轮报来一个不一样的 ID，先暂存，终态再判。
        //
        // cc-haha 真测（2026-12-20）：续接失败的轮次照样先发 init 带
        // 全新 ID，然后才报 SESSION_NOT_FOUND。以前这里立刻覆写加排
        // 交接，于是唯一能恢复的旧 ID 被毁，之后 16 轮都拿着从来不
        // 存在的 ID 去续接，每轮再换一个假 ID。执行器真悄悄新建并
        // 跑成功时这个 ID 是真的（BUG-A3-1 那种），失败/取消/预算
        // 停时它什么都证明不了——所以成功才落库、才排交接。
        live.pendingNativeId = harnessSessionId;
        return;
      }
      // 首个原生 ID（库里还没有）：没有可毁的恢复机会，照常立刻落。
      this.store.updateSession(sessionId, {
        harness_session_id: harnessSessionId,
        harness_locked: 1,
        updated_at: now,
      });
      this.store.updateTurn(turnId, { harness_session_id: harnessSessionId });
      if (live !== undefined && live.turnId === turnId) live.nativeAtStart = harnessSessionId;
      this.emit(sessionId, turnId, "harness.session", { harness_session_id: harnessSessionId });
      this.emitSession(sessionId);
      return;
    }
    if (event.type === "usage") {
      // B2-1：不再无条件覆盖。累加器按这家的语义合并（增量求和、累计取
      // 最新、重复行去重），turn 和账本看到的是同一个数。
      const live = this.live.get(sessionId);
      const raw = normalizeUsage((event.data as { usage: unknown }).usage);
      if (live === undefined || live.turnId !== turnId) return;
      if (!live.usage.push(raw)) return;
      const usage = live.usage.toUsage();
      if (usage === null) return;
      this.store.updateTurn(turnId, { usage_json: JSON.stringify(usage) });
      this.emit(sessionId, turnId, "usage", { usage });
      // B3-2：运行中检查。超了硬上限就停这一轮，不等它把池子烧穿才发现。
      // 正在跑的那一次第三方请求截不断，收据会如实记超了多少。
      const denial = this.budgetGate.checkInFlight(live.receiptId, live.usage.merged());
      if (denial !== null && live.budgetStopped === null) {
        live.budgetStopped = denial.message;
        this.emit(sessionId, turnId, "adapter.warning", {
          code: ERROR_CODES.BUDGET_EXCEEDED,
          message: denial.message,
        });
        void live.cancel().catch(() => undefined);
        live.abort.abort();
      }
      return;
    }
    if (event.type === "item.tool_call") {
      const live = this.live.get(sessionId);
      if (live !== undefined && live.turnId === turnId) live.toolCalls += 1;
    }
    if (event.type === "model.replaced") {
      const parsed = eventDataSchemas["model.replaced"].safeParse(event.data);
      const live = this.live.get(sessionId);
      if (parsed.success && live !== undefined && live.turnId === turnId) {
        live.modelActual = parsed.data.actual;
      }
    }
    if (event.type === "adapter.warning") {
      const liveWarn = this.live.get(sessionId);
      const warnData = event.data as { code?: string; message?: string };
      if (liveWarn !== undefined && liveWarn.turnId === turnId && liveWarn.warnings.length < 20) {
        liveWarn.warnings.push({ code: warnData.code ?? "?", message: (warnData.message ?? "").slice(0, 1200) });
      }
      // mcode model.replaced 的 v1 载体（契约 v2 有结构化事件）：实际模型
      // 进收据，画像和预算不再记错 combo。
      const data = event.data as { code?: string; message?: string };
      const live = this.live.get(sessionId);
      if (data.code === "MODEL_REPLACED" && live !== undefined) {
        const match = /model_actual=([^\s]+)/.exec(data.message ?? "");
        if (match) live.modelActual = match[1] as string;
      }
    }
    const parsed = eventDataSchemas[event.type].safeParse(event.data);
    if (!parsed.success) {
      this.emit(sessionId, null, "adapter.warning", {
        code: ERROR_CODES.ADAPTER_INCOMPATIBLE,
        message: `适配器事件 ${event.type} 字段不合法，已丢弃`,
      });
      return;
    }
    this.emit(sessionId, turnId, event.type, parsed.data as EventDataMap[typeof event.type]);
  }

  private finishTurn(
    sessionId: string,
    turnId: string,
    status: "succeeded" | "failed" | "cancelled",
    error: TurnError | null,
    live?: LiveTurn,
  ): void {
    // 核销先于轮次终态事件：看到 turn.completed 的人查账，账已经在了。
    // 没真调用到模型（未登录之类）释放预留；调用了但没计量，按预留额
    // unknown 保守结算；部分计量按已有数结算并标 partial。
    if (live !== undefined) {
      // A9：结局喂断路器（取消不算失败），诊断进收据——未知事件、
      // 截断、降级、注入构成和耗时都不许无声。
      if (status !== "cancelled" && live.breakerKey.harness !== "mock") {
        const breakerState = this.breakers.record(live.breakerKey, {
          ok: status === "succeeded",
          error_code: error?.code ?? null,
          error_class: error?.error_class ?? null,
          message: error?.message ?? "",
          retry_after_ms: error?.retry_after_ms ?? null,
        });
        if (breakerState && breakerState.state === "open") {
          try {
            this.onBreakerOpened?.(breakerState);
          } catch {
            // 冷却记录异常不应破坏轮次收尾。
          }
        }
      }
      const diagnostics = {
        duration_ms: Date.now() - live.startedAt,
        injection: live.injection,
        warnings: live.warnings,
        error_class: error?.error_class ?? null,
      };
      const merged = live.usage.merged();
      if (!merged.seen && error !== null && NO_CALL_ERROR_CODES.has(error.code)) {
        this.budgetGate.release(live.receiptId, `no_call:${error.code}`, diagnostics);
      } else {
        this.budgetGate.settle(live.receiptId, {
          merged,
          outcome: live.budgetStopped ? "budget_stopped" : status,
          toolCalls: live.toolCalls,
          modelActual: live.modelActual,
          diagnostics,
        });
      }
    }
    const now = new Date().toISOString();
    const sessionStatus = status === "failed" ? "error" : "idle";
    this.store.transaction(() => {
      this.store.updateTurn(turnId, {
        status,
        error_json: error ? JSON.stringify(error) : null,
        ended_at: now,
      });
      // 有一轮真成功也锁：有的家成功轮次不回原生 ID，上下文照样已经在了。
      this.store.updateSession(sessionId, {
        status: sessionStatus,
        updated_at: now,
        ...(status === "succeeded" ? { harness_locked: 1 } : {}),
      });
    });
    // 原生 ID 的账在终态之后、turn.completed 之前结：看到完成事件的
    // 人（团队 worker）读会话时，ID 和交接都已经是这一轮的结论了。
    if (live !== undefined) this.settleNativeSession(sessionId, turnId, status, error, live);
    this.emit(sessionId, turnId, "turn.completed", { turn_id: turnId, status, error }, now);
    this.emitSession(sessionId);
  }

  /**
   * 一轮结束时原生会话怎么收口（cc-haha 真测的修法）。
   *
   * - 成功且执行器悄悄新建了：新 ID 是真的，落库、发降级警告、排交接。
   * - 失败/取消：这轮报来的新 ID 一律不认，旧 ID 原地不动。续接失败
   *   可能是原生会话真没了，也可能是它还没落盘/暂时看不见——保留
   *   旧 ID，退避后的重试还有机会真续上。
   * - 同一个旧 ID 连着报 SESSION_NOT_FOUND 到上限（首发 + 实例的重试
   *   次数）：别再拿它死磕。清掉 ID、排结构化交接，下一轮全新建并
   *   带着交接跑，成员不至于永远卡在一条投不出去的消息上。
   * - 这轮带出去的交接只有成功才算送到。
   */
  private settleNativeSession(
    sessionId: string,
    turnId: string,
    status: "succeeded" | "failed" | "cancelled",
    error: TurnError | null,
    live: LiveTurn,
  ): void {
    const now = new Date().toISOString();
    if (status === "succeeded" && live.handoffText !== null) {
      // 只清这轮投出去的那份；中途若排了新交接，不许顺手抹掉。
      const current = this.store.getSession(sessionId)?.pending_handoff ?? null;
      if (current === live.handoffText) {
        this.store.updateSession(sessionId, { pending_handoff: null });
        this.store.db
          .prepare(
            "UPDATE session_native_replacements SET delivered_at = ? WHERE session_id = ? AND delivered_at IS NULL AND handoff_text = ?",
          )
          .run(now, sessionId, live.handoffText);
      }
    }

    const previous = live.nativeAtStart;
    const candidate = live.pendingNativeId;
    if (status === "succeeded" && previous !== null && candidate !== null && candidate !== previous) {
      // BUG-A3-1：resume 失败、CLI 悄悄开了新原生会话而且真跑成了，
      // 上下文其实断了。不许静默覆写：警告把旧 ID 留在事件史里，
      // 降级落表，下一轮带结构化交接。
      this.emit(sessionId, turnId, "adapter.warning", {
        code: "NATIVE_SESSION_REPLACED",
        message: `原生续接失败，执行器新建了会话并跑成了这一轮（旧 ${previous} → 新 ${candidate}），此前的原生上下文没有带过来；下一轮会带结构化交接，但那不是完整恢复`,
      });
      const handoff = buildNativeReplacementHandoff(this.store, sessionId, previous, candidate);
      this.store.transaction(() => {
        this.store.db
          .prepare(
            `INSERT INTO session_native_replacements
               (id, session_id, turn_id, previous_native_id, new_native_id, handoff_text, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(randomUUID(), sessionId, turnId, previous, candidate, handoff, now);
        this.store.updateSession(sessionId, {
          harness_session_id: candidate,
          harness_locked: 1,
          pending_handoff: handoff,
          updated_at: now,
        });
        this.store.updateTurn(turnId, { harness_session_id: candidate });
      });
      this.emit(sessionId, turnId, "harness.session", { harness_session_id: candidate });
      return;
    }
    if (status === "succeeded" || previous === null) return;

    const verdict = error === null ? null : retryActionOf(error);
    const resumeLost = status === "failed" && verdict?.error_class === "session_not_found";
    if (candidate !== null && candidate !== previous) {
      this.emit(sessionId, turnId, "adapter.warning", {
        code: "NATIVE_SESSION_ID_DISCARDED",
        message:
          `这一轮${status === "cancelled" ? "被取消" : "失败了"}，执行器中途报来的新原生 ID（${candidate}）不认：` +
          `它证明不了新会话真存在，覆写只会毁掉旧 ID（${previous}）的恢复机会。会话还指着旧 ID。`,
      });
    }
    if (!resumeLost) return;

    // 连败数从轮次史现数：同一个旧 ID、从最新往回连着报
    // SESSION_NOT_FOUND 的轮次。重启不失忆，也不用再养一份计数器
    // 和轮次史对账。中间有任何别的结局（成功、别的错误、取消）就断。
    const rows = this.store.db
      .prepare(
        "SELECT status, harness_session_id, error_json FROM turns WHERE session_id = ? ORDER BY ordinal DESC LIMIT 32",
      )
      .all(sessionId) as unknown as Array<{
      status: string;
      harness_session_id: string | null;
      error_json: string | null;
    }>;
    let streak = 0;
    for (const row of rows) {
      let code: string | null = null;
      try {
        code = row.error_json ? ((JSON.parse(row.error_json) as { code?: unknown }).code as string) : null;
      } catch {
        code = null;
      }
      if (
        row.status !== "failed" ||
        row.harness_session_id !== previous ||
        code !== ERROR_CODES.HARNESS_SESSION_NOT_FOUND
      ) {
        break;
      }
      streak += 1;
    }
    const limit = 1 + live.runRetries;
    if (streak < limit) {
      this.emit(sessionId, turnId, "adapter.warning", {
        code: "NATIVE_SESSION_RESUME_FAILED",
        message:
          `执行器说原生会话（${previous}）不存在（连着第 ${streak}/${limit} 次）。旧 ID 先留着——` +
          "它可能只是还没落盘，退避后重试还有机会真续上。连败到上限才会放手它、带交接新建。",
      });
      return;
    }
    const handoff = buildNativeReplacementHandoff(this.store, sessionId, previous, null);
    this.store.transaction(() => {
      this.store.db
        .prepare(
          `INSERT INTO session_native_replacements
             (id, session_id, turn_id, previous_native_id, new_native_id, handoff_text, created_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(randomUUID(), sessionId, turnId, previous, handoff, now);
      // 只清 ID 不解锁执行器：上下文的账还在这家，交接也是按这家拼的。
      this.store.updateSession(sessionId, {
        harness_session_id: null,
        pending_handoff: handoff,
        updated_at: now,
      });
    });
    this.emit(sessionId, turnId, "adapter.warning", {
      code: "NATIVE_SESSION_LOST_HANDOFF",
      message:
        `原生会话（${previous}）连着 ${streak} 次都续不上，执行器一直说它不存在。NexusCore 已经放手那个 ID，` +
        "下一轮会新建原生会话并带着结构化交接（团队、任务、和你有关的最近消息）。这不是完整恢复，细节拿不准模型会问。",
    });
  }

  private emit<T extends EventType>(
    sessionId: string,
    turnId: string | null,
    type: T,
    data: EventDataMap[T],
    ts: string = new Date().toISOString(),
  ): NexusEvent {
    // C5：先脱敏再截断，落库和广播用同一份。成员读 .env 的输出
    // 到这里就只剩 <redacted:...>，事件库、事件流、备份都搜不到原文。
    const safe = capEventData(redactDeep(data)) as Record<string, unknown>;
    const row = this.store.appendEvent({
      session_id: sessionId,
      turn_id: turnId,
      ts,
      type,
      data_json: JSON.stringify(safe),
    });
    const event: NexusEvent = {
      seq: row.seq,
      session_id: sessionId,
      turn_id: turnId,
      ts,
      type,
      data: safe,
    };
    for (const listener of this.listeners) listener(event);
    return event;
  }

  /** C16：记忆服务/自动化把事件写进会话流的正式口（广播和落库都走 emit）。 */
  recordMemoryEvent<T extends "memory.extracted" | "memory.saved">(
    sessionId: string,
    turnId: string | null,
    type: T,
    data: EventDataMap[T],
  ): void {
    if (this.store.getSession(sessionId) === undefined) return;
    this.emit(sessionId, turnId, type, data);
  }

  private emitSession(sessionId: string): NexusEvent {
    const view = this.getSession(sessionId);
    return this.emit(sessionId, null, "session.updated", { session: view });
  }

  private viewOf(row: SessionRow): SessionView {
    return toView(row, this.store.lastSeqForSession(row.id));
  }

  private requireSession(id: string): SessionRow {
    const row = this.store.getSession(id);
    if (!row) {
      throw new HttpError(ERROR_CODES.SESSION_NOT_FOUND, loc("会话不存在", "Session doesn't exist"), loc("检查会话 id", "Check the session id"));
    }
    return row;
  }

  /**
   * CT3-BE-06：取本轮的记忆注入清单。
   * provider 抛异常时降级为「关闭原生记忆 + 不注入模板」，绝不吞掉会话主流程。
   */
  private memoryInjectionFor(
    id: string,
    session: SessionRow,
    tools?: TurnToolFacts,
  ): MemoryInjection | null {
    const provider = this.options?.memoryInjection;
    if (provider === undefined) return null;
    try {
      const injection = provider(session, tools);
      return injection ?? null;
    } catch {
      return {
        session_id: id,
        scopes: [],
        // C10：降级说人话。模板明说长期记忆暂不可用、不许建后备记忆；
        // injection 非 null，所以各家的原生关闭开关照常带着（T14）。
        instruction_template: OUTAGE_TEMPLATE,
        index_text: "",
        token_estimate: 0,
        truncated: false,
        memory_enabled: false,
        read_only: false,
        degradation_labels: ["memory_unavailable"],
        injected: [],
        generated_at: new Date().toISOString(),
      };
    }
  }

  private requireAdapter(id: string): RegisteredAdapter {
    const entry = this.registry.get(id);
    if (!entry) {
      throw new HttpError(ERROR_CODES.HARNESS_NOT_FOUND, loc(`执行器 ${id} 不存在`, `Executor ${id} doesn't exist`), loc("查看 /harnesses", "See /harnesses"));
    }
    return entry;
  }

  private async requireRunnable(
    entry: RegisteredAdapter,
    allowNotConfigured = false,
  ): Promise<HarnessDescriptor> {
    const descriptor = await this.registry.describe(entry);
    this.assertRunnable(descriptor, allowNotConfigured);
    return descriptor;
  }

  private assertRunnable(descriptor: HarnessDescriptor, allowNotConfigured = false): void {
    // A1：拦的是「没装/明确没登录/被封」，不是「未验证」。未验证的能跑，
    // 界面靠 run_warning 把话说在前头；用户显式选了它，就是显式放行。
    // A4：适配器的「未配置」看的是全局目录，不认实例。绑了实例的会话
    // 由实例层校验凭据和登录态，这里只继续拦没装/被封/不支持。
    if (allowNotConfigured && descriptor.availability === "not_configured") return;
    if (!honestStateOf(descriptor).runnable) {
      throw unavailableError(descriptor.availability, descriptor.unavailable_reason);
    }
  }
}

function defaultModel(descriptor: HarnessDescriptor): string | null {
  const models = descriptor.models;
  return models.find((model) => model.is_default)?.id ?? models[0]?.id ?? null;
}

function isClosed(error: unknown): boolean {
  return error instanceof Error && error.message.includes("database is not open");
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.message === "aborted");
}

function toTurnError(error: unknown): TurnError {
  if (error instanceof NxcError) {
    const d = error.details;
    return {
      code: error.code,
      message: error.message,
      hint: error.hint,
      error_class: typeof d["error_class"] === "string" ? d["error_class"] : null,
      disposition: (typeof d["disposition"] === "string" ? d["disposition"] : null) as TurnError["disposition"],
      retryable: typeof d["retryable"] === "boolean" ? d["retryable"] : null,
      retry_after_ms: typeof d["retry_after_ms"] === "number" ? d["retry_after_ms"] : null,
    };
  }
  return {
    code: ERROR_CODES.HARNESS_EXEC_FAILED,
    message: "执行器运行失败",
    hint: "可重试或更换执行器",
  };
}

function decodeEvent(row: {
  seq: number;
  session_id: string;
  turn_id: string | null;
  ts: string;
  type: string;
  data_json: string;
}): NexusEvent {
  return {
    seq: row.seq,
    session_id: row.session_id,
    turn_id: row.turn_id,
    ts: row.ts,
    type: row.type,
    data: JSON.parse(row.data_json) as Record<string, unknown>,
  };
}

export type { TurnRow };

/** A7：完全放行的显式确认闸。界面弹确认后带 confirm_full_access: true。 */
function assertFullAccessConfirmed(
  mode: string | null | undefined,
  confirmed: boolean | undefined,
): void {
  if (isFullAccessChoice(mode) && confirmed !== true) {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc("完全放行需要显式确认：这个会话将能写任何文件、跑任何命令，NexusCore 不会再问你", "Full access needs explicit confirmation: this session will be able to write any file and run any command, and NexusCore won't ask you again"),
      loc("确认后带 confirm_full_access: true 重新提交；拿不准就用默认的「工作区内自动、工作区外和网络要批」", "Confirm, then resubmit with confirm_full_access: true. If you're unsure, use the default: automatic inside the workspace, approval for anything outside it and for the network"),
      { permission_mode: mode },
    );
  }
}
