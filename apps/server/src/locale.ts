/**
 * 这次请求要哪门语言。
 *
 * HTTP 层在 onRequest 里把 `Accept-Language` 解析好放进
 * AsyncLocalStorage，深处的声明（权限预设、能力矩阵）和 HttpError
 * 直接问 `currentLocale()`。没把 locale 顺着注册表、服务、适配器
 * 一层层传参，是因为那条链有几十个签名，而语言只影响文案、不影响
 * 任何判断——隐式上下文的代价在这里是划算的，但代价本身要写清：
 *
 * - 请求之外（后台任务、定时唤醒、测试直调服务）拿到中文默认。
 *   后台跑出来的事件和通知因此是中文的，这还没解决，见 docs/I18N.md。
 * - 请求里派生的后台活会继承这次请求的语言。轮次的降级说明这类
 *   历史记录留的就是当时那门，切换界面不会回头翻译。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  DEFAULT_LOCALE,
  parseAcceptLanguage,
  resolveLocalized,
  type LocalizedText,
  type SupportedLocale,
} from "@nexuscore/contracts";

const storage = new AsyncLocalStorage<SupportedLocale>();

export function currentLocale(): SupportedLocale {
  return storage.getStore() ?? DEFAULT_LOCALE;
}

/** 在给定语言里跑一段。HTTP 钩子和测试用它，业务代码不用。 */
export function runWithLocale<T>(locale: SupportedLocale, run: () => T): T {
  return storage.run(locale, run);
}

export function localeFromHeader(header: string | string[] | undefined): SupportedLocale {
  return parseAcceptLanguage(Array.isArray(header) ? header.join(",") : header);
}

/** 按当前请求语言解析一对文案；字符串原样过。 */
export function localized(text: string | LocalizedText): string;
export function localized(text: string | LocalizedText | null): string | null;
export function localized(text: string | LocalizedText | null): string | null {
  return resolveLocalized(text, currentLocale());
}
