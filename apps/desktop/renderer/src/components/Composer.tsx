import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { HarnessDescriptor } from "@nexuscore/contracts";
import { fmt, copy } from "../i18n/index.js";
import { AlertTriangleIcon, ArrowUpIcon, StopIcon } from "./Icons.js";
import { honestStateOf, isRunnable } from "../lib/honestState.js";
import { sessionCopy } from "./sessionCopy.js";
import { inputCopy } from "./inputCopy.js";
import { workApi, type Attachment, type InputCapability, type QueueItem } from "../lib/workApi.js";
import { PreflightButton } from "../features/desk/Preflight.js";

const MOCK_TOKENS = ["[slow]", "[fail]", "[notool]"] as const;
const MAX_TEXTAREA_HEIGHT = 200;
const MIN_TEXTAREA_HEIGHT = 46;

export interface ComposerProps {
  readonly harnessId: string;
  readonly harnessName: string;
  readonly descriptor: HarnessDescriptor | undefined;
  readonly running: boolean;
  /** 给了才有服务端草稿/队列/附件和预飞。没给就退回纯文本输入。 */
  readonly sessionId?: string | undefined;
  readonly onSend: (text: string, attachmentIds?: readonly string[]) => Promise<boolean>;
  readonly onCancel: () => Promise<boolean>;
}

/**
 * 输入区：自适应高度 textarea；Enter 发送 / Shift+Enter 换行；中文输入法组字中不误发；
 * 运行中主按钮变为「停止」；无可用执行器时禁用并给出原因；mock 执行器展示可点击插入的指令 chips。
 */
export function Composer({
  harnessId,
  harnessName,
  descriptor,
  running,
  sessionId,
  onSend,
  onCancel,
}: ComposerProps) {
  const [value, setValue] = useState("");
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const inputId = useId();
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [cap, setCap] = useState<InputCapability | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const draftVersion = useRef(0);
  const draftLoaded = useRef<string | null>(null);
  const draftReadyFor = useRef<string | null>(null);
  const draftRequestSeq = useRef(0);
  const activeSessionRef = useRef<string | undefined>(sessionId);
  activeSessionRef.current = sessionId;
  const fileRef = useRef<HTMLInputElement>(null);

  const refreshQueue = useCallback((): void => {
    if (!sessionId) return;
    void workApi.queue(sessionId).then((q) => setQueue(q.items)).catch(() => undefined);
  }, [sessionId]);

  // 能力声明来自服务端探针表：这家传不了图，界面就不画能点的图片入口。
  useEffect(() => {
    if (!sessionId) return;
    void workApi.capabilities(harnessId).then((c) => setCap(c.harnesses[0] ?? null)).catch(() => undefined);
  }, [harnessId, sessionId]);

  // 草稿在服务端：切会话、重启、崩溃后都回来。每个会话只载一次，
  // 免得轮询把正在打的字盖掉；未载完前禁止写回，避免旧会话文本串到新会话。
  useEffect(() => {
    if (!sessionId) {
      draftLoaded.current = null;
      draftReadyFor.current = null;
      draftVersion.current = 0;
      setValue("");
      setAttachments([]);
      return;
    }
    if (draftLoaded.current === sessionId) return;
    draftLoaded.current = sessionId;
    draftReadyFor.current = null;
    draftVersion.current = 0;
    const reqSeq = ++draftRequestSeq.current;
    const targetSessionId = sessionId;
    setValue("");
    setAttachments([]);
    void (async () => {
      try {
        const { draft } = await workApi.draft(targetSessionId);
        if (draftRequestSeq.current !== reqSeq || activeSessionRef.current !== targetSessionId) return;
        draftVersion.current = draft.version;
        setValue(draft.text);
        if (draft.attachment_ids.length) {
          const { attachments: all } = await workApi.attachments(targetSessionId);
          if (draftRequestSeq.current !== reqSeq || activeSessionRef.current !== targetSessionId) return;
          setAttachments(all.filter((a) => draft.attachment_ids.includes(a.id)));
        }
      } catch { /* 草稿读不到就从空开始，输入本身不该被拖死 */ }
      finally {
        if (draftRequestSeq.current === reqSeq && activeSessionRef.current === targetSessionId) {
          draftReadyFor.current = targetSessionId;
        }
      }
    })();
    refreshQueue();
  }, [sessionId, refreshQueue]);

  useEffect(() => {
    if (!sessionId || draftReadyFor.current !== sessionId) return;
    const targetSessionId = sessionId;
    const t = setTimeout(() => {
      if (draftReadyFor.current !== targetSessionId || activeSessionRef.current !== targetSessionId) return;
      void workApi.putDraft(targetSessionId, value, attachments.map((a) => a.id), draftVersion.current)
        .then((r) => {
          if (activeSessionRef.current === targetSessionId) draftVersion.current = r.draft.version;
        }).catch(() => undefined);
    }, 600);
    return () => clearTimeout(t);
  }, [value, attachments, sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    const t = setInterval(refreshQueue, running ? 2000 : 6000);
    return () => clearInterval(t);
  }, [sessionId, running, refreshQueue]);

  const addFiles = useCallback(async (files: FileList | File[]): Promise<void> => {
    if (!sessionId) return;
    setInputError(null);
    for (const file of [...files]) {
      try {
        const a = await workApi.upload(sessionId, file);
        setAttachments((cur) => [...cur, a]);
      } catch (error) {
        // 拒收原因原样给用户（zip 会说清放工作区），不吞成「上传失败」。
        setInputError(error instanceof Error ? error.message : String(error));
      }
    }
  }, [sessionId]);

  // A1：能跑就让发，未验证/模拟的警告挂在输入框上方，不靠用户自己猜。
  const available = descriptor !== undefined && isRunnable(descriptor);
  const runWarning = descriptor === undefined ? null : honestStateOf(descriptor).run_warning;
  const disabled = !available;
  const canSend = available && !sending && value.trim().length > 0; // 运行中也能发：进队列，不是插话

  useEffect(() => {
    const element = textareaRef.current;
    if (element === null) return;
    element.style.height = "auto";
    const next = Math.min(
      Math.max(element.scrollHeight, MIN_TEXTAREA_HEIGHT),
      MAX_TEXTAREA_HEIGHT,
    );
    element.style.height = `${next}px`;
  }, [value]);

  useEffect(() => {
    if (!running) setCancelling(false);
  }, [running]);

  const submit = useCallback(async (): Promise<void> => {
    if (!canSend) return;
    const text = value.trim();
    if (text.length === 0) return;
    // 记录发送时的原始输入与附件：发送期间用户可能继续输入新草稿或追加附件，成功后只清空未变部分
    const original = value;
    const sentAttachmentIds = new Set(attachments.map((a) => a.id));
    setSending(true);
    try {
      const ok = await onSend(text, attachments.map((a) => a.id));
      if (ok) {
        setValue((current) => (current === original ? "" : current));
        setAttachments((current) => current.filter((item) => !sentAttachmentIds.has(item.id)));
        if (sessionId) void workApi.clearDraft(sessionId).catch(() => undefined);
        refreshQueue();
        textareaRef.current?.focus();
      }
    } catch (error) {
      setInputError(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  }, [canSend, onSend, value, attachments, sessionId, refreshQueue]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== "Enter" || event.shiftKey) return;
    // 中文输入法组字中：不拦截、不发送
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    event.preventDefault();
    void submit();
  };

  const insertToken = (token: string): void => {
    if (disabled) return;
    const element = textareaRef.current;
    const current = value;
    const start = element?.selectionStart ?? current.length;
    const end = element?.selectionEnd ?? current.length;
    const before = current.slice(0, start);
    const after = current.slice(end);
    const sepBefore = before.length > 0 && !/\s$/.test(before) ? " " : "";
    const sepAfter = after.length === 0 || !/^\s/.test(after) ? " " : "";
    const chunk = `${sepBefore}${token}${sepAfter}`;
    const next = before + chunk + after;
    setValue(next);
    const caret = before.length + chunk.length;
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el === null) return;
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  };

  const handleStop = async (): Promise<void> => {
    if (cancelling) return;
    setCancelling(true);
    try {
      await onCancel();
    } catch (error) {
      setInputError(error instanceof Error ? error.message : String(error));
    } finally {
      setCancelling(false);
    }
  };

  const placeholder = !available
    ? fmt(copy.composer.placeholderUnavailable, { harness: harnessName })
    : running
      ? copy.composer.placeholderRunning
      : fmt(copy.composer.placeholder, { harness: harnessName });

  const unavailableText =
    descriptor?.unavailable_reason !== null && descriptor?.unavailable_reason !== undefined
      ? fmt(copy.composer.unavailableReason, {
          harness: harnessName,
          reason: descriptor.unavailable_reason,
        })
      : fmt(copy.composer.unavailableNoReason, { harness: harnessName });

  return (
    <div className="composer-dock">
      {!available && (
        <div className="composer-unavailable" role="status">
          <AlertTriangleIcon size={14} />
          <span>{unavailableText}</span>
        </div>
      )}
      {available && runWarning !== null && (
        <div className="composer-unavailable" role="status" data-testid="composer-run-warning">
          <AlertTriangleIcon size={14} />
          <span>{runWarning}</span>
        </div>
      )}
      {queue.length > 0 && (
        <div className="composer-queue" data-testid="composer-queue">
          <span className="composer-queue-title">{inputCopy.queueTitle} · {queue.length}</span>
          {cap && <span className="composer-queue-note">{cap.steer_note}</span>}
          <ul>
            {queue.map((item) => (
              <li key={item.id}>
                <span>{item.text}</span>
                {item.status === "held" && <span className="composer-queue-failed">{inputCopy.held}{item.last_error ? `: ${item.last_error}` : ""}</span>}
                {item.status === "failed" && <span className="composer-queue-failed">{inputCopy.failed}{item.last_error ? `: ${item.last_error}` : ""}</span>}
                <button type="button" className="chip" aria-label={inputCopy.remove}
                  onClick={() => { if (sessionId) void workApi.queueRemove(sessionId, item.id).then(refreshQueue); }}>×</button>
              </li>
            ))}
          </ul>
          {!running && sessionId && (
            <button type="button" className="chip" onClick={() => void workApi.queueDrain(sessionId).then(refreshQueue)}>{inputCopy.drain}</button>
          )}
        </div>
      )}
      {inputError && <div className="composer-unavailable" role="alert"><AlertTriangleIcon size={14} /><span>{inputError}</span></div>}
      <form
        className={`composer${running ? " is-running" : ""}${disabled ? " is-disabled" : ""}`}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        onDragOver={(event) => { if (sessionId) event.preventDefault(); }}
        onDrop={(event) => { if (!sessionId) return; event.preventDefault(); void addFiles(event.dataTransfer.files); }}
      >
        <label className="sr-only" htmlFor={inputId}>
          {copy.composer.inputLabel}
        </label>
        <textarea
          id={inputId}
          ref={textareaRef}
          className="composer-input"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={(event) => { const f = [...event.clipboardData.files]; if (f.length && sessionId) { event.preventDefault(); void addFiles(f); } }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          placeholder={placeholder}
          rows={1}
          disabled={disabled}
          aria-label={copy.composer.inputLabel}
          spellCheck={false}
          autoComplete="off"
        />

        {attachments.length > 0 && (
          <div className="composer-attachments">
            {attachments.map((a) => (
              <span key={a.id} className="chip">
                {a.name} · {a.kind === "text" ? inputCopy.textInline : inputCopy.image}
                <button type="button" aria-label={inputCopy.remove}
                  onClick={() => setAttachments((cur) => cur.filter((x) => x.id !== a.id))}>×</button>
              </span>
            ))}
          </div>
        )}
        <div className="composer-bar">
          {sessionId && available && (
            <>
              <input ref={fileRef} type="file" multiple hidden
                accept={cap?.images === "unsupported" ? ".txt,.md,.json,.log,.csv,.ts,.tsx,.js,.py,.toml,.yaml,.yml" : undefined}
                onChange={(event) => { if (event.target.files) void addFiles(event.target.files); event.target.value = ""; }} />
              <button type="button" className="chip" title={cap?.note ?? inputCopy.attachTitle}
                onClick={() => fileRef.current?.click()}>
                {inputCopy.attach}{cap?.images === "unsupported" ? ` (${inputCopy.noImages})` : ""}
              </button>
            </>
          )}
          {harnessId === "mock" && available ? (
            <div className="composer-chips" role="group" aria-label={copy.composer.mockLabel}>
              <span className="composer-chips-label">{copy.composer.mockLabel}</span>
              {MOCK_TOKENS.map((token) => (
                <button
                  key={token}
                  type="button"
                  className="chip"
                  onClick={() => insertToken(token)}
                  aria-label={fmt(copy.composer.insertChip, { token })}
                  disabled={sending}
                >
                  {token}
                </button>
              ))}
            </div>
          ) : (
            <span className="composer-chips-spacer" aria-hidden="true" />
          )}
          {sessionId !== undefined && available && !running && (
            <PreflightButton sessionId={sessionId} draft={value} attachmentIds={attachments.map((a) => a.id)} />
          )}

          <div className="composer-actions">
            <span className="composer-hint">
              {running ? (
                <><span className="spinner spinner-xs" aria-hidden="true" />{copy.composer.hintRunning}</>
              ) : (
                <><kbd>{sessionCopy.enter}</kbd> {copy.composer.hint} <kbd>{sessionCopy.newlineKey}</kbd></>
              )}
            </span>
            {running && value.trim().length > 0 && (
              <button type="submit" className="composer-btn composer-btn-send" disabled={!canSend}>
                <span>{inputCopy.queueSend}</span>
              </button>
            )}
            {running ? (
              <button
                type="button"
                className="composer-btn composer-btn-stop"
                onClick={() => void handleStop()}
                disabled={cancelling}
                aria-label={copy.composer.stopLabel}
              >
                <StopIcon size={13} />
                <span>{copy.composer.stop}</span>
              </button>
            ) : (
              <button
                type="submit"
                className="composer-btn composer-btn-send"
                disabled={!canSend}
                aria-label={copy.composer.sendLabel}
                title={copy.composer.sendLabel}
              >
                <ArrowUpIcon size={15} />
                <span>{sending ? sessionCopy.sending : copy.composer.send}</span>
              </button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}
