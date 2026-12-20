/** 各功能共用的小词：未知枚举值的兜底标签等。术语见 docs/I18N_GLOSSARY.md。 */
import { localized } from "./locale.js";

export const commonText = localized(
  "common",
  {
    unknown: (what: string, value: string) => `未知${what}（${value}）`,
    unknownBare: (value: string) => `未知（${value}）`,
    nouns: {
      mode: "模式", status: "状态", level: "档位", tendency: "倾向", strategy: "策略",
      kind: "类型", reversibility: "可逆性", severity: "严重度", disposition: "处置",
      scopeKind: "种类", principal: "主体", job: "任务", phase: "阶段", source: "来源",
      category: "类别", preset: "预设",
    },
    systemNotification: "系统通知",
    // 拼在表达式之间的标点。英文界面里留着「：」「；」一眼就是半成品，
    // 而且 join("、") 的分隔符本来就该跟语言走，所以标点也进字典。
    colon: "：", semi: "；", comma: "，", listSep: "、",
    openParen: "（", closeParen: "）", period: "。", question: "？",
    exclaim: "！", openQuote: "「", closeQuote: "」",
    systemNotificationOf: (kind: string) => `系统通知：${kind}`,
  },
  {
    unknown: (what: string, value: string) => `Unknown ${what} (${value})`,
    unknownBare: (value: string) => `Unknown (${value})`,
    nouns: {
      mode: "mode", status: "status", level: "level", tendency: "tendency", strategy: "strategy",
      kind: "type", reversibility: "reversibility", severity: "severity", disposition: "disposition",
      scopeKind: "kind", principal: "principal", job: "job", phase: "phase", source: "source",
      category: "category", preset: "preset",
    },
    systemNotification: "System notification",
    colon: ": ", semi: "; ", comma: ", ", listSep: ", ",
    openParen: " (", closeParen: ")", period: ".", question: "?",
    exclaim: "!", openQuote: "“", closeQuote: "”",
    systemNotificationOf: (kind: string) => `System notification: ${kind}`,
  },
);

export function unknownLabel(what: keyof typeof commonText.nouns, value: string): string {
  return commonText.unknown(commonText.nouns[what], value);
}

import { getLocale } from "./locale.js";

function trimFixed(value: number, digits: number): string {
  const text = value.toFixed(digits);
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

/**
 * token 数量的紧凑写法，单位跟语言走：中文万/亿，英文 k/M/B。
 * 英文用户看「4 亿」是看不懂的，这不是翻译问题是数字习惯问题。
 */
export function compactTokens(n: number): string {
  if (getLocale() === "en") {
    if (n >= 1_000_000_000) return `${trimFixed(n / 1e9, 2)}B`;
    if (n >= 1_000_000) return `${trimFixed(n / 1e6, 2)}M`;
    if (n >= 10_000) return `${trimFixed(n / 1_000, 1)}k`;
    return Math.trunc(n).toLocaleString("en-US");
  }
  if (n >= 100_000_000) return `${trimFixed(n / 100_000_000, 2)} 亿`;
  if (n >= 10_000) return `${trimFixed(n / 10_000, 1)} 万`;
  return Math.trunc(n).toLocaleString("en-US");
}
