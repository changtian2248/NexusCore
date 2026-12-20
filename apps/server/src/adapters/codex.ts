import { EventEmitter } from "node:events";
import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, type Stats } from "node:fs";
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
import { checkNpmPackage, readSlots, type SlotRecord } from "../install/slots.js";

const RAW_TAIL = 20;
const RAW_LINE_LIMIT = 500;
const MESSAGE_LIMIT = 300;
const STDERR_LIMIT = 300;
const RPC_TIMEOUT_MS = 30_000;
const RUN_TIMEOUT_MS = 30 * 60_000;

const EFFORTS = ["low", "medium", "high"] as const;

/** codex 的 sandbox 模式；审批策略固定 never（NexusCore 没有审批交互界面）。 */
const PERMISSION_MODES = ["read-only", "workspace-write", "danger-full-access"] as const;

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
  models: false,
  slots: true,
  profiles: false,
  // codex sandbox 模式；审批策略固定 never。
  permission_modes: [...PERMISSION_MODES],
  // codex model_reasoning_effort 的可用取值【待真测】，先给这三档。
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

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}

function isCmdShim(exePath: string): boolean {
  return /\.(cmd|bat)$/i.test(exePath);
}

function quoteCmdArg(value: string): string {
  const escaped = value.replace(/[\r\n]/g, " ").replace(/([()%!^"<>&|])/g, "^$1");
  if (escaped === "") return '""';
  if (/[\s^&|<>()%!"]/.test(escaped)) return `"${escaped}"`;
  return escaped;
}

function quoteCmdLine(args: readonly string[]): string {
  return args.map(quoteCmdArg).join(" ");
}

/** 目录里找严格文件名。codex-haha.cmd 不是它。 */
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

/** 换行分隔 JSON-RPC 2.0。与旧客户端一致：一行一个对象，不带 Content-Length。 */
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

  /** stdout 已结束或被标记关闭：主循环据此区分「静默」与「轮次结束」。 */
  get isClosed(): boolean {
    return this.closed;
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
      await Promise.race([
        this.gate.wait(),
        new Promise((resolve) => setTimeout(resolve, Math.min(left, 250))),
      ]);
    }
  }
}

function killTree(
  child: CodexSpawned,
  platform: NodeJS.Platform,
  killProcess: (pid: number, signal: NodeJS.Signals | number) => void,
  taskkillSpawn: NonNullable<CodexOptions["taskkillSpawn"]>,
): void {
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
    const fallback = (): void => {
      try {
        child.kill();
      } catch {
        // 进程可能已经退出
      }
    };
    try {
      const killer = taskkillSpawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      // spawn 失败（如 taskkill 不在 PATH）是异步 'error' 事件，try/catch 接不住；
      // 没监听器就会变成 uncaughtException 崩掉整个 server。
      killer.on("error", fallback);
    } catch {
      fallback();
    }
    return;
  }
  try {
    // POSIX：子进程是独立进程组组长（pgid=pid），向负 pid 发信号可连带杀掉 app-server 派生的命令进程。
    killProcess(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // 进程可能已经退出
    }
  }
}

export class CodexAdapter implements HarnessAdapter {
  readonly id = "codex";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;

  private readonly homeDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly spawnImpl: CodexSpawnImpl;
  private readonly nodePath: string;
  private readonly exePath: string | undefined;
  private readonly envPath: string | undefined;
  private readonly injectedHome: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly dataDirOf: () => string;
  private readonly rpcTimeoutMs: number;
  private readonly killProcess: (pid: number, signal: NodeJS.Signals | number) => void;
  private readonly taskkillSpawn: NonNullable<CodexOptions["taskkillSpawn"]>;
  private readonly isolatedHome: string | undefined;

  constructor(options: CodexOptions = {}) {
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
    this.killProcess =
      options.killProcess ??
      ((pid, signal) => {
        process.kill(pid, signal);
      });
    this.taskkillSpawn =
      options.taskkillSpawn ??
      ((command, args, spawnOptions) => nodeSpawn(command, [...args], spawnOptions));
    this.homeDir = options.homeDir ?? homedir();
    this.platform = options.platform ?? osPlatform();
    this.spawnImpl =
      options.spawnImpl ?? ((command, args, spawnOptions) => nodeSpawn(command, args, spawnOptions) as unknown as CodexSpawned);
    this.nodePath = options.nodePath ?? process.execPath;
    this.exePath = options.exePath;
    this.envPath = options.envPath;
    this.injectedHome = options.codexHome;
    this.isolatedHome = options.isolatedHome;
    this.env = options.env ?? process.env;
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
        ? "在设置里给这个 Codex 实例点「官方登录」，NexusCore 会带受管 CODEX_HOME 拉起官方流程，不会影响 ~/.codex；手动方式在登录页的高级选项里"
        : null;
    if (!installed) {
      availability = "not_installed";
      reason = `未找到 codex；可在 ${join(this.dataDirOf(), "harness", "codex", "config.json")} 配置 exe`;
    } else if (!configured) {
      availability = "not_configured";
      reason = "未发现 codex auth.json（只检查文件是否存在且非空，不读取内容）";
    }
    if (isolatedHint !== null && reason !== null) reason = `${reason}；${isolatedHint}`;

    return {
      id: "codex",
      name: "codex",
      description: "OpenAI codex app-server（JSON-RPC）驱动；只读探测入口与登录文件。模型目录未接入，当前代码路径未真测。",
      installed,
      version: entry?.version ?? null,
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
      if (state.aborted) {
        state.finishAbort?.();
        return;
      }
      state.aborted = true;
      if (state.child) killTree(state.child, this.platform, this.killProcess, this.taskkillSpawn);
      state.finishAbort?.();
    };

    if (!input.signal.aborted) {
      input.signal.addEventListener("abort", () => void cancel(), { once: true });
    }

    return { events: this.produce(input, state), cancel };
  }

  /** config.exe → 全局 npm 包（原生 exe，否则 node + codex.js）→ PATH。只 stat，不执行。 */
  private resolveEntry(): ResolvedEntry | null {
    if (this.exePath !== undefined) {
      return fileStat(this.exePath)?.isFile() === true
        ? { command: this.exePath, prefix: [], version: null, packageDir: null }
        : null;
    }
    const configured = this.readConfigExe();
    if (configured !== null) {
      return fileStat(configured)?.isFile() === true
        ? { command: configured, prefix: [], version: this.versionNear(configured), packageDir: null }
        : null;
    }
    for (const record of readSlots(this.dataDirOf(), "codex")) {
      const entry = this.slotEntry(record);
      if (entry) return entry;
    }
    const pkg = this.findNpmPackage();
    if (pkg) return this.entryFromPackage(pkg);
    const pathValue = this.envPath ?? this.env["PATH"] ?? "";
    for (const dir of pathValue.split(delimiter)) {
      if (dir.trim() === "") continue;
      const found = findNamed(dir, ["codex.exe", "codex.cmd"]);
      if (found) return { command: found, prefix: [], version: null, packageDir: null };
    }
    return null;
  }

  /** 槽位里的包不完整（缺 package.json / 版本 / bin 入口）时返回 null。 */
  private slotEntry(record: SlotRecord): ResolvedEntry | null {
    const pkg = checkNpmPackage(record.root, "@openai/codex");
    if (!pkg) return null;
    return this.entryFromPackage(join(record.root, "node_modules", "@openai", "codex"));
  }

  /** 会话指定 harness_slot 时只用该槽位；否则沿用默认解析顺序。 */
  private resolveForInput(slotId: string | null): ResolvedEntry | null {
    if (slotId === null || slotId === undefined || slotId === "") return this.resolveEntry();
    const record = readSlots(this.dataDirOf(), "codex").find((item) => item.id === slotId);
    if (!record) {
      throw new NxcError(
        ERROR_CODES.HARNESS_EXEC_FAILED,
        `codex 槽位不存在: ${slotId}`,
        "检查会话的 harness_slot 或 slots.json",
      );
    }
    const entry = this.slotEntry(record);
    if (!entry) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        `codex 槽位 ${slotId} 的包不完整`,
        "重新安装该槽位，或在会话里换一个槽位",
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

  /** 生效的 CODEX_HOME：受管隔离目录优先，其次注入/配置，最后用户默认 ~/.codex。 */
  private effectiveCodexHome(): string {
    return this.isolatedHome ?? this.injectedHome ?? this.readConfig().codexHome ?? join(this.homeDir, ".codex");
  }

  private findNpmPackage(): string | null {
    const candidates: string[] = [];
    const prefix = this.env["NPM_CONFIG_PREFIX"];
    if (typeof prefix === "string" && prefix.trim() !== "") {
      candidates.push(join(prefix, "node_modules", "@openai", "codex"));
    }
    const appData = this.env["APPDATA"];
    if (typeof appData === "string" && appData.trim() !== "") {
      candidates.push(join(appData, "npm", "node_modules", "@openai", "codex"));
    }
    for (const dir of candidates) {
      if (fileStat(join(dir, "package.json"))?.isFile() === true) return dir;
    }
    return null;
  }

  private entryFromPackage(pkg: string): ResolvedEntry {
    const version = this.readVersion(join(pkg, "package.json"));
    const vendor = VENDOR_EXE[this.platform];
    if (vendor) {
      const exe = join(pkg, "node_modules", vendor.dir, vendor.exe);
      if (fileStat(exe)?.isFile() === true) {
        return { command: exe, prefix: [], version, packageDir: pkg };
      }
    }
    const script = join(pkg, "bin", "codex.js");
    if (fileStat(script)?.isFile() === true) {
      return { command: this.nodePath, prefix: [script], version, packageDir: pkg };
    }
    return { command: join(pkg, "bin", "codex.js"), prefix: [], version, packageDir: pkg };
  }

  private readVersion(packageJson: string): string | null {
    if (fileStat(packageJson)?.isFile() !== true) return null;
    try {
      const parsed = asRecord(JSON.parse(readFileSync(packageJson, "utf8")));
      const version = parsed?.["version"];
      return typeof version === "string" && version.trim() !== "" ? version : null;
    } catch {
      return null;
    }
  }

  /** config.exe 指到包内文件时，顺带读同包的版本。 */
  private versionNear(exe: string): string | null {
    const direct = this.readVersion(join(exe, "..", "..", "package.json"));
    return direct;
  }

  private async *produce(input: AdapterRunInput, state: RunState): AsyncGenerator<AdapterEvent> {
    if (state.aborted) throw abortError();

    const entry = this.resolveForInput(input.harness_slot);
    if (!entry) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        `未找到 codex；可在 ${join(this.dataDirOf(), "harness", "codex", "config.json")} 配置 exe`,
        "安装 @openai/codex、在配置里填写 exe 路径，或一键安装 codex 槽位",
      );
    }
    // 沙箱/审批映射：默认 workspace-write（成员/会话未指定权限时也要能在会话工作目录里写文件、跑命令）。
    const requested = input.permission_mode;
    let mode: (typeof PERMISSION_MODES)[number] = "workspace-write";
    if (requested !== null && requested !== "") {
      if (!(PERMISSION_MODES as readonly string[]).includes(requested)) {
        throw new NxcError(
          ERROR_CODES.HARNESS_NOT_SUPPORTED,
          `codex 适配器不支持权限模式「${requested}」`,
          "可选值：read-only / workspace-write / danger-full-access",
        );
      }
      mode = requested as (typeof PERMISSION_MODES)[number];
    }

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

    const rawTail: string[] = [];
    let stderr = "";
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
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
    child.once("exit", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      exited = true;
      channel.markClosed();
    });

    let abortWait: Promise<never> = new Promise(() => undefined);
    abortWait = new Promise<never>((_, reject) => {
      state.finishAbort = () => reject(abortError());
      if (state.aborted) reject(abortError());
    });

    const deadline = Date.now() + RUN_TIMEOUT_MS;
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

    const early: AdapterEvent[] = [];
    const request = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      const id = nextId;
      nextId += 1;
      send({ id, method, params });
      const waitUntil = Math.min(Date.now() + this.rpcTimeoutMs, deadline);
      for (;;) {
        if (state.aborted) throw abortError();
        if (Date.now() > deadline) {
          throw new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, "codex 轮次超时", "检查 codex 登录态与配置");
        }
        const left = waitUntil - Date.now();
        if (left <= 0) {
          throw new NxcError(
            ERROR_CODES.HARNESS_EXEC_FAILED,
            `codex ${method} 超时`,
            "检查 codex 登录态与配置",
          );
        }
        const message = await Promise.race([channel.next(left, () => state.aborted), abortWait]);
        if (message === null) {
          if (spawnError) throw this.spawnFailure(spawnError);
          throw new NxcError(
            ERROR_CODES.HARNESS_EXEC_FAILED,
            `codex ${method} 未返回响应`,
            "检查 codex 登录态与配置",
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
              redact(clip(message.error.message || `codex ${method} 失败`, MESSAGE_LIMIT)),
              "检查 codex 登录态与配置",
            );
          }
          return message.result;
        }
        const produced = this.consume(message, input.turn_id, state, seenTools, send);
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
        ? { threadId: input.harness_session_id, sandbox: mode, approvalPolicy: "never" }
        : { cwd, sandbox: mode, approvalPolicy: "never" };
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
          "codex thread/start 未返回 thread id",
          "检查 codex 登录态与配置",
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
          if (channel.isClosed || exited) break;
          continue;
        }
        if (message.method === "non-json") {
          rawTail.push(String(message.params?.["raw"] ?? ""));
          if (rawTail.length > RAW_TAIL) rawTail.shift();
          continue;
        }
        const produced = this.consume(message, input.turn_id, state, seenTools, send);
        for (const event of produced.events) yield event;
        if (produced.fatal) {
          failure = produced.fatal;
          break;
        }
        if (produced.done) {
          sawSuccess = produced.success;
          break;
        }
      }
      if (!sawSuccess && !failure && Date.now() >= deadline) {
        failure = new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, "codex 轮次超时", "检查 codex 登录态与配置");
      }

      if (failure) throw failure;
      if (state.aborted) throw abortError();
      if (spawnError) throw this.spawnFailure(spawnError);
      if (!sawSuccess && exited) {
        const tail = redact(clip(stderr || rawTail.join("\n"), STDERR_LIMIT));
        const codeText = exitSignal !== null ? `信号 ${exitSignal}` : `退出码 ${exitCode ?? "null"}`;
        throw new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          tail === "" ? `codex ${codeText}` : `codex ${codeText}：${tail}`,
          "检查 codex 登录态与配置",
        );
      }
    } catch (error) {
      if (isAbort(error) || state.aborted) {
        this.interrupt(state, send);
        if (state.child) killTree(state.child, this.platform, this.killProcess, this.taskkillSpawn);
        throw abortError();
      }
      throw error;
    } finally {
      state.settled = true;
      state.finishAbort = null;
      try {
        child.stdin?.end();
      } catch {
        // 管道可能已经断了
      }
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
   * 审批请求一律拒绝：M2 没有审批交互界面。
   */
  private consume(
    message: RpcMessage,
    turnId: string,
    state: RunState,
    seenTools: Set<string>,
    send: (payload: Record<string, unknown>) => void,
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
          message: "codex 请求审批，已默认拒绝（审批交互待后续接入）",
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

    if (method === "thread/tokenUsage/updated") {
      const usage = usageFrom(params);
      if (usage) events.push({ type: "usage", data: { usage } });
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
        fatal: new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          redact(clip(errText, MESSAGE_LIMIT)),
          "检查 codex 登录态与配置",
        ),
        done: true,
        success: false,
      };
    }

    return { events, fatal: null, done: false, success: false };
  }

  /**
   * M2 没有审批交互界面，服务端发起的审批请求一律拒绝。
   * 应答形状按旧客户端核实：{ id, result: { decision: "decline" } }。
   * 未知请求同样回一个 JSON-RPC 错误，避免 codex 一直等。
   */
  private declineApproval(message: RpcMessage, send: (payload: Record<string, unknown>) => void): void {
    const method = message.method ?? "";
    if (
      method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval" ||
      method === "item/permissions/requestApproval"
    ) {
      send({ id: message.id, result: { decision: "decline" } });
      return;
    }
    send({ id: message.id, error: { code: -32601, message: `Unsupported method: ${method}` } });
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
    // A4：白名单组装。实例 home 优先，其次 D-042 的受管 home，最后旧配置。
    // CODEX_HOME 必须预先存在（A2 实测），mkdir 是必需不是保险。
    const instanceHome = input?.instance_run?.home_path ?? null;
    const home =
      instanceHome ??
      this.isolatedHome ??
      this.injectedHome ??
      this.readConfig().codexHome ??
      undefined;
    if (instanceHome !== null || this.isolatedHome !== undefined) {
      mkdirSync(home!, { recursive: true });
    }
    const env = assembleChildEnv({
      base: this.env,
      injected: { ...(input?.instance_run?.env ?? {}), ...(home ? { CODEX_HOME: home } : {}) },
    });
    const base: SpawnOptions = {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // POSIX 下让 app-server 成为新进程组组长，取消时才能整组终止；win32 保持现状（走 taskkill /T）。
      detached: this.platform !== "win32",
    };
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
    const isolated = input.instance_run?.home_path ?? this.isolatedHome;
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
        "未找到 codex 可执行文件",
        "安装 @openai/codex 或在配置里填写 exe 路径",
      );
    }
    const message = error instanceof Error ? error.message : "无法启动 codex";
    return new NxcError(
      ERROR_CODES.HARNESS_EXEC_FAILED,
      redact(clip(message, MESSAGE_LIMIT)),
      "检查 codex 登录态与配置",
    );
  }
}

const TOOL_TYPES = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall"]);

function isToolItem(item: Record<string, unknown>): boolean {
  return typeof item["type"] === "string" && TOOL_TYPES.has(item["type"]);
}

function toolCallId(item: Record<string, unknown>): string {
  return typeof item["id"] === "string" && item["id"] !== "" ? item["id"] : "unknown";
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

/** thread/tokenUsage/updated 的 tokenUsage.last。字段名按旧客户端核实。 */
function usageFrom(params: Record<string, unknown>): Usage | null {
  const tokenUsage = asRecord(params["tokenUsage"]);
  const last = asRecord(tokenUsage?.["last"]);
  if (!last) return null;
  const input = numberOrNull(last["inputTokens"]);
  const output = numberOrNull(last["outputTokens"]);
  const cacheRead = numberOrNull(last["cachedInputTokens"]);
  const reasoning = numberOrNull(last["reasoningOutputTokens"]);
  const total = numberOrNull(last["totalTokens"]);
  if (input === null && output === null && cacheRead === null && reasoning === null && total === null) return null;
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: cacheRead,
    cache_write_tokens: null,
    reasoning_tokens: reasoning,
    total_tokens: total,
    source: "provider",
    final: true,
  };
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
