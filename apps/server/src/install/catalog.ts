import {
  DETECTED_VIAS,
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
  /** 声明存双版，engine 出门时解析成契约的 ManualGuide（线上还是字符串）。 */
  manualGuide: { url: string; steps: LocalizedText[]; pick: LocalizedText } | null;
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
    estimatedBytes: Math.round(1.6 * GB),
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
    estimatedBytes: Math.round(1.2 * GB),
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
    estimatedBytes: Math.round(0.9 * GB),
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
    estimatedBytes: Math.round(1.1 * GB),
    manualGuide: null,
  },
  {
    id: "cc-haha",
    installable: "manual",
    source: { kind: "manual" },
    manualHint: loc("NexusCore 不自动下载 cc-haha，只调用你自己装的。按引导装官方版后复扫，或手选 sidecar。", "NexusCore doesn't download cc-haha automatically; it only calls the copy you installed yourself. Install the official version from the guide and rescan, or pick the sidecar by hand."),
    npmPackage: null,
    installer: null,
    hasConfig: false,
    scripts: "none",
    estimatedBytes: 0,
    manualGuide: {
      url: "https://cchaha.ai/en/start/install/",
      steps: [
        loc("从官方页面下载你系统的安装包（Linux 有 AppImage/.deb/.rpm，Windows 有安装程序）", "Download the installer for your system from the official page (AppImage/.deb/.rpm on Linux, an installer on Windows)"),
        loc("装好后回到这里点「复扫」，NexusCore 会去官方默认位置找 sidecar", "Come back here and hit Rescan — NexusCore looks for the sidecar in the official default locations"),
        loc("复扫没找到就手选：选 claude-sidecar 开头的文件（Linux .deb 在 /opt/Claude Code Haha/ 下面）", "If the rescan doesn't find it, pick it by hand: the file whose name starts with claude-sidecar (the Linux .deb puts it under /opt/Claude Code Haha/)"),
      ],
      pick: loc("claude-sidecar 可执行文件", "the claude-sidecar executable"),
    },
  },
  {
    id: "antigravity",
    installable: "manual",
    source: { kind: "manual" },
    manualHint: loc("需官方安装并登录；账号受限时走官方申诉 https://antigravity.google.com/appeal ，不绕过限制。", "It needs the official install and login. A restricted account goes through the official appeal at https://antigravity.google.com/appeal, never around the restriction."),
    npmPackage: null,
    installer: null,
    hasConfig: false,
    scripts: "none",
    estimatedBytes: 0,
    manualGuide: {
      url: "https://antigravity.google.com/",
      steps: [
        loc("按官方方式安装 agy（Linux/macOS 是安装脚本，默认落 ~/.local/bin/agy；Windows 在 %LOCALAPPDATA%\\agy\\bin）", "Install agy the official way (an install script on Linux/macOS, landing at ~/.local/bin/agy by default; %LOCALAPPDATA%\\agy\\bin on Windows)"),
        loc("自己先在终端跑一次 agy 完成官方登录，NexusCore 不碰你的账号", "Run agy once in a terminal yourself to finish the official sign-in; NexusCore doesn't touch your account"),
        loc("回来点「复扫」；没找到就手选 agy 可执行文件。账号受限走官方申诉，不绕过限制", "Come back and hit Rescan; if it isn't found, pick the agy executable by hand. A restricted account goes through the official appeal, never around the restriction"),
      ],
      pick: loc("agy 可执行文件", "the agy executable"),
    },
  },
  {
    id: "hermes",
    installable: "manual",
    source: { kind: "manual" },
    manualHint: loc("按引导装官方版后复扫，或手选 hermes 入口。不用手写 JSON。", "Install the official version from the guide and rescan, or pick the hermes entry point by hand. No hand-written JSON needed."),
    npmPackage: null,
    installer: null,
    hasConfig: false,
    scripts: "none",
    estimatedBytes: 0,
    manualGuide: {
      url: "https://hermes-agent.nousresearch.com/",
      steps: [
        loc("按官方方式安装 Hermes（Linux/macOS 安装脚本默认把入口放 ~/.local/bin/hermes，安装本身要一会儿）", "Install Hermes the official way (the Linux/macOS install script puts the entry point at ~/.local/bin/hermes by default, and the install itself takes a while)"),
        loc("回来点「复扫」；没找到就手选 hermes 可执行文件，或者选含 entry.py 的 runtime 目录", "Come back and hit Rescan; if it isn't found, pick the hermes executable by hand, or the runtime directory that contains entry.py"),
        loc("供应商配置在 NexusCore 设置里配，它写进托管目录，不动你自己的 ~/.hermes", "Configure the provider in NexusCore's Settings — it writes into the managed directory and leaves your own ~/.hermes alone"),
      ],
      pick: loc("hermes 可执行文件，或含 entry.py 的 runtime 目录", "the hermes executable, or the runtime directory that contains entry.py"),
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
  if (source && source !== "none" && descriptor.installed && (DETECTED_VIAS as readonly string[]).includes(source)) {
    return source as DetectedVia;
  }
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
