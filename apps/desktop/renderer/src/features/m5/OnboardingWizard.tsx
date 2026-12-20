import { useEffect, useMemo, useRef, useState } from "react";
import type { InstallJob, InstallOverview } from "@nexuscore/contracts";
import { m5Api, m5ErrorMessage } from "./api.js";
import {
  INSTALL_NOTICE,
  buildInstallJobBody,
  describeInstallJob,
  onboardingPlan,
  parseDismiss,
} from "./logic.js";
import { ErrorLine, Notice, type UiNotice } from "./ui.js";

export interface OnboardingWizardProps {
  /** 关闭向导后回调；dismissOnboarding 失败时传入错误文本（不阻塞关闭）。 */
  readonly onDone?: ((dismissError: string | null) => void) | undefined;
}

type WizardPhase = "checking" | "hidden" | "visible";
type WizardStep = 1 | 2;

function isActiveJob(job: InstallJob): boolean {
  return job.status === "queued" || job.status === "running";
}

function jobTone(job: InstallJob): "ok" | "warn" | "bad" | "muted" {
  if (job.status === "succeeded") return "ok";
  if (job.status === "failed") return "bad";
  if (job.status === "cancelled") return "muted";
  return "warn";
}

/**
 * 首次上手向导（模态浮层，内部自取数、自管显示，不阻塞主界面）：
 * - 挂载时 GET /api/v1/onboarding（失败静默隐藏）；仅 first_run === true && dismissed === false 时显示；
 * - 步骤 1「本机执行器扫描」：installOverview 卡片（name / installed / availability / auth_state / version /
 *   detected_via / installable / manual_hint）；installable === "one_click" 且未安装项显示「一键安装」；
 *   点击先 window.confirm("将运行安装任务（不静默安装）：<name>")，再 installVersions 取默认版本
 *   （dist_tags.latest ?? versions[0]）→ createInstallJob → 1s 轮询 getInstallJob 至终态，可取消；
 *   manual / blocked 显示 manual_hint 与「需手动」/「暂不可用」标记；绝不自动安装；
 * - 步骤 2「起步配置（如实版）」：onboardingPlan(overview) 的推荐（只列真实端到端通过的）/ 已安装未验证与上手步骤，无网络请求；
 * - 底部「完成并关闭」→ dismissOnboarding()（失败也关闭，错误经 onDone 交给上层提示）。
 */
export function OnboardingWizard({ onDone }: OnboardingWizardProps) {
  const [phase, setPhase] = useState<WizardPhase>("checking");
  const [step, setStep] = useState<WizardStep>(1);
  const [overview, setOverview] = useState<InstallOverview | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [jobsByHarness, setJobsByHarness] = useState<Readonly<Record<string, InstallJob>>>({});
  const [jobErrors, setJobErrors] = useState<Readonly<Record<string, string>>>({});
  const [busyHarness, setBusyHarness] = useState<string | null>(null);
  const [cancelBusyId, setCancelBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<UiNotice | null>(null);
  const [dismissing, setDismissing] = useState(false);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 读取 onboarding 状态决定是否显示；失败静默隐藏，不阻塞主界面
  useEffect(() => {
    let alive = true;
    m5Api
      .onboarding()
      .then((state) => {
        if (!alive) return;
        setPhase(state.first_run === true && state.dismissed === false ? "visible" : "hidden");
      })
      .catch(() => {
        if (!alive) return;
        setPhase("hidden");
      });
    return () => {
      alive = false;
    };
  }, []);

  // 显示后加载 installOverview（供步骤 1 与步骤 2 共用）
  useEffect(() => {
    if (phase !== "visible") return;
    let alive = true;
    setOverviewLoading(true);
    setOverviewError(null);
    m5Api
      .installOverview()
      .then((next) => {
        if (!alive) return;
        setOverview(next);
        setOverviewLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setOverviewError(m5ErrorMessage(cause));
        setOverviewLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [phase, reloadNonce]);

  const activeIds = useMemo(
    () =>
      Object.values(jobsByHarness)
        .filter(isActiveJob)
        .map((job) => job.id)
        .sort(),
    [jobsByHarness],
  );
  const activeKey = activeIds.join(",");

  // 有进行中的安装任务时每 1s 轮询 getInstallJob 至终态；成功后刷新总览
  useEffect(() => {
    if (phase !== "visible" || activeKey.length === 0) return;
    let alive = true;
    let succeededAny = false;
    const idToHarness = new Map<string, string>();
    for (const job of Object.values(jobsByHarness)) {
      if (isActiveJob(job)) idToHarness.set(job.id, job.harness_id);
    }
    const tick = async (): Promise<void> => {
      const ids = activeKey.split(",").filter((id) => id.length > 0);
      for (const id of ids) {
        try {
          const next = await m5Api.getInstallJob(id);
          if (!alive) return;
          setJobsByHarness((previous) => ({ ...previous, [next.harness_id]: next }));
          if (next.status === "succeeded") {
            succeededAny = true;
            setNotice({ kind: "success", message: `安装完成：${next.harness_id}@${next.version}` });
          } else if (next.status === "failed" && next.error !== null) {
            setNotice({
              kind: "error",
              message: `安装失败：${next.error.code}: ${next.error.message}`,
            });
          }
        } catch (cause) {
          if (!alive) return;
          const harnessId = idToHarness.get(id) ?? id;
          setJobErrors((previous) => ({ ...previous, [harnessId]: m5ErrorMessage(cause) }));
        }
      }
      if (!alive) return;
      if (succeededAny) {
        succeededAny = false;
        setReloadNonce((value) => value + 1);
      }
    };
    const timer = setInterval(() => {
      void tick();
    }, 1000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [phase, activeKey]);

  const plan = useMemo(() => onboardingPlan(overview), [overview]);

  const reloadOverview = (): void => {
    setReloadNonce((value) => value + 1);
  };

  const setJobError = (harnessId: string, message: string | null): void => {
    setJobErrors((previous) => {
      const next = { ...previous };
      if (message === null) delete next[harnessId];
      else next[harnessId] = message;
      return next;
    });
  };

  const handleOneClickInstall = async (harnessId: string, name: string): Promise<void> => {
    if (busyHarness !== null) return;
    const existing = jobsByHarness[harnessId];
    if (existing !== undefined && isActiveJob(existing)) return;
    if (!window.confirm(`将运行安装任务（不静默安装）：${name}`)) return;
    setBusyHarness(harnessId);
    setJobError(harnessId, null);
    setNotice(null);
    try {
      const versions = await m5Api.installVersions(harnessId);
      if (!mountedRef.current) return;
      const latest = versions.dist_tags["latest"];
      const defaultVersion =
        typeof latest === "string" && latest.trim().length > 0 ? latest.trim() : versions.versions[0];
      if (defaultVersion === undefined || defaultVersion.trim().length === 0) {
        setJobError(harnessId, "没有可用版本（registry 未返回任何版本）");
        return;
      }
      const built = buildInstallJobBody(harnessId, defaultVersion);
      if (!built.ok) {
        setJobError(harnessId, built.errors.join("；"));
        return;
      }
      const job = await m5Api.createInstallJob(built.body);
      if (!mountedRef.current) return;
      setJobsByHarness((previous) => ({ ...previous, [harnessId]: job }));
      setNotice({
        kind: "info",
        message: `已创建安装任务：${job.harness_id}@${job.version}（槽位 ${job.slot_id}）`,
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      setJobError(harnessId, m5ErrorMessage(cause));
    } finally {
      if (mountedRef.current) setBusyHarness(null);
    }
  };

  const handleCancelJob = async (job: InstallJob): Promise<void> => {
    if (cancelBusyId !== null) return;
    setCancelBusyId(job.id);
    try {
      const next = await m5Api.cancelInstallJob(job.id);
      if (!mountedRef.current) return;
      setJobsByHarness((previous) => ({ ...previous, [next.harness_id]: next }));
      setNotice({ kind: "info", message: `已请求取消安装任务：${next.harness_id}@${next.version}` });
    } catch (cause) {
      if (!mountedRef.current) return;
      setJobError(job.harness_id, `取消失败：${m5ErrorMessage(cause)}`);
    } finally {
      if (mountedRef.current) setCancelBusyId(null);
    }
  };

  const handleDismiss = async (): Promise<void> => {
    if (dismissing) return;
    setDismissing(true);
    let failure: string | null = null;
    try {
      const state = await m5Api.dismissOnboarding();
      // 响应不合契约也不阻塞关闭（parseDismiss 返回 null 仅表示未采用响应）。
      void parseDismiss(state);
    } catch (cause) {
      failure = m5ErrorMessage(cause);
    }
    if (!mountedRef.current) return;
    setDismissing(false);
    setPhase("hidden");
    onDone?.(failure);
  };

  if (phase !== "visible") return null;

  return (
    <div className="m5-modal-overlay" role="presentation">
      <div
        className="m5-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="m5-onboarding-title"
        data-testid="m5-onboarding"
      >
        <header className="m5-modal-head m5-onboarding-head">
          <div className="m5-onboarding-brand">
            <span className="m5-onboarding-mark" aria-hidden="true">N</span>
            <div>
              <span className="m5-eyebrow">NEXUSCORE · QUICK START</span>
              <h2 className="m5-modal-title" id="m5-onboarding-title">
                欢迎使用 NexusCore
              </h2>
              <p className="m5-modal-subtitle">
                先检查本机执行器，再看起步配置（推荐只列真实端到端通过的，目前没有）。不会自动安装任何内容。
              </p>
            </div>
          </div>
          <button
            type="button"
            className="m5-icon-btn"
            onClick={() => void handleDismiss()}
            disabled={dismissing}
            aria-label="关闭首次向导"
            title="关闭首次向导"
          >
            ×
          </button>
        </header>

        <nav className="m5-steps" aria-label="向导步骤">
          <div className="m5-wizard-progress" role="progressbar" aria-label="向导进度" aria-valuemin={1} aria-valuemax={2} aria-valuenow={step}>
            <span style={{ width: `${step * 50}%` }} />
          </div>
          {overviewLoading && <span className="m5-wizard-status" role="status">扫描执行器中</span>}
          {overviewError !== null && <span className="m5-wizard-status is-error" role="alert">扫描未完成，可重试</span>}
          <button
            type="button"
            className={`m5-step${step === 1 ? " is-active" : ""}`}
            aria-current={step === 1 ? "step" : undefined}
            onClick={() => setStep(1)}
          >
            步骤 1 · 本机执行器扫描
          </button>
          <button
            type="button"
            className={`m5-step${step === 2 ? " is-active" : ""}`}
            aria-current={step === 2 ? "step" : undefined}
            onClick={() => setStep(2)}
          >
            步骤 2 · 起步配置（如实版）
          </button>
        </nav>

        <Notice notice={notice} onDismiss={() => setNotice(null)} />

        {step === 1 && (
          <div className="m5-ob-body">
            <div className="m5-section-head">
              <h3 className="m5-section-title">本机执行器扫描</h3>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={reloadOverview}
                disabled={overviewLoading}
              >
                {overviewLoading ? "扫描中…" : "刷新扫描"}
              </button>
            </div>
            <p className="m5-hint">{INSTALL_NOTICE}</p>

            {overviewError !== null && (
              <div className="m5-error-block" role="alert">
                <p>扫描执行器失败：{overviewError}</p>
                <button type="button" className="btn btn-secondary btn-sm" onClick={reloadOverview}>
                  重试
                </button>
              </div>
            )}
            {overviewLoading && overview === null && overviewError === null && (
              <p className="m5-muted">正在扫描本机执行器…</p>
            )}

            {overview !== null && (
              <ul className="m5-ob-list">
                {plan.items.map((item) => {
                  const job = jobsByHarness[item.harness_id];
                  const desc = job !== undefined ? describeInstallJob(job) : null;
                  const jobError = jobErrors[item.harness_id] ?? null;
                  const busy = busyHarness === item.harness_id;
                  const jobActive = job !== undefined && isActiveJob(job);
                  return (
                    <li className="m5-ob-card" key={item.harness_id}>
                      <div className="m5-item-head">
                        <div className="m5-title-row">
                          <span className="m5-item-title">{item.name}</span>
                          <span className="m5-tag m5-mono">{item.harness_id}</span>
                          <span
                            className={`m5-badge ${
                              item.status === "installed"
                                ? "m5-badge-ok"
                                : item.status === "blocked"
                                  ? "m5-badge-bad"
                                  : item.status === "one_click"
                                    ? "m5-badge-accent"
                                    : "m5-badge-warn"
                            }`}
                          >
                            {item.statusLabel}
                          </span>
                          {item.isRecommendedStarter && <span className="m5-badge">推荐起步</span>}
                        </div>
                        {item.canOneClick && (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => void handleOneClickInstall(item.harness_id, item.name)}
                            disabled={busy || busyHarness !== null || jobActive}
                          >
                            {busy ? "正在准备…" : jobActive ? "安装中…" : "一键安装"}
                          </button>
                        )}
                      </div>

                      <div className="m5-tag-row">
                        <span className="m5-tag">
                          {item.installed ? "已安装" : "未安装"}
                        </span>
                        <span className="m5-tag">安装/配置：{item.installAxisLabel}</span>
                        <span className="m5-tag">验证：{item.verificationLabel}</span>
                        <span className="m5-tag">登录/配置：{item.authLabel}</span>
                        <span className="m5-tag">版本：{item.version ?? "—"}</span>
                        <span className="m5-tag">检测途径：{item.detectedViaLabel}</span>
                        <span className="m5-tag">安装方式：{item.installableLabel}</span>
                      </div>

                      {item.status === "manual" && (
                        <p className="m5-warn-text">
                          需手动：{item.manualHint ?? "需按官方渠道手动安装并配置。"}
                        </p>
                      )}
                      {item.status === "blocked" && (
                        <p className="m5-warn-text">
                          暂不可用（blocked）：{item.manualHint ?? "当前环境不支持自动安装，请查看执行器文档。"}
                        </p>
                      )}
                      {item.runWarning !== null && <p className="m5-warn-text">{item.runWarning}</p>}
                      {item.installed && item.manualHint !== null && item.manualHint.length > 0 && (
                        <p className="m5-hint">{item.manualHint}</p>
                      )}

                      {job !== undefined && desc !== null && (
                        <div className="m5-ob-job">
                          <div className="m5-title-row">
                            <span className="m5-mono m5-muted">
                              {job.harness_id}@{job.version}
                            </span>
                            <span className={`m5-badge m5-badge-${jobTone(job)}`}>{desc.statusLabel}</span>
                            <span className="m5-badge">{desc.phaseLabel}</span>
                            <span className="m5-badge">{desc.percent}%</span>
                            {desc.canCancel && (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => void handleCancelJob(job)}
                                disabled={cancelBusyId === job.id}
                              >
                                {cancelBusyId === job.id ? "取消中…" : "取消安装"}
                              </button>
                            )}
                          </div>
                          <div
                            className="m5-progress"
                            role="progressbar"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={desc.percent}
                            aria-label={`${job.harness_id}@${job.version} 安装进度`}
                          >
                            <span style={{ width: `${desc.percent}%` }} />
                          </div>
                          <p className="m5-meta-line">{desc.summary}</p>
                          {job.progress_message !== null && job.progress_message.length > 0 && (
                            <p className="m5-meta-line m5-muted">进度消息：{job.progress_message}</p>
                          )}
                          {job.error !== null && (
                            <div className="m5-error-block" role="alert">
                              <p>
                                <code className="m5-code">{job.error.code}</code>：{job.error.message}
                              </p>
                              {job.error.hint !== null && job.error.hint.length > 0 && (
                                <p className="m5-muted">提示：{job.error.hint}</p>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                      <ErrorLine message={jobError} />
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {step === 2 && (
          <div className="m5-ob-body">
            <div className="m5-section-head">
              <h3 className="m5-section-title">起步配置（如实版）</h3>
              <span className="m5-muted">
                已安装 {plan.installedCount} · 可一键安装 {plan.oneClickCount} · 需手动 {plan.manualCount} · 暂不可用{" "}
                {plan.blockedCount}
              </span>
            </div>
            <p className="m5-hint">本步骤只做本地摘要与上手提示，不发起网络请求。</p>

            {overview === null && overviewError !== null && (
              <div className="m5-error-block" role="alert">
                <p>尚未获取到执行器扫描结果：{overviewError}</p>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setStep(1)}
                >
                  返回步骤 1 重试扫描
                </button>
              </div>
            )}
            {overview === null && overviewError === null && (
              <p className="m5-muted">正在等待执行器扫描结果…</p>
            )}
            {overview !== null && (
              <>
                <div className="m5-subcard">
                  <h4 className="m5-card-title">推荐（只列真实端到端通过的）</h4>
                  {plan.recommended.length === 0 ? (
                    <p className="m5-warn-text">
                      目前没有一家真实端到端通过，所以这里不推荐任何执行器。已安装的可以照常试，
                      但请把「未验证」当真：真实调用还没验收过。
                    </p>
                  ) : (
                    <ul className="m5-bullet-list">
                      {plan.recommended.map((item) => (
                        <li key={item.harness_id}>
                          <strong>{item.name}</strong>（<span className="m5-mono">{item.harness_id}</span>）·{" "}
                          {item.installAxisLabel} · 验证：{item.verificationLabel}
                          {item.version !== null ? ` · 版本 ${item.version}` : ""}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div className="m5-subcard">
                  <h4 className="m5-card-title">已安装的真实执行器</h4>
                  {plan.installed.length === 0 ? (
                    <p className="m5-warn-text">还没装任何真实执行器。回到步骤 1 一键安装，或按手动提示配置一家。</p>
                  ) : (
                    <ul className="m5-bullet-list">
                      {plan.installed.map((item) => (
                        <li key={item.harness_id}>
                          <strong>{item.name}</strong>（<span className="m5-mono">{item.harness_id}</span>）·{" "}
                          {item.installAxisLabel} · 验证：{item.verificationLabel}
                          {item.runWarning !== null ? ` · ${item.runWarning}` : ""}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div className="m5-subcard">
                  <h4 className="m5-card-title">简短上手步骤</h4>
                  <ol className="m5-bullet-list">
                    {plan.steps.map((text) => (
                      <li key={text}>{text}</li>
                    ))}
                  </ol>
                </div>
                <p className="m5-hint">
                  提示：在「设置 → 执行器」可检查版本并确认后一键安装；「设置 → 额度与预算」只展示本地台账与手填配置，
                  不访问供应商额度接口、不读取凭据。
                </p>
              </>
            )}
          </div>
        )}

        <footer className="m5-modal-foot">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void handleDismiss()}
            disabled={dismissing}
          >
            稍后再说
          </button>
          <div className="m5-actions">
            {step === 2 && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setStep(1)}
                disabled={dismissing}
              >
                上一步
              </button>
            )}
            {step === 1 && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setStep(2)}
                disabled={dismissing}
              >
                下一步：起步配置
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleDismiss()}
              disabled={dismissing}
            >
              {dismissing ? "正在关闭…" : "完成并关闭"}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
