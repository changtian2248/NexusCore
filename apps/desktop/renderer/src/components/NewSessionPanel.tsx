import { inline } from "../i18n/inline.js";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { sessionViewSchema } from "@nexuscore/contracts";
import type {
  CreateSessionBody,
  ExecutorInstanceView,
  HarnessDescriptor,
  InstanceCapabilities,
  ModelCatalogView,
  ProviderView,
  SessionView,
} from "@nexuscore/contracts";
import { a5Api } from "../features/m5/a5Api.js";
import { permissionNote } from "../features/m5/a5Logic.js";
import { ModelPicker } from "../features/m5/a5Ui.js";
import { fmt, copy } from "../i18n/index.js";
import { toApiError, type ApiError } from "../lib/api.js";
import { resolveCapabilities } from "../lib/capabilities.js";
import { isPermissionPreset } from "@nexuscore/contracts";
import { PermissionOptions, confirmFullAccess, isFullAccessChoice, presetNote, usePermissionPresets } from "../lib/permissionPresets.js";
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
import { commonText } from "../i18n/common.js";

const MODEL_DEFAULT = "__default__";
const MODEL_CUSTOM = "__custom__";
const VALUE_NONE = "__none__";

export interface NewSessionPanelProps {
  readonly harnesses: readonly HarnessDescriptor[];
  readonly harnessesLoading: boolean;
  readonly preferredHarnessId: string | null;
  readonly onClose: () => void;
  readonly onCreate: (body: CreateSessionBody) => Promise<SessionView>;
  /** A5：经实例建的会话。没给这个回调时不显示实例路径。 */
  readonly onAdopt?: ((session: SessionView) => void) | undefined;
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
  onAdopt,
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
  // A5 实例路径：有实例就优先选实例（供应商、凭据、目录、槽位能力都跟着实例走），
  // 全局默认实例会预选。拉不到实例（旧后端）就只剩原来的执行器路径，不挡路。
  const [instances, setInstances] = useState<ExecutorInstanceView[]>([]);
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [instanceId, setInstanceId] = useState("");
  const [instanceCaps, setInstanceCaps] = useState<InstanceCapabilities | null>(null);
  const [instanceCatalog, setInstanceCatalog] = useState<ModelCatalogView | null>(null);
  const [instanceModel, setInstanceModel] = useState<string | null>(null);
  const [harnessCaps, setHarnessCaps] = useState<InstanceCapabilities | null>(null);
  const instance = instances.find((item) => item.id === instanceId) ?? null;
  const presetInfo = usePermissionPresets(instance?.harness ?? selectedHarnessId);

  const hasOnAdopt = onAdopt !== undefined;
  useEffect(() => {
    if (!hasOnAdopt) return;
    let alive = true;
    Promise.all([a5Api.listInstances(), a5Api.listProviders(), a5Api.globalDefaults()])
      .then(([list, providerList, defaults]) => {
        if (!alive) return;
        const enabled = list.filter((item) => item.enabled);
        setInstances(enabled);
        setProviders(providerList);
        if (defaults.default_instance_id !== null && enabled.some((i) => i.id === defaults.default_instance_id)) {
          setInstanceId(defaults.default_instance_id);
        }
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [hasOnAdopt]);

  useEffect(() => {
    setInstanceCaps(null); setInstanceCatalog(null); setInstanceModel(null);
    setEffort(VALUE_NONE); setPermission(VALUE_NONE);
    if (instanceId === "") return;
    let alive = true;
    Promise.all([a5Api.instanceCapabilities(instanceId), a5Api.instanceModelCatalog(instanceId)])
      .then(([capsNext, catalogNext]) => { if (alive) { setInstanceCaps(capsNext); setInstanceCatalog(catalogNext); } })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [instanceId]);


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
  // 没选实例时也按槽位收窄：槽位清单和权限都从服务端拿，和建会话校验同一份。
  useEffect(() => {
    if (instanceId !== "" || selectedHarnessId === "") { setHarnessCaps(null); return; }
    let alive = true;
    a5Api.harnessCapabilities(selectedHarnessId, slot === "" ? null : slot)
      .then((next) => { if (alive) setHarnessCaps(next); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [instanceId, selectedHarnessId, slot]);

  const activeCaps = instance !== null ? instanceCaps : harnessCaps;
  const canSubmit = !submitting && (instance !== null
    ? onAdopt !== undefined
    : selectedHarness !== undefined && isRunnable(selectedHarness));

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
    if (!canSubmit || (instance === null && selectedHarness === undefined)) return;
    const titleValidation = validateSessionTitle(title);
    if (titleValidation !== null) {
      setTitleError(titleValidation);
      titleInputRef.current?.focus();
      return;
    }
    const trimmedTitle = title.trim();
    setTitleError(null);

    if (instance !== null && onAdopt !== undefined) {
      setSubmitting(true);
      setError(null);
      try {
        const result = await a5Api.createInstanceSession(instance.id, {
          ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
          model: instanceModel,
          effort: effort === VALUE_NONE ? null : effort,
          permission_mode: permission === VALUE_NONE ? null : permission,
          ...(isFullAccessChoice(permission) ? { confirm_full_access: true } : {}),
          workspace_path: workspace.trim() === "" ? null : workspace.trim(),
        });
        onAdopt(sessionViewSchema.parse(result["session"]));
        onClose();
      } catch (cause) {
        // 服务端当场拒的组合（槽位权限、effort）原样摆出来，不吞。
        setError(toApiError(cause));
        setSubmitting(false);
      }
      return;
    }
    const body: CreateSessionBody = { harness: selectedHarness!.id };
    if (trimmedTitle.length > 0) body.title = trimmedTitle;
    if (caps.modelsSupported) {
      if (modelChoice === MODEL_CUSTOM) {
        const custom = customModel.trim();
        if (custom.length > 0) body.model = custom;
      } else if (modelChoice !== MODEL_DEFAULT) {
        body.model = modelChoice;
      }
    }
    if (efforts.includes(effort)) body.effort = effort;
    if (permissionModes.includes(permission) || isPermissionPreset(permission)) {
      body.permission_mode = permission;
      if (isFullAccessChoice(permission)) body.confirm_full_access = true;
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
  const efforts = activeCaps?.efforts ?? caps.efforts;
  const permissionModes = activeCaps?.permission_modes ?? caps.permissionModes;
  const modelHint = selectedHarness !== undefined && !caps.modelsSupported ? caps.modelsReason : null;
  const effortHint = selectedHarness !== undefined && !caps.effortsSupported ? caps.effortsReason : null;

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
              {copy.newSession.title}
            </h2>
            <p className="modal-subtitle">{copy.newSession.subtitle}</p>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            disabled={submitting}
            aria-label={copy.newSession.close}
            title={copy.newSession.close}
          >
            <XIcon size={16} />
          </button>
        </div>

        <form className="modal-form" onSubmit={(event) => void handleSubmit(event)}>
          {instances.length > 0 && (
            <section className="form-section">
              <h3 className="field-label">{inline.session.instance}</h3>
              <select className="select" value={instanceId} disabled={submitting} data-testid="new-session-instance"
                onChange={(event) => setInstanceId(event.target.value)}>
                <option value="">{inline.session.noInstance}</option>
                {instances.map((item) => {
                  const provider = providers.find((x) => x.id === item.provider_id);
                  return (
                    <option key={item.id} value={item.id}>
                      {item.name} · {item.harness}{item.slot ? inline.session.slotSuffix(item.slot) : ""} · {provider?.official ? inline.session.officialSubscription : provider?.name ?? inline.session.providerMissing}
                    </option>
                  );
                })}
              </select>
              <p className="form-note">
                {instance === null
                  ? inline.session.instanceHint
                  : inline.session.instanceCaps(instance.slot ?? null)}
              </p>
            </section>
          )}
          {instance === null && (
          <section className="form-section">
            <h3 className="field-label">{copy.newSession.harnessSection}</h3>
            {harnesses.length === 0 ? (
              <p className="form-note">
                {harnessesLoading
                  ? copy.newSession.harnessesLoading
                  : copy.newSession.noReadyHarness}
              </p>
            ) : (
              <>
                <div
                  className="harness-options"
                  role="radiogroup"
                  aria-label={copy.newSession.harnessSection}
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
                                {copy.harnessDetail.recommendedBadge}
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
                              {fmt(copy.newSession.harnessReason, {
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
                {!anyRunnableReal && <p className="form-note">{copy.harnessState.noRunnableReal}</p>}
                {harnesses.some(isSimulated) && (
                  <label className="form-note">
                    <input
                      type="checkbox"
                      checked={showSimulated}
                      onChange={(event) => setShowSimulated(event.target.checked)}
                      data-testid="new-session-show-simulated"
                    />{" "}
                    {copy.harnessState.showSimulated}
                  </label>
                )}
              </>
            )}
          </section>
          )}

          <div className="form-grid">
            <label className="field field-full title-field">
              <span className="field-label">{copy.newSession.titleLabel}</span>
              <input
                ref={titleInputRef}
                className="text-input"
                value={title}
                onChange={(event) => {
                  setTitle(event.target.value);
                  setTitleError(null);
                }}
                placeholder={copy.newSession.titlePlaceholder}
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

            {instance !== null ? (
              <ModelPicker catalog={instanceCatalog} value={instanceModel} label={inline.session.model}
                noneLabel={inline.session.instanceDefault(instance.defaults.model ?? null)}
                testId="new-session-instance-model" disabled={submitting}
                onChange={setInstanceModel} />
            ) : (
              <>
            <SelectField
              label={copy.newSession.modelLabel}
              value={modelChoice}
              onChange={setModelChoice}
              disabled={submitting || selectedHarness === undefined || !caps.modelsSupported}
              hint={modelHint}
              testId="new-session-model"
            >
              <option value={MODEL_DEFAULT}>{copy.newSession.modelDefault}</option>
              {models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.label}{commonText.openParen}{model.id}{commonText.closeParen}{model.is_default === true ? inline.session.defaultSuffix : ""}
                </option>
              ))}
              <option value={MODEL_CUSTOM}>{copy.newSession.modelCustom}</option>
            </SelectField>

            {modelChoice === MODEL_CUSTOM && caps.modelsSupported && (
              <label className="field">
                <span className="field-label">{copy.newSession.modelCustom.replace("…", "")}</span>
                <input
                  className="text-input"
                  value={customModel}
                  onChange={(event) => setCustomModel(event.target.value)}
                  placeholder={copy.newSession.modelCustomPlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={submitting}
                  data-testid="new-session-custom-model"
                />
              </label>
            )}

              </>
            )}

            <SelectField
              label={copy.newSession.effortLabel}
              value={effort}
              onChange={setEffort}
              disabled={submitting || efforts.length === 0}
              hint={efforts.length === 0 ? (activeCaps?.notes.join(" ") || effortHint) : null}
              testId="new-session-effort"
            >
              <option value={VALUE_NONE}>{copy.newSession.effortDefault}</option>
              {efforts.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </SelectField>

            <SelectField
              label={copy.newSession.permissionLabel}
              value={permission}
              onChange={(value) => { if (confirmFullAccess(value)) setPermission(value); }}
              disabled={submitting}
              hint={permission !== VALUE_NONE
                ? (presetNote(presetInfo, permission) ?? permissionNote(instance?.harness ?? selectedHarnessId, permission))
                : (activeCaps?.permission_note ?? inline.session.permissionDefaultNote)}
              testId="new-session-permission"
            >
              <option value={VALUE_NONE}>{inline.session.workspaceAutoDefault}</option>
              <PermissionOptions info={presetInfo} nativeModes={permissionModes} />
            </SelectField>

            {instance === null && caps.slotsSupported && (
              harnessCaps !== null && harnessCaps.slots.length > 0 ? (
                <SelectField label={copy.newSession.slotLabel} value={slot}
                  onChange={(value) => { setSlot(value); setPermission(VALUE_NONE); }}
                  disabled={submitting} testId="new-session-slot"
                  hint={inline.session.slotHint}>
                  <option value="">{inline.session.slotAuto}</option>
                  {harnessCaps.slots.map((item) => (
                    <option key={item.id} value={item.id} disabled={!item.usable}>
                      {item.id}{commonText.openParen}{item.version ?? inline.session.versionUnknown}{commonText.closeParen}{item.usable ? item.permission_modes.length > 0 ? inline.session.hasPermissionFlag : inline.session.noPermissionFlag : inline.session.cannotRun}
                    </option>
                  ))}
                </SelectField>
              ) : (
                <label className="field">
                  <span className="field-label">{copy.newSession.slotLabel}</span>
                  <input className="text-input" value={slot} onChange={(event) => setSlot(event.target.value)}
                    placeholder={inline.session.noSlotList} autoComplete="off" spellCheck={false}
                    disabled={submitting} data-testid="new-session-slot" />
                </label>
              )
            )}

            {instance === null && caps.profilesSupported && (
              <label className="field">
                <span className="field-label">{copy.newSession.profileLabel}</span>
                <input
                  className="text-input"
                  value={profile}
                  onChange={(event) => setProfile(event.target.value)}
                  placeholder={copy.newSession.profilePlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={submitting}
                  data-testid="new-session-profile"
                />
              </label>
            )}

            <label className="field field-full">
              <span className="field-label">{copy.newSession.workspaceLabel}</span>
              <input
                className="text-input"
                value={workspace}
                onChange={(event) => setWorkspace(event.target.value)}
                placeholder={copy.newSession.workspacePlaceholder}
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
                <p className="form-error-title">{copy.newSession.errorTitle}</p>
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
              {copy.newSession.cancel}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!canSubmit}
              data-testid="new-session-submit"
            >
              {submitting ? <><span className="spinner spinner-xs" aria-hidden="true" />{copy.newSession.submitting}</> : copy.newSession.submit}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
