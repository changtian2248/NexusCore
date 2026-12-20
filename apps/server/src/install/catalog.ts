import {
  UNVERIFIED,
  isHonestlyRecommended,
  type DetectedVia,
  type HarnessDescriptor,
  type InstallableKind,
  type InstallSource,
  type ManualGuide,
} from "@nexuscore/contracts";

export interface CatalogEntry {
  id: string;
  installable: InstallableKind;
  source: InstallSource | null;
  manualHint: string | null;
  npmPackage: string | null;
  installer: "dsh" | "mcode" | "claude-code" | "codex" | null;
  /** 该 harness 的 `<dataDir>/harness/<id>/config.json` 是否被适配器用作入口配置。 */
  hasConfig: boolean;
  /**
   * A11 安装脚本策略（A2 隔离安装实测）：
   * - required：postinstall 是必需的，--ignore-scripts 会装出空壳
   *   （claude-code 的原生二进制、mcode 的 better-sqlite3 绑定）。
   *   脚本在槽位沙箱里跑：HOME 指槽位 home、env 白名单、缓存托管。
   * - none：包没脚本（codex 靠可选依赖的原生包、dsh 纯 JS），
   *   保持 --ignore-scripts，少一份第三方代码执行面。
   */
  scripts: "required" | "none";
  /** 没注册表体积时的磁盘估算（字节），按 A2 实测槽位体积留余量。 */
  estimatedBytes: number;
  manualGuide: ManualGuide | null;
}

const GB = 1024 * 1024 * 1024;

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: "mock",
    installable: "builtin",
    source: { kind: "builtin" },
    manualHint: null,
    npmPackage: null,
    installer: null,
    hasConfig: false,
    scripts: "none",
    estimatedBytes: 0,
    manualGuide: null,
  },
  {
    id: "dsh",
    installable: "one_click",
    source: { kind: "npm", package: "@deepseek-ai/dsh" },
    manualHint: null,
    npmPackage: "@deepseek-ai/dsh",
    installer: "dsh",
    hasConfig: false,
    scripts: "none",
    estimatedBytes: 1.6 * GB,
    manualGuide: null,
  },
  {
    id: "mcode",
    installable: "one_click",
    source: { kind: "npm", package: "@minimax-ai/code" },
    manualHint: null,
    npmPackage: "@minimax-ai/code",
    installer: "mcode",
    hasConfig: true,
    scripts: "required",
    estimatedBytes: 1.2 * GB,
    manualGuide: null,
  },
  {
    id: "claude-code",
    installable: "one_click",
    source: { kind: "npm", package: "@anthropic-ai/claude-code" },
    manualHint: null,
    npmPackage: "@anthropic-ai/claude-code",
    installer: "claude-code",
    hasConfig: true,
    scripts: "required",
    estimatedBytes: 0.9 * GB,
    manualGuide: null,
  },
  {
    id: "codex",
    installable: "one_click",
    source: { kind: "npm", package: "@openai/codex" },
    manualHint: null,
    npmPackage: "@openai/codex",
    installer: "codex",
    hasConfig: true,
    scripts: "none",
    estimatedBytes: 1.1 * GB,
    manualGuide: null,
  },
  {
    id: "cc-haha",
    installable: "manual",
    source: { kind: "manual" },
    manualHint: "NexusCore 不自动下载 cc-haha，只调用你自己装的。按引导装官方版后复扫，或手选 sidecar。",
    npmPackage: null,
    installer: null,
    hasConfig: false,
    scripts: "none",
    estimatedBytes: 0,
    manualGuide: {
      url: "https://cchaha.ai/en/start/install/",
      steps: [
        "从官方页面下载你系统的安装包（Linux 有 AppImage/.deb/.rpm，Windows 有安装程序）",
        "装好后回到这里点「复扫」，NexusCore 会去官方默认位置找 sidecar",
        "复扫没找到就手选：选 claude-sidecar 开头的文件（Linux .deb 在 /opt/Claude Code Haha/ 下面）",
      ],
      pick: "claude-sidecar 可执行文件",
    },
  },
  {
    id: "antigravity",
    installable: "manual",
    source: { kind: "manual" },
    manualHint: "需官方安装并登录；账号受限时走官方申诉 https://antigravity.google.com/appeal ，不绕过限制。",
    npmPackage: null,
    installer: null,
    hasConfig: false,
    scripts: "none",
    estimatedBytes: 0,
    manualGuide: {
      url: "https://antigravity.google.com/",
      steps: [
        "按官方方式安装 agy（Linux/macOS 是安装脚本，默认落 ~/.local/bin/agy；Windows 在 %LOCALAPPDATA%\\agy\\bin）",
        "自己先在终端跑一次 agy 完成官方登录，NexusCore 不碰你的账号",
        "回来点「复扫」；没找到就手选 agy 可执行文件。账号受限走官方申诉，不绕过限制",
      ],
      pick: "agy 可执行文件",
    },
  },
  {
    id: "hermes",
    installable: "manual",
    source: { kind: "manual" },
    manualHint: "按引导装官方版后复扫，或手选 hermes 入口。不用手写 JSON。",
    npmPackage: null,
    installer: null,
    hasConfig: false,
    scripts: "none",
    estimatedBytes: 0,
    manualGuide: {
      url: "https://hermes-agent.nousresearch.com/",
      steps: [
        "按官方方式安装 Hermes（Linux/macOS 安装脚本默认把入口放 ~/.local/bin/hermes，安装本身要一会儿）",
        "回来点「复扫」；没找到就手选 hermes 可执行文件，或者选含 entry.py 的 runtime 目录",
        "供应商配置在 NexusCore 设置里配，它写进托管目录，不动你自己的 ~/.hermes",
      ],
      pick: "hermes 可执行文件，或含 entry.py 的 runtime 目录",
    },
  },
];

export function catalogEntry(harness: string): CatalogEntry | undefined {
  return CATALOG.find((entry) => entry.id === harness);
}

export function detectVia(
  entry: CatalogEntry,
  descriptor: { installed: boolean; availability: string; detection?: { source: string } | null | undefined },
  ctx: { hasConfigFile: boolean; slotCount: number },
): DetectedVia {
  // A10：适配器自己报的探测来源是事实，下面的推断只给旧描述兜底。
  const source = descriptor.detection?.source;
  if (source && source !== "none" && descriptor.installed) return source as DetectedVia;
  if (source === "none") return "none";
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
