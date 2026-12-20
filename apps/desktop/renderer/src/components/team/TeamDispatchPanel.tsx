import { useCallback, useEffect, useState } from "react";
import {
  CAPABILITY_KEYS,
  type CapabilityKey,
  type DispatchDecision,
  type DispatchStrategy,
  type IsolationMode,
} from "@nexuscore/contracts";
import { fmt, zhCN } from "../../i18n/zh-CN.js";
import { api, toApiError } from "../../lib/api.js";
import { formatTokenCount, summarizeDecisionExclusions } from "../../lib/m4Logic.js";
import type { TeamDetail } from "../../lib/teamState.js";
import { taskStatusLabel } from "../../lib/teamFormat.js";
import type { NexusHook } from "../../lib/useNexus.js";
import type { TeamWorkspaceHook } from "../../lib/useTeamWorkspace.js";

/**
 * 派单面板（M4-FE-02a）：团队派单/隔离策略表单 + 派单推荐预览 + 指派/自动重派。
 * 所有写操作经 applyAction（Toast + 自动 refresh）或 notify；异常统一 toApiError 转中文提示。
 */

const STRATEGIES: readonly DispatchStrategy[] = [
  "balanced",
  "quality",
  "budget",
  "reserve_flagship",
  "manual",
];

const ISOLATIONS: readonly IsolationMode[] = ["auto", "worktree", "copy", "write-lock", "shared"];

export interface TeamDispatchPanelProps {
  readonly teamId: string;
  readonly detail: TeamDetail;
  readonly applyAction: TeamWorkspaceHook["applyAction"];
  readonly refresh: () => Promise<void>;
  readonly notify: NexusHook["pushToast"];
}

export function TeamDispatchPanel({
  teamId,
  detail,
  applyAction,
  refresh,
  notify,
}: TeamDispatchPanelProps) {
  const { members, tasks, team } = detail;
  const readOnly = team.status === "archived" || team.status === "completed";
  const copy = zhCN.team.m4;

  // ---- 策略 ----
  const [policyLoading, setPolicyLoading] = useState(true);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [strategy, setStrategy] = useState<DispatchStrategy>("balanced");
  const [isolationMode, setIsolationMode] = useState<IsolationMode>("auto");
  const [autoDefault, setAutoDefault] = useState(false);
  const [autoMerge, setAutoMerge] = useState(false);
  const [noIsolationAck, setNoIsolationAck] = useState(false);
  const [saving, setSaving] = useState(false);

  // ---- 推荐 ----
  const [taskId, setTaskId] = useState("");
  const [overrideStrategy, setOverrideStrategy] = useState<"" | DispatchStrategy>("");
  const [decision, setDecision] = useState<DispatchDecision | null>(null);
  const [recommending, setRecommending] = useState(false);
  const [requiredCapability, setRequiredCapability] = useState<"" | CapabilityKey>("");
  const [allowUnverified, setAllowUnverified] = useState(false);
  const [acting, setActing] = useState(false);

  const memberName = useCallback(
    (id: string | null): string | null => {
      if (id === null || id.length === 0) return null;
      return members.find((member) => member.id === id)?.name ?? null;
    },
    [members],
  );

  const reportError = useCallback(
    (cause: unknown): void => {
      const error = toApiError(cause);
      notify({ kind: "error", title: copy.recommend.failed, message: error.message, hint: error.hint, code: error.code });
    },
    [notify, copy.recommend.failed],
  );

  // 挂载 / teamId 变化：加载团队策略
  useEffect(() => {
    let cancelled = false;
    setPolicyLoading(true);
    setPolicyError(null);
    void (async () => {
      try {
        const policy = await api.getTeamPolicy(teamId);
        if (cancelled) return;
        setStrategy(policy.strategy);
        setIsolationMode(policy.isolation_mode);
        setAutoDefault(policy.default_auto_dispatch);
        setAutoMerge(policy.auto_merge);
      } catch (cause) {
        if (cancelled) return;
        setPolicyError(toApiError(cause).message);
      } finally {
        if (!cancelled) setPolicyLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [teamId]);

  const handleSavePolicy = async (): Promise<void> => {
    if (saving || readOnly) return;
    setSaving(true);
    try {
      const policy = await api.patchTeamPolicy(teamId, {
        strategy,
        isolation_mode: isolationMode,
        default_auto_dispatch: autoDefault,
        auto_merge: autoMerge,
        ...(isolationMode === "shared" ? { no_isolation_ack: noIsolationAck } : {}),
      });
      setStrategy(policy.strategy);
      setIsolationMode(policy.isolation_mode);
      setAutoDefault(policy.default_auto_dispatch);
      setAutoMerge(policy.auto_merge);
      notify({ kind: "success", message: copy.policy.saved });
    } catch (cause) {
      reportError(cause);
    } finally {
      setSaving(false);
    }
  };

  const handleRecommend = async (): Promise<void> => {
    if (recommending) return;
    setRecommending(true);
    try {
      const result = await api.recommendDispatch({
        team_id: teamId,
        ...(taskId.length > 0 ? { task_id: taskId } : {}),
        ...(overrideStrategy.length > 0 ? { strategy: overrideStrategy as DispatchStrategy } : {}),
        // A1：点名要的能力默认只有 verified 算满足，放行未验证必须是用户显式勾的。
        ...(requiredCapability.length > 0
          ? {
              required_capabilities: [requiredCapability as CapabilityKey],
              allow_unverified_capabilities: allowUnverified,
            }
          : {}),
      });
      setDecision(result);
      // 推荐后静默校准 detail（任务描述/状态可能已变化）
      void refresh();
    } catch (cause) {
      reportError(cause);
    } finally {
      setRecommending(false);
    }
  };

  const recommendedId = decision?.recommended_member_id ?? null;
  const recommendedName = memberName(recommendedId);
  const canAssign =
    decision !== null &&
    recommendedId !== null &&
    taskId.length > 0 &&
    decision.task_id === taskId;

  const handleAssign = async (): Promise<void> => {
    if (acting || readOnly || decision === null || recommendedId === null || taskId.length === 0) return;
    setActing(true);
    try {
      const result = await applyAction(
        () => api.reassignTeamTask(teamId, taskId, { member_id: recommendedId }),
        fmt(copy.recommend.reassigned, { name: recommendedName ?? recommendedId }),
      );
      if (result !== null) setDecision(null);
    } catch (cause) {
      reportError(cause);
    } finally {
      setActing(false);
    }
  };

  const handleAutoReassign = async (): Promise<void> => {
    if (acting || readOnly || taskId.length === 0) return;
    setActing(true);
    try {
      const result = await applyAction(
        () =>
          api.reassignTeamTask(teamId, taskId, {
            auto: true,
            ...(overrideStrategy.length > 0 ? { strategy: overrideStrategy as DispatchStrategy } : {}),
          }),
        copy.recommend.autoReassigned,
      );
      if (result === null) return;
      const blockers = result.task.dispatch?.blockers ?? [];
      if (result.decision === null || blockers.length > 0) {
        notify({ kind: "info", message: copy.recommend.noAuto });
      }
      if (result.decision !== null) setDecision(result.decision);
    } catch (cause) {
      reportError(cause);
    } finally {
      setActing(false);
    }
  };

  const budget = decision?.budget ?? null;
  const budgetLine =
    budget === null
      ? ""
      : budget.hard_cap_tokens === null
        ? `${copy.recommend.budgetUnlimited} · ${copy.recommend.budgetSummary}：${formatTokenCount(
            budget.used_tokens,
          )}`
        : fmt(copy.recommend.budgetLine, {
            hard: formatTokenCount(budget.hard_cap_tokens),
            used: formatTokenCount(budget.used_tokens),
            reserved: formatTokenCount(budget.reserved_tokens),
            available:
              budget.available_tokens === null ? "-" : formatTokenCount(budget.available_tokens),
          });

  return (
    <div className="team-panel" data-testid="team-tab-panel-dispatch">
      {/* 策略表单 */}
      <form
        className="card m4-policy"
        data-testid="m4-policy-form"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSavePolicy();
        }}
      >
        <h3 className="field-label">{copy.policy.title}</h3>
        {policyLoading ? (
          <p className="form-note">{zhCN.team.workspace.loading}</p>
        ) : policyError !== null ? (
          <p className="team-error-text" data-testid="m4-policy-error">
            {copy.policy.loadFailed}：{policyError}
          </p>
        ) : null}

        <div className="m4-policy-grid">
          <label className="field">
            <span className="field-label">{copy.policy.strategyLabel}</span>
            <select
              className="select"
              value={strategy}
              disabled={readOnly || saving || policyLoading}
              onChange={(event) => setStrategy(event.target.value as DispatchStrategy)}
              aria-label={copy.policy.strategyLabel}
              data-testid="m4-policy-strategy"
            >
              {STRATEGIES.map((item) => (
                <option key={item} value={item}>
                  {copy.policy.strategies[item]}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span className="field-label">{copy.policy.isolationLabel}</span>
            <select
              className="select"
              value={isolationMode}
              disabled={readOnly || saving || policyLoading}
              onChange={(event) => setIsolationMode(event.target.value as IsolationMode)}
              aria-label={copy.policy.isolationLabel}
              data-testid="m4-policy-isolation"
            >
              {ISOLATIONS.map((item) => (
                <option key={item} value={item}>
                  {copy.policy.isolations[item]}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="m4-policy-checks">
          <label className="m4-check">
            <input
              type="checkbox"
              checked={autoDefault}
              disabled={readOnly || saving || policyLoading}
              onChange={(event) => setAutoDefault(event.target.checked)}
              data-testid="m4-policy-auto-default"
            />
            <span>{copy.policy.autoDefaultLabel}</span>
          </label>
          <label className="m4-check">
            <input
              type="checkbox"
              checked={autoMerge}
              disabled={readOnly || saving || policyLoading}
              onChange={(event) => setAutoMerge(event.target.checked)}
              data-testid="m4-policy-auto-merge"
            />
            <span>{copy.policy.autoMergeLabel}</span>
          </label>
        </div>

        {isolationMode === "shared" && (
          <label className="m4-check team-error-text">
            <input type="checkbox" checked={noIsolationAck}
              disabled={readOnly || saving || policyLoading}
              onChange={(e) => setNoIsolationAck(e.target.checked)}
              data-testid="m4-policy-shared-ack" />
            <span>我知道 shared 是没有隔离：所有成员直接写主工作区，并行写入会互相覆盖。</span>
          </label>
        )}
        <p className="form-note">
          自动合并关着时，验收过的任务会停下来等你在审批收件箱里批合并，下游不会提前开工。
        </p>
        {readOnly && (
          <p className="form-note" data-testid="m4-policy-readonly">
            {copy.policy.readOnlyHint}
          </p>
        )}

        <div className="team-form-row">
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={readOnly || saving || policyLoading || (isolationMode === "shared" && !noIsolationAck)}
            data-testid="m4-policy-save"
          >
            {saving ? copy.policy.saving : copy.policy.save}
          </button>
        </div>
      </form>

      {/* 派单推荐 */}
      <section className="card m4-recommend" data-testid="m4-recommend">
        <h3 className="field-label">{copy.recommend.title}</h3>

        <div className="m4-recommend-grid">
          <label className="field">
            <span className="field-label">{copy.recommend.taskLabel}</span>
            <select
              className="select"
              value={taskId}
              disabled={recommending || acting}
              onChange={(event) => setTaskId(event.target.value)}
              aria-label={copy.recommend.taskLabel}
              data-testid="m4-recommend-task"
            >
              <option value="">{copy.recommend.taskPlaceholder}</option>
              {tasks.map((task) => (
                <option key={task.id} value={task.id}>
                  {task.title}（{taskStatusLabel(task.status)}）
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span className="field-label">{copy.recommend.strategyLabel}</span>
            <select
              className="select"
              value={overrideStrategy}
              disabled={recommending || acting}
              onChange={(event) => setOverrideStrategy(event.target.value as "" | DispatchStrategy)}
              aria-label={copy.recommend.strategyLabel}
              data-testid="m4-recommend-strategy"
            >
              <option value="">{copy.recommend.strategyDefault}</option>
              {STRATEGIES.map((item) => (
                <option key={item} value={item}>
                  {copy.policy.strategies[item]}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="m4-recommend-grid">
          <label className="field">
            <span className="field-label">任务必须具备的能力</span>
            <select
              className="select"
              value={requiredCapability}
              disabled={recommending || acting}
              onChange={(event) => setRequiredCapability(event.target.value as "" | CapabilityKey)}
              data-testid="m4-recommend-required-capability"
            >
              <option value="">不指定</option>
              {CAPABILITY_KEYS.map((key) => (
                <option key={key} value={key}>
                  {zhCN.harnessDetail.capability[key]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">未验证能力</span>
            <span className="form-note">
              <input
                type="checkbox"
                checked={allowUnverified}
                disabled={requiredCapability.length === 0}
                onChange={(event) => setAllowUnverified(event.target.checked)}
                data-testid="m4-recommend-allow-unverified"
              />{" "}
              显式放行未验证能力（默认不算满足，放行也会带警告）
            </span>
          </label>
        </div>

        <div className="team-form-row">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={recommending || acting}
            onClick={() => void handleRecommend()}
            data-testid="m4-recommend-run"
          >
            {recommending ? copy.recommend.running : copy.recommend.run}
          </button>
        </div>

        {decision === null ? (
          <p className="form-note" data-testid="m4-dispatch-empty">
            {copy.recommend.empty}
          </p>
        ) : (
          <div className="m4-dispatch-result" data-testid="m4-dispatch-result">
            <p className="m4-dispatch-recommended-line">
              {copy.recommend.recommended}：
              <strong data-testid="m4-dispatch-recommended">
                {recommendedName ?? copy.recommend.noCandidate}
              </strong>
            </p>

            <div className="m4-dispatch-budget" data-testid="m4-dispatch-budget">
              <span className="m4-dispatch-budget-line">{budgetLine}</span>
              {budget !== null && (
                <span className="m4-dispatch-budget-note">
                  {fmt(copy.recommend.wouldReserve, {
                    tokens: formatTokenCount(budget.would_reserve_tokens),
                  })}
                  {budget.reason !== null ? ` · ${budget.reason}` : ""}
                </span>
              )}
            </div>

            <div className="m4-dispatch-group">
              <p className="field-label">{copy.recommend.candidates}</p>
              <ul className="m4-dispatch-list" data-testid="m4-dispatch-candidates">
                {decision.candidates.length === 0 ? (
                  <li className="form-note">{copy.recommend.noCandidates}</li>
                ) : (
                  decision.candidates.map((candidate) => (
                    <li
                      key={candidate.member_id}
                      className="m4-dispatch-candidate"
                      data-testid="m4-dispatch-candidate"
                    >
                      <span className="m4-dispatch-candidate-head">
                        <span className="m4-dispatch-name">
                          {memberName(candidate.member_id) ?? candidate.name}
                        </span>
                        <span className="m4-badge">
                          {fmt(copy.recommend.score, { score: candidate.score.toFixed(2) })}
                        </span>
                        <span className="m4-badge">
                          {fmt(copy.recommend.wouldReserve, {
                            tokens: formatTokenCount(candidate.estimated.reserved_tokens),
                          })}
                        </span>
                      </span>
                      {candidate.reasons.length > 0 && (
                        <span className="m4-dispatch-reasons">
                          {copy.recommend.reasons}：{candidate.reasons.join("；")}
                        </span>
                      )}
                      {(candidate.warnings ?? []).length > 0 && (
                        <span className="m4-dispatch-blockers" data-testid="m4-dispatch-warnings">
                          警告：{(candidate.warnings ?? []).join("；")}
                        </span>
                      )}
                    </li>
                  ))
                )}
              </ul>
            </div>

            <div className="m4-dispatch-group">
              <p className="field-label">{copy.recommend.excluded}</p>
              <ul className="m4-dispatch-list" data-testid="m4-dispatch-excluded">
                {decision.excluded.length === 0 ? (
                  <li className="form-note">{copy.recommend.noExcluded}</li>
                ) : (
                  summarizeDecisionExclusions(decision).map((item) => (
                    <li
                      key={item.member_id}
                      className="m4-dispatch-excluded"
                      data-testid="m4-dispatch-excluded-item"
                    >
                      <span className="m4-dispatch-name">
                        {memberName(item.member_id) ?? item.name}
                      </span>
                      <span className="m4-dispatch-blockers">
                        {copy.recommend.blockers}：{item.message}
                      </span>
                    </li>
                  ))
                )}
              </ul>
            </div>

            {taskId.length > 0 && !readOnly && (
              <div className="m4-dispatch-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!canAssign || acting || recommending}
                  onClick={() => void handleAssign()}
                  data-testid="m4-dispatch-assign"
                >
                  {copy.recommend.assign}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={acting || recommending}
                  onClick={() => void handleAutoReassign()}
                  data-testid="m4-dispatch-auto-reassign"
                >
                  {copy.recommend.autoReassign}
                </button>
                {!canAssign && (
                  <span className="form-note" data-testid="m4-dispatch-assign-hint">
                    {copy.recommend.selectTaskHint}
                  </span>
                )}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
