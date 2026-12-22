/**
 * i18n 地基测试：字典齐全性（扫注册表，新字典走 localized() 就自动进检查）、
 * 默认语言选择、手动切换与记住。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
// 把所有字典模块拉进来，注册表才完整。漏一个模块 = 那份字典没人查，
// 所以下面断言了注册表里至少有这些名字。
import "./index.js";
import "./common.js";
import "./inline.js";
import "./apiLabels.js";
import "../components/sessionCopy.js";
import "../components/team/teamCopy.js";
import "../features/ct5/strings.js";
import "../features/m5/strings.js";
import "../features/m5/chromeStrings.js";
import "../features/evolution/strings.js";
import "../lib/permissionPresets.js";
import "../components/team/TeamControlPanel.strings.js";
import "../features/ct5/MemoryWorkspace.strings.js";
import "../features/ct5/TakeoverTab.strings.js";
import "../features/ct5/MissionEntrance.strings.js";
import "../features/ct5/MemoryEconomy.strings.js";
import "../features/ct5/logic.strings.js";
import "../features/m5/OnboardingWizard.strings.js";
import "../features/m5/a5Logic.strings.js";
import "../features/m5/a5Ui.strings.js";
import "../features/m5/logic.strings.js";
import "../features/m5/panels/AboutPanel.strings.js";
import "../features/m5/panels/AccountsPanel.strings.js";
import "../features/m5/panels/BackupPanel.strings.js";
import "../features/m5/panels/BudgetPanel.strings.js";
import "../features/m5/panels/DiagnosticsPanel.strings.js";
import "../features/m5/panels/ExecutorsPanel.strings.js";
import "../features/m5/panels/InstanceSections.strings.js";
import "../features/m5/panels/InstancesPanel.strings.js";
import "../features/m5/panels/ProfilesPanel.strings.js";
import "../features/m5/panels/ProvidersPanel.strings.js";
import "../features/m5/panels/SlotsPanel.strings.js";
import "../features/packs/UiPackCenter.strings.js";
import "../host/HostApp.strings.js";
import "../host/bridge.strings.js";
import "../features/desk/strings.js";
import "../features/m5/panels/SecurityPanel.strings.js";
import { copy } from "./index.js";
import { compactTokens } from "./common.js";
import {
  getLocale,
  getLocaleState,
  isLocalePreference,
  LOCALE_STORAGE_KEY,
  registeredDictionaries,
  resolveLocale,
  resolveSystemLocale,
  setLocalePreference,
  subscribeLocale,
} from "./locale.js";
import { M5_SETTINGS_TABS } from "../features/m5/strings.js";

afterEach(() => {
  vi.unstubAllGlobals();
  setLocalePreference("system");
});

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string).sort();
}

/** 递归比形状：键集合、数组长度、字符串占位符、函数元数。 */
function compareShape(name: string, zh: unknown, en: unknown, path: string, problems: string[]): void {
  const where = `${name}${path}`;
  if (typeof zh === "string") {
    if (typeof en !== "string") { problems.push(`${where}: 英文不是字符串`); return; }
    // 拼在表达式之间的碎片（中文带头尾空格的）英文可以整片消失——
    // 「给 X 建实例」的后半片、量词这类，硬凑一个词只会更难看。整句为空仍是漏译。
    if (en.trim() === "" && !/^\s|\s$/.test(zh)) problems.push(`${where}: 英文是空的`);
    if (placeholders(zh).join(",") !== placeholders(en).join(",")) {
      problems.push(`${where}: 占位符对不上 zh=[${placeholders(zh)}] en=[${placeholders(en)}]`);
    }
    // 英文里还留着汉字多半是漏译（简体中文这个语言名本身除外）。
    if (/[一-鿿]/.test(en) && en !== "简体中文") problems.push(`${where}: 英文里还有汉字「${en}」`);
    return;
  }
  if (typeof zh === "function") {
    if (typeof en !== "function") { problems.push(`${where}: 英文不是函数`); return; }
    if ((zh as (...a: never[]) => unknown).length !== (en as (...a: never[]) => unknown).length) {
      problems.push(`${where}: 函数参数个数对不上`);
    }
    return;
  }
  if (Array.isArray(zh)) {
    if (!Array.isArray(en)) { problems.push(`${where}: 英文不是数组`); return; }
    if (zh.length !== en.length) problems.push(`${where}: 数组长度 ${zh.length} vs ${en.length}`);
    zh.forEach((item, i) => compareShape(name, item, en[i], `${path}[${i}]`, problems));
    // id/keys 这类标识符不许翻译，两边必须一模一样。
    zh.forEach((item, i) => {
      for (const key of ["id", "keys"]) {
        const a = (item as Record<string, unknown>)?.[key];
        const b = (en[i] as Record<string, unknown> | undefined)?.[key];
        if (a !== undefined && a !== b) problems.push(`${where}[${i}].${key}: 标识符被改了 ${String(a)} vs ${String(b)}`);
      }
    });
    return;
  }
  if (typeof zh === "object" && zh !== null) {
    if (typeof en !== "object" || en === null) { problems.push(`${where}: 英文不是对象`); return; }
    const zhKeys = Object.keys(zh).sort();
    const enKeys = Object.keys(en).sort();
    if (zhKeys.join(",") !== enKeys.join(",")) {
      problems.push(`${where}: 键对不上，英文缺 [${zhKeys.filter((k) => !enKeys.includes(k))}] 多 [${enKeys.filter((k) => !zhKeys.includes(k))}]`);
    }
    for (const key of zhKeys) {
      compareShape(name, (zh as Record<string, unknown>)[key], (en as Record<string, unknown>)[key], `${path}.${key}`, problems);
    }
    return;
  }
  if (zh !== en) problems.push(`${where}: 非文案值对不上`);
}

describe("字典齐全性", () => {
  it("注册表覆盖了全部字典模块", () => {
    const names = registeredDictionaries().map((d) => d.name);
    for (const prefix of ["app", "common", "inline", "session.copy", "team.copy", "m5.chrome"]) {
      expect(names).toContain(prefix);
    }
    // 第五阶段两份新字典点名：只查 ct5. 前缀的话，漏 import 一份照样绿。
    for (const name of ["ct5.entrance", "ct5.memoryEconomy", "desk", "m5.security"]) expect(names).toContain(name);
    for (const prefix of ["ct5.", "m5.", "evolution."]) {
      expect(names.some((n) => n.startsWith(prefix)), prefix).toBe(true);
    }
    expect(names.length).toBeGreaterThanOrEqual(55);
  });

  it("每份字典中英同键、同长、占位符同名、英文没漏汉字", () => {
    const problems: string[] = [];
    for (const dict of registeredDictionaries()) {
      compareShape(dict.name, dict.zh, dict.en, "", problems);
    }
    expect(problems).toEqual([]);
  });
});

describe("默认语言选择", () => {
  it("中文系统给中文，英文系统给英文", () => {
    expect(resolveSystemLocale(["zh-CN", "en-US"])).toBe("zh-CN");
    expect(resolveSystemLocale(["en-US", "zh-CN"])).toBe("en");
    expect(resolveSystemLocale(["zh"])).toBe("zh-CN");
    expect(resolveSystemLocale(["zh-TW"])).toBe("zh-CN");
    expect(resolveSystemLocale(["en-GB"])).toBe("en");
    expect(resolveSystemLocale(["EN_us"])).toBe("en");
  });

  it("不支持的语言跳过看下一条，全不支持给英文", () => {
    expect(resolveSystemLocale(["fr-FR", "en-US"])).toBe("en");
    expect(resolveSystemLocale(["fr-FR", "zh-CN"])).toBe("zh-CN");
    expect(resolveSystemLocale(["fr-FR", "de-DE"])).toBe("en");
    expect(resolveSystemLocale([])).toBe("en");
  });

  it("手动偏好压过系统语言", () => {
    expect(resolveLocale("en", ["zh-CN"])).toBe("en");
    expect(resolveLocale("zh-CN", ["en-US"])).toBe("zh-CN");
    expect(resolveLocale("system", ["en-US"])).toBe("en");
  });

  it("存坏了的偏好不认", () => {
    expect(isLocalePreference("en")).toBe(true);
    expect(isLocalePreference("system")).toBe(true);
    expect(isLocalePreference("fr")).toBe(false);
    expect(isLocalePreference(null)).toBe(false);
  });
});

describe("切换与记住", () => {
  function fakeWindow(languages: string[]) {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
      },
    });
    vi.stubGlobal("navigator", { languages, language: languages[0] });
    vi.stubGlobal("document", { documentElement: { lang: "" } });
    return store;
  }

  it("切英文后字典立刻变英文，偏好记进 localStorage，订阅者收到通知", () => {
    const store = fakeWindow(["zh-CN"]);
    let notified = 0;
    const off = subscribeLocale(() => { notified += 1; });
    setLocalePreference("en");
    expect(getLocale()).toBe("en");
    expect(copy.shell.pages.settings).toBe("Settings");
    expect(copy.harnessState.availability.unverified).toBe("Unverified");
    expect(M5_SETTINGS_TABS[0]?.label).toBe("Executor instances");
    expect(M5_SETTINGS_TABS.map((t) => t.id)).toContain("providers");
    expect(store.get(LOCALE_STORAGE_KEY)).toBe("en");
    expect(notified).toBe(1);
    expect(document.documentElement.lang).toBe("en");
    off();
  });

  it("切回跟随系统按浏览器语言走", () => {
    fakeWindow(["en-US", "zh-CN"]);
    setLocalePreference("zh-CN");
    expect(copy.shell.pages.settings).toBe("设置");
    setLocalePreference("system");
    expect(getLocaleState()).toEqual({ preference: "system", locale: "en" });
    expect(copy.shell.pages.settings).toBe("Settings");
  });

  it("localStorage 存不进去也不挡切换", () => {
    vi.stubGlobal("window", { localStorage: { getItem: () => null, setItem: () => { throw new Error("quota"); } } });
    vi.stubGlobal("navigator", { languages: ["zh-CN"], language: "zh-CN" });
    setLocalePreference("en");
    expect(getLocale()).toBe("en");
  });

  it("数字单位跟语言走", () => {
    fakeWindow(["zh-CN"]);
    setLocalePreference("zh-CN");
    expect(compactTokens(400_000_000)).toBe("4 亿");
    expect(compactTokens(1_234_567)).toBe("123.5 万");
    setLocalePreference("en");
    expect(compactTokens(400_000_000)).toBe("400M");
    expect(compactTokens(1_234_567)).toBe("1.23M");
    expect(compactTokens(12_345)).toBe("12.3k");
  });
});

describe("硬编码不回潮", () => {
  /**
   * 第二刀把界面硬编码收干净了，这条测试守住它：字典之外的源码里不许再出现
   * 汉字或全角标点的字符串/JSX 文本。全角标点也算——英文界面里拼着「：」「；」
   * 一眼就是半成品，join("、") 同理（用 commonText 的标点）。
   *
   * 例外都是点过名的，新增例外前先想清楚它为什么不该进字典：
   * - 字典文件本身和 permissionPresets 里内联的那份 localized()；
   * - apiLabel("…") 的中文键（键本身就是中文文案，英文在 apiLabels）；
   * - 设置搜索的 keywords：中英文词都留着才搜得宽，翻译它反而变窄；
   * - formatDuration / m4Logic 里已经按语言分支的中文格式（"3 分 20 秒"）；
   * - perf.ts 的本地自测夹具数据、两个 main.tsx 的挂载点报错（给开发者看的）。
   */
  it("字典之外的源码没有汉字或全角标点硬编码", async () => {
    const ts = (await import("typescript")).default;
    const { readdirSync, readFileSync } = await import("node:fs");
    const { join, relative, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const bad = /[一-鿿：；，。（）「」、！？]/;
    const skipFile = (rel: string) =>
      rel.startsWith("i18n/") ||
      /(\.strings|strings|Strings|Copy)\.ts$/.test(rel) ||
      rel === "lib/permissionPresets.tsx" ||
      rel === "lib/m4Logic.ts" ||
      rel === "features/m5/perf.ts" ||
      rel === "main.tsx" ||
      rel === "host/main.tsx";
    const files: string[] = [];
    (function walk(dir: string) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) files.push(path);
      }
    })(root);

    const offenders: string[] = [];
    for (const file of files) {
      const rel = relative(root, file).split("\\").join("/");
      if (skipFile(rel)) continue;
      const src = readFileSync(file, "utf8");
      const sf = ts.createSourceFile(
        file, src, ts.ScriptTarget.Latest, true,
        file.endsWith("tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const visit = (node: import("typescript").Node, parent: import("typescript").Node | null, fn: string | null) => {
        const here = ts.isFunctionDeclaration(node) && node.name ? node.name.text : fn;
        const report = (text: string) => {
          if (!bad.test(text)) return;
          if (fn === "formatDuration") return;
          if (parent && ts.isPropertyAssignment(parent) && parent.name.getText(sf) === "keywords") return;
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          offenders.push(`${rel}:${line} ${JSON.stringify(text.slice(0, 60))}`);
        };
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          const isApiLabel = parent !== null && ts.isCallExpression(parent) &&
            ts.isIdentifier(parent.expression) && parent.expression.text === "apiLabel";
          const isSpecifier = parent !== null && (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent));
          if (!isApiLabel && !isSpecifier) report(node.text);
          return;
        }
        if (ts.isTemplateExpression(node)) {
          report([node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(""));
          node.templateSpans.forEach((s) => visit(s.expression, s, here));
          return;
        }
        if (ts.isJsxText(node)) { report(node.text); return; }
        ts.forEachChild(node, (child) => visit(child, node, here));
      };
      visit(sf, null, null);
    }
    expect(offenders).toEqual([]);
    // 真解析整个渲染端，冷机器上会超过默认的 5 秒。
  }, 60_000);
});
