import type { SpawnOptions } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, type Stats } from "node:fs";
import { arch as osArch, homedir, platform as osPlatform } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  ADAPTER_PROTOCOL_VERSION,
  ERROR_CODES,
  NxcError,
  type AdapterEvent,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
  type HarnessDescriptor,
  type Usage,
} from "@nexuscore/contracts";
import {
  composeMemoryInjectionText,
  manifestBase,
  manifestWarningEvent,
  recordInjection,
  sha256Hex,
  type InjectionManifestEntry,
} from "../memory/harness-control.js";
import { assembleChildEnv } from "./child-env.js";
import {
  RunDiagnostics,
  abortError,
  finalizeRun,
  isRealChild,
  killTree,
  killTreeAndWait,
  launchSpecFor,
  realSpawn,
  resolveWorkspace,
  runLineChild,
  spawnFailureFor,
  writeStdin,
} from "./common/process.js";
import { classifiedError, clip, redact } from "./common/errors.js";
import { fakeChild } from "./common/fake.js";
import { resultErrorText, resumeArg } from "./common/claude-transcript.js";
import { hasNativeImages, streamJsonUserMessage } from "./common/attachments.js";
import { removeTempFile, writeRestrictedTemp } from "./temp-files.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";
import { detectionEnv, findNamedExecutable, findOnPath, isExecutableFile } from "./common/detect.js";
import type { HarnessDetection } from "@nexuscore/contracts";

/**
 * sidecar 按文件名前缀找，不写死三元组，但也不能什么都收。
 * A10 只按前缀扫，留了三个名字缺口（2026-12-21 补）：Linux 上一个
 * 带可执行位的 Windows `.exe`（比如用户从 Windows 机器把整个目录
 * 拷过来，或者旧测试那种软链）会被当成入口，spawn 才炸；目录里
 * 同时有 x86_64 和 aarch64 时按字典序拿第一个，架构对不对全看运气；
 * Tauri 打包也可能把 sidecar 改名成裸的 `claude-sidecar`（Windows
 * `claude-sidecar.exe`），这个形态要认。实测过的名字：Windows
 * `claude-sidecar-x86_64-pc-windows-msvc.exe`、Linux .deb 的
 * `claude-sidecar-x86_64-unknown-linux-gnu`（只按文件名定位，
 * 没读过它的任何文件内容）。arm64/macOS 的三元组没实测过，
 * 规则按「平台词对得上、架构词对得上」写，覆盖不到还能手选。
 */
const SIDECAR_PREFIX = "claude-sidecar";

/** 名字里带了别的平台的词就不是本机的；裸名字和本平台三元组都收。 */
export function sidecarNameOk(name: string, platform: NodeJS.Platform, arch: string): boolean {
  if (!name.startsWith(SIDECAR_PREFIX)) return false;
  const rest = name.slice(SIDECAR_PREFIX.length).toLowerCase();
  if (rest !== "" && rest !== ".exe" && !rest.startsWith("-")) return false;
  if (/\.(json|txt|md|log|bak|old|sha256)$/.test(rest)) return false;
  const isExe = rest.endsWith(".exe");
  if (platform === "win32" ? !isExe : isExe) return false;
  const platformWords: Record<string, string[]> = {
    win32: ["windows", "win32", "msvc"],
    linux: ["linux"],
    darwin: ["darwin", "apple", "macos"],
  };
  const mine = platformWords[platform] ?? [];
  const others = Object.entries(platformWords).filter(([k]) => k !== platform).flatMap(([, v]) => v);
  if (others.some((w) => rest.includes(w))) return false;
  void mine;
  // 架构同理：名字里写了别的架构就跳过，没写（裸名字）收。
  const archWords: Record<string, string[]> = {
    x64: ["x86_64", "x64", "amd64"],
    arm64: ["aarch64", "arm64"],
    ia32: ["i686", "i386", "x86-"],
  };
  const otherArch = Object.entries(archWords).filter(([k]) => k !== arch).flatMap(([, v]) => v);
  if (otherArch.some((w) => rest.includes(w))) return false;
  return true;
}

/**
 * cc-haha 的版本号从哪来。CLI 自己报的不能用：2026-12-21 黑盒实测
 * v0.9.6 的 sidecar `--version` 回 `999.0.0-local (Claude Code)`，
 * 那是个占位符，写进界面就是编数字。真版本在桌面包的元数据里：
 * Linux .deb 的包名 `claude-code-desktop`（官方 .deb 控制信息实测），
 * 装好后在 dpkg status 里；路径里带版本号的（AppImage 文件名、
 * 版本化安装目录）也能读。两样都没有就如实说未知，并给文件指纹，
 * canary 靠指纹判断「换没换二进制」不靠版本号。
 */
export function ccHahaVersion(exe: string, dpkgStatus: string | null): { version: string | null; source: string | null } {
  if (dpkgStatus !== null && exe.includes("Claude Code Haha")) {
    try {
      const text = readFileSync(dpkgStatus, "utf8");
      for (const stanza of text.split(/\n\n+/)) {
        if (!/^Package:\s*claude-code-desktop\s*$/m.test(stanza)) continue;
        if (!/^Status:.*\binstalled\b/m.test(stanza)) continue;
        const version = stanza.match(/^Version:\s*(\S+)\s*$/m)?.[1];
        if (version) return { version, source: `${dpkgStatus}（claude-code-desktop）` };
      }
    } catch {
      // 没装 .deb 或读不了，往下走
    }
  }
  const inPath = exe.match(/(?:cc-haha|claude-code-desktop|Claude Code Haha)[-_ v]*(\d+\.\d+\.\d+(?:[-.][A-Za-z0-9.]+)?)/i)?.[1];
  if (inPath) return { version: inPath, source: "安装路径里的版本号" };
  return { version: null, source: null };
}

/**
 * sidecar 文件指纹只用大小和 mtime。我们说过不读它的文件内容，
 * 哈希也算读，所以不哈希——换了二进制大小或 mtime 几乎必然变，
 * 够 canary 判断「还是不是验过的那份」，不够的地方如实标。
 */
export function sidecarFingerprint(exe: string): string | null {
  try {
    const stat = statSync(exe);
    return `${stat.size}B@${new Date(stat.mtimeMs).toISOString()}`;
  } catch {
    return null;
  }
}
const RESULT_MESSAGE_LIMIT = 500;

export interface SpawnedProcess {
  stdin?: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  pid?: number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

export type SpawnImpl = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => SpawnedProcess;

export interface CcHahaOptions {
  /** 用户 home，用来找 shim 与登录文件。默认 os.homedir()。 */
  homeDir?: string;
  /** cc-haha 安装根。默认 <home>/.local/share/cc-haha-cli。 */
  ccHome?: string;
  /** NexusCore 数据目录，用来放超长 prompt 与默认工作目录。 */
  dataDir?: string;
  /** grok-official 本地代理地址（测试/部署可覆盖）。 */
  grokProxyUrl?: string;
  platform?: NodeJS.Platform;
  spawnImpl?: SpawnImpl;
  /**
   * D-042：cc-haha 受管配置/数据目录。设置后 spawn env 带 `CLAUDE_CONFIG_DIR`，
   * session/历史/视图/缓存/设置都落在该目录，不写用户默认 `~/.claude`。未传 = 旧行为。
   */
  isolatedConfigDir?: string;
  envPath?: string;
  env?: NodeJS.ProcessEnv;
  /** 额外扫描 sidecar 的目录（测试注入，替代系统级默认位置）。 */
  systemDirs?: string[];
  arch?: string;
  /** dpkg status 路径（Linux .deb 版本来源）；null 关掉。测试注入。 */
  dpkgStatusPath?: string | null;
}

interface RunState {
  child: SpawnedProcess | null;
  settingsFile: string | null;
  aborted: boolean;
  settled: boolean;
  finishAbort: (() => void) | null;
}

const CAPABILITIES: HarnessDescriptor["capabilities"] = {
  streaming: true,
  resume: true,
  cancel: true,
  models: true,
  slots: false,
  profiles: false,
  // A2 黑盒实测（v0.9.6 --help）：effort 没有 auto，传 auto 是硬错误
  // 直接退出（官方只警告），手册那份列表过期了。
  permission_modes: ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions", "auto"],
  efforts: ["low", "medium", "high", "xhigh", "max", "ultracode"],
};

function fileStat(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (record && typeof record["text"] === "string") parts.push(record["text"]);
  }
  return parts.join("");
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}



/** 把「有新数据」收成一个可等待的门，避免漏掉 await 之前发生的事件。 */


interface CcPendingTool { callId: string; name: string; json: string; initial: Record<string, unknown> }
interface CcStreamState {
  textN: number; reasoningN: number; toolN: number;
  /**
   * 这条消息的文本/推理流过增量没有。必须分开记，也不能在 assistant
   * 到达时清：cc-haha 把一条消息按块拆成多个 assistant 帧（先
   * thinking 后 text，2026-12-21 真 stdout 录到的），在第一个帧
   * 清掉标记，第二个帧的整段文本就会再发一遍——界面上每句都双份。
   * 清理点是下一条消息的 message_start。
   */
  streamedText: boolean;
  streamedThinking: boolean;
  seenTools: Set<string>;
  pendingTools: Map<number, CcPendingTool>;
}
function ccToolCall(turnId: string, callId: string, tool: string, input: unknown): AdapterEvent {
  return { type: "item.tool_call", data: { item_id: `${turnId}:tool:${callId}`, call_id: callId, tool, input: input ?? {} } };
}
function ccParsedToolInput(pending: CcPendingTool): unknown {
  if (pending.json.trim() === "") return pending.initial;
  try { return JSON.parse(pending.json) as unknown; } catch { return { _partial_json: pending.json }; }
}

export class CcHahaAdapter implements HarnessAdapter {
  readonly id = "cc-haha";
  /** A8：--mcp-config 同族旗表（A2 黑盒 help 证据），官方二进制零成本验过握手。 */
  readonly tool_channel = "mcp_stdio" as const;
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;

  private readonly homeDir: string;
  private readonly ccHome: string;
  private readonly platform: NodeJS.Platform;
  private readonly spawnImpl: SpawnImpl;
  private readonly dataDirOf: () => string;
  private readonly grokProxyUrl: string | null;
  private readonly isolatedConfigDir: string | undefined;
  private readonly detectEnv: NodeJS.ProcessEnv;
  private readonly systemDirs: string[] | undefined;
  private readonly arch: string;
  private readonly dpkgStatusPath: string | null;

  constructor(options: CcHahaOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.ccHome = options.ccHome ?? join(this.homeDir, ".local", "share", "cc-haha-cli");
    this.platform = options.platform ?? osPlatform();
    this.spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => realSpawn(command, args, spawnOptions) as SpawnedProcess);
    this.isolatedConfigDir = options.isolatedConfigDir;
    this.detectEnv = detectionEnv(options.env, options.envPath);
    this.systemDirs = options.systemDirs;
    this.arch = options.arch ?? osArch();
    this.dpkgStatusPath = options.dpkgStatusPath !== undefined ? options.dpkgStatusPath : this.platform === "linux" ? "/var/lib/dpkg/status" : null;
    const injected = options.dataDir;
    this.dataDirOf = injected !== undefined ? () => injected : () => process.env["NEXUSCORE_DATA_DIR"] || join(homedir(), ".nexuscore");
    // A13：7899 是真测当天那台机器的本地代理，不许再当所有人的默认。
    // 配了才注入；没配就让 cc-haha 用它自己的默认，起不来它自己会报错。
    this.grokProxyUrl =
      options.grokProxyUrl ??
      process.env["NEXUSCORE_CC_HAHA_GROK_PROXY_URL"] ??
      process.env["CC_HAHA_GROK_OFFICIAL_PROXY_URL"] ??
      null;
  }

  detected_executable(): { command: string; prefix: string[] } | null {
    const found = this.command();
    return found ? { command: found.command, prefix: found.prefix } : null;
  }

  async describe(): Promise<HarnessDescriptor> {
    const found = this.command();
    const installed = found !== null;
    const oauth = join(this.homeDir, ".claude", "cc-haha", "grok-oauth.json");
    const providers = join(this.homeDir, ".claude", "cc-haha", "providers.json");
    const configured = fileStat(oauth)?.isFile() === true || fileStat(providers)?.isFile() === true;

    const versionInfo = found ? ccHahaVersion(found.command, this.dpkgStatusPath) : { version: null, source: null };
    const fingerprint = found ? sidecarFingerprint(found.command) : null;
    const sizeNote = fingerprint ? localized(loc(` 入口指纹 ${fingerprint}。`, ` Entry point fingerprint: ${fingerprint}.`)) : "";

    // A1：装好又登录了也只是「已配置」，没真测过就是 unverified，ready 由注册表按矩阵推导。
    let availability: HarnessDescriptor["availability"] = "unverified";
    let reason: string | null = null;
    if (!installed) {
      availability = "not_installed";
      reason = this.notFoundReason();
    } else if (!configured) {
      availability = "not_configured";
      reason = localized(loc("未发现 cc-haha 的登录/供应商配置", "No cc-haha login or provider configuration was found"));
    }

    return {
      id: "cc-haha",
      name: "cc-haha",
      description: localized(loc(`cc-haha sidecar 驱动，纯黑盒调用你自己装的官方二进制；版本读桌面包元数据（CLI 自己报的是占位符，不能用）。${sizeNote}`, `cc-haha sidecar driver that only calls the official binary you installed yourself, black-box. The version comes from the desktop package metadata, because the CLI only reports a placeholder.${sizeNote}`)).trim(),
      installed,
      version: versionInfo.version,
      auth_state: configured ? "configured" : "missing",
      install_state: !installed ? "not_installed" : !configured ? "installed_unconfigured" : "configured",
      availability,
      unavailable_reason: reason,
      capabilities: CAPABILITIES,
      // A13：包内不再塞一个写死的 grok-4.7 当默认。模型目录来自实例
      // 绑的供应商（拉 /models 或手填）；没绑供应商时沿用 cc-haha
      // 自己当前激活的那个，NexusCore 不知道它叫什么就不编。
      models: [],
      detection: found ? { ...found.detection, version_source: versionInfo.source } : {
        source: "none",
        path: null,
        version_source: null,
        reason: this.notFoundReason(),
        executable: null,
      },
    };
  }

  run(input: AdapterRunInput): AdapterRun {
    const state: RunState = {
      child: null,
      settingsFile: null,
      aborted: input.signal.aborted,
      settled: false,
      finishAbort: null,
    };

    const cancel = async (): Promise<void> => {
      if (state.aborted) {
        state.finishAbort?.();
        return;
      }
      state.aborted = true;
      if (state.child) {
        if (isRealChild(state.child)) {
          await killTreeAndWait(state.child, this.platform);
        } else {
          killTree(state.child, this.platform);
        }
      }
      state.finishAbort?.();
    };

    if (!input.signal.aborted) {
      input.signal.addEventListener("abort", () => void cancel(), { once: true });
    }

    return {
      events: this.produce(input, state),
      cancel,
    };
  }

  private notFoundReason(): string {
    return localized(loc("没找到 cc-haha（受管目录、PATH 和官方默认位置都没有 sidecar 或 cc-haha 入口）。按安装中心的引导从官方 Releases 装，装完点复扫；已经装在别处就手选 sidecar 文件", "cc-haha wasn't found (no sidecar or cc-haha entry point in the managed directory, on PATH, or in the official default locations). Install it from the official Releases using the install center's guide and rescan, or pick the sidecar file by hand if it lives somewhere else"));
  }

  /** 目录里按前缀找 sidecar。Windows 认 .exe，其它平台要可执行位。 */
  private sidecarIn(dir: string): string | null {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return null;
    }
    const candidates = entries
      .filter((name) => sidecarNameOk(name, this.platform, this.arch))
      // 带本机三元组的优先于裸名字：同目录里两份都在时，官方包里的
      // 那份带三元组，裸的多半是用户自己放的副本或软链。
      .sort((a, b) => b.length - a.length || a.localeCompare(b));
    for (const entry of candidates) {
      const full = join(dir, entry);
      if (this.platform === "win32" ? fileStat(full)?.isFile() === true : isExecutableFile(full, this.platform)) {
        return full;
      }
    }
    return null;
  }

  /**
   * A10：手选路径 → 受管目录的 sidecar → PATH 上的 cc-haha → 官方默认
   * 位置（~/.local/bin；Linux .deb 装到 /opt/Claude Code Haha/.../binaries，
   * A2 黑盒确认）。sidecar 要带 `cli --app-root <它所在的目录>`，普通
   * 入口直接跑。版本在 describe 里读桌面包元数据，不读二进制内容，
   * 也不信 CLI 自己报的占位符。
   */
  private command(): { command: string; prefix: string[]; detection: HarnessDetection } | null {
    const wrap = (exe: string, source: HarnessDetection["source"], reason: string) => ({
      command: exe,
      prefix: basename(exe).startsWith(SIDECAR_PREFIX) ? ["cli", "--app-root", dirname(exe)] : [],
      detection: {
        source,
        path: exe,
        version_source: null,
        reason,
        executable: isExecutableFile(exe, this.platform),
      },
    });
    const configured = this.readConfigExe();
    if (configured !== null) {
      return fileStat(configured)?.isFile() === true ? wrap(configured, "config", localized(loc("用你在安装中心选的路径", "Using the path you picked in the install center"))) : null;
    }
    const managed = this.sidecarIn(this.ccHome);
    if (managed) return wrap(managed, "default_location", localized(loc(`在 cc-haha 目录 ${this.ccHome} 找到 sidecar`, `Found the sidecar in the cc-haha directory ${this.ccHome}`)));
    const onPath = findOnPath(["cc-haha"], this.detectEnv["PATH"] ?? "", this.platform);
    if (onPath) return wrap(onPath, "path", localized(loc("在 PATH 上找到 cc-haha", "Found cc-haha on PATH")));
    const localBin = findNamedExecutable(join(this.homeDir, ".local", "bin"), "cc-haha", this.platform);
    if (localBin) return wrap(localBin, "default_location", localized(loc("在 ~/.local/bin 找到 cc-haha 入口", "Found the cc-haha entry point in ~/.local/bin")));
    const systemDirs =
      this.systemDirs ??
      (this.platform === "linux"
        ? ["/opt/Claude Code Haha/resources/app.asar.unpacked/src-tauri/binaries"]
        : []);
    for (const dir of systemDirs) {
      const sidecar = this.sidecarIn(dir);
      if (sidecar) return wrap(sidecar, "default_location", localized(loc(`在官方安装位置 ${dir} 找到 sidecar`, `Found the sidecar in the official install location ${dir}`)));
    }
    return null;
  }

  private readConfigExe(): string | null {
    try {
      const parsed: unknown = JSON.parse(
        readFileSync(join(this.dataDirOf(), "harness", "cc-haha", "config.json"), "utf8"),
      );
      const exe = asRecord(parsed)?.["exe"];
      return typeof exe === "string" && exe.trim() !== "" ? exe : null;
    } catch {
      return null;
    }
  }

  private async *produce(input: AdapterRunInput, state: RunState): AsyncGenerator<AdapterEvent> {
    if (state.aborted) throw abortError();

    const launched = this.command();
    if (!launched) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        this.notFoundReason(),
        localized(loc("按安装中心引导装官方版后复扫，或手选 sidecar", "Install the official version from the install center's guide and rescan, or pick the sidecar by hand")),
      );
    }

    this.assertArgs(input);
    const cwd = this.resolveCwd(input);
    const memoryText = this.memoryTextOf(input);
    // 受管注入文本放在用户消息之前，用 --- 分隔；无注入时 prompt 与旧行为逐字节一致。
    const promptText = memoryText === "" ? input.text : `${memoryText}\n\n---\n\n${input.text}`;
    // A9：prompt 走 stdin。短的进 argv 进程列表能读到，长的以前靠
    // @文件，而同族官方实测 @文件根本不展开。
    const settings = this.placeRunSettings(input, state);
    const settingsPath = settings.path;

    // 续接按 transcript 路径传（见 common/claude-transcript.ts）：
    // cc-haha 只在当前 cwd 的项目目录里找 ID，任务隔离切过工作区的
    // 成员裸传 ID 必然 SESSION_NOT_FOUND。供应商和模型只在实例或
    // 会话真选了的时候注入，没选就沿用 cc-haha 自己激活的那个。
    const configDir = input.instance_run?.home_path ?? this.isolatedConfigDir ?? join(this.homeDir, ".claude");
    const args = [
      ...launched.prefix,
      ...(input.harness_session_id ? ["--resume", resumeArg(configDir, input.harness_session_id, cwd)] : []),
      "-p",
      ...(input.model ? ["--model", input.model] : []),
      ...(settingsPath !== null ? ["--settings", settingsPath] : []),
      ...(input.effort ? ["--effort", input.effort] : []),
      // A7：预设映射的原生旗。逐动作审批通道没黑盒验证过，要询问的
      // 动作会被原生自动拒绝，能力声明和每轮警告都明说了。
      ...(() => {
        const mode = input.permission ? input.permission.native_mode : input.permission_mode;
        return mode ? ["--permission-mode", mode] : [];
      })(),
      // A8：本轮桥是唯一 MCP 来源，只放行清单里的 nexuscore 工具；
      // capability 在 0600 配置里，argv 只有路径。注入文本的增量规划
      // 在 runtime（planInjection），这里拼到的已经是本轮该投的那份，
      // 不再每轮把整份模板塞进历史。
      ...(input.tool_channel
        ? [
            "--mcp-config",
            input.tool_channel.mcp_config_file,
            "--strict-mcp-config",
            ...(input.tool_channel.tools.length > 0
              ? [
                  "--allowedTools",
                  [...input.tool_channel.tools.map((t) => `mcp__${input.tool_channel!.server_name}__${t.replaceAll(".", "_")}`),
                   ...(input.tool_channel.extra_allowed_tools ?? [])].join(","),
                ]
              : []),
          ]
        : []),
      "--verbose",
      "--output-format",
      "stream-json",
      // D3：带图才切 stream-json 输入。官方 sidecar 黑盒实测，桩在
      // 供应商请求里抓到了完整图片块（stage7-attachments 证据）。
      ...(hasNativeImages(input) ? ["--input-format", "stream-json"] : []),
      // A13：以前没要 partial，stream_event 还被整段忽略，界面上是
      // 整段蹦出来。旗表是 A2 黑盒 help 证据，增量形态 2026-12-21
      // 对官方二进制真跑过（见 docs/evidence/stage5-claude/）。
      "--include-partial-messages",
    ];

    let child: SpawnedProcess;
    // A4：白名单组装，实例 home 优先于 D-042 的受管目录。供应商的
    // Base URL 和凭据在 instance_run.env 里，只活这一轮。
    const isolated = input.instance_run?.home_path ?? this.isolatedConfigDir;
    if (isolated !== undefined && isolated !== null) mkdirSync(isolated, { recursive: true });
    try {
      // .cmd shim 一律经 cmd.exe /d /s /c（以前直接 spawn .cmd，
      // Windows 上那条路根本起不来）；sidecar exe 直接起。
      const spec = launchSpecFor({
        exe: launched.command,
        args,
        platform: this.platform,
        options: {
          cwd,
          env: assembleChildEnv({
            injected: {
              ...(input.instance_run?.env ?? {}),
              ...(isolated ? { CLAUDE_CONFIG_DIR: isolated } : {}),
            },
          }),
          stdio: ["pipe", "pipe", "pipe"],
        },
      });
      child = this.spawnImpl(spec.command, spec.args, spec.options);
    } catch (error) {
      this.cleanup(state);
      throw this.spawnFailure(error);
    }
    state.child = child;
    writeStdin(child, hasNativeImages(input) ? streamJsonUserMessage(input, promptText) : promptText);

    // manifest 只在 spawn 成功之后写；写失败发可见警告，不静默吞（C10）。
    if (settings.control || isolated !== undefined) {
      const { warning } = recordInjection(
        this.dataDirOf(),
        this.manifestEntry(input, memoryText, settings, isolated ?? undefined),
      );
      if (warning !== null) yield manifestWarningEvent(warning);
    }

    let sawSession: string | null = input.harness_session_id;
    let sawSuccessResult = false;
    const stream: CcStreamState = {
      textN: -1, reasoningN: -1, toolN: 0,
      streamedText: false, streamedThinking: false,
      seenTools: new Set(),
      pendingTools: new Map(),
    };

    const queue: AdapterEvent[] = [];
    let failure: NxcError | null = null;

    const diagnostics = new RunDiagnostics();
    const noteRaw = (line: string): void => diagnostics.invalid(line);

    const pushSession = (id: string): void => {
      if (id === "" || id === sawSession) return;
      sawSession = id;
      queue.push({ type: "harness.session", data: { harness_session_id: id } });
    };

    const handleLine = (line: string): void => {
      const trimmed = line.trim();
      if (trimmed === "") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        noteRaw(trimmed);
        return;
      }
      const record = asRecord(parsed);
      if (!record || typeof record["type"] !== "string") {
        noteRaw(trimmed);
        return;
      }
      const produced = this.mapRecord(record, input.turn_id, stream, diagnostics, trimmed);
      if (produced.sessionId) pushSession(produced.sessionId);
      queue.push(...produced.events);
      if (produced.usage) queue.push({ type: "usage", data: { usage: produced.usage } });
      if (produced.fatal) failure = produced.fatal;
      if (produced.success) sawSuccessResult = true;
    };

    const abortWait = new Promise<never>((_, reject) => {
      state.finishAbort = () => reject(abortError());
      if (state.aborted) reject(abortError());
    });
    void abortWait.catch(() => undefined);
    try {
      const outcome = yield* runLineChild(
        child,
        {
          harness: "cc-haha",
          platform: this.platform,
          diagnostics,
          isAborted: () => state.aborted,
          abortWait,
          totalTimeoutMs: input.instance_run?.run_timeout_ms ?? null,
          isPaused: () => input.approval_waiting?.() ?? false,
        },
        (line) => {
          handleLine(line);
          const events = queue.splice(0);
          return { events, fatal: failure };
        },
      );
      for (const pending of stream.pendingTools.values()) {
        if (stream.seenTools.has(pending.callId)) continue;
        diagnostics.degraded("工具调用没等到 content_block_stop，入参可能是半截");
        yield ccToolCall(input.turn_id, pending.callId, pending.name, ccParsedToolInput(pending));
      }
      for (const unknownEvent of diagnostics.unknownEventItems()) yield unknownEvent;
      const warning = diagnostics.warning("cc-haha");
      if (warning) yield warning;
      const failed = finalizeRun({
        harness: "cc-haha",
        outcome,
        diagnostics,
        sawTerminal: sawSuccessResult,
        spawnFailure: (e) => this.spawnFailure(e),
      });
      if (failed) throw failed;
    } finally {
      state.settled = true;
      state.finishAbort = null;
      this.cleanup(state);
    }
  }

  /** argv 白名单，和 Claude 那边同一套口径。以前这家什么都不验，effort=auto 直接让二进制硬错误退出。 */
  private assertArgs(input: AdapterRunInput): void {
    const bad = (what: string, hint: string) => {
      throw new NxcError(ERROR_CODES.HARNESS_NOT_SUPPORTED, what, hint);
    };
    if (input.model && !/^[A-Za-z0-9._:/@+-]{1,128}$/.test(input.model)) {
      bad(localized(loc("model 含非法字符，已拒绝启动 cc-haha", "The model contains illegal characters, so cc-haha wasn't started")), localized(loc("model 只允许字母、数字与 . _ : / @ + -", "A model may only contain letters, digits, and . _ : / @ + -")));
    }
    if (input.effort && !CAPABILITIES.efforts.includes(input.effort)) {
      bad(localized(loc(`effort「${input.effort}」不在 cc-haha 支持列表内`, `Effort “${input.effort}” isn't in cc-haha's supported list`)), localized(loc("改用 low / medium / high / xhigh / max / ultracode（auto 在这家是硬错误）", "Use low / medium / high / xhigh / max / ultracode (auto is a hard error here)")));
    }
    const mode = input.permission ? input.permission.native_mode : input.permission_mode;
    if (mode && !CAPABILITIES.permission_modes.includes(mode)) {
      bad(localized(loc(`permission_mode「${mode}」不在 cc-haha 支持列表内`, `permission_mode “${mode}” isn't in cc-haha's supported list`)), localized(loc("改用权限预设，或原生档 default / acceptEdits / plan / dontAsk / bypassPermissions / auto", "Use a permission preset, or a native mode: default / acceptEdits / plan / dontAsk / bypassPermissions / auto")));
    }
    if (input.harness_session_id && !/^[A-Za-z0-9._-]{1,128}$/.test(input.harness_session_id)) {
      bad(localized(loc("harness_session_id 含非法字符，已拒绝启动 cc-haha", "harness_session_id contains illegal characters, so cc-haha wasn't started")), localized(loc("session id 只允许字母、数字与 . _ -", "A session id may only contain letters, digits, and . _ -")));
    }
  }

  private mapRecord(
    record: Record<string, unknown>,
    turnId: string,
    stream: CcStreamState,
    diagnostics: RunDiagnostics,
    rawLine: string,
  ): {
    events: AdapterEvent[];
    sessionId: string | null;
    usage: Usage | null;
    fatal: NxcError | null;
    success: boolean;
  } {
    const type = record["type"];
    const events: AdapterEvent[] = [];
    let sessionId: string | null = null;
    let usage: Usage | null = null;
    let fatal: NxcError | null = null;
    let success = false;

    if (type === "system" && record["subtype"] === "init") {
      if (typeof record["session_id"] === "string") sessionId = record["session_id"];
      return { events, sessionId, usage, fatal, success };
    }
    if (type === "system") {
      // A2：401 在 api_retry 里，它同样会重试满。不可重试的状态第一条就杀。
      if (record["subtype"] === "api_retry") {
        const status = typeof record["error_status"] === "number" ? record["error_status"] : null;
        if (status !== null && [400, 401, 403, 404].includes(status)) {
          fatal = classifiedError(
            { harness: "cc-haha", exit_code: null, stdout: rawLine, stderr: "", http_status: status },
            `cc-haha 上游回了 HTTP ${status}，重试也不会变，已提前结束这一轮`,
          );
        } else diagnostics.degraded("上游重试中（api_retry）");
        return { events, sessionId, usage, fatal, success };
      }
      if (record["subtype"] !== "status") diagnostics.unknown(`system/${String(record["subtype"] ?? "?")}`, rawLine);
      return { events, sessionId, usage, fatal, success };
    }

    if (type === "stream_event") {
      // A13 真流式。形态是 2026-12-21 对官方二进制录的（content_block
      // start/delta/stop，工具入参在 input_json_delta 里分片），和官方
      // Claude 同族。工具卡片等 stop 才发，免得入参是空的（BUG-A9-5
      // 在 Claude 那边犯过，这里别重犯）。
      const event = asRecord(record["event"]);
      if (!event) return { events, sessionId, usage, fatal, success };
      const index = typeof event["index"] === "number" ? event["index"] : -1;
      if (event["type"] === "message_start") { stream.streamedText = false; stream.streamedThinking = false; }
      if (event["type"] === "content_block_start") {
        const block = asRecord(event["content_block"]);
        if (block?.["type"] === "text") stream.textN += 1;
        else if (block?.["type"] === "thinking") stream.reasoningN += 1;
        else if (block?.["type"] === "tool_use") {
          stream.pendingTools.set(index, {
            callId: typeof block["id"] === "string" && block["id"] !== "" ? block["id"] : String(stream.toolN++),
            name: typeof block["name"] === "string" ? block["name"] : "unknown",
            json: "",
            initial: asRecord(block["input"]) ?? {},
          });
        }
      } else if (event["type"] === "content_block_delta") {
        const delta = asRecord(event["delta"]);
        if (delta?.["type"] === "text_delta" && typeof delta["text"] === "string") {
          stream.streamedText = true;
          if (stream.textN < 0) stream.textN = 0;
          events.push({ type: "item.text.delta", data: { item_id: `${turnId}:text:${stream.textN}`, delta: delta["text"] } });
        } else if (delta?.["type"] === "thinking_delta") {
          const thinking = typeof delta["thinking"] === "string" ? delta["thinking"] : typeof delta["text"] === "string" ? delta["text"] : null;
          if (thinking !== null) {
            stream.streamedThinking = true;
            if (stream.reasoningN < 0) stream.reasoningN = 0;
            events.push({ type: "item.reasoning.delta", data: { item_id: `${turnId}:reasoning:${stream.reasoningN}`, delta: thinking } });
          }
        } else if (delta?.["type"] === "input_json_delta" && typeof delta["partial_json"] === "string") {
          const pending = stream.pendingTools.get(index);
          if (pending) pending.json += delta["partial_json"];
        }
      } else if (event["type"] === "content_block_stop") {
        const pending = stream.pendingTools.get(index);
        if (pending) {
          stream.pendingTools.delete(index);
          if (!stream.seenTools.has(pending.callId)) {
            stream.seenTools.add(pending.callId);
            events.push(ccToolCall(turnId, pending.callId, pending.name, ccParsedToolInput(pending)));
          }
        }
      }
      return { events, sessionId, usage, fatal, success };
    }

    if (type === "assistant") {
      const message = asRecord(record["message"]);
      const content = message ? message["content"] : null;
      if (Array.isArray(content)) {
        for (const block of content) {
          const item = asRecord(block);
          if (!item || typeof item["type"] !== "string") continue;
          if (item["type"] === "text" && typeof item["text"] === "string") {
            if (stream.streamedText) continue;
            events.push({ type: "item.text.delta", data: { item_id: `${turnId}:text:${++stream.textN}`, delta: item["text"] } });
          } else if (item["type"] === "thinking") {
            if (stream.streamedThinking) continue;
            const thinking = typeof item["thinking"] === "string" ? item["thinking"] : typeof item["text"] === "string" ? item["text"] : null;
            if (thinking === null) continue;
            events.push({ type: "item.reasoning.delta", data: { item_id: `${turnId}:reasoning:${++stream.reasoningN}`, delta: thinking } });
          } else if (item["type"] === "tool_use") {
            const callId = typeof item["id"] === "string" && item["id"] !== "" ? item["id"] : String(stream.toolN++);
            if (stream.seenTools.has(callId)) continue;
            stream.seenTools.add(callId);
            for (const [i, pending] of stream.pendingTools) if (pending.callId === callId) stream.pendingTools.delete(i);
            events.push(ccToolCall(turnId, callId, typeof item["name"] === "string" ? item["name"] : "unknown", item["input"] ?? null));
          }
        }
      }
      return { events, sessionId, usage, fatal, success };
    }
    if (type === "user") {
      const message = asRecord(record["message"]);
      const content = message ? message["content"] : null;
      if (Array.isArray(content)) {
        for (const block of content) {
          const item = asRecord(block);
          if (!item || item["type"] !== "tool_result") continue;
          const isError = item["is_error"] === true;
          const text = contentText(item["content"]);
          const callId =
            typeof item["tool_use_id"] === "string" && item["tool_use_id"] !== ""
              ? item["tool_use_id"]
              : String(stream.toolN++);
          events.push({
            type: "item.tool_result",
            data: {
              item_id: `${turnId}:tool:${callId}`,
              call_id: callId,
              status: isError ? "error" : "ok",
              output: text,
              error: isError ? text : null,
            },
          });
        }
      }
      return { events, sessionId, usage, fatal, success };
    }

    if (type === "result") {
      if (typeof record["session_id"] === "string") sessionId = record["session_id"];
      const rawUsage = asRecord(record["usage"]);
      if (rawUsage) {
        const input = numberOrNull(rawUsage["input_tokens"]);
        const output = numberOrNull(rawUsage["output_tokens"]);
        const cacheRead = numberOrNull(rawUsage["cache_read_input_tokens"]);
        const cacheWrite = numberOrNull(rawUsage["cache_creation_input_tokens"]);
        // cc-haha（Claude Code 风格）不带 total_tokens：provider 显式给了就优先用，
        // 否则对非空且 ≥0 的分量求和；一个分量都没有则保持 null 表示未知。
        const parts = [input, output, cacheRead, cacheWrite].filter(
          (n): n is number => n !== null && n >= 0,
        );
        const explicitTotal = numberOrNull(rawUsage["total_tokens"]);
        const total = explicitTotal ?? (parts.length > 0 ? parts.reduce((a, b) => a + b, 0) : null);
        usage = {
          input_tokens: input,
          output_tokens: output,
          cache_read_tokens: cacheRead,
          cache_write_tokens: cacheWrite,
          reasoning_tokens: null,
          total_tokens: total,
          source: "provider",
          final: true,
        };
      }
      if (record["is_error"] === true) {
        const text = resultErrorText(record, "cc-haha 返回错误");
        fatal = classifiedError(
          { harness: "cc-haha", exit_code: 1, stdout: rawLine, stderr: "", message: text },
          redact(clip(text, RESULT_MESSAGE_LIMIT)) || "cc-haha 返回错误",
        );
      } else {
        success = true;
      }
      return { events, sessionId, usage, fatal, success };
    }

    diagnostics.unknown(String(type), rawLine);
    return { events, sessionId, usage, fatal, success };
  }

  private resolveCwd(input: AdapterRunInput): string {
    return resolveWorkspace(input.workspace_path, () => {
      const dir = join(this.dataDirOf(), "workspaces", input.session_id);
      mkdirSync(dir, { recursive: true });
      return dir;
    }, fileStat);
  }

  /** 受管注入文本：未传 memory_injection 时为空串（既有行为不变）。 */
  private memoryTextOf(input: AdapterRunInput): string {
    return input.memory_injection ? composeMemoryInjectionText(input.memory_injection) : "";
  }

  /** 审计条目：只记录相对 dataDir 的临时文件与哈希，绝不记录 OAuth 等用户文件。 */
  private manifestEntry(
    input: AdapterRunInput,
    memoryText: string,
    settings: { path: string | null; payloadHash: string; control: boolean },
    isolated: string | undefined,
  ): InjectionManifestEntry {
    const control = settings.control;
    return {
      ...manifestBase({
        adapter: "cc-haha",
        // describe 按规范不跑 --version，版本就是不知道；canary 记录会
        // 另带 sidecar 指纹，这里不编一个版本号出来。
        adapterVersion: null,
        profile: input.harness_profile ?? null,
        sessionId: input.session_id,
        method: control
          ? memoryText === ""
            ? "managed_temp_settings"
            : "managed_temp_settings+prompt_prefix"
          : "managed_config_dir",
        injection: input.memory_injection ?? null,
        injectionText: memoryText,
        disabledSwitches: control
          ? ["autoMemoryEnabled=false", "autoDreamEnabled=false", "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1"]
          : [],
        isolation: isolated
          ? { mechanism: "managed_config_dir", path: isolated, user_global_config_untouched: true }
          : { mechanism: "none", path: null, user_global_config_untouched: true },
      }),
      target_paths: control && settings.path ? [`tmp/${basename(settings.path)}（本轮结束即删除）`] : [],
      original_hash: null,
      generated_hash: settings.payloadHash === "" ? sha256Hex(isolated ?? "") : settings.payloadHash,
      global_config_touched: false,
      restore_action: { kind: "ephemeral", note: "临时 settings 轮末删除；用户全局配置未改动" },
    };
  }


  /**
   * 写一份一次性 settings 文件。
   *
   * 绑了自定义供应商实例时，底子是实例受管 home 里的 settings.json
   * （A4 生成，含模型和 Base URL，不含凭据），这里只叠本轮的记忆开关；
   * 凭据走子进程 env，那条路 A2 黑盒验过、之后真调用也跑过。
   * 没绑供应商时不碰供应商配置，沿用 cc-haha 自己激活的那个；
   * 只有明确选了 Grok 模型才注入 grok-official 通道。
   */
  private placeRunSettings(
    input: AdapterRunInput,
    state: RunState,
  ): { path: string | null; payloadHash: string; control: boolean } {
    const model = input.model ?? null;
    const control = input.memory_injection !== null && input.memory_injection !== undefined;
    const run = input.instance_run ?? null;
    const write = (payload: Record<string, unknown>) => {
      if (control) {
        payload["autoMemoryEnabled"] = false;
        payload["autoDreamEnabled"] = false;
      }
      const content = JSON.stringify(payload, null, 2);
      let file: string;
      try {
        file = writeRestrictedTemp(this.dataDirOf(), "settings.json", content);
      } catch {
        throw new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          localized(loc("无法写入 cc-haha 临时设置文件", "The temporary cc-haha settings file couldn't be written")),
          localized(loc("检查数据目录是否可写", "Check that the data directory is writable")),
        );
      }
      state.settingsFile = file;
      return { path: file, payloadHash: sha256Hex(content), control };
    };
    if (run !== null && run.provider_protocol !== "official_subscription") {
      let payload: Record<string, unknown> = {};
      const managed = run.config_files[0];
      if (managed !== undefined) {
        try {
          payload = JSON.parse(readFileSync(managed, "utf8")) as Record<string, unknown>;
        } catch {
          throw new NxcError(
            ERROR_CODES.HARNESS_EXEC_FAILED,
            localized(loc("实例受管 settings.json 读不了", "The instance's managed settings.json can't be read")),
            localized(loc("去设置里重新应用这个实例的受管配置", "Re-apply this instance's managed configuration in Settings")),
          );
        }
      }
      const env = {
        ...((payload["env"] as Record<string, string> | undefined) ?? {}),
        // 关掉订阅通道，免得自定义供应商被它盖掉。这条路 2026-12-20
        // 起在真实 cc-haha 上跑过团队、记忆和多轮续接。
        CC_HAHA_GROK_OAUTH_PROVIDER: "0",
        CC_HAHA_OPENAI_OAUTH_PROVIDER: "0",
        ...(model ? { ANTHROPIC_MODEL: model } : {}),
        ...(control ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {}),
      };
      payload = { ...payload, ...(model ? { model } : {}), env };
      delete payload["providerEnvOwner"];
      return write(payload);
    }
    // A13 的正题：没绑供应商、也没明确选 Grok 模型，就沿用用户当前
    // 供应商。旧代码在这里每轮强制 grok-official + grok-4.7 +
    // 127.0.0.1:7899 并清空 ANTHROPIC_BASE_URL，用户配的其他供应商
    // 全部失效，代理没起整家瘫痪。光「不注入」也不行：2026-12-21
    // 黑盒实测，CLAUDE_CONFIG_DIR 指着受管隔离目录时，CLI 不会回头
    // 看 HOME/.claude/settings.json，空隔离目录直接 Not logged in；
    // providers.json 放在隔离目录 cc-haha/ 下 CLI 也不认（那是桌面端
    // 的索引）。CLI 认的是 settings，所以把用户 settings.json 里
    // 供应商那部分白名单抄进受限临时文件（0600、用完即删，hooks/
    // permissions 不带），记忆开关叠在上面——两个 --settings 实测
    // 只有第一个生效，不能靠 CLI 合并。
    const grokChannel = model !== null && /^grok[-_.]/i.test(model);
    if (!grokChannel) {
      // 官方订阅实例走自己 home 的登录，用户 settings 不许漏进去。
      const inherited = run === null ? this.inheritedProviderSettings() : null;
      if (inherited === null) {
        if (!control) return { path: null, payloadHash: "", control };
        return write({ env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } });
      }
      const env = {
        ...(inherited["env"] as Record<string, string>),
        ...(model ? { ANTHROPIC_MODEL: model } : {}),
        ...(control ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {}),
      };
      return write({ ...inherited, ...(model ? { model } : {}), env });
    }
    // 明确选了 Grok 模型才走 Grok 官方通道：只引用 OAuth 文件路径，
    // 不读 grok-oauth.json。代理地址配了才注入，不再写死 7899。
    // 实例 home 里导入过 OAuth 的优先用那份。
    const instanceOauth = run?.home_path ? join(run.home_path, "cc-haha", "grok-oauth.json") : null;
    const oauthFile =
      instanceOauth !== null && fileStat(instanceOauth)?.isFile() === true
        ? instanceOauth
        : join(this.homeDir, ".claude", "cc-haha", "grok-oauth.json");
    const env: Record<string, string> = {
      CC_HAHA_OPENAI_OAUTH_PROVIDER: "0",
      OPENAI_CODEX_OAUTH_FILE: "",
      CC_HAHA_GROK_OAUTH_PROVIDER: "1",
      ...(this.grokProxyUrl ? { CC_HAHA_GROK_OFFICIAL_PROXY_URL: this.grokProxyUrl } : {}),
      GROK_OAUTH_FILE: oauthFile,
      ANTHROPIC_MODEL: model,
      ANTHROPIC_DEFAULT_FABLE_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      ANTHROPIC_BASE_URL: "",
      ANTHROPIC_AUTH_TOKEN: "",
    };
    if (control) env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"] = "1";
    return write({ model, providerEnvOwner: "grok-official", env });
  }

  /**
   * 用户当前供应商的 settings 片段（见 placeRunSettings 注释）。
   * 只认 ~/.claude/settings.json，其次 cc-haha/settings.json；
   * 只抄 model / providerEnvOwner / apiKeyHelper 和供应商 env 前缀，
   * 值不进日志。没有供应商信号就返回 null，让 CLI 自己报未登录。
   */
  private inheritedProviderSettings(): Record<string, unknown> | null {
    const candidates = [
      join(this.homeDir, ".claude", "settings.json"),
      join(this.homeDir, ".claude", "cc-haha", "settings.json"),
    ];
    for (const path of candidates) {
      let raw: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        raw = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      const env: Record<string, string> = {};
      const take = (k: string, v: unknown) => {
        if (typeof v === "string" && /^(ANTHROPIC_|CC_HAHA_|GROK_|OPENAI_|API_TIMEOUT_MS$)/.test(k)) env[k] = v;
      };
      const rawEnv = raw["env"];
      if (rawEnv !== null && typeof rawEnv === "object" && !Array.isArray(rawEnv)) {
        for (const [k, v] of Object.entries(rawEnv)) take(k, v);
      }
      // cc-haha/settings.json 的形态可能是顶层 ANTHROPIC_*，一并收。
      for (const [k, v] of Object.entries(raw)) take(k, v);
      const signal =
        env["ANTHROPIC_BASE_URL"] || env["ANTHROPIC_AUTH_TOKEN"] || env["ANTHROPIC_API_KEY"] ||
        env["CC_HAHA_GROK_OAUTH_PROVIDER"] === "1" || env["CC_HAHA_OPENAI_OAUTH_PROVIDER"] === "1" ||
        typeof raw["providerEnvOwner"] === "string" || typeof raw["apiKeyHelper"] === "string";
      if (!signal) continue;
      return {
        ...(typeof raw["model"] === "string" ? { model: raw["model"] } : {}),
        ...(typeof raw["providerEnvOwner"] === "string" ? { providerEnvOwner: raw["providerEnvOwner"] } : {}),
        ...(typeof raw["apiKeyHelper"] === "string" ? { apiKeyHelper: raw["apiKeyHelper"] } : {}),
        env,
      };
    }
    return null;
  }
  private cleanup(state: RunState): void {
    if (state.settingsFile) removeTempFile(this.dataDirOf(), state.settingsFile, "cc-haha settings");
    state.settingsFile = null;
  }

  private spawnFailure(error: unknown): NxcError {
    return spawnFailureFor("cc-haha", error, "检查 cc-haha 是否已安装");
  }
}

/** 测试用假子进程（A9 公共实现）。 */
export function fakeProcess(options: Parameters<typeof fakeChild>[0]): ReturnType<typeof fakeChild> {
  return fakeChild(options);
}
