import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { restoreAppearance } from "./features/m5/Appearance.js";
import { App } from "./App.js";
import { MemoryWorkspace } from "./features/ct5/MemoryWorkspace.js";
import { MissionWorkspace } from "./features/ct5/MissionWorkspace.js";
import { UiPackCenter, openManager } from "./features/packs/UiPackCenter.js";
import { EvolutionWorkspace } from "./features/evolution/EvolutionWorkspace.js";
import { SettingsWorkspace } from "./features/m5/SettingsWorkspace.js";
import type { ThemeState } from "./lib/theme.js";

function render(element: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(element);
}

describe("工作台启动与宿主入口", () => {
  it("进入设置前即恢复保存的外观，损坏的偏好回退到默认值", () => {
    const dataset = {};
    const saved = { accent: "violet", density: "compact", reduceMotion: true };
    const getItem = vi.fn().mockReturnValueOnce(JSON.stringify(saved)).mockReturnValueOnce("{");
    vi.stubGlobal("window", { localStorage: { getItem } });
    vi.stubGlobal("document", { documentElement: { dataset } });
    try {
      restoreAppearance();
      expect(getItem).toHaveBeenCalledWith("nexuscore.appearance");
      expect(dataset).toEqual({ ...saved, reduceMotion: "true" });
      restoreAppearance();
      expect(dataset).toEqual({ accent: "cyan", density: "comfortable", reduceMotion: "false" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("独立入口跳转到同目录宿主，嵌入入口通知父窗口", () => {
    const location = { href: "https://localhost/ui/index.html?old=1#tab" };
    const standalone = { location };
    vi.stubGlobal("window", Object.assign(standalone, { parent: standalone }));
    try {
      openManager();
      expect(location.href).toBe("https://localhost/ui/host.html?manager=1");
      const postMessage = vi.fn();
      vi.stubGlobal("window", { parent: { postMessage } });
      openManager();
      expect(postMessage).toHaveBeenCalledWith({ source: "nexus-pack", type: "nexus:open-manager" }, "*");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("renderer workspaces SSR", () => {
  it("renders the initial app workspace tabs and notification entry without a DOM", () => {
    const html = render(createElement(App));

    const tabs = [...html.matchAll(/<button\b[^>]*\brole="tab"[^>]*>/g)];
    expect(tabs).toHaveLength(6);
    for (const [workspace, label] of [
      ["desk", "工作台"],
      ["sessions", "会话"],
      ["missions", "使命"],
      ["memory", "记忆"],
      ["evolution", "演化"],
      ["settings", "设置"],
    ]) {
      expect(html).toContain(`data-ws="${workspace}"`);
      expect(html).toContain(label);
    }
    expect(html).toContain('aria-label="工作空间切换"');
    expect(html).toContain('data-testid="ct5-notifications"');
    expect(html).toContain("通知");
  });

  it("renders the settings workspace and all seven current tab labels", () => {
    const theme: ThemeState = { preference: "dark", resolved: "dark", cycle: () => undefined };
    const html = render(createElement(SettingsWorkspace, { theme, connectionLabel: "离线测试连接" }));

    expect(html).toContain('data-testid="m5-settings-workspace"');
    expect(html).toContain("离线测试连接");
    for (const label of ["执行器", "槽位", "模型画像", "额度与预算", "备份与恢复", "关于与帮助", "界面与 UI 包"]) {
      expect(html).toContain(label);
    }
  });

  it("renders real mission and memory workspaces with their identifying headings", () => {
    const missionHtml = render(createElement(MissionWorkspace));
    const memoryHtml = render(createElement(MemoryWorkspace));

    expect(missionHtml).toContain('data-testid="ct5-mission-workspace"');
    expect(missionHtml).toContain("使命工作空间");
    expect(memoryHtml).toContain('data-testid="ct5-memory-workspace"');
    expect(memoryHtml).toContain("统一记忆管理");
    expect(memoryHtml).toContain("导入");
  });

  it("renders the real evolution workspace and its manager entry point", () => {
    const html = render(createElement(EvolutionWorkspace));

    expect(html).toContain('data-testid="evolution-workspace"');
    expect(html).toContain("演化工作空间");
    expect(html).toContain("Agent 派生与继承");
    expect(html).toContain("改进提案");
  });

  it("renders the UI pack center and exports its manager entry point", () => {
    const html = render(createElement(UiPackCenter));

    expect(html).toContain('data-testid="ui-pack-center"');
    expect(html).toContain("界面管理");
    expect(html).toContain("导入 ZIP 包");
    expect(html).toContain("按本地目录导入");
    expect(typeof openManager).toBe("function");
  });
});
