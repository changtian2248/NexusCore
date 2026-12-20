/**
 * 界面主文案入口：copy 永远指向当前语言（见 locale.ts 的活代理）。
 * zh-CN.ts / en.ts 是纯字典；组件别直接引它们，不然切换语言时那处不动。
 * 术语对照在 docs/I18N_GLOSSARY.md。
 */
import { en } from "./en.js";
import { localized } from "./locale.js";
import { zhCN } from "./zh-CN.js";

export const copy = localized("app", zhCN, en);

export { fmt } from "./zh-CN.js";
export type { Copy } from "./zh-CN.js";
export {
  dateLocale,
  getLocale,
  lazy,
  localized,
  restoreLocale,
  setLocalePreference,
  useLocale,
} from "./locale.js";
export type { DictionaryOf, Locale, LocalePreference } from "./locale.js";
