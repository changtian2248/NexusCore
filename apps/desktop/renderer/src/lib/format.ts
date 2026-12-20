import type { Availability, SessionStatus, Usage } from "@nexuscore/contracts";
import { fmt, zhCN } from "../i18n/zh-CN.js";

/** 空值占位符：用量中为 null 的字段一律显示「—」，绝不当成 0。 */
export const EMPTY_PLACEHOLDER = zhCN.usage.empty; // "—"

/** 千分位整数格式化（不依赖运行环境的 locale）。 */
export function formatInteger(value: number): string {
  const n = Math.trunc(value);
  const sign = n < 0 ? "-" : "";
  return sign + String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** 用量字段格式化：null / 非有限数 → 「—」；数字（含 0）按千分位显示。 */
export function formatTokenValue(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return EMPTY_PLACEHOLDER;
  }
  return formatInteger(value);
}

/**
 * 每轮用量小字：
 * 输入 x · 输出 y · 缓存读 z · 缓存写 w · 总计 t · 来源 provider/unknown
 * 任一字段为 null 显示「—」，不补 0。
 */
export function formatUsageLine(usage: Usage): string {
  const u = zhCN.usage;
  const source = usage.source === "provider" ? u.sourceProvider : u.sourceUnknown;
  return [
    `${u.input} ${formatTokenValue(usage.input_tokens)}`,
    `${u.output} ${formatTokenValue(usage.output_tokens)}`,
    `${u.cacheRead} ${formatTokenValue(usage.cache_read_tokens)}`,
    `${u.cacheWrite} ${formatTokenValue(usage.cache_write_tokens)}`,
    `${u.total} ${formatTokenValue(usage.total_tokens)}`,
    `${u.source} ${source}`,
  ].join(" · ");
}

/** 相对时间：刚刚 / n 秒前 / n 分钟前 / n 小时前 / n 天前 / MM-DD / YYYY-MM-DD。 */
export function formatRelativeTime(iso: string, nowMs: number = Date.now()): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffMs = Math.max(0, nowMs - ts);
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 10) return zhCN.time.justNow;
  if (seconds < 60) return fmt(zhCN.time.secondsAgo, { n: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return fmt(zhCN.time.minutesAgo, { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return fmt(zhCN.time.hoursAgo, { n: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return fmt(zhCN.time.daysAgo, { n: days });
  const then = new Date(ts);
  const now = new Date(nowMs);
  const mm = String(then.getMonth() + 1).padStart(2, "0");
  const dd = String(then.getDate()).padStart(2, "0");
  if (then.getFullYear() === now.getFullYear()) return `${mm}-${dd}`;
  return `${then.getFullYear()}-${mm}-${dd}`;
}

/** 将任意值格式化为可读文本：字符串原样返回，其余走 JSON 美化。 */
export function prettyJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (typeof value === "string") return value;
  if (value === null) return "null";
  try {
    const out = JSON.stringify(value, null, 2);
    return out === undefined ? String(value) : out;
  } catch {
    return String(value);
  }
}

export type ToolResultStatus = "ok" | "error";

/** 工具结果展示文本：失败优先展示 error 文本，成功展示输出；null 显示占位符。 */
export function formatToolOutput(
  output: unknown,
  error: string | null,
  status: ToolResultStatus,
): string {
  if (status === "error") {
    if (error !== null && error.trim().length > 0) return error;
    if (output === null || output === undefined) return zhCN.turn.noOutput;
    return prettyJson(output);
  }
  if (output === null || output === undefined) {
    if (error !== null && error.trim().length > 0) return error;
    return zhCN.turn.noOutput;
  }
  return prettyJson(output);
}

/** 内容是否过长、需要默认折叠（按字符数与行数判断）。 */
export function shouldCollapse(text: string, maxLines = 8, maxChars = 420): boolean {
  if (text.length > maxChars) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > maxLines) return true;
    }
  }
  return false;
}

/** 截断字符串并追加省略号。 */
export function truncate(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

/** 可用性 → 中文标签。 */
export function availabilityLabel(availability: Availability | undefined): string {
  switch (availability) {
    case "ready":
      return zhCN.sidebar.harnessReady;
    case "not_installed":
      return zhCN.sidebar.harnessNotInstalled;
    case "not_configured":
      return zhCN.sidebar.harnessNotConfigured;
    case "blocked":
      return zhCN.sidebar.harnessBlocked;
    case "unsupported":
      return zhCN.sidebar.harnessUnsupported;
    default:
      return zhCN.sidebar.harnessUnknown;
  }
}

/** 会话状态 → 中文标签。 */
export function sessionStatusLabel(status: SessionStatus): string {
  return zhCN.sessionStatus[status];
}

const HARNESS_TONES: Record<string, string> = {
  mock: "amber",
  "cc-haha": "violet",
  dsh: "teal",
  hermes: "rose",
  "minimax-code": "sky",
};

const TONE_CYCLE = ["amber", "violet", "teal", "rose", "sky", "lime"] as const;

/** 按 harness id 确定性地分配一个配色 tone（mock / cc-haha 等各有不同颜色）。 */
export function harnessTone(id: string): string {
  const known = HARNESS_TONES[id.toLowerCase()];
  if (known) return known;
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return TONE_CYCLE[hash % TONE_CYCLE.length] ?? "sky";
}

/** 会话输入框里用于展示的执行器名称（优先 descriptor.name，缺失时回退 id）。 */
export function harnessDisplayName(
  id: string,
  nameById: ReadonlyMap<string, string>,
): string {
  return nameById.get(id) ?? id;
}
