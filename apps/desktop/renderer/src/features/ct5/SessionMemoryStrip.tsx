import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { PatchSessionMemorySettingsBody, SessionMemorySettings } from "@nexuscore/contracts";
import { LockIcon, RefreshIcon, SparklesIcon } from "../../components/Icons.js";
import { ct5Api, ct5ErrorMessage } from "./api.js";
import { buildEntryCreateBody, memoryModeLabel } from "./logic.js";
import { stripText as t, ui } from "./strings.js";

export interface SessionMemoryStripProps {
  readonly sessionId: string;
  readonly onOpenMemory?: () => void;
}

function randomIdempotencyKey(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return `session-remember:${crypto.randomUUID()}`;
  } catch { /* 使用时间戳回退 */ }
  return `session-remember:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function SessionMemoryStrip({ sessionId, onOpenMemory }: SessionMemoryStripProps) {
  const [settings, setSettings] = useState<SessionMemorySettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const activeSessionRef = useRef(sessionId);
  useEffect(() => {
    activeSessionRef.current = sessionId;
    return () => { if (activeSessionRef.current === sessionId) activeSessionRef.current = ""; };
  }, [sessionId]);
  useEffect(() => {
    setTitle(""); setContent(""); setFormError(null); setSaving(false);
  }, [sessionId]);
  useEffect(() => {
    let alive = true;
    setSettings(null); setLoading(true); setError(null); setNotice(null); setBusyKey(null);
    void ct5Api.getSessionMemorySettings(sessionId).then((next) => {
      if (!alive) return;
      setSettings(next); setLoading(false);
    }).catch((cause: unknown) => {
      if (!alive) return;
      setError(ct5ErrorMessage(cause)); setLoading(false);
    });
    return () => { alive = false; };
  }, [sessionId, reloadNonce]);
  const applyPatch = useCallback(async (key: string, patch: PatchSessionMemorySettingsBody, okText: string) => {
    if (busyKey !== null) return;
    const target = sessionId;
    setBusyKey(key); setError(null); setNotice(null);
    try {
      const next = await ct5Api.patchSessionMemorySettings(target, patch);
      if (activeSessionRef.current !== target) return;
      setSettings(next); setNotice(okText);
    } catch (cause) {
      if (activeSessionRef.current !== target) return;
      setError(ct5ErrorMessage(cause));
    } finally {
      if (activeSessionRef.current === target) setBusyKey(null);
    }
  }, [busyKey, sessionId]);
  const remember = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const target = sessionId;
    setFormError(null); setNotice(null);
    const built = buildEntryCreateBody("scope_user_default", {
      type: "user", title, summary: content.replace(/\s+/g, " ").trim().slice(0, 200), body_md: content,
      tags: ["session-remember"], idempotency_key: randomIdempotencyKey(), change_reason: t.reason,
    });
    if (!built.ok) { setFormError(built.errors.join("；")); return; }
    setSaving(true);
    try {
      const result = await ct5Api.createEntry("scope_user_default", built.body);
      if (activeSessionRef.current !== target) return;
      setTitle(""); setContent(""); setNotice(t.saved(result.entry.title));
    } catch (cause) {
      if (activeSessionRef.current !== target) return;
      setFormError(ct5ErrorMessage(cause));
    } finally {
      if (activeSessionRef.current === target) setSaving(false);
    }
  };
  const disabled = loading || busyKey !== null || settings === null;
  const rememberDisabled = saving || title.trim().length === 0 || content.trim().length === 0;
  const modes = [
    ["default", "default", "默认"], ["read_only", "read_only", "本次不读取"], ["disabled", "disabled", "完全无记忆"],
  ] as const;
  return (
    <section className="ct5-strip" aria-label={t.title} data-testid="ct5-session-memory-strip">
      <div className="ct5-strip-row">
        <span className="ct5-strip-title"><LockIcon size={14} />{t.title}</span>
        {settings ? <span className="ct5-strip-mode">{t.current}{memoryModeLabel(settings.mode)}{settings.extract_enabled ? "" : t.noExtract}</span>
          : <span className="ct5-strip-mode">{loading ? ui.loading : ui.empty}</span>}
        <div className="ct5-strip-actions" role="group" aria-label={t.mode}>
          {modes.map(([key, mode, label]) => <button key={key} type="button"
            className={`btn btn-sm ${settings?.mode === mode ? "btn-primary" : "btn-secondary"}`}
            aria-pressed={settings?.mode === mode} disabled={disabled}
            onClick={() => void applyPatch(key, { mode }, t[key])}>{label}</button>)}
          <button type="button" className={`btn btn-sm ${settings && !settings.extract_enabled ? "btn-primary" : "btn-secondary"}`}
            aria-pressed={settings !== null && !settings.extract_enabled} disabled={disabled} title={t.toggle}
            onClick={() => {
              if (!settings) return;
              const enabled = !settings.extract_enabled;
              void applyPatch("extract", { extract_enabled: enabled }, enabled ? t.enabled : t.stopped);
            }}>{t.skip}</button>
        </div>
        {onOpenMemory && <button type="button" className="text-btn ct5-strip-link" onClick={onOpenMemory}><SparklesIcon size={14} />{t.open}</button>}
      </div>
      {error && <div className="ct5-strip-message ct5-error" role="alert"><span>{error}</span><button type="button" className="text-btn"
        onClick={() => setReloadNonce((nonce) => nonce + 1)}><RefreshIcon size={13} />{ui.retry}</button></div>}
      {notice && <p className="ct5-strip-message ct5-success-text" role="status">{notice}</p>}
      <form className="ct5-strip-form" onSubmit={(event) => void remember(event)}>
        <span className="ct5-strip-form-label">{t.remember}</span>
        <input className="text-input text-input-sm ct5-strip-title-input" placeholder={ui.title} aria-label={t.titleLabel}
          value={title} maxLength={200} onChange={(event) => setTitle(event.target.value)} />
        <input className="text-input text-input-sm ct5-strip-content-input" placeholder={t.content} aria-label={t.contentLabel}
          value={content} onChange={(event) => setContent(event.target.value)} />
        <button type="submit" className="btn btn-secondary btn-sm" disabled={rememberDisabled}>{saving ? ui.saving : ui.save}</button>
        {formError && <span className="ct5-error ct5-small" role="alert">{formError}</span>}
      </form>
    </section>
  );
}
