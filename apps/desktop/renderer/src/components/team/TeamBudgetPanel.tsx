import { useEffect, useRef, useState, type FormEvent } from "react";
import type { BudgetReservation, TeamBudgetStatus } from "@nexuscore/contracts";
import { copy } from "../../i18n/index.js";
import { api, toApiError } from "../../lib/api.js";
import { formatRelativeTime } from "../../lib/format.js";
import { budgetRatios, budgetTone, formatTokenCount } from "../../lib/m4Logic.js";
import { shortId } from "../../lib/teamFormat.js";
import type { TeamDetail } from "../../lib/teamState.js";
import type { NexusHook } from "../../lib/useNexus.js";
import { commonText } from "../../i18n/common.js";

/**
 * 团队预算面板（M4-FE-02b）：预算汇总 + 进度条 + 编辑表单 + 成员用量 + 预留/结算记录。
 * 加载用代次号避免切换团队后旧响应写状态。
 */

export interface TeamBudgetPanelProps {
  readonly teamId: string;
  readonly detail: TeamDetail;
  readonly notify: NexusHook["pushToast"];
}

const RESERVATION_LIMIT = 20;

/** 空串表示不设上限（null），否则必须是正整数。 */
function parseCap(raw: string): number | null | "invalid" {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 1) return "invalid";
  return value;
}

/** 未知用量预留：必须正整数且 ≥ 1。 */
function parseReserve(raw: string): number | "invalid" {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 1) return "invalid";
  return value;
}

export function TeamBudgetPanel({ teamId, detail, notify }: TeamBudgetPanelProps) {
  const m4 = copy.team.m4.budget;
  const readOnly = detail.team.status === "archived" || detail.team.status === "completed";

  const [budget, setBudget] = useState<TeamBudgetStatus | null>(null);
  const [reservations, setReservations] = useState<readonly BudgetReservation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const [hardCap, setHardCap] = useState("");
  const [softCap, setSoftCap] = useState("");
  const [unknownReserve, setUnknownReserve] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  /** 请求代次：teamId / 手动刷新变化时使在途响应失效。 */
  const generationRef = useRef(0);

  useEffect(() => {
    const generation = ++generationRef.current;
    let alive = true;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const [nextBudget, nextReservations] = await Promise.all([
          api.getTeamBudget(teamId),
          api.listBudgetReservations(teamId, { limit: RESERVATION_LIMIT }),
        ]);
        if (!alive || generation !== generationRef.current) return;
        setBudget(nextBudget);
        setReservations(nextReservations);
        setHardCap(nextBudget.hard_cap_tokens === null ? "" : String(nextBudget.hard_cap_tokens));
        setSoftCap(nextBudget.soft_cap_tokens === null ? "" : String(nextBudget.soft_cap_tokens));
        setUnknownReserve(String(nextBudget.unknown_reserve_tokens));
        setLoading(false);
      } catch (cause) {
        if (!alive || generation !== generationRef.current) return;
        setError(toApiError(cause).message);
        setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [teamId, refreshNonce]);

  const handleRefreshReservations = async (): Promise<void> => {
    const generation = generationRef.current;
    try {
      const next = await api.listBudgetReservations(teamId, { limit: RESERVATION_LIMIT });
      if (generation !== generationRef.current) return;
      setReservations(next);
    } catch (cause) {
      if (generation !== generationRef.current) return;
      notify({ kind: "error", title: m4.reservationsTitle, message: toApiError(cause).message });
    }
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (saving || readOnly) return;
    const hard = parseCap(hardCap);
    const soft = parseCap(softCap);
    const reserve = parseReserve(unknownReserve);
    if (hard === "invalid" || soft === "invalid" || reserve === "invalid") {
      setFormError(m4.invalid);
      return;
    }
    setFormError(null);
    setSaving(true);
    const generation = generationRef.current;
    try {
      const next = await api.patchTeamBudget(teamId, {
        hard_cap_tokens: hard,
        soft_cap_tokens: soft,
        unknown_reserve_tokens: reserve,
      });
      if (generation !== generationRef.current) return;
      setBudget(next);
      setHardCap(next.hard_cap_tokens === null ? "" : String(next.hard_cap_tokens));
      setSoftCap(next.soft_cap_tokens === null ? "" : String(next.soft_cap_tokens));
      setUnknownReserve(String(next.unknown_reserve_tokens));
      notify({ kind: "success", message: m4.saved });
    } catch (cause) {
      if (generation !== generationRef.current) return;
      const apiError = toApiError(cause);
      notify({ kind: "error", title: m4.title, message: apiError.message, hint: apiError.hint, code: apiError.code });
    } finally {
      if (generation === generationRef.current) setSaving(false);
    }
  };

  if (loading && budget === null) {
    return (
      <div className="team-panel" data-testid="m4-budget-panel">
        <p className="form-note">{m4.loading}</p>
      </div>
    );
  }

  if (error !== null || budget === null) {
    return (
      <div className="team-panel" data-testid="m4-budget-panel">
        <p className="team-error-text">{m4.loadFailed}</p>
        {error !== null && <p className="form-note">{error}</p>}
        <div className="team-form-row">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="m4-budget-retry"
            onClick={() => setRefreshNonce((value) => value + 1)}
          >
            {copy.team.workspace.retry}
          </button>
        </div>
      </div>
    );
  }

  const ratios = budgetRatios(budget);
  const tone = budgetTone(budget);

  return (
    <div className="team-panel m4-budget-panel" data-testid="m4-budget-panel">
      <header className="m4-budget-head">
        <h3 className="field-label">{m4.title}</h3>
        <p className="form-note">{m4.subtitle}</p>
      </header>

      {/* 数值汇总 */}
      <div className="m4-budget-summary" data-testid="m4-budget-summary">
        <span className="m4-budget-cell">
          <span className="m4-budget-cell-label">{m4.hardCap}</span>
          <span className="m4-budget-cell-value">
            {budget.hard_cap_tokens === null ? m4.unlimited : formatTokenCount(budget.hard_cap_tokens)}
          </span>
        </span>
        <span className="m4-budget-cell">
          <span className="m4-budget-cell-label">{m4.softCap}</span>
          <span className="m4-budget-cell-value">
            {budget.soft_cap_tokens === null ? "-" : formatTokenCount(budget.soft_cap_tokens)}
          </span>
        </span>
        <span className="m4-budget-cell">
          <span className="m4-budget-cell-label">{m4.unknownReserve}</span>
          <span className="m4-budget-cell-value">{formatTokenCount(budget.unknown_reserve_tokens)}</span>
        </span>
        <span className="m4-budget-cell">
          <span className="m4-budget-cell-label">{m4.used}</span>
          <span className="m4-budget-cell-value">{formatTokenCount(budget.used_tokens)}</span>
        </span>
        <span className="m4-budget-cell">
          <span className="m4-budget-cell-label">{m4.reserved}</span>
          <span className="m4-budget-cell-value">{formatTokenCount(budget.reserved_tokens)}</span>
        </span>
        <span className="m4-budget-cell">
          <span className="m4-budget-cell-label">{m4.available}</span>
          <span className="m4-budget-cell-value">
            {budget.available_tokens === null ? m4.unlimited : formatTokenCount(budget.available_tokens)}
          </span>
        </span>
      </div>

      {/* 进度条 */}
      <div className={`m4-budget-bar m4-budget-tone-${tone}`} data-testid="m4-budget-bar">
        {ratios.limited ? (
          <>
            <span
              className="m4-budget-bar-used"
              data-testid="m4-budget-bar-used"
              style={{ width: `${ratios.usedRatio * 100}%` }}
            />
            <span
              className="m4-budget-bar-reserved"
              data-testid="m4-budget-bar-reserved"
              style={{ width: `${ratios.reservedRatio * 100}%` }}
            />
            <span className="m4-budget-bar-free" style={{ width: `${ratios.freeRatio * 100}%` }} />
          </>
        ) : (
          <span className="m4-budget-bar-unlimited">{m4.unlimited}</span>
        )}
      </div>

      {budget.hard_limit_reached && (
        <p className="m4-budget-alert m4-budget-alert-hard" data-testid="m4-budget-hard">
          {m4.hardReached}
        </p>
      )}
      {!budget.hard_limit_reached && budget.soft_limit_reached && (
        <p className="m4-budget-alert m4-budget-alert-soft" data-testid="m4-budget-soft">
          {m4.softReached}
        </p>
      )}

      {/* 编辑表单 */}
      <form className="card m4-budget-form" data-testid="m4-budget-form" onSubmit={(event) => void handleSave(event)}>
        <div className="m4-budget-form-row">
          <label className="field">
            <span className="field-label">{m4.hardCap}</span>
            <input
              className="text-input"
              inputMode="numeric"
              autoComplete="off"
              value={hardCap}
              disabled={readOnly || saving}
              onChange={(event) => setHardCap(event.target.value)}
              data-testid="m4-budget-hard-cap"
            />
          </label>
          <label className="field">
            <span className="field-label">{m4.softCap}</span>
            <input
              className="text-input"
              inputMode="numeric"
              autoComplete="off"
              value={softCap}
              disabled={readOnly || saving}
              onChange={(event) => setSoftCap(event.target.value)}
              data-testid="m4-budget-soft-cap"
            />
          </label>
          <label className="field">
            <span className="field-label">{m4.unknownReserve}</span>
            <input
              className="text-input"
              inputMode="numeric"
              autoComplete="off"
              value={unknownReserve}
              disabled={readOnly || saving}
              onChange={(event) => setUnknownReserve(event.target.value)}
              data-testid="m4-budget-unknown-reserve"
            />
          </label>
        </div>

        {formError !== null && (
          <p className="team-error-text" data-testid="m4-budget-form-error">
            {formError}
          </p>
        )}
        {readOnly && <p className="form-note">{m4.readOnlyHint}</p>}

        <div className="team-form-row">
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={readOnly || saving}
            data-testid="m4-budget-save"
          >
            {saving ? m4.saving : m4.save}
          </button>
        </div>
      </form>

      {/* 成员用量 */}
      <section className="card m4-budget-members" data-testid="m4-budget-members">
        <h3 className="field-label">{m4.membersTitle}</h3>
        <div className="m4-budget-member-list">
          {detail.members.map((member) => {
            const usage = budget.members.find((item) => item.member_id === member.id);
            return (
              <div key={member.id} className="m4-budget-member">
                <span className="m4-budget-member-name">{member.name}</span>
                <span className="m4-budget-member-meta">
                  {m4.memberHard}{commonText.colon}
                  {usage === undefined || usage.hard_cap_tokens === null
                    ? m4.memberNotSet
                    : formatTokenCount(usage.hard_cap_tokens)}
                  {" · "}
                  {m4.used} {formatTokenCount(usage?.used_tokens ?? 0)}
                  {" · "}
                  {m4.reserved} {formatTokenCount(usage?.reserved_tokens ?? 0)}
                </span>
              </div>
            );
          })}
        </div>
      </section>

      {/* 预留与结算记录 */}
      <section className="card m4-budget-reservations" data-testid="m4-budget-reservations">
        <div className="m4-budget-records-head">
          <h3 className="field-label">{m4.reservationsTitle}</h3>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            data-testid="m4-budget-reservations-refresh"
            onClick={() => void handleRefreshReservations()}
          >
            {m4.reservationsRefresh}
          </button>
        </div>
        {reservations.length === 0 ? (
          <p className="team-empty">{m4.reservationsEmpty}</p>
        ) : (
          <div className="m4-budget-record-list">
            {reservations.map((record) => (
              <div key={record.id} className="m4-budget-record" data-testid="m4-budget-reservation">
                <span className="team-badge team-badge-muted">{m4.statuses[record.status]}</span>
                <span className="m4-budget-record-meta">
                  {m4.reservationReserved} {formatTokenCount(record.reserved_tokens)}
                  {record.settled_tokens !== null && (
                    <>
                      {" · "}
                      {m4.reservationSettled} {formatTokenCount(record.settled_tokens)}
                    </>
                  )}
                </span>
                <span className="m4-budget-record-id">
                  {shortId(record.task_id ?? record.attempt_id ?? record.turn_id ?? record.id)}
                </span>
                <span className="m4-budget-record-time">{formatRelativeTime(record.created_at)}</span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
