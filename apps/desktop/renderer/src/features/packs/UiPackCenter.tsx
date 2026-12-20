import { useCallback, useEffect, useState } from "react";
import {
  BUILTIN_UI_PACK_ID,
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

type Notice = { kind: "ok" | "error"; text: string; activationError?: string };

export function openManager(): void {
  if (window.parent !== window) {
    window.parent.postMessage({ source: "nexus-pack", type: "nexus:open-manager" }, "*");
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
    const hint = typeof nested.hint === "string" ? `（${nested.hint}）` : "";
    return `${code}: ${text}${hint}`;
  }
  return `NETWORK_ERROR: ${fallback}`;
}

async function request<T>(path: string, schema: { safeParse(value: unknown): { success: boolean; data?: T } }, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { cache: "no-store", ...init });
  let payload: unknown;
  try { payload = await response.json(); } catch { payload = undefined; }
  if (!response.ok) throw new Error(message(payload, `请求失败（HTTP ${response.status}）`));
  const parsed = schema.safeParse(payload);
  if (!parsed.success || parsed.data === undefined) throw new Error("INVALID_RESPONSE: 服务端响应格式不合法");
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
      await refresh().catch((error: unknown) => setListError(`刷新列表失败：${String(error)}`));
    } catch (error) {
      setNotice({ kind: "error", text: error instanceof Error ? error.message : String(error) });
    } finally { setBusy(false); }
  };
  const activate = async (id: string) => {
    const { active } = await request(`/api/v1/ui-packs/${encodeURIComponent(id)}/activate`, uiPackActivateResponseSchema, { method: "POST" });
    if (active.id !== id) throw new Error("服务端返回的激活包与请求不符");
    setActive(active);
  };
  const action = (id: string, kind: "activate" | "reload") => run(async () => {
    if (kind === "activate") {
      await activate(id);
      return `已激活 ${id}`;
    }
    await request(`/api/v1/ui-packs/${encodeURIComponent(id)}/reload`, uiPackReloadResponseSchema, { method: "POST" });
    return `已重载 ${id}`;
  });
  const activateImported = async (pack: UiPackView): Promise<Notice> => {
    const text = `已导入 ${pack.name}`;
    setNotice({ kind: "ok", text });
    try {
      await activate(pack.id);
      return { kind: "ok", text: `${text}，已激活，将在约 1.5 秒内热切换；可用 host.html?manager=1 或 Ctrl+Shift+U 打开宿主管理器恢复` };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { kind: "ok", text, activationError: `自动激活失败：${detail}。可在列表中手动激活。` };
    }
  };
  const importZip = () => zip && run(async () => {
    const data = await zip.arrayBuffer();
    const result = await request("/api/v1/ui-packs/import", uiPackImportResponseSchema, { method: "POST", headers: { "content-type": "application/zip" }, body: data });
    setZip(null);
    return activateImported(result.pack);
  });
  const importDirectory = () => run(async () => {
    const result = await request("/api/v1/ui-packs/import", uiPackImportResponseSchema, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source_path: directory.trim() }) });
    setDirectory("");
    return activateImported(result.pack);
  });
  const remove = (pack: UiPackView) => {
    if (pack.builtin || !window.confirm(`确定删除「${pack.name}」（${pack.id}）吗？`)) return;
    void run(async () => { await request(`/api/v1/ui-packs/${encodeURIComponent(pack.id)}`, uiPackDeleteResponseSchema, { method: "DELETE" }); return `已删除 ${pack.name}`; });
  };
  const restore = () => action(BUILTIN_UI_PACK_ID, "activate");
  const openHostManager = () => openManager();
  const manifestFor = (pack: UiPackView) => active?.id === pack.id && active.manifest !== null
    ? active.manifest
    : pack.builtin ? null : { message: "管理视图：服务端未提供清单；文件位于 files/nexus-ui-pack.json" };

  return <section className="upc" data-testid="ui-pack-center">
    <header className="upc-head"><div><p className="upc-kicker">NEXUSCORE · UI PACKS</p><h1>界面管理</h1><p>导入、切换与维护可替换的完整界面。</p></div><div className="upc-head-actions"><button type="button" disabled={busy} onClick={() => void run(async () => { await refresh(); return "列表已刷新"; })}>刷新列表</button><button type="button" className="upc-primary" disabled={busy} onClick={restore}>恢复默认界面</button><button type="button" onClick={openHostManager}>打开宿主管理器</button></div></header>
    {active && <section className="upc-active"><div><span className="upc-label">当前激活</span><h2>{active.name} <small>v{active.version}</small></h2><code>{active.id}</code></div><div className="upc-active-meta"><span>来源 · {active.source}</span><span>大小 · {bytes(active.size_bytes)}</span><span>Generation · {active.generation}</span><span>更新 · {new Date(active.updated_at).toLocaleString()}</span></div><div className="upc-capabilities">{active.capabilities.map((capability) => <span key={capability}>{capability}</span>)}</div></section>}
    {notice && <div className={`upc-notice ${notice.kind}`} role={notice.kind === "error" ? "alert" : "status"}>{notice.text}</div>}
    {notice?.activationError && <div className="upc-notice error" role="alert">{notice.activationError}</div>}
    {listError && <div className="upc-notice error" role="alert">{listError}</div>}
    <section className="upc-import"><div><span className="upc-label">快速导入</span><h2>把新界面带进来</h2><p>ZIP 适合分发；目录导入适合本地开发与反复重载。</p></div><div className="upc-import-grid"><label className="upc-drop"><strong>导入 ZIP 包</strong><span>选择包含 nexus-ui-pack.json 的 .zip 文件</span><input type="file" accept=".zip,application/zip" disabled={busy} onChange={(event) => setZip(event.target.files?.[0] ?? null)} /></label><button className="upc-primary" type="button" disabled={busy || zip === null} onClick={() => void importZip()}>{zip ? `导入 ${zip.name}` : "选择 ZIP 后导入"}</button><label className="upc-path"><span>按本地目录导入</span><input value={directory} disabled={busy} placeholder="输入本机目录绝对路径" onChange={(event) => setDirectory(event.target.value)} /></label><button className="upc-primary" type="button" disabled={busy || directory.trim() === ""} onClick={() => void importDirectory()}>导入目录</button></div></section>
    <section className="upc-list"><div className="upc-section-head"><div><span className="upc-label">已安装</span><h2>界面包列表</h2></div><span>{packs.length} 个包</span></div>{packs.length === 0 && !listError && <p className="upc-empty">暂无 UI 包</p>}<div className="upc-cards">{packs.map((pack) => { const selected = active?.id === pack.id; return <article className={`upc-card${selected ? " selected" : ""}`} key={pack.id}><div className="upc-card-top"><div className="upc-card-title"><h3>{pack.name}</h3><span className="upc-badge">v{pack.version}</span>{selected && <span className="upc-badge current">当前界面</span>}{pack.builtin && <span className="upc-badge">内置</span>}</div><code>{pack.id}</code></div><div className="upc-card-meta"><span>来源 <b>{pack.source}</b></span><span>大小 <b>{bytes(pack.size_bytes)}</b></span><span>Generation <b>{pack.generation}</b></span><span>状态 <b>{selected ? "已激活" : "已安装"}</b></span><span>更新 <b>{new Date(pack.updated_at).toLocaleString()}</b></span></div>{pack.description && <p className="upc-description">{pack.description}</p>}<div className="upc-card-bottom"><div className="upc-actions"><button type="button" className="upc-primary" disabled={busy || selected} onClick={() => void action(pack.id, "activate")}>激活</button><button type="button" disabled={busy} onClick={() => void action(pack.id, "reload")}>重载</button>{!pack.builtin && <button type="button" className="upc-danger" disabled={busy} onClick={() => remove(pack)}>删除</button>}</div><details><summary>查看清单</summary><pre>{JSON.stringify(manifestFor(pack), null, 2)}</pre></details></div></article>; })}</div></section>
    <footer className="upc-help"><strong>简明规范</strong><span>包根目录需含 nexus-ui-pack.json 与 HTML 入口；使用安全相对路径，协议版本为 1。外部 UI 在沙箱 iframe 中运行，通过 NexusUI SDK 调用宿主能力。</span><button type="button" onClick={openHostManager}>打开宿主管理器</button></footer>
    {busy && <div className="upc-busy" role="status">正在处理，请稍候…</div>}
  </section>;
}
