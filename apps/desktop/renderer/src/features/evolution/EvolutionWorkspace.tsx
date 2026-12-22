import { inline } from "../../i18n/inline.js";
import {
  AGENT_MEMORY_SCOPES,
  BEHAVIOR_TENDENCIES,
  IMPROVEMENT_LAYERS,
  IMPROVEMENT_PROPOSAL_STATUSES,
} from "@nexuscore/contracts";
import type {
  Agent,
  AgentBinding,
  AgentMemoryScope,
  BehaviorTendency,
  ChangeAgentBindingBody,
  ImprovementLayer,
  ImprovementProposal,
  ImprovementProposalStatus,
  Mission,
} from "@nexuscore/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ChevronDownIcon, ChevronRightIcon, InfoIcon, RefreshIcon, SparklesIcon, WrenchIcon } from "../../components/Icons.js";
import { evolutionApi, evolutionError, MAX_INHERITED_ENTRIES, parseProposalJson, splitEntryIds } from "./api.js";
import {
  entryTypeLabels,
  evolutionStrings as s,
  layerLabels,
  memoryScopeLabels,
  proposalStatusLabels,
  roleLabels,
  statusLabels,
  tendencyLabels,
} from "./strings.js";
import "./evolution.css";
import { commonText } from "../../i18n/common.js";
import { deskText } from "../desk/strings.js";

interface Notice {
  readonly tone: "error" | "success" | "info";
  readonly text: string;
}

function useRemoteList<T>(read: () => Promise<T[]>) {
  const [revision, setRevision] = useState(0);
  const [items, setItems] = useState<T[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError(null);
    setItems([]);
    read().then((rows) => { if (current) setItems(rows); })
      .catch((cause) => { if (current) setError(cause); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [read, revision]);
  return { items, loading, error, setError, load: () => setRevision((value) => value + 1) };
}

function time(value: string | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : value;
}

function NoticeBar({ notice, onClose }: { notice: Notice; onClose: () => void }) {
  return <div className={`evo-notice evo-notice-${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"}>
    <span>{notice.text}</span><button className="evo-icon-btn" onClick={onClose} aria-label={s.close}>×</button>
  </div>;
}

function ErrorText({ error }: { error: unknown }) {
  const parsed = evolutionError(error);
  return <div className="evo-error-block" role="alert">
    <strong>{parsed.code}: {parsed.message}</strong>{parsed.hint !== null && <span>{parsed.hint}</span>}
  </div>;
}

function Field({ label, children, full = false }: { label: string; children: ReactNode; full?: boolean }) {
  return <label className={`evo-field${full ? " evo-field-full" : ""}`}><span>{label}</span>{children}</label>;
}

function Select<T extends string>({ value, onChange, options, ariaLabel }: { value: T; onChange: (value: T) => void; options: readonly { value: T; label: string }[]; ariaLabel?: string }) {
  return <select className="evo-input" value={value} aria-label={ariaLabel} onChange={(event) => onChange(event.target.value as T)}>
    {options.map((option) => <option value={option.value} key={option.value}>{option.label}</option>)}
  </select>;
}

function AgentCard({ agent, onSelect, onActivate, onDerive }: { agent: Agent; onSelect: () => void; onActivate: () => void; onDerive: () => void }) {
  return <article className="evo-card evo-agent-card">
    <div className="evo-card-head"><div><h3>{agent.name}</h3><span className="evo-mono">{agent.id}</span></div><span className={`evo-badge evo-badge-${agent.status}`}>{statusLabels[agent.status]}</span></div>
    <div className="evo-meta-grid"><span><b>{s.role}</b>{roleLabels[agent.role]}</span><span><b>{s.memoryScope}</b>{memoryScopeLabels[agent.memory_scope]}</span><span><b>{s.tendency}</b>{agent.behavior_tendency === null ? s.tendencyNone : tendencyLabels[agent.behavior_tendency]}</span></div>
    <div className="evo-card-actions"><button className="btn btn-secondary btn-sm" onClick={onSelect}>{s.detail}</button><button className="btn btn-ghost btn-sm" onClick={onDerive}>{s.derive}</button>{agent.status === "suspended" && <button className="btn btn-primary btn-sm" onClick={onActivate}>{s.activate}</button>}</div>
  </article>;
}

function BindingPanel({ agent, binding, onSaved }: { agent: Agent; binding: AgentBinding | null; onSaved: () => void }) {
  const [form, setForm] = useState<ChangeAgentBindingBody>({
    harness_id: binding?.harness_id ?? "",
    model: binding?.model ?? null,
    effort: binding?.effort ?? null,
    permission_mode: binding?.permission_mode ?? null,
    harness_slot: binding?.harness_slot ?? null,
    harness_profile: binding?.harness_profile ?? null,
    workspace_path: null,
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true); setError(null);
    try { await evolutionApi.changeBinding(agent.id, { ...form, ...(form.reason?.trim() ? { reason: form.reason.trim() } : { reason: undefined }) }); onSaved(); } catch (cause) { setError(cause); } finally { setSaving(false); }
  };
  const set = (key: keyof ChangeAgentBindingBody, value: string | null) => setForm((current) => ({ ...current, [key]: value }));
  return <div className="evo-card evo-form-card"><div className="evo-card-head"><h3>{s.bindingForm}</h3><span className="evo-mono">{agent.name}</span></div>{error !== null && <ErrorText error={error} />}<form onSubmit={submit} className="evo-form-grid">
    <Field label={s.harnessId}><input className="evo-input" required value={form.harness_id} onChange={(event) => set("harness_id", event.target.value)} /></Field>
    <Field label={s.model}><input className="evo-input" value={form.model ?? ""} onChange={(event) => set("model", event.target.value || null)} /></Field>
    <Field label={s.effort}><input className="evo-input" value={form.effort ?? ""} onChange={(event) => set("effort", event.target.value || null)} /></Field>
    <Field label={s.permissionMode}><input className="evo-input" value={form.permission_mode ?? ""} onChange={(event) => set("permission_mode", event.target.value || null)} /></Field>
    <Field label={s.harnessSlot}><input className="evo-input" value={form.harness_slot ?? ""} onChange={(event) => set("harness_slot", event.target.value || null)} /></Field>
    <Field label={s.harnessProfile}><input className="evo-input" value={form.harness_profile ?? ""} onChange={(event) => set("harness_profile", event.target.value || null)} /></Field>
    <Field label={s.workspacePath}><input className="evo-input" value={form.workspace_path ?? ""} onChange={(event) => set("workspace_path", event.target.value || null)} /></Field>
    <Field label={s.reason} full><input className="evo-input" maxLength={500} value={form.reason ?? ""} onChange={(event) => set("reason", event.target.value || "")} /></Field>
    <div className="evo-actions evo-field-full"><button className="btn btn-primary" disabled={saving || form.harness_id.trim().length === 0}>{saving ? s.loading : s.saveBinding}</button></div>
  </form><p className="evo-hint">{s.bindingPolicy}</p></div>;
}

function EntryPicker({ scopeId, selected, onChange, full }: {
  scopeId: string; selected: string[]; onChange: (ids: string[]) => void; full: boolean;
}) {
  const read = useCallback(() => evolutionApi.listEntries(scopeId), [scopeId]);
  const { items: entries, loading, error } = useRemoteList(read);
  if (error !== null) return <ErrorText error={error} />;
  return <div className="evo-field evo-field-full"><span>{s.explicitEntries}</span>
    <div className="evo-entry-picker">
      {loading ? <span className="evo-hint">{s.loading}</span> : entries.length === 0 ? <span className="evo-hint">{s.empty}</span> : entries.map((entry) => {
        const checked = selected.includes(entry.id);
        return <label className="evo-check" key={entry.id}>
          <input type="checkbox" checked={checked} disabled={!checked && full}
            onChange={() => onChange(checked ? selected.filter((id) => id !== entry.id) : [...selected, entry.id])} />
          <span><b>{entry.title}</b><small>{entryTypeLabels[entry.type]} · {time(entry.updated_at)}</small></span>
        </label>;
      })}
    </div>
  </div>;
}

function DerivePanel({ source, missions, onDone }: { source: Agent; missions: Mission[]; onDone: () => void }) {
  const [targetMission, setTargetMission] = useState(source.mission_id ?? "");
  const [name, setName] = useState("");
  const [tendency, setTendency] = useState<BehaviorTendency | "">("");
  const [scope, setScope] = useState<AgentMemoryScope>("mission");
  const [selected, setSelected] = useState<string[]>([]);
  const [manual, setManual] = useState("");
  const [note, setNote] = useState("");
  const [sourceId, setSourceId] = useState("");
  const { id, mission_id } = source;
  const readScopes = useCallback(() => evolutionApi.listSourceScopes({ id, mission_id }), [id, mission_id]);
  const { items: scopes, loading, error: scopeError } = useRemoteList(readScopes);
  const scopeChoices = scopes.filter((item) => item.kind === scope);
  const scopeId = scopeChoices.find((item) => item.id === sourceId)?.id ?? scopeChoices[0]?.id;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const clearEntries = () => { setSelected([]); setManual(""); setError(null); };
  const ids = scope === "none" ? [] : [...new Set([...selected, ...splitEntryIds(manual)])];
  const overLimit = ids.length > MAX_INHERITED_ENTRIES;
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > 80) { setError(new Error(s.invalidName)); return; }
    if (overLimit) return;
    setSaving(true); setError(null);
    try {
      await evolutionApi.deriveAgent(source.id, {
        mission_id: targetMission, name: trimmed, memory_scope: scope, inherit_entry_ids: ids,
        ...(tendency ? { behavior_tendency: tendency } : {}), ...(note.trim() ? { note: note.trim() } : {}),
      });
      onDone();
    } catch (cause) { setError(cause); } finally { setSaving(false); }
  };
  return <div className="evo-card evo-form-card"><div className="evo-card-head"><h3>{s.deriveForm}</h3><span className="evo-mono">{source.name}</span></div>{error !== null && <ErrorText error={error} />}<form onSubmit={submit} className="evo-form-grid">
    <Field label={s.targetMission}><select className="evo-input" value={targetMission} required onChange={(event) => setTargetMission(event.target.value)}>{missions.map((mission) => <option value={mission.id} key={mission.id}>{mission.title}</option>)}</select></Field>
    <Field label={s.name}><input className="evo-input" required minLength={1} maxLength={80} value={name} placeholder={s.namePlaceholder} onChange={(event) => setName(event.target.value)} /></Field>
    <Field label={s.optionalTendency}><select className="evo-input" value={tendency} onChange={(event) => setTendency(event.target.value as BehaviorTendency | "")}><option value="">{s.tendencyNone}</option>{BEHAVIOR_TENDENCIES.map((value) => <option value={value} key={value}>{tendencyLabels[value]}</option>)}</select></Field>
    <Field label={s.inheritScope}><select className="evo-input" value={scope} onChange={(event) => { clearEntries(); setScope(event.target.value as AgentMemoryScope); }}>{AGENT_MEMORY_SCOPES.map((value) => <option value={value} key={value}>{memoryScopeLabels[value]}</option>)}</select></Field>
    {scope !== "none" && (loading ? <span className="evo-hint">{s.loading}</span> : <>
      {(scope === "mission" && mission_id !== null || scope === "agent") && <>
        {scopeError !== null ? <ErrorText error={scopeError} /> : !scopeId ? <span className="evo-hint">{s.noSourceScope}</span> : <>
          <Field label={s.sourceScope} full>
            <select className="evo-input" value={scopeId} onChange={(event) => { clearEntries(); setSourceId(event.target.value); }}>
              {scopeChoices.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.kind} · {item.id}</option>)}
            </select>
          </Field>
          <EntryPicker key={scopeId} scopeId={scopeId} selected={selected} onChange={setSelected} full={ids.length >= MAX_INHERITED_ENTRIES} />
        </>}
      </>}
      <Field label={s.manualEntryIds} full>
        <textarea className="evo-textarea" value={manual} onChange={(event) => setManual(event.target.value)} placeholder={s.manualEntryHint} />
        <span className="evo-hint" role={overLimit ? "alert" : undefined}>{ids.length}/{MAX_INHERITED_ENTRIES} · {s.entryLimit}</span>
      </Field>
    </>)}
    <Field label={s.note} full><textarea className="evo-textarea" maxLength={500} value={note} onChange={(event) => setNote(event.target.value)} placeholder={s.notePlaceholder} /></Field>
    <div className="evo-actions evo-field-full"><button className="btn btn-primary" disabled={saving || overLimit || targetMission.length === 0}>{saving ? s.loading : s.deriveSubmit}</button></div>
  </form><p className="evo-policy"><InfoIcon size={15} /> {s.derivePolicy}</p></div>;
}

function AgentWorkspace({ missions }: { missions: Mission[] }) {
  const [missionId, setMissionId] = useState(missions[0]?.id ?? "");
  return <MissionAgents key={missionId} missions={missions} missionId={missionId} onMission={setMissionId} />;
}

type AgentPanel = { kind: "derive"; agent: Agent } | { kind: "bind"; agent: Agent; binding: AgentBinding | null };

function MissionAgents({ missions, missionId, onMission }: {
  missions: Mission[]; missionId: string; onMission: (id: string) => void;
}) {
  const read = useCallback(() => evolutionApi.listAgents(missionId), [missionId]);
  const { items: agents, loading, error, setError, load } = useRemoteList(read);
  const [panel, setPanel] = useState<AgentPanel | null>(null);
  const selection = useRef(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const mission = missions.find((item) => item.id === missionId);
  const open = (next: AgentPanel | null) => {
    selection.current++;
    setPanel(next);
    setError(null);
    setNotice(null);
    return selection.current;
  };
  const selectAgent = async (agent: Agent) => {
    const ticket = open(null);
    try {
      const detail = await evolutionApi.getAgent(agent.id);
      if (ticket === selection.current) setPanel({ kind: "bind", ...detail });
    } catch (cause) { if (ticket === selection.current) setError(cause); }
  };
  const activate = async (agent: Agent) => {
    const ticket = selection.current;
    try {
      await evolutionApi.activateAgent(agent.id);
      if (ticket === selection.current) setNotice({ tone: "success", text: inline.evolution.activated(agent.name) });
      load();
    } catch (cause) { if (ticket === selection.current) setError(cause); }
  };
  const afterMutation = () => {
    setPanel((current) => current === panel ? null : current);
    load();
  };
  const openDerive = (agent: Agent) => open({ kind: "derive", agent });
  return <section className="evo-section">
    <div className="evo-toolbar"><div><h2>{s.sectionAgents}</h2><p>{s.subtitle}</p></div>
      <div className="evo-actions">
        <select className="evo-input evo-mission-select" value={missionId} onChange={(event) => onMission(event.target.value)} aria-label={s.selectMission}>
          {missions.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select>
        <button className="btn btn-ghost btn-sm" onClick={load} disabled={loading}><RefreshIcon size={14} />{s.refresh}</button>
      </div>
    </div>
    {notice !== null && <NoticeBar notice={notice} onClose={() => setNotice(null)} />}
    {error !== null && <ErrorText error={error} />}
    {mission !== undefined && <div className="evo-section-caption"><span>{mission.title}</span><span className="evo-mono">{mission.id}</span>
      <button className="btn btn-primary btn-sm" onClick={() => agents[0] !== undefined && openDerive(agents[0])} disabled={!agents.length}>{s.derive}</button>
    </div>}
    {loading ? <div className="evo-empty">{s.loading}</div> : !agents.length ? <div className="evo-empty"><p>{s.empty}</p>
      <button className="btn btn-secondary btn-sm" onClick={load}>{s.retry}</button></div> :
      <div className="evo-agent-grid">{agents.map((agent) => <AgentCard key={agent.id} agent={agent} onSelect={() => void selectAgent(agent)} onActivate={() => void activate(agent)} onDerive={() => openDerive(agent)} />)}</div>}
    {panel?.kind === "bind" && <BindingPanel key={panel.agent.id} agent={panel.agent} binding={panel.binding} onSaved={afterMutation} />}
    {panel?.kind === "derive" && <DerivePanel key={panel.agent.id} source={panel.agent} missions={missions} onDone={afterMutation} />}
  </section>;
}

function ProposalCard({ proposal, onRespond }: { proposal: ImprovementProposal; onRespond: (decision: "approve" | "reject", note: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [working, setWorking] = useState(false);
  const respond = async (decision: "approve" | "reject") => { if (working) return; setWorking(true); try { await onRespond(decision, note); } finally { setWorking(false); } };
  return <article className={`evo-card evo-proposal-card ${proposal.status === "pending_approval" ? "is-pending" : ""}`}><div className="evo-card-head"><div><span className="evo-eyebrow">{layerLabels[proposal.layer]}</span><h3>{proposal.title}</h3></div><span className="evo-badge evo-badge-proposal">{proposalStatusLabels[proposal.status]}</span></div><p className="evo-rationale">{proposal.rationale}</p><div className="evo-meta-row"><span>{s.createdAt} {time(proposal.created_at)}</span><span>{s.reviewedAt} {time(proposal.reviewed_at)}</span><span>{s.reviewedBy} {proposal.reviewed_by ?? "—"}</span></div>{proposal.review_note !== null && <p className="evo-review-note">{s.reviewNote}{commonText.colon}{proposal.review_note}</p>}<button className="btn btn-ghost btn-sm evo-json-toggle" onClick={() => setOpen((value) => !value)}>{open ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}{open ? s.collapse : s.expand}</button>{open && <pre className="evo-json">{JSON.stringify(proposal.proposal, null, 2)}</pre>}{proposal.status === "pending_approval" && <div className="evo-review"><textarea className="evo-textarea" maxLength={1000} value={note} onChange={(event) => setNote(event.target.value)} placeholder={s.reviewNotePlaceholder} /><div className="evo-actions"><button className="btn btn-primary btn-sm" disabled={working} onClick={() => void respond("approve")}>{s.approve}</button><button className="btn btn-secondary btn-sm" disabled={working} onClick={() => void respond("reject")}>{s.reject}</button></div></div>}</article>;
}

function ProposalWorkspace({ missions }: { missions: Mission[] }) {
  const [status, setStatus] = useState<ImprovementProposalStatus | "">("");
  const [layer, setLayer] = useState<ImprovementLayer | "">("");
  const read = useCallback(() => evolutionApi.listProposals({
    ...(status ? { status } : {}), ...(layer ? { layer } : {}),
  }), [status, layer]);
  const { items: proposals, loading, error, setError, load } = useRemoteList(read);
  const [showCreate, setShowCreate] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const respond = async (id: string, decision: "approve" | "reject", note: string) => { try { await evolutionApi.respondProposal(id, decision, note.trim() || undefined); setNotice({ tone: "success", text: inline.evolution.reviewRecorded }); await load(); } catch (cause) { setError(cause); } };
  return <section className="evo-section"><div className="evo-toolbar"><div><h2>{s.improvement}</h2><p>{s.manualReviewOnly}</p></div><div className="evo-actions"><select className="evo-input" value={status} onChange={(event) => setStatus(event.target.value as ImprovementProposalStatus | "")} aria-label={s.filterStatus}><option value="">{s.all}</option>{IMPROVEMENT_PROPOSAL_STATUSES.map((value) => <option key={value} value={value}>{proposalStatusLabels[value]}</option>)}</select><select className="evo-input" value={layer} onChange={(event) => setLayer(event.target.value as ImprovementLayer | "")} aria-label={s.filterLayer}><option value="">{s.all}</option>{IMPROVEMENT_LAYERS.map((value) => <option key={value} value={value}>{layerLabels[value]}</option>)}</select><button className="btn btn-ghost btn-sm" onClick={() => void load()} disabled={loading}><RefreshIcon size={14} />{s.refresh}</button><button className="btn btn-primary btn-sm" onClick={() => setShowCreate((value) => !value)}><SparklesIcon size={14} />{s.newProposal}</button></div></div>{notice !== null && <NoticeBar notice={notice} onClose={() => setNotice(null)} />}{error !== null && <ErrorText error={error} />}{showCreate && <CreateProposal missions={missions} onDone={async () => { setShowCreate(false); setNotice({ tone: "success", text: inline.misc.proposalSubmitted }); await load(); }} />}{loading ? <div className="evo-empty">{s.loading}</div> : proposals.length === 0 ? <div className="evo-empty"><p>{s.empty}</p><button className="btn btn-secondary btn-sm" onClick={() => void load()}>{s.retry}</button></div> : <div className="evo-proposal-list">{proposals.map((proposal) => <ProposalCard proposal={proposal} key={proposal.id} onRespond={(decision, note) => respond(proposal.id, decision, note)} />)}</div>}<p className="evo-policy"><InfoIcon size={15} /> {s.noAutoApply}</p></section>;
}

function CreateProposal({ missions, onDone }: { missions: Mission[]; onDone: () => Promise<void> }) {
  const [missionId, setMissionId] = useState("");
  const [agentId, setAgentId] = useState("");
  const [layer, setLayer] = useState<ImprovementLayer>("skill");
  const [title, setTitle] = useState("");
  const [rationale, setRationale] = useState("");
  const [json, setJson] = useState("{\n  \n}");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const submit = async (event: React.FormEvent) => { event.preventDefault(); if (saving) return; const parsed = parseProposalJson(json); if (!parsed.ok) { setError(new Error(parsed.message)); return; } if (!title.trim() || !rationale.trim()) { setError(new Error(s.required)); return; } setSaving(true); setError(null); try { await evolutionApi.createProposal({ ...(missionId ? { mission_id: missionId } : {}), ...(agentId.trim() ? { agent_id: agentId.trim() } : {}), layer, title: title.trim(), rationale: rationale.trim(), proposal: parsed.value }); await onDone(); } catch (cause) { setError(cause); } finally { setSaving(false); } };
  return <div className="evo-card evo-form-card"><div className="evo-card-head"><h3>{s.newProposal}</h3></div>{error !== null && <ErrorText error={error} />}<form onSubmit={submit} className="evo-form-grid"><Field label={s.mission}><select className="evo-input" value={missionId} onChange={(event) => setMissionId(event.target.value)}><option value="">{s.all}</option>{missions.map((mission) => <option key={mission.id} value={mission.id}>{mission.title}</option>)}</select></Field><Field label={s.agent}><input className="evo-input" value={agentId} onChange={(event) => setAgentId(event.target.value)} /></Field><Field label={s.layer}><Select value={layer} onChange={setLayer} options={IMPROVEMENT_LAYERS.map((value) => ({ value, label: layerLabels[value] }))} /></Field><Field label={s.titleField}><input className="evo-input" required minLength={1} maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} /></Field><Field label={s.rationale} full><textarea className="evo-textarea" required maxLength={4000} value={rationale} onChange={(event) => setRationale(event.target.value)} /></Field><Field label={s.proposalJson} full><textarea className="evo-textarea evo-json-input" required value={json} onChange={(event) => setJson(event.target.value)} /><span className="evo-hint">{s.proposalJsonHint}</span></Field><div className="evo-actions evo-field-full"><button className="btn btn-primary" disabled={saving}>{saving ? s.loading : s.createProposal}</button></div></form></div>;
}

export function EvolutionWorkspace() {
  const [tab, setTab] = useState<"agents" | "proposals">("agents");
  const { items: missions, loading, error, load } = useRemoteList(evolutionApi.listMissions);
  const tabs = useMemo(() => [{ key: "agents" as const, label: s.sectionAgents, icon: <WrenchIcon size={15} /> }, { key: "proposals" as const, label: s.improvement, icon: <SparklesIcon size={15} /> }], []);
  return <div className="evolution-workspace" data-testid="evolution-workspace"><header className="evo-header"><div><span className="evo-eyebrow">NEXUSCORE / CT6</span><h1>{s.title}</h1><p>{s.subtitle}</p><p className="evo-hint" data-testid="evolution-collection-only"><strong>{deskText.evolution.collectionOnly}{commonText.period}</strong>{deskText.evolution.collectionNote}</p></div><button className="btn btn-ghost" onClick={() => void load()} disabled={loading}><RefreshIcon size={15} />{s.refresh}</button></header><nav className="evo-tabs" aria-label={s.title}>{tabs.map((item) => <button className={`evo-tab ${tab === item.key ? "is-active" : ""}`} key={item.key} onClick={() => setTab(item.key)}>{item.icon}{item.label}</button>)}</nav>
    {tab === "proposals" ? <ProposalWorkspace missions={missions} /> : loading ? <div className="evo-empty">{s.loading}</div> :
      error !== null || missions.length === 0 ? <div className="evo-empty">
        {error !== null ? <ErrorText error={error} /> : <p>{s.empty}</p>}
        <button className="btn btn-secondary btn-sm" onClick={load}>{s.retry}</button>
      </div> : <AgentWorkspace missions={missions} />}
  </div>;
}
