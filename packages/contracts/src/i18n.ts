/**
 * 服务端下发文案的双版机制：文案在源头写成一对，请求进来时按
 * `Accept-Language` 解析成字符串，线上契约不变。
 *
 * 为什么不是「服务端给码、界面出文案」：错误码本来就一直在信封里，但
 * message 带着这一次的具体情况（哪个实例、哪条路不在、证据在哪），
 * 能力矩阵的 reason 和权限降级说明更是声明本身的一部分——把它们拆成
 * 码加参数，等于在界面里再维护一份会和声明分叉的影子矩阵。而且界面
 * 不是唯一客户端，CLI 读的是同一批接口，服务端出文案两边一起好。
 *
 * 代价也明说：请求时解析意味着写进库的文案（轮次的降级说明、事件）
 * 留的是当时那门语言，切换界面语言不会回头翻译历史。那是历史记录，
 * 本来就该留原样；真要历史也跟随，得给那几处单独存码，别在这里假装。
 */

export const SUPPORTED_LOCALES = ["zh-CN", "en"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

/** 没带 Accept-Language 时的默认。旧客户端、CLI、curl 和测试都不该突然变英文。 */
export const DEFAULT_LOCALE: SupportedLocale = "zh-CN";

export interface LocalizedText {
  readonly "zh-CN": string;
  readonly en: string;
}

/**
 * 在文案源头写一对：`loc("只读", "Read only")`。术语查 docs/I18N_GLOSSARY.md。
 * 带模板时两边的插值都会求值，所以插值只许放纯表达式（属性、join、拼路径），
 * 有副作用的先算进变量再进来。
 */
export function loc(zh: string, en: string): LocalizedText {
  return { "zh-CN": zh, en };
}

export function isLocalizedText(value: unknown): value is LocalizedText {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as LocalizedText)["zh-CN"] === "string" &&
    typeof (value as LocalizedText).en === "string"
  );
}

/** 字符串原样过（还没双版的文案不会因为机制上线就报错），一对就挑一门。 */
export function resolveLocalized(text: string, locale: SupportedLocale): string;
export function resolveLocalized(text: LocalizedText, locale: SupportedLocale): string;
export function resolveLocalized(text: string | LocalizedText, locale: SupportedLocale): string;
export function resolveLocalized(
  text: string | LocalizedText | null,
  locale: SupportedLocale,
): string | null;
export function resolveLocalized(
  text: string | LocalizedText | null,
  locale: SupportedLocale,
): string | null {
  if (text === null || typeof text === "string") return text;
  return text[locale];
}

/**
 * `Accept-Language` → 支持的语言。按 q 值从高到低挑第一个支持的
 * （zh* → 简体中文，en* → English），和界面 `resolveSystemLocale`
 * 同一套口径，免得两边对法语用户得出不同结论。
 *
 * 没带头、或者只有 `*`：给中文默认——那是旧客户端和脚本，不该突然变。
 * 带了真实语言但一条都不支持：给英文，法语用户看英文总比看中文强。
 */
export function parseAcceptLanguage(header: string | undefined | null): SupportedLocale {
  if (header === undefined || header === null || header.trim() === "") return DEFAULT_LOCALE;
  const tags = header
    .split(",")
    .map((part, index) => {
      const [tag = "", ...params] = part.trim().split(";");
      let q = 1;
      for (const param of params) {
        const match = /^\s*q=([0-9.]+)\s*$/.exec(param);
        if (match) q = Number(match[1]);
      }
      return { tag: tag.trim().toLowerCase(), q: Number.isFinite(q) ? q : 0, index };
    })
    .filter((entry) => entry.tag !== "" && entry.tag !== "*" && entry.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);
  if (tags.length === 0) return DEFAULT_LOCALE;
  for (const { tag } of tags) {
    if (tag === "zh" || tag.startsWith("zh-") || tag.startsWith("zh_")) return "zh-CN";
    if (tag === "en" || tag.startsWith("en-") || tag.startsWith("en_")) return "en";
  }
  return "en";
}
