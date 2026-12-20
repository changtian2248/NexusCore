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
  BACKUP_PASSWORD_WARNING,
  BACKUP_PRESET_LABELS,
  BACKUP_RESTORE_CONFIRM_PREFIX,
  BACKUP_SECRETS_NOTE,
  BACKUP_SESSIONS_NOTE,
  backupCategoryLabel,
  backupJobKindLabel,
  backupJobStatusLabel,
  buildBackupBody,
  describeBackup,
  effectiveBackupCategories,
  formatBytes,
  formatDateTime,
} from "../logic.js";
import type { BackupFormInput, M5ToastFn } from "../logic.js";
import { ErrorLine, ErrorList, Notice, type UiNotice } from "../ui.js";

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
  if (length === 0) return "未设置密码";
  if (length < 8) return `强度：弱（当前 ${length} 个字符，至少需要 8 个）`;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((pattern) =>
    pattern.test(password),
  ).length;
  if (length >= 12 && classes >= 3) return `强度：强（${length} 个字符，${classes} 类字符）`;
  if (length >= 10 || classes >= 3) return `强度：中（${length} 个字符，${classes} 类字符）`;
  return `强度：偏弱（${length} 个字符，建议混合大小写/数字/符号）`;
}

function activeJobText(job: BackupJob): string {
  const kind = backupJobKindLabel(job.kind);
  const status = backupJobStatusLabel(job.status);
  const phase = job.phase !== null && job.phase.length > 0 ? ` · 阶段：${job.phase}` : "";
  return `${kind}任务 · ${status}${phase}`;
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
              const suffix = nextActive.backup_id !== null ? `：${nextActive.backup_id}` : "";
              report("success", `${backupJobKindLabel(nextActive.kind)}完成${suffix}`);
            } else if (nextActive.status === "failed") {
              const detail =
                nextActive.error !== null
                  ? `${nextActive.error.code}: ${nextActive.error.message}`
                  : "未知错误";
              report("error", `${backupJobKindLabel(nextActive.kind)}失败：${detail}`);
            } else {
              report("info", `${backupJobKindLabel(nextActive.kind)}已取消`);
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
    if (name.length === 0) errors.push("预设名称不能为空");
    else if (name.length > 40) errors.push("预设名称不能超过 40 字");
    if (categories.length === 0) errors.push("至少勾选 1 个内容类别（或先在下方自定义备份中勾选类别）");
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
      report("success", `已保存我的预设：${saved.name}`);
    } catch (cause) {
      if (!mountedRef.current) return;
      setPresetErrors([m5ErrorMessage(cause)]);
    } finally {
      if (mountedRef.current) setSavingPreset(false);
    }
  };

  const handleDeletePreset = async (preset: UserBackupPreset): Promise<void> => {
    if (presetBusyId !== null) return;
    if (!window.confirm(`确认删除我的预设「${preset.name}」？`)) return;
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
      report("success", `已删除我的预设：${preset.name}`);
    } catch (cause) {
      if (!mountedRef.current) return;
      report("error", `删除预设失败：${m5ErrorMessage(cause)}`);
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
      report("info", `已创建${backupJobKindLabel(job.kind)}任务，正在后台执行…`);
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
    if (!window.confirm(`${BACKUP_RESTORE_CONFIRM_PREFIX}（${backup.id}）？`)) return;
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
      report("info", `已创建恢复任务（备份 ${backup.id}），正在后台执行…`);
    } catch (cause) {
      if (!mountedRef.current) return;
      patchRestore(backup.id, { creating: false, error: m5ErrorMessage(cause) });
    }
  };

  const handleDeleteBackup = async (backup: BackupSummary): Promise<void> => {
    if (deleteBusyId !== null) return;
    if (!window.confirm(`确认删除备份 ${backup.id}？归档文件将被移除且不可恢复。`)) return;
    setDeleteBusyId(backup.id);
    try {
      await m5Api.deleteBackup(backup.id);
      if (!mountedRef.current) return;
      if (restoreTarget?.backupId === backup.id) setRestoreTarget(null);
      report("success", `已删除备份：${backup.id}`);
      reload();
    } catch (cause) {
      if (!mountedRef.current) return;
      report("error", `删除备份失败：${m5ErrorMessage(cause)}`);
    } finally {
      if (mountedRef.current) setDeleteBusyId(null);
    }
  };

  const handleImport = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (importing) return;
    const path = importPath.trim();
    if (path.length === 0) {
      setImportError("请输入要导入的归档文件路径");
      return;
    }
    setImportError(null);
    setImporting(true);
    try {
      const imported = await m5Api.importBackup(path);
      if (!mountedRef.current) return;
      setImportPath("");
      report("success", `已导入备份：${imported.id}`);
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
    <section className="m5-panel" aria-label="备份与恢复">
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">备份与恢复</h3>
          <p className="m5-hint">
            默认不含密钥；含密钥的备份必须设置密码并整包加密。备份/恢复为后台任务，恢复前自动生成预备份。
          </p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={reload} disabled={backupsLoading}>
          刷新
        </button>
      </div>

      <Notice notice={notice} onDismiss={() => setNotice(null)} />

      {/* ───────────── 预设卡片 ───────────── */}
      <div className="m5-section-head">
        <h4 className="m5-section-title">备份预设</h4>
        <span className="m5-muted">内置 3 个 + 我的预设</span>
      </div>
      {presetsError !== null && (
        <div className="m5-error-block" role="alert">
          <p>加载备份预设失败：{presetsError}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
            重试
          </button>
        </div>
      )}
      {presets === null && presetsError === null && <p className="m5-muted">正在加载备份预设…</p>}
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
                      <span className="m5-badge m5-badge-warn">含密钥 · 强制密码</span>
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
                    <span className="m5-badge m5-badge-accent">我的预设</span>
                    <button
                      type="button"
                      className="btn btn-sm m5-btn-danger"
                      onClick={() => void handleDeletePreset(preset)}
                      disabled={presetBusyId === preset.id}
                    >
                      {presetBusyId === preset.id ? "删除中…" : "删除"}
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
                <p className="m5-muted">创建：{formatDateTime(preset.created_at)}</p>
              </article>
            ))}
          </div>

          <form className="m5-subcard" onSubmit={(event) => void handleSavePreset(event)}>
            <div className="m5-card-head">
              <h5 className="m5-card-title">另存为我的预设（从当前自定义类别保存）</h5>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setPresetCategories([...customCategories])}
                disabled={customCategories.length === 0}
                title={customCategories.length === 0 ? "请先在下方「自定义备份」勾选类别" : "带入下方自定义类别"}
              >
                带入当前自定义类别
              </button>
            </div>
            <div className="m5-form-row">
              <label className="m5-field m5-grow">
                <span className="m5-field-label">预设名称（1..40 字）</span>
                <input
                  className="m5-input"
                  type="text"
                  value={presetName}
                  maxLength={40}
                  placeholder="例如：我的日常备份"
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
                    {backupCategoryLabel(category)}（{category}）
                  </span>
                </label>
              ))}
            </div>
            <ErrorList errors={presetErrors} />
            <div className="m5-form-actions">
              <button type="submit" className="btn btn-secondary btn-sm" disabled={savingPreset}>
                {savingPreset ? "正在保存…" : "保存为我的预设"}
              </button>
            </div>
          </form>
        </>
      )}

      {/* ───────────── 新建备份 ───────────── */}
      <div className="m5-section-head">
        <h4 className="m5-section-title">新建备份</h4>
        <span className="m5-muted">范围 → 预设 → 会话 → 密码</span>
      </div>
      <form className="m5-card" onSubmit={(event) => void handleCreateBackup(event)}>
        <div className="m5-form-grid">
          <div className="m5-field m5-field-full">
            <span className="m5-field-label">备份范围</span>
            <div className="m5-check-row">
              <label className="m5-check">
                <input
                  type="radio"
                  name="m5-backup-scope"
                  checked={scopeMode === "all"}
                  onChange={() => setScopeMode("all")}
                />
                <span>全量（all）</span>
              </label>
              <label className="m5-check">
                <input
                  type="radio"
                  name="m5-backup-scope"
                  checked={scopeMode === "harnesses"}
                  onChange={() => setScopeMode("harnesses")}
                />
                <span>指定执行器（harnesses，至少选 1 个）</span>
              </label>
            </div>
            {scopeMode === "harnesses" && (
              <div className="m5-check-grid">
                {harnessIds.length === 0 ? (
                  <p className="m5-muted">
                    {overviewError !== null
                      ? `加载执行器列表失败：${overviewError}`
                      : "正在加载执行器列表…"}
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
            <span className="m5-field-label">备份预设</span>
            <select
              className="m5-select"
              value={presetChoice}
              onChange={(event) => setPresetChoice(event.target.value)}
            >
              {(["settings", "standard", "full"] as const).map((id) => (
                <option key={id} value={id}>
                  {BACKUP_PRESET_LABELS[id]}（{id}）
                </option>
              ))}
              <option value="custom">自定义备份（custom）</option>
              {presets?.user.map((preset) => (
                <option key={preset.id} value={`user:${preset.id}`}>
                  我的预设：{preset.name}
                </option>
              )) ?? null}
            </select>
          </label>

          <div className="m5-field">
            <span className="m5-field-label">本次生效类别</span>
            <div className="m5-tag-row">
              {effectiveCategories.length === 0 ? (
                <span className="m5-muted">（未选择类别）</span>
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
              <span className="m5-field-label">自定义类别 custom_categories（至少选 1 个）</span>
              <div className="m5-check-grid">
                {BACKUP_CATEGORIES.map((category) => (
                  <label className="m5-check" key={category}>
                    <input
                      type="checkbox"
                      checked={customCategories.includes(category)}
                      onChange={() => toggleCategory(customCategories, category, setCustomCategories)}
                    />
                    <span>
                      {backupCategoryLabel(category)}（{category}）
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
              <span>包含会话记录 include_sessions（默认关闭）</span>
            </label>
            <p className="m5-hint">{BACKUP_SESSIONS_NOTE}</p>
            {includeSessions && (
              <label className="m5-check">
                <input
                  type="checkbox"
                  checked={includePrivateSessions}
                  onChange={(event) => setIncludePrivateSessions(event.target.checked)}
                />
                <span>连私有 / 关了记忆的会话也包含 include_private_sessions（默认不包含）</span>
              </label>
            )}
          </div>

          <label className="m5-field">
            <span className="m5-field-label">
              密码 password（{containsSecrets ? "含密钥：必填" : "可选"}）
            </span>
            <input
              className="m5-input"
              type="password"
              autoComplete="new-password"
              value={password}
              placeholder={containsSecrets ? "至少 8 个字符" : "留空表示不加密"}
              onChange={(event) => setPassword(event.target.value)}
            />
            <span className="m5-hint">{passwordStrengthHint(password)}</span>
          </label>
          <label className="m5-field">
            <span className="m5-field-label">确认密码（两次输入需一致）</span>
            <input
              className="m5-input"
              type="password"
              autoComplete="new-password"
              value={passwordConfirm}
              placeholder="再次输入密码"
              onChange={(event) => setPasswordConfirm(event.target.value)}
            />
          </label>
          {containsSecrets && <p className="m5-warn-text m5-field-full">{BACKUP_SECRETS_NOTE}</p>}
          {password.length > 0 && <p className="m5-warn-text m5-field-full">{BACKUP_PASSWORD_WARNING}</p>}
        </div>

        <ErrorList errors={formErrors} />
        <div className="m5-form-actions">
          <button type="submit" className="btn btn-primary btn-sm" disabled={submitting}>
            {submitting ? "正在创建备份任务…" : "开始备份"}
          </button>
          <span className="m5-hint">提交后由后台任务执行；进度在下方与任务列表展示。</span>
        </div>
      </form>

      {/* ───────────── 当前任务进度 ───────────── */}
      {activeJob !== null && (
        <div className="m5-subcard" role="status">
          <div className="m5-card-head">
            <h4 className="m5-card-title">当前任务进度</h4>
            <div className="m5-badge-row">
              <span className={`m5-badge m5-badge-${backupJobStatusTone(activeJob.status)}`}>
                {backupJobStatusLabel(activeJob.status)}
              </span>
              {isActiveJob(activeJob) && <span className="m5-badge m5-badge-warn">每 1.5 秒刷新</span>}
            </div>
          </div>
          <p className="m5-text">{activeJobText(activeJob)}</p>
          <p className="m5-meta-line m5-muted">
            任务 ID：{activeJob.id} · 创建：{formatDateTime(activeJob.created_at)}
            {activeJob.backup_id !== null ? ` · 备份 ID：${activeJob.backup_id}` : ""}
          </p>
          {activeJob.progress_message !== null && activeJob.progress_message.length > 0 && (
            <p className="m5-meta-line">进度消息：{activeJob.progress_message}</p>
          )}
          {activeJob.error !== null && (
            <div className="m5-error-block" role="alert">
              <p>
                <code className="m5-code">{activeJob.error.code}</code>：{activeJob.error.message}
              </p>
              {activeJob.error.hint !== null && activeJob.error.hint.length > 0 && (
                <p className="m5-muted">提示：{activeJob.error.hint}</p>
              )}
            </div>
          )}
        </div>
      )}

      {/* ───────────── 备份列表 ───────────── */}
      <div className="m5-section-head">
        <h4 className="m5-section-title">备份列表</h4>
        <span className="m5-muted">共 {backups.length} 条</span>
      </div>
      {backupsError !== null && (
        <div className="m5-error-block" role="alert">
          <p>加载备份列表失败：{backupsError}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
            重试
          </button>
        </div>
      )}
      {backupsLoading && backups.length === 0 && backupsError === null && (
        <p className="m5-muted">正在加载备份列表…</p>
      )}
      {!backupsLoading && backupsError === null && backups.length === 0 && (
        <p className="m5-empty">暂无备份。可在上方新建备份，或从下方导入已有归档。</p>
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
                    {restoreOpen ? "收起恢复" : "预览恢复"}
                  </button>
                  <a
                    className="btn btn-secondary btn-sm"
                    href={m5Api.backupExportUrl(backup.id)}
                    download={`${backup.id}.nxcbackup`}
                  >
                    导出
                  </a>
                  <button
                    type="button"
                    className="btn btn-sm m5-btn-danger"
                    onClick={() => void handleDeleteBackup(backup)}
                    disabled={deleteBusyId === backup.id}
                  >
                    {deleteBusyId === backup.id ? "删除中…" : "删除"}
                  </button>
                </div>
              </div>
              <p className="m5-text">{desc.summary}</p>
              <div className="m5-tag-row">
                <span className="m5-tag">预设：{desc.presetLabel}</span>
                <span className="m5-tag">范围：{desc.scopeLabel}</span>
                <span className="m5-tag">大小：{desc.sizeLabel}</span>
                <span className="m5-tag">{desc.secretsLabel}</span>
                <span className="m5-tag">{desc.sessionsLabel}</span>
                <span className="m5-tag">{desc.encryptedLabel}</span>
                {desc.importedLabel.length > 0 && <span className="m5-tag">{desc.importedLabel}</span>}
              </div>

              {target !== null && (
                <div className="m5-subcard">
                  <div className="m5-card-head">
                    <h5 className="m5-card-title">恢复预览与确认</h5>
                    {backup.encrypted && <span className="m5-badge m5-badge-warn">加密归档</span>}
                  </div>
                  <div className="m5-form-row">
                    <label className="m5-field m5-grow">
                      <span className="m5-field-label">
                        恢复密码（{backup.encrypted ? "加密归档必填" : "未加密可留空"}）
                      </span>
                      <input
                        className="m5-input"
                        type="password"
                        autoComplete="off"
                        value={target.password}
                        placeholder={backup.encrypted ? "输入归档密码" : "可留空"}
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
                      {target.loading ? "正在预览…" : "执行预览"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => void handleConfirmRestore(backup, target)}
                      disabled={target.preview === null || target.loading || target.creating}
                      title={target.preview === null ? "请先执行预览" : "确认恢复"}
                    >
                      {target.creating ? "正在创建恢复任务…" : "确认恢复"}
                    </button>
                  </div>
                  <div className="m5-form-row">
                    <label className="m5-field m5-grow">
                      <span className="m5-field-label">签名者指纹（换机恢复时核对源机器指纹后填，平时留空）</span>
                      <input className="m5-input m5-mono" value={target.fingerprint} placeholder="xxxx-xxxx-xxxx-xxxx"
                        onChange={(event) => patchRestore(backup.id, { fingerprint: event.target.value })} />
                    </label>
                    <label className="m5-field">
                      <span className="m5-field-label">数据库策略</span>
                      <select className="m5-input" value={target.strategy}
                        onChange={(event) => patchRestore(backup.id, { strategy: event.target.value as RestoreTargetState["strategy"] })}>
                        <option value="">默认（整库包替换，其余合并）</option>
                        <option value="replace">替换</option>
                        <option value="merge">合并</option>
                      </select>
                    </label>
                    <label className="m5-field">
                      <span className="m5-field-label">我知道风险（旧包/未验签隔离预览）</span>
                      <input type="checkbox" checked={target.acknowledge}
                        onChange={(event) => patchRestore(backup.id, { acknowledge: event.target.checked })} />
                    </label>
                  </div>
                  <ErrorLine message={target.error} />
                  {target.preview !== null && (
                    <div className="m5-preview">
                      <div className="m5-stat-grid">
                        <div className="m5-stat">
                          <span>条目数</span>
                          <strong>{target.preview.entries_count}</strong>
                        </div>
                        <div className="m5-stat">
                          <span>总大小</span>
                          <strong>{formatBytes(target.preview.total_bytes)}</strong>
                        </div>
                        <div className="m5-stat">
                          <span>含密钥</span>
                          <strong>{target.preview.contains_secrets ? "是" : "否"}</strong>
                        </div>
                        <div className="m5-stat">
                          <span>含会话</span>
                          <strong>{target.preview.include_sessions ? "是" : "否"}</strong>
                        </div>
                      </div>
                      <p className="m5-meta-line m5-muted">
                        预设：{target.preview.preset_label ?? target.preview.preset_id ?? "未知"} · 范围：
                        {target.preview.scope === null
                          ? "未知"
                          : target.preview.scope.mode === "all"
                            ? "全量"
                            : `指定执行器：${target.preview.harnesses.join("、")}`}
                      </p>
                      <div>
                        <span className="m5-field-label">内容类别</span>
                        {target.preview.categories.length === 0 ? (
                          <p className="m5-muted">（无）</p>
                        ) : (
                          <ul className="m5-bullet-list">
                            {target.preview.categories.map((entry) => (
                              <li key={`${entry.harness_id}/${entry.category}`}>
                                <span className="m5-mono">{entry.harness_id}</span> /{" "}
                                {backupCategoryLabel(entry.category)}：{entry.files} 个文件
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      {target.preview.session_summary.length > 0 && (
                        <div>
                          <span className="m5-field-label">会话摘要</span>
                          <ul className="m5-bullet-list">
                            {target.preview.session_summary.map((entry) => (
                              <li key={entry.harness_id}>
                                <span className="m5-mono">{entry.harness_id}</span>：会话 {entry.sessions}、轮次{" "}
                                {entry.turns}、事件 {entry.events}、{formatBytes(entry.bytes)}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {target.preview.secrets_not_restored.length > 0 && (
                        <div>
                          <span className="m5-field-label">不会恢复的密钥项</span>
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
                          <span className="m5-field-label">需要重装的插件（不会自动联网下载）</span>
                          <ul className="m5-bullet-list">
                            {target.preview.plugins_to_reinstall.map((entry) => (
                              <li key={entry.slot_id}>
                                槽位 <span className="m5-mono">{entry.slot_id}</span>：
                                {entry.plugins.length === 0
                                  ? "（无）"
                                  : entry.plugins
                                      .map((plugin) => `${plugin.name}@${plugin.version}`)
                                      .join("、")}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {target.preview.signature !== undefined && (
                        <p className="m5-text">
                          签名：{target.preview.signature.status}
                          {target.preview.signature.fingerprint !== null ? ` · 指纹 ${target.preview.signature.fingerprint}` : ""}
                          {target.preview.signature.reason !== null ? ` · ${target.preview.signature.reason}` : ""}
                          {target.preview.restore_plan !== undefined
                            ? ` · 新文件 ${target.preview.restore_plan.files_new}、覆盖 ${target.preview.restore_plan.files_overwrite}、跳过 ${target.preview.restore_plan.files_skipped.length}、API Key ${target.preview.restore_plan.credentials} 把`
                            : ""}
                          {(target.preview.database ?? []).map((d) => ` · ${d.kind} ${d.tables} 张表/${d.rows} 行`).join("")}
                        </p>
                      )}
                      {(target.preview.relogin_required ?? []).length > 0 && (
                        <p className="m5-text">需要重新登录：{[...new Set((target.preview.relogin_required ?? []).map((r) => r.harness_id))].join("、")}（OAuth 登录态不进包）</p>
                      )}
                      {(target.preview.redacted_secrets ?? []).length > 0 && (
                        <p className="m5-text">已遮盖的秘密 {(target.preview.redacted_secrets ?? []).length} 处：{(target.preview.redacted_secrets ?? []).slice(0, 5).map((r) => `${r.path} 的 ${r.locator}`).join("；")}</p>
                      )}
                      {(target.preview.restore_plan?.files_skipped ?? []).length > 0 && (
                        <div>
                          <span className="m5-field-label">会跳过的项</span>
                          <ul className="m5-bullet-list">
                            {(target.preview.restore_plan?.files_skipped ?? []).slice(0, 10).map((item) => (
                              <li key={item.path}><span className="m5-mono">{item.path}</span>：{item.reason}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {target.preview.migration_note !== undefined && <p className="m5-muted">{target.preview.migration_note}</p>}
                      {target.preview.warnings.length > 0 && (
                        <div>
                          <span className="m5-field-label">警告</span>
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
        <h4 className="m5-section-title">导入备份</h4>
        <span className="m5-muted">从本机路径导入 .zip 备份（旧 .nxcbackup 只读兼容）</span>
      </div>
      <form className="m5-subcard" onSubmit={(event) => void handleImport(event)}>
        <div className="m5-form-row">
          <label className="m5-field m5-grow">
            <span className="m5-field-label">归档文件路径</span>
            <input
              className="m5-input"
              type="text"
              value={importPath}
              placeholder="例如 C:\backups\xxx.nxcbackup"
              onChange={(event) => setImportPath(event.target.value)}
            />
          </label>
          <button type="submit" className="btn btn-secondary btn-sm" disabled={importing}>
            {importing ? "正在导入…" : "导入"}
          </button>
        </div>
        <ErrorLine message={importError} />
      </form>

      {/* ───────────── 备份任务列表 ───────────── */}
      <div className="m5-section-head">
        <h4 className="m5-section-title">备份任务（最近 20 条）</h4>
        <span className="m5-muted">kind / status / phase / error</span>
      </div>
      {jobsError !== null && <ErrorLine message={`加载备份任务失败：${jobsError}`} />}
      {recentJobs.length === 0 ? (
        <p className="m5-empty">暂无备份或恢复任务。</p>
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
                  <span className="m5-mono m5-muted">备份 {job.backup_id.slice(0, 8)}</span>
                )}
              </div>
              {job.error !== null && (
                <p className="m5-error">
                  <code className="m5-code">{job.error.code}</code>：{job.error.message}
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
