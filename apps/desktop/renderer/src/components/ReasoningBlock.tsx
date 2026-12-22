import { useId, useState } from "react";
import { fmt, copy } from "../i18n/index.js";
import type { ReasoningItemState } from "../lib/eventStore.js";
import { ChevronRightIcon, SparklesIcon } from "./Icons.js";

export interface ReasoningBlockProps {
  readonly item: ReasoningItemState;
  /** 所在轮次是否仍在运行。 */
  readonly streaming: boolean;
}

/** 推理过程：默认折叠的「思考过程」块；运行中可展开查看流式内容。 */
export function ReasoningBlock({ item, streaming }: ReasoningBlockProps) {
  const [open, setOpen] = useState(false);
  const contentId = useId();
  const charCount = Array.from(item.text).length;
  return (
    <div className={`reasoning${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="reasoning-toggle"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen((value) => !value)}
      >
        <ChevronRightIcon size={14} className="reasoning-chevron" />
        <SparklesIcon size={14} className="reasoning-icon" />
        <span className="reasoning-title">
          {streaming ? copy.turn.reasoningStreaming : copy.turn.reasoning}
        </span>
        <span className="reasoning-meta">{fmt(copy.turn.reasoningChars, { count: charCount })}</span>
        {streaming && (
          <span className="streaming-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        )}
      </button>
      {open && (
        <div id={contentId} className="reasoning-content">
          {item.text}
        </div>
      )}
    </div>
  );
}
