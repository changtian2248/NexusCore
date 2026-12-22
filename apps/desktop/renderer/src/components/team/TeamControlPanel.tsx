import { useEffect, useState } from "react";
import type { Team, TeamMember, TeamTask } from "@nexuscore/contracts";
import { api } from "../../lib/api.js";
import { teamControlText } from "./TeamControlPanel.strings.js";
import { commonText } from "../../i18n/common.js";
import { deskText } from "../../features/desk/strings.js";

/**
 * B4/B5 主人面：讨论放行、超授权审批、review/failed 裁决、移除成员、收尾清单。
 * 这些动作智能体碰不到批准；lead 能裁决，但用户永远能在这里接管。
 */
export function TeamControlPanel({ teamId, detail, applyAction }: {
  readonly teamId: string;
  readonly detail: { team: Team; members: TeamMember[]; tasks: TeamTask[] };
  readonly applyAction: <T>(fn: () => Promise<T>, okMessage?: string) => Promise<T | null>;
}) {
  const { team, members, tasks } = detail;
  const [approvals, setApprovals] = useState<Array<Record<string, unknown>>>([]);
  const [closeout, setCloseout] = useState<Record<string, unknown> | null>(null);
  const discussionBudget = (team as unknown as Record<string, unknown>)["discussion_turn_budget"] ?? 40;
  const [messageCap, setMessageCap] = useState(String(team.max_messages));
  const [budget, setBudget] = useState(String(discussionBudget));
  useEffect(() => {
    setMessageCap(String(team.max_messages));
    setBudget(String(discussionBudget));
  }, [teamId, team.max_messages, discussionBudget]);
  const reload = () => { void api.listTeamApprovals(teamId).then(setApprovals).catch(() => setApprovals([])); };
  useEffect(reload, [teamId, team.updated_at]);
  const active = members.filter((m) => !(m as unknown as Record<string, unknown>)["removed_at"]);
  const stuck = tasks.filter((t) => t.status === "review" || t.status === "failed");
  const used = (team as unknown as Record<string, unknown>)["discussion_turns_used"] as number | undefined;
  return (
    <section className="team-panel" data-testid="team-control-panel">
      <h2>{teamControlText.discussionBrake}</h2>
      <p className="form-note">{teamControlText.thisDiscussionHasUsed}{used ?? 0}{teamControlText.turnsAtTheLimitDelivery}</p>
      <label className="field"><span className="field-label">{teamControlText.discussionTurnLimit}</span>
        <input className="text-input" type="number" min={1} value={budget} onChange={(e) => setBudget(e.target.value)} data-testid="team-discussion-budget" />
      </label>
      <div className="team-confirm-actions">
        <button type="button" className="btn btn-secondary btn-sm" data-testid="team-save-discussion"
          onClick={() => void applyAction(() => api.patchTeam(teamId, { discussion_turn_budget: Number(budget) || 40 }), teamControlText.discussionLimitUpdated)}>{teamControlText.saveLimit}</button>
        <button type="button" className="btn btn-primary btn-sm" data-testid="team-release-discussion"
          onClick={() => void applyAction(() => api.patchTeam(teamId, { release_discussion: true }), teamControlText.discussionReleased)}>{teamControlText.letTheDiscussionContinue}</button>
      </div>

      <h2>{deskText.wizard.messageCap}</h2>
      <p className="form-note">{deskText.wizard.messageCapNote}</p>
      <label className="field"><span className="field-label">{deskText.wizard.messageCap}</span>
        <input className="text-input" type="number" min={1} max={100000} value={messageCap}
          onChange={(e) => setMessageCap(e.target.value)} data-testid="team-message-cap" />
      </label>
      <div className="team-confirm-actions">
        <button type="button" className="btn btn-secondary btn-sm"
          disabled={!(Number(messageCap) >= 1)}
          onClick={() => void applyAction(
            () => api.patchTeam(teamId, { max_messages: Math.min(100000, Math.trunc(Number(messageCap))) }),
            deskText.wizard.messageCapSaved)}>{deskText.wizard.saveMessageCap}</button>
      </div>

      <h2>{teamControlText.overAuthorizationApprovals}</h2>
      {approvals.length === 0 ? <p className="form-note">{teamControlText.noRequestsAreWaitingFor}</p> : approvals.map((a) => (
        <div key={String(a["id"])} className="team-confirm" data-testid="team-approval">
          <p>{String(a["kind"] ?? "spawn_member")}{commonText.colon}{JSON.stringify(a["payload"] ?? a["request"] ?? {})}</p>
          <div className="team-confirm-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void applyAction(async () => { const r = await api.resolveTeamApproval(teamId, String(a["id"]), true); reload(); return r; }, teamControlText.approved)}>{teamControlText.approve}</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void applyAction(async () => { const r = await api.resolveTeamApproval(teamId, String(a["id"]), false); reload(); return r; }, teamControlText.rejected)}>{teamControlText.reject}</button>
          </div>
        </div>
      ))}

      <h2>{teamControlText.stuckTasks}</h2>
      {stuck.length === 0 ? <p className="form-note">{teamControlText.noTasksAreInReview}</p> : stuck.map((t) => (
        <div key={t.id} className="team-confirm" data-testid="team-stuck-task">
          <p><strong>{t.title}</strong>{commonText.openParen}{t.status}{commonText.closeParen}{(t as unknown as Record<string, unknown>)["status_reason"] ? `${commonText.colon}${String((t as unknown as Record<string, unknown>)["status_reason"])}` : ""}</p>
          <div className="team-confirm-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void applyAction(() => api.adjudicateTeamTask(teamId, t.id, { action: "retry" }), teamControlText.newAttemptGranted)}>{teamControlText.retry}</button>
            {active.filter((m) => m.id !== t.assignee_member_id).map((m) => (
              <button key={m.id} type="button" className="btn btn-secondary btn-sm" onClick={() => void applyAction(() => api.adjudicateTeamTask(teamId, t.id, { action: "reassign", member_id: m.id }), teamControlText.reassignedTo(m.name))}>{teamControlText.reassignTo}{m.name}</button>
            ))}
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void applyAction(() => api.adjudicateTeamTask(teamId, t.id, { action: "abandon" }), teamControlText.abandoned)}>{teamControlText.abandon}</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void applyAction(() => api.adjudicateTeamTask(teamId, t.id, { action: "accept" }), teamControlText.accepted)}>{teamControlText.acceptResult}</button>
          </div>
        </div>
      ))}

      <h2>{teamControlText.membersAndWrapUp}</h2>
      <div className="team-confirm-actions">
        {active.filter((m) => m.role !== "lead").map((m) => (
          <button key={m.id} type="button" className="btn btn-ghost btn-sm" onClick={() => void applyAction(() => api.removeTeamMember(teamId, m.id), teamControlText.removedHistoryKept(m.name))}>{teamControlText.remove}{m.name}</button>
        ))}
        <button type="button" className="btn btn-primary btn-sm" data-testid="team-complete"
          onClick={() => void applyAction(async () => { const r = await api.completeTeam(teamId, {}); setCloseout(r.closeout); return r; }, teamControlText.teamCompleted)}>{teamControlText.completeTeamCheckTheList}</button>
        <button type="button" className="btn btn-secondary btn-sm"
          onClick={() => void applyAction(async () => { const r = await api.completeTeam(teamId, { force: true }); setCloseout(r.closeout); return r; }, teamControlText.forceFinished)}>{teamControlText.forceFinish}</button>
      </div>
      {closeout !== null && <pre data-testid="team-closeout">{JSON.stringify(closeout, null, 2)}</pre>}
      <p className="form-note">{teamControlText.persistentMembersHaveTheirOwn}</p>
    </section>
  );
}
