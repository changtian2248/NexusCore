import { describe, expect, it } from "vitest";
import type {
  HarnessCapabilities,
  HarnessDescriptor,
  SessionView,
} from "@nexuscore/contracts";
import {
  authStateLabel,
  buildHarnessCorrection,
  capabilityTags,
  formatValueList,
  resolveCapabilities,
  versionLabel,
} from "./capabilities.js";
import { zhCN } from "../i18n/zh-CN.js";

const FULL_CAPS: HarnessCapabilities = {
  streaming: true,
  resume: true,
  cancel: true,
  models: true,
  slots: true,
  profiles: true,
  permission_modes: ["default", "plan"],
  efforts: ["low", "high"],
};

function makeDescriptor(
  overrides: Partial<HarnessDescriptor> = {},
  caps: Partial<HarnessCapabilities> = {},
): HarnessDescriptor {
  return {
    id: "mock",
    name: "模拟执行器 (Mock)",
    description: "测试用描述",
    installed: true,
    version: "1.0.0",
    auth_state: "configured",
    availability: "ready",
    unavailable_reason: null,
    capabilities: { ...FULL_CAPS, ...caps },
    models: [{ id: "mock-fast", label: "Mock Fast", is_default: true }],
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: "s1",
    title: "测试会话",
    harness: "mock",
    harness_locked: false,
    harness_session_id: null,
    harness_slot: null,
    harness_profile: null,
    model: "mock-fast",
    effort: "low",
    permission_mode: "default",
    workspace_path: null,
    status: "draft",
    adapter_protocol_version: 1,
    created_at: "2026-12-17T00:00:00.000Z",
    updated_at: "2026-12-17T00:00:00.000Z",
    last_seq: 0,
    ...overrides,
  };
}

describe("capabilities：resolveCapabilities 能力驱动显隐/禁用", () => {
  it("models 完整可用时返回能力取值数组与 slots/profiles 布尔", () => {
    const state = resolveCapabilities(makeDescriptor());
    expect(state.modelsSupported).toBe(true);
    expect(state.modelsReason).toBeNull();
    expect(state.effortsSupported).toBe(true);
    expect(state.efforts).toEqual(["low", "high"]);
    expect(state.effortsReason).toBeNull();
    expect(state.permissionsSupported).toBe(true);
    expect(state.permissionModes).toEqual(["default", "plan"]);
    expect(state.permissionsReason).toBeNull();
    expect(state.slotsSupported).toBe(true);
    expect(state.profilesSupported).toBe(true);
  });

  it("capabilities.models=false → 忽略 models 列表并给出不支持原因", () => {
    const state = resolveCapabilities(makeDescriptor({}, { models: false }));
    expect(state.modelsSupported).toBe(false);
    expect(state.modelsReason).toBe(zhCN.capabilities.modelsUnsupported);
  });

  it("capabilities.models=true 但 models 列表为空 → 禁用并说明未提供模型", () => {
    const state = resolveCapabilities(makeDescriptor({ models: [] }));
    expect(state.modelsSupported).toBe(false);
    expect(state.modelsReason).toBe(zhCN.capabilities.modelsEmpty);
  });

  it("efforts / permission_modes 为空 → 禁用并给出诚实原因（含只读隔离提示）", () => {
    const state = resolveCapabilities(
      makeDescriptor({}, { efforts: [], permission_modes: [] }),
    );
    expect(state.effortsSupported).toBe(false);
    expect(state.effortsReason).toBe(zhCN.capabilities.effortsUnsupported);
    expect(state.efforts).toEqual([]);
    expect(state.permissionsSupported).toBe(false);
    expect(state.permissionsReason).toBe(zhCN.capabilities.permissionsUnsupported);
    expect(state.permissionsReason).toContain("只读隔离");
    expect(state.permissionModes).toEqual([]);
  });

  it("descriptor 缺失（未知 harness / 未加载）→ 三项能力均禁用并提示缺少描述", () => {
    const state = resolveCapabilities(undefined);
    expect(state.modelsSupported).toBe(false);
    expect(state.modelsReason).toBe(zhCN.capabilities.descriptorMissing);
    expect(state.effortsSupported).toBe(false);
    expect(state.effortsReason).toBe(zhCN.capabilities.descriptorMissing);
    expect(state.permissionsSupported).toBe(false);
    expect(state.permissionsReason).toBe(zhCN.capabilities.descriptorMissing);
    expect(state.slotsSupported).toBe(false);
    expect(state.profilesSupported).toBe(false);
  });

  it("slots / profiles 严格由能力布尔决定", () => {
    const off = resolveCapabilities(makeDescriptor({}, { slots: false, profiles: false }));
    expect(off.slotsSupported).toBe(false);
    expect(off.profilesSupported).toBe(false);
    const onlySlots = resolveCapabilities(makeDescriptor({}, { slots: true, profiles: false }));
    expect(onlySlots.slotsSupported).toBe(true);
    expect(onlySlots.profilesSupported).toBe(false);
  });
});

describe("capabilities：buildHarnessCorrection 切换 harness 后的字段校正", () => {
  it("清空新 descriptor 不适用的 effort / permission_mode / slot / profile，保留仍适用的字段", () => {
    const session = makeSession({
      harness: "dsh",
      effort: "high",
      permission_mode: "plan",
      harness_slot: "slot-a",
      harness_profile: "prof-a",
    });
    const descriptor = makeDescriptor(
      { id: "dsh" },
      { efforts: ["low"], permission_modes: ["default"], slots: false, profiles: false },
    );
    const patch = buildHarnessCorrection(session, descriptor);
    expect(patch).toEqual({
      effort: null,
      permission_mode: null,
      harness_slot: null,
      harness_profile: null,
    });
  });

  it("所有字段仍适用时返回 null（不产生多余 PATCH）", () => {
    const session = makeSession({
      harness: "dsh",
      effort: "low",
      permission_mode: "plan",
      harness_slot: "slot-a",
      harness_profile: "prof-a",
    });
    const descriptor = makeDescriptor({ id: "dsh" });
    expect(buildHarnessCorrection(session, descriptor)).toBeNull();
  });

  it("capabilities.models=false 且会话带模型 → 清空 model；自定义模型 ID 在 models=true 时保留", () => {
    const noModels = makeDescriptor({ id: "plain" }, { models: false });
    expect(
      buildHarnessCorrection(makeSession({ harness: "plain", model: "x-model" }), noModels),
    ).toEqual({ model: null });

    const withModels = makeDescriptor({ id: "dsh" }, { models: true });
    expect(
      buildHarnessCorrection(makeSession({ harness: "dsh", model: "custom-model" }), withModels),
    ).toBeNull();
  });

  it("会话与 descriptor 的 harness 不一致时不做校正", () => {
    const session = makeSession({ harness: "mock", effort: "nope" });
    const descriptor = makeDescriptor({ id: "cc-haha" }, { efforts: ["low"] });
    expect(buildHarnessCorrection(session, descriptor)).toBeNull();
  });

  it("effort/permission 为 null 且 slot/profile 为 null 时返回 null", () => {
    const session = makeSession({
      effort: null,
      permission_mode: null,
      harness_slot: null,
      harness_profile: null,
    });
    const descriptor = makeDescriptor({}, { efforts: [], permission_modes: [], slots: false, profiles: false });
    expect(buildHarnessCorrection(session, descriptor)).toBeNull();
  });
});

describe("capabilities：执行器详情展示辅助", () => {
  it("capabilityTags 六项标签齐全且布尔与 descriptor 对应", () => {
    const descriptor = makeDescriptor({}, { streaming: true, resume: false, cancel: true, models: true, slots: false, profiles: true });
    const tags = capabilityTags(descriptor);
    expect(tags.map((tag) => tag.key)).toEqual([
      "streaming",
      "resume",
      "cancel",
      "models",
      "slots",
      "profiles",
    ]);
    expect(tags.map((tag) => tag.supported)).toEqual([true, false, true, true, false, true]);
    for (const tag of tags) {
      expect(tag.label.length).toBeGreaterThan(0);
    }
    expect(tags.find((tag) => tag.key === "streaming")?.label).toBe(zhCN.harnessDetail.capability.streaming);
    expect(tags.find((tag) => tag.key === "slots")?.label).toBe(zhCN.harnessDetail.capability.slots);
    expect(tags.find((tag) => tag.key === "profiles")?.label).toBe(zhCN.harnessDetail.capability.profiles);
  });

  it("authStateLabel 映射四种认证状态", () => {
    expect(authStateLabel("configured")).toBe("已配置");
    expect(authStateLabel("missing")).toBe("未配置");
    expect(authStateLabel("blocked")).toBe("已封禁");
    expect(authStateLabel("unknown")).toBe("未知");
  });

  it("versionLabel：null / 空串显示未探测说明，字符串原样展示", () => {
    expect(versionLabel(null)).toBe("未探测（规范禁跑 --version）");
    expect(versionLabel("")).toBe("未探测（规范禁跑 --version）");
    expect(versionLabel("  ")).toBe("未探测（规范禁跑 --version）");
    expect(versionLabel("1.0.0")).toBe("1.0.0");
  });

  it("formatValueList：空列表给出明确不支持说明，非空用顿号连接", () => {
    expect(formatValueList([])).toBe(zhCN.harnessDetail.listEmpty);
    expect(formatValueList(["low"])).toBe("low");
    expect(formatValueList(["low", "high", "max"])).toBe("low、high、max");
  });
});
