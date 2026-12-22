/**
 * 接缝 3 前半（第二阶段合并）：工具桥的预算接点接 B 线的唯一闸。
 *
 * 为什么是 preview 而不是在这里预留：闸的纪律是「一次模型调用一张
 * 收据，预留在 postMessage 原子发生」。工具本身不是模型调用——
 * required 工具（派任务、申请增额之类）真要花钱时，那次模型调用
 * 照样从 postMessage 过闸并落收据。桥在这里再预留一遍，要么双记，
 * 要么得把收据穿过 handler 认领，两条都比现状脆。
 *
 * preview 是真判定，不是摆设：同一道闸、同一条池链（订阅/全局 →
 * 使命 → 团队 → 成员）、同一本账，只读不落收据。池子已经见底时
 * 工具在 handler 之前就被拒，模型拿到的是闸的原话（哪个池、剩
 * 多少、什么时候重置）。并发下两个工具都过了 preview 也不漏：
 * 真调用在 postMessage 的事务里排队，第二个预留当场被拦。
 *
 * 工具没声明 budget_estimate_tokens 时按入口的保守预留判，宁可
 * 判严一点，不拿 0 估算把闸哄过去。
 */
import type { ModelCallEntry } from "@nexuscore/contracts";
import type { BudgetGate as LedgerGate } from "../budget/gate.js";
import type { BudgetGate, TurnAffiliationKind } from "./types.js";

/** 归属 → 闸的入口口径。车道（交互/后台）跟着入口走，后台碰不了保留区。 */
function entryOf(kind: TurnAffiliationKind): ModelCallEntry {
  switch (kind) {
    case "team_member":
      return "team_task";
    case "mission":
      return "mission_planning";
    case "reviewer":
      return "review";
    case "internal":
      return "background_memory";
    default:
      return "interactive";
  }
}

export function ledgerBudgetGate(gate: LedgerGate): BudgetGate {
  return {
    authorize({ credential, tool, budget, estimate_tokens }) {
      if (budget === "none") return { allow: true, reason: null, reservation_id: null };
      const denial = gate.preview(credential.session_id, {
        entry: entryOf(credential.affiliation.kind),
        teamId: credential.affiliation.team_id,
        missionId: credential.affiliation.mission_id,
        instanceId: credential.instance_id,
        harness: credential.harness,
        ...(estimate_tokens !== null && estimate_tokens !== undefined
          ? { estimatedTokens: estimate_tokens }
          : {}),
      });
      if (denial === null) return { allow: true, reason: null, reservation_id: null };
      return {
        allow: false,
        reason: `工具 ${tool} 被预算闸拦下：${denial.message}`,
        reservation_id: null,
      };
    },
    // 没有 settle：这里没预留，真调用的收据在 postMessage 结算。
  };
}
