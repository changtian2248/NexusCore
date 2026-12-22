import type { SpawnOptions } from "node:child_process";
import { mkdirSync, readFileSync, statSync, type Stats } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { isAbsolute, join } from "node:path";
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
  writeStdin,
} from "./common/process.js";
import { classifiedError, clip, redact } from "./common/errors.js";
import { fakeChild } from "./common/fake.js";
import { removeTempFile, writeRestrictedTemp } from "./temp-files.js";
import { yamlScalar } from "../providers/yaml-lite.js";
import { detectDshCapabilities, type DshCapabilities } from "./dsh-capabilities.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";
import { classifyHomePath, detectionEnv, findNpmGlobalPackage, findOnPath, packageVersion } from "./common/detect.js";

const MESSAGE_LIMIT = 500;
// A2 实测：plan-mode 没注册，全集只有这三个。
const PERMISSION_MODES = ["read-only", "workspace-write", "danger-full-access"];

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
  homeDir?: string;
  envPath?: string;
  env?: NodeJS.ProcessEnv;
}

interface Slot {
  id: string;
  root: string;
  dshHome: string;
  defaultProfile: string;
  version: string;
  bin: string;
  capabilities: DshCapabilities;
  externalHome: boolean;
}

interface RunState {
  child: SpawnedProcess | null;
  patchFile: string | null;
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
  models: true,
  slots: true,
  profiles: true,
  efforts: ["low", "medium", "high", "max"],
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


/** 把「有新数据」收成一个可等待的门，避免漏掉 await 之前发生的事件。 */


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
  ] as const;
  acc.seen = true;
  // step 的 totalTokens 是单请求上下文总量（input+cache+output），
  // 跨 step 累加会把历史上下文重复计数。最终 total 由 usageEvent
  // 从累加分量现算，不吃上游这个数。
  for (const key of keys) {
    const value = step[key];
    if (value === null) continue;
    acc[key] = (acc[key] ?? 0) + value;
  }
}

function usageEvent(acc: UsageAcc, final: boolean): Usage {
  const parts = [acc.input_tokens, acc.output_tokens, acc.cache_read_tokens, acc.cache_write_tokens];
  return {
    input_tokens: acc.input_tokens,
    output_tokens: acc.output_tokens,
    cache_read_tokens: acc.cache_read_tokens,
    cache_write_tokens: acc.cache_write_tokens,
    reasoning_tokens: acc.reasoning_tokens,
    total_tokens: parts.some((v) => v !== null) ? parts.reduce<number>((a, v) => a + (v ?? 0), 0) : null,
    source: "provider",
    final,
  };
}


/**
 * 每轮 Cordis patch（2026-12-21 真二进制验过）。DSH 没有 --model，
 * 供应商和模型都靠这份 patch：llm-pi-ai 命名供应商（apiKeyEnv 只写
 * 变量名，密钥在子进程环境）加 agent-default-model 钉路由。工具桥
 * 走官方 `- insert:` 插 @deepseek-ai/dsh-mcp-client——直接写新 id
 * 会被 patch 校验拒。stdio 桥接器启动前会清掉凭据样的环境变量，
 * 所以桥配置路径必须显式进 config.env。没供应商也没桥就回 null，
 * DSH 沿用槽位 profile 自己的配置。
 */
export function buildDshPatch(input: AdapterRunInput, cwd: string): string | null {
  const provider = input.instance_run?.provider_run ?? null;
  const model = input.model ?? input.instance_run?.model ?? null;
  const channel = input.tool_channel ?? null;
  const lines: string[] = [];
  if (provider && !provider.official && provider.base_url && model) {
    const api = provider.protocol === "anthropic_compat" ? "anthropic-messages" : "openai-completions";
    const entry = provider.models.find((m) => m.id === model);
    const efforts = entry && entry.efforts.length > 0 ? entry.efforts : ["low", "medium", "high", "max"];
    lines.push("- id: llm-pi-ai", "  config:", "    providers:", `      ${yamlScalar(provider.native_id)}:`);
    lines.push("        apiKeyEnv: NEXUSCORE_DSH_API_KEY", `        api: ${api}`, `        baseURL: ${yamlScalar(provider.base_url)}`);
    if (api === "openai-completions") {
      // 官方文档：OpenAI 兼容网关常不认 developer role 和新 max 字段。
      lines.push("        compat:", "          supportsDeveloperRole: false", "          maxTokensField: max_tokens");
    }
    if (input.effort) lines.push(`        reasoning: ${yamlScalar(input.effort)}`);
    lines.push("        models:", `          - id: ${yamlScalar(model)}`);
    lines.push(`            contextWindow: ${entry?.context_tokens ?? 262144}`);
    lines.push(`            maxTokens: ${entry?.max_output_tokens ?? 16384}`);
    if (entry?.multimodal) lines.push("            input: [text, image]");
    lines.push("            reasoningEfforts:");
    for (const level of efforts) if (level !== "off") lines.push(`              ${yamlScalar(level)}: ${yamlScalar(level)}`);
    lines.push("- id: agent-default-model", "  config:", `    provider: ${yamlScalar(provider.native_id)}`, `    model: ${yamlScalar(model)}`);
  } else if (provider && !provider.official && !provider.base_url && model) {
    // DeepSeek 官方路由只钉模型，密钥走 DEEPSEEK_API_KEY。
    lines.push("- id: agent-default-model", "  config:", "    provider: deepseek-official", `    model: ${yamlScalar(model)}`);
    if (input.effort) lines.push("- id: llm-deepseek", "  config:", `    reasoningEffort: ${yamlScalar(input.effort)}`);
  }
  if (channel) {
    lines.push("- insert:", "    - id: nexuscore-mcp", '      name: "@deepseek-ai/dsh-mcp-client"', "      config:");
    lines.push("        transport: stdio", `        serverName: ${yamlScalar(channel.server_name)}`);
    lines.push(`        command: ${yamlScalar(channel.node_path)}`);
    lines.push(`        args: [${JSON.stringify(channel.shim_path)}]`);
    lines.push(`        env: { NEXUSCORE_TOOL_BRIDGE_CONFIG: ${JSON.stringify(channel.bridge_config_file)} }`);
    lines.push(`        cwd: ${yamlScalar(cwd)}`, "        toolCallTimeoutMs: 120000", "        closeTimeoutMs: 5000", "        expandTemplates: false", "        failOnStartupError: true");
  }
  return lines.length ? `${lines.join("\n")}\n` : null;
}

export class DshAdapter implements HarnessAdapter {
  readonly id = "dsh";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  readonly tool_channel = "mcp_stdio" as const;

  private readonly platform: NodeJS.Platform;
  private readonly spawnImpl: SpawnImpl;
  private readonly nodePath: string;
  private readonly dataDirOf: () => string;
  private readonly homeDir: string;
  private readonly detectEnv: NodeJS.ProcessEnv;
  private rejectedSlots: string[] = [];

  constructor(options: DshOptions = {}) {
    this.platform = options.platform ?? osPlatform();
    this.spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => realSpawn(command, args, spawnOptions) as SpawnedProcess);
    this.nodePath = options.nodePath ?? process.execPath;
    this.homeDir = options.homeDir ?? homedir();
    this.detectEnv = detectionEnv(options.env, options.envPath);
    const injected = options.dataDir;
    this.dataDirOf =
      injected !== undefined ? () => injected : () => process.env["NEXUSCORE_DATA_DIR"] || join(this.homeDir, ".nexuscore");
  }

  async describe(): Promise<HarnessDescriptor> {
    const { usable, skipped } = this.partitionSlots(this.loadSlots());
    const first = usable[0];
    // BUG-A5-2：以前只要任一槽位支持权限就广告全部，选了旧槽位的人要等发
    // 消息才被拒。描述符现在只广告所有可用槽位都支持的（交集）；选定槽位后
    // 的真实能力走 slotCapabilities()，设置页和会话校验都用那份。
    const permission =
      usable.length > 0 && usable.every((slot) => slotPermission(slot)) ? [...PERMISSION_MODES] : [];
    const versions = usable.map((slot) => `${slot.id}@${slot.version}`).join(", ");
    const notes = [...this.detectionNotes(usable), ...this.skipNotes(skipped)];
    const tail = notes.length > 0 ? notes.join("") : "";
    const description = first
      ? localized(loc(`dsh 多版本槽位（${usable.length} 个：${versions}）。能力按槽位包内特征识别；模型、effort 和 MCP 工具桥走每轮 Cordis patch，自定义供应商已真跑通；DeepSeek 官方路由等真 Key。${tail}`, `dsh multi-version slots (${usable.length}: ${versions}). Capabilities come from features inside each slot's package; model, effort, and the MCP tool bridge go through a per-turn Cordis patch; a custom provider ran for real, while the DeepSeek official route still waits on a real key.${tail}`))
      : localized(loc(`dsh 多版本槽位。能力按槽位包内特征识别；模型、effort 和 MCP 工具桥走每轮 Cordis patch，自定义供应商已真跑通；DeepSeek 官方路由等真 Key。${tail}`, `dsh multi-version slots. Capabilities come from features inside each slot's package; model, effort, and the MCP tool bridge go through a per-turn Cordis patch; a custom provider ran for real, while the DeepSeek official route still waits on a real key.${tail}`));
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
        ? localized(loc("已登记可用槽位，但槽位里的凭据/登录状态探测不到；真实调用未验证", "Usable slots are registered, but the credential and login state inside them can't be probed; real calls are unverified"))
        : skipped.length > 0
          ? localized(loc(`已配置的 DSH 槽位都不支持 --json 无头事件流（${this.slotsPath()}）`, `None of the configured DSH slots supports the --json headless event stream (${this.slotsPath()})`))
          : this.globalHint().reason,
      capabilities: { ...BASE_CAPABILITIES, permission_modes: permission },
      models: [],
      detection: first
        ? {
            source: "slot",
            path: first.bin,
            version_source: join(first.root, "node_modules", "@deepseek-ai", "dsh", "package.json"),
            reason: localized(loc(`用受管槽位 ${first.id}（${first.version}），能力按包内特征识别${this.rejectedSlots.length ? `；另有槽位被拒：${this.rejectedSlots.join("；")}` : ""}`, `Using managed slot ${first.id} (${first.version}), with capabilities read from the package itself${this.rejectedSlots.length ? `; other slots were rejected: ${this.rejectedSlots.join("; ")}` : ""}`)),
            executable: null,
            external_home: first.externalHome,
          }
        : this.globalHint(),
    };
  }

  /**
   * A10：没有槽位时也去 PATH 和 npm 全局看一眼。DSH 必须走槽位（每槽
   * 独立 home 和 profile），全局那份不能直接跑，但发现它就该告诉用户
   * 「在安装中心把它登记成槽位」，而不是装作这台机器上什么都没有。
   */
  private globalHint(): NonNullable<HarnessDescriptor["detection"]> {
    const rejected = this.rejectedSlots.length ? localized(loc(`槽位被拒：${this.rejectedSlots.join("；")}。`, `Slots rejected: ${this.rejectedSlots.join("; ")}. `)) : "";
    const pkgDir = findNpmGlobalPackage("@deepseek-ai/dsh", this.detectEnv, this.platform);
    if (pkgDir) {
      const version = packageVersion(pkgDir, "@deepseek-ai/dsh");
      return {
        source: "global_npm",
        path: pkgDir,
        version_source: version?.source ?? null,
        reason: localized(loc(`${rejected}在 npm 全局找到 @deepseek-ai/dsh${version ? `@${version.version}` : ""}，但 DSH 要按槽位跑（每槽独立 home）。在安装中心手选这个目录就能登记成槽位，或者一键装一个新槽位`, `${rejected}Found @deepseek-ai/dsh${version ? `@${version.version}` : ""} in the npm global install, but DSH runs per slot (each slot gets its own home). Pick this directory in the install center to register it as a slot, or one-click install a new one`)),
        executable: null,
      };
    }
    const onPath = findOnPath(["dsh"], this.detectEnv["PATH"] ?? "", this.platform);
    if (onPath) {
      return {
        source: "path",
        path: onPath,
        version_source: null,
        reason: localized(loc(`${rejected}PATH 上有 dsh 入口，但 DSH 要按槽位跑。在安装中心手选它的安装目录登记成槽位，或者一键装新槽位`, `${rejected}There's a dsh entry point on PATH, but DSH runs per slot. Pick its install directory in the install center to register it as a slot, or one-click install a new one`)),
        executable: true,
      };
    }
    return {
      source: "none",
      path: null,
      version_source: null,
      reason: localized(loc(`${rejected}受管槽位、PATH、npm 全局都没有 DSH。在安装中心一键装一个槽位`, `${rejected}No DSH in managed slots, on PATH, or in the npm global install. One-click install a slot in the install center`)),
      executable: null,
    };
  }

  run(input: AdapterRunInput): AdapterRun {
    const state: RunState = {
      child: null,
      patchFile: null,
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

    const onAbort = (): void => { void cancel(); };
    if (!input.signal.aborted) {
      input.signal.addEventListener("abort", onAbort, { once: true });
    }
    const cleanupAbort = (): void => {
      input.signal.removeEventListener("abort", onAbort);
    };

    return {
      events: this.produce(input, state, cleanupAbort),
      cancel,
    };
  }

  /**
   * 每个槽位自己的能力（A5）。设置界面按所选槽位收窄权限选项，服务端建
   * 会话时按同一份校验——两处共用，免得界面拦了、接口放行。
   */
  slotCapabilities(): {
    id: string;
    version: string;
    permission_modes: string[];
    basis: string;
    usable: boolean;
    note: string | null;
    default_profile: string;
    home: string;
  }[] {
    const { usable, skipped } = this.partitionSlots(this.loadSlots());
    const usableIds = new Set(usable.map((slot) => slot.id));
    return [...usable, ...skipped].map((slot) => {
      const hasPermission = slotPermission(slot);
      const basis = slot.capabilities.detected
        ? "包内特征（headless 包的旗表）"
        : "未能读取 headless 包，按版本号保守推断（0.2.2 起才有权限旗）";
      return {
        id: slot.id,
        version: slot.version,
        permission_modes: hasPermission ? [...PERMISSION_MODES] : [],
        basis,
        usable: usableIds.has(slot.id),
        note: !usableIds.has(slot.id)
          ? "这个槽位不支持 --json 无头事件流，跑不了"
          : hasPermission
            ? null
            : `槽位 ${slot.id}（${slot.version}）没有 --permission-mode，选它就不能强制权限；换 0.2.2 以上的槽位才有`,
        default_profile: slot.defaultProfile,
        home: slot.dshHome,
      };
    });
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
      notes.push(localized(loc(`槽位 ${listed} 未能读取 headless 包特征，按版本号保守推断。`, ` Slots ${listed} wouldn't yield their headless package features, so they're inferred conservatively from the version number.`)));
    }
    const unlisted = slots.filter((slot) => !SURVEYED_VERSIONS.has(slot.version));
    if (unlisted.length > 0) {
      const listed = [...new Set(unlisted.map((slot) => slot.version))].join(", ");
      notes.push(localized(loc(`版本 ${listed} 未列入兼容矩阵（已按包内特征自动识别）。`, ` Versions ${listed} aren't in the compatibility matrix (recognized automatically from package features).`)));
    }
    return notes;
  }

  private skipNotes(slots: Slot[]): string[] {
    if (slots.length === 0) return [];
    const listed = slots.map((slot) => localized(loc(
      `${slot.id}@${slot.version}（不支持 --json 无头事件流）`,
      `${slot.id}@${slot.version} (no --json headless event stream)`,
    ))).join(", ");
    return [localized(loc(`已跳过槽位 ${listed}。`, ` Skipped slots ${listed}.`))];
  }

  /** 只读 slots.json 与 package.json。坏槽位跳过，文件缺失或 JSON 非法视为未配置。 */
  private loadSlots(): Slot[] {
    this.rejectedSlots = [];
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
    // S1A-6：手写槽位表把 dsh_home 指回 ~/.dsh 以前不校验。默认拒绝，
    // 槽位记录显式带 allow_external_home 才放行并持续标注外部目录。
    const homeVerdict = classifyHomePath(dshHome, this.dataDirOf(), this.homeDir);
    if (homeVerdict.kind === "protected" && record["allow_external_home"] !== true) {
      this.rejectedSlots.push(localized(loc(`${id} 的数据目录${homeVerdict.detail}，默认不碰真实目录`, `${id}'s data directory${homeVerdict.detail}; NexusCore doesn't touch real directories by default`)));
      return null;
    }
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
    return { id, root, dshHome, defaultProfile, version, bin, capabilities: detectDshCapabilities(root), externalHome: homeVerdict.kind !== "managed" };
  }

  private async *produce(input: AdapterRunInput, state: RunState, cleanupAbort: () => void): AsyncGenerator<AdapterEvent> {
    if (state.aborted) throw abortError();

    const slots = this.loadSlots();
    if (slots.length === 0) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_INSTALLED,
        localized(loc("尚未配置 DSH 槽位", "No DSH slot is configured yet")),
        localized(loc(`在 ${this.slotsPath()} 配置槽位（M5 提供图形化管理）`, `Configure a slot in ${this.slotsPath()} (M5 provides graphical management)`)),
      );
    }
    const wanted = input.harness_slot ?? slots[0]!.id;
    const slot = slots.find((item) => item.id === wanted);
    if (!slot) {
      throw new NxcError(
        ERROR_CODES.HARNESS_EXEC_FAILED,
        localized(loc(`DSH 槽位不存在: ${wanted}`, `DSH slot doesn't exist: ${wanted}`)),
        localized(loc("检查会话的 harness_slot 或 slots.json", "Check the session's harness_slot or slots.json")),
      );
    }
    this.assertRunnable(slot, input);
    if (input.permission?.native_mode && !slotPermission(slot)) {
      yield {
        type: "adapter.warning",
        data: {
          code: "PERMISSION_LIMITED",
          message: `这个 DSH 槽位（${slot.version}）没有权限旗，工作区预设对它只是标签：没有沙箱，它实际能写工作区外`,
        },
      };
    }

    const cwd = this.resolveCwd(input);
    const profile = input.harness_profile ?? slot.defaultProfile;
    const patch = buildDshPatch(input, cwd);
    let enteredLineLoop = false;
    try {
    if (patch !== null) state.patchFile = writeRestrictedTemp(this.dataDirOf(), "dsh-patch.yml", patch);
    const args = [
      slot.bin,
      "--profile",
      profile,
      // --patch 是根命令的旗，放在 --json 后面它直接报 unknown option。
      ...(state.patchFile ? ["--patch", state.patchFile] : []),
      "--json",
      ...(input.harness_session_id ? ["--session-id", input.harness_session_id] : []),
      // A7（BUG-A7-2）：探到的 approval-policy/add-dir 特征真用上。
      // headless 里 ask 没人应答，预设一律给 never 靠沙箱定边界，
      // 越界直接失败；--add-dir 只在 workspace-write 下追加工作区。
      // 旗只在槽位真有的时候传，旧槽位在 assertRunnable 已经拦了
      // 权限模式，这里不重复发明。
      ...(() => {
        const permission = input.permission ?? null;
        const mode = permission ? permission.native_mode : input.permission_mode;
        const flags: string[] = [];
        if (mode && slotPermission(slot)) flags.push("--permission-mode", mode);
        if (permission?.approval_policy && slot.capabilities.flags.approvalPolicy) {
          flags.push("--approval-policy", permission.approval_policy);
        }
        if (mode === "workspace-write" && slot.capabilities.flags.addDir) {
          for (const dir of permission?.additional_dirs ?? []) flags.push("--add-dir", dir);
        }
        return flags;
      })(),
      "-",
    ];

    let child: SpawnedProcess;
    try {
      child = this.spawnImpl(this.nodePath, args, childSpawnOptions(this.platform, {
        cwd,
        env: assembleChildEnv({
          injected: { ...(input.instance_run?.env ?? {}), DSH_HOME: slot.dshHome },
        }),
        stdio: ["pipe", "pipe", "pipe"],
      }));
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
    writeStdin(child, `${promptText}\n`);

    let sawSession: string | null = input.harness_session_id;
    let sawFinal = false;
    let finalError: { code: string | null; message: string } | null = null;
    let textN = 0;
    let reasoningN = 0;
    let toolN = 0;
    let sawText = false;
    let lastText = "";
    let lastTextId = "";
    let lastTextTruncated = false;
    const usageAcc = emptyUsage();
    let usageStepN = 0;

    const queue: AdapterEvent[] = [];
    let failure: NxcError | null = null;

    const diagnostics = new RunDiagnostics();
    const noteRaw = (line: string): void => diagnostics.invalid(line);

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
      if (record["truncated"] === true) diagnostics.truncated(`${type} 超过 8 KiB 被上游截断`);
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
        lastText = record["text"];
        lastTextTruncated = record["truncated"] === true;
        lastTextId = `${input.turn_id}:text:${textN++}`;
        queue.push({ type: "item.text.delta", data: { item_id: lastTextId, delta: record["text"] } });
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
        const errored = record["status"] !== undefined && record["status"] !== "completed" && record["status"] !== "ok";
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
        if (record["phase"] === "turn_end") {
          const reason = asRecord(record["reason"]);
          const err = asRecord(reason?.["error"]);
          if (err) finalError = { code: typeof err["code"] === "string" ? err["code"] : null, message: String(err["message"] ?? "") };
        }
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
        // A2 实测：reason 是 {kind:"error",error:{code,message}}，旧代码
        // 当字符串读永远是 null；0.1.7 的 final 没 reason，靠 turn_end 那份。
        const reason = asRecord(record["reason"]);
        const err = asRecord(reason?.["error"]);
        if (err) {
          finalError = { code: typeof err["code"] === "string" ? err["code"] : null, message: String(err["message"] ?? "") };
        } else if (reason?.["kind"] === "error" && finalError === null) {
          finalError = {
            code: null,
            message: typeof reason?.["error"] === "string" ? reason["error"] : typeof reason?.["message"] === "string" ? reason["message"] : "dsh 轮次失败",
          };
        }
        if (finalError !== null) {
          failure = classifiedError(
            { harness: "dsh", exit_code: 1, stdout: trimmed, stderr: "", message: finalError.message, structured_code: finalError.code },
            redact(clip(finalError.message || "dsh 轮次失败", MESSAGE_LIMIT)),
          );
        }
        if (typeof record["sessionId"] === "string") pushSession(record["sessionId"]);
        if (typeof record["text"] === "string" && record["text"] !== "") {
          // BUG-A12-1：final.text 是最后一 step 全文。step 文本被 8 KiB
          // 截断时旧代码因为 sawText 为真把全文丢了；现在补发差额。
          // final 自己也被截断时补不回来，诊断里留着 truncated，不装完整。
          const full = record["text"];
          if (!sawText) {
            sawText = true;
            queue.push({ type: "item.text.delta", data: { item_id: `${input.turn_id}:text:${textN++}`, delta: full } });
          } else if (full.startsWith(lastText) && full.length > lastText.length) {
            queue.push({ type: "item.text.delta", data: { item_id: lastTextId, delta: full.slice(lastText.length) } });
            lastText = full;
          } else if (lastTextTruncated && record["truncated"] !== true && full !== lastText) {
            // 截断标记可能改了尾巴，前缀对不上就别猜着拼，诊断说清。
            diagnostics.truncated("DSH step 文本被截断且 final 全文前缀对不上，尾巴没补");
          }
        }
        if (usageAcc.seen) queue.push({ type: "usage", data: { usage: usageEvent(usageAcc, true) } });
        return;
      }
      if (type === "error") {
        const message = typeof record["message"] === "string" ? record["message"] : "dsh 返回错误";
        failure = classifiedError(
          { harness: "dsh", exit_code: 1, stdout: trimmed, stderr: "", message },
          redact(clip(message, MESSAGE_LIMIT)) || "dsh 返回错误",
        );
        return;
      }
      diagnostics.unknown(type, trimmed);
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
          harness: "dsh",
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
      for (const unknownEvent of diagnostics.unknownEventItems()) yield unknownEvent;
      const warning = diagnostics.warning("dsh");
      if (warning) yield warning;
      const failed = finalizeRun({
        harness: "dsh",
        outcome,
        diagnostics,
        sawTerminal: sawFinal && !finalError,
        spawnFailure: (e) => this.spawnFailure(e),
      });
      if (failed) throw failed;
    } finally {
      if (!enteredLineLoop && state.child !== null) {
        killTree(state.child, this.platform);
      }
      state.settled = true;
      state.finishAbort = null;
      cleanupAbort();
      if (state.patchFile) removeTempFile(this.dataDirOf(), state.patchFile, "dsh patch");
      state.patchFile = null;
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
        localized(loc(`该 DSH 槽位（${slot.version}）不支持 --json 无头事件流`, `That DSH slot (${slot.version}) doesn't support the --json headless event stream`)),
        localized(loc("换用受支持的槽位版本", "Switch to a supported slot version")),
      );
    }
    const modeToValidate = input.permission ? (input.permission.native_mode ?? input.permission.legacy_native_mode) : input.permission_mode;
    if (modeToValidate && !PERMISSION_MODES.includes(modeToValidate)) {
      // A5：plan-mode 是旧广告编出来的（A2 探针：预设只有三个）。存量会话里
      // 还可能带着它，运行前当场说清，别把非法值递给子进程。
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        localized(loc(`dsh 没有权限模式 ${modeToValidate}`, `dsh has no permission mode ${modeToValidate}`)),
        localized(loc(`合法值：${PERMISSION_MODES.join(" / ")}，或统一预设 read_only / workspace / full_access。在会话设置里改掉再发。`, `Valid values: ${PERMISSION_MODES.join(" / ")}, or the unified presets read_only / workspace / full_access. Change it in the session settings and send again.`)),
      );
    }
    // A7：只读预设和显式原生档落到没权限旗的旧槽位上必须拒绝，不能
    // 跑起来才发现没闸。工作区/完全放行预设在旧槽位上能跑，但没有
    // 沙箱——produce 会发警告明说，旗也不会硬传给不认它的旧版本。
    const needsFlag = input.permission
      ? input.permission.preset === "read_only" || input.permission.legacy_native_mode !== null
      : !!input.permission_mode;
    if (needsFlag && !slotPermission(slot)) {
      const basis = caps.detected ? "包内没有 --permission-mode" : "未能读取 headless 包特征，按版本号保守推断";
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        localized(loc(`该 DSH 槽位（${slot.version}）不支持 --permission-mode（${basis}），无法强制执行权限`, `That DSH slot (${slot.version}) doesn't support --permission-mode (${basis}), so permissions can't be enforced`)),
        localized(loc("改用带 --permission-mode 的槽位（0.2.2 起），或清空权限模式", "Switch to a slot with --permission-mode (0.2.2 and up), or clear the permission mode")),
      );
    }
    if (input.harness_session_id && caps.detected && !caps.flags.sessionId) {
      throw new NxcError(
        ERROR_CODES.HARNESS_NOT_SUPPORTED,
        localized(loc(`该 DSH 槽位（${slot.version}）不支持 --session-id，无法续接会话`, `That DSH slot (${slot.version}) doesn't support --session-id, so the session can't be resumed`)),
        localized(loc("换用 0.1.6 及以上的槽位，或清空 harness_session_id", "Switch to a slot 0.1.6 or newer, or clear harness_session_id")),
      );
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
    return spawnFailureFor("dsh", error, "检查 DSH 槽位与 node 路径");
  }
}

/** 测试用假子进程（A9 公共实现）。 */
export function fakeProcess(options: Parameters<typeof fakeChild>[0]): ReturnType<typeof fakeChild> {
  return fakeChild(options);
}
