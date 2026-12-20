import { EventEmitter } from "node:events";
import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { mkdirSync, readFileSync, statSync, type Stats } from "node:fs";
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
} from "@nexuscore/contracts";
import {
  composeMemoryInjectionText,
  manifestBase,
  manifestWarningEvent,
  recordInjection,
  sha256Hex,
} from "../memory/harness-control.js";
import { assembleChildEnv } from "./child-env.js";

const RAW_TAIL = 20;
const RAW_LINE_LIMIT = 500;
const MESSAGE_LIMIT = 500;
const STDERR_LIMIT = 300;
const PROMPT_LIMIT = 16000;
const PRINT_TIMEOUT = "840s";
const PERMISSION_MODES = ["accept-edits", "plan", "auto"];
const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
const APPEAL = "前往 antigravity.google.com/appeal 申诉，或改用其它执行器";
const DEFAULT_BLOCKED_REASON =
  "Antigravity 账号已被限制（403 TOS 封禁）；请走官方申诉 antigravity.google.com/appeal";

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
  /** 覆盖默认的 %LOCALAPPDATA%\agy\bin\agy.exe。 */
  exePath?: string;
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
  models: false,
  slots: false,
  profiles: false,
  efforts: [...EFFORTS],
  permission_modes: [...PERMISSION_MODES],
};

const DESCRIPTION =
  "Antigravity（agy）。模型目录未接入，真实调用未验证；账号受限时走官方申诉，不绕过限制。";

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

function looksBlocked(text: string): boolean {
  return /403|forbidden|tos|banned/i.test(text);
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

export class AntigravityAdapter implements HarnessAdapter {
  readonly id = "antigravity";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;

  private readonly platform: NodeJS.Platform;
  private readonly spawnImpl: SpawnImpl;
  private readonly homeDir: string;
  private readonly exePath: string | undefined;
  private readonly dataDirOf: () => string;

  constructor(options: AntigravityOptions = {}) {
    this.platform = options.platform ?? osPlatform();
    this.spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => nodeSpawn(command, args, spawnOptions));
    this.homeDir = options.homeDir ?? homedir();
    this.exePath = options.exePath;
    const injected = options.dataDir;
    this.dataDirOf =
      injected !== undefined ? () => injected : () => process.env["NEXUSCORE_DATA_DIR"] || join(homedir(), ".nexuscore");
  }

  async describe(): Promise<HarnessDescriptor> {
    const config = this.loadConfig();
    const exe = this.resolveExe(config);
    const installed = fileStat(exe)?.isFile() === true;
    const base = {
      id: "antigravity",
      name: "antigravity",
      description: DESCRIPTION,
      capabilities: CAPABILITIES,
      models: [] as HarnessDescriptor["models"],
      version: null,
      installed,
    };
    if (config.blocked) {
      return {
        ...base,
        auth_state: "blocked",
        install_state: "blocked",
        availability: "blocked",
        unavailable_reason: config.blockedReason ?? DEFAULT_BLOCKED_REASON,
      };
    }
    if (!installed) {
      return {
        ...base,
        auth_state: "missing",
        install_state: "not_installed",
        availability: "not_installed",
        unavailable_reason: `未找到 agy.exe；可在 ${this.configPath()} 配置 exe`,
      };
    }
    // BUG-A1-1：exe 在那儿只证明装了。登录/403 探测不到，就老实报
    // 「已安装、登录未知」，注册表再补上未验证；绝不 ready。可以试跑，带警告。
    return {
      ...base,
      auth_state: "unknown",
      install_state: "installed_unconfigured",
      availability: "not_configured",
      unavailable_reason: "已找到 agy 可执行文件，但登录状态探测不到（可能未登录或账号受限）；真实调用未验证",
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

  /** 注入 exePath > config.exe > %LOCALAPPDATA%\agy\bin\agy.exe。只拼路径，不执行。 */
  private resolveExe(config: Config): string {
    if (this.exePath !== undefined && this.exePath !== "") return this.exePath;
    if (config.exe !== null) return config.exe;
    const local = process.env["LOCALAPPDATA"] ?? join(this.homeDir, "AppData", "Local");
    return join(local, "agy", "bin", "agy.exe");
  }

  private async *produce(input: AdapterRunInput, state: RunState): AsyncGenerator<AdapterEvent> {
    if (state.aborted) throw abortError();

    const config = this.loadConfig();
    if (config.blocked) {
      throw new NxcError(ERROR_CODES.HARNESS_BLOCKED, config.blockedReason ?? DEFAULT_BLOCKED_REASON, APPEAL);
    }
    const exe = this.resolveExe(config);
    if (fileStat(exe)?.isFile() !== true) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        `未找到 agy.exe；可在 ${this.configPath()} 配置 exe`,
        "安装 agy 或在 config.json 填写 exe",
      );
    }
    const mode = input.permission_mode ?? config.mode ?? "accept-edits";
    if (!PERMISSION_MODES.includes(mode)) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        `antigravity 不支持模式 ${mode}（可用：accept-edits / plan / auto）`,
        "改用 accept-edits / plan / auto",
      );
    }
    if (input.effort !== null && !EFFORTS.includes(input.effort)) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        `antigravity 不支持 effort ${input.effort}（可用：${EFFORTS.join(" / ")}）`,
        "改用 none / low / medium / high / xhigh / max，或清空 effort",
      );
    }
    // C10：统一记忆走前缀。提示上限装不下注入+正文时当场报错，
    // 不悄悄截掉记忆再假装注入过。
    const memoryControl = input.memory_injection !== null && input.memory_injection !== undefined;
    const memoryText = memoryControl ? composeMemoryInjectionText(input.memory_injection!) : "";
    const promptText = memoryText === "" ? input.text : `${memoryText}\n\n---\n\n${input.text}`;
    if (promptText.length > PROMPT_LIMIT) {
      throw new NxcError(
        ERROR_CODES.HARNESS_EXEC_FAILED,
        memoryText === ""
          ? "提示词过长（>16000 字符），antigravity 适配器暂不支持"
          : `记忆注入（${memoryText.length} 字符）加正文超过 antigravity 的 16000 字符提示上限，这轮没启动——截掉记忆再跑等于假装注入过`,
        "缩短消息、拆分任务，或换一家没有这个上限的执行器",
      );
    }

    const cwd = this.resolveCwd(input);
    // 所有旗必须在 -p 之前，prompt 永远放最后。--model / --effort 放在 -p 后面会被吞掉。【读码】
    const args = [
      "--output-format",
      "stream-json",
      "--mode",
      mode,
      ...(input.model ? ["--model", input.model] : []),
      "--print-timeout",
      PRINT_TIMEOUT,
      ...(input.effort ? ["--effort", input.effort] : []),
      ...(input.harness_session_id ? ["--conversation", input.harness_session_id] : []),
      // C10：print 模式下 /learn 这类知识固化命令不展开（1.6.1 旗表）。
      // 这只堵显式固化，自动回忆和隔离都没有开关，状态如实封顶。
      ...(memoryControl ? ["--disable-slash-commands"] : []),
      "-p",
      promptText,
    ];

    let child: SpawnedProcess;
    try {
      child = this.spawnImpl(exe, args, {
        cwd,
        // A4：白名单组装。AG 没有已验的隔离方式，所以只有实例声明变量，没有 home 注入。
        env: assembleChildEnv({ injected: { ...(input.instance_run?.env ?? {}) } }),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      throw this.spawnFailure(error);
    }
    state.child = child;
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
          // 没隔离就是没隔离：agy 用自己的全局目录，我们管不着。
          isolation: { mechanism: "none", path: null, user_global_config_untouched: true },
        }),
        target_paths: ["argv:agy --disable-slash-commands -p <注入+正文>"],
        original_hash: null,
        generated_hash: sha256Hex(memoryText),
        global_config_touched: false,
        restore_action: { kind: "ephemeral", note: "仅启动参数；agy 全局目录我们没动，也隔离不了" },
      });
      if (warning !== null) yield manifestWarningEvent(warning);
    }

    const gate = new Gate();
    let abortWait: Promise<never> = new Promise(() => undefined);
    const stopOnAbort = (): Promise<never> => abortWait;
    const rawTail: string[] = [];
    let stderr = "";
    let sawSession: string | null = input.harness_session_id;
    let textN = 0;
    let reasoningN = 0;
    let toolN = 0;
    const usage: UsageAcc = {
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      reasoning_tokens: null,
      total_tokens: null,
    };
    let sawUsage = false;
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
        ["reasoning_tokens", ["reasoning_tokens", "thoughtTokens", "reasoningTokens"]],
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
      if (stepType === "agent_response" && typeof step["text_delta"] === "string") {
        queue.push({
          type: "item.text.delta",
          data: { item_id: `${input.turn_id}:text:${textN++}`, delta: step["text_delta"] },
        });
      } else if (stepType === "tool") {
        const callId = String(step["id"] ?? step["tool_id"] ?? step["call_id"] ?? toolN++);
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
        } else if (status === "DONE") {
          const rawError = step["error"];
          const errored = rawError !== undefined && rawError !== null && rawError !== "";
          queue.push({
            type: "item.tool_result",
            data: {
              item_id: `${input.turn_id}:tool:${callId}`,
              call_id: callId,
              status: errored ? "error" : "ok",
              output: step["output"] ?? null,
              error: errored ? errorText(rawError) || String(rawError) : null,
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
        queue.push({
          type: "item.reasoning.delta",
          data: { item_id: `${input.turn_id}:reasoning:${reasoningN++}`, delta },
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
        failure = new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, redact(clip(message, MESSAGE_LIMIT)), "检查 agy 登录态与网络");
        return;
      }
      // finish 类终止事件：成功不额外发；带 error 才算失败。【待真测】真实事件名。
      if (event === "finish" || event === "finished" || event === "done") {
        const message = errorText(record["error"]);
        if (message !== "") {
          failure = new NxcError(
            ERROR_CODES.HARNESS_EXEC_FAILED,
            redact(clip(message, MESSAGE_LIMIT)),
            "检查 agy 登录态与网络",
          );
        }
      }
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
      if (exitCode !== 0 || exitSignal !== null) {
        const tail = redact(clip(stderr || rawTail.join("\n"), STDERR_LIMIT));
        if (looksBlocked(`${stderr}\n${rawTail.join("\n")}`)) {
          throw new NxcError(
            ERROR_CODES.HARNESS_BLOCKED,
            `Antigravity 返回 403/被限制：${tail}`,
            APPEAL,
          );
        }
        const codeText = exitSignal !== null ? `信号 ${exitSignal}` : String(exitCode ?? "null");
        const detail = tail === "" ? "" : `：${tail}`;
        throw new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          `agy 退出码 ${codeText}${detail}`,
          "检查 agy 登录态与网络",
        );
      }
      if (sawUsage) {
        yield {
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
              final: true,
            },
          },
        };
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
        "未找到 agy.exe",
        "安装 agy 或在 config.json 填写 exe",
      );
    }
    const message = error instanceof Error ? error.message : "无法启动 agy";
    return new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, redact(clip(message, MESSAGE_LIMIT)), "检查 agy 配置");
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
}): SpawnedProcess & { killed: boolean } {
  const stdout = new Readable({ read() {} });
  const stderr = new Readable({ read() {} });
  const emitter = new EventEmitter();
  const stdin = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const proc: SpawnedProcess & { killed: boolean } = {
    stdout,
    stderr,
    stdin,
    pid: 4242,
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
