import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  BEHAVIOR_TENDENCIES, DECISION_AUTHORITY_PRESETS, RESOURCE_STRATEGIES, WAKE_POLICY_MODES,
  type Mission, type MissionBudgetView, type MissionDetail, type MissionInsights, type MissionStatus,
} from "@nexuscore/contracts";
import { GaugeIcon, LayersIcon, PlusIcon, RefreshIcon, SparklesIcon, StopIcon } from "../../components/Icons.js";
import { ct5Api, ct5ErrorMessage, type MissionAction } from "./api.js";
import {
  behaviorTendencyLabel, budgetAvailableLabel, budgetHardLabel, buildMissionBody, decisionAuthorityLabel,
  describeBudget, formatTime, formatTokenCount, missionActionLabel, missionStatusLabel, resourceStrategyHint,
  resourceStrategyLabel, summarizeJson, wakeModeLabel,
} from "./logic.js";
import { MISSION_STATUS_LABELS, completionLabels, missionText as t, ui } from "./strings.js";
import type { MissionFormInput } from "./logic.js";
import { ActivityIcon, Loading, Notice, Retry, useCardData } from "./WorkspaceUI.js";
import { DecisionCenter, ReviewCenter } from "./MissionReviews.js";
import { MissionFeedbackPanel, MissionIntakePanel, leadModeLabel, rehearsalTag } from "./MissionEntrance.js";
import { commonText } from "../../i18n/common.js";
import { fetchWithLocale } from "../../i18n/locale.js";

export interface MissionWorkspaceProps {
  readonly focusMissionId?: string | null;
  readonly createRequest?: number;
  readonly onToast?: (kind: "success" | "error" | "info" | "warning", message: string) => void;
}

type Notify = NonNullable<MissionWorkspaceProps["onToast"]>;
const EVENT_DISPLAY_LIMIT = 50;
const EVENT_FETCH_LIMIT = 200;
const EMPTY_CREATE_FORM: MissionFormInput = {
  title: "", purpose: "", objective: "", intervalSeconds: "3600", wakeMode: "agent_decides",
  decisionAuthority: "strict_supervision", behaviorTendency: "independent_partner", resourceStrategy: "lean",
};

function MissionBadge({ status }: { status: MissionStatus }) {
  const tone = status === "budget_blocked" ? "bad" : ["running", "completed"].includes(status) ? "ok"
    : ["draft", "archived"].includes(status) ? "muted" : "warn";
  return <span className={`ct5-badge ct5-badge-${tone}`}>{missionStatusLabel(status)}</span>;
}

function CreateMission({ open, request, close, created }: {
  open: boolean;
  request: number;
  close: () => void;
  created: (mission: Mission) => void;
}) {
  const [draft, setDraft] = useState(EMPTY_CREATE_FORM);
  const [errors, setErrors] = useState<readonly string[]>([]);
  const [creating, setCreating] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) {
      setErrors([]);
      titleRef.current?.focus();
    }
  }, [open, request]);
  const patch = (field: keyof MissionFormInput, value: string) => setDraft((prev) => ({ ...prev, [field]: value }) as MissionFormInput);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creating) return;
    const built = buildMissionBody(draft);
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    setErrors([]);
    setCreating(true);
    try {
      const result = await ct5Api.createMission(built.body);
      setDraft(EMPTY_CREATE_FORM);
      created(result.mission);
    } catch (cause) {
      setErrors([ct5ErrorMessage(cause)]);
    } finally {
      setCreating(false);
    }
  };
  if (!open) return null;
  const selects = [
    ["wakeMode", "wake-mode", t.mode, WAKE_POLICY_MODES, wakeModeLabel],
    ["decisionAuthority", "authority", t.authority, DECISION_AUTHORITY_PRESETS, decisionAuthorityLabel],
    ["behaviorTendency", "tendency", t.behavior, BEHAVIOR_TENDENCIES, behaviorTendencyLabel],
    ["resourceStrategy", "resource", t.strategy, RESOURCE_STRATEGIES, resourceStrategyLabel],
  ] as const;
  return (
    <form className="ct5-card ct5-form ct5-create-mission" onSubmit={(event) => void submit(event)}
      onKeyDown={(event) => { if (event.key === "Escape" && !creating) close(); }}>
      <h2 className="ct5-card-title"><PlusIcon size={16} />{t.create}</h2>
      <div className="ct5-form-grid">
        <div className="ct5-field ct5-field-full">
          <label className="field-label" htmlFor="ct5-mission-title">{ui.title}</label>
          <input ref={titleRef} id="ct5-mission-title" className="text-input" value={draft.title} maxLength={200}
            placeholder={t.example} onChange={(event) => patch("title", event.target.value)} />
        </div>
        {(["purpose", "objective"] as const).map((field) => (
          <div key={field} className="ct5-field ct5-field-full">
            <label className="field-label" htmlFor={`ct5-mission-${field}`}>{t[field]}</label>
            <textarea id={`ct5-mission-${field}`} className="ct5-textarea" rows={2} value={draft[field]}
              placeholder={field === "purpose" ? t.purposeHint : t.objectiveHint} onChange={(event) => patch(field, event.target.value)} />
          </div>
        ))}
        {selects.map(([field, id, label, options, getLabel]) => (
          <div key={field} className="ct5-field">
            <label className="field-label" htmlFor={`ct5-mission-${id}`}>{label}</label>
            <select className="select" id={`ct5-mission-${id}`} value={draft[field]} onChange={(event) => patch(field, event.target.value)}>
              {options.map((value) => <option key={value} value={value}>{getLabel(value)}</option>)}
            </select>
            {field === "wakeMode" && draft.wakeMode === "interval" && <>
              <label className="field-label" htmlFor="ct5-mission-interval">{t.interval}</label>
              <input id="ct5-mission-interval" className="text-input" inputMode="numeric" value={draft.intervalSeconds}
                placeholder={t.intervalHint} onChange={(event) => patch("intervalSeconds", event.target.value)} />
            </>}
            {field === "resourceStrategy" && <p className="ct5-hint">{resourceStrategyHint(draft.resourceStrategy)}</p>}
          </div>
        ))}
      </div>
      {errors.length > 0 && <div className="ct5-error-block" role="alert">{errors.map((message) => <p key={message}>{message}</p>)}</div>}
      <div className="ct5-form-actions">
        <button type="submit" className="btn btn-primary btn-sm" disabled={creating}>{creating ? ui.creating : t.submit}</button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={creating} onClick={close}>{ui.cancel}</button>
      </div>
    </form>
  );
}

function ContractCard({ mission }: { mission: MissionDetail["mission"] }) {
  const contract = mission.contract;
  const policy = contract.completion_policy;
  const wake = contract.wake_policy;
  const label = (key: string) => completionLabels[key] ?? key;
  const fields = [
    [t.why, contract.purpose], [t.goal, contract.objective], [t.scope, contract.scope.join(commonText.listSep) || ui.empty],
    [t.excluded, contract.non_goals.join(commonText.listSep) || ui.empty], [t.authority, decisionAuthorityLabel(contract.decision_authority)],
    [t.behavior, behaviorTendencyLabel(contract.behavior_tendency)],
    [t.completion, t.completionSummary(label(policy.on_target), label(policy.on_behind), label(policy.on_deadline))],
    [t.strategy, `${resourceStrategyLabel(contract.resource_strategy)}${commonText.openParen}${resourceStrategyHint(contract.resource_strategy)}${commonText.closeParen}`],
    [t.wake, t.wakeSummary(wakeModeLabel(wake.mode), wake.min_cooldown_seconds, wake.max_next_wake_days, wake.timezone, wake.interval_seconds)],
  ] as const;
  return <section className="ct5-card">
    <h3 className="ct5-card-title"><LayersIcon size={17} />{t.contract}</h3>
    <dl className="ct5-kv">{fields.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
  </section>;
}

function Metrics({ values }: { values: ReadonlyArray<readonly [string, string | number]> }) {
  return <div className="ct5-stat-grid">
    {values.map(([name, value]) => <div className="ct5-stat" key={name}><span>{name}</span><strong>{value}</strong></div>)}
  </div>;
}

function InsightMetrics({ data }: { data: MissionInsights }) {
  return <>
    <Metrics values={[
      [t.cycles, data.cycles.total], [t.tasks, data.tasks.total], [t.pending, data.pending_decisions_count],
      [t.memory, data.memory_entries_count], [t.reviewCount, `${data.review_runs_count} / ${data.review_findings_count}`],
    ]} />
    <div className="ct5-meta-row ct5-breakdown">
      {([[t.completed, data.cycles.completed], [t.failed, data.cycles.failed], [t.running, data.cycles.running],
        [t.succeeded, data.tasks.succeeded], [t.taskFailed, data.tasks.failed]] as const).map(([name, count]) => (
        <span key={name}>{name} <b>{count}</b></span>
      ))}
    </div>
    <p className="ct5-note">{t.summary}{data.last_cycle_summary ?? t.noSummary}</p>
  </>;
}

function BudgetMetrics({ data }: { data: MissionBudgetView }) {
  const budget = describeBudget(data);
  const limit = budget.available !== null ? budget.hard : null;
  const percent = (value: number) => limit && limit > 0 ? Math.min(100, value / limit * 100) : 0;
  const used = percent(budget.used);
  const occupied = percent(budget.used + budget.reserved);
  return <>
    <div className="ct5-card-head">
      <span className="ct5-tag ct5-tag-accent">{t.strategy} · {resourceStrategyLabel(data.strategy)}</span>
      {limit !== null && limit > 0 && <span className="ct5-muted">{t.usage} {Math.round(occupied)}%</span>}
    </div>
    {limit !== null && limit > 0 && <div className="ct5-budget-bar" role="meter" aria-label={t.usage} aria-valuemin={0} aria-valuemax={100} aria-valuenow={occupied}>
      <span style={{ width: `${used}%` }} /><span style={{ width: `${occupied - used}%` }} />
    </div>}
    <Metrics values={[
      [t.used, formatTokenCount(budget.used)], [t.reserved, formatTokenCount(budget.reserved)], [t.available, budgetAvailableLabel(budget)],
      [t.hard, budgetHardLabel(budget)], [t.unknown, formatTokenCount(budget.unknown)], [t.granted, formatTokenCount(budget.granted)],
    ]} />
    <div className="ct5-tag-row"><span className="ct5-muted">{t.sources}</span>
      {budget.sourceLabels.map((label) => <span key={label} className="ct5-tag">{label}</span>)}
      {budget.flags.map((flag) => <span key={flag} className="ct5-tag ct5-tag-warn">{flag}</span>)}
    </div>
    {data.soft_limit_reached && <p className="ct5-warn-text">{t.softWarning}</p>}
    {data.hard_limit_reached && <p className="ct5-error">{t.hardWarning}</p>}
  </>;
}

const statusAction: Partial<Record<MissionStatus, MissionAction>> = {
  draft: "start", ready: "wake", sleeping: "wake", running: "pause", paused: "resume",
};

function MissionDashboard({ id, notify, reloadList }: { id: string; notify: Notify; reloadList: () => void }) {
  const detail = useCardData(useCallback(() => ct5Api.getMission(id), [id]));
  const insights = useCardData(useCallback(() => ct5Api.missionInsights(id), [id]));
  const budget = useCardData(useCallback(() => ct5Api.missionBudget(id), [id]));
  const events = useCardData(useCallback(async () => {
    const page = await ct5Api.missionEvents(id, 0, EVENT_FETCH_LIMIT);
    return [...page.events].sort((a, b) => b.seq - a.seq).slice(0, EVENT_DISPLAY_LIMIT);
  }, [id]));
  const [busy, setBusy] = useState(false);
  const [dataEpoch, setDataEpoch] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const refresh = () => {
    setError(null);
    void detail.reload();
    void insights.reload();
    void budget.reload();
    void events.reload();
    setDataEpoch((n) => n + 1);
  };
  const act = async (action: MissionAction) => {
    if (busy) return;
    const label = missionActionLabel(action);
    if (action === "stop" && typeof window !== "undefined" && typeof window.confirm === "function" && !window.confirm(t.stopConfirm(label))) return;
    setBusy(true);
    setError(null);
    try {
      await ct5Api.missionAction(id, action, action === "stop" ? { reason: t.stopReason } : undefined);
      if (!active.current) return;
      notify("success", t.actionDone(label));
      refresh();
      reloadList();
    } catch (cause) {
      if (!active.current) return;
      const message = ct5ErrorMessage(cause);
      setError(message);
      notify("error", message);
    } finally {
      setBusy(false);
    }
  };
  const mission = detail.data?.mission;
  const cycle = detail.data?.latest_cycle;
  const primary = mission && statusAction[mission.status];
  const panels = { missionId: id, notify, refreshInsights: insights.reload };
  return <>
    {detail.error ? <Retry message={detail.error} retry={detail.reload} /> : !mission ? (
      <div className="ct5-card ct5-empty">{detail.loading ? <Loading>{t.detailLoading}</Loading> : t.missing}</div>
    ) : (
      <section className="ct5-card ct5-hero">
        <div className="ct5-card-head">
          <div className="ct5-title-row">
            <h2 className="ct5-mission-title">{mission.title}</h2><MissionBadge status={mission.status} />
            <span className="ct5-tag">{t.contractVersion}{mission.current_version}</span>
            <span className="ct5-tag">{leadModeLabel(mission)}</span>
            {mission.rehearsal && <span className="ct5-tag ct5-tag-warn">{rehearsalTag()}</span>}
          </div>
          <div className="ct5-actions">
            {primary && <button type="button" className="btn btn-primary btn-sm" disabled={busy || detail.loading}
              onClick={() => void act(primary)}>{missionActionLabel(primary)}</button>}
            {mission.status !== "archived" && <button type="button" className="btn btn-secondary btn-sm ct5-btn-danger" disabled={busy || detail.loading}
              onClick={() => void act("stop")}><StopIcon size={13} />{missionActionLabel("stop")}</button>}
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy || detail.loading} onClick={refresh}><RefreshIcon size={14} />{ui.refresh}</button>
          </div>
        </div>
        <div className="ct5-meta-row">
          <strong>{t.next}{formatTime(mission.next_wake_at)}</strong>
          <span>{ui.created}{formatTime(mission.created_at)}</span><span>{ui.updated}{formatTime(mission.updated_at)}</span>
        </div>
        {error && <p role="alert" className="ct5-error">{error}</p>}
      </section>
    )}
    <section className="ct5-card ct5-insights">
      <div className="ct5-card-head">
        <h3 className="ct5-card-title"><SparklesIcon size={17} />{t.insights}</h3>
        <button type="button" className="btn btn-ghost btn-sm" disabled={insights.loading} onClick={() => void insights.reload()}>{ui.refresh}</button>
      </div>
      {insights.error ? <Retry message={insights.error} retry={insights.reload} /> : insights.data ? <InsightMetrics data={insights.data} /> : <Loading />}
    </section>
    <div className="ct5-overview">
      {mission && <ContractCard mission={mission} />}
      <section className="ct5-card ct5-budget">
        <h3 className="ct5-card-title"><GaugeIcon size={17} />{t.budget}</h3>
        {budget.error ? <Retry message={budget.error} retry={budget.reload} /> : budget.data ? <BudgetMetrics data={budget.data} /> : <Loading />}
      </section>
    </div>
    <section className="ct5-card">
      <div className="ct5-card-head">
        <h3 className="ct5-card-title"><RefreshIcon size={17} />{t.events}</h3>
        <span className="ct5-muted">{t.eventCount(events.data?.length ?? 0, EVENT_DISPLAY_LIMIT)}</span>
        <button type="button" className="btn btn-secondary btn-sm" disabled={events.loading} onClick={() => { void events.reload(); void detail.reload(); }}>{ui.refresh}</button>
      </div>
      {cycle && <p className="ct5-note">{t.latest}{cycle.cycle_no}{commonText.openParen}{cycle.status}{`${commonText.closeParen}${commonText.colon}`}{cycle.summary ?? t.noSummary}</p>}
      {events.error ? <Retry message={events.error} retry={events.reload} /> : events.loading ? <Loading /> : !events.data?.length ? <p className="ct5-muted">{t.noEvents}</p> : (
        <ol className="ct5-list ct5-event-list" tabIndex={0} aria-label={t.events}>
          {events.data.map((event) => <li className="ct5-event-row" key={event.id}>
            <ActivityIcon kind={event.type} />
            <div><div className="ct5-title-row"><span className="ct5-mono">#{event.seq}</span><strong>{event.type}</strong>
              <time className="ct5-muted" dateTime={event.created_at}>{formatTime(event.created_at)}</time></div>
              <span className="ct5-event-data">{summarizeJson(event.data, 140)}</span>
            </div>
          </li>)}
        </ol>
      )}
    </section>
    <MissionFeedbackPanel key={`feedback-${dataEpoch}`} missionId={id} />
    <DecisionCenter key={`decisions-${dataEpoch}`} {...panels} />
    <ReviewCenter key={`reviews-${dataEpoch}`} {...panels} rehearsal={mission?.rehearsal} />
  </>;
}

/**
 * B13/B14 的诚实口径（无条件 P1）：没有后台服务和托盘之前，关掉
 * 窗口使命就会停。这句话必须在使命页上看得见，不能只躺在手册里。
 * 文案读服务端的 /runtime/presence，界面和 CLI 说同一份话。
 */
function PresenceBanner() {
  const [presence, setPresence] = useState<{ warning: string; active_missions: number; active_wakes: number; background_service: boolean } | null>(null);
  useEffect(() => {
    let alive = true;
    fetchWithLocale("/api/v1/runtime/presence").then((r) => r.json()).then((j) => { if (alive) setPresence(j); }).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  if (!presence || presence.background_service) return null;
  if (presence.active_missions === 0 && presence.active_wakes === 0) return null;
  return <div className="ct5-notice ct5-notice-warning" role="status" data-testid="runtime-presence-warning">{presence.warning}</div>;
}

export function MissionWorkspace({ focusMissionId, createRequest = 0, onToast }: MissionWorkspaceProps) {
  const list = useCardData(useCallback(() => ct5Api.listMissions(), []));
  const missions = list.data ?? [];
  const [selected, setSelected] = useState<string | null>(focusMissionId || null);
  const selectedId = selected ?? missions[0]?.id ?? null;
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<{ kind: Parameters<Notify>[0]; message: string } | null>(null);
  const activeItem = useRef<HTMLButtonElement>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  const notify: Notify = (kind, message) => {
    setNotice({ kind, message });
    onToast?.(kind, message);
  };
  const reset = () => { setQuery(""); setStatus(""); };
  const select = (id: string) => {
    setOpen(false);
    setSelected(id);
  };
  useEffect(() => {
    if (!focusMissionId) return;
    reset();
    select(focusMissionId);
  }, [focusMissionId]);
  useEffect(() => {
    if (createRequest > 0) setOpen(true);
  }, [createRequest]);
  useEffect(() => {
    if (selectedId && !selected) setSelected(selectedId);
    activeItem.current?.scrollIntoView?.({ block: "nearest" });
  }, [selectedId, selected, list.data, focusMissionId]);
  const needle = query.trim().toLowerCase();
  const filtered = missions.filter((item) => (!status || item.status === status) && `${item.title} ${item.id}`.toLowerCase().includes(needle));
  const close = () => { setOpen(false); createButton.current?.focus(); };
  return (
    <div className="ct5-workspace ct5-mission-ws" data-testid="ct5-mission-workspace">
      <header className="ct5-ws-header">
        <div className="ct5-ws-header-main"><h1 className="ct5-ws-title">{t.title}</h1><p className="ct5-ws-subtitle">{t.subtitle}</p></div>
        <div className="ct5-ws-header-actions">
          <button type="button" ref={createButton} className="btn btn-primary btn-sm" aria-expanded={open} onClick={() => setOpen(!open)}>
            {!open && <PlusIcon size={15} />}{open ? t.collapse : t.create}
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={list.loading} onClick={() => void list.reload()}><RefreshIcon size={14} />{t.refreshList}</button>
        </div>
      </header>
      <Notice notice={notice} close={() => setNotice(null)} />
      <PresenceBanner />
      <div className="ct5-mission-grid">
        <aside className="ct5-card ct5-col-left">
          <div className="ct5-card-head"><h2 className="ct5-card-title">{t.list}</h2><span className="ct5-tag">{ui.items(filtered.length)}</span></div>
          <input className="text-input" type="search" placeholder={t.search} aria-label={t.search} value={query} onChange={(event) => setQuery(event.target.value)} />
          <select className="select" value={status} aria-label={t.filter} onChange={(event) => setStatus(event.target.value)}>
            <option value="">{t.all}</option>
            {Object.entries(MISSION_STATUS_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
          {list.error && <Retry message={list.error} retry={list.reload} />}
          {list.loading && !missions.length ? <Loading /> : !missions.length ? (!list.error && <p className="ct5-muted">{t.empty}</p>) :
            !filtered.length ? <div className="ct5-empty"><p>{t.noMatch}</p><button className="btn btn-secondary btn-sm" type="button" onClick={reset}>{ui.reset}</button></div> : (
              <ul className="ct5-list ct5-master-list">
                {filtered.map((item) => <li key={item.id}>
                  <button ref={item.id === selectedId ? activeItem : null} type="button" aria-pressed={!open && item.id === selectedId}
                    className={`ct5-mission-item${!open && item.id === selectedId ? " is-active" : ""}`} onClick={() => select(item.id)}>
                    <span className="ct5-mission-item-top"><MissionBadge status={item.status} /><span className="ct5-mono ct5-mission-item-id" title={item.id}>{item.id}</span></span>
                    <span className="ct5-mission-item-title">{item.title}</span>
                    <span className="ct5-muted ct5-small">{t.next}{formatTime(item.next_wake_at)}</span>
                  </button>
                </li>)}
              </ul>
            )}
        </aside>
        {open && <div className="ct5-col-right">
          <MissionIntakePanel created={(mission) => { notify("success", t.created(mission.title)); reset(); select(mission.id); void list.reload(); }} />
          <CreateMission open={open} request={createRequest} close={close} created={(mission) => {
            notify("success", t.created(mission.title)); reset(); select(mission.id); void list.reload();
          }} />
        </div>}
        <div className="ct5-col-right" hidden={open}>
          {selectedId ? <MissionDashboard key={selectedId} id={selectedId} notify={notify} reloadList={list.reload} /> : (
            <div className="ct5-card ct5-empty"><LayersIcon size={28} /><p>{t.select}</p></div>
          )}
        </div>
      </div>
    </div>
  );
}
