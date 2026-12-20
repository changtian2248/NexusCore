import { inline } from "../../i18n/inline.js";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { HarnessDescriptor, SessionView, Team, TeamMember } from "@nexuscore/contracts";
import { fmt, copy } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { harnessOptionLabel, isRunnable, isSimulated, pickDefaultRealHarness } from "../../lib/honestState.js";
import { shortId } from "../../lib/teamFormat.js";
import { ChevronDownIcon, XIcon } from "../Icons.js";
import { commonText } from "../../i18n/common.js";

/** 成员行上限（负责人之外）。 */
const MAX_MEMBER_ROWS = 5;

interface MemberRow {
  readonly key: string;
  readonly name: string;
  readonly harnessId: string;
  readonly model: string;
  readonly effort: string;
  readonly permissionMode: string;
  readonly writableScope: string;
  readonly instanceId: string;
}

export interface TeamCreatePanelProps {
  readonly harnesses: readonly HarnessDescriptor[];
  readonly sessions: readonly SessionView[];
  readonly defaultParentSessionId: string | null;
  readonly onClose: () => void;
  readonly onCreated: (team: Team, members: TeamMember[]) => void | Promise<void>;
  readonly onError: (error: unknown) => void;
}

/** A1：默认执行器只从能跑的真实执行器里挑。以前这里优先 mock，团队一建就是模拟的。 */
const pickDefaultHarness = pickDefaultRealHarness;

function newRow(key: string, harnessId: string): MemberRow {
  return { key, name: "", harnessId, model: "", effort: "", permissionMode: "", writableScope: "", instanceId: "" };
}

/**
 * 新建团队面板（M3-FE-02a）：团队名称 + 父会话 + 负责人 + 成员行（1..5）。
 * 本地校验不通过时在表单内显示错误文字；提交成功由 App 负责 upsertLocal / 切视图 / Toast。
 */
export function TeamCreatePanel({
  harnesses,
  sessions,
  defaultParentSessionId,
  onClose,
  onCreated,
  onError,
}: TeamCreatePanelProps) {
  const titleId = useId();
  const rowSeqRef = useRef(1);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const [showSimulated, setShowSimulated] = useState(false);
  const readyHarnesses = harnesses.filter(
    (harness) => isRunnable(harness) && (showSimulated || !isSimulated(harness)),
  );
  const defaultHarness = pickDefaultHarness(harnesses);

  const [name, setName] = useState("");
  const [parentSessionId, setParentSessionId] = useState<string>(() => {
    if (defaultParentSessionId !== null && sessions.some((s) => s.id === defaultParentSessionId)) {
      return defaultParentSessionId;
    }
    return sessions[0]?.id ?? "";
  });
  const [leadName, setLeadName] = useState("lead");
  const [workspacePath, setWorkspacePath] = useState("");
  const parentWorkspace = sessions.find((x) => x.id === parentSessionId)?.workspace_path ?? null;
  // B5：lead 就是父会话本人，执行器只能跟着父会话走，界面不给选。
  const leadHarnessId = sessions.find((s) => s.id === parentSessionId)?.harness ?? "";
  const [rows, setRows] = useState<readonly MemberRow[]>(() => [newRow("row-0", defaultHarness)]);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    nameInputRef.current?.focus();
  }, []);

  // 执行器列表晚到时补选默认项
  useEffect(() => {
    const next = pickDefaultHarness(harnesses);
    if (next === "") return;
    setRows((previous) =>
      previous.map((row) => (row.harnessId === "" ? { ...row, harnessId: next } : row)),
    );
  }, [harnesses]);

  const addRow = (): void => {
    setRows((previous) => {
      if (previous.length >= MAX_MEMBER_ROWS) return previous;
      rowSeqRef.current += 1;
      return [...previous, newRow(`row-${rowSeqRef.current}`, pickDefaultHarness(harnesses))];
    });
  };

  const removeRow = (key: string): void => {
    setRows((previous) => (previous.length <= 1 ? previous : previous.filter((row) => row.key !== key)));
  };

  const updateRow = (key: string, patch: Partial<Omit<MemberRow, "key">>): void => {
    setRows((previous) => previous.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };

  const validate = (): string | null => {
    const trimmedName = name.trim();
    if (trimmedName.length === 0) return copy.team.create.errors.nameRequired;
    if (trimmedName.length > 80) return copy.team.create.errors.nameTooLong;
    if (parentSessionId === "" || !sessions.some((s) => s.id === parentSessionId)) {
      return copy.team.create.errors.parentRequired;
    }
    if (readyHarnesses.length === 0) return copy.team.create.errors.harnessNotReady;
    const names = [leadName.trim(), ...rows.map((row) => row.name.trim())];
    if (names.some((value) => value.length === 0)) return copy.team.create.errors.memberNameRequired;
    if (new Set(names).size !== names.length) return copy.team.create.errors.memberNameDuplicate;
    if (leadHarnessId === "") return copy.team.create.errors.parentRequired;
    const harnessIds = rows.map((row) => row.harnessId);
    if (harnessIds.some((value) => value === "")) return copy.team.create.errors.harnessRequired;
    if (harnessIds.some((value) => !readyHarnesses.some((harness) => harness.id === value))) {
      return copy.team.create.errors.harnessNotReady;
    }
    return null;
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) return;
    const message = validate();
    if (message !== null) {
      setFormError(message);
      return;
    }
    setFormError(null);
    setSubmitting(true);
    try {
      const result = await api.createTeam({
        name: name.trim(),
        parent_session_id: parentSessionId,
        lead: { name: leadName.trim(), harness_id: leadHarnessId },
        ...(workspacePath.trim() ? { workspace_path: workspacePath.trim() } : {}),
        members: rows.map((row) => ({
          name: row.name.trim(), harness_id: row.harnessId,
          ...(row.model.trim() ? { model: row.model.trim() } : {}),
          ...(row.effort.trim() ? { effort: row.effort.trim() } : {}),
          ...(row.permissionMode.trim() ? { permission_mode: row.permissionMode.trim() } : {}),
          ...(row.instanceId.trim() ? { instance_id: row.instanceId.trim() } : {}),
          ...(row.writableScope.trim() ? { writable_scope: row.writableScope.split(",").map((v) => v.trim()).filter(Boolean) } : {}),
        })),
      });
      await onCreated(result.team, result.members);
    } catch (cause) {
      onError(cause);
      setSubmitting(false);
    }
  };

  const noSession = sessions.length === 0;
  const noReadyHarness = readyHarnesses.length === 0;
  const canSubmit = !submitting && !noSession && !noReadyHarness;

  return (
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="modal team-create-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="team-create-panel"
      >
        <div className="modal-head">
          <div>
            <h2 className="modal-title" id={titleId}>
              {copy.team.create.title}
            </h2>
            <p className="modal-subtitle">{copy.team.create.subtitle}</p>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            disabled={submitting}
            aria-label={copy.team.create.close}
            title={copy.team.create.close}
          >
            <XIcon size={16} />
          </button>
        </div>

        <form className="modal-form" onSubmit={(event) => void handleSubmit(event)}>
          <div className="form-grid">
            <label className="field field-full">
              <span className="field-label">{copy.team.create.nameLabel}</span>
              <input
                ref={nameInputRef}
                className="text-input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={copy.team.create.namePlaceholder}
                maxLength={80}
                autoComplete="off"
                disabled={submitting}
                data-testid="team-create-name"
              />
            </label>

            <label className="field field-full">
              <span className="field-label">{copy.team.create.parentLabel}</span>
              {noSession ? (
                <p className="form-note" data-testid="team-create-no-session">
                  {copy.team.create.noSession}
                </p>
              ) : (
                <span className="select-wrap">
                  <select
                    className="select"
                    value={parentSessionId}
                    onChange={(event) => setParentSessionId(event.target.value)}
                    disabled={submitting}
                    data-testid="team-create-parent"
                  >
                    {sessions.map((session) => (
                      <option key={session.id} value={session.id}>
                        {session.title || shortId(session.id)}{commonText.openParen}{shortId(session.id)}{commonText.closeParen}
                      </option>
                    ))}
                  </select>
                  <ChevronDownIcon size={14} className="select-chevron" />
                </span>
              )}
            </label>

            <label className="field field-full">
              <span className="field-label">{copy.team.create.workspaceLabel}</span>
              <input className="text-input" value={workspacePath}
                onChange={(e) => setWorkspacePath(e.target.value)} disabled={submitting}
                placeholder={parentWorkspace ?? copy.team.create.workspacePlaceholder}
                data-testid="team-create-workspace" />
              <span className="form-note">
                {parentWorkspace
                  ? fmt(copy.team.create.workspaceInherit, { path: parentWorkspace })
                  : copy.team.create.workspaceNone}
              </span>
            </label>

            <label className="field">
              <span className="field-label">{copy.team.create.leadNameLabel}</span>
              <input
                className="text-input"
                value={leadName}
                onChange={(event) => setLeadName(event.target.value)}
                placeholder={copy.team.create.leadNamePlaceholder}
                maxLength={40}
                autoComplete="off"
                disabled={submitting}
                data-testid="team-create-lead-name"
              />
            </label>

            <div className="field">
              <span className="field-label">{copy.team.create.leadHarnessLabel}</span>
              <p className="form-note" data-testid="team-create-lead-is-parent">{inline.team.leadIsParent(leadHarnessId)}</p>
            </div>
          </div>

          <section className="form-section">
            <h3 className="field-label">{copy.team.create.membersLabel}</h3>
            {noReadyHarness && (
              <p className="form-note" data-testid="team-create-no-harness">
                {copy.harnessState.noRunnableReal}
              </p>
            )}
            {harnesses.some(isSimulated) && (
              <label className="form-note">
                <input
                  type="checkbox"
                  checked={showSimulated}
                  onChange={(event) => setShowSimulated(event.target.checked)}
                  data-testid="team-create-show-simulated"
                />{" "}
                {copy.harnessState.showSimulated}
              </label>
            )}
            {rows.map((row, index) => (
              <div className="team-form-row" key={row.key}>
                <label className="field">
                  <span className="field-label">{copy.team.create.memberNameLabel}</span>
                  <input
                    className="text-input"
                    value={row.name}
                    onChange={(event) => updateRow(row.key, { name: event.target.value })}
                    placeholder={copy.team.create.memberNamePlaceholder}
                    maxLength={40}
                    autoComplete="off"
                    disabled={submitting}
                    data-testid={`team-create-member-name-${index}`}
                  />
                </label>
                <label className="field">
                  <span className="field-label">{copy.team.create.memberHarnessLabel}</span>
                  <span className="select-wrap">
                    <select
                      className="select"
                      value={row.harnessId}
                      onChange={(event) => updateRow(row.key, { harnessId: event.target.value })}
                      disabled={submitting || noReadyHarness}
                      data-testid={`team-create-member-harness-${index}`}
                    >
                      {readyHarnesses.map((harness) => (
                        <option key={harness.id} value={harness.id}>
                          {harnessOptionLabel(harness)}
                        </option>
                      ))}
                    </select>
                    <ChevronDownIcon size={14} className="select-chevron" />
                  </span>
                </label>
                {([["model",inline.team.optionalModel],["effort",inline.team.optionalEffort],["permissionMode",inline.team.optionalPermission],["instanceId",inline.team.optionalInstance],["writableScope",inline.team.optionalScope]] as const).map(([key,label]) => (
                  <label className="field" key={key}><span className="field-label">{label}</span>
                    <input className="text-input" value={row[key]} onChange={(e) => updateRow(row.key, { [key]: e.target.value })} disabled={submitting} data-testid={`team-create-member-${key}-${index}`} />
                  </label>
                ))}
                <button
                  type="button"
                  className="text-btn team-remove-row"
                  onClick={() => removeRow(row.key)}
                  disabled={submitting || rows.length <= 1}
                  data-testid={`team-create-member-remove-${index}`}
                >
                  {copy.team.create.removeMember}
                </button>
              </div>
            ))}
            <button
              type="button"
              className="text-btn"
              onClick={addRow}
              disabled={submitting || rows.length >= MAX_MEMBER_ROWS}
              data-testid="team-create-add-member"
            >
              ＋ {copy.team.create.addMember}
            </button>
          </section>

          {formError !== null && (
            <p className="team-error-text" role="alert" data-testid="team-create-error">
              {formError}
            </p>
          )}

          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={onClose}
              disabled={submitting}
              data-testid="team-create-cancel"
            >
              {copy.team.create.cancel}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!canSubmit}
              data-testid="team-create-submit"
            >
              {submitting ? copy.team.create.submitting : copy.team.create.submit}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
