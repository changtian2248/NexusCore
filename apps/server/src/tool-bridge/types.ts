/**
 * A8 工具桥的共享类型：归属、轮次凭据、工具定义、预算接点。
 *
 * 分工先说清（任务书 A8/C8 咬合点）：桥只管身份、清单、审计和预算接点；
 * 工具的业务语义归各线（记忆归 C 线，团队/使命工具等他们注册进来）。
 * 桥不限制工具协议怎么长——`ToolDefinition` 就是注册口，C 线修 upsert
 * 能更新、search 分页时改注册表里的 schema 和 handler 指向即可，
 * 不用动桥本体。
 */

/** 会话归属。审查员最严（零记忆），内部会话（提取/摘要）同样不给记忆工具。 */
export type TurnAffiliationKind = "normal" | "team_member" | "mission" | "reviewer" | "internal";

export interface TurnAffiliation {
  kind: TurnAffiliationKind;
  team_id: string | null;
  mission_id: string | null;
  member_id: string | null;
  /** 审查员会话对应的 review_runs 行；其余 null。 */
  review_run_id: string | null;
}

/**
 * 一枚轮次级凭据绑定的全部事实。服务端签发时写死，调用方自报什么都不算数：
 * 请求里带的会话 id、归属、scope 一律不参与授权判定（契约 v2 §5 第 4 条）。
 */
export interface TurnCredential {
  credential_id: string;
  session_id: string;
  turn_id: string;
  /** 执行器实例 id（A4 实例；没绑实例的旧会话 null）。只进审计，不参与授权。 */
  instance_id: string | null;
  harness: string;
  harness_slot: string | null;
  harness_profile: string | null;
  affiliation: TurnAffiliation;
  /** 签发时算好的工具授权范围（canonical 名）。清单本身就是权限面。 */
  tools: string[];
  issued_at: string;
  expires_at: string;
}

/** 工具 handler 拿到的上下文。身份只从凭据来。 */
export interface ToolCallContext {
  credential: TurnCredential;
  transport: "mcp_stdio" | "controlled_cli" | "http_api" | "in_process";
}

export interface ToolDefinition {
  /** canonical 名，如 nexus_memory.search。审计和模板都用它。 */
  name: string;
  /**
   * MCP 里注册的名字。Anthropic API 的工具名不许有点
   * （^[a-zA-Z0-9_-]{1,128}$），所以桥上统一用下划线版，
   * 模板把两个名字都写给模型看，免得它对不上号。
   */
  mcp_name: string;
  description: string;
  /** JSON Schema（MCP inputSchema 原样下发）。参数校验仍在业务层做。 */
  input_schema: Record<string, unknown>;
  /**
   * 预算/审批姿势：
   * - "none"：不花钱的本地工具（状态、记忆读写）。记忆写的是本地库，
   *   不是付费调用；它的授权由作用域和隐私模式管，不走预算。
   * - "required"：会花钱或越权敏感的（派任务、申请换模型、增额申请…）。
   *   真应用里过 B 线唯一闸的池链判定；桥没注入闸时默认拒绝。
   */
  budget: "none" | "required";
  /**
   * C6：带副作用（建任务、发消息、写记忆…）。这类工具进幂等账：
   * 调用方带 call_id，响应丢了拿同号重调直接回第一次的结果，
   * 不执行两遍。没声明就是只读——新工具忘了标，负例测试会点名。
   */
  side_effect?: boolean;
  /** required 工具预计引发的模型消耗（token）。没声明就按入口保守预留判，不拿 0 哄闸。 */
  budget_estimate_tokens?: number;
  /** 哪些归属能拿到这个工具。缺省 = 除审查员/内部外的普通归属。 */
  affiliations?: readonly TurnAffiliationKind[];
  handler: (ctx: ToolCallContext, args: Record<string, unknown>) => unknown | Promise<unknown>;
}

/**
 * B 线预算/审批的接点。每次工具调用都过一遍（包括不花钱的，B 线想记账
 * 随时能记）；判定归 B 线，桥只保证调用点存在、拒绝时真拒绝、审计里
 * 记清是谁拒的。硬约束（S4-11/12）：智能体不能自批——桥上根本没有
 * 「批准」这个工具，审批只能从主人面 API 进来，轮次凭据碰不到。
 */
export interface BudgetGate {
  authorize(input: {
    credential: TurnCredential;
    tool: string;
    budget: "none" | "required";
  /**
   * C6：带副作用（建任务、发消息、写记忆…）。这类工具进幂等账：
   * 调用方带 call_id，响应丢了拿同号重调直接回第一次的结果，
   * 不执行两遍。没声明就是只读——新工具忘了标，负例测试会点名。
   */
  side_effect?: boolean;
    estimate_tokens?: number | null;
    args_summary: string;
  }): Promise<{ allow: boolean; reason: string | null; reservation_id?: string | null }> | {
    allow: boolean;
    reason: string | null;
    reservation_id?: string | null;
  };
  /** 调用结束后的结算（可选）：实际消耗归 B 线口径，桥只把结果递过去。 */
  settle?(input: {
    credential: TurnCredential;
    tool: string;
    reservation_id: string | null;
    ok: boolean;
    duration_ms: number;
  }): void | Promise<void>;
}

/** 没注入真闸时的默认姿势（裸建单测）：不花钱的放行，要预算的一律拒。真应用在 app.ts 注入账本闸。 */
export const defaultBudgetGate: BudgetGate = {
  authorize({ tool, budget }) {
    if (budget === "none") return { allow: true, reason: null, reservation_id: null };
    return {
      allow: false,
      reason: `工具 ${tool} 会花钱或需要审批，但这个桥没注入预算判定，默认拒绝；这不是模型能自己批准的事`,
      reservation_id: null,
    };
  },
};

export interface ToolAuditEntry {
  id: string;
  ts: string;
  credential_id: string | null;
  session_id: string | null;
  turn_id: string | null;
  affiliation: string | null;
  harness: string | null;
  tool: string;
  args_summary: string;
  result: "ok" | "denied" | "error";
  error_code: string | null;
  duration_ms: number;
  transport: string;
}
