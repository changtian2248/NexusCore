import { useEffect, useState } from "react";
import type { TeamTask } from "@nexuscore/contracts";
import { commonText } from "../../i18n/common.js";
import { fmt, copy } from "../../i18n/index.js";
import { api } from "../../lib/api.js";

/**
 * B6/B7 任务卡里的验收和 diff。以前审查成员改动只能跳去外部 Git
 * 工具，工作流断在最后一步；现在真退出码、真输出、真 diff 和
 * 交接包都在任务旁边，批合并之前看的就是要合的东西。
 */
type Rec = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function TaskGateView({ teamId, task }: { teamId: string; task: TeamTask }) {
  const [runs, setRuns] = useState<Rec[] | null>(null);
  const [diff, setDiff] = useState<Rec | null>(null);
  const [handoffs, setHandoffs] = useState<Rec[]>([]);
  const [failed, setFailed] = useState(false);
  const t = copy.team.tasks;

  useEffect(() => {
    let alive = true;
    setFailed(false);
    void (async () => {
      try {
        const [r, d, h] = await Promise.all([
          api.listTaskAcceptance(teamId, task.id),
          api.getTaskDiff(teamId, task.id),
          api.listTaskHandoffs(teamId, task.id),
        ]);
        if (!alive) return;
        setRuns(r); setDiff(d); setHandoffs(h);
      } catch {
        if (alive) setFailed(true);
      }
    })();
    return () => { alive = false; };
  }, [teamId, task.id, task.status, task.updated_at]);

  if (failed) return <p className="team-error-text">{t.attemptsLoadFailed}</p>;
  const gate = task.gate ?? null;
  const changed = Array.isArray(diff?.["changed_files"]) ? (diff["changed_files"] as string[]) : [];
  const diffText = str(diff?.["diff"]);
  const conflicts = Array.isArray(diff?.["conflict_detail"]) ? (diff["conflict_detail"] as Rec[]) : [];
  const latest = handoffs[handoffs.length - 1];

  return (
    <div className="team-gate" data-testid="team-task-gate">
      <h4 className="field-label">{t.gateTitle}</h4>
      {gate === null ? (
        <p className="form-note">{t.gateNone}</p>
      ) : (
        <p className="team-task-meta" data-testid="team-task-gate-reason">
          {str(gate["reason"])}
          {(task.rework_count ?? 0) > 0 ? fmt(t.reworkCount, { count: task.rework_count ?? 0 }) : ""}
        </p>
      )}
      {task.acceptance_commands_approved === false && (
        <p className="team-error-text">{t.awaitingApproval}</p>
      )}
      {(runs ?? []).slice(-12).map((run) => (
        <details key={str(run["id"])} className="team-gate-run" open={run["status"] !== "passed"}>
          <summary>
            [{run["status"] === "passed" ? t.gatePassed : t.gateFailed}] {str(run["label"])}
            {run["exit_code"] !== null && run["exit_code"] !== undefined ? fmt(t.exitCode, { code: String(run["exit_code"]) }) : ""}
            {typeof run["duration_ms"] === "number" && (run["duration_ms"] as number) > 0
              ? ` · ${((run["duration_ms"] as number) / 1000).toFixed(1)}s` : ""}
          </summary>
          <pre className="team-gate-output">{str(run["output_tail"])}</pre>
        </details>
      ))}

      <h4 className="field-label">{t.diffTitle}</h4>
      {changed.length === 0 ? (
        <p className="form-note">{t.diffNone}</p>
      ) : (
        <>
          <p className="team-task-meta">{changed.join(commonText.listSep)}</p>
          {diffText !== "" && (
            <pre className="team-gate-output team-diff" data-testid="team-task-diff">
              {diffText.split("\n").map((line, i) => (
                <span
                  key={i}
                  className={
                    line.startsWith("+") && !line.startsWith("+++") ? "diff-add"
                    : line.startsWith("-") && !line.startsWith("---") ? "diff-del"
                    : undefined
                  }
                >
                  {line}{"\n"}
                </span>
              ))}
            </pre>
          )}
        </>
      )}
      {conflicts.map((c) => (
        <details key={str(c["path"])} open>
          <summary>{fmt(t.bothVersions, { path: str(c["path"]) })}</summary>
          <p className="team-task-meta">{t.mainWorkspace}</p>
          <pre className="team-gate-output">{str((c["main"] as Rec | undefined)?.["excerpt"]) || t.missingOrBinary}</pre>
          <p className="team-task-meta">{t.memberVersion}</p>
          <pre className="team-gate-output">{str((c["isolated"] as Rec | undefined)?.["excerpt"]) || t.missingOrBinary}</pre>
        </details>
      ))}

      {latest !== undefined && (
        <details>
          <summary>{t.handoffTitle}{commonText.openParen}{str(latest["reason"])}{commonText.closeParen}</summary>
          <pre className="team-gate-output">{JSON.stringify(latest, null, 2)}</pre>
        </details>
      )}
    </div>
  );
}
