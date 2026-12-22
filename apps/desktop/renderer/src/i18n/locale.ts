/**
 * 界面语言：默认跟随系统/浏览器语言，可在设置里手动切换并记住。
 *
 * 桌面版跑在系统 WebView 里，navigator.languages 就是系统语言偏好；
 * 网页版同一条路径读到的是浏览器语言。所以这里不分平台，一处搞定。
 *
 * 文案字典通过 localized() 注册并拿到一个活代理：每次读属性都落到当前
 * 语言的字典上，组件照旧写 copy.shell.search，不用逐处传 locale。
 * 代价是模块加载时把字符串抄进常量的地方会冻住——那种地方要改成
 * lazy() 或函数，i18n.test.ts 的注册表检查管不到它们，改文案时留神。
 * App 顶层订阅语言变化整树重渲染（仓里没有 React.memo 挡路），
 * 所以切换不用刷新页面，输入框里没发的内容也不会丢。
 */
import { useSyncExternalStore } from "react";

export type Locale = "zh-CN" | "en";
export type LocalePreference = "system" | Locale;

export const LOCALE_STORAGE_KEY = "nexuscore.locale";
export const SUPPORTED_LOCALES: readonly Locale[] = ["zh-CN", "en"];

/** 没有窗口时（单测、SSR）的默认。测试断言的是中文文案，别让 Node 的 en-US 掺进来。 */
export const FALLBACK_LOCALE: Locale = "zh-CN";

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === "system" || value === "zh-CN" || value === "en";
}

/**
 * 按偏好顺序挑第一个支持的语言：zh* → zh-CN，en* → en，
 * 不支持的跳过继续看下一条（[fr, en] 该给英文，不该掉回中文）。
 * 一条都不支持时给英文——法语用户看英文总比看中文强。
 */
export function resolveSystemLocale(languages: readonly string[]): Locale {
  for (const raw of languages) {
    const tag = raw.trim().toLowerCase();
    if (tag === "zh" || tag.startsWith("zh-") || tag.startsWith("zh_")) return "zh-CN";
    if (tag === "en" || tag.startsWith("en-") || tag.startsWith("en_")) return "en";
  }
  return "en";
}

export function resolveLocale(
  preference: LocalePreference,
  languages: readonly string[],
): Locale {
  return preference === "system" ? resolveSystemLocale(languages) : preference;
}

function browserLanguages(): readonly string[] {
  if (typeof navigator === "undefined") return [];
  const list = navigator.languages;
  if (Array.isArray(list) && list.length > 0) return list;
  return navigator.language ? [navigator.language] : [];
}

export function readLocalePreference(): LocalePreference {
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    return isLocalePreference(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

interface LocaleState {
  readonly preference: LocalePreference;
  readonly locale: Locale;
}

function initialState(): LocaleState {
  if (typeof window === "undefined") return { preference: "system", locale: FALLBACK_LOCALE };
  const preference = readLocalePreference();
  return { preference, locale: resolveLocale(preference, browserLanguages()) };
}

let state: LocaleState = initialState();
const listeners = new Set<() => void>();

export function getLocale(): Locale {
  return state.locale;
}

export function getLocaleState(): LocaleState {
  return state;
}

/** 日期时间格式化用的 BCP 47 标签，别再各处写死 "zh-CN"。 */
export function dateLocale(): string {
  return state.locale === "zh-CN" ? "zh-CN" : "en-US";
}

function applyDocumentLanguage(): void {
  if (typeof document !== "undefined") document.documentElement.lang = state.locale;
}

/** 手动切换（或切回跟随系统）：记进 localStorage，通知订阅者重渲染。 */
export function setLocalePreference(preference: LocalePreference): void {
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, preference);
  } catch {
    /* 隐私模式等存不进去，这次会话里照样生效 */
  }
  const locale =
    typeof window === "undefined" && preference === "system"
      ? FALLBACK_LOCALE
      : resolveLocale(preference, browserLanguages());
  state = { preference, locale };
  applyDocumentLanguage();
  for (const listener of [...listeners]) listener();
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 启动时把 <html lang> 对齐（读屏和字体选择都看它）。 */
export function restoreLocale(): Locale {
  applyDocumentLanguage();
  return state.locale;
}

export function useLocale(): LocaleState & {
  readonly setPreference: (preference: LocalePreference) => void;
} {
  const current = useSyncExternalStore(subscribeLocale, getLocaleState, getLocaleState);
  return { ...current, setPreference: setLocalePreference };
}

// ---------------------------------------------------------------------------
// 字典注册与活代理
// ---------------------------------------------------------------------------

/** 把中文字典的字面量类型放宽成「同样的形状、字符串任意」，英文版按这个写。 */
export type DictionaryOf<T> = T extends string
  ? string
  : T extends (...args: never[]) => unknown
    ? T
  : T extends readonly (infer Item)[]
    ? readonly DictionaryOf<Item>[]
    : T extends object
      ? { readonly [Key in keyof T]: DictionaryOf<T[Key]> }
      : T;

export interface RegisteredDictionary {
  readonly name: string;
  readonly zh: unknown;
  readonly en: unknown;
}

const registry: RegisteredDictionary[] = [];

/** 齐全性测试扫这份注册表：新字典只要走 localized() 就自动进检查。 */
export function registeredDictionaries(): readonly RegisteredDictionary[] {
  return registry;
}

function liveProxy<T extends object>(current: () => T): T {
  // 目标只用来定形状（数组还是对象）；每次访问都去问 current()。
  const target = (Array.isArray(current()) ? [] : {}) as T;
  return new Proxy(target, {
    get: (_t, prop) => {
      const source = current() as Record<PropertyKey, unknown>;
      const value = source[prop];
      // 数组的 map/迭代器等方法要绑在真数组上，不然 this 是代理会绕圈。
      return typeof value === "function" ? value.bind(source) : value;
    },
    has: (_t, prop) => prop in (current() as object),
    ownKeys: () => Reflect.ownKeys(current() as object),
    getOwnPropertyDescriptor: (_t, prop) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(current() as object, prop);
      if (descriptor === undefined) return undefined;
      const targetDesc = Reflect.getOwnPropertyDescriptor(target, prop);
      // 代理目标是空壳，但数组 target 的 length 本身不可配置，必须如实保持 configurable:false。
      if (targetDesc !== undefined && !targetDesc.configurable) {
        return { ...descriptor, configurable: false };
      }
      return { ...descriptor, configurable: true };
    },
  });
}

/**
 * 注册一份双语字典，返回永远指向当前语言的活代理。
 * 中文是形状的事实源；英文缺键类型层就先红，运行时齐全性（含数组长度、
 * 占位符同名）由 i18n.test.ts 查注册表。
 */
export function localized<T extends object>(name: string, zh: T, en: DictionaryOf<T>): T {
  if (registry.some((entry) => entry.name === name)) {
    throw new Error(`i18n: 字典名重复 ${name}`);
  }
  registry.push({ name, zh, en });
  return liveProxy(() => (state.locale === "zh-CN" ? zh : (en as T)));
}

/**
 * 从字典派生的常量（比如把 evolutionStrings 的词拼进枚举表）用这个包，
 * 每次读都重算，切换语言不会留旧文案。
 */
export function lazy<T extends object>(make: () => T): T {
  return liveProxy(make);
}

/**
 * 带上界面语言的 fetch。服务端按 `Accept-Language` 出文案（权限预设、
 * 能力矩阵、错误信封），而浏览器自己发的头只知道系统语言——用户在设置里
 * 手动切过之后，那个头就是错的，所以这里显式盖上当前选择。
 * 所有 API 客户端和散落的 fetch 都走它，别再直接用全局 fetch 打本地服务。
 */
export function fetchWithLocale(input: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("accept-language", state.locale);
  return fetch(input, { ...init, headers });
}
