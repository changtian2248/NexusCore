/** B15 在跑清单 + B13 唤醒列表。关窗会停的警告读服务端的同一份原文。 */
import { useState } from "react";
import { commonText } from "../../i18n/common.js";
import { toApiError } from "../../lib/api.js";
import { deskApi, type DiagnosticsSnapshot, type WakeRow } from "./api.js";
import type { DeskContext } from "./context.js";
import { EmergencyStopControl } from "./EmergencyStopControl.js";
import { browserTimezone, duration, full, wakeResultLabel, wakeScheduleLabel, when } from "./logic.js";
import { deskText as t } from "./strings.js";
import { Card, Empty, PanelState, Tag, useLoad } from "./ui.js";

export function RunningPanel({ ctx }: { ctx: DeskContext }) {
  const load = useLoad(() => deskApi.running(), [], 5_000);
  const [message, setMessage] = useState<string | null>(null);
  const stop = async (kind: string, id: string, label: string) => {
    if (!window.confirm(t.running.stopConfirm(label))) return;
    try {
      const r = await deskApi.stopOne(kind, id);
      setMessage(r.detail);
      await load.reload();
    } catch (cause) { setMessage(t.common.actionFailed(toApiError(cause).message)); }
  };
  return (
    <>
      <EmergencyStopControl onChanged={() => void load.reload()} />
      <PanelState load={load}>
        {load.data && (
          <Card title={`${t.running.heading} · ${load.data.items.length}`} sub={t.running.sub} span
            action={<span className="desk-meta">{t.running.generated(when(load.data.generated_at))}</span>}>
            {message && <p className="desk-meta" role="status">{message}</p>}
            {load.data.items.length === 0 ? <Empty>{t.running.empty}</Empty> : (
              <div className="desk-table-wrap"><table className="desk-table">
                <thead><tr><th /><th>{t.common.detail}</th><th>{t.running.elapsed}</th><th>{t.running.reserved}</th><th>{t.running.settled}</th><th /></tr></thead>
                <tbody>
                  {load.data.items.map((i) => (
                    <tr key={`${i.kind}:${i.id}`}>
                      <td><span className="desk-pulse" aria-hidden="true" /></td>
                      <td>
                        <p>{i.label} <Tag>{t.running.kinds[i.kind] ?? i.kind}</Tag> <Tag tone={i.status === "waiting_approval" ? "warn" : undefined}>{i.status}</Tag></p>
                        <p className="desk-meta">{[i.harness, i.started_at ? when(i.started_at) : null].filter(Boolean).join(" · ")}
                          {i.session_id && <> · <button type="button" className="desk-link" onClick={() => ctx.openSession(i.session_id!)}>{t.inbox.openSession}</button></>}
                          {i.team_id && <> · <button type="button" className="desk-link" onClick={() => ctx.openTeam(i.team_id!)}>→</button></>}
                          {i.mission_id && <> · <button type="button" className="desk-link" onClick={() => ctx.openMission(i.mission_id!)}>{t.inbox.openMission}</button></>}
                        </p>
                      </td>
                      <td className="desk-num">{duration(i.elapsed_ms)}</td>
                      <td className="desk-num">{full(i.tokens_reserved)}</td>
                      <td className="desk-num">{full(i.tokens_settled)}</td>
                      <td>{i.session_id
                        ? <button type="button" className="btn btn-secondary btn-sm" onClick={() => void stop(i.kind, i.id, i.label)}>{t.running.stopOne}</button>
                        : <span className="desk-meta" title={t.running.noTurn}>—</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            )}
          </Card>
        )}
      </PanelState>
      <DiagnosticsCard ctx={ctx} />
    </>
  );
}

export function DiagnosticsView({ data, ctx, message, onExport, exporting }: {
  data: DiagnosticsSnapshot;
  ctx: DeskContext;
  message?: string | null;
  onExport?: () => void;
  exporting?: boolean;
}) {
  const d = t.diagnostics;
  const unknownTotal = data.unknown.turns.length + data.unknown.tool_calls.length
    + data.unknown.wakes.length + data.unknown.tasks_in_review.length;
  const mainOk = data.database.integrity.ok;
  const memStatus = !data.memory_database.exists ? d.notCreated : data.memory_database.ok ? d.ok : d.problem;
  return (
    <Card title={d.heading} sub={d.sub} span
      action={onExport ? (
        <button type="button" className="btn btn-secondary btn-sm" disabled={exporting} onClick={onExport}>
          {d.exportBundle}
        </button>
      ) : undefined}>
      {message && <p className="desk-meta" role="status">{message}</p>}
      <dl className="desk-kv">
        <div>
          <dt>{d.dbHealth}</dt>
          <dd>
            <Tag tone={mainOk ? "ok" : "bad"}>{mainOk ? d.ok : d.problem}</Tag>{" "}
            {data.database.schema_version !== null && <span>{d.schema(String(data.database.schema_version))}</span>}{" "}
            <span className="desk-meta">{d.snapshots(String(data.database.snapshots.length))}</span>
            {data.database.migrated_this_start.length > 0 && (
              <span className="desk-meta"> · {d.migrated(data.database.migrated_this_start.join(", "))}</span>
            )}
            {data.database.integrity.problems.length > 0 && (
              <span className="desk-meta tone-bad"> · {data.database.integrity.problems[0]}</span>
            )}
          </dd>
        </div>
        <div>
          <dt>{d.memoryDb}</dt>
          <dd>
            <Tag tone={!data.memory_database.exists ? undefined : data.memory_database.ok ? "ok" : "bad"}>{memStatus}</Tag>
            {data.memory_database.schema_version != null && <> <span>{d.schema(String(data.memory_database.schema_version))}</span></>}
          </dd>
        </div>
        <div>
          <dt>{d.unknownHeading}</dt>
          <dd>
            {unknownTotal === 0 ? <span className="desk-meta">{d.unknownNone}</span> : (
              <Tag tone="warn">
                {d.unknownCounts(
                  String(data.unknown.turns.length),
                  String(data.unknown.tool_calls.length),
                  String(data.unknown.wakes.length),
                  String(data.unknown.tasks_in_review.length),
                )}
              </Tag>
            )}
          </dd>
        </div>
        {data.temp_cleanup_queue.length > 0 && (
          <div>
            <dt>{d.tempLeftovers(String(data.temp_cleanup_queue.length))}</dt>
            <dd className="desk-meta">{data.temp_cleanup_queue.slice(0, 3).map((x) => String(x["path"] ?? x["code"] ?? "")).filter(Boolean).join(" · ")}</dd>
          </div>
        )}
      </dl>
      {data.session_queue.length > 0 && (
        <>
          <h4 className="desk-subhead">{d.queueHeading} · {data.session_queue.length}</h4>
          <ul className="desk-list">
            {data.session_queue.slice(0, 10).map((item) => (
              <li key={item.id}>
                <Tag tone={item.status === "failed" ? "bad" : "warn"}>
                  {item.status === "held" ? d.queueHeld : item.status === "failed" ? d.queueFailed : item.status}
                </Tag>{" "}
                <code>{item.id.slice(0, 8)}</code>
                {item.last_error && <span className="desk-meta"> · {item.last_error}</span>}{" "}
                <button type="button" className="desk-link" onClick={() => ctx.openSession(item.session_id)}>{d.openSession}</button>
              </li>
            ))}
          </ul>
        </>
      )}
      {data.worker_errors.length > 0 && (
        <>
          <h4 className="desk-subhead">{d.workerErrors} · {data.worker_errors.length}</h4>
          <ul className="desk-list">
            {data.worker_errors.slice(0, 5).map((err, idx) => (
              <li key={`${err.at}:${idx}`}>
                <Tag tone="bad">{err.worker}</Tag>{" "}
                <span className="desk-meta">{when(err.at)}{err.phase ? ` · ${err.phase}` : ""}</span>{" "}
                <span>{err.message}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

function DiagnosticsCard({ ctx }: { ctx: DeskContext }) {
  const load = useLoad(() => deskApi.diagnostics(), [], 15_000);
  const [message, setMessage] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const onExport = async () => {
    setExporting(true);
    try {
      const r = await deskApi.exportDiagnostics();
      setMessage(t.diagnostics.exported(r.path));
    } catch (cause) {
      setMessage(t.common.actionFailed(toApiError(cause).message));
    } finally {
      setExporting(false);
    }
  };
  return (
    <PanelState load={load}>
      {load.data && (
        <DiagnosticsView data={load.data} ctx={ctx} message={message} exporting={exporting} onExport={() => void onExport()} />
      )}
    </PanelState>
  );
}

export function WakeRowView({ wake, ownerLabel, onPatch }: {
  wake: WakeRow; ownerLabel: string; onPatch?: (status: string) => void;
}) {
  const result = wakeResultLabel(wake.last_result);
  return (
    <article className={`desk-wake is-${wake.status}`}>
      <header>
        <Tag tone={wake.status === "active" ? "ok" : wake.status === "paused" ? "warn" : undefined}>
          {t.wakes.statuses[wake.status] ?? wake.status}</Tag>
        <Tag>{t.wakes.kinds[wake.kind] ?? wake.kind}</Tag>
        <b>{ownerLabel}</b>
        <span className="desk-meta">{t.wakes.owners[wake.owner_kind] ?? wake.owner_kind} · {wakeScheduleLabel(wake)}</span>
        <span className="desk-meta desk-push">
          {wake.next_wake_at && wake.status === "active" ? `${t.wakes.next} ${when(wake.next_wake_at)}` : ""}
        </span>
      </header>
      {(wake.reason || wake.prompt) && <p className="desk-body">{wake.reason ?? wake.prompt}</p>}
      <p className="desk-meta">
        {wake.last_fired_at ? `${t.wakes.last} ${when(wake.last_fired_at)}` : t.common.never}
        {result ? ` · ${result}` : ""}
        {wake.missed_count > 0 ? ` · ${t.wakes.missed(String(wake.missed_count))}` : ""}
        {` · ${wake.catchup === "skip" ? t.wakes.form.catchupSkip : t.wakes.form.catchupOnce}`}
      </p>
      {onPatch && wake.status !== "cancelled" && wake.status !== "fired" && (
        <footer>
          {wake.status === "active"
            ? <button type="button" className="btn btn-secondary btn-sm" onClick={() => onPatch("paused")}>{t.wakes.pause}</button>
            : <button type="button" className="btn btn-secondary btn-sm" onClick={() => onPatch("active")}>{t.wakes.resume}</button>}
          <button type="button" className="btn btn-ghost btn-sm"
            onClick={() => { if (window.confirm(t.wakes.cancelConfirm)) onPatch("cancelled"); }}>{t.wakes.cancelWake}</button>
        </footer>
      )}
    </article>
  );
}

function WakeForm({ ctx, missions, onDone }: {
  ctx: DeskContext; missions: Array<{ id: string; title: string; status: string }>; onDone: () => void;
}) {
  const f = t.wakes.form;
  const [ownerKind, setOwnerKind] = useState("mission");
  const [ownerId, setOwnerId] = useState("");
  const [kind, setKind] = useState("daily");
  const [at, setAt] = useState("");
  const [minutes, setMinutes] = useState("60");
  const [timeOfDay, setTimeOfDay] = useState("09:00");
  const [weekday, setWeekday] = useState("1");
  const [timezone, setTimezone] = useState(browserTimezone());
  const [prompt, setPrompt] = useState("");
  const [reason, setReason] = useState("");
  const [catchup, setCatchup] = useState("once");
  const [userRequest, setUserRequest] = useState("");
  const [check, setCheck] = useState("file_changed");
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setError(null);
    if (ownerKind !== "system" && !ownerId) { setError(f.needOwner); return; }
    if (ownerKind === "session" && !userRequest.trim()) { setError(f.needRequest); return; }
    const body: Record<string, unknown> = {
      owner_kind: ownerKind, owner_id: ownerKind === "system" ? "system" : ownerId, kind,
      timezone, catchup,
      ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
      ...(reason.trim() ? { reason: reason.trim() } : {}),
      ...(ownerKind === "session" ? { user_request: userRequest.trim() } : {}),
    };
    if (kind === "once") body["at"] = at ? new Date(at).toISOString() : "";
    if (kind === "interval") body["interval_seconds"] = Math.max(10, Math.round(Number(minutes) * 60));
    if (kind === "daily" || kind === "weekly") body["time_of_day"] = timeOfDay;
    if (kind === "weekly") body["weekday"] = Number(weekday);
    if (kind === "monitor") {
      body["monitor"] = check === "task_terminal"
        ? { check, task_id: path.trim(), check_interval_seconds: Math.max(10, Math.round(Number(minutes) * 60)) }
        : { check, path: path.trim(), check_interval_seconds: Math.max(10, Math.round(Number(minutes) * 60)) };
    }
    try { await deskApi.createWake(body); onDone(); }
    catch (cause) { const e = toApiError(cause); setError(e.hint ? `${e.message}${commonText.openParen}${e.hint}${commonText.closeParen}` : e.message); }
  };

  return (
    <div className="desk-form is-grid">
      <label className="desk-field"><span>{f.ownerKind}</span>
        <select className="desk-input" value={ownerKind} onChange={(e) => { setOwnerKind(e.target.value); setOwnerId(""); }}>
          {Object.entries(t.wakes.owners).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select></label>
      {ownerKind !== "system" && (
        <label className="desk-field"><span>{f.owner}</span>
          <select className="desk-input" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
            <option value="">{ownerKind === "mission"
              ? (missions.length ? f.owner : f.noMissions)
              : (ctx.sessions.length ? f.owner : f.noSessions)}</option>
            {ownerKind === "mission"
              ? missions.map((m) => <option key={m.id} value={m.id}>{m.title} · {m.status}</option>)
              : ctx.sessions.map((s) => <option key={s.id} value={s.id}>{s.title || s.id.slice(0, 8)} · {s.harness}</option>)}
          </select></label>
      )}
      {ownerKind === "system" && <p className="desk-meta">{f.systemNote}</p>}
      <label className="desk-field"><span>{f.kind}</span>
        <select className="desk-input" value={kind} onChange={(e) => setKind(e.target.value)}>
          {Object.entries(t.wakes.kinds).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select></label>
      {kind === "once" && <label className="desk-field"><span>{f.at}</span>
        <input type="datetime-local" className="desk-input" value={at} onChange={(e) => setAt(e.target.value)} /></label>}
      {(kind === "interval" || kind === "monitor") && <label className="desk-field">
        <span>{kind === "monitor" ? f.checkEvery : f.intervalMinutes}</span>
        <input className="desk-input" inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value)} /></label>}
      {(kind === "daily" || kind === "weekly") && <label className="desk-field"><span>{f.timeOfDay}</span>
        <input type="time" className="desk-input" value={timeOfDay} onChange={(e) => setTimeOfDay(e.target.value)} /></label>}
      {kind === "weekly" && <label className="desk-field"><span>{f.weekday}</span>
        <select className="desk-input" value={weekday} onChange={(e) => setWeekday(e.target.value)}>
          {t.wakes.weekdays.map((d, i) => <option key={d} value={i}>{d}</option>)}
        </select></label>}
      {kind === "monitor" && (
        <>
          <label className="desk-field"><span>{f.monitorCheck}</span>
            <select className="desk-input" value={check} onChange={(e) => setCheck(e.target.value)}>
              {Object.entries(f.checks).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select><em>{f.monitorHint}</em></label>
          <label className="desk-field"><span>{check === "task_terminal" ? f.monitorTask : f.monitorPath}</span>
            <input className="desk-input" value={path} onChange={(e) => setPath(e.target.value)} /></label>
        </>
      )}
      <label className="desk-field"><span>{f.timezone}</span>
        <input className="desk-input" value={timezone} onChange={(e) => setTimezone(e.target.value)} /></label>
      <label className="desk-field"><span>{f.catchup}</span>
        <select className="desk-input" value={catchup} onChange={(e) => setCatchup(e.target.value)}>
          <option value="once">{f.catchupOnce}</option><option value="skip">{f.catchupSkip}</option>
        </select></label>
      <label className="desk-field is-wide"><span>{f.prompt}</span>
        <textarea className="desk-input" rows={2} value={prompt} onChange={(e) => setPrompt(e.target.value)} /></label>
      <label className="desk-field is-wide"><span>{f.reason}</span>
        <input className="desk-input" value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      {ownerKind === "session" && (
        <label className="desk-field is-wide"><span>{f.userRequest}</span>
          <input className="desk-input" value={userRequest} onChange={(e) => setUserRequest(e.target.value)} />
          <em>{f.userRequestHint}</em></label>
      )}
      {error && <p className="desk-meta tone-bad" role="alert">{error}</p>}
      <div><button type="button" className="btn btn-primary btn-sm" onClick={() => void submit()}>{f.submit}</button></div>
    </div>
  );
}

export function WakesPanel({ ctx }: { ctx: DeskContext }) {
  const load = useLoad(async () => {
    const [wakes, missions] = await Promise.all([deskApi.wakes(), deskApi.missions().catch(() => [])]);
    return { ...wakes, missions };
  }, [], 15_000);
  const [adding, setAdding] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const ownerLabel = (w: WakeRow): string => {
    if (w.owner_kind === "mission") return load.data?.missions.find((m) => m.id === w.owner_id)?.title ?? w.owner_id.slice(0, 8);
    if (w.owner_kind === "session") return ctx.sessions.find((s) => s.id === w.owner_id)?.title ?? w.owner_id.slice(0, 8);
    return t.wakes.owners["system"] ?? "system";
  };
  const patch = async (id: string, status: string) => {
    try { await deskApi.patchWake(id, { status }); await load.reload(); }
    catch (cause) { setMessage(t.common.actionFailed(toApiError(cause).message)); }
  };
  return (
    <PanelState load={load}>
      {load.data && (
        <>
          <p className="desk-presence" role="note">{load.data.presence.warning}</p>
          <Card title={`${t.wakes.heading} · ${load.data.wakes.length}`} sub={t.wakes.sub} span
            action={<span className="desk-inline">
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void (async () => {
                try {
                  const r = await deskApi.tickWakes();
                  setMessage(r.emergency_stop ? t.wakes.tickStopped : t.wakes.tickResult(String(r.fired), String(r.checked)));
                  await load.reload();
                } catch (cause) { setMessage(t.common.actionFailed(toApiError(cause).message)); }
              })()}>{t.wakes.tick}</button>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setAdding((a) => !a)}>{t.wakes.newWake}</button>
            </span>}>
            {message && <p className="desk-meta" role="status">{message}</p>}
            {adding && <WakeForm ctx={ctx} missions={load.data.missions}
              onDone={() => { setAdding(false); void load.reload(); }} />}
            {load.data.wakes.length === 0 ? <Empty>{t.wakes.empty}</Empty> : (
              <div className="desk-stack">
                {load.data.wakes.map((w) => (
                  <WakeRowView key={w.id} wake={w} ownerLabel={ownerLabel(w)} onPatch={(s) => void patch(w.id, s)} />
                ))}
              </div>
            )}
          </Card>
        </>
      )}
    </PanelState>
  );
}
