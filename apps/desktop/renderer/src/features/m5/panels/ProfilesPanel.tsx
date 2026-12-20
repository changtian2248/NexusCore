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
import { profilesText } from "./ProfilesPanel.strings.js";
import { commonText } from "../../../i18n/common.js";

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
  return parts.length > 0 ? parts.join(" · ") : profilesText.defaultCombination;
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
      report("success", profilesText.profileSaved(updated.label));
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
      report("success", profilesText.profileCreated(created.label));
    } catch (cause) {
      if (!mountedRef.current) return;
      setCreateErrors([m5ErrorMessage(cause)]);
    } finally {
      if (mountedRef.current) setCreating(false);
    }
  };

  const handleReset = async (profile: CapabilityProfile): Promise<void> => {
    if (resetBusyId !== null) return;
    if (!window.confirm(profilesText.resetTheProfileToIts(profile.label))) return;
    setResetBusyId(profile.id);
    try {
      const updated = await m5Api.resetProfile(profile.id);
      if (!mountedRef.current) return;
      setProfiles((previous) => previous.map((item) => (item.id === updated.id ? updated : item)));
      if (editingId === profile.id) {
        setEditingId(null);
        setEditErrors([]);
      }
      report("success", profilesText.profileReset(updated.label));
    } catch (cause) {
      if (!mountedRef.current) return;
      report("error", profilesText.resettingTheProfileFailed(m5ErrorMessage(cause)));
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
              <span className="m5-field-label">{profilesText.executorHarnessId}</span>
              <select
                className="m5-select"
                value={form.harness_id}
                onChange={(event) => onChange({ ...form, harness_id: event.target.value })}
              >
                <option value="">{profilesText.pickAnExecutor}</option>
                {harnessOptions.map((harnessId) => (
                  <option key={harnessId} value={harnessId}>
                    {harnessId}
                  </option>
                ))}
              </select>
            </label>
            <label className="m5-field">
              <span className="m5-field-label">{profilesText.modelOptional}</span>
              <input
                className="m5-input"
                type="text"
                value={form.model ?? ""}
                placeholder={profilesText.likeDeepseekChatGpt6}
                onChange={(event) => onChange({ ...form, model: event.target.value })}
              />
            </label>
            <label className="m5-field">
              <span className="m5-field-label">{profilesText.providerOptional}</span>
              <input
                className="m5-input"
                type="text"
                value={form.provider ?? ""}
                placeholder={profilesText.likeDeepseekOpenai}
                onChange={(event) => onChange({ ...form, provider: event.target.value })}
              />
            </label>
            <label className="m5-field">
              <span className="m5-field-label">{profilesText.effortOptional}</span>
              <input
                className="m5-input"
                type="text"
                value={form.effort ?? ""}
                placeholder={profilesText.likeLowMediumHighMax}
                onChange={(event) => onChange({ ...form, effort: event.target.value })}
              />
            </label>
          </>
        )}
        <label className="m5-field m5-field-full">
          <span className="m5-field-label">{profilesText.profileNameLabel}</span>
          <input
            className="m5-input"
            type="text"
            value={form.label}
            maxLength={80}
            placeholder={profilesText.forExampleDshDeepThinking}
            onChange={(event) => onChange({ ...form, label: event.target.value })}
          />
        </label>
        <RatingSelect
          label={profilesText.quality15}
          value={form.quality}
          onChange={(quality) => onChange({ ...form, quality })}
        />
        <RatingSelect
          label={profilesText.speed15}
          value={form.speed}
          onChange={(speed) => onChange({ ...form, speed })}
        />
        <RatingSelect
          label={profilesText.cost15HigherIs}
          value={form.cost}
          onChange={(cost) => onChange({ ...form, cost })}
        />
        <label className="m5-field m5-field-check">
          <span className="m5-field-label">{profilesText.flagship}</span>
          <label className="m5-check">
            <input
              type="checkbox"
              checked={form.flagship === true}
              onChange={(event) => onChange({ ...form, flagship: event.target.checked })}
            />
            <span>{profilesText.markAsAFlagshipProfile}</span>
          </label>
        </label>
        <label className="m5-field m5-field-full">
          <span className="m5-field-label">{profilesText.strengthsSeparatedByEnglishOr}</span>
          <input
            className="m5-input"
            type="text"
            value={typeof form.strengths === "string" ? form.strengths : ""}
            placeholder={profilesText.likeCodeChineseLongContext}
            onChange={(event) => onChange({ ...form, strengths: event.target.value })}
          />
        </label>
        <label className="m5-field m5-field-full">
          <span className="m5-field-label">{profilesText.weaknessesSeparatedByEnglishOr}</span>
          <input
            className="m5-input"
            type="text"
            value={typeof form.weaknesses === "string" ? form.weaknesses : ""}
            placeholder={profilesText.likeLongContext}
            onChange={(event) => onChange({ ...form, weaknesses: event.target.value })}
          />
        </label>
        <label className="m5-field m5-field-full">
          <span className="m5-field-label">{profilesText.bestForSeparatedByEnglish}</span>
          <input
            className="m5-input"
            type="text"
            value={typeof form.best_for === "string" ? form.best_for : ""}
            placeholder={profilesText.likeEverydayDevelopmentRefactoring}
            onChange={(event) => onChange({ ...form, best_for: event.target.value })}
          />
        </label>
        <label className="m5-field m5-field-full">
          <span className="m5-field-label">{profilesText.notes}</span>
          <textarea
            className="m5-textarea"
            value={form.notes ?? ""}
            maxLength={4000}
            rows={3}
            placeholder={profilesText.subjectiveNotesUpTo4000}
            onChange={(event) => onChange({ ...form, notes: event.target.value })}
          />
        </label>
      </div>
    </>
  );

  return (
    <section className="m5-panel" aria-label={profilesText.modelProfiles}>
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">{profilesText.modelProfiles}</h3>
          <p className="m5-hint">
            {profilesText.youCanEditTheSubjective}
          </p>
        </div>
        <div className="m5-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={reload}
            disabled={loading}
          >
            {profilesText.refresh}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setShowCreate((value) => !value);
              setCreateErrors([]);
            }}
          >
            {showCreate ? profilesText.collapseTheNewProfileForm : profilesText.newProfile}
          </button>
        </div>
      </div>

      <Notice notice={notice} onDismiss={() => setNotice(null)} />
      {harnessError !== null && (
        <ErrorLine message={profilesText.loadingTheExecutorListFailed(harnessError)} />
      )}

      {showCreate && (
        <form className="m5-card" onSubmit={(event) => void handleCreate(event)}>
          <div className="m5-card-head">
            <h4 className="m5-card-title">{profilesText.newProfile}</h4>
            <span className="m5-muted">{profilesText.defaultSubjectiveRatings33}</span>
          </div>
          {renderProfileFormFields(newForm, setNewForm, { withCombo: true })}
          {harnessOptions.length === 0 && (
            <p className="m5-warn-text">{profilesText.noUsableExecutorListYet}</p>
          )}
          <ErrorList errors={createErrors} />
          <div className="m5-form-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={creating}>
              {creating ? profilesText.creating : profilesText.createProfile}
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
              {profilesText.cancel}
            </button>
          </div>
        </form>
      )}

      {loadError !== null && (
        <div className="m5-error-block" role="alert">
          <p>{profilesText.loadingTheProfileListFailed}{loadError}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={reload}>
            {profilesText.retry}
          </button>
        </div>
      )}
      {loading && profiles.length === 0 && loadError === null && (
        <p className="m5-muted">{profilesText.loadingModelProfiles}</p>
      )}
      {!loading && loadError === null && profiles.length === 0 && (
        <p className="m5-empty">{profilesText.noModelProfilesYetClick}</p>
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
                  {subjective.flagship && <span className="m5-badge m5-badge-accent">{profilesText.flagship2}</span>}
                  <span className="m5-badge">{profilesText.source}{profileSourceLabel(profile.source)}</span>
                  {profile.user_overridden && <span className="m5-badge m5-badge-warn">{profilesText.overriddenByYou}</span>}
                </div>
                <div className="m5-actions">
                  {isEditing ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={cancelEdit}
                      disabled={savingEdit}
                    >
                      {profilesText.cancelEditing}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => startEdit(profile)}
                    >
                      {profilesText.edit}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm m5-btn-danger"
                    onClick={() => void handleReset(profile)}
                    disabled={resetBusyId === profile.id || isEditing}
                  >
                    {resetBusyId === profile.id ? profilesText.resetting : profilesText.reset}
                  </button>
                </div>
              </div>

              <p className="m5-meta-line m5-muted">
                {profilesText.combination}{bindCombo(profile)}{profilesText.updated}{formatDateTime(profile.updated_at)}
              </p>
              <div className="m5-tag-row">
                <span className="m5-tag">{profilesText.quality}{subjective.ratings.quality}/5</span>
                <span className="m5-tag">{profilesText.speed}{subjective.ratings.speed}/5</span>
                <span className="m5-tag">{profilesText.cost}{subjective.ratings.cost}/5</span>
                <span className="m5-tag">{profilesText.measuredSamples}{observed.sample_count}</span>
                <span className="m5-tag">
                  {profilesText.averageTokens}{observed.avg_tokens === null ? "—" : formatTokenCount(observed.avg_tokens)}
                </span>
              </div>
              {subjective.strengths.length > 0 && (
                <p className="m5-meta-line">
                  <span className="m5-field-label">{profilesText.strengths}</span>
                  {subjective.strengths.join(commonText.listSep)}
                </p>
              )}
              {subjective.weaknesses.length > 0 && (
                <p className="m5-meta-line">
                  <span className="m5-field-label">{profilesText.weaknesses}</span>
                  {subjective.weaknesses.join(commonText.listSep)}
                </p>
              )}
              {subjective.best_for.length > 0 && (
                <p className="m5-meta-line">
                  <span className="m5-field-label">{profilesText.bestFor}</span>
                  {subjective.best_for.join(commonText.listSep)}
                </p>
              )}
              {subjective.notes.length > 0 && <p className="m5-text">{profilesText.notes2}{subjective.notes}</p>}

              {isEditing && (
                <form
                  className="m5-subcard"
                  onSubmit={(event) => void handleSaveEdit(event, profile)}
                >
                  <div className="m5-card-head">
                    <h4 className="m5-card-title">{profilesText.editProfileOnlyChangedFields}</h4>
                    <span className="m5-muted m5-mono">{profile.id}</span>
                  </div>
                  {renderProfileFormFields(editForm, setEditForm, { withCombo: false })}
                  <ErrorList errors={editErrors} />
                  <div className="m5-form-actions">
                    <button type="submit" className="btn btn-primary btn-sm" disabled={savingEdit}>
                      {savingEdit ? profilesText.saving : profilesText.saveChanges}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={cancelEdit}
                      disabled={savingEdit}
                    >
                      {profilesText.cancel}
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
