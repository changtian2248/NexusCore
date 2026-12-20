import type {
  TeamAttemptStatus,
  TeamDeliveryStatus,
  TeamMemberStatus,
  TeamStatus,
  TeamTaskStatus,
} from "@nexuscore/contracts";
import { copy } from "../i18n/index.js";

/**
 * 团队状态的纯文案/徽标辅助（M3-FE-02a）：不依赖 React / DOM，
 * 组件与 Vitest 共用；文案与 copy.team.status 保持一致。
 */

/** 团队状态 → 中文。 */
export function teamStatusLabel(status: TeamStatus): string {
  return copy.team.status.team[status];
}

/** 成员状态 → 中文。 */
export function memberStatusLabel(status: TeamMemberStatus): string {
  return copy.team.status.member[status];
}

/** 任务状态 → 中文。 */
export function taskStatusLabel(status: TeamTaskStatus): string {
  return copy.team.status.task[status];
}

/** 执行尝试状态 → 中文。 */
export function attemptStatusLabel(status: TeamAttemptStatus): string {
  return copy.team.status.attempt[status];
}

/** 投递状态 → 中文。 */
export function deliveryStatusLabel(status: TeamDeliveryStatus): string {
  return copy.team.status.delivery[status];
}

/** 团队状态 → 徽标 tone：active→ok，paused→warn，其它→muted。 */
export function teamStatusTone(status: TeamStatus): "ok" | "warn" | "muted" {
  if (status === "active") return "ok";
  if (status === "paused") return "warn";
  return "muted";
}

/** 成员角色 → 中文。 */
export function memberRoleLabel(role: "lead" | "member"): string {
  return copy.team.status.role[role];
}

/** 短 id：默认取前 8 位；空串返回「—」。 */
export function shortId(id: string, len = 8): string {
  if (typeof id !== "string" || id.length === 0) return copy.usage.empty;
  if (len <= 0) return "";
  return id.length <= len ? id : id.slice(0, len);
}

/** 摘要：去首尾空白，超长截断并加「…」，空值返回空串。 */
export function excerpt(text: string | null | undefined, max = 120): string {
  if (text === null || text === undefined) return "";
  const trimmed = text.trim();
  if (trimmed.length === 0) return "";
  if (max <= 0) return "";
  const chars = Array.from(trimmed);
  if (chars.length <= max) return trimmed;
  return `${chars.slice(0, Math.max(1, max - 1)).join("")}…`;
}
