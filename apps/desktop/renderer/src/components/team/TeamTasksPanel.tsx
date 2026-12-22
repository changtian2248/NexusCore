import { inline } from "../../i18n/inline.js";
import { useState, type FormEvent } from "react";
import type {
  CreateTeamTaskBody,
  TaskIsolation,
  TeamAttempt,
  TeamTask,
  TeamTaskStatus,
} from "@nexuscore/contracts";
import { fmt, copy } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import type { TeamDetail } from "../../lib/teamState.js";
import { attemptStatusLabel, excerpt, shortId, taskStatusLabel } from "../../lib/teamFormat.js";
import type { TeamWorkspaceHook } from "../../lib/useTeamWorkspace.js";
import { commonText } from "../../i18n/common.js";
import { TaskGateView } from "./TaskGateView.js";

/**
 * 任务面板（M3-FE-02b）：状态概览 + 新建任务表单 + 任务卡片列表（尝试记录可展开）。
 * 写操作统一经 applyAction 包裹（Toast + refresh）。
 */

export interface TeamNotifyInput {
  readonly kind: "success" | "info" | "warning" | "error";
  readonly message: string;
  readonly title?: string | null;
  readonly hint?: string | null;
  readonly code?: string | null;
}

export interface TeamTasksPanelProps {
  readonly teamId: string;
  readonly detail: TeamDetail;
  readonly applyAction: TeamWorkspaceHook["applyAction"];
  readonly loadAttempts: (taskId: string) => Promise<TeamAttempt[] | null>;
  readonly notify: (input: TeamNotifyInput) => void;
}

/** 列表分组顺序：running → ready → blocked → review → failed → succeeded → cancelled。 */
const STATUS_ORDER: readonly TeamTaskStatus[] = [
  "running",
  "ready",
  "blocked",
  "review",
  "failed",
  "succeeded",
  "cancelled",
  "pending",
  "paused",
];

const STATUS_TONE: Record<TeamTaskStatus, string> = {
  pending: "muted",
  blocked: "warn",
  ready: "ok",
  running: "ok",
  waiting: "warn",
  paused: "warn",
  review: "warn",
  succeeded: "ok",
  failed: "error",
  cancelled: "muted",
};

type AttemptState =
  | { readonly phase: "loading" }
  | { readonly phase: "loaded"; readonly items: TeamAttempt[] }
  | { readonly phase: "failed" };

/** 隔离记录状态（M4-FE-02b）：失败不阻塞尝试记录展示。 */
type IsolationState =
  | { readonly phase: "loading" }
  | { readonly phase: "loaded"; readonly items: TaskIsolation[] }
  | { readonly phase: "failed" };

/** 允许重派/交接的任务状态。 */
const REASSIGNABLE_STATUSES: readonly TeamTaskStatus[] = ["ready", "blocked", "failed", "review"];

/** 自动重派在 select 里的哨兵值。 */
const AUTO_TARGET = "__auto__";

function statusRank(status: TeamTaskStatus): number {
  const index = STATUS_ORDER.indexOf(status);
  return index < 0 ? STATUS_ORDER.length : index;
}

function sortTasks(tasks: readonly TeamTask[]): TeamTask[] {
  return tasks.slice().sort((left, right) => {
    const rank = statusRank(left.status) - statusRank(right.status);
    if (rank !== 0) return rank;
    if (left.priority !== right.priority) return right.priority - left.priority;
    if (left.created_at !== right.created_at) return left.created_at < right.created_at ? -1 : 1;
    return 0;
  });
}

export function TeamTasksPanel({ teamId, detail, applyAction, loadAttempts, notify }: TeamTasksPanelProps) {
  const { members, tasks, team } = detail;
  const readOnly = team.status === "archived" || team.status === "completed";

  // ---- 新建任务表单 ----
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [assignee, setAssignee] = useState("");
  const [priority, setPriority] = useState("50");
  const [dependsOn, setDependsOn] = useState<readonly string[]>([]);
  const [maxAttempts, setMaxAttempts] = useState("3");
  const [autoDispatch, setAutoDispatch] = useState(false);
  const [scopeText, setScopeText] = useState("");
  const [checksText, setChecksText] = useState("");
  const [artifactText, setArtifactText] = useState("");
  const [readOnlyTask, setReadOnlyTask] = useState(false);
  const [exploration, setExploration] = useState(false);
  const [includeDirty, setIncludeDirty] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  // ---- 尝试记录（按 taskId 缓存） ----
  const [attempts, setAttempts] = useState<Record<string, AttemptState>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  // ---- 重派/交接（M4-FE-02b） ----
  const [reassignOpen, setReassignOpen] = useState<Record<string, boolean>>({});
  const [reassignTarget, setReassignTarget] = useState<Record<string, string>>({});
  const [reassigning, setReassigning] = useState<Record<string, boolean>>({});

  // ---- 写入隔离记录（按 taskId 缓存） ----
  const [isolations, setIsolations] = useState<Record<string, IsolationState>>({});
  const [isolationBusy, setIsolationBusy] = useState<Record<string, boolean>>({});

  const m4 = copy.team.m4.tasks;

  const memberName = (id: string | null): string => {
    if (id === null || id.length === 0) return copy.team.tasks.assigneeNone;
    return members.find((member) => member.id === id)?.name ?? shortId(id);
  };

  const taskTitle = (id: string): string => tasks.find((task) => task.id === id)?.title ?? shortId(id);

  const toggleDependency = (id: string): void => {
    setDependsOn((previous) =>
      previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id],
    );
  };

  const handleCreate = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (creating || readOnly) return;
    const trimmedTitle = title.trim();
    const trimmedDescription = description.trim();
    if (trimmedTitle.length === 0) {
      setFormError(copy.team.tasks.errors.titleRequired);
      return;
    }
    if (trimmedDescription.length === 0) {
      setFormError(copy.team.tasks.errors.descriptionRequired);
      return;
    }
    const parsedMax = Number(maxAttempts);
    if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 10) {
      setFormError(copy.team.tasks.errors.maxAttemptsInvalid);
      return;
    }
    const parsedPriority = Number(priority);
    const body: CreateTeamTaskBody = {
      title: trimmedTitle,
      description: trimmedDescription,
      acceptance: acceptance.trim().length > 0 ? acceptance.trim() : null,
      assignee_member_id: assignee.length > 0 ? assignee : null,
      priority: Number.isFinite(parsedPriority)
        ? Math.min(1000, Math.max(0, Math.round(parsedPriority)))
        : 50,
      depends_on: dependsOn.slice(),
      max_attempts: parsedMax,
      auto_dispatch: autoDispatch,
      // B6/B7：范围、验收命令和产物都是真强制的，表单里就得给得出来。
      ...(readOnlyTask
        ? { writable_scope: [] }
        : scopeText.trim() !== ""
          ? { writable_scope: scopeText.split("\n").map((v) => v.trim()).filter(Boolean) }
          : {}),
      ...(exploration ? { task_kind: "exploration" as const } : {}),
      ...(includeDirty ? { include_dirty_workspace: true } : {}),
      acceptance_checks: [
        ...checksText.split("\n").map((v) => v.trim()).filter(Boolean)
          .map((command) => ({ kind: "command" as const, command })),
        ...artifactText.split("\n").map((v) => v.trim()).filter(Boolean)
          .map((path) => ({ kind: "artifact" as const, path })),
      ],
    };
    setFormError(null);
    setCreating(true);
    let created: unknown = null;
    try {
      created = await applyAction(
        () => api.createTeamTask(teamId, body),
        fmt(copy.team.toasts.taskCreated, { title: body.title }),
      );
    } finally {
      setCreating(false);
    }
    if (created === null) return; // 失败：保留输入
    setTitle("");
    setDescription("");
    setAcceptance("");
    setAssignee("");
    setPriority("50");
    setDependsOn([]);
    setMaxAttempts("3");
    setAutoDispatch(false);
    setScopeText(""); setChecksText(""); setArtifactText("");
    setReadOnlyTask(false); setExploration(false); setIncludeDirty(false);
    void notify; // 保留统一通知入口（当前创建路径由 applyAction 提示）
  };

  /** 加载（或重新加载）某任务的隔离记录；失败不阻塞尝试记录显示。 */
  const loadIsolations = async (taskId: string): Promise<void> => {
    setIsolations((previous) => ({ ...previous, [taskId]: { phase: "loading" } }));
    try {
      const items = await api.listTaskIsolations(teamId, taskId);
      setIsolations((previous) => ({ ...previous, [taskId]: { phase: "loaded", items } }));
    } catch {
      setIsolations((previous) => ({ ...previous, [taskId]: { phase: "failed" } }));
    }
  };

  const handleToggleAttempts = async (task: TeamTask): Promise<void> => {
    if (expanded[task.id] === true) {
      setExpanded((previous) => ({ ...previous, [task.id]: false }));
      return;
    }
    setExpanded((previous) => ({ ...previous, [task.id]: true }));
    // 已加载 / 加载中直接复用缓存；failed 不缓存，允许收起后再展开重试
    const cached = attempts[task.id];
    if (cached === undefined || cached.phase === "failed") {
      setAttempts((previous) => ({ ...previous, [task.id]: { phase: "loading" } }));
      const items = await loadAttempts(task.id);
      setAttempts((previous) => ({
        ...previous,
        [task.id]: items === null ? { phase: "failed" } : { phase: "loaded", items },
      }));
    }
    // 隔离记录：首次展开时懒加载
    if (isolations[task.id] === undefined) {
      await loadIsolations(task.id);
    }
  };

  /** 重派/交接：auto 走策略，指定成员直接交接。 */
  const handleReassign = async (task: TeamTask): Promise<void> => {
    if (reassigning[task.id] === true || readOnly) return;
    const target = reassignTarget[task.id] ?? AUTO_TARGET;
    setReassigning((previous) => ({ ...previous, [task.id]: true }));
    if (target === AUTO_TARGET) {
      let res = null;
      try {
        res = await applyAction(
          () => api.reassignTeamTask(teamId, task.id, { auto: true }),
          m4.autoReassigned,
        );
      } finally {
        setReassigning((previous) => ({ ...previous, [task.id]: false }));
      }
      if (res === null) return;
      const blockers = res.task.dispatch?.blockers ?? [];
      if (res.decision === null || blockers.length > 0) {
        notify({ kind: "info", message: m4.noAuto });
      }
      setReassignOpen((previous) => ({ ...previous, [task.id]: false }));
      return;
    }
    let res = null;
    try {
      res = await applyAction(
        () => api.reassignTeamTask(teamId, task.id, { member_id: target }),
        fmt(m4.reassignedTo, { name: members.find((member) => member.id === target)?.name ?? shortId(target) }),
      );
    } finally {
      setReassigning((previous) => ({ ...previous, [task.id]: false }));
    }
    if (res === null) return;
    setReassignOpen((previous) => ({ ...previous, [task.id]: false }));
  };

  /** 合并 / 回滚隔离记录，成功后重新加载该任务的隔离列表。 */
  const handleIsolationAction = async (
    task: TeamTask,
    isolation: TaskIsolation,
    kind: "merge" | "rollback",
  ): Promise<void> => {
    if (readOnly || isolationBusy[isolation.id] === true) return;
    setIsolationBusy((previous) => ({ ...previous, [isolation.id]: true }));
    let result = null;
    try {
      result =
        kind === "merge"
          ? await applyAction(
              () => api.mergeIsolation(teamId, task.id, { isolation_id: isolation.id }),
              copy.team.toasts.isolationMerged,
            )
          : await applyAction(
              () => api.rollbackIsolation(teamId, task.id, { isolation_id: isolation.id }),
              copy.team.toasts.isolationRolledBack,
            );
    } finally {
      setIsolationBusy((previous) => ({ ...previous, [isolation.id]: false }));
    }
    if (result === null) return;
    await loadIsolations(task.id);
  };

  const sorted = sortTasks(tasks);

  return (
    <div className="team-panel" data-testid="team-tab-panel-tasks">
      {/* 状态概览 */}
      <div className="team-task-overview" data-testid="team-task-overview">
        {STATUS_ORDER.map((status) => (
          <span key={status} className={`team-chip team-badge-${STATUS_TONE[status]}`}>
            {taskStatusLabel(status)} {tasks.filter((task) => task.status === status).length}
          </span>
        ))}
      </div>

      {/* 新建任务表单 */}
      <form className="card team-task-form" onSubmit={(event) => void handleCreate(event)}>
        <h3 className="field-label">{copy.team.tasks.newTask}</h3>
        <div className="team-task-form-grid">
          <label className="field">
            <span className="field-label">{copy.team.tasks.titleLabel}</span>
            <input
              className="text-input"
              value={title}
              maxLength={200}
              autoComplete="off"
              placeholder={copy.team.tasks.titlePlaceholder}
              disabled={readOnly || creating}
              onChange={(event) => setTitle(event.target.value)}
              data-testid="team-task-title"
            />
          </label>
          <label className="field">
            <span className="field-label">{copy.team.tasks.assigneeLabel}</span>
            <select
              className="select"
              value={assignee}
              disabled={readOnly || creating}
              onChange={(event) => setAssignee(event.target.value)}
              data-testid="team-task-assignee"
            >
              <option value="">{copy.team.tasks.assigneeNone}</option>
              {members.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">{copy.team.tasks.priorityLabel}</span>
            <input
              className="text-input"
              type="number"
              min={0}
              max={1000}
              value={priority}
              disabled={readOnly || creating}
              onChange={(event) => setPriority(event.target.value)}
              data-testid="team-task-priority"
            />
          </label>
          <label className="field">
            <span className="field-label">{copy.team.tasks.maxAttemptsLabel}</span>
            <input
              className="text-input"
              type="number"
              min={1}
              max={10}
              value={maxAttempts}
              disabled={readOnly || creating}
              onChange={(event) => setMaxAttempts(event.target.value)}
              data-testid="team-task-max-attempts"
            />
          </label>
        </div>

        <label className="team-check">
          <input
            type="checkbox"
            checked={autoDispatch}
            disabled={readOnly || creating}
            onChange={(event) => setAutoDispatch(event.target.checked)}
            data-testid="team-task-auto-dispatch"
          />
          <span>{m4.autoDispatchLabel}</span>
        </label>

        <label className="field">
          <span className="field-label">{copy.team.tasks.descriptionLabel}</span>
          <textarea
            className="text-input team-textarea"
            value={description}
            placeholder={copy.team.tasks.descriptionPlaceholder}
            disabled={readOnly || creating}
            onChange={(event) => setDescription(event.target.value)}
            data-testid="team-task-description"
          />
        </label>

        <label className="field">
          <span className="field-label">{copy.team.tasks.acceptanceLabel}</span>
          <textarea
            className="text-input team-textarea"
            value={acceptance}
            placeholder={copy.team.tasks.acceptancePlaceholder}
            disabled={readOnly || creating}
            onChange={(event) => setAcceptance(event.target.value)}
            data-testid="team-task-acceptance"
          />
        </label>

        {(team.workspace_path ?? null) === null && (
          <p className="team-error-text" data-testid="team-no-workspace">{copy.team.tasks.noWorkspace}</p>
        )}
        <label className="field">
          <span className="field-label">{copy.team.tasks.writableScopeLabel}</span>
          <textarea className="text-input" value={scopeText} disabled={readOnly || creating || readOnlyTask}
            onChange={(e) => setScopeText(e.target.value)} data-testid="team-task-scope" rows={2} />
          <span className="form-note">{copy.team.tasks.scopeHint}</span>
        </label>
        <label className="team-check">
          <input type="checkbox" checked={readOnlyTask} disabled={readOnly || creating}
            onChange={(e) => setReadOnlyTask(e.target.checked)} data-testid="team-task-readonly" />
          <span>{copy.team.tasks.readOnlyTask}</span>
        </label>
        <label className="team-check">
          <input type="checkbox" checked={exploration} disabled={readOnly || creating}
            onChange={(e) => setExploration(e.target.checked)} />
          <span>{copy.team.tasks.explorationTask}</span>
        </label>
        <label className="team-check">
          <input type="checkbox" checked={includeDirty} disabled={readOnly || creating}
            onChange={(e) => setIncludeDirty(e.target.checked)} />
          <span>{copy.team.tasks.includeDirty}</span>
        </label>
        <label className="field">
          <span className="field-label">{copy.team.tasks.checksLabel}</span>
          <textarea className="text-input" value={checksText} disabled={readOnly || creating}
            onChange={(e) => setChecksText(e.target.value)} data-testid="team-task-checks" rows={2}
            placeholder="pnpm test" />
          <span className="form-note">{copy.team.tasks.checksHint}</span>
        </label>
        <label className="field">
          <span className="field-label">{copy.team.tasks.artifactLabel}</span>
          <textarea className="text-input" value={artifactText} disabled={readOnly || creating}
            onChange={(e) => setArtifactText(e.target.value)} rows={2} />
          <span className="form-note">{copy.team.tasks.artifactHint}</span>
        </label>

        <fieldset className="team-dep-fieldset" disabled={readOnly || creating}>
          <legend className="field-label">{copy.team.tasks.dependsLabel}</legend>
          {tasks.length === 0 ? (
            <p className="form-note">{copy.team.tasks.dependsNone}</p>
          ) : (
            <div className="team-dep-grid">
              {tasks.map((task) => (
                <label key={task.id} className="team-dep-item">
                  <input
                    type="checkbox"
                    checked={dependsOn.includes(task.id)}
                    onChange={() => toggleDependency(task.id)}
                    data-testid={`team-task-dep-${task.id}`}
                  />
                  <span>{task.title}</span>
                </label>
              ))}
            </div>
          )}
        </fieldset>

        {formError !== null && (
          <p className="team-error-text" data-testid="team-task-form-error">
            {formError}
          </p>
        )}
        {readOnly && <p className="form-note">{copy.team.tasks.readOnlyHint}</p>}

        <div className="team-form-row">
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={readOnly || creating}
            data-testid="team-task-create"
          >
            {creating ? copy.team.tasks.creating : copy.team.tasks.create}
          </button>
        </div>
      </form>

      {/* 任务列表 */}
      {sorted.length === 0 ? (
        <p className="team-empty" data-testid="team-tasks-empty">
          {copy.team.tasks.empty}
        </p>
      ) : (
        <div className="team-task-list">
          {sorted.map((task) => {
            const isExpanded = expanded[task.id] === true;
            const attemptState = attempts[task.id];
            const dispatch = task.dispatch ?? null;
            const isolationState = isolations[task.id];
            const reassignVisible = !readOnly && REASSIGNABLE_STATUSES.includes(task.status);
            const isReassignOpen = reassignOpen[task.id] === true;
            const target = reassignTarget[task.id] ?? AUTO_TARGET;
            const cancellable =
              !readOnly &&
              task.status !== "succeeded" &&
              task.status !== "failed" &&
              task.status !== "cancelled";
            return (
              <article key={task.id} className="card team-task-card" data-testid="team-task-card">
                <header className="team-task-head">
                  <span className="team-task-title">{task.title}</span>
                  {task.auto_dispatch === true && (
                    <span
                      className="team-badge team-badge-muted m4-task-auto-badge"
                      data-testid="team-task-auto-dispatch-badge"
                    >
                      {m4.autoDispatchBadge}
                    </span>
                  )}
                  <span className={`team-badge team-badge-${STATUS_TONE[task.status]}`}>
                    {taskStatusLabel(task.status)}
                  </span>
                </header>

                <p className="team-task-meta">
                  {copy.team.tasks.priorityLabel} {task.priority} · {copy.team.tasks.assigneeLabel}{commonText.colon}
                  {memberName(task.assignee_member_id)} · {inline.team.attempts(task.attempt_count, task.max_attempts)}
                </p>

                {task.depends_on.length > 0 && (
                  <p className="team-task-meta">
                    {copy.team.tasks.dependsPrefix}
                    {task.depends_on.map((id) => taskTitle(id)).join(commonText.listSep)}
                  </p>
                )}

                {task.writable_scope !== null && (
                  <p className="team-task-meta">
                    {copy.team.tasks.writableScopeLabel}{commonText.colon}
                    {task.writable_scope.length === 0 ? copy.team.tasks.readOnlyTask : task.writable_scope.join(", ")}
                    {(task.acceptance_checks ?? []).length > 0
                      ? fmt(copy.team.tasks.gateCount, { title: copy.team.tasks.gateTitle, count: (task.acceptance_checks ?? []).length })
                      : ""}
                    {(task.rework_count ?? 0) > 0 ? fmt(copy.team.tasks.reworkCount, { count: task.rework_count ?? 0 }) : ""}
                  </p>
                )}
                {task.status_reason && (
                  <p className="team-task-meta" data-testid="team-task-status-reason">{task.status_reason}</p>
                )}

                {task.result_summary !== null && excerpt(task.result_summary, 160).length > 0 && (
                  <p className="team-task-summary">
                    {copy.team.tasks.resultSummary}{commonText.colon}{excerpt(task.result_summary, 160)}
                  </p>
                )}

                {dispatch !== null && (
                  <p className="m4-dispatch-summary" data-testid="team-task-dispatch">
                    {m4.dispatchPrefix}{commonText.colon}{dispatch.member_id === null ? "-" : memberName(dispatch.member_id)} ·{" "}
                    {dispatch.reason_summary}
                  </p>
                )}
                {dispatch !== null && dispatch.blockers.length > 0 && (
                  <p
                    className="team-error-text m4-dispatch-blocker"
                    data-testid="team-task-dispatch-blockers"
                  >
                    {m4.blockersPrefix}{commonText.colon}{dispatch.blockers.map((blocker) => blocker.message).join(commonText.semi)}
                  </p>
                )}

                {task.artifacts.length > 0 && (
                  <ul className="m4-task-artifacts" data-testid="team-task-artifacts">
                    {task.artifacts.map((artifact, index) => (
                      <li key={`${artifact.kind}:${artifact.ref}:${index}`} className="m4-task-artifact">
                        {artifact.kind}{commonText.colon}{artifact.ref}
                        {artifact.label !== undefined && artifact.label.length > 0
                          ? `${commonText.openParen}${artifact.label}${commonText.closeParen}`
                          : ""}
                      </li>
                    ))}
                  </ul>
                )}

                <div className="team-task-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    data-testid="team-task-attempts-toggle"
                    onClick={() => void handleToggleAttempts(task)}
                  >
                    {isExpanded ? copy.team.tasks.hideAttempts : copy.team.tasks.showAttempts}
                  </button>
                  {cancellable && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      data-testid="team-task-cancel"
                      onClick={() =>
                        void applyAction(
                          () => api.cancelTeamTask(teamId, task.id),
                          fmt(copy.team.toasts.taskCancelled, { title: task.title }),
                        )
                      }
                    >
                      {copy.team.tasks.cancelTask}
                    </button>
                  )}
                  {reassignVisible && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      data-testid="team-task-reassign-toggle"
                      onClick={() =>
                        setReassignOpen((previous) => ({ ...previous, [task.id]: !isReassignOpen }))
                      }
                    >
                      {m4.reassignToggle}
                    </button>
                  )}
                </div>

                {reassignVisible && isReassignOpen && (
                  <div className="m4-task-reassign">
                    <label className="field">
                      <span className="field-label">{m4.reassignMemberLabel}</span>
                      <select
                        className="select"
                        value={target}
                        disabled={reassigning[task.id] === true}
                        onChange={(event) =>
                          setReassignTarget((previous) => ({ ...previous, [task.id]: event.target.value }))
                        }
                        data-testid="team-task-reassign-member"
                      >
                        <option value={AUTO_TARGET}>{m4.reassignAuto}</option>
                        {members.map((member) => (
                          <option key={member.id} value={member.id}>
                            {member.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={reassigning[task.id] === true}
                      data-testid="team-task-reassign-submit"
                      onClick={() => void handleReassign(task)}
                    >
                      {reassigning[task.id] === true ? m4.reassigning : m4.reassignSubmit}
                    </button>
                  </div>
                )}

                {isExpanded && (
                  <div className="team-attempt-list" data-testid="team-task-attempts">
                    {attemptState === undefined || attemptState.phase === "loading" ? (
                      <p className="form-note">{copy.team.tasks.attemptsLoading}</p>
                    ) : attemptState.phase === "failed" ? (
                      <p className="team-error-text">{copy.team.tasks.attemptsLoadFailed}</p>
                    ) : attemptState.items.length === 0 ? (
                      <p className="form-note">{copy.team.tasks.noAttempts}</p>
                    ) : (
                      attemptState.items.map((attempt) => (
                        <div key={attempt.id} className="team-attempt-item">
                          <p className="team-attempt-head">
                            #{attempt.attempt_no} · {attemptStatusLabel(attempt.status)} ·{" "}
                            {attempt.ended_at ?? attempt.started_at ?? attempt.created_at}
                          </p>
                          {attempt.error !== null && (
                            <p className="team-error-text">
                              {attempt.error.code} · {attempt.error.message}
                            </p>
                          )}
                          {excerpt(attempt.result_text, 120).length > 0 && (
                            <p className="team-attempt-result">{excerpt(attempt.result_text, 120)}</p>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                )}

                {isExpanded && <TaskGateView teamId={teamId} task={task} />}
                {isExpanded && (
                  <div className="m4-task-isolations" data-testid="team-task-isolations">
                    <div className="m4-task-isolations-head">
                      <span className="field-label">{m4.isolationTitle}</span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        data-testid="team-task-isolations-refresh"
                        onClick={() => void loadIsolations(task.id)}
                      >
                        {m4.isolationRefresh}
                      </button>
                    </div>
                    {isolationState === undefined || isolationState.phase === "loading" ? (
                      <p className="form-note">{m4.isolationLoading}</p>
                    ) : isolationState.phase === "failed" ? (
                      <p className="team-error-text">{m4.isolationLoadFailed}</p>
                    ) : isolationState.items.length === 0 ? (
                      <p className="form-note">{m4.isolationEmpty}</p>
                    ) : (
                      isolationState.items.map((isolation) => (
                        <div key={isolation.id} className="m4-task-isolation" data-testid="team-task-isolation">
                          <p className="m4-task-isolation-head">
                            <span className="team-badge team-badge-muted">
                              {m4.isolationModes[isolation.mode]}
                            </span>
                            <span className="team-badge team-badge-warn">
                              {m4.isolationStatuses[isolation.status]}
                            </span>
                            {isolation.branch !== null && (
                              <span className="m4-task-isolation-branch">{isolation.branch}</span>
                            )}
                            {isolation.commit_sha !== null && (
                              <span className="m4-task-isolation-sha">{shortId(isolation.commit_sha)}</span>
                            )}
                            <span className="m4-task-isolation-id">{shortId(isolation.id)}</span>
                          </p>
                          {isolation.conflict_files.length > 0 && (
                            <p
                              className="team-error-text m4-task-isolation-conflicts"
                              data-testid="team-task-isolation-conflicts"
                            >
                              {m4.isolationConflictFiles}{commonText.colon}{isolation.conflict_files.join(", ")}
                            </p>
                          )}
                          {!readOnly && isolation.status === "active" && (
                            <div className="m4-task-isolation-actions">
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={isolationBusy[isolation.id] === true}
                                data-testid="team-task-isolation-merge"
                                onClick={() => void handleIsolationAction(task, isolation, "merge")}
                              >
                                {isolationBusy[isolation.id] === true ? m4.isolationMerging : m4.isolationMerge}
                              </button>
                            </div>
                          )}
                          {!readOnly && isolation.status === "merged" && (
                            <div className="m4-task-isolation-actions">
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                disabled={isolationBusy[isolation.id] === true}
                                data-testid="team-task-isolation-rollback"
                                onClick={() => void handleIsolationAction(task, isolation, "rollback")}
                              >
                                {isolationBusy[isolation.id] === true
                                  ? m4.isolationRollingBack
                                  : m4.isolationRollback}
                              </button>
                            </div>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
