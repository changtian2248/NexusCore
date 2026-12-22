/**
 * C2 系统执行策略闸：外部配置写入、工具安装、备份恢复。
 *
 * 使命策略（missions/policy.ts）管的是智能体在使命里能做什么，
 * 这三件事在用户点击时没有使命上下文，拿某个严格使命的预设挡
 * 用户本人恢复备份是错的。所以这里另立一扇闸，动作级、按发起方
 * 判定，用户自己配：
 *
 * - allow（默认）：放行，但每次都落安全审计。默认不无故挡用户
 *   本人的明确操作——点「恢复」本身就是意图，闸的价值在留痕和
 *   能收紧，不在默认添堵。
 * - confirm：调用必须带显式 confirm。系统自动路径（首次运行前
 *   应用受管配置这类）没法替用户确认，会被拒并说明去哪手动做。
 * - deny：一律拒绝。用户把某类动作关死之后，自动路径和将来的
 *   入口都过不去。
 *
 * 如实说边界：智能体今天没有合法路径触发这三件事——轮次工具凭据
 * 在鉴权层就进不了主人面，工具桥也没这些工具。这扇闸守的是服务层
 * 执行点本身：将来任何入口（新工具、新自动化、插件）只要走服务
 * 方法就过闸，不用每个路由自己记着检查。MCP 启用是任意命令执行，
 * 它已有统一收件箱审批（批准前核对命令没换），这里只叠 deny，
 * 不再造第二套确认。
 *
 * 配置存 app_kv，不占迁移号。拒绝走既有 POLICY_DENIED /
 * POLICY_APPROVAL_REQUIRED 形态，中英双语，CLI 原样呈现。
 */
import { ERROR_CODES, loc } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { SecurityAudit } from "./audit.js";

export const EXECUTION_POLICY_KV = "policy.execution";

export const EXECUTION_ACTIONS = [
  "external_config_write",
  "tool_install",
  "backup_restore",
  "extension_enable",
  // 第七阶段接缝：线一新路径里会删数据、把数据带出产品、或让系统
  // 开始认一个磁盘目录/收下一份文件的，都进同一扇闸。草稿、队列、
  // 归档这类可逆的会话内操作不进——闸管太多就没人认真看审计了。
  "data_cleanup",
  "data_export",
  "project_register",
  "attachment_upload",
] as const;
export type ExecutionAction = (typeof EXECUTION_ACTIONS)[number];
export type ExecutionDecision = "allow" | "confirm" | "deny";

const ACTION_NAMES: Record<ExecutionAction, { zh: string; en: string }> = {
  external_config_write: { zh: "写入外部/受管配置", en: "writing external or managed configuration" },
  tool_install: { zh: "安装工具", en: "installing tools" },
  backup_restore: { zh: "恢复备份", en: "restoring backups" },
  extension_enable: { zh: "启用扩展（MCP 等）", en: "enabling extensions (MCP and friends)" },
  data_cleanup: { zh: "清理数据或删除团队/使命记录", en: "cleaning up data or deleting team/mission records" },
  data_export: { zh: "导出会话或产物", en: "exporting sessions or artifacts" },
  project_register: { zh: "注册项目目录", en: "registering project folders" },
  attachment_upload: { zh: "上传附件", en: "uploading attachments" },
};

export interface ExecutionPolicyConfig {
  actions: Record<ExecutionAction, ExecutionDecision>;
  updated_at: string | null;
}

export function executionPolicy(store: Store): ExecutionPolicyConfig {
  const actions = Object.fromEntries(EXECUTION_ACTIONS.map((a) => [a, "allow"])) as Record<ExecutionAction, ExecutionDecision>;
  let updatedAt: string | null = null;
  try {
    const raw = store.getKv(EXECUTION_POLICY_KV);
    if (raw !== undefined) {
      const parsed = JSON.parse(raw) as { actions?: Record<string, unknown>; updated_at?: unknown };
      for (const action of EXECUTION_ACTIONS) {
        const value = parsed.actions?.[action];
        if (value === "allow" || value === "confirm" || value === "deny") actions[action] = value;
      }
      if (typeof parsed.updated_at === "string") updatedAt = parsed.updated_at;
    }
  } catch {
    // 配置读不懂时按最严处理还是默认？这里选默认 allow + 审计：
    // 配置损坏把用户锁在恢复备份门外，比一时没收紧更糟。诊断面
    // 会看见 updated_at 为空，设置页重新保存即可。
  }
  return { actions, updated_at: updatedAt };
}

export function setExecutionPolicy(
  store: Store,
  patch: Partial<Record<ExecutionAction, ExecutionDecision>>,
  now: () => string = () => new Date().toISOString(),
): ExecutionPolicyConfig {
  for (const [action, decision] of Object.entries(patch)) {
    if (!(EXECUTION_ACTIONS as readonly string[]).includes(action) || !["allow", "confirm", "deny"].includes(decision as string)) {
      throw new HttpError(
        ERROR_CODES.POLICY_INVALID,
        loc(`执行策略里没有 ${action}=${String(decision)}`, `The execution policy has no ${action}=${String(decision)}`),
        loc(`动作取 ${EXECUTION_ACTIONS.join(" / ")}，判定取 allow / confirm / deny`, `Actions are ${EXECUTION_ACTIONS.join(" / ")}; decisions are allow / confirm / deny`),
      );
    }
  }
  const next: ExecutionPolicyConfig = {
    actions: { ...executionPolicy(store).actions, ...patch },
    updated_at: now(),
  };
  store.setKv(EXECUTION_POLICY_KV, JSON.stringify(next), now());
  new SecurityAudit(store, now).record({
    actor: "owner", action: "policy.execution_updated", result: "executed",
    authorization: "owner settings", detail: { ...next.actions },
  });
  return next;
}

export interface ExecutionGateInput {
  action: ExecutionAction;
  /** owner / system / agent:<id>。今天只有前两种真存在。 */
  actor: string;
  objectKind?: string;
  objectId?: string | null;
  detail?: Record<string, unknown>;
  /** 调用方带了显式确认（恢复的 confirm、安装/配置的 confirm）。 */
  confirmed?: boolean;
  /** 已有别的审批在前面（MCP 收件箱）时，confirm 档不重复要。 */
  alreadyApproved?: boolean;
}

/**
 * 过闸。放行返回，拒绝/要确认抛 HttpError。判定无论结果都落审计——
 * 只有拒绝有记录的闸，事后查不出「那次恢复是谁放行的」。
 */
export function gateExecution(store: Store, input: ExecutionGateInput): void {
  const decision = executionPolicy(store).actions[input.action];
  const audit = new SecurityAudit(store);
  const name = ACTION_NAMES[input.action];
  const record = (result: "allowed" | "denied", why: string) =>
    audit.record({
      actor: input.actor,
      action: `policy.${input.action}`,
      objectKind: input.objectKind ?? null,
      objectId: input.objectId ?? null,
      result,
      authorization: `execution policy: ${decision}${why === "" ? "" : ` (${why})`}`,
      detail: { decision, confirmed: input.confirmed === true, ...(input.detail ?? {}) },
    });

  if (decision === "deny") {
    record("denied", "owner turned this action off");
    throw new HttpError(
      ERROR_CODES.POLICY_DENIED,
      loc(`执行策略关掉了${name.zh}`, `Your execution policy turns ${name.en} off`),
      loc("去设置里的执行策略把这一项改回允许或需要确认。系统不会替你绕过自己关的闸。",
          "Change this action back to allow or confirm in the execution policy settings. The system won't route around a gate you closed yourself."),
      { action: input.action, decision },
    );
  }
  if (decision === "confirm" && input.confirmed !== true && input.alreadyApproved !== true) {
    record("denied", "confirmation missing");
    const automatic = input.actor !== "owner";
    throw new HttpError(
      ERROR_CODES.POLICY_APPROVAL_REQUIRED,
      loc(`${name.zh}按你的执行策略要先确认`, `${name.en[0]!.toUpperCase()}${name.en.slice(1)} needs confirmation under your execution policy`),
      automatic
        ? loc("这是自动路径，它没法替你确认。去界面上手动做这一步，或者把策略改回允许。",
              "This is an automatic path, and it can't confirm on your behalf. Do this step manually in the interface, or set the policy back to allow.")
        : loc("确认后重试（CLI 加 --confirm，界面点确认）。",
              "Confirm and retry (--confirm in the CLI, or the confirm button in the interface)."),
      { action: input.action, decision, needs_confirmation: true },
    );
  }
  record("allowed", input.confirmed === true ? "confirmed" : input.alreadyApproved === true ? "approved in inbox" : "");
}
