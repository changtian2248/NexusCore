/** B16 预算仪表板 + 账本导出 + 浪费复盘。预算不再埋在设置第七层（D12）。 */
import { useState } from "react";
import { toApiError } from "../../lib/api.js";
import { deskApi, downloadLedger, type BudgetDashboard, type LedgerAgg, type WasteReview } from "./api.js";
import type { DeskContext } from "./context.js";
import { compact, full, percent, when } from "./logic.js";
import { deskText as t, SERVER_UNKNOWN_KEY } from "./strings.js";
import { Bars, Card, DayColumns, Empty, PanelState, Stat, useLoad } from "./ui.js";

const aggRows = (rows: LedgerAgg[], label: (k: string) => string = (k) => k) =>
  rows.filter((r) => r.key && r.key !== SERVER_UNKNOWN_KEY || r.tokens > 0).slice(0, 10).map((r) => ({
    key: r.key, label: r.key === SERVER_UNKNOWN_KEY ? t.common.unknown : label(r.key), value: r.tokens,
    note: `${t.common.calls(String(r.calls))}${r.cache_hit_rate !== null ? ` · ${t.budget.cacheHit} ${percent(r.cache_hit_rate)}` : ""}`,
  }));

export function BudgetView({ ctx, days, dashboard, waste }: {
  ctx: DeskContext; days: number; dashboard: BudgetDashboard; waste: WasteReview;
}) {
  const missionName = (id: string) => id.slice(0, 8);
  const teamName = (id: string) => ctx.teams.find((x) => x.id === id)?.name ?? id.slice(0, 8);
  return (
    <>
      <div className="desk-stats">
        <Stat label={`${t.budget.total} · ${t.budget.days(String(days))}`} value={compact(dashboard.total.tokens)}
          note={`${full(dashboard.total.tokens)} token · ${t.common.calls(String(dashboard.total.calls))}`} />
        <Stat label={t.budget.output} value={compact(dashboard.total.output_tokens)}
          note={dashboard.total.tokens ? `${t.budget.share} ${percent(dashboard.total.output_tokens / dashboard.total.tokens)}` : undefined} />
        <Stat label={t.budget.burn} value={compact(dashboard.burn_rate_tokens_per_hour)} note={t.budget.burnNote} />
      </div>
      {dashboard.total.calls === 0 ? <Card span><Empty>{t.budget.empty}</Empty></Card> : (
        <div className="desk-grid">
          <Card title={t.budget.byDay} span><DayColumns days={days} rows={dashboard.by_day} /></Card>
          <Card title={t.budget.byHarness}><Bars rows={aggRows(dashboard.by_harness)} /></Card>
          <Card title={t.budget.byModel}><Bars rows={aggRows(dashboard.by_model)} /></Card>
          <Card title={t.budget.byEntry}><Bars rows={aggRows(dashboard.by_entry)} /></Card>
          <Card title={t.budget.byTeam}><Bars rows={aggRows(dashboard.by_team.filter((r) => r.key !== SERVER_UNKNOWN_KEY), teamName)} /></Card>
          <Card title={t.budget.byMission}><Bars rows={aggRows(dashboard.by_mission.filter((r) => r.key !== SERVER_UNKNOWN_KEY), missionName)} /></Card>
          <Card title={t.budget.waste} sub={t.budget.wasteSub}>
            <p className="desk-meta">{t.budget.failedSpend(String(waste.failed_spend.calls), full(waste.failed_spend.tokens))}</p>
            {waste.top_findings.length === 0 ? <p className="desk-body">{t.budget.wasteNone}</p>
              : waste.top_findings.map((f) => (
                <div key={f.kind}>
                  <h4 className="desk-subhead">{t.budget.wasteKinds[f.kind] ?? f.kind}</h4>
                  <ul className="desk-rows is-tight">
                    {f.items.slice(0, 5).map((item, i) => (
                      <li key={i}><code>{String(item["title"] ?? item["combo_key"] ?? item["model"] ?? item["harness"] ?? "")}</code>
                        <span className="desk-meta">{Object.entries(item)
                          .filter(([k, v]) => !["title", "combo_key", "task_id"].includes(k) && v !== null)
                          .map(([k, v]) => `${k} ${typeof v === "number" ? compact(v) : String(v)}`).join(" · ")}</span></li>
                    ))}
                  </ul>
                </div>
              ))}
            <p className="desk-meta">{waste.note}</p>
          </Card>
          <Card title={t.budget.biggest} span>
            {waste.biggest_calls.length === 0 ? <Empty>{t.common.none}</Empty> : (
              <div className="desk-table-wrap"><table className="desk-table">
                <thead><tr><th>{t.budget.total}</th><th>{t.budget.byHarness}</th><th>{t.budget.byEntry}</th><th>{t.budget.output}</th><th /></tr></thead>
                <tbody>{waste.biggest_calls.map((c, i) => (
                  <tr key={String(c["id"] ?? i)}>
                    <td className="desk-num">{full(Number(c["total_tokens"] ?? 0))}</td>
                    <td>{String(c["harness"] ?? "—")}</td><td>{String(c["entry"] ?? "—")}</td>
                    <td className="desk-num">{full(Number(c["output_tokens"] ?? 0))}</td>
                    <td className="desk-meta">{when(String(c["created_at"] ?? ""))}</td>
                  </tr>))}</tbody>
              </table></div>
            )}
          </Card>
        </div>
      )}
      <p className="desk-presence">{dashboard.comparability_note} {t.budget.capsNote}</p>
    </>
  );
}

export function BudgetPanel({ ctx }: { ctx: DeskContext }) {
  const [days, setDays] = useState(30);
  const load = useLoad(async () => {
    const [dashboard, waste] = await Promise.all([deskApi.dashboard(days), deskApi.waste(Math.min(days, 30))]);
    return { dashboard, waste };
  }, [days]);
  const download = async (format: "csv" | "json") => {
    try { await downloadLedger(format, days); }
    catch (cause) { ctx.toast("error", t.common.actionFailed(toApiError(cause).message)); }
  };
  return (
    <>
      <div className="desk-toolbar" role="group" aria-label={t.budget.range}>
        {[7, 30, 90].map((d) => (
          <button key={d} type="button" className={`btn btn-sm ${days === d ? "btn-primary" : "btn-ghost"}`}
            aria-pressed={days === d} onClick={() => setDays(d)}>{t.budget.days(String(d))}</button>
        ))}
        <span className="desk-push" />
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void download("csv")}>{t.budget.exportCsv}</button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void download("json")}>{t.budget.exportJson}</button>
      </div>
      <PanelState load={load}>
        {load.data && <BudgetView ctx={ctx} days={days} {...load.data} />}
      </PanelState>
    </>
  );
}
