/**
 * 给人看的输出。--json 才是契约（原样透传服务端 JSON），这里只是把同一份
 * 数据排得能读：列表成表，单对象成键值，嵌套的往下缩进但不无限展开。
 *
 * 两个规矩：
 *   - 不编数据、不翻译枚举。状态就是服务端的那个字符串，免得 CLI 和 UI
 *     对同一个状态叫两个名字。
 *   - 密钥形状的字段一律遮盖。服务端本来就不回明文（凭据只有 last4），
 *     这是第二道：哪天某个端点回了 token，人看的输出也不该把它打在终端上。
 *     --json 不遮，因为那是脚本要的原样数据——手册里写明了这个区别。
 */
import { pick, STRINGS, type Locale } from "./i18n.js";

const SECRET_KEY = /(^|_)(token|secret|password|passphrase|api_key|credential|authorization)$/i;
const PREFERRED_COLUMNS = [
  "id", "name", "title", "harness", "harness_id", "status", "kind", "type",
  "model", "availability", "auth_state", "version", "role", "scope_id",
  "session_id", "team_id", "mission_id", "created_at", "updated_at",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function scalar(value: unknown, key: string): string {
  if (value === null || value === undefined) return "-";
  if (SECRET_KEY.test(key) && typeof value === "string" && value !== "") return "••••";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return value === "" ? "-" : value;
  if (Array.isArray(value)) {
    if (value.length === 0) return "-";
    if (value.every((item) => !isRecord(item) && !Array.isArray(item))) {
      return value.map((item) => scalar(item, key)).join(", ");
    }
    return `[${value.length}]`;
  }
  return "{…}";
}

/** 终端宽度内的截断。中文一个字占两列，按码点粗算，够用了。 */
function width(text: string): number {
  let total = 0;
  for (const char of text) total += (char.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
  return total;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s*\n\s*/g, " ");
  if (width(flat) <= max) return flat;
  let out = "";
  for (const char of flat) {
    if (width(out + char) > max - 1) break;
    out += char;
  }
  return `${out}…`;
}

function pad(text: string, target: number): string {
  return text + " ".repeat(Math.max(0, target - width(text)));
}

export function renderTable(rows: Record<string, unknown>[], columns?: string[]): string {
  if (rows.length === 0) return "";
  const present = new Set(rows.flatMap((row) => Object.keys(row)));
  const chosen =
    columns?.filter((column) => present.has(column)) ??
    PREFERRED_COLUMNS.filter((column) => present.has(column)).slice(0, 7);
  const use = chosen.length > 0 ? chosen : [...present].slice(0, 6);
  const cells = rows.map((row) => use.map((column) => clip(scalar(row[column], column), column === "id" ? 40 : 34)));
  const widths = use.map((column, index) =>
    Math.max(width(column), ...cells.map((row) => width(row[index] ?? ""))),
  );
  const line = (values: string[]): string =>
    values.map((value, index) => pad(value, widths[index] ?? 0)).join("  ").trimEnd();
  return [line(use), ...cells.map(line)].join("\n");
}

function renderValue(value: unknown, locale: Locale, depth: number, columns?: string[]): string {
  const indent = "  ".repeat(depth);
  if (Array.isArray(value)) {
    if (value.length === 0) return `${indent}${pick(locale, STRINGS.empty)}`;
    if (value.every(isRecord)) {
      return renderTable(value, columns).split("\n").map((row) => indent + row).join("\n");
    }
    return value.map((item) => `${indent}- ${scalar(item, "")}`).join("\n");
  }
  if (!isRecord(value)) return `${indent}${scalar(value, "")}`;

  const entries = Object.entries(value);
  if (entries.length === 0) return `${indent}${pick(locale, STRINGS.empty)}`;
  // 单个列表字段（{sessions:[...]}）直接出表，别先打一行没用的键名。
  if (depth === 0 && entries.length === 1) {
    const only = entries[0] as [string, unknown];
    if (Array.isArray(only[1])) return renderValue(only[1], locale, 0, columns);
    if (isRecord(only[1])) return renderValue(only[1], locale, 0, columns);
  }
  const keyWidth = Math.max(...entries.map(([key]) => width(key)));
  const lines: string[] = [];
  for (const [key, item] of entries) {
    if (Array.isArray(item) && item.length > 0 && item.every(isRecord)) {
      lines.push(`${indent}${key}:`);
      lines.push(renderValue(item, locale, depth + 1, depth === 0 ? columns : undefined));
    } else if (isRecord(item) && depth < 2 && Object.keys(item).length > 0) {
      lines.push(`${indent}${key}:`);
      lines.push(renderValue(item, locale, depth + 1));
    } else {
      const text = typeof item === "string" && item.includes("\n") && !(SECRET_KEY.test(key) && item !== "")
        ? `\n${item.split("\n").map((row) => `${indent}  ${row}`).join("\n")}`
        : scalar(item, key);
      lines.push(`${indent}${pad(key, keyWidth)}  ${text}`);
    }
  }
  return lines.join("\n");
}

export function render(json: unknown, locale: Locale, columns?: string[]): string {
  return renderValue(json, locale, 0, columns);
}
