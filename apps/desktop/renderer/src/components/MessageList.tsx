import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SessionView } from "@nexuscore/contracts";
import { copy } from "../i18n/index.js";
import type { SessionEventState } from "../lib/eventStore.js";
import { AlertTriangleIcon, ArrowDownIcon, LogoMark, XIcon } from "./Icons.js";
import { TurnBlock, UserBubble } from "./TurnBlock.js";
import { MemoryEventLine } from "./MemoryEventLine.js";
import { deskText } from "../features/desk/strings.js";

/** D13：默认只渲染最近这么多轮。两万事件的会话整条进 DOM，浏览器光布局就卡。 */
export const TIMELINE_WINDOW = 60;

export interface MessageListProps {
  readonly session: SessionView;
  readonly sessionState: SessionEventState | undefined;
  /** 历史状态：loading / loaded / 错误文案。 */
  readonly history?: string | undefined;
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
export function MessageList({ session, sessionState, history }: MessageListProps) {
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

  // 窗口：新轮次进来时窗口跟着尾巴走；用户展开过更早的就不缩回去。
  const [windowSize, setWindowSize] = useState(TIMELINE_WINDOW);
  useEffect(() => {
    setDismissedWarnings(new Set());
    setWindowSize(TIMELINE_WINDOW);
  }, [session.id]);
  const hidden = Math.max(0, turns.length - windowSize);
  const visibleTurns = hidden > 0 ? turns.slice(hidden) : turns;
  // 记忆事件先分组。以前每轮都 filter 全表，长会话是 O(轮次 × 记忆事件)。
  const memoryByTurn = useMemo(() => {
    const map = new Map<string, typeof sessionState extends undefined ? never[] : NonNullable<typeof sessionState>["memoryEvents"][number][]>();
    for (const e of sessionState?.memoryEvents ?? []) {
      if (e.turnId === null) continue;
      const list = map.get(e.turnId) ?? [];
      list.push(e); map.set(e.turnId, list);
    }
    return map;
  }, [sessionState?.memoryEvents]);
  const turnIds = useMemo(() => new Set(turns.map((t) => t.id)), [turns]);
  const looseMemory = (sessionState?.memoryEvents ?? []).filter((e) => e.turnId === null || !turnIds.has(e.turnId));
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
          {history === "loading" && (
            <div className="timeline-earlier" role="status"><span className="spinner spinner-xs" aria-hidden="true" />{deskText.timeline.historyLoading}</div>
          )}
          {history !== undefined && history !== "loading" && history !== "loaded" && (
            <div className="timeline-earlier" role="alert">{deskText.timeline.historyFailed(history)}</div>
          )}
          {hidden > 0 && (
            <div className="timeline-earlier">
              <span>{deskText.timeline.earlier(String(hidden))}</span>
              <button type="button" className="btn btn-secondary btn-sm"
                onClick={() => setWindowSize((n) => n + TIMELINE_WINDOW)}>{deskText.timeline.showEarlier}</button>
              <button type="button" className="btn btn-ghost btn-sm"
                onClick={() => setWindowSize(turns.length)}>{deskText.timeline.showAll}</button>
            </div>
          )}
          {!hasContent && history !== "loading" && (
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

          {visibleTurns.map((turn) => {
            const memory = memoryByTurn.get(turn.id) ?? [];
            return (
              <div key={turn.id} className="timeline-turn">
                {memory.filter((e) => e.kind === "injected").map((e) => <MemoryEventLine key={e.seq} event={e} />)}
                <TurnBlock turn={turn} />
                {memory.filter((e) => e.kind !== "injected").map((e) => <MemoryEventLine key={e.seq} event={e} />)}
              </div>
            );
          })}
          {looseMemory.map((e) => <MemoryEventLine key={e.seq} event={e} />)}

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
