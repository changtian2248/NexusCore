/**
 * B10 统一收件箱的桌面面 + B15 通知节奏。
 *
 * 决定一律回带 action_hash 和 version（批的必须是看见的那一份）。
 * 使命决策能选方案、预算增额能部分批准，都走 modified_input 真回流；
 * 高风险不进批量，界面先拦、服务端再拦。
 */
import { useState } from "react";
import { commonText } from "../../i18n/common.js";
import type { ApprovalItem } from "@nexuscore/contracts";
import { toApiError } from "../../lib/api.js";
import { deskApi, type NotifyPrefs } from "./api.js";
import type { DeskContext } from "./context.js";
import { batchable, browserTimezone, full, when } from "./logic.js";
import { deskText as t } from "./strings.js";
import { Card, Empty, PanelState, RawFields, Tag, useLoad } from "./ui.js";

interface Option { id: string; label: string; description?: string | null }
const detailOf = (item: ApprovalItem): Record<string, unknown> =>
  item.detail && typeof item.detail === "object" && !Array.isArray(item.detail)
    ? (item.detail as Record<string, unknown>)
    : {};
const optionsOf = (item: ApprovalItem): Option[] => {
  const raw = detailOf(item)["options"];
  return Array.isArray(raw) ? raw.filter((o): o is Option =>
    typeof o === "object" && o !== null && typeof (o as Option).id === "string") : [];
};
const str = (item: ApprovalItem, key: string): string | null => {
  const v = detailOf(item)[key];
  return typeof v === "string" && v ? v : null;
};

export function ApprovalCard({ ctx, item, selected, onSelect, onDone }: {
  ctx: DeskContext; item: ApprovalItem;
  selected?: boolean; onSelect?: (on: boolean) => void; onDone?: () => void;
}) {
  const options = optionsOf(item);
  const recommended = str(item, "recommended_option_id");
  const [optionId, setOptionId] = useState(recommended ?? options[0]?.id ?? "");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = item.status === "pending";
  const requested = detailOf(item)["cost_impact_tokens"];
  const missionKind = item.kind === "mission_decision" || item.kind === "budget_increase";

  const decide = async (decision: string) => {
    setBusy(true); setError(null);
    try {
      const modified: Record<string, unknown> = {};
      if (missionKind && decision !== "deny") {
        if (optionId) modified["option_id"] = optionId;
        const n = Number(amount);
        if (item.kind === "budget_increase" && amount.trim() && Number.isFinite(n) && n > 0) {
          modified["approved_amount_tokens"] = Math.floor(n);
        }
        // 选了非推荐或改了额度 = 修改后批准，使命那边才知道你改过。
        if ((optionId && recommended && optionId !== recommended) || modified["approved_amount_tokens"] !== undefined) {
          modified["modify"] = true;
          decision = "allow_modified";
        }
      }
      await deskApi.decide(item.id, {
        decision, action_hash: item.action_hash, version: item.version,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        ...(Object.keys(modified).length ? { modified_input: modified } : {}),
      });
      onDone?.();
    } catch (cause) {
      const e = toApiError(cause);
      setError(e.hint ? `${e.message}${commonText.openParen}${e.hint}${commonText.closeParen}` : e.message);
    } finally { setBusy(false); }
  };

  return (
    <article className={`desk-approval risk-${item.risk}`}>
      <header>
        {pending && onSelect && (
          <input type="checkbox" checked={selected ?? false} disabled={!batchable(item.risk)}
            aria-label={batchable(item.risk) ? t.inbox.select : t.inbox.highNoBatch}
            title={batchable(item.risk) ? t.inbox.select : t.inbox.highNoBatch}
            onChange={(e) => onSelect(e.target.checked)} />
        )}
        <Tag>{t.inbox.kinds[item.kind] ?? item.kind}</Tag>
        <Tag tone={item.risk === "low" ? "ok" : item.risk === "medium" ? "warn" : "bad"}>{t.inbox.risk[item.risk] ?? item.risk}</Tag>
        {!pending && <Tag tone={item.status === "approved" ? "ok" : "warn"}>{item.status}{item.decided_by ? ` · ${item.decided_by}` : ""}</Tag>}
        <span className="desk-meta desk-push">{t.inbox.created(when(item.created_at))} · {t.inbox.expires(when(item.expires_at))}</span>
      </header>
      <h4>{item.summary}</h4>
      <p className="desk-meta">
        {[item.harness, item.tool_name, item.action_kind].filter(Boolean).join(" · ")}
        {item.session_id && <> · <button type="button" className="desk-link" onClick={() => ctx.openSession(item.session_id!)}>{t.inbox.openSession}</button></>}
        {item.mission_id && <> · <button type="button" className="desk-link" onClick={() => ctx.openMission(item.mission_id!)}>{t.inbox.openMission}</button></>}
      </p>
      {str(item, "background") && <p className="desk-body"><b>{t.inbox.background}</b> {str(item, "background")}</p>}
      {str(item, "why_now") && <p className="desk-body"><b>{t.inbox.whyNow}</b> {str(item, "why_now")}</p>}
      {Array.isArray(detailOf(item)["risks"]) &&
        (detailOf(item)["risks"] as unknown[]).length > 0 && (
        <p className="desk-body"><b>{t.inbox.risks}</b> {(detailOf(item)["risks"] as unknown[]).map(String).join(commonText.semi)}</p>
      )}
      {pending && options.length > 0 && (
        <fieldset className="desk-options">
          <legend>{t.inbox.options}</legend>
          {options.map((o) => (
            <label key={o.id} className={optionId === o.id ? "is-picked" : undefined}>
              <input type="radio" name={`opt-${item.id}`} checked={optionId === o.id} onChange={() => setOptionId(o.id)} />
              <span><b>{o.label}</b>{o.id === recommended && <Tag tone="ok">{t.inbox.recommended}</Tag>}
                {o.description && <em>{o.description}</em>}</span>
            </label>
          ))}
        </fieldset>
      )}
      {pending && item.kind === "budget_increase" && (
        <label className="desk-field">
          <span>{t.inbox.amount}{typeof requested === "number" ? ` · ${t.inbox.amountRequested(full(requested))}` : ""}</span>
          <input className="desk-input" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
      )}
      {pending && missionKind && <p className="desk-meta">{t.inbox.modifyNote}</p>}
      {pending && !item.supports_modify && !missionKind && <p className="desk-meta">{t.inbox.supportsModifyNo}</p>}
      {pending && (
        <input className="desk-input" value={reason} placeholder={t.inbox.conditions}
          aria-label={t.inbox.conditions} onChange={(e) => setReason(e.target.value)} />
      )}
      {error && <p className="desk-meta tone-bad" role="alert">{error}</p>}
      <footer>
        {pending && (
          <>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy}
              onClick={() => void decide(item.kind === "tool_approval" ? "allow_once" : "allow_once")}>
              {item.kind === "tool_approval" ? t.inbox.approveOnce : t.inbox.approve}</button>
            {item.scope_key && (
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
                title={t.inbox.approveSessionTitle(item.scope_key)} onClick={() => void decide("allow_session")}>
                {t.inbox.approveSession}</button>
            )}
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void decide("deny")}>{t.inbox.reject}</button>
          </>
        )}
        <span className="desk-meta desk-push" title={item.action_hash}>{t.inbox.hash} {item.action_hash.slice(0, 10)}… · v{item.version}</span>
      </footer>
      <RawFields value={item.detail} />
    </article>
  );
}

function NotifyPrefsCard({ ctx }: { ctx: DeskContext }) {
  const load = useLoad(() => deskApi.notifyPrefs());
  const [draft, setDraft] = useState<NotifyPrefs | null>(null);
  const prefs = draft ?? load.data?.prefs ?? null;
  if (!prefs) return <PanelState load={load}><span /></PanelState>;
  const set = (patch: Partial<NotifyPrefs>) => setDraft({ ...prefs, ...patch });
  const save = async () => {
    try {
      const r = await deskApi.saveNotifyPrefs(prefs);
      setDraft(r.prefs); ctx.toast("success", t.common.saved);
    } catch (cause) { ctx.toast("error", t.common.actionFailed(toApiError(cause).message)); }
  };
  return (
    <Card title={t.inbox.notifications} sub={t.inbox.notificationsSub}>
      <div className="desk-form">
        <label className="desk-field"><span>{t.inbox.defaultLevel}</span>
          <select className="desk-input" value={prefs.default_level}
            onChange={(e) => set({ default_level: e.target.value as NotifyPrefs["default_level"] })}>
            {Object.entries(t.inbox.levels).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select></label>
        <div className="desk-field"><span>{t.inbox.categoryLevels}</span>
          <ul className="desk-rows is-tight">
            {Object.entries(prefs.levels).map(([kind, level]) => (
              <li key={kind}><code>{kind}</code>
                <select className="desk-input is-inline" value={level} aria-label={kind}
                  onChange={(e) => set({ levels: { ...prefs.levels, [kind]: e.target.value } })}>
                  {Object.entries(t.inbox.levels).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select></li>
            ))}
          </ul></div>
        <div className="desk-field"><span>{t.inbox.quietHours}{load.data?.quiet_now ? ` · ${t.overview.quietNow}` : ""}</span>
          {prefs.quiet_hours === null
            ? <button type="button" className="btn btn-secondary btn-sm"
                onClick={() => set({ quiet_hours: { start: "23:00", end: "07:00", timezone: browserTimezone() } })}>
                {t.inbox.quietOff} · {t.common.create}</button>
            : (
              <span className="desk-inline">
                {t.inbox.quietStart}
                <input type="time" className="desk-input is-inline" value={prefs.quiet_hours.start} aria-label={t.inbox.quietStart}
                  onChange={(e) => set({ quiet_hours: { ...prefs.quiet_hours!, start: e.target.value } })} />
                {t.inbox.quietEnd}
                <input type="time" className="desk-input is-inline" value={prefs.quiet_hours.end} aria-label={t.inbox.quietEnd}
                  onChange={(e) => set({ quiet_hours: { ...prefs.quiet_hours!, end: e.target.value } })} />
                <input className="desk-input is-inline" value={prefs.quiet_hours.timezone} aria-label={t.inbox.timezone}
                  onChange={(e) => set({ quiet_hours: { ...prefs.quiet_hours!, timezone: e.target.value } })} />
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => set({ quiet_hours: null })}>{t.inbox.clearQuiet}</button>
              </span>
            )}
          <em>{t.inbox.quietNote}</em></div>
        <p className="desk-meta"><b>{t.inbox.systemNotifications}</b> · {t.inbox.systemNotificationsOff}</p>
        <div><button type="button" className="btn btn-primary btn-sm" onClick={() => void save()}>{t.inbox.savePrefs}</button></div>
      </div>
    </Card>
  );
}

export function InboxPanel({ ctx }: { ctx: DeskContext }) {
  const load = useLoad(async () => {
    const [pending, all] = await Promise.all([deskApi.approvals("pending"), deskApi.approvals(undefined, 60)]);
    return { pending, history: all.filter((i) => i.status !== "pending").slice(0, 20) };
  }, [], 10_000);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [batchMsg, setBatchMsg] = useState<string | null>(null);
  const pending = load.data?.pending ?? [];
  const pendingIds = new Set(pending.map((i) => i.id));
  const activePickedCount = [...picked].filter((id) => pendingIds.has(id)).length;
  const safe = pending.filter((i) => batchable(i.risk));

  const batch = async () => {
    const items = pending.filter((i) => picked.has(i.id));
    if (!items.length) return;
    try {
      const r = await deskApi.batchDecide(items.map((i) => ({
        id: i.id, decision: "allow_once", action_hash: i.action_hash, version: i.version,
      })));
      const ok = r.results.filter((x) => x.ok).length;
      const bad = r.results.filter((x) => !x.ok);
      setBatchMsg(t.inbox.batchResult(String(ok), String(bad.length))
        + (bad.length ? `${commonText.colon}${bad.map((b) => b.error).filter(Boolean).join(commonText.semi)}` : ""));
      setPicked(new Set());
      await load.reload();
    } catch (cause) { setBatchMsg(t.common.actionFailed(toApiError(cause).message)); }
  };

  return (
    <PanelState load={load}>
      {load.data && (
        <>
          <Card title={`${t.inbox.pending} · ${pending.length}`} sub={t.inbox.sub} span
            action={safe.length > 0 ? (
              <span className="desk-inline">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPicked(new Set(safe.map((i) => i.id)))}>{t.inbox.selectAllSafe}</button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPicked(new Set())}>{t.inbox.clearSelection}</button>
                <button type="button" className="btn btn-primary btn-sm" disabled={activePickedCount === 0} onClick={() => void batch()}>
                  {t.inbox.batch}{activePickedCount ? ` (${activePickedCount})` : ""}</button>
              </span>
            ) : undefined}>
            {safe.length > 0 && <p className="desk-meta">{t.inbox.batchNote(String(activePickedCount))}</p>}
            {batchMsg && <p className="desk-meta" role="status">{batchMsg}</p>}
            {pending.length === 0 ? <Empty>{t.inbox.empty}</Empty> : (
              <div className="desk-stack">
                {pending.map((item) => (
                  <ApprovalCard key={item.id} ctx={ctx} item={item} selected={picked.has(item.id)}
                    onSelect={(on) => setPicked((s) => { const n = new Set(s); if (on) n.add(item.id); else n.delete(item.id); return n; })}
                    onDone={() => void load.reload()} />
                ))}
              </div>
            )}
          </Card>
          <div className="desk-grid">
            <NotifyPrefsCard ctx={ctx} />
            <Card title={t.inbox.history}>
              {load.data.history.length === 0 ? <Empty>{t.common.none}</Empty> : (
                <div className="desk-stack">
                  {load.data.history.map((item) => <ApprovalCard key={item.id} ctx={ctx} item={item} />)}
                </div>
              )}
            </Card>
          </div>
        </>
      )}
    </PanelState>
  );
}
