import { useEffect, useRef, useState } from "react";
import type {
  HarnessModel,
  InstallJob,
  InstallOverview,
  InstallVersions,
} from "@nexuscore/contracts";
import { m5Api, m5ErrorMessage } from "../api.js";
import {
  authStateLabel,
  availabilityLabel,
  buildInstallJobBody,
  describeInstallJob,
  detectedViaLabel,
  formatDateTime,
  installStateLabel,
  installableLabel,
  selectInstallVersions,
  verificationLabel, m5Notes } from "../logic.js";
import type { M5ToastFn } from "../strings.js";
import { ErrorLine, Notice, type UiNotice } from "../ui.js";
import { executorsText } from "./ExecutorsPanel.strings.js";
import { commonText } from "../../../i18n/common.js";

export interface ExecutorsPanelProps {
  readonly refreshNonce?: number | undefined;
  readonly onToast?: M5ToastFn | undefined;
}

interface VersionState {
  readonly loading: boolean;
  readonly data: InstallVersions | null;
  readonly error: string | null;
  readonly selected: string;
  readonly slotId: string;
  readonly creating: boolean;
  readonly createError: string | null;
}

const EMPTY_VERSION_STATE: VersionState = {
  loading: false,
  data: null,
  error: null,
  selected: "",
  slotId: "",
  creating: false,
  createError: null,
};

interface ModelState {
  readonly loading: boolean;
  readonly models: readonly HarnessModel[] | null;
  readonly error: string | null;
}

function isActiveJob(job: InstallJob): boolean {
  return job.status === "queued" || job.status === "running";
}

function jobStatusTone(status: InstallJob["status"]): "ok" | "warn" | "bad" | "muted" {
  if (status === "succeeded") return "ok";
  if (status === "failed") return "bad";
  if (status === "cancelled") return "muted";
  return "warn";
}

/**
 * 执行器面板（安装中心）：
 * - installOverview 卡片列表（installed / availability / auth_state / version / detected_via / installable / manual_hint / source）；
 * - 每项「检查版本」→ installVersions → 版本下拉 + 可选 slot_id + 「安装」（window.confirm 后 createInstallJob）；
 * - 安装任务列表 listInstallJobs：有 queued/running 时 1.5s 轮询至终态；支持取消、log_tail 折叠、error 展示；
 * - 按需查看 harnessModels(harness_id)；不静默安装。
 */
export function ExecutorsPanel({ refreshNonce = 0, onToast }: ExecutorsPanelProps) {
  const [overview, setOverview] = useState<InstallOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [jobs, setJobs] = useState<readonly InstallJob[]>([]);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [notice, setNotice] = useState<UiNotice | null>(null);
  const [versionStates, setVersionStates] = useState<Readonly<Record<string, VersionState>>>({});
  const [modelStates, setModelStates] = useState<Readonly<Record<string, ModelState>>>({});
  const [cancelBusyId, setCancelBusyId] = useState<string | null>(null);
  const [openLogs, setOpenLogs] = useState<Readonly<Record<string, boolean>>>({});
  const [reloadNonce, setReloadNonce] = useState(0);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 加载安装总览
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    m5Api
      .installOverview()
      .then((next) => {
        if (!alive) return;
        setOverview(next);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setError(m5ErrorMessage(cause));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [refreshNonce, reloadNonce]);

  // 加载安装任务列表
  useEffect(() => {
    let alive = true;
    setJobsError(null);
    m5Api
      .listInstallJobs()
      .then((next) => {
        if (!alive) return;
        setJobs(next);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setJobsError(m5ErrorMessage(cause));
      });
    return () => {
      alive = false;
    };
  }, [refreshNonce, reloadNonce]);

  const activeCount = jobs.filter(isActiveJob).length;
  const activeCountRef = useRef(0);

  // 有活动任务时每 1.5s 轮询至终态
  useEffect(() => {
    if (activeCount === 0) return;
    let alive = true;
    const timer = setInterval(() => {
      m5Api
        .listInstallJobs()
        .then((next) => {
          if (!alive) return;
          setJobs(next);
          setJobsError(null);
        })
        .catch((cause: unknown) => {
          if (!alive) return;
          setJobsError(m5ErrorMessage(cause));
        });
    }, 1500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [activeCount]);

  // 任务从活动态回到终态后刷新总览与任务列表
  useEffect(() => {
    const previous = activeCountRef.current;
    activeCountRef.current = activeCount;
    if (previous > 0 && activeCount === 0) {
      setReloadNonce((value) => value + 1);
    }
  }, [activeCount]);

  const reload = (): void => {
    setReloadNonce((value) => value + 1);
  };

  const report = (kind: UiNotice["kind"], message: string): void => {
    setNotice({ kind, message });
    onToast?.(kind, message);
  };

  const patchVersionState = (harnessId: string, patch: Partial<VersionState>): void => {
    setVersionStates((previous) => {
      const base = previous[harnessId] ?? EMPTY_VERSION_STATE;
      return { ...previous, [harnessId]: { ...base, ...patch } };
    });
  };

  const handleCheckVersions = async (harnessId: string): Promise<void> => {
    const current = versionStates[harnessId] ?? EMPTY_VERSION_STATE;
    if (current.loading) return;
    patchVersionState(harnessId, { loading: true, error: null, createError: null, data: null });
    try {
      const data = await m5Api.installVersions(harnessId);
      if (!mountedRef.current) return;
      const options = selectInstallVersions(data, "latest");
      const selected = options.find((option) => option.isLatest)?.value ?? options[0]?.value ?? "";
      patchVersionState(harnessId, { loading: false, data, selected, error: null });
    } catch (cause) {
      if (!mountedRef.current) return;
      patchVersionState(harnessId, { loading: false, data: null, error: m5ErrorMessage(cause) });
    }
  };

  const handleInstall = async (harnessId: string, name: string): Promise<void> => {
    const state = versionStates[harnessId] ?? EMPTY_VERSION_STATE;
    if (state.creating) return;
    const built = buildInstallJobBody(harnessId, state.selected, state.slotId);
    if (!built.ok) {
      patchVersionState(harnessId, { createError: built.errors.join(commonText.semi) });
      return;
    }
    if (!window.confirm(executorsText.thisWillRunAnInstall(name))) return;
    patchVersionState(harnessId, { creating: true, createError: null });
    try {
      const job = await m5Api.createInstallJob(built.body);
      if (!mountedRef.current) return;
      setJobs((previous) => [job, ...previous.filter((item) => item.id !== job.id)]);
      patchVersionState(harnessId, { creating: false, createError: null });
      report("success", executorsText.installJobCreatedSlot(job.harness_id, job.version, job.slot_id));
    } catch (cause) {
      if (!mountedRef.current) return;
      patchVersionState(harnessId, { creating: false, createError: m5ErrorMessage(cause) });
    }
  };

  const handleCancel = async (job: InstallJob): Promise<void> => {
    if (cancelBusyId !== null) return;
    setCancelBusyId(job.id);
    try {
      const next = await m5Api.cancelInstallJob(job.id);
      if (!mountedRef.current) return;
      setJobs((previous) => previous.map((item) => (item.id === next.id ? next : item)));
      report("info", executorsText.cancelRequestedForTheInstall(next.harness_id, next.version));
    } catch (cause) {
      if (!mountedRef.current) return;
      report("error", executorsText.cancelFailed(m5ErrorMessage(cause)));
    } finally {
      if (mountedRef.current) setCancelBusyId(null);
    }
  };

  const handleModels = async (harnessId: string): Promise<void> => {
    const current = modelStates[harnessId];
    if (current?.loading === true) return;
    setModelStates((previous) => ({
      ...previous,
      [harnessId]: { loading: true, models: null, error: null },
    }));
    try {
      const models = await m5Api.harnessModels(harnessId);
      if (!mountedRef.current) return;
      setModelStates((previous) => ({
        ...previous,
        [harnessId]: { loading: false, models, error: null },
      }));
    } catch (cause) {
      if (!mountedRef.current) return;
      setModelStates((previous) => ({
        ...previous,
        [harnessId]: { loading: false, models: null, error: m5ErrorMessage(cause) },
      }));
    }
  };

  return (
    <section className="m5-panel" aria-label={executorsText.executorsAndInstalls}>
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">{executorsText.executorsAndInstalls}</h3>
          <p className="m5-hint">{m5Notes.installNotice}</p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={reload} disabled={loading}>
          {executorsText.refresh}
        </button>
      </div>

      <Notice notice={notice} onDismiss={() => setNotice(null)} />

      {error !== null && (
        <div className="m5-error-block" role="alert">
          <p>{executorsText.loadingTheInstallOverviewFailed}{error}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
            {executorsText.retry}
          </button>
        </div>
      )}

      {loading && overview === null && error === null && (
        <p className="m5-muted">{executorsText.scanningLocalExecutors}</p>
      )}

      {overview !== null && (
        <>
          <div className="m5-card-grid">
            {overview.harnesses.map((item) => {
              const vs = versionStates[item.harness_id] ?? EMPTY_VERSION_STATE;
              const ms = modelStates[item.harness_id];
              const options = selectInstallVersions(vs.data);
              const canOneClick = item.installable === "one_click";
              return (
                <article className="m5-card" key={item.harness_id} data-harness={item.harness_id}>
                  <div className="m5-card-head">
                    <div className="m5-title-row">
                      <h4 className="m5-card-title">{item.name}</h4>
                      <span className="m5-tag m5-mono">{item.harness_id}</span>
                      {item.recommended && <span className="m5-badge m5-badge-accent">{executorsText.recommended}</span>}
                      {item.kind === "simulated" && <span className="m5-badge m5-badge-warn">{executorsText.simulatedForPractice}</span>}
                    </div>
                    <div className="m5-badge-row">
                      <span
                        className={`m5-badge ${item.verification?.level === "e2e_verified" ? "m5-badge-ok" : item.installed ? "m5-badge-warn" : "m5-badge-muted"}`}
                      >
                        {item.kind === "simulated" ? executorsText.builtInSimulation : item.installed ? executorsText.installed : executorsText.notInstalled}
                      </span>
                      <span className="m5-badge">{installableLabel(item.installable)}</span>
                    </div>
                  </div>

                  <dl className="m5-kv">
                    <div>
                      <dt>{executorsText.installConfig}</dt>
                      <dd>{installStateLabel(item.install_state, item.auth_state)}</dd>
                    </div>
                    <div>
                      <dt>{executorsText.verification}</dt>
                      <dd>{verificationLabel(item)}</dd>
                    </div>
                    <div>
                      <dt>{executorsText.availability}</dt>
                      <dd>{availabilityLabel(item.availability)}</dd>
                    </div>
                    <div>
                      <dt>{executorsText.loginConfig}</dt>
                      <dd>{authStateLabel(item.auth_state)}</dd>
                    </div>
                    <div>
                      <dt>{executorsText.version}</dt>
                      <dd className="m5-mono">{item.version ?? "—"}</dd>
                    </div>
                    <div>
                      <dt>{executorsText.detectedVia}</dt>
                      <dd>{detectedViaLabel(item.detected_via)}</dd>
                    </div>
                    <div>
                      <dt>{executorsText.managedSlots}</dt>
                      <dd>{item.slots.length}{executorsText.slots}</dd>
                    </div>
                    <div>
                      <dt>{executorsText.source}</dt>
                      <dd className="m5-mono">
                        {item.source === null
                          ? "—"
                          : item.source.package !== undefined && item.source.package !== null
                            ? `${item.source.kind}: ${item.source.package}`
                            : item.source.kind}
                      </dd>
                    </div>
                  </dl>

                  {item.run_warning !== null && item.run_warning !== undefined && (
                    <p className="m5-warn-text">{item.run_warning}</p>
                  )}
                  {item.verification?.historical_note !== null &&
                    item.verification?.historical_note !== undefined && (
                      <p className="m5-hint">{executorsText.historicalRecordNotVerification}{item.verification.historical_note}</p>
                    )}
                  {item.manual_hint !== null && item.manual_hint.length > 0 && (
                    <p className="m5-warn-text">{executorsText.manualHint}{item.manual_hint}</p>
                  )}

                  <div className="m5-actions">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void handleCheckVersions(item.harness_id)}
                      disabled={!canOneClick || vs.loading}
                      title={canOneClick ? executorsText.lookUpAvailableVersionsFrom : executorsText.onlyOneClickExecutorsCan}
                    >
                      {vs.loading ? executorsText.lookingUpVersions : executorsText.checkVersions}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => void handleModels(item.harness_id)}
                      disabled={ms?.loading === true}
                    >
                      {ms?.loading === true ? executorsText.loadingModels : ms !== undefined && ms.models !== null ? executorsText.refreshModels : executorsText.models}
                    </button>
                  </div>

                  {vs.error !== null && <ErrorLine message={executorsText.lookingUpVersionsFailed(vs.error)} />}

                  {vs.data !== null && (
                    <div className="m5-subcard">
                      <p className="m5-meta-line">
                        {executorsText.package}<code className="m5-code">{vs.data.package}</code>
                      </p>
                      <p className="m5-meta-line m5-mono">
                        {`dist_tags${commonText.colon}`}
                        {Object.keys(vs.data.dist_tags).length === 0
                          ? executorsText.none
                          : Object.entries(vs.data.dist_tags)
                              .map(([tag, version]) => `${tag}=${version}`)
                              .join(commonText.comma)}
                      </p>
                      {options.length === 0 ? (
                        <p className="m5-warn-text">{executorsText.noAvailableVersionFound}</p>
                      ) : (
                        <>
                          <div className="m5-form-row">
                            <label className="m5-field">
                              <span className="m5-field-label">{executorsText.version}</span>
                              <select
                                className="m5-select"
                                value={vs.selected}
                                onChange={(event) =>
                                  patchVersionState(item.harness_id, { selected: event.target.value })
                                }
                              >
                                {options.map((option) => (
                                  <option key={option.value} value={option.value}>
                                    {option.label}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <label className="m5-field">
                              <span className="m5-field-label">{executorsText.slotIdOptional}</span>
                              <input
                                className="m5-input"
                                type="text"
                                value={vs.slotId}
                                placeholder={executorsText.emptyAssignsOneAutomatically}
                                onChange={(event) =>
                                  patchVersionState(item.harness_id, { slotId: event.target.value })
                                }
                              />
                            </label>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => void handleInstall(item.harness_id, item.name)}
                              disabled={vs.creating || vs.selected.length === 0}
                            >
                              {vs.creating ? executorsText.creatingTheJob : executorsText.install}
                            </button>
                          </div>
                          <ErrorLine message={vs.createError} />
                        </>
                      )}
                    </div>
                  )}

                  {ms !== undefined && (
                    <div className="m5-subcard">
                      <p className="m5-field-label">{executorsText.modelsForReference}</p>
                      {ms.error !== null && <ErrorLine message={ms.error} />}
                      {ms.models !== null &&
                        (ms.models.length === 0 ? (
                          <p className="m5-muted">{executorsText.thisExecutorHasNoSelectable}</p>
                        ) : (
                          <div className="m5-tag-row">
                            {ms.models.map((model) => (
                              <span className="m5-tag" key={model.id}>
                                {model.label}{commonText.openParen}{model.id}{commonText.closeParen}
                                {model.is_default === true ? executorsText.default : ""}
                              </span>
                            ))}
                          </div>
                        ))}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </>
      )}

      <div className="m5-section-head">
        <h4 className="m5-section-title">{executorsText.installJobs}</h4>
        <span className="m5-muted">
          {activeCount > 0 ? executorsText.jobsInProgressRefreshingEvery(activeCount) : executorsText.noJobsInProgress}
        </span>
      </div>
      {jobsError !== null && <ErrorLine message={executorsText.loadingInstallJobsFailed(jobsError)} />}
      {jobs.length === 0 ? (
        <p className="m5-empty">{executorsText.noInstallJobsYet}</p>
      ) : (
        <ul className="m5-list">
          {jobs.map((job) => {
            const desc = describeInstallJob(job);
            const logOpen = openLogs[job.id] === true;
            return (
              <li className="m5-item" key={job.id}>
                <div className="m5-item-head">
                  <div className="m5-title-row">
                    <span className="m5-item-title m5-mono">
                      {job.harness_id}@{job.version}
                    </span>
                    <span className={`m5-badge m5-badge-${jobStatusTone(job.status)}`}>
                      {desc.statusLabel}
                    </span>
                    <span className="m5-badge">{desc.phaseLabel}</span>
                    <span className="m5-badge">{desc.percent}%</span>
                  </div>
                  {desc.canCancel && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void handleCancel(job)}
                      disabled={cancelBusyId === job.id}
                    >
                      {cancelBusyId === job.id ? executorsText.canceling : executorsText.cancel}
                    </button>
                  )}
                </div>
                <div
                  className="m5-progress"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={desc.percent}
                  aria-label={executorsText.installProgress(job.harness_id, job.version)}
                >
                  <span style={{ width: `${desc.percent}%` }} />
                </div>
                <p className="m5-text">{desc.summary}</p>
                <p className="m5-meta-line m5-muted">
                  {executorsText.slot}{job.slot_id}{executorsText.created}{formatDateTime(job.created_at)}
                  {job.started_at !== null ? executorsText.started(formatDateTime(job.started_at)) : ""}
                  {job.ended_at !== null ? executorsText.ended(formatDateTime(job.ended_at)) : ""}
                </p>
                {job.progress_message !== null && job.progress_message.length > 0 && (
                  <p className="m5-meta-line">{executorsText.progress}{job.progress_message}</p>
                )}
                {job.error !== null && (
                  <div className="m5-error-block" role="alert">
                    <p>
                      <code className="m5-code">{job.error.code}</code>{commonText.colon}{job.error.message}
                    </p>
                    {job.error.hint !== null && job.error.hint.length > 0 && (
                      <p className="m5-muted">{executorsText.hint}{job.error.hint}</p>
                    )}
                  </div>
                )}
                {job.log_tail.length > 0 && (
                  <div className="m5-log-wrap">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() =>
                        setOpenLogs((previous) => ({ ...previous, [job.id]: !logOpen }))
                      }
                    >
                      {logOpen ? executorsText.collapseLog : executorsText.expandLogLines(job.log_tail.length)}
                    </button>
                    {logOpen && <pre className="m5-pre">{job.log_tail.join("\n")}</pre>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
