/**
 * UI Host ↔ UI Pack 安全桥（docs/UI_PACK_SPEC.md §5/§6，D-045）。
 * 纯逻辑实现：不直接引用 window/document 等 DOM 全局，宿主能力全部经 deps 注入，便于单测。
 */
import {
  UI_PACK_BRIDGE_CHANNELS,
  UI_PACK_CAPABILITIES,
  UI_PACK_PROTOCOL_VERSION,
  UI_PACK_RPC_METHODS,
  UI_PACK_CREDENTIAL_HEADER,
  UI_PACK_SOUND_KEYS,
  type UiPackSoundKey,
  type MotionIntensity,
  uiPackCapabilityForRequest,
  type UiPackBridgeChannel,
  type UiPackCapability,
  type UiPackHostContext,
  type UiPackRpcMethod,
} from "@nexuscore/contracts";
import { bridgeText } from "./bridge.strings.js";

export type HostBridgeStatus = "idle" | "loading" | "ready" | "timeout" | "disposed";

export interface HostBridgeDeps {
  /** 宿主→包发送（真实实现：iframe.contentWindow.postMessage(msg, "*")；测试可注入捕获数组） */
  postToPack: (message: unknown) => void;
  /** 包→宿主消息订阅（真实实现：window.addEventListener("message", ...) 并过滤 event.source === iframe.contentWindow；测试可手动触发） */
  subscribe: (listener: (data: unknown, source: unknown) => void) => () => void;
  /** 已确认的包 iframe window 引用（真实实现 iframe.contentWindow；测试用任意对象） */
  packWindow: () => unknown;
  requestApi: (req: {
    method: string;
    path: string;
    body?: unknown;
    headers?: Record<string, string>;
  }) => Promise<{ status: number; body: unknown }>;
  storage: {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
    remove(key: string): void;
    clear(): void;
  };
  openManager(): void;
  reloadActive(): void;
  setTitle(title: string): void;
  notify(title: string, body: string | undefined): void;
  playSound?(key: UiPackSoundKey): void;
  openExternal(url: string): void;
  log(level: string, message: string): void;
  /** 真实实现用 setTimeout；测试可注入控制 */
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

export interface HostBridgeOptions {
  pack: {
    id: string;
    name: string;
    version: string;
    capabilities: string[];
    entry_url?: string;
    generation?: number;
    manifest?: { boot?: { timeout_ms?: number }; start_path?: string | null } | null;
    builtin?: boolean;
  };
  host: {
    version: string;
    locale: string;
    theme: "light" | "dark";
    themeTokens: Record<string, string> | null;
    reduceMotion?: boolean;
    motionIntensity?: MotionIntensity;
    soundEnabled?: boolean;
    powerSaver?: boolean;
    meteors?: boolean;
  };
  deps: HostBridgeDeps;
  onStatus?: (status: HostBridgeStatus) => void;
  onReady?: (info: { title?: string }) => void;
  onTimeout?: () => void;
  isBuiltin?: boolean;
}

/** 桥错误码（docs/UI_PACK_SPEC.md §5.2）。 */
export const BRIDGE_ERROR_CODES = {
  rejected: "NXC-UI_PACK-BRIDGE_REJECTED",
  network: "NXC-UI_PACK-NETWORK",
  timeout: "NXC-UI_PACK-TIMEOUT",
  storage: "NXC-UI_PACK-STORAGE",
} as const;

const MAX_RPC_ID_LENGTH = 120;
const MAX_RPC_BODY_LENGTH = 2 * 1024 * 1024;
const MAX_RPC_RESPONSE_LENGTH = 8 * 1024 * 1024;
const RPC_TIMEOUT_MS = 60_000;
const DEFAULT_BOOT_TIMEOUT_MS = 15_000;
const MIN_BOOT_TIMEOUT_MS = 1000;
const MAX_BOOT_TIMEOUT_MS = 120_000;
const MAX_HEADER_NAME_LENGTH = 200;
const MAX_HEADER_VALUE_LENGTH = 2000;
const MAX_STORAGE_KEY_LENGTH = 200;
const MAX_TITLE_LENGTH = 200;
const MAX_NOTIFY_BODY_LENGTH = 1000;
const MAX_LOG_MESSAGE_LENGTH = 2000;
const MAX_EXTERNAL_URL_LENGTH = 4000;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

const CAPABILITY_SET: ReadonlySet<string> = new Set(UI_PACK_CAPABILITIES);
const CHANNEL_SET: ReadonlySet<string> = new Set(UI_PACK_BRIDGE_CHANNELS);
const RPC_METHOD_SET: ReadonlySet<string> = new Set(UI_PACK_RPC_METHODS);

type RpcRequest = Parameters<HostBridgeDeps["requestApi"]>[0];
type RpcResponse = Awaited<ReturnType<HostBridgeDeps["requestApi"]>>;

interface PendingRpc {
  done: boolean;
  hasTimer: boolean;
  timer: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBridgeChannel(value: string): value is UiPackBridgeChannel {
  return CHANNEL_SET.has(value);
}

function isRpcMethod(value: string): value is UiPackRpcMethod {
  return RPC_METHOD_SET.has(value);
}

function normalizeCapabilities(capabilities: readonly string[]): UiPackCapability[] {
  return capabilities.filter((item): item is UiPackCapability => CAPABILITY_SET.has(item));
}

function resolveBootTimeout(manifest: HostBridgeOptions["pack"]["manifest"]): number {
  const raw = manifest?.boot?.timeout_ms;
  const base = typeof raw === "number" && Number.isFinite(raw) ? raw : DEFAULT_BOOT_TIMEOUT_MS;
  const rounded = Math.round(base);
  return Math.min(Math.max(rounded, MIN_BOOT_TIMEOUT_MS), MAX_BOOT_TIMEOUT_MS);
}

/** 将未知异常转为可读消息（绝不抛出）。 */
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message.length > 0 ? error.message : error.name;
  if (typeof error === "string") return error;
  try {
    return String(error);
  } catch {
    return bridgeText.unknownError;
  }
}

/** 解析后端错误信封 `{ error: { code, message, hint } }` → `code: message`。 */
export function formatErrorEnvelope(payload: unknown, fallback: string): string {
  if (isRecord(payload)) {
    const error = payload["error"];
    if (isRecord(error)) {
      const code = typeof error["code"] === "string" ? error["code"] : "";
      const message = typeof error["message"] === "string" ? error["message"] : "";
      if (code !== "" && message !== "") return `${code}: ${message}`;
      if (message !== "") return message;
      if (code !== "") return code;
    }
  }
  return fallback;
}

/**
 * 校验 RPC 路径的形状（docs/UI_PACK_SPEC.md §6.3）；通过返回 null。
 * 这只是形状检查，不是授权——授权在 handleRpc 里查契约能力表，
 * 服务端再验一遍。旧版把「除 ui-packs 外全放行」当白名单，就是 C4 的洞。
 */
export function validateRpcPath(path: unknown): string | null {
  if (typeof path !== "string" || path.length === 0) return bridgeText.pathMustBeANon;
  if (!path.startsWith("/api/v1/")) return bridgeText.pathMustStartWithApi;
  if (path.includes("..")) return bridgeText.pathMustNotContain;
  if (/%2e/i.test(path)) return bridgeText.pathMustNotContainEncoded;
  if (path.includes("\\")) return bridgeText.pathMustNotContainBackslashes;
  if (path.includes("#")) return bridgeText.pathMustNotContain2;
  if (CONTROL_CHAR_PATTERN.test(path)) return bridgeText.pathMustNotContainControl;
  const pathOnly = path.split("?")[0] ?? path;
  if (pathOnly.split("/").some((seg) => seg === "." || seg === "..")) return bridgeText.pathMustNotContain;
  if (pathOnly.startsWith("/api/v1/ui-packs")) return bridgeText.packsMustNotAccessThe;
  return null;
}

interface HeaderValidationResult {
  headers: Record<string, string> | null;
  error: string | null;
}

function validateRpcHeaders(raw: unknown): HeaderValidationResult {
  if (raw === undefined) return { headers: null, error: null };
  if (!isRecord(raw)) return { headers: null, error: bridgeText.headersMustBeAPlain };
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(raw)) {
    if (key.length === 0 || key.length > MAX_HEADER_NAME_LENGTH || !HEADER_NAME_PATTERN.test(key)) {
      return { headers: null, error: bridgeText.headersContainsAnIllegalName(key.slice(0, 40)) };
    }
    const lower = key.toLowerCase();
    // 包自己不许带身份头：Authorization/Cookie 本来就挡，C4 再加上
    // ui-pack 凭据头——那枚凭据由宿主持有和注入，包连见都不该见到。
    if (lower === "authorization" || lower === "cookie" || lower === UI_PACK_CREDENTIAL_HEADER) {
      return { headers: null, error: bridgeText.thisRequestHeaderMustNot(key) };
    }
    if (
      typeof value !== "string" ||
      value.length > MAX_HEADER_VALUE_LENGTH ||
      CONTROL_CHAR_PATTERN.test(value)
    ) {
      return { headers: null, error: bridgeText.headersMustBeAString(key) };
    }
    entries.push([key, value]);
  }
  // Object.fromEntries 以 CreateDataProperty 写入，避免 __proto__ 等键污染原型。
  return { headers: Object.fromEntries(entries), error: null };
}

/** 校验外部链接（仅允许 http/https），合法返回原 URL，否则返回 null。 */
export function validateExternalUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_EXTERNAL_URL_LENGTH) {
    return null;
  }
  if (CONTROL_CHAR_PATTERN.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return value;
}

/** 解析 iframe 入口 URL：entry_url 已含 # 时保持原样，否则拼接 start_path。 */
export function resolveIframeSrc(active: { entry_url: string; start_path?: string | null }): string {
  const entry = active.entry_url;
  const startPath = active.start_path ?? null;
  if (startPath !== null && startPath.length > 0 && !entry.includes("#")) {
    return `${entry}${startPath}`;
  }
  return entry;
}

/** 是否命中打开/关闭 UI 包管理器的全局快捷键 Ctrl+Shift+U。 */
export function isManagerHotkey(event: {
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly key: string;
}): boolean {
  return event.ctrlKey && event.shiftKey && (event.key === "U" || event.key === "u");
}

export class HostBridge {
  private readonly options: HostBridgeOptions;
  private readonly deps: HostBridgeDeps;
  private readonly isBuiltin: boolean;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private context: UiPackHostContext;
  private status: HostBridgeStatus = "idle";
  private started = false;
  private helloReceived = false;
  private unsubscribe: (() => void) | null = null;
  private watchdog: { handle: unknown } | null = null;
  private subscriptions = new Set<UiPackBridgeChannel>();
  private readonly pendingRpc = new Map<string, PendingRpc>();

  constructor(options: HostBridgeOptions) {
    this.options = options;
    this.deps = options.deps;
    this.isBuiltin = options.isBuiltin ?? options.pack.builtin ?? false;
    // 按 uiPackHostContextSchema 形状组装握手上下文；这里不做运行期 zod 校验以免拖慢/崩溃。
    this.context = {
      protocol: UI_PACK_PROTOCOL_VERSION,
      pack: {
        id: options.pack.id,
        name: options.pack.name,
        version: options.pack.version,
        capabilities: normalizeCapabilities(options.pack.capabilities),
      },
      host: {
        version: options.host.version,
        locale: options.host.locale,
        theme: options.host.theme,
        themeTokens: options.host.themeTokens,
        reduceMotion: options.host.reduceMotion ?? false,
        motionIntensity: options.host.reduceMotion ? 0 : options.host.motionIntensity ?? 2,
        soundEnabled: options.host.soundEnabled ?? true,
        ...(options.host.powerSaver === undefined ? {} : { powerSaver: options.host.powerSaver }),
        ...(options.host.meteors === undefined ? {} : { meteors: options.host.meteors }),
      },
      generation: options.pack.generation ?? 1,
      entryUrl: options.pack.entry_url ?? "",
      startPath: options.pack.manifest?.start_path ?? null,
    };
    const deps = this.deps;
    this.setTimer = deps.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.clearTimer = (handle) => {
      try {
        if (deps.clearTimeout !== undefined) deps.clearTimeout(handle);
        else globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
      } catch {
        // 清理定时器失败也不影响桥状态
      }
    };
  }

  /** 注册消息监听 + 启动看门狗（builtin 不启动看门狗，直接 ready）。 */
  start(): void {
    if (this.status === "disposed" || this.started) return;
    this.started = true;
    try {
      const unsubscribe = this.deps.subscribe((data, source) => {
        this.onIncoming(data, source);
      });
      this.unsubscribe = typeof unsubscribe === "function" ? unsubscribe : null;
    } catch (error) {
      this.safeLog("warn", bridgeText.registeringTheUiPackMessage(describeError(error)));
    }
    if (this.isBuiltin) {
      this.setStatus("ready");
      return;
    }
    this.setStatus("loading");
    const timeoutMs = resolveBootTimeout(this.options.pack.manifest);
    const slot: { handle: unknown } = { handle: undefined };
    this.watchdog = slot;
    slot.handle = this.setTimer(() => {
      if (this.watchdog === slot) this.watchdog = null;
      if (this.status === "disposed" || this.status === "ready" || this.helloReceived) return;
      this.setStatus("timeout");
      if (this.options.onTimeout !== undefined) {
        try {
          this.options.onTimeout();
        } catch (error) {
          this.safeLog("warn", bridgeText.onTimeoutCallbackThrew(describeError(error)));
        }
      }
    }, timeoutMs);
  }

  /** 解绑、清定时器、清理在途请求；之后不再 post。 */
  dispose(): void {
    if (this.status === "disposed") return;
    this.helloReceived = true;
    this.clearWatchdog();
    for (const pending of this.pendingRpc.values()) {
      pending.done = true;
      if (pending.hasTimer) {
        pending.hasTimer = false;
        this.clearTimer(pending.timer);
      }
    }
    this.pendingRpc.clear();
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = null;
    if (unsubscribe !== null) {
      try {
        unsubscribe();
      } catch (error) {
        this.safeLog("warn", bridgeText.removingTheMessageListenerFailed(describeError(error)));
      }
    }
    this.subscriptions.clear();
    this.setStatus("disposed");
  }

  /** 仅当 status 为 ready 且已订阅该通道时转发 nexus:event。 */
  sendEvent(channel: "session" | "team" | "mission", event: unknown): void {
    if (this.status !== "ready" || !this.subscriptions.has(channel)) return;
    this.postToPackSafe({ source: "nexus-host", type: "nexus:event", channel, event });
  }

  deactivate(): void {
    this.postToPackSafe({ source: "nexus-host", type: "nexus:deactivate" });
  }

  notifyMotion(reduceMotion: boolean, intensity: MotionIntensity, effects: { powerSaver?: boolean; meteors?: boolean } = {}): void {
    const motionIntensity = reduceMotion ? 0 : intensity;
    const host = this.context.host;
    if (host.reduceMotion === reduceMotion && host.motionIntensity === motionIntensity &&
        (effects.powerSaver === undefined || effects.powerSaver === host.powerSaver) &&
        (effects.meteors === undefined || effects.meteors === host.meteors)) return;
    const motion = { reduceMotion, motionIntensity, ...effects };
    this.context = { ...this.context, host: { ...host, ...motion } };
    this.postToPackSafe({ source: "nexus-host", type: "nexus:motion", ...motion });
  }

  notifyTheme(theme: "light" | "dark", themeTokens: Record<string, string> | null, soundEnabled = this.context.host.soundEnabled): void {
    this.context = {
      ...this.context,
      host: { ...this.context.host, theme, themeTokens, soundEnabled },
    };
    const { reduceMotion, motionIntensity } = this.context.host;
    this.postToPackSafe({ source: "nexus-host", type: "nexus:theme", theme, tokens: themeTokens, reduceMotion, motionIntensity, soundEnabled });
  }

  notifyLocale(locale: string): void {
    this.context = {
      ...this.context,
      host: { ...this.context.host, locale },
    };
    this.postToPackSafe({ source: "nexus-host", type: "nexus:locale", locale });
  }

  getStatus(): HostBridgeStatus {
    return this.status;
  }

  getSubscriptions(): string[] {
    return Array.from(this.subscriptions);
  }

  private setStatus(next: HostBridgeStatus): void {
    if (this.status === next) return;
    this.status = next;
    const callback = this.options.onStatus;
    if (callback !== undefined) {
      try {
        callback(next);
      } catch (error) {
        this.safeLog("warn", bridgeText.onStatusCallbackThrew(describeError(error)));
      }
    }
  }

  private clearWatchdog(): void {
    const watchdog = this.watchdog;
    if (watchdog === null) return;
    this.watchdog = null;
    this.clearTimer(watchdog.handle);
  }

  private safeLog(level: string, message: string): void {
    try {
      this.deps.log(level, message);
    } catch {
      // 宿主日志失败也绝不抛出
    }
  }

  private postToPackSafe(message: unknown): void {
    if (this.status === "disposed") return;
    try {
      this.deps.postToPack(message);
    } catch (error) {
      this.safeLog("warn", bridgeText.sendingAMessageToThe(describeError(error)));
    }
  }

  private postRpcResult(
    id: string,
    payload:
      | { ok: true; status: number; body: unknown }
      | { ok: false; error: { code: string; message: string } },
  ): void {
    this.postToPackSafe({ source: "nexus-host", type: "nexus:rpc:result", id, ...payload });
  }

  /** 消息入口：严格过滤来源与形状，任何异常吞掉并 log warn，绝不抛出。 */
  private onIncoming(data: unknown, source: unknown): void {
    try {
      if (this.status === "disposed") return;
      let packWindow: unknown;
      try {
        packWindow = this.deps.packWindow();
      } catch (error) {
        this.safeLog("warn", bridgeText.readingTheUiPackWindow(describeError(error)));
        return;
      }
      if (packWindow === null || packWindow === undefined) return;
      if (source !== packWindow) return;
      if (!isRecord(data)) return;
      if (data["source"] !== "nexus-pack") return;
      const type = data["type"];
      if (typeof type !== "string") return;
      this.dispatch(type, data);
    } catch (error) {
      this.safeLog("warn", bridgeText.handlingAUiPackMessage(describeError(error)));
    }
  }

  /** C4：声明即执行。能力以握手上下文为准（宿主从服务端拿的已确认组）。 */
  private hasCapability(capability: UiPackCapability): boolean {
    return this.context.pack.capabilities.includes(capability);
  }

  private dispatch(type: string, message: Record<string, unknown>): void {
    switch (type) {
      case "nexus:hello":
        this.handleHello(message);
        break;
      case "nexus:ready":
        this.handleReady(message);
        break;
      case "nexus:rpc":
        this.handleRpc(message);
        break;
      case "nexus:subscribe":
        this.handleSubscribe(message);
        break;
      case "nexus:storage":
        this.handleStorage(message);
        break;
      case "nexus:set-title": {
        const title = message["title"];
        if (typeof title === "string" && title.length <= MAX_TITLE_LENGTH) {
          this.deps.setTitle(title);
        } else {
          this.safeLog("warn", bridgeText.ignoringAnIllegalNexusSet);
        }
        break;
      }
      case "nexus:open-manager":
        this.deps.openManager();
        break;
      case "nexus:reload":
        this.deps.reloadActive();
        break;
      case "nexus:play-sound": {
        const key = message["key"];
        if (this.status === "ready" && Object.keys(message).length === 3 && typeof key === "string" &&
            (UI_PACK_SOUND_KEYS as readonly string[]).includes(key)) {
          this.deps.playSound?.(key as UiPackSoundKey);
        }
        break;
      }
      case "nexus:notify": {
        if (!this.hasCapability("notifications")) {
          this.safeLog("warn", bridgeText.capabilityDeniedLog("nexus:notify"));
          break;
        }
        const rawTitle = message["title"];
        if (typeof rawTitle !== "string" || rawTitle.length === 0) {
          this.safeLog("warn", bridgeText.ignoringAnIllegalNexusNotify);
          break;
        }
        const rawBody = message["body"];
        if (rawBody !== undefined && typeof rawBody !== "string") {
          this.safeLog("warn", bridgeText.ignoringAnIllegalNexusNotifyBodyMust);
          break;
        }
        const title = rawTitle.slice(0, MAX_TITLE_LENGTH);
        const body = typeof rawBody === "string" ? rawBody.slice(0, MAX_NOTIFY_BODY_LENGTH) : undefined;
        this.deps.notify(title, body);
        this.deps.playSound?.("notify");
        break;
      }
      case "nexus:open-external": {
        if (!this.hasCapability("external-links")) {
          this.safeLog("warn", bridgeText.capabilityDeniedLog("nexus:open-external"));
          break;
        }
        const url = validateExternalUrl(message["url"]);
        if (url === null) {
          this.safeLog("warn", bridgeText.ignoringAnIllegalNexusOpen);
          break;
        }
        this.deps.openExternal(url);
        break;
      }
      case "nexus:log": {
        const rawLevel = message["level"];
        const level =
          rawLevel === "debug" || rawLevel === "warn" || rawLevel === "error" ? rawLevel : "info";
        const rawMessage = message["message"];
        if (typeof rawMessage !== "string") {
          this.safeLog("warn", bridgeText.ignoringAnIllegalNexusLog);
          break;
        }
        this.deps.log(level, rawMessage.slice(0, MAX_LOG_MESSAGE_LENGTH));
        break;
      }
      default:
        // 未知 type 忽略（docs/UI_PACK_SPEC.md §6.3）
        break;
    }
  }

  private handleHello(message: Record<string, unknown>): void {
    if (message["protocol"] !== UI_PACK_PROTOCOL_VERSION) {
      this.safeLog("warn", bridgeText.refusingTheUiPackHandshake(String(message["protocol"])));
      return;
    }
    this.helloReceived = true;
    this.clearWatchdog();
    this.setStatus("ready");
    // 每次 hello 都回 init，允许 SDK 重试。
    this.postToPackSafe({
      source: "nexus-host",
      type: "nexus:init",
      protocol: UI_PACK_PROTOCOL_VERSION,
      context: this.context,
    });
  }

  private handleReady(message: Record<string, unknown>): void {
    this.helloReceived = true;
    this.clearWatchdog();
    this.setStatus("ready");
    const app = isRecord(message["app"]) ? message["app"] : null;
    const rawTitle = app !== null ? app["title"] : undefined;
    const title = typeof rawTitle === "string" ? rawTitle.slice(0, MAX_TITLE_LENGTH) : undefined;
    if (this.options.onReady !== undefined) {
      try {
        this.options.onReady(title !== undefined ? { title } : {});
      } catch (error) {
        this.safeLog("warn", bridgeText.onReadyCallbackThrew(describeError(error)));
      }
    }
    if (title !== undefined && title.length > 0) {
      this.deps.setTitle(title);
    }
  }

  private handleSubscribe(message: Record<string, unknown>): void {
    // 事件里有对话和工具输出正文，没有 events 能力连订都订不上。
    if (!this.hasCapability("events")) {
      this.safeLog("warn", bridgeText.capabilityDeniedLog("nexus:subscribe"));
      return;
    }
    const channels = message["channels"];
    if (!Array.isArray(channels)) {
      this.safeLog("warn", bridgeText.ignoringAnIllegalEventSubscription);
      return;
    }
    const next = new Set<UiPackBridgeChannel>();
    for (const item of channels) {
      if (typeof item !== "string" || !isBridgeChannel(item)) {
        this.safeLog("warn", bridgeText.ignoringAnIllegalEventSubscriptionItContains);
        return;
      }
      next.add(item);
    }
    // 全量覆盖语义（空数组=取消全部）。
    this.subscriptions = next;
  }

  private handleRpc(message: Record<string, unknown>): void {
    const rawId = message["id"];
    const id = typeof rawId === "string" ? rawId : "";
    const reject = (text: string): void => {
      this.postRpcResult(id, {
        ok: false,
        error: { code: BRIDGE_ERROR_CODES.rejected, message: text },
      });
    };
    if (typeof rawId !== "string" || rawId.length === 0 || rawId.length > MAX_RPC_ID_LENGTH) {
      reject(bridgeText.theRpcIdMustBe);
      return;
    }
    if (this.pendingRpc.has(rawId)) {
      reject(bridgeText.aDuplicateRpcIdIs(rawId));
      return;
    }
    const method = message["method"];
    if (typeof method !== "string" || !isRpcMethod(method)) {
      reject(bridgeText.unsupportedRpcMethodOnlyGet);
      return;
    }
    const pathError = validateRpcPath(message["path"]);
    if (pathError !== null) {
      reject(pathError);
      return;
    }
    const path = message["path"] as string;
    // C4 桥上第一道：查契约能力表。表里没有的（建会话、备份、记忆
    // 正文、凭据、审批、安装、一切写操作）任何能力都解锁不了；表里
    // 有但包没声明/你没确认的，同样拒。服务端带着凭据头再验一遍，
    // 桥不是唯一防线。
    const needed = uiPackCapabilityForRequest(method, path);
    if (needed === null) {
      this.safeLog("warn", bridgeText.capabilityDeniedLog(`${method} ${path.split("?")[0]}`));
      reject(bridgeText.capabilityNever);
      return;
    }
    if (!this.hasCapability(needed)) {
      this.safeLog("warn", bridgeText.capabilityDeniedLog(`${method} ${path.split("?")[0]} (${needed})`));
      reject(bridgeText.capabilityMissing(needed));
      return;
    }
    const headerResult = validateRpcHeaders(message["headers"]);
    if (headerResult.error !== null) {
      reject(headerResult.error);
      return;
    }
    const rawBody = message["body"];
    const hasBody = rawBody !== undefined;
    if (hasBody) {
      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(rawBody);
      } catch {
        reject(bridgeText.theRequestBodyCanT);
        return;
      }
      if (typeof serialized !== "string") {
        reject(bridgeText.theRequestBodyCanT);
        return;
      }
      if (serialized.length > MAX_RPC_BODY_LENGTH) {
        reject(bridgeText.theRequestBodyIsToo);
        return;
      }
    }

    const request: RpcRequest = { method, path };
    if (hasBody) request.body = rawBody;
    if (headerResult.headers !== null) request.headers = headerResult.headers;

    const rpcId = rawId;
    const pending: PendingRpc = { done: false, hasTimer: false, timer: undefined };
    this.pendingRpc.set(rpcId, pending);
    pending.timer = this.setTimer(() => {
      if (pending.done) return;
      pending.done = true;
      pending.hasTimer = false;
      this.pendingRpc.delete(rpcId);
      this.postRpcResult(rpcId, {
        ok: false,
        error: { code: BRIDGE_ERROR_CODES.timeout, message: bridgeText.theRpcRequestTimedOut },
      });
    }, RPC_TIMEOUT_MS);
    pending.hasTimer = true;

    let promise: Promise<RpcResponse>;
    try {
      promise = Promise.resolve(this.deps.requestApi(request));
    } catch (error) {
      pending.done = true;
      if (pending.hasTimer) {
        pending.hasTimer = false;
        this.clearTimer(pending.timer);
      }
      this.pendingRpc.delete(rpcId);
      this.postRpcResult(rpcId, {
        ok: false,
        error: { code: BRIDGE_ERROR_CODES.network, message: describeError(error) },
      });
      return;
    }
    promise
      .then(
        (response) => {
          this.handleRpcSuccess(rpcId, pending, response);
        },
        (error: unknown) => {
          this.handleRpcFailure(rpcId, pending, error);
        },
      )
      .catch((error: unknown) => {
        this.safeLog("warn", bridgeText.rpcHandlingThrew(describeError(error)));
      });
  }

  private handleRpcSuccess(id: string, pending: PendingRpc, response: RpcResponse): void {
    if (pending.done || this.status === "disposed") return;
    pending.done = true;
    if (pending.hasTimer) {
      pending.hasTimer = false;
      this.clearTimer(pending.timer);
    }
    this.pendingRpc.delete(id);
    try {
      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(response.body);
      } catch {
        this.postRpcResult(id, {
          ok: false,
          error: { code: BRIDGE_ERROR_CODES.rejected, message: bridgeText.theResponseCanTBe },
        });
        return;
      }
      if (typeof serialized === "string" && serialized.length > MAX_RPC_RESPONSE_LENGTH) {
        this.postRpcResult(id, {
          ok: false,
          error: { code: BRIDGE_ERROR_CODES.rejected, message: bridgeText.theResponseIsTooLarge },
        });
        return;
      }
      this.postRpcResult(id, { ok: true, status: response.status, body: response.body });
    } catch (error) {
      this.postRpcResult(id, {
        ok: false,
        error: {
          code: BRIDGE_ERROR_CODES.rejected,
          message: bridgeText.handlingTheResponseFailed(describeError(error)),
        },
      });
    }
  }

  private handleRpcFailure(id: string, pending: PendingRpc, error: unknown): void {
    if (pending.done || this.status === "disposed") return;
    pending.done = true;
    if (pending.hasTimer) {
      pending.hasTimer = false;
      this.clearTimer(pending.timer);
    }
    this.pendingRpc.delete(id);
    this.postRpcResult(id, {
      ok: false,
      error: { code: BRIDGE_ERROR_CODES.network, message: describeError(error) },
    });
  }

  private handleStorage(message: Record<string, unknown>): void {
    const rawId = message["id"];
    const id = typeof rawId === "string" ? rawId : "";
    const postResult = (
      payload:
        | { ok: true; value: unknown }
        | { ok: false; error: { code: string; message: string } },
    ): void => {
      this.postToPackSafe({ source: "nexus-host", type: "nexus:storage:result", id, ...payload });
    };
    if (typeof rawId !== "string" || rawId.length === 0 || rawId.length > MAX_RPC_ID_LENGTH) {
      postResult({
        ok: false,
        error: { code: BRIDGE_ERROR_CODES.storage, message: bridgeText.theStorageRequestIdMust },
      });
      return;
    }
    if (!this.hasCapability("storage")) {
      postResult({
        ok: false,
        error: { code: BRIDGE_ERROR_CODES.rejected, message: bridgeText.capabilityMissing("storage") },
      });
      return;
    }
    const op = message["op"];
    if (op !== "get" && op !== "set" && op !== "remove" && op !== "clear") {
      postResult({
        ok: false,
        error: { code: BRIDGE_ERROR_CODES.storage, message: bridgeText.unsupportedStorageOperation },
      });
      return;
    }
    if (op === "clear") {
      try {
        this.deps.storage.clear();
        postResult({ ok: true, value: undefined });
      } catch (error) {
        postResult({
          ok: false,
          error: { code: BRIDGE_ERROR_CODES.storage, message: describeError(error) },
        });
      }
      return;
    }
    const rawKey = message["key"];
    if (typeof rawKey !== "string" || rawKey.length === 0 || rawKey.length > MAX_STORAGE_KEY_LENGTH) {
      postResult({
        ok: false,
        error: { code: BRIDGE_ERROR_CODES.storage, message: bridgeText.theStorageKeyMustBe },
      });
      return;
    }
    try {
      if (op === "get") {
        const value = this.deps.storage.get(rawKey);
        postResult({ ok: true, value });
      } else if (op === "set") {
        this.deps.storage.set(rawKey, message["value"]);
        postResult({ ok: true, value: undefined });
      } else {
        this.deps.storage.remove(rawKey);
        postResult({ ok: true, value: undefined });
      }
    } catch (error) {
      postResult({
        ok: false,
        error: { code: BRIDGE_ERROR_CODES.storage, message: describeError(error) },
      });
    }
  }
}
