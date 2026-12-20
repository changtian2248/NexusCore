import {
  UNVERIFIED,
  isHonestlyRecommended,
  type DetectedVia,
  type HarnessDescriptor,
  type InstallableKind,
  type InstallSource,
} from "@nexuscore/contracts";
import { loc, type LocalizedText } from "@nexuscore/contracts";

export interface CatalogEntry {
  id: string;
  installable: InstallableKind;
  source: InstallSource | null;
  manualHint: LocalizedText | null;
  npmPackage: string | null;
  installer: "dsh" | "mcode" | "claude-code" | "codex" | null;
  /** 该 harness 的 `<dataDir>/harness/<id>/config.json` 是否被适配器用作入口配置。 */
  hasConfig: boolean;
}

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: "mock",
    installable: "builtin",
    source: { kind: "builtin" },
    manualHint: null,
    npmPackage: null,
    installer: null,
    hasConfig: false,
  },
  {
    id: "dsh",
    installable: "one_click",
    source: { kind: "npm", package: "@deepseek-ai/dsh" },
    manualHint: null,
    npmPackage: "@deepseek-ai/dsh",
    installer: "dsh",
    hasConfig: false,
  },
  {
    id: "mcode",
    installable: "one_click",
    source: { kind: "npm", package: "@minimax-ai/code" },
    manualHint: null,
    npmPackage: "@minimax-ai/code",
    installer: "mcode",
    hasConfig: true,
  },
  {
    id: "claude-code",
    installable: "one_click",
    source: { kind: "npm", package: "@anthropic-ai/claude-code" },
    manualHint: null,
    npmPackage: "@anthropic-ai/claude-code",
    installer: "claude-code",
    hasConfig: true,
  },
  {
    id: "codex",
    installable: "one_click",
    source: { kind: "npm", package: "@openai/codex" },
    manualHint: null,
    npmPackage: "@openai/codex",
    installer: "codex",
    hasConfig: true,
  },
  {
    id: "cc-haha",
    installable: "manual",
    source: { kind: "manual" },
    manualHint: loc("使用本机既有 cc-haha 安装渠道，NexusCore 不自动下载。", "Use the cc-haha install channel already on this machine; NexusCore doesn't download it automatically."),
    npmPackage: null,
    installer: null,
    hasConfig: false,
  },
  {
    id: "antigravity",
    installable: "manual",
    source: { kind: "manual" },
    manualHint: loc("需官方安装并登录；账号受限时走官方申诉 https://antigravity.google.com/appeal ，不绕过限制。", "It needs the official install and login. A restricted account goes through the official appeal at https://antigravity.google.com/appeal, never around the restriction."),
    npmPackage: null,
    installer: null,
    hasConfig: false,
  },
  {
    id: "hermes",
    installable: "manual",
    source: { kind: "manual" },
    manualHint: loc("按 <data_dir>/harness/hermes/config.json 配置既有 runtime 的 root/home（可选 python/channel）。", "Configure the existing runtime's root/home (python/channel optional) in <data_dir>/harness/hermes/config.json."),
    npmPackage: null,
    installer: null,
    hasConfig: false,
  },
];

export function catalogEntry(harness: string): CatalogEntry | undefined {
  return CATALOG.find((entry) => entry.id === harness);
}

export function detectVia(
  entry: CatalogEntry,
  descriptor: { installed: boolean; availability: string },
  ctx: { hasConfigFile: boolean; slotCount: number },
): DetectedVia {
  if (entry.id === "mock") return "builtin";
  if (entry.id === "dsh") return ctx.slotCount > 0 ? "slot" : "none";
  if (entry.id === "mcode" || entry.id === "claude-code" || entry.id === "codex") {
    return ctx.slotCount > 0 ? "slot" : ctx.hasConfigFile ? "config" : descriptor.installed ? "global_npm" : "none";
  }
  if (entry.id === "antigravity") return ctx.hasConfigFile ? "config" : descriptor.installed ? "path" : "none";
  return ctx.hasConfigFile ? "config" : descriptor.installed ? "global_npm" : "none";
}

/**
 * BUG-A1-2：推荐只许给真实端到端通过的真实执行器。
 * 以前 mock 和没装的 dsh 都带推荐标，零 Harness 的干净启动满屏假推荐；
 * 现在两条轴缺一样就不推荐，轴缺失（旧调用方）按未验证处理。
 */
export function isRecommended(
  entry: CatalogEntry,
  descriptor: Pick<HarnessDescriptor, "availability" | "kind" | "install_state" | "verification">,
): boolean {
  const kind = descriptor.kind ?? (entry.id === "mock" ? "simulated" : "real");
  const installState =
    descriptor.install_state ??
    (descriptor.availability === "not_installed"
      ? "not_installed"
      : descriptor.availability === "blocked"
        ? "blocked"
        : descriptor.availability === "unsupported"
          ? "unsupported"
          : descriptor.availability === "not_configured"
            ? "installed_unconfigured"
            : "configured");
  return isHonestlyRecommended(kind, installState, descriptor.verification ?? UNVERIFIED);
}
