import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  BudgetReservation,
  BudgetReservationStatus,
  Mission,
  MissionBudgetView,
  Team,
  TeamBudgetStatus,
} from "@nexuscore/contracts";
import { m5Api, m5ErrorMessage, type ListReservationsParams } from "../api.js";
import {
  BUDGET_NOTICE,
  buildMissionBudgetPatch,
  buildTeamBudgetPatch,
  describeBudgetLedger,
  formatDateTime,
  formatTokenCount,
  reservationStatusLabel,
  resourceStrategyLabel,
} from "../logic.js";
import type { MissionBudgetPeriodChoice, M5ToastFn } from "../logic.js";
import { ErrorLine, ErrorList, Notice, type UiNotice } from "../ui.js";

export interface BudgetPanelProps {
  readonly refreshNonce?: number | undefined;
  readonly onToast?: M5ToastFn | undefined;
}

const RESERVATION_LIMIT = 50;

function teamBudgetFormFrom(budget: TeamBudgetStatus): {
  hardCap: string;
  softCap: string;
  unknownReserve: string;
  memberCaps: Record<string, string>;
} {
  const memberCaps: Record<string, string> = {};
  for (const member of budget.members) {
    memberCaps[member.member_id] = member.hard_cap_tokens === null ? "" : String(member.hard_cap_tokens);
  }
  return {
    hardCap: budget.hard_cap_tokens === null ? "" : String(budget.hard_cap_tokens),
    softCap: budget.soft_cap_tokens === null ? "" : String(budget.soft_cap_tokens),
    unknownReserve: String(budget.unknown_reserve_tokens),
    memberCaps,
  };
}

/**
 * 额度与预算面板（D-046 ③：本地台账 + 手填 + 本机只读探测，不访问供应商额度接口、不读取凭据）：
 * - 区块 1 团队预算：团队下拉 → getTeamBudget 展示 + 成员明细 + 编辑表单（PATCH 仅变更/非空字段）+ 预留记录表；
 * - 区块 2 使命预算：使命下拉 → getMissionBudget 展示本地台账与来源标签；
 *   按 patchMissionBudgetBodySchema 仅提供 hard_limit_tokens 与 period 的手填调整（其余只读展示）。
 */
export function BudgetPanel({ refreshNonce = 0, onToast }: BudgetPanelProps) {
  const [teams, setTeams] = useState<readonly Team[]>([]);
  const [teamsLoading, setTeamsLoading] = useState(true);
  const [teamsError, setTeamsError] = useState<string | null>(null);
  const [teamId, setTeamId] = useState("");

  const [budget, setBudget] = useState<TeamBudgetStatus | null>(null);
  const [budgetLoading, setBudgetLoading] = useState(false);
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [hardCap, setHardCap] = useState("");
  const [softCap, setSoftCap] = useState("");
  const [unknownReserve, setUnknownReserve] = useState("");
  const [memberCaps, setMemberCaps] = useState<Readonly<Record<string, string>>>({});
  const [teamFormErrors, setTeamFormErrors] = useState<readonly string[]>([]);
  const [savingTeam, setSavingTeam] = useState(false);

  const [reservationStatus, setReservationStatus] = useState<"" | BudgetReservationStatus>("");
  const [reservations, setReservations] = useState<readonly BudgetReservation[]>([]);
  const [reservationsLoading, setReservationsLoading] = useState(false);
  const [reservationsError, setReservationsError] = useState<string | null>(null);
  const [reservationsNonce, setReservationsNonce] = useState(0);

  const [missions, setMissions] = useState<readonly Mission[]>([]);
  const [missionsLoading, setMissionsLoading] = useState(true);
  const [missionsError, setMissionsError] = useState<string | null>(null);
  const [missionId, setMissionId] = useState("");
  const [missionBudget, setMissionBudget] = useState<MissionBudgetView | null>(null);
  const [missionLoading, setMissionLoading] = useState(false);
  const [missionError, setMissionError] = useState<string | null>(null);
  const [hardLimit, setHardLimit] = useState("");
  const [period, setPeriod] = useState<MissionBudgetPeriodChoice>("");
  const [missionFormErrors, setMissionFormErrors] = useState<readonly string[]>([]);
  const [savingMission, setSavingMission] = useState(false);

  const [notice, setNotice] = useState<UiNotice | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reload = (): void => {
    setReloadNonce((value) => value + 1);
  };

  const report = (kind: UiNotice["kind"], message: string): void => {
    setNotice({ kind, message });
    onToast?.(kind, message);
  };

  // 团队列表
  useEffect(() => {
    let alive = true;
    setTeamsLoading(true);
    setTeamsError(null);
    m5Api
      .listTeams()
      .then((next) => {
        if (!alive) return;
        setTeams(next);
        setTeamsLoading(false);
        setTeamId((previous) => {
          if (previous.length > 0 && next.some((team) => team.id === previous)) return previous;
          return next[0]?.id ?? "";
        });
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setTeamsError(m5ErrorMessage(cause));
        setTeamsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [refreshNonce, reloadNonce]);

  // 使命列表
  useEffect(() => {
    let alive = true;
    setMissionsLoading(true);
    setMissionsError(null);
    m5Api
      .listMissions()
      .then((next) => {
        if (!alive) return;
        setMissions(next);
        setMissionsLoading(false);
        setMissionId((previous) => {
          if (previous.length > 0 && next.some((mission) => mission.id === previous)) return previous;
          return next[0]?.id ?? "";
        });
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setMissionsError(m5ErrorMessage(cause));
        setMissionsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [refreshNonce, reloadNonce]);

  // 团队预算详情
  useEffect(() => {
    if (teamId.length === 0) {
      setBudget(null);
      setBudgetError(null);
      setBudgetLoading(false);
      return;
    }
    let alive = true;
    setBudget(null);
    setBudgetLoading(true);
    setBudgetError(null);
    setTeamFormErrors([]);
    m5Api
      .getTeamBudget(teamId)
      .then((next) => {
        if (!alive) return;
        setBudget(next);
        const form = teamBudgetFormFrom(next);
        setHardCap(form.hardCap);
        setSoftCap(form.softCap);
        setUnknownReserve(form.unknownReserve);
        setMemberCaps(form.memberCaps);
        setBudgetLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setBudget(null);
        setBudgetError(m5ErrorMessage(cause));
        setBudgetLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [teamId, refreshNonce, reloadNonce]);

  // 团队预留记录
  useEffect(() => {
    if (teamId.length === 0) {
      setReservations([]);
      setReservationsError(null);
      setReservationsLoading(false);
      return;
    }
    let alive = true;
    setReservationsLoading(true);
    setReservationsError(null);
    const params: ListReservationsParams =
      reservationStatus === ""
        ? { limit: RESERVATION_LIMIT }
        : { status: reservationStatus, limit: RESERVATION_LIMIT };
    m5Api
      .listReservations(teamId, params)
      .then((next) => {
        if (!alive) return;
        setReservations(next);
        setReservationsLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setReservations([]);
        setReservationsError(m5ErrorMessage(cause));
        setReservationsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [teamId, reservationStatus, refreshNonce, reloadNonce, reservationsNonce]);

  // 使命预算详情
  useEffect(() => {
    if (missionId.length === 0) {
      setMissionBudget(null);
      setMissionError(null);
      setMissionLoading(false);
      return;
    }
    let alive = true;
    setMissionBudget(null);
    setMissionLoading(true);
    setMissionError(null);
    setMissionFormErrors([]);
    m5Api
      .getMissionBudget(missionId)
      .then((next) => {
        if (!alive) return;
        setMissionBudget(next);
        setHardLimit(next.hard_limit_tokens === null ? "" : String(next.hard_limit_tokens));
        setPeriod("");
        setMissionLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setMissionBudget(null);
        setMissionError(m5ErrorMessage(cause));
        setMissionLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [missionId, refreshNonce, reloadNonce]);

  const handleSaveTeam = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (savingTeam || budget === null) return;
    const built = buildTeamBudgetPatch(budget, { hardCap, softCap, unknownReserve, memberCaps });
    if (!built.ok) {
      setTeamFormErrors(built.errors);
      return;
    }
    setTeamFormErrors([]);
    setSavingTeam(true);
    try {
      const updated = await m5Api.patchTeamBudget(budget.team_id, built.body);
      if (!mountedRef.current) return;
      setBudget(updated);
      const form = teamBudgetFormFrom(updated);
      setHardCap(form.hardCap);
      setSoftCap(form.softCap);
      setUnknownReserve(form.unknownReserve);
      setMemberCaps(form.memberCaps);
      report("success", "团队预算已保存（本地台账与手填上限）");
    } catch (cause) {
      if (!mountedRef.current) return;
      setTeamFormErrors([m5ErrorMessage(cause)]);
    } finally {
      if (mountedRef.current) setSavingTeam(false);
    }
  };

  const handleSaveMission = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (savingMission || missionBudget === null) return;
    const built = buildMissionBudgetPatch(missionBudget, { hardLimit, period });
    if (!built.ok) {
      setMissionFormErrors(built.errors);
      return;
    }
    setMissionFormErrors([]);
    setSavingMission(true);
    try {
      const updated = await m5Api.patchMissionBudget(missionBudget.mission_id, built.body);
      if (!mountedRef.current) return;
      setMissionBudget(updated);
      setHardLimit(updated.hard_limit_tokens === null ? "" : String(updated.hard_limit_tokens));
      setPeriod("");
      report("success", "使命预算配置已保存");
    } catch (cause) {
      if (!mountedRef.current) return;
      setMissionFormErrors([m5ErrorMessage(cause)]);
    } finally {
      if (mountedRef.current) setSavingMission(false);
    }
  };

  const teamDesc = budget !== null ? describeBudgetLedger(budget, "team") : null;
  const missionDesc = missionBudget !== null ? describeBudgetLedger(missionBudget, "mission") : null;
  const selectedMission = missions.find((mission) => mission.id === missionId) ?? null;
  const missionArchived = selectedMission?.status === "archived";

  return (
    <section className="m5-panel" aria-label="额度与预算">
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">额度与预算</h3>
          <p className="m5-policy-note">{BUDGET_NOTICE}</p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
          刷新
        </button>
      </div>

      <Notice notice={notice} onDismiss={() => setNotice(null)} />

      {/* ───────────── 区块 1：团队预算 ───────────── */}
      <div className="m5-section-head">
        <h4 className="m5-section-title">团队预算</h4>
        <span className="m5-muted">本地台账 + 手填上限（D-046 ③）</span>
      </div>

      {teamsError !== null && (
        <div className="m5-error-block" role="alert">
          <p>加载团队列表失败：{teamsError}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
            重试
          </button>
        </div>
      )}
      {teamsLoading && teams.length === 0 && teamsError === null && (
        <p className="m5-muted">正在加载团队…</p>
      )}
      {!teamsLoading && teamsError === null && teams.length === 0 && (
        <p className="m5-empty">暂无团队。可在侧栏「团队」区新建团队后再设置团队预算。</p>
      )}

      {teams.length > 0 && (
        <>
          <div className="m5-form-row">
            <label className="m5-field m5-field-inline">
              <span className="m5-field-label">选择团队</span>
              <select
                className="m5-select"
                value={teamId}
                onChange={(event) => setTeamId(event.target.value)}
                aria-label="选择团队"
              >
                {teams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {team.name}（{team.id}）
                  </option>
                ))}
              </select>
            </label>
          </div>

          {budgetError !== null && (
            <div className="m5-error-block" role="alert">
              <p>加载团队预算失败：{budgetError}</p>
              <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
                重试
              </button>
            </div>
          )}
          {budgetLoading && budget === null && budgetError === null && (
            <p className="m5-muted">正在加载团队预算…</p>
          )}

          {budget !== null && teamDesc !== null && (
            <>
              <div className="m5-stat-grid">
                <div className="m5-stat">
                  <span>硬上限</span>
                  <strong>{teamDesc.hardLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>软上限</span>
                  <strong>{teamDesc.softLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>已用</span>
                  <strong>{teamDesc.usedLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>预留</span>
                  <strong>{teamDesc.reservedLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>可用</span>
                  <strong>{teamDesc.availableLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>未知用量预留</span>
                  <strong>{formatTokenCount(budget.unknown_reserve_tokens)}</strong>
                </div>
              </div>
              <div className="m5-tag-row">
                <span className={`m5-badge ${teamDesc.softReached ? "m5-badge-warn" : "m5-badge-muted"}`}>
                  {teamDesc.softReached ? "已达软上限" : "未达软上限"}
                </span>
                <span className={`m5-badge ${teamDesc.hardReached ? "m5-badge-bad" : "m5-badge-muted"}`}>
                  {teamDesc.hardReached ? "已达硬上限" : "未达硬上限"}
                </span>
                {teamDesc.sourceLabels.map((label) => (
                  <span className="m5-tag" key={label}>
                    来源：{label}
                  </span>
                ))}
                <span className="m5-muted">更新：{formatDateTime(budget.updated_at)}</span>
              </div>

              <div className="m5-table-wrap">
                <table className="m5-table">
                  <thead>
                    <tr>
                      <th>成员</th>
                      <th>成员硬上限</th>
                      <th>已用</th>
                      <th>预留</th>
                    </tr>
                  </thead>
                  <tbody>
                    {budget.members.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="m5-muted">
                          暂无成员预算数据
                        </td>
                      </tr>
                    ) : (
                      budget.members.map((member) => (
                        <tr key={member.member_id}>
                          <td className="m5-mono">{member.member_id}</td>
                          <td>
                            {member.hard_cap_tokens === null
                              ? "无上限"
                              : formatTokenCount(member.hard_cap_tokens)}
                          </td>
                          <td>{formatTokenCount(member.used_tokens)}</td>
                          <td>{formatTokenCount(member.reserved_tokens)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              <form className="m5-subcard" onSubmit={(event) => void handleSaveTeam(event)}>
                <div className="m5-card-head">
                  <h4 className="m5-card-title">编辑团队预算（只提交变更字段）</h4>
                  <span className="m5-muted">留空 = 不设上限（null）；未知预留必须为正整数</span>
                </div>
                <div className="m5-form-grid">
                  <label className="m5-field">
                    <span className="m5-field-label">硬上限 hard_cap_tokens</span>
                    <input
                      className="m5-input"
                      type="text"
                      inputMode="numeric"
                      value={hardCap}
                      placeholder="留空 = 无上限"
                      onChange={(event) => setHardCap(event.target.value)}
                    />
                  </label>
                  <label className="m5-field">
                    <span className="m5-field-label">软上限 soft_cap_tokens</span>
                    <input
                      className="m5-input"
                      type="text"
                      inputMode="numeric"
                      value={softCap}
                      placeholder="留空 = 不设软上限"
                      onChange={(event) => setSoftCap(event.target.value)}
                    />
                  </label>
                  <label className="m5-field">
                    <span className="m5-field-label">未知用量预留 unknown_reserve_tokens</span>
                    <input
                      className="m5-input"
                      type="text"
                      inputMode="numeric"
                      value={unknownReserve}
                      placeholder="正整数"
                      onChange={(event) => setUnknownReserve(event.target.value)}
                    />
                  </label>
                  {budget.members.map((member) => (
                    <label className="m5-field" key={member.member_id}>
                      <span className="m5-field-label">成员 {member.member_id} 硬上限（空 = 无上限）</span>
                      <input
                        className="m5-input"
                        type="text"
                        inputMode="numeric"
                        value={memberCaps[member.member_id] ?? ""}
                        placeholder="留空 = 无上限"
                        onChange={(event) =>
                          setMemberCaps((previous) => ({
                            ...previous,
                            [member.member_id]: event.target.value,
                          }))
                        }
                      />
                    </label>
                  ))}
                </div>
                <ErrorList errors={teamFormErrors} />
                <div className="m5-form-actions">
                  <button type="submit" className="btn btn-primary btn-sm" disabled={savingTeam}>
                    {savingTeam ? "正在保存…" : "保存团队预算"}
                  </button>
                </div>
              </form>

              <div className="m5-section-head">
                <h5 className="m5-subsection-title">预留记录（最近 {RESERVATION_LIMIT} 条）</h5>
                <div className="m5-actions">
                  <label className="m5-field m5-field-inline">
                    <span className="m5-field-label">状态</span>
                    <select
                      className="m5-select"
                      value={reservationStatus}
                      onChange={(event) =>
                        setReservationStatus(event.target.value as "" | BudgetReservationStatus)
                      }
                      aria-label="预留记录状态过滤"
                    >
                      <option value="">全部</option>
                      <option value="reserved">预留中</option>
                      <option value="settled">已结算</option>
                      <option value="released">已释放</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setReservationsNonce((value) => value + 1)}
                    disabled={reservationsLoading}
                  >
                    刷新记录
                  </button>
                </div>
              </div>
              {reservationsError !== null && (
                <ErrorLine message={`加载预留记录失败：${reservationsError}`} />
              )}
              {reservationsLoading && reservations.length === 0 ? (
                <p className="m5-muted">正在加载预留记录…</p>
              ) : reservations.length === 0 ? (
                <p className="m5-empty">当前过滤条件下没有预留记录。</p>
              ) : (
                <div className="m5-table-wrap">
                  <table className="m5-table">
                    <thead>
                      <tr>
                        <th>成员</th>
                        <th>任务</th>
                        <th>预留</th>
                        <th>已结算</th>
                        <th>状态</th>
                        <th>创建时间</th>
                      </tr>
                    </thead>
                    <tbody>
                      {reservations.map((item) => (
                        <tr key={item.id}>
                          <td className="m5-mono">{item.member_id}</td>
                          <td className="m5-mono">{item.task_id ?? "—"}</td>
                          <td>{formatTokenCount(item.reserved_tokens)}</td>
                          <td>
                            {item.settled_tokens === null
                              ? "—"
                              : formatTokenCount(item.settled_tokens)}
                          </td>
                          <td>
                            <span
                              className={`m5-badge ${
                                item.status === "settled"
                                  ? "m5-badge-ok"
                                  : item.status === "released"
                                    ? "m5-badge-muted"
                                    : "m5-badge-warn"
                              }`}
                            >
                              {reservationStatusLabel(item.status)}
                            </span>
                          </td>
                          <td>{formatDateTime(item.created_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </>
      )}

      {/* ───────────── 区块 2：使命预算 ───────────── */}
      <div className="m5-section-head">
        <h4 className="m5-section-title">使命预算（本地台账）</h4>
        <span className="m5-muted">来源按台账如实标注：官方用量 / 本地估算 / 模拟数字 / 未知 / 手填预算</span>
      </div>

      {missionsError !== null && (
        <div className="m5-error-block" role="alert">
          <p>加载使命列表失败：{missionsError}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
            重试
          </button>
        </div>
      )}
      {missionsLoading && missions.length === 0 && missionsError === null && (
        <p className="m5-muted">正在加载使命…</p>
      )}
      {!missionsLoading && missionsError === null && missions.length === 0 && (
        <p className="m5-empty">暂无使命。可在「使命」工作空间新建使命后再查看预算台账。</p>
      )}

      {missions.length > 0 && (
        <>
          <div className="m5-form-row">
            <label className="m5-field m5-field-inline">
              <span className="m5-field-label">选择使命</span>
              <select
                className="m5-select"
                value={missionId}
                onChange={(event) => setMissionId(event.target.value)}
                aria-label="选择使命"
              >
                {missions.map((mission) => (
                  <option key={mission.id} value={mission.id}>
                    {mission.title}（{mission.status}）· {mission.id}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {missionError !== null && (
            <div className="m5-error-block" role="alert">
              <p>加载使命预算失败：{missionError}</p>
              <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
                重试
              </button>
            </div>
          )}
          {missionLoading && missionBudget === null && missionError === null && (
            <p className="m5-muted">正在加载使命预算…</p>
          )}

          {missionBudget !== null && missionDesc !== null && (
            <>
              <div className="m5-tag-row">
                <span className="m5-badge m5-badge-accent">
                  资源策略：{resourceStrategyLabel(missionBudget.strategy)}
                </span>
                {missionBudget.pool !== null && (
                  <span className="m5-tag">周期：{missionBudget.pool.period}</span>
                )}
                <span className="m5-muted">更新：{formatDateTime(missionBudget.updated_at)}</span>
              </div>
              <div className="m5-stat-grid">
                <div className="m5-stat">
                  <span>硬上限</span>
                  <strong>{missionDesc.hardLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>软上限</span>
                  <strong>{missionDesc.softLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>已用</span>
                  <strong>{missionDesc.usedLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>预留</span>
                  <strong>{missionDesc.reservedLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>可用</span>
                  <strong>{missionDesc.availableLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>未知用量</span>
                  <strong>{formatTokenCount(missionBudget.unknown_usage_tokens)}</strong>
                </div>
                <div className="m5-stat">
                  <span>批准增额</span>
                  <strong>{formatTokenCount(missionBudget.granted_extra_tokens)}</strong>
                </div>
                <div className="m5-stat">
                  <span>全局池</span>
                  <strong>
                    {missionBudget.global_pool === null
                      ? "—"
                      : `${missionBudget.global_pool.name}（${
                          missionBudget.global_pool.hard_limit === null
                            ? "无上限"
                            : formatTokenCount(missionBudget.global_pool.hard_limit)
                        }）`}
                  </strong>
                </div>
              </div>
              <p className="m5-meta-line m5-muted">
                当前周期：
                {missionBudget.current_period === null
                  ? "—"
                  : `${formatDateTime(missionBudget.current_period.period_start)} ~ ${formatDateTime(
                      missionBudget.current_period.period_end,
                    )}（used ${formatTokenCount(missionBudget.current_period.used_tokens)} / reserved ${formatTokenCount(
                      missionBudget.current_period.reserved_tokens,
                    )}）`}
              </p>
              <div className="m5-tag-row">
                {missionBudget.soft_limit_reached && (
                  <span className="m5-badge m5-badge-warn">已达软上限</span>
                )}
                {missionBudget.hard_limit_reached && (
                  <span className="m5-badge m5-badge-bad">已达硬上限</span>
                )}
                {missionDesc.flags
                  .filter((flag) => flag !== "已达软上限" && flag !== "已达硬上限")
                  .map((flag) => (
                    <span className="m5-badge m5-badge-warn" key={flag}>
                      {flag}
                    </span>
                  ))}
                {missionDesc.sourceLabels.map((label) => (
                  <span className="m5-tag" key={label}>
                    来源：{label}
                  </span>
                ))}
              </div>

              <form className="m5-subcard" onSubmit={(event) => void handleSaveMission(event)}>
                <div className="m5-card-head">
                  <h4 className="m5-card-title">手填调整（仅支持契约允许的字段）</h4>
                  <span className="m5-muted">
                    契约仅允许修改 hard_limit_tokens 与 period；其余台账字段只读展示
                  </span>
                </div>
                {missionArchived && (
                  <p className="m5-warn-text">该使命已归档，预算只读，不能修改配置。</p>
                )}
                <div className="m5-form-grid">
                  <label className="m5-field">
                    <span className="m5-field-label">硬上限 hard_limit_tokens（留空 = 取消上限，0 合法）</span>
                    <input
                      className="m5-input"
                      type="text"
                      inputMode="numeric"
                      value={hardLimit}
                      placeholder="留空 = 取消上限"
                      onChange={(event) => setHardLimit(event.target.value)}
                      disabled={missionArchived}
                    />
                  </label>
                  <label className="m5-field">
                    <span className="m5-field-label">预算周期 period</span>
                    <select
                      className="m5-select"
                      value={period}
                      onChange={(event) =>
                        setPeriod(event.target.value as MissionBudgetPeriodChoice)
                      }
                      disabled={missionArchived}
                    >
                      <option value="">不修改</option>
                      <option value="weekly">weekly（每周）</option>
                      <option value="mission_total">mission_total（使命总计）</option>
                      <option value="none">none（不设周期）</option>
                    </select>
                  </label>
                </div>
                <p className="m5-hint">
                  软上限由服务端按硬上限自动计算（80%）；增额请通过决策中心发起申请并等待批准。
                </p>
                <ErrorList errors={missionFormErrors} />
                <div className="m5-form-actions">
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm"
                    disabled={savingMission || missionArchived}
                  >
                    {savingMission ? "正在保存…" : "保存使命预算"}
                  </button>
                </div>
              </form>
            </>
          )}
        </>
      )}
    </section>
  );
}
