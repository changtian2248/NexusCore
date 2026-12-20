import { useCallback, useEffect, useState } from "react";
import type { CapabilityProfile } from "@nexuscore/contracts";
import { fmt, zhCN } from "../../i18n/zh-CN.js";
import { api, toApiError } from "../../lib/api.js";
import { formatTokenCount, sortProfiles } from "../../lib/m4Logic.js";
import type { NexusHook } from "../../lib/useNexus.js";

/**
 * 画像面板（M4-FE-02a）：全局能力画像列表（主观评分可编辑 / 恢复默认，实测统计只读）。
 * 无团队依赖，接口只有 notify。
 */

const copy = zhCN.team.m4.profiles;

export interface TeamProfilesPanelProps {
  readonly notify: NexusHook["pushToast"];
}

interface ProfileForm {
  readonly quality: string;
  readonly speed: string;
  readonly cost: string;
  readonly notes: string;
  readonly flagship: boolean;
}

/** 1..5 的整数才合法；返回 null 表示不合法。 */
export function parseRating(value: string): number | null {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5) return null;
  return parsed;
}

function formOf(profile: CapabilityProfile): ProfileForm {
  return {
    quality: String(profile.subjective.ratings.quality),
    speed: String(profile.subjective.ratings.speed),
    cost: String(profile.subjective.ratings.cost),
    notes: profile.subjective.notes,
    flagship: profile.subjective.flagship,
  };
}

export function TeamProfilesPanel({ notify }: TeamProfilesPanelProps) {
  const [profiles, setProfiles] = useState<CapabilityProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<ProfileForm | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const reportError = useCallback(
    (cause: unknown): void => {
      const apiError = toApiError(cause);
      notify({
        kind: "error",
        title: copy.loadFailed,
        message: apiError.message,
        hint: apiError.hint,
        code: apiError.code,
      });
    },
    [notify],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const items = await api.listProfiles();
        if (cancelled) return;
        setProfiles(sortProfiles(items));
      } catch (cause) {
        if (cancelled) return;
        setError(toApiError(cause).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const replaceProfile = (next: CapabilityProfile): void => {
    setProfiles((previous) =>
      sortProfiles(previous.map((item) => (item.id === next.id ? next : item))),
    );
  };

  const openEditor = (profile: CapabilityProfile): void => {
    setEditingId(profile.id);
    setForm(formOf(profile));
    setFormError(null);
  };

  const closeEditor = (): void => {
    setEditingId(null);
    setForm(null);
    setFormError(null);
  };

  const handleSave = async (profile: CapabilityProfile): Promise<void> => {
    if (form === null || busyId !== null) return;
    const quality = parseRating(form.quality);
    const speed = parseRating(form.speed);
    const cost = parseRating(form.cost);
    if (quality === null || speed === null || cost === null) {
      setFormError(copy.ratingInvalid);
      return;
    }
    setFormError(null);
    setBusyId(profile.id);
    try {
      const next = await api.patchProfile(profile.id, {
        ratings: { quality, speed, cost },
        notes: form.notes,
        flagship: form.flagship,
      });
      replaceProfile(next);
      closeEditor();
      notify({ kind: "success", message: copy.saved });
    } catch (cause) {
      reportError(cause);
    } finally {
      setBusyId(null);
    }
  };

  const handleReset = async (profile: CapabilityProfile): Promise<void> => {
    if (busyId !== null) return;
    setBusyId(profile.id);
    try {
      const next = await api.resetProfile(profile.id);
      replaceProfile(next);
      if (editingId === profile.id) closeEditor();
      notify({ kind: "success", message: copy.resetDone });
    } catch (cause) {
      reportError(cause);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="team-panel" data-testid="team-tab-panel-profiles">
      <div className="card m4-profiles-head">
        <h3 className="field-label">{copy.title}</h3>
        <p className="form-note">{copy.subtitle}</p>
      </div>

      {loading ? (
        <p className="form-note" data-testid="m4-profiles-loading">
          {zhCN.team.workspace.loading}
        </p>
      ) : error !== null ? (
        <p className="team-error-text" data-testid="m4-profiles-error">
          {copy.loadFailed}：{error}
        </p>
      ) : profiles.length === 0 ? (
        <p className="team-empty" data-testid="m4-profiles-empty">
          {copy.empty}
        </p>
      ) : (
        <div className="m4-profiles-list" data-testid="m4-profiles-list">
          {profiles.map((profile) => {
            const isEditing = editingId === profile.id && form !== null;
            const busy = busyId === profile.id;
            return (
              <article
                key={profile.id}
                className="card m4-profile"
                data-testid={`m4-profile-${profile.id}`}
              >
                <header className="m4-profile-head">
                  <span className="m4-profile-label">{profile.label}</span>
                  <span className="m4-badge" data-testid="m4-profile-source">
                    {copy.source[profile.source]}
                  </span>
                  {profile.subjective.flagship && (
                    <span className="m4-badge m4-badge-flagship">{copy.flagship}</span>
                  )}
                </header>

                <p className="m4-profile-combo">
                  {profile.harness_id} · {profile.model ?? "-"} · {profile.effort ?? "-"}
                </p>
                <p className="m4-profile-key">{profile.key}</p>

                <div className="m4-profile-ratings">
                  <span className="m4-rating">
                    {copy.quality} {profile.subjective.ratings.quality}
                  </span>
                  <span className="m4-rating">
                    {copy.speed} {profile.subjective.ratings.speed}
                  </span>
                  <span className="m4-rating">
                    {copy.cost} {profile.subjective.ratings.cost}
                  </span>
                </div>

                <p className="m4-profile-observed">
                  {fmt(copy.observed, { n: profile.observed.sample_count })}
                  {" · "}
                  {profile.observed.avg_tokens === null
                    ? "-"
                    : fmt(copy.observedAvg, { tokens: formatTokenCount(profile.observed.avg_tokens) })}
                  {profile.observed.avg_duration_ms !== null
                    ? ` · ${Math.round(profile.observed.avg_duration_ms)} ms`
                    : ""}
                </p>

                {profile.subjective.notes.length > 0 && (
                  <p className="m4-profile-notes">{profile.subjective.notes}</p>
                )}

                <div className="m4-profile-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy}
                    onClick={() => openEditor(profile)}
                    data-testid="m4-profile-edit"
                  >
                    {copy.edit}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busy}
                    onClick={() => void handleReset(profile)}
                    data-testid="m4-profile-reset"
                  >
                    {copy.reset}
                  </button>
                </div>

                {isEditing && form !== null && (
                  <form
                    className="m4-profile-form"
                    data-testid="m4-profile-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleSave(profile);
                    }}
                  >
                    <p className="field-label">{copy.ratingsLabel}</p>
                    <div className="m4-profile-form-grid">
                      <label className="field">
                        <span className="field-label">{copy.quality}</span>
                        <input
                          className="text-input"
                          type="number"
                          min={1}
                          max={5}
                          step={1}
                          value={form.quality}
                          disabled={busy}
                          onChange={(event) =>
                            setForm({ ...form, quality: event.target.value })
                          }
                          aria-label={copy.quality}
                          data-testid="m4-profile-quality"
                        />
                      </label>
                      <label className="field">
                        <span className="field-label">{copy.speed}</span>
                        <input
                          className="text-input"
                          type="number"
                          min={1}
                          max={5}
                          step={1}
                          value={form.speed}
                          disabled={busy}
                          onChange={(event) => setForm({ ...form, speed: event.target.value })}
                          aria-label={copy.speed}
                          data-testid="m4-profile-speed"
                        />
                      </label>
                      <label className="field">
                        <span className="field-label">{copy.cost}</span>
                        <input
                          className="text-input"
                          type="number"
                          min={1}
                          max={5}
                          step={1}
                          value={form.cost}
                          disabled={busy}
                          onChange={(event) => setForm({ ...form, cost: event.target.value })}
                          aria-label={copy.cost}
                          data-testid="m4-profile-cost"
                        />
                      </label>
                    </div>

                    <label className="field">
                      <span className="field-label">{copy.notesLabel}</span>
                      <textarea
                        className="text-input team-textarea"
                        value={form.notes}
                        disabled={busy}
                        onChange={(event) => setForm({ ...form, notes: event.target.value })}
                        aria-label={copy.notesLabel}
                        data-testid="m4-profile-notes"
                      />
                    </label>

                    <label className="m4-check">
                      <input
                        type="checkbox"
                        checked={form.flagship}
                        disabled={busy}
                        onChange={(event) => setForm({ ...form, flagship: event.target.checked })}
                        data-testid="m4-profile-flagship"
                      />
                      <span>{copy.flagship}</span>
                    </label>

                    {formError !== null && (
                      <p className="team-error-text" data-testid="m4-profile-form-error">
                        {formError}
                      </p>
                    )}

                    <div className="m4-profile-actions">
                      <button
                        type="submit"
                        className="btn btn-primary btn-sm"
                        disabled={busy}
                        data-testid="m4-profile-save"
                      >
                        {busy ? copy.saving : copy.save}
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={busy}
                        onClick={closeEditor}
                        data-testid="m4-profile-cancel"
                      >
                        {copy.cancel}
                      </button>
                    </div>
                  </form>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
