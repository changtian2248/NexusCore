import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SessionView } from "@nexuscore/contracts";
import { copy } from "../i18n/index.js";
import type { SessionEventState } from "../lib/eventStore.js";
import { AlertTriangleIcon, ArrowDownIcon, LogoMark, XIcon } from "./Icons.js";
import { TurnBlock, UserBubble } from "./TurnBlock.js";
import { MemoryEventLine } from "./MemoryEventLine.js";

export interface MessageListProps {
  readonly session: SessionView;
  readonly sessionState: SessionEventState | undefined;
}

const PIN_THRESHOLD_PX = 56;

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * 消息时间线：按 turn 分组渲染；
 * 贴底时自动滚动跟随新内容，用户上翻阅读历史时不强行拉回，出现「回到底部」按钮。
 */
export function MessageList({ session, sessionState }: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const [pinned, setPinned] = useState(true);
  const [hasNew, setHasNew] = useState(false);
  const [dismissedWarnings, setDismissedWarnings] = useState<ReadonlySet<number>>(() => new Set());

  const revision = sessionState?.revision ?? 0;
  const turns = sessionState?.turns ?? [];
  const pending = sessionState?.pendingUserMessages ?? [];
  const warnings = (sessionState?.warnings ?? []).filter(
    (warning) => !dismissedWarnings.has(warning.seq),
  );

  const scrollToBottom = useCallback((smooth: boolean) => {
    const element = scrollRef.current;
    if (element === null) return;
    if (smooth && !prefersReducedMotion()) {
      element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
    } else {
      element.scrollTop = element.scrollHeight;
    }
    pinnedRef.current = true;
    setPinned(true);
    setHasNew(false);
  }, []);

  const handleScroll = useCallback(() => {
    const element = scrollRef.current;
    if (element === null) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    const atBottom = distance <= PIN_THRESHOLD_PX;
    if (atBottom !== pinnedRef.current) {
      pinnedRef.current = atBottom;
      setPinned(atBottom);
      if (atBottom) setHasNew(false);
    }
  }, []);

  // 新事件到达：贴底时跟随到底部；上翻时只标记「有新内容」。
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    if (pinnedRef.current) {
      element.scrollTop = element.scrollHeight;
    } else {
      setHasNew(true);
    }
  }, [revision]);

  // 内容高度变化（展开工具卡片等）时，贴底状态下继续跟随。
  useEffect(() => {
    const element = scrollRef.current;
    if (element === null || typeof ResizeObserver === "undefined") return;
    const content = element.firstElementChild;
    if (!(content instanceof Element)) return;
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  const dismissWarning = (seq: number): void => {
    setDismissedWarnings((previous) => {
      const next = new Set(previous);
      next.add(seq);
      return next;
    });
  };

  const hasContent = turns.length > 0 || pending.length > 0;
  const isDraft = session.status === "draft";

  return (
    <div className="timeline-wrap">
      <div
        className="timeline-scroll"
        ref={scrollRef}
        onScroll={handleScroll}
        role="log"
        aria-label={copy.timeline.ariaLabel}
        tabIndex={0}
      >
        <div className="timeline-content">
          {!hasContent && (
            <div className="timeline-intro">
              <span className="timeline-intro-logo" aria-hidden="true">
                <LogoMark size={30} />
              </span>
              <p className="timeline-intro-title">
                {isDraft ? copy.timeline.draftIntroTitle : copy.timeline.lockedIntroTitle}
              </p>
              <p className="timeline-intro-body">
                {isDraft ? copy.timeline.draftIntroBody : copy.timeline.lockedIntroBody}
              </p>
            </div>
          )}

          {turns.map((turn) => (
            <div key={turn.id}>
              {(sessionState?.memoryEvents ?? []).filter((e) => e.turnId === turn.id && e.kind === "injected")
                .map((e) => <MemoryEventLine key={e.seq} event={e} />)}
              <TurnBlock turn={turn} />
              {(sessionState?.memoryEvents ?? []).filter((e) => e.turnId === turn.id && e.kind !== "injected")
                .map((e) => <MemoryEventLine key={e.seq} event={e} />)}
            </div>
          ))}
          {(sessionState?.memoryEvents ?? [])
            .filter((e) => e.turnId === null || !turns.some((turn) => turn.id === e.turnId))
            .map((e) => <MemoryEventLine key={e.seq} event={e} />)}

          {pending.map((message) => (
            <div className="turn turn-pending" key={message.itemId}>
              <UserBubble text={message.text} />
            </div>
          ))}

          {warnings.length > 0 && (
            <div className="timeline-warnings" aria-label={copy.timeline.warningsTitle}>
              {warnings.map((warning) => (
                <div className="warning-banner" role="status" key={warning.seq}>
                  <AlertTriangleIcon size={15} className="warning-banner-icon" />
                  <div className="warning-banner-body">
                    <p className="warning-banner-message">{warning.message}</p>
                    <code className="error-code">{warning.code}</code>
                  </div>
                  <button
                    type="button"
                    className="icon-btn icon-btn-xs"
                    onClick={() => dismissWarning(warning.seq)}
                    aria-label={copy.timeline.dismiss}
                    title={copy.timeline.dismiss}
                  >
                    <XIcon size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {!pinned && (
        <button
          type="button"
          className={`scroll-bottom-btn${hasNew ? " has-new" : ""}`}
          onClick={() => scrollToBottom(true)}
          aria-label={copy.timeline.scrollToBottom}
        >
          <ArrowDownIcon size={14} />
          <span>{copy.timeline.scrollToBottom}</span>
          {hasNew && <span className="scroll-bottom-new">{copy.timeline.newContent}</span>}
        </button>
      )}
    </div>
  );
}
