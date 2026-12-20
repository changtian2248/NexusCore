import { EventEmitter } from "node:events";
import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { mkdirSync, readFileSync, statSync, type Stats } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { isAbsolute, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { yamlHasProviderApiKey } from "../providers/yaml-lite.js";
import {
  composeMemoryInjectionText,
  manifestBase,
  manifestWarningEvent,
  recordInjection,
  sha256Hex,
} from "../memory/harness-control.js";
import { assembleChildEnv } from "./child-env.js";
import { removeTempFile, writeRestrictedTemp } from "./temp-files.js";
import { checkNpmPackage, readSlots, type SlotRecord } from "../install/slots.js";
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

const RAW_TAIL = 20;
const RAW_LINE_LIMIT = 500;
const MESSAGE_LIMIT = 500;
const STDERR_LIMIT = 300;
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
}

interface Entry {
  version: string;
  cli: string;
}

interface Config {
  root: string | null;
  dataDir: string | null;
  omitModelFlag: boolean;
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
  efforts: ["low", "medium", "high", "max"],
  permission_modes: [...PERMISSION_MODES],
};

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.message === "aborted");
}

function redact(text: string): string {
  return text
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "***")
    .replace(/Bearer\s+\S+/gi, "***")
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, "***");
}

function clip(text: string, limit: number): string {
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : trimmed.slice(0, limit);
}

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

function killTree(child: SpawnedProcess, platform: NodeJS.Platform): void {
  const pid = child.pid;
  if (pid === undefined) {
    try {
      child.kill("SIGKILL");
    } catch {
      // 进程可能已经退出
    }
    return;
  }
  if (platform === "win32") {
    try {
      nodeSpawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      try {
        child.kill();
      } catch {
        // 进程可能已经退出
      }
    }
    return;
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // 进程可能已经退出
  }
}

/** 把「有新数据」收成一个可等待的门，避免漏掉 await 之前发生的事件。 */
class Gate {
  private pending = false;
  private resolve: (() => void) | null = null;

  open(): void {
    this.pending = true;
    this.resolve?.();
    this.resolve = null;
  }

  wait(): Promise<void> {
    if (this.pending) {
      this.pending = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.resolve = () => {
        this.pending = false;
        resolve();
      };
    });
  }
}

class LineBuffer {
  private pending = "";

  push(chunk: string): string[] {
    this.pending += chunk;
    const lines = this.pending.split(/\r?\n/);
    this.pending = lines.pop() ?? "";
    return lines;
  }

  flush(): string[] {
    if (this.pending === "") return [];
    const line = this.pending;
    this.pending = "";
    return [line];
  }
}

export class McodeAdapter implements HarnessAdapter {
  readonly id = "mcode";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;

  private readonly platform: NodeJS.Platform;
  private readonly spawnImpl: SpawnImpl;
  private readonly nodePath: string;
  private readonly homeDir: string;
  private readonly dataDirOf: () => string;
  private readonly isolatedDataDir: string | undefined;

  constructor(options: McodeOptions = {}) {
    this.isolatedDataDir = options.isolatedDataDir;
    this.platform = options.platform ?? osPlatform();
    this.spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => nodeSpawn(command, args, spawnOptions));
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
      { id: DEFAULT_MODEL, label: "MiniMax M3.1 Flash（默认）", is_default: true },
    ];
    const base = {
      id: "mcode",
      name: "minimax-code",
      description:
        "minimax-code（mcode exec）。权限 smart / full / off；--model 是否被 exec 接受【待真测】，可在 config.json 设 omit_model_flag。",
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
        unavailable_reason: `未找到 @minimax-ai/code；可在 ${this.configPath()} 配置 root`,
      };
    }
    const loggedIn = this.hasLogin(this.mcodeDataDir(config));
    const isolated = this.isolatedDataDir;
    return {
      ...base,
      installed: true,
      version: entry.version,
      auth_state: loggedIn ? "configured" : "missing",
      install_state: loggedIn ? "configured" : "installed_unconfigured",
      availability: loggedIn ? "unverified" : "not_configured",
      unavailable_reason: loggedIn
        ? null
        : isolated !== undefined
          ? `未发现 mcode 登录态（auth.json 或 config.yaml 中的 apiKey）；在 NexusCore 隔离目录完成一次官方登录（MINIMAX_DATA_DIR=${isolated}），不会影响 ~/.minimax`
          : "未发现 mcode 登录态（auth.json 或 config.yaml 中的 apiKey）",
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

  private configPath(): string {
    return join(this.dataDirOf(), "harness", "mcode", "config.json");
  }

  /** 只读 config.json。缺失或非法时按全缺省处理。 */
  private loadConfig(): Config {
    const fallback: Config = { root: null, dataDir: null, omitModelFlag: false };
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
    };
  }

  /**
   * 解析顺序：root 指定（root/node_modules 或 root 直接是包）→ 第一个可用托管槽位 → Windows 全局 npm 探测。
   * 全程只读 package.json，不执行进程。
   */
  private resolveEntry(root: string | null): Entry | null {
    const candidates: string[] = [];
    if (root !== null) {
      candidates.push(join(root, "node_modules", PACKAGE_NAME, "package.json"));
      candidates.push(join(root, "package.json"));
    }
    for (const pkgPath of candidates) {
      const entry = this.readEntry(pkgPath);
      if (entry) return entry;
    }
    for (const record of readSlots(this.dataDirOf(), "mcode")) {
      const entry = this.slotEntry(record);
      if (entry) return entry;
    }
    if (root === null && this.platform === "win32") {
      const appData = process.env["APPDATA"];
      if (appData) {
        const entry = this.readEntry(join(appData, "npm", "node_modules", PACKAGE_NAME, "package.json"));
        if (entry) return entry;
      }
    }
    return null;
  }

  /** 槽位里的包不完整（缺 package.json / 版本 / bin 入口）时返回 null。 */
  private slotEntry(record: SlotRecord): Entry | null {
    const pkg = checkNpmPackage(record.root, PACKAGE_NAME);
    return pkg ? { version: pkg.version, cli: pkg.binPath } : null;
  }

  /** 会话指定 harness_slot 时只用该槽位；否则沿用默认解析顺序。 */
  private resolveForInput(input: AdapterRunInput): Entry | null {
    const slot = input.harness_slot;
    if (slot === null || slot === undefined || slot === "") return this.resolveEntry(this.loadConfig().root);
    const record = readSlots(this.dataDirOf(), "mcode").find((item) => item.id === slot);
    if (!record) {
      throw new NxcError(
        ERROR_CODES.HARNESS_EXEC_FAILED,
        `mcode 槽位不存在: ${slot}`,
        "检查会话的 harness_slot 或 slots.json",
      );
    }
    const entry = this.slotEntry(record);
    if (!entry) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        `mcode 槽位 ${slot} 的包不完整`,
        "重新安装该槽位，或在会话里换一个槽位",
      );
    }
    return entry;
  }

  private readEntry(pkgPath: string): Entry | null {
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
    return { version, cli };
  }

  /** 仅在 root 有效时探测。只看文件存在与键名，绝不读出凭据值。 */
  private mcodeDataDir(config: Config): string | null {
    if (this.resolveEntry(config.root) === null) return null;
    // D-042：显式 data_dir > 受管隔离目录 > 用户默认 ~/.minimax。
    return config.dataDir ?? this.isolatedDataDir ?? join(this.homeDir, ".minimax");
  }

  /** 生效数据目录：显式 data_dir 优先于隔离默认；两者皆无 = 旧行为（不设置 env）。 */
  private effectiveDataDir(config: Config): string | null {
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

  private async *produce(input: AdapterRunInput, state: RunState): AsyncGenerator<AdapterEvent> {
    if (state.aborted) throw abortError();

    const config = this.loadConfig();
    const entry = this.resolveForInput(input);
    if (!entry) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        "未找到 @minimax-ai/code，或一键安装 mcode 槽位",
        `在 ${this.configPath()} 配置 root`,
      );
    }
    const permission = input.permission_mode ?? "smart";
    if (!PERMISSION_MODES.includes(permission)) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        `mcode exec 不支持权限模式 ${permission}（可用：smart / full / off）`,
        "改用 smart / full / off，或清空权限模式",
      );
    }

    const cwd = this.resolveCwd(input);
    // C10：统一记忆走 exec 的正式旗 --append-system-prompt-file（0.8.9
    // --help 核过，三个入口里只有 exec 是适配器在用的）。原生记忆没有
    // 已验的关闭开关，--mode lightweight 是砍工具的轻量模式，不拿它
    // 假装关了记忆——这家的状态因此封顶「原生记忆冲突」，模板里的
    // 「不要写原生记忆」只是君子协定。
    const memoryControl = input.memory_injection !== null && input.memory_injection !== undefined;
    const memoryText = memoryControl ? composeMemoryInjectionText(input.memory_injection!) : "";
    if (memoryText !== "") {
      state.systemPromptFile = writeRestrictedTemp(this.dataDirOf(), "mcode-memory.txt", memoryText);
    }
    // --model 是否被 exec 接受【待真测】：README 示例有，exec 校验白名单里没有字面量。omit_model_flag 可关掉。
    const args = [
      entry.cli,
      "exec",
      "--input",
      "-",
      "--input-format",
      "json",
      "--output-format",
      "stream-json",
      "--permission",
      permission,
      ...(input.harness_session_id ? ["--session", input.harness_session_id] : []),
      ...(input.effort ? ["--effort", input.effort] : []),
      ...(input.model && !config.omitModelFlag ? ["--model", input.model] : []),
      ...(state.systemPromptFile !== null ? ["--append-system-prompt-file", state.systemPromptFile] : []),
      "--cwd",
      cwd,
    ];

    let child: SpawnedProcess;
    // D-042：只在实际使用受管隔离目录时补建目录；显式 data_dir 不动。
    if (config.dataDir === null && this.isolatedDataDir !== undefined) {
      mkdirSync(this.isolatedDataDir, { recursive: true });
    }
    try {
      child = this.spawnImpl(this.nodePath, args, {
        cwd,
        env: this.runEnv(config, input),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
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
          disabledSwitches: [],
          isolation: effective
            ? { mechanism: "managed_home", path: effective, user_global_config_untouched: true }
            : { mechanism: "none", path: null, user_global_config_untouched: true },
        }),
        target_paths: ["argv:mcode exec --append-system-prompt-file <本轮临时文件>"],
        original_hash: null,
        generated_hash: sha256Hex(memoryText),
        global_config_touched: false,
        restore_action: { kind: "ephemeral", note: "临时系统提示文件轮末删除；原生记忆无已验关闭开关（S3 pending）" },
      });
      if (warning !== null) yield manifestWarningEvent(warning);
    }
    this.writePrompt(child, input.text);

    const gate = new Gate();
    let abortWait: Promise<never> = new Promise(() => undefined);
    const stopOnAbort = (): Promise<never> => abortWait;
    const rawTail: string[] = [];
    let stderr = "";
    let sawSession: string | null = input.harness_session_id;
    let sawSuccess = false;
    let textN = 0;
    let reasoningN = 0;
    let toolN = 0;
    const toolSeen = new Set<string>();
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let spawnError: Error | null = null;
    let stdoutDone = false;
    let exited = false;

    const stdout = child.stdout ?? Readable.from([]);
    const stderrStream = child.stderr ?? Readable.from([]);
    const lines = new LineBuffer();
    const queue: AdapterEvent[] = [];
    const pending: string[] = [];
    let failure: NxcError | null = null;

    const noteRaw = (line: string): void => {
      const clipped = line.length > RAW_LINE_LIMIT ? line.slice(0, RAW_LINE_LIMIT) : line;
      rawTail.push(clipped);
      if (rawTail.length > RAW_TAIL) rawTail.shift();
    };

    const pushSession = (id: string): void => {
      if (id === "" || id === sawSession) return;
      sawSession = id;
      queue.push({ type: "harness.session", data: { harness_session_id: id } });
    };

    const fail = (message: string): void => {
      failure = new NxcError(
        ERROR_CODES.HARNESS_EXEC_FAILED,
        redact(clip(message, MESSAGE_LIMIT)) || "mcode 执行失败",
        "检查 mcode 登录态、模型与额度",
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

    const handleItem = (record: Record<string, unknown>, started: boolean): void => {
      const item = asRecord(record["item"]);
      if (!item || typeof item["type"] !== "string") return;
      if (item["type"] === "reasoning") {
        if (typeof item["contentDelta"] !== "string") return;
        queue.push({
          type: "item.reasoning.delta",
          data: { item_id: `${input.turn_id}:reasoning:${reasoningN++}`, delta: item["contentDelta"] },
        });
        return;
      }
      if (item["type"] === "agent_message") {
        if (typeof item["contentDelta"] !== "string") return;
        queue.push({
          type: "item.text.delta",
          data: { item_id: `${input.turn_id}:text:${textN++}`, delta: item["contentDelta"] },
        });
        return;
      }
      if (item["type"] === "tool_call") {
        const tool = asRecord(item["toolCall"]);
        if (!tool) return;
        if (started) emitToolCall(item, tool);
        else if (!toolSeen.has(typeof tool["id"] === "string" ? tool["id"] : "")) emitToolCall(item, tool);
        if (!started && (toolOutput(tool) !== null || tool["status"] !== undefined || tool["error"] !== undefined)) {
          emitToolResult(item, tool);
        }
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
        handleItem(record, type === "item.started");
        return;
      }
      if (type === "item.completed") {
        // content 是全文，不重复发文本/推理；工具结果只在这里取。
        handleItem(record, false);
        return;
      }
      if (type === "turn.failed") {
        const message = errorText(record["error"]) || "mcode 回合失败";
        fail(message);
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
        fail(`mcode exec ${status || "unknown"}：${detail}`);
      }
      if (type === "model.replaced") {
        // B2：上游换了模型不许静默。v1 没有结构化事件（契约 v2 有），
        // 先用警告载体带实际模型，runtime 把它写进预算收据。
        const actual =
          (typeof record["actual"] === "string" && record["actual"]) ||
          (typeof record["actualModel"] === "string" && record["actualModel"]) ||
          (typeof record["model"] === "string" && record["model"]) ||
          null;
        if (actual) {
          queue.push({
            type: "adapter.warning",
            data: {
              code: "MODEL_REPLACED",
              message: `上游把模型换成了 ${actual}，账本按实际模型记 model_actual=${actual}`,
            },
          });
        }
        return;
      }
      // turn.completed / exec.started / turn.started / 未知 type：忽略。
    };

    stdout.setEncoding("utf8");
    stderrStream.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      pending.push(...lines.push(chunk));
      gate.open();
    });
    stdout.on("end", () => {
      pending.push(...lines.flush());
      stdoutDone = true;
      gate.open();
    });
    stderrStream.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > STDERR_LIMIT * 8) stderr = stderr.slice(-STDERR_LIMIT * 4);
    });
    child.once("error", (error) => {
      spawnError = error;
      exited = true;
      stdoutDone = true;
      gate.open();
    });
    child.once("exit", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      exited = true;
      gate.open();
    });

    abortWait = new Promise<never>((_, reject) => {
      state.finishAbort = () => reject(abortError());
      if (state.aborted) reject(abortError());
    });

    try {
      for (;;) {
        while (pending.length > 0) {
          if (state.aborted) throw abortError();
          handleLine(pending.shift()!);
          while (queue.length > 0) yield queue.shift()!;
          if (failure) throw failure;
        }
        if (stdoutDone) break;
        await Promise.race([gate.wait(), stopOnAbort()]);
      }
      while (queue.length > 0) yield queue.shift()!;
      if (failure) throw failure;
      if (state.aborted) throw abortError();

      if (!exited) await Promise.race([gate.wait(), stopOnAbort()]);
      if (state.aborted) throw abortError();
      if (spawnError) throw this.spawnFailure(spawnError);
      if ((exitCode !== 0 || exitSignal !== null) && !sawSuccess) {
        const tail = redact(clip(stderr || rawTail.join("\n"), STDERR_LIMIT));
        const codeText = exitSignal !== null ? `信号 ${exitSignal}` : String(exitCode ?? "null");
        const detail = tail === "" ? "" : `：${tail}`;
        throw new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          `mcode 退出码 ${codeText}${detail}`,
          "检查 mcode 登录态与供应商连接",
        );
      }
    } catch (error) {
      if (isAbort(error) || state.aborted) {
        if (state.child) killTree(state.child, this.platform);
        throw abortError();
      }
      throw error;
    } finally {
      state.settled = true;
      state.finishAbort = null;
      if (state.systemPromptFile) removeTempFile(this.dataDirOf(), state.systemPromptFile, "mcode memory prompt");
      state.systemPromptFile = null;
    }
  }

  /** 仅当配置了 data_dir 或设置了受管隔离目录时才隔离 MINIMAX_DATA_DIR，否则沿用用户默认。不注入任何密钥。 */
  private runEnv(config: Config, input?: AdapterRunInput): NodeJS.ProcessEnv {
    // A4：白名单组装。实例 home 优先——受管 config.yaml（含本轮物化的
    // 凭据）就在那里，MINIMAX_DATA_DIR 指过去供应商才算真生效。
    const effective = input?.instance_run?.home_path ?? this.effectiveDataDir(config);
    return assembleChildEnv({
      injected: {
        ...(input?.instance_run?.env ?? {}),
        ...(effective !== null && effective !== undefined ? { MINIMAX_DATA_DIR: effective } : {}),
      },
    });
  }

  /** stdin 写 `{ "prompt": text }`。写失败（EPIPE 等）忽略。 */
  private writePrompt(child: SpawnedProcess, text: string): void {
    const stdin = child.stdin;
    if (!stdin) return;
    const done = (): void => undefined;
    stdin.on("error", done);
    try {
      stdin.write(`${JSON.stringify({ prompt: text })}\n`, "utf8", () => {
        try {
          stdin.end();
        } catch {
          // 进程可能已经关掉 stdin
        }
      });
    } catch {
      // EPIPE
    }
  }

  private resolveCwd(input: AdapterRunInput): string {
    if (input.workspace_path !== null && input.workspace_path !== "") {
      const stat = fileStat(input.workspace_path);
      if (stat?.isDirectory() !== true) {
        throw new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          `工作目录不存在: ${input.workspace_path}`,
          "检查会话的 workspace_path",
        );
      }
      return input.workspace_path;
    }
    const dir = join(this.dataDirOf(), "workspaces", input.session_id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private spawnFailure(error: unknown): NxcError {
    const code = asRecord(error)?.["code"];
    if (code === "ENOENT") {
      return new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        "未找到 mcode 的 node 或 cli.js",
        "检查 config.json 的 root 与 node",
      );
    }
    const message = error instanceof Error ? error.message : "无法启动 mcode";
    return new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, redact(clip(message, MESSAGE_LIMIT)), "检查 mcode 配置");
  }
}

/** 测试用假子进程。stdout/stderr 按块推，exit 在流结束之后。 */
export function fakeProcess(options: {
  stdout?: string[];
  stderr?: string[];
  exitCode?: number;
  /** 卡住：不结束 stdout，直到 kill。 */
  hang?: boolean;
  /** spawn 阶段直接失败。 */
  spawnError?: NodeJS.ErrnoException;
}): SpawnedProcess & { killed: boolean; stdinText: string } {
  const stdout = new Readable({ read() {} });
  const stderr = new Readable({ read() {} });
  const emitter = new EventEmitter();
  let stdinText = "";
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      stdinText += String(chunk);
      proc.stdinText = stdinText;
      callback();
    },
  });
  const proc: SpawnedProcess & { killed: boolean; stdinText: string } = {
    stdout,
    stderr,
    stdin,
    pid: 4242,
    killed: false,
    stdinText: "",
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
  queueMicrotask(() => {
    if (options.spawnError) {
      emitter.emit("error", options.spawnError);
      return;
    }
    for (const chunk of options.stderr ?? []) stderr.push(chunk);
    stderr.push(null);
    if (options.hang) return;
    for (const chunk of options.stdout ?? []) stdout.push(chunk);
    stdout.push(null);
    queueMicrotask(() => emitter.emit("exit", options.exitCode ?? 0, null));
  });
  return proc;
}
