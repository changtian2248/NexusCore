import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { HarnessDescriptor, SessionView } from "@nexuscore/contracts";
import { SessionHeader } from "./SessionHeader.js";

/**
 * A3 锁时机在界面上的回归：发送不锁，拿到原生 ID / 有一轮成功才锁。
 * 界面不能还按「发送首条消息后锁定」说话，更不能让已有原生上下文的
 * 会话填完槽位才吃后端的 409。
 */

const harness: HarnessDescriptor = {
  id: "alpha",
  name: "Alpha",
  description: "假的",
  installed: true,
  version: "0",
  auth_state: "configured",
  availability: "unverified",
  unavailable_reason: null,
  capabilities: {
    streaming: true,
    resume: true,
    cancel: true,
    models: true,
    slots: true,
    profiles: true,
    permission_modes: ["default", "plan"],
    efforts: ["low", "high"],
  },
  models: [{ id: "alpha-model", label: "Alpha", is_default: true }],
  runnable: true,
};

const base: SessionView = {
  id: "s1",
  title: "会话",
  harness: "alpha",
  harness_locked: false,
  harness_session_id: null,
  harness_slot: "k1",
  harness_profile: null,
  model: "alpha-model",
  effort: null,
  permission_mode: null,
  workspace_path: null,
  status: "draft",
  adapter_protocol_version: 1,
  created_at: "2026-12-20T00:00:00.000Z",
  updated_at: "2026-12-20T00:00:00.000Z",
  last_seq: 0,
};

function render(session: SessionView): string {
  return renderToStaticMarkup(
    createElement(SessionHeader, {
      session,
      harnesses: [harness],
      onPatch: async () => true,
      onCancel: async () => true,
    }),
  );
}

/** 槽位 pill 那颗按钮的开标签，禁用与否和 title 都在上面。 */
function slotButton(html: string): string {
  const match = /<button\b[^>]*aria-label="槽位：[^>]*>/.exec(html);
  expect(match, "槽位控件应该渲染出来").not.toBeNull();
  return match![0];
}

describe("SessionHeader 的 A3 锁时机", () => {
  it("草稿说清首轮失败还能换，槽位可改", () => {
    const html = render(base);
    expect(html).toContain("首轮成功后锁定执行器，首轮失败还能换");
    expect(slotButton(html)).not.toContain("disabled");
  });

  it("首轮失败没锁定的会话不是草稿，界面说还能换执行器", () => {
    const html = render({ ...base, status: "error" });
    expect(html).toContain("还没建立原生上下文，还能换执行器");
    expect(html).not.toContain("草稿会话 ·");
    expect(slotButton(html)).not.toContain("disabled");
  });

  it("已有原生上下文：执行器锁定，槽位/Profile 一并禁用并说明原因", () => {
    const html = render({
      ...base,
      status: "idle",
      harness_locked: true,
      harness_session_id: "native-1",
    });
    expect(html).toContain("已建立原生上下文，执行器已锁定");
    expect(html).not.toContain("还能换执行器");
    expect(slotButton(html)).toContain("disabled");
    expect(slotButton(html)).toContain("不能直接换槽位或 Profile");
    const profile = /<button\b[^>]*aria-label="Profile：[^>]*>/.exec(html);
    expect(profile).not.toBeNull();
    expect(profile![0]).toContain("disabled");
  });
});
