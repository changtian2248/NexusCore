/**
 * UI Host 宿主应用（docs/UI_PACK_SPEC.md §2 / §7 / §8，D-045）。
 * 极薄加载器：拉取当前激活包 → 全屏沙箱 iframe → HostBridge → 热切换轮询 → UI 包管理器 / 恢复条。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  BUILTIN_UI_PACK_ID,
  UI_PACK_HOST_VERSION,
  uiPackActiveResponseSchema,
  uiPackImportResponseSchema,
  uiPackListResponseSchema,
  type UiPackActive,
  type UiPackView,
} from "@nexuscore/contracts";
import {
  HostBridge,
  describeError,
  formatErrorEnvelope,
  isManagerHotkey,
  resolveIframeSrc,
  type HostBridgeStatus,
} from "./bridge.js";
import { createHostEventSource, type HostEventSource } from "./events.js";

type BridgeStatusView = HostBridgeStatus | "builtin";

interface ManagerActionMessage {
  readonly kind: "ok" | "error";
  readonly text: string;
}

type BridgeManifest = { boot?: { timeout_ms?: number }; start_path?: string | null } | null;

const BUILTIN_SANDBOX = "allow-scripts allow-forms allow-popups allow-modals allow-same-origin";
const EXTERNAL_SANDBOX = "allow-scripts allow-forms allow-popups allow-modals";

function initialManagerOpen(): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  return params.get("manager") === "1" || window.location.hash === "#manager";
}

function readTheme(): "light" | "dark" {
  try {
    return document.documentElement.dataset["theme"] === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(1)} ${units[index] ?? "KB"}`;
}

async function readJsonSafe(res: Response): Promise<unknown> {
  try {
    return (await res.json()) as unknown;
  } catch {
    return undefined;
  }
}

/** 仅把桥关心的 manifest 字段传给 HostBridge，避免把完整清单对象带入。 */
function toBridgeManifest(active: UiPackActive): BridgeManifest {
  if (active.manifest === null) return null;
  const manifest: { boot?: { timeout_ms?: number }; start_path?: string | null } = {
    start_path: active.manifest.start_path ?? null,
  };
  const timeoutMs = active.manifest.boot?.timeout_ms;
  if (timeoutMs !== undefined) manifest.boot = { timeout_ms: timeoutMs };
  return manifest;
}

export function HostApp() {
  const [active, setActive] = useState<UiPackActive | null>(null);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [bridgeStatus, setBridgeStatus] = useState<BridgeStatusView>("idle");
  const [recovery, setRecovery] = useState(false);
  const [managerOpen, setManagerOpen] = useState<boolean>(() => initialManagerOpen());
  const [packs, setPacks] = useState<UiPackView[]>([]);
  const [managerActiveId, setManagerActiveId] = useState<string | null>(null);
  const [managerBusy, setManagerBusy] = useState(false);
  const [managerMessage, setManagerMessage] = useState<ManagerActionMessage | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [localReloadNonce, setLocalReloadNonce] = useState(0);
  const [zipFile, setZipFile] = useState<File | null>(null);
  const [dirPath, setDirPath] = useState("");

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const zipInputRef = useRef<HTMLInputElement | null>(null);
  const activeRef = useRef<UiPackActive | null>(null);
  const activeSeqRef = useRef(0);
  const pollInFlightRef = useRef(false);
  const bootStartedRef = useRef(false);
  const managerBusyRef = useRef(false);
  const loadTimerRef = useRef<number | null>(null);

  const clearLoadTimer = useCallback((): void => {
    if (loadTimerRef.current !== null) {
      window.clearTimeout(loadTimerRef.current);
      loadTimerRef.current = null;
    }
  }, []);

  /** 应用新的激活包；id/generation/entry_url 未变化时默认不重置界面状态。 */
  const switchActive = useCallback(
    (next: UiPackActive, force: boolean): boolean => {
      const prev = activeRef.current;
      const same =
        prev !== null &&
        prev.id === next.id &&
        prev.generation === next.generation &&
        prev.entry_url === next.entry_url;
      if (same && !force) return false;
      activeRef.current = next;
      setActive(next);
      if (!same) {
        clearLoadTimer();
        setRecovery(false);
        setLoading(true);
        setBridgeStatus(next.builtin ? "builtin" : "idle");
      }
      return true;
    },
    [clearLoadTimer],
  );

  const loadActive = useCallback(async (): Promise<UiPackActive> => {
    const res = await fetch("/api/v1/ui-packs/active", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload: unknown = await res.json();
    const parsed = uiPackActiveResponseSchema.safeParse(payload);
    if (!parsed.success) throw new Error("活动 UI 包响应格式不合法");
    return parsed.data.active;
  }, []);

  const runFetchActive = useCallback(
    async (mode: "boot" | "poll" | "action"): Promise<UiPackActive | null> => {
      const seq = activeSeqRef.current + 1;
      activeSeqRef.current = seq;
      try {
        const next = await loadActive();
        // 旧请求不覆盖新状态
        if (seq !== activeSeqRef.current) return null;
        setFatalError(null);
        switchActive(next, mode === "boot");
        return next;
      } catch (error) {
        if (seq !== activeSeqRef.current) return null;
        if (mode === "boot") setFatalError(describeError(error));
        return null;
      }
    },
    [loadActive, switchActive],
  );

  const pollActive = useCallback((): void => {
    if (pollInFlightRef.current) return;
    pollInFlightRef.current = true;
    void runFetchActive("poll").finally(() => {
      pollInFlightRef.current = false;
    });
  }, [runFetchActive]);

  /** 包内 NexusUI.reload()：仅本地刷新当前 iframe（换 key），不重启应用。 */
  const reloadActiveLocal = useCallback((): void => {
    const current = activeRef.current;
    if (current === null) return;
    clearLoadTimer();
    setLoading(true);
    setRecovery(false);
    setBridgeStatus(current.builtin ? "builtin" : "idle");
    setLocalReloadNonce((n) => n + 1);
  }, [clearLoadTimer]);

  const openManager = useCallback((): void => {
    setManagerMessage(null);
    setManagerOpen(true);
  }, []);

  const closeManager = useCallback((): void => {
    setManagerOpen(false);
    setManagerMessage(null);
  }, []);

  const loadPacks = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch("/api/v1/ui-packs", { cache: "no-store" });
      const payload = await readJsonSafe(res);
      if (!res.ok) {
        setListError(formatErrorEnvelope(payload, `加载 UI 包列表失败（HTTP ${res.status}）`));
        return;
      }
      const parsed = uiPackListResponseSchema.safeParse(payload);
      if (!parsed.success) {
        setListError("UI 包列表响应格式不合法");
        return;
      }
      setPacks(parsed.data.packs);
      setManagerActiveId(parsed.data.active_id);
      setListError(null);
    } catch (error) {
      setListError(`无法连接 NexusCore 服务：${describeError(error)}`);
    }
  }, []);

  const withManagerBusy = useCallback(
    async (task: () => Promise<ManagerActionMessage>): Promise<void> => {
      if (managerBusyRef.current) return;
      managerBusyRef.current = true;
      setManagerBusy(true);
      setManagerMessage(null);
      try {
        const result = await task();
        setManagerMessage(result);
      } catch (error) {
        setManagerMessage({ kind: "error", text: describeError(error) });
      } finally {
        managerBusyRef.current = false;
        setManagerBusy(false);
      }
    },
    [],
  );

  const activatePack = useCallback(
    async (id: string): Promise<ManagerActionMessage> => {
      try {
        const res = await fetch(`/api/v1/ui-packs/${encodeURIComponent(id)}/activate`, {
          method: "POST",
          cache: "no-store",
        });
        const payload = await readJsonSafe(res);
        if (!res.ok) {
          return { kind: "error", text: formatErrorEnvelope(payload, `激活失败（HTTP ${res.status}）`) };
        }
        await loadPacks();
        await runFetchActive("action");
        return { kind: "ok", text: `已激活 UI 包 ${id}` };
      } catch (error) {
        return { kind: "error", text: `无法连接 NexusCore 服务：${describeError(error)}` };
      }
    },
    [loadPacks, runFetchActive],
  );

  const reloadPack = useCallback(
    async (id: string): Promise<ManagerActionMessage> => {
      try {
        const res = await fetch(`/api/v1/ui-packs/${encodeURIComponent(id)}/reload`, {
          method: "POST",
          cache: "no-store",
        });
        const payload = await readJsonSafe(res);
        if (!res.ok) {
          return { kind: "error", text: formatErrorEnvelope(payload, `重载失败（HTTP ${res.status}）`) };
        }
        await loadPacks();
        if (activeRef.current !== null && activeRef.current.id === id) {
          const next = await runFetchActive("action");
          if (next === null) reloadActiveLocal();
        }
        return { kind: "ok", text: `已重载 UI 包 ${id}` };
      } catch (error) {
        return { kind: "error", text: `无法连接 NexusCore 服务：${describeError(error)}` };
      }
    },
    [loadPacks, reloadActiveLocal, runFetchActive],
  );

  const deletePack = useCallback(
    async (pack: UiPackView): Promise<ManagerActionMessage> => {
      if (pack.builtin) return { kind: "error", text: "内置 UI 包不可删除" };
      if (!window.confirm(`确定删除 UI 包「${pack.name}」（${pack.id}）吗？`)) {
        return { kind: "ok", text: "已取消删除" };
      }
      try {
        const res = await fetch(`/api/v1/ui-packs/${encodeURIComponent(pack.id)}`, {
          method: "DELETE",
          cache: "no-store",
        });
        const payload = await readJsonSafe(res);
        if (!res.ok) {
          return { kind: "error", text: formatErrorEnvelope(payload, `删除失败（HTTP ${res.status}）`) };
        }
        await loadPacks();
        if (activeRef.current === null || activeRef.current.id === pack.id) {
          await runFetchActive("action");
        }
        return { kind: "ok", text: `已删除 UI 包 ${pack.id}` };
      } catch (error) {
        return { kind: "error", text: `无法连接 NexusCore 服务：${describeError(error)}` };
      }
    },
    [loadPacks, runFetchActive],
  );

  const describeImported = useCallback((payload: unknown, fallback: string): ManagerActionMessage => {
    const parsed = uiPackImportResponseSchema.safeParse(payload);
    if (!parsed.success) return { kind: "ok", text: fallback };
    const replaced = parsed.data.replaced ? "（覆盖同名包）" : "";
    return { kind: "ok", text: `已导入 ${parsed.data.pack.name}（${parsed.data.pack.id}）${replaced}` };
  }, []);

  const importZip = useCallback(
    async (file: File): Promise<ManagerActionMessage> => {
      try {
        const buffer = await file.arrayBuffer();
        const res = await fetch("/api/v1/ui-packs/import", {
          method: "POST",
          headers: { "content-type": "application/zip" },
          body: buffer,
        });
        const payload = await readJsonSafe(res);
        if (!res.ok) {
          return { kind: "error", text: formatErrorEnvelope(payload, `导入失败（HTTP ${res.status}）`) };
        }
        await loadPacks();
        return describeImported(payload, `已导入 ${file.name}`);
      } catch (error) {
        return { kind: "error", text: `导入失败：${describeError(error)}` };
      }
    },
    [describeImported, loadPacks],
  );

  const importDirectory = useCallback(
    async (sourcePath: string): Promise<ManagerActionMessage> => {
      const trimmed = sourcePath.trim();
      if (trimmed === "") return { kind: "error", text: "请输入本机目录绝对路径" };
      try {
        const res = await fetch("/api/v1/ui-packs/import", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ source_path: trimmed }),
        });
        const payload = await readJsonSafe(res);
        if (!res.ok) {
          return { kind: "error", text: formatErrorEnvelope(payload, `导入失败（HTTP ${res.status}）`) };
        }
        await loadPacks();
        return describeImported(payload, "已按目录导入 UI 包");
      } catch (error) {
        return { kind: "error", text: `导入失败：${describeError(error)}` };
      }
    },
    [describeImported, loadPacks],
  );

  const handleRestoreDefault = useCallback((): void => {
    void withManagerBusy(async () => {
      const result = await activatePack(BUILTIN_UI_PACK_ID);
      if (result.kind === "ok") setRecovery(false);
      return result;
    });
  }, [activatePack, withManagerBusy]);

  const handleFrameLoad = useCallback((): void => {
    clearLoadTimer();
    loadTimerRef.current = window.setTimeout(() => {
      loadTimerRef.current = null;
      setLoading(false);
    }, 120);
  }, [clearLoadTimer]);

  const handleZipChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0] ?? null;
    setZipFile(file);
    setManagerMessage(null);
  }, []);

  const handleImportZip = useCallback((): void => {
    if (zipFile === null) return;
    void withManagerBusy(async () => {
      const result = await importZip(zipFile);
      if (result.kind === "ok") {
        setZipFile(null);
        if (zipInputRef.current !== null) zipInputRef.current.value = "";
      }
      return result;
    });
  }, [importZip, withManagerBusy, zipFile]);

  const handleImportDirectory = useCallback((): void => {
    void withManagerBusy(async () => {
      const result = await importDirectory(dirPath);
      if (result.kind === "ok") setDirPath("");
      return result;
    });
  }, [dirPath, importDirectory, withManagerBusy]);

  const handleRefreshList = useCallback((): void => {
    setManagerMessage(null);
    void loadPacks();
  }, [loadPacks]);

  const handleManagerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        event.preventDefault();
        closeManager();
      }
    },
    [closeManager],
  );

  // 启动：拉取当前激活包
  useEffect(() => {
    if (bootStartedRef.current) return;
    bootStartedRef.current = true;
    void runFetchActive("boot");
  }, [runFetchActive]);

  // 热切换 / 热重载轮询：每 1.5s + 窗口 focus / 可见性变化
  useEffect(() => {
    const timer = window.setInterval(() => {
      pollActive();
    }, 1500);
    const onFocus = (): void => {
      pollActive();
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") pollActive();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [pollActive]);

  // 卸载时清理 iframe onLoad 延迟定时器
  useEffect(() => clearLoadTimer, [clearLoadTimer]);

  // 全局快捷键：Ctrl+Shift+U 切换管理器；Esc 关闭管理器
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && managerOpen) {
        event.preventDefault();
        setManagerOpen(false);
        return;
      }
      if (isManagerHotkey(event)) {
        event.preventDefault();
        setManagerOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [managerOpen]);

  // URL hash #manager 打开管理器
  useEffect(() => {
    const onHashChange = (): void => {
      if (window.location.hash === "#manager") setManagerOpen(true);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // 打开管理器时刷新包列表
  useEffect(() => {
    if (!managerOpen) return;
    void loadPacks();
  }, [managerOpen, loadPacks]);

  // 内置界面（同源）：尝试把 iframe 内的 Ctrl+Shift+U 映射为打开管理器
  useEffect(() => {
    if (active === null || !active.builtin) return;
    const iframe = iframeRef.current;
    if (iframe === null) return;
    let attachedWindow: Window | null = null;
    const handleFrameKeyDown = (event: KeyboardEvent): void => {
      if (isManagerHotkey(event)) {
        event.preventDefault();
        setManagerOpen((open) => !open);
      }
    };
    const detach = (): void => {
      if (attachedWindow === null) return;
      try {
        attachedWindow.removeEventListener("keydown", handleFrameKeyDown);
      } catch {
        // iframe 文档可能已销毁
      }
      attachedWindow = null;
    };
    const attach = (force: boolean): void => {
      try {
        const win = iframe.contentWindow;
        if (win === null) return;
        if (!force && win === attachedWindow) return;
        // 同源导航后 WindowProxy 身份可能不变，但旧文档上的监听已失效：load 后强制重挂。
        detach();
        win.addEventListener("keydown", handleFrameKeyDown);
        attachedWindow = win;
      } catch {
        // 跨源/不可访问：忽略（内置包同源，正常可访问）
      }
    };
    attach(false);
    const onLoad = (): void => {
      attach(true);
    };
    iframe.addEventListener("load", onLoad);
    return () => {
      iframe.removeEventListener("load", onLoad);
      detach();
    };
  }, [active, localReloadNonce]);

  // 外部包：HostBridge + 事件源生命周期（依赖 active / 本地重载 nonce）
  useEffect(() => {
    if (active === null) return;
    if (active.builtin) {
      setBridgeStatus("builtin");
      setRecovery(false);
      return;
    }
    const iframe = iframeRef.current;
    if (iframe === null) return;
    let cancelled = false;
    setBridgeStatus("idle");
    setRecovery(false);

    const storagePrefix = `nexuscore.uipack.${active.id}.`;
    const theme = readTheme();
    const locale = navigator.language || "zh-CN";
    const packId = active.id;

    const bridge = new HostBridge({
      pack: {
        id: active.id,
        name: active.name,
        version: active.version,
        capabilities: active.capabilities,
        entry_url: active.entry_url,
        generation: active.generation,
        manifest: toBridgeManifest(active),
        builtin: false,
      },
      host: {
        version: UI_PACK_HOST_VERSION,
        locale,
        theme,
        themeTokens: null,
      },
      isBuiltin: false,
      deps: {
        postToPack: (message) => {
          const win = iframe.contentWindow;
          if (win !== null) win.postMessage(message, "*");
        },
        subscribe: (listener) => {
          const handler = (event: MessageEvent): void => {
            if (event.source !== iframe.contentWindow) return;
            listener(event.data, event.source);
          };
          window.addEventListener("message", handler);
          return () => {
            window.removeEventListener("message", handler);
          };
        },
        packWindow: () => iframe.contentWindow,
        requestApi: async ({ method, path, body, headers }) => {
          const requestHeaders: Record<string, string> = {};
          if (body !== undefined) requestHeaders["content-type"] = "application/json";
          if (headers !== undefined) {
            for (const [key, value] of Object.entries(headers)) {
              const lower = key.toLowerCase();
              if (lower === "authorization" || lower === "cookie") continue;
              requestHeaders[key] = value;
            }
          }
          const init: RequestInit = { method, headers: requestHeaders };
          if (body !== undefined) init.body = JSON.stringify(body);
          const res = await fetch(path, init);
          const text = await res.text();
          let parsed: unknown = null;
          if (text !== "") {
            try {
              parsed = JSON.parse(text) as unknown;
            } catch {
              parsed = text;
            }
          }
          return { status: res.status, body: parsed };
        },
        storage: {
          get: (key) => {
            const raw = window.localStorage.getItem(storagePrefix + key);
            if (raw === null) return undefined;
            try {
              return JSON.parse(raw) as unknown;
            } catch {
              return raw;
            }
          },
          set: (key, value) => {
            const serialized = JSON.stringify(value);
            if (serialized === undefined) throw new Error("存储值无法 JSON 序列化");
            window.localStorage.setItem(storagePrefix + key, serialized);
          },
          remove: (key) => {
            window.localStorage.removeItem(storagePrefix + key);
          },
          clear: () => {
            // 先收集前缀键再删除，避免遍历时改动集合
            const keys: string[] = [];
            for (let i = 0; i < window.localStorage.length; i += 1) {
              const key = window.localStorage.key(i);
              if (key !== null && key.startsWith(storagePrefix)) keys.push(key);
            }
            for (const key of keys) window.localStorage.removeItem(key);
          },
        },
        openManager,
        reloadActive: reloadActiveLocal,
        setTitle: (title) => {
          document.title = title;
        },
        notify: (title, body) => {
          try {
            if (typeof Notification === "undefined") return;
            const show = (): void => {
              try {
                new Notification(title, body !== undefined && body !== "" ? { body } : undefined);
              } catch {
                // 忽略通知构造失败
              }
            };
            if (Notification.permission === "granted") {
              show();
            } else if (Notification.permission === "default") {
              Notification.requestPermission()
                .then((permission) => {
                  if (permission === "granted") show();
                })
                .catch(() => {
                  // 忽略权限请求失败
                });
            }
          } catch {
            // 不可用/未授权时静默降级
          }
        },
        openExternal: (url) => {
          window.open(url, "_blank", "noopener,noreferrer");
        },
        log: (level, message) => {
          try {
            const prefix = `[ui-pack ${packId}]`;
            if (level === "error") console.error(prefix, message);
            else if (level === "warn") console.warn(prefix, message);
            else if (level === "debug") console.debug(prefix, message);
            else console.log(prefix, message);
          } catch {
            // 忽略日志失败
          }
        },
      },
      onStatus: (status) => {
        if (!cancelled) setBridgeStatus(status);
      },
      onReady: () => {
        if (!cancelled) setRecovery(false);
      },
      onTimeout: () => {
        if (!cancelled) setRecovery(true);
      },
    });

    bridge.start();
    let eventSource: HostEventSource | null = null;
    try {
      eventSource = createHostEventSource({
        onEvent: (channel, event) => {
          bridge.sendEvent(channel, event);
        },
      });
    } catch (error) {
      console.warn("[ui-pack host] 事件源启动失败", error);
    }

    return () => {
      cancelled = true;
      eventSource?.close();
      bridge.dispose();
    };
  }, [active, localReloadNonce, openManager, reloadActiveLocal]);

  const frameKey = active === null ? "" : `${active.id}:${active.generation}:${localReloadNonce}`;
  const iframeSrc = active === null ? "" : resolveIframeSrc(active);
  const iframeSandbox = active === null ? "" : active.builtin ? BUILTIN_SANDBOX : EXTERNAL_SANDBOX;
  const activeLabel = active !== null ? `${active.name} (${active.id})` : (managerActiveId ?? "未知");

  return (
    <div className="host-root" data-bridge-status={bridgeStatus}>
      {active !== null && (
        <iframe
          key={frameKey}
          ref={iframeRef}
          className="host-frame"
          title={active.name}
          src={iframeSrc}
          sandbox={iframeSandbox}
          allow="fullscreen"
          onLoad={handleFrameLoad}
          onError={() => {
            if (!active.builtin) setRecovery(true);
          }}
        />
      )}

      {fatalError === null && (active === null || loading) && (
        <div
          className="host-overlay"
          style={{ background: active?.boot?.background ?? "#0b0f14" }}
          role="status"
          aria-live="polite"
        >
          <span className="host-spinner" aria-hidden="true" />
          <p className="host-overlay-text">正在加载界面…</p>
          {active !== null && <p className="host-overlay-pack">{active.name}</p>}
        </div>
      )}

      {fatalError !== null && (
        <div className="host-overlay host-fatal" role="alert">
          <h1 className="host-fatal-title">无法连接 NexusCore 服务</h1>
          <p className="host-fatal-detail">{fatalError}</p>
          <p className="host-fatal-hint">
            请确认本地服务已启动；界面会自动重试，也可以手动重试或打开 UI 包管理器。
          </p>
          <div className="host-fatal-actions">
            <button
              type="button"
              className="host-btn host-btn-primary"
              onClick={() => {
                void runFetchActive("boot");
              }}
            >
              重试
            </button>
            <button type="button" className="host-btn" onClick={openManager}>
              打开 UI 管理器
            </button>
          </div>
        </div>
      )}

      {recovery && fatalError === null && active !== null && !active.builtin && (
        <div className="host-bar" role="alert">
          <span className="host-bar-text">
            当前界面包未响应握手（可能未接入 NexusUI SDK 或已损坏）
          </span>
          <div className="host-bar-actions">
            <button type="button" className="host-btn host-btn-sm" onClick={openManager}>
              打开 UI 管理器
            </button>
            <button
              type="button"
              className="host-btn host-btn-sm host-btn-primary"
              onClick={handleRestoreDefault}
            >
              恢复默认界面
            </button>
          </div>
        </div>
      )}

      {managerOpen && (
        <div
          className="host-manager"
          role="dialog"
          aria-modal="true"
          aria-label="UI 包管理器"
          onKeyDown={handleManagerKeyDown}
        >
          <div className="host-manager-panel">
            <header className="host-manager-head">
              <div className="host-manager-heading">
                <h1 className="host-manager-title">UI 包管理器</h1>
                <p className="host-manager-sub">当前激活：{activeLabel}</p>
              </div>
              <div className="host-manager-head-actions">
                <button
                  type="button"
                  className="host-btn host-btn-sm"
                  disabled={managerBusy}
                  onClick={handleRefreshList}
                >
                  刷新列表
                </button>
                <button
                  type="button"
                  className="host-btn host-btn-sm"
                  disabled={managerBusy}
                  onClick={handleRestoreDefault}
                >
                  恢复默认界面
                </button>
                <button type="button" className="host-btn host-btn-sm" onClick={closeManager}>
                  关闭
                </button>
              </div>
            </header>

            {managerBusy && (
              <div className="host-manager-busy" role="status">
                正在处理，请稍候…
              </div>
            )}
            {managerMessage !== null && (
              <div
                className={`host-manager-msg ${
                  managerMessage.kind === "ok" ? "host-manager-msg-ok" : "host-manager-msg-error"
                }`}
                role="status"
              >
                {managerMessage.text}
              </div>
            )}
            {listError !== null && (
              <div className="host-manager-msg host-manager-msg-error" role="alert">
                {listError}
              </div>
            )}

            <section className="host-manager-section">
              <h2 className="host-manager-section-title">导入 UI 包</h2>
              <div className="host-manager-row">
                <label className="host-manager-file">
                  <span>ZIP 文件</span>
                  <input
                    ref={zipInputRef}
                    className="host-input"
                    type="file"
                    accept=".zip,application/zip"
                    onChange={handleZipChange}
                  />
                </label>
                <button
                  type="button"
                  className="host-btn host-btn-primary"
                  disabled={managerBusy || zipFile === null}
                  onClick={handleImportZip}
                >
                  导入 ZIP
                </button>
              </div>
              <div className="host-manager-row">
                <input
                  className="host-input host-manager-path"
                  type="text"
                  value={dirPath}
                  placeholder="输入本机目录绝对路径，例如 C:\my-ui-pack"
                  onChange={(event) => {
                    setDirPath(event.target.value);
                  }}
                />
                <button
                  type="button"
                  className="host-btn host-btn-primary"
                  disabled={managerBusy || dirPath.trim() === ""}
                  onClick={handleImportDirectory}
                >
                  按目录导入
                </button>
              </div>
            </section>

            <section className="host-manager-section">
              <h2 className="host-manager-section-title">UI 包列表</h2>
              {packs.length === 0 && listError === null && (
                <p className="host-manager-empty">{managerBusy ? "正在加载…" : "暂无 UI 包"}</p>
              )}
              <ul className="host-manager-list">
                {packs.map((pack) => {
                  const isActive =
                    active !== null ? active.id === pack.id : managerActiveId === pack.id;
                  return (
                    <li key={pack.id} className="host-manager-item">
                      <div className="host-manager-item-head">
                        <div className="host-manager-item-title">
                          <strong className="host-manager-name">{pack.name}</strong>
                          <span className="host-badge">v{pack.version}</span>
                          <code className="host-manager-id">{pack.id}</code>
                          {pack.builtin && <span className="host-badge">内置</span>}
                          <span className="host-badge">{pack.source}</span>
                          {isActive && <span className="host-badge host-badge-active">active</span>}
                        </div>
                        <div className="host-manager-item-actions">
                          <button
                            type="button"
                            className="host-btn host-btn-sm host-btn-primary"
                            disabled={managerBusy}
                            onClick={() => {
                              void withManagerBusy(() => activatePack(pack.id));
                            }}
                          >
                            激活
                          </button>
                          <button
                            type="button"
                            className="host-btn host-btn-sm"
                            disabled={managerBusy}
                            onClick={() => {
                              void withManagerBusy(() => reloadPack(pack.id));
                            }}
                          >
                            重载
                          </button>
                          {!pack.builtin && (
                            <button
                              type="button"
                              className="host-btn host-btn-sm host-btn-danger"
                              disabled={managerBusy}
                              onClick={() => {
                                void withManagerBusy(() => deletePack(pack));
                              }}
                            >
                              删除
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="host-manager-meta">
                        <span>builtin：{pack.builtin ? "true" : "false"}</span>
                        <span>source：{pack.source}</span>
                        <span>
                          size_bytes：{pack.size_bytes}（{formatBytes(pack.size_bytes)}）
                        </span>
                        <span>updated_at：{pack.updated_at}</span>
                      </div>
                      {pack.description !== null && (
                        <p className="host-manager-desc">{pack.description}</p>
                      )}
                      <details className="host-manager-details">
                        <summary>查看详情</summary>
                        <pre className="host-manager-pre">{JSON.stringify(pack, null, 2)}</pre>
                      </details>
                    </li>
                  );
                })}
              </ul>
            </section>
          </div>
        </div>
      )}
    </div>
  );
}
