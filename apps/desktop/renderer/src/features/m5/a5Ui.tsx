import { useState } from "react";
import type { ModelCatalogView } from "@nexuscore/contracts";
import { credentialLabel, modelEntryLabel, modelVerification, timeAgo } from "./a5Logic.js";
import { a5UiText } from "./a5Ui.strings.js";
import { commonText } from "../../i18n/common.js";

/**
 * A5 共用小组件。两个纪律写在组件里，不靠每个调用方自觉：
 * - 模型选择器：目录为空也给手填（BUG-A5-1），传不进模型的家干脆不给框；
 * - 凭据录入：只写不读，输入框永远从空开始，提交后立刻清，界面只有末四位。
 */

const CUSTOM = "__custom__";

export function ModelPicker({
  catalog,
  value,
  onChange,
  label = a5UiText.model,
  allowNone = true,
  noneLabel = a5UiText.notSetTheToolS,
  disabled = false,
  testId,
}: {
  readonly catalog: ModelCatalogView | null;
  readonly value: string | null;
  readonly onChange: (model: string | null) => void;
  readonly label?: string;
  readonly allowNone?: boolean;
  readonly noneLabel?: string;
  readonly disabled?: boolean;
  readonly testId?: string;
}) {
  const entries = catalog?.entries ?? [];
  const inCatalog = value !== null && entries.some((entry) => entry.id === value);
  const [customOpen, setCustomOpen] = useState(false);
  const showCustom = customOpen || (value !== null && !inCatalog);

  if (catalog !== null && !catalog.accepts_model) {
    return (
      <div className="m5-field m5-field-full">
        <span className="m5-field-label">{label}</span>
        <p className="m5-hint" role="note">{catalog.unavailable_reason}</p>
      </div>
    );
  }
  const verification = modelVerification(value, entries);
  return (
    <div className="m5-field m5-field-full">
      <span className="m5-field-label">
        {label}
        {verification === "handfilled" && <span className="m5-badge m5-badge-warn">{a5UiText.handEnteredUnverified}</span>}
        {catalog?.fetched_at != null && (
          <span className="m5-muted">{a5UiText.catalogFetched}{timeAgo(catalog.fetched_at)}</span>
        )}
      </span>
      <select
        className="m5-select"
        data-testid={testId}
        value={showCustom ? CUSTOM : (value ?? "")}
        disabled={disabled}
        onChange={(event) => {
          const next = event.target.value;
          if (next === CUSTOM) {
            setCustomOpen(true);
            return;
          }
          setCustomOpen(false);
          onChange(next === "" ? null : next);
        }}
      >
        {allowNone && <option value="">{noneLabel}</option>}
        {entries.map((entry) => (
          <option key={entry.id} value={entry.id}>
            {entry.label === entry.id ? entry.id : `${entry.label}${commonText.openParen}${entry.id}${commonText.closeParen}`} — {modelEntryLabel(entry)}
            {entry.is_default === true ? a5UiText.catalogDefault : ""}
          </option>
        ))}
        <option value={CUSTOM}>{a5UiText.enterAModelIdBy}</option>
      </select>
      {showCustom && (
        <input
          className="m5-input"
          data-testid={testId === undefined ? undefined : `${testId}-custom`}
          value={value ?? ""}
          placeholder={a5UiText.forExampleMiniMaxM3}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value.trim() === "" ? null : event.target.value)}
        />
      )}
      {catalog?.unavailable_reason != null && <p className="m5-hint" role="note">{catalog.unavailable_reason}</p>}
      {showCustom && catalog !== null && <p className="m5-hint">{catalog.handfill_note}</p>}
      {catalog === null && <p className="m5-hint">{a5UiText.readingTheModelCatalog}</p>}
    </div>
  );
}

export function CredentialField({
  credential,
  authType,
  busy,
  onSave,
  onClear,
  onImport,
  label = "API Key",
}: {
  readonly credential: { set: boolean; last4: string | null; version?: number } | null;
  readonly authType?: string;
  readonly busy: boolean;
  readonly onSave: (secret: string) => Promise<boolean>;
  readonly onClear: () => Promise<void>;
  readonly onImport?: (path: string, variable: string) => Promise<boolean>;
  readonly label?: string;
}) {
  const [secret, setSecret] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [path, setPath] = useState("");
  const [variable, setVariable] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  if (authType === "none") {
    return <p className="m5-hint">{label}{a5UiText.notNeededLocalNoAuth}</p>;
  }
  return (
    <div className="m5-field m5-field-full">
      <span className="m5-field-label">
        {label} <span className={`m5-badge ${credential?.set ? "m5-badge-ok" : "m5-badge-warn"}`}>{credentialLabel(credential)}</span>
        {credential?.set === true && credential.version !== undefined && <span className="m5-muted">{a5UiText.version}{credential.version}{a5UiText.text}</span>}
      </span>
      <div className="a5-inline">
        <input
          className="m5-input a5-grow"
          type="password"
          value={secret}
          placeholder={credential?.set ? a5UiText.pasteANewKeyTo : a5UiText.pasteAKey}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          onChange={(event) => setSecret(event.target.value)}
        />
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busy || secret.trim() === ""}
          onClick={() => void (async () => {
            const value = secret.trim();
            setSecret("");
            await onSave(value);
          })()}
        >
          {credential?.set ? a5UiText.replace : a5UiText.saveKey}
        </button>
        {credential?.set === true && !confirmClear && (
          <button type="button" className="btn btn-sm m5-btn-danger" disabled={busy} onClick={() => setConfirmClear(true)}>{a5UiText.clear}</button>
        )}
        {confirmClear && (
          <>
            <button type="button" className="btn btn-sm m5-btn-danger" disabled={busy} onClick={() => void (async () => { setConfirmClear(false); await onClear(); })()}>{a5UiText.reallyClearIt}</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmClear(false)}>{a5UiText.neverMind}</button>
          </>
        )}
      </div>
      <p className="m5-hint">{a5UiText.writeOnlyAfterSavingThe}</p>
      {onImport !== undefined && (
        <>
          <button type="button" className="btn btn-ghost btn-sm a5-self-start" onClick={() => setImportOpen((v) => !v)}>
            {importOpen ? a5UiText.collapse : a5UiText.importFromALocalFile}
          </button>
          {importOpen && (
            <div className="a5-inline a5-wrap">
              <input className="m5-input a5-grow" value={path} placeholder={a5UiText.pathToAnEnvFile} autoComplete="off" spellCheck={false} onChange={(e) => setPath(e.target.value)} />
              <input className="m5-input" value={variable} placeholder={a5UiText.variableName} autoComplete="off" spellCheck={false} onChange={(e) => setVariable(e.target.value)} />
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy || path.trim() === "" || variable.trim() === ""}
                onClick={() => void onImport(path.trim(), variable.trim())}>{a5UiText.import}</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function UnsavedBar({
  dirty,
  busy,
  onSave,
  onDiscard,
  saveLabel = a5UiText.save,
}: {
  readonly dirty: boolean;
  readonly busy: boolean;
  readonly onSave: () => void;
  readonly onDiscard: () => void;
  readonly saveLabel?: string;
}) {
  if (!dirty) return null;
  return (
    <div className="a5-unsaved" role="status">
      <span>{a5UiText.unsavedChanges}</span>
      <div className="a5-inline">
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onDiscard}>{a5UiText.discard}</button>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={onSave}>{busy ? a5UiText.saving : saveLabel}</button>
      </div>
    </div>
  );
}

export function CheckRow({ state, label, detail, nextStep }: {
  readonly state: "pass" | "fail" | "warn" | "unknown" | "skipped";
  readonly label: string;
  readonly detail: string;
  readonly nextStep: string | null;
}) {
  const badge = { pass: "m5-badge-ok", fail: "m5-badge-bad", warn: "m5-badge-warn", unknown: "m5-badge-muted", skipped: "m5-badge-muted" }[state];
  const text = { pass: a5UiText.passed, fail: a5UiText.failed, warn: a5UiText.headsUp, unknown: a5UiText.unknown, skipped: a5UiText.skipped }[state];
  return (
    <li className="a5-check">
      <span className={`m5-badge ${badge}`}>{text}</span>
      <div>
        <strong>{label}</strong>
        <p className="m5-hint">{detail}</p>
        {nextStep !== null && <p className="m5-hint a5-next">{a5UiText.nextStep}{nextStep}</p>}
      </div>
    </li>
  );
}
