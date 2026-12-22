import type { SpawnOptions } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { spliceYamlBlock, yamlHasProviderApiKey } from "../providers/yaml-lite.js";
import {
  composeMemoryInjectionText,
  manifestBase,
  manifestWarningEvent,
  recordInjection,
  sha256Hex,
} from "../memory/harness-control.js";
import { assembleChildEnv } from "./child-env.js";
import {
  RunDiagnostics,
  abortError,
  childSpawnOptions,
  finalizeRun,
  killTree,
  realSpawn,
  resolveWorkspace,
  runLineChild,
  spawnFailureFor,
  writeStdin,
} from "./common/process.js";
import { classifiedError, clip, redact } from "./common/errors.js";
import { fakeChild } from "./common/fake.js";
import { removeTempFile, writeRestrictedTemp } from "./temp-files.js";
import { checkNpmPackage, readSlots, type SlotRecord } from "../install/slots.js";
import {
  classifyHomePath,
  detectionEnv,
  findNpmGlobalPackage,
  findOnPath,
  versionNearExecutable,
} from "./common/detect.js";
import type { HarnessDetection } from "@nexuscore/contracts";
import {
  ADAPTER_PROTOCOL_VERSION,
  ERROR_CODES,
  NxcError,
  type AdapterEvent,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
  type HarnessDescriptor,
  type ToolChannelHandle,
  type Usage,
} from "@nexuscore/contracts";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";

const MESSAGE_LIMIT = 500;
const PERMISSION_MODES = ["smart", "full", "off"];
const PACKAGE_NAME = "@minimax-ai/code";
const DEFAULT_MODEL = "minimax/MiniMax-M3.1-Flash";

export interface SpawnedProcess {
  stdout: Readable | null;
  stderr: Readable | null;
  stdin: Writable | null;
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

export interface McodeOptions {
  /** NexusCore 数据目录。默认 NEXUSCORE_DATA_DIR 或 ~/.nexuscore。 */
  dataDir?: string;
  /** 探测全局安装时用的 home。默认 os.homedir()。 */
  homeDir?: string;
  platform?: NodeJS.Platform;
  spawnImpl?: SpawnImpl;
  /** 启动 cli.js 的 node。默认 process.execPath。 */
  nodePath?: string;
  /**
   * D-042：受管 MINIMAX_DATA_DIR。config.json 的 data_dir 显式配置优先；
   * 两者皆无时沿用用户默认（不设置环境变量）。
   */
  isolatedDataDir?: string;
  envPath?: string;
  env?: NodeJS.ProcessEnv;
}

interface Entry {
  version: string;
  cli: string;
  home: string | null;
  detection: HarnessDetection;
  /** cli 是 JS 入口（用 Node 起）还是 PATH 上的可执行入口（直接起）。 */
  viaNode: boolean;
}

interface Config {
  root: string | null;
  dataDir: string | null;
  omitModelFlag: boolean;
  allowExternalHome: boolean;
}

interface RunState {
  child: SpawnedProcess | null;
  /** C10：--append-system-prompt-file 的临时文件，轮末删。 */
  systemPromptFile: string | null;
  aborted: boolean;
  settled: boolean;
  finishAbort: (() => void) | null;
}

const CAPABILITIES = {
  streaming: true,
  resume: true,
  cancel: true,
  models: true,
  slots: true,
  profiles: false,
  // S1 实测 effortOptions：default/low/medium/high/xhigh/max，default 就是不传。
  efforts: ["low", "medium", "high", "xhigh", "max"],
  permission_modes: [...PERMISSION_MODES],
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

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}


/** 把「有新数据」收成一个可等待的门，避免漏掉 await 之前发生的事件。 */



/**
 * 第六阶段黑盒实测（0.8.9）：mcode 自己播种的 config.yaml 就带原生
 * 记忆开关，旧结论「没有已验关闭开关」不成立。记忆接管轮次每轮都
 * 把四键关上——供应商物化的轮末还原会把上一轮的改动一起带走，
 * 只关一次不够。行级拼接只动这四键，文件其余部分（包括本轮物化
 * 的凭据）原样保留；写回保持 0600，因为轮次期间它可能含 Key。
 */
export function ensureMcodeNativeMemoryOff(dataDir: string): string[] {
  const file = join(dataDir, "config.yaml");
  mkdirSync(dataDir, { recursive: true });
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch { text = ""; }
  const switches: [string[], string[]][] = [
    [["memory", "enabled"], ["  enabled: false"]],
    [["memory", "v2_enabled"], ["  v2_enabled: false"]],
    [["memory", "v2", "writeEnabled"], ["    writeEnabled: false"]],
    [["memory", "v2", "recallEnabled"], ["    recallEnabled: false"]],
  ];
  for (const [path, lines] of switches) text = spliceYamlBlock(text, path, lines);
  const tmpFile = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    writeFileSync(tmpFile, text, { encoding: "utf8", mode: 0o600 });
    try { chmodSync(tmpFile, 0o600); } catch { /* Windows ACL 是打包阶段的事 */ }
    renameSync(tmpFile, file);
  } catch (error) {
    try { rmSync(tmpFile, { force: true }); } catch { /* 清理失败不掩盖原始错误 */ }
    throw error;
  }
  return ["memory.enabled=false", "memory.v2_enabled=false", "memory.v2.writeEnabled=false", "memory.v2.recallEnabled=false"];
}

/**
 * 工具桥走数据目录的 mcp.json（真调用验过：mcp__nexuscore__*，
 * stdio server 继承 exec 的环境）。文件里只写命令和 shim 路径，
 * 轮次 capability 只在 exec 环境的 NEXUSCORE_TOOL_BRIDGE_CONFIG
 * 指向的 0600 文件里，所以并发轮次各吃自己的桥，不会串身份。
 * 别人的 server 原样保留；坏 JSON 明确抛错，不悄悄覆盖。
 * 没有工具通道的轮次把 nexuscore 条目摘掉，免得 shim 因缺配置
 * 在启动时抛错拖慢这一轮。
 */
export function syncMcodeToolBridge(dataDir: string, channel: ToolChannelHandle | null): void {
  const file = join(dataDir, "mcp.json");
  let root: Record<string, unknown> = {};
  if (existsSync(file)) {
    const raw = readFileSync(file, "utf8");
    if (raw.trim() !== "") {
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch {
        throw new Error("mcp.json 不是合法 JSON，NexusCore 不会覆盖它");
      }
      const rec = asRecord(parsed);
      if (!rec) throw new Error("mcp.json 顶层不是对象，NexusCore 不会覆盖它");
      root = rec;
    }
  }
  const serversRaw = root["mcpServers"];
  if (serversRaw !== undefined && asRecord(serversRaw) === null) {
    throw new Error("mcp.json 的 mcpServers 不是对象，NexusCore 不会覆盖它");
  }
  const servers = asRecord(serversRaw) ?? {};
  if (channel) {
    servers[channel.server_name] = { command: channel.node_path, args: [channel.shim_path] };
  } else if (!("nexuscore" in servers)) {
    return;
  } else {
    delete servers["nexuscore"];
  }
  root["mcpServers"] = servers;
  mkdirSync(dataDir, { recursive: true });
  const tmpFile = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    writeFileSync(tmpFile, `${JSON.stringify(root, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    try { chmodSync(tmpFile, 0o600); } catch { /* 同上 */ }
    renameSync(tmpFile, file);
  } catch (error) {
    try { rmSync(tmpFile, { force: true }); } catch { /* 清理失败不掩盖原始错误 */ }
    throw error;
  }
}

export class McodeAdapter implements HarnessAdapter {
  readonly id = "mcode";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  // 第六阶段真调用验过：数据目录 mcp.json + 环境继承的 stdio 桥。
  readonly tool_channel = "mcp_stdio" as const;

  private readonly platform: NodeJS.Platform;
  private readonly spawnImpl: SpawnImpl;
  private readonly nodePath: string;
  private readonly homeDir: string;
  private readonly dataDirOf: () => string;
  private readonly isolatedDataDir: string | undefined;
  private readonly detectEnv: NodeJS.ProcessEnv;

  constructor(options: McodeOptions = {}) {
    this.isolatedDataDir = options.isolatedDataDir;
    this.detectEnv = detectionEnv(options.env, options.envPath);
    this.platform = options.platform ?? osPlatform();
    this.spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => realSpawn(command, args, spawnOptions) as SpawnedProcess);
    this.nodePath = options.nodePath ?? process.execPath;
    this.homeDir = options.homeDir ?? homedir();
    const injected = options.dataDir;
    this.dataDirOf =
      injected !== undefined ? () => injected : () => process.env["NEXUSCORE_DATA_DIR"] || join(homedir(), ".nexuscore");
  }

  async describe(): Promise<HarnessDescriptor> {
    const config = this.loadConfig();
    const entry = this.resolveEntry(config.root);
    const models = [
      { id: DEFAULT_MODEL, label: localized(loc("MiniMax M3.1 Flash（默认）", "MiniMax M3.1 Flash (default)")), is_default: true },
    ];
    const base = {
      id: "mcode",
      name: "minimax-code",
      description:
        localized(loc("minimax-code（mcode exec）。权限 smart / full / off；MiniMax 官方 Key 链路和 MCP 工具桥已真跑通，真账号登录还没跑。", "minimax-code (mcode exec). Permissions are smart / full / off; the official MiniMax key chain and the MCP tool bridge ran for real, while a real account sign-in has not.")),
      capabilities: CAPABILITIES,
      models,
    };
    if (!entry) {
      return {
        ...base,
        installed: false,
        version: null,
        auth_state: "missing",
        install_state: "not_installed",
        availability: "not_installed",
        unavailable_reason:
          localized(loc("没找到 MiniMax Code（PATH 上没有 mcode，npm 全局里也没有 @minimax-ai/code）。在安装中心一键装一个槽位，或者手选已有的安装目录", "MiniMax Code wasn't found (no mcode on PATH, and no @minimax-ai/code in the npm global install). One-click install a slot in the install center, or pick an existing install directory by hand")),
        detection: {
          source: "none",
          path: null,
          version_source: null,
          reason: localized(loc("受管槽位、PATH、npm 全局都找过了", "Managed slots, PATH and the npm global install were all checked")),
          executable: null,
        },
      };
    }
    const problem = this.dataDirProblem(config);
    if (problem !== null) {
      return {
        ...base,
        installed: true,
        version: entry.version === "" ? null : entry.version,
        detection: { ...entry.detection, external_home: true },
        auth_state: "blocked",
        install_state: "blocked",
        availability: "blocked",
        unavailable_reason: problem,
      };
    }
    const loggedIn = this.hasLogin(this.mcodeDataDir(config));
    const isolated = this.isolatedDataDir;
    return {
      ...base,
      installed: true,
      version: entry.version === "" ? null : entry.version,
      detection: { ...entry.detection, external_home: this.externalHome(config) },
      auth_state: loggedIn ? "configured" : "missing",
      install_state: loggedIn ? "configured" : "installed_unconfigured",
      availability: loggedIn ? "unverified" : "not_configured",
      unavailable_reason: loggedIn
        ? null
        : isolated !== undefined
          ? localized(loc(`未发现 mcode 登录态（auth.json 或 config.yaml 中的 apiKey）；在 NexusCore 隔离目录完成一次官方登录（MINIMAX_DATA_DIR=${isolated}），不会影响 ~/.minimax`, `No mcode login state was found (auth.json, or an apiKey in config.yaml). Complete one official login in the NexusCore isolated directory (MINIMAX_DATA_DIR=${isolated}); ~/.minimax won't be touched`))
          : localized(loc("未发现 mcode 登录态（auth.json 或 config.yaml 中的 apiKey）", "No mcode login state was found (auth.json, or an apiKey in config.yaml)")),
    };
  }

  run(input: AdapterRunInput): AdapterRun {
    const state: RunState = {
      child: null,
      systemPromptFile: null,
      aborted: input.signal.aborted,
      settled: false,
      finishAbort: null,
    };

    const cancel = async (): Promise<void> => {
      if (state.settled) return;
      if (state.aborted) {
        state.finishAbort?.();
        return;
      }
      state.aborted = true;
      if (state.child) killTree(state.child, this.platform);
      state.finishAbort?.();
    };

    const onAbort = (): void => { void cancel(); };
    if (!input.signal.aborted) {
      input.signal.addEventListener("abort", onAbort, { once: true });
    }
    const cleanupAbort = (): void => {
      input.signal.removeEventListener("abort", onAbort);
    };

    return {
      events: this.produce(input, state, cleanupAbort),
      cancel,
    };
  }

  private configPath(): string {
    return join(this.dataDirOf(), "harness", "mcode", "config.json");
  }

  /** 只读 config.json。缺失或非法时按全缺省处理。 */
  private loadConfig(): Config {
    const fallback: Config = { root: null, dataDir: null, omitModelFlag: false, allowExternalHome: false };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.configPath(), "utf8")) as unknown;
    } catch {
      return fallback;
    }
    const record = asRecord(parsed);
    if (!record) return fallback;
    return {
      root: typeof record["root"] === "string" && record["root"] !== "" ? record["root"] : null,
      dataDir: typeof record["data_dir"] === "string" && record["data_dir"] !== "" ? record["data_dir"] : null,
      omitModelFlag: record["omit_model_flag"] === true,
      allowExternalHome: record["allow_external_home"] === true,
    };
  }

  /**
   * A10：显式 root → 受管槽位 → PATH → npm 全局。以前全局探测限 win32，
   * Ubuntu 上 npm 全局装好的 mcode 也报未安装。全程只读 package.json。
   */
  private resolveEntry(root: string | null): Entry | null {
    if (root !== null) {
      for (const pkgPath of [join(root, "node_modules", PACKAGE_NAME, "package.json"), join(root, "package.json")]) {
        const entry = this.readEntry(pkgPath, "config", localized(loc("用你在安装中心选的安装目录", "Using the install directory you picked in the install center")));
        if (entry) return entry;
      }
      return null;
    }
    for (const record of readSlots(this.dataDirOf(), "mcode")) {
      const entry = this.slotEntry(record);
      if (entry) return entry;
    }
    const onPath = findOnPath(["mcode"], this.detectEnv["PATH"] ?? "", this.platform);
    if (onPath) {
      const near = versionNearExecutable(onPath, PACKAGE_NAME);
      if (near) {
        const entry = this.readEntry(near.source, "path", localized(loc("在 PATH 上找到 mcode，入口从它的包里取", "Found mcode on PATH; the entry point comes from its package")));
        if (entry) return entry;
      }
      return {
        version: "",
        cli: onPath,
        home: null,
        viaNode: false,
        detection: {
          source: "path",
          path: onPath,
          version_source: null,
          reason: localized(loc("在 PATH 上找到可执行的 mcode；附近没有 package.json，版本未知", "Found an executable mcode on PATH; there's no package.json nearby, so the version is unknown")),
          executable: true,
        },
      };
    }
    const pkgDir = findNpmGlobalPackage(PACKAGE_NAME, this.detectEnv, this.platform);
    if (pkgDir) return this.readEntry(join(pkgDir, "package.json"), "global_npm", localized(loc("在 npm 全局安装里找到 @minimax-ai/code", "Found @minimax-ai/code in the npm global install")));
    return null;
  }

  /** 槽位里的包不完整（缺 package.json / 版本 / bin 入口）时返回 null。 */
  private slotEntry(record: SlotRecord): Entry | null {
    const pkg = checkNpmPackage(record.root, PACKAGE_NAME);
    if (!pkg) return null;
    return {
      version: pkg.version,
      cli: pkg.binPath,
      home: record.home,
      viaNode: true,
      detection: {
        source: "slot",
        path: pkg.binPath,
        version_source: join(record.root, "node_modules", "@minimax-ai", "code", "package.json"),
        reason: localized(loc(`用受管槽位 ${record.id}（${pkg.version}）`, `Using managed slot ${record.id} (${pkg.version})`)),
        executable: null,
      },
    };
  }

  /** 会话指定 harness_slot 时只用该槽位；否则沿用默认解析顺序。 */
  private resolveForInput(input: AdapterRunInput): Entry | null {
    const slot = input.harness_slot;
    if (slot === null || slot === undefined || slot === "") return this.resolveEntry(this.loadConfig().root);
    const record = readSlots(this.dataDirOf(), "mcode").find((item) => item.id === slot);
    if (!record) {
      throw new NxcError(
        ERROR_CODES.HARNESS_EXEC_FAILED,
        localized(loc(`mcode 槽位不存在: ${slot}`, `mcode slot doesn't exist: ${slot}`)),
        localized(loc("检查会话的 harness_slot 或 slots.json", "Check the session's harness_slot or slots.json")),
      );
    }
    const entry = this.slotEntry(record);
    if (!entry) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        localized(loc(`mcode 槽位 ${slot} 的包不完整`, `The mcode slot ${slot} package is incomplete`)),
        localized(loc("重新安装该槽位，或在会话里换一个槽位", "Reinstall that slot, or pick another slot in the session")),
      );
    }
    return entry;
  }

  private readEntry(pkgPath: string, source: HarnessDetection["source"] = "config", reason = localized(loc("用显式配置的安装目录", "Using the explicitly configured install directory"))): Entry | null {
    let pkg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as unknown;
      const record = asRecord(parsed);
      if (!record || record["name"] !== PACKAGE_NAME) return null;
      pkg = record;
    } catch {
      return null;
    }
    const version = typeof pkg["version"] === "string" ? pkg["version"] : "";
    if (version === "") return null;
    const binField = asRecord(pkg["bin"]);
    const rel = binField && typeof binField["mcode"] === "string" && binField["mcode"] !== "" ? binField["mcode"] : "./cli.js";
    const pkgDir = join(pkgPath, "..");
    const cli = isAbsolute(rel) ? rel : join(pkgDir, rel);
    if (fileStat(cli)?.isFile() !== true) return null;
    return {
      version,
      cli,
      home: null,
      viaNode: true,
      detection: { source, path: cli, version_source: pkgPath, reason, executable: null },
    };
  }

  /** 仅在 root 有效时探测。只看文件存在与键名，绝不读出凭据值。 */
  private mcodeDataDir(config: Config): string | null {
    if (this.resolveEntry(config.root) === null) return null;
    // D-042：显式 data_dir > 受管隔离目录 > 用户默认 ~/.minimax。
    return config.dataDir ?? this.isolatedDataDir ?? join(this.homeDir, ".minimax");
  }

  /**
   * S1A-6：显式 data_dir 指回 ~/.minimax 这类真实目录时默认拒绝。
   * 以前它优先级最高且不校验，NexusCore 会和用户自己的 mcode 抢同一份
   * 会话。用户显式同意（allow_external_home）才放行，界面持续标注。
   */
  private dataDirProblem(config: Config): string | null {
    if (config.dataDir === null || config.allowExternalHome) return null;
    const verdict = classifyHomePath(config.dataDir, this.dataDirOf(), this.homeDir);
    return verdict.kind === "protected"
      ? localized(loc(`配置的数据目录${verdict.detail}，NexusCore 默认不碰真实目录。换一个托管目录，或者在安装中心明确同意共用`, `The configured data directory${verdict.detail}; NexusCore doesn't touch real directories by default. Switch to a managed directory, or explicitly agree to share it in the install center`))
      : null;
  }

  private externalHome(config: Config): boolean {
    if (config.dataDir === null) return false;
    return classifyHomePath(config.dataDir, this.dataDirOf(), this.homeDir).kind !== "managed";
  }

  /** 生效数据目录：显式 data_dir 优先于隔离默认；两者皆无 = 旧行为（不设置 env）。 */
  private effectiveDataDir(config: Config): string | null {
    if (this.dataDirProblem(config) !== null) return this.isolatedDataDir ?? null;
    return config.dataDir ?? this.isolatedDataDir ?? null;
  }

  /**
   * BUG-A4-1：只认 provider.<slug>.options.apiKey 这个键存在且值非空。
   * 原来一句正则扫任意位置，注释行、空值、别的段落里的 apiKey 全误报
   * 已登录。扫描器只产出路径和布尔，值从头到尾没被取出来过。
   */
  private hasLogin(dataDir: string | null): boolean {
    if (dataDir === null) return false;
    const auth = fileStat(join(dataDir, "auth.json"));
    if (auth?.isFile() === true && auth.size > 0) return true;
    let yaml = "";
    try {
      yaml = readFileSync(join(dataDir, "config.yaml"), "utf8");
    } catch {
      return false;
    }
    return yamlHasProviderApiKey(yaml);
  }

  private async *produce(input: AdapterRunInput, state: RunState, cleanupAbort: () => void): AsyncGenerator<AdapterEvent> {
    let enteredLineLoop = false;
    try {
      if (state.aborted) throw abortError();

    const config = this.loadConfig();
    const entry = this.resolveForInput(input);
    if (!entry) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        localized(loc("没找到 MiniMax Code（PATH、npm 全局、受管槽位都没有）", "MiniMax Code wasn't found (not on PATH, in the npm global install, or in managed slots)")),
        localized(loc("在安装中心一键安装 mcode 槽位，或手选安装目录", "One-click install an mcode slot in the install center, or pick the install directory by hand")),
      );
    }
    const slotHome = entry.home ?? null;
    const effectiveDir = input.instance_run?.home_path ?? slotHome ?? this.effectiveDataDir(config);
    const problem = this.dataDirProblem(config);
    if (problem !== null && !input.instance_run?.home_path && !slotHome) {
      throw new NxcError(ERROR_CODES.HARNESS_BLOCKED, problem, localized(loc("在安装中心改数据目录，或明确同意共用真实目录", "Change the data directory in the install center, or explicitly agree to share the real one")));
    }
    // A7：预设映射优先（只读/逐动作问在 runtime 就被拒绝了，这家
    // 表达不了）；裸调用没给时 smart 是它自己的默认判断，不是只读。
    const permission = input.permission?.native_mode ?? input.permission_mode ?? "smart";
    if (!PERMISSION_MODES.includes(permission)) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        localized(loc(`mcode exec 不支持权限模式 ${permission}（可用：smart / full / off）`, `mcode exec doesn't support permission mode ${permission} (available: smart / full / off)`)),
        localized(loc("改用 smart / full / off，或清空权限模式", "Use smart / full / off, or clear the permission mode")),
      );
    }

    const cwd = this.resolveCwd(input);
    // C10/第六阶段：统一记忆走 --append-system-prompt-file，原生记忆
    // 四键每轮关上（它自己播种的 config.yaml 就有开关）。
    const memoryControl = input.memory_injection !== null && input.memory_injection !== undefined;
    const memoryText = memoryControl ? composeMemoryInjectionText(input.memory_injection!) : "";
    if (memoryText !== "") {
      state.systemPromptFile = writeRestrictedTemp(this.dataDirOf(), "mcode-memory.txt", memoryText);
    }
    let disabledSwitches: string[] = [];
    if (effectiveDir !== null && effectiveDir !== undefined) {
      try {
        if (memoryControl) disabledSwitches = ensureMcodeNativeMemoryOff(effectiveDir);
        syncMcodeToolBridge(effectiveDir, input.tool_channel ?? null);
      } catch (error) {
        throw new NxcError(
          ERROR_CODES.HARNESS_BLOCKED,
          localized(loc(`mcode 数据目录的受管配置没写成：${error instanceof Error ? error.message : String(error)}`, `The managed configuration in the mcode data directory could not be written: ${error instanceof Error ? error.message : String(error)}`)),
          localized(loc("修好数据目录里的 config.yaml / mcp.json 再发，NexusCore 不会覆盖坏文件", "Fix config.yaml / mcp.json in the data directory, then send again; NexusCore will not overwrite a broken file")),
        );
      }
    }
    // A2 证实 --model 是 exec 的正式选项；omit_model_flag 逃生门留着兼容旧配置。
    const args = [
      ...(entry.viaNode ? [entry.cli] : []),
      "exec",
      "--input",
      "-",
      "--input-format",
      "json",
      "--output-format",
      "stream-json",
      "--permission",
      permission,
      // 默认 PTC 会把工具调用包进代码执行，事件里就没直接工具调用了。
      "--no-ptc",
      ...(input.harness_session_id ? ["--session", input.harness_session_id] : []),
      ...(input.effort ? ["--effort", input.effort] : []),
      ...(input.model && !config.omitModelFlag ? ["--model", input.model] : []),
      ...(state.systemPromptFile !== null ? ["--append-system-prompt-file", state.systemPromptFile] : []),
      // D3：mcode exec 自己的 --file 附件旗（help 实测，可重复）。
      // 传的是数据目录里的受管副本路径，argv 里只有路径没有内容。
      ...(input.attachments ?? []).flatMap((a) => ["--file", a.managed_path]),
      "--cwd",
      cwd,
    ];

    let child: SpawnedProcess;
    // D-042：只在实际使用受管隔离目录时补建目录；显式 data_dir 不动。
    if (config.dataDir === null && this.isolatedDataDir !== undefined) {
      mkdirSync(this.isolatedDataDir, { recursive: true });
    }
    try {
      child = this.spawnImpl(entry.viaNode ? this.nodePath : entry.cli, args, childSpawnOptions(this.platform, {
        cwd,
        env: this.runEnv(config, input, slotHome),
        stdio: ["pipe", "pipe", "pipe"],
      }));
    } catch (error) {
      throw this.spawnFailure(error);
    }
    state.child = child;
    if (memoryControl) {
      const effective = input.instance_run?.home_path ?? this.effectiveDataDir(config);
      const { warning } = recordInjection(this.dataDirOf(), {
        ...manifestBase({
          adapter: "mcode",
          adapterVersion: entry.version,
          profile: input.harness_profile ?? null,
          sessionId: input.session_id,
          method: memoryText === "" ? "managed_data_dir" : "append_system_prompt_file",
          injection: input.memory_injection ?? null,
          injectionText: memoryText,
          disabledSwitches,
          isolation: effective
            ? { mechanism: "managed_home", path: effective, user_global_config_untouched: true }
            : { mechanism: "none", path: null, user_global_config_untouched: true },
        }),
        target_paths: ["argv:mcode exec --append-system-prompt-file <本轮临时文件>"],
        original_hash: null,
        generated_hash: sha256Hex(memoryText),
        global_config_touched: false,
        restore_action: { kind: "ephemeral", note: "临时系统提示文件轮末删除；原生记忆四键每轮确保关闭（0.8.9 实测）" },
      });
      if (warning !== null) yield manifestWarningEvent(warning);
    }
    writeStdin(child, `${JSON.stringify({ prompt: input.text })}\n`);

    let sawSession: string | null = input.harness_session_id;
    let sawSuccess = false;
    let toolN = 0;
    const toolSeen = new Set<string>();
    const toolDone = new Set<string>();
    const streamed = new Map<string, string>();

    const queue: AdapterEvent[] = [];
    let failure: NxcError | null = null;

    const diagnostics = new RunDiagnostics();
    const noteRaw = (line: string): void => diagnostics.invalid(line);

    const pushSession = (id: string): void => {
      if (id === "" || id === sawSession) return;
      sawSession = id;
      queue.push({ type: "harness.session", data: { harness_session_id: id } });
    };

    const fail = (message: string, raw = "", error?: unknown): void => {
      const rec = asRecord(error);
      failure = classifiedError(
        // 结构化终局的失败不能假装退出码 1：mcode 的 1 是未知选项，
        // 拿额度不足去判用法错误就全错了。机器码在 error.code 里。
        { harness: "mcode", exit_code: null, stdout: raw, stderr: "", message, structured_code: typeof rec?.["code"] === "string" ? rec["code"] : null },
        redact(clip(message, MESSAGE_LIMIT)) || "mcode 执行失败",
      );
    };

    const errorText = (error: unknown): string => {
      const record = asRecord(error);
      if (record && typeof record["message"] === "string") return record["message"];
      return typeof error === "string" ? error : "";
    };

    /**
     * toolCall 形状（静态确认：chunk-ZYPXSV7C.js 的 recordStep / Ie）：
     * id、name、status（2 | "2" | "finished" 视为完成）、output（对象，细节在 output.details）、
     * error、advisor、parentToolCallId。入参字段名源码里没有出现，按常见 input / arguments 兜底。
     * item.completed 的 content 是 reasoning / agent_message 的全文，不重复发。
     */
    const toolInput = (tool: Record<string, unknown>): unknown =>
      tool["input"] ?? tool["arguments"] ?? tool["args"] ?? null;

    const toolOutput = (tool: Record<string, unknown>): unknown => tool["output"] ?? tool["result"] ?? null;

    const toolErrored = (tool: Record<string, unknown>): boolean => {
      if (tool["error"] !== undefined && tool["error"] !== null) return true;
      const status = tool["status"];
      return status === "error" || status === "failed";
    };

    const emitToolCall = (item: Record<string, unknown>, tool: Record<string, unknown>): void => {
      const callId =
        typeof tool["id"] === "string" && tool["id"] !== ""
          ? tool["id"]
          : typeof item["id"] === "string" && item["id"] !== ""
            ? item["id"]
            : String(toolN++);
      if (toolSeen.has(callId)) return;
      toolSeen.add(callId);
      const toolName = typeof tool["name"] === "string" && tool["name"] !== "" ? tool["name"] : "unknown";
      queue.push({
        type: "item.tool_call",
        data: {
          item_id: `${input.turn_id}:tool:${callId}`,
          call_id: callId,
          tool: toolName,
          input: toolInput(tool),
        },
      });
    };

    const emitToolResult = (item: Record<string, unknown>, tool: Record<string, unknown>): void => {
      const callId =
        typeof tool["id"] === "string" && tool["id"] !== ""
          ? tool["id"]
          : typeof item["id"] === "string" && item["id"] !== ""
            ? item["id"]
            : String(toolN++);
      if (toolDone.has(callId)) return;
      toolDone.add(callId);
      const errored = toolErrored(tool);
      const error = errored ? errorText(tool["error"]) || (typeof tool["status"] === "string" ? tool["status"] : null) : null;
      queue.push({
        type: "item.tool_result",
        data: {
          item_id: `${input.turn_id}:tool:${callId}`,
          call_id: callId,
          status: errored ? "error" : "ok",
          output: toolOutput(tool),
          error,
        },
      });
    };

    /**
     * usage 键名【待真测】：Yt() 只校验值为有限数字，不写死键名。
     * README 点名 totalTokens；ACP schema 与 launcher 用量视图用 camelCase
     * （inputTokens / outputTokens / cachedReadTokens / thoughtTokens），snake_case 一并兼容。
     * usageIncomplete === true 时 source 记 unknown。
     */
    const mapUsage = (raw: Record<string, unknown>, incomplete: boolean): Usage | null => {
      const pick = (...keys: string[]): number | null => {
        for (const key of keys) {
          const value = numberOrNull(raw[key]);
          if (value !== null) return value;
        }
        return null;
      };
      const mapped: Usage = {
        input_tokens: pick("inputTokens", "input_tokens"),
        output_tokens: pick("outputTokens", "output_tokens"),
        cache_read_tokens: pick("cacheReadTokens", "cachedReadTokens", "cache_read_tokens"),
        cache_write_tokens: pick("cacheWriteTokens", "cachedWriteTokens", "cache_write_tokens"),
        reasoning_tokens: pick("reasoningTokens", "thoughtTokens", "reasoning_tokens"),
        total_tokens: pick("totalTokens", "total_tokens"),
        source: incomplete ? "unknown" : "provider",
        final: true,
      };
      const present = [
        mapped.input_tokens,
        mapped.output_tokens,
        mapped.cache_read_tokens,
        mapped.cache_write_tokens,
        mapped.reasoning_tokens,
        mapped.total_tokens,
      ].some((value) => value !== null);
      return present ? mapped : null;
    };

    /**
     * 真帧序（0.8.9 捕获）：工具先来 status 4/5 的预告帧（只有 id 和
     * 名字），status 1 才带真入参，status 2 带输出，item.completed
     * 再重复一份完成帧。旧代码在预告帧就发 tool_call 并记账，真入参
     * 反而被挡住，结果还发两遍。文本/推理有稳定 item.id，增量必须
     * 同 id 累积；completed 的全文只补没流到的尾巴。
     */
    const handleItem = (record: Record<string, unknown>, completed: boolean): void => {
      const item = asRecord(record["item"]);
      if (!item || typeof item["type"] !== "string") return;
      if (item["type"] === "reasoning" || item["type"] === "agent_message") {
        const kind = item["type"] === "reasoning" ? "reasoning" : "text";
        const native = typeof item["id"] === "string" && item["id"] !== "" ? item["id"] : kind;
        const itemId = `${input.turn_id}:${kind}:${native}`;
        let delta = "";
        if (typeof item["contentDelta"] === "string") delta = item["contentDelta"];
        else if (completed && typeof item["content"] === "string") {
          const seen = streamed.get(itemId) ?? "";
          delta = item["content"].startsWith(seen) ? item["content"].slice(seen.length) : seen === "" ? item["content"] : "";
          if (delta === "" && seen !== "" && item["content"] !== seen) {
            diagnostics.unknown("item.completed 全文和增量对不上", "");
          }
        }
        if (delta === "") return;
        streamed.set(itemId, (streamed.get(itemId) ?? "") + delta);
        queue.push({
          type: kind === "reasoning" ? "item.reasoning.delta" : "item.text.delta",
          data: { item_id: itemId, delta },
        } as AdapterEvent);
        return;
      }
      if (item["type"] === "tool_call") {
        const tool = asRecord(item["toolCall"]);
        if (!tool) return;
        const status = tool["status"];
        const hasInput = tool["input"] !== undefined || tool["arguments"] !== undefined || tool["args"] !== undefined;
        const finished = status === 2 || status === "2" || status === "finished" || tool["error"] !== undefined && tool["error"] !== null;
        if (hasInput || finished || completed) emitToolCall(item, tool);
        if (finished || (completed && toolOutput(tool) !== null)) emitToolResult(item, tool);
      }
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
      const type = record["type"];

      if (type === "session.started" || type === "session.resumed") {
        if (typeof record["sessionId"] === "string") pushSession(record["sessionId"]);
        return;
      }
      if (type === "item.started" || type === "item.updated") {
        handleItem(record, false);
        return;
      }
      if (type === "item.completed") {
        handleItem(record, true);
        return;
      }
      if (type === "turn.failed") {
        const message = errorText(record["error"]) || "mcode 回合失败";
        fail(message, trimmed, record["error"]);
        return;
      }
      if (type === "exec.completed") {
        const result = asRecord(record["result"]);
        if (!result) return;
        if (typeof result["sessionId"] === "string") pushSession(result["sessionId"]);
        const rawUsage = asRecord(result["usage"]);
        if (rawUsage) {
          const usage = mapUsage(rawUsage, result["usageIncomplete"] === true);
          if (usage) queue.push({ type: "usage", data: { usage } });
        }
        const status = typeof result["status"] === "string" ? result["status"] : "";
        if (status === "succeeded") {
          sawSuccess = true;
          return;
        }
        const detail = errorText(result["error"]) || (typeof result["output"] === "string" ? result["output"] : "");
        fail(`mcode exec ${status || "unknown"}：${detail}`, trimmed, result["error"]);
      }
      if (type === "model.replaced") {
        // B2/v2：上游换了模型不许静默；发出独立一等事件 `model.replaced`，runtime 将实际模型记入收据。
        const requested =
          (typeof record["requested"] === "string" && record["requested"]) ||
          (typeof record["requestedModel"] === "string" && record["requestedModel"]) ||
          input.model ||
          null;
        const actual =
          (typeof record["actual"] === "string" && record["actual"]) ||
          (typeof record["actualModel"] === "string" && record["actualModel"]) ||
          (typeof record["model"] === "string" && record["model"]) ||
          null;
        const reason = typeof record["reason"] === "string" ? record["reason"] : null;
        if (actual) {
          queue.push({
            type: "model.replaced",
            data: { requested, actual, reason },
          });
        }
        return;
      }
      if (!["turn.completed", "exec.started", "turn.started"].includes(type)) diagnostics.unknown(type, trimmed);
    };

    const abortWait = new Promise<never>((_, reject) => {
      state.finishAbort = () => reject(abortError());
      if (state.aborted) reject(abortError());
    });
    void abortWait.catch(() => undefined);
      enteredLineLoop = true;
      const outcome = yield* runLineChild(
        child,
        {
          harness: "mcode",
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
      for (const unknownEvent of diagnostics.unknownEventItems()) yield unknownEvent;
      const warning = diagnostics.warning("mcode");
      if (warning) yield warning;
      const failed = finalizeRun({
        harness: "mcode",
        outcome,
        diagnostics,
        sawTerminal: sawSuccess,
        spawnFailure: (e) => this.spawnFailure(e),
      });
      if (failed) throw failed;
    } finally {
      if (!enteredLineLoop && state.child !== null) {
        killTree(state.child, this.platform);
      }
      state.settled = true;
      state.finishAbort = null;
      cleanupAbort();
      if (state.systemPromptFile) removeTempFile(this.dataDirOf(), state.systemPromptFile, "mcode memory prompt");
      state.systemPromptFile = null;
    }
  }

  /** 仅当配置了 data_dir 或设置了受管隔离目录时才隔离 MINIMAX_DATA_DIR，否则沿用用户默认。不注入任何密钥。 */
  private runEnv(config: Config, input?: AdapterRunInput, slotHome?: string | null): NodeJS.ProcessEnv {
    // A4：白名单组装。实例 home 优先——受管 config.yaml（含本轮物化的
    // 凭据）就在那里，MINIMAX_DATA_DIR 指过去供应商才算真生效。
    const effective = input?.instance_run?.home_path ?? slotHome ?? this.effectiveDataDir(config);
    if (slotHome && !input?.instance_run?.home_path) mkdirSync(slotHome, { recursive: true });
    return assembleChildEnv({
      injected: {
        ...(input?.instance_run?.env ?? {}),
        ...(effective !== null && effective !== undefined ? { MINIMAX_DATA_DIR: effective } : {}),
        ...(input?.tool_channel ? { NEXUSCORE_TOOL_BRIDGE_CONFIG: input.tool_channel.bridge_config_file } : {}),
      },
    });
  }


  private resolveCwd(input: AdapterRunInput): string {
    return resolveWorkspace(input.workspace_path, () => {
      const dir = join(this.dataDirOf(), "workspaces", input.session_id);
      mkdirSync(dir, { recursive: true });
      return dir;
    }, fileStat);
  }

  private spawnFailure(error: unknown): NxcError {
    return spawnFailureFor("mcode", error, "检查 mcode 槽位与 node 路径");
  }
}

/** 测试用假子进程（A9 公共实现）。 */
export function fakeProcess(options: Parameters<typeof fakeChild>[0]): ReturnType<typeof fakeChild> {
  return fakeChild(options);
}
