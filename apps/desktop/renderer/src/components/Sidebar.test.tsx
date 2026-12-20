import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { HarnessDescriptor } from "@nexuscore/contracts";
import { Sidebar, type SidebarProps } from "./Sidebar.js";

/**
 * 第一次 CI 真跑浏览器 smoke 抓到的真 bug：离线时 useNexus 明明记了
 * harnessesError，Sidebar 却没收到这个 prop，空列表一律说「暂无已注册
 * 执行器」。列表没加载成功和查到了没有是两回事，界面不许把前者说成后者。
 */

const real: HarnessDescriptor = {
  id: "alpha",
  name: "alpha",
  description: "假的",
  installed: false,
  version: null,
  auth_state: "unknown",
  availability: "not_installed",
  unavailable_reason: "未找到 alpha",
  capabilities: {
    streaming: true,
    resume: true,
    cancel: true,
    models: true,
    slots: false,
    profiles: false,
    permission_modes: ["default"],
    efforts: ["low"],
  },
  models: [],
  kind: "real",
  install_state: "not_installed",
  runnable: false,
};

function render(overrides: Partial<SidebarProps>): string {
  return renderToStaticMarkup(
    createElement(Sidebar, {
      sessions: [],
      selectedSessionId: null,
      onSelectSession: () => {},
      onNewSession: () => {},
      harnesses: [],
      harnessesLoading: false,
      onRefreshHarnesses: () => {},
      onOpenHarnessDetails: () => {},
      connection: { label: "未连接", tone: "bad" },
      theme: { preference: "dark", resolved: "dark", cycle: () => {} },
      nowMs: 0,
      ...overrides,
    }),
  );
}

describe("Sidebar 的执行器列表空状态", () => {
  it("离线加载失败：说加载失败和原因，不说暂无已注册", () => {
    const html = render({ harnessesError: "未连接到本地服务" });
    expect(html).toContain("执行器列表加载失败");
    expect(html).toContain("未连接到本地服务");
    expect(html).not.toContain("暂无已注册执行器");
  });

  it("真的查到了空列表（没错误）：才许说暂无已注册", () => {
    const html = render({ harnessesError: null });
    expect(html).toContain("暂无已注册执行器");
    expect(html).not.toContain("执行器列表加载失败");
  });

  it("加载中优先于错误，别在重试时闪红字", () => {
    const html = render({ harnessesLoading: true, harnessesError: "未连接到本地服务" });
    expect(html).not.toContain("执行器列表加载失败");
    expect(html).not.toContain("暂无已注册执行器");
  });

  it("有旧列表但刷新失败：列表照留，同时标明可能过期", () => {
    const html = render({ harnesses: [real], harnessesError: "未连接到本地服务" });
    expect(html).toContain('class="harness-name">alpha<');
    expect(html).toContain("可能已经过期");
  });

  it("正式列表不含模拟执行器，未验证不写就绪", () => {
    const mock: HarnessDescriptor = {
      ...real,
      id: "mock",
      name: "模拟执行器 (Mock)",
      kind: "simulated",
      availability: "simulated",
      installed: true,
      runnable: true,
    };
    const html = render({ harnesses: [real, mock] });
    expect(html).not.toContain("模拟执行器 (Mock)");
    expect(html).toContain("未验证");
    expect(html).not.toContain("就绪（已真测）");
  });
});
