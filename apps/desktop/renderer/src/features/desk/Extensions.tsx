/**
 * D8 + B9 同一块活：MCP / Skills / 插件 / 规则查看、启停、诊断、编辑。
 * B17 观察面也挂这里，不做第二套扩展页。
 *
 * 生效口径照服务端的 runtime_injection 显示：MCP 只接 Claude 家、规则真注入、
 * Skill/插件是清单。开关是真的，但它够得着哪写在卡片上。
 */
import { useEffect, useState } from "react";
import { commonText } from "../../i18n/common.js";
import { toApiError } from "../../lib/api.js";
import { deskApi, type ExtensionList, type ExtensionView } from "./api.js";
import type { DeskContext } from "./context.js";
import { parseEnv, splitLines, when } from "./logic.js";
import { deskText as t } from "./strings.js";
import { Card, Empty, PanelState, Tag, useLoad } from "./ui.js";

export function ExtensionCard({ ctx, ext, onChanged }: {
  ctx: DeskContext; ext: ExtensionView; onChanged?: (() => void) | undefined;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [content, setContent] = useState(String(ext.config["content"] ?? ""));
  const [command, setCommand] = useState(String(ext.config["command"] ?? ""));
  const [args, setArgs] = useState(Array.isArray(ext.config["args"]) ? (ext.config["args"] as string[]).join("\n") : "");
  useEffect(() => {
    if (editing) return;
    setContent(String(ext.config["content"] ?? ""));
    setCommand(String(ext.config["command"] ?? ""));
    setArgs(Array.isArray(ext.config["args"]) ? (ext.config["args"] as string[]).join("\n") : "");
  }, [editing, ext.updated_at, ext.config]);
  const diag = ext.last_diagnostic;
  const envKeys = ext.config["env"] && typeof ext.config["env"] === "object" ? Object.keys(ext.config["env"] as object) : [];

  const act = async (name: string, fn: () => Promise<string | null>) => {
    setBusy(name); setMessage(null);
    try { setMessage(await fn()); onChanged?.(); }
    catch (cause) { const e = toApiError(cause); setMessage(e.hint ? `${e.message}${commonText.openParen}${e.hint}${commonText.closeParen}` : e.message); }
    finally { setBusy(null); }
  };

  return (
    <article className={`desk-ext${ext.enabled ? " is-on" : ""}`}>
      <header>
        <span className={`desk-dot ${ext.enabled ? "is-ok" : "is-unverified"}`} aria-hidden="true" />
        <b>{ext.name}</b>
        <Tag>{t.extensions.kinds[ext.kind] ?? ext.kind}</Tag>
        <Tag tone={ext.enabled ? "ok" : undefined}>{ext.enabled ? t.extensions.enabled : t.extensions.disabled}</Tag>
        <Tag tone={ext.runtime_injection.startsWith("wired") ? "ok" : "warn"}>
          {t.extensions.injection[ext.runtime_injection] ?? ext.runtime_injection}</Tag>
        <span className="desk-meta desk-push">{ext.harness ?? t.extensions.allHarnesses} · {ext.workspace_path ?? t.extensions.global}</span>
      </header>
      {ext.injection_note && <p className="desk-meta tone-warn">{ext.injection_note}</p>}
      {ext.kind === "mcp" && (
        <>
          <p className="desk-mono">{String(ext.config["command"] ?? "")}
            {Array.isArray(ext.config["args"]) ? ` ${(ext.config["args"] as string[]).join(" ")}` : ""}</p>
          {envKeys.length > 0 && <p className="desk-meta">{t.extensions.envMasked}{commonText.colon}{envKeys.join(", ")}{commonText.openParen}••••••{commonText.closeParen}</p>}
          <p className="desk-meta">
            {ext.tools ? `${t.extensions.tools(String(ext.tools.length))}${commonText.colon}${ext.tools.slice(0, 14).join(", ")}${ext.tools.length > 14 ? " …" : ""}` : t.extensions.toolsNone}
          </p>
          {diag && (
            <p className={`desk-meta ${diag.ok ? "" : "tone-bad"}`} role={diag.ok ? undefined : "alert"}>
              {diag.ok ? t.extensions.diagOk : `${t.extensions.diagBad}${commonText.colon}${diag.error ?? ""}`}
              {diag.at ? ` · ${when(diag.at)}` : ""}
              {diag.tools_changed ? ` · ${diag.warning ?? t.extensions.toolsChanged}` : ""}
            </p>
          )}
          {!ext.enabled && <p className="desk-meta">{t.extensions.enableMcpNote}</p>}
        </>
      )}
      {ext.kind !== "mcp" && typeof ext.config["content"] === "string" && !editing && (
        <pre className="desk-content">{String(ext.config["content"]).slice(0, 600)}</pre>
      )}
      {editing && (
        <div className="desk-form">
          {ext.kind === "mcp" ? (
            <>
              <label className="desk-field"><span>{t.extensions.command}</span>
                <input className="desk-input" value={command} onChange={(e) => setCommand(e.target.value)} /></label>
              <label className="desk-field"><span>{t.extensions.args}</span>
                <textarea className="desk-input" rows={3} value={args} onChange={(e) => setArgs(e.target.value)} /></label>
              <p className="desk-meta tone-warn">{t.extensions.commandChanged}</p>
            </>
          ) : (
            <label className="desk-field"><span>{t.extensions.content}</span>
              <textarea className="desk-input" rows={6} value={content} onChange={(e) => setContent(e.target.value)} /></label>
          )}
          <span className="desk-inline">
            <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null}
              onClick={() => void act("save", async () => {
                await deskApi.patchExtension(ext.id, ext.kind === "mcp"
                  ? { config: { command: command.trim(), args: splitLines(args) } }
                  : { content });
                setEditing(false); return t.common.saved;
              })}>{t.common.save}</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(false)}>{t.common.cancel}</button>
          </span>
        </div>
      )}
      {message && <p className="desk-meta" role="status">{message}
        {message === t.extensions.approvalSent && <> <button type="button" className="desk-link" onClick={() => ctx.go("inbox")}>{t.extensions.goInbox}</button></>}</p>}
      <footer>
        {ext.enabled
          ? <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null}
              onClick={() => void act("off", async () => { await deskApi.disableExtension(ext.id); return null; })}>{t.extensions.disable}</button>
          : <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null}
              onClick={() => void act("on", async () => {
                const r = await deskApi.enableExtension(ext.id);
                return r.approval ? t.extensions.approvalSent : null;
              })}>{t.extensions.enable}</button>}
        {ext.kind === "mcp" && (
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null}
            onClick={() => void act("diag", async () => {
              const r = await deskApi.diagnoseExtension(ext.id);
              return r.diagnostic.ok ? t.extensions.diagOk : `${t.extensions.diagBad}${commonText.colon}${r.diagnostic.error ?? ""}`;
            })}>{busy === "diag" ? t.extensions.diagnosing : t.extensions.diagnose}</button>
        )}
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing((e) => !e)}>{t.common.edit}</button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null}
          onClick={() => { if (window.confirm(t.extensions.deleteConfirm(ext.name))) void act("del", async () => { await deskApi.deleteExtension(ext.id); return null; }); }}>
          {t.common.delete}</button>
      </footer>
    </article>
  );
}

function ExtensionForm({ ctx, onDone }: { ctx: DeskContext; onDone: () => void }) {
  const [kind, setKind] = useState("mcp");
  const [name, setName] = useState("");
  const [harness, setHarness] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [envText, setEnvText] = useState("");
  const [content, setContent] = useState("");
  const [priority, setPriority] = useState("100");
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setError(null);
    const { env, badLine } = parseEnv(envText);
    if (badLine) { setError(`${t.extensions.env}${commonText.colon}${badLine}`); return; }
    try {
      await deskApi.createExtension({
        kind, name: name.trim(),
        ...(harness ? { harness } : {}),
        ...(workspace.trim() ? { workspace_path: workspace.trim() } : {}),
        ...(kind === "mcp"
          ? { config: { command: command.trim(), args: splitLines(args), ...(Object.keys(env).length ? { env } : {}) } }
          : { content, ...(kind === "rule" ? { priority: Number(priority) || 100 } : {}) }),
      });
      onDone();
    } catch (cause) { const e = toApiError(cause); setError(e.hint ? `${e.message}${commonText.openParen}${e.hint}${commonText.closeParen}` : e.message); }
  };
  return (
    <div className="desk-form is-grid">
      <label className="desk-field"><span>{t.extensions.kinds["mcp"]} / Skill / {t.extensions.kinds["rule"]}</span>
        <select className="desk-input" value={kind} onChange={(e) => setKind(e.target.value)}>
          {Object.entries(t.extensions.kinds).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select></label>
      <label className="desk-field"><span>{t.extensions.name}</span>
        <input className="desk-input" value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label className="desk-field"><span>{t.extensions.harness}</span>
        <select className="desk-input" value={harness} onChange={(e) => setHarness(e.target.value)}>
          <option value="">{t.extensions.allHarnesses}</option>
          {ctx.harnesses.filter((h) => h.id !== "mock").map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
        </select></label>
      <label className="desk-field"><span>{t.extensions.workspace}</span>
        <input className="desk-input" value={workspace} onChange={(e) => setWorkspace(e.target.value)} /></label>
      {kind === "mcp" ? (
        <>
          <label className="desk-field"><span>{t.extensions.command}</span>
            <input className="desk-input" value={command} placeholder="node" onChange={(e) => setCommand(e.target.value)} /></label>
          <label className="desk-field"><span>{t.extensions.args}</span>
            <textarea className="desk-input" rows={2} value={args} onChange={(e) => setArgs(e.target.value)} /></label>
          <label className="desk-field is-wide"><span>{t.extensions.env}</span>
            <textarea className="desk-input" rows={2} value={envText} onChange={(e) => setEnvText(e.target.value)} /></label>
        </>
      ) : (
        <>
          <label className="desk-field is-wide"><span>{t.extensions.content}</span>
            <textarea className="desk-input" rows={5} value={content} onChange={(e) => setContent(e.target.value)} /></label>
          {kind === "rule" && <label className="desk-field"><span>{t.extensions.priority}</span>
            <input className="desk-input" inputMode="numeric" value={priority} onChange={(e) => setPriority(e.target.value)} /></label>}
        </>
      )}
      {error && <p className="desk-meta tone-bad" role="alert">{error}</p>}
      <div><button type="button" className="btn btn-primary btn-sm" disabled={!name.trim()} onClick={() => void submit()}>
        {t.extensions.newExtension}</button></div>
    </div>
  );
}

export function ExtensionsView({ ctx, data, onChanged }: { ctx: DeskContext; data: ExtensionList; onChanged?: (() => void) | undefined }) {
  return (
    <>
      <p className="desk-presence">{t.extensions.wiredHarnesses(data.wired_harnesses.join(", "))} {t.extensions.catalogNote}</p>
      <div className="desk-stack">
        {data.builtin.map((b) => (
          <article key={b.id} className="desk-ext is-on">
            <header><span className="desk-dot is-ok" aria-hidden="true" /><b>{b.name}</b>
              <Tag>{t.extensions.kinds[b.kind] ?? b.kind}</Tag><Tag tone="ok">{t.extensions.builtin}</Tag>
              <Tag tone="ok">{t.extensions.enabled}</Tag></header>
            <p className="desk-meta">{b.note}</p>
          </article>
        ))}
        {data.items.map((ext) => <ExtensionCard key={ext.id} ctx={ctx} ext={ext} onChanged={onChanged} />)}
      </div>
      {data.items.length === 0 && <Empty>{t.extensions.empty}</Empty>}
    </>
  );
}

export function ExtensionsPanel({ ctx }: { ctx: DeskContext }) {
  const load = useLoad(() => deskApi.extensions());
  const [adding, setAdding] = useState(false);
  const [filter, setFilter] = useState("");
  return (
    <PanelState load={load}>
      {load.data && (
        <Card title={t.extensions.heading} sub={t.extensions.sub} span
          action={<span className="desk-inline">
            <select className="desk-input is-inline" value={filter} aria-label={t.extensions.heading}
              onChange={(e) => setFilter(e.target.value)}>
              <option value="">{t.common.all}</option>
              {Object.entries(t.extensions.kinds).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setAdding((a) => !a)}>{t.extensions.newExtension}</button>
          </span>}>
          {adding && <ExtensionForm ctx={ctx} onDone={() => { setAdding(false); void load.reload(); }} />}
          <ExtensionsView ctx={ctx} onChanged={() => void load.reload()}
            data={{ ...load.data, items: load.data.items.filter((i) => !filter || i.kind === filter) }} />
        </Card>
      )}
    </PanelState>
  );
}
