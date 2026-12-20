import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { CapabilityProfile } from "@nexuscore/contracts";
import { m5Api, m5ErrorMessage } from "../api.js";
import {
  buildCreateProfileBody,
  buildPatchProfileBody,
  formatDateTime,
  formatTokenCount,
  profileFormDefaults,
  profileSourceLabel,
  profileToForm,
} from "../logic.js";
import type { M5ToastFn } from "../strings.js";
import { ErrorLine, ErrorList, Notice, type UiNotice } from "../ui.js";

export interface ProfilesPanelProps {
  readonly refreshNonce?: number | undefined;
  readonly onToast?: M5ToastFn | undefined;
}

function bindCombo(profile: CapabilityProfile): string {
  const parts: string[] = [];
  if (profile.harness_slot !== null) parts.push(`slot=${profile.harness_slot}`);
  if (profile.harness_profile !== null) parts.push(`profile=${profile.harness_profile}`);
  if (profile.provider !== null) parts.push(`provider=${profile.provider}`);
  if (profile.model !== null) parts.push(`model=${profile.model}`);
  if (profile.effort !== null) parts.push(`effort=${profile.effort}`);
  return parts.length > 0 ? parts.join(" · ") : "默认组合";
}

function RatingSelect({
  label,
  value,
  onChange,
}: {
  readonly label: string;
  readonly value: number;
  readonly onChange: (next: number) => void;
}) {
  return (
    <label className="m5-field">
      <span className="m5-field-label">{label}</span>
      <select
        className="m5-select"
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
      >
        {[1, 2, 3, 4, 5].map((score) => (
          <option key={score} value={score}>
            {score}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * 模型画像面板：
 * - listProfiles 卡片：label / harness / 组合 / 主观评分 / notes / strengths / weaknesses / best_for /
 *   flagship / observed.sample_count 与 avg_tokens / source / user_overridden；
 * - 编辑（label、三个 1..5 评分、标签逗号输入、notes、flagship）→ patchProfile（只传变更字段）；
 * - 新建（harness_id 来自 overview、model/provider/effort 可选、label、默认主观分）→ createProfile；
 * - 重置 resetProfile（确认）；逐项错误展示。
 */
export function ProfilesPanel({ refreshNonce = 0, onToast }: ProfilesPanelProps) {
  const [profiles, setProfiles] = useState<readonly CapabilityProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [harnessIds, setHarnessIds] = useState<readonly string[]>([]);
  const [harnessError, setHarnessError] = useState<string | null>(null);
  const [notice, setNotice] = useState<UiNotice | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [showCreate, setShowCreate] = useState(false);
  const [newForm, setNewForm] = useState(() => profileFormDefaults());
  const [createErrors, setCreateErrors] = useState<readonly string[]>([]);
  const [creating, setCreating] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState(() => profileFormDefaults());
  const [editErrors, setEditErrors] = useState<readonly string[]>([]);
  const [savingEdit, setSavingEdit] = useState(false);
  const [resetBusyId, setResetBusyId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadError(null);
    m5Api
      .listProfiles()
      .then((next) => {
        if (!alive) return;
        setProfiles(next);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setLoadError(m5ErrorMessage(cause));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [refreshNonce, reloadNonce]);

  useEffect(() => {
    let alive = true;
    setHarnessError(null);
    m5Api
      .installOverview()
      .then((overview) => {
        if (!alive) return;
        const ids = overview.harnesses.map((item) => item.harness_id);
        setHarnessIds(ids);
        const first = ids[0] ?? "";
        setNewForm((previous) =>
          previous.harness_id.length === 0 ? { ...previous, harness_id: first } : previous,
        );
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setHarnessError(m5ErrorMessage(cause));
      });
    return () => {
      alive = false;
    };
  }, [refreshNonce, reloadNonce]);

  const harnessOptions = useMemo(() => {
    const out: string[] = [...harnessIds];
    for (const item of profiles) {
      if (!out.includes(item.harness_id)) out.push(item.harness_id);
    }
    return out;
  }, [harnessIds, profiles]);

  const reload = (): void => {
    setReloadNonce((value) => value + 1);
  };

  const report = (kind: UiNotice["kind"], message: string): void => {
    setNotice({ kind, message });
    onToast?.(kind, message);
  };

  const startEdit = (profile: CapabilityProfile): void => {
    setEditingId(profile.id);
    setEditForm(profileToForm(profile));
    setEditErrors([]);
  };

  const cancelEdit = (): void => {
    setEditingId(null);
    setEditErrors([]);
  };

  const handleSaveEdit = async (
    event: FormEvent<HTMLFormElement>,
    profile: CapabilityProfile,
  ): Promise<void> => {
    event.preventDefault();
    if (savingEdit) return;
    const built = buildPatchProfileBody(profile, editForm);
    if (!built.ok) {
      setEditErrors(built.errors);
      return;
    }
    setEditErrors([]);
    setSavingEdit(true);
    try {
      const updated = await m5Api.patchProfile(profile.id, built.body);
      if (!mountedRef.current) return;
      setProfiles((previous) => previous.map((item) => (item.id === updated.id ? updated : item)));
      setEditingId(null);
      report("success", `画像已保存：${updated.label}`);
    } catch (cause) {
      if (!mountedRef.current) return;
      setEditErrors([m5ErrorMessage(cause)]);
    } finally {
      if (mountedRef.current) setSavingEdit(false);
    }
  };

  const handleCreate = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (creating) return;
    const built = buildCreateProfileBody(newForm);
    if (!built.ok) {
      setCreateErrors(built.errors);
      return;
    }
    setCreateErrors([]);
    setCreating(true);
    try {
      const created = await m5Api.createProfile(built.body);
      if (!mountedRef.current) return;
      setProfiles((previous) => [...previous, created]);
      setNewForm(profileFormDefaults(newForm.harness_id));
      setShowCreate(false);
      report("success", `已新建画像：${created.label}`);
    } catch (cause) {
      if (!mountedRef.current) return;
      setCreateErrors([m5ErrorMessage(cause)]);
    } finally {
      if (mountedRef.current) setCreating(false);
    }
  };

  const handleReset = async (profile: CapabilityProfile): Promise<void> => {
    if (resetBusyId !== null) return;
    if (!window.confirm(`确认将画像「${profile.label}」重置为默认？`)) return;
    setResetBusyId(profile.id);
    try {
      const updated = await m5Api.resetProfile(profile.id);
      if (!mountedRef.current) return;
      setProfiles((previous) => previous.map((item) => (item.id === updated.id ? updated : item)));
      if (editingId === profile.id) {
        setEditingId(null);
        setEditErrors([]);
      }
      report("success", `画像已重置：${updated.label}`);
    } catch (cause) {
      if (!mountedRef.current) return;
      report("error", `重置画像失败：${m5ErrorMessage(cause)}`);
    } finally {
      if (mountedRef.current) setResetBusyId(null);
    }
  };

  const renderProfileFormFields = (
    form: typeof newForm,
    onChange: (next: typeof newForm) => void,
    options: { readonly withCombo: boolean },
  ) => (
    <>
      <div className="m5-form-grid">
        {options.withCombo && (
          <>
            <label className="m5-field">
              <span className="m5-field-label">执行器（harness_id）</span>
              <select
                className="m5-select"
                value={form.harness_id}
                onChange={(event) => onChange({ ...form, harness_id: event.target.value })}
              >
                <option value="">请选择执行器</option>
                {harnessOptions.map((harnessId) => (
                  <option key={harnessId} value={harnessId}>
                    {harnessId}
                  </option>
                ))}
              </select>
            </label>
            <label className="m5-field">
              <span className="m5-field-label">模型（可选）</span>
              <input
                className="m5-input"
                type="text"
                value={form.model ?? ""}
                placeholder="如 deepseek-chat / gpt-6-luna"
                onChange={(event) => onChange({ ...form, model: event.target.value })}
              />
            </label>
            <label className="m5-field">
              <span className="m5-field-label">供应商 provider（可选）</span>
              <input
                className="m5-input"
                type="text"
                value={form.provider ?? ""}
                placeholder="如 deepseek / openai"
                onChange={(event) => onChange({ ...form, provider: event.target.value })}
              />
            </label>
            <label className="m5-field">
              <span className="m5-field-label">effort（可选）</span>
              <input
                className="m5-input"
                type="text"
                value={form.effort ?? ""}
                placeholder="如 low / medium / high / max"
                onChange={(event) => onChange({ ...form, effort: event.target.value })}
              />
            </label>
          </>
        )}
        <label className="m5-field m5-field-full">
          <span className="m5-field-label">画像名称（label）</span>
          <input
            className="m5-input"
            type="text"
            value={form.label}
            maxLength={80}
            placeholder="例如：DSH 深度思考画像"
            onChange={(event) => onChange({ ...form, label: event.target.value })}
          />
        </label>
        <RatingSelect
          label="质量（1..5）"
          value={form.quality}
          onChange={(quality) => onChange({ ...form, quality })}
        />
        <RatingSelect
          label="速度（1..5）"
          value={form.speed}
          onChange={(speed) => onChange({ ...form, speed })}
        />
        <RatingSelect
          label="成本（1..5，越高越省）"
          value={form.cost}
          onChange={(cost) => onChange({ ...form, cost })}
        />
        <label className="m5-field m5-field-check">
          <span className="m5-field-label">旗舰（flagship）</span>
          <label className="m5-check">
            <input
              type="checkbox"
              checked={form.flagship === true}
              onChange={(event) => onChange({ ...form, flagship: event.target.checked })}
            />
            <span>标记为旗舰画像</span>
          </label>
        </label>
        <label className="m5-field m5-field-full">
          <span className="m5-field-label">优势 strengths（英文/中文逗号分隔）</span>
          <input
            className="m5-input"
            type="text"
            value={typeof form.strengths === "string" ? form.strengths : ""}
            placeholder="如：代码, 中文, 长上下文"
            onChange={(event) => onChange({ ...form, strengths: event.target.value })}
          />
        </label>
        <label className="m5-field m5-field-full">
          <span className="m5-field-label">劣势 weaknesses（英文/中文逗号分隔）</span>
          <input
            className="m5-input"
            type="text"
            value={typeof form.weaknesses === "string" ? form.weaknesses : ""}
            placeholder="如：长上下文"
            onChange={(event) => onChange({ ...form, weaknesses: event.target.value })}
          />
        </label>
        <label className="m5-field m5-field-full">
          <span className="m5-field-label">最适合 best_for（英文/中文逗号分隔）</span>
          <input
            className="m5-input"
            type="text"
            value={typeof form.best_for === "string" ? form.best_for : ""}
            placeholder="如：日常开发, 重构"
            onChange={(event) => onChange({ ...form, best_for: event.target.value })}
          />
        </label>
        <label className="m5-field m5-field-full">
          <span className="m5-field-label">备注 notes</span>
          <textarea
            className="m5-textarea"
            value={form.notes ?? ""}
            maxLength={4000}
            rows={3}
            placeholder="主观备注（最多 4000 字）"
            onChange={(event) => onChange({ ...form, notes: event.target.value })}
          />
        </label>
      </div>
    </>
  );

  return (
    <section className="m5-panel" aria-label="模型画像">
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">模型画像</h3>
          <p className="m5-hint">
            主观评分与备注可在此编辑；实测聚合（sample_count / avg_tokens 等）由程序维护，不可直接修改。
          </p>
        </div>
        <div className="m5-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={reload}
            disabled={loading}
          >
            刷新
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setShowCreate((value) => !value);
              setCreateErrors([]);
            }}
          >
            {showCreate ? "收起新建表单" : "新建画像"}
          </button>
        </div>
      </div>

      <Notice notice={notice} onDismiss={() => setNotice(null)} />
      {harnessError !== null && (
        <ErrorLine message={`加载执行器列表失败（可选执行器可能不完整）：${harnessError}`} />
      )}

      {showCreate && (
        <form className="m5-card" onSubmit={(event) => void handleCreate(event)}>
          <div className="m5-card-head">
            <h4 className="m5-card-title">新建画像</h4>
            <span className="m5-muted">默认主观评分 3 / 3 / 3</span>
          </div>
          {renderProfileFormFields(newForm, setNewForm, { withCombo: true })}
          {harnessOptions.length === 0 && (
            <p className="m5-warn-text">尚未获取到可用执行器列表，请先刷新或检查安装中心。</p>
          )}
          <ErrorList errors={createErrors} />
          <div className="m5-form-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={creating}>
              {creating ? "正在创建…" : "创建画像"}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                setShowCreate(false);
                setCreateErrors([]);
              }}
              disabled={creating}
            >
              取消
            </button>
          </div>
        </form>
      )}

      {loadError !== null && (
        <div className="m5-error-block" role="alert">
          <p>加载画像列表失败：{loadError}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
            重试
          </button>
        </div>
      )}
      {loading && profiles.length === 0 && loadError === null && (
        <p className="m5-muted">正在加载模型画像…</p>
      )}
      {!loading && loadError === null && profiles.length === 0 && (
        <p className="m5-empty">暂无模型画像。可点击「新建画像」创建第一条主观画像。</p>
      )}

      <ul className="m5-list">
        {profiles.map((profile) => {
          const isEditing = editingId === profile.id;
          const observed = profile.observed;
          const subjective = profile.subjective;
          return (
            <li className="m5-item" key={profile.id}>
              <div className="m5-item-head">
                <div className="m5-title-row">
                  <span className="m5-item-title">{profile.label}</span>
                  <span className="m5-tag m5-mono">{profile.harness_id}</span>
                  {subjective.flagship && <span className="m5-badge m5-badge-accent">旗舰</span>}
                  <span className="m5-badge">来源：{profileSourceLabel(profile.source)}</span>
                  {profile.user_overridden && <span className="m5-badge m5-badge-warn">用户已覆盖</span>}
                </div>
                <div className="m5-actions">
                  {isEditing ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={cancelEdit}
                      disabled={savingEdit}
                    >
                      取消编辑
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => startEdit(profile)}
                    >
                      编辑
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm m5-btn-danger"
                    onClick={() => void handleReset(profile)}
                    disabled={resetBusyId === profile.id || isEditing}
                  >
                    {resetBusyId === profile.id ? "重置中…" : "重置"}
                  </button>
                </div>
              </div>

              <p className="m5-meta-line m5-muted">
                组合：{bindCombo(profile)} · 更新：{formatDateTime(profile.updated_at)}
              </p>
              <div className="m5-tag-row">
                <span className="m5-tag">质量 {subjective.ratings.quality}/5</span>
                <span className="m5-tag">速度 {subjective.ratings.speed}/5</span>
                <span className="m5-tag">成本 {subjective.ratings.cost}/5</span>
                <span className="m5-tag">实测样本 {observed.sample_count}</span>
                <span className="m5-tag">
                  平均 tokens {observed.avg_tokens === null ? "—" : formatTokenCount(observed.avg_tokens)}
                </span>
              </div>
              {subjective.strengths.length > 0 && (
                <p className="m5-meta-line">
                  <span className="m5-field-label">优势：</span>
                  {subjective.strengths.join("、")}
                </p>
              )}
              {subjective.weaknesses.length > 0 && (
                <p className="m5-meta-line">
                  <span className="m5-field-label">劣势：</span>
                  {subjective.weaknesses.join("、")}
                </p>
              )}
              {subjective.best_for.length > 0 && (
                <p className="m5-meta-line">
                  <span className="m5-field-label">最适合：</span>
                  {subjective.best_for.join("、")}
                </p>
              )}
              {subjective.notes.length > 0 && <p className="m5-text">备注：{subjective.notes}</p>}

              {isEditing && (
                <form
                  className="m5-subcard"
                  onSubmit={(event) => void handleSaveEdit(event, profile)}
                >
                  <div className="m5-card-head">
                    <h4 className="m5-card-title">编辑画像（仅提交变更字段）</h4>
                    <span className="m5-muted m5-mono">{profile.id}</span>
                  </div>
                  {renderProfileFormFields(editForm, setEditForm, { withCombo: false })}
                  <ErrorList errors={editErrors} />
                  <div className="m5-form-actions">
                    <button type="submit" className="btn btn-primary btn-sm" disabled={savingEdit}>
                      {savingEdit ? "正在保存…" : "保存修改"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={cancelEdit}
                      disabled={savingEdit}
                    >
                      取消
                    </button>
                  </div>
                </form>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
