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
import { PreflightButton } from "../features/desk/Preflight.js";

const MOCK_TOKENS = ["[slow]", "[fail]", "[notool]"] as const;
const MAX_TEXTAREA_HEIGHT = 200;
const MIN_TEXTAREA_HEIGHT = 46;

export interface ComposerProps {
  readonly harnessId: string;
  readonly harnessName: string;
  readonly descriptor: HarnessDescriptor | undefined;
  readonly running: boolean;
  readonly sessionId?: string | undefined;
  readonly onSend: (text: string) => Promise<boolean>;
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

  // A1：能跑就让发，未验证/模拟的警告挂在输入框上方，不靠用户自己猜。
  const available = descriptor !== undefined && isRunnable(descriptor);
  const runWarning = descriptor === undefined ? null : honestStateOf(descriptor).run_warning;
  const disabled = !available;
  const canSend = available && !running && !sending && value.trim().length > 0;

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
    // 记录发送时的原始输入：发送期间用户可能继续输入新草稿，成功后只清空未被改动的输入
    const original = value;
    setSending(true);
    try {
      const ok = await onSend(text);
      if (ok) {
        setValue((current) => (current === original ? "" : current));
        textareaRef.current?.focus();
      }
    } finally {
      setSending(false);
    }
  }, [canSend, onSend, value]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== "Enter" || event.shiftKey) return;
    // 中文输入法组字中：不拦截、不发送
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    event.preventDefault();
    if (running) return;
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
      <form
        className={`composer${running ? " is-running" : ""}${disabled ? " is-disabled" : ""}`}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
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

        <div className="composer-bar">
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
            <PreflightButton sessionId={sessionId} draft={value} />
          )}

          <div className="composer-actions">
            <span className="composer-hint">
              {running ? (
                <><span className="spinner spinner-xs" aria-hidden="true" />{copy.composer.hintRunning}</>
              ) : (
                <><kbd>{sessionCopy.enter}</kbd> {copy.composer.hint} <kbd>{sessionCopy.newlineKey}</kbd></>
              )}
            </span>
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
