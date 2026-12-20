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
  buildMissionBudgetPatch,
  buildTeamBudgetPatch,
  describeBudgetLedger,
  formatDateTime,
  formatTokenCount,
  reservationStatusLabel,
  resourceStrategyLabel, m5Notes } from "../logic.js";
import type { MissionBudgetPeriodChoice, M5ToastFn } from "../logic.js";
import { ErrorLine, ErrorList, Notice, type UiNotice } from "../ui.js";
import { budgetText } from "./BudgetPanel.strings.js";
import { m5LogicText } from "../logic.strings.js";
import { commonText } from "../../../i18n/common.js";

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
      report("success", budgetText.teamBudgetSavedLocalLedger);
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
      report("success", budgetText.missionBudgetConfigurationSaved);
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
    <section className="m5-panel" aria-label={budgetText.quotaBudget}>
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">{budgetText.quotaBudget}</h3>
          <p className="m5-policy-note">{m5Notes.budgetNotice}</p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
          {budgetText.refresh}
        </button>
      </div>

      <Notice notice={notice} onDismiss={() => setNotice(null)} />

      {/* ───────────── 区块 1：团队预算 ───────────── */}
      <div className="m5-section-head">
        <h4 className="m5-section-title">{budgetText.teamBudget}</h4>
        <span className="m5-muted">{budgetText.localLedgerHandEnteredCaps}</span>
      </div>

      {teamsError !== null && (
        <div className="m5-error-block" role="alert">
          <p>{budgetText.loadingTheTeamListFailed}{teamsError}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
            {budgetText.retry}
          </button>
        </div>
      )}
      {teamsLoading && teams.length === 0 && teamsError === null && (
        <p className="m5-muted">{budgetText.loadingTeams}</p>
      )}
      {!teamsLoading && teamsError === null && teams.length === 0 && (
        <p className="m5-empty">{budgetText.noTeamsYetCreateOne}</p>
      )}

      {teams.length > 0 && (
        <>
          <div className="m5-form-row">
            <label className="m5-field m5-field-inline">
              <span className="m5-field-label">{budgetText.pickATeam}</span>
              <select
                className="m5-select"
                value={teamId}
                onChange={(event) => setTeamId(event.target.value)}
                aria-label={budgetText.pickATeam}
              >
                {teams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {team.name}{commonText.openParen}{team.id}{commonText.closeParen}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {budgetError !== null && (
            <div className="m5-error-block" role="alert">
              <p>{budgetText.loadingTheTeamBudgetFailed}{budgetError}</p>
              <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
                {budgetText.retry}
              </button>
            </div>
          )}
          {budgetLoading && budget === null && budgetError === null && (
            <p className="m5-muted">{budgetText.loadingTheTeamBudget}</p>
          )}

          {budget !== null && teamDesc !== null && (
            <>
              <div className="m5-stat-grid">
                <div className="m5-stat">
                  <span>{budgetText.hardCap}</span>
                  <strong>{teamDesc.hardLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>{budgetText.softCap}</span>
                  <strong>{teamDesc.softLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>{budgetText.used}</span>
                  <strong>{teamDesc.usedLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>{budgetText.reserved}</span>
                  <strong>{teamDesc.reservedLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>{budgetText.available}</span>
                  <strong>{teamDesc.availableLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>{budgetText.unknownUsageReserve}</span>
                  <strong>{formatTokenCount(budget.unknown_reserve_tokens)}</strong>
                </div>
              </div>
              <div className="m5-tag-row">
                <span className={`m5-badge ${teamDesc.softReached ? "m5-badge-warn" : "m5-badge-muted"}`}>
                  {teamDesc.softReached ? budgetText.softCapReached : budgetText.softCapNotReached}
                </span>
                <span className={`m5-badge ${teamDesc.hardReached ? "m5-badge-bad" : "m5-badge-muted"}`}>
                  {teamDesc.hardReached ? budgetText.hardCapReached : budgetText.hardCapNotReached}
                </span>
                {teamDesc.sourceLabels.map((label) => (
                  <span className="m5-tag" key={label}>
                    {budgetText.source}{label}
                  </span>
                ))}
                <span className="m5-muted">{budgetText.updated}{formatDateTime(budget.updated_at)}</span>
              </div>

              <div className="m5-table-wrap">
                <table className="m5-table">
                  <thead>
                    <tr>
                      <th>{budgetText.member}</th>
                      <th>{budgetText.memberHardCap}</th>
                      <th>{budgetText.used}</th>
                      <th>{budgetText.reserved}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {budget.members.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="m5-muted">
                          {budgetText.noMemberBudgetDataYet}
                        </td>
                      </tr>
                    ) : (
                      budget.members.map((member) => (
                        <tr key={member.member_id}>
                          <td className="m5-mono">{member.member_id}</td>
                          <td>
                            {member.hard_cap_tokens === null
                              ? budgetText.noCap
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
                  <h4 className="m5-card-title">{budgetText.editTheTeamBudgetOnly}</h4>
                  <span className="m5-muted">{budgetText.emptyMeansNoCapNull}</span>
                </div>
                <div className="m5-form-grid">
                  <label className="m5-field">
                    <span className="m5-field-label">{budgetText.hardCapHardCapTokens}</span>
                    <input
                      className="m5-input"
                      type="text"
                      inputMode="numeric"
                      value={hardCap}
                      placeholder={budgetText.emptyMeansNoCap}
                      onChange={(event) => setHardCap(event.target.value)}
                    />
                  </label>
                  <label className="m5-field">
                    <span className="m5-field-label">{budgetText.softCapSoftCapTokens}</span>
                    <input
                      className="m5-input"
                      type="text"
                      inputMode="numeric"
                      value={softCap}
                      placeholder={budgetText.emptyMeansNoSoftCap}
                      onChange={(event) => setSoftCap(event.target.value)}
                    />
                  </label>
                  <label className="m5-field">
                    <span className="m5-field-label">{budgetText.unknownUsageReserveUnknownReserve}</span>
                    <input
                      className="m5-input"
                      type="text"
                      inputMode="numeric"
                      value={unknownReserve}
                      placeholder={budgetText.positiveInteger}
                      onChange={(event) => setUnknownReserve(event.target.value)}
                    />
                  </label>
                  {budget.members.map((member) => (
                    <label className="m5-field" key={member.member_id}>
                      <span className="m5-field-label">{budgetText.member2}{member.member_id}{budgetText.hardCapEmptyMeansNo}</span>
                      <input
                        className="m5-input"
                        type="text"
                        inputMode="numeric"
                        value={memberCaps[member.member_id] ?? ""}
                        placeholder={budgetText.emptyMeansNoCap}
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
                    {savingTeam ? budgetText.saving : budgetText.saveTeamBudget}
                  </button>
                </div>
              </form>

              <div className="m5-section-head">
                <h5 className="m5-subsection-title">{budgetText.reservationsLatest}{RESERVATION_LIMIT}{budgetText.text}</h5>
                <div className="m5-actions">
                  <label className="m5-field m5-field-inline">
                    <span className="m5-field-label">{budgetText.status}</span>
                    <select
                      className="m5-select"
                      value={reservationStatus}
                      onChange={(event) =>
                        setReservationStatus(event.target.value as "" | BudgetReservationStatus)
                      }
                      aria-label={budgetText.filterReservationsByStatus}
                    >
                      <option value="">{budgetText.all}</option>
                      <option value="reserved">{budgetText.reserved2}</option>
                      <option value="settled">{budgetText.settled}</option>
                      <option value="released">{budgetText.released}</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setReservationsNonce((value) => value + 1)}
                    disabled={reservationsLoading}
                  >
                    {budgetText.refreshRecords}
                  </button>
                </div>
              </div>
              {reservationsError !== null && (
                <ErrorLine message={budgetText.loadingReservationsFailed(reservationsError)} />
              )}
              {reservationsLoading && reservations.length === 0 ? (
                <p className="m5-muted">{budgetText.loadingReservations}</p>
              ) : reservations.length === 0 ? (
                <p className="m5-empty">{budgetText.noReservationsMatchTheCurrent}</p>
              ) : (
                <div className="m5-table-wrap">
                  <table className="m5-table">
                    <thead>
                      <tr>
                        <th>{budgetText.member}</th>
                        <th>{budgetText.task}</th>
                        <th>{budgetText.reserved}</th>
                        <th>{budgetText.settled}</th>
                        <th>{budgetText.status}</th>
                        <th>{budgetText.createdAt}</th>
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
        <h4 className="m5-section-title">{budgetText.missionBudgetLocalLedger}</h4>
        <span className="m5-muted">{budgetText.sourcesAreLabeledAsThe}</span>
      </div>

      {missionsError !== null && (
        <div className="m5-error-block" role="alert">
          <p>{budgetText.loadingTheMissionListFailed}{missionsError}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
            {budgetText.retry}
          </button>
        </div>
      )}
      {missionsLoading && missions.length === 0 && missionsError === null && (
        <p className="m5-muted">{budgetText.loadingMissions}</p>
      )}
      {!missionsLoading && missionsError === null && missions.length === 0 && (
        <p className="m5-empty">{budgetText.noMissionsYetCreateOne}</p>
      )}

      {missions.length > 0 && (
        <>
          <div className="m5-form-row">
            <label className="m5-field m5-field-inline">
              <span className="m5-field-label">{budgetText.pickAMission}</span>
              <select
                className="m5-select"
                value={missionId}
                onChange={(event) => setMissionId(event.target.value)}
                aria-label={budgetText.pickAMission}
              >
                {missions.map((mission) => (
                  <option key={mission.id} value={mission.id}>
                    {mission.title}{commonText.openParen}{mission.status}{`${commonText.closeParen}· `}{mission.id}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {missionError !== null && (
            <div className="m5-error-block" role="alert">
              <p>{budgetText.loadingTheMissionBudgetFailed}{missionError}</p>
              <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
                {budgetText.retry}
              </button>
            </div>
          )}
          {missionLoading && missionBudget === null && missionError === null && (
            <p className="m5-muted">{budgetText.loadingTheMissionBudget}</p>
          )}

          {missionBudget !== null && missionDesc !== null && (
            <>
              <div className="m5-tag-row">
                <span className="m5-badge m5-badge-accent">
                  {budgetText.resourceStrategy}{resourceStrategyLabel(missionBudget.strategy)}
                </span>
                {missionBudget.pool !== null && (
                  <span className="m5-tag">{budgetText.period}{missionBudget.pool.period}</span>
                )}
                <span className="m5-muted">{budgetText.updated}{formatDateTime(missionBudget.updated_at)}</span>
              </div>
              <div className="m5-stat-grid">
                <div className="m5-stat">
                  <span>{budgetText.hardCap}</span>
                  <strong>{missionDesc.hardLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>{budgetText.softCap}</span>
                  <strong>{missionDesc.softLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>{budgetText.used}</span>
                  <strong>{missionDesc.usedLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>{budgetText.reserved}</span>
                  <strong>{missionDesc.reservedLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>{budgetText.available}</span>
                  <strong>{missionDesc.availableLabel}</strong>
                </div>
                <div className="m5-stat">
                  <span>{budgetText.unknownUsage}</span>
                  <strong>{formatTokenCount(missionBudget.unknown_usage_tokens)}</strong>
                </div>
                <div className="m5-stat">
                  <span>{budgetText.approvedTopUp}</span>
                  <strong>{formatTokenCount(missionBudget.granted_extra_tokens)}</strong>
                </div>
                <div className="m5-stat">
                  <span>{budgetText.globalPool}</span>
                  <strong>
                    {missionBudget.global_pool === null
                      ? "—"
                      : `${missionBudget.global_pool.name}${commonText.openParen}${missionBudget.global_pool.hard_limit === null
                            ? budgetText.noCap
                            : formatTokenCount(missionBudget.global_pool.hard_limit)}${commonText.closeParen}`}
                  </strong>
                </div>
              </div>
              <p className="m5-meta-line m5-muted">
                {budgetText.currentPeriod}
                {missionBudget.current_period === null
                  ? "—"
                  : `${formatDateTime(missionBudget.current_period.period_start)} ~ ${formatDateTime(
                      missionBudget.current_period.period_end,
                    )}${commonText.openParen}used ${formatTokenCount(missionBudget.current_period.used_tokens)} / reserved ${formatTokenCount(
                      missionBudget.current_period.reserved_tokens,
                    )}${commonText.closeParen}`}
              </p>
              <div className="m5-tag-row">
                {missionBudget.soft_limit_reached && (
                  <span className="m5-badge m5-badge-warn">{budgetText.softCapReached}</span>
                )}
                {missionBudget.hard_limit_reached && (
                  <span className="m5-badge m5-badge-bad">{budgetText.hardCapReached}</span>
                )}
                {missionDesc.flags
                  .filter((flag) => flag !== m5LogicText.softCapReached && flag !== m5LogicText.hardCapReached) // 标志是 logic 生成的，比对必须用同一份字典，译文以后分叉也不会失效
                  .map((flag) => (
                    <span className="m5-badge m5-badge-warn" key={flag}>
                      {flag}
                    </span>
                  ))}
                {missionDesc.sourceLabels.map((label) => (
                  <span className="m5-tag" key={label}>
                    {budgetText.source}{label}
                  </span>
                ))}
              </div>

              <form className="m5-subcard" onSubmit={(event) => void handleSaveMission(event)}>
                <div className="m5-card-head">
                  <h4 className="m5-card-title">{budgetText.handAdjustmentsOnlyTheFields}</h4>
                  <span className="m5-muted">
                    {budgetText.theContractOnlyAllowsChanging}
                  </span>
                </div>
                {missionArchived && (
                  <p className="m5-warn-text">{budgetText.thisMissionIsArchivedSo}</p>
                )}
                <div className="m5-form-grid">
                  <label className="m5-field">
                    <span className="m5-field-label">{budgetText.hardCapHardLimitTokens}</span>
                    <input
                      className="m5-input"
                      type="text"
                      inputMode="numeric"
                      value={hardLimit}
                      placeholder={budgetText.emptyRemovesTheCap}
                      onChange={(event) => setHardLimit(event.target.value)}
                      disabled={missionArchived}
                    />
                  </label>
                  <label className="m5-field">
                    <span className="m5-field-label">{budgetText.budgetPeriodPeriod}</span>
                    <select
                      className="m5-select"
                      value={period}
                      onChange={(event) =>
                        setPeriod(event.target.value as MissionBudgetPeriodChoice)
                      }
                      disabled={missionArchived}
                    >
                      <option value="">{budgetText.donTChange}</option>
                      <option value="weekly">{budgetText.weekly}</option>
                      <option value="mission_total">{budgetText.missionTotalMissionTotal}</option>
                      <option value="none">{budgetText.noneNoPeriod}</option>
                    </select>
                  </label>
                </div>
                <p className="m5-hint">
                  {budgetText.theServiceComputesTheSoft}
                </p>
                <ErrorList errors={missionFormErrors} />
                <div className="m5-form-actions">
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm"
                    disabled={savingMission || missionArchived}
                  >
                    {savingMission ? budgetText.saving : budgetText.saveMissionBudget}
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
