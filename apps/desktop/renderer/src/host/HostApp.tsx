import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { UI_PACK_CREDENTIAL_HEADER, UI_PACK_HOST_VERSION, uiPackActiveResponseSchema, uiPackCredentialResponseSchema, type UiPackActive } from "@nexuscore/contracts";
import { HostBridge, describeError, isManagerHotkey, resolveIframeSrc, type HostBridgeStatus } from "./bridge.js";
import { createHostEventSource, type HostEventSource } from "./events.js";
import { UiPackCenter } from "../features/packs/UiPackCenter.js";
import { getLocale } from "../i18n/locale.js";
import { hostText } from "./HostApp.strings.js";
import { fetchWithLocale } from "../i18n/locale.js";

type BridgeStatusView = HostBridgeStatus | "builtin";
type BridgeManifest = { boot?: { timeout_ms?: number }; start_path?: string | null } | null;
const BUILTIN_SANDBOX = "allow-scripts allow-forms allow-popups allow-modals allow-same-origin";
const EXTERNAL_SANDBOX = "allow-scripts allow-forms allow-popups allow-modals";

function initialManagerOpen(): boolean {
  return new URLSearchParams(window.location.search).get("manager") === "1" || window.location.hash === "#manager";
}
function readTheme(): "light" | "dark" {
  return document.documentElement.dataset["theme"] === "light" ? "light" : "dark";
}
function toBridgeManifest(active: UiPackActive): BridgeManifest {
  if (active.manifest === null) return null;
  const manifest: { boot?: { timeout_ms?: number }; start_path?: string | null } = { start_path: active.manifest.start_path ?? null };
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
  const [managerOpen, setManagerOpen] = useState(initialManagerOpen);
  const [localReloadNonce, setLocalReloadNonce] = useState(0);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const activeRef = useRef<UiPackActive | null>(null);
  const requestSeq = useRef(0);
  const pollInFlight = useRef(false);
  const bootStarted = useRef(false);
  const loadTimer = useRef<number | null>(null);

  const clearLoadTimer = useCallback(() => {
    if (loadTimer.current !== null) window.clearTimeout(loadTimer.current);
    loadTimer.current = null;
  }, []);
  const openManager = useCallback(() => setManagerOpen(true), []);
  const closeManager = useCallback(() => setManagerOpen(false), []);
  const switchActive = useCallback((next: UiPackActive, force: boolean) => {
    const prev = activeRef.current;
    const same = prev !== null && prev.id === next.id && prev.generation === next.generation && prev.entry_url === next.entry_url;
    if (same && !force) return;
    activeRef.current = next;
    setActive(next);
    if (!same) { clearLoadTimer(); setRecovery(false); setLoading(true); setBridgeStatus(next.builtin ? "builtin" : "idle"); }
  }, [clearLoadTimer]);
  const loadActive = useCallback(async () => {
    const response = await fetchWithLocale("/api/v1/ui-packs/active", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const parsed = uiPackActiveResponseSchema.safeParse(await response.json() as unknown);
    if (!parsed.success) throw new Error(hostText.theActiveUiPackResponse);
    return parsed.data.active;
  }, []);
  const runFetchActive = useCallback(async (mode: "boot" | "poll" | "action") => {
    const seq = ++requestSeq.current;
    try {
      const next = await loadActive();
      if (seq !== requestSeq.current) return null;
      setFatalError(null); switchActive(next, mode === "boot"); return next;
    } catch (error) {
      if (seq === requestSeq.current && mode === "boot") setFatalError(describeError(error));
      return null;
    }
  }, [loadActive, switchActive]);
  const pollActive = useCallback(() => {
    if (pollInFlight.current) return;
    pollInFlight.current = true;
    void runFetchActive("poll").finally(() => { pollInFlight.current = false; });
  }, [runFetchActive]);
  const reloadActiveLocal = useCallback(() => {
    const current = activeRef.current;
    if (!current) return;
    clearLoadTimer(); setLoading(true); setRecovery(false); setBridgeStatus(current.builtin ? "builtin" : "idle");
    setLocalReloadNonce((value) => value + 1);
  }, [clearLoadTimer]);

  const handleFrameLoad = useCallback(() => {
    clearLoadTimer();
    loadTimer.current = window.setTimeout(() => { loadTimer.current = null; setLoading(false); }, 120);
  }, [clearLoadTimer]);
  const handleManagerKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeManager(); }
  }, [closeManager]);

  useEffect(() => {
    if (bootStarted.current) return;
    bootStarted.current = true;
    void runFetchActive("boot");
  }, [runFetchActive]);
  useEffect(() => {
    // D13：1.5 秒轮询活跃 UI 包太密了。聚焦和切回来都会立刻拉，
    // 定时器只当兜底，窗口藏着时不拉。
    const timer = window.setInterval(() => { if (!document.hidden) pollActive(); }, 10_000);
    const onFocus = () => pollActive();
    const onVisibility = () => { if (document.visibilityState === "visible") pollActive(); };
    window.addEventListener("focus", onFocus); document.addEventListener("visibilitychange", onVisibility);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onVisibility); };
  }, [pollActive]);
  useEffect(() => clearLoadTimer, [clearLoadTimer]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && managerOpen) { event.preventDefault(); closeManager(); }
      else if (isManagerHotkey(event)) { event.preventDefault(); setManagerOpen((value) => !value); }
    };
    window.addEventListener("keydown", onKeyDown);
    const onHash = () => { if (window.location.hash === "#manager") openManager(); };
    window.addEventListener("hashchange", onHash);
    return () => { window.removeEventListener("keydown", onKeyDown); window.removeEventListener("hashchange", onHash); };
  }, [managerOpen, closeManager, openManager]);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as { source?: unknown; type?: unknown } | null;
      if (data?.source === "nexus-pack" && data.type === "nexus:open-manager") openManager();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [openManager]);
  useEffect(() => {
    if (!active?.builtin) return;
    const iframe = iframeRef.current;
    if (!iframe) return;
    let attached: Window | null = null;
    const onKey = (event: KeyboardEvent) => { if (isManagerHotkey(event)) { event.preventDefault(); openManager(); } };
    const detach = () => { attached?.removeEventListener("keydown", onKey); attached = null; };
    const attach = () => { detach(); const win = iframe.contentWindow; if (win) { win.addEventListener("keydown", onKey); attached = win; } };
    attach(); iframe.addEventListener("load", attach);
    return () => { iframe.removeEventListener("load", attach); detach(); };
  }, [active, localReloadNonce, openManager]);
  useEffect(() => {
    if (!active || active.builtin) { if (active?.builtin) { setBridgeStatus("builtin"); setRecovery(false); } return; }
    const iframe = iframeRef.current;
    if (!iframe) return;
    let cancelled = false;
    setBridgeStatus("idle"); setRecovery(false);
    const storagePrefix = `nexuscore.uipack.${active.id}.`;
    let credentialRef: string | null = null;
    let credentialInFlight: Promise<string | null> | null = null;
    const packCredential = (): Promise<string | null> => {
      if (credentialRef !== null) return Promise.resolve(credentialRef);
      credentialInFlight ??= (async () => {
        try {
          const response = await fetchWithLocale(`/api/v1/ui-packs/${active.id}/credential`, { method: "POST" });
          if (!response.ok) return null;
          const parsed = uiPackCredentialResponseSchema.safeParse(await response.json() as unknown);
          credentialRef = parsed.success ? parsed.data.credential : null;
          return credentialRef;
        } catch { return null; } finally { credentialInFlight = null; }
      })();
      return credentialInFlight;
    };
    const bridge = new HostBridge({
      pack: { id: active.id, name: active.name, version: active.version, capabilities: active.capabilities, entry_url: active.entry_url, generation: active.generation, manifest: toBridgeManifest(active), builtin: false },
      host: { version: UI_PACK_HOST_VERSION, locale: getLocale(), theme: readTheme(), themeTokens: null },
      isBuiltin: false,
      deps: {
        postToPack: (message) => iframe.contentWindow?.postMessage(message, "*"),
        subscribe: (listener) => {
          const handler = (event: MessageEvent) => { if (event.source === iframe.contentWindow) listener(event.data, event.source); };
          window.addEventListener("message", handler); return () => window.removeEventListener("message", handler);
        },
        packWindow: () => iframe.contentWindow,
        requestApi: async ({ method, path, body, headers }) => {
          // C4：凭据由宿主持有，包见不到。网关只重建 Authorization，
          // 自定义头透传到服务端，服务端见到它就把身份降成这个包
          // 再按能力表判——桥上那道被绕过也还有这道。
          const attempt = async (credential: string | null) => {
            const requestHeaders: Record<string, string> = {};
            if (body !== undefined) requestHeaders["content-type"] = "application/json";
            if (headers) for (const [key, value] of Object.entries(headers)) if (!["authorization", "cookie", UI_PACK_CREDENTIAL_HEADER].includes(key.toLowerCase())) requestHeaders[key] = value;
            if (credential !== null) requestHeaders[UI_PACK_CREDENTIAL_HEADER] = credential;
            const init: RequestInit = { method, headers: requestHeaders };
            if (body !== undefined) init.body = JSON.stringify(body);
            const response = await fetchWithLocale(path, init); const text = await response.text();
            let parsed: unknown = null; if (text) { try { parsed = JSON.parse(text) as unknown; } catch { parsed = text; } }
            return { status: response.status, body: parsed };
          };
          const first = await attempt(await packCredential());
          // 403 可能是凭据过期/服务端重启后失效：重取一枚再试一次。
          // 真超声明的调用第二次还是 403，不会因为重试就放行。
          if (first.status !== 403) return first;
          credentialRef = null;
          const fresh = await packCredential();
          return fresh === null ? first : attempt(fresh);
        },
        storage: {
          get: (key) => { const raw = localStorage.getItem(storagePrefix + key); if (raw === null) return undefined; try { return JSON.parse(raw) as unknown; } catch { return raw; } },
          set: (key, value) => { const serialized = JSON.stringify(value); if (serialized === undefined) throw new Error(hostText.theStoredValueCanT); localStorage.setItem(storagePrefix + key, serialized); },
          remove: (key) => localStorage.removeItem(storagePrefix + key),
          clear: () => { const keys: string[] = []; for (let i = 0; i < localStorage.length; i += 1) { const key = localStorage.key(i); if (key?.startsWith(storagePrefix)) keys.push(key); } keys.forEach((key) => localStorage.removeItem(key)); },
        },
        openManager, reloadActive: reloadActiveLocal,
        setTitle: (title) => { document.title = title; },
        notify: (title, body) => {
          if (typeof Notification === "undefined") return;
          const show = () => { try { new Notification(title, body ? { body } : undefined); } catch { /* ignore */ } };
          if (Notification.permission === "granted") show();
          else if (Notification.permission === "default") void Notification.requestPermission().then((permission) => { if (permission === "granted") show(); }).catch(() => undefined);
        },
        openExternal: (url) => { window.open(url, "_blank", "noopener,noreferrer"); },
        log: (level, message) => { const prefix = `[ui-pack ${active.id}]`; if (level === "error") console.error(prefix, message); else if (level === "warn") console.warn(prefix, message); else if (level === "debug") console.debug(prefix, message); else console.log(prefix, message); },
      },
      onStatus: (status) => { if (!cancelled) setBridgeStatus(status); },
      onReady: () => { if (!cancelled) setRecovery(false); },
      onTimeout: () => { if (!cancelled) setRecovery(true); },
    });
    bridge.start();
    let eventSource: HostEventSource | null = null;
    try { eventSource = createHostEventSource({ onEvent: (channel, event) => bridge.sendEvent(channel, event) }); } catch (error) { console.warn(hostText.uiPackHostEventSource, error); }
    return () => { cancelled = true; eventSource?.close(); bridge.dispose(); };
  }, [active, localReloadNonce, openManager, reloadActiveLocal]);

  const frameKey = active ? `${active.id}:${active.generation}:${localReloadNonce}` : "";
  return <div className="host-root" data-bridge-status={bridgeStatus}>
    {active && <iframe key={frameKey} ref={iframeRef} className="host-frame" title={active.name} src={resolveIframeSrc(active)} sandbox={active.builtin ? BUILTIN_SANDBOX : EXTERNAL_SANDBOX} allow="fullscreen" onLoad={handleFrameLoad} onError={() => { if (!active.builtin) setRecovery(true); }} />}
    {fatalError === null && (active === null || loading) && <div className="host-overlay" style={{ background: active?.boot?.background ?? "var(--surface-inset)" }} role="status" aria-live="polite"><span className="host-spinner" aria-hidden="true" /><p className="host-overlay-text">{hostText.loadingTheInterface}</p>{active && <p className="host-overlay-pack">{active.name}</p>}</div>}
    {fatalError && <div className="host-overlay host-fatal" role="alert"><h1 className="host-fatal-title">{hostText.canTReachTheNexusCore}</h1><p className="host-fatal-detail">{fatalError}</p><p className="host-fatal-hint">{hostText.makeSureTheLocalService}</p><div className="host-fatal-actions"><button type="button" className="host-btn host-btn-primary" onClick={() => { void runFetchActive("boot"); }}>{hostText.retry}</button><button type="button" className="host-btn" onClick={openManager}>{hostText.openTheUiManager}</button></div></div>}
    {recovery && fatalError === null && active && !active.builtin && <div className="host-bar" role="alert"><span className="host-bar-text">{hostText.theCurrentInterfacePackDidn}</span><div className="host-bar-actions"><button type="button" className="host-btn host-btn-sm" onClick={openManager}>{hostText.openTheUiManager}</button><button type="button" className="host-btn host-btn-sm host-btn-primary" onClick={() => { void fetchWithLocale("/api/v1/ui-packs/nexus-default/activate", { method: "POST" }).then(() => runFetchActive("action")); }}>{hostText.restoreTheDefaultInterface}</button></div></div>}
    {managerOpen && <div className="host-manager" role="dialog" aria-modal="true" aria-label={hostText.interfaceManager} onKeyDown={handleManagerKeyDown}><div className="host-manager-panel"><button className="host-manager-close" type="button" onClick={closeManager} aria-label={hostText.closeTheManager}>{hostText.close}</button><UiPackCenter /></div></div>}
  </div>;
}
