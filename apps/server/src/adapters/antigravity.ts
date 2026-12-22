import type { SpawnOptions } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { join } from "node:path";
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
  type ToolChannelHandle,
} from "@nexuscore/contracts";
import {
  composeMemoryInjectionText,
  manifestBase,
  manifestWarningEvent,
  recordInjection,
  sha256Hex,
} from "../memory/harness-control.js";
import { BRIDGE_CONFIG_ENV } from "../tool-bridge/service.js";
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
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";
import { detectionEnv, executableNames, findNamedExecutable, findOnPath, isExecutableFile } from "./common/detect.js";
import type { HarnessDetection } from "@nexuscore/contracts";

const MESSAGE_LIMIT = 500;
const PRINT_TIMEOUT = "840s";
const PERMISSION_MODES = ["accept-edits", "plan", "auto"];
const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
const APPEAL = () => localized(loc("前往 antigravity.google.com/appeal 申诉，或改用其它执行器", "Appeal at antigravity.google.com/appeal, or use another executor"));
const DEFAULT_BLOCKED_REASON = () => localized(loc(
  "Antigravity 账号已被限制（403 TOS 封禁）；请走官方申诉 antigravity.google.com/appeal",
  "The Antigravity account is restricted (403 TOS ban); use the official appeal at antigravity.google.com/appeal",
));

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

export interface AntigravityOptions {
  /** NexusCore 数据目录。默认 NEXUSCORE_DATA_DIR 或 ~/.nexuscore。 */
  dataDir?: string;
  /** 拼默认 exe 时用的 home。默认 os.homedir()。 */
  homeDir?: string;
  /** 直接指定入口，跳过探测。测试用。 */
  exePath?: string;
  envPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  spawnImpl?: SpawnImpl;
}

interface Config {
  exe: string | null;
  blocked: boolean;
  blockedReason: string | null;
  mode: string | null;
}

interface RunState {
  child: SpawnedProcess | null;
  aborted: boolean;
  settled: boolean;
  finishAbort: (() => void) | null;
}

interface UsageAcc {
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  reasoning_tokens: number | null;
  total_tokens: number | null;
}

const CAPABILITIES = {
  streaming: true,
  resume: true,
  cancel: true,
  models: true, // A5：--model 真存在；目录要登录，手填标未验证

  slots: false,
  profiles: false,
  efforts: [...EFFORTS],
  permission_modes: [...PERMISSION_MODES],
};

const DESCRIPTION = () => localized(loc(
  "Antigravity（agy）。模型目录未接入，真实调用未验证；账号受限时走官方申诉，不绕过限制。",
  "Antigravity (agy). The model catalog isn't connected and real calls are unverified; a restricted account goes through the official appeal, never around the restriction.",
));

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





const agyBridgeRefs = new Map<string, { count: number; original: string | null; entries: Map<string, { count: number; spec: string; payload: { command: string; args: string[]; disabled: boolean } }> }>();

/**
 * 为本轮工具桥生成 agy `--settings` 会话级白名单（永不落盘修改用户 settings.json）。
 * 按官方权限语法 `mcp(<server>/<tool>)` 逐工具精确放行，绝不使用 `mcp(*)` 通配。
 */
export function buildAgyMcpSettings(channel: ToolChannelHandle): { permissions: { allow: string[] } } | null {
  const allow = new Set<string>();
  const server = channel.server_name.trim();
  if (!server) return null;
  for (const canonical of channel.tools) {
    const trimmed = canonical.trim();
    if (!trimmed) continue;
    allow.add(`mcp(${server}/${trimmed.replaceAll(".", "_")})`);
  }
  for (const extra of channel.extra_allowed_tools ?? []) {
    const m = /^mcp__([^_][^]*?)__(.+)$/.exec(extra.trim());
    if (m && m[1] && m[2]) allow.add(`mcp(${m[1]}/${m[2]})`);
  }
  if (allow.size === 0) return null;
  return { permissions: { allow: [...allow] } };
}

/**
 * agy 工具桥（.gemini/config/mcp_config.json，2026-12-21 `agy mcp add` 实测形状）。
 * 文件里只写 command/args（无明文令牌）；本轮 bridge 配置文件路径通过子进程 env
 * 传递，并发轮次各自读取自己的 0600 文件。轮次结束引用计数归零时恢复原文件。
 */
export function syncAgyToolBridge(homeDir: string, channel: ToolChannelHandle | null): () => void {
  const configDir = join(homeDir, ".gemini", "config");
  const file = join(configDir, "mcp_config.json");
  if (!channel) return () => undefined;

  const payload = {
    command: channel.node_path,
    args: [channel.shim_path],
    disabled: false,
  };
  const spec = JSON.stringify(payload);
  let entry = agyBridgeRefs.get(file);
  if (entry) {
    const existing = entry.entries.get(channel.server_name);
    if (existing && existing.spec === spec) {
      entry.count += 1;
      existing.count += 1;
      return () => releaseAgyToolBridge(file, channel.server_name);
    }
    const current = existsSync(file) ? readFileSync(file, "utf8") : "{}";
    let parsed: unknown;
    try { parsed = JSON.parse(current); } catch {
      throw new Error("mcp_config.json 不是合法 JSON，NexusCore 不会覆盖它");
    }
    const root = asRecord(parsed);
    if (!root) throw new Error("mcp_config.json 顶层不是对象，NexusCore 不会覆盖它");
    const servers = asRecord(root["mcpServers"]) ?? {};
    servers[channel.server_name] = payload;
    root["mcpServers"] = servers;
    writeFileSync(file, `${JSON.stringify(root, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    try { chmodSync(file, 0o600); } catch { /* Windows */ }
    entry.count += 1;
    entry.entries.set(channel.server_name, { count: (existing?.count ?? 0) + 1, spec, payload });
    return () => releaseAgyToolBridge(file, channel.server_name);
  }

  const original = existsSync(file) ? readFileSync(file, "utf8") : null;
  let root: Record<string, unknown> = {};
  if (original !== null && original.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(original);
    } catch {
      throw new Error("mcp_config.json 不是合法 JSON，NexusCore 不会覆盖它");
    }
    const rec = asRecord(parsed);
    if (!rec) throw new Error("mcp_config.json 顶层不是对象，NexusCore 不会覆盖它");
    root = rec;
  }
  const servers = asRecord(root["mcpServers"]) ?? {};
  servers[channel.server_name] = payload;
  root["mcpServers"] = servers;
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(root, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* Windows */ }
  const entries = new Map<string, { count: number; spec: string; payload: { command: string; args: string[]; disabled: boolean } }>();
  entries.set(channel.server_name, { count: 1, spec, payload });
  agyBridgeRefs.set(file, { count: 1, original, entries });
  return () => releaseAgyToolBridge(file, channel.server_name);
}

function releaseAgyToolBridge(file: string, serverName: string): void {
  const entry = agyBridgeRefs.get(file);
  if (!entry) return;
  entry.count -= 1;
  const serverEntry = entry.entries.get(serverName);
  if (serverEntry) {
    serverEntry.count -= 1;
    if (serverEntry.count <= 0) entry.entries.delete(serverName);
  }
  if (entry.count > 0) return;
  agyBridgeRefs.delete(file);
  try {
    if (entry.original === null) rmSync(file, { force: true });
    else writeFileSync(file, entry.original, { encoding: "utf8", mode: 0o600 });
  } catch {
    // 尽力恢复；不掩盖轮次结果
  }
}

export class AntigravityAdapter implements HarnessAdapter {
  readonly id = "antigravity";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  readonly tool_channel = "mcp_stdio" as const;

  private readonly platform: NodeJS.Platform;
  private readonly spawnImpl: SpawnImpl;
  private readonly homeDir: string;
  private readonly exePath: string | undefined;
  private readonly detectEnv: NodeJS.ProcessEnv;
  private readonly dataDirOf: () => string;

  constructor(options: AntigravityOptions = {}) {
    this.platform = options.platform ?? osPlatform();
    this.spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => realSpawn(command, args, spawnOptions) as SpawnedProcess);
    this.homeDir = options.homeDir ?? homedir();
    this.exePath = options.exePath;
    this.detectEnv = detectionEnv(options.env, options.envPath);
    const injected = options.dataDir;
    this.dataDirOf =
      injected !== undefined ? () => injected : () => process.env["NEXUSCORE_DATA_DIR"] || join(homedir(), ".nexuscore");
  }

  async describe(): Promise<HarnessDescriptor> {
    const config = this.loadConfig();
    const resolved = this.resolveExe(config);
    const installed = resolved !== null;
    const base = {
      id: "antigravity",
      name: "antigravity",
      description: DESCRIPTION(),
      capabilities: CAPABILITIES,
      models: [] as HarnessDescriptor["models"],
      // agy 是单二进制，附近没有版本文件；探测不执行程序，所以版本未知。
      version: null,
      installed,
      detection: resolved?.detection ?? {
        source: "none" as const,
        path: null,
        version_source: null,
        reason: this.notFoundReason(),
        executable: null,
      },
    };
    if (config.blocked) {
      return {
        ...base,
        auth_state: "blocked",
        install_state: "blocked",
        availability: "blocked",
        unavailable_reason: config.blockedReason ?? DEFAULT_BLOCKED_REASON(),
      };
    }
    if (!installed) {
      return {
        ...base,
        auth_state: "missing",
        install_state: "not_installed",
        availability: "not_installed",
        unavailable_reason: this.notFoundReason(),
      };
    }
    // BUG-A1-1：exe 在那儿只证明装了。登录/403 探测不到，就老实报
    // 「已安装、登录未知」，注册表再补上未验证；绝不 ready。可以试跑，带警告。
    return {
      ...base,
      auth_state: "unknown",
      install_state: "installed_unconfigured",
      availability: "not_configured",
      unavailable_reason:
        localized(loc("已找到 agy，但登录状态探测不到（可能未登录或账号受限），版本也读不到（单二进制没版本文件）。实例跑在受管 HOME 里（Linux 实测），真链路等 Google 账号登录；真实调用未验证", "agy is there, but the sign-in state can't be probed (you may not be signed in, or the account may be restricted) and the version can't be read either (a single binary has no version file). Instances run in a managed HOME (measured on Linux); the real chain waits on a Google sign-in. Real calls are unverified")),
    };
  }

  run(input: AdapterRunInput): AdapterRun {
    const state: RunState = {
      child: null,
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

    const onAbort = (): void => {
      void cancel();
    };
    const cleanupAbort = (): void => {
      input.signal.removeEventListener("abort", onAbort);
    };
    if (!input.signal.aborted) {
      input.signal.addEventListener("abort", onAbort, { once: true });
    }

    return {
      events: this.produce(input, state, cleanupAbort),
      cancel,
    };
  }

  private configPath(): string {
    return join(this.dataDirOf(), "harness", "antigravity", "config.json");
  }

  /** 只读 config.json。缺失或非法时按全缺省处理。 */
  private loadConfig(): Config {
    const fallback: Config = { exe: null, blocked: false, blockedReason: null, mode: null };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.configPath(), "utf8")) as unknown;
    } catch {
      return fallback;
    }
    const record = asRecord(parsed);
    if (!record) return fallback;
    return {
      exe: typeof record["exe"] === "string" && record["exe"] !== "" ? record["exe"] : null,
      blocked: record["blocked"] === true,
      blockedReason:
        typeof record["blocked_reason"] === "string" && record["blocked_reason"] !== ""
          ? record["blocked_reason"]
          : null,
      mode: typeof record["mode"] === "string" && record["mode"] !== "" ? record["mode"] : null,
    };
  }

  private notFoundReason(): string {
    const names = executableNames("agy", this.platform).join(" / ");
    return localized(loc(`没找到 Antigravity（PATH 上没有可执行的 ${names}，官方默认位置也没有）。按安装中心的引导装官方版，装完点复扫；已经装在别处就手选可执行文件`, `Antigravity wasn't found (no executable ${names} on PATH, and nothing in the official default locations). Install the official version from the install center's guide and rescan, or pick the executable by hand if it lives somewhere else`));
  }

  /**
   * A10：显式配置 → PATH → 官方默认位置。Windows 是
   * %LOCALAPPDATA%\agy\bin\agy.exe；Linux/macOS 官方脚本默认落
   * ~/.local/bin/agy（A2 用 --dir 隔离装过，单二进制形态确认过）。
   * 以前 Linux 上也拼 AppData 路径，装了也报「未找到 agy.exe」。
   */
  private resolveExe(config: Config): { exe: string; detection: HarnessDetection } | null {
    const wrap = (exe: string, source: HarnessDetection["source"], reason: string) => ({
      exe,
      detection: {
        source,
        path: exe,
        version_source: null,
        reason: localized(loc(`${reason}；单二进制没有版本文件，版本未知`, `${reason}; a single binary has no version file, so the version is unknown`)),
        executable: isExecutableFile(exe, this.platform),
      },
    });
    if (this.exePath !== undefined && this.exePath !== "") {
      return fileStat(this.exePath)?.isFile() === true ? wrap(this.exePath, "config", localized(loc("用显式指定的入口", "Using the explicitly configured entry point"))) : null;
    }
    if (config.exe !== null) {
      return fileStat(config.exe)?.isFile() === true ? wrap(config.exe, "config", localized(loc("用你在安装中心选的路径", "Using the path you picked in the install center"))) : null;
    }
    const onPath = findOnPath(["agy"], this.detectEnv["PATH"] ?? "", this.platform);
    if (onPath) return wrap(onPath, "path", localized(loc("在 PATH 上找到可执行的 agy", "Found an executable agy on PATH")));
    if (this.platform === "win32") {
      const local = this.detectEnv["LOCALAPPDATA"] ?? join(this.homeDir, "AppData", "Local");
      const exe = join(local, "agy", "bin", "agy.exe");
      if (fileStat(exe)?.isFile() === true) return wrap(exe, "default_location", localized(loc("在官方默认位置 %LOCALAPPDATA%\\agy\\bin 找到 agy.exe", "Found agy.exe in the official default location %LOCALAPPDATA%\\agy\\bin")));
      return null;
    }
    for (const dir of [join(this.homeDir, ".local", "bin"), join(this.homeDir, ".agy", "bin")]) {
      const found = findNamedExecutable(dir, "agy", this.platform);
      if (found) return wrap(found, "default_location", localized(loc(`在官方默认位置 ${dir} 找到 agy`, `Found agy in the official default location ${dir}`)));
    }
    return null;
  }

  private async *produce(input: AdapterRunInput, state: RunState, cleanupAbort: () => void): AsyncGenerator<AdapterEvent> {
    if (state.aborted) throw abortError();

    const config = this.loadConfig();
    if (config.blocked) {
      throw new NxcError(ERROR_CODES.HARNESS_BLOCKED, config.blockedReason ?? DEFAULT_BLOCKED_REASON(), APPEAL());
    }
    const resolvedExe = this.resolveExe(config);
    if (resolvedExe === null) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        this.notFoundReason(),
        localized(loc("按安装中心引导装官方版后复扫，或手选可执行文件", "Install the official version from the install center's guide and rescan, or pick the executable by hand")),
      );
    }
    const exe = resolvedExe.exe;
    // A7：预设映射优先于配置文件里的旧默认。
    const mode = (input.permission ? input.permission.native_mode : input.permission_mode) ?? config.mode ?? "accept-edits";
    if (!PERMISSION_MODES.includes(mode)) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        localized(loc(`antigravity 不支持模式 ${mode}（可用：accept-edits / plan / auto）`, `antigravity doesn't support mode ${mode} (available: accept-edits / plan / auto)`)),
        localized(loc("改用 accept-edits / plan / auto", "Use accept-edits / plan / auto")),
      );
    }
    if (input.effort !== null && !EFFORTS.includes(input.effort)) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        localized(loc(`antigravity 不支持 effort ${input.effort}（可用：${EFFORTS.join(" / ")}）`, `antigravity doesn't support effort ${input.effort} (available: ${EFFORTS.join(" / ")})`)),
        localized(loc("改用 none / low / medium / high / xhigh / max，或清空 effort", "Use none / low / medium / high / xhigh / max, or clear the effort")),
      );
    }
    // C10+A9：统一记忆走前缀，整条进 stdin 的 stream-json。argv 时代的
    // 16000 上限随 stdin 一起消失，所以注入再长也不截断、不拒绝——
    // C10 原来的「装不下就报错」防的是悄悄截记忆，stdin 下没有截断可防。
    const memoryControl = input.memory_injection !== null && input.memory_injection !== undefined;
    const memoryText = memoryControl ? composeMemoryInjectionText(input.memory_injection!) : "";
    const promptText = memoryText === "" ? input.text : `${memoryText}\n\n---\n\n${input.text}`;

    const cwd = this.resolveCwd(input);
    // A9：prompt 走 stdin 的 stream-json（官方 headless 文档：一行一个
    // {"event":"user","message":{"content":...}}，关 stdin 结束会话，
    // 最终 result 照样先送到）。以前全部进 argv，超 16000 字直接拒绝，
    // 等于 AG 进不了团队；进程列表还能读到整条 prompt。成功轮次的
    // 形状仍待真账号验证（无 API key 路径），终局按 A2 实测的
    // {"event":"result","result":{...}} 解析。
    const args = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--mode",
      mode,
      ...(input.model ? ["--model", input.model] : []),
      "--print-timeout",
      PRINT_TIMEOUT,
      ...(input.effort ? ["--effort", input.effort] : []),
      ...(input.harness_session_id ? ["--conversation", input.harness_session_id] : []),
      // 避免附着到旧的共享 CLI server（旧进程可能缓存了上一轮的工具桥 env 或变孤儿）。
      ...(input.tool_channel ? ["--no-server"] : []),
      // 会话级 MCP 工具白名单（官方 --settings：仅本轮生效，永不写回用户 settings.json）。
      ...(() => {
        if (!input.tool_channel) return [];
        const settings = buildAgyMcpSettings(input.tool_channel);
        return settings ? ["--settings", JSON.stringify(settings)] : [];
      })(),
      // C10：print 模式下 /learn 这类知识固化命令不展开（1.6.1 旗表）。
      // 这只堵显式固化，自动回忆和隔离都没有开关，状态如实封顶。
      ...(memoryControl ? ["--disable-slash-commands"] : []),
    ];

    const effectiveHome = input.instance_run?.home_path ?? this.homeDir;
    let releaseBridge = (): void => undefined;
    if (input.tool_channel) {
      try {
        releaseBridge = syncAgyToolBridge(effectiveHome, input.tool_channel);
      } catch (error) {
        throw new NxcError(
          ERROR_CODES.HARNESS_BLOCKED,
          localized(loc(`agy 工具桥配置没写成：${error instanceof Error ? error.message : String(error)}`, `Failed to write agy tool bridge config: ${error instanceof Error ? error.message : String(error)}`)),
          localized(loc("检查 .gemini/config/mcp_config.json 是否为合法 JSON，NexusCore 不会覆盖坏文件", "Check that .gemini/config/mcp_config.json is valid JSON; NexusCore will not overwrite a broken file")),
        );
      }
    }

    let enteredLineLoop = false;
    try {
      let child: SpawnedProcess;
      try {
        child = this.spawnImpl(exe, args, childSpawnOptions(this.platform, {
          cwd,
          // 第六阶段：HOME 隔离在 Linux 实测成立（agy 真把配置写进
          // $HOME/.gemini）。代价是子进程看不见原来的 HOME，git 配置
          // 之类不在里面；Windows 对应 USERPROFILE，没真机验过。
          env: assembleChildEnv({ injected: {
            ...(input.instance_run?.env ?? {}),
            ...(input.tool_channel ? { [BRIDGE_CONFIG_ENV]: input.tool_channel.bridge_config_file } : {}),
            ...(() => {
              const home = input.instance_run?.home_path;
              if (!home) return {};
              mkdirSync(home, { recursive: true });
              return this.platform === "win32" ? { USERPROFILE: home, HOME: home } : { HOME: home };
            })(),
          } }),
          stdio: ["pipe", "pipe", "pipe"],
        }));
      } catch (error) {
        throw this.spawnFailure(error);
      }
      state.child = child;
      writeStdin(child, `${JSON.stringify({ event: "user", message: { content: promptText } })}\n`);
      if (memoryControl) {
        const { warning } = recordInjection(this.dataDirOf(), {
          ...manifestBase({
            adapter: "antigravity",
            profile: input.harness_profile ?? null,
            sessionId: input.session_id,
            method: "prompt_prefix+disable_slash_commands",
            injection: input.memory_injection ?? null,
            injectionText: memoryText,
            disabledSwitches: ["--disable-slash-commands"],
            isolation: input.instance_run?.home_path
              ? { mechanism: "managed_home", path: input.instance_run.home_path, user_global_config_untouched: true }
              : { mechanism: "none", path: null, user_global_config_untouched: true },
          }),
          target_paths: ["argv:agy --disable-slash-commands；注入+正文走 stdin stream-json"],
          original_hash: null,
          generated_hash: sha256Hex(memoryText),
          global_config_touched: false,
          restore_action: { kind: "ephemeral", note: "仅启动参数；实例在受管 HOME 里跑，你原来的目录没动" },
        });
        if (warning !== null) yield manifestWarningEvent(warning);
      }

      let sawSession: string | null = input.harness_session_id;
      let textN = 0;
      let reasoningN = 0;
      let activeTextId: string | null = null;
      let activeReasoningId: string | null = null;
      let toolN = 0;
      const pendingFallbackToolIds = new Map<string, string[]>();
    const usage: UsageAcc = {
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      reasoning_tokens: null,
      total_tokens: null,
    };
    let sawUsage = false;
    let sawResult = false;
    let sawTextDelta = false;

    const queue: AdapterEvent[] = [];
    let failure: NxcError | null = null;

    const diagnostics = new RunDiagnostics();
    const noteRaw = (line: string): void => diagnostics.invalid(line);

    const pushSession = (id: string): void => {
      if (id === "" || id === sawSession) return;
      sawSession = id;
      queue.push({ type: "harness.session", data: { harness_session_id: id } });
    };

    const addUsage = (raw: Record<string, unknown>): void => {
      const pick = (...keys: string[]): number | null => {
        for (const key of keys) {
          const value = numberOrNull(raw[key]);
          if (value !== null) return value;
        }
        return null;
      };
      const fields: [keyof UsageAcc, string[]][] = [
        ["input_tokens", ["input_tokens", "inputTokens"]],
        ["output_tokens", ["output_tokens", "outputTokens"]],
        ["cache_read_tokens", ["cache_read_input_tokens", "cache_read_tokens", "cacheReadTokens", "cachedReadTokens"]],
        ["cache_write_tokens", ["cache_write_tokens", "cacheWriteTokens"]],
        ["reasoning_tokens", ["reasoning_tokens", "thinking_tokens", "thoughtTokens", "reasoningTokens"]],
        ["total_tokens", ["total_tokens", "totalTokens"]],
      ];
      let hit = false;
      for (const [field, keys] of fields) {
        const value = pick(...keys);
        if (value === null) continue;
        hit = true;
        usage[field] = (usage[field] ?? 0) + value;
      }
      if (!hit) return;
      sawUsage = true;
      queue.push({
        type: "usage",
        data: {
          usage: {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cache_read_tokens: usage.cache_read_tokens,
            cache_write_tokens: usage.cache_write_tokens,
            reasoning_tokens: usage.reasoning_tokens,
            total_tokens: usage.total_tokens,
            source: "provider",
            final: false,
          },
        },
      });
    };

    const errorText = (error: unknown): string => {
      const record = asRecord(error);
      if (record && typeof record["message"] === "string") return record["message"];
      return typeof error === "string" ? error : "";
    };

    /**
     * 事件形状来自旧 runtime harness_runner._drive_antigravity【读码】：
     * event 或 type；init 取 conversation_id / conversationId；
     * step 在 step_update / step 下，或就在本行（1.5.30 用 state，旧版用 status）；
     * 工具名 tool_name / name / tool，入参 tool_info.parameters / arguments / tool_input。
     * thinking_delta / reasoning 增量规格点了名，旧 runtime 没读到，标【待真测】。
     */
    const stepOf = (record: Record<string, unknown>): Record<string, unknown> =>
      asRecord(record["step_update"]) ?? asRecord(record["step"]) ?? record;

    const handleStep = (record: Record<string, unknown>): void => {
      const step = stepOf(record);
      const stepType = step["step_type"] ?? step["type"];
      if (stepType === "agent_response" && typeof step["text_delta"] === "string" && step["text_delta"] !== "") {
        sawTextDelta = true;
        activeReasoningId = null;
        if (activeTextId === null) activeTextId = `${input.turn_id}:text:${textN++}`;
        queue.push({
          type: "item.text.delta",
          data: { item_id: activeTextId, delta: step["text_delta"] },
        });
      } else if (stepType === "tool") {
        activeTextId = null;
        activeReasoningId = null;
        const status = String(step["state"] ?? step["status"] ?? "").toUpperCase();
        const info = asRecord(step["tool_info"]) ?? {};
        const toolName =
          typeof step["tool_name"] === "string" && step["tool_name"] !== ""
            ? step["tool_name"]
            : typeof step["name"] === "string" && step["name"] !== ""
              ? step["name"]
              : typeof step["tool"] === "string" && step["tool"] !== ""
                ? step["tool"]
                : "unknown";
        const explicitId = step["id"] ?? step["tool_id"] ?? step["call_id"];
        let callId: string;
        if (explicitId !== undefined && explicitId !== null && String(explicitId) !== "") {
          callId = String(explicitId);
        } else if (status === "ACTIVE") {
          callId = String(toolN++);
          const list = pendingFallbackToolIds.get(toolName) ?? [];
          list.push(callId);
          pendingFallbackToolIds.set(toolName, list);
        } else if (status === "DONE" || status === "ERROR") {
          const list = pendingFallbackToolIds.get(toolName);
          callId = list && list.length > 0 ? list.shift()! : String(toolN++);
        } else {
          callId = String(toolN++);
        }
        const toolInput = info["parameters"] ?? step["arguments"] ?? step["tool_input"] ?? step["input"] ?? null;
        if (status === "ACTIVE") {
          queue.push({
            type: "item.tool_call",
            data: {
              item_id: `${input.turn_id}:tool:${callId}`,
              call_id: callId,
              tool: toolName,
              input: toolInput,
            },
          });
        } else if (status === "DONE" || status === "ERROR") {
          const rawError = info["error"] ?? step["error"];
          const errored = status === "ERROR" || (rawError !== undefined && rawError !== null && rawError !== "");
          queue.push({
            type: "item.tool_result",
            data: {
              item_id: `${input.turn_id}:tool:${callId}`,
              call_id: callId,
              status: errored ? "error" : "ok",
              output: info["output"] ?? step["output"] ?? null,
              error: errored ? errorText(rawError) || String(rawError ?? "tool error") : null,
            },
          });
        }
      }
      const delta =
        typeof step["thinking_delta"] === "string"
          ? step["thinking_delta"]
          : typeof step["reasoning"] === "string"
            ? step["reasoning"]
            : null;
      if (delta !== null && delta !== "") {
        if (activeReasoningId === null) activeReasoningId = `${input.turn_id}:reasoning:${reasoningN++}`;
        queue.push({
          type: "item.reasoning.delta",
          data: { item_id: activeReasoningId, delta },
        });
      }
      const rawUsage = asRecord(step["usage"]) ?? asRecord(record["usage"]);
      if (rawUsage) addUsage(rawUsage);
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
      const event = record ? record["event"] ?? record["type"] : null;
      if (!record || typeof event !== "string") {
        noteRaw(trimmed);
        return;
      }
      if (event === "init") {
        const id = record["conversation_id"] ?? record["conversationId"];
        if (typeof id === "string") pushSession(id);
        return;
      }
      if (event === "step_update") {
        handleStep(record);
        return;
      }
      if (event === "error" || event === "failed") {
        const message = errorText(record["error"]) || errorText(record["message"]) || "antigravity 执行失败";
        failure = classifiedError(
          { harness: "antigravity", exit_code: 1, stdout: trimmed, stderr: "", message },
          redact(clip(message, MESSAGE_LIMIT)),
        );
        return;
      }
      // A2 实测的终局：{"event":"result","result":{"status":"ERROR",
      // "error":"authentication failed or timed out",...}}。官方文档的
      // 成功形状带 conversation_id/status:SUCCESS/response/usage。
      // 旧代码只认 finish/finished/done，真实终局从来没人处理。
      if (event === "result") {
        const result = asRecord(record["result"]) ?? record;
        if (typeof result["conversation_id"] === "string") pushSession(result["conversation_id"]);
        const status = String(result["status"] ?? "").toUpperCase();
        const message = errorText(result["error"]);
        if (status === "SUCCESS" || (status === "" && message === "")) {
          sawResult = true;
          if (Array.isArray(result["denied_actions"]) && result["denied_actions"].length > 0) {
            diagnostics.degraded(`agy 拒绝了 ${result["denied_actions"].length} 个动作（如 MCP 或工具权限受限于当前模式）`);
          }
          if (!sawTextDelta && typeof result["response"] === "string" && result["response"] !== "") {
            queue.push({ type: "item.text.delta", data: { item_id: `${input.turn_id}:text:${textN++}`, delta: result["response"] } });
          }
          const rawUsage = asRecord(result["usage"]);
          if (rawUsage && !sawUsage) {
            // result.usage 是会话累计。续接时拿它当本轮会重复计数，
            // 只在新会话且没有逐步用量时用，并记降级。
            if (input.harness_session_id === null) addUsage(rawUsage);
            else diagnostics.degraded("只有会话累计用量、没有逐步用量，续接轮次不拿累计冒充本轮");
          }
        } else {
          failure = classifiedError(
            { harness: "antigravity", exit_code: 1, stdout: trimmed, stderr: "", message: message || status },
            redact(clip(message || `agy result ${status}`, MESSAGE_LIMIT)),
          );
        }
        return;
      }
      // finish/finished/done 是猜的终局，没录制证实过，第六阶段删了：
      // 认不出的事件进诊断，绝不冒充成功。
      diagnostics.unknown(event, trimmed);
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
          harness: "antigravity",
          platform: this.platform,
          diagnostics,
          isAborted: () => state.aborted,
          abortWait,
          totalTimeoutMs: input.instance_run?.run_timeout_ms ?? null,
          isPaused: () => input.approval_waiting?.() ?? false,
          // A2：没登录时 print 模式照样弹 OAuth 链接等满 60 秒。
          // 一看见特征串就杀并报未登录，不陪它等那一分钟。
          stderrWatch: [
            { pattern: /Authentication required|Waiting for authentication|not signed in/i, reason: "没登录，正在等 OAuth（已提前结束，没等满 60 秒）" },
          ],
          isDone: () => sawResult,
        },
        (line) => {
          handleLine(line);
          const events = queue.splice(0);
          return { events, fatal: failure };
        },
      );
      if (sawUsage && !outcome.fatal) {
        yield {
          type: "usage",
          data: { usage: { ...usage, source: "provider" as const, final: true } },
        };
      }
      for (const unknownEvent of diagnostics.unknownEventItems()) yield unknownEvent;
      const warning = diagnostics.warning("antigravity");
      if (warning) yield warning;
      const failed = finalizeRun({
        harness: "antigravity",
        outcome,
        diagnostics,
        sawTerminal: sawResult,
        spawnFailure: (e) => this.spawnFailure(e),
      });
      if (failed) throw failed;
    } finally {
      if (!enteredLineLoop && state.child !== null) {
        killTree(state.child, this.platform);
      }
      state.child = null;
      releaseBridge();
      state.settled = true;
      state.finishAbort = null;
      cleanupAbort();
    }
  }

  private resolveCwd(input: AdapterRunInput): string {
    return resolveWorkspace(input.workspace_path, () => {
      const dir = join(this.dataDirOf(), "workspaces", input.session_id);
      mkdirSync(dir, { recursive: true });
      return dir;
    }, fileStat);
  }

  private spawnFailure(error: unknown): NxcError {
    return spawnFailureFor("agy", error, "安装 agy 或在 config.json 填写 exe");
  }
}

/** 测试用假子进程（A9 公共实现）。 */
export function fakeProcess(options: Parameters<typeof fakeChild>[0]): ReturnType<typeof fakeChild> {
  return fakeChild(options);
}
