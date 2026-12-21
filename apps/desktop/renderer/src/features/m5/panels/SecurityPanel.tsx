/**
 * C6/C5 安全面：紧急停止、在跑清单、统一审计、秘密扫描误报名单。
 * 智能体和 UI 包都碰不到这些端点，这里只有你本人能按。
 */
import { useCallback, useEffect, useState } from "react";
import { fetchWithLocale } from "../../../i18n/locale.js";
import { securityText as t } from "./SecurityPanel.strings.js";

interface StopState { engaged: boolean; engaged_at?: string | null; reason?: string | null }
interface AuditEntry { ts: string; actor: string; action: string; result: string; object_id?: string | null }
interface AllowEntry { fingerprint: string; kind: string; created_at: string }

async function call(path: string, method = "GET", body?: unknown): Promise<Record<string, unknown>> {
  const r = await fetchWithLocale(path, {
    method,
    ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const json = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new Error(JSON.stringify(json["error"] ?? r.status));
  return json;
}

export function SecurityPanel() {
  const [state, setState] = useState<StopState | null>(null);
  const [running, setRunning] = useState<unknown>(null);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [allowlist, setAllowlist] = useState<AllowEntry[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [stop, auditRes, allowRes] = await Promise.all([
        call("/api/v1/security/emergency-stop"),
        call("/api/v1/security/audit?limit=50"),
        call("/api/v1/security/secret-scan/allowlist"),
      ]);
      setState(stop["state"] as StopState);
      setRunning(stop["running"]);
      setAudit((auditRes["entries"] as AuditEntry[]) ?? []);
      setAllowlist((allowRes["entries"] as AllowEntry[]) ?? []);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const act = async (fn: () => Promise<unknown>) => {
    try { await fn(); await load(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  return (
    <section className="m5-panel" aria-label={t.title}>
      <div className="m5-panel-head"><div><h3 className="m5-panel-title">{t.title}</h3><p className="m5-hint">{t.hint}</p></div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>{t.refresh}</button></div>
      {error !== null && <p className="m5-error" role="alert">{t.failed(error)}</p>}
      <article className="m5-card">
        <p role="status">{state?.engaged ? t.engaged : t.clear}{state?.engaged && state.reason ? ` (${state.reason})` : ""}</p>
        {state?.engaged
          ? <button type="button" className="btn btn-primary" onClick={() => void act(() => call("/api/v1/security/emergency-stop/release", "POST", {}))}>{t.release}</button>
          : <button type="button" className="btn btn-danger" onClick={() => { if (window.confirm(t.confirmEngage)) void act(() => call("/api/v1/security/emergency-stop/engage", "POST", {})); }}>{t.engage}</button>}
        <h4 className="m5-card-title">{t.running}</h4>
        <pre className="m5-hint">{running === null || JSON.stringify(running).includes('"turns":[]') ? t.nothingRunning : JSON.stringify(running, null, 2)}</pre>
      </article>
      <article className="m5-card">
        <h4 className="m5-card-title">{t.allowlist}</h4>
        {allowlist.length === 0 && <p className="m5-hint">{t.allowlistEmpty}</p>}
        {allowlist.map((entry) => (
          <p key={entry.fingerprint}><code>{entry.kind} · {entry.fingerprint.slice(0, 12)}… · {entry.created_at}</code>{" "}
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void act(() => call(`/api/v1/security/secret-scan/allowlist/${entry.fingerprint}`, "DELETE"))}>{t.remove}</button></p>
        ))}
      </article>
      <article className="m5-card">
        <h4 className="m5-card-title">{t.audit}</h4>
        <p className="m5-hint">{t.auditHint}</p>
        {audit.map((entry, i) => (
          <p key={`${entry.ts}-${i}`}><code>{entry.ts} · {entry.actor} · {entry.action} · {entry.result}{entry.object_id ? ` · ${entry.object_id}` : ""}</code></p>
        ))}
      </article>
    </section>
  );
}
