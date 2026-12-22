import { useCallback, useEffect, useRef, useState } from "react";
import type { Decision, DecisionRespondBody, DisposeReviewFindingBody, ReviewFinding, ReviewRun } from "@nexuscore/contracts";
import { CheckIcon, MessageSquareIcon, RefreshIcon, ShieldIcon } from "../../components/Icons.js";
import { ct5Api, ct5ErrorMessage } from "./api.js";
import {
  DISPOSITION_ACTIONS, decisionKindLabel, decisionReversibilityLabel, decisionStatusLabel,
  dispositionLabel, formatTime, formatTokenCount, reviewRunStatusLabel, reviewSeverityLabel,
} from "./logic.js";
import { missionText as t, ui } from "./strings.js";
import { Loading, Retry, useCardData } from "./WorkspaceUI.js";
import { commonText } from "../../i18n/common.js";
import { BlindReviewControl, reviewKindLabel } from "./MissionEntrance.js";
import { memoryEconomyText as met } from "./MemoryEconomy.strings.js";
import { ApiError } from "../../lib/api.js";

interface PanelProps {
  missionId: string;
  notify: (kind: "success" | "error", message: string) => void;
  refreshInsights: () => void;
}

type Reply = "approve" | "reject" | "defer";

function decisionTone(status: Decision["status"]) {
  switch (status) {
    case "approved": case "executed": return "ok";
    case "pending": case "proposed": case "deferred": return "warn";
    case "rejected": case "expired": return "bad";
    default: return "muted";
  }
}

function DecisionCard({ decision, disabled, respond }: {
  decision: Decision;
  disabled: boolean;
  respond: (body: DecisionRespondBody) => void;
}) {
  const [optionId, setOptionId] = useState<string | null>(null);
  const [conditions, setConditions] = useState("");
  const pending = decision.status === "pending" || decision.status === "proposed";
  const submit = (response: Reply) => {
    if (decision.options.length > 0 && optionId === null && response !== "defer") return;
    const body: DecisionRespondBody = { response, base_version: decision.version };
    if (optionId !== null) body.option_id = optionId;
    if (response !== "defer" && conditions.trim()) body.conditions = conditions.trim();
    respond(body);
  };
  return (
    <li className={`ct5-subcard${pending ? " is-pending" : ""}`}>
      <div className="ct5-title-row">
        <strong>{decision.title}</strong>
        <span className="ct5-tag">{decisionKindLabel(decision.kind)}</span>
        <span className={`ct5-badge ct5-badge-${decisionTone(decision.status)}`}>{decisionStatusLabel(decision.status)}</span>
        <span className="ct5-tag">v{decision.version}</span>
      </div>
      {decision.background && <p className="ct5-text">{decision.background}</p>}
      {decision.why_now && <p className="ct5-note">{t.whyNow}{decision.why_now}</p>}
      <div className="ct5-meta-row">
        <span>{t.reversibility}{decisionReversibilityLabel(decision.reversibility)}</span>
        <span>{t.cost}{decision.cost_impact_tokens === null ? ui.empty : `${formatTokenCount(decision.cost_impact_tokens)} token`}</span>
        {decision.expires_at !== null && <span>{t.expires}{formatTime(decision.expires_at)}</span>}
      </div>
      {decision.options.length > 0 && (
        <div className="ct5-option-list" role={pending ? "radiogroup" : "group"} aria-label={decision.title}>
          {decision.options.map((option) => (
            <label key={option.id} className="ct5-option">
              {pending && <input type="radio" name={`ct5-option-${decision.id}`} value={option.id}
                checked={optionId === option.id} disabled={disabled} onChange={() => setOptionId(option.id)} />}
              <span>
                <strong>{option.label}</strong>{" "}
                {option.id === decision.recommended_option_id && <span className="ct5-tag ct5-tag-accent">{t.recommended}</span>}
                {option.description && <span className="ct5-muted">{commonText.colon}{option.description}</span>}
                {option.estimated_impact !== null && <span className="ct5-muted">{commonText.openParen}{t.impact}{option.estimated_impact}{commonText.closeParen}</span>}
              </span>
            </label>
          ))}
        </div>
      )}
      {decision.risks.length > 0 && <p className="ct5-warn-text">{t.risks}{decision.risks.join(commonText.semi)}</p>}
      {pending ? (
        <div className="ct5-decision-actions">
          <input className="text-input ct5-grow" aria-label={t.conditions} placeholder={t.conditions} value={conditions}
            disabled={disabled} onChange={(event) => setConditions(event.target.value)} />
          <div className="ct5-actions">
            <button type="button" className="btn btn-primary btn-sm" disabled={disabled || (decision.options.length > 0 && optionId === null)} onClick={() => submit("approve")}><CheckIcon size={14} />{ui.approve}</button>
            <button type="button" className="btn btn-secondary btn-sm ct5-btn-danger" disabled={disabled} onClick={() => submit("reject")}>{ui.reject}</button>
            <button type="button" className="btn btn-secondary btn-sm" disabled={disabled} onClick={() => submit("defer")}>{ui.defer}</button>
          </div>
        </div>
      ) : <p className="ct5-muted">{t.resolved}{commonText.openParen}{decisionStatusLabel(decision.status)}{decision.resolved_at ? ` · ${formatTime(decision.resolved_at)}` : ""}{commonText.closeParen}</p>}
    </li>
  );
}

export function DecisionCenter({ missionId, notify, refreshInsights }: PanelProps) {
  const decisions = useCardData(useCallback(() => ct5Api.listDecisions(missionId), [missionId]));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const respond = async (decision: Decision, body: DecisionRespondBody) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await ct5Api.respondDecision(missionId, decision.id, body);
      if (!active.current) return;
      decisions.setData((previous) => previous?.map((item) => item.id === updated.id ? updated : item) ?? null);
      notify("success", t.decisionDone(decision.title, decisionStatusLabel(updated.status)));
      refreshInsights();
    } catch (cause) {
      if (!active.current) return;
      const message = ct5ErrorMessage(cause);
      setError(message);
      notify("error", message);
    } finally {
      setBusy(false);
    }
  };
  const items = decisions.data ?? [];
  return (
    <section className="ct5-card" id="ct5-decisions">
      <div className="ct5-card-head">
        <h3 className="ct5-card-title"><MessageSquareIcon size={17} />{t.decisions}</h3>
        {decisions.data && <span className="ct5-muted">{t.decisionCount(items.filter((d) => d.status === "pending").length, items.length)}</span>}
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy || decisions.loading}
          onClick={() => { setError(null); void decisions.reload(); }}><RefreshIcon size={14} />{ui.refresh}</button>
      </div>
      {error !== null && <p className="ct5-error" role="alert">{error}</p>}
      {decisions.error ? <Retry message={decisions.error} retry={decisions.reload} /> : decisions.loading ? <Loading /> :
        items.length === 0 ? <p className="ct5-muted">{t.noDecisions}</p> : (
          <ul className="ct5-list">
            {items.map((decision) => <DecisionCard key={`${decision.id}:${decision.version}`} decision={decision} disabled={busy}
              respond={(body) => void respond(decision, body)} />)}
          </ul>
        )}
    </section>
  );
}

function FindingCard({ finding, disabled, busy, dispose }: {
  finding: ReviewFinding;
  disabled: boolean;
  busy: boolean;
  dispose: (body: DisposeReviewFindingBody) => void;
}) {
  const [choice, setChoice] = useState<ReviewFinding["disposition"]>(finding.disposition === "unreviewed" ? "adopt" : finding.disposition);
  const [reason, setReason] = useState("");
  const [sediment, setSediment] = useState(false);
  const tone = ["critical", "high"].includes(finding.severity) ? "bad" : finding.severity === "medium" ? "warn" : "muted";
  return (
    <li className="ct5-subcard">
      <div className="ct5-title-row">
        <span className="ct5-mono">#{finding.finding_no}</span><strong>{finding.title}</strong>
        <span className={`ct5-badge ct5-badge-${tone}`}>{reviewSeverityLabel(finding.severity)}</span>
        <span className="ct5-tag">{finding.category}</span>
      </div>
      <p className="ct5-text">{finding.observation}</p>
      {finding.suggestion && <p className="ct5-note">{t.suggestion}{finding.suggestion}</p>}
      <div className="ct5-meta-row">
        <span className="ct5-muted">{t.current}{dispositionLabel(finding.disposition)}</span>
        {finding.disposition_reason && <span className="ct5-muted">{t.explanation}{finding.disposition_reason}</span>}
      </div>
      <div className="ct5-dispose-row">
        <select className="select ct5-select-sm" aria-label={t.disposition} value={choice} disabled={busy}
          onChange={(event) => setChoice(event.target.value as ReviewFinding["disposition"])}>
          {DISPOSITION_ACTIONS.map((option) => <option key={option} value={option}>{dispositionLabel(option)}</option>)}
        </select>
        <input className="text-input ct5-grow" aria-label={t.reason} placeholder={t.reason} disabled={busy}
          value={reason} onChange={(event) => setReason(event.target.value)} />
        <label className="ct5-check"><input type="checkbox" checked={sediment} disabled={busy}
          onChange={(event) => setSediment(event.target.checked)} />{t.sediment}</label>
        <button type="button" className="btn btn-primary btn-sm" disabled={disabled} onClick={() => dispose({
          disposition: choice, sediment_to_memory: sediment, ...(reason.trim() ? { disposition_reason: reason.trim() } : {}),
        })}>{busy ? ui.submitting : sediment ? t.submitSediment : t.dispose}</button>
      </div>
    </li>
  );
}

function Findings({ missionId, runId, notify, refreshInsights }: PanelProps & { runId: string }) {
  const findings = useCardData(useCallback(() => ct5Api.reviewFindings(missionId, runId), [missionId, runId]));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tombstoned, setTombstoned] = useState<{ finding: ReviewFinding; body: DisposeReviewFindingBody } | null>(null);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const dispose = async (finding: ReviewFinding, body: DisposeReviewFindingBody) => {
    if (busy !== null) return;
    setBusy(finding.id);
    setNotice(null);
    setError(null);
    try {
      const result = await ct5Api.disposeFinding(missionId, runId, finding.id, body);
      if (!active.current) return;
      setTombstoned(null);
      findings.setData((previous) => previous?.map((item) => item.id === result.finding.id ? result.finding : item) ?? null);
      const message = t.disposed(result.finding.title, result.memory_entry?.id);
      setNotice(message);
      notify("success", message);
      if (result.memory_entry) refreshInsights();
    } catch (cause) {
      if (!active.current) return;
      // C13 墓碑挡下不是普通错误：处置还没落库，给用户本人显式确认
      // 入口重交同一份处置，不让他猜为什么沉淀不了。
      if (cause instanceof ApiError && cause.details["tombstoned"] === true) {
        setTombstoned({ finding, body });
      } else {
        const message = ct5ErrorMessage(cause);
        setError(message);
        notify("error", message);
      }
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="ct5-findings">
      <div className="ct5-card-head">
        <h4 className="ct5-subtitle">{t.findings}</h4>
        <button type="button" className="btn btn-secondary btn-sm" disabled={findings.loading || busy !== null}
          onClick={() => { setError(null); setNotice(null); void findings.reload(); }}><RefreshIcon size={14} />{ui.refresh}</button>
      </div>
      {findings.error ? <Retry message={findings.error} retry={findings.reload} /> : findings.loading ? <Loading /> :
        !findings.data?.length ? <p className="ct5-muted">{t.noFindings}</p> : (
          <ul className="ct5-list">
            {findings.data.map((finding) => <FindingCard key={finding.id} finding={finding} busy={busy === finding.id}
              disabled={busy !== null} dispose={(body) => void dispose(finding, body)} />)}
          </ul>
        )}
      {tombstoned && (
        <div className="ct5-confirm-box" role="alert">
          <p className="ct5-warn-text">{met.confirmForgotten}</p>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null}
            onClick={() => void dispose(tombstoned.finding, { ...tombstoned.body, confirm_previously_forgotten: true })}>{met.confirmForgottenButton}</button>
        </div>
      )}
      {error && <p role="alert" className="ct5-error">{error}</p>}
      {notice && <p className="ct5-success-text">{notice}</p>}
    </div>
  );
}

function runTone(status: ReviewRun["status"]) {
  if (status === "completed") return "ok";
  if (status === "failed") return "bad";
  return status === "pending" || status === "running" ? "warn" : "muted";
}

export function ReviewCenter(props: PanelProps & { rehearsal?: boolean | undefined }) {
  const { missionId } = props;
  const runs = useCardData(useCallback(() => ct5Api.missionFreshEyes(missionId), [missionId]));
  const [runId, setRunId] = useState<string | null>(null);
  useEffect(() => {
    setRunId(null);
  }, [missionId]);
  return (
    <section className="ct5-card" id="ct5-reviews">
      <div className="ct5-card-head">
        <h3 className="ct5-card-title"><ShieldIcon size={17} />{t.reviews}</h3>
        {runs.data && <span className="ct5-muted">{t.reviewTotal(runs.data.length)}</span>}
      </div>
      <BlindReviewControl missionId={missionId} rehearsal={props.rehearsal} done={() => { void runs.reload(); props.refreshInsights(); }} />
      {runs.error ? <Retry message={runs.error} retry={runs.reload} /> : runs.loading ? <Loading /> :
        !runs.data?.length ? <p className="ct5-muted">{t.noRuns}</p> : (
          <div className="ct5-run-list">
            {runs.data.map((run) => (
              <button key={run.id} type="button" aria-pressed={runId === run.id}
                className={`ct5-run-row${runId === run.id ? " is-active" : ""}`} onClick={() => setRunId(run.id)}>
                <span className={`ct5-badge ct5-badge-${runTone(run.status)}`}>{reviewRunStatusLabel(run.status)}</span>
                <span className="ct5-tag">{reviewKindLabel(run.isolation.independent)}</span>
                <span className="ct5-mono">{run.harness_id}</span>
                <span className="ct5-muted ct5-small">{formatTime(run.created_at)}</span>
                <span className="ct5-run-summary">{run.report_summary ?? t.noReport}</span>
              </button>
            ))}
          </div>
        )}
      {runId && <Findings key={runId} {...props} runId={runId} />}
    </section>
  );
}
