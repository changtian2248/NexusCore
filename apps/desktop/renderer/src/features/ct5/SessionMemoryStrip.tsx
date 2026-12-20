import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type {
  PatchSessionMemorySettingsBody,
  SessionMemorySettings,
} from "@nexuscore/contracts";
import { ct5Api, ct5ErrorMessage } from "./api.js";
import { buildEntryCreateBody, memoryModeLabel } from "./logic.js";

/**
 * CT5 会话记忆条（紧凑一行，位于会话视图上方）：
 * - 当前会话记忆模式：默认 / 本次不读取（read_only）/ 完全无记忆（disabled）/ 本次不生成（extract_enabled 取反）；
 * - 「记住…」小表单：保存到 `scope_user_default`（带随机幂等键）；
 * - 「打开记忆管理」：切到记忆工作空间；
 * - 切换会话时重新加载设置（代次保护，旧响应不写回）。
 */
export interface SessionMemoryStripProps {
  readonly sessionId: string;
  readonly onOpenMemory?: () => void;
}

function randomIdempotencyKey(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `session-remember:${crypto.randomUUID()}`;
    }
  } catch {
    /* 忽略，走时间戳回退 */
  }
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

  const activeSessionRef = useRef<string>(sessionId);
  useEffect(() => {
    activeSessionRef.current = sessionId;
    return () => {
      if (activeSessionRef.current === sessionId) activeSessionRef.current = "";
    };
  }, [sessionId]);

  // 切换会话 / 重试时重新加载设置
  useEffect(() => {
    let alive = true;
    setSettings(null);
    setLoading(true);
    setError(null);
    setNotice(null);
    setFormError(null);
    setBusyKey(null);
    setTitle("");
    setContent("");
    setSaving(false);
    ct5Api
      .getSessionMemorySettings(sessionId)
      .then((next) => {
        if (!alive) return;
        setSettings(next);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setError(ct5ErrorMessage(cause));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [sessionId, reloadNonce]);

  const applyPatch = useCallback(
    async (key: string, patch: PatchSessionMemorySettingsBody, okText: string): Promise<void> => {
      if (busyKey !== null) return;
      const targetSession = sessionId;
      setBusyKey(key);
      setError(null);
      setNotice(null);
      try {
        const next = await ct5Api.patchSessionMemorySettings(targetSession, patch);
        if (activeSessionRef.current !== targetSession) return;
        setSettings(next);
        setNotice(okText);
      } catch (cause) {
        if (activeSessionRef.current !== targetSession) return;
        setError(ct5ErrorMessage(cause));
      } finally {
        if (activeSessionRef.current === targetSession) setBusyKey(null);
      }
    },
    [busyKey, sessionId],
  );

  const handleRemember = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (saving) return;
    const targetSession = sessionId;
    setFormError(null);
    setNotice(null);
    const built = buildEntryCreateBody("scope_user_default", {
      type: "user",
      title,
      summary: content.replace(/\s+/g, " ").trim().slice(0, 200),
      body_md: content,
      tags: ["session-remember"],
      idempotency_key: randomIdempotencyKey(),
      change_reason: "会话内显式记住",
    });
    if (!built.ok) {
      setFormError(built.errors.join("；"));
      return;
    }
    setSaving(true);
    try {
      const result = await ct5Api.createEntry("scope_user_default", built.body);
      if (activeSessionRef.current !== targetSession) return;
      setTitle("");
      setContent("");
      setNotice(`已记住到用户默认记忆（${result.entry.title}）`);
    } catch (cause) {
      if (activeSessionRef.current !== targetSession) return;
      setFormError(ct5ErrorMessage(cause));
    } finally {
      if (activeSessionRef.current === targetSession) setSaving(false);
    }
  };

  const disabled = loading || busyKey !== null || settings === null;

  return (
    <section className="ct5-strip" aria-label="会话记忆" data-testid="ct5-session-memory-strip">
      <div className="ct5-strip-row">
        <span className="ct5-strip-title">会话记忆</span>
        {settings !== null ? (
          <span className="ct5-strip-mode">
            当前：{memoryModeLabel(settings.mode)}
            {settings.extract_enabled ? "" : " · 本次不生成提取"}
          </span>
        ) : (
          <span className="ct5-strip-mode">{loading ? "加载中…" : "未加载"}</span>
        )}

        <div className="ct5-strip-actions" role="group" aria-label="会话记忆模式">
          <button
            type="button"
            className={`btn btn-sm ${settings?.mode === "default" ? "btn-primary" : "btn-secondary"}`}
            aria-pressed={settings?.mode === "default"}
            disabled={disabled}
            onClick={() => void applyPatch("default", { mode: "default" }, "已恢复默认记忆模式")}
          >
            默认
          </button>
          <button
            type="button"
            className={`btn btn-sm ${settings?.mode === "read_only" ? "btn-primary" : "btn-secondary"}`}
            aria-pressed={settings?.mode === "read_only"}
            disabled={disabled}
            onClick={() =>
              void applyPatch("read_only", { mode: "read_only" }, "本次会话不读取记忆（也不写入）")
            }
          >
            本次不读取
          </button>
          <button
            type="button"
            className={`btn btn-sm ${settings?.mode === "disabled" ? "btn-primary" : "btn-secondary"}`}
            aria-pressed={settings?.mode === "disabled"}
            disabled={disabled}
            onClick={() =>
              void applyPatch("disabled", { mode: "disabled" }, "本次会话完全无记忆（不读取也不生成）")
            }
          >
            完全无记忆
          </button>
          <button
            type="button"
            className={`btn btn-sm ${settings !== null && !settings.extract_enabled ? "btn-primary" : "btn-secondary"}`}
            aria-pressed={settings !== null && !settings.extract_enabled}
            disabled={disabled}
            title="切换本次会话是否在回合结束后自动提取记忆"
            onClick={() => {
              if (settings === null) return;
              const nextEnabled = !settings.extract_enabled;
              void applyPatch(
                "extract",
                { extract_enabled: nextEnabled },
                nextEnabled ? "已恢复本次会话自动提取" : "本次会话不生成记忆",
              );
            }}
          >
            本次不生成
          </button>
        </div>

        {onOpenMemory !== undefined && (
          <button type="button" className="text-btn ct5-strip-link" onClick={onOpenMemory}>
            打开记忆管理
          </button>
        )}
      </div>

      {error !== null && (
        <div className="ct5-strip-message ct5-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="text-btn"
            onClick={() => setReloadNonce((nonce) => nonce + 1)}
          >
            重试
          </button>
        </div>
      )}
      {notice !== null && (
        <p className="ct5-strip-message ct5-success-text" role="status">
          {notice}
        </p>
      )}

      <form className="ct5-strip-form" onSubmit={(event) => void handleRemember(event)}>
        <span className="ct5-strip-form-label">记住…</span>
        <input
          className="text-input text-input-sm ct5-strip-title-input"
          placeholder="标题"
          value={title}
          maxLength={200}
          onChange={(event) => setTitle(event.target.value)}
          aria-label="要记住的标题"
        />
        <input
          className="text-input text-input-sm ct5-strip-content-input"
          placeholder="内容（将保存到用户默认记忆）"
          value={content}
          onChange={(event) => setContent(event.target.value)}
          aria-label="要记住的内容"
        />
        <button type="submit" className="btn btn-secondary btn-sm" disabled={saving}>
          {saving ? "保存中…" : "保存"}
        </button>
        {formError !== null && (
          <span className="ct5-error ct5-small" role="alert">
            {formError}
          </span>
        )}
      </form>
    </section>
  );
}
