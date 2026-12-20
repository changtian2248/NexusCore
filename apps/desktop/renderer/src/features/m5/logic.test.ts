import { describe, expect, it } from "vitest";
import type {
  BackupSummary,
  CapabilityProfile,
  InstallJob,
  InstallOverview,
  InstallOverviewItem,
  InstallVersions,
  MissionBudgetView,
  ResourcePool,
  SlotInfo,
  TeamBudgetStatus,
} from "@nexuscore/contracts";
import {
  ONBOARDING_STEPS,
  buildBackupBody,
  buildCreateProfileBody,
  buildInstallJobBody,
  buildMissionBudgetPatch,
  buildPatchProfileBody,
  buildTeamBudgetPatch,
  describeBackup,
  describeBudgetLedger,
  describeInstallJob,
  describeSlot,
  describeSlotSource,
  effectiveBackupCategories,
  formatBytes,
  formatDateTime,
  formatPercent,
  onboardingPlan,
  parseDismiss,
  profileFormDefaults,
  profileToForm,
  selectInstallVersions,
  shortcutWorkspace,
} from "./logic.js";
import {
  MEASURE_TARGET_P95_MS,
  PerfProbe,
  computePercentile,
  runLocalPerfSelfTest,
} from "./perf.js";

// ---------------------------------------------------------------------------
// 测试夹具
// ---------------------------------------------------------------------------

function makeJob(overrides: Partial<InstallJob> = {}): InstallJob {
  return {
    id: "job-1",
    harness_id: "dsh",
    version: "0.2.2",
    slot_id: "dsh-0-2-2",
    status: "queued",
    phase: null,
    progress_message: null,
    created_at: "2026-12-20T02:00:00.000Z",
    started_at: null,
    ended_at: null,
    error: null,
    log_tail: [],
    ...overrides,
  };
}

const versionsView: InstallVersions = {
  harness_id: "dsh",
  package: "@deepseek-ai/dsh",
  dist_tags: { latest: "0.2.2", beta: "0.3.0-beta.1", next: "0.3.0-beta.1" },
  versions: ["0.1.9", "0.2.2", "0.3.0-beta.1", "0.2.2"],
};

const npmSlot: SlotInfo = {
  harness_id: "dsh",
  id: "dsh-0-2-2",
  version: "0.2.2",
  label: "默认槽位",
  root: "C:/data/slots/dsh/dsh-0-2-2",
  home: "C:/data/slots/dsh/dsh-0-2-2/home",
  status: "ready",
  size_bytes: 1_572_864,
  installed_at: "2026-12-20T02:00:00.000Z",
  source: { kind: "npm", package: "@deepseek-ai/dsh", spec: "0.2.2" },
};

const profile: CapabilityProfile = {
  id: "prof-1",
  key: "harness=dsh|slot=|profile=|provider=deepseek|model=deepseek-chat|effort=high",
  harness_id: "dsh",
  harness_slot: null,
  harness_profile: null,
  provider: "deepseek",
  model: "deepseek-chat",
  effort: "high",
  label: "DSH 默认画像",
  subjective: {
    ratings: { quality: 4, speed: 3, cost: 4 },
    strengths: ["代码", "中文"],
    weaknesses: ["长上下文"],
    best_for: ["日常开发"],
    notes: "原备注",
    flagship: true,
  },
  observed: {
    sample_count: 12,
    success_count: 10,
    failure_count: 2,
    avg_tokens: 1234.5,
    p90_tokens: 2000,
    avg_duration_ms: 8000,
    avg_tool_calls: 3,
    retries: 1,
    last_used_at: "2026-12-20T01:00:00.000Z",
    versions: ["0.2.2"],
    updated_at: "2026-12-20T01:00:00.000Z",
  },
  source: "seed",
  user_overridden: false,
  created_at: "2026-12-19T00:00:00.000Z",
  updated_at: "2026-12-20T01:00:00.000Z",
};

const teamBudget: TeamBudgetStatus = {
  team_id: "team-1",
  hard_cap_tokens: 400_000_000,
  soft_cap_tokens: 320_000_000,
  unknown_reserve_tokens: 10_000_000,
  used_tokens: 12_000_000,
  reserved_tokens: 1_000_000,
  available_tokens: 387_000_000,
  soft_limit_reached: false,
  hard_limit_reached: false,
  members: [
    { member_id: "lead", hard_cap_tokens: 200_000_000, used_tokens: 5_000_000, reserved_tokens: 500_000 },
    { member_id: "w1", hard_cap_tokens: null, used_tokens: 7_000_000, reserved_tokens: 500_000 },
  ],
  updated_at: "2026-12-20T02:00:00.000Z",
};

function makePool(overrides: Partial<ResourcePool> = {}): ResourcePool {
  return {
    id: "pool-1",
    scope: "mission",
    mission_id: "mission-1",
    name: "使命预算",
    metric: "tokens",
    hard_limit: 1_000_000,
    period: "weekly",
    reset_at: null,
    created_at: "2026-12-20T00:00:00.000Z",
    updated_at: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

function makeMissionBudget(overrides: Partial<MissionBudgetView> = {}): MissionBudgetView {
  return {
    mission_id: "mission-1",
    strategy: "lean",
    pool: makePool(),
    current_period: null,
    hard_limit_tokens: 1_000_000,
    soft_limit_tokens: 800_000,
    used_tokens: 100_000,
    reserved_tokens: 20_000,
    available_tokens: 880_000,
    soft_limit_reached: false,
    hard_limit_reached: false,
    granted_extra_tokens: 50_000,
    unknown_usage_tokens: 5_000,
    global_pool: null,
    updated_at: "2026-12-20T02:00:00.000Z",
    ...overrides,
  };
}

const fullBackup: BackupSummary = {
  id: "abcdef12-3456-7890-abcd-ef1234567890",
  filename: "abcdef12.nxcbackup",
  created_at: "2026-12-20T02:00:00.000Z",
  size_bytes: 1_572_864,
  format_version: 1,
  encrypted: true,
  contains_secrets: true,
  scope: { mode: "harnesses", harnesses: ["dsh", "codex"] },
  preset_id: "full",
  preset_label: "完整备份（含密钥）",
  include_sessions: true,
  harnesses: ["dsh", "codex"],
  auto: "pre_restore",
  imported: true,
};

function overviewItem(
  overrides: Partial<InstallOverviewItem> & Pick<InstallOverviewItem, "harness_id" | "name">,
): InstallOverviewItem {
  return {
    installed: false,
    availability: "not_installed",
    auth_state: "missing",
    version: null,
    detected_via: "none",
    installable: "manual",
    source: null,
    manual_hint: null,
    slots: [],
    recommended: false,
    ...overrides,
  };
}

const overview: InstallOverview = {
  harnesses: [
    overviewItem({
      harness_id: "mock",
      name: "Mock 执行器",
      installed: true,
      availability: "ready",
      auth_state: "configured",
      version: "1.0.0",
      detected_via: "builtin",
      installable: "builtin",
      source: { kind: "builtin" },
      recommended: true,
    }),
    overviewItem({
      harness_id: "dsh",
      name: "DSH",
      availability: "not_installed",
      installable: "one_click",
      source: { kind: "npm", package: "@deepseek-ai/dsh" },
      recommended: true,
    }),
    overviewItem({
      harness_id: "codex",
      name: "Codex",
      availability: "not_installed",
      installable: "one_click",
      source: { kind: "npm", package: "@openai/codex" },
      recommended: false,
    }),
    overviewItem({
      harness_id: "cc-haha",
      name: "CC Haha",
      availability: "not_configured",
      installable: "manual",
      manual_hint: "使用本机既有 cc-haha 安装渠道",
    }),
    overviewItem({
      harness_id: "hermes",
      name: "Hermes",
      availability: "blocked",
      auth_state: "blocked",
      installable: "blocked",
      manual_hint: "受平台限制",
    }),
  ],
  onboarding: { first_run: true, dismissed: false },
};

// ---------------------------------------------------------------------------
// 1. describeInstallJob
// ---------------------------------------------------------------------------

describe("describeInstallJob", () => {
  it("各阶段百分比与标签映射正确（preparing 10 / downloading 35 / verifying 65 / registering 85 / done 100）", () => {
    const cases: readonly (readonly [InstallJob["phase"], number, string])[] = [
      ["preparing", 10, "准备中"],
      ["downloading", 35, "下载中"],
      ["verifying", 65, "校验中"],
      ["registering", 85, "注册中"],
      ["done", 100, "完成"],
    ];
    for (const [phase, percent, phaseLabel] of cases) {
      const desc = describeInstallJob(makeJob({ status: "running", phase }));
      expect(desc.percent).toBe(percent);
      expect(desc.phaseLabel).toBe(phaseLabel);
      expect(desc.statusLabel).toBe("安装中");
      expect(desc.canCancel).toBe(true);
      expect(desc.isActive).toBe(true);
    }
  });

  it("queued 为 0% 且可取消；succeeded 为 100% 且不可取消", () => {
    const queued = describeInstallJob(makeJob({ status: "queued", phase: null }));
    expect(queued.percent).toBe(0);
    expect(queued.phaseLabel).toBe("排队中");
    expect(queued.statusLabel).toBe("排队中");
    expect(queued.canCancel).toBe(true);
    expect(queued.isActive).toBe(true);

    const succeeded = describeInstallJob(makeJob({ status: "succeeded", phase: "done", slot_id: "dsh-1" }));
    expect(succeeded.percent).toBe(100);
    expect(succeeded.statusLabel).toBe("已完成");
    expect(succeeded.canCancel).toBe(false);
    expect(succeeded.isActive).toBe(false);
    expect(succeeded.summary).toContain("dsh@0.2.2");
    expect(succeeded.summary).toContain("dsh-1");
    expect(succeeded.summary).toContain("安装完成");

    const succeededNoPhase = describeInstallJob(makeJob({ status: "succeeded", phase: null }));
    expect(succeededNoPhase.percent).toBe(100);
  });

  it("failed 保留已到阶段百分比并带错误码，cancelled 保留阶段且不可取消", () => {
    const failed = describeInstallJob(
      makeJob({
        status: "failed",
        phase: "verifying",
        error: { code: "NXC-INSTALL-NETWORK", message: "registry 返回 503", hint: "稍后重试" },
      }),
    );
    expect(failed.percent).toBe(65);
    expect(failed.phaseLabel).toBe("校验中");
    expect(failed.statusLabel).toBe("失败");
    expect(failed.canCancel).toBe(false);
    expect(failed.isActive).toBe(false);
    expect(failed.summary).toContain("NXC-INSTALL-NETWORK");
    expect(failed.summary).toContain("registry 返回 503");

    const cancelled = describeInstallJob(makeJob({ status: "cancelled", phase: "downloading" }));
    expect(cancelled.percent).toBe(35);
    expect(cancelled.statusLabel).toBe("已取消");
    expect(cancelled.canCancel).toBe(false);
    expect(cancelled.summary).toContain("已取消");

    const failedNoPhase = describeInstallJob(makeJob({ status: "failed", phase: null }));
    expect(failedNoPhase.percent).toBe(0);
    expect(failedNoPhase.phaseLabel).toBe("—");
    expect(failedNoPhase.summary).toContain("安装失败");
  });
});

// ---------------------------------------------------------------------------
// 2. buildInstallJobBody
// ---------------------------------------------------------------------------

describe("buildInstallJobBody", () => {
  it("合法输入：不含 slot_id 时省略该字段，含 slot_id 时去空白保留", () => {
    const noSlot = buildInstallJobBody(" dsh ", " 0.2.2 ");
    expect(noSlot.ok).toBe(true);
    if (!noSlot.ok) return;
    expect(noSlot.body).toEqual({ harness: "dsh", version: "0.2.2" });
    expect("slot_id" in noSlot.body).toBe(false);

    const blankSlot = buildInstallJobBody("dsh", "0.2.2", "   ");
    expect(blankSlot.ok).toBe(true);
    if (!blankSlot.ok) return;
    expect("slot_id" in blankSlot.body).toBe(false);

    const withSlot = buildInstallJobBody("codex", "1.2.3", "  codex-main  ");
    expect(withSlot.ok).toBe(true);
    if (!withSlot.ok) return;
    expect(withSlot.body).toEqual({ harness: "codex", version: "1.2.3", slot_id: "codex-main" });
  });

  it("空 harness 或空 version 被拒绝并给出错误", () => {
    const emptyHarness = buildInstallJobBody("   ", "0.2.2");
    expect(emptyHarness.ok).toBe(false);
    if (emptyHarness.ok) return;
    expect(emptyHarness.errors.some((e) => e.includes("harness"))).toBe(true);

    const emptyVersion = buildInstallJobBody("dsh", "");
    expect(emptyVersion.ok).toBe(false);
    if (emptyVersion.ok) return;
    expect(emptyVersion.errors.some((e) => e.includes("版本"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. selectInstallVersions
// ---------------------------------------------------------------------------

describe("selectInstallVersions", () => {
  it("latest 优先、去重并标注 dist_tag 别名", () => {
    const options = selectInstallVersions(versionsView);
    expect(options.map((o) => o.value)).toEqual(["0.2.2", "0.1.9", "0.3.0-beta.1"]);
    const latest = options[0];
    expect(latest?.isLatest).toBe(true);
    expect(latest?.tags).toEqual(["latest"]);
    expect(latest?.label).toBe("0.2.2（latest）");
    const beta = options.find((o) => o.value === "0.3.0-beta.1");
    expect(beta?.isLatest).toBe(false);
    expect(beta?.tags).toEqual(["beta", "next"]);
    expect(beta?.label).toBe("0.3.0-beta.1（beta / next）");
    const plain = options.find((o) => o.value === "0.1.9");
    expect(plain?.tags).toEqual([]);
    expect(plain?.label).toBe("0.1.9");
  });

  it("preferredTag 解析（tag 别名或精确版本）并排在 latest 之后", () => {
    const byTag = selectInstallVersions(versionsView, "beta");
    expect(byTag.map((o) => o.value)).toEqual(["0.2.2", "0.3.0-beta.1", "0.1.9"]);
    expect(byTag.find((o) => o.value === "0.3.0-beta.1")?.isPreferred).toBe(true);
    expect(byTag[0]?.isPreferred).toBe(false);

    const byVersion = selectInstallVersions(versionsView, "0.1.9");
    expect(byVersion.find((o) => o.value === "0.1.9")?.isPreferred).toBe(true);
  });

  it("空 views / 无版本返回空数组", () => {
    expect(selectInstallVersions(null)).toEqual([]);
    expect(selectInstallVersions(undefined)).toEqual([]);
    expect(
      selectInstallVersions({ harness_id: "x", package: "x", dist_tags: {}, versions: [] }),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 4. describeSlot / formatBytes
// ---------------------------------------------------------------------------

describe("describeSlot 与 formatBytes", () => {
  it("formatBytes 边界：null/undefined/0/非法 → —，1023/1024/1.5MB/大数正确", () => {
    expect(formatBytes(null)).toBe("—");
    expect(formatBytes(undefined)).toBe("—");
    expect(formatBytes(0)).toBe("—");
    expect(formatBytes(Number.NaN)).toBe("—");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("—");
    expect(formatBytes(-10)).toBe("—");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1 KB");
    expect(formatBytes(1_572_864)).toBe("1.5 MB");
    expect(formatBytes(3_221_225_472)).toBe("3 GB");
    expect(formatBytes(2_748_779_069_440)).toBe("2.5 TB");
    expect(formatBytes(5 * 1024 ** 4)).toBe("5 TB");
  });

  it("describeSlot：npm/manual/local/未知来源 + 状态标签与色调", () => {
    const npm = describeSlot(npmSlot);
    expect(npm.sizeLabel).toBe("1.5 MB");
    expect(npm.sourceLabel).toBe("npm: @deepseek-ai/dsh@0.2.2");
    expect(npm.statusLabel).toBe("就绪");
    expect(npm.statusTone).toBe("ok");

    expect(describeSlotSource({ kind: "npm", package: "@openai/codex", spec: null })).toBe(
      "npm: @openai/codex@latest",
    );
    expect(describeSlotSource({ kind: "manual" })).toBe("手动登记");
    expect(describeSlotSource({ kind: "local" })).toBe("本地目录");
    expect(describeSlotSource(null)).toBe("未知来源");

    const unusable = describeSlot({ size_bytes: 0, source: { kind: "manual" }, status: "unusable" });
    expect(unusable.sizeLabel).toBe("—");
    expect(unusable.sourceLabel).toBe("手动登记");
    expect(unusable.statusLabel).toBe("不可用");
    expect(unusable.statusTone).toBe("bad");

    const unknown = describeSlot({ size_bytes: null, source: null, status: "unknown" });
    expect(unknown.sizeLabel).toBe("—");
    expect(unknown.sourceLabel).toBe("未知来源");
    expect(unknown.statusLabel).toBe("未知");
    expect(unknown.statusTone).toBe("muted");
  });
});

// ---------------------------------------------------------------------------
// 5. 画像表单
// ---------------------------------------------------------------------------

describe("画像表单：profileFormDefaults / buildCreateProfileBody / buildPatchProfileBody", () => {
  it("profileFormDefaults 给出默认评分 3/3/3 与空标签", () => {
    const defaults = profileFormDefaults("dsh");
    expect(defaults.harness_id).toBe("dsh");
    expect(defaults.label).toBe("");
    expect(defaults.quality).toBe(3);
    expect(defaults.speed).toBe(3);
    expect(defaults.cost).toBe(3);
    expect(defaults.flagship).toBe(false);
    expect(defaults.strengths).toBe("");
    expect(profileFormDefaults().harness_id).toBe("");
  });

  it("buildCreateProfileBody：合法输入（中文逗号切分去重、空可选字段省略）", () => {
    const result = buildCreateProfileBody({
      ...profileFormDefaults(" dsh "),
      label: "  我的画像  ",
      quality: 5,
      speed: 2,
      cost: 4,
      strengths: "中文，代码, 中文 , ",
      weaknesses: "长上下文",
      best_for: "日常开发，重构",
      notes: "  备注内容  ",
      provider: " deepseek ",
      model: " deepseek-chat ",
      effort: " high ",
      flagship: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body.harness_id).toBe("dsh");
    expect(result.body.label).toBe("我的画像");
    expect(result.body.provider).toBe("deepseek");
    expect(result.body.model).toBe("deepseek-chat");
    expect(result.body.effort).toBe("high");
    expect("harness_slot" in result.body).toBe(false);
    expect("harness_profile" in result.body).toBe(false);
    expect(result.body.subjective.ratings).toEqual({ quality: 5, speed: 2, cost: 4 });
    expect(result.body.subjective.strengths).toEqual(["中文", "代码"]);
    expect(result.body.subjective.weaknesses).toEqual(["长上下文"]);
    expect(result.body.subjective.best_for).toEqual(["日常开发", "重构"]);
    expect(result.body.subjective.notes).toBe("备注内容");
    expect(result.body.subjective.flagship).toBe(true);
  });

  it("buildCreateProfileBody：label 为空 / harness 为空 / rating 越界均拒绝", () => {
    const emptyLabel = buildCreateProfileBody({ ...profileFormDefaults("dsh"), label: "   " });
    expect(emptyLabel.ok).toBe(false);
    if (!emptyLabel.ok) expect(emptyLabel.errors.some((e) => e.includes("名称"))).toBe(true);

    const emptyHarness = buildCreateProfileBody({ ...profileFormDefaults(""), label: "画像" });
    expect(emptyHarness.ok).toBe(false);
    if (!emptyHarness.ok) expect(emptyHarness.errors.some((e) => e.includes("执行器"))).toBe(true);

    const lowQuality = buildCreateProfileBody({
      ...profileFormDefaults("dsh"),
      label: "画像",
      quality: 0,
    });
    expect(lowQuality.ok).toBe(false);
    if (!lowQuality.ok) expect(lowQuality.errors.some((e) => e.includes("1..5"))).toBe(true);

    const highSpeed = buildCreateProfileBody({
      ...profileFormDefaults("dsh"),
      label: "画像",
      speed: 6,
    });
    expect(highSpeed.ok).toBe(false);
    if (!highSpeed.ok) expect(highSpeed.errors.some((e) => e.includes("1..5"))).toBe(true);
  });

  it("buildPatchProfileBody：只输出变更字段；标签仅重排不算变更；无变更报错", () => {
    const baseForm = profileToForm(profile);
    expect(baseForm.label).toBe(profile.label);
    expect(baseForm.strengths).toBe("代码, 中文");

    const changed = buildPatchProfileBody(profile, {
      ...baseForm,
      label: "  新名称 ",
      notes: " 新备注 ",
      quality: 5,
    });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    expect(changed.body).toEqual({
      label: "新名称",
      ratings: { quality: 5 },
      notes: "新备注",
    });

    const reorderedOnly = buildPatchProfileBody(profile, {
      ...baseForm,
      strengths: "中文，代码",
    });
    expect(reorderedOnly.ok).toBe(false);
    if (!reorderedOnly.ok) expect(reorderedOnly.errors[0]).toContain("没有任何变更");

    const toggled = buildPatchProfileBody(profile, { ...baseForm, flagship: false });
    expect(toggled.ok).toBe(true);
    if (toggled.ok) expect(toggled.body).toEqual({ flagship: false });

    const badLabel = buildPatchProfileBody(profile, { ...baseForm, label: "  " });
    expect(badLabel.ok).toBe(false);

    const badRating = buildPatchProfileBody(profile, { ...baseForm, cost: 6 });
    expect(badRating.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 6. buildBackupBody
// ---------------------------------------------------------------------------

describe("buildBackupBody", () => {
  it("all + settings：最小请求体，不含密码 / custom_categories / user_preset_id", () => {
    const result = buildBackupBody({ scopeMode: "all", preset: "settings" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toEqual({
      scope: { mode: "all" },
      preset: "settings",
      include_sessions: false,
      include_private_sessions: false,
    });
    expect("password" in result.body).toBe(false);
    expect("custom_categories" in result.body).toBe(false);
    expect("user_preset_id" in result.body).toBe(false);
    expect(effectiveBackupCategories({ preset: "settings" })).toEqual(["settings", "prompts"]);
  });

  it("harnesses 范围：去空去重，至少选 1 个；include_sessions 透传", () => {
    const empty = buildBackupBody({ scopeMode: "harnesses", harnesses: ["  ", ""], preset: "standard" });
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.errors.some((e) => e.includes("至少选择 1 个执行器"))).toBe(true);

    const result = buildBackupBody({
      scopeMode: "harnesses",
      harnesses: [" dsh ", "codex", "dsh", ""],
      preset: "standard",
      includeSessions: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body.scope).toEqual({ mode: "harnesses", harnesses: ["dsh", "codex"] });
    expect(result.body.include_sessions).toBe(true);
    expect(result.body.preset).toBe("standard");
    // C9：勾了会话也不默认带私有会话，非得显式再勾一格。
    expect(result.body.include_private_sessions).toBe(false);
    const explicit = buildBackupBody({ scopeMode: "all", preset: "standard", includeSessions: true, includePrivateSessions: true });
    if (explicit.ok) expect(explicit.body.include_private_sessions).toBe(true);
    const leaked = buildBackupBody({ scopeMode: "all", preset: "standard", includePrivateSessions: true });
    if (leaked.ok) expect(leaked.body.include_private_sessions).toBe(false);
  });

  it("custom：必须非空且来自 BACKUP_CATEGORIES；含 secrets 必须密码且 ≥8 位并两次一致", () => {
    const noCats = buildBackupBody({ scopeMode: "all", preset: "custom" });
    expect(noCats.ok).toBe(false);
    if (!noCats.ok) expect(noCats.errors.some((e) => e.includes("至少勾选 1 个内容类别"))).toBe(true);

    const badCat = buildBackupBody({
      scopeMode: "all",
      preset: "custom",
      customCategories: ["settings", "bogus"],
    });
    expect(badCat.ok).toBe(false);
    if (!badCat.ok) expect(badCat.errors.some((e) => e.includes("自定义类别不合法"))).toBe(true);

    const validCustom = buildBackupBody({
      scopeMode: "all",
      preset: "custom",
      customCategories: ["prompts", "memory", "prompts"],
    });
    expect(validCustom.ok).toBe(true);
    if (!validCustom.ok) return;
    expect(validCustom.body.custom_categories).toEqual(["prompts", "memory"]);
    expect("password" in validCustom.body).toBe(false);

    const secretsNoPassword = buildBackupBody({
      scopeMode: "all",
      preset: "custom",
      customCategories: ["settings", "secrets"],
    });
    expect(secretsNoPassword.ok).toBe(false);
    if (!secretsNoPassword.ok) expect(secretsNoPassword.errors.some((e) => e.includes("必须设置密码"))).toBe(true);

    const shortPassword = buildBackupBody({
      scopeMode: "all",
      preset: "full",
      password: "1234567",
      passwordConfirm: "1234567",
    });
    expect(shortPassword.ok).toBe(false);
    if (!shortPassword.ok) expect(shortPassword.errors.some((e) => e.includes("至少 8 个字符"))).toBe(true);

    const mismatch = buildBackupBody({
      scopeMode: "all",
      preset: "full",
      password: "password123",
      passwordConfirm: "password124",
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.errors.some((e) => e.includes("两次输入的密码不一致"))).toBe(true);

    const fullOk = buildBackupBody({
      scopeMode: "all",
      preset: "full",
      password: "password123",
      passwordConfirm: "password123",
    });
    expect(fullOk.ok).toBe(true);
    if (!fullOk.ok) return;
    expect(fullOk.body.password).toBe("password123");
    expect(fullOk.body.preset).toBe("full");
  });

  it("密码仅在含 secrets 或用户填写时传出；settings 可选密码同样校验强度", () => {
    const optionalPassword = buildBackupBody({
      scopeMode: "all",
      preset: "settings",
      password: "my-secret-pw",
      passwordConfirm: "my-secret-pw",
    });
    expect(optionalPassword.ok).toBe(true);
    if (optionalPassword.ok) expect(optionalPassword.body.password).toBe("my-secret-pw");

    const emptyPassword = buildBackupBody({
      scopeMode: "all",
      preset: "settings",
      password: "",
      passwordConfirm: "",
    });
    expect(emptyPassword.ok).toBe(true);
    if (emptyPassword.ok) expect("password" in emptyPassword.body).toBe(false);

    const weakOptional = buildBackupBody({
      scopeMode: "all",
      preset: "settings",
      password: "short",
      passwordConfirm: "short",
    });
    expect(weakOptional.ok).toBe(false);
  });

  it("我的预设：preset 必须为 custom，传 user_preset_id 且不传 custom_categories；按预设类别判断 secrets", () => {
    const missingPassword = buildBackupBody({
      scopeMode: "all",
      preset: "custom",
      userPresetId: "up-1",
      userPresetCategories: ["settings", "secrets"],
    });
    expect(missingPassword.ok).toBe(false);
    if (!missingPassword.ok) expect(missingPassword.errors.some((e) => e.includes("必须设置密码"))).toBe(true);

    const ok = buildBackupBody({
      scopeMode: "all",
      preset: "custom",
      userPresetId: " up-1 ",
      userPresetCategories: ["settings", "secrets"],
      password: "password123",
      passwordConfirm: "password123",
      customCategories: ["prompts"],
    });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.body.preset).toBe("custom");
    expect(ok.body.user_preset_id).toBe("up-1");
    expect("custom_categories" in ok.body).toBe(false);
    expect(ok.body.password).toBe("password123");

    const wrongPreset = buildBackupBody({
      scopeMode: "all",
      preset: "settings",
      userPresetId: "up-1",
      userPresetCategories: ["settings"],
    });
    expect(wrongPreset.ok).toBe(false);
    if (!wrongPreset.ok) expect(wrongPreset.errors.some((e) => e.includes("必须为 custom"))).toBe(true);

    const badPreset = buildBackupBody({ scopeMode: "all", preset: "weird" });
    expect(badPreset.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 7. describeBackup / describeBudgetLedger
// ---------------------------------------------------------------------------

describe("describeBackup 与 describeBudgetLedger", () => {
  it("describeBackup：时间/大小/预设/范围/含密钥/含会话/加密/导入标记与标签", () => {
    const desc = describeBackup(fullBackup, 2);
    expect(desc.title).toBe("备份 #3");
    expect(desc.timeLabel).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(desc.sizeLabel).toBe("1.5 MB");
    expect(desc.presetLabel).toBe("完整备份（含密钥）");
    expect(desc.scopeLabel).toBe("指定执行器：dsh、codex");
    expect(desc.secretsLabel).toBe("含密钥");
    expect(desc.sessionsLabel).toBe("含会话");
    expect(desc.encryptedLabel).toBe("已加密");
    expect(desc.importedLabel).toBe("导入");
    expect(desc.tags).toEqual(["导入", "已加密", "含密钥", "含会话", "恢复前预备份"]);
    expect(desc.summary).toContain("完整备份（含密钥）");
    expect(desc.summary).toContain("指定执行器：dsh、codex");

    const minimal = describeBackup({
      ...fullBackup,
      id: "00112233-aaaa-bbbb-cccc-001122334455",
      size_bytes: 0,
      encrypted: false,
      contains_secrets: null,
      scope: { mode: "all", harnesses: [] },
      preset_id: null,
      preset_label: null,
      include_sessions: null,
      auto: null,
      imported: false,
    });
    expect(minimal.title).toBe("备份 00112233");
    expect(minimal.sizeLabel).toBe("—");
    expect(minimal.presetLabel).toBe("未知预设");
    expect(minimal.scopeLabel).toBe("全量");
    expect(minimal.secretsLabel).toBe("密钥未知");
    expect(minimal.sessionsLabel).toBe("会话未知");
    expect(minimal.encryptedLabel).toBe("未加密");
    expect(minimal.importedLabel).toBe("");
    expect(minimal.tags).toEqual([]);
  });

  it("describeBudgetLedger 团队：hard/soft/used/reserved/available + 软硬上限触达 + 本地台账/手填预算标签", () => {
    const desc = describeBudgetLedger(teamBudget, "team");
    expect(desc.kind).toBe("team");
    expect(desc.hardLabel).toBe("4 亿");
    expect(desc.softLabel).toBe("3.2 亿");
    expect(desc.usedLabel).toBe("1200 万");
    expect(desc.reservedLabel).toBe("100 万");
    expect(desc.availableLabel).toBe("3.87 亿");
    expect(desc.hardReached).toBe(false);
    expect(desc.softReached).toBe(false);
    expect(desc.sourceLabels).toContain("本地台账");
    expect(desc.sourceLabels).toContain("手填预算");
    expect(desc.flags).toEqual([]);

    const reached = describeBudgetLedger(
      {
        ...teamBudget,
        hard_cap_tokens: null,
        soft_cap_tokens: null,
        available_tokens: null,
        soft_limit_reached: true,
        hard_limit_reached: true,
      },
      "team",
    );
    expect(reached.hardLabel).toBe("无上限");
    expect(reached.softLabel).toBe("未设置");
    expect(reached.availableLabel).toBe("无上限");
    expect(reached.hardReached).toBe(true);
    expect(reached.softReached).toBe(true);
    expect(reached.flags).toContain("已达软上限");
    expect(reached.flags).toContain("已达硬上限");
  });

  it("describeBudgetLedger 使命：lean 展示手填/未知/增额标签；frontier 无上限（极限探索）", () => {
    const lean = describeBudgetLedger(makeMissionBudget(), "mission");
    expect(lean.kind).toBe("mission");
    expect(lean.hardLabel).toBe("100 万");
    expect(lean.softLabel).toBe("80 万");
    expect(lean.usedLabel).toBe("10 万");
    expect(lean.reservedLabel).toBe("2 万");
    expect(lean.availableLabel).toBe("88 万");
    expect(lean.unknown).toBe(5_000);
    expect(lean.granted).toBe(50_000);
    for (const label of ["本地台账", "官方用量（provider）", "手填预算", "未知估算", "批准增额"]) {
      expect(lean.sourceLabels).toContain(label);
    }
    expect(lean.flags).toContain("含未知估算");
    expect(lean.flags).toContain("含用户批准增额");

    const frontier = describeBudgetLedger(
      makeMissionBudget({
        strategy: "frontier",
        pool: makePool({ hard_limit: null }),
        hard_limit_tokens: null,
        soft_limit_tokens: null,
        available_tokens: null,
        unknown_usage_tokens: 0,
        granted_extra_tokens: 0,
        soft_limit_reached: true,
        hard_limit_reached: false,
      }),
      "mission",
    );
    expect(frontier.hard).toBeNull();
    expect(frontier.available).toBeNull();
    expect(frontier.hardLabel).toBe("无上限");
    expect(frontier.availableLabel).toBe("无上限（极限探索）");
    expect(frontier.sourceLabels).toContain("本地台账");
    expect(frontier.sourceLabels).toContain("官方用量（provider）");
    expect(frontier.sourceLabels).not.toContain("手填预算");
    expect(frontier.flags).toContain("已达软上限");
  });

  it("buildTeamBudgetPatch：只输出变更字段与变更成员；无变更/非法输入报错", () => {
    const unchanged = buildTeamBudgetPatch(teamBudget, {
      hardCap: "400000000",
      softCap: "320000000",
      unknownReserve: "10000000",
      memberCaps: { lead: "200000000", w1: "" },
    });
    expect(unchanged.ok).toBe(false);
    if (!unchanged.ok) expect(unchanged.errors[0]).toContain("没有任何变更");

    const changed = buildTeamBudgetPatch(teamBudget, {
      hardCap: "",
      softCap: "320000000",
      unknownReserve: "12000000",
      memberCaps: { lead: "200000000", w1: "5000000" },
    });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    expect(changed.body).toEqual({
      hard_cap_tokens: null,
      unknown_reserve_tokens: 12_000_000,
      member_caps: { w1: 5_000_000 },
    });

    const invalid = buildTeamBudgetPatch(teamBudget, {
      hardCap: "abc",
      softCap: "0",
      unknownReserve: "",
      memberCaps: { lead: "-1", w1: "5000000" },
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.errors.length).toBeGreaterThanOrEqual(4);
    }
  });

  it("buildMissionBudgetPatch：只支持 hard_limit_tokens 与 period（空串不修改 / 取消上限），无变更报错", () => {
    const current = makeMissionBudget();
    const unchanged = buildMissionBudgetPatch(current, { hardLimit: "1000000", period: "" });
    expect(unchanged.ok).toBe(false);

    const changed = buildMissionBudgetPatch(current, { hardLimit: "", period: "mission_total" });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    expect(changed.body).toEqual({ hard_limit_tokens: null, period: "mission_total" });

    const samePeriod = buildMissionBudgetPatch(current, { hardLimit: "2000000", period: "weekly" });
    expect(samePeriod.ok).toBe(true);
    if (samePeriod.ok) expect(samePeriod.body).toEqual({ hard_limit_tokens: 2_000_000 });

    const zero = buildMissionBudgetPatch(current, { hardLimit: "0", period: "" });
    expect(zero.ok).toBe(true);
    if (zero.ok) expect(zero.body).toEqual({ hard_limit_tokens: 0 });

    const invalid = buildMissionBudgetPatch(current, { hardLimit: "-5", period: "" });
    expect(invalid.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 8. onboardingPlan
// ---------------------------------------------------------------------------

describe("onboardingPlan", () => {
  it("映射已安装 / 可一键 / 需手动 / 内置 / 暂不可用与推荐起步项", () => {
    const plan = onboardingPlan(overview);
    expect(plan.items).toHaveLength(5);
    const byId = new Map(plan.items.map((item) => [item.harness_id, item]));

    const mock = byId.get("mock");
    expect(mock?.status).toBe("installed");
    expect(mock?.statusLabel).toBe("已安装");
    expect(mock?.canOneClick).toBe(false);
    expect(mock?.isRecommendedStarter).toBe(true);
    expect(mock?.availabilityLabel).toBe("可用");
    expect(mock?.authLabel).toBe("已配置");
    expect(mock?.detectedViaLabel).toBe("内置");
    expect(mock?.installableLabel).toBe("内置");

    const dsh = byId.get("dsh");
    expect(dsh?.status).toBe("one_click");
    expect(dsh?.statusLabel).toBe("可一键安装");
    expect(dsh?.canOneClick).toBe(true);
    expect(dsh?.isRecommendedStarter).toBe(true);
    expect(dsh?.availabilityLabel).toBe("未安装");
    expect(dsh?.installableLabel).toBe("可一键安装");

    const codex = byId.get("codex");
    expect(codex?.status).toBe("one_click");
    expect(codex?.canOneClick).toBe(true);
    expect(codex?.isRecommendedStarter).toBe(false);

    const ccHaha = byId.get("cc-haha");
    expect(ccHaha?.status).toBe("manual");
    expect(ccHaha?.statusLabel).toBe("需手动安装");
    expect(ccHaha?.canOneClick).toBe(false);
    expect(ccHaha?.isRecommendedStarter).toBe(false);
    expect(ccHaha?.availabilityLabel).toBe("未配置/未登录");
    expect(ccHaha?.manualHint).toBe("使用本机既有 cc-haha 安装渠道");

    const hermes = byId.get("hermes");
    expect(hermes?.status).toBe("blocked");
    expect(hermes?.statusLabel).toBe("暂不可用");
    expect(hermes?.availabilityLabel).toBe("受限/被阻塞");
    expect(hermes?.authLabel).toBe("受限");
    expect(hermes?.manualHint).toBe("受平台限制");

    expect(plan.recommended.map((item) => item.harness_id)).toEqual(["mock", "dsh"]);
    expect(plan.installedCount).toBe(1);
    expect(plan.oneClickCount).toBe(2);
    expect(plan.manualCount).toBe(1);
    expect(plan.blockedCount).toBe(1);
    expect(plan.hasUsableHarness).toBe(true);
    expect(plan.steps).toEqual(ONBOARDING_STEPS);
  });

  it("unknown 字段回退为「未知（原值）」，空 overview 返回空计划", () => {
    const plan = onboardingPlan({
      harnesses: [
        overviewItem({
          harness_id: "future",
          name: "Future",
          availability: "something-new",
          auth_state: "something-new",
          detected_via: "none",
          installable: "one_click",
          installed: false,
        }),
      ],
      onboarding: { first_run: true, dismissed: false },
    });
    const item = plan.items[0];
    expect(item?.availabilityLabel).toBe("未知（something-new）");
    expect(item?.authLabel).toBe("未知（something-new）");
    expect(item?.canOneClick).toBe(true);
    expect(plan.oneClickCount).toBe(1);
    expect(plan.hasUsableHarness).toBe(false);
    expect(plan.recommended).toEqual([]);

    const empty = onboardingPlan(null);
    expect(empty.items).toEqual([]);
    expect(empty.recommended).toEqual([]);
    expect(empty.hasUsableHarness).toBe(false);
    expect(empty.steps).toEqual(ONBOARDING_STEPS);
  });
});

// ---------------------------------------------------------------------------
// 9. shortcutWorkspace / parseDismiss
// ---------------------------------------------------------------------------

describe("shortcutWorkspace 与 parseDismiss", () => {
  it("Ctrl+1..4 映射工作空间；非 Ctrl / 非 1..4 返回 null", () => {
    expect(shortcutWorkspace("1", true)).toBe("sessions");
    expect(shortcutWorkspace("2", true)).toBe("missions");
    expect(shortcutWorkspace("3", true)).toBe("memory");
    expect(shortcutWorkspace("4", true)).toBe("settings");
    expect(shortcutWorkspace("1", false)).toBeNull();
    expect(shortcutWorkspace("5", true)).toBeNull();
    expect(shortcutWorkspace("a", true)).toBeNull();
    expect(shortcutWorkspace("", true)).toBeNull();
    expect(shortcutWorkspace("4", true, { tagName: "BUTTON", isContentEditable: false })).toBe("settings");
  });

  it("焦点在 INPUT/TEXTAREA/SELECT/contentEditable 中时返回 null", () => {
    for (const tag of ["INPUT", "input", "TEXTAREA", "SELECT", "contentEditable"]) {
      expect(shortcutWorkspace("1", true, tag)).toBeNull();
    }
    expect(shortcutWorkspace("2", true, { tagName: "INPUT" })).toBeNull();
    expect(shortcutWorkspace("3", true, { tagName: "TEXTAREA" })).toBeNull();
    expect(shortcutWorkspace("4", true, { tagName: "SELECT" })).toBeNull();
    expect(shortcutWorkspace("4", true, { tagName: "DIV", isContentEditable: true })).toBeNull();
    expect(shortcutWorkspace("4", true, { tagName: "DIV", isContentEditable: false })).toBe("settings");
    expect(shortcutWorkspace("3", true, null)).toBe("memory");
  });

  it("parseDismiss 解析关闭响应，非法输入返回 null", () => {
    expect(parseDismiss({ first_run: false, dismissed: true })).toEqual({
      first_run: false,
      dismissed: true,
    });
    expect(parseDismiss({ first_run: true, dismissed: false })).toEqual({
      first_run: true,
      dismissed: false,
    });
    expect(parseDismiss({ dismissed: true })).toBeNull();
    expect(parseDismiss(null)).toBeNull();
    expect(parseDismiss("oops")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 10. computePercentile / PerfProbe / 自测
// ---------------------------------------------------------------------------

describe("computePercentile 与 PerfProbe", () => {
  it("computePercentile：空/单值/1..100 的 p50 与 p95/非法 p", () => {
    expect(computePercentile([], 95)).toBeNull();
    expect(computePercentile([42], 95)).toBe(42);
    const samples = Array.from({ length: 100 }, (_, index) => index + 1);
    expect(computePercentile(samples, 95)).toBe(95);
    expect(computePercentile(samples, 50)).toBe(50);
    expect(computePercentile(samples, 100)).toBe(100);
    expect(computePercentile([1, Number.NaN, 3, Number.POSITIVE_INFINITY], 100)).toBe(3);
    expect(computePercentile([1, 2, 3], 0)).toBeNull();
    expect(computePercentile([1, 2, 3], -5)).toBeNull();
    expect(computePercentile([1, 2, 3], 101)).toBeNull();
    expect(computePercentile([1, 2, 3], Number.NaN)).toBeNull();
  });

  it("PerfProbe：记录、过滤非法样本、snapshot 结构（name/count/p50/p95/max/mean）", () => {
    const probe = new PerfProbe();
    expect(probe.snapshot()).toEqual([]);
    probe.record("beta", 10);
    probe.record("alpha", 5);
    probe.record("beta", 20);
    probe.record("beta", Number.NaN);
    probe.record("beta", -1);
    probe.record("   ", 99);
    const snapshot = probe.snapshot();
    expect(snapshot.map((s) => s.name)).toEqual(["beta", "alpha"]);
    const beta = snapshot[0];
    expect(beta).toEqual({ name: "beta", count: 2, p50: 10, p95: 20, max: 20, mean: 15 });
    expect(snapshot[1]).toEqual({ name: "alpha", count: 1, p50: 5, p95: 5, max: 5, mean: 5 });
  });

  it("runLocalPerfSelfTest：30 次计时返回 P50/P95/Max/Mean 与目标 150ms", () => {
    expect(MEASURE_TARGET_P95_MS).toBe(150);
    const result = runLocalPerfSelfTest(30);
    expect(result.iterations).toBe(30);
    expect(result.samplesMs).toHaveLength(30);
    expect(result.p50).not.toBeNull();
    expect(result.p95).not.toBeNull();
    expect(result.p95 ?? -1).toBeGreaterThanOrEqual(0);
    expect(result.max ?? -1).toBeGreaterThanOrEqual(0);
    expect(result.mean ?? -1).toBeGreaterThanOrEqual(0);
    expect(result.targetMs).toBe(150);
    expect(typeof result.passed).toBe("boolean");
    expect(runLocalPerfSelfTest().iterations).toBe(30);
  });
});

// ---------------------------------------------------------------------------
// 11. formatPercent / formatDateTime
// ---------------------------------------------------------------------------

describe("formatPercent 与 formatDateTime", () => {
  it("formatPercent：0/1/小数/越界/非法值", () => {
    expect(formatPercent(0)).toBe("0%");
    expect(formatPercent(1)).toBe("100%");
    expect(formatPercent(0.256)).toBe("26%");
    expect(formatPercent(0.333)).toBe("33%");
    expect(formatPercent(1.5)).toBe("100%");
    expect(formatPercent(-0.2)).toBe("0%");
    expect(formatPercent(null)).toBe("—");
    expect(formatPercent(undefined)).toBe("—");
    expect(formatPercent(Number.NaN)).toBe("—");
  });

  it("formatDateTime：合法 ISO → 本地 YYYY-MM-DD HH:mm:ss；非法/空 → —", () => {
    const iso = "2026-12-20T02:03:04.000Z";
    const expected = (() => {
      const d = new Date(iso);
      const pad = (v: number): string => String(v).padStart(2, "0");
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
        d.getMinutes(),
      )}:${pad(d.getSeconds())}`;
    })();
    expect(formatDateTime(iso)).toBe(expected);
    expect(formatDateTime(iso)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(formatDateTime("not-a-date")).toBe("—");
    expect(formatDateTime("")).toBe("—");
    expect(formatDateTime("   ")).toBe("—");
    expect(formatDateTime(null)).toBe("—");
    expect(formatDateTime(undefined)).toBe("—");
  });
});
