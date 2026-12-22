import { inline } from "../../i18n/inline.js";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  MEMORY_ENTRY_TYPES,
  sessionMemoryAccess,
  type MemoryEntryType,
  type MemoryScope,
  type NxmEntry,
  type PatchSessionMemorySettingsBody,
  type SessionDeletionPreview,
  type SessionMemoryMode,
  type SessionMemorySettings,
} from "@nexuscore/contracts";
import { LockIcon, RefreshIcon, SparklesIcon } from "../../components/Icons.js";
import { ct5Api, ct5ErrorMessage } from "./api.js";
import { memoryModeLabel } from "./logic.js";
import { memoryEntryTypeLabel, stripText as t, ui } from "./strings.js";
import { commonText } from "../../i18n/common.js";

export interface SessionMemoryStripProps {
  readonly sessionId: string;
  readonly onOpenMemory?: () => void;
  /** C9：服务端删完会话后通知上层清本地状态。 */
  readonly onDeleted?: (sessionId: string) => void;
}

function randomIdempotencyKey(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return `session-remember:${crypto.randomUUID()}`;
  } catch { /* 使用时间戳回退 */ }
  return `session-remember:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const MODES: readonly SessionMemoryMode[] = ["default", "no_read", "read_only", "disabled"];
const MODE_NOTICE: Record<SessionMemoryMode, string> = {
  default: t.default, no_read: t.no_read, read_only: t.read_only, disabled: t.disabled,
};

export function SessionMemoryStrip({ sessionId, onOpenMemory, onDeleted }: SessionMemoryStripProps) {
  const [settings, setSettings] = useState<SessionMemorySettings | null>(null);
  const [scopes, setScopes] = useState<MemoryScope[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [scopeId, setScopeId] = useState("");
  const [entryType, setEntryType] = useState<"" | MemoryEntryType>("");
  const [formError, setFormError] = useState<string | null>(null);
  const [forgetQuery, setForgetQuery] = useState("");
  const [forgetResults, setForgetResults] = useState<NxmEntry[] | null>(null);
  const [preview, setPreview] = useState<SessionDeletionPreview | null>(null);
  const [deleteDerived, setDeleteDerived] = useState(false);
  const activeSessionRef = useRef(sessionId);
  useEffect(() => {
    activeSessionRef.current = sessionId;
    return () => { if (activeSessionRef.current === sessionId) activeSessionRef.current = ""; };
  }, [sessionId]);
  useEffect(() => {
    setTitle(""); setContent(""); setScopeId(""); setEntryType(""); setFormError(null);
    setForgetQuery(""); setForgetResults(null); setPreview(null); setDeleteDerived(false);
  }, [sessionId]);
  useEffect(() => {
    let alive = true;
    setSettings(null); setLoading(true); setError(null); setNotice(null); setBusyKey(null);
    void Promise.all([
      ct5Api.getSessionMemorySettings(sessionId),
      // 作用域拉不到也不该挡住隐私开关；记住时服务端会按会话自动选。
      ct5Api.listScopes().catch(() => [] as MemoryScope[]),
    ]).then(([next, nextScopes]) => {
      if (!alive) return;
      setSettings(next); setScopes(nextScopes); setLoading(false);
    }).catch((cause: unknown) => {
      if (!alive) return;
      setError(ct5ErrorMessage(cause)); setLoading(false);
    });
    return () => { alive = false; };
  }, [sessionId, reloadNonce]);

  const run = useCallback(async (key: string, action: (target: string) => Promise<void>) => {
    if (busyKey !== null) return;
    const target = sessionId;
    setBusyKey(key); setError(null);
    try {
      await action(target);
    } catch (cause) {
      if (activeSessionRef.current === target) setFormError(ct5ErrorMessage(cause));
    } finally {
      if (activeSessionRef.current === target) setBusyKey(null);
    }
  }, [busyKey, sessionId]);

  const applyPatch = (key: string, patch: PatchSessionMemorySettingsBody, okText: string) =>
    run(key, async (target) => {
      setNotice(null);
      const next = await ct5Api.patchSessionMemorySettings(target, patch);
      if (activeSessionRef.current !== target) return;
      setSettings(next); setNotice(okText);
    });

  const remember = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run("remember", async (target) => {
      setFormError(null); setNotice(null);
      const result = await ct5Api.rememberInSession(target, {
        title: title.trim(), content: content.trim(),
        ...(scopeId ? { scope_id: scopeId } : {}),
        ...(entryType ? { type: entryType } : {}),
        idempotency_key: randomIdempotencyKey(),
      });
      if (activeSessionRef.current !== target) return;
      setTitle(""); setContent(""); setNotice(t.saved(result.entry.title));
    });
  };

  const searchForget = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run("forget-search", async (target) => {
      setFormError(null);
      const available = scopes.length > 0 ? scopes : await ct5Api.listScopes();
      if (activeSessionRef.current === target) setScopes(available);
      const pages = await Promise.all(
        available.map((scope) => ct5Api.searchEntries(scope.id, forgetQuery.trim(), 10).catch(() => null)),
      );
      if (activeSessionRef.current !== target) return;
      setForgetResults(pages.flatMap((page) => page?.items ?? []));
    });
  };

  const forget = (entry: NxmEntry, mode: "archive" | "delete") =>
    run(`forget:${entry.id}`, async (target) => {
      await ct5Api.forgetInSession(target, { scope_id: entry.scope_id, entry_id: entry.id, mode, reason: inline.memoryStrip.forgetReason });
      if (activeSessionRef.current !== target) return;
      setForgetResults((rows) => rows?.filter((row) => row.id !== entry.id) ?? null);
      setNotice(t.forgotten(entry.title));
    });

  const disabled = loading || busyKey !== null || settings === null;
  const writeAllowed = settings !== null && sessionMemoryAccess(settings.mode).write;
  const counts = preview?.counts;
  return (
    <section className="ct5-strip" aria-label={t.title} data-testid="ct5-session-memory-strip">
      <div className="ct5-strip-row">
        <span className="ct5-strip-title"><LockIcon size={14} />{t.title}</span>
        {settings ? <span className="ct5-strip-mode">{t.current}{memoryModeLabel(settings.mode)}{settings.extract_enabled ? "" : t.noExtract}{settings.private ? t.priv : ""}</span>
          : <span className="ct5-strip-mode">{loading ? ui.loading : ui.empty}</span>}
        <div className="ct5-strip-actions" role="group" aria-label={t.mode}>
          {MODES.map((mode) => <button key={mode} type="button"
            className={`btn btn-sm ${settings?.mode === mode ? "btn-primary" : "btn-secondary"}`}
            aria-pressed={settings?.mode === mode} disabled={disabled}
            onClick={() => void applyPatch(mode, { mode }, MODE_NOTICE[mode])}>{memoryModeLabel(mode)}</button>)}
          <button type="button" className={`btn btn-sm ${settings && !settings.extract_enabled ? "btn-primary" : "btn-secondary"}`}
            aria-pressed={settings !== null && !settings.extract_enabled} disabled={disabled} title={t.toggle}
            onClick={() => {
              if (!settings) return;
              const enabled = !settings.extract_enabled;
              void applyPatch("extract", { extract_enabled: enabled }, enabled ? t.enabled : t.stopped);
            }}>{t.skip}</button>
          <button type="button" className={`btn btn-sm ${settings?.private ? "btn-primary" : "btn-secondary"}`}
            aria-pressed={settings?.private === true} disabled={disabled} title={t.privateTitle}
            onClick={() => {
              if (!settings) return;
              void applyPatch("private", { private: !settings.private }, settings.private ? t.privateOff : t.privateOn);
            }}>{t.privateLabel}</button>
        </div>
        {onOpenMemory && <button type="button" className="text-btn ct5-strip-link" onClick={onOpenMemory}><SparklesIcon size={14} />{t.open}</button>}
      </div>
      {error && <div className="ct5-strip-message ct5-error" role="alert"><span>{error}</span><button type="button" className="text-btn"
        onClick={() => setReloadNonce((nonce) => nonce + 1)}><RefreshIcon size={13} />{ui.retry}</button></div>}
      {notice && <p className="ct5-strip-message ct5-success-text" role="status">{notice}</p>}
      {formError && <p className="ct5-strip-message ct5-error" role="alert">{formError}</p>}

      <form className="ct5-strip-form" onSubmit={remember}>
        <span className="ct5-strip-form-label">{t.remember}</span>
        <input className="text-input text-input-sm ct5-strip-title-input" placeholder={ui.title} aria-label={t.titleLabel}
          value={title} maxLength={200} onChange={(event) => setTitle(event.target.value)} />
        <input className="text-input text-input-sm ct5-strip-content-input" placeholder={t.content} aria-label={t.contentLabel}
          value={content} onChange={(event) => setContent(event.target.value)} />
        <select className="select ct5-strip-select" aria-label={t.scopeLabel} value={scopeId}
          onChange={(event) => setScopeId(event.target.value)}>
          <option value="">{t.scopeAuto}</option>
          {scopes.map((scope) => <option key={scope.id} value={scope.id}>{scope.name}</option>)}
        </select>
        <select className="select ct5-strip-select" aria-label={t.typeLabel} value={entryType}
          onChange={(event) => setEntryType(event.target.value as "" | MemoryEntryType)}>
          <option value="">{t.scopeAuto}</option>
          {MEMORY_ENTRY_TYPES.map((type) => <option key={type} value={type}>{memoryEntryTypeLabel(type)}</option>)}
        </select>
        <button type="submit" className="btn btn-secondary btn-sm"
          disabled={busyKey !== null || !writeAllowed || !title.trim() || !content.trim()}>
          {busyKey === "remember" ? ui.saving : ui.save}</button>
        {settings && !writeAllowed && <span className="ct5-small">{t.writeOff}</span>}
      </form>

      <form className="ct5-strip-form" onSubmit={searchForget}>
        <span className="ct5-strip-form-label">{t.forget}</span>
        <input className="text-input text-input-sm ct5-strip-content-input" placeholder={t.forgetHint} aria-label={t.forgetHint}
          value={forgetQuery} onChange={(event) => setForgetQuery(event.target.value)} />
        <button type="submit" className="btn btn-secondary btn-sm" disabled={busyKey !== null || !forgetQuery.trim()}>{t.forgetSearch}</button>
      </form>
      {forgetResults !== null && (forgetResults.length === 0
        ? <p className="ct5-strip-message">{t.forgetEmpty}</p>
        : <ul className="ct5-strip-results">
            {forgetResults.map((entry) => <li key={`${entry.scope_id}:${entry.id}`}>
              <span>{entry.title}</span>
              <span className="ct5-small">{scopes.find((scope) => scope.id === entry.scope_id)?.name ?? entry.scope_id}</span>
              <button type="button" className="btn btn-secondary btn-sm" disabled={busyKey !== null}
                onClick={() => void forget(entry, "archive")}>{t.forgetArchive}</button>
              <button type="button" className="btn btn-danger btn-sm" disabled={busyKey !== null}
                onClick={() => void forget(entry, "delete")}>{t.forgetDelete}</button>
            </li>)}
          </ul>)}

      <div className="ct5-strip-row">
        {preview === null
          ? <button type="button" className="text-btn ct5-strip-danger-link" disabled={disabled}
              onClick={() => void run("preview", async (target) => {
                const next = await ct5Api.sessionDeletionPreview(target);
                if (activeSessionRef.current === target) setPreview(next);
              })}>{t.deleteSession}</button>
          : <div className="ct5-strip-delete" role="group" aria-label={t.deleteSession}>
              <p className="ct5-strip-message">{t.deletePreview}
                {counts && inline.memoryStrip.deleteCounts(counts)}
              </p>
              {preview.blockers.map((blocker) => <p key={blocker} className="ct5-strip-message ct5-error">{blocker}</p>)}
              <p className="ct5-strip-message ct5-small">{t.deleteRetained}{preview.retained.join(commonText.semi)}</p>
              <label className="ct5-strip-check">
                <input type="checkbox" checked={deleteDerived}
                  onChange={(event) => setDeleteDerived(event.target.checked)} />
                <span>{t.deleteDerived}</span>
              </label>
              <div className="ct5-strip-actions">
                <button type="button" className="btn btn-danger btn-sm"
                  disabled={busyKey !== null || preview.blockers.length > 0}
                  onClick={() => void run("delete", async (target) => {
                    await ct5Api.deleteSession(target, deleteDerived);
                    onDeleted?.(target);
                  })}>{t.deleteConfirm}</button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPreview(null)}>{t.deleteCancel}</button>
              </div>
            </div>}
      </div>
    </section>
  );
}
