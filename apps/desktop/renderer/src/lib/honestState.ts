import { inline } from "../i18n/inline.js";
import {
  CAPABILITY_KEYS,
  honestStateOf,
  type CapabilityKey,
  type HarnessDescriptor,
} from "@nexuscore/contracts";
import { copy } from "../i18n/index.js";
import { commonText } from "../i18n/common.js";

/**
 * A1 诚实状态的界面层。
 *
 * 所有「这家能不能选、该不该推荐、卡片上写什么」的判断都走这里，数据来自
 * 服务端给的两条轴（安装/配置 + 验证）。组件不许再自己写
 * `availability === "ready"` 当可用性判断——未验证的执行器能跑，但必须带警告；
 * 模拟执行器默认藏起来，用户显式打开才出现。
 */

export { honestStateOf };

export function isRunnable(harness: HarnessDescriptor): boolean {
  return honestStateOf(harness).runnable;
}

export function isSimulated(harness: HarnessDescriptor): boolean {
  return honestStateOf(harness).simulated;
}

/** 正式列表默认不含模拟执行器。 */
export function visibleHarnesses(
  harnesses: readonly HarnessDescriptor[],
  showSimulated: boolean,
): HarnessDescriptor[] {
  return harnesses.filter((harness) => showSimulated || !isSimulated(harness));
}

/**
 * 默认选谁：先挑真实端到端通过的，再挑能跑的真实执行器。
 * 模拟执行器永远不当默认值，哪怕它是唯一能跑的。
 */
export function pickDefaultRealHarness(
  harnesses: readonly HarnessDescriptor[],
  preferred: string | null = null,
): string {
  const runnableReal = harnesses.filter((harness) => !isSimulated(harness) && isRunnable(harness));
  if (preferred !== null && runnableReal.some((harness) => harness.id === preferred)) return preferred;
  const verified = runnableReal.find(
    (harness) => honestStateOf(harness).verification.level === "e2e_verified",
  );
  return verified?.id ?? runnableReal[0]?.id ?? "";
}

export function hasRunnableReal(harnesses: readonly HarnessDescriptor[]): boolean {
  return harnesses.some((harness) => !isSimulated(harness) && isRunnable(harness));
}

/** 安装/配置轴文案。登录探测不到时把话说全，不含糊成「未配置」。 */
export function installAxisLabel(harness: HarnessDescriptor): string {
  const state = honestStateOf(harness);
  const base = copy.harnessState.install[state.install_state];
  if (state.install_state === "installed_unconfigured" && harness.auth_state === "unknown") {
    return `${base}${commonText.openParen}${copy.harnessState.authUnknownSuffix}${commonText.closeParen}`;
  }
  return base;
}

/** 验证轴文案，带日期和版本。模拟执行器不参与验证，也别写成未验证待办。 */
export function verificationAxisLabel(harness: HarnessDescriptor): string {
  const state = honestStateOf(harness);
  if (state.simulated) return copy.harnessState.simulatedVerification;
  const { level, verified_at, harness_version } = state.verification;
  const base = copy.harnessState.verification[level];
  if (level === "unverified") return base;
  const details = [verified_at, harness_version === null ? null : `v${harness_version}`]
    .filter((part): part is string => part !== null && part !== "")
    .join(" · ");
  return details === "" ? base : `${base}${commonText.openParen}${details}${commonText.closeParen}`;
}

export interface CapabilityClaimTag {
  readonly key: CapabilityKey;
  readonly label: string;
  readonly level: string;
  readonly levelLabel: string;
  readonly reason: string | null;
  /** 只有 verified 才算真支持；其余等级界面上不许打勾。 */
  readonly verified: boolean;
  readonly present: boolean;
}

/** 十项能力的等级标签。服务端没给声明时按全不支持显示，不猜。 */
export function capabilityClaimTags(harness: HarnessDescriptor): CapabilityClaimTag[] {
  const claims = honestStateOf(harness).capability_claims;
  return CAPABILITY_KEYS.map((key) => {
    const claim = claims?.[key] ?? { level: "unsupported" as const, reason: inline.api.noCapabilityClaim };
    return {
      key,
      label: copy.harnessDetail.capability[key],
      level: claim.level,
      levelLabel: copy.harnessState.capabilityLevel[claim.level],
      reason: claim.reason,
      verified: claim.level === "verified",
      present: claim.level !== "unsupported",
    };
  });
}

/** 下拉选项文案：验证状态跟在名字后面，未验证/模拟一眼看得见。 */
export function harnessOptionLabel(harness: HarnessDescriptor): string {
  const state = honestStateOf(harness);
  const tag = state.simulated
    ? copy.harnessDetail.simulatedBadge
    : copy.harnessState.verification[state.verification.level];
  return `${harness.name}${commonText.openParen}${harness.id} · ${tag}${commonText.closeParen}`;
}
