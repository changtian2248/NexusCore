import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { BUILTIN_UI_PACK_ID, UI_PACK_PREVIEW_TOKENS, UI_PACK_CREDENTIAL_HEADER, UI_PACK_HOST_VERSION, uiPackActiveResponseSchema, uiPackCredentialResponseSchema, type UiPackActive } from "@nexuscore/contracts";
import { HostBridge, describeError, isManagerHotkey, resolveIframeSrc, type HostBridgeStatus } from "./bridge.js";
import { createHostEventSource, type HostEventSource } from "./events.js";
import { UiPackCenter } from "../features/packs/UiPackCenter.js";
import { useLocale } from "../i18n/locale.js";
import { InterfaceSounds } from "../lib/interfaceSounds.js";
import { applyAppearance, forSkin, useAppearance } from "../lib/appearance.js";
import { useTheme } from "../lib/theme.js";
import { ActivePack, OPEN_MANAGER, PACK_CHANGE, skinOf } from "../lib/themePack.js";
import { LogoMark } from "../components/Icons.js";
import { Workbench } from "../App.js";
import { EmberLight } from "../themes/ember/EmberLight.js";
import { ThemeBoot, useThemeBoot } from "./ThemeBoot.js";
import { soundFor } from "./workbenchSounds.js";
import { AudioEngine } from "./AudioEngine.js";
import { hostText } from "./HostApp.strings.js";
import { fetchWithLocale } from "../i18n/locale.js";

type BridgeStatusView = HostBridgeStatus | "builtin";
type BridgeManifest = { boot?: { timeout_ms?: number }; start_path?: string | null } | null;
const BUILTIN_SANDBOX = "allow-scripts allow-forms allow-popups allow-modals allow-same-origin";
const EXTERNAL_SANDBOX = "allow-scripts allow-forms allow-popups allow-modals";

function initialManagerOpen(): boolean {
  return new URLSearchParams(window.location.search).get("manager") === "1" || window.location.hash === "#manager";
}
// 只有原有安全恢复入口可信。内置主题与导入包一样使用不透明源。
function isRecovery(active: UiPackActive): boolean {
  return active.builtin && active.id === BUILTIN_UI_PACK_ID && active.entry_url === "/index.html";
}
function toBridgeManifest(active: UiPackActive): BridgeManifest {
  if (active.manifest === null) return null;
  const manifest: { boot?: { timeout_ms?: number }; start_path?: string | null } = { start_path: active.manifest.start_path ?? null };
  const timeoutMs = active.manifest.boot?.timeout_ms;
  if (timeoutMs !== undefined) manifest.boot = { timeout_ms: timeoutMs };
  return manifest;
}

export function HostApp() {
  const [audio] = useState(() => new AudioEngine());
  const [active, setActive] = useState<UiPackActive | null>(null);
  const settings = useAppearance(!!active);
  const playSound = useCallback((key: Parameters<AudioEngine["play"]>[0]) => audio.play(key), [audio]);
  const { locale } = useLocale();
  const bridgeRef = useRef<HostBridge | null>(null);
  const skin = skinOf(active);
  const appearance = forSkin(settings, skin);
  const theme = useTheme(skin === "ember" || skin === "abyss" ? "dark" : undefined);
  const { resolved } = theme;
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (skin) root.dataset["skin"] = skin;
    applyAppearance(settings);
    // 社区主题只允许四个校验过的十六进制颜色影响工作台，禁止导入任意 CSS。
    if (skin === "custom") {
      for (const name of UI_PACK_PREVIEW_TOKENS) {
        const value = active?.manifest?.theme?.tokens?.[name];
        if (value && /^#[a-f0-9]{6}$/i.test(value)) root.style.setProperty(name, value);
      }
    }
    return () => {
      delete root.dataset["skin"];
      if (skin === "custom") for (const name of UI_PACK_PREVIEW_TOKENS) root.style.removeProperty(name);
    };
  }, [active, skin]);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [bridgeStatus, setBridgeStatus] = useState<BridgeStatusView>("idle");
  const [recovery, setRecovery] = useState(false);
  const [managerOpen, setManagerOpen] = useState(initialManagerOpen);
  const [workbenchReady, setWorkbenchReady] = useState(false);
  const { startup, dismiss } = useThemeBoot(active, settings, managerOpen || recovery);
  // 影片全屏覆盖时不让看不见的背景争用解码时间。淡出开始即恢复真实偏好。
  const [revealed, setRevealed] = useState(false);
  const reveal = useCallback(() => setRevealed(true), []);
  const backgroundIntensity = startup?.skin === "ember" && !revealed ? 0 : appearance.intensity;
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
    bridgeRef.current?.deactivate();
    activeRef.current = next;
    setActive(next);
    if (!same) { clearLoadTimer(); setRecovery(false); setLoading(!skinOf(prev) || !skinOf(next)); setBridgeStatus(isRecovery(next) ? "builtin" : "idle"); }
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
    clearLoadTimer(); setLoading(true); setRecovery(false); setBridgeStatus(isRecovery(current) ? "builtin" : "idle");
    bridgeRef.current?.deactivate();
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
    // 设置和包管理器走即时刷新。可见时给 CLI 激活留出 1.5s 内完成的余量。
    const timer = window.setInterval(() => { if (!document.hidden) pollActive(); }, 1200);
    const onFocus = () => pollActive();
    const onVisibility = () => { if (document.visibilityState === "visible") pollActive(); };
    window.addEventListener("focus", onFocus); document.addEventListener("visibilitychange", onVisibility);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onVisibility); };
  }, [pollActive]);
  useEffect(() => clearLoadTimer, [clearLoadTimer]);
  useEffect(() => {
    const refresh = () => { void runFetchActive("action"); };
    const fromRecovery = (event: MessageEvent) => {
      if (event.origin === window.location.origin && event.source === iframeRef.current?.contentWindow &&
          activeRef.current && isRecovery(activeRef.current) && event.data?.type === PACK_CHANGE) refresh();
    };
    window.addEventListener(PACK_CHANGE, refresh);
    window.addEventListener(OPEN_MANAGER, openManager);
    window.addEventListener("message", fromRecovery);
    return () => {
      window.removeEventListener(PACK_CHANGE, refresh);
      window.removeEventListener(OPEN_MANAGER, openManager);
      window.removeEventListener("message", fromRecovery);
    };
  }, [openManager, runFetchActive]);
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
    if (!active || !isRecovery(active)) return;
    const iframe = iframeRef.current;
    if (!iframe) return;
    let attached: Window | null = null;
    const onKey = (event: KeyboardEvent) => { if (isManagerHotkey(event)) { event.preventDefault(); openManager(); } };
    const detach = () => { attached?.removeEventListener("keydown", onKey); attached = null; };
    const attach = () => { detach(); const win = iframe.contentWindow; if (win) { win.addEventListener("keydown", onKey); attached = win; } };
    attach(); iframe.addEventListener("load", attach);
    return () => { iframe.removeEventListener("load", attach); detach(); };
  }, [active, appearance.ready, localReloadNonce, openManager]);
  useEffect(() => {
    const retry = () => { if (!document.querySelector(".theme-boot")) audio.retry(); };
    window.addEventListener("pointerdown", retry, true);
    window.addEventListener("keydown", retry, true);
    return () => {
      window.removeEventListener("pointerdown", retry, true);
      window.removeEventListener("keydown", retry, true);
    };
  }, [audio]);
  useLayoutEffect(() => {
    if (!active || !appearance.ready || isRecovery(active)) {
      if (active && isRecovery(active)) { setBridgeStatus("builtin"); setRecovery(false); }
      return;
    }
    const iframe = iframeRef.current;
    if (!iframe) return;
    let cancelled = false;
    setBridgeStatus("idle"); setRecovery(false);
    const manifest = active.manifest;
    audio.activate({
      id: active.id, generation: active.generation,
      audio: manifest?.schema_version === 2 ? manifest.audio : undefined,
    }, appearance);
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
      host: {
        version: UI_PACK_HOST_VERSION, locale, theme: resolved, themeTokens: manifest?.theme?.tokens ?? null,
        reduceMotion: appearance.reduced, motionIntensity: backgroundIntensity, soundEnabled: appearance.soundEnabled,
        powerSaver: appearance.powerSaver, meteors: appearance.meteors,
      },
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
        playSound,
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
      onReady: () => { if (!cancelled) { setRecovery(false); audio.ready(); } },
      onTimeout: () => { if (!cancelled) setRecovery(true); },
    });
    bridgeRef.current = bridge;
    bridge.start();
    let eventSource: HostEventSource | null = null;
    try { if (active.capabilities.includes("events")) eventSource = createHostEventSource({ onEvent: (channel, event) => bridge.sendEvent(channel, event) }); } catch (error) { console.warn(hostText.uiPackHostEventSource, error); }
    return () => {
      cancelled = true;
      eventSource?.close();
      bridge.dispose();
      bridgeRef.current = null;
      audio.dispose();
    };
  }, [active, appearance.ready, localReloadNonce, openManager, reloadActiveLocal, audio]);

  // 偏好变化不能销毁桥、重播启动声或中断在途调用。
  useLayoutEffect(() => { audio.update(appearance); }, [audio, appearance]);
  useEffect(() => {
    bridgeRef.current?.notifyMotion(appearance.reduced, backgroundIntensity, {
      powerSaver: appearance.powerSaver, meteors: appearance.meteors,
    });
  }, [appearance.reduced, backgroundIntensity, appearance.powerSaver, appearance.meteors]);
  useEffect(() => {
    bridgeRef.current?.notifyTheme(resolved, active?.manifest?.theme?.tokens ?? null, appearance.soundEnabled);
  }, [resolved, active, appearance.soundEnabled]);
  useEffect(() => { bridgeRef.current?.notifyLocale(locale); }, [locale]);

  const frameKey = active ? `${active.id}:${active.generation}:${localReloadNonce}` : "";
  return <div className="host-root" data-bridge-status={bridgeStatus} data-pack={active?.id}>
    {active && appearance.ready && <iframe key={frameKey} ref={iframeRef} className="host-frame" aria-hidden={skin ? true : undefined} tabIndex={skin ? -1 : undefined} title={active.name} src={resolveIframeSrc(active)} sandbox={isRecovery(active) ? BUILTIN_SANDBOX : EXTERNAL_SANDBOX} allow="fullscreen; autoplay 'none'" onLoad={handleFrameLoad} onError={() => { if (!isRecovery(active)) setRecovery(true); }} />}
    {skin === "ember" && workbenchReady && !startup && !managerOpen && <EmberLight
      reduceMotion={appearance.reduced} motionIntensity={appearance.intensity} powerSaver={appearance.powerSaver} />}
    {skin && appearance.ready && <ActivePack.Provider value={active}>
      <div className="host-workbench" inert={managerOpen || !!startup}
        onClickCapture={e => { const key = soundFor(e); if (key) audio.play(key); }}
        onMouseOver={appearance.hoverSound ? e => { const key = soundFor(e); if (key) audio.play(key); } : undefined}>
        <InterfaceSounds.Provider value={playSound}><Workbench theme={theme} onReadyChange={setWorkbenchReady} /></InterfaceSounds.Provider>
      </div>
    </ActivePack.Provider>}
    {fatalError === null && (active === null || loading) && <div className="host-overlay" style={{ background: active?.boot?.background ?? "var(--surface-inset)" }} role="status" aria-live="polite"><LogoMark size={42} /><p className="host-overlay-text">{hostText.loadingTheInterface}</p></div>}
    {startup && <ThemeBoot startup={startup} active={active} audio={audio} ready={workbenchReady && bridgeStatus === "ready"} reveal={reveal} dismiss={dismiss} />}
    {fatalError && <div className="host-overlay host-fatal" role="alert"><h1 className="host-fatal-title">{hostText.canTReachTheNexusCore}</h1><p className="host-fatal-detail">{fatalError}</p><p className="host-fatal-hint">{hostText.makeSureTheLocalService}</p><div className="host-fatal-actions"><button type="button" className="host-btn host-btn-primary" onClick={() => { void runFetchActive("boot"); }}>{hostText.retry}</button><button type="button" className="host-btn" onClick={openManager}>{hostText.openTheUiManager}</button></div></div>}
    {recovery && fatalError === null && active && !isRecovery(active) && <div className="host-bar" role="alert"><span className="host-bar-text">{hostText.theCurrentInterfacePackDidn}</span><div className="host-bar-actions"><button type="button" className="host-btn host-btn-sm" onClick={openManager}>{hostText.openTheUiManager}</button><button type="button" className="host-btn host-btn-sm host-btn-primary" onClick={() => { void fetchWithLocale("/api/v1/ui-packs/nexus-default/activate", { method: "POST" }).then(() => runFetchActive("action")); }}>{hostText.restoreTheDefaultInterface}</button></div></div>}
    {managerOpen && <div className="host-manager" role="dialog" aria-modal="true" aria-label={hostText.interfaceManager} onKeyDown={handleManagerKeyDown}><div className="host-manager-panel"><button className="host-manager-close" type="button" onClick={closeManager} aria-label={hostText.closeTheManager}>{hostText.close}</button><UiPackCenter /></div></div>}
  </div>;
}
