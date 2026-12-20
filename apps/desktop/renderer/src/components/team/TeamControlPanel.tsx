import { useEffect, useState } from "react";
import type { Team, TeamMember, TeamTask } from "@nexuscore/contracts";
import { api } from "../../lib/api.js";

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
  const [budget, setBudget] = useState(String((team as unknown as Record<string, unknown>)["discussion_turn_budget"] ?? 40));
  const reload = () => { void api.listTeamApprovals(teamId).then(setApprovals).catch(() => setApprovals([])); };
  useEffect(reload, [teamId, team.updated_at]);
  const active = members.filter((m) => !(m as unknown as Record<string, unknown>)["removed_at"]);
  const stuck = tasks.filter((t) => t.status === "review" || t.status === "failed");
  const used = (team as unknown as Record<string, unknown>)["discussion_turns_used"] as number | undefined;
  return (
    <section className="team-panel" data-testid="team-control-panel">
      <h2>讨论刹车</h2>
      <p className="form-note">本段讨论已用 {used ?? 0} 轮。到点会停投递、保留消息，等你放行；预算闸是最后的刹车，不是唯一的。</p>
      <label className="field"><span className="field-label">讨论轮次上限</span>
        <input className="text-input" type="number" min={1} value={budget} onChange={(e) => setBudget(e.target.value)} data-testid="team-discussion-budget" />
      </label>
      <div className="team-confirm-actions">
        <button type="button" className="btn btn-secondary btn-sm" data-testid="team-save-discussion"
          onClick={() => void applyAction(() => api.patchTeam(teamId, { discussion_turn_budget: Number(budget) || 40 }), "讨论上限已更新")}>保存上限</button>
        <button type="button" className="btn btn-primary btn-sm" data-testid="team-release-discussion"
          onClick={() => void applyAction(() => api.patchTeam(teamId, { release_discussion: true }), "讨论已放行")}>放行继续讨论</button>
      </div>

      <h2>超授权审批</h2>
      {approvals.length === 0 ? <p className="form-note">没有待批的申请。</p> : approvals.map((a) => (
        <div key={String(a["id"])} className="team-confirm" data-testid="team-approval">
          <p>{String(a["kind"] ?? "spawn_member")}：{JSON.stringify(a["payload"] ?? a["request"] ?? {})}</p>
          <div className="team-confirm-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void applyAction(async () => { const r = await api.resolveTeamApproval(teamId, String(a["id"]), true); reload(); return r; }, "已批准")}>批准</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void applyAction(async () => { const r = await api.resolveTeamApproval(teamId, String(a["id"]), false); reload(); return r; }, "已拒绝")}>拒绝</button>
          </div>
        </div>
      ))}

      <h2>卡住的任务</h2>
      {stuck.length === 0 ? <p className="form-note">没有 review / failed 的任务。</p> : stuck.map((t) => (
        <div key={t.id} className="team-confirm" data-testid="team-stuck-task">
          <p><strong>{t.title}</strong>（{t.status}）{(t as unknown as Record<string, unknown>)["status_reason"] ? `：${String((t as unknown as Record<string, unknown>)["status_reason"])}` : ""}</p>
          <div className="team-confirm-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void applyAction(() => api.adjudicateTeamTask(teamId, t.id, { action: "retry" }), "已给新 attempt")}>重试</button>
            {active.filter((m) => m.id !== t.assignee_member_id).map((m) => (
              <button key={m.id} type="button" className="btn btn-secondary btn-sm" onClick={() => void applyAction(() => api.adjudicateTeamTask(teamId, t.id, { action: "reassign", member_id: m.id }), `已改派给 ${m.name}`)}>改派 {m.name}</button>
            ))}
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void applyAction(() => api.adjudicateTeamTask(teamId, t.id, { action: "abandon" }), "已放弃")}>放弃</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void applyAction(() => api.adjudicateTeamTask(teamId, t.id, { action: "accept" }), "已验收")}>验收通过</button>
          </div>
        </div>
      ))}

      <h2>成员与收尾</h2>
      <div className="team-confirm-actions">
        {active.filter((m) => m.role !== "lead").map((m) => (
          <button key={m.id} type="button" className="btn btn-ghost btn-sm" onClick={() => void applyAction(() => api.removeTeamMember(teamId, m.id), `${m.name} 已移除，历史保留`)}>移除 {m.name}</button>
        ))}
        <button type="button" className="btn btn-primary btn-sm" data-testid="team-complete"
          onClick={() => void applyAction(async () => { const r = await api.completeTeam(teamId, {}); setCloseout(r.closeout); return r; }, "团队已完成")}>完成团队（查清单）</button>
        <button type="button" className="btn btn-secondary btn-sm"
          onClick={() => void applyAction(async () => { const r = await api.completeTeam(teamId, { force: true }); setCloseout(r.closeout); return r; }, "已强制收尾")}>强制收尾</button>
      </div>
      {closeout !== null && <pre data-testid="team-closeout">{JSON.stringify(closeout, null, 2)}</pre>}
      <p className="form-note">持久成员有自己的原生会话、能互相发消息；执行器原生子代理是一次性的，不混称。替换成员目前只有后端端点和工具路径，界面还没做表单。</p>
    </section>
  );
}
