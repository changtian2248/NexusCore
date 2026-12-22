/** B8 并发与画像实测、A9 断路器、C6 统一审计。 */
import { useState } from "react";
import { toApiError } from "../../lib/api.js";
import { deskApi } from "./api.js";
import type { DeskContext } from "./context.js";
import { compact, percent, when } from "./logic.js";
import { deskText as t } from "./strings.js";
import { Card, Empty, PanelState, Tag, useLoad } from "./ui.js";

export function DispatchPanel({ ctx }: { ctx: DeskContext }) {
  const load = useLoad(async () => {
    const [concurrency, breakers, profiles] = await Promise.all([
      deskApi.concurrency(), deskApi.breakers(), deskApi.profiles(),
    ]);
    return { concurrency, ...breakers, profiles };
  }, [], 15_000);
  const [draft, setDraft] = useState<{ global: string; per_harness: string } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const c = draft ?? (load.data
    ? { global: String(load.data.concurrency.global), per_harness: String(load.data.concurrency.per_harness) }
    : { global: "4", per_harness: "3" });

  return (
    <PanelState load={load}>
      {load.data && (
        <div className="desk-grid">
          <Card title={t.dispatch.concurrency} sub={t.dispatch.concurrencyNote}>
            <div className="desk-form">
              <label className="desk-field"><span>{t.dispatch.global}</span>
                <input className="desk-input" type="number" min={1} max={32} value={c.global}
                  onChange={(e) => setDraft({ ...c, global: e.target.value })} /></label>
              <label className="desk-field"><span>{t.dispatch.perHarness}</span>
                <input className="desk-input" type="number" min={1} max={32} value={c.per_harness}
                  onChange={(e) => setDraft({ ...c, per_harness: e.target.value })} /></label>
              {message && <p className="desk-meta" role="status">{message}</p>}
              <div><button type="button" className="btn btn-primary btn-sm" onClick={() => void (async () => {
                try {
                  const r = await deskApi.saveConcurrency({
                    global: Math.max(1, Math.floor(Number(c.global) || 4)),
                    per_harness: Math.max(1, Math.floor(Number(c.per_harness) || 3)),
                  });
                  setDraft({ global: String(r.global), per_harness: String(r.per_harness) });
                  setMessage(t.common.saved);
                } catch (cause) { setMessage(t.common.actionFailed(toApiError(cause).message)); }
              })()}>{t.dispatch.saveConcurrency}</button></div>
            </div>
          </Card>

          <Card title={t.dispatch.breakers}>
            {load.data.breakers.length === 0 ? <Empty>{t.dispatch.breakersNone}</Empty> : (
              <ul className="desk-rows">
                {load.data.breakers.map((b) => (
                  <li key={b.key}>
                    <span className={`desk-dot ${b.state === "closed" ? "is-ok" : b.state === "open" ? "is-bad" : "is-unverified"}`} aria-hidden="true" />
                    <div>
                      <p>{b.harness} <Tag tone={b.state === "open" ? "bad" : b.state === "closed" ? "ok" : "warn"}>
                        {t.dispatch.breakerStates[b.state] ?? b.state}</Tag>
                        <span className="desk-meta"> {t.dispatch.failures(String(b.consecutive_failures))}</span></p>
                      <p className="desk-meta">{[b.reason ?? b.last_class, b.recover_at ? t.overview.recoverAt(when(b.recover_at)) : null]
                        .filter(Boolean).join(" · ")}</p>
                    </div>
                    {b.state !== "closed" && (
                      <button type="button" className="btn btn-secondary btn-sm desk-push" onClick={() => void (async () => {
                        try { await deskApi.resetBreaker(b.key); await load.reload(); }
                        catch (cause) { ctx.toast("error", t.common.actionFailed(toApiError(cause).message)); }
                      })()}>{t.dispatch.reset}</button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <h4 className="desk-subhead">{t.dispatch.chains}</h4>
            {Object.keys(load.data.failover_chains).length === 0
              ? <p className="desk-meta">{t.dispatch.chainsNone}</p>
              : <ul className="desk-rows is-tight">{Object.entries(load.data.failover_chains).map(([k, v]) => (
                  <li key={k}><code>{k.slice(0, 8)} → {v.map((x) => x.slice(0, 8)).join(" → ")}</code></li>))}</ul>}
          </Card>

          <Card title={t.dispatch.profiles} sub={t.dispatch.profilesSub} span>
            {load.data.profiles.length === 0 ? <Empty>{t.dispatch.profilesNone}</Empty> : (
              <div className="desk-table-wrap"><table className="desk-table">
                <thead><tr><th>{t.budget.byModel}</th><th>{t.dispatch.profiles}</th><th>{t.dispatch.successRate}</th>
                  <th>{t.dispatch.avgTokens}</th><th>{t.dispatch.rework}</th><th>{t.dispatch.lastUsed}</th></tr></thead>
                <tbody>
                  {[...load.data.profiles]
                    .sort((a, b) => b.observed.sample_count - a.observed.sample_count)
                    .map((p) => {
                      const o = p.observed;
                      return (
                        <tr key={p.id} className={o.sample_count === 0 ? "is-dim" : undefined}>
                          <td><p>{p.label}</p>
                            <p className="desk-meta">{[p.harness_id, p.model, p.effort].filter(Boolean).join(" · ")}
                              {p.user_overridden ? ` · ${t.dispatch.overridden}` : p.source === "seed" ? ` · ${t.dispatch.seed}` : ""}</p></td>
                          <td>{o.sample_count ? t.dispatch.samples(String(o.sample_count)) : <Tag tone="warn">{t.dispatch.noSamples}</Tag>}</td>
                          <td className="desk-num">{o.sample_count ? percent(o.success_count / o.sample_count) : "—"}</td>
                          <td className="desk-num">{o.avg_tokens === null ? "—" : compact(o.avg_tokens)}</td>
                          <td className="desk-num">{o.rework_rate === null || o.rework_rate === undefined ? "—" : percent(o.rework_rate)}</td>
                          <td className="desk-meta">{when(o.last_used_at)}</td>
                        </tr>
                      );
                    })}
                </tbody>
              </table></div>
            )}
          </Card>
        </div>
      )}
    </PanelState>
  );
}

export function AuditPanel() {
  const [result, setResult] = useState("");
  const [actor, setActor] = useState("");
  const actorQuery = actor.trim();
  const load = useLoad(() => deskApi.audit({ limit: 150, ...(result ? { result } : {}), ...(actorQuery ? { actor: actorQuery } : {}) }), [result, actorQuery]);
  return (
    <>
      <div className="desk-toolbar">
        <label className="desk-inline"><span className="desk-meta">{t.audit.filterResult}</span>
          <select className="desk-input is-inline" value={result} onChange={(e) => setResult(e.target.value)}>
            <option value="">{t.common.all}</option>
            {Object.entries(t.audit.results).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select></label>
        <label className="desk-inline"><span className="desk-meta">{t.audit.filterActor}</span>
          <input className="desk-input is-inline" value={actor} placeholder="owner"
            onChange={(e) => setActor(e.target.value)} /></label>
        <span className="desk-push" />
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load.reload()}>{t.common.refresh}</button>
      </div>
      <PanelState load={load}>
        {load.data && (
          <Card title={`${t.audit.heading} · ${load.data.entries.length}`} sub={t.audit.sub} span>
            <p className="desk-meta">{load.data.not_included}</p>
            {load.data.entries.length === 0 ? <Empty>{t.audit.empty}</Empty> : (
              <div className="desk-table-wrap"><table className="desk-table">
                <thead><tr><th /><th>{t.audit.filterActor}</th><th>{t.common.detail}</th><th>{t.audit.filterResult}</th><th>{t.audit.authorization}</th></tr></thead>
                <tbody>
                  {load.data.entries.map((e) => (
                    <tr key={`${e.source}:${e.id}`}>
                      <td className="desk-meta desk-nowrap">{when(e.at)}<br /><Tag>{t.audit.sources[e.source] ?? e.source}</Tag></td>
                      <td><code title={e.actor}>{e.actor.length > 34 ? `${e.actor.slice(0, 34)}…` : e.actor}</code></td>
                      <td><p><code>{e.action}</code>{e.object_id ? <span className="desk-meta"> · {e.object_kind ?? ""} {e.object_id.slice(0, 12)}</span> : ""}</p>
                        {Object.keys(e.detail ?? {}).length > 0 && (
                          <p className="desk-meta">{Object.entries(e.detail)
                            .filter(([, v]) => v !== null && v !== "")
                            .slice(0, 4).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v).slice(0, 60) : String(v).slice(0, 90)}`).join(" · ")}</p>
                        )}</td>
                      <td><Tag tone={["denied", "rejected", "failed"].includes(e.result) ? "bad" : ["allowed", "approved", "executed"].includes(e.result) ? "ok" : undefined}>
                        {t.audit.results[e.result] ?? e.result}</Tag></td>
                      <td className="desk-meta">{e.authorization ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            )}
          </Card>
        )}
      </PanelState>
    </>
  );
}
