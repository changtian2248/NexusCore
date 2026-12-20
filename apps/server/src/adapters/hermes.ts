import { EventEmitter } from "node:events";
import type { SpawnOptions } from "node:child_process";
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
  trackRpcChild,
  type RpcMessage,
} from "./common/process.js";
import { classifiedError, clip, redact } from "./common/errors.js";
import { fakeChild } from "./common/fake.js";
import { removeTempFile, writeRestrictedTemp } from "./temp-files.js";
import { ensureHermesMemoryOff, HERMES_MANAGED_TOOLSETS } from "./hermes-memory.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";

const MESSAGE_LIMIT = 300;
const READY_TIMEOUT_MS = 30_000;
const RPC_TIMEOUT_MS = 30_000;
const RUN_TIMEOUT_MS = 30 * 60_000;

const GATEWAY_CAPABILITIES: HarnessDescriptor["capabilities"] = {
  streaming: true,
  // session.resume 在源码里存在（methods_session.py @method("session.resume")）。
  resume: true,
  cancel: true,
  models: true, // A5：chat --model / gateway model 都真传，目录空不等于不能选

  slots: false,
  profiles: false,
  // 审批/沙箱策略映射【待真测】，M2 不开放。
  permission_modes: [],
  // A2 探针的 chat 帮助文本给了全表（--reasoning），不再是待真测（A5 补）。
  // gateway 路径传同名 reasoning_effort，取值是否全同待真实调用。
  efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
};

const CHAT_CAPABILITIES: HarnessDescriptor["capabilities"] = {
  ...GATEWAY_CAPABILITIES,
  // A9：chat 走 --format stream-json，result 带 session_id，--resume
  // 在 chat 旗表里（A2 实测）。工具卡片仍待真实调用，不冒充。
  streaming: true,
  resume: true,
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
  /** 单次 RPC 等待上限（测试用短值验长静默不判死）。总时限另算。 */
  rpcTimeoutMs?: number;
  runTimeoutMs?: number;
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
  private readonly rpcTimeoutMs: number;
  private readonly runTimeoutMs: number;

  constructor(options: HermesOptions = {}) {
    this.platform = options.platform ?? osPlatform();
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
    this.runTimeoutMs = options.runTimeoutMs ?? RUN_TIMEOUT_MS;
    this.spawnImpl =
      options.spawnImpl ??
      ((command, args, spawnOptions) => realSpawn(command, args, spawnOptions) as HermesSpawned);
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
    const channel = probe.channel === "chat" ? localized(loc("chat（stream-json，工具卡片待真实调用）", "chat (stream-json; tool cards wait on a real call)")) : localized(loc("gateway（stdio JSON-RPC）", "gateway (stdio JSON-RPC)"));
    const where = probe.root && probe.home ? `root=${probe.root}, home=${probe.home}` : localized(loc("未配置 root/home", "root/home not configured"));
    return localized(loc(`Hermes ${channel} 驱动；${where}。协议按旧 runtime 源码只读核实，真实进程未拉起【待真测】。`, `Hermes ${channel} driver; ${where}. The protocol was checked read-only against the old runtime source, and no real process has been launched yet.`));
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
        localized(loc(`未配置 hermes；在 ${configPath} 写入 {"root":"<含 entry.py 与 _internal 的 runtime 目录>","home":"<隔离的 HERMES_HOME>","python":"<可选 python.exe>","channel":"gateway"|"chat"}`, `hermes isn't configured; write {"root":"<runtime directory with entry.py and _internal>","home":"<isolated HERMES_HOME>","python":"<optional python.exe>","channel":"gateway"|"chat"} into ${configPath}`)),
      );
    }
    if (fileStat(join(config.root, "entry.py"))?.isFile() !== true) {
      return missing(localized(loc(`hermes root 缺少 entry.py（${join(config.root, "entry.py")}）；检查 ${configPath} 的 root`, `The hermes root is missing entry.py (${join(config.root, "entry.py")}); check the root in ${configPath}`)));
    }
    const python = this.resolvePython(config);
    if (!python) {
      return missing(
        localized(loc(`未找到 python.exe；在 ${configPath} 填写 python，或放到 ${join(config.root, "python", "python.exe")}，或确保 PATH 上有 python.exe`, `python.exe wasn't found; set python in ${configPath}, put it at ${join(config.root, "python", "python.exe")}, or make sure python.exe is on PATH`)),
      );
    }
    const yaml = join(config.home, "config.yaml");
    const yamlStat = fileStat(yaml);
    const configured = yamlStat?.isFile() === true && yamlStat.size > 0;
    return {
      installed: true,
      reason: configured ? null : localized(loc(`未配置 HERMES_HOME（${yaml} 不存在）`, `HERMES_HOME isn't configured (${yaml} doesn't exist)`)),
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
      return { ...empty, invalid: localized(loc(`${file} 不是合法 JSON`, `${file} isn't valid JSON`)) };
    }
    const record = asRecord(parsed);
    if (!record) return { ...empty, invalid: localized(loc(`${file} 必须是对象`, `${file} must be an object`)) };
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
    return resolveWorkspace(input.workspace_path, () => {
      const dir = join(this.dataDirOf(), "workspaces", input.session_id);
      mkdirSync(dir, { recursive: true });
      return dir;
    }, fileStat);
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
        probe.reason ?? localized(loc("hermes 未安装", "hermes isn't installed")),
        localized(loc(`在 ${this.configPath()} 配置 root 与 home`, `Configure root and home in ${this.configPath()}`)),
      );
    }
    if (!probe.configured) {
      // 没有更贴切的码：不是登录态（HARNESS_NOT_LOGGED_IN），是隔离 home 缺 config.yaml。
      throw new NxcError(
        ERROR_CODES.HARNESS_EXEC_FAILED,
        probe.reason ?? localized(loc("hermes 未配置", "hermes isn't configured")),
        localized(loc(`在 ${probe.home ?? "<home>"}/config.yaml 放一份非空配置（只检查文件存在，不读内容）`, `Put a non-empty configuration in ${probe.home ?? "<home>"}/config.yaml (only the file's existence is checked, never its contents)`)),
      );
    }
    // A7：预设在 runtime 解析过——只读/逐动作问到不了这里（运行前
    // 就拒了），工作区预设带着「没有强制」的警告进来。裸调用显式给
    // 原生权限模式照样拒：它没有这个旗，吞掉就是假装有闸。
    const nativeMode = input.permission ? input.permission.legacy_native_mode : input.permission_mode;
    if (nativeMode !== null && nativeMode !== "") {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        localized(loc("Hermes 没有权限模式，NexusCore 没法替它强制", "Hermes has no permission modes, and NexusCore can't enforce them on its behalf")),
        localized(loc("改用权限预设（工作区预设能跑但没有强制；只读任务换一家）", "Use a permission preset (the workspace preset runs without enforcement; give read-only tasks to another executor)")),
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
      child = this.spawnImpl(command, args, childSpawnOptions(this.platform, options));
    } catch (error) {
      throw this.spawnFailure(error);
    }
    state.child = child;
    return child;
  }

  private spawnFailure(error: unknown): NxcError {
    return spawnFailureFor("hermes 的 python", error, `检查 ${this.configPath()} 的 python`);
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

    const diagnostics = new RunDiagnostics();
    const tracked = trackRpcChild(child, diagnostics);
    const channel = tracked.channel;
    let sawText = false;
    let lastNoticeAt = Date.now();

    const abortWait = new Promise<never>((_, reject) => {
      state.finishAbort = () => reject(abortError());
      if (state.aborted) reject(abortError());
    });
    void abortWait.catch(() => undefined);

    const deadline = Date.now() + (input.instance_run?.run_timeout_ms ?? this.runTimeoutMs);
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
      const waitUntil = Math.min(Date.now() + this.rpcTimeoutMs, deadline);
      for (;;) {
        if (state.aborted) throw abortError();
        if (Date.now() > deadline) {
          throw classifiedError({ harness: "hermes", exit_code: null, stdout: "", stderr: tracked.stderr(), timed_out: true }, "hermes 轮次超时（总时限到点）");
        }
        const left = waitUntil - Date.now();
        if (left <= 0) {
          throw classifiedError({ harness: "hermes", exit_code: null, stdout: "", stderr: tracked.stderr(), timed_out: true }, `hermes ${method} 超时（握手阶段）`);
        }
        const message = await take(left);
        if (message === null) {
          if (tracked.spawnError()) throw this.spawnFailure(tracked.spawnError());
          throw classifiedError(
            { harness: "hermes", exit_code: tracked.exitCode(), signal: tracked.signal(), stdout: diagnostics.rawTail.join("\n"), stderr: tracked.stderr() },
            `hermes ${method} 未返回响应（退出码 ${tracked.exitCode() ?? "null"}）：${redact(clip(tracked.stderr(), MESSAGE_LIMIT))}`,
          );
        }
        if (message.method === "non-json") continue; // 已进诊断
        if (message.id === id && (message.result !== undefined || message.error)) {
          if (message.error) {
            throw classifiedError(
              { harness: "hermes", exit_code: null, stdout: "", stderr: tracked.stderr(), message: message.error.message ?? "" },
              redact(clip(message.error.message || `hermes ${method} 失败`, MESSAGE_LIMIT)),
            );
          }
          return asRecord(message.result) ?? {};
        }
        const produced = this.consume(message, input.turn_id, state.sessionId, diagnostics);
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
      if (!tracked.exited()) killTree(child, this.platform);
    };

    try {
      const readyUntil = Math.min(Date.now() + READY_TIMEOUT_MS, deadline);
      for (;;) {
        if (state.aborted) throw abortError();
        const left = readyUntil - Date.now();
        if (left <= 0) {
          throw classifiedError({ harness: "hermes", exit_code: null, stdout: "", stderr: tracked.stderr(), timed_out: true }, "hermes gateway.ready 超时（检查 python、PYTHONPATH 与 HERMES_HOME）");
        }
        const message = await take(left);
        if (message === null) {
          if (tracked.spawnError()) throw this.spawnFailure(tracked.spawnError());
          throw classifiedError(
            { harness: "hermes", exit_code: tracked.exitCode(), signal: tracked.signal(), stdout: diagnostics.rawTail.join("\n"), stderr: tracked.stderr(), timed_out: !tracked.exited() },
            tracked.exited() ? `hermes 在 gateway.ready 前退出（退出码 ${tracked.exitCode() ?? "null"}）：${redact(clip(tracked.stderr(), MESSAGE_LIMIT))}` : "hermes gateway.ready 超时",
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
            localized(loc("hermes session.resume 没有返回 session_id", "hermes session.resume didn't return a session_id")),
            localized(loc("检查 HERMES_HOME 里的会话记录", "Check the session records in HERMES_HOME")),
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
            localized(loc("hermes session.create 没有返回 session_id", "hermes session.create didn't return a session_id")),
            localized(loc("检查 HERMES_HOME 配置与供应商连接", "Check the HERMES_HOME configuration and the provider connection")),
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
          throw classifiedError({ harness: "hermes", exit_code: null, stdout: "", stderr: tracked.stderr(), timed_out: true }, "hermes 轮次超时（总时限到点）");
        }
        const message = await take(Math.min(this.rpcTimeoutMs, deadline - Date.now()));
        if (message === null) {
          if (tracked.spawnError()) throw this.spawnFailure(tracked.spawnError());
          // BUG-A9-2：单次等待超时不是轮次结束。长思考、长工具都很
          // 常见，进程还活着就继续等，总时限才判失败。
          if (channel.isClosed || tracked.exited() || Date.now() > deadline) break;
          if (Date.now() - lastNoticeAt >= 60_000) {
            lastNoticeAt = Date.now();
            yield { type: "adapter.warning", data: { code: "HARNESS_STILL_RUNNING", message: "hermes 长时间没输出，进程还活着，继续等" } };
          }
          continue;
        }
        if (message.method === "non-json") continue; // 已进诊断
        const produced = this.consume(message, input.turn_id, state.sessionId, diagnostics);
        for (const event of produced.events) {
          if (event.type === "item.text.delta") sawText = true;
          yield event;
        }
        if (produced.completed) completed = true;
        if (produced.fatal) failure = produced.fatal;
      }
      const warning = diagnostics.warning("hermes");
      if (warning) yield warning;
      const failed = finalizeRun({
        harness: "hermes",
        outcome: tracked.outcome({ fatal: failure, timedOut: !completed && !failure && Date.now() > deadline, sawText }),
        diagnostics,
        sawTerminal: completed,
        spawnFailure: (e) => this.spawnFailure(e),
      });
      if (failed) throw failed;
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
    diagnostics: RunDiagnostics,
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
          fatal: classifiedError(
            { harness: "hermes", exit_code: 1, stdout: JSON.stringify(payload).slice(0, 800), stderr: "", message },
            redact(clip(message, MESSAGE_LIMIT)),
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
        fatal: classifiedError(
          { harness: "hermes", exit_code: 1, stdout: JSON.stringify(payload).slice(0, 800), stderr: "", message: detail },
          redact(clip(detail, MESSAGE_LIMIT)),
        ),
      };
    }

    if (!["gateway.ready", "session.info", "message.start", "status.update"].includes(type)) diagnostics.unknown(type || message.method || "?");
    return { events, completed: false, fatal: null };
  }

  private async *produceChat(
    input: AdapterRunInput,
    state: RunState,
    probe: Probe,
    cwd: string,
  ): AsyncGenerator<AdapterEvent> {
    // A2 实测把这条路搞清了：`chat --query-file <文件> --format stream-json`
    // 发 NDJSON 的 system/init 和带 session_id/tokens/error 的 result。
    // 以前 prompt 全进 argv（进程列表能读到）、输出是纯文本、退出码 0
    // 空输出也算成功。现在 prompt 走受限临时文件，事件走公共运行时。
    const promptFile = writeRestrictedTemp(this.dataDirOf(), "hermes-query.txt", input.text);
    const args = [
      join(probe.root!, "entry.py"),
      "chat",
      "--oneshot",
      "--query-file",
      promptFile,
      "--format",
      "stream-json",
      ...(input.harness_session_id ? ["--resume", input.harness_session_id] : []),
      ...(input.model ? ["--model", input.model] : []),
      ...(input.effort ? ["--reasoning", input.effort] : []),
      // C10：受管 chat 的工具集不含 memory/session_search（绕授权入口）。
      ...(input.memory_injection !== null && input.memory_injection !== undefined
        ? ["--toolsets", HERMES_MANAGED_TOOLSETS.join(",")]
        : []),
    ];
    let child: HermesSpawned;
    try {
      child = this.launch(probe.python!, args, {
        cwd,
        env: this.childEnv(probe.home!, probe.root!, input),
        stdio: ["ignore", "pipe", "pipe"],
      }, state);
    } catch (error) {
      removeTempFile(this.dataDirOf(), promptFile, "hermes query");
      throw error;
    }
    const diagnostics = new RunDiagnostics();
    let sawResult = false;
    let sawSession: string | null = input.harness_session_id;
    const abortWait = new Promise<never>((_, reject) => {
      state.finishAbort = () => reject(abortError());
      if (state.aborted) reject(abortError());
    });
    void abortWait.catch(() => undefined);
    try {
      const outcome = yield* runLineChild(
        child,
        {
          harness: "hermes",
          platform: this.platform,
          diagnostics,
          isAborted: () => state.aborted,
          abortWait,
          totalTimeoutMs: input.instance_run?.run_timeout_ms ?? this.runTimeoutMs,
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
          if (record["type"] === "system") {
            if (typeof record["session_id"] === "string" && record["session_id"] !== "" && record["session_id"] !== sawSession) {
              sawSession = record["session_id"];
              queue.push({ type: "harness.session", data: { harness_session_id: record["session_id"] } });
            }
            return queue;
          }
          if (record["type"] === "result") {
            if (typeof record["session_id"] === "string" && record["session_id"] !== "" && record["session_id"] !== sawSession) {
              sawSession = record["session_id"];
              queue.push({ type: "harness.session", data: { harness_session_id: record["session_id"] } });
            }
            const tokens = asRecord(record["tokens"]);
            if (tokens) {
              const usage: Usage = {
                input_tokens: numberOrNull(tokens["input"]),
                output_tokens: numberOrNull(tokens["output"]),
                cache_read_tokens: numberOrNull(tokens["cache_read"]),
                cache_write_tokens: numberOrNull(tokens["cache_write"]),
                reasoning_tokens: null,
                total_tokens: numberOrNull(tokens["total"]),
                source: "provider",
                final: true,
              };
              if ([usage.input_tokens, usage.output_tokens, usage.total_tokens].some((v) => v !== null && v > 0)) {
                queue.push({ type: "usage", data: { usage } });
              }
            }
            const errorText = typeof record["error"] === "string" ? record["error"] : "";
            const exitCode = typeof record["exit_code"] === "number" ? record["exit_code"] : null;
            if (errorText !== "" || (exitCode !== null && exitCode !== 0)) {
              return {
                events: queue,
                fatal: classifiedError(
                  { harness: "hermes", exit_code: exitCode ?? 1, stdout: trimmed, stderr: "", message: errorText },
                  redact(clip(errorText || `hermes exit_code ${exitCode}`, MESSAGE_LIMIT)),
                ),
              };
            }
            sawResult = true;
            if (typeof record["text"] === "string" && record["text"].trim() !== "") {
              queue.push({ type: "item.text.delta", data: { item_id: `${input.turn_id}:text:0`, delta: record["text"] } });
            }
            return queue;
          }
          // 工具/增量事件的真实形状待真实调用；认不出的先计数，不编映射。
          diagnostics.unknown(record["type"], trimmed);
          return queue;
        },
      );
      const warning = diagnostics.warning("hermes");
      if (warning) yield warning;
      const failed = finalizeRun({
        harness: "hermes",
        outcome,
        diagnostics,
        sawTerminal: sawResult,
        spawnFailure: (e) => this.spawnFailure(e),
      });
      if (failed) throw failed;
    } finally {
      state.settled = true;
      state.finishAbort = null;
      removeTempFile(this.dataDirOf(), promptFile, "hermes query");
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
