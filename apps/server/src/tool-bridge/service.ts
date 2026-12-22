/**
 * A8 工具桥本体：轮次级凭据、按授权裁剪的工具清单、调用审计、预算接点、
 * 每轮一个 loopback 桥（stdio shim / 受控 CLI 都转发到它）、注入增量规划。
 *
 * 威胁模型照契约 v2 草案 §5：模型有 shell，配置里的东西它读得到，所以
 * 目标不是藏住，而是它读到的 capability 只能调本会话本来就有权的工具、
 * 轮次结束即失效、不进日志事件、不跨会话。nxs_ 长效凭据永远不出服务端
 * 进程——工具端点从这一包起只认 nxt_ 轮次凭据（主人本人的令牌除外，
 * 那是桌面端在用），自报请求头那套 C1 已经埋了，桥不把它挖出来。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ERROR_CODES,
  MEMORY_TOOL_NEEDS,
  sessionMemoryAccess,
  type InjectionDelivery,
  type MemoryInjection,
  type ToolChannelHandle,
} from "@nexuscore/contracts";
import type { SessionRow, Store } from "../db.js";
import { HttpError } from "../errors.js";
import type { MemoryService } from "../memory/service.js";
import { handleMcpMessage } from "./mcp.js";
import { redactDeep, redactText, summarizeArgs } from "./redact.js";
import { builtinRegistry, MCP_SERVER_NAME, type ToolRegistry } from "./registry.js";
import { ToolBridgeStore } from "./store.js";
import {
  defaultBudgetGate,
  type BudgetGate,
  type ToolCallContext,
  type ToolDefinition,
  type TurnAffiliation,
  type TurnCredential,
} from "./types.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";
import { enabledMcpServers } from "../scheduling/extensions.js";

export const TURN_CREDENTIAL_PREFIX = "nxt_";

/**
 * A7：Claude Code --permission-prompt-tool 指向的桥上工具。
 * 它不是给模型的工具：不进 credential.tools、不进注入模板、状态工具
 * 也不列它——只有这一轮的权限预设需要逐动作问时，MCP 清单里才多
 * 这一项，调用方是 Claude 自己的权限系统。模型真要直接调它，拿到
 * 的也只是一个「用户批没批」的答复，执行不了任何东西；决定端点
 * 仍然只有主人面能碰。
 */
export const PERMISSION_PROMPT_TOOL = "nexus_permission.prompt";
export const PERMISSION_PROMPT_MCP_NAME = "nexus_permission_prompt";
/** shim/CLI 找桥配置用的环境变量名。值只是路径，capability 躺在 0600 文件里。 */
export const BRIDGE_CONFIG_ENV = "NEXUSCORE_TOOL_BRIDGE_CONFIG";

/** 硬过期兜底：轮次结束就吊销，这是防「轮次永远不结束」的上限。 */
const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * 注入会堆进原生历史的家（prompt 前缀 / system 快照），走会话级增量。
 * Codex 的 developerInstructions 是每轮进程重起时重新声明的，内容不变
 * 就逐字节相同、缓存前缀稳定，省掉它反而可能让 resume 丢指令（没真测
 * 过它的持久化语义，不赌）；其余家还没消费注入，先不动。
 */
export const SESSION_LEVEL_INJECTION_HARNESSES = new Set(["claude-code", "cc-haha"]);

function hashCredential(credential: string): string {
  return createHash("sha256").update(credential, "utf8").digest("hex");
}

/** 键序无关的 JSON：同参不同键序必须算同一个调用。 */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export interface ToolBridgeOptions {
  dataDir: string;
  memory: () => MemoryService | null;
  teamTools?: () => ToolDefinition[];
  registry?: ToolRegistry;
  /** app.ts 注入账本闸（接缝3）；缺省 = 要预算的工具一律拒，只许裸建单测。 */
  budgetGate?: BudgetGate;
  now?: () => string;
  ttlMs?: number;
  nodePath?: string;
}

export interface PreparedTurnChannel {
  handle: ToolChannelHandle;
  credential: TurnCredential;
  /** 轮次结束必调：吊销凭据、关桥、删受限目录。重复调无害。 */
  close(): Promise<void>;
}

export class ToolBridgeService {
  readonly store: ToolBridgeStore;
  readonly registry: ToolRegistry;
  private readonly now: () => string;
  private readonly budgetGate: BudgetGate;
  /** A7：credential_id → 本轮权限询问处理函数及归属。轮次结束/重签/吊销时删。 */
  private readonly permissionPrompts = new Map<
    string,
    { sessionId: string; turnId: string; handler: (args: Record<string, unknown>) => Promise<unknown> }
  >();

  private clearPermissionPromptsForTurn(sessionId: string, turnId: string): void {
    for (const [id, entry] of this.permissionPrompts) {
      if (entry.sessionId === sessionId && entry.turnId === turnId) {
        this.permissionPrompts.delete(id);
      }
    }
  }

  constructor(
    private readonly db: Store,
    private readonly options: ToolBridgeOptions,
  ) {
    this.store = new ToolBridgeStore(db);
    this.registry = options.registry ?? builtinRegistry({ memory: options.memory, ...(options.teamTools ? { teamTools: options.teamTools } : {}) });
    this.now = options.now ?? (() => new Date().toISOString());
    this.budgetGate = options.budgetGate ?? defaultBudgetGate;
  }

  /* ------------------------------------------------------------ 归属与授权 */

  /**
   * 会话归属只看服务端自己的表，顺序从严到宽：审查员 > 内部 > 团队成员
   * > 使命 > 普通。审查员会话同时也挂着 mission_id，先判审查员才不会
   * 把记忆工具漏给它。
   */
  affiliationOf(session: SessionRow): TurnAffiliation {
    const base: TurnAffiliation = {
      kind: "normal",
      team_id: null,
      mission_id: session.mission_id ?? null,
      member_id: null,
      review_run_id: null,
    };
    const review = this.db.findReviewRunByReviewerSession(session.id);
    if (review !== undefined) {
      return { ...base, kind: "reviewer", mission_id: review.mission_id, review_run_id: review.id };
    }
    // C7：内部会话看 kind 字段，不看标题——用户起名「NexusMemory 笔记」
    // 的普通会话照常拿记忆工具（和 app.ts 注入、预算闸同一个判据）。
    if ((session.kind ?? "user_chat") === "internal") return { ...base, kind: "internal" };
    // B5：只认活动/暂停团队的当前成员行。父会话当过旧团队 lead 时，
    // 旧行不能再决定它的归属。
    const member = this.db.currentTeamMemberForSession(session.id);
    if (member !== undefined) {
      return { ...base, kind: "team_member", team_id: member.team_id, member_id: member.id };
    }
    if (session.mission_id) {
      const binding = this.db.db
        .prepare(
          "SELECT agent_id FROM agent_bindings WHERE session_id = ? AND status = 'active' LIMIT 1",
        )
        .get(session.id) as { agent_id: string } | undefined;
      return { ...base, kind: "mission", member_id: binding?.agent_id ?? null };
    }
    return base;
  }

  /**
   * 本会话现在能拿到的工具。清单本身就是权限面：审查员的清单里根本
   * 没有记忆工具，不是全给再靠端点拦（端点照样拦，那是第二道）。
   * 隐私模式在这里裁一次，invokeTool 调用时再强制一次——模式在轮次
   * 中途被改掉，旧清单也扩不了权。
   */
  grantedTools(session: SessionRow, affiliation = this.affiliationOf(session)): ToolDefinition[] {
    const memory = this.options.memory();
    const access =
      memory === null
        ? { read: false, write: false, forget: false }
        : sessionMemoryAccess(memory.getSessionMemorySettings(session.id).mode);
    // 许可表从契约取（MEMORY_TOOL_NEEDS），桥不再手抄一份。
    const need: Record<string, boolean> = Object.fromEntries(
      Object.entries(MEMORY_TOOL_NEEDS).map(([name, kind]) => [name, access[kind]]),
    );
    return this.registry.all().filter((tool) => {
      const kinds = tool.affiliations ?? ["normal", "team_member", "mission"];
      if (!kinds.includes(affiliation.kind)) return false;
      const allowed = need[tool.name];
      return allowed === undefined ? true : allowed;
    });
  }

  /* ---------------------------------------------------------------- 凭据 */

  /**
   * 给一轮签 capability。同轮旧的先吊销（重签即轮换）。明文只在这一次
   * 返回里，库里只有哈希；调用方只能把它写进 0600 桥配置，不许进
   * prompt、argv、日志或事件。
   */
  issueCredential(
    session: SessionRow,
    turnId: string,
    opts: { instanceId?: string | null; tools?: ToolDefinition[]; affiliation?: TurnAffiliation } = {},
  ): { credential: TurnCredential; capability: string } {
    const affiliation = opts.affiliation ?? this.affiliationOf(session);
    const tools = (opts.tools ?? this.grantedTools(session, affiliation)).map((t) => t.name);
    const ts = this.now();
    this.clearPermissionPromptsForTurn(session.id, turnId);
    this.store.revokeTurn(session.id, turnId, ts);
    const capability = `${TURN_CREDENTIAL_PREFIX}${randomBytes(32).toString("hex")}`;
    const credential: TurnCredential = {
      credential_id: randomUUID(),
      session_id: session.id,
      turn_id: turnId,
      instance_id: opts.instanceId ?? null,
      harness: session.harness,
      harness_slot: session.harness_slot,
      harness_profile: session.harness_profile,
      affiliation,
      tools,
      issued_at: ts,
      expires_at: new Date(Date.parse(ts) + (this.options.ttlMs ?? DEFAULT_TTL_MS)).toISOString(),
    };
    this.store.insertCredential({
      ...credential,
      token_hash: hashCredential(capability),
      revoked_at: null,
      last_used_at: null,
    });
    return { credential, capability };
  }

  /**
   * 认凭据。认不出来、吊销了、过期了、会话删了，一律 null——
   * 这里绝不把「没凭据」翻译成任何默认身份。
   */
  authenticate(token: string | undefined | null): TurnCredential | null {
    if (token === undefined || token === null || !token.startsWith(TURN_CREDENTIAL_PREFIX)) return null;
    const row = this.store.findByHash(hashCredential(token));
    if (row === undefined || row.revoked_at !== null) return null;
    if (Date.parse(row.expires_at) <= Date.parse(this.now())) return null;
    if (this.db.getSession(row.session_id) === undefined) return null;
    this.store.touch(row.credential_id, this.now());
    const { token_hash: _h, revoked_at: _r, last_used_at: _l, ...credential } = row;
    return credential;
  }

  authenticateHeader(authorization: string | undefined): TurnCredential | null {
    if (authorization === undefined || !authorization.startsWith("Bearer ")) return null;
    return this.authenticate(authorization.slice(7).trim());
  }

  revokeTurn(sessionId: string, turnId: string): number {
    this.clearPermissionPromptsForTurn(sessionId, turnId);
    return this.store.revokeTurn(sessionId, turnId, this.now());
  }

  /* ---------------------------------------------------------------- 调用 */

  listTools(credential: TurnCredential): ToolDefinition[] {
    const tools = credential.tools
      .map((name) => this.registry.get(name))
      .filter((t): t is ToolDefinition => t !== undefined);
    const prompt = this.permissionPrompts.get(credential.credential_id)?.handler;
    if (prompt !== undefined) {
      tools.push({
        name: PERMISSION_PROMPT_TOOL,
        mcp_name: PERMISSION_PROMPT_MCP_NAME,
        description:
          "NexusCore 权限询问通道：执行器的权限系统在需要用户决定时调用它，用户的决定从 NexusCore 收件箱回来。模型不要直接调用它，它执行不了任何动作。",
        input_schema: {
          type: "object",
          properties: {
            tool_name: { type: "string" },
            input: { type: "object" },
            tool_use_id: { type: "string" },
          },
          required: ["tool_name", "input"],
        },
        budget: "none",
        handler: (_ctx, args) => prompt(args),
      });
    }
    return tools;
  }

  /**
   * 唯一的工具调用入口：MCP、CLI、主人面 HTTP 工具端点全走这里，
   * 所以审计、预算接点和清单判定不可能有一条路绕过去。
   */
  async callTool(
    credential: TurnCredential,
    name: string,
    args: Record<string, unknown>,
    transport: ToolCallContext["transport"],
  ): Promise<unknown> {
    const started = Date.now();
    // A7：权限询问不在模型清单里，单独认。认的只是「这一轮挂了处理
    // 函数」，没挂就和未知工具一样拒——不许凭空多出一个审批口。
    const permissionPrompt =
      name === PERMISSION_PROMPT_TOOL || name === PERMISSION_PROMPT_MCP_NAME
        ? this.permissionPrompts.get(credential.credential_id)?.handler
        : undefined;
    const tool =
      permissionPrompt !== undefined
        ? this.listTools(credential).find((t) => t.name === PERMISSION_PROMPT_TOOL)
        : this.registry.resolve(name);
    const canonical = tool?.name ?? name;
    const summary = summarizeArgs(args);
    const audit = (result: "ok" | "denied" | "error", errorCode: string | null): void => {
      try {
        this.store.insertAudit({
          id: randomUUID(),
          ts: this.now(),
          credential_id: credential.credential_id,
          session_id: credential.session_id,
          turn_id: credential.turn_id,
          affiliation: credential.affiliation.kind,
          harness: credential.harness,
          tool: canonical,
          args_summary: summary,
          result,
          error_code: errorCode,
          duration_ms: Math.max(0, Date.now() - started),
          transport,
        });
      } catch {
        // 审计写失败不拖垮工具调用本身；但成功调用没审计是缺陷，
        // 测试里对着库查，真出问题会在那里红。
      }
    };

    if (tool === undefined) {
      audit("error", ERROR_CODES.MEMORY_TOOL_NOT_FOUND);
      throw new HttpError(
        ERROR_CODES.MEMORY_TOOL_NOT_FOUND,
        loc(`未知工具: ${name}`, `Unknown tool: ${name}`),
        loc(`本轮能调的工具：${credential.tools.join(", ") || "（无）"}`, `Tools you can call this turn: ${credential.tools.join(", ") || "(none)"}`),
      );
    }
    if (permissionPrompt === undefined && !credential.tools.includes(tool.name)) {
      audit("denied", ERROR_CODES.AUTH_FORBIDDEN);
      throw new HttpError(
        ERROR_CODES.AUTH_FORBIDDEN,
        loc(`本会话（${credential.affiliation.kind}）没有 ${tool.name} 的授权`, `This session (${credential.affiliation.kind}) has no grant for ${tool.name}`),
        loc("工具清单在轮次开始时就按归属和隐私模式裁剪过了，清单外的工具调不了", "The tool list was trimmed at the start of the turn by affiliation and privacy mode, and tools outside it can't be called"),
        { tool: tool.name, affiliation: credential.affiliation.kind },
      );
    }

    const decision = await this.budgetGate.authorize({
      credential,
      tool: tool.name,
      budget: tool.budget,
      estimate_tokens: tool.budget_estimate_tokens ?? null,
      args_summary: summary,
    });
    if (!decision.allow) {
      audit("denied", ERROR_CODES.BUDGET_EXCEEDED);
      throw new HttpError(
        ERROR_CODES.BUDGET_EXCEEDED,
        decision.reason ?? localized(loc(`工具 ${tool.name} 被预算/审批判定拒绝`, `Tool ${tool.name} was refused by the budget/approval check`)),
        loc("需要用户本人在 NexusCore 里处理，智能体不能自批", "You have to handle this yourself in NexusCore; agents can't approve themselves"),
        { tool: tool.name },
      );
    }

    const settleQuietly = async (ok: boolean): Promise<void> => {
      try {
        await this.budgetGate.settle?.({
          credential,
          tool: tool.name,
          reservation_id: decision.reservation_id ?? null,
          ok,
          duration_ms: Math.max(0, Date.now() - started),
        });
      } catch {
        // 结算失败不应掩盖原始错误或把已成功的副作用调用改记失败。
      }
    };

    // C6 幂等账：副作用工具 + call_id。响应丢了重调回第一次的结果；
    // 还在跑/崩在中途（结果未知）不自动重做，明确告诉调用方先核对；
    // 同号不同参是调用方编错了号，当场拒。call_id 本身不进 handler。
    const rawCallId = args["call_id"];
    const callId = typeof rawCallId === "string" && rawCallId.length > 0 && rawCallId.length <= 200 ? rawCallId : null;
    const handlerArgs = { ...args };
    delete handlerArgs["call_id"];
    const idempotent = tool.side_effect === true && callId !== null && permissionPrompt === undefined;
    let argsHash = "";
    if (idempotent) {
      argsHash = sha256(stableJson(handlerArgs));
      const existing = this.db.db
        .prepare("SELECT * FROM tool_call_log WHERE session_id = ? AND tool = ? AND call_id = ?")
        .get(credential.session_id, tool.name, callId) as Record<string, unknown> | undefined;
      if (existing !== undefined) {
        if (existing["args_hash"] !== argsHash) {
          audit("denied", ERROR_CODES.VALIDATION_INVALID_REQUEST);
          await settleQuietly(false);
          throw new HttpError(
            ERROR_CODES.VALIDATION_INVALID_REQUEST,
            loc(`call_id「${callId}」已经用在另一组参数上了`, `call_id "${callId}" was already used with different arguments`),
            loc("换了参数就换一个 call_id；想确认上次结果就用原参数重调", "Use a new call_id for new arguments. To check the earlier result, call again with the original arguments"),
            { tool: tool.name, call_id: callId },
          );
        }
        if (existing["status"] === "succeeded") {
          audit("ok", null);
          await settleQuietly(true);
          return JSON.parse(String(existing["result_json"] ?? "null")) as unknown;
        }
        if (existing["status"] === "failed") {
          audit("error", String(existing["error_code"] ?? ERROR_CODES.INTERNAL_ERROR));
          await settleQuietly(false);
          throw new HttpError(
            (existing["error_code"] as never) ?? ERROR_CODES.INTERNAL_ERROR,
            loc(`这次调用（call_id「${callId}」）上次已经失败了：${String(existing["error_message"] ?? "")}`, `This call (call_id "${callId}") already failed last time: ${String(existing["error_message"] ?? "")}`),
            loc("先核对实际状态（可能已经部分生效），确认要再做就换一个新的 call_id", "Check the actual state first (it may have partly taken effect). If it really needs doing again, use a new call_id"),
            { tool: tool.name, call_id: callId },
          );
        }
        // running = 本进程里真在执行；unknown = 上个进程崩在中途
        // （启动恢复标的）。两种都不自动重做，但话要分开说。
        audit("denied", ERROR_CODES.SESSION_BUSY);
        await settleQuietly(false);
        throw new HttpError(
          ERROR_CODES.SESSION_BUSY,
          loc(`这次调用（call_id「${callId}」）还在执行，或上次中断在中途、结果未知`, `This call (call_id "${callId}") is still running, or it was interrupted partway and the outcome is unknown`),
          loc("先核对实际状态再决定，不要直接重做带副作用的动作", "Check the actual state before deciding. Don't blindly redo an action with side effects"),
          { tool: tool.name, call_id: callId },
        );
      }
      this.db.db
        .prepare(
          "INSERT INTO tool_call_log (session_id, tool, call_id, args_hash, status, created_at) VALUES (?, ?, ?, ?, 'running', ?)",
        )
        .run(credential.session_id, tool.name, callId, argsHash, this.now());
      // 账本别无限长：顺手清掉一周前的终态记录。
      this.db.db
        .prepare("DELETE FROM tool_call_log WHERE status != 'running' AND created_at < ?")
        .run(new Date(Date.parse(this.now()) - 7 * 24 * 60 * 60 * 1000).toISOString());
    }

    let handlerValue: unknown;
    try {
      handlerValue = await tool.handler({ credential, transport }, handlerArgs);
      if (idempotent) {
        this.db.db
          .prepare("UPDATE tool_call_log SET status = 'succeeded', result_json = ?, finished_at = ? WHERE session_id = ? AND tool = ? AND call_id = ? AND status = 'running'")
          .run(JSON.stringify(redactDeep(handlerValue ?? null)), this.now(), credential.session_id, tool.name, callId);
      }
      audit("ok", null);
    } catch (error) {
      const code = error instanceof HttpError ? error.code : ERROR_CODES.INTERNAL_ERROR;
      if (idempotent) {
        try {
          this.db.db
            .prepare("UPDATE tool_call_log SET status = 'failed', error_code = ?, error_message = ?, finished_at = ? WHERE session_id = ? AND tool = ? AND call_id = ? AND status = 'running'")
            .run(code, redactText(error instanceof Error ? error.message : String(error)).slice(0, 500), this.now(), credential.session_id, tool.name, callId);
        } catch { /* 账本写失败不盖住原始错误 */ }
      }
      // 业务层的授权拒绝（隐私模式、作用域）记 denied，和清单拒绝一个口径。
      const denied =
        code === ERROR_CODES.AUTH_FORBIDDEN || code === ERROR_CODES.MEMORY_ACCESS_DENIED;
      audit(denied ? "denied" : "error", code);
      await settleQuietly(false);
      if (error instanceof HttpError) {
        // 错误文本可能带回参数片段，过一遍脱敏再往外递。
        throw new HttpError(error.code, redactText(error.message), error.hint, error.details);
      }
      throw error;
    }
    // settle 放在 handler try/catch 之外：副作用已完成，结算抛错不能把幂等账覆盖成 failed。
    await this.budgetGate.settle?.({
      credential,
      tool: tool.name,
      reservation_id: decision.reservation_id ?? null,
      ok: true,
      duration_ms: Math.max(0, Date.now() - started),
    });
    return handlerValue;
  }

  /** 没凭据/假凭据的尝试也进审计：有人在敲桥的门，用户得查得到。 */
  auditUnauthenticated(tool: string, transport: string): void {
    try {
      this.store.insertAudit({
        id: randomUUID(),
        ts: this.now(),
        credential_id: null,
        session_id: null,
        turn_id: null,
        affiliation: null,
        harness: null,
        tool,
        args_summary: "{}",
        result: "denied",
        error_code: ERROR_CODES.AUTH_UNAUTHORIZED,
        duration_ms: 0,
        transport,
      });
    } catch {
      // 同上。
    }
  }

  /* ------------------------------------------------------- 每轮的桥（HTTP） */

  /**
   * 为一轮起桥：签 capability → loopback 随机端口的 HTTP 桥 → 受限目录里
   * 的桥配置和现成 MCP 配置。stdio shim 和受控 CLI 都只是转发到这个桥的
   * 小程序，本身不持有任何长效凭据。
   *
   * 桥只认自己这一轮的凭据：别的轮次/会话的 capability 就算还活着，
   * 敲这个端口也进不来（跨会话隔离不靠调用方自觉）。
   */
  async prepareTurn(
    session: SessionRow,
    turnId: string,
    transport: "mcp_stdio" | "controlled_cli",
    /** A4：这轮真跑的执行器实例（没绑实例的旧会话 null）。只进审计，不参与授权。 */
    instanceId: string | null = null,
    /** A7：这一轮需要逐动作审批时，runtime 把权限询问处理函数挂进来。 */
    permissionPrompt?: (args: Record<string, unknown>) => Promise<unknown>,
    /** 第六阶段接缝：这一轮解析好的权限预设。只读轮次不进受管 MCP。 */
    permissionPreset?: string | null,
  ): Promise<PreparedTurnChannel> {
    const { credential, capability } = this.issueCredential(session, turnId, { instanceId });
    if (permissionPrompt !== undefined) {
      this.permissionPrompts.set(credential.credential_id, {
        sessionId: session.id,
        turnId,
        handler: permissionPrompt,
      });
    }
    const server = createServer((request, response) => {
      void this.handleBridgeRequest(credential, request, response);
    });
    const dir = join(this.options.dataDir, "tool-bridge", `${session.id}-${turnId}`);
    let dirCreated = false;
    let listening = false;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      listening = true;
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("工具桥没绑上 loopback 端口");
      }
      const endpoint = `http://127.0.0.1:${address.port}`;

      mkdirSync(dir, { recursive: true, mode: 0o700 });
      dirCreated = true;
      try {
        chmodSync(dir, 0o700);
      } catch {
        // Windows 上 chmod 基本是摆设；目录在用户数据目录里，ACL 归 C3/C5 统一处理。
      }
      const bridgeConfig = join(dir, "bridge.json");
      writeRestricted(
        bridgeConfig,
        JSON.stringify({ endpoint, capability, session_id: session.id, turn_id: turnId }),
      );

      const here = dirname(fileURLToPath(import.meta.url));
      const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
      const shimPath = join(here, `mcp-stdio${ext}`);
      const cliPath = join(here, `cli${ext}`);
      const nodePath = this.options.nodePath ?? process.execPath;
      const mcpConfig = join(dir, "mcp.json");
      // B9：用户批过并启用的受管 MCP server 真进这一次运行的配置。
      // strict-mcp-config 挡的是外部原配置，受管覆盖层是用户在
      // NexusCore 里亲手批的，该进来。工具名来自真诊断；没诊断过的
      // 只进配置不放行工具，模型调了会被权限层拒——先诊断再用。
      // 接缝：盲审和内部会话一律不进受管 MCP——审查员手里多一个任意
      // 命令的 server，C11 的「独立」就只剩文案；记忆自动化同理。
      // 只读预设也不进：MCP 工具的副作用没人声明过，放行等于只读
      // 会话能写。用户批 MCP 时批的是「模型能调」，不是「只读也行」。
      const affiliationKind = this.affiliationOf(session).kind;
      const managed = affiliationKind === "reviewer" || affiliationKind === "internal" || permissionPreset === "read_only"
        ? []
        : enabledMcpServers(this.db, session.harness, session.workspace_path);
      const extraAllowed = managed.flatMap((m) => (m.tools ?? []).map((t) => `mcp__${m.name}__${t}`));
      writeRestricted(
        mcpConfig,
        JSON.stringify(
          {
            mcpServers: {
              [MCP_SERVER_NAME]: {
                type: "stdio",
                command: nodePath,
                args: [shimPath],
                env: { [BRIDGE_CONFIG_ENV]: bridgeConfig },
              },
              ...Object.fromEntries(managed.map((m) => [m.name, {
                type: "stdio", command: m.command, args: m.args,
                ...(m.env ? { env: m.env } : {}),
              }])),
            },
          },
          null,
          2,
        ),
      );

      let closed = false;
      return {
        credential,
        handle: {
          transport,
          server_name: MCP_SERVER_NAME,
          mcp_config_file: mcpConfig,
          bridge_config_file: bridgeConfig,
          shim_path: shimPath,
          cli_path: cliPath,
          node_path: nodePath,
          tools: [...credential.tools],
          extra_allowed_tools: extraAllowed,
          expires: "turn_end",
        },
        close: async () => {
          if (closed) return;
          closed = true;
          // 顺序：先吊销（凭据立刻作废），再关桥、删文件。任一步失败，
          // 前面的已经把门锁上了。
          this.permissionPrompts.delete(credential.credential_id);
          try {
            this.revokeTurn(session.id, turnId);
          } catch {
            // 库可能已关（服务端关机途中）；桥和文件照样收掉。
          }
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            // 还挂着的 keep-alive 连接别把关机拖住。
            server.closeAllConnections?.();
          });
          rmSync(dir, { recursive: true, force: true });
        },
      };
    } catch (error) {
      this.permissionPrompts.delete(credential.credential_id);
      try {
        this.revokeTurn(session.id, turnId);
      } catch {
        // 清理失败不掩盖原始错误
      }
      if (listening) {
        server.close();
        server.closeAllConnections?.();
      }
      if (dirCreated) {
        rmSync(dir, { recursive: true, force: true });
      }
      throw error;
    }
  }

  private async handleBridgeRequest(
    expected: TurnCredential,
    request: import("node:http").IncomingMessage,
    response: import("node:http").ServerResponse,
  ): Promise<void> {
    const send = (status: number, body: unknown): void => {
      const text = body === undefined ? "" : JSON.stringify(body);
      response.writeHead(status, { "content-type": "application/json" });
      response.end(text);
    };
    try {
      const credential = this.authenticateHeader(request.headers.authorization);
      if (credential === null || credential.credential_id !== expected.credential_id) {
        this.auditUnauthenticated(request.url ?? "?", "mcp_stdio");
        send(401, {
          error: {
            code: ERROR_CODES.AUTH_UNAUTHORIZED,
            message: "工具桥只认本轮次的 capability",
            hint: "轮次结束或凭据被吊销后，这个桥就不再服务了",
          },
        });
        return;
      }
      const url = (request.url ?? "").split("?")[0];
      if (request.method === "GET" && url === "/tools") {
        send(200, {
          tools: this.listTools(credential).map((t) => ({
            name: t.name,
            mcp_name: t.mcp_name,
            description: t.description,
            input_schema: t.input_schema,
          })),
        });
        return;
      }
      const body = await readJsonBody(request);
      if (request.method === "POST" && url === "/mcp") {
        const reply = await handleMcpMessage(
          {
            listTools: () => this.listTools(credential),
            callTool: (name, args) => this.callTool(credential, name, args, "mcp_stdio"),
          },
          body,
        );
        if (reply === null) {
          response.writeHead(202);
          response.end();
          return;
        }
        send(200, reply);
        return;
      }
      if (request.method === "POST" && url === "/tools/call") {
        const record = (body ?? {}) as Record<string, unknown>;
        const name = typeof record["name"] === "string" ? record["name"] : "";
        const args =
          record["arguments"] !== null && typeof record["arguments"] === "object"
            ? (record["arguments"] as Record<string, unknown>)
            : {};
        try {
          send(200, { result: await this.callTool(credential, name, args, "controlled_cli") });
        } catch (error) {
          if (error instanceof HttpError) {
            send(error.status, error.toEnvelope());
            return;
          }
          throw error;
        }
        return;
      }
      send(404, { error: { code: ERROR_CODES.NOT_FOUND_ROUTE, message: "桥上没有这个路径" } });
    } catch (error) {
      if (error instanceof HttpError) {
        send(error.status, error.toEnvelope());
        return;
      }
      send(500, { error: { code: ERROR_CODES.INTERNAL_ERROR, message: "工具桥内部错误" } });
    }
  }

  /* ------------------------------------------------------ 注入的缓存友好规划 */

  /**
   * 会话级/增量注入。以前 cc-haha 每轮把整份模板加索引塞进新用户消息，
   * resume 后历史里堆好几份，缓存前缀也每轮都变（MEM-06）。现在：
   *
   * - 首轮（或原生会话被换过）投全份；
   * - 后续轮次内容没变就不投（它已经在原生历史/system 快照里）；
   * - 变了只投变了的那半（模板或索引），并明说替代之前的版本；
   * - 记忆被关掉时投一条不含任何记忆的撤销说明——模型已经看过的
   *   索引收不回来，但得告诉它工具没了、别再引用。
   *
   * 状态只在轮次真成功后才记（commit）：首轮撞 401 失败了，下一轮
   * 还得投全份，不能以为投过了。compaction 后原生历史被压掉的情形
   * v1 拿不到信号，靠工具本身兜底（模型能随时调 index 重取），
   * 这一点标未验证，等 A7/A9 的 compaction 事件。
   */
  planInjection(
    session: SessionRow,
    injection: MemoryInjection | null,
  ): { injection: MemoryInjection | null; delivery: InjectionDelivery; commit: () => void } {
    const noop = { injection, delivery: "full" as InjectionDelivery, commit: () => undefined };
    if (injection === null || !SESSION_LEVEL_INJECTION_HARNESSES.has(session.harness)) return noop;

    const template = injection.instruction_template;
    const index = injection.memory_enabled ? injection.index_text : "";
    const templateHash = sha256(template);
    const indexHash = sha256(index);
    const state = this.store.getInjectionState(session.id);
    const commit = (): void => {
      try {
        this.store.putInjectionState({
          session_id: session.id,
          harness: session.harness,
          harness_session_id:
            this.db.getSession(session.id)?.harness_session_id ?? session.harness_session_id,
          template_hash: templateHash,
          index_hash: indexHash,
          delivered_at: this.now(),
        });
      } catch {
        // 库关了就放弃记账；下一轮最多多投一次全份，不丢正确性。
      }
    };

    // 没投过、换了家、或原生会话被换掉（resume 失败新建）：全份。
    const nativeReplaced =
      state !== undefined &&
      state.harness_session_id !== null &&
      session.harness_session_id !== null &&
      state.harness_session_id !== session.harness_session_id;
    if (state === undefined || state.harness !== session.harness || nativeReplaced) {
      // 全空注入（完全无记忆的首轮）不用记账也不用投。
      if (template === "" && index === "") return { injection, delivery: "none", commit };
      return { injection, delivery: "full", commit };
    }

    const templateChanged = state.template_hash !== templateHash;
    const indexChanged = state.index_hash !== indexHash;
    if (!templateChanged && !indexChanged) {
      return {
        injection: { ...injection, instruction_template: "", index_text: "" },
        delivery: "none",
        commit,
      };
    }

    const parts: string[] = [];
    if (template === "" && index === "") {
      parts.push(
        "# NexusMemory 更新\n\n用户已经关掉了本会话的统一记忆：记忆工具本轮起不再提供，之前注入的索引不要再引用，也不要把知识存到 Harness 自己的长期记忆文件里绕过这个设置。",
      );
    } else {
      if (templateChanged && template !== "") {
        parts.push(`# NexusMemory 更新（替代之前的记忆指令）\n\n${template}`);
      }
      if (indexChanged) {
        parts.push(
          index === ""
            ? "# NexusMemory 更新\n\n本会话现在没有可读的记忆索引（隐私模式或授权变了），之前注入的索引不要再引用。"
            : `# NexusMemory 索引更新（替代之前的索引）\n\n${index}`,
        );
      }
    }
    return {
      // 增量文本整体放模板位、索引位清空：composeMemoryInjectionText
      // 拼出来就是这一份，不会再叠一层「## NexusMemory 索引」标题。
      injection: { ...injection, instruction_template: parts.join("\n\n"), index_text: "" },
      delivery: "delta",
      commit,
    };
  }
}

function writeRestricted(path: string, content: string): void {
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows 见上。
  }
}

async function readJsonBody(request: import("node:http").IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > 1024 * 1024) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("工具调用参数太大（上限 1MB）", "The tool call parameters are too large (1MB cap)"));
    }
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("请求体不是合法 JSON", "The request body isn't valid JSON"));
  }
}

export type { Server as BridgeHttpServer };

