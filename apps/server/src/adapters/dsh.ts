import { EventEmitter } from "node:events";
import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { mkdirSync, readFileSync, statSync, type Stats } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { isAbsolute, join } from "node:path";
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
} from "../memory/harness-control.js";
import { assembleChildEnv } from "./child-env.js";
import { detectDshCapabilities, type DshCapabilities } from "./dsh-capabilities.js";

const RAW_TAIL = 20;
const RAW_LINE_LIMIT = 500;
const MESSAGE_LIMIT = 500;
const STDERR_LIMIT = 300;
const PERMISSION_MODES = ["read-only", "workspace-write", "danger-full-access", "plan-mode"];

/**
 * C10：DSH 默认 headless profile 没有记忆插件（三个槽位 --dump-config
 * 验过），风险在用户往 profile 里装的插件。启动时扫 profile 的依赖和
 * patch 层，名字像记忆/回忆类的列出来警告。启发式就是启发式：
 * 改了名的插件认不出来，接管状态里写明了，不拿它冒充证明。
 */
export function scanDshMemoryPlugins(dshHome: string, profile: string): string[] {
  const dir = join(dshHome, "profiles", profile);
  const suspicious = new Set<string>();
  const looksLikeMemory = (name: string): boolean =>
    /memory|mem0|letta|recall|long[-_]?term|knowledge[-_]?base/i.test(name) &&
    !/in[-_]?memory/i.test(name);
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      if (looksLikeMemory(name)) suspicious.add(name);
    }
  } catch {
    // profile 还没建（首次启动 dsh 自己建），没东西可扫。
  }
  try {
    const patch = readFileSync(join(dir, "cordis.patch.yml"), "utf8");
    for (const match of patch.matchAll(/(?:name|id):\s*['"]?([^'"\s]+)/g)) {
      if (looksLikeMemory(match[1]!)) suspicious.add(match[1]!);
    }
  } catch {
    // 同上。
  }
  return [...suspicious];
}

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

export interface DshOptions {
  /** NexusCore 数据目录。默认 NEXUSCORE_DATA_DIR 或 ~/.nexuscore。 */
  dataDir?: string;
  platform?: NodeJS.Platform;
  spawnImpl?: SpawnImpl;
  /** 启动 dsh 的 node。默认 process.execPath。 */
  nodePath?: string;
}

interface Slot {
  id: string;
  root: string;
  dshHome: string;
  defaultProfile: string;
  version: string;
  bin: string;
  capabilities: DshCapabilities;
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
  seen: boolean;
}

const BASE_CAPABILITIES = {
  streaming: true,
  resume: true,
  cancel: true,
  models: false,
  slots: true,
  profiles: true,
  efforts: [] as string[],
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

/**
 * 读不到 headless 包时的退路：按版本号保守推断。
 * 静态普查里 `--permission-mode` 从 0.2.2-alpha.2 才出现，0.2.0 / 0.2.1 全线都没有，
 * 所以这条退路只认 0.2.2 起，不再用「≥ 0.2.0」。
 */
function versionAtLeast(version: string, major: number, minor: number, patch: number): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  const target = [major, minor, patch];
  for (let i = 0; i < 3; i += 1) {
    if (parts[i]! > target[i]!) return true;
    if (parts[i]! < target[i]!) return false;
  }
  return true;
}

function assumedPermission(version: string): boolean {
  return versionAtLeast(version, 0, 2, 2);
}

/** 读到特征就信特征；读不到才按版本号推断。 */
function slotPermission(slot: Slot): boolean {
  return slot.capabilities.detected ? slot.capabilities.flags.permissionMode : assumedPermission(slot.version);
}

/**
 * `docs/DSH_VERSION_MATRIX.md` 覆盖的版本（npm registry，2026-12-17，`@deepseek-ai/dsh` 全部 55 个）。
 * 不在表里的版本照样按包内特征识别，只是 description 里点名。
 */
const SURVEYED_VERSIONS = new Set([
  "0.0.1-rc.1", "0.0.1-rc.2", "0.0.1-rc.5",
  "0.1.0-rc.2", "0.1.0-rc.3", "0.1.0-rc.6", "0.1.0-rc.7", "0.1.0-rc.8",
  "0.1.1-rc.1", "0.1.1-rc.2",
  "0.1.2-alpha.2", "0.1.2-alpha.3", "0.1.2-alpha.4", "0.1.2-alpha.5", "0.1.2-rc.1",
  "0.1.3-alpha.2",
  "0.1.5-alpha.1", "0.1.5-alpha.2", "0.1.5-rc.1", "0.1.5-rc.2", "0.1.5-rc.3",
  "0.1.6-alpha.1", "0.1.6-alpha.2",
  "0.1.7-alpha.1", "0.1.7-alpha.2", "0.1.7-rc.1", "0.1.7-rc.2",
  "0.2.0-rc.1", "0.2.0-rc.2",
  "0.2.1-alpha.1", "0.2.1-alpha.2", "0.2.1-alpha.3", "0.2.1-alpha.4", "0.2.1-alpha.5",
  "0.2.1-rc.1", "0.2.1-rc.2", "0.2.1-rc.3", "0.2.1-rc.4", "0.2.1-rc.5",
  "0.2.2-alpha.2", "0.2.2-alpha.3",
  "0.2.2-rc.1", "0.2.2-rc.2", "0.2.2-rc.3", "0.2.2-rc.4", "0.2.2-rc.5",
  "0.2.3-alpha.1", "0.2.3-alpha.2", "0.2.3-alpha.3", "0.2.3-alpha.4",
  "0.3.0-alpha.1", "0.3.0-rc.1", "0.3.0-rc.2", "0.3.0-rc.3", "0.3.0-rc.4",
]);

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

function emptyUsage(): UsageAcc {
  return {
    input_tokens: null,
    output_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    reasoning_tokens: null,
    total_tokens: null,
    seen: false,
  };
}

/** 某字段从未出现保持 null；出现过就累加。 */
function addUsage(acc: UsageAcc, step: Usage): void {
  const keys = [
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_write_tokens",
    "reasoning_tokens",
    "total_tokens",
  ] as const;
  acc.seen = true;
  for (const key of keys) {
    const value = step[key];
    if (value === null) continue;
    acc[key] = (acc[key] ?? 0) + value;
  }
}

function usageEvent(acc: UsageAcc, final: boolean): Usage {
  return {
    input_tokens: acc.input_tokens,
    output_tokens: acc.output_tokens,
    cache_read_tokens: acc.cache_read_tokens,
    cache_write_tokens: acc.cache_write_tokens,
    reasoning_tokens: acc.reasoning_tokens,
    total_tokens: acc.total_tokens,
    source: "provider",
    final,
  };
}

export class DshAdapter implements HarnessAdapter {
  readonly id = "dsh";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;

  private readonly platform: NodeJS.Platform;
  private readonly spawnImpl: SpawnImpl;
  private readonly nodePath: string;
  private readonly dataDirOf: () => string;

  constructor(options: DshOptions = {}) {
    this.platform = options.platform ?? osPlatform();
    this.spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => nodeSpawn(command, args, spawnOptions));
    this.nodePath = options.nodePath ?? process.execPath;
    const injected = options.dataDir;
    this.dataDirOf =
      injected !== undefined ? () => injected : () => process.env["NEXUSCORE_DATA_DIR"] || join(homedir(), ".nexuscore");
  }

  async describe(): Promise<HarnessDescriptor> {
    const { usable, skipped } = this.partitionSlots(this.loadSlots());
    const first = usable[0];
    const permission = usable.some((slot) => slotPermission(slot)) ? [...PERMISSION_MODES] : [];
    const versions = usable.map((slot) => `${slot.id}@${slot.version}`).join(", ");
    const notes = [...this.detectionNotes(usable), ...this.skipNotes(skipped)];
    const tail = notes.length > 0 ? notes.join("") : "";
    const description = first
      ? `dsh 多版本槽位（${usable.length} 个：${versions}）。能力按槽位包内特征识别；模型与 effort 的受管配置还没接通，真实调用未验证。${tail}`
      : `dsh 多版本槽位。能力按槽位包内特征识别；模型与 effort 的受管配置还没接通，真实调用未验证。${tail}`;
    return {
      id: "dsh",
      name: "dsh",
      description,
      installed: first !== undefined,
      version: first?.version ?? null,
      auth_state: "unknown",
      // A1：有槽位只证明装了某个版本，凭据在不在探测不到，不许 ready。
      // 槽位全都缺 --json 时装了也跑不了，runnable 明确给 false。
      install_state: first || skipped.length > 0 ? "installed_unconfigured" : "not_installed",
      availability: first || skipped.length > 0 ? "not_configured" : "not_installed",
      ...(first ? {} : { runnable: false }),
      unavailable_reason: first
        ? "已登记可用槽位，但槽位里的凭据/登录状态探测不到；真实调用未验证"
        : skipped.length > 0
          ? `已配置的 DSH 槽位都不支持 --json 无头事件流（${this.slotsPath()}）`
          : `尚未配置 DSH 槽位（${this.slotsPath()}）`,
      capabilities: { ...BASE_CAPABILITIES, permission_modes: permission },
      models: [],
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

  private slotsPath(): string {
    return join(this.dataDirOf(), "harness", "dsh", "slots.json");
  }

  /** 没有 `--json` 的槽位跑不了无头事件流，describe 时跳过并说明原因。 */
  private partitionSlots(slots: Slot[]): { usable: Slot[]; skipped: Slot[] } {
    const usable: Slot[] = [];
    const skipped: Slot[] = [];
    for (const slot of slots) {
      if (slot.capabilities.detected && !slot.capabilities.flags.json) skipped.push(slot);
      else usable.push(slot);
    }
    return { usable, skipped };
  }

  private detectionNotes(slots: Slot[]): string[] {
    const notes: string[] = [];
    const unread = slots.filter((slot) => !slot.capabilities.detected);
    if (unread.length > 0) {
      const listed = unread.map((slot) => `${slot.id}@${slot.version}`).join(", ");
      notes.push(`槽位 ${listed} 未能读取 headless 包特征，按版本号保守推断。`);
    }
    const unlisted = slots.filter((slot) => !SURVEYED_VERSIONS.has(slot.version));
    if (unlisted.length > 0) {
      const listed = [...new Set(unlisted.map((slot) => slot.version))].join(", ");
      notes.push(`版本 ${listed} 未列入兼容矩阵（已按包内特征自动识别）。`);
    }
    return notes;
  }

  private skipNotes(slots: Slot[]): string[] {
    if (slots.length === 0) return [];
    const listed = slots.map((slot) => `${slot.id}@${slot.version}（不支持 --json 无头事件流）`).join(", ");
    return [`已跳过槽位 ${listed}。`];
  }

  /** 只读 slots.json 与 package.json。坏槽位跳过，文件缺失或 JSON 非法视为未配置。 */
  private loadSlots(): Slot[] {
    let raw: string;
    try {
      raw = readFileSync(this.slotsPath(), "utf8");
    } catch {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    const list = asRecord(parsed)?.["slots"];
    if (!Array.isArray(list)) return [];
    const slots: Slot[] = [];
    for (const item of list) {
      const slot = this.resolveSlot(item);
      if (slot) slots.push(slot);
    }
    return slots;
  }

  private resolveSlot(value: unknown): Slot | null {
    const record = asRecord(value);
    if (!record) return null;
    const id = typeof record["id"] === "string" ? record["id"] : "";
    const root = typeof record["root"] === "string" ? record["root"] : "";
    const dshHome = typeof record["dsh_home"] === "string" ? record["dsh_home"] : "";
    if (id === "" || root === "" || dshHome === "") return null;
    const defaultProfile =
      typeof record["default_profile"] === "string" && record["default_profile"] !== ""
        ? record["default_profile"]
        : "headless";

    const nested = join(root, "node_modules", "@deepseek-ai", "dsh", "package.json");
    const direct = join(root, "package.json");
    const pkgPath = fileStat(nested)?.isFile() === true ? nested : direct;
    let pkg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as unknown;
      const recordPkg = asRecord(parsed);
      if (!recordPkg || recordPkg["name"] !== "@deepseek-ai/dsh") return null;
      pkg = recordPkg;
    } catch {
      return null;
    }
    const version = typeof pkg["version"] === "string" ? pkg["version"] : "";
    if (version === "") return null;
    const binField = asRecord(pkg["bin"]);
    const rel = binField && typeof binField["dsh"] === "string" && binField["dsh"] !== "" ? binField["dsh"] : "lib/bin.js";
    const pkgDir = join(pkgPath, "..");
    const bin = isAbsolute(rel) ? rel : join(pkgDir, rel);
    if (fileStat(bin)?.isFile() !== true) return null;
    return { id, root, dshHome, defaultProfile, version, bin, capabilities: detectDshCapabilities(root) };
  }

  private async *produce(input: AdapterRunInput, state: RunState): AsyncGenerator<AdapterEvent> {
    if (state.aborted) throw abortError();

    const slots = this.loadSlots();
    if (slots.length === 0) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        "尚未配置 DSH 槽位",
        `在 ${this.slotsPath()} 配置槽位（M5 提供图形化管理）`,
      );
    }
    const wanted = input.harness_slot ?? slots[0]!.id;
    const slot = slots.find((item) => item.id === wanted);
    if (!slot) {
      throw new NxcError(
        ERROR_CODES.HARNESS_EXEC_FAILED,
        `DSH 槽位不存在: ${wanted}`,
        "检查会话的 harness_slot 或 slots.json",
      );
    }
    this.assertRunnable(slot, input);

    const cwd = this.resolveCwd(input);
    const profile = input.harness_profile ?? slot.defaultProfile;
    const args = [
      slot.bin,
      "--profile",
      profile,
      "--json",
      ...(input.harness_session_id ? ["--session-id", input.harness_session_id] : []),
      ...(input.permission_mode ? ["--permission-mode", input.permission_mode] : []),
      "-",
    ];

    let child: SpawnedProcess;
    try {
      child = this.spawnImpl(this.nodePath, args, {
        cwd,
        env: assembleChildEnv({
          injected: { ...(input.instance_run?.env ?? {}), DSH_HOME: slot.dshHome },
        }),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      throw this.spawnFailure(error);
    }
    state.child = child;
    // C10：注入 + 插件扫描 + manifest。逐槽插件落地前，统一记忆走前缀；
    // 扫到记忆类插件就当场警告，不悄悄让它和统一记忆并行。
    let promptText = input.text;
    if (input.memory_injection !== null && input.memory_injection !== undefined) {
      const memoryText = composeMemoryInjectionText(input.memory_injection);
      if (memoryText !== "") promptText = `${memoryText}\n\n---\n\n${input.text}`;
      const plugins = scanDshMemoryPlugins(slot.dshHome, profile);
      if (plugins.length > 0) {
        yield {
          type: "adapter.warning",
          data: {
            code: "MEMORY_NATIVE_PLUGIN_PRESENT",
            message: `DSH 槽位 ${slot.id} 的 ${profile} profile 里有疑似记忆插件（${plugins.join("、")}），它可能和统一记忆平行读写。想符合唯一记忆保证，先把它从 profile 里拿掉。`,
          },
        };
      }
      const { warning } = recordInjection(this.dataDirOf(), {
        ...manifestBase({
          adapter: "dsh",
          adapterVersion: slot.version,
          profile,
          sessionId: input.session_id,
          method: `prompt_prefix(slot=${slot.id})`,
          injection: input.memory_injection,
          injectionText: memoryText,
          disabledSwitches:
            plugins.length > 0
              ? [`警告：profile 含疑似记忆插件 ${plugins.join("、")}`]
              : ["默认 profile 无记忆插件（启动时扫描过依赖与 patch）"],
          isolation: { mechanism: "managed_home", path: slot.dshHome, user_global_config_untouched: true },
        }),
        target_paths: [join(slot.dshHome, "profiles", profile)],
        original_hash: null,
        generated_hash: sha256Hex(`${slot.id}@${slot.version}:${profile}`),
        global_config_touched: false,
        restore_action: { kind: "ephemeral", note: "没改 DSH 配置；注入只在这一轮的 stdin 里" },
      });
      if (warning !== null) yield manifestWarningEvent(warning);
    }
    this.writePrompt(child, promptText);

    const gate = new Gate();
    let abortWait: Promise<never> = new Promise(() => undefined);
    const stopOnAbort = (): Promise<never> => abortWait;
    const rawTail: string[] = [];
    let stderr = "";
    let sawSession: string | null = input.harness_session_id;
    let sawFinal = false;
    let finalReason: string | null = null;
    let textN = 0;
    let reasoningN = 0;
    let toolN = 0;
    let sawText = false;
    const usageAcc = emptyUsage();
    let usageStepN = 0;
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

    const preferCamel = slot.capabilities.usageStyle !== "snake";
    const mapUsage = (raw: Record<string, unknown>): Usage | null => {
      // 两种键都兜底；按检测到的 usageStyle 决定先信哪一种，未检测时先信 camelCase。
      const pick = (snake: string, camel: string): number | null =>
        preferCamel
          ? numberOrNull(raw[camel]) ?? numberOrNull(raw[snake])
          : numberOrNull(raw[snake]) ?? numberOrNull(raw[camel]);
      const mapped: Usage = {
        input_tokens: pick("input_tokens", "inputTokens"),
        output_tokens: pick("output_tokens", "outputTokens"),
        cache_read_tokens: pick("cache_read_tokens", "cacheReadTokens"),
        cache_write_tokens: pick("cache_write_tokens", "cacheWriteTokens"),
        reasoning_tokens: pick("reasoning_tokens", "reasoningTokens"),
        total_tokens: pick("total_tokens", "totalTokens"),
        source: "provider",
        final: false,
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

      if (type === "session") {
        if (typeof record["sessionId"] === "string") pushSession(record["sessionId"]);
        return;
      }
      if (type === "thinking") {
        if (typeof record["text"] !== "string") return;
        queue.push({
          type: "item.reasoning.delta",
          data: { item_id: `${input.turn_id}:reasoning:${reasoningN++}`, delta: record["text"] },
        });
        return;
      }
      if (type === "text") {
        if (typeof record["text"] !== "string") return;
        sawText = true;
        queue.push({
          type: "item.text.delta",
          data: { item_id: `${input.turn_id}:text:${textN++}`, delta: record["text"] },
        });
        return;
      }
      if (type === "tool_call") {
        const callId =
          typeof record["callId"] === "string" && record["callId"] !== "" ? record["callId"] : String(toolN++);
        const tool = typeof record["tool"] === "string" ? record["tool"] : "unknown";
        queue.push({
          type: "item.tool_call",
          data: { item_id: `${input.turn_id}:tool:${callId}`, call_id: callId, tool, input: record["input"] ?? null },
        });
        return;
      }
      if (type === "tool_result") {
        const callId =
          typeof record["callId"] === "string" && record["callId"] !== "" ? record["callId"] : String(toolN++);
        const errored = record["status"] === "error";
        queue.push({
          type: "item.tool_result",
          data: {
            item_id: `${input.turn_id}:tool:${callId}`,
            call_id: callId,
            status: errored ? "error" : "ok",
            output: record["result"] ?? null,
            error: typeof record["error"] === "string" ? record["error"] : null,
          },
        });
        return;
      }
      if (type === "status") {
        if (record["phase"] === "step_end") {
          const raw = asRecord(record["usage"]);
          if (raw) {
            const step = mapUsage(raw);
            if (step) {
              // B2：带步 id，runtime 靠它去重；上游没给就按到达序编号。
              const native =
                record["stepId"] ?? record["step_id"] ?? record["step"] ?? record["index"];
              step.event_id =
                typeof native === "string" || typeof native === "number"
                  ? `${input.turn_id}:step:${native}`
                  : `${input.turn_id}:step:${usageStepN++}`;
              addUsage(usageAcc, step);
              queue.push({ type: "usage", data: { usage: step } });
            }
          }
        }
        return;
      }
      if (type === "final") {
        sawFinal = true;
        finalReason = typeof record["reason"] === "string" ? record["reason"] : null;
        if (typeof record["sessionId"] === "string") pushSession(record["sessionId"]);
        if (!sawText && typeof record["text"] === "string" && record["text"] !== "") {
          sawText = true;
          queue.push({
            type: "item.text.delta",
            data: { item_id: `${input.turn_id}:text:${textN++}`, delta: record["text"] },
          });
        }
        if (usageAcc.seen) queue.push({ type: "usage", data: { usage: usageEvent(usageAcc, true) } });
        return;
      }
      if (type === "error") {
        const message = typeof record["message"] === "string" ? record["message"] : "dsh 返回错误";
        failure = new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          redact(clip(message, MESSAGE_LIMIT)) || "dsh 返回错误",
          "检查 DSH 配置、登录态与 profile",
        );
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
        const codeText = exitSignal !== null ? `信号 ${exitSignal}` : String(exitCode ?? "null");
        const reason = finalReason ?? "-";
        const detail = tail === "" ? "" : `：${tail}`;
        throw new NxcError(
          ERROR_CODES.HARNESS_EXEC_FAILED,
          `dsh 退出码 ${codeText}（reason: ${reason}）${detail}`,
          "检查 DSH 登录、模型配置与 profile",
        );
      }
      if (!sawFinal) {
        yield { type: "adapter.warning", data: { code: "dsh.no_final", message: "dsh 以退出码 0 结束，但没有 final 事件" } };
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

  /**
   * 按检测到的旗决定能不能跑。读不到 headless 包时只拦权限模式（按版本号推断），
   * `--json` / `--session-id` 放行，避免把旧夹具全部判死。
   */
  private assertRunnable(slot: Slot, input: AdapterRunInput): void {
    const caps = slot.capabilities;
    if (caps.detected && !caps.flags.json) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        `该 DSH 槽位（${slot.version}）不支持 --json 无头事件流`,
        "换用受支持的槽位版本",
      );
    }
    if (input.permission_mode && !slotPermission(slot)) {
      const basis = caps.detected ? "包内没有 --permission-mode" : "未能读取 headless 包特征，按版本号保守推断";
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        `该 DSH 槽位（${slot.version}）不支持 --permission-mode（${basis}），无法强制执行权限`,
        "改用带 --permission-mode 的槽位（0.2.2 起），或清空权限模式",
      );
    }
    if (input.harness_session_id && caps.detected && !caps.flags.sessionId) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        `该 DSH 槽位（${slot.version}）不支持 --session-id，无法续接会话`,
        "换用 0.1.6 及以上的槽位，或清空 harness_session_id",
      );
    }
  }

  /** prompt 只走 stdin。写失败（EPIPE 等）忽略。 */
  private writePrompt(child: SpawnedProcess, text: string): void {
    const stdin = child.stdin;
    if (!stdin) return;
    const done = (): void => undefined;
    stdin.on("error", done);
    try {
      stdin.write(`${text}\n`, "utf8", () => {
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
        "未找到 dsh 的 node 或入口文件",
        "检查槽位的 node 与 lib/bin.js",
      );
    }
    const message = error instanceof Error ? error.message : "无法启动 dsh";
    return new NxcError(
      ERROR_CODES.HARNESS_EXEC_FAILED,
      redact(clip(message, MESSAGE_LIMIT)),
      "检查 DSH 槽位配置",
    );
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
