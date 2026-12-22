import {
  capabilityMatrixEntry,
  loc,
  deriveAvailability,
  isHonestlyRecommended,
  type CapabilityClaims,
  type HarnessDescriptor,
  type InstallState,
  type VerificationLevel,
} from "@nexuscore/contracts";
import { currentLocale, localized } from "./locale.js";
import { staleCapabilities } from "./conformance/cells.js";

/**
 * A1 诚实状态的服务端收口点。
 *
 * 分工很简单：适配器只报它探测得到的事实（装没装、登录文件在不在、版本、
 * 代码里实现了哪些路），验证轴和能力等级一律由能力矩阵说了算。注册表在
 * 每条描述出门前过一遍这里，所以哪怕某个适配器又写回「exe 存在即 ready」，
 * API 和 UI 也看不到那个 ready。
 */

const BOOLEAN_CLAIM_KEYS = ["streaming", "resume", "cancel", "models", "slots", "profiles"] as const;

/** 适配器没显式报安装轴时（测试假适配器、旧代码），从它报的事实保守推。 */
function inferInstallState(descriptor: HarnessDescriptor): InstallState {
  switch (descriptor.availability) {
    case "blocked":
      return "blocked";
    case "unsupported":
      return "unsupported";
    case "not_installed":
      return "not_installed";
    case "not_configured":
      return "installed_unconfigured";
    default:
      if (!descriptor.installed) return "not_installed";
      // 登录状态探测不到就不算已配置，agy.exe 在那儿也不算（BUG-A1-1）。
      return descriptor.auth_state === "configured" ? "configured" : "installed_unconfigured";
  }
}

/**
 * 矩阵等级 ∩ 当前实例的事实：矩阵说已实现、但这个通道/版本/配置下这条路
 * 不在（比如 Hermes 的 chat 通道没有事件流），就降成 unsupported。只许降，
 * 不许升——布尔量是 true 永远抬不动等级。
 */
function intersectClaims(descriptor: HarnessDescriptor, matrix: CapabilityClaims): CapabilityClaims {
  const claims = { ...matrix };
  for (const key of BOOLEAN_CLAIM_KEYS) {
    if (!descriptor.capabilities[key] && claims[key].level !== "unsupported") {
      claims[key] = { level: "unsupported", reason: localized(loc("当前通道/版本/配置下这条路不在", "This route isn't there under the current channel, version, or configuration")) };
    }
  }
  // A19：verified 只对验过的执行器版本成立。升级了执行器，旧版本
  // 的信任不自动继承——格子降回未验证，等 canary 或一致性套件真档。
  for (const [capability, cell] of staleCapabilities(descriptor.id, descriptor.version)) {
    const key = capability as keyof CapabilityClaims;
    if (claims[key]?.level === "verified") {
      claims[key] = {
        level: "implemented_unverified",
        reason: localized(loc(
          `这格在 ${cell.executor_version} 上真测过（${cell.date}），本机现在是 ${descriptor.version}。新版本没重跑一致性套件之前不算已验证。`,
          `This cell ran for real on ${cell.executor_version} (${cell.date}); this machine now has ${descriptor.version}. It doesn't count as verified until the conformance suite reruns on the new version.`,
        )),
      };
    }
  }
  return claims;
}

function runWarningFor(
  kind: "real" | "simulated",
  installState: InstallState,
  level: VerificationLevel,
  runnable: boolean,
): string | null {
  if (kind === "simulated") {
    return localized(loc("模拟执行器：不调用任何真实模型，输出和用量都是本地编的，只适合演练和测试", "Simulated executor: it calls no real model, and its output and usage are made up locally. It's only good for practice and tests"));
  }
  if (!runnable) return null;
  if (installState === "installed_unconfigured") {
    return localized(loc("已安装，但登录/凭据状态探测不到，而且这条代码路径没真测过；可以直接试，运行可能当场失败", "Installed, but the login and credential state can't be probed, and this code path hasn't been run for real. You can try it directly; the run may fail on the spot"));
  }
  if (level === "probe_passed") {
    return localized(loc("零成本探针通过了，真实模型调用还没验证过；第一次真跑请盯着结果", "The zero-cost probes passed, but a real model call hasn't been verified yet. Watch the first real run closely"));
  }
  if (level === "unverified") {
    return localized(loc("未验证：适配器代码和夹具测试都有，但真实调用没跑过（或原始证据没入库）；可以直接试，结果别当成已验收", "Unverified: the adapter code and fixture tests exist, but a real call hasn't run (or the raw evidence never entered the repository). You can try it directly — just don't treat the result as accepted"));
  }
  return null;
}

/** 给一条适配器描述套上两条轴。注册表是唯一调用方，测试可以直接验它。 */
export function applyHonestState(descriptor: HarnessDescriptor): HarnessDescriptor {
  const entry = capabilityMatrixEntry(descriptor.id, currentLocale());
  const kind = entry.kind;
  const verification = entry.verification;
  const installState: InstallState =
    kind === "simulated" ? "configured" : (descriptor.install_state ?? inferInstallState(descriptor));

  // 未验证不等于不许跑：已配置的能跑，登录状态探测不到的（agy、dsh 槽位）
  // 也能试，但都得带警告。明确没登录/没装/被封的才拦。
  const runnable =
    descriptor.runnable !== false &&
    (kind === "simulated" ||
      installState === "configured" ||
      (installState === "installed_unconfigured" && descriptor.auth_state === "unknown"));

  return {
    ...descriptor,
    kind,
    install_state: installState,
    verification,
    capability_claims: intersectClaims(descriptor, entry.claims),
    availability: deriveAvailability(kind, installState, verification),
    runnable,
    run_warning: runWarningFor(kind, installState, verification.level, runnable),
    recommended: isHonestlyRecommended(kind, installState, verification),
  };
}
