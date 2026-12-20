import type { Localized } from "./i18n.js";

/**
 * 命令表。CLI 的每条命令在这里声明一次：帮助、参数校验、请求形状、
 * `commands --json`、覆盖盘点的对账，全从这一份出。加命令就是加一条
 * 声明，不用在五个地方各写一遍还写岔。
 *
 * 只有真需要逻辑的命令才走 handler（等一轮跑完、审批先取 action_hash、
 * 二进制导出这类）。其余都是 method + route + 参数映射——业务在服务端，
 * CLI 不该再实现一遍。
 */
export type OptionType = "string" | "number" | "flag" | "boolean" | "json" | "csv";

export interface OptionDef {
  /** -- 后面的名字，短横线。 */
  name: string;
  type: OptionType;
  /** 请求体字段，可以带点（lead.name、defaults.model）。缺省把短横线换下划线。 */
  field?: string;
  /** true 时进 query 而不是请求体。 */
  query?: boolean;
  required?: boolean;
  choices?: readonly string[];
  /** 用户没给时 CLI 补的值。补了就得在帮助里说出来，所以它同时进帮助文本。 */
  default?: unknown;
  /** 可重复给，每次一个值，收成数组（--member '{...}' --member '{...}'）。 */
  list?: boolean;
  /** 帮助里选项后面的占位名。 */
  placeholder?: string;
  help: Localized;
}

export interface ArgDef {
  name: string;
  help: Localized;
  /** 剩下的参数全收走拼成一段文本（发消息时不用给整句话加引号）。 */
  rest?: boolean;
  optional?: boolean;
}

export interface CommandDef {
  path: string[];
  summary: Localized;
  /** 帮助里摘要下面那段。只在有坑要交代时写。 */
  detail?: Localized;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** /api/v1/teams/{team-id}/tasks —— 花括号对应 args 的名字。 */
  route?: string;
  args?: ArgDef[];
  options?: OptionDef[];
  /** 请求体默认值（使命契约那类必填但多半不用改的）。选项和 --body 都能盖。 */
  bodyDefaults?: Record<string, unknown>;
  /** 把位置参数也塞进请求体（记忆条目的 scope_id 必须和路径一致那种）。 */
  bodyArgs?: Record<string, string>;
  /** 破坏性操作：交互终端先问，非交互要 --yes。 */
  confirm?: Localized;
  /** 密钥字段。CLI 只从 --secret-env / --secret-stdin 读，永不收命令行明文。 */
  secretField?: string;
  secretRequired?: boolean;
  /** 人看的表格列。 */
  columns?: string[];
  example?: string;
  /** main.ts 里的特殊处理。 */
  handler?: string;
  /** 本地命令，不连服务端（version / commands / server status 这类）。 */
  local?: boolean;
}

export function opt(
  name: string,
  zh: string,
  en: string,
  extra: Partial<Omit<OptionDef, "name" | "help">> = {},
): OptionDef {
  return { name, type: "string", ...extra, help: { zh, en } };
}

export function arg(name: string, zh: string, en: string, extra: Partial<ArgDef> = {}): ArgDef {
  return { name, ...extra, help: { zh, en } };
}

export const LIMIT = (max: number, fallback?: number): OptionDef =>
  opt("limit", `最多回几条（1..${max}）`, `Maximum rows to return (1..${max})`, {
    type: "number",
    query: true,
    ...(fallback === undefined ? {} : { default: fallback }),
  });

export const AFTER_SEQ = opt(
  "after-seq",
  "只看这个序号之后的事件",
  "Only events after this sequence number",
  { type: "number", query: true },
);

export const PERMISSION_PRESETS = ["read_only", "workspace", "ask", "full_access"] as const;
