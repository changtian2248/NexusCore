import { EventEmitter } from "node:events";
import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, type Stats } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { delimiter, join } from "node:path";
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
} from "../memory/harness-control.js";
import { assembleChildEnv } from "./child-env.js";
import { ensureHermesMemoryOff, HERMES_MANAGED_TOOLSETS } from "./hermes-memory.js";

const RAW_TAIL = 20;
const RAW_LINE_LIMIT = 500;
const MESSAGE_LIMIT = 300;
const STDERR_LIMIT = 300;
const READY_TIMEOUT_MS = 30_000;
const RPC_TIMEOUT_MS = 30_000;
const RUN_TIMEOUT_MS = 30 * 60_000;

const GATEWAY_CAPABILITIES: HarnessDescriptor["capabilities"] = {
  streaming: true,
  // session.resume 在源码里存在（methods_session.py @method("session.resume")）。
  resume: true,
  cancel: true,
  models: false,
  slots: false,
  profiles: false,
  // 审批/沙箱策略映射【待真测】，M2 不开放。
  permission_modes: [],
  // reasoning_effort 取值【待真测】，M2 不开放。
  efforts: [],
};

const CHAT_CAPABILITIES: HarnessDescriptor["capabilities"] = {
  ...GATEWAY_CAPABILITIES,
  streaming: false,
  resume: false,
};

export interface HermesSpawned {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  pid?: number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

export type HermesSpawnImpl = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => HermesSpawned;

export interface HermesOptions {
  /** NexusCore 数据目录：配置与默认工作目录都放这里。 */
  dataDir?: string;
  /** 用户 home。默认 os.homedir()。 */
  homeDir?: string;
  /** 注入环境，只用来扫 PATH 上的 python.exe。 */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  spawnImpl?: HermesSpawnImpl;
  /** 直接指定 python，跳过 config.python 与 <root>/python/python.exe。测试用。 */
  pythonPath?: string;
}

interface HermesConfig {
  root: string | null;
  home: string | null;
  python: string | null;
  channel: "gateway" | "chat";
  /** config.json 存在但解析失败，或 channel 不是已知值。 */
  invalid: string | null;
}

interface Probe {
  installed: boolean;
  reason: string | null;
  python: string | null;
  root: string | null;
  home: string | null;
  channel: "gateway" | "chat";
  configured: boolean;
}

interface RunState {
  child: HermesSpawned | null;
  aborted: boolean;
  settled: boolean;
  finishAbort: (() => void) | null;
  handshakeDone: boolean;
  sessionId: string | null;
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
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

/** 超时后自动清掉定时器，避免 race 结算后定时器继续占着事件循环。 */
function withTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => T | Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      Promise.resolve()
        .then(onTimeout)
        .then(resolve, reject);
    }, ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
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

interface RpcMessage {
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

/** 换行分隔 JSON-RPC 2.0。一行一个对象，不带 Content-Length（transport.py 的 StdioTransport）。 */
class RpcChannel {
  private readonly lines = new LineBuffer();
  private readonly queue: RpcMessage[] = [];
  private readonly gate = new Gate();
  private closed = false;

  constructor(stdout: Readable) {
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      for (const line of this.lines.push(chunk)) this.accept(line);
      this.gate.open();
    });
    stdout.on("end", () => {
      for (const line of this.lines.flush()) this.accept(line);
      this.closed = true;
      this.gate.open();
    });
  }

  markClosed(): void {
    this.closed = true;
    this.gate.open();
  }

  private accept(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.queue.push({ method: "non-json", params: { raw: clip(trimmed, RAW_LINE_LIMIT) } });
      return;
    }
    const record = asRecord(parsed);
    if (!record) return;
    const message: RpcMessage = {};
    if ("id" in record) message.id = record["id"];
    if (typeof record["method"] === "string") message.method = record["method"];
    const params = asRecord(record["params"]);
    if (params) message.params = params;
    if ("result" in record) message.result = record["result"];
    const error = asRecord(record["error"]);
    if (error) {
      const code = numberOrNull(error["code"]);
      message.error = {
        ...(code === null ? {} : { code }),
        message: String(error["message"] ?? ""),
      };
    }
    this.queue.push(message);
  }

  async next(timeoutMs: number, aborted: () => boolean): Promise<RpcMessage | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (aborted()) throw abortError();
      const message = this.queue.shift();
      if (message) return message;
      if (this.closed) return null;
      const left = deadline - Date.now();
      if (left <= 0) return null;
      await withTimeout(this.gate.wait(), Math.min(left, 250), () => undefined);
    }
  }
}

function killTree(child: HermesSpawned, platform: NodeJS.Platform): void {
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
      nodeSpawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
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

/** message.complete 失败态。源码里失败帧用 status:"error"（server.py _run_prompt_submit）。 */
function failedStatus(status: string): boolean {
  return status === "error" || status === "failed" || status === "failure";
}

export class HermesAdapter implements HarnessAdapter {
  readonly id = "hermes";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;

  private readonly platform: NodeJS.Platform;
  private readonly spawnImpl: HermesSpawnImpl;
  private readonly pythonPath: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly dataDirOf: () => string;

  constructor(options: HermesOptions = {}) {
    this.platform = options.platform ?? osPlatform();
    this.spawnImpl =
      options.spawnImpl ??
      ((command, args, spawnOptions) => nodeSpawn(command, args, spawnOptions) as unknown as HermesSpawned);
    this.pythonPath = options.pythonPath;
    this.env = options.env ?? process.env;
    const injected = options.dataDir;
    this.dataDirOf =
      injected !== undefined
        ? () => injected
        : () => process.env["NEXUSCORE_DATA_DIR"] || join(homedir(), ".nexuscore");
  }

  async describe(): Promise<HarnessDescriptor> {
    const probe = this.probe();
    // A1：已配置不等于验证过。
    let availability: HarnessDescriptor["availability"] = "unverified";
    if (!probe.installed) availability = "not_installed";
    else if (!probe.configured) availability = "not_configured";

    return {
      id: "hermes",
      name: "hermes",
      description: this.descriptionOf(probe),
      installed: probe.installed,
      // 绝不执行 --version。
      version: null,
      auth_state: probe.installed && probe.configured ? "configured" : "missing",
      install_state: !probe.installed ? "not_installed" : !probe.configured ? "installed_unconfigured" : "configured",
      availability,
      unavailable_reason: probe.installed && probe.configured ? null : probe.reason,
      capabilities: probe.channel === "chat" ? CHAT_CAPABILITIES : GATEWAY_CAPABILITIES,
      models: [],
    };
  }

  run(input: AdapterRunInput): AdapterRun {
    const state: RunState = {
      child: null,
      aborted: input.signal.aborted,
      settled: false,
      finishAbort: null,
      handshakeDone: false,
      sessionId: null,
    };

    const cancel = async (): Promise<void> => {
      if (state.aborted) {
        state.finishAbort?.();
        return;
      }
      state.aborted = true;
      if (state.handshakeDone && state.sessionId) {
        this.interrupt(state);
      }
      if (state.child) killTree(state.child, this.platform);
      state.finishAbort?.();
    };

    if (!input.signal.aborted) {
      input.signal.addEventListener("abort", () => void cancel(), { once: true });
    }

    return { events: this.produce(input, state), cancel };
  }

  private descriptionOf(probe: Probe): string {
    const channel = probe.channel === "chat" ? "chat（无流式、无工具卡片）" : "gateway（stdio JSON-RPC）";
    const where = probe.root && probe.home ? `root=${probe.root}，home=${probe.home}` : "未配置 root/home";
    return `Hermes ${channel} 驱动；${where}。协议按旧 runtime 源码只读核实，真实进程未拉起【待真测】。`;
  }

  /** 只 stat 文件，绝不执行进程、绝不读 config.yaml 内容。 */
  private probe(): Probe {
    const config = this.readConfig();
    const channel = config.channel;
    const configPath = this.configPath();
    const missing = (reason: string): Probe => ({
      installed: false,
      reason,
      python: null,
      root: config.root,
      home: config.home,
      channel,
      configured: false,
    });

    if (config.invalid) return missing(config.invalid);
    if (!config.root || !config.home) {
      return missing(
        `未配置 hermes；在 ${configPath} 写入 {"root":"<含 entry.py 与 _internal 的 runtime 目录>","home":"<隔离的 HERMES_HOME>","python":"<可选 python.exe>","channel":"gateway"|"chat"}`,
      );
    }
    if (fileStat(join(config.root, "entry.py"))?.isFile() !== true) {
      return missing(`hermes root 缺少 entry.py（${join(config.root, "entry.py")}）；检查 ${configPath} 的 root`);
    }
    const python = this.resolvePython(config);
    if (!python) {
      return missing(
        `未找到 python.exe；在 ${configPath} 填写 python，或放到 ${join(config.root, "python", "python.exe")}，或确保 PATH 上有 python.exe`,
      );
    }
    const yaml = join(config.home, "config.yaml");
    const yamlStat = fileStat(yaml);
    const configured = yamlStat?.isFile() === true && yamlStat.size > 0;
    return {
      installed: true,
      reason: configured ? null : `未配置 HERMES_HOME（${yaml} 不存在）`,
      python,
      root: config.root,
      home: config.home,
      channel,
      configured,
    };
  }

  private configPath(): string {
    return join(this.dataDirOf(), "harness", "hermes", "config.json");
  }

  private readConfig(): HermesConfig {
    const empty: HermesConfig = { root: null, home: null, python: null, channel: "gateway", invalid: null };
    const file = this.configPath();
    if (!existsSync(file)) return empty;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return { ...empty, invalid: `${file} 不是合法 JSON` };
    }
    const record = asRecord(parsed);
    if (!record) return { ...empty, invalid: `${file} 必须是对象` };
    const text = (key: string): string | null => {
      const value = record[key];
      return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
    };
    const channelRaw = text("channel");
    if (channelRaw !== null && channelRaw !== "gateway" && channelRaw !== "chat") {
      return { ...empty, invalid: `${file} 的 channel 只能是 "gateway" 或 "chat"` };
    }
    return {
      root: text("root"),
      home: text("home"),
      python: text("python"),
      channel: channelRaw === "chat" ? "chat" : "gateway",
      invalid: null,
    };
  }

  /** config.python → <root>/python/python.exe → PATH 上的 python.exe。只 stat。 */
  private resolvePython(config: HermesConfig): string | null {
    if (this.pythonPath !== undefined) {
      return fileStat(this.pythonPath)?.isFile() === true ? this.pythonPath : null;
    }
    if (config.python) {
      return fileStat(config.python)?.isFile() === true ? config.python : null;
    }
    if (config.root) {
      const bundled = join(config.root, "python", "python.exe");
      if (fileStat(bundled)?.isFile() === true) return bundled;
    }
    const pathValue = this.env["PATH"] ?? "";
    for (const dir of pathValue.split(delimiter)) {
      if (dir.trim() === "") continue;
      const candidate = join(dir, "python.exe");
      if (fileStat(candidate)?.isFile() === true) return candidate;
    }
    return null;
  }

  private resolveCwd(input: AdapterRunInput): string {
    if (input.workspace_path !== null && input.workspace_path !== "") {
      const stat = fileStat(input.workspace_path);
      if (stat?.isDirectory() !== true) {
        throw new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          `工作目录不存在：${input.workspace_path}`,
          "检查会话的工作目录",
        );
      }
      return input.workspace_path;
    }
    const dir = join(this.dataDirOf(), "workspaces", input.session_id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private childEnv(home: string, root: string, input?: AdapterRunInput): NodeJS.ProcessEnv {
    // A4：白名单组装，服务端的 PYTHONPATH 也不再继承——那是注入开关，
    // Hermes 需要的路径只有它自己安装根下的这两条。
    const pythonPath = [join(root, "_internal"), root].join(delimiter);
    return assembleChildEnv({
      base: this.env,
      injected: {
        ...(input?.instance_run?.env ?? {}),
        HERMES_HOME: home,
        PYTHONPATH: pythonPath,
        HERMES_NO_UPDATE_CHECK: "1",
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        PYTHONUNBUFFERED: "1",
      },
    });
  }

  private async *produce(input: AdapterRunInput, state: RunState): AsyncGenerator<AdapterEvent> {
    if (state.aborted) throw abortError();
    const probe = this.probe();
    if (!probe.installed) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        probe.reason ?? "hermes 未安装",
        `在 ${this.configPath()} 配置 root 与 home`,
      );
    }
    if (!probe.configured) {
      // 没有更贴切的码：不是登录态（HARNESS_NOT_LOGGED_IN），是隔离 home 缺 config.yaml。
      throw new NxcError(
        ERROR_CODES.HARNESS_EXEC_FAILED,
        probe.reason ?? "hermes 未配置",
        `在 ${probe.home ?? "<home>"}/config.yaml 放一份非空配置（只检查文件存在，不读内容）`,
      );
    }
    if (input.permission_mode !== null && input.permission_mode !== "") {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        "hermes 适配器暂不支持权限模式",
        "清空权限模式后重试",
      );
    }

    const cwd = this.resolveCwd(input);
    // C10：受管回合先把原生记忆关掉再注入。以前这家完全没人管——
    // MEMORY.md/USER.md 在 HERMES_HOME 里照常双写，注入也根本没进去。
    let effective = input;
    if (input.memory_injection !== null && input.memory_injection !== undefined) {
      const overlay = ensureHermesMemoryOff(this.dataDirOf(), probe.home!);
      const memoryText = composeMemoryInjectionText(input.memory_injection);
      const { warning } = recordInjection(this.dataDirOf(), {
        ...manifestBase({
          adapter: "hermes",
          profile: input.harness_profile ?? null,
          sessionId: input.session_id,
          method: `managed_config_overlay+prompt_prefix(${probe.channel})`,
          injection: input.memory_injection,
          injectionText: memoryText,
          disabledSwitches: [
            "config.yaml memory.memory_enabled=false",
            "config.yaml memory.user_profile_enabled=false",
            "config.yaml memory.nudge_interval=0",
            ...(probe.channel === "chat" ? ["--toolsets 不含 memory/session_search"] : []),
          ],
          isolation: { mechanism: "managed_home", path: probe.home!, user_global_config_untouched: true },
        }),
        target_paths: [overlay.path],
        original_hash: overlay.originalHash,
        generated_hash: overlay.generatedHash,
        global_config_touched: false,
        restore_action: overlay.restoreAction,
      });
      if (warning !== null) yield manifestWarningEvent(warning);
      if (probe.channel === "gateway") {
        // 说实话：gateway 没有每轮工具裁剪入口，session_search 还在。
        yield {
          type: "adapter.warning",
          data: {
            code: "MEMORY_SESSION_SEARCH_OPEN",
            message:
              "Hermes 原生记忆已关，但 gateway 通道裁不掉 session_search 工具，模型理论上还能搜旧会话。这家因此只是有限接入。",
          },
        };
      }
      if (memoryText !== "") effective = { ...input, text: `${memoryText}\n\n---\n\n${input.text}` };
    }
    if (probe.channel === "chat") {
      yield* this.produceChat(effective, state, probe, cwd);
      return;
    }
    yield* this.produceGateway(effective, state, probe, cwd);
  }

  private launch(
    command: string,
    args: string[],
    options: SpawnOptions,
    state: RunState,
  ): HermesSpawned {
    let child: HermesSpawned;
    try {
      child = this.spawnImpl(command, args, options);
    } catch (error) {
      throw this.spawnFailure(error);
    }
    state.child = child;
    return child;
  }

  private spawnFailure(error: unknown): NxcError {
    const errno = (error as NodeJS.ErrnoException | null)?.code;
    if (errno === "ENOENT") {
      return new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        "hermes 的 python 不存在",
        `检查 ${this.configPath()} 的 python`,
      );
    }
    const message = error instanceof Error ? error.message : "启动失败";
    return new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, redact(clip(message, MESSAGE_LIMIT)), "检查 hermes 配置");
  }

  private async *produceGateway(
    input: AdapterRunInput,
    state: RunState,
    probe: Probe,
    cwd: string,
  ): AsyncGenerator<AdapterEvent> {
    const child = this.launch(
      probe.python!,
      ["-m", "tui_gateway.entry"],
      {
        cwd,
        env: this.childEnv(probe.home!, probe.root!, input),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
      state,
    );

    const rawTail: string[] = [];
    let stderr = "";
    let exitCode: number | null = null;
    let spawnError: Error | null = null;
    let exited = false;

    const stdout = child.stdout ?? Readable.from([]);
    const stderrStream = child.stderr ?? Readable.from([]);
    const channel = new RpcChannel(stdout);
    stderrStream.setEncoding("utf8");
    stderrStream.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > STDERR_LIMIT * 8) stderr = stderr.slice(-STDERR_LIMIT * 4);
    });
    child.once("error", (error) => {
      spawnError = error;
      exited = true;
      channel.markClosed();
    });
    child.once("exit", (code) => {
      exitCode = code;
      exited = true;
      channel.markClosed();
    });

    const abortWait = new Promise<never>((_, reject) => {
      state.finishAbort = () => reject(abortError());
      if (state.aborted) reject(abortError());
    });

    const deadline = Date.now() + RUN_TIMEOUT_MS;
    let nextId = 1;
    let completed = false;
    let failure: NxcError | null = null;
    const queued: AdapterEvent[] = [];

    const send = (payload: Record<string, unknown>): void => {
      const stdin = child.stdin;
      if (!stdin) return;
      try {
        stdin.write(`${JSON.stringify(payload)}\n`);
      } catch {
        // 管道已断，等退出路径报错
      }
    };

    const take = async (timeoutMs: number): Promise<RpcMessage | null> => {
      if (state.aborted) throw abortError();
      const left = Math.min(timeoutMs, deadline - Date.now());
      if (left <= 0) return null;
      // abort 必须赢过「超时返回 null」，否则取消会变成未处理的拒绝。
      const timed = new Promise<RpcMessage | null>((resolve, reject) => {
        channel.next(left, () => state.aborted).then(resolve, reject);
        abortWait.catch((error: unknown) => reject(error));
      });
      return await timed;
    };

    const request = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const id = nextId;
      nextId += 1;
      send({ jsonrpc: "2.0", id, method, params });
      const waitUntil = Math.min(Date.now() + RPC_TIMEOUT_MS, deadline);
      for (;;) {
        if (state.aborted) throw abortError();
        if (Date.now() > deadline) {
          throw new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, "hermes 轮次超时", "检查 HERMES_HOME 配置与供应商连接");
        }
        const left = waitUntil - Date.now();
        if (left <= 0) {
          throw new NxcError(
            ERROR_CODES.HARNESS_EXEC_FAILED,
            `hermes ${method} 超时`,
            "检查 HERMES_HOME 配置与供应商连接",
          );
        }
        const message = await take(left);
        if (message === null) {
          if (spawnError) throw this.spawnFailure(spawnError);
          if (exited) {
            const tail = redact(clip(stderr || rawTail.join("\n"), MESSAGE_LIMIT));
            throw new NxcError(
              ERROR_CODES.HARNESS_EXEC_FAILED,
              `hermes 退出码 ${exitCode ?? "null"}：${tail || `${method} 未返回响应`}`,
              "检查 HERMES_HOME 配置与供应商连接",
            );
          }
          throw new NxcError(
            ERROR_CODES.HARNESS_EXEC_FAILED,
            `hermes ${method} 未返回响应`,
            "检查 HERMES_HOME 配置与供应商连接",
          );
        }
        if (message.method === "non-json") {
          rawTail.push(String(message.params?.["raw"] ?? ""));
          if (rawTail.length > RAW_TAIL) rawTail.shift();
          continue;
        }
        if (message.id === id && (message.result !== undefined || message.error)) {
          if (message.error) {
            throw new NxcError(
              ERROR_CODES.HARNESS_EXEC_FAILED,
              redact(clip(message.error.message || `hermes ${method} 失败`, MESSAGE_LIMIT)),
              "检查 HERMES_HOME 配置与供应商连接",
            );
          }
          return asRecord(message.result) ?? {};
        }
        const produced = this.consume(message, input.turn_id, state.sessionId);
        queued.push(...produced.events);
        if (produced.completed) completed = true;
        if (produced.fatal) failure = produced.fatal;
        if (failure) throw failure;
      }
    };

    const stop = (): void => {
      state.settled = true;
      try {
        child.stdin?.end();
      } catch {
        // 管道可能已经断了
      }
      if (!exited) killTree(child, this.platform);
    };

    try {
      const readyUntil = Math.min(Date.now() + READY_TIMEOUT_MS, deadline);
      for (;;) {
        if (state.aborted) throw abortError();
        const left = readyUntil - Date.now();
        if (left <= 0) {
          throw new NxcError(
            ERROR_CODES.HARNESS_EXEC_FAILED,
            "hermes gateway.ready 超时",
            "检查 python、PYTHONPATH 与 HERMES_HOME",
          );
        }
        const message = await take(left);
        if (message === null) {
          if (spawnError) throw this.spawnFailure(spawnError);
          throw new NxcError(
            ERROR_CODES.HARNESS_EXEC_FAILED,
            exited ? `hermes 在 gateway.ready 前退出（退出码 ${exitCode ?? "null"}）` : "hermes gateway.ready 超时",
            "检查 python、PYTHONPATH 与 HERMES_HOME",
          );
        }
        if (this.eventType(message) === "gateway.ready") {
          state.handshakeDone = true;
          break;
        }
      }

      const resume = input.harness_session_id !== null && input.harness_session_id !== "";
      if (resume) {
        const resumed = await request("session.resume", { session_id: input.harness_session_id });
        const sid = typeof resumed["session_id"] === "string" ? resumed["session_id"] : "";
        if (sid === "") {
          throw new NxcError(
            ERROR_CODES.HARNESS_EXEC_FAILED,
            "hermes session.resume 没有返回 session_id",
            "检查 HERMES_HOME 里的会话记录",
          );
        }
        state.sessionId = sid;
      } else {
        // model / reasoning_effort 源码确实收（methods_session.py session.create）。
        // 取值【待真测】，非空才传，空则沿用 HERMES_HOME 的默认。
        const created = await request("session.create", {
          cwd,
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { reasoning_effort: input.effort } : {}),
        });
        const sid = typeof created["session_id"] === "string" ? created["session_id"] : "";
        if (sid === "") {
          throw new NxcError(
            ERROR_CODES.HARNESS_EXEC_FAILED,
            "hermes session.create 没有返回 session_id",
            "检查 HERMES_HOME 配置与供应商连接",
          );
        }
        state.sessionId = sid;
      }
      yield { type: "harness.session", data: { harness_session_id: state.sessionId } };
      for (const event of queued.splice(0)) yield event;

      await request("prompt.submit", {
        session_id: state.sessionId,
        text: input.text,
        client_message_id: input.turn_id,
      });
      for (const event of queued.splice(0)) yield event;

      while (!completed && !failure) {
        if (state.aborted) throw abortError();
        if (Date.now() > deadline) {
          throw new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, "hermes 轮次超时", "检查 HERMES_HOME 配置与供应商连接");
        }
        const message = await take(Math.min(RPC_TIMEOUT_MS, deadline - Date.now()));
        if (message === null) {
          if (spawnError) throw this.spawnFailure(spawnError);
          break;
        }
        if (message.method === "non-json") {
          rawTail.push(String(message.params?.["raw"] ?? ""));
          if (rawTail.length > RAW_TAIL) rawTail.shift();
          continue;
        }
        const produced = this.consume(message, input.turn_id, state.sessionId);
        for (const event of produced.events) yield event;
        if (produced.completed) completed = true;
        if (produced.fatal) failure = produced.fatal;
      }
      if (failure) throw failure;

      if (!completed) {
        const tail = redact(clip(stderr || rawTail.join("\n"), MESSAGE_LIMIT));
        throw new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          `hermes 退出码 ${exitCode ?? "null"}：${tail || "没有 message.complete"}`,
          "检查 HERMES_HOME 配置与供应商连接",
        );
      }
    } catch (error) {
      stop();
      if (state.aborted || (error instanceof Error && error.name === "AbortError")) throw abortError();
      throw error;
    }
    stop();
  }

  /** 取消时发 session.interrupt（源码 methods_session.py）。进程随后仍按 PID 结束。 */
  private interrupt(state: RunState): void {
    const stdin = state.child?.stdin;
    if (!stdin || !state.sessionId) return;
    try {
      stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 9001,
          method: "session.interrupt",
          params: { session_id: state.sessionId },
        })}\n`,
      );
    } catch {
      // 管道已断，照样杀进程
    }
  }

  private eventType(message: RpcMessage): string | null {
    if (message.method !== "event") return null;
    const type = message.params?.["type"];
    return typeof type === "string" ? type : null;
  }

  /** 只翻译当前会话的事件。gateway.ready 没有 session_id，其余事件必须对上。 */
  private consume(
    message: RpcMessage,
    turnId: string,
    sessionId: string | null,
  ): { events: AdapterEvent[]; completed: boolean; fatal: NxcError | null } {
    const events: AdapterEvent[] = [];
    if (message.method !== "event" || !message.params) return { events, completed: false, fatal: null };
    const type = typeof message.params["type"] === "string" ? message.params["type"] : "";
    const payload = asRecord(message.params["payload"]) ?? {};
    const frameSession = message.params["session_id"];
    if (sessionId !== null && typeof frameSession === "string" && frameSession !== "" && frameSession !== sessionId) {
      return { events, completed: false, fatal: null };
    }

    if (type === "message.delta" || type === "reasoning.delta" || type === "thinking.delta") {
      const delta = typeof payload["text"] === "string" ? payload["text"] : "";
      if (delta === "") return { events, completed: false, fatal: null };
      const reasoning = type !== "message.delta";
      events.push({
        type: reasoning ? "item.reasoning.delta" : "item.text.delta",
        data: { item_id: `${turnId}:${reasoning ? "reasoning" : "text"}:0`, delta },
      });
      return { events, completed: false, fatal: null };
    }

    if (type === "tool.start") {
      const callId = textOf(payload["tool_id"] || payload["call_id"]) || "0";
      events.push({
        type: "item.tool_call",
        data: {
          item_id: `${turnId}:tool:${callId}`,
          call_id: callId,
          tool: textOf(payload["name"] || payload["tool"]) || "tool",
          input: payload["args"] ?? payload["arguments"] ?? {},
        },
      });
      return { events, completed: false, fatal: null };
    }

    if (type === "tool.complete") {
      const callId = textOf(payload["tool_id"] || payload["call_id"]) || "0";
      const status = typeof payload["status"] === "string" ? payload["status"] : "";
      const failed = failedStatus(status) || payload["is_error"] === true;
      const output = payload["result"] ?? payload["output"] ?? null;
      events.push({
        type: "item.tool_result",
        data: {
          item_id: `${turnId}:tool:${callId}`,
          call_id: callId,
          status: failed ? "error" : "ok",
          output: failed ? null : output,
          error: failed ? redact(clip(textOf(payload["error"] ?? output), MESSAGE_LIMIT)) : null,
        },
      });
      return { events, completed: false, fatal: null };
    }

    if (type === "message.complete") {
      const status = typeof payload["status"] === "string" ? payload["status"] : "complete";
      const usage = usageFrom(payload["usage"]);
      if (usage) events.push({ type: "usage", data: { usage } });
      if (failedStatus(status)) {
        const message = textOf(payload["error"] || payload["text"]) || "hermes 轮次失败";
        return {
          events,
          completed: false,
          fatal: new NxcError(
            ERROR_CODES.HARNESS_EXEC_FAILED,
            redact(clip(message, MESSAGE_LIMIT)),
            "检查 HERMES_HOME 配置与供应商连接",
          ),
        };
      }
      return { events, completed: true, fatal: null };
    }

    if (type === "error") {
      const detail = textOf(payload["message"] || payload["text"] || message.params["message"]) || "hermes 报错";
      return {
        events,
        completed: false,
        fatal: new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          redact(clip(detail, MESSAGE_LIMIT)),
          "检查 HERMES_HOME 配置与供应商连接",
        ),
      };
    }

    return { events, completed: false, fatal: null };
  }

  private async *produceChat(
    input: AdapterRunInput,
    state: RunState,
    probe: Probe,
    cwd: string,
  ): AsyncGenerator<AdapterEvent> {
    if (input.harness_session_id !== null && input.harness_session_id !== "") {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        "hermes chat 通道不支持续接",
        "改用 channel:\"gateway\"",
      );
    }
    // entry.py 把参数原样交给 hermes_cli.main。旗来自 hermes_cli/_parser.py 的 chat 子命令。
    const args = [join(probe.root!, "entry.py"), "chat", "--oneshot", "-q", input.text];
    // C10：受管 chat 的工具集不含 memory/session_search（绕授权入口）。
    if (input.memory_injection !== null && input.memory_injection !== undefined) {
      args.push("--toolsets", HERMES_MANAGED_TOOLSETS.join(","));
    }
    if (input.model) args.push("--model", input.model);
    if (input.effort) args.push("--reasoning", input.effort);

    const child = this.launch(probe.python!, args, {
      cwd,
      env: this.childEnv(probe.home!, probe.root!, input),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }, state);

    let stdout = "";
    let stderr = "";
    let exitCode: number | null = null;
    let spawnError: Error | null = null;

    const out = child.stdout ?? Readable.from([]);
    const err = child.stderr ?? Readable.from([]);
    out.setEncoding("utf8");
    err.setEncoding("utf8");
    const stdoutDone = new Promise<void>((resolve) => {
      out.on("data", (chunk: string) => {
        stdout += chunk;
      });
      out.on("end", resolve);
    });
    const stderrDone = new Promise<void>((resolve) => {
      err.on("data", (chunk: string) => {
        stderr += chunk;
        if (stderr.length > STDERR_LIMIT * 8) stderr = stderr.slice(-STDERR_LIMIT * 4);
      });
      err.on("end", resolve);
    });

    const done = (async (): Promise<void> => {
      await new Promise<void>((resolve) => {
        child.once("error", (error) => {
          spawnError = error;
          resolve();
        });
        child.once("exit", (code) => {
          exitCode = code;
          resolve();
        });
      });
      // exit 可能先于最后一块 stdout 到达，等流关闭再读，最多等 1 秒。
      await withTimeout(Promise.all([stdoutDone, stderrDone]), 1000, () => undefined);
    })();

    const abortWait = new Promise<never>((_, reject) => {
      state.finishAbort = () => reject(abortError());
      if (state.aborted) reject(abortError());
    });

    try {
      await withTimeout(Promise.race([done, abortWait]), RUN_TIMEOUT_MS, () => {
        throw new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, "hermes 轮次超时", "检查 HERMES_HOME 配置");
      });
    } catch (error) {
      if (!state.settled && state.child) killTree(state.child, this.platform);
      if (state.aborted || (error instanceof Error && error.name === "AbortError")) throw abortError();
      throw error;
    } finally {
      state.settled = true;
    }

    if (spawnError) throw this.spawnFailure(spawnError);
    if (exitCode !== 0 && exitCode !== null) {
      throw new NxcError(
        ERROR_CODES.HARNESS_EXEC_FAILED,
        `hermes 退出码 ${exitCode}：${redact(clip(stderr || stdout, MESSAGE_LIMIT))}`,
        "检查 HERMES_HOME 配置与供应商连接",
      );
    }
    const text = stdout.trim();
    if (text !== "") {
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:text:0`, delta: text } };
    }
  }
}

/** message.complete.usage。字段名按 server.py _get_usage 与 harness_runner._finish 核实。 */
function usageFrom(value: unknown): Usage | null {
  const usage = asRecord(value);
  if (!usage) return null;
  const input = numberOrNull(usage["input_tokens"]);
  const output = numberOrNull(usage["output_tokens"]);
  const cacheRead = numberOrNull(usage["cache_read_tokens"] ?? usage["cache_read_input_tokens"]);
  const cacheWrite = numberOrNull(usage["cache_write_tokens"] ?? usage["cache_creation_input_tokens"]);
  const reasoning = numberOrNull(usage["reasoning_tokens"]);
  const total = numberOrNull(usage["total_tokens"]);
  if ([input, output, cacheRead, cacheWrite, reasoning, total].every((part) => part === null)) return null;
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    reasoning_tokens: reasoning,
    total_tokens: total,
    source: "provider",
    final: true,
  };
}

interface FixtureStep {
  /** 收到这个方法才应答。缺省时任何方法都用它。 */
  method?: string;
  result?: Record<string, unknown>;
  error?: { code?: number; message: string };
  /** 应答之后按序推送的 event 通知。 */
  events?: Record<string, unknown>[];
}

/**
 * 测试用假网关。脚本描述「收到某方法回什么、随后推哪些通知」。
 * 不在脚本里的方法回空 result。gateway.ready 在进程起来后立刻推。
 */
export function fakeGateway(options: {
  script?: FixtureStep[];
  /** 起来就推 gateway.ready。默认 true。 */
  ready?: boolean;
  readyPayload?: Record<string, unknown>;
  stderr?: string;
  exitCode?: number;
  /** 收到某个方法后不再应答，用来测取消。 */
  hangOn?: string;
  /** 收到 session.interrupt 时才退出。 */
  exitOnInterrupt?: boolean;
  spawnError?: NodeJS.ErrnoException;
}): HermesSpawned & { killed: boolean; sent: string[] } {
  const stdout = new Readable({ read() {} });
  const stderr = new Readable({ read() {} });
  const sent: string[] = [];
  const emitter = new EventEmitter();
  let buffer = "";
  const script = [...(options.script ?? [])];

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
    final(callback) {
      // 适配器读完终态后关 stdin。正常轮次在这里退出；指定了 exitCode 的失败轮次已经退过了。
      if (options.exitCode === undefined && !options.exitOnInterrupt) finish(0);
      callback();
    },
  });

  const proc: HermesSpawned & { killed: boolean; sent: string[] } = {
    stdin,
    stdout,
    stderr,
    pid: 4748,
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

  let finished = false;

  const push = (payload: Record<string, unknown>): void => {
    if (finished) return;
    stdout.push(`${JSON.stringify(payload)}\n`);
  };

  const finish = (code: number): void => {
    if (finished) return;
    finished = true;
    queueMicrotask(() => {
      stdout.push(null);
      emitter.emit("exit", code, null);
    });
  };

  const handle = (line: string): void => {
    sent.push(line);
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    if (!parsed || typeof parsed["method"] !== "string") return;
    const method = parsed["method"];
    if (method === "session.interrupt") {
      if (parsed["id"] !== undefined) push({ jsonrpc: "2.0", id: parsed["id"], result: { status: "interrupted" } });
      if (options.exitOnInterrupt) finish(0);
      return;
    }
    if (options.hangOn === method) return;
    const index = script.findIndex((step) => step.method === undefined || step.method === method);
    const step = index >= 0 ? script.splice(index, 1)[0] : undefined;
    if (parsed["id"] !== undefined) {
      if (step?.error) push({ jsonrpc: "2.0", id: parsed["id"], error: step.error });
      else push({ jsonrpc: "2.0", id: parsed["id"], result: step?.result ?? {} });
    }
    for (const event of step?.events ?? []) push(event);
    if (script.length === 0 && index >= 0 && options.exitCode !== undefined) {
      // 先让应答排进队列，再退出，避免响应和退出码抢同一拍。
      queueMicrotask(() => finish(options.exitCode ?? 1));
    }
  };

  queueMicrotask(() => {
    if (options.spawnError) {
      emitter.emit("error", options.spawnError);
      return;
    }
    if (options.stderr) stderr.push(options.stderr);
    stderr.push(null);
    if (options.ready !== false) {
      push({
        jsonrpc: "2.0",
        method: "event",
        params: { type: "gateway.ready", payload: options.readyPayload ?? { skin: "default" } },
      });
    }
  });

  return proc;
}
