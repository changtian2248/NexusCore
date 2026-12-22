import { z } from "zod";

export const AUTH_STATES = ["configured", "missing", "blocked", "unknown"] as const;
export type AuthState = (typeof AUTH_STATES)[number];

/**
 * A1 诚实状态：`availability` 不再是适配器自报的一句话结论，而是服务端从两条
 * 正交的轴推导出的展示状态。
 *
 * - 安装/配置轴（`install_state`）：适配器能探测到的事实（装没装、登录文件在不在）。
 * - 验证轴（`verification`）：这条代码路径有没有被真测过，证据在哪。适配器无权
 *   自报这一轴，注册表一律按能力矩阵（`capability-matrix.ts`）覆盖。
 *
 * 推导规则见 `deriveAvailability`：只有「已配置 + 真实端到端通过」的真实执行器
 * 才是 `ready`；已配置但没真测过的是 `unverified`（能跑，但界面必须警告）；
 * 模拟执行器永远是 `simulated`，不进正式列表、不当默认值、不被推荐。
 */
export const AVAILABILITIES = [
  "ready",
  "unverified",
  "probe_passed",
  "simulated",
  "not_installed",
  "not_configured",
  "blocked",
  "unsupported",
] as const;
export type Availability = (typeof AVAILABILITIES)[number];

/** 安装/配置轴。 */
export const INSTALL_STATES = [
  "not_installed",
  "installed_unconfigured",
  "configured",
  "blocked",
  "unsupported",
] as const;
export type InstallState = (typeof INSTALL_STATES)[number];

/** 验证轴。`probe_passed` 是零成本探针（A2），不等于真实调用跑通。 */
export const VERIFICATION_LEVELS = ["unverified", "probe_passed", "e2e_verified"] as const;
export type VerificationLevel = (typeof VERIFICATION_LEVELS)[number];

export const HARNESS_KINDS = ["real", "simulated"] as const;
export type HarnessKind = (typeof HARNESS_KINDS)[number];

/**
 * 验证证据。只要等级不是 `unverified`，日期、执行器版本、证据链接三样缺一不可——
 * schema 层直接拒绝「已验证但说不出证据在哪」的声明。`historical_note` 只记历史
 * （比如旧代码路径跑通过、但原始证据没入库），历史不算验证，不抬等级。
 */
export const harnessVerificationSchema = z
  .object({
    level: z.enum(VERIFICATION_LEVELS),
    verified_at: z.string().nullable(),
    harness_version: z.string().nullable(),
    /** 仓库内证据路径或链接；见 docs/VERIFICATION_GOVERNANCE.md 的证据目录约定。 */
    evidence: z.string().nullable(),
    historical_note: z.string().nullable(),
  })
  .superRefine((value, ctx) => {
    if (value.level === "unverified") return;
    for (const field of ["verified_at", "harness_version", "evidence"] as const) {
      if (value[field] === null || value[field].trim() === "") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `verification.level=${value.level} 必须带 ${field}（日期/版本/入库证据缺一不可）`,
        });
      }
    }
  });
export type HarnessVerification = z.infer<typeof harnessVerificationSchema>;

export const UNVERIFIED: HarnessVerification = {
  level: "unverified",
  verified_at: null,
  harness_version: null,
  evidence: null,
  historical_note: null,
};

/** 能力声明的键。调度筛选、UI 标签都只认这份声明，不再各写各的。 */
export const CAPABILITY_KEYS = [
  "streaming",
  "resume",
  "cancel",
  "models",
  "slots",
  "profiles",
  "tool_approval",
  "tool_bridge",
  "memory_takeover",
  "usage",
] as const;
export type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

export const CAPABILITY_LEVELS = [
  "verified",
  "implemented_unverified",
  "limited",
  "unsupported",
] as const;
export type CapabilityLevel = (typeof CAPABILITY_LEVELS)[number];

/** 一项能力的等级和依据。`limited` 必须用一句话说清限在哪。 */
export const capabilityClaimSchema = z
  .object({
    level: z.enum(CAPABILITY_LEVELS),
    reason: z.string().nullable(),
  })
  .superRefine((value, ctx) => {
    if (value.level === "limited" && (value.reason === null || value.reason.trim() === "")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reason"],
        message: "limited 能力必须带一句话原因",
      });
    }
  });
export type CapabilityClaim = z.infer<typeof capabilityClaimSchema>;

export const capabilityClaimsSchema = z.object({
  streaming: capabilityClaimSchema,
  resume: capabilityClaimSchema,
  cancel: capabilityClaimSchema,
  models: capabilityClaimSchema,
  slots: capabilityClaimSchema,
  profiles: capabilityClaimSchema,
  tool_approval: capabilityClaimSchema,
  tool_bridge: capabilityClaimSchema,
  memory_takeover: capabilityClaimSchema,
  usage: capabilityClaimSchema,
});
export type CapabilityClaims = z.infer<typeof capabilityClaimsSchema>;

/**
 * 旧的布尔能力面，保留给选择器显隐这类「代码里有没有这条路」的用途。
 * 它不是能力声明：`true` 只表示已实现，不表示验证过。等级看 `capability_claims`。
 */
export const harnessCapabilitiesSchema = z.object({
  streaming: z.boolean(),
  resume: z.boolean(),
  cancel: z.boolean(),
  models: z.boolean(),
  slots: z.boolean(),
  profiles: z.boolean(),
  permission_modes: z.array(z.string()),
  efforts: z.array(z.string()),
});

export type HarnessCapabilities = z.infer<typeof harnessCapabilitiesSchema>;

export const harnessModelSchema = z.object({
  id: z.string(),
  label: z.string(),
  is_default: z.boolean().optional(),
});

export type HarnessModel = z.infer<typeof harnessModelSchema>;

/**
 * A1 新增字段在 schema 里是可选的，纯粹为了不破坏 v1 旧夹具和旧客户端（D-019
 * 只许加字段）。服务端注册表保证每条出站描述都带齐；消费方遇到缺失必须按最
 * 保守口径处理（未验证、不推荐），`honestStateOf` 就是这个入口。
 */
/**
 * A10：入口是怎么找到的。以前探测只回一个布尔，Linux 上全报未安装时
 * 用户和我们都无从下手；现在来源、路径、版本从哪读的、为什么选它都带上。
 * `version_source` 为 null 就表示版本真没读到，界面显示「版本未知」，
 * 不许拿槽位登记值或猜测充数（槽位登记值会标明是登记值）。
 */
export const DETECTION_SOURCES = [
  "slot",
  "config",
  "path",
  "global_npm",
  "default_location",
  "builtin",
  "none",
] as const;
export type DetectionSource = (typeof DETECTION_SOURCES)[number];

export const harnessDetectionSchema = z.object({
  source: z.enum(DETECTION_SOURCES),
  /** 选中的入口路径。没找到为 null。 */
  path: z.string().nullable(),
  /** 版本的静态来源（package.json 路径、pyproject、槽位登记等）。读不到为 null。 */
  version_source: z.string().nullable(),
  /** 为什么选它 / 为什么没找到，给人看的一句话。 */
  reason: z.string(),
  /** 入口是否带可执行位（Windows 按扩展名判）。JS 入口由 Node 启动时为 null。 */
  executable: z.boolean().nullable(),
  /** 数据目录指向托管目录之外的真实目录时为 true，界面必须持续标注。 */
  external_home: z.boolean().optional(),
});
export type HarnessDetection = z.infer<typeof harnessDetectionSchema>;

export const harnessDescriptorSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  installed: z.boolean(),
  version: z.string().nullable(),
  auth_state: z.enum(AUTH_STATES),
  availability: z.enum(AVAILABILITIES),
  unavailable_reason: z.string().nullable(),
  capabilities: harnessCapabilitiesSchema,
  models: z.array(harnessModelSchema),
  kind: z.enum(HARNESS_KINDS).optional(),
  install_state: z.enum(INSTALL_STATES).optional(),
  verification: harnessVerificationSchema.optional(),
  capability_claims: capabilityClaimsSchema.optional(),
  /** 能不能真发起运行。未验证不等于不能跑，但 `run_warning` 必须同时展示。 */
  runnable: z.boolean().optional(),
  run_warning: z.string().nullable().optional(),
  /** 只许给真实端到端通过的真实执行器；模拟执行器永远 false。 */
  recommended: z.boolean().optional(),
  /** A10 探测详情。旧适配器没给时缺省，消费方按未知处理。 */
  detection: harnessDetectionSchema.nullable().optional(),
});

export type HarnessDescriptor = z.infer<typeof harnessDescriptorSchema>;

/** 两条轴推导展示状态。唯一实现，服务端和 UI 都不许再写一份。 */
export function deriveAvailability(
  kind: HarnessKind,
  installState: InstallState,
  verification: HarnessVerification,
): Availability {
  if (kind === "simulated") return "simulated";
  switch (installState) {
    case "not_installed":
      return "not_installed";
    case "installed_unconfigured":
      return "not_configured";
    case "blocked":
      return "blocked";
    case "unsupported":
      return "unsupported";
    case "configured":
      if (verification.level === "e2e_verified") return "ready";
      if (verification.level === "probe_passed") return "probe_passed";
      return "unverified";
  }
}

/** 推荐门槛：真实执行器 + 已配置 + 真实端到端通过。少一样都不推荐。 */
export function isHonestlyRecommended(
  kind: HarnessKind,
  installState: InstallState,
  verification: HarnessVerification,
): boolean {
  return kind === "real" && installState === "configured" && verification.level === "e2e_verified";
}

export interface HonestState {
  kind: HarnessKind;
  install_state: InstallState;
  verification: HarnessVerification;
  capability_claims: CapabilityClaims | null;
  runnable: boolean;
  run_warning: string | null;
  recommended: boolean;
  simulated: boolean;
}

/**
 * 消费方读诚实状态的唯一入口。字段缺失（旧服务端/旧夹具）按最保守口径补：
 * 未验证、不推荐；`availability=ready` 的旧描述只算「已配置」，不算验证过。
 */
export function honestStateOf(descriptor: HarnessDescriptor): HonestState {
  const kind: HarnessKind = descriptor.kind ?? (descriptor.id === "mock" ? "simulated" : "real");
  const verification = descriptor.verification ?? UNVERIFIED;
  const installState: InstallState =
    descriptor.install_state ??
    (descriptor.availability === "not_installed"
      ? "not_installed"
      : descriptor.availability === "not_configured"
        ? "installed_unconfigured"
        : descriptor.availability === "blocked"
          ? "blocked"
          : descriptor.availability === "unsupported"
            ? "unsupported"
            : "configured");
  return {
    kind,
    install_state: installState,
    verification,
    capability_claims: descriptor.capability_claims ?? null,
    runnable: descriptor.runnable ?? (kind === "simulated" || installState === "configured"),
    run_warning: descriptor.run_warning ?? null,
    // 推荐不信任传输过来的布尔量，按两条轴重算，免得旧数据把 mock 推荐出去。
    recommended: isHonestlyRecommended(kind, installState, verification),
    simulated: kind === "simulated",
  };
}

/**
 * 调度筛选：一项能力算不算满足。
 * 默认只有 `verified` 算满足；`allowUnverified` 是用户显式放行，放行了也要带警告
 * 回去，不许静默当成满足。`unsupported` 怎么放行都不满足。
 */
export function capabilitySatisfied(
  claims: CapabilityClaims | null,
  key: CapabilityKey,
  allowUnverified: boolean,
): { satisfied: boolean; warning: string | null } {
  const claim = claims?.[key];
  if (claim === undefined) {
    return { satisfied: false, warning: `能力 ${key} 没有声明，按未验证处理` };
  }
  if (claim.level === "verified") return { satisfied: true, warning: null };
  if (claim.level === "unsupported") {
    return { satisfied: false, warning: claim.reason ?? `能力 ${key} 不支持` };
  }
  const detail = claim.reason === null ? "" : `（${claim.reason}）`;
  if (!allowUnverified) {
    return {
      satisfied: false,
      warning: `能力 ${key} 为 ${claim.level}，未验证默认不算满足${detail}`,
    };
  }
  return {
    satisfied: true,
    warning: `能力 ${key} 为 ${claim.level}，已按用户显式放行，运行结果未经验证${detail}`,
  };
}
