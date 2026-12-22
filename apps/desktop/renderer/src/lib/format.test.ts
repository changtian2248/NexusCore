import { describe, expect, it } from "vitest";
import type { Usage } from "@nexuscore/contracts";
import {
  availabilityLabel,
  formatInteger,
  formatRelativeTime,
  formatTokenValue,
  formatToolOutput,
  formatUsageLine,
  harnessTone,
  prettyJson,
  sessionStatusLabel,
  shouldCollapse,
  truncate,
} from "./format.js";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");

const EMPTY_USAGE: Usage = {
  input_tokens: null,
  output_tokens: null,
  cache_read_tokens: null,
  cache_write_tokens: null,
  reasoning_tokens: null,
  total_tokens: null,
  source: "unknown",
  final: false,
};

describe("format：用量展示逻辑", () => {
  it("null 字段显示「—」，绝不显示为 0；source 为 unknown 时显示 unknown", () => {
    const line = formatUsageLine(EMPTY_USAGE);
    expect(line).toBe("输入 — · 输出 — · 缓存读 — · 缓存写 — · 总计 — · 来源 未知");
    expect(line).not.toMatch(/(^|[^\w])0([^\w]|$)/);
  });

  it("真实数字（含 0）正常展示，千分位分组；source=provider 显示 provider", () => {
    const usage: Usage = {
      input_tokens: 12345,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 1200,
      reasoning_tokens: 4,
      total_tokens: 13545,
      source: "provider",
      final: true,
    };
    expect(formatUsageLine(usage)).toBe(
      "输入 12,345 · 输出 0 · 缓存读 0 · 缓存写 1,200 · 总计 13,545 · 来源 官方用量",
    );
  });

  it("formatTokenValue：null / undefined / NaN → 「—」；0 与正负数正常", () => {
    expect(formatTokenValue(null)).toBe("—");
    expect(formatTokenValue(undefined)).toBe("—");
    expect(formatTokenValue(Number.NaN)).toBe("—");
    expect(formatTokenValue(0)).toBe("0");
    expect(formatTokenValue(7)).toBe("7");
    expect(formatTokenValue(-1234)).toBe("-1,234");
    expect(formatInteger(1000000)).toBe("1,000,000");
  });
});

describe("format：相对时间", () => {
  it("刚刚 / 秒 / 分钟 / 小时 / 天", () => {
    const at = (msAgo: number): string => formatRelativeTime(new Date(NOW - msAgo).toISOString(), NOW);
    expect(at(2_000)).toBe("刚刚");
    expect(at(9_999)).toBe("刚刚");
    expect(at(10_000)).toBe("10 秒前");
    expect(at(59_000)).toBe("59 秒前");
    expect(at(60_000)).toBe("1 分钟前");
    expect(at(59 * 60_000)).toBe("59 分钟前");
    expect(at(60 * 60_000)).toBe("1 小时前");
    expect(at(23 * 3600_000)).toBe("23 小时前");
    expect(at(24 * 3600_000)).toBe("1 天前");
    expect(at(6 * 24 * 3600_000)).toBe("6 天前");
  });

  it("超过 7 天显示日期：同一年 MM-DD，跨年 YYYY-MM-DD；未来时间与非法输入有兜底", () => {
    expect(formatRelativeTime("2026-12-01T08:00:00.000Z", NOW)).toBe("12-01");
    expect(formatRelativeTime("2025-12-01T08:00:00.000Z", NOW)).toBe("2025-12-01");
    expect(formatRelativeTime(new Date(NOW + 5000).toISOString(), NOW)).toBe("刚刚");
    expect(formatRelativeTime("not-a-date", NOW)).toBe("");
  });
});

describe("format：工具输出 / JSON / 折叠 / 标签", () => {
  it("prettyJson：字符串原样、对象美化、undefined 字面量、循环引用兜底", () => {
    expect(prettyJson("hello")).toBe("hello");
    expect(prettyJson({ a: 1, b: [true, null] })).toBe('{\n  "a": 1,\n  "b": [\n    true,\n    null\n  ]\n}');
    expect(prettyJson(undefined)).toBe("undefined");
    expect(prettyJson(null)).toBe("null");
    expect(prettyJson(42)).toBe("42");
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(typeof prettyJson(cyclic)).toBe("string");
  });

  it("formatToolOutput：成功展示输出，失败优先展示 error 文本，空输出用占位文案", () => {
    expect(formatToolOutput({ echoed: "你好" }, null, "ok")).toBe('{\n  "echoed": "你好"\n}');
    expect(formatToolOutput("plain text", null, "ok")).toBe("plain text");
    expect(formatToolOutput(null, null, "ok")).toBe("（无输出）");
    expect(formatToolOutput(undefined, null, "ok")).toBe("（无输出）");
    expect(formatToolOutput(null, "permission denied", "error")).toBe("permission denied");
    expect(formatToolOutput({ code: 1 }, null, "error")).toBe('{\n  "code": 1\n}');
    expect(formatToolOutput(null, null, "error")).toBe("（无输出）");
  });

  it("shouldCollapse：按字符数与行数判断；truncate 按字符截断", () => {
    expect(shouldCollapse("short", 6, 300)).toBe(false);
    expect(shouldCollapse("a".repeat(301), 6, 300)).toBe(true);
    expect(shouldCollapse("a\nb\nc\nd\ne\nf\ng", 6, 300)).toBe(true);
    expect(shouldCollapse("a\nb\nc\nd\ne\nf", 6, 300)).toBe(false);
    expect(truncate("abcdefghij", 5)).toBe("abcd…");
    expect(truncate("abc", 5)).toBe("abc");
  });

  it("harnessTone：mock / cc-haha 有固定且不同的颜色；未知 harness 确定性分配", () => {
    expect(harnessTone("mock")).toBe("amber");
    expect(harnessTone("cc-haha")).toBe("violet");
    expect(harnessTone("mock")).not.toBe(harnessTone("cc-haha"));
    const first = harnessTone("custom-harness");
    expect(harnessTone("custom-harness")).toBe(first);
    expect(["amber", "violet", "teal", "rose", "sky", "lime"]).toContain(first);
  });

  it("中文标签映射", () => {
    expect(availabilityLabel("ready")).toBe("就绪（已真测）");
    expect(availabilityLabel("unverified")).toBe("未验证");
    expect(availabilityLabel("simulated")).toBe("模拟");
    expect(availabilityLabel("not_installed")).toBe("未安装");
    expect(availabilityLabel("not_configured")).toBe("未配置");
    expect(availabilityLabel("blocked")).toBe("已封禁");
    expect(availabilityLabel("unsupported")).toBe("不兼容");
    expect(availabilityLabel(undefined)).toBe("未知");
    expect(sessionStatusLabel("draft")).toBe("草稿");
    expect(sessionStatusLabel("idle")).toBe("空闲");
    expect(sessionStatusLabel("running")).toBe("运行中");
    expect(sessionStatusLabel("error")).toBe("出错");
  });
});
