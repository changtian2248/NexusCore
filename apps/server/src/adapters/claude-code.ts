import { EventEmitter } from "node:events";
import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, type Stats } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { Readable } from "node:stream";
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
import { removeTempFile, writeRestrictedTemp } from "./temp-files.js";

const CLAUDE_PKG = "@anthropic-ai/claude-code";
const PROMPT_INLINE_LIMIT = 16_000;
const RAW_TAIL = 20;
const RAW_LINE_LIMIT = 500;
const RESULT_MESSAGE_LIMIT = 500;
const STDERR_LIMIT = 300;
const MODEL_RE = /^[A-Za-z0-9._:/@+-]{1,128}$/;
const SESSION_RE = /^[A-Za-z0-9._-]{1,128}$/;

const EFFORTS = ["low", "medium", "high", "max", "auto"] as const;
const PERMISSION_MODES = ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"] as const;

export interface ClaudeCodeOptions {
  /** NexusCore 数据目录：配置、超长 prompt、默认工作目录都放这里。 */
  dataDir?: string;
  /** 用户 home，只用来 stat `~/.claude/.credentials.json`。默认 os.homedir()。 */
  homeDir?: string;
  /** 注入 PATH（分隔符与当前平台一致），只用于探测 claude.exe / claude.cmd。 */
  envPath?: string;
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

interface RunState {
  child: SpawnedProcess | null;
  promptFile: string | null;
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
  models: false,
  slots: true,
  profiles: false,
  permission_modes: [...PERMISSION_MODES],
  efforts: [...EFFORTS],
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

/** 入口是 .cmd / .bat 时必须走 cmd.exe，不能直接 spawn，也不能走 stdin。 */
function isCmdShim(exePath: string): boolean {
  return /\.(cmd|bat)$/i.test(exePath);
}

/**
 * Windows 命令行引用。参数先过白名单，prompt 只经 @文件传入。
 * cmd 元字符用 ^ 转义，避免 /c 字符串被二次解释。
 */
function quoteCmdArg(value: string): string {
  const escaped = value.replace(/[\r\n]/g, " ").replace(/([()%!^"<>&|])/g, "^$1");
  if (escaped === "") return '""';
  if (/[\s^&|<>()%!"]/.test(escaped)) return `"${escaped}"`;
  return escaped;
}

function quoteCmdLine(args: readonly string[]): string {
  return args.map(quoteCmdArg).join(" ");
}

/** 目录里找严格文件名 claude + 扩展名。cc-haha.cmd / claude-haha.cmd 不是它。 */
function findNamed(dir: string, names: readonly string[]): string | null {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  for (const entry of entries) {
    if (!wanted.has(entry.toLowerCase())) continue;
    const full = join(dir, entry);
    if (fileStat(full)?.isFile() === true) return full;
  }
  return null;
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
  private readonly dataDirOf: () => string;
  private readonly nodePath: string;
  private readonly isolatedConfigDir: string | undefined;

  constructor(options: ClaudeCodeOptions = {}) {
    this.isolatedConfigDir = options.isolatedConfigDir;
    this.homeDir = options.homeDir ?? homedir();
    this.platform = options.platform ?? osPlatform();
    this.spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => nodeSpawn(command, args, spawnOptions));
    this.exePath = options.exePath;
    this.envPath = options.envPath;
    this.nodePath = options.nodePath ?? process.execPath;
    const injected = options.dataDir;
    this.dataDirOf =
      injected !== undefined ? () => injected : () => process.env["NEXUSCORE_DATA_DIR"] || join(homedir(), ".nexuscore");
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
      (k) => (process.env[k] ?? "") !== "",
    );
    const configured =
      (credentialStat?.isFile() === true && credentialStat.size > 0) || envCredential;

    // A1：装好又登录了也只是「已配置」，没真测过就是 unverified，ready 由注册表按矩阵推导。
    let availability: HarnessDescriptor["availability"] = "unverified";
    let reason: string | null = null;
    if (!installed) {
      availability = "not_installed";
      reason = `未找到 claude-code（claude.exe / claude.cmd）；可在 ${join(this.dataDirOf(), "harness", "claude-code", "config.json")} 配置 exe`;
    } else if (!configured) {
      availability = "not_configured";
      reason =
        this.isolatedConfigDir !== undefined
          ? `未发现隔离目录下的 .credentials.json（只检查文件是否存在且非空，不读取内容）；在 NexusCore 隔离目录完成一次官方登录（CLAUDE_CONFIG_DIR=${this.isolatedConfigDir}），不会影响 ~/.claude`
          : "未发现 ~/.claude/.credentials.json（只检查文件是否存在且非空，不读取内容）";
    }

    return {
      id: "claude-code",
      name: "claude-code",
      description: "官方 claude-code 驱动；只读探测入口与凭据文件是否存在。模型目录未接入，真实调用未验证。",
      installed,
      version: resolved?.version ?? null,
      auth_state: installed && configured ? "configured" : "missing",
      install_state: !installed ? "not_installed" : !configured ? "installed_unconfigured" : "configured",
      availability,
      unavailable_reason: reason,
      capabilities: CAPABILITIES,
      models: [],
    };
  }

  run(input: AdapterRunInput): AdapterRun {
    const state: RunState = {
      child: null,
      promptFile: null, systemPromptFile: null, settingsFile: null,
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

  /** 槽位里的 npm 包：bin 入口（通常是 JS）必须真实存在，否则视为包不完整。 */
  private slotInstall(record: SlotRecord): { exe: string; version: string } | null {
    const pkg = checkNpmPackage(record.root, CLAUDE_PKG);
    return pkg ? { exe: pkg.binPath, version: pkg.version } : null;
  }

  /**
   * 槽位优先：指定 slotId 时只用该槽位；未指定时 exePath → config.json → 第一个可用槽位 → PATH。
   */
  private resolveInstall(slotId: string | null): { exe: string; version: string | null } | null {
    if (slotId !== null && slotId !== "") {
      const record = readSlots(this.dataDirOf(), "claude-code").find((item) => item.id === slotId);
      if (record === undefined) {
        throw new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          `claude-code 槽位不存在: ${slotId}`,
          "检查会话的 harness_slot 或 slots.json",
        );
      }
      const install = this.slotInstall(record);
      if (install === null) {
        throw new NxcError(
          ERROR_CODES.HARNESS_NOT_INSTALLED,
          `claude-code 槽位 ${slotId} 的包不完整`,
          "重新安装该槽位，或在会话里换一个槽位",
        );
      }
      return install;
    }
    if (this.exePath !== undefined) {
      return fileStat(this.exePath)?.isFile() === true ? { exe: this.exePath, version: null } : null;
    }
    const configured = this.readConfigExe();
    if (configured !== null) {
      return fileStat(configured)?.isFile() === true ? { exe: configured, version: null } : null;
    }
    for (const record of readSlots(this.dataDirOf(), "claude-code")) {
      const install = this.slotInstall(record);
      if (install !== null) return install;
    }
    const pathValue = this.envPath ?? process.env["PATH"] ?? "";
    for (const dir of pathValue.split(delimiter)) {
      if (dir.trim() === "") continue;
      const found = findNamed(dir, ["claude.exe", "claude.cmd"]);
      if (found) return { exe: found, version: null };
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

  private async *produce(input: AdapterRunInput, state: RunState): AsyncGenerator<AdapterEvent> {
    if (state.aborted) throw abortError();

    const resolved = this.resolveInstall(input.harness_slot);
    if (!resolved) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        `未找到 claude-code（claude.exe / claude.cmd）；可在 ${join(this.dataDirOf(), "harness", "claude-code", "config.json")} 配置 exe`,
        "安装 claude-code 或在配置里填写 exe 路径",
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
    // C10：受管启动必带原生记忆关闭开关。以前这家只有隔离目录、一个开关
    // 都没有，AutoMemory 就在隔离目录里从零长平行记忆——换 home 不是关闭。
    // 只要传了 memory_injection 就带，关记忆/宕机降级的回合也一样。
    const memoryControl = input.memory_injection !== null && input.memory_injection !== undefined;
    let settingsContent = "";
    if (memoryControl) {
      settingsContent = JSON.stringify({ autoMemoryEnabled: false, autoDreamEnabled: false }, null, 2);
      state.settingsFile = resolve(writeRestrictedTemp(this.dataDirOf(), "settings.json", settingsContent));
    }
    const promptArg = this.placePrompt(input, exe, state, promptText);
    const logical = this.logicalArgs(input, promptArg, state.systemPromptFile, state.settingsFile);
    const launched = this.launchSpec(exe, logical, input);

    // D-042/A4：受管目录必须在 spawn 前就绪（实例 home 优先）。
    const configDir = input.instance_run?.home_path ?? this.isolatedConfigDir;
    if (configDir !== undefined && configDir !== null) mkdirSync(configDir, { recursive: true });

    let child: SpawnedProcess;
    try {
      child = this.spawnImpl(launched.command, launched.args, launched.options(cwd));
    } catch (error) {
      this.cleanup(state);
      throw this.spawnFailure(error);
    }
    state.child = child;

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

    const gate = new Gate();
    let abortWait: Promise<never> = new Promise(() => undefined);
    const stopOnAbort = (): Promise<never> => abortWait;
    const rawTail: string[] = [];
    let stderr = "";
    let sawSession: string | null = input.harness_session_id;
    let sawSuccessResult = false;
    let sawStreamDelta = false;
    const seenToolCalls = new Set<string>();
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
        sawStreamDelta: () => sawStreamDelta,
        markStreamDelta: () => {
          sawStreamDelta = true;
        },
        seenTool: (id) => seenToolCalls.has(id),
        markTool: (id) => seenToolCalls.add(id),
      });
      if (produced.sessionId) pushSession(produced.sessionId);
      queue.push(...produced.events);
      if (produced.usage) queue.push({ type: "usage", data: { usage: produced.usage } });
      if (produced.fatal) failure = produced.fatal;
      if (produced.success) sawSuccessResult = true;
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
      if (!sawSuccessResult && (exitCode !== 0 || exitSignal !== null)) {
        const tail = redact(clip(stderr || rawTail.join("\n"), STDERR_LIMIT));
        const codeText = exitSignal !== null ? `信号 ${exitSignal}` : `退出码 ${exitCode ?? "null"}`;
        throw new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          tail === "" ? `claude-code ${codeText}` : `claude-code ${codeText}：${tail}`,
          "检查 claude-code 登录态与供应商配置",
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
      this.cleanup(state);
    }
  }

  private assertArgs(input: AdapterRunInput): void {
    if (input.model !== null && input.model !== "" && !MODEL_RE.test(input.model)) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        "model 含非法字符，已拒绝启动 claude-code",
        "model 只允许字母、数字与 . _ : / @ + -",
      );
    }
    if (input.effort !== null && input.effort !== "" && !EFFORTS.includes(input.effort as (typeof EFFORTS)[number])) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        `effort「${input.effort}」不在 claude-code 支持列表内`,
        "改用 low / medium / high / max / auto",
      );
    }
    if (
      input.permission_mode !== null &&
      input.permission_mode !== "" &&
      !PERMISSION_MODES.includes(input.permission_mode as (typeof PERMISSION_MODES)[number])
    ) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        `permission_mode「${input.permission_mode}」不在 claude-code 支持列表内`,
        "改用 default / acceptEdits / plan / dontAsk / bypassPermissions",
      );
    }
    if (input.harness_session_id !== null && input.harness_session_id !== "" && !SESSION_RE.test(input.harness_session_id)) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        "harness_session_id 含非法字符，已拒绝启动 claude-code",
        "session id 只允许字母、数字与 . _ -",
      );
    }
  }

  private logicalArgs(
    input: AdapterRunInput,
    promptArg: string,
    systemPromptFile: string | null,
    settingsFile: string | null = null,
  ): string[] {
    const channel = input.tool_channel ?? null;
    return [
      "-p",
      promptArg,
      "--verbose",
      "--output-format",
      "stream-json",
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
            ...(channel.tools.length > 0
              ? [
                  "--allowedTools",
                  channel.tools
                    .map((t) => `mcp__${channel.server_name}__${t.replaceAll(".", "_")}`)
                    .join(","),
                ]
              : []),
          ]
        : []),
      ...(input.effort ? ["--effort", input.effort] : []),
      ...(input.permission_mode ? ["--permission-mode", input.permission_mode] : []),
      ...(input.model ? ["--model", input.model] : []),
      ...(input.harness_session_id ? ["--resume", input.harness_session_id] : []),
    ];
  }

  /**
   * A4：白名单组装。以前没设隔离目录时原样返回 process.env，服务端的
   * 令牌和别家的 Key 全递给模型——那条「既有断言不变」保的是 bug。
   */
  private spawnEnv(input?: AdapterRunInput): NodeJS.ProcessEnv {
    const configDir = input?.instance_run?.home_path ?? this.isolatedConfigDir;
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
  ): { command: string; args: string[]; options: (cwd: string) => SpawnOptions } {
    const base = (cwd: string): SpawnOptions => ({
      cwd,
      env: this.spawnEnv(input),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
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
        return { events, sessionId, usage, fatal, success };
      }
      if (event["type"] === "content_block_start") {
        const block = asRecord(event["content_block"]);
        if (block && block["type"] === "tool_use") {
          const callId = typeof block["id"] === "string" && block["id"] !== "" ? block["id"] : "unknown";
          if (!stream.seenTool(callId)) {
            stream.markTool(callId);
            events.push(toolCallEvent(turnId, callId, block));
          }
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
          total_tokens: null,
          source: "provider",
          final: true,
        };
      }
      if (record["is_error"] === true) {
        const text = typeof record["result"] === "string" ? record["result"] : "claude-code 返回错误";
        fatal = new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          redact(clip(text, RESULT_MESSAGE_LIMIT)) || "claude-code 返回错误",
          "检查 claude-code 登录态与供应商配置",
        );
      } else {
        success = true;
      }
      return { events, sessionId, usage, fatal, success };
    }

    return { events, sessionId, usage, fatal, success };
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

  /**
   * .cmd / .bat 一律写临时文件（stdin 不可靠，prompt 也不能进命令行）。
   * .exe（或无扩展名）短 prompt 直接 -p，超过 16000 字符同样走 @文件。
   */
  private placePrompt(input: AdapterRunInput, exe: string, state: RunState, text: string): string {
    if (!isCmdShim(exe) && text.length <= PROMPT_INLINE_LIMIT) return text;
    // A4 受限临时文件（0600+删不掉排队重试），内容是 A8 拼好的注入+正文。
    const file = resolve(writeRestrictedTemp(this.dataDirOf(), "prompt.txt", text));
    state.promptFile = file;
    return `@${file}`;
  }

  private cleanup(state: RunState): void {
    if (state.promptFile) removeTempFile(this.dataDirOf(), state.promptFile, "claude-code prompt");
    state.promptFile = null;
    if (state.systemPromptFile) removeTempFile(this.dataDirOf(), state.systemPromptFile, "claude-code system prompt");
    state.systemPromptFile = null;
    if (state.settingsFile) removeTempFile(this.dataDirOf(), state.settingsFile, "claude-code settings");
    state.settingsFile = null;
  }

  private spawnFailure(error: unknown): NxcError {
    const code = asRecord(error)?.["code"];
    if (code === "ENOENT") {
      return new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        "未找到 claude-code 可执行文件",
        "安装 claude-code 或在配置里填写 exe 路径",
      );
    }
    const message = error instanceof Error ? error.message : "无法启动 claude-code";
    return new NxcError(
      ERROR_CODES.HARNESS_EXEC_FAILED,
      redact(clip(message, RESULT_MESSAGE_LIMIT)),
      "检查 claude-code 登录态与供应商配置",
    );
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

/** 测试用假子进程。stdout/stderr 按块推，exit 在流结束之后。 */
export function fakeProcess(options: {
  stdout?: string[];
  stderr?: string[];
  exitCode?: number;
  hang?: boolean;
  spawnError?: NodeJS.ErrnoException;
}): SpawnedProcess & { killed: boolean } {
  const stdout = new Readable({ read() {} });
  const stderr = new Readable({ read() {} });
  const emitter = new EventEmitter();
  const proc: SpawnedProcess & { killed: boolean } = {
    stdout,
    stderr,
    pid: 4343,
    killed: false,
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
