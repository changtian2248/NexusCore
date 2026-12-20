import type { SpawnOptions } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, type Stats } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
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
  killTree,
  launchSpecFor,
  realSpawn,
  resolveWorkspace,
  runLineChild,
  spawnFailureFor,
  writeStdin,
} from "./common/process.js";
import { classifiedError, clip, redact } from "./common/errors.js";
import { fakeChild } from "./common/fake.js";
import { removeTempFile, writeRestrictedTemp } from "./temp-files.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";
import { detectionEnv, findNamedExecutable, findOnPath, isExecutableFile } from "./common/detect.js";
import type { HarnessDetection } from "@nexuscore/contracts";

/**
 * A10：sidecar 按文件名前缀找，不写死三元组。Windows 是
 * claude-sidecar-x86_64-pc-windows-msvc.exe，Linux .deb 里是
 * claude-sidecar-x86_64-unknown-linux-gnu（A2 黑盒确认的布局，只按
 * 文件名定位，没读过它的任何文件内容）。arm64/macOS 的名字没实测过，
 * 前缀扫描能覆盖就覆盖，覆盖不到用户还能手选。
 */
const SIDECAR_PREFIX = "claude-sidecar";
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
  private readonly grokProxyUrl: string;
  private readonly isolatedConfigDir: string | undefined;
  private readonly detectEnv: NodeJS.ProcessEnv;
  private readonly systemDirs: string[] | undefined;

  constructor(options: CcHahaOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.ccHome = options.ccHome ?? join(this.homeDir, ".local", "share", "cc-haha-cli");
    this.platform = options.platform ?? osPlatform();
    this.spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => realSpawn(command, args, spawnOptions) as SpawnedProcess);
    this.isolatedConfigDir = options.isolatedConfigDir;
    this.detectEnv = detectionEnv(options.env, options.envPath);
    this.systemDirs = options.systemDirs;
    const injected = options.dataDir;
    this.dataDirOf = injected !== undefined ? () => injected : () => process.env["NEXUSCORE_DATA_DIR"] || join(homedir(), ".nexuscore");
    // 7899 是已验证形态（D-009 / scripts/dispatch_grok47.py）里的本地代理默认值，可用 options 或环境变量覆盖。
    // 只引用地址字符串，绝不把任何环境变量值写进日志/事件/错误信息。
    this.grokProxyUrl =
      options.grokProxyUrl ??
      process.env["NEXUSCORE_CC_HAHA_GROK_PROXY_URL"] ??
      process.env["CC_HAHA_GROK_OFFICIAL_PROXY_URL"] ??
      "http://127.0.0.1:7899";
  }

  async describe(): Promise<HarnessDescriptor> {
    const found = this.command();
    const installed = found !== null;
    const oauth = join(this.homeDir, ".claude", "cc-haha", "grok-oauth.json");
    const providers = join(this.homeDir, ".claude", "cc-haha", "providers.json");
    const configured = fileStat(oauth)?.isFile() === true || fileStat(providers)?.isFile() === true;

    let sizeNote = "";
    if (found) {
      try {
        sizeNote = localized(loc(` 入口 ${statSync(found.command).size} 字节。`, ` Entry point: ${statSync(found.command).size} bytes.`));
      } catch {
        sizeNote = "";
      }
    }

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
      description: localized(loc(`cc-haha sidecar 驱动；按规范不执行 --version，只读文件元数据。${sizeNote}`, `cc-haha sidecar driver; by policy it never runs --version and only reads file metadata.${sizeNote}`)).trim(),
      installed,
      version: null,
      auth_state: configured ? "configured" : "missing",
      install_state: !installed ? "not_installed" : !configured ? "installed_unconfigured" : "configured",
      availability,
      unavailable_reason: reason,
      capabilities: CAPABILITIES,
      models: [{ id: "grok-4.7", label: localized(loc("Grok 4.7（Grok 官方）", "Grok 4.7 (official Grok)")), is_default: true }],
      detection: found?.detection ?? {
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
      if (state.child) killTree(state.child, this.platform);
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
    for (const entry of entries.filter((name) => name.startsWith(SIDECAR_PREFIX)).sort()) {
      const full = join(dir, entry);
      if (this.platform === "win32" ? /\.exe$/i.test(entry) && fileStat(full)?.isFile() === true : isExecutableFile(full, this.platform)) {
        return full;
      }
    }
    return null;
  }

  /**
   * A10：手选路径 → 受管目录的 sidecar → PATH 上的 cc-haha → 官方默认
   * 位置（~/.local/bin；Linux .deb 装到 /opt/Claude Code Haha/.../binaries，
   * A2 黑盒确认）。sidecar 要带 `cli --app-root <它所在的目录>`，普通
   * 入口直接跑。版本读不到——我们不读它的文件内容，也不执行 --version。
   */
  private command(): { command: string; prefix: string[]; detection: HarnessDetection } | null {
    const wrap = (exe: string, source: HarnessDetection["source"], reason: string) => ({
      command: exe,
      prefix: basename(exe).startsWith(SIDECAR_PREFIX) ? ["cli", "--app-root", dirname(exe)] : [],
      detection: {
        source,
        path: exe,
        version_source: null,
        reason: localized(loc(`${reason}；版本未知（不读它的文件，也不执行 --version）`, `${reason}; version unknown (NexusCore doesn't read its files or run --version)`)),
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

    const cwd = this.resolveCwd(input);
    const memoryText = this.memoryTextOf(input);
    // 受管注入文本放在用户消息之前，用 --- 分隔；无注入时 prompt 与旧行为逐字节一致。
    const promptText = memoryText === "" ? input.text : `${memoryText}\n\n---\n\n${input.text}`;
    // A9：prompt 走 stdin。短的进 argv 进程列表能读到，长的以前靠
    // @文件，而同族官方实测 @文件根本不展开。
    const settings = this.placeRunSettings(input, state);
    const settingsPath = settings.path;

    // --resume 拼写待真测（手册第 6 节是 -r，规格写 --resume）。
    // 本机 cc-haha 激活供应商是 openai-official，单传 --model 不会切到 Grok 官方通道，
    // 所以额外注入一个临时 --settings（providerEnvOwner=grok-official，只引用 OAuth 文件路径，不含任何密钥值）。
    const args = [
      ...launched.prefix,
      ...(input.harness_session_id ? ["--resume", input.harness_session_id] : []),
      "-p",
      "--model",
      input.model ?? "grok-4.7",
      "--settings",
      settingsPath,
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
                  input.tool_channel.tools
                    .map((t) => `mcp__${input.tool_channel!.server_name}__${t.replaceAll(".", "_")}`)
                    .join(","),
                ]
              : []),
          ]
        : []),
      "--verbose",
      "--output-format",
      "stream-json",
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
    writeStdin(child, promptText);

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
    let textN = 0;
    let reasoningN = 0;
    let toolN = 0;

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
      const produced = this.mapRecord(record, input.turn_id, {
        nextText: () => textN++,
        nextReasoning: () => reasoningN++,
        nextTool: () => toolN++,
      }, diagnostics, trimmed);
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

  private mapRecord(
    record: Record<string, unknown>,
    turnId: string,
    counters: { nextText: () => number; nextReasoning: () => number; nextTool: () => number },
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

    if (type === "assistant") {
      const message = asRecord(record["message"]);
      const content = message ? message["content"] : null;
      if (Array.isArray(content)) {
        for (const block of content) {
          const item = asRecord(block);
          if (!item || typeof item["type"] !== "string") continue;
          if (item["type"] === "text" && typeof item["text"] === "string") {
            events.push({
              type: "item.text.delta",
              data: { item_id: `${turnId}:text:${counters.nextText()}`, delta: item["text"] },
            });
          } else if (item["type"] === "thinking") {
            const thinking =
              typeof item["thinking"] === "string"
                ? item["thinking"]
                : typeof item["text"] === "string"
                  ? item["text"]
                  : null;
            if (thinking === null) continue;
            events.push({
              type: "item.reasoning.delta",
              data: { item_id: `${turnId}:reasoning:${counters.nextReasoning()}`, delta: thinking },
            });
          } else if (item["type"] === "tool_use") {
            const callId = typeof item["id"] === "string" && item["id"] !== "" ? item["id"] : String(counters.nextTool());
            const tool = typeof item["name"] === "string" ? item["name"] : "unknown";
            events.push({
              type: "item.tool_call",
              data: {
                item_id: `${turnId}:tool:${callId}`,
                call_id: callId,
                tool,
                input: item["input"] ?? null,
              },
            });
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
              : String(counters.nextTool());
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

    // stream_event（thinking_delta / text_delta）与 assistant 文本会重复，M1 整段忽略。
    if (type === "stream_event") return { events, sessionId, usage, fatal, success };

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
        const text = typeof record["result"] === "string" ? record["result"] : "cc-haha 返回错误";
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
    settings: { path: string; payloadHash: string; control: boolean },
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
      target_paths: control ? [`tmp/${basename(settings.path)}（本轮结束即删除）`] : [],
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
   * 凭据走子进程 env，那条路 A2 黑盒验过。没绑实例或官方订阅时保持
   * 原来的 grok-official 形态：只写普通字符串与 OAuth 文件路径，
   * 不读取 grok-oauth.json。
   */
  private placeRunSettings(
    input: AdapterRunInput,
    state: RunState,
  ): { path: string; payloadHash: string; control: boolean } {
    const model = input.model ?? "grok-4.7";
    // 只有传了 memory_injection 才追加原生记忆关闭开关；否则 payload 与旧行为完全相同。
    const control = input.memory_injection !== null && input.memory_injection !== undefined;
    const run = input.instance_run ?? null;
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
        // 关掉订阅通道，免得自定义供应商被 grok-official 盖掉。
        // 这两个开关的拼写来自既有 grok 形态，真实 cc-haha 上待真测确认。
        CC_HAHA_GROK_OAUTH_PROVIDER: "0",
        CC_HAHA_OPENAI_OAUTH_PROVIDER: "0",
        ANTHROPIC_MODEL: model,
        ...(control ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {}),
      };
      payload = { ...payload, model, env };
      delete payload["providerEnvOwner"];
      if (control) {
        payload["autoMemoryEnabled"] = false;
        payload["autoDreamEnabled"] = false;
      }
      const content = JSON.stringify(payload, null, 2);
      const file = writeRestrictedTemp(this.dataDirOf(), "settings.json", content);
      state.settingsFile = file;
      return { path: file, payloadHash: sha256Hex(content), control };
    }
    const env: Record<string, string> = {
      CC_HAHA_OPENAI_OAUTH_PROVIDER: "0",
      OPENAI_CODEX_OAUTH_FILE: "",
      CC_HAHA_GROK_OAUTH_PROVIDER: "1",
      CC_HAHA_GROK_OFFICIAL_PROXY_URL: this.grokProxyUrl,
      GROK_OAUTH_FILE: join(this.homeDir, ".claude", "cc-haha", "grok-oauth.json"),
      ANTHROPIC_MODEL: model,
      ANTHROPIC_DEFAULT_FABLE_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      ANTHROPIC_BASE_URL: "",
      ANTHROPIC_AUTH_TOKEN: "",
    };
    if (control) env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"] = "1";
    const payload: Record<string, unknown> = {
      model,
      providerEnvOwner: "grok-official",
      env,
    };
    if (control) {
      payload["autoMemoryEnabled"] = false;
      payload["autoDreamEnabled"] = false;
    }
    const content = JSON.stringify(payload, null, 2);
    let file: string;
    try {
      file = writeRestrictedTemp(this.dataDirOf(), "settings.json", content);
    } catch {
      // 不带原始异常全文，避免泄漏路径之外的任何信息。
      throw new NxcError(
        ERROR_CODES.HARNESS_EXEC_FAILED,
        localized(loc("无法写入 cc-haha 临时设置文件", "The temporary cc-haha settings file couldn't be written")),
        localized(loc("检查数据目录是否可写", "Check that the data directory is writable")),
      );
    }
    state.settingsFile = file;
    return { path: file, payloadHash: sha256Hex(content), control };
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
