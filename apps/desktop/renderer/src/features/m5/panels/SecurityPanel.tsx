/**
 * 设置里的安全页：紧急停止 + 秘密扫描误报名单。
 *
 * 紧急停止用的是工作台那一个组件，全界面只有一扇闸。以前这里自己写了
 * 一套按钮、在跑清单是一坨 JSON、审计读的字段名还是错的（entry.ts，
 * 服务端给的是 at，时间一直是 undefined）。在跑和审计现在住工作台，
 * 这里不另养一份会过期的。
 */
import { useCallback, useEffect, useState } from "react";
import { fetchWithLocale } from "../../../i18n/locale.js";
import { EmergencyStopControl } from "../../desk/EmergencyStopControl.js";
import { deskText } from "../../desk/strings.js";
import { securityText as t } from "./SecurityPanel.strings.js";

interface AllowEntry { fingerprint: string; kind: string; created_at: string }

async function call(path: string, method = "GET"): Promise<Record<string, unknown>> {
  const r = await fetchWithLocale(path, { method });
  const json = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) {
    const err = json["error"] as { message?: string } | undefined;
    throw new Error(err?.message ?? `HTTP ${r.status}`);
  }
  return json;
}

export function SecurityPanel() {
  const [allowlist, setAllowlist] = useState<AllowEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await call("/api/v1/security/secret-scan/allowlist");
      setAllowlist((res["entries"] as AllowEntry[]) ?? []);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  return (
    <section className="m5-panel" aria-label={t.title}>
      <div className="m5-panel-head"><div><h3 className="m5-panel-title">{t.title}</h3><p className="m5-hint">{t.hint}</p></div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>{t.refresh}</button></div>
      {error !== null && <p className="m5-error" role="alert">{t.failed(error)}</p>}
      <EmergencyStopControl />
      <p className="m5-hint">{deskText.wizard.securityDesk}</p>
      <article className="m5-card">
        <h4 className="m5-card-title">{t.allowlist}</h4>
        {allowlist !== null && allowlist.length === 0 && <p className="m5-hint">{t.allowlistEmpty}</p>}
        {(allowlist ?? []).map((entry) => (
          <p key={entry.fingerprint}><code>{entry.kind} · {entry.fingerprint.slice(0, 12)}… · {entry.created_at}</code>{" "}
            <button type="button" className="btn btn-secondary btn-sm"
              onClick={() => void call(`/api/v1/security/secret-scan/allowlist/${encodeURIComponent(entry.fingerprint)}`, "DELETE")
                .then(load)
                .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))}>{t.remove}</button></p>
        ))}
      </article>
    </section>
  );
}
