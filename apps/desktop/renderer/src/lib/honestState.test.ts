import { describe, expect, it } from "vitest";
import { CAPABILITY_MATRIX, type HarnessDescriptor } from "@nexuscore/contracts";
import { describeBudget } from "../features/ct5/logic.js";
import {
  capabilityClaimTags,
  hasRunnableReal,
  installAxisLabel,
  isRunnable,
  pickDefaultRealHarness,
  verificationAxisLabel,
  visibleHarnesses,
} from "./honestState.js";

function harness(overrides: Partial<HarnessDescriptor> & { id: string }): HarnessDescriptor {
  const entry = CAPABILITY_MATRIX[overrides.id];
  return {
    name: overrides.id,
    description: "",
    installed: true,
    version: null,
    auth_state: "configured",
    availability: "unverified",
    unavailable_reason: null,
    capabilities: {
      streaming: true,
      resume: true,
      cancel: true,
      models: false,
      slots: true,
      profiles: false,
      permission_modes: [],
      efforts: [],
    },
    models: [],
    kind: entry?.kind ?? "real",
    install_state: "configured",
    verification: entry?.verification,
    capability_claims: entry?.claims,
    runnable: true,
    run_warning: "未验证",
    recommended: false,
    ...overrides,
  };
}

const mock = harness({
  id: "mock",
  availability: "simulated",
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
});

describe("A1 界面诚实状态", () => {
  it("模拟执行器默认不在正式列表，也永远不当默认值", () => {
    expect(visibleHarnesses([mock], false)).toEqual([]);
    expect(visibleHarnesses([mock], true)).toHaveLength(1);
    expect(pickDefaultRealHarness([mock])).toBe("");
    expect(hasRunnableReal([mock])).toBe(false);
    const codex = harness({ id: "codex" });
    expect(pickDefaultRealHarness([mock, codex])).toBe("codex");
    // 用户上次用了 mock 也不许把它记成默认。
    expect(pickDefaultRealHarness([mock, codex], "mock")).toBe("codex");
  });

  it("假 agy：已安装、登录未知、整家未验证，能试且能力标签如实分级", () => {
    const agy = harness({
      id: "antigravity",
      auth_state: "unknown",
      availability: "not_configured",
      install_state: "installed_unconfigured",
    });
    expect(installAxisLabel(agy)).toContain("已安装");
    expect(installAxisLabel(agy)).toContain("登录状态未知");
    expect(verificationAxisLabel(agy)).toBe("未验证");
    expect(isRunnable(agy)).toBe(true);
    const tags = capabilityClaimTags(agy);
    expect(tags.find((tag) => tag.key === "streaming")!.verified).toBe(true);
    expect(tags.find((tag) => tag.key === "resume")!.verified).toBe(true);
    expect(tags.find((tag) => tag.key === "cancel")!.verified).toBe(true);
    expect(tags.find((tag) => tag.key === "tool_bridge")!.verified).toBe(true);
    expect(tags.find((tag) => tag.key === "memory_takeover")!.verified).toBe(false);
    expect(tags.find((tag) => tag.key === "usage")!.verified).toBe(false);
    // Codex 0.164.0-alpha.9 已实证 streaming/resume/cancel/usage，0.179.0 已实证 tool_bridge/streaming/usage，审批仍未打勾。
    const codex = harness({ id: "codex" });
    const codexTags = capabilityClaimTags(codex);
    expect(codexTags.find((tag) => tag.key === "streaming")!.verified).toBe(true);
    expect(codexTags.find((tag) => tag.key === "resume")!.verified).toBe(true);
    expect(codexTags.find((tag) => tag.key === "cancel")!.verified).toBe(true);
    expect(codexTags.find((tag) => tag.key === "usage")!.verified).toBe(true);
    expect(codexTags.find((tag) => tag.key === "tool_bridge")!.verified).toBe(true);
    expect(codexTags.find((tag) => tag.key === "tool_approval")!.verified).toBe(false);
    // 没有任何 verified 声明的执行器（例如 mock）全部标签都不得打勾。
    expect(capabilityClaimTags(mock).every((tag) => !tag.verified)).toBe(true);
  });

  it("能力标签带等级和原因，只有 verified 才算真支持", () => {
    const tags = capabilityClaimTags(harness({ id: "codex" }));
    expect(tags).toHaveLength(10);
    const approval = tags.find((tag) => tag.key === "tool_approval")!;
    // A7：审批 RPC 接通了，但本批短会话未触发审批 RPC，所以是 implemented_unverified 不是 verified。
    expect(approval.level).toBe("implemented_unverified");
    expect(approval.reason).toContain("未实测");
    expect(tags.find((tag) => tag.key === "tool_bridge")!.level).toBe("verified");
  });

  it("旧服务端没给两条轴时按最保守口径：未验证、不推荐", () => {
    const legacy: HarnessDescriptor = {
      id: "codex",
      name: "codex",
      description: "",
      installed: true,
      version: null,
      auth_state: "configured",
      availability: "ready",
      unavailable_reason: null,
      capabilities: mock.capabilities,
      models: [],
    };
    expect(verificationAxisLabel(legacy)).toBe("未验证");
  });
});

describe("BUG-A1-3 用量来源标签", () => {
  const base = {
    strategy: "lean" as const,
    hard_limit_tokens: 1000,
    reserved_tokens: 0,
    available_tokens: 1000,
    unknown_usage_tokens: 0,
    granted_extra_tokens: 0,
  };

  it("mock 跑的只标模拟数字，用量为零不挂官方", () => {
    const simulated = describeBudget({
      ...base,
      used_tokens: 42,
      usage_by_source: { provider: 0, estimate: 0, simulated: 42, unknown: 0 },
    });
    expect(simulated.sourceLabels).toContain("模拟数字（mock）");
    expect(simulated.sourceLabels.some((label) => label.includes("官方"))).toBe(false);
    expect(simulated.flags).toContain("含模拟数字");

    const zero = describeBudget({
      ...base,
      used_tokens: 0,
      usage_by_source: { provider: 0, estimate: 0, simulated: 0, unknown: 0 },
    });
    expect(zero.sourceLabels).toContain("暂无已结算用量");
    expect(zero.sourceLabels.some((label) => label.includes("官方"))).toBe(false);
  });

  it("服务端没给拆分时不猜来源", () => {
    const legacy = describeBudget({ ...base, used_tokens: 10 });
    expect(legacy.sourceLabels).toContain("本地台账（来源未拆分）");
    expect(legacy.sourceLabels.some((label) => label.includes("官方"))).toBe(false);
  });
});
