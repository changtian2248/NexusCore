import { EventEmitter } from "node:events";
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdirSync, readFileSync, statSync, type Stats } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { basename, join } from "node:path";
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
import {
  appendInjectionManifest,
  composeMemoryInjectionText,
  sha256Hex,
  type InjectionManifestEntry,
} from "../memory/harness-control.js";
import { assembleChildEnv } from "./child-env.js";
import { removeTempFile, writeRestrictedTemp } from "./temp-files.js";

const SIDECAR_NAME = "claude-sidecar-x86_64-pc-windows-msvc.exe";
const SHIM_NAME = "cc-haha.cmd";
const PROMPT_INLINE_LIMIT = 16_000;
const RAW_TAIL = 20;
const RAW_LINE_LIMIT = 500;
const RESULT_MESSAGE_LIMIT = 500;
const STDERR_LIMIT = 300;

export interface SpawnedProcess {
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
}

interface RunState {
  child: SpawnedProcess | null;
  promptFile: string | null;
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
  permission_modes: ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"],
  efforts: ["low", "medium", "high", "max", "auto"],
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

  constructor(options: CcHahaOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.ccHome = options.ccHome ?? join(this.homeDir, ".local", "share", "cc-haha-cli");
    this.platform = options.platform ?? osPlatform();
    this.spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => nodeSpawn(command, args, spawnOptions));
    this.isolatedConfigDir = options.isolatedConfigDir;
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
    const sidecar = join(this.ccHome, SIDECAR_NAME);
    const shim = join(this.homeDir, ".local", "bin", SHIM_NAME);
    const installed = fileStat(sidecar)?.isFile() === true || fileStat(shim)?.isFile() === true;
    const oauth = join(this.homeDir, ".claude", "cc-haha", "grok-oauth.json");
    const providers = join(this.homeDir, ".claude", "cc-haha", "providers.json");
    const configured = fileStat(oauth)?.isFile() === true || fileStat(providers)?.isFile() === true;

    let sizeNote = "";
    if (fileStat(sidecar)?.isFile() === true) {
      try {
        sizeNote = ` sidecar ${statSync(sidecar).size} 字节。`;
      } catch {
        sizeNote = "";
      }
    }

    // A1：装好又登录了也只是「已配置」，没真测过就是 unverified，ready 由注册表按矩阵推导。
    let availability: HarnessDescriptor["availability"] = "unverified";
    let reason: string | null = null;
    if (!installed) {
      availability = "not_installed";
      reason = "未找到 cc-haha sidecar 或 cc-haha.cmd";
    } else if (!configured) {
      availability = "not_configured";
      reason = "未发现 cc-haha 的登录/供应商配置";
    }

    return {
      id: "cc-haha",
      name: "cc-haha",
      description: `cc-haha sidecar 驱动；按规范不执行 --version，只读文件元数据。${sizeNote}`.trim(),
      installed,
      version: null,
      auth_state: configured ? "configured" : "missing",
      install_state: !installed ? "not_installed" : !configured ? "installed_unconfigured" : "configured",
      availability,
      unavailable_reason: reason,
      capabilities: CAPABILITIES,
      models: [{ id: "grok-4.7", label: "Grok 4.7（Grok 官方）", is_default: true }],
    };
  }

  run(input: AdapterRunInput): AdapterRun {
    const state: RunState = {
      child: null,
      promptFile: null,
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

  private command(): { command: string; prefix: string[] } | null {
    const sidecar = join(this.ccHome, SIDECAR_NAME);
    if (fileStat(sidecar)?.isFile() === true) {
      return { command: sidecar, prefix: ["cli", "--app-root", this.ccHome] };
    }
    const shim = join(this.homeDir, ".local", "bin", SHIM_NAME);
    if (fileStat(shim)?.isFile() === true) return { command: shim, prefix: [] };
    return null;
  }

  private async *produce(input: AdapterRunInput, state: RunState): AsyncGenerator<AdapterEvent> {
    if (state.aborted) throw abortError();

    const launched = this.command();
    if (!launched) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        "未找到 cc-haha sidecar 或 cc-haha.cmd",
        "安装 cc-haha 后再试",
      );
    }

    const cwd = this.resolveCwd(input);
    const memoryText = this.memoryTextOf(input);
    // 受管注入文本放在用户消息之前，用 --- 分隔；无注入时 prompt 与旧行为逐字节一致。
    const promptText = memoryText === "" ? input.text : `${memoryText}\n\n---\n\n${input.text}`;
    const prompt = this.placePrompt(promptText, state);
    const settings = this.placeRunSettings(input, state);
    const settingsPath = settings.path;

    // --resume 拼写待真测（手册第 6 节是 -r，规格写 --resume）。
    // 本机 cc-haha 激活供应商是 openai-official，单传 --model 不会切到 Grok 官方通道，
    // 所以额外注入一个临时 --settings（providerEnvOwner=grok-official，只引用 OAuth 文件路径，不含任何密钥值）。
    const args = [
      ...launched.prefix,
      ...(input.harness_session_id ? ["--resume", input.harness_session_id] : []),
      "-p",
      prompt,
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
      child = this.spawnImpl(launched.command, args, {
        cwd,
        env: assembleChildEnv({
          injected: {
            ...(input.instance_run?.env ?? {}),
            ...(isolated ? { CLAUDE_CONFIG_DIR: isolated } : {}),
          },
        }),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      this.cleanup(state);
      throw this.spawnFailure(error);
    }
    state.child = child;

    // manifest 只在 spawn 成功之后写；写失败不拖垮本轮。
    if (settings.control || isolated !== undefined) {
      try {
        appendInjectionManifest(this.dataDirOf(), this.manifestEntry(input, memoryText, settings, isolated));
      } catch {
        // 审计清单写失败不影响轮次。
      }
    }

    const gate = new Gate();
    let abortWait: Promise<never> = new Promise(() => undefined);
    const stopOnAbort = (): Promise<never> => abortWait;
    const rawTail: string[] = [];
    let stderr = "";
    let sawSession: string | null = input.harness_session_id;
    let sawSuccessResult = false;
    let textN = 0;
    let reasoningN = 0;
    let toolN = 0;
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
        nextText: () => textN++,
        nextReasoning: () => reasoningN++,
        nextTool: () => toolN++,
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
          tail === "" ? `cc-haha ${codeText}` : `cc-haha ${codeText}：${tail}`,
          "检查 cc-haha 登录状态与供应商连接",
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

  private mapRecord(
    record: Record<string, unknown>,
    turnId: string,
    counters: { nextText: () => number; nextReasoning: () => number; nextTool: () => number },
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
        fatal = new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          redact(clip(text, RESULT_MESSAGE_LIMIT)) || "cc-haha 返回错误",
          "检查 cc-haha 是否已登录/供应商是否可用",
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
    const injection = input.memory_injection ?? null;
    const control = settings.control;
    return {
      adapter: "cc-haha",
      adapter_version: null,
      profile: input.harness_profile ?? null,
      method: control
        ? memoryText === ""
          ? "managed_temp_settings"
          : "managed_temp_settings+prompt_prefix"
        : "managed_config_dir",
      target_paths: control ? [`tmp/${basename(settings.path)}（本轮结束即删除）`] : [],
      original_hash: null,
      generated_hash: settings.payloadHash === "" ? sha256Hex(isolated ?? "") : settings.payloadHash,
      injection_sha256: memoryText === "" ? null : sha256Hex(memoryText),
      template_sha256:
        injection === null || injection.instruction_template === ""
          ? null
          : sha256Hex(injection.instruction_template),
      index_sha256: injection === null || injection.index_text === "" ? null : sha256Hex(injection.index_text),
      disabled_switches: control
        ? ["autoMemoryEnabled=false", "autoDreamEnabled=false", "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1"]
        : [],
      isolation:
        isolated !== undefined
          ? { mechanism: "managed_config_dir", path: isolated, user_global_config_untouched: true }
          : { mechanism: "none", path: null, user_global_config_untouched: true },
      global_config_touched: false,
      restore_action: "ephemeral: 临时 settings 在轮次结束时删除；用户全局配置未改动",
      applied_at: new Date().toISOString(),
    };
  }

  private placePrompt(promptText: string, state: RunState): string {
    if (promptText.length <= PROMPT_INLINE_LIMIT) return promptText;
    const file = writeRestrictedTemp(this.dataDirOf(), "prompt.md", promptText);
    state.promptFile = file;
    return `@${file}`;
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
            "实例受管 settings.json 读不了",
            "去设置里重新应用这个实例的受管配置",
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
        "无法写入 cc-haha 临时设置文件",
        "检查数据目录是否可写",
      );
    }
    state.settingsFile = file;
    return { path: file, payloadHash: sha256Hex(content), control };
  }

  private cleanup(state: RunState): void {
    if (state.promptFile) removeTempFile(this.dataDirOf(), state.promptFile, "cc-haha prompt");
    state.promptFile = null;
    if (state.settingsFile) removeTempFile(this.dataDirOf(), state.settingsFile, "cc-haha settings");
    state.settingsFile = null;
  }

  private spawnFailure(error: unknown): NxcError {
    const code = asRecord(error)?.["code"];
    if (code === "ENOENT") {
      return new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        "未找到 cc-haha 可执行文件",
        "安装 cc-haha 后再试",
      );
    }
    const message = error instanceof Error ? error.message : "无法启动 cc-haha";
    return new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, redact(clip(message, RESULT_MESSAGE_LIMIT)), "检查 cc-haha 是否已安装");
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
  const proc: SpawnedProcess & { killed: boolean } = {
    stdout,
    stderr,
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
