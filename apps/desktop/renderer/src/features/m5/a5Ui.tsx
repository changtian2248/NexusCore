import { useState } from "react";
import type { ModelCatalogView } from "@nexuscore/contracts";
import { credentialLabel, modelEntryLabel, modelVerification, timeAgo } from "./a5Logic.js";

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
  label = "模型",
  allowNone = true,
  noneLabel = "不设（工具自己的默认）",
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
        {verification === "handfilled" && <span className="m5-badge m5-badge-warn">手填 · 未验证</span>}
        {catalog?.fetched_at != null && (
          <span className="m5-muted"> 目录拉取于 {timeAgo(catalog.fetched_at)}</span>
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
            {entry.label === entry.id ? entry.id : `${entry.label}（${entry.id}）`} — {modelEntryLabel(entry)}
            {entry.is_default === true ? " · 目录默认" : ""}
          </option>
        ))}
        <option value={CUSTOM}>手填模型 ID…</option>
      </select>
      {showCustom && (
        <input
          className="m5-input"
          data-testid={testId === undefined ? undefined : `${testId}-custom`}
          value={value ?? ""}
          placeholder="比如 MiniMax-M3.1-Flash"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value.trim() === "" ? null : event.target.value)}
        />
      )}
      {catalog?.unavailable_reason != null && <p className="m5-hint" role="note">{catalog.unavailable_reason}</p>}
      {showCustom && catalog !== null && <p className="m5-hint">{catalog.handfill_note}</p>}
      {catalog === null && <p className="m5-hint">正在读模型目录…</p>}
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
    return <p className="m5-hint">{label}：不需要（本地/无认证）。</p>;
  }
  return (
    <div className="m5-field m5-field-full">
      <span className="m5-field-label">
        {label} <span className={`m5-badge ${credential?.set ? "m5-badge-ok" : "m5-badge-warn"}`}>{credentialLabel(credential)}</span>
        {credential?.set === true && credential.version !== undefined && <span className="m5-muted"> 第 {credential.version} 版</span>}
      </span>
      <div className="a5-inline">
        <input
          className="m5-input a5-grow"
          type="password"
          value={secret}
          placeholder={credential?.set ? "粘贴新 Key 替换（旧的不会显示）" : "粘贴 Key"}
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
          {credential?.set ? "替换" : "保存 Key"}
        </button>
        {credential?.set === true && !confirmClear && (
          <button type="button" className="btn btn-sm m5-btn-danger" disabled={busy} onClick={() => setConfirmClear(true)}>清除</button>
        )}
        {confirmClear && (
          <>
            <button type="button" className="btn btn-sm m5-btn-danger" disabled={busy} onClick={() => void (async () => { setConfirmClear(false); await onClear(); })()}>真清除</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmClear(false)}>算了</button>
          </>
        )}
      </div>
      <p className="m5-hint">只写不读：保存后界面只剩末四位，接口和日志里也查不到明文。轮换对下一轮生效，正在跑的轮次用旧钥匙跑完。</p>
      {onImport !== undefined && (
        <>
          <button type="button" className="btn btn-ghost btn-sm a5-self-start" onClick={() => setImportOpen((v) => !v)}>
            {importOpen ? "收起" : "从本机文件导入（Key 不经过界面）"}
          </button>
          {importOpen && (
            <div className="a5-inline a5-wrap">
              <input className="m5-input a5-grow" value={path} placeholder="服务端机器上的 env 文件路径" autoComplete="off" spellCheck={false} onChange={(e) => setPath(e.target.value)} />
              <input className="m5-input" value={variable} placeholder="变量名" autoComplete="off" spellCheck={false} onChange={(e) => setVariable(e.target.value)} />
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy || path.trim() === "" || variable.trim() === ""}
                onClick={() => void onImport(path.trim(), variable.trim())}>导入</button>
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
  saveLabel = "保存",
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
      <span>有未保存的改动</span>
      <div className="a5-inline">
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onDiscard}>丢弃</button>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={onSave}>{busy ? "保存中…" : saveLabel}</button>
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
  const text = { pass: "通过", fail: "没过", warn: "注意", unknown: "不知道", skipped: "跳过" }[state];
  return (
    <li className="a5-check">
      <span className={`m5-badge ${badge}`}>{text}</span>
      <div>
        <strong>{label}</strong>
        <p className="m5-hint">{detail}</p>
        {nextStep !== null && <p className="m5-hint a5-next">下一步：{nextStep}</p>}
      </div>
    </li>
  );
}
