/**
 * 紧急停止的唯一开关。
 *
 * 后端只有一扇闸（C6，ops 只是同一扇闸的另一个入口，第六阶段接缝修的
 * 正是两套开关各停一半）。界面这边同理：工作台「在跑」和设置里的安全页
 * 用的是这一个组件、同一组端点，测试里扫全仓保证没人再写第二个。
 */
import { useState } from "react";
import { toApiError } from "../../lib/api.js";
import { deskApi, type EmergencyStopState } from "./api.js";
import { when } from "./logic.js";
import { deskText as t } from "./strings.js";
import { Tag, useLoad } from "./ui.js";

export function EmergencyStopView({ state, busy, message, reason, onReason, onEngage, onRelease }: {
  state: EmergencyStopState | null; busy: boolean; message: string | null;
  reason: string; onReason: (v: string) => void; onEngage: () => void; onRelease: () => void;
}) {
  const engaged = state?.engaged === true;
  return (
    <div className={`desk-estop${engaged ? " is-engaged" : ""}`} data-testid="emergency-stop">
      <div className="desk-estop-main">
        <span className="desk-estop-dot" aria-hidden="true" />
        <div>
          <h3>{t.estop.title} <Tag tone={engaged ? "bad" : "ok"}>{engaged ? t.estop.engaged : t.estop.clear}</Tag></h3>
          <p>{t.estop.hint}</p>
          {engaged && state?.engaged_at && (
            <p className="desk-meta">{t.estop.engagedAt(when(state.engaged_at))}
              {state.engaged_by ? ` · ${state.engaged_by}` : ""}{state.reason ? ` · ${state.reason}` : ""}</p>
          )}
          {message && <p className="desk-meta" role="status">{message}</p>}
        </div>
      </div>
      <div className="desk-estop-actions">
        {!engaged && (
          <input className="desk-input" value={reason} placeholder={t.estop.reason} aria-label={t.estop.reason}
            onChange={(e) => onReason(e.target.value)} />
        )}
        {engaged
          ? <button type="button" className="btn btn-primary" disabled={busy} onClick={onRelease}>{t.estop.release}</button>
          : <button type="button" className="btn btn-danger" disabled={busy || state === null} onClick={onEngage}>{t.estop.engage}</button>}
      </div>
    </div>
  );
}

export function EmergencyStopControl({ onChanged }: { onChanged?: () => void }) {
  const load = useLoad(() => deskApi.emergencyStopState().then((r) => r.state), [], 10_000);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState<string | null>(null);

  const act = async (fn: () => Promise<string>) => {
    setBusy(true); setMessage(null);
    try { setMessage(await fn()); await load.reload(); onChanged?.(); }
    catch (cause) { setMessage(t.common.actionFailed(toApiError(cause).message)); }
    finally { setBusy(false); }
  };
  return (
    <>
      {load.error !== null && <div className="desk-error" role="alert">{t.common.failed(load.error)}</div>}
      <EmergencyStopView state={load.data} busy={busy} message={message} reason={reason} onReason={setReason}
        onEngage={() => { if (window.confirm(t.estop.confirm)) void act(async () => {
          const r = await deskApi.engageEmergencyStop(reason.trim());
          return t.estop.result(String(r.cancelled.length))
            + (r.failed.length ? ` · ${t.estop.failures(String(r.failed.length))}` : "");
        }); }}
        onRelease={() => void act(async () => { await deskApi.releaseEmergencyStop(); return t.estop.clear; })} />
    </>
  );
}
