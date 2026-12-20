import { useEffect, useRef, useState } from "react";
import { zhCN } from "../i18n/zh-CN.js";
import { copyText } from "../lib/clipboard.js";
import { CheckIcon, CopyIcon, XIcon } from "./Icons.js";

export interface CopyButtonProps {
  readonly text: string;
  readonly label?: string | undefined;
  readonly className?: string | undefined;
  readonly iconOnly?: boolean | undefined;
}

type CopyState = "idle" | "copied" | "failed";

export function CopyButton({ text, label, className, iconOnly = false }: CopyButtonProps) {
  const [state, setState] = useState<CopyState>("idle");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  const handleClick = async (): Promise<void> => {
    const ok = await copyText(text);
    setState(ok ? "copied" : "failed");
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setState("idle"), 1600);
  };

  const textLabel =
    state === "copied"
      ? zhCN.turn.copied
      : state === "failed"
        ? zhCN.turn.copyFailed
        : (label ?? zhCN.turn.copy);

  return (
    <button
      type="button"
      className={`copy-btn${className !== undefined ? ` ${className}` : ""}`}
      onClick={() => void handleClick()}
      aria-label={textLabel}
      title={textLabel}
      data-state={state}
    >
      {state === "copied" ? (
        <CheckIcon size={13} />
      ) : state === "failed" ? (
        <XIcon size={13} />
      ) : (
        <CopyIcon size={13} />
      )}
      {!iconOnly && <span className="copy-btn-text">{textLabel}</span>}
    </button>
  );
}
