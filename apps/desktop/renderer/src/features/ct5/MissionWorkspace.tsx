import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  BEHAVIOR_TENDENCIES,
  DECISION_AUTHORITY_PRESETS,
  FINDING_DISPOSITIONS,
  RESOURCE_STRATEGIES,
  WAKE_POLICY_MODES,
} from "@nexuscore/contracts";
import type {
  BehaviorTendency,
  Decision,
  DecisionAuthorityPreset,
  DecisionRespondBody,
  DecisionStatus,
  DisposeReviewFindingBody,
  Mission,
  MissionBudgetView,
  MissionDetail,
  MissionEvent,
  MissionInsights,
  MissionStatus,
  ResourceStrategy,
  ReviewFinding,
  ReviewRun,
  WakePolicyMode,
} from "@nexuscore/contracts";
import { ct5Api, ct5ErrorMessage, type MissionAction } from "./api.js";
import {
  DISPOSITION_ACTIONS,
  behaviorTendencyLabel,
  budgetAvailableLabel,
  budgetHardLabel,
  buildMissionBody,
  decisionAuthorityLabel,
  decisionKindLabel,
  decisionReversibilityLabel,
  decisionStatusLabel,
  describeBudget,
  dispositionLabel,
  formatTime,
  formatTokenCount,
  missionActionLabel,
  missionStatusLabel,
  resourceStrategyHint,
  resourceStrategyLabel,
  reviewRunStatusLabel,
  reviewSeverityLabel,
  summarizeJson,
  wakeModeLabel,
} from "./logic.js";

/** 评审结论处置（与 contracts FINDING_DISPOSITIONS 对齐）。 */
type FindingDisposition = (typeof FINDING_DISPOSITIONS)[number];

export interface MissionWorkspaceProps {
  readonly focusMissionId?: string | null;
  readonly onToast?: (kind: "success" | "error" | "info" | "warning", message: string) => void;
}

type ToastKind = "success" | "error" | "info" | "warning";

interface NoticeState {
  readonly kind: ToastKind;
  readonly message: string;
}

const EVENT_DISPLAY_LIMIT = 50;
const EVENT_FETCH_LIMIT = 200;

interface CreateFormState {
  readonly title: string;
  readonly purpose: string;
  readonly objective: string;
  readonly intervalSeconds: string;
  readonly wakeMode: WakePolicyMode;
  readonly decisionAuthority: DecisionAuthorityPreset;
  readonly behaviorTendency: BehaviorTendency;
  readonly resourceStrategy: ResourceStrategy;
}

const EMPTY_CREATE_FORM: CreateFormState = {
  title: "",
  purpose: "",
  objective: "",
  intervalSeconds: "3600",
  wakeMode: "agent_decides",
  // D-035：默认取保守档位（只提提案 / 关键动作需审批）
  decisionAuthority: "strict_supervision",
  behaviorTendency: "independent_partner",
  resourceStrategy: "lean",
};

function missionTone(status: MissionStatus): "ok" | "warn" | "muted" | "bad" {
  switch (status) {
    case "running":
    case "completed":
      return "ok";
    case "sleeping":
    case "waiting_approval":
    case "recovering":
    case "paused":
      return "warn";
    case "budget_blocked":
      return "bad";
    case "draft":
    case "archived":
      return "muted";
    default:
      return "warn";
  }
}

function decisionTone(status: DecisionStatus): "ok" | "warn" | "muted" | "bad" {
  switch (status) {
    case "approved":
    case "executed":
      return "ok";
    case "pending":
    case "proposed":
    case "deferred":
      return "warn";
    case "rejected":
    case "expired":
      return "bad";
    default:
      return "muted";
  }
}

function reviewRunTone(status: ReviewRun["status"]): "ok" | "warn" | "muted" | "bad" {
  switch (status) {
    case "completed":
      return "ok";
    case "pending":
    case "running":
      return "warn";
    case "failed":
      return "bad";
    default:
      return "muted";
  }
}

function findingTone(severity: ReviewFinding["severity"]): "ok" | "warn" | "muted" | "bad" {
  switch (severity) {
    case "critical":
    case "high":
      return "bad";
    case "medium":
      return "warn";
    default:
      return "muted";
  }
}

const COMPLETION_ON_TARGET: Record<string, string> = {
  maintain: "维持达标状态",
  expand_or_complete: "扩展或完成",
  complete: "完成",
};
const COMPLETION_ON_BEHIND: Record<string, string> = {
  replan: "重新规划",
  request_budget: "申请预算",
  report: "汇报",
};
const COMPLETION_ON_DEADLINE: Record<string, string> = {
  report: "汇报",
  request_extension: "申请延期",
};

function completionPolicyText(policy: MissionDetail["mission"]["contract"]["completion_policy"]): string {
  const onTarget = COMPLETION_ON_TARGET[policy.on_target] ?? policy.on_target;
  const onBehind = COMPLETION_ON_BEHIND[policy.on_behind] ?? policy.on_behind;
  const onDeadline = COMPLETION_ON_DEADLINE[policy.on_deadline] ?? policy.on_deadline;
  return `达标：${onTarget} · 落后：${onBehind} · 到期：${onDeadline}`;
}

/**
 * CT5 使命工作空间：左列使命列表 + 新建表单；右列选中使命详情
 * （契约 / 洞察 / 预算 / 周期事件 / 决策中心 / 独立审查）。
 * 所有加载互相独立：单个接口失败只影响对应卡片，不阻塞其它卡片。
 */
export function MissionWorkspace({ focusMissionId, onToast }: MissionWorkspaceProps) {
  // ---- 使命列表 ----
  const [missions, setMissions] = useState<readonly Mission[]>([]);
  const [missionsLoading, setMissionsLoading] = useState(true);
  const [missionsError, setMissionsError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(selectedId);
  selectedIdRef.current = selectedId;

  const focusRef = useRef<string | null>(focusMissionId ?? null);
  focusRef.current = focusMissionId ?? null;

  const [notice, setNotice] = useState<NoticeState | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const notify = useCallback(
    (kind: ToastKind, message: string): void => {
      if (mountedRef.current) setNotice({ kind, message });
      if (onToast !== undefined) onToast(kind, message);
    },
    [onToast],
  );

  const loadMissions = useCallback(async (preferId?: string): Promise<void> => {
    setMissionsLoading(true);
    setMissionsError(null);
    try {
      const list = await ct5Api.listMissions();
      if (!mountedRef.current) return;
      setMissions(list);
      setSelectedId((previous) => {
        if (preferId !== undefined && preferId.length > 0) return preferId;
        if (previous !== null && previous.length > 0) return previous;
        const focus = focusRef.current;
        if (focus !== null && focus.length > 0) return focus;
        return list[0]?.id ?? null;
      });
    } catch (cause) {
      if (mountedRef.current) setMissionsError(ct5ErrorMessage(cause));
    } finally {
      if (mountedRef.current) setMissionsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadMissions();
  }, [loadMissions]);

  // 通知跳转：focusMissionId 变化时切换选中使命
  useEffect(() => {
    const id = focusMissionId ?? null;
    if (id !== null && id.length > 0) setSelectedId(id);
  }, [focusMissionId]);

  // ---- 新建表单 ----
  const [showCreate, setShowCreate] = useState(false);
  const [createForm, setCreateForm] = useState<CreateFormState>(EMPTY_CREATE_FORM);
  const [createErrors, setCreateErrors] = useState<readonly string[]>([]);
  const [creating, setCreating] = useState(false);

  const patchCreateForm = (patch: Partial<CreateFormState>): void => {
    setCreateForm((previous) => ({ ...previous, ...patch }));
  };

  const handleCreate = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (creating) return;
    setCreateErrors([]);
    const built = buildMissionBody(createForm);
    if (!built.ok) {
      setCreateErrors(built.errors);
      return;
    }
    setCreating(true);
    try {
      const created = await ct5Api.createMission(built.body);
      if (!mountedRef.current) return;
      notify("success", `已创建使命「${created.mission.title}」`);
      setShowCreate(false);
      setCreateForm(EMPTY_CREATE_FORM);
      await loadMissions(created.mission.id);
    } catch (cause) {
      if (mountedRef.current) setCreateErrors([ct5ErrorMessage(cause)]);
    } finally {
      if (mountedRef.current) setCreating(false);
    }
  };

  // ---- 使命详情（六个接口互相独立） ----
  const [detailNonce, setDetailNonce] = useState(0);
  const detailGenRef = useRef(0);
  const [detail, setDetail] = useState<MissionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [events, setEvents] = useState<readonly MissionEvent[]>([]);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [budget, setBudget] = useState<MissionBudgetView | null>(null);
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [decisions, setDecisions] = useState<readonly Decision[]>([]);
  const [decisionsError, setDecisionsError] = useState<string | null>(null);
  const [insights, setInsights] = useState<MissionInsights | null>(null);
  const [insightsError, setInsightsError] = useState<string | null>(null);
  const [runs, setRuns] = useState<readonly ReviewRun[]>([]);
  const [reviewsError, setReviewsError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    const id = selectedId;
    const generation = ++detailGenRef.current;
    if (id === null) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      setEvents([]);
      setEventsError(null);
      setEventsLoading(false);
      setBudget(null);
      setBudgetError(null);
      setDecisions([]);
      setDecisionsError(null);
      setInsights(null);
      setInsightsError(null);
      setRuns([]);
      setReviewsError(null);
      return;
    }
    let alive = true;
    const current = (): boolean => alive && detailGenRef.current === generation;

    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    setEvents([]);
    setEventsError(null);
    setEventsLoading(true);
    setBudget(null);
    setBudgetError(null);
    setDecisions([]);
    setDecisionsError(null);
    setInsights(null);
    setInsightsError(null);
    setRuns([]);
    setReviewsError(null);
    setActionError(null);
    setDecisionError(null);
    setConditionDraft({});
    setSelectedRunId(null);
    setFindings([]);
    setFindingsError(null);
    setFindingsLoading(false);
    setReviewNotice(null);
    setReviewActionError(null);

    void ct5Api
      .getMission(id)
      .then((next) => {
        if (!current()) return;
        setDetail(next);
        setDetailLoading(false);
      })
      .catch((cause: unknown) => {
        if (!current()) return;
        setDetailError(ct5ErrorMessage(cause));
        setDetailLoading(false);
      });

    void ct5Api
      .missionEvents(id, 0, EVENT_FETCH_LIMIT)
      .then((page) => {
        if (!current()) return;
        const latest = [...page.events]
          .sort((a, b) => b.seq - a.seq)
          .slice(0, EVENT_DISPLAY_LIMIT);
        setEvents(latest);
        setEventsLoading(false);
      })
      .catch((cause: unknown) => {
        if (!current()) return;
        setEventsError(ct5ErrorMessage(cause));
        setEventsLoading(false);
      });

    void ct5Api
      .missionBudget(id)
      .then((next) => {
        if (!current()) return;
        setBudget(next);
      })
      .catch((cause: unknown) => {
        if (!current()) return;
        setBudgetError(ct5ErrorMessage(cause));
      });

    void ct5Api
      .listDecisions(id)
      .then((next) => {
        if (!current()) return;
        setDecisions(next);
      })
      .catch((cause: unknown) => {
        if (!current()) return;
        setDecisionsError(ct5ErrorMessage(cause));
      });

    void ct5Api
      .missionFreshEyes(id)
      .then((next) => {
        if (!current()) return;
        setRuns(next);
      })
      .catch((cause: unknown) => {
        if (!current()) return;
        setReviewsError(ct5ErrorMessage(cause));
      });

    void ct5Api
      .missionInsights(id)
      .then((next) => {
        if (!current()) return;
        setInsights(next);
      })
      .catch((cause: unknown) => {
        if (!current()) return;
        setInsightsError(ct5ErrorMessage(cause));
      });

    return () => {
      alive = false;
    };
  }, [selectedId, detailNonce]);

  // ---- 使命动作 ----
  const handleAction = async (action: MissionAction): Promise<void> => {
    const missionId = selectedId;
    if (missionId === null || actionBusy !== null) return;
    const label = missionActionLabel(action);
    if (action === "stop") {
      const confirmed =
        typeof window !== "undefined" && typeof window.confirm === "function"
          ? window.confirm(`确定要「${label}」该使命吗？停止并归档后将不再自动唤醒。`)
          : true;
      if (!confirmed) return;
    }
    setActionBusy(action);
    setActionError(null);
    try {
      await ct5Api.missionAction(
        missionId,
        action,
        action === "stop" ? { reason: "用户在工作空间手动停止并归档" } : undefined,
      );
      if (selectedIdRef.current !== missionId) return;
      notify("success", `使命已${label}`);
      setDetailNonce((n) => n + 1);
      void loadMissions();
    } catch (cause) {
      const message = ct5ErrorMessage(cause);
      if (selectedIdRef.current === missionId) setActionError(message);
      notify("error", message);
    } finally {
      if (mountedRef.current) setActionBusy(null);
    }
  };

  // ---- 决策中心 ----
  const [conditionDraft, setConditionDraft] = useState<Record<string, string>>({});
  const [respondingId, setRespondingId] = useState<string | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);

  const handleRespondDecision = async (
    decision: Decision,
    response: "approve" | "reject" | "defer",
  ): Promise<void> => {
    const missionId = selectedId;
    if (missionId === null || respondingId !== null) return;
    setRespondingId(decision.id);
    setDecisionError(null);
    const conditions = (conditionDraft[decision.id] ?? "").trim();
    const body: DecisionRespondBody = { response };
    if (response === "reject" && conditions.length > 0) body.conditions = conditions;
    try {
      const updated = await ct5Api.respondDecision(missionId, decision.id, body);
      if (selectedIdRef.current !== missionId) return;
      setDecisions((previous) => previous.map((item) => (item.id === updated.id ? updated : item)));
      notify("success", `决策「${decision.title}」已${decisionStatusLabel(updated.status)}`);
      try {
        const nextInsights = await ct5Api.missionInsights(missionId);
        if (selectedIdRef.current === missionId) setInsights(nextInsights);
      } catch {
        /* 洞察刷新失败不阻塞决策结果展示 */
      }
    } catch (cause) {
      const message = ct5ErrorMessage(cause);
      if (selectedIdRef.current === missionId) setDecisionError(message);
      notify("error", message);
    } finally {
      if (mountedRef.current) setRespondingId(null);
    }
  };

  // ---- 独立审查与处置 ----
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const selectedRunIdRef = useRef<string | null>(selectedRunId);
  selectedRunIdRef.current = selectedRunId;

  const [findingsNonce, setFindingsNonce] = useState(0);
  const [findings, setFindings] = useState<readonly ReviewFinding[]>([]);
  const [findingsLoading, setFindingsLoading] = useState(false);
  const [findingsError, setFindingsError] = useState<string | null>(null);
  const [dispositionDraft, setDispositionDraft] = useState<Record<string, FindingDisposition>>({});
  const [reasonDraft, setReasonDraft] = useState<Record<string, string>>({});
  const [sedimentDraft, setSedimentDraft] = useState<Record<string, boolean>>({});
  const [disposingId, setDisposingId] = useState<string | null>(null);
  const [reviewActionError, setReviewActionError] = useState<string | null>(null);
  const [reviewNotice, setReviewNotice] = useState<string | null>(null);

  useEffect(() => {
    const missionId = selectedId;
    const runId = selectedRunId;
    if (missionId === null || runId === null) {
      setFindings([]);
      setFindingsError(null);
      setFindingsLoading(false);
      return;
    }
    let alive = true;
    setFindingsLoading(true);
    setFindingsError(null);
    setFindings([]);
    setDispositionDraft({});
    setReasonDraft({});
    setSedimentDraft({});
    setReviewActionError(null);
    setReviewNotice(null);
    void ct5Api
      .reviewFindings(missionId, runId)
      .then((next) => {
        if (!alive) return;
        setFindings(next);
        setFindingsLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setFindingsError(ct5ErrorMessage(cause));
        setFindingsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [selectedId, selectedRunId, findingsNonce]);

  const handleDispose = async (finding: ReviewFinding): Promise<void> => {
    const missionId = selectedId;
    const runId = selectedRunId;
    if (missionId === null || runId === null || disposingId !== null) return;
    const disposition: FindingDisposition =
      dispositionDraft[finding.id] ?? (finding.disposition === "unreviewed" ? "adopt" : finding.disposition);
    const reason = (reasonDraft[finding.id] ?? "").trim();
    const sediment = sedimentDraft[finding.id] === true;
    setDisposingId(finding.id);
    setReviewActionError(null);
    setReviewNotice(null);
    try {
      const body: DisposeReviewFindingBody = { disposition, sediment_to_memory: sediment };
      if (reason.length > 0) body.disposition_reason = reason;
      const result = await ct5Api.disposeFinding(missionId, runId, finding.id, body);
      if (selectedIdRef.current !== missionId || selectedRunIdRef.current !== runId) return;
      setFindings((previous) =>
        previous.map((item) => (item.id === result.finding.id ? result.finding : item)),
      );
      const message =
        result.memory_entry !== null
          ? `已处置「${result.finding.title}」并沉淀到记忆（${result.memory_entry.id}）`
          : `已处置「${result.finding.title}」`;
      setReviewNotice(message);
      notify("success", message);
    } catch (cause) {
      const message = ct5ErrorMessage(cause);
      setReviewActionError(message);
      notify("error", message);
    } finally {
      if (mountedRef.current) setDisposingId(null);
    }
  };

  // ---- 派生展示值 ----
  const budgetDescription = budget !== null ? describeBudget(budget) : null;
  const pendingDecisionCount = decisions.filter((item) => item.status === "pending").length;
  const mission = detail?.mission ?? null;
  const contract = mission?.contract ?? null;

  return (
    <div className="ct5-workspace ct5-mission-ws" data-testid="ct5-mission-workspace">
      <header className="ct5-ws-header">
        <div className="ct5-ws-header-main">
          <h1 className="ct5-ws-title">使命工作空间</h1>
          <p className="ct5-ws-subtitle">
            持续思考模式：自主唤醒、动态策略循环、独立审查与异步决策审批（与普通会话分离）。
          </p>
        </div>
        <div className="ct5-ws-header-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              setShowCreate((open) => !open);
              setCreateErrors([]);
            }}
          >
            {showCreate ? "收起新建表单" : "新建使命"}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={missionsLoading}
            onClick={() => void loadMissions()}
          >
            刷新列表
          </button>
        </div>
      </header>

      {notice !== null && (
        <div className={`ct5-notice ct5-notice-${notice.kind}`} role="status">
          <span>{notice.message}</span>
          <button
            type="button"
            className="ct5-notice-close"
            aria-label="关闭提示"
            onClick={() => setNotice(null)}
          >
            ×
          </button>
        </div>
      )}

      <div className="ct5-mission-grid">
        <aside className="ct5-col-left">
          {showCreate && (
            <form className="ct5-card ct5-form" onSubmit={(event) => void handleCreate(event)}>
              <div className="ct5-card-head">
                <h2 className="ct5-card-title">新建使命</h2>
              </div>
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-mission-title">
                  标题
                </label>
                <input
                  id="ct5-mission-title"
                  className="text-input"
                  value={createForm.title}
                  maxLength={200}
                  placeholder="例如：每周竞品简报"
                  onChange={(event) => patchCreateForm({ title: event.target.value })}
                />
              </div>
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-mission-purpose">
                  使命目的
                </label>
                <textarea
                  id="ct5-mission-purpose"
                  className="ct5-textarea"
                  rows={2}
                  value={createForm.purpose}
                  placeholder="为什么做这件事"
                  onChange={(event) => patchCreateForm({ purpose: event.target.value })}
                />
              </div>
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-mission-objective">
                  使命目标
                </label>
                <textarea
                  id="ct5-mission-objective"
                  className="ct5-textarea"
                  rows={2}
                  value={createForm.objective}
                  placeholder="可验证的预期结果"
                  onChange={(event) => patchCreateForm({ objective: event.target.value })}
                />
              </div>
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-mission-wake-mode">
                  唤醒模式
                </label>
                <select
                  id="ct5-mission-wake-mode"
                  className="select"
                  value={createForm.wakeMode}
                  onChange={(event) =>
                    patchCreateForm({ wakeMode: event.target.value as WakePolicyMode })
                  }
                >
                  {WAKE_POLICY_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {wakeModeLabel(mode)}
                    </option>
                  ))}
                </select>
              </div>
              {createForm.wakeMode === "interval" && (
                <div className="ct5-field">
                  <label className="field-label" htmlFor="ct5-mission-interval">
                    唤醒间隔（秒）
                  </label>
                  <input
                    id="ct5-mission-interval"
                    className="text-input"
                    inputMode="numeric"
                    value={createForm.intervalSeconds}
                    placeholder="例如 3600"
                    onChange={(event) => patchCreateForm({ intervalSeconds: event.target.value })}
                  />
                </div>
              )}
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-mission-authority">
                  决策权限
                </label>
                <select
                  id="ct5-mission-authority"
                  className="select"
                  value={createForm.decisionAuthority}
                  onChange={(event) =>
                    patchCreateForm({
                      decisionAuthority: event.target.value as DecisionAuthorityPreset,
                    })
                  }
                >
                  {DECISION_AUTHORITY_PRESETS.map((preset) => (
                    <option key={preset} value={preset}>
                      {decisionAuthorityLabel(preset)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-mission-tendency">
                  行为倾向
                </label>
                <select
                  id="ct5-mission-tendency"
                  className="select"
                  value={createForm.behaviorTendency}
                  onChange={(event) =>
                    patchCreateForm({ behaviorTendency: event.target.value as BehaviorTendency })
                  }
                >
                  {BEHAVIOR_TENDENCIES.map((tendency) => (
                    <option key={tendency} value={tendency}>
                      {behaviorTendencyLabel(tendency)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="ct5-field">
                <label className="field-label" htmlFor="ct5-mission-resource">
                  资源策略
                </label>
                <select
                  id="ct5-mission-resource"
                  className="select"
                  value={createForm.resourceStrategy}
                  onChange={(event) =>
                    patchCreateForm({ resourceStrategy: event.target.value as ResourceStrategy })
                  }
                >
                  {RESOURCE_STRATEGIES.map((strategy) => (
                    <option key={strategy} value={strategy}>
                      {resourceStrategyLabel(strategy)}
                    </option>
                  ))}
                </select>
                <p className="ct5-hint">{resourceStrategyHint(createForm.resourceStrategy)}</p>
              </div>
              {createErrors.length > 0 && (
                <div className="ct5-error-block" role="alert">
                  {createErrors.map((message, index) => (
                    <p key={`${index}-${message}`}>{message}</p>
                  ))}
                </div>
              )}
              <div className="ct5-form-actions">
                <button type="submit" className="btn btn-primary btn-sm" disabled={creating}>
                  {creating ? "创建中…" : "创建使命"}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={creating}
                  onClick={() => {
                    setShowCreate(false);
                    setCreateErrors([]);
                  }}
                >
                  取消
                </button>
              </div>
            </form>
          )}

          <section className="ct5-card">
            <div className="ct5-card-head">
              <h2 className="ct5-card-title">使命列表</h2>
              <span className="ct5-muted">{missions.length} 个</span>
            </div>
            {missionsError !== null && (
              <div className="ct5-error-block" role="alert">
                <p>{missionsError}</p>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void loadMissions()}
                >
                  重试
                </button>
              </div>
            )}
            {missionsLoading && missions.length === 0 ? (
              <p className="ct5-muted">加载中…</p>
            ) : missions.length === 0 ? (
              <p className="ct5-muted">暂无使命。点击「新建使命」创建第一个使命。</p>
            ) : (
              <ul className="ct5-list">
                {missions.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className={`ct5-mission-item${item.id === selectedId ? " is-active" : ""}`}
                      onClick={() => setSelectedId(item.id)}
                    >
                      <span className="ct5-mission-item-top">
                        <span className={`ct5-badge ct5-badge-${missionTone(item.status)}`}>
                          {missionStatusLabel(item.status)}
                        </span>
                        <span className="ct5-mono ct5-mission-item-id">{item.id}</span>
                      </span>
                      <span className="ct5-mission-item-title">{item.title}</span>
                      <span className="ct5-muted ct5-small">
                        下次唤醒：{formatTime(item.next_wake_at)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>

        <div className="ct5-col-right">
          {selectedId === null ? (
            <div className="ct5-card ct5-empty">
              <p>请选择左侧使命查看详情，或新建一个使命。</p>
            </div>
          ) : detailLoading && detail === null ? (
            <div className="ct5-card ct5-empty" role="status">
              <span className="spinner spinner-sm" aria-hidden="true" />
              <p>正在加载使命详情…</p>
            </div>
          ) : detailError !== null && detail === null ? (
            <div className="ct5-card ct5-empty" role="alert">
              <p className="ct5-error">{detailError}</p>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setDetailNonce((n) => n + 1)}
              >
                重试
              </button>
            </div>
          ) : mission === null || contract === null || detail === null ? (
            <div className="ct5-card ct5-empty">
              <p className="ct5-muted">未找到该使命。</p>
            </div>
          ) : (
            <>
              {/* 头部 */}
              <section className="ct5-card">
                <div className="ct5-card-head">
                  <div className="ct5-title-row">
                    <h2 className="ct5-mission-title">{mission.title}</h2>
                    <span className={`ct5-badge ct5-badge-${missionTone(mission.status)}`}>
                      {missionStatusLabel(mission.status)}
                    </span>
                    <span className="ct5-tag">契约 v{mission.current_version}</span>
                  </div>
                  <div className="ct5-actions">
                    {mission.status === "draft" && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={actionBusy !== null}
                        onClick={() => void handleAction("start")}
                      >
                        启动
                      </button>
                    )}
                    {(mission.status === "ready" || mission.status === "sleeping") && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={actionBusy !== null}
                        onClick={() => void handleAction("wake")}
                      >
                        唤醒
                      </button>
                    )}
                    {mission.status === "running" && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={actionBusy !== null}
                        onClick={() => void handleAction("pause")}
                      >
                        暂停
                      </button>
                    )}
                    {mission.status === "paused" && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={actionBusy !== null}
                        onClick={() => void handleAction("resume")}
                      >
                        恢复
                      </button>
                    )}
                    {mission.status !== "archived" && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm ct5-btn-danger"
                        disabled={actionBusy !== null}
                        onClick={() => void handleAction("stop")}
                      >
                        停止并归档
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={detailLoading}
                      onClick={() => setDetailNonce((n) => n + 1)}
                    >
                      刷新
                    </button>
                  </div>
                </div>
                <p className="ct5-muted ct5-meta-line">
                  下次唤醒：{formatTime(mission.next_wake_at)} · 创建：{formatTime(mission.created_at)}{" "}
                  · 更新：{formatTime(mission.updated_at)}
                </p>
                {actionError !== null && (
                  <p className="ct5-error" role="alert">
                    {actionError}
                  </p>
                )}
              </section>

              {/* 契约卡 */}
              <section className="ct5-card">
                <h3 className="ct5-card-title">使命契约</h3>
                <dl className="ct5-kv">
                  <div>
                    <dt>目的</dt>
                    <dd>{contract.purpose}</dd>
                  </div>
                  <div>
                    <dt>目标</dt>
                    <dd>{contract.objective}</dd>
                  </div>
                  <div>
                    <dt>范围</dt>
                    <dd>{contract.scope.length > 0 ? contract.scope.join("、") : "—"}</dd>
                  </div>
                  <div>
                    <dt>非目标</dt>
                    <dd>{contract.non_goals.length > 0 ? contract.non_goals.join("、") : "—"}</dd>
                  </div>
                  <div>
                    <dt>完成策略</dt>
                    <dd>{completionPolicyText(contract.completion_policy)}</dd>
                  </div>
                  <div>
                    <dt>决策权限</dt>
                    <dd>{decisionAuthorityLabel(contract.decision_authority)}</dd>
                  </div>
                  <div>
                    <dt>行为倾向</dt>
                    <dd>{behaviorTendencyLabel(contract.behavior_tendency)}</dd>
                  </div>
                  <div>
                    <dt>资源策略</dt>
                    <dd>
                      {resourceStrategyLabel(contract.resource_strategy)}（
                      {resourceStrategyHint(contract.resource_strategy)}）
                    </dd>
                  </div>
                  <div>
                    <dt>唤醒策略</dt>
                    <dd>
                      {wakeModeLabel(contract.wake_policy.mode)} · 最小冷却{" "}
                      {contract.wake_policy.min_cooldown_seconds} 秒 · 最长{" "}
                      {contract.wake_policy.max_next_wake_days} 天 ·{" "}
                      {contract.wake_policy.timezone}
                      {contract.wake_policy.interval_seconds !== null
                        ? ` · 定频间隔 ${contract.wake_policy.interval_seconds} 秒`
                        : ""}
                    </dd>
                  </div>
                </dl>
              </section>

              {/* 洞察 / 进度卡 */}
              <section className="ct5-card">
                <div className="ct5-card-head">
                  <h3 className="ct5-card-title">洞察与进度</h3>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setDetailNonce((n) => n + 1)}
                  >
                    刷新
                  </button>
                </div>
                {insightsError !== null ? (
                  <p className="ct5-error">{insightsError}</p>
                ) : insights === null ? (
                  <p className="ct5-muted">加载中…</p>
                ) : (
                  <>
                    <div className="ct5-stat-grid">
                      <div className="ct5-stat">
                        <span>周期总数</span>
                        <strong>{insights.cycles.total}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>周期完成</span>
                        <strong>{insights.cycles.completed}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>周期失败</span>
                        <strong>{insights.cycles.failed}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>周期运行中</span>
                        <strong>{insights.cycles.running}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>任务总数</span>
                        <strong>{insights.tasks.total}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>任务成功</span>
                        <strong>{insights.tasks.succeeded}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>任务失败</span>
                        <strong>{insights.tasks.failed}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>待处理决策</span>
                        <strong>{insights.pending_decisions_count}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>记忆条目</span>
                        <strong>{insights.memory_entries_count}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>审查运行 / 发现</span>
                        <strong>
                          {insights.review_runs_count} / {insights.review_findings_count}
                        </strong>
                      </div>
                    </div>
                    <p className="ct5-note">
                      最近周期摘要：{insights.last_cycle_summary ?? "暂无周期摘要"}
                    </p>
                  </>
                )}
              </section>

              {/* 预算卡 */}
              <section className="ct5-card">
                <h3 className="ct5-card-title">预算与额度</h3>
                {budgetError !== null ? (
                  <p className="ct5-error">{budgetError}</p>
                ) : budget === null || budgetDescription === null ? (
                  <p className="ct5-muted">加载中…</p>
                ) : (
                  <>
                    <div className="ct5-stat-grid">
                      <div className="ct5-stat">
                        <span>资源策略</span>
                        <strong>{resourceStrategyLabel(budget.strategy)}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>已用</span>
                        <strong>{formatTokenCount(budgetDescription.used)}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>预留</span>
                        <strong>{formatTokenCount(budgetDescription.reserved)}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>可用</span>
                        <strong>{budgetAvailableLabel(budgetDescription)}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>硬上限</span>
                        <strong>{budgetHardLabel(budgetDescription)}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>未知估算</span>
                        <strong>{formatTokenCount(budgetDescription.unknown)}</strong>
                      </div>
                      <div className="ct5-stat">
                        <span>用户批准增额</span>
                        <strong>{formatTokenCount(budgetDescription.granted)}</strong>
                      </div>
                    </div>
                    <div className="ct5-tag-row">
                      {budgetDescription.sourceLabels.map((label) => (
                        <span key={label} className="ct5-tag">
                          {label}
                        </span>
                      ))}
                      {budgetDescription.flags.map((flag) => (
                        <span key={flag} className="ct5-tag ct5-tag-warn">
                          {flag}
                        </span>
                      ))}
                    </div>
                    {budget.soft_limit_reached && (
                      <p className="ct5-warn-text">已触及软提醒阈值（硬上限的 80%）。</p>
                    )}
                    {budget.hard_limit_reached && (
                      <p className="ct5-error">
                        已达到硬上限：新的工作会暂停，需用户在决策中心决定追加预算。
                      </p>
                    )}
                  </>
                )}
              </section>

              {/* 周期 / 事件 */}
              <section className="ct5-card">
                <div className="ct5-card-head">
                  <h3 className="ct5-card-title">周期与事件</h3>
                  <span className="ct5-muted">
                    最新 {events.length} 条（最多 {EVENT_DISPLAY_LIMIT} 条，倒序）
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={eventsLoading}
                    onClick={() => setDetailNonce((n) => n + 1)}
                  >
                    刷新
                  </button>
                </div>
                {detail.latest_cycle !== null && (
                  <p className="ct5-note">
                    最近周期 #{detail.latest_cycle.cycle_no}（
                    {detail.latest_cycle.status}）：
                    {detail.latest_cycle.summary ?? "暂无周期摘要"}
                  </p>
                )}
                {eventsError !== null ? (
                  <p className="ct5-error">{eventsError}</p>
                ) : eventsLoading ? (
                  <p className="ct5-muted">加载中…</p>
                ) : events.length === 0 ? (
                  <p className="ct5-muted">暂无事件。</p>
                ) : (
                  <ul className="ct5-list ct5-event-list">
                    {events.map((event) => (
                      <li key={event.id} className="ct5-event-row">
                        <span className="ct5-mono">#{event.seq}</span>
                        <span className="ct5-tag">{event.type}</span>
                        <span className="ct5-muted ct5-small">{formatTime(event.created_at)}</span>
                        <span className="ct5-event-data">{summarizeJson(event.data, 140)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* 决策中心 */}
              <section className="ct5-card">
                <div className="ct5-card-head">
                  <h3 className="ct5-card-title">决策中心</h3>
                  <span className="ct5-muted">
                    待处理 {pendingDecisionCount} 条 / 共 {decisions.length} 条
                  </span>
                </div>
                {decisionError !== null && (
                  <p className="ct5-error" role="alert">
                    {decisionError}
                  </p>
                )}
                {decisionsError !== null ? (
                  <p className="ct5-error">{decisionsError}</p>
                ) : decisions.length === 0 ? (
                  <p className="ct5-muted">暂无决策请求。</p>
                ) : (
                  <ul className="ct5-list">
                    {decisions.map((decision) => {
                      const pending = decision.status === "pending";
                      return (
                        <li
                          key={decision.id}
                          className={`ct5-subcard${pending ? " is-pending" : ""}`}
                        >
                          <div className="ct5-title-row">
                            <strong>{decision.title}</strong>
                            <span className="ct5-tag">{decisionKindLabel(decision.kind)}</span>
                            <span className={`ct5-badge ct5-badge-${decisionTone(decision.status)}`}>
                              {decisionStatusLabel(decision.status)}
                            </span>
                            <span className="ct5-tag">v{decision.version}</span>
                          </div>
                          {decision.background.length > 0 && (
                            <p className="ct5-text">{decision.background}</p>
                          )}
                          {decision.why_now.length > 0 && (
                            <p className="ct5-note">为何现在：{decision.why_now}</p>
                          )}
                          <div className="ct5-meta-row">
                            <span>
                              可逆性：{decisionReversibilityLabel(decision.reversibility)}
                            </span>
                            <span>
                              成本影响：
                              {decision.cost_impact_tokens === null
                                ? "—"
                                : `${formatTokenCount(decision.cost_impact_tokens)} token`}
                            </span>
                            {decision.expires_at !== null && (
                              <span>过期时间：{formatTime(decision.expires_at)}</span>
                            )}
                          </div>
                          {decision.options.length > 0 && (
                            <ul className="ct5-option-list">
                              {decision.options.map((option) => (
                                <li key={option.id}>
                                  <strong>{option.label}</strong>
                                  {option.id === decision.recommended_option_id && (
                                    <span className="ct5-tag ct5-tag-accent">推荐</span>
                                  )}
                                  {option.description.length > 0 && (
                                    <span className="ct5-muted">：{option.description}</span>
                                  )}
                                  {option.estimated_impact !== null && (
                                    <span className="ct5-muted">
                                      （影响：{option.estimated_impact}）
                                    </span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                          {decision.risks.length > 0 && (
                            <p className="ct5-note">风险：{decision.risks.join("；")}</p>
                          )}
                          {pending ? (
                            <div className="ct5-decision-actions">
                              <input
                                className="text-input text-input-sm ct5-grow"
                                placeholder="可选：拒绝/批准条件（conditions）"
                                value={conditionDraft[decision.id] ?? ""}
                                onChange={(event) =>
                                  setConditionDraft((previous) => ({
                                    ...previous,
                                    [decision.id]: event.target.value,
                                  }))
                                }
                              />
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={respondingId !== null}
                                onClick={() => void handleRespondDecision(decision, "approve")}
                              >
                                批准
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={respondingId !== null}
                                onClick={() => void handleRespondDecision(decision, "reject")}
                              >
                                拒绝
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={respondingId !== null}
                                onClick={() => void handleRespondDecision(decision, "defer")}
                              >
                                暂缓
                              </button>
                            </div>
                          ) : (
                            <p className="ct5-muted ct5-small">
                              已解决（{decisionStatusLabel(decision.status)}
                              {decision.resolved_at !== null
                                ? ` · ${formatTime(decision.resolved_at)}`
                                : ""}
                              ）
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              {/* 独立审查 */}
              <section className="ct5-card">
                <div className="ct5-card-head">
                  <h3 className="ct5-card-title">独立审查（Fresh-Eyes）</h3>
                  <span className="ct5-muted">{runs.length} 次审查</span>
                </div>
                {reviewsError !== null ? (
                  <p className="ct5-error">{reviewsError}</p>
                ) : runs.length === 0 ? (
                  <p className="ct5-muted">暂无审查运行。</p>
                ) : (
                  <div className="ct5-run-list" role="list">
                    {runs.map((run) => (
                      <button
                        key={run.id}
                        type="button"
                        role="listitem"
                        className={`ct5-run-row${selectedRunId === run.id ? " is-active" : ""}`}
                        onClick={() => setSelectedRunId(run.id)}
                      >
                        <span className={`ct5-badge ct5-badge-${reviewRunTone(run.status)}`}>
                          {reviewRunStatusLabel(run.status)}
                        </span>
                        <span className="ct5-mono">{run.harness_id}</span>
                        <span className="ct5-muted ct5-small">{formatTime(run.created_at)}</span>
                        <span className="ct5-run-summary">
                          {run.report_summary ?? "（暂无摘要）"}
                        </span>
                      </button>
                    ))}
                  </div>
                )}

                {selectedRunId !== null && (
                  <div className="ct5-findings">
                    <div className="ct5-card-head">
                      <h4 className="ct5-subtitle">审查发现</h4>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={findingsLoading}
                        onClick={() => setFindingsNonce((n) => n + 1)}
                      >
                        刷新
                      </button>
                    </div>
                    {findingsError !== null ? (
                      <p className="ct5-error">{findingsError}</p>
                    ) : findingsLoading ? (
                      <p className="ct5-muted">加载中…</p>
                    ) : findings.length === 0 ? (
                      <p className="ct5-muted">该次审查没有发现项。</p>
                    ) : (
                      <ul className="ct5-list">
                        {findings.map((finding) => {
                          const disposition =
                            dispositionDraft[finding.id] ??
                            (finding.disposition === "unreviewed"
                              ? "adopt"
                              : finding.disposition);
                          const sediment = sedimentDraft[finding.id] === true;
                          return (
                            <li key={finding.id} className="ct5-subcard">
                              <div className="ct5-title-row">
                                <span className="ct5-mono">#{finding.finding_no}</span>
                                <strong>{finding.title}</strong>
                                <span
                                  className={`ct5-badge ct5-badge-${findingTone(finding.severity)}`}
                                >
                                  {reviewSeverityLabel(finding.severity)}
                                </span>
                                <span className="ct5-tag">{finding.category}</span>
                              </div>
                              <p className="ct5-text">{finding.observation}</p>
                              {finding.suggestion !== null && finding.suggestion.length > 0 && (
                                <p className="ct5-note">建议：{finding.suggestion}</p>
                              )}
                              <p className="ct5-muted ct5-small">
                                当前处置：{dispositionLabel(finding.disposition)}
                              </p>
                              <div className="ct5-dispose-row">
                                <select
                                  className="select ct5-select-sm"
                                  aria-label="处置方式"
                                  value={disposition}
                                  onChange={(event) =>
                                    setDispositionDraft((previous) => ({
                                      ...previous,
                                      [finding.id]: event.target.value as FindingDisposition,
                                    }))
                                  }
                                >
                                  {DISPOSITION_ACTIONS.map((option) => (
                                    <option key={option} value={option}>
                                      {dispositionLabel(option)}
                                    </option>
                                  ))}
                                </select>
                                <input
                                  className="text-input text-input-sm ct5-grow"
                                  placeholder="处置说明（可选）"
                                  value={reasonDraft[finding.id] ?? ""}
                                  onChange={(event) =>
                                    setReasonDraft((previous) => ({
                                      ...previous,
                                      [finding.id]: event.target.value,
                                    }))
                                  }
                                />
                                <label className="ct5-check">
                                  <input
                                    type="checkbox"
                                    checked={sediment}
                                    onChange={(event) =>
                                      setSedimentDraft((previous) => ({
                                        ...previous,
                                        [finding.id]: event.target.checked,
                                      }))
                                    }
                                  />
                                  同时沉淀到记忆
                                </label>
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  disabled={disposingId !== null}
                                  onClick={() => void handleDispose(finding)}
                                >
                                  {disposingId === finding.id
                                    ? "提交中…"
                                    : sediment
                                      ? "处置并沉淀到记忆"
                                      : "提交处置"}
                                </button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    {reviewActionError !== null && (
                      <p className="ct5-error" role="alert">
                        {reviewActionError}
                      </p>
                    )}
                    {reviewNotice !== null && <p className="ct5-success-text">{reviewNotice}</p>}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
