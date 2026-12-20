import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { BACKUP_CATEGORIES } from "@nexuscore/contracts";
import type {
  BackupCategory,
  BackupJob,
  BackupSummary,
  RestorePreview,
  UserBackupPreset,
} from "@nexuscore/contracts";
import { m5Api, m5ErrorMessage, type BackupPresetsView } from "../api.js";
import {
  BACKUP_PRESET_LABELS,
  backupCategoryLabel,
  backupJobKindLabel,
  backupJobStatusLabel,
  buildBackupBody,
  describeBackup,
  effectiveBackupCategories,
  formatBytes,
  formatDateTime, m5Notes } from "../logic.js";
import type { BackupFormInput, M5ToastFn } from "../logic.js";
import { ErrorLine, ErrorList, Notice, type UiNotice } from "../ui.js";
import { backupText } from "./BackupPanel.strings.js";
import { commonText } from "../../../i18n/common.js";

export interface BackupPanelProps {
  readonly refreshNonce?: number | undefined;
  readonly onToast?: M5ToastFn | undefined;
}

interface RestoreTargetState {
  readonly backupId: string;
  readonly password: string;
  readonly loading: boolean;
  readonly creating: boolean;
  readonly preview: RestorePreview | null;
  readonly error: string | null;
  readonly fingerprint: string;
  readonly acknowledge: boolean;
  readonly strategy: "replace" | "merge" | "";
}

function isActiveJob(job: BackupJob): boolean {
  return job.status === "queued" || job.status === "running";
}

function backupJobStatusTone(status: BackupJob["status"]): "ok" | "warn" | "bad" | "muted" {
  if (status === "succeeded") return "ok";
  if (status === "failed") return "bad";
  if (status === "cancelled") return "muted";
  return "warn";
}

/** 密码强度提示（仅前端提示；真正校验以服务端 ≥8 字符为准）。 */
function passwordStrengthHint(password: string): string {
  const length = Array.from(password).length;
  if (length === 0) return backupText.noPasswordSet;
  if (length < 8) return backupText.strengthWeakCharactersNowAt(length);
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((pattern) =>
    pattern.test(password),
  ).length;
  if (length >= 12 && classes >= 3) return backupText.strengthStrongCharactersCharacterClasses(length, classes);
  if (length >= 10 || classes >= 3) return backupText.strengthMediumCharactersCharacterClasses(length, classes);
  return backupText.strengthOnTheWeakSide(length);
}

function activeJobText(job: BackupJob): string {
  const kind = backupJobKindLabel(job.kind);
  const status = backupJobStatusLabel(job.status);
  const phase = job.phase !== null && job.phase.length > 0 ? backupText.phase(job.phase) : "";
  return backupText.job(kind, status, phase);
}

/**
 * 备份与恢复面板：
 * - 内置 3 预设卡片 + 我的预设（保存 / 删除）；
 * - 新建备份表单（范围 all / 指定 harness、预设 settings/standard/full/custom/我的预设、自定义类别、
 *   include_sessions、密码两次输入 + 强度提示 + 忘密码警告）→ createBackup → job 进度轮询到终态并刷新列表；
 * - 备份列表：时间/范围/预设/大小/含密钥/含会话/导入标记；操作：预览恢复 → 确认恢复、导出、删除；
 * - 导入（路径输入）；最近 20 条备份任务列表。
 */
export function BackupPanel({ refreshNonce = 0, onToast }: BackupPanelProps) {
  const [presets, setPresets] = useState<BackupPresetsView | null>(null);
  const [presetsError, setPresetsError] = useState<string | null>(null);
  const [backups, setBackups] = useState<readonly BackupSummary[]>([]);
  const [backupsLoading, setBackupsLoading] = useState(true);
  const [backupsError, setBackupsError] = useState<string | null>(null);
  const [harnessIds, setHarnessIds] = useState<readonly string[]>([]);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [jobs, setJobs] = useState<readonly BackupJob[]>([]);
  const [jobsError, setJobsError] = useState<string | null>(null);

  const [notice, setNotice] = useState<UiNotice | null>(null);
  const [loadNonce, setLoadNonce] = useState(0);

  // 我的预设保存表单
  const [presetName, setPresetName] = useState("");
  const [presetCategories, setPresetCategories] = useState<readonly BackupCategory[]>([]);
  const [presetErrors, setPresetErrors] = useState<readonly string[]>([]);
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetBusyId, setPresetBusyId] = useState<string | null>(null);

  // 新建备份表单
  const [scopeMode, setScopeMode] = useState<"all" | "harnesses">("all");
  const [selectedHarnesses, setSelectedHarnesses] = useState<readonly string[]>([]);
  const [presetChoice, setPresetChoice] = useState<string>("standard");
  const [customCategories, setCustomCategories] = useState<readonly BackupCategory[]>([]);
  const [includeSessions, setIncludeSessions] = useState(false);
  const [includePrivateSessions, setIncludePrivateSessions] = useState(false);
  const [password, setPassword] = useState("");
  const [passwordConfirm, setPasswordConfirm] = useState("");
  const [formErrors, setFormErrors] = useState<readonly string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  // 任务进度
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<BackupJob | null>(null);

  // 恢复预览 / 确认
  const [restoreTarget, setRestoreTarget] = useState<RestoreTargetState | null>(null);
  const [deleteBusyId, setDeleteBusyId] = useState<string | null>(null);

  // 导入
  const [importPath, setImportPath] = useState("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reload = (): void => {
    setLoadNonce((value) => value + 1);
  };

  const report = (kind: UiNotice["kind"], message: string): void => {
    setNotice({ kind, message });
    onToast?.(kind, message);
  };

  // 加载预设
  useEffect(() => {
    let alive = true;
    setPresetsError(null);
    m5Api
      .listBackupPresets()
      .then((next) => {
        if (!alive) return;
        setPresets(next);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setPresetsError(m5ErrorMessage(cause));
      });
    return () => {
      alive = false;
    };
  }, [refreshNonce, loadNonce]);

  // 加载备份列表
  useEffect(() => {
    let alive = true;
    setBackupsLoading(true);
    setBackupsError(null);
    m5Api
      .listBackups()
      .then((next) => {
        if (!alive) return;
        setBackups(next);
        setBackupsLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setBackupsError(m5ErrorMessage(cause));
        setBackupsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [refreshNonce, loadNonce]);

  // 加载 overview（用于指定 harness 范围）
  useEffect(() => {
    let alive = true;
    setOverviewError(null);
    m5Api
      .installOverview()
      .then((overview) => {
        if (!alive) return;
        setHarnessIds(overview.harnesses.map((item) => item.harness_id));
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setOverviewError(m5ErrorMessage(cause));
      });
    return () => {
      alive = false;
    };
  }, [refreshNonce, loadNonce]);

  // 加载备份任务列表
  useEffect(() => {
    let alive = true;
    setJobsError(null);
    m5Api
      .listBackupJobs()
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
  }, [refreshNonce, loadNonce]);

  const hasActiveJobs = jobs.some(isActiveJob);

  // 有活动任务（或当前跟踪的任务）时每 1.5s 轮询，终态后刷新列表并提示
  useEffect(() => {
    if (activeJobId === null && !hasActiveJobs) return;
    let alive = true;
    let finished = false;
    const tick = async (): Promise<void> => {
      if (!alive || finished) return;
      try {
        const nextJobs = await m5Api.listBackupJobs();
        if (!alive || finished) return;
        setJobs(nextJobs);
        setJobsError(null);
        if (activeJobId !== null) {
          const nextActive = await m5Api.getBackupJob(activeJobId);
          if (!alive || finished) return;
          setActiveJob(nextActive);
          if (!isActiveJob(nextActive)) {
            finished = true;
            setActiveJobId(null);
            setLoadNonce((value) => value + 1);
            setPassword("");
            setPasswordConfirm("");
            if (nextActive.status === "succeeded") {
              const suffix = nextActive.backup_id !== null ? `${commonText.colon}${nextActive.backup_id}` : "";
              report("success", backupText.finished(backupJobKindLabel(nextActive.kind), suffix));
            } else if (nextActive.status === "failed") {
              const detail =
                nextActive.error !== null
                  ? `${nextActive.error.code}: ${nextActive.error.message}`
                  : backupText.unknownError;
              report("error", backupText.failed(backupJobKindLabel(nextActive.kind), detail));
            } else {
              report("info", backupText.canceled(backupJobKindLabel(nextActive.kind)));
            }
          }
        }
      } catch (cause) {
        if (!alive || finished) return;
        setJobsError(m5ErrorMessage(cause));
      }
    };
    const timer = setInterval(() => {
      void tick();
    }, 1500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [activeJobId, hasActiveJobs]);

  const selectedUserPreset: UserBackupPreset | null = useMemo(() => {
    if (!presetChoice.startsWith("user:") || presets === null) return null;
    const id = presetChoice.slice("user:".length);
    return presets.user.find((item) => item.id === id) ?? null;
  }, [presetChoice, presets]);

  const effectiveCategories = effectiveBackupCategories({
    preset: presetChoice.startsWith("user:") ? "custom" : presetChoice,
    customCategories,
    userPresetId: presetChoice.startsWith("user:") ? presetChoice.slice("user:".length) : null,
    userPresetCategories: selectedUserPreset?.categories ?? [],
  });
  const containsSecrets = effectiveCategories.includes("secrets");

  const toggleCategory = (
    current: readonly BackupCategory[],
    category: BackupCategory,
    setter: (next: readonly BackupCategory[]) => void,
  ): void => {
    setter(
      current.includes(category)
        ? current.filter((item) => item !== category)
        : [...current, category],
    );
  };

  const handleSavePreset = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (savingPreset) return;
    const errors: string[] = [];
    const name = presetName.trim();
    // 「从当前自定义类别保存」：未单独勾选时回退到新建备份表单当前的自定义类别。
    const categories = presetCategories.length > 0 ? presetCategories : customCategories;
    if (name.length === 0) errors.push(backupText.thePresetNameCanT);
    else if (name.length > 40) errors.push(backupText.thePresetNameCanTExceed40);
    if (categories.length === 0) errors.push(backupText.selectAtLeastOneContent);
    if (errors.length > 0) {
      setPresetErrors(errors);
      return;
    }
    setPresetErrors([]);
    setSavingPreset(true);
    try {
      const saved = await m5Api.saveBackupPreset({ name, categories: [...categories] });
      if (!mountedRef.current) return;
      setPresets((previous) =>
        previous === null
          ? previous
          : {
              builtin: previous.builtin,
              user: [...previous.user.filter((item) => item.id !== saved.id), saved],
            },
      );
      setPresetName("");
      setPresetCategories([]);
      report("success", backupText.savedYourPreset(saved.name));
    } catch (cause) {
      if (!mountedRef.current) return;
      setPresetErrors([m5ErrorMessage(cause)]);
    } finally {
      if (mountedRef.current) setSavingPreset(false);
    }
  };

  const handleDeletePreset = async (preset: UserBackupPreset): Promise<void> => {
    if (presetBusyId !== null) return;
    if (!window.confirm(backupText.deleteYourPreset(preset.name))) return;
    setPresetBusyId(preset.id);
    try {
      await m5Api.deleteBackupPreset(preset.id);
      if (!mountedRef.current) return;
      setPresets((previous) =>
        previous === null
          ? previous
          : { builtin: previous.builtin, user: previous.user.filter((item) => item.id !== preset.id) },
      );
      if (presetChoice === `user:${preset.id}`) setPresetChoice("standard");
      report("success", backupText.deletedYourPreset(preset.name));
    } catch (cause) {
      if (!mountedRef.current) return;
      report("error", backupText.deletingThePresetFailed(m5ErrorMessage(cause)));
    } finally {
      if (mountedRef.current) setPresetBusyId(null);
    }
  };

  const handleCreateBackup = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) return;
    const form: BackupFormInput = {
      scopeMode,
      harnesses: selectedHarnesses,
      preset: presetChoice.startsWith("user:") ? "custom" : presetChoice,
      customCategories,
      userPresetId: presetChoice.startsWith("user:") ? presetChoice.slice("user:".length) : null,
      userPresetCategories: selectedUserPreset?.categories ?? [],
      includeSessions,
      includePrivateSessions,
      password,
      passwordConfirm,
    };
    const built = buildBackupBody(form);
    if (!built.ok) {
      setFormErrors(built.errors);
      return;
    }
    setFormErrors([]);
    setSubmitting(true);
    try {
      const job = await m5Api.createBackup(built.body);
      if (!mountedRef.current) return;
      setJobs((previous) => [job, ...previous.filter((item) => item.id !== job.id)]);
      setActiveJob(job);
      setActiveJobId(job.id);
      report("info", backupText.jobCreatedItSRunning(backupJobKindLabel(job.kind)));
    } catch (cause) {
      if (!mountedRef.current) return;
      setFormErrors([m5ErrorMessage(cause)]);
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const openRestore = (backup: BackupSummary): void => {
    if (restoreTarget?.backupId === backup.id) {
      setRestoreTarget(null);
      return;
    }
    setRestoreTarget({
      backupId: backup.id,
      password: "",
      loading: false,
      creating: false,
      preview: null,
      error: null,
      fingerprint: "",
      acknowledge: false,
      strategy: "",
    });
  };

  const patchRestore = (backupId: string, patch: Partial<RestoreTargetState>): void => {
    setRestoreTarget((previous) =>
      previous !== null && previous.backupId === backupId ? { ...previous, ...patch } : previous,
    );
  };

  const handlePreviewRestore = async (backup: BackupSummary, target: RestoreTargetState): Promise<void> => {
    if (target.loading || target.creating) return;
    patchRestore(backup.id, { loading: true, error: null });
    try {
      const body = {
        ...(target.password.length > 0 ? { password: target.password } : {}),
        ...(target.fingerprint.trim().length > 0 ? { trust_signer_fingerprint: target.fingerprint.trim() } : {}),
        ...(target.acknowledge ? { acknowledge_unverified: true } : {}),
      };
      const preview = await m5Api.previewRestore(backup.id, body);
      if (!mountedRef.current) return;
      patchRestore(backup.id, { loading: false, preview, error: null });
    } catch (cause) {
      if (!mountedRef.current) return;
      patchRestore(backup.id, { loading: false, preview: null, error: m5ErrorMessage(cause) });
    }
  };

  const handleConfirmRestore = async (backup: BackupSummary, target: RestoreTargetState): Promise<void> => {
    if (target.loading || target.creating || target.preview === null) return;
    if (!window.confirm(`${m5Notes.backupRestoreConfirm}${commonText.openParen}${backup.id}${commonText.closeParen}${commonText.question}`)) return;
    patchRestore(backup.id, { creating: true, error: null });
    try {
      const body = {
        confirm: true,
        ...(target.password.length > 0 ? { password: target.password } : {}),
        ...(target.fingerprint.trim().length > 0 ? { trust_signer_fingerprint: target.fingerprint.trim() } : {}),
        ...(target.acknowledge ? { acknowledge_unverified: true } : {}),
        ...(target.strategy !== "" ? { strategy: target.strategy } : {}),
      };
      const job = await m5Api.createRestore(backup.id, body);
      if (!mountedRef.current) return;
      setRestoreTarget(null);
      setJobs((previous) => [job, ...previous.filter((item) => item.id !== job.id)]);
      setActiveJob(job);
      setActiveJobId(job.id);
      report("info", backupText.restoreJobCreatedBackupIt(backup.id));
    } catch (cause) {
      if (!mountedRef.current) return;
      patchRestore(backup.id, { creating: false, error: m5ErrorMessage(cause) });
    }
  };

  const handleDeleteBackup = async (backup: BackupSummary): Promise<void> => {
    if (deleteBusyId !== null) return;
    if (!window.confirm(backupText.deleteBackupTheArchiveFile(backup.id))) return;
    setDeleteBusyId(backup.id);
    try {
      await m5Api.deleteBackup(backup.id);
      if (!mountedRef.current) return;
      if (restoreTarget?.backupId === backup.id) setRestoreTarget(null);
      report("success", backupText.backupDeleted(backup.id));
      reload();
    } catch (cause) {
      if (!mountedRef.current) return;
      report("error", backupText.deletingTheBackupFailed(m5ErrorMessage(cause)));
    } finally {
      if (mountedRef.current) setDeleteBusyId(null);
    }
  };

  const handleImport = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (importing) return;
    const path = importPath.trim();
    if (path.length === 0) {
      setImportError(backupText.enterThePathOfThe);
      return;
    }
    setImportError(null);
    setImporting(true);
    try {
      const imported = await m5Api.importBackup(path);
      if (!mountedRef.current) return;
      setImportPath("");
      report("success", backupText.backupImported(imported.id));
      reload();
    } catch (cause) {
      if (!mountedRef.current) return;
      setImportError(m5ErrorMessage(cause));
    } finally {
      if (mountedRef.current) setImporting(false);
    }
  };

  const recentJobs = jobs.slice(-20).reverse();

  return (
    <section className="m5-panel" aria-label={backupText.backupRestore}>
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">{backupText.backupRestore}</h3>
          <p className="m5-hint">
            {backupText.secretsArenTIncludedBy}
          </p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={reload} disabled={backupsLoading}>
          {backupText.refresh}
        </button>
      </div>

      <Notice notice={notice} onDismiss={() => setNotice(null)} />

      {/* ───────────── 预设卡片 ───────────── */}
      <div className="m5-section-head">
        <h4 className="m5-section-title">{backupText.backupPresets}</h4>
        <span className="m5-muted">{backupText.n3BuiltInYourOwn}</span>
      </div>
      {presetsError !== null && (
        <div className="m5-error-block" role="alert">
          <p>{backupText.loadingBackupPresetsFailed}{presetsError}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
            {backupText.retry}
          </button>
        </div>
      )}
      {presets === null && presetsError === null && <p className="m5-muted">{backupText.loadingBackupPresets}</p>}
      {presets !== null && (
        <>
          <div className="m5-card-grid">
            {presets.builtin.map((preset) => (
              <article className="m5-card" key={preset.id}>
                <div className="m5-card-head">
                  <h5 className="m5-card-title">{preset.label}</h5>
                  <div className="m5-badge-row">
                    <span className="m5-tag m5-mono">{preset.id}</span>
                    {preset.categories.includes("secrets") && (
                      <span className="m5-badge m5-badge-warn">{backupText.containsSecretsPasswordRequired}</span>
                    )}
                  </div>
                </div>
                <div className="m5-tag-row">
                  {preset.categories.map((category) => (
                    <span className="m5-tag" key={category}>
                      {backupCategoryLabel(category)}
                    </span>
                  ))}
                </div>
              </article>
            ))}
            {presets.user.map((preset) => (
              <article className="m5-card" key={preset.id}>
                <div className="m5-card-head">
                  <h5 className="m5-card-title">{preset.name}</h5>
                  <div className="m5-badge-row">
                    <span className="m5-badge m5-badge-accent">{backupText.yourPreset}</span>
                    <button
                      type="button"
                      className="btn btn-sm m5-btn-danger"
                      onClick={() => void handleDeletePreset(preset)}
                      disabled={presetBusyId === preset.id}
                    >
                      {presetBusyId === preset.id ? backupText.deleting : backupText.delete}
                    </button>
                  </div>
                </div>
                <div className="m5-tag-row">
                  {preset.categories.map((category) => (
                    <span className="m5-tag" key={category}>
                      {backupCategoryLabel(category)}
                    </span>
                  ))}
                </div>
                <p className="m5-muted">{backupText.created}{formatDateTime(preset.created_at)}</p>
              </article>
            ))}
          </div>

          <form className="m5-subcard" onSubmit={(event) => void handleSavePreset(event)}>
            <div className="m5-card-head">
              <h5 className="m5-card-title">{backupText.saveAsYourOwnPreset}</h5>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setPresetCategories([...customCategories])}
                disabled={customCategories.length === 0}
                title={customCategories.length === 0 ? backupText.selectCategoriesInCustomBackup : backupText.bringInTheCustomCategories}
              >
                {backupText.bringInTheCurrentCustom}
              </button>
            </div>
            <div className="m5-form-row">
              <label className="m5-field m5-grow">
                <span className="m5-field-label">{backupText.presetName140Characters}</span>
                <input
                  className="m5-input"
                  type="text"
                  value={presetName}
                  maxLength={40}
                  placeholder={backupText.forExampleMyDailyBackup}
                  onChange={(event) => setPresetName(event.target.value)}
                />
              </label>
            </div>
            <div className="m5-check-grid">
              {BACKUP_CATEGORIES.map((category) => (
                <label className="m5-check" key={category}>
                  <input
                    type="checkbox"
                    checked={presetCategories.includes(category)}
                    onChange={() => toggleCategory(presetCategories, category, setPresetCategories)}
                  />
                  <span>
                    {backupCategoryLabel(category)}{commonText.openParen}{category}{commonText.closeParen}
                  </span>
                </label>
              ))}
            </div>
            <ErrorList errors={presetErrors} />
            <div className="m5-form-actions">
              <button type="submit" className="btn btn-secondary btn-sm" disabled={savingPreset}>
                {savingPreset ? backupText.saving : backupText.saveAsMyPreset}
              </button>
            </div>
          </form>
        </>
      )}

      {/* ───────────── 新建备份 ───────────── */}
      <div className="m5-section-head">
        <h4 className="m5-section-title">{backupText.newBackup}</h4>
        <span className="m5-muted">{backupText.scopePresetSessionsPassword}</span>
      </div>
      <form className="m5-card" onSubmit={(event) => void handleCreateBackup(event)}>
        <div className="m5-form-grid">
          <div className="m5-field m5-field-full">
            <span className="m5-field-label">{backupText.backupScope}</span>
            <div className="m5-check-row">
              <label className="m5-check">
                <input
                  type="radio"
                  name="m5-backup-scope"
                  checked={scopeMode === "all"}
                  onChange={() => setScopeMode("all")}
                />
                <span>{backupText.everythingAll}</span>
              </label>
              <label className="m5-check">
                <input
                  type="radio"
                  name="m5-backup-scope"
                  checked={scopeMode === "harnesses"}
                  onChange={() => setScopeMode("harnesses")}
                />
                <span>{backupText.namedExecutorsHarnessesPickAt}</span>
              </label>
            </div>
            {scopeMode === "harnesses" && (
              <div className="m5-check-grid">
                {harnessIds.length === 0 ? (
                  <p className="m5-muted">
                    {overviewError !== null
                      ? backupText.loadingTheExecutorListFailed(overviewError)
                      : backupText.loadingTheExecutorList}
                  </p>
                ) : (
                  harnessIds.map((harnessId) => (
                    <label className="m5-check" key={harnessId}>
                      <input
                        type="checkbox"
                        checked={selectedHarnesses.includes(harnessId)}
                        onChange={() =>
                          setSelectedHarnesses((previous) =>
                            previous.includes(harnessId)
                              ? previous.filter((item) => item !== harnessId)
                              : [...previous, harnessId],
                          )
                        }
                      />
                      <span className="m5-mono">{harnessId}</span>
                    </label>
                  ))
                )}
              </div>
            )}
          </div>

          <label className="m5-field">
            <span className="m5-field-label">{backupText.backupPresets}</span>
            <select
              className="m5-select"
              value={presetChoice}
              onChange={(event) => setPresetChoice(event.target.value)}
            >
              {(["settings", "standard", "full"] as const).map((id) => (
                <option key={id} value={id}>
                  {BACKUP_PRESET_LABELS[id]}{commonText.openParen}{id}{commonText.closeParen}
                </option>
              ))}
              <option value="custom">{backupText.customBackupCustom}</option>
              {presets?.user.map((preset) => (
                <option key={preset.id} value={`user:${preset.id}`}>
                  {backupText.yourPreset2}{preset.name}
                </option>
              )) ?? null}
            </select>
          </label>

          <div className="m5-field">
            <span className="m5-field-label">{backupText.categoriesInEffectThisTime}</span>
            <div className="m5-tag-row">
              {effectiveCategories.length === 0 ? (
                <span className="m5-muted">{backupText.noCategoriesSelected}</span>
              ) : (
                effectiveCategories.map((category) => (
                  <span className="m5-tag" key={category}>
                    {backupCategoryLabel(category)}
                  </span>
                ))
              )}
            </div>
          </div>

          {presetChoice === "custom" && (
            <div className="m5-field m5-field-full">
              <span className="m5-field-label">{backupText.customCategoriesCustomCategoriesPick}</span>
              <div className="m5-check-grid">
                {BACKUP_CATEGORIES.map((category) => (
                  <label className="m5-check" key={category}>
                    <input
                      type="checkbox"
                      checked={customCategories.includes(category)}
                      onChange={() => toggleCategory(customCategories, category, setCustomCategories)}
                    />
                    <span>
                      {backupCategoryLabel(category)}{commonText.openParen}{category}{commonText.closeParen}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}

          <div className="m5-field m5-field-full">
            <label className="m5-check">
              <input
                type="checkbox"
                checked={includeSessions}
                onChange={(event) => setIncludeSessions(event.target.checked)}
              />
              <span>{backupText.includeSessionRecordsIncludeSessions}</span>
            </label>
            <p className="m5-hint">{m5Notes.backupSessions}</p>
            {includeSessions && (
              <label className="m5-check">
                <input
                  type="checkbox"
                  checked={includePrivateSessions}
                  onChange={(event) => setIncludePrivateSessions(event.target.checked)}
                />
                <span>{backupText.includePrivateAndMemoryOff}</span>
              </label>
            )}
          </div>

          <label className="m5-field">
            <span className="m5-field-label">
              {backupText.password}{containsSecrets ? backupText.containsSecretsRequired : backupText.optional}{commonText.closeParen}
            </span>
            <input
              className="m5-input"
              type="password"
              autoComplete="new-password"
              value={password}
              placeholder={containsSecrets ? backupText.atLeast8Characters : backupText.leaveEmptyForNoEncryption}
              onChange={(event) => setPassword(event.target.value)}
            />
            <span className="m5-hint">{passwordStrengthHint(password)}</span>
          </label>
          <label className="m5-field">
            <span className="m5-field-label">{backupText.confirmPasswordBothEntriesMust}</span>
            <input
              className="m5-input"
              type="password"
              autoComplete="new-password"
              value={passwordConfirm}
              placeholder={backupText.enterThePasswordAgain}
              onChange={(event) => setPasswordConfirm(event.target.value)}
            />
          </label>
          {containsSecrets && <p className="m5-warn-text m5-field-full">{m5Notes.backupSecrets}</p>}
          {password.length > 0 && <p className="m5-warn-text m5-field-full">{m5Notes.backupPasswordWarning}</p>}
        </div>

        <ErrorList errors={formErrors} />
        <div className="m5-form-actions">
          <button type="submit" className="btn btn-primary btn-sm" disabled={submitting}>
            {submitting ? backupText.creatingTheBackupJob : backupText.startBackup}
          </button>
          <span className="m5-hint">{backupText.aBackgroundJobDoesThe}</span>
        </div>
      </form>

      {/* ───────────── 当前任务进度 ───────────── */}
      {activeJob !== null && (
        <div className="m5-subcard" role="status">
          <div className="m5-card-head">
            <h4 className="m5-card-title">{backupText.currentJobProgress}</h4>
            <div className="m5-badge-row">
              <span className={`m5-badge m5-badge-${backupJobStatusTone(activeJob.status)}`}>
                {backupJobStatusLabel(activeJob.status)}
              </span>
              {isActiveJob(activeJob) && <span className="m5-badge m5-badge-warn">{backupText.refreshesEvery15Seconds}</span>}
            </div>
          </div>
          <p className="m5-text">{activeJobText(activeJob)}</p>
          <p className="m5-meta-line m5-muted">
            {backupText.jobId}{activeJob.id}{backupText.created2}{formatDateTime(activeJob.created_at)}
            {activeJob.backup_id !== null ? backupText.backupId(activeJob.backup_id) : ""}
          </p>
          {activeJob.progress_message !== null && activeJob.progress_message.length > 0 && (
            <p className="m5-meta-line">{backupText.progress}{activeJob.progress_message}</p>
          )}
          {activeJob.error !== null && (
            <div className="m5-error-block" role="alert">
              <p>
                <code className="m5-code">{activeJob.error.code}</code>{commonText.colon}{activeJob.error.message}
              </p>
              {activeJob.error.hint !== null && activeJob.error.hint.length > 0 && (
                <p className="m5-muted">{backupText.hint}{activeJob.error.hint}</p>
              )}
            </div>
          )}
        </div>
      )}

      {/* ───────────── 备份列表 ───────────── */}
      <div className="m5-section-head">
        <h4 className="m5-section-title">{backupText.backups}</h4>
        <span className="m5-muted">{backupText.total}{backups.length}{backupText.items}</span>
      </div>
      {backupsError !== null && (
        <div className="m5-error-block" role="alert">
          <p>{backupText.loadingTheBackupListFailed}{backupsError}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
            {backupText.retry}
          </button>
        </div>
      )}
      {backupsLoading && backups.length === 0 && backupsError === null && (
        <p className="m5-muted">{backupText.loadingTheBackupList}</p>
      )}
      {!backupsLoading && backupsError === null && backups.length === 0 && (
        <p className="m5-empty">{backupText.noBackupsYetCreateOne}</p>
      )}
      <ul className="m5-list">
        {backups.map((backup, index) => {
          const desc = describeBackup(backup, index);
          const restoreOpen = restoreTarget?.backupId === backup.id;
          const target = restoreOpen ? restoreTarget : null;
          return (
            <li className="m5-item" key={backup.id}>
              <div className="m5-item-head">
                <div className="m5-title-row">
                  <span className="m5-item-title">{desc.title}</span>
                  <span className="m5-tag m5-mono">{backup.id.slice(0, 8)}</span>
                  {desc.tags.map((tag) => (
                    <span className="m5-badge m5-badge-accent" key={tag}>
                      {tag}
                    </span>
                  ))}
                </div>
                <div className="m5-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => openRestore(backup)}
                  >
                    {restoreOpen ? backupText.collapseRestore : backupText.previewRestore}
                  </button>
                  <a
                    className="btn btn-secondary btn-sm"
                    href={m5Api.backupExportUrl(backup.id)}
                    download={`${backup.id}.nxcbackup`}
                  >
                    {backupText.export}
                  </a>
                  <button
                    type="button"
                    className="btn btn-sm m5-btn-danger"
                    onClick={() => void handleDeleteBackup(backup)}
                    disabled={deleteBusyId === backup.id}
                  >
                    {deleteBusyId === backup.id ? backupText.deleting : backupText.delete}
                  </button>
                </div>
              </div>
              <p className="m5-text">{desc.summary}</p>
              <div className="m5-tag-row">
                <span className="m5-tag">{backupText.preset}{desc.presetLabel}</span>
                <span className="m5-tag">{backupText.scope}{desc.scopeLabel}</span>
                <span className="m5-tag">{backupText.size}{desc.sizeLabel}</span>
                <span className="m5-tag">{desc.secretsLabel}</span>
                <span className="m5-tag">{desc.sessionsLabel}</span>
                <span className="m5-tag">{desc.encryptedLabel}</span>
                {desc.importedLabel.length > 0 && <span className="m5-tag">{desc.importedLabel}</span>}
              </div>

              {target !== null && (
                <div className="m5-subcard">
                  <div className="m5-card-head">
                    <h5 className="m5-card-title">{backupText.restorePreviewAndConfirmation}</h5>
                    {backup.encrypted && <span className="m5-badge m5-badge-warn">{backupText.encryptedArchive}</span>}
                  </div>
                  <div className="m5-form-row">
                    <label className="m5-field m5-grow">
                      <span className="m5-field-label">
                        {backupText.restorePassword}{backup.encrypted ? backupText.requiredForAnEncryptedArchive : backupText.notEncryptedSoItCan}{commonText.closeParen}
                      </span>
                      <input
                        className="m5-input"
                        type="password"
                        autoComplete="off"
                        value={target.password}
                        placeholder={backup.encrypted ? backupText.enterTheArchivePassword : backupText.canStayEmpty}
                        onChange={(event) =>
                          patchRestore(backup.id, {
                            password: event.target.value,
                            preview: null,
                            error: null,
                          })
                        }
                      />
                    </label>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void handlePreviewRestore(backup, target)}
                      disabled={target.loading || target.creating}
                    >
                      {target.loading ? backupText.previewing : backupText.runPreview}
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => void handleConfirmRestore(backup, target)}
                      disabled={target.preview === null || target.loading || target.creating}
                      title={target.preview === null ? backupText.runThePreviewFirst : backupText.confirmRestore}
                    >
                      {target.creating ? backupText.creatingTheRestoreJob : backupText.confirmRestore}
                    </button>
                  </div>
                  <div className="m5-form-row">
                    <label className="m5-field m5-grow">
                      <span className="m5-field-label">{backupText.signerFingerprint}</span>
                      <input className="m5-input m5-mono" value={target.fingerprint} placeholder="xxxx-xxxx-xxxx-xxxx"
                        onChange={(event) => patchRestore(backup.id, { fingerprint: event.target.value })} />
                    </label>
                    <label className="m5-field">
                      <span className="m5-field-label">{backupText.databaseStrategy}</span>
                      <select className="m5-input" value={target.strategy}
                        onChange={(event) => patchRestore(backup.id, { strategy: event.target.value as RestoreTargetState["strategy"] })}>
                        <option value="">{backupText.strategyDefault}</option>
                        <option value="replace">{backupText.strategyReplace}</option>
                        <option value="merge">{backupText.strategyMerge}</option>
                      </select>
                    </label>
                    <label className="m5-field">
                      <span className="m5-field-label">{backupText.acknowledgeRisk}</span>
                      <input type="checkbox" checked={target.acknowledge}
                        onChange={(event) => patchRestore(backup.id, { acknowledge: event.target.checked })} />
                    </label>
                  </div>
                  <ErrorLine message={target.error} />
                  {target.preview !== null && (
                    <div className="m5-preview">
                      <div className="m5-stat-grid">
                        <div className="m5-stat">
                          <span>{backupText.entries}</span>
                          <strong>{target.preview.entries_count}</strong>
                        </div>
                        <div className="m5-stat">
                          <span>{backupText.totalSize}</span>
                          <strong>{formatBytes(target.preview.total_bytes)}</strong>
                        </div>
                        <div className="m5-stat">
                          <span>{backupText.containsSecrets}</span>
                          <strong>{target.preview.contains_secrets ? backupText.yes : backupText.no}</strong>
                        </div>
                        <div className="m5-stat">
                          <span>{backupText.containsSessions}</span>
                          <strong>{target.preview.include_sessions ? backupText.yes : backupText.no}</strong>
                        </div>
                      </div>
                      <p className="m5-meta-line m5-muted">
                        {backupText.preset}{target.preview.preset_label ?? target.preview.preset_id ?? backupText.unknown}{backupText.scope2}
                        {target.preview.scope === null
                          ? backupText.unknown
                          : target.preview.scope.mode === "all"
                            ? backupText.everything
                            : backupText.namedExecutors(target.preview.harnesses.join(commonText.listSep))}
                      </p>
                      <div>
                        <span className="m5-field-label">{backupText.contentCategories}</span>
                        {target.preview.categories.length === 0 ? (
                          <p className="m5-muted">{backupText.none}</p>
                        ) : (
                          <ul className="m5-bullet-list">
                            {target.preview.categories.map((entry) => (
                              <li key={`${entry.harness_id}/${entry.category}`}>
                                <span className="m5-mono">{entry.harness_id}</span> /{" "}
                                {backupCategoryLabel(entry.category)}{commonText.colon}{entry.files}{backupText.files}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      {target.preview.session_summary.length > 0 && (
                        <div>
                          <span className="m5-field-label">{backupText.sessionSummary}</span>
                          <ul className="m5-bullet-list">
                            {target.preview.session_summary.map((entry) => (
                              <li key={entry.harness_id}>
                                <span className="m5-mono">{entry.harness_id}</span>{backupText.text}{entry.sessions}{backupText.sessionsTurns}{" "}
                                {entry.turns}{backupText.events}{entry.events}{commonText.listSep}{formatBytes(entry.bytes)}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {target.preview.secrets_not_restored.length > 0 && (
                        <div>
                          <span className="m5-field-label">{backupText.secretItemsThatWonT}</span>
                          <ul className="m5-bullet-list">
                            {target.preview.secrets_not_restored.map((item) => (
                              <li key={item} className="m5-mono">
                                {item}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {target.preview.plugins_to_reinstall.length > 0 && (
                        <div>
                          <span className="m5-field-label">{backupText.pluginsThatNeedReinstallingNothing}</span>
                          <ul className="m5-bullet-list">
                            {target.preview.plugins_to_reinstall.map((entry) => (
                              <li key={entry.slot_id}>
                                {backupText.slot}<span className="m5-mono">{entry.slot_id}</span>{commonText.colon}
                                {entry.plugins.length === 0
                                  ? backupText.none
                                  : entry.plugins
                                      .map((plugin) => `${plugin.name}@${plugin.version}`)
                                      .join(commonText.listSep)}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {target.preview.signature !== undefined && (
                        <p className="m5-text">
                          {backupText.signature(target.preview.signature.status)}
                          {target.preview.signature.fingerprint !== null ? backupText.fingerprint(target.preview.signature.fingerprint) : ""}
                          {target.preview.signature.reason !== null ? ` · ${target.preview.signature.reason}` : ""}
                          {target.preview.restore_plan !== undefined
                            ? backupText.restorePlan(target.preview.restore_plan.files_new, target.preview.restore_plan.files_overwrite, target.preview.restore_plan.files_skipped.length, target.preview.restore_plan.credentials)
                            : ""}
                          {(target.preview.database ?? []).map((d) => backupText.databaseTables(d.kind, d.tables, d.rows)).join("")}
                        </p>
                      )}
                      {(target.preview.relogin_required ?? []).length > 0 && (
                        <p className="m5-text">{backupText.reloginRequired([...new Set((target.preview.relogin_required ?? []).map((r) => r.harness_id))].join(commonText.listSep))}</p>
                      )}
                      {(target.preview.redacted_secrets ?? []).length > 0 && (
                        <p className="m5-text">{backupText.redactedSecrets((target.preview.redacted_secrets ?? []).length, (target.preview.redacted_secrets ?? []).slice(0, 5).map((r) => backupText.redactedWhere(r.path, r.locator)).join(commonText.semi))}</p>
                      )}
                      {(target.preview.restore_plan?.files_skipped ?? []).length > 0 && (
                        <div>
                          <span className="m5-field-label">{backupText.skippedItems}</span>
                          <ul className="m5-bullet-list">
                            {(target.preview.restore_plan?.files_skipped ?? []).slice(0, 10).map((item) => (
                              <li key={item.path}><span className="m5-mono">{item.path}</span>{commonText.colon}{item.reason}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {target.preview.migration_note !== undefined && <p className="m5-muted">{target.preview.migration_note}</p>}
                      {target.preview.warnings.length > 0 && (
                        <div>
                          <span className="m5-field-label">{backupText.warnings}</span>
                          <ul className="m5-bullet-list">
                            {target.preview.warnings.map((warning) => (
                              <li key={warning}>{warning}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {/* ───────────── 导入备份 ───────────── */}
      <div className="m5-section-head">
        <h4 className="m5-section-title">{backupText.importABackup}</h4>
        <span className="m5-muted">{backupText.importANxcbackupArchiveFrom}</span>
      </div>
      <form className="m5-subcard" onSubmit={(event) => void handleImport(event)}>
        <div className="m5-form-row">
          <label className="m5-field m5-grow">
            <span className="m5-field-label">{backupText.archiveFilePath}</span>
            <input
              className="m5-input"
              type="text"
              value={importPath}
              placeholder={backupText.forExampleCBackupsXxx}
              onChange={(event) => setImportPath(event.target.value)}
            />
          </label>
          <button type="submit" className="btn btn-secondary btn-sm" disabled={importing}>
            {importing ? backupText.importing : backupText.import}
          </button>
        </div>
        <ErrorLine message={importError} />
      </form>

      {/* ───────────── 备份任务列表 ───────────── */}
      <div className="m5-section-head">
        <h4 className="m5-section-title">{backupText.backupJobsLatest20}</h4>
        <span className="m5-muted">kind / status / phase / error</span>
      </div>
      {jobsError !== null && <ErrorLine message={backupText.loadingBackupJobsFailed(jobsError)} />}
      {recentJobs.length === 0 ? (
        <p className="m5-empty">{backupText.noBackupOrRestoreJobs}</p>
      ) : (
        <ul className="m5-list">
          {recentJobs.map((job) => (
            <li className="m5-item m5-item-compact" key={job.id}>
              <div className="m5-title-row">
                <span className="m5-badge">{backupJobKindLabel(job.kind)}</span>
                <span className={`m5-badge m5-badge-${backupJobStatusTone(job.status)}`}>
                  {backupJobStatusLabel(job.status)}
                </span>
                <span className="m5-tag">{job.phase ?? "—"}</span>
                <span className="m5-muted">{formatDateTime(job.created_at)}</span>
                {job.backup_id !== null && (
                  <span className="m5-mono m5-muted">{backupText.backup}{job.backup_id.slice(0, 8)}</span>
                )}
              </div>
              {job.error !== null && (
                <p className="m5-error">
                  <code className="m5-code">{job.error.code}</code>{commonText.colon}{job.error.message}
                </p>
              )}
              {job.progress_message !== null && job.progress_message.length > 0 && (
                <p className="m5-meta-line m5-muted">{job.progress_message}</p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
