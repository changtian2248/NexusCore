import { useCallback, useEffect, useRef, useState } from "react";
import {
  BUILTIN_UI_PACK_ID,
  UI_PACK_CAPABILITY_INFO,
  uiPackConfirmCapabilitiesResponseSchema,
  uiPackActiveResponseSchema,
  uiPackActivateResponseSchema,
  uiPackDeleteResponseSchema,
  uiPackImportResponseSchema,
  uiPackListResponseSchema,
  uiPackReloadResponseSchema,
  type UiPackActive,
  type UiPackView,
} from "@nexuscore/contracts";
import "./UiPackCenter.css";
import { uiPackText } from "./UiPackCenter.strings.js";
import { OPEN_MANAGER, refreshHost } from "../../lib/themePack.js";
import { commonText } from "../../i18n/common.js";
import { fetchWithLocale, getLocale } from "../../i18n/locale.js";

type Notice = { kind: "ok" | "error"; text: string; activationError?: string };

export function openManager(): void {
  if (window.parent !== window) {
    window.parent.postMessage({ source: "nexus-pack", type: "nexus:open-manager" }, "*");
    return;
  }
  if (typeof document !== "undefined" && document.getElementById("host-root")) {
    window.dispatchEvent(new Event(OPEN_MANAGER));
    return;
  }
  window.location.href = new URL("./host.html?manager=1", window.location.href).href;
}

function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function message(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object") {
    const data = payload as { code?: unknown; message?: unknown; hint?: unknown; error?: unknown };
    const nested = data.error && typeof data.error === "object" ? data.error as typeof data : data;
    const code = typeof nested.code === "string" ? nested.code : "HTTP_ERROR";
    const text = typeof nested.message === "string" ? nested.message : fallback;
    const hint = typeof nested.hint === "string" ? `${commonText.openParen}${nested.hint}${commonText.closeParen}` : "";
    return `${code}: ${text}${hint}`;
  }
  return `NETWORK_ERROR: ${fallback}`;
}

async function request<T>(path: string, schema: { safeParse(value: unknown): { success: boolean; data?: T } }, init?: RequestInit): Promise<T> {
  const response = await fetchWithLocale(path, { cache: "no-store", ...init });
  let payload: unknown;
  try { payload = await response.json(); } catch { payload = undefined; }
  if (!response.ok) throw new Error(message(payload, uiPackText.requestFailedHttp(response.status)));
  const parsed = schema.safeParse(payload);
  if (!parsed.success || parsed.data === undefined) throw new Error(uiPackText.iNVALIDRESPONSETheServiceResponse);
  return parsed.data;
}

export function UiPackCenter() {
  const [packs, setPacks] = useState<UiPackView[]>([]);
  const [active, setActive] = useState<UiPackActive | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [listError, setListError] = useState("");
  const [directory, setDirectory] = useState("");
  const [zip, setZip] = useState<File | null>(null);
  const zipInputRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    const [list, current] = await Promise.all([
      request("/api/v1/ui-packs", uiPackListResponseSchema),
      request("/api/v1/ui-packs/active", uiPackActiveResponseSchema),
    ]);
    setPacks(list.packs);
    setActive(current.active);
    setListError("");
  }, []);
  useEffect(() => { void refresh().catch((error: unknown) => setListError(String(error))); }, [refresh]);

  const run = async (task: () => Promise<string | Notice>) => {
    if (busy) return;
    setBusy(true); setNotice(null);
    try {
      const result = await task();
      setNotice(typeof result === "string" ? { kind: "ok", text: result } : result);
      await refresh().catch((error: unknown) => setListError(uiPackText.refreshingTheListFailed(String(error))));
    } catch (error) {
      setNotice({ kind: "error", text: error instanceof Error ? error.message : String(error) });
    } finally { setBusy(false); }
  };
  const activate = async (id: string) => {
    const { active } = await request(`/api/v1/ui-packs/${encodeURIComponent(id)}/activate`, uiPackActivateResponseSchema, { method: "POST" });
    if (active.id !== id) throw new Error(uiPackText.theActivePackTheService);
    setActive(active);
    refreshHost();
  };
  const action = (id: string, kind: "activate" | "reload") => run(async () => {
    if (kind === "activate") {
      await activate(id);
      return uiPackText.activated(id);
    }
    await request(`/api/v1/ui-packs/${encodeURIComponent(id)}/reload`, uiPackReloadResponseSchema, { method: "POST" });
    refreshHost();
    return uiPackText.reloaded(id);
  });
  const activateImported = async (pack: UiPackView, dropped: string[] = []): Promise<Notice> => {
    // C4：「装了不能激活」。能力没确认的包导入后停在列表里等用户看清，
    // 不再自动激活——自动激活正是旧版把全 API 送出去的那一步。
    if (!pack.capabilities_confirmed) {
      const base = uiPackText.importedNeedsConfirm(pack.name);
      return { kind: "ok", text: dropped.length > 0 ? `${base} ${uiPackText.droppedLegacy(dropped.join(", "))}` : base };
    }
    const text = uiPackText.imported(pack.name);
    setNotice({ kind: "ok", text });
    try {
      await activate(pack.id);
      return { kind: "ok", text: uiPackText.activatedTheHotSwitchHappens(text) };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { kind: "ok", text, activationError: uiPackText.automaticActivationFailedYouCan(detail) };
    }
  };
  const importZip = () => zip && run(async () => {
    const data = await zip.arrayBuffer();
    const result = await request("/api/v1/ui-packs/import", uiPackImportResponseSchema, { method: "POST", headers: { "content-type": "application/zip" }, body: data });
    setZip(null);
    if (zipInputRef.current) zipInputRef.current.value = "";
    return activateImported(result.pack, result.dropped_capabilities);
  });
  const importDirectory = () => run(async () => {
    const result = await request("/api/v1/ui-packs/import", uiPackImportResponseSchema, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source_path: directory.trim() }) });
    setDirectory("");
    return activateImported(result.pack, result.dropped_capabilities);
  });
  const remove = (pack: UiPackView) => {
    if (pack.builtin || !window.confirm(uiPackText.delete(pack.name, pack.id))) return;
    void run(async () => { await request(`/api/v1/ui-packs/${encodeURIComponent(pack.id)}`, uiPackDeleteResponseSchema, { method: "DELETE" }); if (active?.id === pack.id) refreshHost(); return uiPackText.deleted(pack.name); });
  };
  const confirmCaps = (pack: UiPackView) => run(async () => {
    await request(`/api/v1/ui-packs/${encodeURIComponent(pack.id)}/confirm-capabilities`, uiPackConfirmCapabilitiesResponseSchema, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capabilities: pack.capabilities }) });
    return uiPackText.confirmed(pack.name);
  });
  const riskLabel = (risk: string) => risk === "high" ? uiPackText.riskHigh : risk === "medium" ? uiPackText.riskMedium : uiPackText.riskLow;
  const capabilityBlock = (pack: UiPackView) => pack.builtin ? null : <div className="upc-capability-detail">
    <strong>{uiPackText.capabilitiesTitle}</strong>
    {pack.capabilities.length === 0 ? <p>{uiPackText.zeroCapabilities}</p> : <ul>{pack.capabilities.map((cap) => { const info = UI_PACK_CAPABILITY_INFO[cap]; return <li key={cap}><span className={`upc-risk ${info.risk}`}>{riskLabel(info.risk)}</span><b>{info.title[getLocale()]}</b><code>{cap}</code><span>{info.meaning[getLocale()]}</span></li>; })}</ul>}
    <p className="upc-never">{uiPackText.neverAvailable}</p>
    {!pack.capabilities_confirmed && <div className="upc-notice error" role="alert">{uiPackText.needsConfirmation}<button type="button" className="upc-primary" disabled={busy} onClick={() => void confirmCaps(pack)}>{uiPackText.confirmCapabilities}</button></div>}
    {pack.capabilities_confirmed && pack.capabilities_confirmed_at && <p>{uiPackText.confirmedAt(new Date(pack.capabilities_confirmed_at).toLocaleString())}</p>}
  </div>;
  const restore = () => action(BUILTIN_UI_PACK_ID, "activate");
  const openHostManager = () => openManager();
  const manifestFor = (pack: UiPackView) => active?.id === pack.id && active.manifest !== null
    ? active.manifest
    : pack.schema_version === 2 ? { schema_version: 2, theme_role: pack.theme_role, theme: pack.theme, boot: pack.boot, audio: pack.audio } : { message: uiPackText.managementViewTheServiceDidn };

  return <section className="upc" data-testid="ui-pack-center">
    <header className="upc-head"><div><p className="upc-kicker">NEXUSCORE · UI PACKS</p><h1>{uiPackText.interfaceManagement}</h1><p>{uiPackText.importSwitchAndMaintainReplaceable}</p></div><div className="upc-head-actions"><button type="button" disabled={busy} onClick={() => void run(async () => { await refresh(); return uiPackText.listRefreshed; })}>{uiPackText.refreshList}</button><button type="button" className="upc-primary" disabled={busy} onClick={restore}>{uiPackText.restoreTheDefaultInterface}</button><button type="button" onClick={openHostManager}>{uiPackText.openTheHostManager}</button></div></header>
    {active && <section className="upc-active"><div><span className="upc-label">{uiPackText.currentlyActive}</span><h2>{active.name} <small>v{active.version}</small></h2><code>{active.id}</code></div><div className="upc-active-meta"><span>{uiPackText.source}{active.source}</span><span>{uiPackText.size}{bytes(active.size_bytes)}</span><span>Generation · {active.generation}</span><span>{uiPackText.updated}{new Date(active.updated_at).toLocaleString()}</span></div><div className="upc-capabilities">{active.capabilities.map((capability) => <span key={capability}>{capability}</span>)}</div></section>}
    {notice && <div className={`upc-notice ${notice.kind}`} role={notice.kind === "error" ? "alert" : "status"}>{notice.text}</div>}
    {notice?.activationError && <div className="upc-notice error" role="alert">{notice.activationError}</div>}
    {listError && <div className="upc-notice error" role="alert">{listError}</div>}
    <section className="upc-import"><div><span className="upc-label">{uiPackText.quickImport}</span><h2>{uiPackText.bringInANewInterface}</h2><p>{uiPackText.zipSuitsDistributionDirectoryImports}</p></div><div className="upc-import-grid"><label className="upc-drop"><strong>{uiPackText.importAZipPack}</strong><span>{uiPackText.pickAZipFileThat}</span><input ref={zipInputRef} type="file" accept=".zip,application/zip" disabled={busy} onChange={(event) => setZip(event.target.files?.[0] ?? null)} /></label><button className="upc-primary" type="button" disabled={busy || zip === null} onClick={() => void importZip()}>{zip ? uiPackText.import(zip.name) : uiPackText.pickAZipToImport}</button><label className="upc-path"><span>{uiPackText.importFromALocalDirectory}</span><input value={directory} disabled={busy} placeholder={uiPackText.enterTheAbsolutePathOf} onChange={(event) => setDirectory(event.target.value)} /></label><button className="upc-primary" type="button" disabled={busy || directory.trim() === ""} onClick={() => void importDirectory()}>{uiPackText.importDirectory}</button></div></section>
    <section className="upc-list"><div className="upc-section-head"><div><span className="upc-label">{uiPackText.installed}</span><h2>{uiPackText.interfacePacks}</h2></div><span>{packs.length}{uiPackText.packs}</span></div>{packs.length === 0 && !listError && <p className="upc-empty">{uiPackText.noUiPacksYet}</p>}<div className="upc-cards">{packs.map((pack) => { const selected = active?.id === pack.id; return <article className={`upc-card${selected ? " selected" : ""}`} key={pack.id}><div className="upc-card-top"><div className="upc-card-title"><h3>{pack.name}</h3><span className="upc-badge">v{pack.version}</span>{selected && <span className="upc-badge current">{uiPackText.currentInterface}</span>}{pack.builtin && <span className="upc-badge">{uiPackText.builtIn}</span>}</div><code>{pack.id}</code></div><div className="upc-card-meta"><span>{uiPackText.source2}<b>{pack.source}</b></span><span>{uiPackText.size2}<b>{bytes(pack.size_bytes)}</b></span><span>Generation <b>{pack.generation}</b></span><span>{uiPackText.status}<b>{selected ? uiPackText.active : uiPackText.installed}</b></span><span>{uiPackText.updated2}<b>{new Date(pack.updated_at).toLocaleString()}</b></span></div>{pack.description && <p className="upc-description">{pack.description}</p>}{capabilityBlock(pack)}<div className="upc-card-bottom"><div className="upc-actions"><button type="button" className="upc-primary" disabled={busy || selected || !pack.capabilities_confirmed} onClick={() => void action(pack.id, "activate")}>{uiPackText.activate}</button><button type="button" disabled={busy || pack.id === BUILTIN_UI_PACK_ID} onClick={() => void action(pack.id, "reload")}>{uiPackText.reload}</button>{!pack.builtin && <button type="button" className="upc-danger" disabled={busy} onClick={() => remove(pack)}>{uiPackText.delete2}</button>}</div><details><summary>{uiPackText.viewManifest}</summary><pre>{JSON.stringify(manifestFor(pack), null, 2)}</pre></details></div></article>; })}</div></section>
    <footer className="upc-help"><strong>{uiPackText.theShortVersionOfThe}</strong><span>{uiPackText.aPackSRootNeeds}</span><button type="button" onClick={openHostManager}>{uiPackText.openTheHostManager}</button></footer>
    {busy && <div className="upc-busy" role="status">{uiPackText.workingOneMoment}</div>}
  </section>;
}
