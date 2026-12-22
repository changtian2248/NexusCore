/**
 * A7 工具审批通道与权限语义（任务书 A7，NEW-008 工具层）。
 *
 * 三件事定在这里，执行归 server 的 approvals 服务和各家适配器：
 *
 * 1. NexusCore 自己的权限预设。用户选的是预设，不是七套原生档位；
 *    每家怎么映射、映射不到什么，由 server 的映射表声明并在运行前
 *    真的用上（旗标进子进程、拒绝进执行路径），不靠提示词劝模型自觉。
 * 2. 统一审批收件箱的条目形状。工具审批这一包接通；超额申请、使命
 *    决策、记忆规则、外部配置写入只定 kind 和共用字段，各分册往同一
 *    张表里接，不许再各建各的队列表。使命那边现有的 decisions 表和
 *    决策 UI 这一包不动——接缝在 server approvals 服务的注释里标清，
 *    迁移归使命分册（B 线），工具审批不假装已经收编了它。
 * 3. 批准绑定具体动作。条目带 action_hash（动作+参数的规范哈希）和
 *    version，决定时调用方必须回带它看见的那一份；对不上就是条目
 *    变过了，拒绝执行。过期、已决定、已消费的条目不可重放，超时和
 *    沉默永远等于拒绝。
 */
import { z } from "zod";
import { loc, type LocalizedText } from "./i18n.js";

/* ------------------------------------------------------------------ 预设 */

/**
 * - read_only：真只读。表达不了只读的家在运行前就被拒绝，不降级成
 *   「大概不会写」。
 * - workspace（默认）：工作区内自动，工作区外、命令和网络要批。
 *   有原生审批通道的家逐动作问；没有的家靠沙箱硬扛并明说有限。
 * - ask：每个有副作用的动作都问。没原生通道的家表达不了，运行前拒绝
 *   或明说降级（见映射表）。
 * - full_access：完全放行。可以选，但创建/修改会话时要显式确认，
 *   会话上持续可见，每轮再发一条警告。
 */
export const PERMISSION_PRESETS = ["read_only", "workspace", "ask", "full_access"] as const;
export type PermissionPreset = (typeof PERMISSION_PRESETS)[number];

/** 推荐默认。青柠还没拍板松紧，界面和警告里都要把这个默认明说出来。 */
export const DEFAULT_PERMISSION_PRESET: PermissionPreset = "workspace";

export function isPermissionPreset(value: string | null | undefined): value is PermissionPreset {
  return value !== null && value !== undefined && (PERMISSION_PRESETS as readonly string[]).includes(value);
}

/** 原生档位里等价于「完全放行」的，显式选它们也要确认，别从后门绕。 */
export const FULL_ACCESS_NATIVE_MODES = ["bypassPermissions", "danger-full-access", "full"] as const;

/** 预设名是声明的一部分，所以双版写在这里，调用方按当前语言解析。 */
export const PERMISSION_PRESET_LABELS: Record<PermissionPreset, LocalizedText> = {
  read_only: loc("只读", "Read only"),
  workspace: loc("工作区内自动（默认）", "Automatic inside the workspace (default)"),
  ask: loc("每个动作都问", "Ask about every action"),
  full_access: loc("完全放行", "Full access"),
};

/** 这家逐动作审批走什么通道。none 就是只能事前定档位，明说。 */
export const APPROVAL_CHANNELS = ["native_rpc", "permission_prompt_tool", "none"] as const;
export type ApprovalChannel = (typeof APPROVAL_CHANNELS)[number];

/**
 * 运行前解析好的权限，适配器照着拼旗，不自己再猜一遍默认值。
 * `legacy_native_mode` 非空表示用户显式选了原生档位（旧会话），
 * 预设语义不覆盖他的显式选择，但审批通道照样接。
 */
export interface ResolvedPermission {
  preset: PermissionPreset;
  /** 适配器要传的原生权限模式；null = 这家没有模式旗。 */
  native_mode: string | null;
  /** 原生审批策略旗的值（codex approvalPolicy / dsh --approval-policy）。 */
  approval_policy: string | null;
  approval_channel: ApprovalChannel;
  /** 这家表达不了预设的哪部分，人话；表达得了为 null。 */
  degradation: string | null;
  /** 用户显式选的原生档位（非预设），没有为 null。 */
  legacy_native_mode: string | null;
  /** 附加可写目录（dsh --add-dir 等），绝对路径。 */
  additional_dirs: string[];
}

/* ------------------------------------------------------------------ 条目 */

/** 统一收件箱的条目种类。A7 只接通 tool_approval，其余是给各分册留的位置。 */
export const APPROVAL_ITEM_KINDS = [
  "tool_approval",
  "budget_increase",
  "mission_decision",
  "memory_rule",
  "external_config_write",
  // 第三阶段接缝：团队超授权（超上限加人、lead 想给成员完全放行）真进了这张表，
  // 执行记录仍在 team_approvals，两边同 id 同步，收件箱批准会真把人建出来。
  "team_approval",
  // B9/B10：MCP server 是任意命令执行面，启用进同一个收件箱。
  "mcp_enable",
] as const;
export type ApprovalItemKind = (typeof APPROVAL_ITEM_KINDS)[number];

export const APPROVAL_ITEM_STATUSES = [
  "pending",
  "approved",
  "denied",
  "expired",
  "cancelled",
] as const;
export type ApprovalItemStatus = (typeof APPROVAL_ITEM_STATUSES)[number];

export const APPROVAL_DECISIONS = ["allow_once", "allow_session", "allow_modified", "deny"] as const;
export type ApprovalDecisionKind = (typeof APPROVAL_DECISIONS)[number];

export const APPROVAL_RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
export type ApprovalRiskLevel = (typeof APPROVAL_RISK_LEVELS)[number];

/** 工具动作的粗分类，和使命策略的动作类别对账时用（映射在 server）。 */
export const APPROVAL_ACTION_KINDS = [
  "command",
  "file_write",
  "file_delete",
  "network",
  "tool",
  "other",
] as const;
export type ApprovalActionKind = (typeof APPROVAL_ACTION_KINDS)[number];

export const approvalItemSchema = z
  .object({
    id: z.string(),
    kind: z.enum(APPROVAL_ITEM_KINDS),
    status: z.enum(APPROVAL_ITEM_STATUSES),
    session_id: z.string().nullable(),
    turn_id: z.string().nullable(),
    harness: z.string().nullable(),
    instance_id: z.string().nullable(),
    mission_id: z.string().nullable(),
    action_kind: z.enum(APPROVAL_ACTION_KINDS).nullable(),
    /** 原生工具名或 RPC 方法，如 Bash / item/fileChange/requestApproval。 */
    tool_name: z.string().nullable(),
    /** 一句话说清要干什么（脱敏后）。 */
    summary: z.string(),
    /** 脱敏后的参数摘要（命令、路径、URL）。原文参数不落库。 */
    detail: z.record(z.unknown()),
    /**
     * 动作+完整参数的 sha256。批准绑的是它：决定请求必须回带用户
     * 看见的那一份哈希，参数被换过就对不上，当场拒绝。
     */
    action_hash: z.string(),
    /** 本会话批准的作用域键（工具+目标），null 表示这条不许本会话批准。 */
    scope_key: z.string().nullable(),
    risk: z.enum(APPROVAL_RISK_LEVELS),
    /** 这条通道支不支持「修改条件后批准」（Claude 能，Codex RPC 不能）。 */
    supports_modify: z.boolean(),
    /** 乐观锁：决定时回带，条目被动过就冲突。 */
    version: z.number().int(),
    created_at: z.string(),
    expires_at: z.string(),
    decided_at: z.string().nullable(),
    decision: z.enum(APPROVAL_DECISIONS).nullable(),
    /** user / session_grant / policy / timeout / system。 */
    decided_by: z.string().nullable(),
    decision_reason: z.string().nullable(),
    /** 决定真递给等待中的轮次的时刻。消费过就不可重放。 */
    consumed_at: z.string().nullable(),
  })
  .strict();
export type ApprovalItem = z.infer<typeof approvalItemSchema>;

export const approvalListQuerySchema = z.object({
  status: z.enum(APPROVAL_ITEM_STATUSES).optional(),
  kind: z.enum(APPROVAL_ITEM_KINDS).optional(),
  session_id: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/**
 * 决定请求。action_hash 和 version 都是必填——不是形式主义，
 * 是「批准绑定具体动作和版本」的执行方式：界面显示什么就回带什么，
 * 服务端对不上就拒。批量处理也逐条带，不许一个「全批了」盖过去。
 */
export const approvalDecideBodySchema = z
  .object({
    decision: z.enum(APPROVAL_DECISIONS),
    action_hash: z.string().min(1),
    version: z.number().int(),
    reason: z.string().max(2000).nullable().optional(),
    /** allow_modified 时的修改后参数（整份替换原生入参）。 */
    modified_input: z.record(z.unknown()).optional(),
  })
  .strict();
export type ApprovalDecideBody = z.infer<typeof approvalDecideBodySchema>;

export const approvalBatchDecideBodySchema = z
  .object({
    items: z
      .array(
        z
          .object({
            id: z.string().min(1),
            decision: z.enum(["allow_once", "allow_session", "deny"]),
            action_hash: z.string().min(1),
            version: z.number().int(),
            reason: z.string().max(2000).nullable().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();
export type ApprovalBatchDecideBody = z.infer<typeof approvalBatchDecideBodySchema>;

/* ------------------------------------------------------- 适配器审批回调 */

/**
 * 适配器收到的原生审批请求翻成的统一形状。params 是完整原生参数
 * （算哈希和修改条件要用），但它只活在内存里这一轮——落库和进事件
 * 的只有脱敏摘要。适配器不许自己决定放行，拿不到回调就拒绝。
 */
export interface NativeApprovalRequest {
  channel: Exclude<ApprovalChannel, "none">;
  action_kind: ApprovalActionKind;
  tool_name: string;
  summary: string;
  /** 完整原生参数（内存内）。 */
  params: Record<string, unknown>;
  /** 目标路径/命令/URL，能提出来就给，风险分级和作用域键靠它。 */
  target: string | null;
  supports_modify: boolean;
}

export type ApprovalOutcome =
  | { decision: "allow_once" | "allow_session"; item_id: string }
  | { decision: "allow_modified"; item_id: string; modified_input: Record<string, unknown> }
  | {
      decision: "deny";
      item_id: string | null;
      reason: string;
      /** user 真拒的、timeout 没等到、policy 策略硬拒、cancelled 轮次没了。 */
      cause: "user" | "timeout" | "policy" | "cancelled";
    };

/** 适配器在原生进程等答复时调它；promise 挂着就是轮次真阻塞着。 */
export type ApprovalCallback = (request: NativeApprovalRequest) => Promise<ApprovalOutcome>;
