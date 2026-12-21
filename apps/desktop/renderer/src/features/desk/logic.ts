/** 工作台纯逻辑：格式化、唤醒结果翻译、条形比例。组件只管呈现，这些单独测。 */
import { dateLocale } from "../../i18n/locale.js";
import { compactTokens } from "../../i18n/common.js";
import { deskText } from "./strings.js";
import type { WakeRow } from "./api.js";

export function compact(n: number | null | undefined): string {
  return n === null || n === undefined || !Number.isFinite(n) ? "—" : compactTokens(n);
}
export const full = (n: number | null | undefined): string =>
  n === null || n === undefined ? "—" : Math.round(n).toLocaleString(dateLocale());

export function when(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(dateLocale(), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}
export const percent = (v: number | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(v) ? "—" : `${Math.round(v * 100)}%`;

/** 条宽：相对最大值，0 也是 0（不给假的一截），非零至少看得见。 */
export function barWidth(value: number, max: number): number {
  if (max <= 0 || value <= 0) return 0;
  return Math.max(1.5, Math.min(100, (value / max) * 100));
}

/** 唤醒的上次结果：服务端存的是机器串，这里翻译成人话，未知串原样给。 */
export function wakeResultLabel(result: string | null): string | null {
  if (result === null || result === "") return null;
  const known = deskText.wakes.results[result];
  if (known) return known;
  const catchup = /^fired_catchup_missed_(\d+)$/.exec(result);
  if (catchup) return deskText.wakes.catchupFired(catchup[1] ?? "0");
  const skipped = /^skipped_missed_(\d+)$/.exec(result);
  if (skipped) return deskText.wakes.catchupSkipped(skipped[1] ?? "0");
  if (result.startsWith("failed:")) return deskText.wakes.failedResult(result.slice(7).trim());
  return result;
}

export function wakeScheduleLabel(w: WakeRow): string {
  const t = deskText.wakes;
  if (w.kind === "interval" && w.interval_seconds) return t.every(duration(w.interval_seconds * 1000));
  if (w.kind === "daily") return `${t.kinds["daily"]} ${w.time_of_day ?? ""} · ${w.timezone}`;
  if (w.kind === "weekly") return `${t.weekdays[w.weekday ?? 0] ?? ""} ${w.time_of_day ?? ""} · ${w.timezone}`;
  if (w.kind === "monitor") {
    try {
      const m = JSON.parse(w.monitor_json ?? "{}") as { check?: string; path?: string; task_id?: string };
      const label = t.form.checks[m.check ?? ""] ?? m.check ?? "";
      return [label, m.path ?? m.task_id ?? ""].filter(Boolean).join(" · ");
    } catch { return t.kinds["monitor"] ?? "monitor"; }
  }
  return t.kinds[w.kind] ?? w.kind;
}

/** 高风险不进批量（和服务端同一条规矩，界面先拦、服务端再拦）。 */
export const batchable = (risk: string): boolean => risk === "low" || risk === "medium";

/** KEY=value 多行 → 对象；坏行报错而不是悄悄丢。 */
export function parseEnv(text: string): { env: Record<string, string>; badLine: string | null } {
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const at = trimmed.indexOf("=");
    if (at <= 0) return { env: {}, badLine: trimmed };
    env[trimmed.slice(0, at).trim()] = trimmed.slice(at + 1);
  }
  return { env, badLine: null };
}
export const splitLines = (text: string): string[] =>
  text.split("\n").map((l) => l.trim()).filter(Boolean);

/** 浏览器时区，拿不到就 UTC——唤醒表单的默认值，不猜用户在哪。 */
export function browserTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; }
  catch { return "UTC"; }
}
