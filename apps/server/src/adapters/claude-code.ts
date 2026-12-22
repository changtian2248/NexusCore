import type { SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, type Stats } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { join, resolve } from "node:path";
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
import { checkNpmPackage, readSlots, type SlotRecord } from "../install/slots.js";
import {
  composeMemoryInjectionText,
  manifestBase,
  manifestWarningEvent,
  recordInjection,
  sha256Hex,
} from "../memory/harness-control.js";
import type { SpawnImpl, SpawnedProcess } from "./cc-haha.js";
import { assembleChildEnv } from "./child-env.js";
import {
  RunDiagnostics,
  abortError,
  childSpawnOptions,
  finalizeRun,
  isAbort,
  isCmdShim,
  isRealChild,
  killTree,
  killTreeAndWait,
  quoteCmdLine,
  realSpawn,
  resolveWorkspace,
  runLineChild,
  spawnFailureFor,
  writeStdin,
} from "./common/process.js";
import { classifiedError, clip, redact } from "./common/errors.js";
import {
  detectionEnv,
  executableNames,
  findNamedExecutable,
  findNpmGlobalPackage,
  findOnPath,
  isExecutableFile,
  packageVersion,
  versionNearExecutable,
} from "./common/detect.js";
import type { HarnessDetection } from "@nexuscore/contracts";
import { fakeChild } from "./common/fake.js";
import { resultErrorText, resumeArg } from "./common/claude-transcript.js";
import { hasNativeImages, streamJsonUserMessage } from "./common/attachments.js";
import { removeTempFile, writeRestrictedTemp } from "./temp-files.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";

const CLAUDE_PKG = "@anthropic-ai/claude-code";
const RESULT_MESSAGE_LIMIT = 500;
const MODEL_RE = /^[A-Za-z0-9._:/@+-]{1,128}$/;
const SESSION_RE = /^[A-Za-z0-9._-]{1,128}$/;

// A2 实测（2.1.353 --help + 探针）：effort 没有 auto，传 auto 只在 stderr
// 警告一句然后静默用默认值；权限模式官方列 acceptEdits/auto/
// bypassPermissions/manual/dontAsk/plan，default 是能用的别名。
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const PERMISSION_MODES = ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions", "auto", "manual"] as const;
/**
 * A7 只读预设禁掉的原生工具。plan 模式本身还留着 Bash（号称只读命令，
 * 但那是模型自觉+启发式），「真只读」不能赌这个：写工具和 Bash 一起
 * 进 --disallowedTools，模型手里根本没有能改文件的东西。
 */
const READ_ONLY_DISALLOWED = ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash"];

export interface ClaudeCodeOptions {
  /** NexusCore 数据目录：配置、超长 prompt、默认工作目录都放这里。 */
  dataDir?: string;
  /** 用户 home，只用来 stat `~/.claude/.credentials.json`。默认 os.homedir()。 */
  homeDir?: string;
  /** 注入 PATH（分隔符与宿主一致）。给了它就同时隔离探测环境，不漏宿主的全局安装。 */
  envPath?: string;
  /** 探测环境（NPM_CONFIG_PREFIX / APPDATA 等）。测试注入。 */
  env?: NodeJS.ProcessEnv;
  /** 直接指定入口，跳过 config.json 与 PATH 扫描。测试用。 */
  exePath?: string;
  platform?: NodeJS.Platform;
  spawnImpl?: SpawnImpl;
  /** JS 入口槽位用 node 启动，默认 process.execPath。 */
  nodePath?: string;
  /**
   * D-042：受管配置/数据目录。设置后 describe 只看该目录下的 .credentials.json，
   * spawn 时注入 CLAUDE_CONFIG_DIR，不再读写用户 ~/.claude。
   */
  isolatedConfigDir?: string;
}

interface ResolvedClaude {
  exe: string;
  version: string | null;
  /** 受管槽位自己的 home；非槽位来源为 null。 */
  home: string | null;
  detection: HarnessDetection;
}

interface RunState {
  child: SpawnedProcess | null;
  /** A8：首轮 --append-system-prompt-file 的临时文件（0600，轮次结束删）。 */
  systemPromptFile: string | null;
  /** C10：本轮 --settings 临时文件（原生记忆三开关，轮次结束删）。 */
  settingsFile: string | null;
  aborted: boolean;
  settled: boolean;
  finishAbort: (() => void) | null;
}

const CAPABILITIES: HarnessDescriptor["capabilities"] = {
  streaming: true,
  resume: true,
  cancel: true,
  // A5：models 说的是「适配器吃不吃模型参数」，不是「目录非不非空」。
  // 目录空时手填必须可用（BUG-A5-1），目录本身走 /model-catalog。
  models: true,
  slots: true,
  profiles: false,
  permission_modes: [...PERMISSION_MODES],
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



export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly id = "claude-code";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  /** A8 首家接线：--mcp-config 注入本轮桥，官方二进制零成本验过握手与清单。 */
  readonly tool_channel = "mcp_stdio" as const;

  private readonly homeDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly spawnImpl: SpawnImpl;
  private readonly exePath: string | undefined;
  private readonly envPath: string | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly dataDirOf: () => string;
  private readonly nodePath: string;
  private readonly isolatedConfigDir: string | undefined;

  constructor(options: ClaudeCodeOptions = {}) {
    this.isolatedConfigDir = options.isolatedConfigDir;
    this.homeDir = options.homeDir ?? homedir();
    this.platform = options.platform ?? osPlatform();
    this.spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => realSpawn(command, args, spawnOptions) as SpawnedProcess);
    this.exePath = options.exePath;
    this.envPath = options.envPath;
    this.env = options.env;
    this.nodePath = options.nodePath ?? process.execPath;
    const injected = options.dataDir;
    this.dataDirOf =
      injected !== undefined ? () => injected : () => process.env["NEXUSCORE_DATA_DIR"] || join(homedir(), ".nexuscore");
  }

  detected_executable(): { command: string; prefix: string[] } | null {
    try {
      const resolved = this.resolveInstall(null);
      if (!resolved) return null;
      return /\.(?:c|m)?js$/i.test(resolved.exe)
        ? { command: this.nodePath, prefix: [resolved.exe] }
        : { command: resolved.exe, prefix: [] };
    } catch {
      return null;
    }
  }

  async describe(): Promise<HarnessDescriptor> {
    const resolved = this.resolveInstall(null);
    const installed = resolved !== null;
    const credentials =
      this.isolatedConfigDir !== undefined
        ? join(this.isolatedConfigDir, ".credentials.json")
        : join(this.homeDir, ".claude", ".credentials.json");
    const credentialStat = installed ? fileStat(credentials) : null;
    // A8 真测撞到的：API Key/令牌走环境也是真配置（A2 的 apiKeySource
    // 信号），只判存在、不读值。只认 .credentials.json 会把 MiniMax 这类
    // Anthropic 兼容供应商全判成未配置。实例级供应商配置归 A4。
    const envCredential = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"].some(
      (k) => (this.isolatedConfigDir === undefined ? ((this.env ?? process.env)[k] ?? "") !== "" : false),
    );
    const configured =
      (credentialStat?.isFile() === true && credentialStat.size > 0) || envCredential;

    // A1：装好又登录了也只是「已配置」，没真测过就是 unverified，ready 由注册表按矩阵推导。
    let availability: HarnessDescriptor["availability"] = "unverified";
    let reason: string | null = null;
    if (!installed) {
      availability = "not_installed";
      reason = this.notFoundReason();
    } else if (!configured) {
      availability = "not_configured";
      reason =
        this.isolatedConfigDir !== undefined
          ? localized(loc(`未发现隔离目录下的 .credentials.json（只检查文件是否存在且非空，不读取内容）；在 NexusCore 隔离目录完成一次官方登录（CLAUDE_CONFIG_DIR=${this.isolatedConfigDir}），不会影响 ~/.claude`, `No .credentials.json in the isolated directory (only existence and non-emptiness are checked, never contents). Complete one official login in the NexusCore isolated directory (CLAUDE_CONFIG_DIR=${this.isolatedConfigDir}); ~/.claude won't be touched`))
          : localized(loc("未发现 ~/.claude/.credentials.json（只检查文件是否存在且非空，不读取内容）", "No ~/.claude/.credentials.json was found (only existence and non-emptiness are checked, never contents)"));
    }

    return {
      id: "claude-code",
      name: "claude-code",
      description: localized(loc("官方 Claude Code 驱动：受管配置目录、MCP 工具桥、逐动作审批和记忆接管都接了。模型目录来自供应商或手填，官方订阅没有目录接口。", "Official Claude Code driver with a managed config directory, the MCP tool bridge, per-action approval, and memory takeover. Models come from your provider or hand-entry; the official subscription has no catalog endpoint.")),
      installed,
      version: resolved?.version ?? null,
      auth_state: installed && configured ? "configured" : "missing",
      install_state: !installed ? "not_installed" : !configured ? "installed_unconfigured" : "configured",
      availability,
      unavailable_reason: reason,
      capabilities: CAPABILITIES,
      models: [],
      detection: resolved?.detection ?? {
        source: "none",
        path: null,
        version_source: null,
        reason: this.notFoundReason(),
        executable: null,
      },
    };
  }

  private notFoundReason(): string {
    const names = executableNames("claude", this.platform).join(" / ");
    return localized(loc(`没找到 Claude Code（PATH 上没有可执行的 ${names}，npm 全局和官方默认位置也没有）。在安装中心一键装一个槽位，或者手选已有的可执行文件；高级方式是在 ${join(this.dataDirOf(), "harness", "claude-code", "config.json")} 里写 exe`, `Claude Code wasn't found (no executable ${names} on PATH, and nothing in the npm global install or the official default locations). One-click install a slot in the install center, or pick an existing executable by hand; the advanced route is setting exe in ${join(this.dataDirOf(), "harness", "claude-code", "config.json")}`));
  }

  run(input: AdapterRunInput): AdapterRun {
    const state: RunState = {
      child: null,
      systemPromptFile: null, settingsFile: null,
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
      if (state.child) {
        try {
          if (isRealChild(state.child)) {
            await killTreeAndWait(state.child, this.platform);
          } else {
            killTree(state.child, this.platform);
          }
        } catch {
          // 已退出或 ESRCH 不应变成 unhandledRejection。
        }
      }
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

  /** 槽位里的 npm 包：bin 入口必须真实存在，否则视为包不完整。 */
  private slotInstall(record: SlotRecord): ResolvedClaude | null {
    const pkg = checkNpmPackage(record.root, CLAUDE_PKG);
    if (!pkg) return null;
    return {
      exe: pkg.binPath,
      version: pkg.version,
      home: record.home,
      detection: {
        source: "slot",
        path: pkg.binPath,
        version_source: join(record.root, "node_modules", "@anthropic-ai", "claude-code", "package.json"),
        reason: localized(loc(`用受管槽位 ${record.id}（${pkg.version}）`, `Using managed slot ${record.id} (${pkg.version})`)),
        executable: /\.(?:c|m)?js$/i.test(pkg.binPath) ? null : isExecutableFile(pkg.binPath, this.platform),
      },
    };
  }

  private foundExe(exe: string, source: HarnessDetection["source"], reason: string): ResolvedClaude {
    const near = versionNearExecutable(exe, CLAUDE_PKG);
    return {
      exe,
      version: near?.version ?? null,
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
   * A10 探测顺序：会话指定槽位时只用该槽位；否则显式配置 → 第一个可用
   * 受管槽位 → PATH → npm 全局 → 官方默认位置（~/.local/bin）。显式配置
   * 写错不悄悄回退——用户指名要的那份没了，换一份跑是骗他。
   */
  private resolveInstall(slotId: string | null): ResolvedClaude | null {
    if (slotId !== null && slotId !== "") {
      const record = readSlots(this.dataDirOf(), "claude-code").find((item) => item.id === slotId);
      if (record === undefined) {
        throw new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          localized(loc(`claude-code 槽位不存在: ${slotId}`, `claude-code slot doesn't exist: ${slotId}`)),
          localized(loc("检查会话的 harness_slot 或 slots.json", "Check the session's harness_slot or slots.json")),
        );
      }
      const install = this.slotInstall(record);
      if (install === null) {
        throw new NxcError(
          ERROR_CODES.HARNESS_NOT_INSTALLED,
          localized(loc(`claude-code 槽位 ${slotId} 的包不完整`, `The claude-code slot ${slotId} package is incomplete`)),
          localized(loc("重新安装该槽位，或在会话里换一个槽位", "Reinstall that slot, or pick another slot in the session")),
        );
      }
      return install;
    }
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
    for (const record of readSlots(this.dataDirOf(), "claude-code")) {
      const install = this.slotInstall(record);
      if (install !== null) return install;
    }
    const env = detectionEnv(this.env, this.envPath);
    const onPath = findOnPath(["claude"], env["PATH"] ?? "", this.platform);
    if (onPath) return this.foundExe(onPath, "path", localized(loc("在 PATH 上找到可执行的 claude", "Found an executable claude on PATH")));
    const pkgDir = findNpmGlobalPackage(CLAUDE_PKG, env, this.platform);
    if (pkgDir) {
      const pkg = checkNpmPackage(join(pkgDir, "..", "..", ".."), CLAUDE_PKG);
      // checkNpmPackage 要的是 node_modules 的父目录；作用域包往上三层。
      const version = packageVersion(pkgDir, CLAUDE_PKG);
      if (pkg && version) {
        return {
          exe: pkg.binPath,
          version: version.version,
          home: null,
          detection: {
            source: "global_npm",
            path: pkg.binPath,
            version_source: version.source,
            reason: localized(loc("在 npm 全局安装里找到 @anthropic-ai/claude-code（PATH 上没有 claude，多半是全局 bin 没进 PATH）", "Found @anthropic-ai/claude-code in the npm global install (claude isn't on PATH, probably because the global bin never made it there)")),
            executable: /\.(?:c|m)?js$/i.test(pkg.binPath) ? null : isExecutableFile(pkg.binPath, this.platform),
          },
        };
      }
    }
    // 官方安装脚本的默认落点（Linux/macOS ~/.local/bin/claude）。
    if (this.platform !== "win32") {
      const local = findNamedExecutable(join(this.homeDir, ".local", "bin"), "claude", this.platform);
      if (local) return this.foundExe(local, "default_location", localized(loc("在官方默认位置 ~/.local/bin 找到 claude", "Found claude in the official default location ~/.local/bin")));
    }
    return null;
  }

  private readConfigExe(): string | null {
    const file = join(this.dataDirOf(), "harness", "claude-code", "config.json");
    if (!existsSync(file)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
    const record = asRecord(parsed);
    const exe = record?.["exe"];
    return typeof exe === "string" && exe.trim() !== "" ? exe : null;
  }

  private async *produce(input: AdapterRunInput, state: RunState, cleanupAbort: () => void): AsyncGenerator<AdapterEvent> {
    let enteredLineLoop = false;
    try {
      if (state.aborted) throw abortError();

    const resolved = this.resolveInstall(input.harness_slot);
    if (!resolved) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        this.notFoundReason(),
        localized(loc("在安装中心一键安装，或手选已有的可执行文件", "One-click install it in the install center, or pick an existing executable by hand")),
      );
    }

    const exe = resolved.exe;
    this.assertArgs(input);
    const cwd = this.resolveCwd(input);
    // A8 注入投递：首轮全份进 system prompt 文件（快照语义下 resume 会
    // 原样复用，缓存前缀稳定）；增量只能走用户消息前缀——system 快照
    // 明说后续启动传的不同文本会被忽略（官方 --help 实测），塞那里等于没投。
    const injectionText = input.memory_injection
      ? composeMemoryInjectionText(input.memory_injection)
      : "";
    const viaSystem =
      injectionText !== "" &&
      (input.injection_delivery ?? "full") === "full" &&
      input.harness_session_id === null;
    if (viaSystem) {
      state.systemPromptFile = resolve(writeRestrictedTemp(this.dataDirOf(), "system.txt", injectionText));
    }
    const promptText =
      injectionText === "" || viaSystem ? input.text : `${injectionText}\n\n---\n\n${input.text}`;
    // A9：prompt 一律走 stdin。短 prompt 进 argv 本机进程列表能读到；
    // 长 prompt 以前靠 `-p @文件`，A2 实测 @文件根本不展开，模型收到
    // 的只是一个路径字符串。-p 不带参数时官方从 stdin 读（--help
    // 明说 useful for pipes），.cmd 经 cmd.exe 也继承同一个管道。
    // C10：受管启动必带原生记忆关闭开关。以前这家只有隔离目录、一个开关
    // 都没有，AutoMemory 就在隔离目录里从零长平行记忆——换 home 不是关闭。
    // 只要传了 memory_injection 就带，关记忆/宕机降级的回合也一样。
    const memoryControl = input.memory_injection !== null && input.memory_injection !== undefined;
    let settingsContent = "";
    if (memoryControl) {
      settingsContent = JSON.stringify({ autoMemoryEnabled: false, autoDreamEnabled: false }, null, 2);
      state.settingsFile = resolve(writeRestrictedTemp(this.dataDirOf(), "settings.json", settingsContent));
    }
    const slotHomeForResume = input.harness_slot ? resolved.home : null;
    const resumeConfigDir = input.instance_run?.home_path ?? slotHomeForResume ?? this.isolatedConfigDir ?? join(this.homeDir, ".claude");
    const logical = this.logicalArgs(input, state.systemPromptFile, state.settingsFile, resumeConfigDir, cwd);
    // A11：会话指名槽位又没实例 home 时，用槽位自己的 home——以前换槽位
    // 只换二进制、数据还共用一个隔离目录，版本间会话格式不兼容时直接炸。
    // 默认解析到槽位时仍用共用隔离目录，免得已有的登录态一夜消失。
    const slotHome = input.harness_slot ? resolved.home : null;
    const launched = this.launchSpec(exe, logical, input, slotHome);

    // D-042/A4：受管目录必须在 spawn 前就绪（实例 home 优先）。
    const configDir = input.instance_run?.home_path ?? slotHome ?? this.isolatedConfigDir;
    if (configDir !== undefined && configDir !== null) mkdirSync(configDir, { recursive: true });

    let child: SpawnedProcess;
    try {
      child = this.spawnImpl(launched.command, launched.args, launched.options(cwd));
    } catch (error) {
      this.cleanup(state);
      throw this.spawnFailure(error);
    }
    state.child = child;
    writeStdin(child, hasNativeImages(input) ? streamJsonUserMessage(input, promptText) : promptText);

    if (memoryControl) {
      const { warning } = recordInjection(this.dataDirOf(), {
        ...manifestBase({
          adapter: "claude-code",
          adapterVersion: resolved.version ?? null,
          profile: input.harness_profile ?? null,
          sessionId: input.session_id,
          method: viaSystem ? "managed_temp_settings+append_system_prompt" : "managed_temp_settings+prompt_prefix",
          injection: input.memory_injection ?? null,
          injectionText,
          disabledSwitches: [
            "--settings {autoMemoryEnabled:false, autoDreamEnabled:false}",
            "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1",
          ],
          isolation: configDir
            ? { mechanism: "managed_config_dir", path: configDir, user_global_config_untouched: true }
            : { mechanism: "none", path: null, user_global_config_untouched: true },
        }),
        target_paths: ["argv:claude --settings <本轮临时文件>"],
        original_hash: null,
        generated_hash: sha256Hex(settingsContent),
        global_config_touched: false,
        restore_action: { kind: "ephemeral", note: "临时 settings 轮末删除；~/.claude 未改动" },
      });
      if (warning !== null) yield manifestWarningEvent(warning);
    }

    const diagnostics = new RunDiagnostics();
    let sawSession: string | null = input.harness_session_id;
    let sawSuccessResult = false;
    let sawStreamDelta = false;
    const seenToolCalls = new Set<string>();
    // BUG-A9-5：content_block_start 时 input 还是空的，入参在后续
    // input_json_delta 里分片来。先攒着，content_block_stop（或
    // assistant 整段）到了才发卡片，去重不再把完整版挡掉。
    const pendingTools = new Map<number, { callId: string; name: string; json: string; initial: Record<string, unknown> }>();

    const abortWait = new Promise<never>((_, reject) => {
      state.finishAbort = () => reject(abortError());
      if (state.aborted) reject(abortError());
    });
    void abortWait.catch(() => undefined);

      enteredLineLoop = true;
      const outcome = yield* runLineChild(
        child,
        {
          harness: "claude-code",
          platform: this.platform,
          diagnostics,
          isAborted: () => state.aborted,
          abortWait,
          totalTimeoutMs: input.instance_run?.run_timeout_ms ?? null,
          isPaused: () => input.approval_waiting?.() ?? false,
        },
        (line) => {
          const queue: AdapterEvent[] = [];
          const trimmed = line.trim();
          if (trimmed === "") return queue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            diagnostics.invalid(trimmed);
            return queue;
          }
          const record = asRecord(parsed);
          if (!record || typeof record["type"] !== "string") {
            diagnostics.invalid(trimmed);
            return queue;
          }
          const produced = this.mapRecord(record, input.turn_id, {
            sawStreamDelta: () => sawStreamDelta,
            markStreamDelta: () => { sawStreamDelta = true; },
            seenTool: (id) => seenToolCalls.has(id),
            markTool: (id) => seenToolCalls.add(id),
            pendingTools,
            diagnostics,
            rawLine: trimmed,
          });
          if (produced.sessionId && produced.sessionId !== sawSession) {
            sawSession = produced.sessionId;
            queue.push({ type: "harness.session", data: { harness_session_id: produced.sessionId } });
          }
          queue.push(...produced.events);
          if (produced.usage) queue.push({ type: "usage", data: { usage: produced.usage } });
          if (produced.success) sawSuccessResult = true;
          return { events: queue, fatal: produced.fatal };
        },
      );
      // 没等到 stop 的工具卡片也不能丢：按已攒到的入参发，并记降级。
      for (const pending of pendingTools.values()) {
        if (seenToolCalls.has(pending.callId)) continue;
        diagnostics.degraded("工具调用没等到 content_block_stop，入参可能是半截");
        yield toolCallEvent(input.turn_id, pending.callId, { name: pending.name, input: parsedToolInput(pending) });
      }
      for (const unknownEvent of diagnostics.unknownEventItems()) yield unknownEvent;
      const warning = diagnostics.warning("claude-code");
      if (warning) yield warning;
      const failure = finalizeRun({
        harness: "claude-code",
        outcome,
        diagnostics,
        sawTerminal: sawSuccessResult,
        spawnFailure: (e) => this.spawnFailure(e),
      });
      if (failure) throw failure;
    } finally {
      if (!enteredLineLoop && state.child !== null) {
        killTree(state.child, this.platform);
      }
      state.settled = true;
      state.finishAbort = null;
      cleanupAbort();
      this.cleanup(state);
    }
  }

  private assertArgs(input: AdapterRunInput): void {
    if (input.model !== null && input.model !== "" && !MODEL_RE.test(input.model)) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        localized(loc("model 含非法字符，已拒绝启动 claude-code", "The model contains illegal characters, so claude-code wasn't started")),
        localized(loc("model 只允许字母、数字与 . _ : / @ + -", "A model may only contain letters, digits, and . _ : / @ + -")),
      );
    }
    if (input.effort !== null && input.effort !== "" && !EFFORTS.includes(input.effort as (typeof EFFORTS)[number])) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        localized(loc(`effort「${input.effort}」不在 claude-code 支持列表内`, `Effort “${input.effort}” isn't in claude-code's supported list`)),
        localized(loc("改用 low / medium / high / xhigh / max（官方没有 auto，传了会静默降级）", "Use low / medium / high / xhigh / max (the official tool has no auto, and passing it silently degrades)")),
      );
    }
    // A7：runtime 给了解析好的权限就校验原生旗（预设名不是原生档）；
    // 裸调用没给时按旧口径校验 permission_mode。
    const nativeMode = input.permission ? input.permission.native_mode : input.permission_mode;
    if (
      nativeMode !== null &&
      nativeMode !== "" &&
      !PERMISSION_MODES.includes(nativeMode as (typeof PERMISSION_MODES)[number])
    ) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        localized(loc(`permission_mode「${nativeMode}」不在 claude-code 支持列表内`, `permission_mode “${nativeMode}” isn't in claude-code's supported list`)),
        localized(loc("改用权限预设（read_only / workspace / ask / full_access），或原生档 default / acceptEdits / plan / dontAsk / bypassPermissions / auto / manual", "Use a permission preset (read_only / workspace / ask / full_access), or a native mode: default / acceptEdits / plan / dontAsk / bypassPermissions / auto / manual")),
      );
    }
    if (input.harness_session_id !== null && input.harness_session_id !== "" && !SESSION_RE.test(input.harness_session_id)) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        localized(loc("harness_session_id 含非法字符，已拒绝启动 claude-code", "harness_session_id contains illegal characters, so claude-code wasn't started")),
        localized(loc("session id 只允许字母、数字与 . _ -", "A session id may only contain letters, digits, and . _ -")),
      );
    }
  }

  private logicalArgs(
    input: AdapterRunInput,
    systemPromptFile: string | null,
    settingsFile: string | null = null,
    configDir: string | null = null,
    cwd = "",
  ): string[] {
    const channel = input.tool_channel ?? null;
    return [
      "-p",
      "--verbose",
      "--output-format",
      "stream-json",
      // D3：带图才切 stream-json 输入（图片块，探针实测）；没图照旧纯文本。
      ...(hasNativeImages(input) ? ["--input-format", "stream-json"] : []),
      "--include-partial-messages",
      ...(systemPromptFile !== null ? ["--append-system-prompt-file", systemPromptFile] : []),
      // C10：--settings 是正式旗（2.1.353 --help），文件里只有记忆开关。
      ...(settingsFile !== null ? ["--settings", settingsFile] : []),
      // A8：本轮桥是唯一 MCP 来源（--strict-mcp-config 把用户/项目配置
      // 里的 server 全挡在外面，受管实例不该悄悄多出一堆工具）。
      // -p 模式没人应答权限询问，MCP 工具必须显式放行才跑得起来；
      // 放行的只有本轮清单里的 nexuscore 工具，原生工具的权限模式不动。
      // capability 在 0600 配置文件里，argv 里只有路径。
      ...(channel !== null
        ? [
            "--mcp-config",
            channel.mcp_config_file,
            "--strict-mcp-config",
            ...((channel.tools.length > 0 || (channel.extra_allowed_tools?.length ?? 0) > 0)
              ? [
                  "--allowedTools",
                  [...channel.tools.map((t) => `mcp__${channel.server_name}__${t.replaceAll(".", "_")}`),
                   ...(channel.extra_allowed_tools ?? [])].join(","),
                ]
              : []),
          ]
        : []),
      ...(input.effort ? ["--effort", input.effort] : []),
      // A7：权限旗只认 runtime 解析好的预设映射。逐动作审批经
      // --permission-prompt-tool 指到桥上的权限工具，Claude 的权限
      // 系统在要问人时调它、真阻塞着等收件箱的决定；桥没起来时不传
      // 这个旗，-p 里没人应答的询问会被原生自动拒绝，不会放行。
      ...(() => {
        const permission = input.permission ?? null;
        if (permission === null) {
          return input.permission_mode ? ["--permission-mode", input.permission_mode] : [];
        }
        const flags: string[] = [];
        if (permission.native_mode) flags.push("--permission-mode", permission.native_mode);
        if (permission.preset === "read_only" && permission.legacy_native_mode === null) {
          flags.push("--disallowedTools", READ_ONLY_DISALLOWED.join(","));
        }
        if (permission.approval_channel === "permission_prompt_tool" && channel !== null) {
          flags.push(
            "--permission-prompt-tool",
            `mcp__${channel.server_name}__nexus_permission_prompt`,
          );
        }
        return flags;
      })(),
      ...(input.model ? ["--model", input.model] : []),
      // 按 transcript 路径续：官方按 ID 能跨项目找，但重复副本时会
      // 报 not-found（官方文档），路径没这个歧义。找不到就裸传 ID。
      ...(input.harness_session_id ? ["--resume", resumeArg(configDir, input.harness_session_id, cwd)] : []),
    ];
  }

  /**
   * A4：白名单组装。以前没设隔离目录时原样返回 process.env，服务端的
   * 令牌和别家的 Key 全递给模型——那条「既有断言不变」保的是 bug。
   */
  private spawnEnv(input?: AdapterRunInput, slotHome?: string | null): NodeJS.ProcessEnv {
    const configDir = input?.instance_run?.home_path ?? slotHome ?? this.isolatedConfigDir;
    return assembleChildEnv({
      injected: {
        ...(input?.instance_run?.env ?? {}),
        ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
        // C10：环境变量和 --settings 双保险，受管回合才带。
        ...(input?.memory_injection !== null && input?.memory_injection !== undefined
          ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }
          : {}),
      },
    });
  }

  /**
   * .exe 直接 spawn。.cmd / .bat 交给 cmd.exe /d /s /c。
   * 不用 shell:true：Node 会再包一层 shell，引号和 cmd 元字符会被解释两次，prompt 也更容易漏进命令行。
   */
  private launchSpec(
    exe: string,
    logical: string[],
    input?: AdapterRunInput,
    slotHome?: string | null,
  ): { command: string; args: string[]; options: (cwd: string) => SpawnOptions } {
    const base = (cwd: string): SpawnOptions =>
      childSpawnOptions(this.platform, { cwd, env: this.spawnEnv(input, slotHome), stdio: ["pipe", "pipe", "pipe"] });
    if (!isCmdShim(exe)) {
      // 槽位的 npm 包 bin 多是 JS 入口，直接用 node 起，不走 cmd。
      if (/\.(?:c|m)?js$/i.test(exe)) {
        return { command: this.nodePath, args: [exe, ...logical], options: base };
      }
      return { command: exe, args: logical, options: base };
    }
    const commandLine = quoteCmdLine([exe, ...logical]);
    const comSpec = process.env["ComSpec"] ?? "cmd.exe";
    return {
      command: comSpec,
      args: ["/d", "/s", "/c", commandLine],
      options: (cwd) => ({ ...base(cwd), windowsVerbatimArguments: true }),
    };
  }

  private mapRecord(
    record: Record<string, unknown>,
    turnId: string,
    stream: {
      sawStreamDelta: () => boolean;
      markStreamDelta: () => void;
      seenTool: (id: string) => boolean;
      markTool: (id: string) => void;
      pendingTools: Map<number, { callId: string; name: string; json: string; initial: Record<string, unknown> }>;
      diagnostics: RunDiagnostics;
      rawLine: string;
    },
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
      // A2 实测：401 和网络错误靠 api_retry 的 error_status 分，而且它对
      // 401 也会重试满 10 次退避到 36 秒。不可重试的状态第一条就杀，
      // 不陪它退避；429/5xx/网络让它自己重试，终局 result 再分类。
      if (record["subtype"] === "api_retry") {
        const status = typeof record["error_status"] === "number" ? record["error_status"] : null;
        if (status !== null && [400, 401, 403, 404].includes(status)) {
          fatal = classifiedError(
            { harness: "claude-code", exit_code: null, stdout: stream.rawLine, stderr: "", http_status: status },
            `claude-code 上游回了 HTTP ${status}，重试也不会变，已提前结束这一轮`,
          );
        } else {
          stream.diagnostics.degraded(`上游重试中（api_retry${status ? ` HTTP ${status}` : "，网络"}）`);
        }
        return { events, sessionId, usage, fatal, success };
      }
      if (record["subtype"] === "compact_boundary") {
        const meta = asRecord(record["compact_metadata"]);
        const triggerRaw = meta?.["trigger"];
        const trigger = triggerRaw === "auto" || triggerRaw === "manual" ? triggerRaw : "unknown";
        const beforeTokens = typeof meta?.["pre_tokens"] === "number" && Number.isFinite(meta["pre_tokens"]) ? Math.trunc(meta["pre_tokens"]) : null;
        const afterTokens = typeof meta?.["post_tokens"] === "number" && Number.isFinite(meta["post_tokens"]) ? Math.trunc(meta["post_tokens"]) : null;
        events.push({
          type: "context.compacted",
          data: { trigger, before_tokens: beforeTokens, after_tokens: afterTokens },
        });
        return { events, sessionId, usage, fatal, success };
      }
      // system/status 是 A9 真调用见到的良性进度帧（requesting），不算未知。
      if (record["subtype"] !== "init" && record["subtype"] !== "status") stream.diagnostics.unknown(`system/${String(record["subtype"] ?? "?")}`, stream.rawLine);
      return { events, sessionId, usage, fatal, success };
    }

    if (type === "stream_event") {
      const event = asRecord(record["event"]);
      if (!event) return { events, sessionId, usage, fatal, success };
      if (event["type"] === "content_block_delta") {
        const delta = asRecord(event["delta"]);
        if (!delta || typeof delta["type"] !== "string") return { events, sessionId, usage, fatal, success };
        if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
          stream.markStreamDelta();
          events.push({
            type: "item.text.delta",
            data: { item_id: `${turnId}:text:0`, delta: delta["text"] },
          });
        } else if (delta["type"] === "thinking_delta") {
          const thinking = typeof delta["thinking"] === "string" ? delta["thinking"] : typeof delta["text"] === "string" ? delta["text"] : null;
          if (thinking !== null) {
            stream.markStreamDelta();
            events.push({
              type: "item.reasoning.delta",
              data: { item_id: `${turnId}:reasoning:0`, delta: thinking },
            });
          }
        }
        if (delta["type"] === "input_json_delta" && typeof delta["partial_json"] === "string") {
          const pending = stream.pendingTools.get(typeof event["index"] === "number" ? event["index"] : -1);
          if (pending) pending.json += delta["partial_json"];
        }
        return { events, sessionId, usage, fatal, success };
      }
      if (event["type"] === "content_block_stop") {
        const index = typeof event["index"] === "number" ? event["index"] : -1;
        const pending = stream.pendingTools.get(index);
        if (pending) {
          stream.pendingTools.delete(index);
          if (!stream.seenTool(pending.callId)) {
            stream.markTool(pending.callId);
            events.push(toolCallEvent(turnId, pending.callId, { name: pending.name, input: parsedToolInput(pending) }));
          }
        }
        return { events, sessionId, usage, fatal, success };
      }
      if (event["type"] === "content_block_start") {
        const block = asRecord(event["content_block"]);
        if (block && block["type"] === "tool_use") {
          const callId = typeof block["id"] === "string" && block["id"] !== "" ? block["id"] : "unknown";
          // BUG-A9-5：这时候 input 还是空的。先攒 input_json_delta，
          // stop 时才发带完整入参的卡片。
          stream.pendingTools.set(typeof event["index"] === "number" ? event["index"] : -1, {
            callId,
            name: typeof block["name"] === "string" ? block["name"] : "unknown",
            json: "",
            initial: asRecord(block["input"]) ?? {},
          });
        }
      }
      return { events, sessionId, usage, fatal, success };
    }

    // assistant 整段与 stream_event 增量会重复。先到的为准：
    // 已经见过任何 stream_event 增量就不再发文本/推理；工具按 call_id 去重。
    // 若 assistant 整段先到、stream_event 后到，整段照发，后续增量也照发（先来后到，不回撤）。
    if (type === "assistant") {
      const message = asRecord(record["message"]);
      const content = message ? message["content"] : null;
      if (Array.isArray(content)) {
        for (const block of content) {
          const item = asRecord(block);
          if (!item || typeof item["type"] !== "string") continue;
          if (item["type"] === "text" && typeof item["text"] === "string") {
            if (stream.sawStreamDelta()) continue;
            events.push({
              type: "item.text.delta",
              data: { item_id: `${turnId}:text:0`, delta: item["text"] },
            });
          } else if (item["type"] === "thinking") {
            if (stream.sawStreamDelta()) continue;
            const thinking =
              typeof item["thinking"] === "string" ? item["thinking"] : typeof item["text"] === "string" ? item["text"] : null;
            if (thinking === null) continue;
            events.push({
              type: "item.reasoning.delta",
              data: { item_id: `${turnId}:reasoning:0`, delta: thinking },
            });
          } else if (item["type"] === "tool_use") {
            const callId = typeof item["id"] === "string" && item["id"] !== "" ? item["id"] : "unknown";
            if (stream.seenTool(callId)) continue;
            stream.markTool(callId);
            for (const [index, pending] of stream.pendingTools) {
              if (pending.callId === callId) stream.pendingTools.delete(index);
            }
            events.push(toolCallEvent(turnId, callId, item));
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
          const callId = typeof item["tool_use_id"] === "string" && item["tool_use_id"] !== "" ? item["tool_use_id"] : "unknown";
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
        usage = {
          input_tokens: numberOrNull(rawUsage["input_tokens"]),
          output_tokens: numberOrNull(rawUsage["output_tokens"]),
          cache_read_tokens: numberOrNull(rawUsage["cache_read_input_tokens"]),
          cache_write_tokens: numberOrNull(rawUsage["cache_creation_input_tokens"]),
          reasoning_tokens: null,
          total_tokens: (() => {
            const parts = [rawUsage["input_tokens"], rawUsage["output_tokens"], rawUsage["cache_read_input_tokens"], rawUsage["cache_creation_input_tokens"]]
              .map(numberOrNull).filter((n): n is number => n !== null && n >= 0);
            return numberOrNull(rawUsage["total_tokens"]) ?? (parts.length ? parts.reduce((a, b) => a + b, 0) : null);
          })(),
          source: "provider",
          final: true,
        };
      }
      // A2：未登录时 subtype 是 "success" 但 is_error:true，只看 subtype 会把失败当成功。
      if (record["is_error"] === true) {
        const text = resultErrorText(record, "claude-code 返回错误");
        fatal = classifiedError(
          { harness: "claude-code", exit_code: 1, stdout: stream.rawLine, stderr: "", message: text },
          redact(clip(text, RESULT_MESSAGE_LIMIT)) || "claude-code 返回错误",
        );
      } else {
        success = true;
      }
      return { events, sessionId, usage, fatal, success };
    }

    stream.diagnostics.unknown(String(type), stream.rawLine);
    return { events, sessionId, usage, fatal, success };
  }

  private resolveCwd(input: AdapterRunInput): string {
    return resolveWorkspace(input.workspace_path, () => {
      const safeSessionId = input.session_id.replace(/[^A-Za-z0-9_.-]/g, "_");
      const dir = join(this.dataDirOf(), "workspaces", safeSessionId);
      mkdirSync(dir, { recursive: true });
      return dir;
    }, fileStat);
  }

  private cleanup(state: RunState): void {
    if (state.systemPromptFile) removeTempFile(this.dataDirOf(), state.systemPromptFile, "claude-code system prompt");
    state.systemPromptFile = null;
    if (state.settingsFile) removeTempFile(this.dataDirOf(), state.settingsFile, "claude-code settings");
    state.settingsFile = null;
  }

  private spawnFailure(error: unknown): NxcError {
    return spawnFailureFor("claude-code", error, "安装 claude-code 或在配置里填写 exe 路径");
  }
}

function toolCallEvent(turnId: string, callId: string, block: Record<string, unknown>): AdapterEvent {
  const tool = typeof block["name"] === "string" ? block["name"] : "unknown";
  const raw = block["input"];
  const input = raw !== null && typeof raw === "object" ? raw : {};
  return {
    type: "item.tool_call",
    data: {
      item_id: `${turnId}:tool:${callId}`,
      call_id: callId,
      tool,
      input,
    },
  };
}

function parsedToolInput(pending: { json: string; initial: Record<string, unknown> }): unknown {
  if (pending.json.trim() === "") return pending.initial;
  try {
    return JSON.parse(pending.json) as unknown;
  } catch {
    // 半截 JSON 不编结构：原文交出去，卡片上看得见它没攒完。
    return { _partial_json: pending.json };
  }
}

/** 测试用假子进程（A9 公共实现）。 */
export function fakeProcess(options: Parameters<typeof fakeChild>[0]): ReturnType<typeof fakeChild> {
  return fakeChild({ pid: 4343, ...options });
}
