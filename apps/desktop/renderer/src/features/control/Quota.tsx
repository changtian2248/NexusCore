import { lazy } from "../../i18n/locale.js";
import { ct } from "./strings.js";
import { useState, useEffect } from "react";
import { PanelState, Card } from "../desk/ui.js";
import { usePanel } from "./shared.js";
type Pool = {
  id: string;
  label: string;
  provider_id: string;
  account_id: string | null;
  instance_id: string | null;
  window_kind: string;
  custom_minutes: number | null;
  source: string;
  source_detail: string | null;
  remaining: number | null;
  limit: number | null;
  used: number | null;
  unit: string;
  resets_at: string | null;
  cooldown_active: boolean;
  remaining_seconds: number | null;
  paused_items_count: number;
  editable: boolean;
};
type Cool = {
  id: string;
  harness: string;
  source: string;
  state: string;
  reason: string;
  remaining_seconds: number;
  auto_resume: boolean;
  paused_items_count: number;
  resumed_summary: Record<string, unknown> | null;
};
type Snapshot = { windows: Pool[]; cooldowns: Cool[]; active_cooldown_count: number; generated_at: string };
const periods: Record<string, string> = lazy(() => ({
  five_hours: ct.fiveHours,
  day: ct.daily,
  week: ct.weekly,
  month: ct.monthly,
}));
export function originLabel(s: string) {
  return (
    ({ official: ct.official, manual: ct.manual, estimated: ct.estimated } as Record<string, string>)[s] ??
    ct.unknownSource
  );
}
export function duration(seconds: number | null) {
  if (seconds == null) return ct.timeUnknown;
  if (seconds <= 0) return ct.awaitingConfirmation;
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}
function Clock({ seconds }: { seconds: number | null }) {
  const [elapsed, tick] = useState(0);
  useEffect(() => {
    if (!seconds) return;
    const start = Date.now();
    const timer = setInterval(() => tick(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [seconds]);
  return (
    <strong>
      {ct.cooldown + " "}
      {duration(seconds == null ? null : seconds - elapsed)}
    </strong>
  );
}
export function Quota({ mobile = false }: { mobile?: boolean }) {
  const { load, data, save, busy, error } = usePanel<Snapshot>("quota-center", 15000);
  return (
    <Card
      title={ct.quotaCenter}
      sub={
        data
          ? ct.coolingDown +
            " " +
            data.active_cooldown_count +
            " " +
            ct.updated +
            " " +
            new Date(data.generated_at).toLocaleTimeString()
          : undefined
      }
    >
      <PanelState load={load}>
        {data && (
          <div className="nc-control">
            <div className="nc-pools">
              {data.windows.map((w) => (
                <article key={w.id}>
                  <div className="nc-line">
                    <b>{w.label}</b>
                    <span className="m5-tag" title={w.source_detail ?? ""}>
                      {originLabel(w.source)}
                    </span>
                  </div>
                  <small>
                    {[
                      w.provider_id,
                      w.account_id,
                      w.instance_id,
                      periods[w.window_kind] ??
                        (w.custom_minutes == null ? ct.timeUnknown : w.custom_minutes + " " + ct.minutes),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </small>
                  <p>
                    {ct.remaining + " "}
                    <strong>{w.remaining?.toLocaleString() ?? ct.unknown}</strong> /{" "}
                    {w.limit?.toLocaleString() ?? ct.unknown} {w.unit}
                  </p>
                  {w.limit != null && w.limit > 0 && w.remaining != null && (
                    <progress aria-label={ct.remainingQuota} max={w.limit} value={w.remaining} />
                  )}
                  <small>
                    {ct.used + " "}
                    {w.used?.toLocaleString() ?? ct.unknown}
                    {w.resets_at && " " + ct.resets + " " + new Date(w.resets_at).toLocaleString()}
                  </small>
                  {w.cooldown_active && (
                    <p>
                      <Clock key={data.generated_at} seconds={w.remaining_seconds} /> {" " + ct.paused}{" "}
                      {w.paused_items_count}
                    </p>
                  )}
                  {!mobile && w.editable && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        confirm(ct.deleteThisQuotaWindow) &&
                        void save("DELETE", undefined, "/windows/" + encodeURIComponent(w.id))
                      }
                    >
                      {ct.delete}
                    </button>
                  )}
                </article>
              ))}
            </div>
            {!data.windows.length && <p>{ct.noQuotaWindows}</p>}
            {data.cooldowns.map((c) => (
              <article key={c.id}>
                <div className="nc-line">
                  <b>
                    {c.harness} · {originLabel(c.source)}
                  </b>
                  {c.state === "active" ? (
                    <Clock key={data.generated_at} seconds={c.remaining_seconds} />
                  ) : c.state === "resumed" ? (
                    ct.resumed
                  ) : (
                    ct.cleared
                  )}
                </div>
                {c.reason} {" " + ct.paused + " "}
                {c.paused_items_count} {" " + ct.autoResume}
                {c.auto_resume ? ct.on : ct.off}
                {!mobile && c.state === "active" && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      confirm(ct.endThisCooldownEarly) &&
                      void save("POST", {}, "/cooldowns/" + encodeURIComponent(c.id) + "/clear")
                    }
                  >
                    {ct.endEarly}
                  </button>
                )}
                {c.resumed_summary && (
                  <small>
                    {Object.entries(c.resumed_summary)
                      .filter(([, v]) => typeof v === "number")
                      .map(([k, v]) => k + " " + v)
                      .join(" · ")}
                  </small>
                )}
              </article>
            ))}
            {!mobile && (
              <details>
                <summary>{ct.addManualWindow}</summary>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const f = e.currentTarget;
                    const fields = Object.fromEntries(new FormData(f));
                    void save(
                      "POST",
                      { ...fields, source: "manual", limit: Number(fields.limit), used: Number(fields.used) },
                      "/windows",
                      () => f.reset(),
                    );
                  }}
                >
                  <label>
                    {ct.providerID + " "}
                    <input name="provider_id" required />
                  </label>
                  <label>
                    {ct.window + " "}
                    <select name="window_kind">
                      {Object.entries(periods).map(([id, label]) => (
                        <option key={id} value={id}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {ct.unit + " "}
                    <select name="unit">
                      {["tokens", "requests", "credits", "usd", "percent"].map((u) => (
                        <option key={u}>{u}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {ct.limit + " "}
                    <input type="number" step="any" min="0" name="limit" required />
                  </label>
                  <label>
                    {ct.used + " "}
                    <input type="number" step="any" min="0" name="used" required />
                  </label>
                  <button disabled={busy}>{ct.saveWindow}</button>
                </form>
              </details>
            )}
            {error}
          </div>
        )}
      </PanelState>
    </Card>
  );
}
