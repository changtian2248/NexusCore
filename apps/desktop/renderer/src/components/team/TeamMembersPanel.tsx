import { Identities } from "../../features/control/Identity.js";
import { inline } from "../../i18n/inline.js";
import { useEffect, useState, type FormEvent } from "react";
import type { ExecutorInstanceView, HarnessDescriptor, MemberInstanceBinding, TeamMember } from "@nexuscore/contracts";
import { a5Api } from "../../features/m5/a5Api.js";
import { m5ErrorMessage } from "../../features/m5/api.js";
import { copy } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { harnessTone } from "../../lib/format.js";
import { harnessOptionLabel, isRunnable, isSimulated, pickDefaultRealHarness } from "../../lib/honestState.js";
import type { TeamDetail } from "../../lib/teamState.js";
import {
  excerpt,
  memberRoleLabel,
  memberStatusLabel,
  shortId,
} from "../../lib/teamFormat.js";
import type { TeamWorkspaceHook } from "../../lib/useTeamWorkspace.js";
import { ChevronDownIcon } from "../Icons.js";

export interface TeamMembersPanelProps {
  readonly teamId: string;
  readonly detail: TeamDetail;
  readonly harnesses: readonly HarnessDescriptor[];
  readonly onOpenSession: (sessionId: string) => void;
  readonly applyAction: TeamWorkspaceHook["applyAction"];
}

/** 成员状态 → status-dot 变体（复用会话区已有的 status-dot-* 配色）。 */
function memberDotClass(status: TeamMember["status"]): string {
  switch (status) {
    case "running":
      return "status-dot-running";
    case "failed":
    case "unavailable":
      return "status-dot-error";
    case "suspended":
    case "stopped":
      return "status-dot-draft";
    default:
      return "status-dot-idle";
  }
}

function canPause(status: TeamMember["status"]): boolean {
  return status === "idle" || status === "running";
}

function canResume(status: TeamMember["status"]): boolean {
  return status === "suspended";
}

function canReset(status: TeamMember["status"]): boolean {
  return status === "failed" || status === "unavailable" || status === "stopped";
}

/**
 * 成员面板（M3-FE-02a）：成员卡片（徽标 / 状态 / 错误摘要 / 暂停·恢复·重置·打开会话）
 * 与「添加成员」小表单。写操作统一经 applyAction 包裹（Toast + refresh）。
 */
export function TeamMembersPanel({
  teamId,
  detail,
  harnesses,
  onOpenSession,
  applyAction,
}: TeamMembersPanelProps) {
  const [newName, setNewName] = useState("");
  const [newHarnessId, setNewHarnessId] = useState("");
  const [adding, setAdding] = useState(false);

  const [showSimulated, setShowSimulated] = useState(false);
  const readyHarnesses = harnesses.filter(
    (harness) => isRunnable(harness) && (showSimulated || !isSimulated(harness)),
  );
  const effectiveHarnessId =
    newHarnessId !== "" && readyHarnesses.some((harness) => harness.id === newHarnessId)
      ? newHarnessId
      : pickDefaultRealHarness(readyHarnesses) || (showSimulated ? (readyHarnesses[0]?.id ?? "") : "");

  const readOnly = detail.team.status === "archived" || detail.team.status === "completed";

  const handleAdd = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const trimmed = newName.trim();
    if (trimmed.length === 0 || effectiveHarnessId === "" || adding) return;
    setAdding(true);
    const result = await applyAction(
      () => api.addTeamMember(teamId, { name: trimmed, harness_id: effectiveHarnessId }),
      copy.team.toasts.memberAdded,
    );
    setAdding(false);
    if (result !== null) setNewName("");
  };

  return (
    <div className="team-panel" data-testid="team-tab-panel-members">
      <Identities key={teamId} teamId={teamId} readOnly={readOnly} members={detail.members} />
      {detail.members.length === 0 ? (
        <p className="team-empty">{copy.team.members.empty}</p>
      ) : (
        <div className="team-member-grid">
          {detail.members.map((member) => {
            const error = member.last_error;
            return (
              <article
                key={member.id}
                className="team-member-card"
                data-testid={`team-member-${member.name}`}
              >
                <header className="team-member-head">
                  <span className="team-member-name">{member.name}</span>
                  <span className={`team-badge team-badge-${member.role}`}>
                    {memberRoleLabel(member.role)}
                  </span>
                  <span className={`harness-badge tone-${harnessTone(member.harness_id)}`}>
                    {member.harness_id}
                  </span>
                  <span className="team-member-status">
                    <span
                      className={`status-dot ${memberDotClass(member.status)}`}
                      aria-hidden="true"
                    />
                    {memberStatusLabel(member.status)}
                  </span>
                </header>

                <dl className="team-member-meta">
                  <div>
                    <dt>{copy.team.members.model}</dt>
                    <dd>{member.model ?? copy.usage.empty}</dd>
                  </div>
                  <div>
                    <dt>{copy.team.members.effort}</dt>
                    <dd>{member.effort ?? copy.usage.empty}</dd>
                  </div>
                  <div>
                    <dt>{copy.team.members.permission}</dt>
                    <dd>{member.permission_mode ?? copy.usage.empty}</dd>
                  </div>
                  <div>
                    <dt>{copy.team.members.session}</dt>
                    <dd>{shortId(member.session_id)}</dd>
                  </div>
                </dl>

                {error !== null && (
                  <p className="team-member-error" data-testid={`team-member-${member.name}-error`}>
                    {error.code} · {excerpt(error.message, 160)}
                  </p>
                )}

                <MemberInstancePicker member={member} readOnly={readOnly} />

                <div className="team-member-actions">
                  {canPause(member.status) && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={readOnly}
                      data-testid={`team-member-${member.id}-pause`}
                      onClick={() =>
                        void applyAction(
                          () => api.pauseTeamMember(teamId, member.id),
                          copy.team.toasts.memberPaused,
                        )
                      }
                    >
                      {copy.team.members.pause}
                    </button>
                  )}
                  {canResume(member.status) && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={readOnly}
                      data-testid={`team-member-${member.id}-resume`}
                      onClick={() =>
                        void applyAction(
                          () => api.resumeTeamMember(teamId, member.id),
                          copy.team.toasts.memberResumed,
                        )
                      }
                    >
                      {copy.team.members.resume}
                    </button>
                  )}
                  {canReset(member.status) && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={readOnly}
                      data-testid={`team-member-${member.id}-reset`}
                      onClick={() =>
                        void applyAction(
                          () => api.resetTeamMember(teamId, member.id),
                          copy.team.toasts.memberReset,
                        )
                      }
                    >
                      {copy.team.members.reset}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    data-testid={`team-member-${member.id}-open`}
                    onClick={() => onOpenSession(member.session_id)}
                  >
                    {copy.team.members.openSession}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <form className="team-form-inline" onSubmit={(event) => void handleAdd(event)}>
        <h3 className="field-label">{copy.team.members.addTitle}</h3>
        {harnesses.some(isSimulated) && (
          <label className="form-note">
            <input
              type="checkbox"
              checked={showSimulated}
              onChange={(event) => setShowSimulated(event.target.checked)}
              data-testid="team-members-show-simulated"
            />{" "}
            {copy.harnessState.showSimulated}
          </label>
        )}
        {readyHarnesses.length === 0 ? (
          <p className="form-note">{copy.harnessState.noRunnableReal}</p>
        ) : (
          <div className="team-form-row">
            <label className="field">
              <span className="field-label">{copy.team.members.nameLabel}</span>
              <input
                className="text-input"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder={copy.team.members.namePlaceholder}
                maxLength={40}
                autoComplete="off"
                disabled={readOnly || adding}
                data-testid="team-add-member-name"
              />
            </label>
            <label className="field">
              <span className="field-label">{copy.team.members.harnessLabel}</span>
              <span className="select-wrap">
                <select
                  className="select"
                  value={effectiveHarnessId}
                  onChange={(event) => setNewHarnessId(event.target.value)}
                  disabled={readOnly || adding}
                  data-testid="team-add-member-harness"
                >
                  {readyHarnesses.map((harness) => (
                    <option key={harness.id} value={harness.id}>
                      {harnessOptionLabel(harness)}
                    </option>
                  ))}
                </select>
                <ChevronDownIcon size={14} className="select-chevron" />
              </span>
            </label>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={readOnly || adding || newName.trim().length === 0}
              data-testid="team-add-member-submit"
            >
              {adding ? copy.team.members.adding : copy.team.members.add}
            </button>
          </div>
        )}
        {readOnly && <p className="form-note">{copy.team.members.readOnlyHint}</p>}
      </form>
    </div>
  );
}

/**
 * A5：成员引用实例。绑定的同时绑成员会话——会话才是真跑的东西，
 * 只记成员那一行的话供应商和 Key 永远传不到子进程。
 */
function MemberInstancePicker({ member, readOnly }: { readonly member: TeamMember; readonly readOnly: boolean }) {
  const [instances, setInstances] = useState<ExecutorInstanceView[]>([]);
  const [binding, setBinding] = useState<MemberInstanceBinding | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setError(null);
    void Promise.allSettled([a5Api.listInstances(), a5Api.memberInstance(member.id)])
      .then(([listRes, bindingRes]) => {
        if (!alive) return;
        if (listRes.status === "fulfilled") {
          setInstances(listRes.value.filter((i) => i.harness === member.harness_id && i.enabled));
        } else {
          setError(m5ErrorMessage(listRes.reason));
        }
        if (bindingRes.status === "fulfilled") {
          setBinding(bindingRes.value);
        } else {
          setError(m5ErrorMessage(bindingRes.reason));
        }
      });
    return () => { alive = false; };
  }, [member.id, member.harness_id]);
  if (instances.length === 0 && binding?.instance_id == null && error === null) {
    return <p className="form-note">{inline.team.noInstanceYet}</p>;
  }
  const boundMissing = binding?.instance_id != null && !instances.some((i) => i.id === binding.instance_id);
  return (
    <div className="field">
      <span className="field-label">{inline.team.instance}</span>
      <select className="select" value={binding?.instance_id ?? ""} disabled={readOnly || busy}
        data-testid={`team-member-${member.id}-instance`}
        onChange={(event) => void (async () => {
          setBusy(true); setError(null);
          try {
            setBinding(event.target.value === ""
              ? await a5Api.unbindMemberInstance(member.id)
              : await a5Api.bindMemberInstance(member.id, event.target.value));
          } catch (cause) { setError(m5ErrorMessage(cause)); }
          finally { setBusy(false); }
        })()}>
        <option value="">{inline.team.noInstance}</option>
        {boundMissing && binding?.instance_id && (
          <option value={binding.instance_id}>{binding.instance_id}</option>
        )}
        {instances.map((instance) => (
          <option key={instance.id} value={instance.id}>{instance.name}{instance.slot ? inline.session.slotSuffix(instance.slot) : ""}</option>
        ))}
      </select>
      {binding !== null && binding.notes.map((note) => <span key={note} className="form-note">{note}</span>)}
      {error !== null && <span className="form-note" role="alert">{error}</span>}
    </div>
  );
}
