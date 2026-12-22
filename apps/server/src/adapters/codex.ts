import { EventEmitter } from "node:events";
import type { SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, type Stats } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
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

/**
 * C10：受管关闭原生记忆的完整旗表。0.179.0 实测过三件事：memories 默认
 * 就是 false；external_agent_memory_import 默认 true（以前没关，外部记忆
 * 导入一直开着）；memories.use_memories/generate_memories 是真键
 * （未知键 -c 会直接报错，这两个不报）。默认关也要显式带——版本一升
 * 默认可能翻过来，显式旗才是保证。
 */
export const CODEX_MEMORY_OFF_FLAGS = [
  "--disable", "memories",
  "--disable", "external_agent_memory_import",
  "-c", "features.memories=false",
  "-c", "memories.use_memories=false",
  "-c", "memories.generate_memories=false",
] as const;
import { assembleChildEnv } from "./child-env.js";
import {
  RpcChannel,
  RunDiagnostics,
  abortError,
  childSpawnOptions,
  isAbort,
  isCmdShim,
  killTree,
  quoteCmdLine,
  realSpawn,
  resolveWorkspace,
  finalizeRun,
  spawnFailureFor,
  trackRpcChild,
  type RpcMessage,
} from "./common/process.js";
import { classifiedError, clip, redact } from "./common/errors.js";
import { CumulativeUsage, mapUsage } from "./common/usage.js";
import { checkNpmPackage, readSlots, type SlotRecord } from "../install/slots.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";
import {
  detectionEnv,
  executableNames,
  findNpmGlobalPackage,
  findOnPath,
  isExecutableFile,
  packageVersion,
  versionNearExecutable,
} from "./common/detect.js";
import type { HarnessDetection } from "@nexuscore/contracts";

const MESSAGE_LIMIT = 300;
const RPC_TIMEOUT_MS = 30_000;
const RUN_TIMEOUT_MS = 30 * 60_000;

// A5：补 max——2026-12-18 历史真测用的就是 max，界面里却选不到。
// 0.179.0 的 model/list 逐模型给了 xhigh；ultra/persistent 语义特殊，先不广告。
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** codex 的 sandbox 模式。审批策略由 A7 预设决定，不再写死 never。 */
const PERMISSION_MODES = ["read-only", "workspace-write", "danger-full-access"] as const;

/** app-server 向宿主发起的审批 RPC（v2）。其余服务端请求回 -32601。 */
const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
]);

const VENDOR_EXE: Partial<Record<NodeJS.Platform, { dir: string; exe: string }>> = {
  win32: { dir: "@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin", exe: "codex.exe" },
  darwin: { dir: "@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin", exe: "codex" },
  linux: { dir: "@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin", exe: "codex" },
};

export interface CodexSpawned {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  pid?: number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

export type CodexSpawnImpl = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => CodexSpawned;

export interface CodexOptions {
  /** NexusCore 数据目录：配置与默认工作目录都放这里。 */
  dataDir?: string;
  /** 用户 home。默认 os.homedir()。 */
  homeDir?: string;
  /** 直接指定 codex 数据目录，覆盖 config.json 与 ~/.codex。测试用。 */
  codexHome?: string;
  /** 注入 PATH（分隔符与当前平台一致），只用于探测 codex.exe / codex.cmd。 */
  envPath?: string;
  /** 直接指定入口，跳过 config.json、npm 包与 PATH 扫描。测试用。 */
  exePath?: string;
  /** 注入环境，只用来拼 npm 全局前缀（APPDATA / NPM_CONFIG_PREFIX）。 */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  spawnImpl?: CodexSpawnImpl;
  /** 入口是 codex.js 时用它启动。默认 process.execPath。 */
  nodePath?: string;
  /** 单次 RPC 等待上限，默认 RPC_TIMEOUT_MS（30s）。测试用，可注入更短的单次等待上限。 */
  rpcTimeoutMs?: number;
  /** 仅测试用：向指定 pid（含负 pid=进程组）发信号。默认走 process.kill。 */
  killProcess?: (pid: number, signal: NodeJS.Signals | number) => void;
  /**
   * 仅测试用：win32 上终止进程树时 spawn taskkill 的实现。默认走 node:child_process spawn。
   * 测试注入假 spawn 并断言参数，绝不在 Linux 上真 spawn taskkill（异步 ENOENT 会变成
   * uncaughtException 拖垮整个测试文件），也不在 Windows 上真杀假 pid。
   */
  taskkillSpawn?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => { on(event: "error", listener: (error: Error) => void): unknown };
  /**
   * D-042：codex 受管 CODEX_HOME。设置后 spawn env 强制 `CODEX_HOME=<isolatedHome>`，
   * threads/sessions/rollout/索引/历史全部落在该目录，不写用户 `~/.codex`。未传 = 旧行为。
   */
  isolatedHome?: string;
}

interface ResolvedEntry {
  /** 原生 exe / .cmd，或 node。 */
  command: string;
  /** command 之后、`app-server` 之前的参数。js 入口时是 [codex.js]。 */
  prefix: string[];
  /** 读到的 @openai/codex 版本。exe 注入时为 null。 */
  version: string | null;
  /** 读版本用的包目录。没有则为 null。 */
  packageDir: string | null;
  /** 受管槽位自己的 home；非槽位来源为 null。 */
  home: string | null;
  detection: HarnessDetection;
}

interface RunState {
  child: CodexSpawned | null;
  aborted: boolean;
  settled: boolean;
  finishAbort: (() => void) | null;
  handshakeDone: boolean;
  threadId: string | null;
  turnId: string | null;
  /** 已经收到过 item/agentMessage/delta 的 item id：item/completed 的全文不再重复输出。 */
  textDeltaItems: Set<string>;
  /** 已经收到过 reasoning delta 的 item id：item/completed 的 summary/content 不再重复输出。 */
  reasoningDeltaItems: Set<string>;
}

const CAPABILITIES: HarnessDescriptor["capabilities"] = {
  streaming: true,
  resume: true,
  cancel: true,
  models: true, // A5：turn/start 吃 model；目录空是登录问题，手填要能用

  slots: true,
  profiles: false,
  // codex sandbox 模式（原生档；界面优先给 NexusCore 预设）。
  permission_modes: [...PERMISSION_MODES],
  // codex model_reasoning_effort 的可用取值【待真测】，先给这三档。
  efforts: [...EFFORTS],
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




export class CodexAdapter implements HarnessAdapter {
  readonly id = "codex";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  // -c mcp_servers 握手和工具列举已真验；真模型调用等账号登录。
  readonly tool_channel = "mcp_stdio" as const;

  private readonly homeDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly spawnImpl: CodexSpawnImpl;
  private readonly nodePath: string;
  private readonly exePath: string | undefined;
  private readonly envPath: string | undefined;
  private readonly injectedHome: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly detectEnv: NodeJS.ProcessEnv;
  private readonly dataDirOf: () => string;
  private readonly rpcTimeoutMs: number;
  private readonly killProcess: ((pid: number, signal: NodeJS.Signals | number) => void) | undefined;
  private readonly taskkillSpawn: CodexOptions["taskkillSpawn"];
  private readonly isolatedHome: string | undefined;

  constructor(options: CodexOptions = {}) {
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
    this.killProcess = options.killProcess;
    this.taskkillSpawn = options.taskkillSpawn;
    this.homeDir = options.homeDir ?? homedir();
    this.platform = options.platform ?? osPlatform();
    this.spawnImpl =
      options.spawnImpl ?? ((command, args, spawnOptions) => realSpawn(command, args, spawnOptions) as CodexSpawned);
    this.nodePath = options.nodePath ?? process.execPath;
    this.exePath = options.exePath;
    this.envPath = options.envPath;
    this.injectedHome = options.codexHome;
    this.isolatedHome = options.isolatedHome;
    this.env = options.env ?? process.env;
    this.detectEnv = detectionEnv(options.env, options.envPath);
    const injected = options.dataDir;
    this.dataDirOf =
      injected !== undefined ? () => injected : () => process.env["NEXUSCORE_DATA_DIR"] || join(homedir(), ".nexuscore");
  }

  async describe(): Promise<HarnessDescriptor> {
    const entry = this.resolveEntry();
    const installed = entry !== null;
    const codexHome = this.effectiveCodexHome();
    const auth = join(codexHome, "auth.json");
    const authStat = installed ? fileStat(auth) : null;
    const configured = authStat?.isFile() === true && authStat.size > 0;

    // A1：装好又登录了也只是「已配置」，没真测过就是 unverified，ready 由注册表按矩阵推导。
    let availability: HarnessDescriptor["availability"] = "unverified";
    let reason: string | null = null;
    // D-042：只看受管 home 的登录文件；用户个人 ~/.codex 的登录态不算 NexusCore 隔离目录可用。
    const isolatedHint =
      this.isolatedHome !== undefined && !configured
        ? localized(loc("在设置里给这个 Codex 实例点「官方登录」，NexusCore 会带受管 CODEX_HOME 拉起官方流程，不会影响 ~/.codex；手动方式在登录页的高级选项里", "Use “official login” for this Codex instance in Settings and NexusCore launches the official flow with the managed CODEX_HOME, leaving ~/.codex untouched; the manual route lives in the login page's advanced options"))
        : null;
    if (!installed) {
      availability = "not_installed";
      reason = this.notFoundReason();
    } else if (!configured) {
      availability = "not_configured";
      reason = localized(loc("未发现 codex auth.json（只检查文件是否存在且非空，不读取内容）", "No codex auth.json was found (only existence and non-emptiness are checked, never contents)"));
    }
    if (isolatedHint !== null && reason !== null) reason = localized(loc(`${reason}；${isolatedHint}`, `${reason}. ${isolatedHint}`));

    return {
      id: "codex",
      name: "codex",
      description: localized(loc("OpenAI codex app-server（JSON-RPC）驱动；只读探测入口与登录文件。模型目录未接入，当前代码路径未真测。", "OpenAI codex app-server (JSON-RPC) driver; it only probes the entry point and login files. The model catalog isn't connected, and the current code path hasn't been run for real.")),
      installed,
      version: entry?.version ?? null,
      auth_state: installed && configured ? "configured" : "missing",
      install_state: !installed ? "not_installed" : !configured ? "installed_unconfigured" : "configured",
      availability,
      unavailable_reason: reason,
      capabilities: CAPABILITIES,
      models: [],
      detection: entry?.detection ?? {
        source: "none",
        path: null,
        version_source: null,
        reason: this.notFoundReason(),
        executable: null,
      },
    };
  }

  private notFoundReason(): string {
    const names = executableNames("codex", this.platform).join(" / ");
    return localized(loc(`没找到 Codex（PATH 上没有可执行的 ${names}，npm 全局里也没有 @openai/codex）。在安装中心一键装一个槽位，或者手选已有的可执行文件`, `Codex wasn't found (no executable ${names} on PATH, and no @openai/codex in the npm global install). One-click install a slot in the install center, or pick an existing executable by hand`));
  }

  run(input: AdapterRunInput): AdapterRun {
    const state: RunState = {
      child: null,
      aborted: input.signal.aborted,
      settled: false,
      finishAbort: null,
      handshakeDone: false,
      threadId: null,
      turnId: null,
      textDeltaItems: new Set<string>(),
      reasoningDeltaItems: new Set<string>(),
    };

    const cancel = async (): Promise<void> => {
      if (state.settled) return;
      if (state.aborted) {
        state.finishAbort?.();
        return;
      }
      state.aborted = true;
      if (state.child) killTree(state.child, this.platform, { killProcess: this.killProcess, taskkillSpawn: this.taskkillSpawn });
      state.finishAbort?.();
    };

    const onAbort = (): void => { void cancel(); };
    if (!input.signal.aborted) {
      input.signal.addEventListener("abort", onAbort, { once: true });
    }
    const cleanupAbort = (): void => {
      input.signal.removeEventListener("abort", onAbort);
    };

    return { events: this.produce(input, state, cleanupAbort), cancel };
  }

  private foundExe(exe: string, source: HarnessDetection["source"], reason: string): ResolvedEntry {
    const near = versionNearExecutable(exe, "@openai/codex");
    return {
      command: exe,
      prefix: [],
      version: near?.version ?? null,
      packageDir: null,
      home: null,
      detection: {
        source,
        path: exe,
        version_source: near?.source ?? null,
        reason: near ? reason : localized(loc(`${reason}；附近没有 package.json，版本未知（探测不执行程序）`, `${reason}; there's no package.json nearby, so the version is unknown (detection doesn't run programs)`)),
        executable: isExecutableFile(exe, this.platform),
      },
    };
  }

  /**
   * A10：显式配置 → 受管槽位 → PATH → npm 全局包（原生入口优先，否则
   * node + codex.js）。只 stat，不执行。以前 PATH 只认 .exe/.cmd，npm
   * 前缀还拼的是 Windows 布局（POSIX 缺 lib/），Ubuntu 上两条路全灭。
   */
  private resolveEntry(): ResolvedEntry | null {
    if (this.exePath !== undefined) {
      return fileStat(this.exePath)?.isFile() === true
        ? this.foundExe(this.exePath, "config", localized(loc("用显式指定的入口", "Using the explicitly configured entry point")))
        : null;
    }
    const configured = this.readConfigExe();
    if (configured !== null) {
      return fileStat(configured)?.isFile() === true
        ? this.foundExe(configured, "config", localized(loc("用你在安装中心选的路径", "Using the path you picked in the install center")))
        : null;
    }
    for (const record of readSlots(this.dataDirOf(), "codex")) {
      const entry = this.slotEntry(record);
      if (entry) return entry;
    }
    const onPath = findOnPath(["codex"], this.detectEnv["PATH"] ?? "", this.platform);
    if (onPath) return this.foundExe(onPath, "path", localized(loc("在 PATH 上找到可执行的 codex", "Found an executable codex on PATH")));
    const pkg = findNpmGlobalPackage("@openai/codex", this.detectEnv, this.platform);
    if (pkg) {
      return this.entryFromPackage(pkg, null, "global_npm", localized(loc("在 npm 全局安装里找到 @openai/codex（PATH 上没有 codex，多半是全局 bin 没进 PATH）", "Found @openai/codex in the npm global install (codex isn't on PATH, probably because the global bin never made it there)")));
    }
    return null;
  }

  /** 槽位里的包不完整（缺 package.json / 版本 / bin 入口）时返回 null。 */
  private slotEntry(record: SlotRecord): ResolvedEntry | null {
    const pkg = checkNpmPackage(record.root, "@openai/codex");
    if (!pkg) return null;
    return this.entryFromPackage(
      join(record.root, "node_modules", "@openai", "codex"),
      record.home,
      "slot",
      localized(loc(`用受管槽位 ${record.id}（${pkg.version}）`, `Using managed slot ${record.id} (${pkg.version})`)),
    );
  }

  /** 会话指定 harness_slot 时只用该槽位；否则沿用默认解析顺序。 */
  private resolveForInput(slotId: string | null): ResolvedEntry | null {
    if (slotId === null || slotId === undefined || slotId === "") return this.resolveEntry();
    const record = readSlots(this.dataDirOf(), "codex").find((item) => item.id === slotId);
    if (!record) {
      throw new NxcError(
        ERROR_CODES.HARNESS_EXEC_FAILED,
        localized(loc(`codex 槽位不存在: ${slotId}`, `codex slot doesn't exist: ${slotId}`)),
        localized(loc("检查会话的 harness_slot 或 slots.json", "Check the session's harness_slot or slots.json")),
      );
    }
    const entry = this.slotEntry(record);
    if (!entry) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        localized(loc(`codex 槽位 ${slotId} 的包不完整`, `The codex slot ${slotId} package is incomplete`)),
        localized(loc("重新安装该槽位，或在会话里换一个槽位", "Reinstall that slot, or pick another slot in the session")),
      );
    }
    return entry;
  }

  private readConfig(): { exe: string | null; codexHome: string | null } {
    const file = join(this.dataDirOf(), "harness", "codex", "config.json");
    if (!existsSync(file)) return { exe: null, codexHome: null };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return { exe: null, codexHome: null };
    }
    const record = asRecord(parsed);
    const exe = record?.["exe"];
    const codexHome = record?.["codex_home"];
    return {
      exe: typeof exe === "string" && exe.trim() !== "" ? exe : null,
      codexHome: typeof codexHome === "string" && codexHome.trim() !== "" ? codexHome : null,
    };
  }

  private readConfigExe(): string | null {
    return this.readConfig().exe;
  }

  /** 生效的 CODEX_HOME：与 launchSpec 同源（注入/槽位/受管隔离目录/配置，最后用户默认 ~/.codex）。 */
  private effectiveCodexHome(): string {
    return this.injectedHome ?? this.isolatedHome ?? this.readConfig().codexHome ?? join(this.homeDir, ".codex");
  }

  /**
   * 包里的入口：先找平台原生二进制，找不到才用 node 跑 codex.js。
   * A2 实测布局：原生包是兄弟目录 `@openai/codex-linux-x64/vendor/<triple>/bin/codex`
   * （npm 把可选依赖提升了），旧代码只找包内 node_modules，永远落空。
   * 这里按目录名扫，不写死架构，arm64 也不用猜三元组。
   */
  private vendorExe(pkg: string): string | null {
    const known = VENDOR_EXE[this.platform];
    const scopes = [join(pkg, ".."), join(pkg, "node_modules", "@openai")];
    if (known) {
      for (const scope of scopes) {
        const exe = join(scope, known.dir.replace(/^@openai\//, ""), known.exe);
        if (fileStat(exe)?.isFile() === true) return exe;
      }
    }
    const prefix = this.platform === "win32" ? "codex-win32-" : this.platform === "darwin" ? "codex-darwin-" : "codex-linux-";
    const exeName = this.platform === "win32" ? "codex.exe" : "codex";
    for (const scope of scopes) {
      let entries: string[] = [];
      try {
        entries = readdirSync(scope);
      } catch {
        continue;
      }
      for (const entry of entries.filter((name) => name.startsWith(prefix))) {
        const vendor = join(scope, entry, "vendor");
        let triples: string[] = [];
        try {
          triples = readdirSync(vendor);
        } catch {
          continue;
        }
        for (const triple of triples) {
          const exe = join(vendor, triple, "bin", exeName);
          if (fileStat(exe)?.isFile() === true) return exe;
        }
      }
    }
    return null;
  }

  private entryFromPackage(
    pkg: string,
    home: string | null,
    source: HarnessDetection["source"],
    reason: string,
  ): ResolvedEntry {
    const version = packageVersion(pkg, "@openai/codex");
    const detection = (path: string, executable: boolean | null, note: string): HarnessDetection => ({
      source,
      path,
      version_source: version?.source ?? null,
      reason: `${reason}；${note}`,
      executable,
    });
    const native = this.vendorExe(pkg);
    if (native) {
      return {
        command: native,
        prefix: [],
        version: version?.version ?? null,
        packageDir: pkg,
        home,
        detection: detection(native, isExecutableFile(native, this.platform), localized(loc("用平台原生二进制", "Using the platform native binary"))),
      };
    }
    const script = join(pkg, "bin", "codex.js");
    return {
      command: this.nodePath,
      prefix: [script],
      version: version?.version ?? null,
      packageDir: pkg,
      home,
      detection: detection(script, null, localized(loc("没找到平台原生包，用 Node 跑 codex.js（它自己会再找原生入口，缺了会在运行时报错）", "No platform native package, so Node runs codex.js (it looks for the native entry point itself and will error at runtime if it's missing)"))),
    };
  }

  private async *produce(input: AdapterRunInput, state: RunState, cleanupAbort: () => void): AsyncGenerator<AdapterEvent> {
    if (state.aborted) throw abortError();

    const entry = this.resolveForInput(input.harness_slot);
    if (!entry) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        this.notFoundReason(),
        localized(loc("在安装中心一键安装 codex 槽位，或手选已有的可执行文件", "One-click install a codex slot in the install center, or pick an existing executable by hand")),
      );
    }
    // A7（BUG-A7-1）：沙箱和审批策略只认 runtime 解析好的预设。
    // 以前这里「没指定就 workspace-write + approvalPolicy never」，
    // 用户以为没给权限，实际上它能写能跑且永不询问——那是用安全换
    // 能跑通。裸调用没给 permission 时按最严处理：显式原生档照校验，
    // 没指定就只读+不问，绝不默认放行。
    const permission = input.permission ?? null;
    const requested = permission ? permission.native_mode : input.permission_mode;
    let mode: (typeof PERMISSION_MODES)[number] = "read-only";
    if (requested !== null && requested !== "") {
      if (!(PERMISSION_MODES as readonly string[]).includes(requested)) {
        throw new NxcError(
          ERROR_CODES.HARNESS_NOT_SUPPORTED,
          localized(loc(`codex 适配器不支持权限模式「${requested}」`, `The codex adapter doesn't support permission mode “${requested}”`)),
          localized(loc("改用权限预设（read_only / workspace / ask / full_access），或原生档 read-only / workspace-write / danger-full-access", "Use a permission preset (read_only / workspace / ask / full_access), or a native mode: read-only / workspace-write / danger-full-access")),
        );
      }
      mode = requested as (typeof PERMISSION_MODES)[number];
    }
    const approvalPolicy = permission?.approval_policy ?? "never";

    const cwd = this.resolveCwd(input);
    const memoryText = input.memory_injection ? composeMemoryInjectionText(input.memory_injection) : "";
    const memoryControl = input.memory_injection !== null && input.memory_injection !== undefined;
    const launched = this.launchSpec(entry, cwd, memoryControl, input);

    let child: CodexSpawned;
    try {
      child = this.spawnImpl(launched.command, launched.args, launched.options);
    } catch (error) {
      throw this.spawnFailure(error);
    }
    state.child = child;

    // manifest 只在 spawn 成功之后写。写失败不杀轮次，但必须让用户看见
    // （C10 已知 Bug：以前 catch 里什么都不做）。
    if (memoryControl || this.isolatedHome !== undefined) {
      const { warning } = recordInjection(
        this.dataDirOf(),
        this.manifestEntry(input, entry, memoryText, memoryControl),
      );
      if (warning !== null) yield manifestWarningEvent(warning);
    }

    const diagnostics = new RunDiagnostics();
    const tracked = trackRpcChild(child, diagnostics);
    const channel = tracked.channel;
    const usage = new CumulativeUsage(input.turn_id);
    let sawText = false;
    let lastNoticeAt = Date.now();

    const abortWait = new Promise<never>((_, reject) => {
      state.finishAbort = () => reject(abortError());
      if (state.aborted) reject(abortError());
    });
    void abortWait.catch(() => undefined);

    // A7：等审批的时间不算轮次超时——人走开十分钟，轮次不该被判死。
    let deadline = Date.now() + (input.instance_run?.run_timeout_ms ?? RUN_TIMEOUT_MS);
    let nextId = 1;
    let sawSuccess = false;
    let failure: NxcError | null = null;
    const seenTools = new Set<string>();

    const send = (payload: Record<string, unknown>): void => {
      const stdin = child.stdin;
      if (!stdin) return;
      try {
        stdin.write(`${JSON.stringify(payload)}\n`);
      } catch {
        // 管道已断，等退出路径报错
      }
    };

    /**
     * A7：服务端发起的请求（审批 RPC）。有审批回调就翻成统一条目、
     * 真等收件箱的决定、再真回给原生进程；没回调一律拒绝。
     * 等待期间只阻塞这个轮次，状态由 runtime 写 waiting_approval。
     */
    let approvalWaitOffset = 0;
    const handleServerRequest = async (message: RpcMessage): Promise<AdapterEvent[]> => {
      const method = message.method ?? "";
      if (!APPROVAL_METHODS.has(method) || !input.approval) {
        this.declineApproval(message, send);
        return APPROVAL_METHODS.has(method)
          ? [{
              type: "adapter.warning",
              data: {
                code: "NXC-HARNESS-APPROVAL_DENIED",
                message: "codex 请求审批，但这一轮没有审批通道在场，已拒绝（不会自动同意）",
              },
            }]
          : [];
      }
      const params = message.params ?? {};
      const command = Array.isArray(params["command"])
        ? (params["command"] as unknown[]).map(String).join(" ")
        : typeof params["command"] === "string"
          ? params["command"]
          : null;
      const target =
        command ??
        (typeof params["grantRoot"] === "string" ? params["grantRoot"] : null) ??
        (typeof params["cwd"] === "string" && method.includes("fileChange") ? params["cwd"] : null);
      const reason = typeof params["reason"] === "string" ? params["reason"] : null;
      const startedWaiting = Date.now();
      const outcome = await Promise.race([
        input.approval({
          channel: "native_rpc",
          action_kind: method.includes("commandExecution")
            ? "command"
            : method.includes("fileChange")
              ? "file_write"
              : "other",
          tool_name: method,
          summary:
            command !== null
              ? `运行命令：${command}`
              : method.includes("fileChange")
                ? `写文件${target ? `：${target}` : ""}${reason ? `（${reason}）` : ""}`
                : `申请额外权限${reason ? `：${reason}` : ""}`,
          params,
          target,
          // Codex RPC 只认批/拒，改条件得拒绝后让模型重发，如实标。
          supports_modify: false,
        }),
        abortWait,
      ]);
      const waited = Date.now() - startedWaiting;
      deadline += waited;
      approvalWaitOffset += waited;
      if (state.aborted) throw abortError();
      // 应答严格白名单：只有 allow_once / allow_session 才放行，未知决定一律 decline（fail-closed）。
      send({
        id: message.id,
        result: {
          decision:
            outcome.decision === "allow_once"
              ? "accept"
              : outcome.decision === "allow_session"
                ? "acceptForSession"
                : "decline",
        },
      });
      return [];
    };
    const isServerRequest = (message: RpcMessage): boolean =>
      message.id !== undefined && !!message.method && message.result === undefined && !message.error;

    const early: AdapterEvent[] = [];
    const request = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      const id = nextId;
      nextId += 1;
      send({ id, method, params });
      const baseWaitUntil = Date.now() + this.rpcTimeoutMs;
      const startApprovalOffset = approvalWaitOffset;
      for (;;) {
        if (state.aborted) throw abortError();
        if (Date.now() > deadline) {
          throw classifiedError({ harness: "codex", exit_code: null, stdout: "", stderr: tracked.stderr(), timed_out: true }, "codex 轮次超时（总时限到点）");
        }
        const waitUntil = Math.min(baseWaitUntil + (approvalWaitOffset - startApprovalOffset), deadline);
        const left = waitUntil - Date.now();
        if (left <= 0) {
          throw classifiedError(
            { harness: "codex", exit_code: null, stdout: "", stderr: tracked.stderr(), timed_out: true },
            `codex ${method} 超时（握手阶段，${this.rpcTimeoutMs}ms 没响应）`,
          );
        }
        const message = await Promise.race([channel.next(left, () => state.aborted), abortWait]);
        if (message === null) {
          if (tracked.spawnError()) throw this.spawnFailure(tracked.spawnError());
          throw classifiedError(
            { harness: "codex", exit_code: tracked.exitCode(), signal: tracked.signal(), stdout: diagnostics.rawTail.join("\n"), stderr: tracked.stderr() },
            `codex ${method} 未返回响应：${redact(clip(tracked.stderr(), MESSAGE_LIMIT))}`,
          );
        }
        if (message.method === "non-json") continue; // 已进诊断
        if (message.id === id && (message.result !== undefined || message.error)) {
          if (message.error) {
            throw classifiedError(
              { harness: "codex", exit_code: null, stdout: "", stderr: tracked.stderr(), message: message.error.message ?? "" },
              redact(clip(message.error.message || `codex ${method} 失败`, MESSAGE_LIMIT)),
            );
          }
          return message.result;
        }
        if (isServerRequest(message)) {
          early.push(...(await handleServerRequest(message)));
          continue;
        }
        const produced = this.consume(message, input.turn_id, state, seenTools, send, diagnostics, usage);
        early.push(...produced.events);
        if (produced.fatal) throw produced.fatal;
      }
    };

    try {
      await request("initialize", {
        clientInfo: { name: "nexuscore", title: "NexusCore", version: "0.1" },
        capabilities: {},
      });
      send({ method: "initialized", params: {} });

      const resume = input.harness_session_id !== null && input.harness_session_id !== "";
      const threadParams: Record<string, unknown> = resume
        ? { threadId: input.harness_session_id, sandbox: mode, approvalPolicy }
        : { cwd, sandbox: mode, approvalPolicy };
      // 受管注入只走 developerInstructions，绝不设置 baseInstructions（不替换系统提示词）。
      if (memoryText !== "") threadParams["developerInstructions"] = memoryText;
      const started = asRecord(await request(resume ? "thread/resume" : "thread/start", threadParams));
      const thread = asRecord(started?.["thread"]);
      const threadId =
        (typeof thread?.["id"] === "string" && thread["id"]) ||
        (typeof thread?.["sessionId"] === "string" && thread["sessionId"]) ||
        (typeof started?.["threadId"] === "string" && started["threadId"]) ||
        (typeof started?.["sessionId"] === "string" && started["sessionId"]) ||
        "";
      if (threadId === "") {
        throw new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          localized(loc("codex thread/start 未返回 thread id", "codex thread/start didn't return a thread id")),
          localized(loc("检查 codex 登录态与配置", "Check the codex login state and configuration")),
        );
      }
      state.threadId = threadId;
      state.handshakeDone = true;
      for (const event of early) yield event;
      early.length = 0;
      yield { type: "harness.session", data: { harness_session_id: threadId } };

      const turnParams: Record<string, unknown> = {
        threadId,
        input: [{ type: "text", text: input.text }],
        cwd,
      };
      if (input.model) turnParams["model"] = input.model;
      // v2 协议字段：effort；0.177.4 schema 已核实。
      if (input.effort) turnParams["effort"] = input.effort;
      const turn = asRecord(await request("turn/start", turnParams));
      const turnObj = asRecord(turn?.["turn"]);
      state.turnId = (typeof turnObj?.["id"] === "string" && turnObj["id"]) || state.turnId;
      for (const event of early) yield event;
      early.length = 0;

      while (Date.now() < deadline) {
        if (state.aborted) throw abortError();
        const message = await Promise.race([
          channel.next(Math.min(this.rpcTimeoutMs, deadline - Date.now()), () => state.aborted),
          abortWait,
        ]);
        if (message === null) {
          // 单次等待超时 ≠ 轮次结束：子进程还活着就继续等（真实 codex 传输回退可能静默 2 分钟以上）。
          if (channel.isClosed || tracked.exited()) break;
          if (Date.now() - lastNoticeAt >= 60_000) {
            lastNoticeAt = Date.now();
            yield { type: "adapter.warning", data: { code: "HARNESS_STILL_RUNNING", message: "codex 长时间没输出，进程还活着，继续等（传输回退静默两分钟以上都见过）" } };
          }
          continue;
        }
        if (message.method === "non-json") continue; // 已进诊断
        // A7：服务端请求（审批）先于普通事件消费——审批 RPC 不是未知事件，
        // 不能进诊断更不能没人应答；等审批的时间在 handleServerRequest
        // 里加回 deadline，不算轮次超时。
        if (isServerRequest(message)) {
          for (const event of await handleServerRequest(message)) yield event;
          continue;
        }
        const produced = this.consume(message, input.turn_id, state, seenTools, send, diagnostics, usage);
        for (const event of produced.events) {
          if (event.type === "item.text.delta") sawText = true;
          yield event;
        }
        if (produced.fatal) {
          failure = produced.fatal;
          break;
        }
        if (produced.done) {
          sawSuccess = produced.success;
          break;
        }
      }
      const timedOut = !sawSuccess && !failure && Date.now() >= deadline;
      if (usage.degradedNote) diagnostics.degraded(usage.degradedNote);
      const finalUsage = usage.final();
      if (finalUsage && sawSuccess) yield { type: "usage", data: { usage: finalUsage } };
      for (const unknownEvent of diagnostics.unknownEventItems()) yield unknownEvent;
      const warning = diagnostics.warning("codex");
      if (warning) yield warning;
      if (state.aborted) throw abortError();
      // 以前 stdout 关了但进程没退会直接落到成功（!sawSuccess && exited
      // 才报错）。现在走公共判定：没终局就是没终局。
      const failed = finalizeRun({
        harness: "codex",
        outcome: tracked.outcome({ fatal: failure, timedOut, sawText }),
        diagnostics,
        sawTerminal: sawSuccess,
        spawnFailure: (e) => this.spawnFailure(e),
      });
      if (failed) throw failed;
    } catch (error) {
      if (isAbort(error) || state.aborted) {
        this.interrupt(state, send);
        if (state.child) killTree(state.child, this.platform, { killProcess: this.killProcess, taskkillSpawn: this.taskkillSpawn });
        throw abortError();
      }
      throw error;
    } finally {
      state.settled = true;
      state.finishAbort = null;
      cleanupAbort();
      try {
        child.stdin?.end();
      } catch {
        // 管道可能已经断了
      }
      // app-server 是常驻进程，轮次结束不杀就会一轮漏一个。
      if (!tracked.exited()) killTree(child, this.platform, { killProcess: this.killProcess, taskkillSpawn: this.taskkillSpawn });
    }
  }

  /** 握手完成后取消才发 turn/interrupt。旧协议参数是 threadId + turnId。 */
  private interrupt(state: RunState, send: (payload: Record<string, unknown>) => void): void {
    if (!state.handshakeDone || !state.threadId || !state.turnId) return;
    send({
      id: 9001,
      method: "turn/interrupt",
      params: { threadId: state.threadId, turnId: state.turnId },
    });
  }

  /**
   * 一条服务端消息 → 事件。
   * 通知名按旧客户端核实：item/agentMessage/delta、item/reasoning/delta、
   * item/started、item/completed、thread/tokenUsage/updated、turn/completed。
   * 审批请求在调用方先被 handleServerRequest 截走；这里只剩兜底拒绝。
   */
  private consume(
    message: RpcMessage,
    turnId: string,
    state: RunState,
    seenTools: Set<string>,
    send: (payload: Record<string, unknown>) => void,
    diagnostics: RunDiagnostics,
    cumulative: CumulativeUsage,
  ): { events: AdapterEvent[]; fatal: NxcError | null; done: boolean; success: boolean } {
    const events: AdapterEvent[] = [];
    const method = message.method;
    const params = message.params ?? {};

    if (message.id !== undefined && method && message.result === undefined && !message.error) {
      this.declineApproval(message, send);
      events.push({
        type: "adapter.warning",
        data: {
          code: "NXC-HARNESS-APPROVAL_DENIED",
          message: "codex 请求审批，但这一轮没有审批通道在场，已拒绝",
        },
      });
      return { events, fatal: null, done: false, success: false };
    }

    if (!method) return { events, fatal: null, done: false, success: false };

    if (method === "item/agentMessage/delta") {
      const delta = typeof params["delta"] === "string" ? params["delta"] : "";
      const itemId = typeof params["itemId"] === "string" ? params["itemId"] : "";
      if (itemId !== "") state.textDeltaItems.add(itemId);
      if (delta !== "") {
        events.push({ type: "item.text.delta", data: { item_id: `${turnId}:text:0`, delta } });
      }
      return { events, fatal: null, done: false, success: false };
    }

    if (method === "item/reasoning/delta" || method === "item/reasoning/summaryDelta") {
      const delta = typeof params["delta"] === "string" ? params["delta"] : "";
      const itemId = typeof params["itemId"] === "string" ? params["itemId"] : "";
      if (itemId !== "") state.reasoningDeltaItems.add(itemId);
      if (delta !== "") {
        events.push({ type: "item.reasoning.delta", data: { item_id: `${turnId}:reasoning:0`, delta } });
      }
      return { events, fatal: null, done: false, success: false };
    }

    const item = asRecord(params["item"]);
    if (method === "item/started" && item && isToolItem(item)) {
      const callId = toolCallId(item);
      if (!seenTools.has(callId)) {
        seenTools.add(callId);
        events.push(toolCallEvent(turnId, callId, item));
      }
      return { events, fatal: null, done: false, success: false };
    }

    if (method === "item/completed" && item) {
      const kind = typeof item["type"] === "string" ? item["type"] : "";
      const itemId = typeof item["id"] === "string" ? item["id"] : "";
      if (kind === "agentMessage") {
        // 已经流式发过同一个 item：全文不再重复输出（真实 0.177.4 两者都推）。
        const streamed = itemId !== "" && state.textDeltaItems.has(itemId);
        if (!streamed && typeof item["text"] === "string" && item["text"] !== "") {
          events.push({ type: "item.text.delta", data: { item_id: `${turnId}:text:0`, delta: item["text"] } });
        }
      } else if (kind === "reasoning") {
        const streamed = itemId !== "" && state.reasoningDeltaItems.has(itemId);
        const parts = streamed ? [] : [...asStrings(item["summary"]), ...asStrings(item["content"])];
        for (const part of parts) {
          events.push({ type: "item.reasoning.delta", data: { item_id: `${turnId}:reasoning:0`, delta: part } });
        }
      } else if (isToolItem(item)) {
        const callId = toolCallId(item);
        if (!seenTools.has(callId)) {
          seenTools.add(callId);
          events.push(toolCallEvent(turnId, callId, item));
        }
        const { output, failed } = toolOutput(item);
        events.push({
          type: "item.tool_result",
          data: {
            item_id: `${turnId}:tool:${callId}`,
            call_id: callId,
            status: failed ? "error" : "ok",
            output,
            error: failed ? output : null,
          },
        });
      }
      return { events, fatal: null, done: false, success: false };
    }

    if (method === "error") {
      // A2 实测：无凭据时握手全成功，然后 error 通知 willRetry:true
      // （Reconnecting...）。会重试的记降级继续等，不重试的直接分类失败，
      // 不许把「握手成功」当健康信号。
      const err = asRecord(params["error"]) ?? params;
      const message = String(err["message"] ?? params["message"] ?? "codex 报错");
      if (params["willRetry"] === true || err["willRetry"] === true) {
        diagnostics.degraded(`codex 上游重试中：${clip(message, 120)}`);
        return { events, fatal: null, done: false, success: false };
      }
      return {
        events,
        fatal: classifiedError(
          { harness: "codex", exit_code: null, stdout: JSON.stringify(params).slice(0, 800), stderr: "", message },
          redact(clip(message, MESSAGE_LIMIT)),
        ),
        done: true,
        success: false,
      };
    }

    if (method === "thread/tokenUsage/updated") {
      const tokenUsage = asRecord(params["tokenUsage"]);
      const total = usageFrom(asRecord(tokenUsage?.["total"]));
      const last = usageFrom(asRecord(tokenUsage?.["last"]));
      // BUG-A9-4：total 是线程累计，记本轮差值；只取 last 会让工具
      // 调用越多的轮次少记得越厉害。没有 total 才退回 last 增量。
      const snapshot = total ? cumulative.push(total, last) : last;
      if (snapshot) events.push({ type: "usage", data: { usage: snapshot } });
      return { events, fatal: null, done: false, success: false };
    }

    if (method === "turn/completed") {
      const turn = asRecord(params["turn"]);
      const status = typeof turn?.["status"] === "string" ? turn["status"] : "completed";
      if (status === "completed") return { events, fatal: null, done: true, success: true };
      const errObj = asRecord(turn?.["error"]);
      const errText = typeof errObj?.["message"] === "string" ? errObj["message"] : `codex 轮次状态 ${status}`;
      return {
        events,
        fatal: classifiedError(
          { harness: "codex", exit_code: null, stdout: JSON.stringify(params).slice(0, 800), stderr: "", message: errText },
          redact(clip(errText, MESSAGE_LIMIT)),
        ),
        done: true,
        success: false,
      };
    }

    const benign = [
      "thread/started", "turn/started", "thread/status/changed", "remoteControl/status/changed",
      "item/started", "thread/name/updated", "mcpServer/startupStatus/updated", "account/rateLimits/updated",
      "item/commandExecution/outputDelta", "turn/diff/updated", "turn/plan/updated",
    ];
    if (!benign.includes(method)) diagnostics.unknown(method);
    return { events, fatal: null, done: false, success: false };
  }

  /**
   * 没有审批回调时的兜底：拒绝，绝不自动同意。
   * 应答形状按旧客户端核实：{ id, result: { decision: "decline" } }。
   * 未知请求同样回一个 JSON-RPC 错误，避免 codex 一直等。
   */
  private declineApproval(message: RpcMessage, send: (payload: Record<string, unknown>) => void): void {
    const method = message.method ?? "";
    if (APPROVAL_METHODS.has(method)) {
      send({ id: message.id, result: { decision: "decline" } });
      return;
    }
    send({ id: message.id, error: { code: -32601, message: `Unsupported method: ${method}` } });
  }


  /**
   * 官方目录没登录也能拉（0.179.0 实测，旧说法错了）。短命
   * app-server：initialize → model/list → 杀掉。目录在不等于能跑，
   * 真链路仍等账号；拉不到就回空加原因，设置页继续允许手填。
   */
  async official_model_catalog(): Promise<{ entries: import("@nexuscore/contracts").ModelCatalogEntry[]; unavailable_reason: string | null }> {
    const entry = this.resolveEntry();
    if (!entry) return { entries: [], unavailable_reason: localized(loc("没装 Codex，官方目录拉不到；手填模型 ID 仍能用。", "Codex isn't installed, so the official catalog can't be fetched; hand-entered model IDs still work.")) };
    const home = this.isolatedHome ?? join(this.dataDirOf(), "harness", "codex", "catalog-home");
    mkdirSync(home, { recursive: true });
    const launched = this.launchSpec(entry, home, false);
    let child: CodexSpawned;
    try { child = this.spawnImpl(launched.command, launched.args, { ...launched.options, env: { ...launched.options.env, CODEX_HOME: home } }); }
    catch { return { entries: [], unavailable_reason: localized(loc("Codex app-server 没起来，官方目录这回没拉到。", "The Codex app-server didn't start, so the official catalog wasn't fetched this time.")) }; }
    try {
      const tracked = trackRpcChild(child, new RunDiagnostics());
      const send = (o: Record<string, unknown>) => { try { child.stdin?.write(`${JSON.stringify(o)}\n`); } catch { /* 关了 */ } };
      const wait = async (id: number): Promise<RpcMessage | null> => {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
          const msg = await tracked.channel.next(Math.max(1, deadline - Date.now()), () => false);
          if (!msg) return null;
          if (msg.id === id) return msg;
          if (msg.id !== undefined && msg.method && msg.result === undefined && !msg.error) {
            this.declineApproval(msg, send);
          }
        }
        return null;
      };
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "nexuscore", title: "NexusCore", version: "0.1" }, capabilities: {} } });
      if (!(await wait(1))) throw new Error("initialize");
      send({ method: "initialized", params: {} });
      send({ id: 2, method: "model/list", params: {} });
      const reply = await wait(2);
      const data = asRecord(reply?.result)?.["data"];
      if (!Array.isArray(data)) throw new Error(reply?.error?.message ?? "model/list");
      const entries = data.flatMap((raw) => {
        const m = asRecord(raw);
        const id = typeof m?.["id"] === "string" ? m["id"] : typeof m?.["model"] === "string" ? m["model"] : null;
        if (!m || !id || m["hidden"] === true) return [];
        const efforts = Array.isArray(m["supportedReasoningEfforts"])
          ? m["supportedReasoningEfforts"].flatMap((e) => { const v = typeof e === "string" ? e : asRecord(e)?.["reasoningEffort"]; return typeof v === "string" && (EFFORTS as readonly string[]).includes(v) ? [v] : []; })
          : [...EFFORTS];
        return [{
          id,
          label: typeof m["displayName"] === "string" ? m["displayName"] : id,
          source: "official_api" as const,
          context_tokens: numberOrNull(m["contextWindow"]),
          max_output_tokens: null,
          multimodal: Array.isArray(m["inputModalities"]) ? m["inputModalities"].includes("image") : null,
          efforts,
          ...(m["isDefault"] === true ? { is_default: true } : {}),
        }];
      });
      return { entries, unavailable_reason: entries.length ? null : localized(loc("官方目录回了空清单；手填仍能用。", "The official catalog came back empty; hand-entry still works.")) };
    } catch (error) {
      return { entries: [], unavailable_reason: localized(loc(`官方目录这回没拉到（${error instanceof Error ? error.message : "未知"}）；手填模型 ID 仍能用。`, `The official catalog wasn't fetched this time (${error instanceof Error ? error.message : "unknown"}); hand-entered model IDs still work.`)) };
    } finally {
      killTree(child, this.platform, { killProcess: this.killProcess, taskkillSpawn: this.taskkillSpawn });
    }
  }

  private launchSpec(
    entry: ResolvedEntry,
    cwd: string,
    memoryControl: boolean,
    input?: AdapterRunInput,
  ): { command: string; args: string[]; options: SpawnOptions } {
    const logical = [...entry.prefix, "app-server"];
    // 受管关闭原生记忆：只在临时启动参数里加开关，绝不修改 ~/.codex/config.toml。
    if (memoryControl) logical.push(...CODEX_MEMORY_OFF_FLAGS);
    const channel = input?.tool_channel ?? null;
    if (channel) {
      // 工具桥只进启动参数，不污染 CODEX_HOME 的 config.toml。TOML
      // 基本字符串和 JSON 字符串同形（路径里的反斜杠/引号都转义）。
      // capability 不进 argv：env 里只有 0600 桥配置文件的路径。
      const name = channel.server_name;
      if (!/^[A-Za-z0-9_-]+$/.test(name)) {
        throw new NxcError(
          ERROR_CODES.HARNESS_NOT_SUPPORTED,
          localized(loc(`工具桥服务名不合法：${name}`, `Invalid tool bridge server name: ${name}`)),
          localized(loc("只允许字母、数字、下划线和连字符", "Only letters, digits, underscores, and hyphens are allowed")),
        );
      }
      logical.push(
        "-c", `mcp_servers.${name}.command=${JSON.stringify(channel.node_path)}`,
        "-c", `mcp_servers.${name}.args=[${JSON.stringify(channel.shim_path)}]`,
        "-c", `mcp_servers.${name}.env={NEXUSCORE_TOOL_BRIDGE_CONFIG=${JSON.stringify(channel.bridge_config_file)}}`,
      );
    }
    // A4：白名单组装。实例 home 优先，其次 D-042 的受管 home，最后旧配置。
    // CODEX_HOME 必须预先存在（A2 实测），mkdir 是必需不是保险。
    const instanceHome = input?.instance_run?.home_path ?? null;
    // A11：指名槽位又没实例 home 时用槽位自己的 home，换版本不串数据。
    const slotHome = input?.harness_slot ? entry.home : null;
    const home =
      instanceHome ??
      this.injectedHome ??
      slotHome ??
      this.isolatedHome ??
      this.readConfig().codexHome ??
      undefined;
    if (home) {
      mkdirSync(home, { recursive: true });
    }
    const env = assembleChildEnv({
      base: this.env,
      injected: { ...(input?.instance_run?.env ?? {}), ...(home ? { CODEX_HOME: home } : {}) },
    });
    const base: SpawnOptions = childSpawnOptions(this.platform, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    if (!isCmdShim(entry.command)) {
      return { command: entry.command, args: logical, options: base };
    }
    const commandLine = quoteCmdLine([entry.command, ...logical]);
    const comSpec = process.env["ComSpec"] ?? "cmd.exe";
    return {
      command: comSpec,
      args: ["/d", "/s", "/c", commandLine],
      options: { ...base, windowsVerbatimArguments: true },
    };
  }

  /** 审计条目：只记录临时启动参数与哈希，绝不记录用户 auth.json 等文件。 */
  private manifestEntry(
    input: AdapterRunInput,
    entry: ResolvedEntry,
    memoryText: string,
    memoryControl: boolean,
  ): InjectionManifestEntry {
    const isolated =
      input.instance_run?.home_path ??
      this.injectedHome ??
      (input.harness_slot ? entry.home : null) ??
      this.isolatedHome;
    return {
      ...manifestBase({
        adapter: "codex",
        adapterVersion: entry.version ?? null,
        profile: input.harness_profile ?? null,
        sessionId: input.session_id,
        method: memoryControl
          ? memoryText === ""
            ? "managed_launch_flags"
            : "managed_launch_flags+developer_instructions"
          : "managed_home",
        injection: input.memory_injection ?? null,
        injectionText: memoryText,
        disabledSwitches: memoryControl
          ? [
              "--disable memories",
              "--disable external_agent_memory_import",
              "-c features.memories=false",
              "-c memories.use_memories=false",
              "-c memories.generate_memories=false",
            ]
          : [],
        isolation: isolated
          ? { mechanism: "managed_home", path: isolated, user_global_config_untouched: true }
          : { mechanism: "none", path: null, user_global_config_untouched: true },
      }),
      target_paths: memoryControl ? ["argv:codex app-server（临时启动参数）"] : [],
      original_hash: null,
      generated_hash: memoryControl
        ? sha256Hex(CODEX_MEMORY_OFF_FLAGS.join(" "))
        : sha256Hex(isolated ?? ""),
      global_config_touched: false,
      restore_action: {
        kind: "ephemeral",
        note: isolated
          ? "仅启动参数；会话/状态落在受管 CODEX_HOME；~/.codex 未改动"
          : "仅启动参数，进程结束即失效；~/.codex 未改动",
      },
    };
  }

  private resolveCwd(input: AdapterRunInput): string {
    return resolveWorkspace(input.workspace_path, () => {
      const dir = join(this.dataDirOf(), "workspaces", input.session_id);
      mkdirSync(dir, { recursive: true });
      return dir;
    }, fileStat);
  }

  private spawnFailure(error: unknown): NxcError {
    return spawnFailureFor("codex", error, "检查 codex 登录态与配置");
  }
}

const TOOL_TYPES = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall"]);

function isToolItem(item: Record<string, unknown>): boolean {
  return typeof item["type"] === "string" && TOOL_TYPES.has(item["type"]);
}

let fallbackToolCallSeq = 0;
function toolCallId(item: Record<string, unknown>): string {
  for (const key of ["id", "itemId", "toolUseId"]) {
    const val = item[key];
    if (typeof val === "string" && val !== "") return val;
  }
  fallbackToolCallSeq += 1;
  return `unknown-${fallbackToolCallSeq}`;
}

function toolName(item: Record<string, unknown>): string {
  const type = item["type"];
  if (type === "commandExecution") return "exec_command";
  if (type === "fileChange") return "apply_patch";
  if (type === "mcpToolCall") {
    const server = typeof item["server"] === "string" ? item["server"] : "mcp";
    const tool = typeof item["tool"] === "string" ? item["tool"] : "unknown";
    return `mcp.${server}.${tool}`;
  }
  if (type === "dynamicToolCall") return typeof item["tool"] === "string" ? item["tool"] : "unknown";
  return "unknown";
}

function toolInput(item: Record<string, unknown>): unknown {
  const type = item["type"];
  if (type === "commandExecution") {
    return { command: item["command"] ?? "", cwd: item["cwd"] ?? "" };
  }
  if (type === "fileChange") return { changes: item["changes"] ?? [] };
  if (type === "mcpToolCall" || type === "dynamicToolCall") {
    return item["arguments"] ?? item["args"] ?? {};
  }
  return {};
}

function toolCallEvent(turnId: string, callId: string, item: Record<string, unknown>): AdapterEvent {
  return {
    type: "item.tool_call",
    data: { item_id: `${turnId}:tool:${callId}`, call_id: callId, tool: toolName(item), input: toolInput(item) },
  };
}

function toolOutput(item: Record<string, unknown>): { output: string; failed: boolean } {
  const type = item["type"];
  if (type === "commandExecution") {
    const output = typeof item["aggregatedOutput"] === "string" ? item["aggregatedOutput"] : "";
    const exitCode = numberOrNull(item["exitCode"]);
    return { output, failed: exitCode !== null && exitCode !== 0 };
  }
  if (type === "fileChange") {
    const status = typeof item["status"] === "string" ? item["status"] : "";
    return { output: status, failed: status === "failed" };
  }
  const error = item["error"];
  if (error) return { output: clip(JSON.stringify(error), MESSAGE_LIMIT), failed: true };
  const result = item["result"];
  return { output: result === undefined ? "" : clip(JSON.stringify(result), MESSAGE_LIMIT), failed: false };
}

function asStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((part): part is string => typeof part === "string" && part !== "");
}

/** tokenUsage.total / .last 的字段映射。cache_write 这家不报，保持 null。 */
function usageFrom(raw: Record<string, unknown> | null): Usage | null {
  return mapUsage(
    raw,
    {
      input: ["inputTokens"],
      output: ["outputTokens"],
      cacheRead: ["cachedInputTokens"],
      reasoning: ["reasoningOutputTokens"],
      total: ["totalTokens"],
    },
    { final: false },
  );
}

/** 测试用假 app-server。按收到的 JSON-RPC 请求应答，并按脚本推送通知。 */
export function fakeAppServer(options: {
  /** 收到 turn/start 之后按序推到 stdout 的通知（JSON 对象）。 */
  notifications?: Record<string, unknown>[];
  /** thread/start 与 thread/resume 返回的 thread id。 */
  threadId?: string;
  /** turn/start 返回的 turn id。 */
  turnId?: string;
  /** 某个请求直接回 JSON-RPC 错误。 */
  failMethod?: string;
  stderr?: string;
  exitCode?: number;
  /** 不应答，用来测取消。 */
  hang?: boolean;
  /** turn/start 应答后先静默这么久（毫秒），再推通知并结束。用来测长静默不误判。 */
  gapMs?: number;
  spawnError?: NodeJS.ErrnoException;
}): CodexSpawned & { killed: boolean; sent: string[] } {
  const stdout = new Readable({ read() {} });
  const stderr = new Readable({ read() {} });
  const sent: string[] = [];
  const emitter = new EventEmitter();
  let buffer = "";

  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      buffer += chunk.toString();
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line !== "") handle(line);
        index = buffer.indexOf("\n");
      }
      callback();
    },
  });

  const proc: CodexSpawned & { killed: boolean; sent: string[] } = {
    stdin,
    stdout,
    stderr,
    pid: 4747,
    killed: false,
    sent,
    kill() {
      proc.killed = true;
      queueMicrotask(() => emitter.emit("exit", null, "SIGKILL"));
      return true;
    },
    once(event: "error" | "exit", listener: (...args: never[]) => void) {
      emitter.once(event, listener as (...args: unknown[]) => void);
      return proc;
    },
  };

  const reply = (payload: Record<string, unknown>): void => {
    stdout.push(`${JSON.stringify(payload)}\n`);
  };

  const handle = (line: string): void => {
    sent.push(line);
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    if (!parsed || parsed["id"] === undefined || typeof parsed["method"] !== "string") return;
    const method = parsed["method"];
    const id = parsed["id"];
    if (options.failMethod && method === options.failMethod) {
      reply({ id, error: { code: -32000, message: "boom" } });
      queueMicrotask(() => {
        stdout.push(null);
        emitter.emit("exit", options.exitCode ?? 1, null);
      });
      return;
    }
    if (method === "initialize") {
      reply({ id, result: { userAgent: "codex-fixture", codexHome: null } });
      return;
    }
    if (method === "thread/start" || method === "thread/resume") {
      reply({ id, result: { thread: { id: options.threadId ?? "thread-1" } } });
      return;
    }
    if (method === "turn/start") {
      reply({ id, result: { turn: { id: options.turnId ?? "turn-1" } } });
      // hang 只卡住通知循环，握手照常应答，取消路径才能拿到 turnId 发 turn/interrupt。
      if (options.hang) return;
      const finish = (): void => {
        for (const note of options.notifications ?? []) reply(note);
        queueMicrotask(() => {
          stdout.push(null);
          emitter.emit("exit", options.exitCode ?? 0, null);
        });
      };
      if (options.gapMs !== undefined && options.gapMs > 0) {
        setTimeout(finish, options.gapMs);
        return;
      }
      finish();
      return;
    }
    if (method === "turn/interrupt") {
      reply({ id, result: {} });
    }
  };

  queueMicrotask(() => {
    if (options.spawnError) {
      emitter.emit("error", options.spawnError);
      return;
    }
    if (options.stderr) stderr.push(options.stderr);
    stderr.push(null);
  });

  return proc;
}
