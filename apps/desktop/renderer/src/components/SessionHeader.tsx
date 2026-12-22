import { inline } from "../i18n/inline.js";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import type {
  HarnessDescriptor,
  PatchSessionBody,
  SessionStatus,
  SessionView,
} from "@nexuscore/contracts";
import { fmt, copy } from "../i18n/index.js";
import { buildHarnessCorrection, resolveCapabilities } from "../lib/capabilities.js";
import {
  availabilityLabel,
  harnessTone,
  sessionStatusLabel,
  truncate,
} from "../lib/format.js";
import {
  ChevronDownIcon,
  CpuIcon,
  FolderIcon,
  GaugeIcon,
  LayersIcon,
  LockIcon,
  PencilIcon,
  ShieldIcon,
  SparklesIcon,
  StopIcon,
} from "./Icons.js";
import { honestStateOf, installAxisLabel, isRunnable, isSimulated, verificationAxisLabel } from "../lib/honestState.js";
import { sessionCopy } from "./sessionCopy.js";
import { api, type PermissionPresetsInfo } from "../lib/api.js";
import { PERMISSION_PRESET_LABELS, isPermissionPreset, resolveLocalized } from "@nexuscore/contracts";
import { Picker, type PickerOption } from "./Picker.js";
import { commonText } from "../i18n/common.js";
import { getLocale } from "../i18n/locale.js";

export interface SessionHeaderProps {
  readonly session: SessionView;
  readonly harnesses: readonly HarnessDescriptor[];
  readonly onPatch: (patch: PatchSessionBody, failureTitle?: string) => Promise<boolean>;
  readonly onCancel: () => Promise<boolean>;
}

function EditableTitle({
  title,
  disabled,
  onRename,
}: {
  readonly title: string;
  readonly disabled: boolean;
  readonly onRename: (next: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const cancelRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing]);

  const startEdit = (): void => {
    if (disabled) return;
    cancelRef.current = false;
    setDraft(title);
    setEditing(true);
  };

  const commit = (): void => {
    if (cancelRef.current) {
      cancelRef.current = false;
      setEditing(false);
      return;
    }
    const next = draft.trim();
    setEditing(false);
    if (next.length > 0 && next !== title) onRename(next);
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        className="title-input"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.blur();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            cancelRef.current = true;
            event.currentTarget.blur();
          }
        }}
        aria-label={copy.header.renameInputLabel}
        maxLength={120}
      />
    );
  }

  return (
    <h1 className="session-title-heading">
      <button
        type="button"
        className="title-button"
        onClick={startEdit}
        disabled={disabled}
        aria-label={copy.header.renameLabel}
        title={disabled ? copy.header.settingsDisabledRunning : copy.header.renameHint}
      >
        <span className="session-title">{title.length > 0 ? title : copy.header.untitled}</span>
        {!disabled && <PencilIcon size={13} className="title-pencil" />}
      </button>
    </h1>
  );
}

function StatusBadge({ status }: { readonly status: SessionStatus }) {
  return (
    <span className={`status-badge status-badge-${status}`}>
      <span className={`status-dot status-dot-${status}`} aria-hidden="true" />
      {sessionStatusLabel(status)}
    </span>
  );
}

function CustomModelForm({
  initialValue,
  onApply,
}: {
  readonly initialValue: string;
  readonly onApply: (value: string) => void;
}) {
  const [value, setValue] = useState(initialValue);
  const inputId = useId();
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const next = value.trim();
    if (next.length === 0) return;
    onApply(next);
  };
  return (
    <form className="picker-form" onSubmit={submit}>
      <label className="picker-form-label" htmlFor={inputId}>
        {copy.header.customModel}
      </label>
      <div className="picker-form-row">
        <input
          id={inputId}
          className="text-input text-input-sm"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={copy.header.customModelPlaceholder}
          autoComplete="off"
          spellCheck={false}
        />
        <button
          type="submit"
          className="btn btn-secondary btn-sm"
          disabled={value.trim().length === 0}
        >
          {copy.header.customModelApply}
        </button>
      </div>
    </form>
  );
}

function WorkspaceForm({
  current,
  onSave,
}: {
  readonly current: string | null;
  readonly onSave: (value: string | null) => void;
}) {
  const [value, setValue] = useState(current ?? "");
  const inputId = useId();
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const next = value.trim();
    onSave(next.length === 0 ? null : next);
  };
  return (
    <form className="picker-form" onSubmit={submit}>
      <label className="picker-form-label" htmlFor={inputId}>
        {copy.header.workspaceLabel}
      </label>
      <div className="picker-form-row">
        <input
          id={inputId}
          className="text-input text-input-sm"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={copy.header.workspacePlaceholder}
          autoComplete="off"
          spellCheck={false}
        />
        <button type="submit" className="btn btn-secondary btn-sm">
          {copy.header.workspaceSave}
        </button>
      </div>
      {current !== null && current.length > 0 && (
        <button type="button" className="text-btn" onClick={() => onSave(null)}>
          {copy.header.workspaceClear}
        </button>
      )}
    </form>
  );
}

function HarnessFieldForm({
  label,
  current,
  placeholder,
  onSave,
}: {
  readonly label: string;
  readonly current: string | null;
  readonly placeholder: string;
  readonly onSave: (value: string | null) => void;
}) {
  const [value, setValue] = useState(current ?? "");
  const inputId = useId();
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const next = value.trim();
    onSave(next.length === 0 ? null : next);
  };
  return (
    <form className="picker-form" onSubmit={submit}>
      <label className="picker-form-label" htmlFor={inputId}>
        {label}
      </label>
      <div className="picker-form-row">
        <input
          id={inputId}
          className="text-input text-input-sm"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
        />
        <button type="submit" className="btn btn-secondary btn-sm">
          {copy.header.fieldSave}
        </button>
      </div>
      {current !== null && current.length > 0 && (
        <button type="button" className="text-btn" onClick={() => onSave(null)}>
          {copy.header.fieldClear}
        </button>
      )}
    </form>
  );
}

function PillContent({
  icon,
  label,
  value,
  tone,
  trailing,
}: {
  readonly icon?: ReactNode;
  readonly label: string;
  readonly value: string;
  readonly tone?: string | undefined;
  readonly trailing?: ReactNode;
}) {
  return (
    <>
      {tone !== undefined ? (
        <span className={`tone-dot tone-${tone}`} aria-hidden="true" />
      ) : icon !== undefined ? (
        <span className="pill-icon" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      <span className="pill-label">{label}</span>
      <span className="pill-value">{value}</span>
      {trailing}
    </>
  );
}

/**
 * 会话顶栏：
 *  - 标题（点击重命名 → PATCH title）、状态徽章、停止按钮（仅 running）；
 *  - 草稿态可切换 harness（只允许 ready 项，不可用项展示原因且不可选）、模型（含自定义输入）、
 *    effort、权限模式、槽位 / Profile（由 descriptor.capabilities 决定显隐）、工作目录；
 *  - 模型 / effort / 权限模式选项全部来自 descriptor：能力关闭或列表为空时禁用并展示原因
 *    （不硬编码任何执行器取值，权限不支持时明确提示无法保证只读隔离）；
 *  - 切换 harness 后按新 descriptor 校正 PATCH 返回的会话快照：清空不适用的
 *    model / effort / permission_mode / harness_slot / harness_profile；
 *  - 已锁定（harness_locked，拿到原生 ID 或有一轮成功才锁，发送不锁）时 harness
 *    控件禁用 + 锁图标；已有原生会话时槽位 / Profile 一并禁用（后端也会 409，
 *    界面先说清，别让人填完才吃错误），
 *    模型 / effort / 权限仍可 PATCH；运行中所有设置控件禁用（后端会返回 409 BUSY）。
 */
export function SessionHeader({ session, harnesses, onPatch, onCancel }: SessionHeaderProps) {
  const running = session.status === "running";
  const locked = session.harness_locked;
  // BUG-A3-3：原生会话住在槽位/Profile 决定的 home 里，有了原生 ID 就不许
  // 直接改这两个字段。后端 409 兜底，这里先禁用并说明。
  const nativeBound = session.harness_session_id !== null;
  const [cancelling, setCancelling] = useState(false);
  const cancelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (running) return;
    setCancelling(false);
    if (cancelTimerRef.current !== null) {
      clearTimeout(cancelTimerRef.current);
      cancelTimerRef.current = null;
    }
  }, [running]);

  useEffect(
    () => () => {
      if (cancelTimerRef.current !== null) clearTimeout(cancelTimerRef.current);
    },
    [],
  );

  const handleCancel = async (): Promise<void> => {
    if (cancelling) return;
    setCancelling(true);
    let ok = false;
    try {
      ok = await onCancel();
    } catch {
      ok = false;
    }
    if (!ok) {
      setCancelling(false);
      return;
    }
    // 兜底：即使 WS 短暂断开未及时收到 turn.completed，也在 2.5s 后恢复按钮
    cancelTimerRef.current = setTimeout(() => {
      cancelTimerRef.current = null;
      setCancelling(false);
    }, 2500);
  };

  const descriptor = harnesses.find((item) => item.id === session.harness);
  const harnessName = descriptor?.name ?? session.harness;
  const harnessIdTone = harnessTone(session.harness);
  const settingsLocked = running;
  const caps = resolveCapabilities(descriptor);

  // 草稿切换 harness 后，跟随 PATCH 返回的 session 快照按新 descriptor 校正字段：
  // 清空新执行器不适用的 model / effort / permission_mode / harness_slot / harness_profile。
  const reconciledHarnessRef = useRef(session.harness);
  useEffect(() => {
    if (reconciledHarnessRef.current === session.harness) return;
    if (descriptor === undefined || descriptor.id !== session.harness) return;
    reconciledHarnessRef.current = session.harness;
    if (running || locked) return;
    const correction = buildHarnessCorrection(session, descriptor);
    if (correction !== null) void onPatch(correction);
  }, [session, descriptor, running, locked, onPatch]);

  // ---- 执行器选项：能跑的可选（未验证带警告），跑不了的展示原因且不可选 ----
  // 模拟执行器默认不在列表里；当前会话本来就是模拟的才保留它，免得选择器对不上。
  const harnessOptions: PickerOption[] = harnesses
    .filter((harness) => !isSimulated(harness) || harness.id === session.harness)
    .map((harness) => {
      const ready = isRunnable(harness);
      const honest = honestStateOf(harness);
      return {
        value: harness.id,
        label: harness.name,
        description: ready
          ? `${installAxisLabel(harness)} · ${verificationAxisLabel(harness)}${honest.run_warning === null ? "" : ` · ${honest.run_warning}`}`
          : fmt(copy.newSession.harnessReason, {
              reason: harness.unavailable_reason ?? availabilityLabel(harness.availability),
            }),
        disabled: !ready,
        active: harness.id === session.harness,
        tone: harnessTone(harness.id),
        badge: honest.simulated
          ? copy.harnessDetail.simulatedBadge
          : ready
            ? availabilityLabel(harness.availability)
            : copy.header.picker.unavailableSuffix,
      };
    });
  if (!harnesses.some((harness) => harness.id === session.harness)) {
    harnessOptions.unshift({
      value: session.harness,
      label: session.harness,
      description: copy.sidebar.noHarness,
      active: true,
      tone: harnessIdTone,
    });
  }

  // ---- 模型选项：descriptor.models + 自定义模型 id + 默认 ----
  const models = descriptor?.models ?? [];
  const modelInList = session.model !== null && models.some((model) => model.id === session.model);
  const modelOptions: PickerOption[] = [];
  if (session.model === null) {
    modelOptions.push({
      value: null,
      label: copy.header.defaultValue,
      description: copy.newSession.modelDefault,
      active: true,
    });
  } else if (!modelInList) {
    modelOptions.push({
      value: session.model,
      label: session.model,
      description: copy.header.customModel,
      active: true,
    });
  }
  for (const model of models) {
    modelOptions.push({
      value: model.id,
      label: model.label,
      description: model.is_default === true ? `${model.id} · ${sessionCopy.defaultModel}` : model.id,
      active: model.id === session.model,
    });
  }
  if (session.model !== null) {
    modelOptions.push({
      value: null,
      label: copy.header.defaultValue,
      description: copy.newSession.modelDefault,
      active: false,
    });
  }
  const modelValueLabel =
    session.model === null
      ? copy.header.defaultValue
      : (models.find((model) => model.id === session.model)?.label ?? session.model);
  const modelTriggerValue = caps.modelsSupported
    ? modelValueLabel
    : (session.model ?? copy.header.unsupportedValue);

  // ---- effort / 权限模式选项 ----
  const efforts = descriptor?.capabilities.efforts ?? [];
  const effortOptions: PickerOption[] = [
    { value: null, label: copy.header.defaultValue, active: session.effort === null },
    ...efforts.map((effort): PickerOption => ({
      value: effort,
      label: effort,
      active: effort === session.effort,
    })),
  ];
  if (session.effort !== null && !efforts.includes(session.effort)) {
    effortOptions.splice(1, 0, {
      value: session.effort,
      label: session.effort,
      description: sessionCopy.current,
      active: true,
    });
  }
  const effortTriggerValue = caps.effortsSupported
    ? (session.effort ?? copy.header.defaultValue)
    : (session.effort ?? copy.header.unsupportedValue);

  // A7：选的是 NexusCore 预设，不是七套原生档位。预设在这家实际
  // 意味着什么（降级/表达不了）由服务端声明，界面照着显示。
  const [presetInfo, setPresetInfo] = useState<PermissionPresetsInfo | null>(null);
  useEffect(() => {
    let alive = true;
    api.permissionPresets(session.harness).then(
      (info) => { if (alive) setPresetInfo(info); },
      () => { if (alive) setPresetInfo(null); },
    );
    return () => { alive = false; };
  }, [session.harness]);
  const permissionModes = descriptor?.capabilities.permission_modes ?? [];
  const permissionOptions: PickerOption[] = [
    {
      value: null,
      label: inline.session.workspaceAutoDefault,
      description: inline.session.workspaceAutoNote,
      active: session.permission_mode === null,
    },
    ...(presetInfo?.presets ?? [])
      .filter((p) => p.preset !== "workspace")
      .map((p): PickerOption => ({
        value: p.preset,
        label: p.label,
        description: p.unsupported ?? p.degradation,
        disabled: p.unsupported !== null,
        active: p.preset === session.permission_mode,
      })),
    ...permissionModes.map((mode): PickerOption => ({
      value: mode,
      label: inline.session.nativeMode(mode),
      active: mode === session.permission_mode,
    })),
  ];
  if (
    session.permission_mode !== null &&
    !permissionModes.includes(session.permission_mode) &&
    !isPermissionPreset(session.permission_mode)
  ) {
    permissionOptions.splice(1, 0, {
      value: session.permission_mode,
      label: session.permission_mode,
      description: sessionCopy.current,
      active: true,
    });
  }
  const permissionTriggerValue =
    session.permission_mode === null
      ? inline.session.workspaceAuto
      : isPermissionPreset(session.permission_mode)
        ? resolveLocalized(PERMISSION_PRESET_LABELS[session.permission_mode], getLocale())
        : session.permission_mode;

  const workspaceValue = session.workspace_path;

  return (
    <header className="session-header">
      <div className="session-header-inner">
        <div className="session-header-top">
          <EditableTitle
            title={session.title}
            disabled={running}
            onRename={(next) => {
              void onPatch({ title: next }, copy.toasts.renameFailed);
            }}
          />
          <StatusBadge status={session.status} />
          {session.harness_session_id !== null && (
            <span
              className="harness-session-chip"
              title={`${copy.header.harnessSession}: ${session.harness_session_id}`}
            >
              {truncate(session.harness_session_id, 20)}
            </span>
          )}
          <span className="header-spacer" />
          {running && (
            <button
              type="button"
              className="btn btn-sm btn-danger btn-stop"
              onClick={() => void handleCancel()}
              disabled={cancelling}
              aria-label={copy.header.stopLabel}
              title={copy.header.stopLabel}
            >
              <StopIcon size={13} />
              <span>{cancelling ? copy.header.stopping : copy.header.stop}</span>
            </button>
          )}
        </div>

        <div className="session-controls" role="group" aria-label={sessionCopy.settings}>
          <Picker
            ariaLabel={`${copy.header.harnessLabel}${commonText.colon}${harnessName}`}
            className="picker-harness"
            triggerContent={
              <PillContent
                tone={harnessIdTone}
                label={copy.header.harnessLabel}
                value={harnessName}
                trailing={locked ? <LockIcon size={12} className="pill-lock" /> : undefined}
              />
            }
            options={harnessOptions}
            disabled={settingsLocked || locked}
            disabledHint={locked ? copy.header.lockedHarness : copy.header.settingsDisabledRunning}
            note={locked ? copy.header.picker.lockedOptionHint : null}
            onSelect={(value) => {
              if (value !== null && value !== session.harness) {
                void onPatch({ harness: value });
              }
            }}
          />

          {locked && (
            <span className="lock-note" title={copy.header.lockedHarness}>
              <LockIcon size={12} aria-hidden="true" />
              <span>{copy.header.lockedHarness}</span>
            </span>
          )}

          <Picker
            ariaLabel={`${copy.header.modelLabel}${commonText.colon}${modelTriggerValue}`}
            triggerContent={
              <PillContent
                icon={<LayersIcon size={13} />}
                label={copy.header.modelLabel}
                value={modelTriggerValue}
              />
            }
            options={caps.modelsSupported ? modelOptions : []}
            disabled={settingsLocked || !caps.modelsSupported}
            disabledHint={
              settingsLocked ? copy.header.settingsDisabledRunning : caps.modelsReason
            }
            tooltip={
              caps.modelsSupported ? (session.model ?? undefined) : (caps.modelsReason ?? undefined)
            }
            onSelect={(value) => {
              if (value !== session.model) void onPatch({ model: value });
            }}
            footer={
              caps.modelsSupported
                ? (close) => (
                    <CustomModelForm
                      key={session.model ?? "__none__"}
                      initialValue={session.model !== null && !modelInList ? session.model : ""}
                      onApply={(value) => {
                        void onPatch({ model: value });
                        close();
                      }}
                    />
                  )
                : undefined
            }
          />
          {!caps.modelsSupported && (
            <span
              className="control-reason"
              data-testid="capability-reason-models"
              title={caps.modelsReason ?? undefined}
            >
              {caps.modelsReason}
            </span>
          )}

          <Picker
            ariaLabel={`${copy.header.effortLabel}${commonText.colon}${effortTriggerValue}`}
            triggerContent={
              <PillContent
                icon={<GaugeIcon size={13} />}
                label={copy.header.effortLabel}
                value={effortTriggerValue}
              />
            }
            options={caps.effortsSupported ? effortOptions : []}
            disabled={settingsLocked || !caps.effortsSupported}
            disabledHint={
              settingsLocked ? copy.header.settingsDisabledRunning : caps.effortsReason
            }
            tooltip={caps.effortsSupported ? undefined : (caps.effortsReason ?? undefined)}
            onSelect={(value) => {
              if (value !== session.effort) void onPatch({ effort: value });
            }}
          />
          {!caps.effortsSupported && (
            <span
              className="control-reason"
              data-testid="capability-reason-efforts"
              title={caps.effortsReason ?? undefined}
            >
              {caps.effortsReason}
            </span>
          )}

          <Picker
            ariaLabel={`${copy.header.permissionLabel}${commonText.colon}${permissionTriggerValue}`}
            triggerContent={
              <PillContent
                icon={<ShieldIcon size={13} />}
                label={copy.header.permissionLabel}
                value={permissionTriggerValue}
              />
            }
            options={permissionOptions}
            disabled={settingsLocked}
            disabledHint={settingsLocked ? copy.header.settingsDisabledRunning : undefined}
            onSelect={(value) => {
              if (value === session.permission_mode) return;
              // A7：完全放行要显式确认，服务端也拦，界面先把话说清。
              const full = value === "full_access" || value === "bypassPermissions" || value === "danger-full-access" || value === "full";
              if (full && !window.confirm(inline.session.fullAccessConfirm)) return;
              void onPatch({ permission_mode: value, ...(full ? { confirm_full_access: true } : {}) });
            }}
          />
          {!caps.permissionsSupported && (
            <span
              className="control-reason"
              data-testid="capability-reason-permissions"
              title={caps.permissionsReason ?? undefined}
            >
              {caps.permissionsReason}
            </span>
          )}

          <details className="session-more" onKeyDown={(event) => {
            if (event.key !== "Escape" || !event.currentTarget.open) return;
            event.currentTarget.open = false;
            event.currentTarget.querySelector("summary")?.focus();
            event.stopPropagation();
          }}>
            <summary className="btn btn-ghost btn-sm">
              {sessionCopy.more}<ChevronDownIcon size={13} />
            </summary>
            <div className="session-extra">
          {caps.slotsSupported && (
            <Picker
              ariaLabel={`${copy.header.slotLabel}${commonText.colon}${session.harness_slot ?? copy.header.slotDefault}`}
              className="picker-slot"
              triggerContent={
                <PillContent
                  icon={<CpuIcon size={13} />}
                  label={copy.header.slotLabel}
                  value={session.harness_slot ?? copy.header.slotDefault}
                />
              }
              options={[]}
              disabled={settingsLocked || nativeBound}
              disabledHint={
                nativeBound ? copy.header.slotLocked : copy.header.settingsDisabledRunning
              }
              tooltip={session.harness_slot ?? copy.header.slotDefault}
              onSelect={() => {
                /* 槽位通过底部表单保存 */
              }}
              footer={(close) => (
                <HarnessFieldForm
                  key={session.harness_slot ?? "__none__"}
                  label={copy.header.slotLabel}
                  current={session.harness_slot}
                  placeholder={copy.header.slotPlaceholder}
                  onSave={(value) => {
                    void onPatch({ harness_slot: value });
                    close();
                  }}
                />
              )}
            />
          )}

          {caps.profilesSupported && (
            <Picker
              ariaLabel={`${copy.header.profileLabel}${commonText.colon}${session.harness_profile ?? copy.header.profileUnset}`}
              className="picker-profile"
              triggerContent={
                <PillContent
                  icon={<SparklesIcon size={13} />}
                  label={copy.header.profileLabel}
                  value={session.harness_profile ?? copy.header.profileUnset}
                />
              }
              options={[]}
              disabled={settingsLocked || nativeBound}
              disabledHint={
                nativeBound ? copy.header.slotLocked : copy.header.settingsDisabledRunning
              }
              tooltip={session.harness_profile ?? copy.header.profileUnset}
              onSelect={() => {
                /* Profile 通过底部表单保存 */
              }}
              footer={(close) => (
                <HarnessFieldForm
                  key={session.harness_profile ?? "__none__"}
                  label={copy.header.profileLabel}
                  current={session.harness_profile}
                  placeholder={copy.header.profilePlaceholder}
                  onSave={(value) => {
                    void onPatch({ harness_profile: value });
                    close();
                  }}
                />
              )}
            />
          )}

          <Picker
            ariaLabel={
              workspaceValue !== null
                ? `${copy.header.workspaceLabel}${commonText.colon}${workspaceValue}`
                : copy.header.workspaceUnset
            }
            className="picker-workspace"
            align="right"
            triggerContent={
              <PillContent
                icon={<FolderIcon size={13} />}
                label={copy.header.workspaceLabel}
                value={workspaceValue !== null ? truncate(workspaceValue, 22) : copy.header.workspaceUnset}
              />
            }
            options={[]}
            disabled={settingsLocked}
            disabledHint={copy.header.settingsDisabledRunning}
            tooltip={workspaceValue ?? copy.header.workspaceUnset}
            onSelect={() => {
              /* 工作目录通过底部表单保存 */
            }}
            footer={(close) => (
              <WorkspaceForm
                key={workspaceValue ?? "__none__"}
                current={workspaceValue}
                onSave={(value) => {
                  void onPatch({ workspace_path: value });
                  close();
                }}
              />
            )}
          />

            </div>
          </details>
          {running && (
            <span className="session-controls-hint">{copy.header.settingsDisabledRunning}</span>
          )}
          {!running && !locked && (
            <span className="session-controls-hint">
              {/* 首轮失败/取消的会话也没锁定，但它不是草稿，别乱叫。 */}
              {session.status === "draft" ? copy.header.draftEditable : copy.header.unlockedEditable}
            </span>
          )}
        </div>
      </div>
    </header>
  );
}
