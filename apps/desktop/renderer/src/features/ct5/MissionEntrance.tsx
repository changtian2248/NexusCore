/**
 * B11 对话建契约入口 + B12 反馈投递 + 盲审真跑控件。
 *
 * 入口不是大表单：一句愿景，lead 会话真追问，草稿可编辑，确认时
 * lead 就是谈契约那个会话本人（接缝5）。mock 只能明写演练。
 * 对应 CLI：mission intake-start/answer/confirm、mission feedback、
 * mission fresh-eyes-run——界面是壳，动作都走同一批路由。
 */
import { useCallback, useEffect, useState } from "react";
import type { Mission, MissionFeedbackItem, MissionIntake } from "@nexuscore/contracts";
import { commonText } from "../../i18n/common.js";
import { fetchWithLocale } from "../../i18n/locale.js";
import { entranceText as t } from "./MissionEntrance.strings.js";

async function call<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const response = await fetchWithLocale(path, body === undefined ? { method } : {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const raw = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    const error = raw?.["error"] as Record<string, unknown> | undefined;
    throw new Error(typeof error?.["message"] === "string" ? `${String(error["code"] ?? response.status)}: ${error["message"]}` : `HTTP ${response.status}`);
  }
  if (raw === null) {
    throw new Error(`Invalid JSON response from ${path} (HTTP ${response.status})`);
  }
  return raw as T;
}

interface InstanceLite { id: string; name: string; harness: string; enabled: boolean }
interface SessionLite { id: string; title?: string | null; harness_id?: string }

function useChoices() {
  const [instances, setInstances] = useState<InstanceLite[]>([]);
  const [sessions, setSessions] = useState<SessionLite[]>([]);
  useEffect(() => {
    let alive = true;
    void call<{ instances: InstanceLite[] }>("/api/v1/instances").then((r) => { if (alive) setInstances(r.instances.filter((i) => i.enabled)); }).catch(() => {});
    void call<{ sessions: SessionLite[] }>("/api/v1/sessions").then((r) => { if (alive) setSessions(r.sessions); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  return { instances, sessions };
}

export function MissionIntakePanel({ created }: { created: (mission: Mission) => void }) {
  const { instances, sessions } = useChoices();
  const [vision, setVision] = useState("");
  const [who, setWho] = useState<"new" | "existing" | "rehearsal">("new");
  const [instanceId, setInstanceId] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [intake, setIntake] = useState<MissionIntake | null>(null);
  const [answer, setAnswer] = useState("");
  const [draftText, setDraftText] = useState("");
  const [budgetTokens, setBudgetTokens] = useState("");
  const [budgetPeriod, setBudgetPeriod] = useState("weekly");
  const [startNow, setStartNow] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const apply = (next: MissionIntake) => {
    setIntake(next);
    if (next.draft) setDraftText(JSON.stringify(next.draft, null, 2));
    if (next.suggested_budget?.hard_limit_tokens != null) {
      setBudgetTokens(String(next.suggested_budget.hard_limit_tokens));
      setBudgetPeriod(next.suggested_budget.period);
    }
  };
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(null);
    try { await fn(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const start = () => run(async () => {
    const body: Record<string, unknown> = {
      vision: vision.trim(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(workspace.trim() ? { workspace_path: workspace.trim() } : {}),
    };
    if (who === "existing") body["session_id"] = sessionId;
    else if (who === "rehearsal") { body["harness_id"] = "mock"; body["rehearsal"] = true; }
    else body["instance_id"] = instanceId || instances[0]?.id;
    apply((await call<{ intake: MissionIntake }>("/api/v1/mission-intakes", body)).intake);
  });
  const sendAnswer = () => run(async () => {
    if (!intake) return;
    apply((await call<{ intake: MissionIntake }>(`/api/v1/mission-intakes/${intake.id}/answer`, { text: answer.trim() })).intake);
    setAnswer("");
  });
  const confirm = () => run(async () => {
    if (!intake) return;
    let contract: unknown;
    if (draftText.trim()) {
      try { contract = JSON.parse(draftText); } catch { setError(t.badJson); return; }
    }
    const tokens = budgetTokens.trim() ? Number(budgetTokens) : null;
    const result = await call<{ mission: Mission }>(`/api/v1/mission-intakes/${intake.id}/confirm`, {
      ...(contract ? { contract } : {}),
      ...(tokens !== null && Number.isFinite(tokens) ? { budget: { hard_limit_tokens: Math.trunc(tokens), period: budgetPeriod } } : {}),
      start: startNow,
    });
    created(result.mission);
  });

  return (
    <section className="ct5-card ct5-form" data-testid="mission-intake">
      <h2 className="ct5-card-title">{t.title}</h2>
      <p className="ct5-note">{t.intro}</p>
      {error && <p role="alert" className="ct5-error">{error}</p>}
      {!intake ? <>
        <div className="ct5-field ct5-field-full">
          <label className="field-label" htmlFor="intake-vision">{t.vision}</label>
          <textarea id="intake-vision" className="ct5-textarea" rows={2} value={vision} placeholder={t.visionHint}
            onChange={(e) => setVision(e.target.value)} />
        </div>
        <div className="ct5-field">
          <label className="field-label" htmlFor="intake-who">{t.who}</label>
          <select id="intake-who" className="select" value={who} onChange={(e) => setWho(e.target.value as typeof who)}>
            <option value="new">{t.newLead}</option>
            <option value="existing">{t.existing}</option>
            <option value="rehearsal">{t.rehearsalOption}</option>
          </select>
        </div>
        {who === "new" && (instances.length ? (
          <div className="ct5-field"><label className="field-label" htmlFor="intake-instance">{t.instance}</label>
            <select id="intake-instance" className="select" value={instanceId || instances[0]!.id} onChange={(e) => setInstanceId(e.target.value)}>
              {instances.map((i) => <option key={i.id} value={i.id}>{i.name} · {i.harness}</option>)}
            </select></div>
        ) : <p className="ct5-warn-text">{t.noInstance}</p>)}
        {who === "existing" && (sessions.length ? (
          <div className="ct5-field"><label className="field-label" htmlFor="intake-session">{t.session}</label>
            <select id="intake-session" className="select" value={sessionId} onChange={(e) => setSessionId(e.target.value)}>
              <option value="" />
              {sessions.map((s) => <option key={s.id} value={s.id}>{s.title || s.id}</option>)}
            </select></div>
        ) : <p className="ct5-warn-text">{t.noSession}</p>)}
        <div className="ct5-field ct5-field-full">
          <label className="field-label" htmlFor="intake-workspace">{t.workspace}</label>
          <input id="intake-workspace" className="text-input" value={workspace} onChange={(e) => setWorkspace(e.target.value)} />
        </div>
        <div className="ct5-form-actions">
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || !vision.trim() || (who === "existing" && !sessionId) || (who === "new" && !instances.length)}
            onClick={() => void start()}>{busy ? t.talking : t.startTalk}</button>
        </div>
      </> : <>
        {intake.status === "ready" && <p className="ct5-success-text">{t.ready}</p>}
        {intake.questions.length > 0 && <>
          <h3 className="ct5-subtitle">{t.questions}</h3>
          <ol className="ct5-list">{intake.questions.map((q) => <li key={q}>{q}</li>)}</ol>
        </>}
        {intake.missing.length > 0 && <p className="ct5-muted">{t.missing}{commonText.colon}{intake.missing.join(commonText.listSep)}</p>}
        <div className="ct5-field ct5-field-full">
          <label className="field-label" htmlFor="intake-answer">{t.answer}</label>
          <textarea id="intake-answer" className="ct5-textarea" rows={3} value={answer} placeholder={t.answerHint}
            onChange={(e) => setAnswer(e.target.value)} />
        </div>
        <div className="ct5-form-actions">
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !answer.trim()} onClick={() => void sendAnswer()}>{busy ? t.talking : t.sendAnswer}</button>
        </div>
        {intake.draft ? (
          <div className="ct5-field ct5-field-full">
            <label className="field-label" htmlFor="intake-draft">{t.draft}</label>
            <textarea id="intake-draft" className="ct5-textarea ct5-mono" rows={14} value={draftText} onChange={(e) => setDraftText(e.target.value)} />
          </div>
        ) : <p className="ct5-muted">{t.noDraft}</p>}
        <div className="ct5-form-grid">
          <div className="ct5-field"><label className="field-label" htmlFor="intake-budget">{t.budgetTokens}</label>
            <input id="intake-budget" className="text-input" inputMode="numeric" value={budgetTokens} onChange={(e) => setBudgetTokens(e.target.value)} /></div>
          <div className="ct5-field"><label className="field-label" htmlFor="intake-period">{t.budgetPeriod}</label>
            <select id="intake-period" className="select" value={budgetPeriod} onChange={(e) => setBudgetPeriod(e.target.value)}>
              <option value="daily">{t.daily}</option><option value="weekly">{t.weekly}</option>
              <option value="monthly">{t.monthly}</option><option value="mission_total">{t.total}</option>
            </select></div>
        </div>
        <label className="ct5-check"><input type="checkbox" checked={startNow} onChange={(e) => setStartNow(e.target.checked)} />{t.startNow}</label>
        <div className="ct5-form-actions">
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || !intake.draft} onClick={() => void confirm()}>{t.confirm}</button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void run(async () => {
            await call(`/api/v1/mission-intakes/${intake.id}/abandon`, {}); setIntake(null); setDraftText("");
          })}>{t.abandon}</button>
        </div>
      </>}
    </section>
  );
}

export function leadModeLabel(mission: Mission): string {
  return mission.lead_mode === "parent_session" ? t.leadParent
    : mission.lead_mode === "lead_chat" ? t.leadChat
    : mission.lead_mode === "derived" ? t.leadDerived : t.leadLegacy;
}
export const rehearsalTag = () => t.rehearsalTag;

export function MissionFeedbackPanel({ missionId }: { missionId: string }) {
  const [items, setItems] = useState<MissionFeedbackItem[]>([]);
  const [content, setContent] = useState("");
  const [source, setSource] = useState<"user" | "manual">("user");
  const [wake, setWake] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    void call<{ feedback: MissionFeedbackItem[] }>(`/api/v1/missions/${missionId}/feedback`)
      .then((r) => setItems(r.feedback)).catch(() => {});
  }, [missionId]);
  useEffect(load, [load]);
  const send = async () => {
    if (busy || !content.trim()) return;
    setBusy(true); setError(null);
    try {
      await call(`/api/v1/missions/${missionId}/feedback`, { content: content.trim(), source, wake });
      setContent(""); setNote(t.feedbackDone); load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return (
    <section className="ct5-card" data-testid="mission-feedback">
      <h3 className="ct5-card-title">{t.feedbackTitle}</h3>
      <p className="ct5-note">{t.feedbackIntro}</p>
      {error && <p role="alert" className="ct5-error">{error}</p>}
      {note && <p className="ct5-success-text">{note}</p>}
      <div className="ct5-field ct5-field-full">
        <label className="field-label" htmlFor="feedback-content">{t.feedbackContent}</label>
        <textarea id="feedback-content" className="ct5-textarea" rows={2} value={content} onChange={(e) => setContent(e.target.value)} />
      </div>
      <div className="ct5-form-actions">
        <select className="select ct5-select-sm" aria-label={t.feedbackSource} value={source} onChange={(e) => setSource(e.target.value as typeof source)}>
          <option value="user">{t.feedbackUser}</option><option value="manual">{t.feedbackManual}</option>
        </select>
        <label className="ct5-check"><input type="checkbox" checked={wake} onChange={(e) => setWake(e.target.checked)} />{t.feedbackWake}</label>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy || !content.trim()} onClick={() => void send()}>{t.feedbackSend}</button>
      </div>
      {items.length === 0 ? <p className="ct5-muted">{t.feedbackEmpty}</p> : (
        <ul className="ct5-list">{items.slice(-8).reverse().map((item) => (
          <li key={item.id}><span className="ct5-tag">{item.status === "new" ? t.feedbackNew : t.feedbackConsumed}</span> {item.content}</li>
        ))}</ul>
      )}
    </section>
  );
}

export function BlindReviewControl({ missionId, rehearsal, done }: { missionId: string; rehearsal?: boolean | undefined; done: () => void }) {
  const { instances } = useChoices();
  const [instanceId, setInstanceId] = useState("");
  const [focus, setFocus] = useState("");
  const [downgrade, setDowngrade] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      await call(`/api/v1/missions/${missionId}/fresh-eyes/run`, {
        ...(rehearsal ? { harness_id: "mock" } : { instance_id: instanceId || instances[0]?.id }),
        ...(focus.trim() ? { focus: focus.trim() } : {}),
        allow_downgrade: downgrade,
      });
      done();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return (
    <div data-testid="mission-blind-review">
      <p className="ct5-note">{t.reviewIntro}</p>
      {error && <p role="alert" className="ct5-error">{error}</p>}
      <div className="ct5-form-actions">
        {!rehearsal && instances.length > 0 && (
          <select className="select ct5-select-sm" aria-label={t.instance} value={instanceId || instances[0]!.id} onChange={(e) => setInstanceId(e.target.value)}>
            {instances.map((i) => <option key={i.id} value={i.id}>{i.name} · {i.harness}</option>)}
          </select>
        )}
        <input className="text-input ct5-grow" aria-label={t.reviewFocus} placeholder={t.reviewFocus} value={focus} onChange={(e) => setFocus(e.target.value)} />
        <button type="button" className="btn btn-primary btn-sm" disabled={busy || (!rehearsal && !instances.length)} onClick={() => void run()}>
          {busy ? t.reviewRunning : t.reviewRun}</button>
      </div>
      <label className="ct5-check"><input type="checkbox" checked={downgrade} onChange={(e) => setDowngrade(e.target.checked)} />{t.reviewDowngrade}</label>
      {!rehearsal && !instances.length && <p className="ct5-warn-text">{t.noInstance}</p>}
    </div>
  );
}
export const reviewKindLabel = (independent: boolean) => independent ? t.reviewIndependent : t.reviewOrdinary;
