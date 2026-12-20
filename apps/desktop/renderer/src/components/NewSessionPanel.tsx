import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import type { CreateSessionBody, HarnessDescriptor, SessionView } from "@nexuscore/contracts";
import { fmt, zhCN } from "../i18n/zh-CN.js";
import { toApiError, type ApiError } from "../lib/api.js";
import { resolveCapabilities } from "../lib/capabilities.js";
import { availabilityLabel, harnessTone } from "../lib/format.js";
import {
  hasRunnableReal,
  honestStateOf,
  installAxisLabel,
  isRunnable,
  isSimulated,
  pickDefaultRealHarness,
  verificationAxisLabel,
  visibleHarnesses,
} from "../lib/honestState.js";
import { AlertCircleIcon, ChevronDownIcon, XIcon } from "./Icons.js";
import { sessionCopy, validateSessionTitle } from "./sessionCopy.js";

const MODEL_DEFAULT = "__default__";
const MODEL_CUSTOM = "__custom__";
const VALUE_NONE = "__none__";

export interface NewSessionPanelProps {
  readonly harnesses: readonly HarnessDescriptor[];
  readonly harnessesLoading: boolean;
  readonly preferredHarnessId: string | null;
  readonly onClose: () => void;
  readonly onCreate: (body: CreateSessionBody) => Promise<SessionView>;
}

// A1：默认值只从能跑的真实执行器里挑，模拟执行器再「齐全」也不当默认。
const pickInitialHarness = pickDefaultRealHarness;

function SelectField({
  label,
  value,
  onChange,
  disabled,
  hint,
  testId,
  children,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled?: boolean | undefined;
  readonly hint?: string | null | undefined;
  readonly testId?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      <span className="select-wrap">
        <select
          className="select"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled === true}
          data-testid={testId}
        >
          {children}
        </select>
        <ChevronDownIcon size={14} className="select-chevron" />
      </span>
      {hint !== null && hint !== undefined && hint.length > 0 && (
        <span className="field-hint" role="note">
          {hint}
        </span>
      )}
    </label>
  );
}

/**
 * 新建会话面板（模态）：选执行器（只列可用可选，不可用展示原因且不可选）、
 * 可选标题 / 模型（含自定义）/ effort / 权限 / 槽位 / Profile / 工作目录 → POST /api/v1/sessions。
 * 模型 / effort / 权限 / 槽位 / Profile 的显隐与禁用完全由所选执行器的 capabilities 驱动；
 * 能力关闭或列表为空时禁用并展示原因，且不会把不适用的字段写进创建请求体。
 */
export function NewSessionPanel({
  harnesses,
  harnessesLoading,
  preferredHarnessId,
  onClose,
  onCreate,
}: NewSessionPanelProps) {
  const [selectedHarnessId, setSelectedHarnessId] = useState<string>(() =>
    pickInitialHarness(harnesses, preferredHarnessId),
  );
  const [title, setTitle] = useState("");
  const [modelChoice, setModelChoice] = useState<string>(MODEL_DEFAULT);
  const [customModel, setCustomModel] = useState("");
  const [effort, setEffort] = useState<string>(VALUE_NONE);
  const [permission, setPermission] = useState<string>(VALUE_NONE);
  const [slot, setSlot] = useState("");
  const [profile, setProfile] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [showSimulated, setShowSimulated] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();

  useEffect(() => {
    titleInputRef.current?.focus();
  }, []);

  // 执行器列表晚到时补选默认项
  useEffect(() => {
    if (selectedHarnessId !== "") return;
    const next = pickInitialHarness(harnesses, preferredHarnessId);
    if (next !== "") setSelectedHarnessId(next);
  }, [harnesses, preferredHarnessId, selectedHarnessId]);

  // 切换执行器后重置依赖 descriptor 的选项
  useEffect(() => {
    setModelChoice(MODEL_DEFAULT);
    setCustomModel("");
    setEffort(VALUE_NONE);
    setPermission(VALUE_NONE);
    setSlot("");
    setProfile("");
  }, [selectedHarnessId]);

  const selectedHarness =
    harnesses.find((harness) => harness.id === selectedHarnessId) ?? undefined;
  const caps = resolveCapabilities(selectedHarness);
  const listed = visibleHarnesses(harnesses, showSimulated);
  const anyRunnableReal = hasRunnableReal(harnesses);
  const canSubmit = !submitting && selectedHarness !== undefined && isRunnable(selectedHarness);

  const handleDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      if (submitting) return;
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== "Tab") return;
    const dialog = dialogRef.current;
    if (dialog === null) return;
    const focusable = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    );
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || !(active instanceof Node) || !dialog.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!canSubmit || selectedHarness === undefined) return;
    const titleValidation = validateSessionTitle(title);
    if (titleValidation !== null) {
      setTitleError(titleValidation);
      titleInputRef.current?.focus();
      return;
    }
    const trimmedTitle = title.trim();
    setTitleError(null);

    const body: CreateSessionBody = { harness: selectedHarness.id };
    if (trimmedTitle.length > 0) body.title = trimmedTitle;
    if (caps.modelsSupported) {
      if (modelChoice === MODEL_CUSTOM) {
        const custom = customModel.trim();
        if (custom.length > 0) body.model = custom;
      } else if (modelChoice !== MODEL_DEFAULT) {
        body.model = modelChoice;
      }
    }
    if (caps.effortsSupported && caps.efforts.includes(effort)) body.effort = effort;
    if (caps.permissionsSupported && caps.permissionModes.includes(permission)) {
      body.permission_mode = permission;
    }
    if (caps.slotsSupported) {
      const trimmedSlot = slot.trim();
      if (trimmedSlot.length > 0) body.harness_slot = trimmedSlot;
    }
    if (caps.profilesSupported) {
      const trimmedProfile = profile.trim();
      if (trimmedProfile.length > 0) body.harness_profile = trimmedProfile;
    }
    const trimmedWorkspace = workspace.trim();
    if (trimmedWorkspace.length > 0) body.workspace_path = trimmedWorkspace;

    setSubmitting(true);
    setError(null);
    try {
      await onCreate(body);
      onClose();
    } catch (cause) {
      setError(toApiError(cause));
      setSubmitting(false);
    }
  };

  const models = selectedHarness?.models ?? [];
  const efforts = caps.efforts;
  const permissionModes = caps.permissionModes;
  const modelHint = selectedHarness !== undefined && !caps.modelsSupported ? caps.modelsReason : null;
  const effortHint = selectedHarness !== undefined && !caps.effortsSupported ? caps.effortsReason : null;
  const permissionHint =
    selectedHarness !== undefined && !caps.permissionsSupported ? caps.permissionsReason : null;

  return (
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        onKeyDown={handleDialogKeyDown}
        data-testid="new-session-modal"
      >
        <div className="modal-head">
          <div>
            <h2 className="modal-title" id={titleId}>
              {zhCN.newSession.title}
            </h2>
            <p className="modal-subtitle">{zhCN.newSession.subtitle}</p>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            disabled={submitting}
            aria-label={zhCN.newSession.close}
            title={zhCN.newSession.close}
          >
            <XIcon size={16} />
          </button>
        </div>

        <form className="modal-form" onSubmit={(event) => void handleSubmit(event)}>
          <section className="form-section">
            <h3 className="field-label">{zhCN.newSession.harnessSection}</h3>
            {harnesses.length === 0 ? (
              <p className="form-note">
                {harnessesLoading
                  ? zhCN.newSession.harnessesLoading
                  : zhCN.newSession.noReadyHarness}
              </p>
            ) : (
              <>
                <div
                  className="harness-options"
                  role="radiogroup"
                  aria-label={zhCN.newSession.harnessSection}
                >
                  {listed.map((harness) => {
                    const ready = isRunnable(harness);
                    const honest = honestStateOf(harness);
                    const checked = harness.id === selectedHarnessId;
                    return (
                      <button
                        key={harness.id}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        disabled={!ready || submitting}
                        className={`harness-option${checked ? " is-checked" : ""}${ready ? "" : " is-unavailable"}`}
                        onClick={() => setSelectedHarnessId(harness.id)}
                      >
                        <span
                          className={`radio-dot${checked ? " is-checked" : ""}`}
                          aria-hidden="true"
                        />
                        <span className="harness-option-body">
                          <span className="harness-option-head">
                            <span
                              className={`tone-dot tone-${harnessTone(harness.id)}`}
                              aria-hidden="true"
                            />
                            <span className="harness-option-name">{harness.name}</span>
                            <code className="harness-option-id">{harness.id}</code>
                            <span className={`harness-option-state state-${harness.availability}`}>
                              {availabilityLabel(harness.availability)}
                            </span>
                            {honest.recommended && (
                              <span className="harness-option-state state-ready">
                                {zhCN.harnessDetail.recommendedBadge}
                              </span>
                            )}
                          </span>
                          <span className="harness-option-desc">
                            {installAxisLabel(harness)} · {verificationAxisLabel(harness)}
                          </span>
                          {ready ? (
                            <span className="harness-option-desc">
                              {honest.run_warning ?? harness.description}
                            </span>
                          ) : (
                            <span className="harness-option-reason">
                              {fmt(zhCN.newSession.harnessReason, {
                                reason:
                                  harness.unavailable_reason ??
                                  availabilityLabel(harness.availability),
                              })}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {!anyRunnableReal && <p className="form-note">{zhCN.harnessState.noRunnableReal}</p>}
                {harnesses.some(isSimulated) && (
                  <label className="form-note">
                    <input
                      type="checkbox"
                      checked={showSimulated}
                      onChange={(event) => setShowSimulated(event.target.checked)}
                      data-testid="new-session-show-simulated"
                    />{" "}
                    {zhCN.harnessState.showSimulated}
                  </label>
                )}
              </>
            )}
          </section>

          <div className="form-grid">
            <label className="field field-full title-field">
              <span className="field-label">{zhCN.newSession.titleLabel}</span>
              <input
                ref={titleInputRef}
                className="text-input"
                value={title}
                onChange={(event) => {
                  setTitle(event.target.value);
                  setTitleError(null);
                }}
                placeholder={zhCN.newSession.titlePlaceholder}
                maxLength={120}
                autoComplete="off"
                disabled={submitting}
                aria-invalid={titleError !== null}
                data-testid="new-session-title"
              />
              <span className={`title-field-meta${titleError !== null ? " has-error" : ""}`}>
                {titleError ?? sessionCopy.titleCount.replace("{count}", String(title.length))}
              </span>
            </label>

            <SelectField
              label={zhCN.newSession.modelLabel}
              value={modelChoice}
              onChange={setModelChoice}
              disabled={submitting || selectedHarness === undefined || !caps.modelsSupported}
              hint={modelHint}
              testId="new-session-model"
            >
              <option value={MODEL_DEFAULT}>{zhCN.newSession.modelDefault}</option>
              {models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.label}（{model.id}）{model.is_default === true ? " · 默认" : ""}
                </option>
              ))}
              <option value={MODEL_CUSTOM}>{zhCN.newSession.modelCustom}</option>
            </SelectField>

            {modelChoice === MODEL_CUSTOM && caps.modelsSupported && (
              <label className="field">
                <span className="field-label">{zhCN.newSession.modelCustom.replace("…", "")}</span>
                <input
                  className="text-input"
                  value={customModel}
                  onChange={(event) => setCustomModel(event.target.value)}
                  placeholder={zhCN.newSession.modelCustomPlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={submitting}
                  data-testid="new-session-custom-model"
                />
              </label>
            )}

            <SelectField
              label={zhCN.newSession.effortLabel}
              value={effort}
              onChange={setEffort}
              disabled={submitting || !caps.effortsSupported}
              hint={effortHint}
              testId="new-session-effort"
            >
              <option value={VALUE_NONE}>{zhCN.newSession.effortDefault}</option>
              {efforts.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </SelectField>

            <SelectField
              label={zhCN.newSession.permissionLabel}
              value={permission}
              onChange={setPermission}
              disabled={submitting || !caps.permissionsSupported}
              hint={permissionHint}
              testId="new-session-permission"
            >
              <option value={VALUE_NONE}>{zhCN.newSession.permissionDefault}</option>
              {permissionModes.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </SelectField>

            {caps.slotsSupported && (
              <label className="field">
                <span className="field-label">{zhCN.newSession.slotLabel}</span>
                <input
                  className="text-input"
                  value={slot}
                  onChange={(event) => setSlot(event.target.value)}
                  placeholder={zhCN.newSession.slotPlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={submitting}
                  data-testid="new-session-slot"
                />
              </label>
            )}

            {caps.profilesSupported && (
              <label className="field">
                <span className="field-label">{zhCN.newSession.profileLabel}</span>
                <input
                  className="text-input"
                  value={profile}
                  onChange={(event) => setProfile(event.target.value)}
                  placeholder={zhCN.newSession.profilePlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={submitting}
                  data-testid="new-session-profile"
                />
              </label>
            )}

            <label className="field field-full">
              <span className="field-label">{zhCN.newSession.workspaceLabel}</span>
              <input
                className="text-input"
                value={workspace}
                onChange={(event) => setWorkspace(event.target.value)}
                placeholder={zhCN.newSession.workspacePlaceholder}
                autoComplete="off"
                spellCheck={false}
                disabled={submitting}
              />
            </label>
          </div>

          {error !== null && (
            <div className="form-error" role="alert">
              <AlertCircleIcon size={16} />
              <div className="form-error-body">
                <p className="form-error-title">{zhCN.newSession.errorTitle}</p>
                <p className="form-error-message">{error.message}</p>
                {error.hint !== null && error.hint.length > 0 && (
                  <p className="form-error-hint">{error.hint}</p>
                )}
                <code className="error-code">{error.code}</code>
              </div>
            </div>
          )}

          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={onClose}
              disabled={submitting}
            >
              {zhCN.newSession.cancel}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!canSubmit}
              data-testid="new-session-submit"
            >
              {submitting ? <><span className="spinner spinner-xs" aria-hidden="true" />{zhCN.newSession.submitting}</> : zhCN.newSession.submit}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
